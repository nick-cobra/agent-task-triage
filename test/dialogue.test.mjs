import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  CHALLENGER_RESPONSE_SCHEMA,
  applyReview,
  createSession,
  prepareReview,
  validateChallengerRequest,
  validateSession,
} from "../src/index.mjs";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function makeTask(overrides = {}) {
  return {
    version: 1,
    id: "task-1",
    revision: "rev-1",
    title: "Implement readiness core",
    body: "Line one of body.\nLine two of body.",
    contextFiles: [
      {
        path: "docs/spec.md",
        sha256: DIGEST_A,
        content: "Spec line A\nSpec line B",
      },
    ],
    ...overrides,
  };
}

function makePolicy(overrides = {}) {
  return {
    version: 1,
    maxRounds: 3,
    rules: ["Every finding must cite evidence."],
    runner: {
      type: "command",
      executable: "node",
      args: ["challenger.mjs"],
    },
    ...overrides,
  };
}

function makeBinding(overrides = {}) {
  return {
    type: "command",
    identityDigest: DIGEST_A,
    ...overrides,
  };
}

function makeFinding(overrides = {}) {
  return {
    id: "F1",
    severity: "blocking",
    quote: "Line one of body.",
    evidence: "Missing edge-case rule.",
    consequence: "Implementer must guess.",
    ...overrides,
  };
}

function makeAnswer(overrides = {}) {
  return {
    findingId: "F1",
    disposition: "accepted",
    explanation: "Clarified the edge-case rule in the task body.",
    citation: { path: "task", quote: "Added edge-case rule." },
    ...overrides,
  };
}

function makeResolution(overrides = {}) {
  return {
    findingId: "F1",
    status: "resolved",
    note: "Verified in updated task body.",
    ...overrides,
  };
}

function makeResponse(overrides = {}) {
  return {
    version: 1,
    summary: "Round summary",
    findings: [],
    resolutions: [],
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

describe("pure readiness dialogue core", () => {
  it("enforces static core purity across all src/core/*.mjs modules and deterministic outputs", () => {
    const coreDirUrl = new URL("../src/core/", import.meta.url);
    const coreFiles = readdirSync(coreDirUrl)
      .filter((name) => name.endsWith(".mjs"))
      .sort();
    assert.deepEqual(coreFiles, ["dialogue.mjs", "schemas.mjs"]);

    for (const file of coreFiles) {
      const source = readFileSync(new URL(file, coreDirUrl), "utf8");
      const importMatches = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm)];
      for (const match of importMatches) {
        assert.equal(
          match[1].startsWith("./"),
          true,
          `${file} may only import relative ./ core modules, found "${match[1]}"`,
        );
      }
      assert.equal(/\bimport\s*\(/.test(source), false, `${file} must not use dynamic import()`);
      assert.equal(/\brequire\s*\(/.test(source), false, `${file} must not call require()`);
      for (const forbidden of [/\bfetch\b/, /\bprocess\b/, /\bDate\.now\b/, /\bMath\.random\b/]) {
        assert.equal(forbidden.test(source), false, `${file} must not reference ${forbidden}`);
      }
    }

    const task = makeTask();
    const policy = makePolicy();
    const runnerBinding = makeBinding();

    const s1 = createSession({ id: "s1", assessmentId: "a1", task, runnerBinding });
    const s2 = createSession({ id: "s1", assessmentId: "a1", task, runnerBinding });
    assert.deepEqual(s1, s2);
    assert.equal(s1.ok, true);

    const p1 = prepareReview({ session: s1.value, task, policy, runnerBinding });
    const p2 = prepareReview({ session: s1.value, task, policy, runnerBinding });
    assert.deepEqual(p1, p2);
    assert.equal(p1.ok, true);

    const resp = makeResponse({ findings: [makeFinding()] });
    const a1 = applyReview({ session: s1.value, task, policy, runnerBinding, response: resp });
    const a2 = applyReview({ session: s1.value, task, policy, runnerBinding, response: resp });
    assert.deepEqual(a1, a2);
    assert.equal(a1.ok, true);
  });

  it("exposes a deeply frozen tree-shaped CHALLENGER_RESPONSE_SCHEMA and canonical instructions", () => {
    assert.equal(Object.isFrozen(CHALLENGER_RESPONSE_SCHEMA), true);
    assert.equal(Object.isFrozen(CHALLENGER_RESPONSE_SCHEMA.properties), true);
    assert.equal(Object.isFrozen(CHALLENGER_RESPONSE_SCHEMA.properties.findings.items), true);
    assert.equal(CHALLENGER_RESPONSE_SCHEMA.additionalProperties, false);
    assert.deepEqual(CHALLENGER_RESPONSE_SCHEMA.required, [
      "version",
      "summary",
      "findings",
      "resolutions",
    ]);
    assert.equal(CHALLENGER_RESPONSE_SCHEMA.properties.version.const, 1);
    assert.equal(
      CHALLENGER_RESPONSE_SCHEMA.properties.findings.items.properties.id.minLength,
      1,
    );

    const task1 = makeTask();
    const policy = makePolicy();
    const runnerBinding = makeBinding();
    const session = createSession({ id: "s1", assessmentId: "a1", task: task1, runnerBinding }).value;

    const r1Req = prepareReview({ session, task: task1, policy, runnerBinding });
    assert.equal(r1Req.ok, true);
    assert.equal(validateChallengerRequest(r1Req.value).ok, true);
    assert.notEqual(r1Req.value.responseSchema, CHALLENGER_RESPONSE_SCHEMA);
    assert.match(r1Req.value.instructions, /responseSchema/);
    assert.match(r1Req.value.instructions, /resolutions must be an empty array/);

    // Mutating returned request.responseSchema does not affect CHALLENGER_RESPONSE_SCHEMA or next request
    r1Req.value.responseSchema.additionalProperties = true;
    assert.equal(CHALLENGER_RESPONSE_SCHEMA.additionalProperties, false);
    const r1ReqAgain = prepareReview({ session, task: task1, policy, runnerBinding });
    assert.equal(r1ReqAgain.value.responseSchema.additionalProperties, false);

    // Round 2 instructions list prior finding IDs to avoid and open blocker IDs to resolve
    const applied1 = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [
          makeFinding({ id: "F1", severity: "blocking" }),
          makeFinding({ id: "F2", severity: "advisory" }),
        ],
      }),
    });
    assert.equal(applied1.ok, true);

    const task2 = makeTask({
      revision: "rev-2",
      body: "Line one of body.\nLine two of body.\nAdded edge-case rule.",
    });
    const r2Req = prepareReview({
      session: applied1.value.session,
      task: task2,
      policy,
      runnerBinding,
      answers: [makeAnswer({ findingId: "F1" })],
    });
    assert.equal(r2Req.ok, true);
    assert.equal(validateChallengerRequest(r2Req.value).ok, true);
    assert.match(r2Req.value.instructions, /F1, F2/);
    assert.match(r2Req.value.instructions, /open blocker ids: F1/);
    assert.match(r2Req.value.instructions, /changedText/);
  });

  it("handles clean, advisory-only, multi-round resolution, upheld carry-forward, changed-material, human-decision, and maxRounds exhaustion", () => {
    const task1 = makeTask();
    const policy = makePolicy({ maxRounds: 3 });
    const runnerBinding = makeBinding();

    // Clean round 1 -> ready
    const sClean = createSession({
      id: "s-clean",
      assessmentId: "a1",
      task: task1,
      runnerBinding,
    }).value;
    const cleanRes = applyReview({
      session: sClean,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse(),
    });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.value.verdict, "ready");
    assert.deepEqual(cleanRes.value.openBlockers, []);
    assert.equal(validateSession(cleanRes.value.session).ok, true);

    // Advisory-only round 1 -> ready
    const advRes = applyReview({
      session: sClean,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({ findings: [makeFinding({ id: "A1", severity: "advisory" })] }),
    });
    assert.equal(advRes.ok, true);
    assert.equal(advRes.value.verdict, "ready");

    // Multi-round: R1 blockers -> R2 upheld + new blocker on changed CRLF line -> R3 resolved/withdrawn -> ready
    const task1Crlf = makeTask({
      body: "Line one of body.\r\nLine two of body.",
      contextFiles: [
        { path: "docs/spec.md", sha256: DIGEST_A, content: "Spec line A\r\nSpec line B" },
      ],
    });
    const sMulti = createSession({
      id: "s-multi",
      assessmentId: "a1",
      task: task1Crlf,
      runnerBinding,
    }).value;
    const r1 = applyReview({
      session: sMulti,
      task: task1Crlf,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F2" })],
      }),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.value.verdict, "in-progress");
    assert.equal(r1.value.openBlockers.length, 2);

    const task2Crlf = makeTask({
      revision: "rev-2",
      body: "Line one of body.\r\nLine two of body.\r\nAdded edge-case rule.",
      contextFiles: [
        {
          path: "docs/spec.md",
          sha256: DIGEST_B,
          content: "Spec line A\r\nSpec line B\r\nNew spec clause.",
        },
      ],
    });
    const r2Answers = [
      makeAnswer({
        findingId: "F1",
        citation: { path: "task", quote: "Line two of body.\nAdded edge-case rule." },
      }),
      makeAnswer({
        findingId: "F2",
        citation: { path: "docs/spec.md", quote: "Spec line B\nNew spec clause." },
      }),
    ];
    const req2 = prepareReview({
      session: r1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r2Answers,
    });
    assert.equal(req2.ok, true);
    assert.deepEqual(req2.value.changedText, ["Added edge-case rule.", "New spec clause."]);
    assert.equal(req2.value.priorRounds.length, 1);
    assert.equal(req2.value.priorRounds[0].answers.length, 2);

    const r2 = applyReview({
      session: r1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r2Answers,
      response: makeResponse({
        findings: [
          makeFinding({
            id: "F3",
            severity: "blocking",
            quote: "Added edge-case rule.\r\nNew spec clause.",
          }),
        ],
        resolutions: [
          makeResolution({ findingId: "F1", status: "upheld", note: "Still incomplete." }),
          makeResolution({ findingId: "F2", status: "withdrawn", note: "Covered by spec." }),
        ],
      }),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.value.verdict, "in-progress");
    assert.deepEqual(
      r2.value.openBlockers.map((f) => f.id),
      ["F1", "F3"],
    );

    const r3Answers = [
      makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Added edge-case rule." } }),
      makeAnswer({
        findingId: "F3",
        citation: { path: "docs/spec.md", quote: "New spec clause." },
      }),
    ];
    const r3 = applyReview({
      session: r2.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r3Answers,
      response: makeResponse({
        resolutions: [
          makeResolution({ findingId: "F1", status: "resolved" }),
          makeResolution({ findingId: "F3", status: "resolved" }),
        ],
      }),
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.value.verdict, "ready");
    assert.deepEqual(r3.value.openBlockers, []);
    assert.equal(validateSession(r3.value.session).ok, true);

    // needsHumanDecision finding -> needs-input
    const humanFindingRes = applyReview({
      session: sClean,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [makeFinding({ id: "H1", severity: "advisory", needsHumanDecision: true })],
      }),
    });
    assert.equal(humanFindingRes.ok, true);
    assert.equal(humanFindingRes.value.verdict, "needs-input");

    // human-decision answer disposition -> needs-input even if resolutions clear blockers
    const humanAnsRes = applyReview({
      session: r1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: [
        makeAnswer({ findingId: "F1", disposition: "human-decision" }),
        makeAnswer({ findingId: "F2", disposition: "accepted" }),
      ],
      response: makeResponse({
        resolutions: [
          makeResolution({ findingId: "F1", status: "resolved" }),
          makeResolution({ findingId: "F2", status: "resolved" }),
        ],
      }),
    });
    assert.equal(humanAnsRes.ok, true);
    assert.equal(humanAnsRes.value.verdict, "needs-input");

    // maxRounds exhaustion with unresolved blockers -> needs-input
    const max1Res = applyReview({
      session: sClean,
      task: task1,
      policy: makePolicy({ maxRounds: 1 }),
      runnerBinding,
      response: makeResponse({ findings: [makeFinding({ id: "M1" })] }),
    });
    assert.equal(max1Res.ok, true);
    assert.equal(max1Res.value.verdict, "needs-input");
    assert.equal(max1Res.value.openBlockers.length, 1);
  });

  it("passes priorAssessments through unchanged via validateSession and never mutates frozen inputs", () => {
    const prior = [{ assessmentId: "a0", revision: "rev-0", verdict: "needs-input" }];
    const frozenInput = deepFreeze({
      id: "s-frozen",
      assessmentId: "a1",
      task: makeTask(),
      runnerBinding: makeBinding(),
      priorAssessments: prior,
    });
    const created = createSession(frozenInput);
    assert.equal(created.ok, true);
    assert.deepEqual(created.value.priorAssessments, prior);
    assert.notEqual(created.value.priorAssessments, prior);
    assert.equal(validateSession(created.value).ok, true);

    const frozenPrepInput = deepFreeze({
      session: created.value,
      task: makeTask(),
      policy: makePolicy(),
      runnerBinding: makeBinding(),
    });
    const prep = prepareReview(frozenPrepInput);
    assert.equal(prep.ok, true);

    const frozenApplyInput = deepFreeze({
      session: created.value,
      task: makeTask(),
      policy: makePolicy(),
      runnerBinding: makeBinding(),
      response: makeResponse({ findings: [makeFinding()] }),
    });
    const applied = applyReview(frozenApplyInput);
    assert.equal(applied.ok, true);
    assert.notEqual(applied.value.session, created.value);
    assert.notEqual(applied.value.openBlockers[0], applied.value.session.rounds[0].findings[0]);
  });

  it("enforces all refusal error codes, history invariants, citation checks, and disallowed new blockers", () => {
    const task1 = makeTask();
    const policy = makePolicy({ maxRounds: 3 });
    const runnerBinding = makeBinding();
    const session = createSession({ id: "s1", assessmentId: "a1", task: task1, runnerBinding }).value;

    // Input wrapper checks: UNKNOWN_PROPERTY, MISSING_FIELD, accessor INVALID_TYPE, hostile Proxy catch-all
    assert.equal(
      createSession({ id: "s", assessmentId: "a", task: task1, runnerBinding, extra: 1 }).code,
      "UNKNOWN_PROPERTY",
    );
    assert.equal(createSession({ assessmentId: "a", task: task1, runnerBinding }).code, "MISSING_FIELD");
    const accessorInput = { session, task: task1, policy, runnerBinding };
    Object.defineProperty(accessorInput, "task", {
      enumerable: true,
      get() {
        throw new Error("should not run");
      },
    });
    assert.equal(prepareReview(accessorInput).code, "INVALID_TYPE");

    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("boom");
        },
      },
    );
    const catchRes = applyReview(hostileProxy);
    assert.deepEqual(catchRes, {
      ok: false,
      code: "INVALID_TYPE",
      message: "unexpected input error",
    });

    // SESSION_TERMINAL
    const readySession = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse(),
    }).value.session;
    assert.equal(
      prepareReview({ session: readySession, task: task1, policy, runnerBinding }).code,
      "SESSION_TERMINAL",
    );
    assert.equal(
      applyReview({
        session: readySession,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse(),
      }).code,
      "SESSION_TERMINAL",
    );

    // RUNNER_BINDING_MISMATCH
    assert.equal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding: makeBinding({ identityDigest: DIGEST_B }),
      }).code,
      "RUNNER_BINDING_MISMATCH",
    );
    assert.equal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding: makeBinding({ type: "http" }),
      }).code,
      "RUNNER_BINDING_MISMATCH",
    );
    assert.equal(
      prepareReview({
        session,
        task: task1,
        policy: makePolicy({
          runner: {
            type: "http",
            endpoint: "https://api.example.com",
            model: "m",
            apiKeyEnv: "API_KEY",
          },
        }),
        runnerBinding,
      }).code,
      "RUNNER_BINDING_MISMATCH",
    );

    // TASK_ID_MISMATCH
    assert.equal(
      prepareReview({
        session,
        task: makeTask({ id: "other-task" }),
        policy,
        runnerBinding,
      }).code,
      "TASK_ID_MISMATCH",
    );

    // Prepare a valid 1-round session for subsequent tests
    const r1Session = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({ findings: [makeFinding({ id: "F1" })] }),
    }).value.session;

    // All 7 INVALID_SESSION_HISTORY conditions
    // (1) non-contiguous rounds
    assert.equal(
      prepareReview({
        session: { ...r1Session, rounds: [{ ...r1Session.rounds[0], round: 2 }] },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (2) taskSnapshot.id !== session.taskId
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            { ...r1Session.rounds[0], taskSnapshot: makeTask({ id: "wrong-id" }) },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (3) r.revision !== r.taskSnapshot.revision
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], revision: "rev-other" }],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (4) non-empty answers or resolutions in round 1
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], answers: [makeAnswer()] }],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], resolutions: [makeResolution()] }],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (5) duplicate Finding.id within/across rounds
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            { ...r1Session.rounds[0], findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F1" })] },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (6) missing / duplicate / unknown resolution coverage in round 2
    const badR2Base = {
      round: 2,
      revision: "rev-1",
      taskSnapshot: task1,
      findings: [],
      answers: [makeAnswer({ findingId: "F1" })],
    };
    assert.equal(
      prepareReview({
        session: { ...r1Session, rounds: [r1Session.rounds[0], { ...badR2Base, resolutions: [] }] },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            r1Session.rounds[0],
            { ...badR2Base, resolutions: [makeResolution({ findingId: "F1" }), makeResolution({ findingId: "F1" })] },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    assert.equal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            r1Session.rounds[0],
            { ...badR2Base, resolutions: [makeResolution({ findingId: "NOPE" })] },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );
    // (7) session.revision !== lastRound.revision
    assert.equal(
      prepareReview({
        session: { ...r1Session, revision: "rev-stale" },
        task: task1,
        policy,
        runnerBinding,
      }).code,
      "INVALID_SESSION_HISTORY",
    );

    // MAX_ROUNDS_EXCEEDED via smaller policy.maxRounds
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy: makePolicy({ maxRounds: 1 }),
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } })],
      }).code,
      "MAX_ROUNDS_EXCEEDED",
    );

    // UNEXPECTED_ANSWERS, DUPLICATE_ANSWER, UNKNOWN_FINDING_ID, MISSING_ANSWER
    assert.equal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } })],
      }).code,
      "UNEXPECTED_ANSWERS",
    );
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }).code,
      "DUPLICATE_ANSWER",
    );
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F99", citation: { path: "task", quote: "Line one of body." } })],
      }).code,
      "UNKNOWN_FINDING_ID",
    );
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [],
      }).code,
      "MISSING_ANSWER",
    );

    // UNRESOLVABLE_CITATION (missing file, absent from task, stale quote from prior revision)
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "missing.md", quote: "x" } })],
      }).code,
      "UNRESOLVABLE_CITATION",
    );
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "not present" } })],
      }).code,
      "UNRESOLVABLE_CITATION",
    );
    const task2Updated = makeTask({
      revision: "rev-2",
      body: "Completely rewritten body.",
    });
    assert.equal(
      prepareReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } })],
      }).code,
      "UNRESOLVABLE_CITATION",
    );

    // Response errors: DUPLICATE_FINDING_ID (within + across rounds), DUPLICATE_RESOLUTION, UNKNOWN_FINDING_ID, MISSING_RESOLUTION
    assert.equal(
      applyReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({ findings: [makeFinding({ id: "D1" }), makeFinding({ id: "D1" })] }),
      }).code,
      "DUPLICATE_FINDING_ID",
    );
    const validR2Ans = [
      makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Completely rewritten body." } }),
    ];
    assert.equal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          findings: [makeFinding({ id: "F1", severity: "advisory" })],
          resolutions: [makeResolution({ findingId: "F1" })],
        }),
      }).code,
      "DUPLICATE_FINDING_ID",
    );
    assert.equal(
      applyReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({ resolutions: [makeResolution({ findingId: "F1" })] }),
      }).code,
      "UNKNOWN_FINDING_ID",
    );
    assert.equal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          resolutions: [
            makeResolution({ findingId: "F1" }),
            makeResolution({ findingId: "F1" }),
          ],
        }),
      }).code,
      "DUPLICATE_RESOLUTION",
    );
    assert.equal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({ resolutions: [] }),
      }).code,
      "MISSING_RESOLUTION",
    );

    // DISALLOWED_NEW_BLOCKER: quoting unchanged text or when changedText is empty
    const disallowedUnchanged = applyReview({
      session: r1Session,
      task: task2Updated,
      policy,
      runnerBinding,
      answers: validR2Ans,
      response: makeResponse({
        findings: [makeFinding({ id: "F2", severity: "blocking", quote: "Implement readiness core" })],
        resolutions: [makeResolution({ findingId: "F1" })],
      }),
    });
    assert.equal(disallowedUnchanged.ok, false);
    assert.equal(disallowedUnchanged.code, "DISALLOWED_NEW_BLOCKER");

    const disallowedEmptyDiff = applyReview({
      session: r1Session,
      task: task1,
      policy,
      runnerBinding,
      answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } })],
      response: makeResponse({
        findings: [makeFinding({ id: "F2", severity: "blocking", quote: "Line one of body." })],
        resolutions: [makeResolution({ findingId: "F1" })],
      }),
    });
    assert.equal(disallowedEmptyDiff.ok, false);
    assert.equal(disallowedEmptyDiff.code, "DISALLOWED_NEW_BLOCKER");

    // Malformed ChallengerResponse passes through schema error code, never produces "ready"
    const malformed = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: { version: 1, summary: "bad", findings: [], resolutions: [], extra: true },
    });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, "UNKNOWN_PROPERTY");
  });
});
