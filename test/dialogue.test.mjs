import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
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

function assertRefusal(res, expectedCode) {
  assert.equal(res.ok, false, `expected refusal ${expectedCode}, got ok: true`);
  assert.equal(res.code, expectedCode);
  assert.equal(typeof res.message, "string");
  assert.equal(res.message.length > 0, true);
}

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

function assertDeeplyFrozenTree(value, seen = new Set()) {
  if (value && typeof value === "object") {
    assert.equal(Object.isFrozen(value), true, "expected every schema node to be frozen");
    assert.equal(seen.has(value), false, "expected tree-shaped schema with zero shared references");
    seen.add(value);
    for (const key of Object.keys(value)) {
      assertDeeplyFrozenTree(value[key], seen);
    }
  }
}

const ALLOWED_STATIC_IMPORT_RE =
  /^import\s+(?:\{[A-Za-z0-9_$,\s]*\}|[A-Za-z_$][A-Za-z0-9_$]*|\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'](\.\/[A-Za-z0-9_./-]+)["']\s*;/;
const ALLOWED_CORE_EXPORT_RE = /^export\s+(?:const|function|class|let|var|default)\b/;

function findCorePurityViolations(source) {
  const violations = [];
  for (const forbidden of [
    /\bfetch\b/,
    /\bprocess\b/,
    /\bDate\s*\.\s*now\b/,
    /\bMath\s*\.\s*random\b/,
    /\brequire\s*\(/,
  ]) {
    if (forbidden.test(source)) {
      violations.push(`forbidden reference ${forbidden}`);
    }
  }
  for (const match of source.matchAll(/\bimport\b/g)) {
    const slice = source.slice(match.index);
    if (!ALLOWED_STATIC_IMPORT_RE.test(slice)) {
      violations.push(`disallowed import at offset ${match.index}`);
    }
  }
  for (const match of source.matchAll(/\bexport\b/g)) {
    const slice = source.slice(match.index);
    if (!ALLOWED_CORE_EXPORT_RE.test(slice)) {
      violations.push(`disallowed export at offset ${match.index}`);
    }
  }
  return violations;
}

describe("pure readiness dialogue core", () => {
  it("enforces static core purity across all src/core/*.mjs modules, vm isolation, and deterministic outputs", () => {
    // Sanity checks on the static scanner
    for (const snippet of [
      'import "node:fs";',
      'import fs from "node:fs";',
      'import pkg from "some-pkg";',
      'export { x } from "node:path";',
      'await import("./x.mjs");',
      'require("node:fs");',
      'fetch("https://example.com");',
      "process.env.HOME;",
      "Date.now();",
      "Math.random();",
    ]) {
      assert.equal(
        findCorePurityViolations(snippet).length > 0,
        true,
        `expected purity scanner to reject: ${snippet}`,
      );
    }
    assert.equal(findCorePurityViolations('import { x } from "./schemas.mjs";').length, 0);

    const coreDirUrl = new URL("../src/core/", import.meta.url);
    const coreFiles = readdirSync(coreDirUrl)
      .filter((name) => name.endsWith(".mjs"))
      .sort();
    assert.deepEqual(coreFiles, ["dialogue.mjs", "diff.mjs", "schemas.mjs"]);

    for (const file of coreFiles) {
      const source = readFileSync(new URL(file, coreDirUrl), "utf8");
      assert.deepEqual(findCorePurityViolations(source), [], `${file} violated purity rules`);
    }

    // Runtime sandbox verification: core executes cleanly with no fetch/process/require and poisoned Date.now/Math.random
    const schemasSrc = readFileSync(new URL("schemas.mjs", coreDirUrl), "utf8").replace(
      /^export\s+/gm,
      "",
    );
    const dialogueSrc = readFileSync(new URL("dialogue.mjs", coreDirUrl), "utf8")
      .replace(
        /^import\s+\{([\s\S]*?)\}\s+from\s+["']\.\/schemas\.mjs["'];/m,
        "const {$1} = __schemas;",
      )
      .replace(/^export\s+/gm, "");
    const sandbox = vm.createContext({ URL });
    vm.runInContext(
      "Date.now = () => { throw new Error('Date.now forbidden'); }; Math.random = () => { throw new Error('Math.random forbidden'); };",
      sandbox,
    );
    const sandboxResult = vm.runInContext(
      `(() => {
        const __schemas = (() => {
          ${schemasSrc}
          return {
            SCHEMA_VERSION,
            validateAnswer,
            validateChallengerRequest,
            validateChallengerResponse,
            validatePolicy,
            validateRunnerBinding,
            validateSession,
            validateTaskSnapshot,
          };
        })();
        ${dialogueSrc}
        const task = ${JSON.stringify(makeTask())};
        const policy = ${JSON.stringify(makePolicy())};
        const runnerBinding = ${JSON.stringify(makeBinding())};
        const response = ${JSON.stringify(makeResponse())};
        const created = createSession({ id: "sb-1", assessmentId: "a1", task, runnerBinding });
        if (!created.ok) return { step: "createSession", res: created };
        const prep = prepareReview({ session: created.value, task, policy, runnerBinding });
        if (!prep.ok) return { step: "prepareReview", res: prep };
        const applied = applyReview({ session: created.value, task, policy, runnerBinding, response });
        return { ok: applied.ok, verdict: applied.ok ? applied.value.verdict : null };
      })()`,
      sandbox,
    );
    assert.equal(sandboxResult.ok, true);
    assert.equal(sandboxResult.verdict, "ready");

    // Runtime sandbox verification for diff.mjs (zero imports, poisoned Date.now/Math.random)
    const diffSrc = readFileSync(new URL("diff.mjs", coreDirUrl), "utf8").replace(
      /^export\s+/gm,
      "",
    );
    const diffSandboxResult = vm.runInContext(
      `(() => {
        ${diffSrc}
        const dl = diffLines("a\\nb", "a\\nc");
        const ud = unifiedDiff("a\\nb", "a\\nc");
        const at = addedText("a\\nb", "a\\nc");
        return { dl, ud, at };
      })()`,
      sandbox,
    );
    assert.equal(diffSandboxResult.dl.ok, true);
    assert.equal(diffSandboxResult.ud.ok, true);
    assert.equal(diffSandboxResult.at.ok, true);
    assert.equal(diffSandboxResult.at.value, "c");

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
    assertDeeplyFrozenTree(CHALLENGER_RESPONSE_SCHEMA);
    assert.deepEqual(CHALLENGER_RESPONSE_SCHEMA, {
      type: "object",
      additionalProperties: false,
      required: ["version", "summary", "findings", "resolutions"],
      properties: {
        version: { type: "integer", const: 1 },
        summary: { type: "string" },
        findings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "severity", "quote", "evidence", "consequence"],
            properties: {
              id: { type: "string", minLength: 1 },
              severity: { type: "string", enum: ["blocking", "advisory"] },
              quote: { type: "string", minLength: 1 },
              evidence: { type: "string", minLength: 1 },
              consequence: { type: "string", minLength: 1 },
              needsHumanDecision: { type: "boolean" },
              dimension: { type: "string", minLength: 1 },
              confidence: { type: "string", enum: ["high", "medium", "low"] },
            },
          },
        },
        resolutions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["findingId", "status", "note"],
            properties: {
              findingId: { type: "string", minLength: 1 },
              status: { type: "string", enum: ["resolved", "upheld", "withdrawn"] },
              note: { type: "string", minLength: 1 },
            },
          },
        },
      },
    });

    const task1 = makeTask();
    const policy = makePolicy();
    const runnerBinding = makeBinding();
    const session = createSession({ id: "s1", assessmentId: "a1", task: task1, runnerBinding }).value;

    const r1Req = prepareReview({ session, task: task1, policy, runnerBinding });
    assert.equal(r1Req.ok, true);
    assert.equal(validateChallengerRequest(r1Req.value).ok, true);
    assert.notEqual(r1Req.value.responseSchema, CHALLENGER_RESPONSE_SCHEMA);
    assert.notEqual(
      r1Req.value.responseSchema.properties.findings.items,
      CHALLENGER_RESPONSE_SCHEMA.properties.findings.items,
    );
    assert.match(
      r1Req.value.instructions,
      /return a single JSON object matching responseSchema \(version: 1, summary, findings, resolutions\)/,
    );
    assert.match(r1Req.value.instructions, /Every finding id must be unique within this response/);
    assert.match(r1Req.value.instructions, /On round 1, resolutions must be an empty array \[\]/);

    // Mutating nested fields in request.responseSchema does not affect CHALLENGER_RESPONSE_SCHEMA or next request
    r1Req.value.responseSchema.additionalProperties = true;
    r1Req.value.responseSchema.properties.findings.items.properties.id.minLength = 99;
    r1Req.value.responseSchema.properties.resolutions.items.required.push("extra");
    assert.equal(CHALLENGER_RESPONSE_SCHEMA.additionalProperties, false);
    assert.equal(
      CHALLENGER_RESPONSE_SCHEMA.properties.findings.items.properties.id.minLength,
      1,
    );
    assert.deepEqual(CHALLENGER_RESPONSE_SCHEMA.properties.resolutions.items.required, [
      "findingId",
      "status",
      "note",
    ]);
    const r1ReqAgain = prepareReview({ session, task: task1, policy, runnerBinding });
    assert.equal(r1ReqAgain.value.responseSchema.additionalProperties, false);
    assert.equal(
      r1ReqAgain.value.responseSchema.properties.findings.items.properties.id.minLength,
      1,
    );
    assert.deepEqual(r1ReqAgain.value.responseSchema.properties.resolutions.items.required, [
      "findingId",
      "status",
      "note",
    ]);

    // Round 2 instructions serialize prior finding IDs and open blocker IDs unambiguously as JSON arrays
    const applied1 = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [
          makeFinding({ id: "F1, A", severity: "blocking" }),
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
      answers: [makeAnswer({ findingId: "F1, A" })],
    });
    assert.equal(r2Req.ok, true);
    assert.equal(validateChallengerRequest(r2Req.value).ok, true);
    assert.match(
      r2Req.value.instructions,
      /return a single JSON object matching responseSchema \(version: 1, summary, findings, resolutions\)/,
    );
    assert.match(
      r2Req.value.instructions,
      /Every finding id must be unique and must not reuse any prior finding id \(prior finding ids: \["F1, A","F2"\]\)/,
    );
    assert.match(
      r2Req.value.instructions,
      /resolutions must contain exactly one entry \(resolved, upheld, or withdrawn\) for every open blocking finding id \(open blocker ids: \["F1, A"\]\)/,
    );
    assert.match(
      r2Req.value.instructions,
      /any new finding with severity "blocking" must quote text appearing verbatim in changedText/,
    );
  });

  it("handles clean, advisory-only, two-round ready, three-round upheld carry-forward, changed-material, human-decision, and maxRounds exhaustion", () => {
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

    // Two-round ready transition with valid task & context citations and resolved/withdrawn resolutions
    const task1Crlf = makeTask({
      body: "Line one of body.\r\nLine two of body.",
      contextFiles: [
        { path: "docs/spec.md", sha256: DIGEST_A, content: "Spec line A\r\nSpec line B" },
      ],
    });
    const sTwoRound = createSession({
      id: "s-two-round",
      assessmentId: "a1",
      task: task1Crlf,
      runnerBinding,
    }).value;
    const tr1 = applyReview({
      session: sTwoRound,
      task: task1Crlf,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F2" })],
      }),
    });
    assert.equal(tr1.ok, true);
    assert.equal(tr1.value.verdict, "in-progress");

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
    const tr2Ready = applyReview({
      session: tr1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r2Answers,
      response: makeResponse({
        resolutions: [
          makeResolution({ findingId: "F1", status: "resolved", note: "Clarified in body." }),
          makeResolution({ findingId: "F2", status: "withdrawn", note: "Covered by spec." }),
        ],
      }),
    });
    assert.equal(tr2Ready.ok, true);
    assert.equal(tr2Ready.value.verdict, "ready");
    assert.deepEqual(tr2Ready.value.openBlockers, []);
    assert.equal(validateSession(tr2Ready.value.session).ok, true);

    // Three-round journey: R2 upheld + new blocker on changed CRLF line -> R3 request priorRounds mapping -> R3 ready
    const req2 = prepareReview({
      session: tr1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r2Answers,
    });
    assert.equal(req2.ok, true);
    assert.deepEqual(req2.value.changedText, ["Added edge-case rule.", "New spec clause."]);
    assert.deepEqual(req2.value.priorRounds, [
      {
        round: 1,
        revision: "rev-1",
        findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F2" })],
        answers: r2Answers,
      },
    ]);

    const r2NewFinding = makeFinding({
      id: "F3",
      severity: "blocking",
      quote: "Added edge-case rule.\r\nNew spec clause.",
    });
    const r2 = applyReview({
      session: tr1.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r2Answers,
      response: makeResponse({
        findings: [r2NewFinding],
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
      makeAnswer({
        findingId: "F1",
        explanation: "Round 3 updated explanation for F1.",
        citation: { path: "task", quote: "Added edge-case rule." },
      }),
      makeAnswer({
        findingId: "F3",
        explanation: "Round 3 explanation for F3.",
        citation: { path: "docs/spec.md", quote: "New spec clause." },
      }),
    ];
    const req3 = prepareReview({
      session: r2.value.session,
      task: task2Crlf,
      policy,
      runnerBinding,
      answers: r3Answers,
    });
    assert.equal(req3.ok, true);
    assert.equal(validateChallengerRequest(req3.value).ok, true);
    assert.deepEqual(req3.value.priorRounds, [
      {
        round: 1,
        revision: "rev-1",
        findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F2" })],
        answers: r2Answers,
      },
      {
        round: 2,
        revision: "rev-2",
        findings: [r2NewFinding],
        answers: r3Answers,
      },
    ]);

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
      session: tr1.value.session,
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

  it("validates priorAssessments, defaults null priorAssessments to [], and returns deeply independent copies across all functions", () => {
    const nullPriorRes = createSession({
      id: "s-null-prior",
      assessmentId: "a1",
      task: makeTask(),
      runnerBinding: makeBinding(),
      priorAssessments: null,
    });
    assert.equal(nullPriorRes.ok, true);
    assert.deepEqual(nullPriorRes.value.priorAssessments, []);

    assertRefusal(
      createSession({
        id: "s-bad-prior",
        assessmentId: "a1",
        task: makeTask(),
        runnerBinding: makeBinding(),
        priorAssessments: [{ assessmentId: "a0", revision: "rev-0", verdict: "bogus" }],
      }),
      "INVALID_VALUE",
    );
    assertRefusal(
      createSession({
        id: "s-bad-prior-2",
        assessmentId: "a1",
        task: makeTask(),
        runnerBinding: makeBinding(),
        priorAssessments: [{ assessmentId: "a0", revision: "rev-0", verdict: "ready", extra: 1 }],
      }),
      "UNKNOWN_PROPERTY",
    );

    // Frozen input non-mutation across createSession, prepareReview (R1 & R2), and applyReview (R1 & R2)
    const prior = [{ assessmentId: "a0", revision: "rev-0", verdict: "needs-input" }];
    const frozenCreated = createSession(
      deepFreeze({
        id: "s-frozen",
        assessmentId: "a1",
        task: makeTask(),
        runnerBinding: makeBinding(),
        priorAssessments: prior,
      }),
    );
    assert.equal(frozenCreated.ok, true);
    assert.deepEqual(frozenCreated.value.priorAssessments, prior);
    assert.equal(validateSession(frozenCreated.value).ok, true);

    const frozenPrep1 = prepareReview(
      deepFreeze({
        session: frozenCreated.value,
        task: makeTask(),
        policy: makePolicy(),
        runnerBinding: makeBinding(),
      }),
    );
    assert.equal(frozenPrep1.ok, true);

    const frozenApply1 = applyReview(
      deepFreeze({
        session: frozenCreated.value,
        task: makeTask(),
        policy: makePolicy(),
        runnerBinding: makeBinding(),
        response: makeResponse({ findings: [makeFinding({ id: "F1" })] }),
      }),
    );
    assert.equal(frozenApply1.ok, true);

    const frozenTask2 = makeTask({
      revision: "rev-2",
      body: "Line one of body.\nAdded edge-case rule.",
    });
    const frozenAns2 = [
      makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Added edge-case rule." } }),
    ];
    const frozenPrep2 = prepareReview(
      deepFreeze({
        session: frozenApply1.value.session,
        task: frozenTask2,
        policy: makePolicy(),
        runnerBinding: makeBinding(),
        answers: frozenAns2,
      }),
    );
    assert.equal(frozenPrep2.ok, true);

    const frozenApply2 = applyReview(
      deepFreeze({
        session: frozenApply1.value.session,
        task: frozenTask2,
        policy: makePolicy(),
        runnerBinding: makeBinding(),
        answers: frozenAns2,
        response: makeResponse({ resolutions: [makeResolution({ findingId: "F1" })] }),
      }),
    );
    assert.equal(frozenApply2.ok, true);
    assert.equal(frozenApply2.value.verdict, "ready");

    // Two-way deep independence across createSession, prepareReview, and follow-up applyReview
    const mutTask = makeTask();
    const mutBinding = makeBinding();
    const mutPrior = [{ assessmentId: "a0", revision: "rev-0", verdict: "needs-input" }];
    const created = createSession({
      id: "s-indep",
      assessmentId: "a1",
      task: mutTask,
      runnerBinding: mutBinding,
      priorAssessments: mutPrior,
    });
    assert.equal(created.ok, true);
    mutTask.contextFiles[0].content = "mutated-task";
    mutBinding.identityDigest = DIGEST_B;
    mutPrior[0].verdict = "failed";
    assert.equal(created.value.runnerBinding.identityDigest, DIGEST_A);
    assert.equal(created.value.priorAssessments[0].verdict, "needs-input");

    const mutPolicy = makePolicy();
    const freshTask1 = makeTask();
    const freshBinding = makeBinding();
    const mutResp1 = makeResponse({ findings: [makeFinding({ id: "F1" })] });
    const app1 = applyReview({
      session: created.value,
      task: freshTask1,
      policy: mutPolicy,
      runnerBinding: freshBinding,
      response: mutResp1,
    });
    assert.equal(app1.ok, true);
    freshTask1.contextFiles[0].content = "mutated-after-apply";
    mutResp1.findings[0].quote = "mutated-finding";
    assert.equal(app1.value.session.rounds[0].taskSnapshot.contextFiles[0].content, "Spec line A\nSpec line B");
    assert.equal(app1.value.session.rounds[0].findings[0].quote, "Line one of body.");
    assert.equal(app1.value.openBlockers[0].quote, "Line one of body.");
    app1.value.openBlockers[0].quote = "mutated-open-blocker";
    assert.equal(app1.value.session.rounds[0].findings[0].quote, "Line one of body.");

    const mutTask2 = makeTask({ revision: "rev-2", body: "Line one of body.\nAdded edge-case rule." });
    const mutAnswers = [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Added edge-case rule." } })];
    const prep2 = prepareReview({
      session: app1.value.session,
      task: mutTask2,
      policy: mutPolicy,
      runnerBinding: freshBinding,
      answers: mutAnswers,
    });
    assert.equal(prep2.ok, true);
    mutTask2.contextFiles[0].content = "mutated-after-prep";
    mutPolicy.rules.push("mutated-rule");
    mutAnswers[0].citation.quote = "mutated-citation";
    assert.equal(prep2.value.task.contextFiles[0].content, "Spec line A\nSpec line B");
    assert.deepEqual(prep2.value.policyRules, ["Every finding must cite evidence."]);
    assert.equal(prep2.value.priorRounds[0].answers[0].citation.quote, "Added edge-case rule.");
    assert.notEqual(prep2.value.priorRounds[0].findings[0], app1.value.session.rounds[0].findings[0]);

    // Follow-up applyReview deep independence for existing history, priorAssessments, answers, and resolutions
    const r2Task = makeTask({ revision: "rev-2", body: "Line one of body.\nAdded edge-case rule." });
    const r2Ans = [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Added edge-case rule." } })];
    const r2Resp = makeResponse({
      resolutions: [makeResolution({ findingId: "F1", status: "resolved", note: "Verified." })],
    });
    const app2 = applyReview({
      session: app1.value.session,
      task: r2Task,
      policy: makePolicy(),
      runnerBinding: freshBinding,
      answers: r2Ans,
      response: r2Resp,
    });
    assert.equal(app2.ok, true);
    app1.value.session.priorAssessments[0].verdict = "failed";
    app1.value.session.rounds[0].findings[0].quote = "mutated-r1-finding";
    app1.value.session.rounds[0].taskSnapshot.contextFiles[0].content = "mutated-r1-file";
    r2Ans[0].citation.quote = "mutated-r2-answer";
    r2Resp.resolutions[0].note = "mutated-r2-resolution";
    assert.equal(app2.value.session.priorAssessments[0].verdict, "needs-input");
    assert.equal(app2.value.session.rounds[0].findings[0].quote, "Line one of body.");
    assert.equal(app2.value.session.rounds[0].taskSnapshot.contextFiles[0].content, "Spec line A\nSpec line B");
    assert.equal(app2.value.session.rounds[1].answers[0].citation.quote, "Added edge-case rule.");
    assert.equal(app2.value.session.rounds[1].resolutions[0].note, "Verified.");
  });

  it("enforces all refusal error codes, history invariants, citation checks, precedence, and disallowed new blockers", () => {
    const task1 = makeTask();
    const policy = makePolicy({ maxRounds: 3 });
    const runnerBinding = makeBinding();
    const session = createSession({ id: "s1", assessmentId: "a1", task: task1, runnerBinding }).value;

    // Input wrapper checks: UNKNOWN_PROPERTY, MISSING_FIELD, accessor INVALID_TYPE (without invoking getter), hostile Proxy catch-all
    assertRefusal(
      createSession({ id: "s", assessmentId: "a", task: task1, runnerBinding, extra: 1 }),
      "UNKNOWN_PROPERTY",
    );
    assertRefusal(
      createSession({ assessmentId: "a", task: task1, runnerBinding }),
      "MISSING_FIELD",
    );
    let getterCalled = false;
    const accessorInput = { session, task: task1, policy, runnerBinding };
    Object.defineProperty(accessorInput, "task", {
      enumerable: true,
      get() {
        getterCalled = true;
        throw new Error("should not run");
      },
    });
    const accessorRes = prepareReview(accessorInput);
    assertRefusal(accessorRes, "INVALID_TYPE");
    assert.equal(getterCalled, false);
    assert.match(accessorRes.message, /accessor/);

    // Non-enumerable optional accessors -> INVALID_TYPE without invoking getter
    let priorGetterCalled = false;
    const nonEnumPriorInput = { id: "s", assessmentId: "a", task: task1, runnerBinding };
    Object.defineProperty(nonEnumPriorInput, "priorAssessments", {
      enumerable: false,
      get() {
        priorGetterCalled = true;
        return [];
      },
    });
    const nonEnumPriorRes = createSession(nonEnumPriorInput);
    assertRefusal(nonEnumPriorRes, "INVALID_TYPE");
    assert.equal(priorGetterCalled, false);

    let answersGetterCalled = false;
    const nonEnumAnswersInput = { session, task: task1, policy, runnerBinding };
    Object.defineProperty(nonEnumAnswersInput, "answers", {
      enumerable: false,
      get() {
        answersGetterCalled = true;
        return [];
      },
    });
    const nonEnumAnswersRes = prepareReview(nonEnumAnswersInput);
    assertRefusal(nonEnumAnswersRes, "INVALID_TYPE");
    assert.equal(answersGetterCalled, false);

    // Non-enumerable required key -> MISSING_FIELD
    const nonEnumReqInput = { assessmentId: "a", task: task1, runnerBinding };
    Object.defineProperty(nonEnumReqInput, "id", {
      enumerable: false,
      value: "s-hidden",
    });
    assertRefusal(createSession(nonEnumReqInput), "MISSING_FIELD");

    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("boom");
        },
      },
    );
    assert.deepEqual(applyReview(hostileProxy), {
      ok: false,
      code: "INVALID_TYPE",
      message: "unexpected input error",
    });

    // SESSION_TERMINAL for both "ready" and "needs-input" sessions
    const readySession = applyReview({
      session,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse(),
    }).value.session;
    assertRefusal(
      prepareReview({ session: readySession, task: task1, policy, runnerBinding }),
      "SESSION_TERMINAL",
    );
    assertRefusal(
      applyReview({
        session: readySession,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse(),
      }),
      "SESSION_TERMINAL",
    );

    const needsInputSession = applyReview({
      session,
      task: task1,
      policy: makePolicy({ maxRounds: 1 }),
      runnerBinding,
      response: makeResponse({ findings: [makeFinding({ id: "NI1" })] }),
    }).value.session;
    assert.equal(needsInputSession.verdict, "needs-input");
    assertRefusal(
      prepareReview({ session: needsInputSession, task: task1, policy, runnerBinding }),
      "SESSION_TERMINAL",
    );
    assertRefusal(
      applyReview({
        session: needsInputSession,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse(),
      }),
      "SESSION_TERMINAL",
    );

    // RUNNER_BINDING_MISMATCH
    assertRefusal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding: makeBinding({ identityDigest: DIGEST_B }),
      }),
      "RUNNER_BINDING_MISMATCH",
    );
    assertRefusal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding: makeBinding({ type: "http" }),
      }),
      "RUNNER_BINDING_MISMATCH",
    );
    assertRefusal(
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
      }),
      "RUNNER_BINDING_MISMATCH",
    );

    // TASK_ID_MISMATCH
    assertRefusal(
      prepareReview({
        session,
        task: makeTask({ id: "other-task" }),
        policy,
        runnerBinding,
      }),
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
    assertRefusal(
      prepareReview({
        session: { ...r1Session, rounds: [{ ...r1Session.rounds[0], round: 2 }] },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    // (2) taskSnapshot.id !== session.taskId
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], taskSnapshot: makeTask({ id: "wrong-id" }) }],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    // (3) r.revision !== r.taskSnapshot.revision (session.revision matches r.revision so snapshot check is isolated)
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          revision: "rev-other",
          rounds: [{ ...r1Session.rounds[0], revision: "rev-other" }],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    // (4) non-empty answers or resolutions in round 1
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], answers: [makeAnswer()] }],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [{ ...r1Session.rounds[0], resolutions: [makeResolution()] }],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    // (5) duplicate Finding.id within Round 1 AND across rounds (Round 2 reusing Round 1's F1)
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            {
              ...r1Session.rounds[0],
              findings: [makeFinding({ id: "F1" }), makeFinding({ id: "F1" })],
            },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            r1Session.rounds[0],
            {
              round: 2,
              revision: "rev-1",
              taskSnapshot: task1,
              findings: [makeFinding({ id: "F1", severity: "advisory" })],
              answers: [makeAnswer({ findingId: "F1" })],
              resolutions: [makeResolution({ findingId: "F1", status: "upheld" })],
            },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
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
    assertRefusal(
      prepareReview({
        session: { ...r1Session, rounds: [r1Session.rounds[0], { ...badR2Base, resolutions: [] }] },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            r1Session.rounds[0],
            {
              ...badR2Base,
              resolutions: [
                makeResolution({ findingId: "F1" }),
                makeResolution({ findingId: "F1" }),
              ],
            },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    assertRefusal(
      prepareReview({
        session: {
          ...r1Session,
          rounds: [
            r1Session.rounds[0],
            {
              ...badR2Base,
              resolutions: [
                makeResolution({ findingId: "F1" }),
                makeResolution({ findingId: "NOPE" }),
              ],
            },
          ],
        },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );
    // (7) session.revision !== lastRound.revision
    assertRefusal(
      prepareReview({
        session: { ...r1Session, revision: "rev-stale" },
        task: task1,
        policy,
        runnerBinding,
      }),
      "INVALID_SESSION_HISTORY",
    );

    // MAX_ROUNDS_EXCEEDED via smaller policy.maxRounds
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy: makePolicy({ maxRounds: 1 }),
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }),
      "MAX_ROUNDS_EXCEEDED",
    );

    // UNEXPECTED_ANSWERS, DUPLICATE_ANSWER (including precedence over UNKNOWN_FINDING_ID), UNKNOWN_FINDING_ID, MISSING_ANSWER
    assertRefusal(
      prepareReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }),
      "UNEXPECTED_ANSWERS",
    );
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F99", citation: { path: "task", quote: "Line one of body." } }),
          makeAnswer({ findingId: "F99", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }),
      "DUPLICATE_ANSWER",
    );
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F99", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }),
      "UNKNOWN_FINDING_ID",
    );
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [],
      }),
      "MISSING_ANSWER",
    );

    // UNRESOLVABLE_CITATION (missing file, absent from task, stale quote from prior revision)
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "missing.md", quote: "x" } })],
      }),
      "UNRESOLVABLE_CITATION",
    );
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [makeAnswer({ findingId: "F1", citation: { path: "task", quote: "not present" } })],
      }),
      "UNRESOLVABLE_CITATION",
    );
    const task2Updated = makeTask({
      revision: "rev-2",
      body: "Completely rewritten body.",
    });
    assertRefusal(
      prepareReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
        ],
      }),
      "UNRESOLVABLE_CITATION",
    );

    // Response errors: DUPLICATE_FINDING_ID (within + across rounds), DUPLICATE_RESOLUTION (precedence over UNKNOWN_FINDING_ID), UNKNOWN_FINDING_ID (Round 1 + follow-up), MISSING_RESOLUTION
    assertRefusal(
      applyReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({ findings: [makeFinding({ id: "D1" }), makeFinding({ id: "D1" })] }),
      }),
      "DUPLICATE_FINDING_ID",
    );
    const validR2Ans = [
      makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Completely rewritten body." } }),
    ];
    assertRefusal(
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
      }),
      "DUPLICATE_FINDING_ID",
    );
    assertRefusal(
      applyReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({ resolutions: [makeResolution({ findingId: "F1" })] }),
      }),
      "UNKNOWN_FINDING_ID",
    );
    assertRefusal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          resolutions: [
            makeResolution({ findingId: "F1" }),
            makeResolution({ findingId: "F999" }),
          ],
        }),
      }),
      "UNKNOWN_FINDING_ID",
    );
    assertRefusal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          resolutions: [
            makeResolution({ findingId: "F999" }),
            makeResolution({ findingId: "F999" }),
          ],
        }),
      }),
      "DUPLICATE_RESOLUTION",
    );
    assertRefusal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({ resolutions: [] }),
      }),
      "MISSING_RESOLUTION",
    );

    // DISALLOWED_NEW_BLOCKER: quoting unchanged text or when changedText is empty
    assertRefusal(
      applyReview({
        session: r1Session,
        task: task2Updated,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          findings: [makeFinding({ id: "F2", severity: "blocking", quote: "Implement readiness core" })],
          resolutions: [makeResolution({ findingId: "F1" })],
        }),
      }),
      "DISALLOWED_NEW_BLOCKER",
    );
    assertRefusal(
      applyReview({
        session: r1Session,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          makeAnswer({ findingId: "F1", citation: { path: "task", quote: "Line one of body." } }),
        ],
        response: makeResponse({
          findings: [makeFinding({ id: "F2", severity: "blocking", quote: "Line one of body." })],
          resolutions: [makeResolution({ findingId: "F1" })],
        }),
      }),
      "DISALLOWED_NEW_BLOCKER",
    );

    // Malformed ChallengerResponse passes through schema error code, never produces "ready"
    assertRefusal(
      applyReview({
        session,
        task: task1,
        policy,
        runnerBinding,
        response: { version: 1, summary: "bad", findings: [], resolutions: [], extra: true },
      }),
      "UNKNOWN_PROPERTY",
    );
  });

  it("exposes optional dimension/confidence in CHALLENGER_RESPONSE_SCHEMA and preserves dimension, confidence, and deep-copied humanDecision across priorRounds and openBlockers", () => {
    const itemSchema = CHALLENGER_RESPONSE_SCHEMA.properties.findings.items;
    assert.deepEqual(itemSchema.required, ["id", "severity", "quote", "evidence", "consequence"]);
    assert.deepEqual(itemSchema.properties.dimension, { type: "string", minLength: 1 });
    assert.deepEqual(itemSchema.properties.confidence, {
      type: "string",
      enum: ["high", "medium", "low"],
    });

    const task = makeTask();
    const policy = makePolicy();
    const runnerBinding = makeBinding();
    const s0 = createSession({ id: "s-ext", assessmentId: "a1", task, runnerBinding }).value;

    const f1 = makeFinding({
      id: "F1",
      severity: "blocking",
      dimension: "decision-closure",
      confidence: "high",
    });
    const r1 = applyReview({
      session: s0,
      task,
      policy,
      runnerBinding,
      response: makeResponse({ findings: [f1] }),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.value.openBlockers[0].dimension, "decision-closure");
    assert.equal(r1.value.openBlockers[0].confidence, "high");

    // Round 2 prepareReview carries dimension/confidence in priorRounds
    const r2Ans = [
      {
        findingId: "F1",
        disposition: "human-decision",
        explanation: "Needs product call.",
        humanDecision: { question: "Pick?", options: ["A", "B"], default: "A" },
      },
    ];
    const r2Prep = prepareReview({
      session: r1.value.session,
      task,
      policy,
      runnerBinding,
      answers: r2Ans,
    });
    assert.equal(r2Prep.ok, true);
    assert.equal(r2Prep.value.priorRounds[0].findings[0].dimension, "decision-closure");
    assert.equal(r2Prep.value.priorRounds[0].findings[0].confidence, "high");

    // Apply round 2 with humanDecision answer and verify round 3 priorRounds deep-copies humanDecision
    const r2Apply = applyReview({
      session: r1.value.session,
      task,
      policy,
      runnerBinding,
      answers: r2Ans,
      response: makeResponse({
        resolutions: [makeResolution({ findingId: "F1", status: "upheld", note: "waiting" })],
      }),
    });
    assert.equal(r2Apply.ok, true);
    assert.equal(r2Apply.value.verdict, "needs-input");
    assert.deepEqual(r2Apply.value.session.rounds[1].answers[0].humanDecision, {
      question: "Pick?",
      options: ["A", "B"],
      default: "A",
    });

    // Also verify cloneAnswer in prepareReview when an earlier round already has a humanDecision answer (synthetic in-progress session)
    const inProgWithHd = {
      ...r2Apply.value.session,
      verdict: "in-progress",
    };
    const r3Prep = prepareReview({
      session: inProgWithHd,
      task,
      policy,
      runnerBinding,
      answers: [{ findingId: "F1", disposition: "rejected", explanation: "nope" }],
    });
    assert.equal(r3Prep.ok, true);
    assert.deepEqual(r3Prep.value.priorRounds[0].answers[0].humanDecision, {
      question: "Pick?",
      options: ["A", "B"],
      default: "A",
    });
    // Mutating returned priorRounds humanDecision.options does not mutate input session
    r3Prep.value.priorRounds[0].answers[0].humanDecision.options.push("MUTATED");
    assert.deepEqual(inProgWithHd.rounds[1].answers[0].humanDecision.options, ["A", "B"]);
  });

  it("enforces optional Policy guards (UNCHANGED_TASK_ON_ACCEPT, MISSING_SOURCE_CITATION, INVALID_FINDING_DIMENSION) with exact precedence", () => {
    const task1 = makeTask({ revision: "rev-1" });
    const task2 = makeTask({
      revision: "rev-2",
      body: "Line one of body.\nLine two of body.\nAdded clarification line.",
    });
    const runnerBinding = makeBinding();
    const policy = makePolicy({
      dimensions: ["decision-closure", "decisive-proof"],
      requireSourceCitation: true,
      requireRevisionChangeOnAccept: true,
    });
    const s0 = createSession({ id: "s-guards", assessmentId: "a1", task: task1, runnerBinding }).value;

    // prepareReview surfaces policy.dimensions in instructions (and omits it when absent)
    const p1 = prepareReview({ session: s0, task: task1, policy, runnerBinding });
    assert.equal(p1.ok, true);
    assert.equal(
      p1.value.instructions.includes(
        "Every blocking finding must include a dimension from: decision-closure, decisive-proof.",
      ),
      true,
    );
    const pNoDims = prepareReview({
      session: s0,
      task: task1,
      policy: makePolicy(),
      runnerBinding,
    });
    assert.equal(pNoDims.ok, true);
    assert.equal(pNoDims.value.instructions.includes("must include a dimension from:"), false);

    // INVALID_FINDING_DIMENSION on round 1: missing or disallowed dimension on blocking finding refused
    assertRefusal(
      applyReview({
        session: s0,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({ findings: [makeFinding({ id: "F1", severity: "blocking" })] }),
      }),
      "INVALID_FINDING_DIMENSION",
    );
    assertRefusal(
      applyReview({
        session: s0,
        task: task1,
        policy,
        runnerBinding,
        response: makeResponse({
          findings: [makeFinding({ id: "F1", severity: "blocking", dimension: "other" })],
        }),
      }),
      "INVALID_FINDING_DIMENSION",
    );

    // Advisory findings are NOT restricted by policy.dimensions (may omit dimension or use "other")
    const r1 = applyReview({
      session: s0,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [
          makeFinding({ id: "F1", severity: "blocking", dimension: "decision-closure" }),
          makeFinding({ id: "F2", severity: "advisory" }),
          makeFinding({ id: "F3", severity: "advisory", dimension: "other" }),
        ],
      }),
    });
    assert.equal(r1.ok, true);
    const s1 = r1.value.session;

    // UNCHANGED_TASK_ON_ACCEPT when requireRevisionChangeOnAccept: true and revision unchanged
    assertRefusal(
      prepareReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          {
            findingId: "F1",
            disposition: "accepted",
            explanation: "Updated.",
            citation: { path: "task", quote: "DOES_NOT_EXIST" },
          },
        ],
      }),
      "UNCHANGED_TASK_ON_ACCEPT", // also proves UNCHANGED_TASK_ON_ACCEPT precedes UNRESOLVABLE_CITATION
    );

    // Allowed when revision changed
    const acceptChanged = prepareReview({
      session: s1,
      task: task2,
      policy,
      runnerBinding,
      answers: [
        {
          findingId: "F1",
          disposition: "accepted",
          explanation: "Added clarification.",
          citation: { path: "task", quote: "Added clarification line." },
        },
      ],
    });
    assert.equal(acceptChanged.ok, true);

    // Allowed when flag is false or omitted
    for (const offPolicy of [makePolicy({ requireRevisionChangeOnAccept: false }), makePolicy()]) {
      assert.equal(
        prepareReview({
          session: s1,
          task: task1,
          policy: offPolicy,
          runnerBinding,
          answers: [{ findingId: "F1", disposition: "accepted", explanation: "ok" }],
        }).ok,
        true,
      );
    }

    // MISSING_SOURCE_CITATION when rejected lacks both citation and file:line
    assertRefusal(
      prepareReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: [{ findingId: "F1", disposition: "rejected", explanation: "Already handled." }],
      }),
      "MISSING_SOURCE_CITATION",
    );

    // Allowed when requireSourceCitation is false or omitted
    for (const offPolicy of [makePolicy({ requireSourceCitation: false }), makePolicy()]) {
      assert.equal(
        prepareReview({
          session: s1,
          task: task1,
          policy: offPolicy,
          runnerBinding,
          answers: [{ findingId: "F1", disposition: "rejected", explanation: "Already handled." }],
        }).ok,
        true,
      );
    }

    // Allowed when explanation contains file:line
    assert.equal(
      prepareReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          {
            findingId: "F1",
            disposition: "rejected",
            explanation: "Already handled in src/core/dialogue.mjs:42.",
          },
        ],
      }).ok,
      true,
    );

    // Allowed when structured citation is present
    assert.equal(
      prepareReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          {
            findingId: "F1",
            disposition: "rejected",
            explanation: "Already in task.",
            citation: { path: "task", quote: "Line one of body." },
          },
        ],
      }).ok,
      true,
    );

    // Precedence: UNCHANGED_TASK_ON_ACCEPT precedes MISSING_SOURCE_CITATION (2 open blockers)
    const r1Two = applyReview({
      session: s0,
      task: task1,
      policy,
      runnerBinding,
      response: makeResponse({
        findings: [
          makeFinding({ id: "B1", severity: "blocking", dimension: "decision-closure" }),
          makeFinding({ id: "B2", severity: "blocking", dimension: "decisive-proof" }),
        ],
      }),
    }).value.session;
    assertRefusal(
      prepareReview({
        session: r1Two,
        task: task1,
        policy,
        runnerBinding,
        answers: [
          { findingId: "B1", disposition: "rejected", explanation: "no source" },
          { findingId: "B2", disposition: "accepted", explanation: "no change" },
        ],
      }),
      "UNCHANGED_TASK_ON_ACCEPT",
    );

    // Precedence: MISSING_RESOLUTION precedes INVALID_FINDING_DIMENSION which precedes DISALLOWED_NEW_BLOCKER
    const validR2Ans = [
      {
        findingId: "F1",
        disposition: "rejected",
        explanation: "See src/core/dialogue.mjs:42.",
      },
    ];
    assertRefusal(
      applyReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          findings: [makeFinding({ id: "F4", severity: "blocking", quote: "Line one of body." })],
          resolutions: [],
        }),
      }),
      "MISSING_RESOLUTION",
    );
    assertRefusal(
      applyReview({
        session: s1,
        task: task1,
        policy,
        runnerBinding,
        answers: validR2Ans,
        response: makeResponse({
          findings: [makeFinding({ id: "F4", severity: "blocking", quote: "Line one of body." })],
          resolutions: [makeResolution({ findingId: "F1" })],
        }),
      }),
      "INVALID_FINDING_DIMENSION",
    );
  });
});
