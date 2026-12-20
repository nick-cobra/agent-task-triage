import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

function makeValidResponse(summary = "ok") {
  return {
    version: 1,
    summary,
    findings: [],
    resolutions: [],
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
  it("computes deterministic runner bindings with pinned SHA-256 digests and redacts secrets longest-first", () => {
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
    const expectedCmdCanonical = JSON.stringify({
      type: "command",
      executable: "node",
      args: ["runner.mjs"],
      envAllowlist: ["A_VAR", "B_VAR"],
      secretEnvNames: ["A_KEY", "Z_KEY"],
    });
    const expectedCmdDigest = createHash("sha256").update(expectedCmdCanonical, "utf8").digest("hex");

    const b1 = computeRunnerBinding(cmdCfg);
    const b2 = computeRunnerBinding({
      ...cmdCfg,
      envAllowlist: ["A_VAR", "B_VAR"],
      secretEnvNames: ["A_KEY", "Z_KEY"],
    });
    assert.equal(b1.ok, true);
    assert.deepEqual(b1, b2);
    assert.equal(b1.value.type, "command");
    assert.equal(b1.value.identityDigest, expectedCmdDigest);
    assert.equal(validateRunnerBinding(b1.value).ok, true);

    const httpCfg = {
      type: "http",
      endpoint: "https://api.example.com///",
      model: "gpt-4.1",
      apiKeyEnv: "OPENAI_API_KEY",
    };
    const expectedHttpCanonical = JSON.stringify({
      type: "http",
      endpoint: "https://api.example.com",
      model: "gpt-4.1",
      apiKeyEnv: "OPENAI_API_KEY",
    });
    const expectedHttpDigest = createHash("sha256")
      .update(expectedHttpCanonical, "utf8")
      .digest("hex");
    const hb = computeRunnerBinding(httpCfg);
    assert.equal(hb.ok, true);
    assert.equal(hb.value.type, "http");
    assert.equal(hb.value.identityDigest, expectedHttpDigest);
    assert.equal(validateRunnerBinding(hb.value).ok, true);

    // redactSecrets longest-first and non-string handling
    assert.equal(redactSecrets(null, ["abc"]), "");
    assert.equal(redactSecrets(123, ["abc"]), "");
    assert.equal(
      redactSecrets("token=abc-12345 and short=abc", ["abc", "abc-12345", ""]),
      "token=[REDACTED] and short=[REDACTED]",
    );
  });

  it("validates runner config, factory options, and runOptions strictly", async () => {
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
    assert.equal(createCommandRunner(validCfg, "bad").code, "INVALID_TYPE");
    assert.equal(createCommandRunner(validCfg, { timeoutMs: 5 }).code, "UNKNOWN_PROPERTY");
    assert.equal(createCommandRunner(validCfg, { env: [] }).code, "INVALID_TYPE");
    assert.equal(createCommandRunner(validCfg, { maxOutputBytes: 0 }).code, "INVALID_VALUE");
    assert.equal(createCommandRunner(validCfg, { killGraceMs: 0 }).code, "INVALID_VALUE");
    assert.equal(createCommandRunner(validCfg, { cwd: "  " }).code, "INVALID_VALUE");

    const runnerRes = createCommandRunner(validCfg, null);
    assert.equal(runnerRes.ok, true);
    const runner = runnerRes.value;

    assert.equal((await runner.run(makeRequest(), "bad")).code, "INVALID_TYPE");
    assert.equal((await runner.run(makeRequest(), { extra: true })).code, "UNKNOWN_PROPERTY");
    assert.equal((await runner.run(makeRequest(), { signal: { aborted: false } })).code, "INVALID_TYPE");
  });

  it("executes happy-path round-trip, enforces envAllowlist isolation, and redacts secrets across truncation boundaries", async () => {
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
            ALLOWED_VAR: "visible-value",
            MY_SECRET: "super-secret-token-999",
          },
        },
      );
      assert.equal(runnerRes.ok, true);

      const res = await runnerRes.value.run(makeRequest());
      assert.equal(res.ok, true);
      const parsedSummary = JSON.parse(res.value.summary);
      assert.equal(parsedSummary.round, 1);
      assert.deepEqual(parsedSummary.envCheck, {
        unrelated: null,
        allowed: "visible-value",
        secret: "super-secret-token-999",
      });

      // Secret redaction across 512-char truncation boundary
      const secret = "TOP_SECRET_VALUE_1234567890";
      const leakStub = path.join(tmp, "leak-stub.cjs");
      await writeFile(
        leakStub,
        `
        const pad = "x".repeat(500);
        process.stderr.write(pad + process.env.MY_SECRET + " tail " + process.env.MY_SECRET);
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
      assert.equal(leakRes.message.includes("TOP_SECRET_VALUE"), false);
      assert.equal(leakRes.message.includes("[REDACTED]"), true);
      // Excerpt after "command failed with exit code 2: " is at most 512 chars
      const excerpt = leakRes.message.replace(/^command failed with exit code 2: /, "");
      assert.equal(excerpt.length <= MAX_ERROR_EXCERPT_CHARS, true);
    });
  });

  it("enforces preflight MISSING_SECRET_ENV, error classification, zero retries, timeout SIGKILL escalation, and AbortSignal", async () => {
    await withTempDir(async (tmp) => {
      const counterFile = path.join(tmp, "count.txt");
      const markerFile = path.join(tmp, "spawned.txt");

      // Preflight MISSING_SECRET_ENV does not spawn child
      const preflightStub = path.join(tmp, "preflight.cjs");
      await writeFile(
        preflightStub,
        `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran");`,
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
      await assert.rejects(() => readFile(markerFile), { code: "ENOENT" });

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

      // Pre-aborted signal -> RUNNER_ABORTED
      const preAbort = new AbortController();
      preAbort.abort();
      const preAbortRes = await createCommandRunner({
        type: "command",
        executable: process.execPath,
        args: [preflightStub],
      }).value.run(makeRequest(), { signal: preAbort.signal });
      assert.equal(preAbortRes.ok, false);
      assert.equal(preAbortRes.code, "RUNNER_ABORTED");

      // Mid-flight AbortSignal -> RUNNER_ABORTED
      const slowStub = path.join(tmp, "slow.cjs");
      await writeFile(slowStub, `setTimeout(() => {}, 30000);`, "utf8");
      const midAbort = new AbortController();
      setTimeout(() => midAbort.abort(), 100);
      const midAbortRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [slowStub], timeoutSeconds: 10 },
        { killGraceMs: 100 },
      ).value.run(makeRequest(), { signal: midAbort.signal });
      assert.equal(midAbortRes.ok, false);
      assert.equal(midAbortRes.code, "RUNNER_ABORTED");

      // Timeout with SIGTERM-ignoring stub -> escalates to SIGKILL and resolves RUNNER_TIMEOUT
      const ignoreTermStub = path.join(tmp, "ignore-term.cjs");
      await writeFile(
        ignoreTermStub,
        `
        process.on("SIGTERM", () => {});
        setTimeout(() => {}, 30000);
        `,
        "utf8",
      );
      const timeoutRes = await createCommandRunner(
        { type: "command", executable: process.execPath, args: [ignoreTermStub], timeoutSeconds: 1 },
        { killGraceMs: 100 },
      ).value.run(makeRequest());
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.code, "RUNNER_TIMEOUT");
    });
  });
});
