import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CHALLENGER_RESPONSE_SCHEMA,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_ERROR_EXCERPT_CHARS,
  computeRunnerBinding,
  createCommandRunner,
  redactSecrets,
  validateRunnerBinding,
} from "../src/index.mjs";

const PINNED_CMD_DIGEST = "cdee10be82424de79a6307ec72369d0912931f22c1fbeae0b3ba8ebdfa813e2f";
const PINNED_HTTP_DIGEST = "449d0b7ea0e624587d2b5bac55802753e2ce1cd55e71b45ee9cb999d04e1f7a8";

function makeRequest() {
  return {
    version: 1,
    round: 1,
    instructions: "Review task.",
    policyRules: ["Cite evidence."],
    task: {
      version: 1,
      id: "task-1",
      revision: "rev-1",
      title: "Test task",
      body: "Body text.",
      contextFiles: [],
    },
    changedText: [],
    priorRounds: [],
    responseSchema: structuredClone(CHALLENGER_RESPONSE_SCHEMA),
  };
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-task-triage-cmd-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("shared runner helpers and external-command runner", () => {
  it("computes deterministic runner bindings with pinned SHA-256 digests, secret-value independence, and single-pass redaction", () => {
    assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 1048576);
    assert.equal(DEFAULT_KILL_GRACE_MS, 1000);
    assert.equal(MAX_ERROR_EXCERPT_CHARS, 512);

    const cmdCfg = {
      type: "command",
      executable: "node",
      args: ["runner.mjs"],
      envAllowlist: ["B_VAR", "A_VAR"],
      secretEnvNames: ["Z_KEY", "A_KEY"],
    };

    const b1 = computeRunnerBinding(cmdCfg);
    const b2 = computeRunnerBinding({
      ...cmdCfg,
      envAllowlist: ["A_VAR", "B_VAR"],
      secretEnvNames: ["A_KEY", "Z_KEY"],
    });
    assert.equal(b1.ok, true);
    assert.deepEqual(b1, b2);
    assert.equal(b1.value.type, "command");
    assert.equal(b1.value.identityDigest, PINNED_CMD_DIGEST);
    assert.equal(validateRunnerBinding(b1.value).ok, true);

    // Changing secret environment values does not alter runner binding
    const rEnvA = createCommandRunner(cmdCfg, {
      env: { PATH: "", A_KEY: "secret-alpha", Z_KEY: "secret-one" },
    });
    const rEnvB = createCommandRunner(cmdCfg, {
      env: { PATH: "", A_KEY: "secret-beta", Z_KEY: "secret-two" },
    });
    assert.equal(rEnvA.ok, true);
    assert.equal(rEnvB.ok, true);
    assert.deepEqual(rEnvA.value.binding, rEnvB.value.binding);
    assert.equal(rEnvA.value.binding.identityDigest, PINNED_CMD_DIGEST);

    const httpCfg = {
      type: "http",
      endpoint: "https://api.example.com///",
      model: "gpt-4.1",
      apiKeyEnv: "OPENAI_API_KEY",
    };
    const hb = computeRunnerBinding(httpCfg);
    assert.equal(hb.ok, true);
    assert.equal(hb.value.type, "http");
    assert.equal(hb.value.identityDigest, PINNED_HTTP_DIGEST);
    assert.equal(validateRunnerBinding(hb.value).ok, true);

    // redactSecrets: single-pass longest-first (never rewrites inserted [REDACTED] marker) and non-string handling
    assert.equal(redactSecrets(null, ["abc"]), "");
    assert.equal(redactSecrets(123, ["abc"]), "");
    assert.equal(
      redactSecrets("token=abc-12345 and short=abc", ["abc", "abc-12345", ""]),
      "token=[REDACTED] and short=[REDACTED]",
    );
    assert.equal(
      redactSecrets("longsecret and RED", ["longsecret", "RED"]),
      "[REDACTED] and [REDACTED]",
    );
  });

  it("validates runner config, factory options, symbol keys, cwd, and runOptions strictly", async () => {
    assert.equal(
      createCommandRunner({
        type: "http",
        endpoint: "https://api.example.com",
        model: "m",
        apiKeyEnv: "KEY",
      }).code,
      "INVALID_VALUE",
    );

    const validCfg = { type: "command", executable: process.execPath, args: ["-e", ""] };
    for (const nonPlain of ["bad", [], new Map(), Object.create({})]) {
      assert.equal(createCommandRunner(validCfg, nonPlain).code, "INVALID_TYPE");
    }
    assert.equal(createCommandRunner(validCfg, { timeoutMs: 5 }).code, "UNKNOWN_PROPERTY");
    assert.equal(createCommandRunner(validCfg, { [Symbol("extra")]: 1 }).code, "UNKNOWN_PROPERTY");
    assert.equal(createCommandRunner(validCfg, { env: [] }).code, "INVALID_TYPE");
    assert.equal(createCommandRunner(validCfg, { maxOutputBytes: 0 }).code, "INVALID_VALUE");
    assert.equal(createCommandRunner(validCfg, { killGraceMs: 0 }).code, "INVALID_VALUE");
    assert.equal(createCommandRunner(validCfg, { cwd: "" }).code, "INVALID_VALUE");
    assert.equal(createCommandRunner(validCfg, { cwd: " " }).ok, true);

    const runnerRes = createCommandRunner(validCfg, null);
    assert.equal(runnerRes.ok, true);
    const runner = runnerRes.value;

    for (const nonPlain of ["bad", [], new Map(), Object.create({})]) {
      assert.equal((await runner.run(makeRequest(), nonPlain)).code, "INVALID_TYPE");
    }
    assert.equal((await runner.run(makeRequest(), { extra: true })).code, "UNKNOWN_PROPERTY");
    assert.equal((await runner.run(makeRequest(), { [Symbol("extra")]: 1 })).code, "UNKNOWN_PROPERTY");
    assert.equal((await runner.run(makeRequest(), { signal: { aborted: false } })).code, "INVALID_TYPE");

    // Unknown runOptions key matching a secret value is redacted in error message
    const secretVal = "secretKeyName123";
    const secRunner = createCommandRunner(
      { ...validCfg, secretEnvNames: ["MY_SECRET"] },
      { env: { PATH: "", MY_SECRET: secretVal } },
    ).value;
    const redErr = await secRunner.run(makeRequest(), { [secretVal]: true });
    assert.equal(redErr.ok, false);
    assert.equal(redErr.code, "UNKNOWN_PROPERTY");
    assert.equal(redErr.message.includes(secretVal), false);
    assert.equal(redErr.message.includes("[REDACTED]"), true);
  });

  it("executes happy-path round-trip, enforces strict env isolation, and redacts repeated secrets across truncation boundaries", async () => {
    await withTempDir(async (tmp) => {
      const okStub = path.join(tmp, "ok-stub.cjs");
      await writeFile(
        okStub,
        `
        let input = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (c) => { input += c; });
        process.stdin.on("end", () => {
          const req = JSON.parse(input);
          const envCheck = {
            unrelated: process.env.UNRELATED_SECRET ?? null,
            v8cov: process.env.NODE_V8_COVERAGE ?? null,
            allowed: process.env.ALLOWED_VAR ?? null,
            secret: process.env.MY_SECRET ?? null,
          };
          process.stdout.write(JSON.stringify({
            version: 1,
            summary: JSON.stringify({ round: req.round, envCheck }),
            findings: [],
            resolutions: [],
          }));
        });
        `,
        "utf8",
      );

      const runnerRes = createCommandRunner(
        {
          type: "command",
          executable: process.execPath,
          args: [okStub],
          envAllowlist: ["ALLOWED_VAR"],
          secretEnvNames: ["MY_SECRET"],
        },
        {
          env: {
            PATH: process.env.PATH ?? "",
            UNRELATED_SECRET: "must-not-leak",
            NODE_V8_COVERAGE: "/tmp/should-not-propagate",
            ALLOWED_VAR: "visible-value",
            MY_SECRET: "super-secret-token-999",
          },
        },
      );
      assert.equal(runnerRes.ok, true);

      const prevV8Cov = process.env.NODE_V8_COVERAGE;
      process.env.NODE_V8_COVERAGE = "/tmp/ambient-v8-cov";
      let res;
      try {
        res = await runnerRes.value.run(makeRequest());
      } finally {
        if (prevV8Cov === undefined) {
          delete process.env.NODE_V8_COVERAGE;
        } else {
          process.env.NODE_V8_COVERAGE = prevV8Cov;
        }
      }
      assert.equal(res.ok, true);
      const parsedSummary = JSON.parse(res.value.summary);
      assert.equal(parsedSummary.round, 1);
      assert.deepEqual(parsedSummary.envCheck, {
        unrelated: null,
        v8cov: null,
        allowed: "visible-value",
        secret: "super-secret-token-999",
      });

      // Multiple secret occurrences: one crossing raw index 512 (proving redaction runs before truncation)
      // and one crossing redacted index 512 (ending in truncated "[REDA" with zero secret prefix).
      const secret = "TOP_SECRET_VALUE_1234567890";
      const leakStub = path.join(tmp, "leak-stub.cjs");
      await writeFile(
        leakStub,
        `
        const s = process.env.MY_SECRET;
        // Raw prefix: "first=" (6) + s (27) + " second=" (8) + s (27) + " " (1) + 435 x's = 504 -> 3rd s crosses raw 512!
        // Redacted prefix: 35 + 435 + 10 ("[REDACTED]") + 27 y's = 507 -> 4th s becomes "[REDACTED]" at 507..517 -> truncated at 512 to "[REDA".
        const msg = "first=" + s + " second=" + s + " " + "x".repeat(435) + s + "y".repeat(27) + s + " tail";
        process.stderr.write(msg);
        process.exitCode = 2;
        `,
        "utf8",
      );
      const leakRunner = createCommandRunner(
        {
          type: "command",
          executable: process.execPath,
          args: [leakStub],
          secretEnvNames: ["MY_SECRET"],
        },
        { env: { PATH: process.env.PATH ?? "", MY_SECRET: secret } },
      ).value;
      const leakRes = await leakRunner.run(makeRequest());
      assert.equal(leakRes.ok, false);
      assert.equal(leakRes.code, "RUNNER_FAILED");
      assert.equal(leakRes.message.includes(secret), false);
      assert.equal(leakRes.message.includes("TOP_SECR"), false);
      const excerpt = leakRes.message.replace(/^command failed with exit code 2: /, "");
      assert.equal(excerpt.length, MAX_ERROR_EXCERPT_CHARS);
      assert.equal(
        excerpt,
        `first=[REDACTED] second=[REDACTED] ${"x".repeat(435)}[REDACTED]${"y".repeat(27)}[REDA`,
      );
    });
  });

  it("enforces preflight MISSING_SECRET_ENV, error classification, zero retries, timeout SIGKILL escalation, and AbortSignal", async () => {
    await withTempDir(async (tmp) => {
      const counterFile = path.join(tmp, "count.txt");
      const preflightMarker = path.join(tmp, "preflight-spawned.txt");
      const preAbortMarker = path.join(tmp, "preabort-spawned.txt");

      // Preflight MISSING_SECRET_ENV does not spawn child
      const preflightStub = path.join(tmp, "preflight.cjs");
      await writeFile(
        preflightStub,
        `require("node:fs").writeFileSync(${JSON.stringify(preflightMarker)}, "ran");`,
        "utf8",
      );
      const missingSecretRunner = createCommandRunner(
        {
          type: "command",
          executable: process.execPath,
          args: [preflightStub],
          secretEnvNames: ["MISSING_KEY"],
        },
        { env: { PATH: process.env.PATH ?? "" } },
      ).value;
      const missingRes = await missingSecretRunner.run(makeRequest());
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.code, "MISSING_SECRET_ENV");
      assert.equal(missingRes.message.includes("MISSING_KEY"), true);
      await assert.rejects(() => readFile(preflightMarker), { code: "ENOENT" });

      // Non-zero exit with zero retries
      const failStub = path.join(tmp, "fail.cjs");
      await writeFile(
        failStub,
        `
        const fs = require("node:fs");
        const prev = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) : 0;
        fs.writeFileSync(${JSON.stringify(counterFile)}, String(prev + 1));
        process.stderr.write("boom");
        process.exitCode = 1;
        `,
        "utf8",
      );
      const failRunner = createCommandRunner({
        type: "command",
        executable: process.execPath,
        args: [failStub],
      }).value;
      const failRes = await failRunner.run(makeRequest());
      assert.equal(failRes.ok, false);
      assert.equal(failRes.code, "RUNNER_FAILED");
      assert.equal(await readFile(counterFile, "utf8"), "1");

      // Malformed JSON stdout (no raw stdout excerpt)
      const malformedStub = path.join(tmp, "malformed.cjs");
      await writeFile(malformedStub, `process.stdout.write("NOT_JSON_RAW_PAYLOAD");`, "utf8");
      const malRes = await createCommandRunner({
        type: "command",
        executable: process.execPath,
        args: [malformedStub],
      }).value.run(makeRequest());
      assert.equal(malRes.ok, false);
      assert.equal(malRes.code, "RUNNER_MALFORMED_OUTPUT");
      assert.equal(malRes.message.includes("NOT_JSON_RAW_PAYLOAD"), false);

      // Schema-invalid JSON stdout
      const invalidSchemaStub = path.join(tmp, "invalid-schema.cjs");
      await writeFile(
        invalidSchemaStub,
        `process.stdout.write(JSON.stringify({ version: 1, summary: "x", findings: [], resolutions: [], extra: 1 }));`,
        "utf8",
      );
      const invRes = await createCommandRunner({
        type: "command",
        executable: process.execPath,
        args: [invalidSchemaStub],
      }).value.run(makeRequest());
      assert.equal(invRes.ok, false);
      assert.equal(invRes.code, "RUNNER_INVALID_RESPONSE");

      // Oversize stdout & stderr
      const bigStdoutStub = path.join(tmp, "big-stdout.cjs");
      await writeFile(bigStdoutStub, `process.stdout.write("a".repeat(2048));`, "utf8");
      const bigOutRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [bigStdoutStub] },
        { maxOutputBytes: 256, killGraceMs: 100 },
      ).value.run(makeRequest());
      assert.equal(bigOutRes.ok, false);
      assert.equal(bigOutRes.code, "RUNNER_OUTPUT_TOO_LARGE");

      const bigStderrStub = path.join(tmp, "big-stderr.cjs");
      await writeFile(bigStderrStub, `process.stderr.write("e".repeat(2048));`, "utf8");
      const bigErrRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [bigStderrStub] },
        { maxOutputBytes: 256, killGraceMs: 100 },
      ).value.run(makeRequest());
      assert.equal(bigErrRes.ok, false);
      assert.equal(bigErrRes.code, "RUNNER_OUTPUT_TOO_LARGE");

      // Missing executable -> RUNNER_SPAWN_ERROR
      const spawnErrRes = await createCommandRunner({
        type: "command",
        executable: path.join(tmp, "does-not-exist-bin"),
      }).value.run(makeRequest());
      assert.equal(spawnErrRes.ok, false);
      assert.equal(spawnErrRes.code, "RUNNER_SPAWN_ERROR");

      // Pre-aborted signal settles in microtask before setImmediate and does not spawn child
      const preAbortStub = path.join(tmp, "preabort.cjs");
      await writeFile(
        preAbortStub,
        `require("node:fs").writeFileSync(${JSON.stringify(preAbortMarker)}, "ran");`,
        "utf8",
      );
      const preAbort = new AbortController();
      preAbort.abort();
      let immediateFired = false;
      const imm = setImmediate(() => {
        immediateFired = true;
      });
      const preAbortRes = await createCommandRunner({
        type: "command",
        executable: process.execPath,
        args: [preAbortStub],
      }).value.run(makeRequest(), { signal: preAbort.signal });
      clearImmediate(imm);
      assert.equal(immediateFired, false);
      assert.equal(preAbortRes.ok, false);
      assert.equal(preAbortRes.code, "RUNNER_ABORTED");
      assert.match(preAbortRes.message, /before start/);
      await assert.rejects(() => readFile(preAbortMarker), { code: "ENOENT" });

      // Mid-flight AbortSignal works even if an earlier listener calls stopImmediatePropagation()
      const slowStub = path.join(tmp, "slow.cjs");
      await writeFile(slowStub, `setTimeout(() => {}, 30000);`, "utf8");
      const midAbort = new AbortController();
      midAbort.signal.addEventListener("abort", (ev) => {
        ev.stopImmediatePropagation();
      });
      setTimeout(() => midAbort.abort(), 100);
      const midAbortRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [slowStub], timeoutSeconds: 10 },
        { killGraceMs: 100 },
      ).value.run(makeRequest(), { signal: midAbort.signal });
      assert.equal(midAbortRes.ok, false);
      assert.equal(midAbortRes.code, "RUNNER_ABORTED");

      // Timeout with SIGTERM-ignoring stub: verify SIGTERM handler installed AND termination well under 30s sleep
      const termReadyMarker = path.join(tmp, "sigterm-installed.txt");
      const ignoreTermStub = path.join(tmp, "ignore-term.cjs");
      await writeFile(
        ignoreTermStub,
        `
        const fs = require("node:fs");
        process.on("SIGTERM", () => {});
        fs.writeFileSync(${JSON.stringify(termReadyMarker)}, "ready");
        setTimeout(() => {}, 30000);
        `,
        "utf8",
      );
      const startMs = Date.now();
      const timeoutRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [ignoreTermStub], timeoutSeconds: 1 },
        { killGraceMs: 100 },
      ).value.run(makeRequest());
      const elapsedMs = Date.now() - startMs;
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.code, "RUNNER_TIMEOUT");
      assert.equal(await readFile(termReadyMarker, "utf8"), "ready");
      assert.equal(elapsedMs < 5000, true, `expected SIGKILL escalation under 5000ms, took ${elapsedMs}ms`);
    });
  });
});
