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

function decodeEscapesPreservingLines(source) {
  return source
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\([^ux0-7\r\n\u2028\u2029])/g, "$1");
}

function foldStringConcatenations(source) {
  let prev;
  let curr = source;
  const ws = "(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n\\r\\u2028\\u2029]*)*";
  const templateInterpRe = new RegExp(`\\$\\{${ws}(["'\`])([^"'\`\\\\\\r\\n]*)\\1${ws}\\}`, "g");
  const parenLiteralRe = new RegExp(`\\(${ws}(["'\`])([^"'\`\\\\\\r\\n]*)\\1${ws}\\)`, "g");
  const concatRe = new RegExp(
    `(["'\`])([^"'\`\\\\\\r\\n]*)\\1${ws}\\+${ws}(["'\`])([^"'\`\\\\\\r\\n]*)\\3`,
    "g",
  );
  do {
    prev = curr;
    curr = curr
      .replace(templateInterpRe, "$2")
      .replace(parenLiteralRe, '"$2"')
      .replace(concatRe, '"$2$4"');
  } while (curr !== prev);
  return curr;
}

function normalizeForPurityScan(source) {
  const withoutContinuations = source.replace(/\\(?:\r\n|[\n\r\u2028\u2029])/g, "");
  return foldStringConcatenations(decodeEscapesPreservingLines(withoutContinuations));
}

const ALLOWED_STATIC_IMPORT_RE =
  /^import\s+(?:\{[A-Za-z0-9_$,\s]*\}|[A-Za-z_$][A-Za-z0-9_$]*|\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["'](\.\/[A-Za-z0-9_./-]+)["']\s*;/;
const ALLOWED_CORE_EXPORT_RE = /^export\s+(?:const|function|class|let|var|default)\b/;
const COMMENT_OR_WS = "(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n\\r\\u2028\\u2029]*)*";
const COMPUTED_CALL_RE = new RegExp(`\\]${COMMENT_OR_WS}\\(`);
const COMPUTED_BRACKET_RE = new RegExp(
  `(?<=[A-Za-z0-9_$\\)\\]}]|\\?\\.)${COMMENT_OR_WS}\\[([^\\]]+)\\]`,
  "g",
);
const ALLOWED_NUMERIC_INDEX_RE =
  /^\s*(?:[0-9]+|i|j|index\s*\+\s*1|[A-Za-z0-9_.]+\.length\s*-\s*1|\$\{(?:i|index)\})\s*$/;
const INDEX_ASSIGN_RE = new RegExp(
  `\\b(i|j|index)${COMMENT_OR_WS}(?:(?<!=)=(?!=)|\\+=|-=|\\*=|\\/=|%=|\\?\\?=|\\|\\|=|&&=)${COMMENT_OR_WS}([^;,\\n)]+)`,
  "g",
);
const INDEX_DESTRUCTURE_ASSIGN_RE =
  /(?<![A-Za-z0-9_$)\]}])(?:\[|\{)[^\]}\n;]*\b(?:i|j|index)\b[^\]}\n;]*(?:\]|\})\s*(?<![=!<>])=(?![=>])/;

function findCorePurityViolations(source) {
  const views = [
    source,
    foldStringConcatenations(decodeEscapesPreservingLines(source)),
    normalizeForPurityScan(source),
  ];
  const violations = [];

  for (const view of views) {
    if (COMPUTED_CALL_RE.test(view)) {
      violations.push("disallowed computed property invocation");
    }
    for (const match of view.matchAll(COMPUTED_BRACKET_RE)) {
      const expr = match[1];
      // Skip regex character classes like /^[A-Z_][A-Z0-9_]*$/ or /^[0-9a-f]{64}$/
      if (expr === "A-Z0-9_" || expr === "A-Z_" || expr === "0-9a-f") continue;
      if (!ALLOWED_NUMERIC_INDEX_RE.test(expr)) {
        violations.push(`disallowed computed bracket access "[${expr}]"`);
      }
    }
    if (INDEX_DESTRUCTURE_ASSIGN_RE.test(view)) {
      violations.push("disallowed destructuring assignment to index variable");
    }
    for (const match of view.matchAll(INDEX_ASSIGN_RE)) {
      const name = match[1];
      const rhs = match[2].trim();
      const before = view.slice(Math.max(0, match.index - 16), match.index);
      const isForInit =
        (name === "i" || name === "j") &&
        /for\s*\(\s*let\s+$/.test(before) &&
        match[0].includes("=") &&
        !match[0].includes("+=") &&
        rhs === "0";
      const isStepInc =
        (name === "i" || name === "j") &&
        new RegExp(`^${name}\\s*\\+=\\s*1$`).test(match[0].trim());
      if (!isForInit && !isStepInc) {
        violations.push(`disallowed assignment to index variable "${match[0].trim()}"`);
      }
    }
    for (const forbidden of [
      /\bfetch\b/,
      /\bprocess\b/,
      /\bDate\b/,
      /\bMath\b/,
      /\brequire\b/,
      /\bglobalThis\b/,
      /\bglobal\b/,
      /\bFunction\b/,
      /\beval\b/,
      /\bconstructor\b/,
      /\bReflect\b/,
    ]) {
      if (forbidden.test(view)) {
        violations.push(`forbidden reference ${forbidden}`);
      }
    }

    for (const match of view.matchAll(/\bimport\b/g)) {
      const slice = view.slice(match.index);
      if (!ALLOWED_STATIC_IMPORT_RE.test(slice)) {
        violations.push(`disallowed import at offset ${match.index}`);
      }
    }

    for (const match of view.matchAll(/\bexport\b/g)) {
      const slice = view.slice(match.index);
      if (!ALLOWED_CORE_EXPORT_RE.test(slice)) {
        violations.push(`disallowed export at offset ${match.index}`);
      }
    }
  }

  return violations;
}

describe("pure readiness dialogue core", () => {
  it("enforces static core purity across all src/core/*.mjs modules and deterministic outputs", () => {
    // Regression checks proving prohibited imports and forbidden APIs fail the scanner
    const mustFail = [
      'import "node:fs";',
      'import fs from "node:fs";',
      "import{readFileSync}from'node:fs';",
      "import { 'semi;colon' as value } from 'pkg';",
      "import { /* } from './ok'; */ readFileSync } from 'node:fs';",
      'const x = 1; import "node:fs";',
      'const x = 1; import{a}from"pkg";',
      "const url = 'https://x'; import fs from 'node:fs';",
      "const r = /[//]/; fetch('x');",
      "if (true) /[//]/.test('x'); fetch('x');",
      "if (true) {} /[//]/.test('x'); fetch('x');",
      "const n = 1 / process.pid;",
      "n++ / process.pid;",
      "// comment\rimport fs from 'node:fs';",
      "// comment\u2028fetch('https://example.com');",
      "// comment\u2029import 'node:path';",
      "// x\\\nfetch('x');",
      "// x\\\n\\u0066etch('x');",
      'import pkg from "some-pkg";',
      'export { x } from "node:path";',
      "export * /* from './ok' */ from 'node:fs';",
      'await import("./x.mjs");',
      'await import/*comment*/("node:fs");',
      'await import // comment\n ("node:fs");',
      "`${fetch('x')}`",
      "`${import('node:fs')}`",
      "`${`nested ${fetch('x')}`}`",
      "\\u0066etch('x')",
      "\\u{66}etch('x')",
      "globalThis['fetch']('x')",
      "globalThis['Date'].now()",
      "global[('fetch')]('x')",
      "global['fet' + 'ch']('x')",
      "root['fet' + 'ch']('x')",
      "root['fet' + ('ch')]('https://x')",
      "root['fet' + /* gap */ 'ch']('https://x')",
      "Function('return this')()['fet' + ('ch')]('https://x')",
      "({}).constructor.constructor('return this')()['fet' + /* gap */ 'ch']('https://x')",
      "({})[`con${'structor'}`][`con${'structor'}`]('return this')()[`fet${'ch'}`]('https://x')",
      "({})[`con${'structor'.trim()}`][`con${'structor'.trim()}`]('return this')()[`fet${'ch'.trim()}`]('https://x')",
      "const f = root[`fet${'ch'.trim()}`]; f('https://x');",
      "const a = `con${'structor'.trim()}`, b = `fet${'ch'.trim()}`; const F = ({})[a][a]; const g = F('return this')(); const f = g[b]; f('https://x');",
      "const i = 'fetch'; const f = root[i]; f('https://x');",
      "let i=0;i=['con','structor'].join('');const F=({})[i][i];i=['fet','ch'].join('');const f=F('return this')()[i];f('https://x');",
      "let i;i/**/=['con','structor'].join('');const F=({})[i][i];i/**/=['fet','ch'].join('');const f=F('return this')()[i];f('https://x');",
      "const c=['con','structor'].join(''),k=['fet','ch'].join('');const F=[{}][0][c];const G=[F][0][c];const f=[G('return this')()][0][k];f('https://x');",
      "const k=['con','structor'].join('');const F=Reflect.get(Reflect.get({},k),k);const f=Reflect.get(F('return this')(),['fet','ch'].join(''));f('https://x');",
      "let i = 0; [i] = ['fetch']; const f = root[i]; f('https://x');",
      "root[buildKey()]('https://x')",
      "root[`fet${'ch'}`]('https://x')",
      "const { 'fetch': f } = global; f('x');",
      "global['\\u0066etch']('x')",
      "global['\\x66etch']('x')",
      "global['f\\etch']('x')",
      "global['fet\\\nch']('x')",
      "global['fet\\\r\nch']('x')",
      "root['fetch']('x')",
      "Date['now']()",
      "Date?.now()",
      "(Date).now()",
      "const { now } = Date;",
      "Math?.random()",
      'Math["random"]()',
      "const { random } = Math;",
    ];
    for (const snippet of mustFail) {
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
    assert.deepEqual(coreFiles, ["dialogue.mjs", "schemas.mjs"]);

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
});
