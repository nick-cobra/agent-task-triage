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

function isLineTerminator(ch) {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === "control-close-paren") return true;
  if (prevToken.type === "ident") return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  if (prevToken.type === "punct") {
    return prevToken.value !== ")" && prevToken.value !== "]" && prevToken.value !== "}";
  }
  return false;
}

function readUnicodeEscape(source, start) {
  if (source[start] !== "\\" || source[start + 1] !== "u") return null;
  if (source[start + 2] === "{") {
    const close = source.indexOf("}", start + 3);
    if (close === -1) return null;
    const hex = source.slice(start + 3, close);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    const cp = Number.parseInt(hex, 16);
    if (cp > 0x10ffff) return null;
    return { char: String.fromCodePoint(cp), nextIndex: close + 1 };
  }
  const hex = source.slice(start + 2, start + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
  return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: start + 6 };
}

function readStringEscape(source, start) {
  const unicode = readUnicodeEscape(source, start);
  if (unicode) return unicode;
  if (source[start] === "\\" && source[start + 1] === "x") {
    const hex = source.slice(start + 2, start + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: start + 4 };
    }
  }
  if (source[start] === "\\" && start + 1 < source.length) {
    return { char: source[start + 1], nextIndex: start + 2 };
  }
  return null;
}

function tokenizeJs(source) {
  const tokens = [];
  const templateBraceStack = [];
  const parenStack = [];
  let i = 0;
  const len = source.length;

  const scanTemplateChunk = () => {
    let val = "";
    while (i < len) {
      const c = source[i];
      if (c === "\\" && i + 1 < len) {
        const esc = readStringEscape(source, i);
        val += esc.char;
        i = esc.nextIndex;
        continue;
      }
      if (c === "`") {
        i += 1;
        tokens.push({ type: "string", value: val });
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        i += 2;
        tokens.push({ type: "string", value: val });
        templateBraceStack.push(0);
        return;
      }
      val += c;
      i += 1;
    }
    tokens.push({ type: "string", value: val });
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (/\s/.test(ch) || isLineTerminator(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && !isLineTerminator(source[i])) {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) i += 1;
          break;
        } else if (isLineTerminator(c)) {
          break;
        }
        i += 1;
      }
      tokens.push({ type: "regex", value: "" });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let val = "";
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          const esc = readStringEscape(source, i);
          val += esc.char;
          i = esc.nextIndex;
          continue;
        }
        i += 1;
        if (c === quote) break;
        val += c;
      }
      tokens.push({ type: "string", value: val });
      continue;
    }
    if (ch === "`") {
      i += 1;
      scanTemplateChunk();
      continue;
    }
    if (ch === "(") {
      const prev = tokens[tokens.length - 1];
      parenStack.push(prev?.type === "ident" && CONTROL_PAREN_KEYWORDS.has(prev.value));
      tokens.push({ type: "punct", value: "(" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      const isControl = parenStack.length > 0 ? parenStack.pop() : false;
      tokens.push({ type: isControl ? "control-close-paren" : "punct", value: ")" });
      i += 1;
      continue;
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      tokens.push({ type: "punct", value: "{" });
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        i += 1;
        scanTemplateChunk();
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] -= 1;
      tokens.push({ type: "punct", value: "}" });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let num = ch;
      i += 1;
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) {
        num += source[i];
        i += 1;
      }
      tokens.push({ type: "number", value: num });
      continue;
    }
    const esc = ch === "\\" ? readUnicodeEscape(source, i) : null;
    if (/[A-Za-z_$]/.test(ch) || (esc && /[A-Za-z_$]/.test(esc.char))) {
      let ident = esc ? esc.char : ch;
      i = esc ? esc.nextIndex : i + 1;
      while (i < len) {
        const c = source[i];
        if (/[A-Za-z0-9_$]/.test(c)) {
          ident += c;
          i += 1;
          continue;
        }
        const nextEsc = c === "\\" ? readUnicodeEscape(source, i) : null;
        if (nextEsc && /[A-Za-z0-9_$]/.test(nextEsc.char)) {
          ident += nextEsc.char;
          i = nextEsc.nextIndex;
          continue;
        }
        break;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }
    tokens.push({ type: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

const FORBIDDEN_CORE_IDENTS = new Set([
  "fetch",
  "process",
  "Date",
  "Math",
  "require",
  "globalThis",
]);
const FORBIDDEN_LITERAL_KEYS = new Set(["fetch", "process", "Date", "Math", "require"]);

function findCorePurityViolations(source) {
  const tokens = tokenizeJs(source);
  const violations = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === "string" && FORBIDDEN_LITERAL_KEYS.has(tok.value)) {
      violations.push(`forbidden literal key "${tok.value}"`);
      continue;
    }
    if (tok.type !== "ident") continue;

    if (FORBIDDEN_CORE_IDENTS.has(tok.value)) {
      violations.push(`forbidden identifier "${tok.value}"`);
      continue;
    }

    if (tok.value === "import") {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === "punct" && next.value === "(") {
        violations.push("dynamic import()");
        continue;
      }
      if (next.type === "string") {
        if (!next.value.startsWith("./")) {
          violations.push(`disallowed specifier "${next.value}"`);
        }
        continue;
      }
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j].type === "punct" && tokens[j].value === ";") break;
        if (
          tokens[j].type === "ident" &&
          tokens[j].value === "from" &&
          tokens[j + 1]?.type === "string"
        ) {
          if (!tokens[j + 1].value.startsWith("./")) {
            violations.push(`disallowed specifier "${tokens[j + 1].value}"`);
          }
          break;
        }
      }
      continue;
    }

    if (tok.value === "export") {
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j].type === "punct" && tokens[j].value === ";") break;
        if (
          tokens[j].type === "ident" &&
          tokens[j].value === "from" &&
          tokens[j + 1]?.type === "string"
        ) {
          if (!tokens[j + 1].value.startsWith("./")) {
            violations.push(`disallowed specifier "${tokens[j + 1].value}"`);
          }
          break;
        }
      }
    }
  }
  return violations;
}

describe("pure readiness dialogue core", () => {
  it("enforces static core purity across all src/core/*.mjs modules and deterministic outputs", () => {
    // Regression checks proving prohibited imports and forbidden APIs fail the scanner
    assert.equal(findCorePurityViolations('import "node:fs";').length > 0, true);
    assert.equal(findCorePurityViolations('import fs from "node:fs";').length > 0, true);
    assert.equal(findCorePurityViolations("import{readFileSync}from'node:fs';").length > 0, true);
    assert.equal(
      findCorePurityViolations("import { 'semi;colon' as value } from 'pkg';").length > 0,
      true,
    );
    assert.equal(findCorePurityViolations('const x = 1; import "node:fs";').length > 0, true);
    assert.equal(findCorePurityViolations('const x = 1; import{a}from"pkg";').length > 0, true);
    assert.equal(
      findCorePurityViolations("const url = 'https://x'; import fs from 'node:fs';").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("const r = /[//]/; fetch('x');").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("if (true) /[//]/.test('x'); fetch('x');").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("const n = 1 / process.pid;").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("// comment\rimport fs from 'node:fs';").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("// comment\u2028fetch('https://example.com');").length > 0,
      true,
    );
    assert.equal(
      findCorePurityViolations("// comment\u2029import 'node:path';").length > 0,
      true,
    );
    assert.equal(findCorePurityViolations('import pkg from "some-pkg";').length > 0, true);
    assert.equal(findCorePurityViolations('export { x } from "node:path";').length > 0, true);
    assert.equal(findCorePurityViolations('await import("./x.mjs");').length > 0, true);
    assert.equal(findCorePurityViolations('await import/*comment*/("node:fs");').length > 0, true);
    assert.equal(findCorePurityViolations('await import // comment\n ("node:fs");').length > 0, true);
    assert.equal(findCorePurityViolations("`${fetch('x')}`").length > 0, true);
    assert.equal(findCorePurityViolations("`${import('node:fs')}`").length > 0, true);
    assert.equal(findCorePurityViolations("`${`nested ${fetch('x')}`}`").length > 0, true);
    assert.equal(findCorePurityViolations("\\u0066etch('x')").length > 0, true);
    assert.equal(findCorePurityViolations("\\u{66}etch('x')").length > 0, true);
    assert.equal(findCorePurityViolations("globalThis['fetch']('x')").length > 0, true);
    assert.equal(findCorePurityViolations("globalThis['Date'].now()").length > 0, true);
    assert.equal(findCorePurityViolations("global[('fetch')]('x')").length > 0, true);
    assert.equal(findCorePurityViolations("const { 'fetch': f } = global; f('x');").length > 0, true);
    assert.equal(findCorePurityViolations("global['\\u0066etch']('x')").length > 0, true);
    assert.equal(findCorePurityViolations("global['\\x66etch']('x')").length > 0, true);
    assert.equal(findCorePurityViolations("root['fetch']('x')").length > 0, true);
    assert.equal(findCorePurityViolations("Date['now']()").length > 0, true);
    assert.equal(findCorePurityViolations("Date?.now()").length > 0, true);
    assert.equal(findCorePurityViolations("(Date).now()").length > 0, true);
    assert.equal(findCorePurityViolations("const { now } = Date;").length > 0, true);
    assert.equal(findCorePurityViolations("Math?.random()").length > 0, true);
    assert.equal(findCorePurityViolations('Math["random"]()').length > 0, true);
    assert.equal(findCorePurityViolations("const { random } = Math;").length > 0, true);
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
