import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import {
  DEFAULT_MAX_ROUNDS,
  DEFAULT_TIMEOUT_SECONDS,
  ENV_VAR_NAME_PATTERN,
  FINDING_CONFIDENCES,
  MAX_RESPONSE_SCHEMA_DEPTH,
  SCHEMA_VERSION,
  SHA256_HEX_PATTERN,
  SOURCE_LOCATION_PATTERN,
  validateAnswer,
  validateChallengerRequest,
  validateChallengerResponse,
  validateFinding,
  validatePolicy,
  validateResolution,
  validateRunnerBinding,
  validateSession,
  validateTaskSnapshot,
  validateVerdict,
} from "../src/index.mjs";

const VALID_SHA = "a".repeat(64);
const VALID_SHA_2 = "0123456789abcdef".repeat(4);

function makeTaskSnapshot(overrides = {}) {
  return {
    version: 1,
    id: "task-42",
    revision: "rev-1",
    title: "Add closed schemas",
    body: "Validate every protocol payload.",
    contextFiles: [{ path: "docs/spec.md", sha256: VALID_SHA, content: "spec body" }],
    ...overrides,
  };
}

function makeFinding(overrides = {}) {
  return {
    id: "F1",
    severity: "blocking",
    quote: "Validate every protocol payload.",
    evidence: "Schema rules were missing.",
    consequence: "Malformed payloads could slip through.",
    ...overrides,
  };
}

function makeAnswer(overrides = {}) {
  return {
    findingId: "F1",
    disposition: "accepted",
    explanation: "Added strict closed-schema validators.",
    citation: { path: "docs/spec.md", quote: "spec body" },
    ...overrides,
  };
}

function makeResolution(overrides = {}) {
  return {
    findingId: "F1",
    status: "resolved",
    note: "Verified in updated specification.",
    ...overrides,
  };
}

function makeCommandPolicy(overrides = {}) {
  return {
    version: 1,
    rules: ["Reject unknown properties"],
    runner: {
      type: "command",
      executable: "node",
      args: ["runner.mjs"],
      envAllowlist: ["PATH", "HOME"],
      secretEnvNames: ["API_TOKEN"],
    },
    ...overrides,
  };
}

function makeHttpPolicy(overrides = {}) {
  return {
    version: 1,
    maxRounds: 5,
    rules: [],
    runner: {
      type: "http",
      endpoint: "https://api.example.com",
      model: "gpt-4.1",
      apiKeyEnv: "OPENAI_API_KEY",
      timeoutSeconds: 120,
    },
    ...overrides,
  };
}

function makeChallengerRequest(overrides = {}) {
  return {
    version: 1,
    round: 1,
    instructions: "Review the task snapshot for readiness.",
    policyRules: ["Require decisive tests"],
    task: makeTaskSnapshot(),
    changedText: [],
    priorRounds: [
      {
        round: 1,
        revision: "rev-0",
        findings: [makeFinding()],
        answers: [makeAnswer()],
      },
    ],
    responseSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
      },
    },
    ...overrides,
  };
}

function makeChallengerResponse(overrides = {}) {
  return {
    version: 1,
    summary: "All blocking findings resolved.",
    findings: [makeFinding({ severity: "advisory", needsHumanDecision: false })],
    resolutions: [makeResolution()],
    ...overrides,
  };
}

function makeRunnerBinding(overrides = {}) {
  return {
    type: "http",
    identityDigest: VALID_SHA_2,
    ...overrides,
  };
}

function makeSession(overrides = {}) {
  return {
    version: 1,
    id: "session-1",
    assessmentId: "assess-1",
    taskId: "task-42",
    revision: "rev-1",
    runnerBinding: makeRunnerBinding(),
    rounds: [
      {
        round: 1,
        revision: "rev-1",
        taskSnapshot: makeTaskSnapshot(),
        findings: [makeFinding()],
        answers: [makeAnswer()],
        resolutions: [makeResolution()],
      },
    ],
    priorAssessments: [{ assessmentId: "assess-0", revision: "rev-0", verdict: "needs-input" }],
    verdict: "in-progress",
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

describe("closed protocol schemas", () => {
  it("exports schema constants and keeps src/core/schemas.mjs zero-import", () => {
    assert.equal(SCHEMA_VERSION, 1);
    assert.equal(DEFAULT_MAX_ROUNDS, 3);
    assert.equal(DEFAULT_TIMEOUT_SECONDS, 300);
    assert.equal(MAX_RESPONSE_SCHEMA_DEPTH, 64);
    assert.equal(ENV_VAR_NAME_PATTERN.test("OPENAI_API_KEY"), true);
    assert.equal(SHA256_HEX_PATTERN.test(VALID_SHA), true);

    const source = readFileSync(new URL("../src/core/schemas.mjs", import.meta.url), "utf8");
    assert.equal(/^\s*import\b/m.test(source), false, "schemas.mjs must have zero import statements");
    assert.equal(/\bimport\s*\(/.test(source), false, "schemas.mjs must not use dynamic import()");
    assert.equal(/\brequire\s*\(/.test(source), false, "schemas.mjs must not call require()");
  });

  it("validates positive fixtures for all 10 schemas including defaults, empty rules, endpoints, and verbatim strings", () => {
    const taskRes = validateTaskSnapshot(
      makeTaskSnapshot({ id: "  task-42  ", revision: " rev-1 ", title: "", body: "" }),
    );
    assert.equal(taskRes.ok, true);
    assert.equal(taskRes.value.id, "  task-42  ");
    assert.equal(taskRes.value.revision, " rev-1 ");

    const cmdPolicyRes = validatePolicy(makeCommandPolicy());
    assert.equal(cmdPolicyRes.ok, true);
    assert.equal(cmdPolicyRes.value.maxRounds, DEFAULT_MAX_ROUNDS);
    assert.equal(cmdPolicyRes.value.runner.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);

    const httpPolicyRes = validatePolicy(makeHttpPolicy());
    assert.equal(httpPolicyRes.ok, true);
    assert.deepEqual(httpPolicyRes.value.rules, []);
    assert.equal(httpPolicyRes.value.maxRounds, 5);
    assert.equal(httpPolicyRes.value.runner.timeoutSeconds, 120);

    for (const endpoint of [
      "https://api.example.com/custom",
      "http://127.0.0.1:8080",
      "http://[::1]:11434",
      "http://localhost:3000/v1",
    ]) {
      const res = validatePolicy(
        makeHttpPolicy({
          runner: {
            type: "http",
            endpoint,
            model: "local-model",
            apiKeyEnv: "LOCAL_KEY",
          },
        }),
      );
      assert.equal(res.ok, true, `expected ${endpoint} to be accepted`);
      assert.equal(res.value.runner.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);
    }

    assert.equal(validateFinding(makeFinding()).ok, true);
    assert.equal(validateFinding(makeFinding({ needsHumanDecision: true })).ok, true);

    const answerNoCit = makeAnswer();
    delete answerNoCit.citation;
    const answerRes = validateAnswer(answerNoCit);
    assert.equal(answerRes.ok, true);
    assert.equal("citation" in answerRes.value, false);
    assert.equal(validateAnswer(makeAnswer()).ok, true);

    assert.equal(validateResolution(makeResolution()).ok, true);

    const reqRes = validateChallengerRequest(makeChallengerRequest({ policyRules: [] }));
    assert.equal(reqRes.ok, true);
    assert.deepEqual(reqRes.value.policyRules, []);

    assert.equal(validateChallengerResponse(makeChallengerResponse()).ok, true);
    assert.equal(validateRunnerBinding(makeRunnerBinding()).ok, true);

    for (const verdict of ["ready", "needs-input", "in-progress", "failed"]) {
      const res = validateVerdict(verdict);
      assert.equal(res.ok, true);
      assert.equal(res.value, verdict);
    }

    assert.equal(validateSession(makeSession()).ok, true);

    // Object.create(null) inputs produce Object.prototype copies
    const nullProtoFinding = Object.assign(Object.create(null), makeFinding());
    const nullProtoRes = validateFinding(nullProtoFinding);
    assert.equal(nullProtoRes.ok, true);
    assert.equal(Object.getPrototypeOf(nullProtoRes.value), Object.prototype);

    // Structural-only scope: cross-field semantic mismatches are accepted here
    const structuralSession = makeSession({
      taskId: "different-task-id",
      rounds: [
        {
          round: 3,
          revision: "rev-mismatch",
          taskSnapshot: makeTaskSnapshot({
            id: "task-actual",
            revision: "rev-actual",
            contextFiles: [{ path: "a.txt", sha256: VALID_SHA, content: "does not hash to a*64" }],
          }),
          findings: [makeFinding({ id: "DUP" }), makeFinding({ id: "DUP" })],
          answers: [makeAnswer({ findingId: "DANGLING" })],
          resolutions: [makeResolution({ findingId: "MISSING" })],
        },
        {
          round: 1,
          revision: "rev-older",
          taskSnapshot: makeTaskSnapshot(),
          findings: [],
          answers: [],
          resolutions: [],
        },
      ],
    });
    assert.equal(validateSession(structuralSession).ok, true);
  });

  it("never mutates deeply frozen inputs and returns deeply independent copies", () => {
    const frozenSession = deepFreeze(makeSession());
    const sessionRes = validateSession(frozenSession);
    assert.equal(sessionRes.ok, true);
    assert.notEqual(sessionRes.value, frozenSession);
    assert.notEqual(sessionRes.value.rounds, frozenSession.rounds);
    assert.notEqual(sessionRes.value.rounds[0].taskSnapshot, frozenSession.rounds[0].taskSnapshot);
    assert.notEqual(
      sessionRes.value.rounds[0].taskSnapshot.contextFiles,
      frozenSession.rounds[0].taskSnapshot.contextFiles,
    );

    const mutableReq = makeChallengerRequest({
      responseSchema: {
        type: "object",
        required: ["summary"],
        properties: {
          summary: { type: "string" },
        },
        anyOf: [{ type: "object", items: ["a", { nested: [1, 2] }] }],
      },
    });
    const reqRes = validateChallengerRequest(mutableReq);
    assert.equal(reqRes.ok, true);
    mutableReq.policyRules.push("mutated");
    mutableReq.task.contextFiles[0].content = "mutated";
    mutableReq.responseSchema.properties.summary.type = "number";
    mutableReq.responseSchema.required.push("extra");
    mutableReq.responseSchema.anyOf[0].items[1].nested.push(3);
    assert.deepEqual(reqRes.value.policyRules, ["Require decisive tests"]);
    assert.equal(reqRes.value.task.contextFiles[0].content, "spec body");
    assert.equal(reqRes.value.responseSchema.properties.summary.type, "string");
    assert.deepEqual(reqRes.value.responseSchema.required, ["summary"]);
    assert.deepEqual(reqRes.value.responseSchema.anyOf[0].items[1].nested, [1, 2]);

    // Mutating output does not leak back into input
    reqRes.value.responseSchema.required.push("output-only");
    reqRes.value.responseSchema.anyOf[0].items[1].nested[0] = 99;
    assert.deepEqual(mutableReq.responseSchema.required, ["summary", "extra"]);
    assert.equal(mutableReq.responseSchema.anyOf[0].items[1].nested[0], 1);
  });

  it("enforces responseSchema JSON-compatibility, repeated-reference ban, depth cap, and safe __proto__ copy", () => {
    const badTypeValues = [
      () => {},
      10n,
      Symbol("x"),
      undefined,
      new Date(),
    ];
    for (const bad of badTypeValues) {
      const res = validateChallengerRequest(
        makeChallengerRequest({ responseSchema: { bad } }),
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, "INVALID_TYPE");
    }

    const withAccessor = {};
    let getterCalled = false;
    Object.defineProperty(withAccessor, "prop", {
      enumerable: true,
      get() {
        getterCalled = true;
        return "value";
      },
    });
    const accRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: withAccessor }),
    );
    assert.equal(accRes.ok, false);
    assert.equal(accRes.code, "INVALID_TYPE");
    assert.equal(getterCalled, false);

    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = validateChallengerRequest(
        makeChallengerRequest({ responseSchema: { limit: badNum } }),
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, "INVALID_VALUE");
    }

    // Ancestor cycle
    const cyclic = {};
    cyclic.self = cyclic;
    const cycleRes = validateChallengerRequest(makeChallengerRequest({ responseSchema: cyclic }));
    assert.equal(cycleRes.ok, false);
    assert.equal(cycleRes.code, "INVALID_VALUE");

    // Shared DAG repeated reference
    const shared = { type: "string" };
    const dagRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: { a: shared, b: shared } }),
    );
    assert.equal(dagRes.ok, false);
    assert.equal(dagRes.code, "INVALID_VALUE");

    // Depth 64 accepted, depth 65 rejected (root is depth 0)
    const buildNested = (depth) => {
      let node = { leaf: true };
      for (let i = 0; i < depth; i += 1) {
        node = { nested: node };
      }
      return node;
    };
    const okDepthRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: buildNested(64) }),
    );
    assert.equal(okDepthRes.ok, true);

    const badDepthRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: buildNested(65) }),
    );
    assert.equal(badDepthRes.ok, false);
    assert.equal(badDepthRes.code, "INVALID_VALUE");

    // Array with extra enumerable properties (undefined, accessor, repeated ref)
    const arrWithUndef = [1];
    arrWithUndef.extra = undefined;
    assert.equal(
      validateChallengerRequest(makeChallengerRequest({ responseSchema: { list: arrWithUndef } })).code,
      "INVALID_TYPE",
    );

    const arrWithAccessor = [1];
    let arrGetterCalled = false;
    Object.defineProperty(arrWithAccessor, "extra", {
      enumerable: true,
      get() {
        arrGetterCalled = true;
        return "x";
      },
    });
    assert.equal(
      validateChallengerRequest(makeChallengerRequest({ responseSchema: { list: arrWithAccessor } })).code,
      "INVALID_TYPE",
    );
    assert.equal(arrGetterCalled, false);

    const repeatedOnArr = { k: 1 };
    const arrWithRepeated = [repeatedOnArr];
    arrWithRepeated.extra = repeatedOnArr;
    assert.equal(
      validateChallengerRequest(makeChallengerRequest({ responseSchema: { list: arrWithRepeated } })).code,
      "INVALID_VALUE",
    );

    // Valid extra enumerable object property on array is preserved and independently deep-copied
    const arrWithMeta = [1, 2];
    arrWithMeta.meta = { tag: "v1" };
    const arrMetaRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: { list: arrWithMeta } }),
    );
    assert.equal(arrMetaRes.ok, true);
    assert.deepEqual(arrMetaRes.value.responseSchema.list.meta, { tag: "v1" });
    arrWithMeta.meta.tag = "mutated";
    assert.equal(arrMetaRes.value.responseSchema.list.meta.tag, "v1");
    arrMetaRes.value.responseSchema.list.meta.tag = "output-only";
    assert.equal(arrWithMeta.meta.tag, "mutated");

    // Array proxy with non-integer length descriptor -> INVALID_TYPE
    const badLenArrayProxy = new Proxy([], {
      getOwnPropertyDescriptor(target, key) {
        if (key === "length") {
          return { value: "bad", writable: true, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    assert.equal(
      validateTaskSnapshot(makeTaskSnapshot({ contextFiles: badLenArrayProxy })).code,
      "INVALID_TYPE",
    );
    assert.equal(
      validateChallengerRequest(makeChallengerRequest({ responseSchema: { list: badLenArrayProxy } })).code,
      "INVALID_TYPE",
    );

    // Array proxy reporting length 0 while exposing canonical index "2" -> INVALID_TYPE
    const sparseTarget = [];
    sparseTarget[2] = 1;
    const inconsistentLenProxy = new Proxy(sparseTarget, {
      getOwnPropertyDescriptor(target, key) {
        if (key === "length") {
          return { value: 0, writable: true, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    assert.equal(
      validateChallengerRequest(
        makeChallengerRequest({ responseSchema: { list: inconsistentLenProxy } }),
      ).code,
      "INVALID_TYPE",
    );

    // JSON-parsed own "__proto__" becomes a safe own data property
    const parsedSchema = JSON.parse('{"__proto__":{"polluted":true},"type":"object"}');
    const protoRes = validateChallengerRequest(
      makeChallengerRequest({ responseSchema: parsedSchema }),
    );
    assert.equal(protoRes.ok, true);
    assert.equal(Object.getPrototypeOf(protoRes.value.responseSchema), Object.prototype);
    assert.equal(protoRes.value.responseSchema.polluted, undefined);
    const protoDesc = Object.getOwnPropertyDescriptor(protoRes.value.responseSchema, "__proto__");
    assert.deepEqual(protoDesc?.value, { polluted: true });
  });

  it("handles the full finite input domain without throwing", () => {
    const nonPlainInputs = [
      undefined,
      null,
      true,
      42,
      "hello",
      123n,
      Symbol("sym"),
      [],
      () => {},
      new Date(),
      new Map(),
      new Set(),
      /abc/,
      vm.runInNewContext("({ version: 1, id: 'x', revision: 'r', title: '', body: '', contextFiles: [] })"),
    ];
    for (const input of nonPlainInputs) {
      const res = validateTaskSnapshot(input);
      assert.equal(res.ok, false);
      assert.equal(res.code, "INVALID_TYPE");
    }

    // Getter on known field -> INVALID_TYPE without invoking getter
    let knownGetterCalled = false;
    const knownGetterFinding = makeFinding();
    Object.defineProperty(knownGetterFinding, "quote", {
      enumerable: true,
      get() {
        knownGetterCalled = true;
        throw new Error("boom");
      },
    });
    const kgRes = validateFinding(knownGetterFinding);
    assert.equal(kgRes.ok, false);
    assert.equal(kgRes.code, "INVALID_TYPE");
    assert.equal(knownGetterCalled, false);

    // Unknown key with undefined value -> UNKNOWN_PROPERTY
    const undefExtra = validateFinding({ ...makeFinding(), extra: undefined });
    assert.equal(undefExtra.ok, false);
    assert.equal(undefExtra.code, "UNKNOWN_PROPERTY");

    // Unknown key with throwing getter -> UNKNOWN_PROPERTY without invoking getter
    let unknownGetterCalled = false;
    const unknownGetterFinding = makeFinding();
    Object.defineProperty(unknownGetterFinding, "extra", {
      enumerable: true,
      get() {
        unknownGetterCalled = true;
        throw new Error("boom");
      },
    });
    const ugRes = validateFinding(unknownGetterFinding);
    assert.equal(ugRes.ok, false);
    assert.equal(ugRes.code, "UNKNOWN_PROPERTY");
    assert.equal(unknownGetterCalled, false);

    // Non-enumerable required field -> MISSING_FIELD
    const nonEnumFinding = makeFinding();
    delete nonEnumFinding.id;
    Object.defineProperty(nonEnumFinding, "id", {
      value: "F1",
      enumerable: false,
    });
    const nonEnumRes = validateFinding(nonEnumFinding);
    assert.equal(nonEnumRes.ok, false);
    assert.equal(nonEnumRes.code, "MISSING_FIELD");

    // Symbol property ignored and not copied
    const sym = Symbol("hidden");
    const symFinding = { ...makeFinding(), [sym]: "ignored" };
    const symRes = validateFinding(symFinding);
    assert.equal(symRes.ok, true);
    assert.equal(Object.getOwnPropertySymbols(symRes.value).length, 0);

    // JSON-parsed own "__proto__" on closed schema -> UNKNOWN_PROPERTY
    const closedProto = JSON.parse(
      '{"id":"F1","severity":"blocking","quote":"q","evidence":"e","consequence":"c","__proto__":{"x":1}}',
    );
    const closedProtoRes = validateFinding(closedProto);
    assert.equal(closedProtoRes.ok, false);
    assert.equal(closedProtoRes.code, "UNKNOWN_PROPERTY");

    // Proxy throwing an error object whose .message getter also throws -> INVALID_TYPE without throwing
    const hostileError = {};
    Object.defineProperty(hostileError, "message", {
      get() {
        throw new Error("hostile message getter");
      },
    });
    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw hostileError;
        },
      },
    );
    const proxyRes = validateTaskSnapshot(hostileProxy);
    assert.equal(proxyRes.ok, false);
    assert.equal(proxyRes.code, "INVALID_TYPE");

    // Mutating exported RegExp instances cannot disable validation
    const origEnvSource = ENV_VAR_NAME_PATTERN.source;
    const origShaSource = SHA256_HEX_PATTERN.source;
    try {
      ENV_VAR_NAME_PATTERN.compile(".*");
      SHA256_HEX_PATTERN.compile(".*");
      assert.equal(
        validatePolicy(
          makeHttpPolicy({
            runner: {
              type: "http",
              endpoint: "https://api.example.com",
              model: "m",
              apiKeyEnv: "bad-env-name",
            },
          }),
        ).code,
        "INVALID_VALUE",
      );
      assert.equal(
        validateRunnerBinding(makeRunnerBinding({ identityDigest: "not-a-sha" })).code,
        "INVALID_VALUE",
      );
    } finally {
      ENV_VAR_NAME_PATTERN.compile(origEnvSource);
      SHA256_HEX_PATTERN.compile(origShaSource);
    }
  });

  it("enforces deterministic precedence and overlap rules", () => {
    const strVer = validateTaskSnapshot(makeTaskSnapshot({ version: "1" }));
    assert.equal(strVer.ok, false);
    assert.equal(strVer.code, "INVALID_TYPE");

    const omittedVer = makeTaskSnapshot();
    delete omittedVer.version;
    assert.equal(validateTaskSnapshot(omittedVer).code, "MISSING_FIELD");
    assert.equal(validateTaskSnapshot(makeTaskSnapshot({ version: undefined })).code, "MISSING_FIELD");
    assert.equal(validateTaskSnapshot(makeTaskSnapshot({ version: 2 })).code, "INVALID_VERSION");

    assert.equal(validateFinding(makeFinding({ severity: 1 })).code, "INVALID_TYPE");
    assert.equal(validatePolicy(makeCommandPolicy({ runner: { type: 5 } })).code, "INVALID_TYPE");
    assert.equal(
      validatePolicy(makeCommandPolicy({ runner: { type: "grpc", extra: true } })).code,
      "INVALID_VALUE",
    );
    assert.equal(validateVerdict(null).code, "INVALID_TYPE");
    assert.equal(validateVerdict(undefined).code, "INVALID_TYPE");

    // Unknown key + missing required field -> UNKNOWN_PROPERTY
    const both = makeFinding({ extra: 1 });
    delete both.evidence;
    assert.equal(validateFinding(both).code, "UNKNOWN_PROPERTY");

    // Multi-defect sibling order: version comes before id and revision
    const multi = makeTaskSnapshot({ version: 2, id: 123 });
    delete multi.revision;
    assert.equal(validateTaskSnapshot(multi).code, "INVALID_VERSION");
  });

  it("rejects missing required fields, invalid values, and numeric IDs with nested error paths", () => {
    for (const key of ["quote", "evidence", "consequence"]) {
      const omitted = makeFinding();
      delete omitted[key];
      assert.equal(validateFinding(omitted).code, "MISSING_FIELD");

      const undef = makeFinding({ [key]: undefined });
      assert.equal(validateFinding(undef).code, "MISSING_FIELD");
    }

    // Numeric TaskSnapshot.id
    const numId = validateTaskSnapshot(makeTaskSnapshot({ id: 123 }));
    assert.equal(numId.ok, false);
    assert.equal(numId.code, "INVALID_TYPE");
    assert.match(numId.message, /taskSnapshot\.id/);

    // Empty and whitespace-only strings
    assert.equal(validateTaskSnapshot(makeTaskSnapshot({ id: "" })).code, "INVALID_VALUE");
    assert.equal(validateTaskSnapshot(makeTaskSnapshot({ revision: "   " })).code, "INVALID_VALUE");
    assert.equal(validateFinding(makeFinding({ quote: " \t\n " })).code, "INVALID_VALUE");

    // Invalid enums
    assert.equal(validateFinding(makeFinding({ severity: "warn" })).code, "INVALID_VALUE");
    assert.equal(validateAnswer(makeAnswer({ disposition: "defer" })).code, "INVALID_VALUE");
    assert.equal(validateResolution(makeResolution({ status: "ignored" })).code, "INVALID_VALUE");
    assert.equal(validateVerdict("done").code, "INVALID_VALUE");

    // Out-of-range and non-integer maxRounds / timeoutSeconds
    for (const badRounds of [0, 11, 1.5, Number.NaN]) {
      assert.equal(validatePolicy(makeCommandPolicy({ maxRounds: badRounds })).code, "INVALID_VALUE");
    }
    for (const badTimeout of [0, 1801, 30.5]) {
      assert.equal(
        validatePolicy(
          makeCommandPolicy({ runner: { type: "command", executable: "node", timeoutSeconds: badTimeout } }),
        ).code,
        "INVALID_VALUE",
      );
    }

    // Invalid sha256 / identityDigest
    assert.equal(
      validateRunnerBinding(makeRunnerBinding({ identityDigest: "A".repeat(64) })).code,
      "INVALID_VALUE",
    );
    const badShaSession = validateSession(
      makeSession({
        rounds: [
          {
            round: 1,
            revision: "rev-1",
            taskSnapshot: makeTaskSnapshot({
              contextFiles: [{ path: "x.md", sha256: "short", content: "" }],
            }),
            findings: [],
            answers: [],
            resolutions: [],
          },
        ],
      }),
    );
    assert.equal(badShaSession.ok, false);
    assert.equal(badShaSession.code, "INVALID_VALUE");
    assert.match(badShaSession.message, /rounds\[0\]\.taskSnapshot\.contextFiles\[0\]\.sha256/);

    // Invalid env-var names
    assert.equal(
      validatePolicy(
        makeHttpPolicy({
          runner: {
            type: "http",
            endpoint: "https://api.example.com",
            model: "m",
            apiKeyEnv: "lowercase_key",
          },
        }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validatePolicy(
        makeCommandPolicy({
          runner: { type: "command", executable: "node", secretEnvNames: ["1BAD"] },
        }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validatePolicy(
        makeCommandPolicy({
          runner: { type: "command", executable: "node", envAllowlist: ["BAD-NAME"] },
        }),
      ).code,
      "INVALID_VALUE",
    );

    // Invalid HTTP endpoints
    for (const badEndpoint of [
      "https://user:pass@api.example.com",
      "https://@api.example.com",
      "https://api.example.com?foo=bar",
      "https://api.example.com?",
      "https://api.example.com#frag",
      "https://api.example.com#",
      "https://api.example.com/v1/chat/completions",
      "https://api.example.com/V1/Chat/Completions/",
      "http://example.com",
      "ftp://127.0.0.1",
      "not-a-url",
    ]) {
      const res = validatePolicy(
        makeHttpPolicy({
          runner: {
            type: "http",
            endpoint: badEndpoint,
            model: "m",
            apiKeyEnv: "API_KEY",
          },
        }),
      );
      assert.equal(res.ok, false, `expected ${badEndpoint} to be rejected`);
      assert.equal(res.code, "INVALID_VALUE");
      assert.match(res.message, /policy\.runner\.endpoint/);
    }
  });

  it("rejects unknown properties at top level and on every nested closed object", () => {
    assert.equal(validateTaskSnapshot(makeTaskSnapshot({ extra: 1 })).code, "UNKNOWN_PROPERTY");
    assert.equal(
      validateTaskSnapshot(
        makeTaskSnapshot({
          contextFiles: [{ path: "a.md", sha256: VALID_SHA, content: "", extra: 1 }],
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );

    assert.equal(validatePolicy(makeCommandPolicy({ extra: 1 })).code, "UNKNOWN_PROPERTY");
    assert.equal(
      validatePolicy(
        makeCommandPolicy({ runner: { type: "command", executable: "node", extra: 1 } }),
      ).code,
      "UNKNOWN_PROPERTY",
    );
    assert.equal(
      validatePolicy(
        makeHttpPolicy({
          runner: {
            type: "http",
            endpoint: "https://api.example.com",
            model: "m",
            apiKeyEnv: "API_KEY",
            extra: 1,
          },
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );

    assert.equal(
      validateAnswer(makeAnswer({ citation: { path: "a.md", quote: "q", extra: 1 } })).code,
      "UNKNOWN_PROPERTY",
    );

    assert.equal(
      validateChallengerRequest(
        makeChallengerRequest({
          priorRounds: [{ round: 1, revision: "r", findings: [], answers: [], extra: 1 }],
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );

    assert.equal(
      validateSession(
        makeSession({
          runnerBinding: makeRunnerBinding({ extra: 1 }),
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );
    assert.equal(
      validateSession(
        makeSession({
          rounds: [
            {
              round: 1,
              revision: "rev-1",
              taskSnapshot: makeTaskSnapshot(),
              findings: [],
              answers: [],
              resolutions: [],
              extra: 1,
            },
          ],
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );
    assert.equal(
      validateSession(
        makeSession({
          priorAssessments: [
            { assessmentId: "a0", revision: "r0", verdict: "ready", extra: 1 },
          ],
        }),
      ).code,
      "UNKNOWN_PROPERTY",
    );
  });

  it("validates optional Policy flags, Finding dimension/confidence, and Answer humanDecision with deep independence", () => {
    assert.deepEqual(FINDING_CONFIDENCES, ["high", "medium", "low"]);
    assert.equal(Object.isFrozen(FINDING_CONFIDENCES), true);
    assert.equal(SOURCE_LOCATION_PATTERN instanceof RegExp, true);
    assert.equal(SOURCE_LOCATION_PATTERN.test("src/core/dialogue.mjs:42"), true);
    assert.equal(SOURCE_LOCATION_PATTERN.test("no line number here"), false);

    // Policy optional fields
    const dimsInput = ["decision-closure", "decisive-proof"];
    const polOk = validatePolicy(
      makeCommandPolicy({
        dimensions: dimsInput,
        requireSourceCitation: true,
        requireRevisionChangeOnAccept: false,
      }),
    );
    assert.equal(polOk.ok, true);
    assert.deepEqual(polOk.value.dimensions, ["decision-closure", "decisive-proof"]);
    assert.equal(polOk.value.requireSourceCitation, true);
    assert.equal(polOk.value.requireRevisionChangeOnAccept, false);
    // Deep independence
    dimsInput.push("mutated");
    assert.deepEqual(polOk.value.dimensions, ["decision-closure", "decisive-proof"]);

    assert.equal(validatePolicy(makeCommandPolicy({ dimensions: [] })).code, "INVALID_VALUE");
    assert.equal(validatePolicy(makeCommandPolicy({ dimensions: ["  "] })).code, "INVALID_VALUE");
    assert.equal(validatePolicy(makeCommandPolicy({ dimensions: ["a", "a"] })).code, "INVALID_VALUE");
    assert.equal(
      validatePolicy(
        makeCommandPolicy({ dimensions: Array.from({ length: 65 }, (_, i) => `d${i}`) }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(validatePolicy(makeCommandPolicy({ dimensions: "a" })).code, "INVALID_TYPE");
    assert.equal(validatePolicy(makeCommandPolicy({ dimensions: [123] })).code, "INVALID_TYPE");
    assert.equal(validatePolicy(makeCommandPolicy({ requireSourceCitation: "yes" })).code, "INVALID_TYPE");
    assert.equal(
      validatePolicy(makeCommandPolicy({ requireRevisionChangeOnAccept: 1 })).code,
      "INVALID_TYPE",
    );

    // Finding optional dimension & confidence
    for (const conf of ["high", "medium", "low"]) {
      const fOk = validateFinding(makeFinding({ dimension: "decisive-proof", confidence: conf }));
      assert.equal(fOk.ok, true);
      assert.equal(fOk.value.dimension, "decisive-proof");
      assert.equal(fOk.value.confidence, conf);
    }
    assert.equal(validateFinding(makeFinding({ dimension: "   " })).code, "INVALID_VALUE");
    assert.equal(validateFinding(makeFinding({ dimension: 42 })).code, "INVALID_TYPE");
    assert.equal(validateFinding(makeFinding({ confidence: "certain" })).code, "INVALID_VALUE");
    assert.equal(validateFinding(makeFinding({ confidence: 1 })).code, "INVALID_TYPE");

    // Answer optional humanDecision
    const hdOpts = ["Option A", "Option B"];
    const ansOk = validateAnswer(
      makeAnswer({
        disposition: "human-decision",
        humanDecision: {
          question: "Which tier?",
          options: hdOpts,
          default: "Option A",
        },
      }),
    );
    assert.equal(ansOk.ok, true);
    assert.deepEqual(ansOk.value.humanDecision, {
      question: "Which tier?",
      options: ["Option A", "Option B"],
      default: "Option A",
    });
    hdOpts.push("Option C");
    assert.deepEqual(ansOk.value.humanDecision.options, ["Option A", "Option B"]);

    // humanDecision refused on accepted and rejected
    const validHd = { question: "Q?", options: ["A", "B"], default: "A" };
    assert.equal(
      validateAnswer(makeAnswer({ disposition: "accepted", humanDecision: validHd })).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(makeAnswer({ disposition: "rejected", humanDecision: validHd })).code,
      "INVALID_VALUE",
    );

    // humanDecision validation bounds & unknown keys
    assert.equal(
      validateAnswer(makeAnswer({ disposition: "human-decision", humanDecision: "bad" })).code,
      "INVALID_TYPE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, extra: 1 } }),
      ).code,
      "UNKNOWN_PROPERTY",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { options: ["A", "B"], default: "A" } }),
      ).code,
      "MISSING_FIELD",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, question: "   " } }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({
          disposition: "human-decision",
          humanDecision: { ...validHd, question: "q".repeat(1001) },
        }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, options: ["A"] } }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({
          disposition: "human-decision",
          humanDecision: {
            question: "Q?",
            options: Array.from({ length: 11 }, (_, i) => `O${i}`),
            default: "O0",
          },
        }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, options: ["A", "A"] } }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, options: ["A", "  "] } }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({
          disposition: "human-decision",
          humanDecision: { question: "Q?", options: ["A", "x".repeat(201)], default: "A" },
        }),
      ).code,
      "INVALID_VALUE",
    );
    assert.equal(
      validateAnswer(
        makeAnswer({ disposition: "human-decision", humanDecision: { ...validHd, default: "Z" } }),
      ).code,
      "INVALID_VALUE",
    );
  });
});
