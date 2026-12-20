import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHALLENGER_RESPONSE_SCHEMA,
  MAX_ERROR_EXCERPT_CHARS,
  createCommandRunner,
  createHttpRunner,
} from "../src/index.mjs";

const wrapperPath = fileURLToPath(
  new URL("../examples/http-command-wrapper.mjs", import.meta.url),
);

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
      title: "HTTP task",
      body: "Body text.",
      contextFiles: [],
    },
    changedText: [],
    priorRounds: [],
    responseSchema: structuredClone(CHALLENGER_RESPONSE_SCHEMA),
  };
}

function makeValidResponse(summary = "http-ok") {
  return {
    version: 1,
    summary,
    findings: [],
    resolutions: [],
  };
}

async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const endpoint = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(endpoint);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("OpenAI-compatible HTTP runner and reference command wrapper", () => {
  it("validates runner config, factory options, symbol keys, and runOptions strictly", async () => {
    assert.equal(
      createHttpRunner({ type: "command", executable: "node" }).code,
      "INVALID_VALUE",
    );

    const validCfg = {
      type: "http",
      endpoint: "http://127.0.0.1:8080",
      model: "gpt-4.1",
      apiKeyEnv: "TEST_API_KEY",
    };

    for (const nonPlain of ["bad", [], new Map(), Object.create({})]) {
      assert.equal(createHttpRunner(validCfg, nonPlain).code, "INVALID_TYPE");
    }
    assert.equal(createHttpRunner(validCfg, { extra: 1 }).code, "UNKNOWN_PROPERTY");
    assert.equal(createHttpRunner(validCfg, { [Symbol("extra")]: 1 }).code, "UNKNOWN_PROPERTY");
    assert.equal(createHttpRunner(validCfg, { env: [] }).code, "INVALID_TYPE");
    assert.equal(createHttpRunner(validCfg, { fetchImpl: "nope" }).code, "INVALID_TYPE");
    assert.equal(createHttpRunner(validCfg, { maxResponseBytes: 0 }).code, "INVALID_VALUE");

    const secretVal = "secretHttpKeyValue999";
    const runner = createHttpRunner(validCfg, {
      env: { TEST_API_KEY: secretVal },
    }).value;

    for (const nonPlain of ["bad", [], new Map(), Object.create({})]) {
      assert.equal((await runner.run(makeRequest(), nonPlain)).code, "INVALID_TYPE");
    }
    assert.equal((await runner.run(makeRequest(), { extra: 1 })).code, "UNKNOWN_PROPERTY");
    assert.equal((await runner.run(makeRequest(), { [Symbol("extra")]: 1 })).code, "UNKNOWN_PROPERTY");
    assert.equal((await runner.run(makeRequest(), { signal: { aborted: false } })).code, "INVALID_TYPE");

    // Unknown runOptions key matching API key is redacted
    const keyErr = await runner.run(makeRequest(), { [secretVal]: true });
    assert.equal(keyErr.ok, false);
    assert.equal(keyErr.code, "UNKNOWN_PROPERTY");
    assert.equal(keyErr.message.includes(secretVal), false);
    assert.equal(keyErr.message.includes("[REDACTED]"), true);
  });

  it("executes happy-path round-trip for both createHttpRunner and examples/http-command-wrapper.mjs", async () => {
    const captured = [];
    await withLoopbackServer(
      (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          captured.push({
            method: req.method,
            url: req.url,
            auth: req.headers.authorization,
            body,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify(makeValidResponse(`ok-${captured.length}`)),
                  },
                },
              ],
            }),
          );
        });
      },
      async (endpoint) => {
        const apiKey = "sk-test-happy-key";
        const httpRunner = createHttpRunner(
          {
            type: "http",
            endpoint,
            model: "test-model",
            apiKeyEnv: "TEST_API_KEY",
          },
          { env: { TEST_API_KEY: apiKey } },
        ).value;

        const r1 = await httpRunner.run(makeRequest());
        assert.equal(r1.ok, true);
        assert.equal(r1.value.summary, "ok-1");

        // Invoke examples/http-command-wrapper.mjs via createCommandRunner against the same server
        const cmdRunner = createCommandRunner(
          {
            type: "command",
            executable: process.execPath,
            args: [
              wrapperPath,
              "--endpoint",
              endpoint,
              "--model",
              "test-model",
              "--api-key-env",
              "TEST_API_KEY",
              "--timeout-seconds",
              "10",
            ],
            secretEnvNames: ["TEST_API_KEY"],
          },
          { env: { PATH: process.env.PATH ?? "", TEST_API_KEY: apiKey } },
        ).value;

        const r2 = await cmdRunner.run(makeRequest());
        assert.equal(r2.ok, true);
        assert.equal(r2.value.summary, "ok-2");

        assert.equal(captured.length, 2);
        for (const call of captured) {
          assert.equal(call.method, "POST");
          assert.equal(call.url, "/v1/chat/completions");
          assert.equal(call.auth, `Bearer ${apiKey}`);
          assert.equal(call.body.model, "test-model");
          assert.deepEqual(call.body.response_format, { type: "json_object" });
          assert.equal(call.body.messages.length, 2);
          assert.equal(call.body.messages[0].role, "system");
          assert.equal(call.body.messages[0].content, "Review task.");
          assert.equal(call.body.messages[1].role, "user");
          assert.equal(JSON.parse(call.body.messages[1].content).task.id, "task-1");
        }
      },
    );
  });

  it("enforces preflight MISSING_API_KEY, pre-abort microtask settlement, error classification, zero retries, and redaction", async () => {
    let requestCount = 0;
    let redirectTargetHit = false;
    let mode = "ok";
    const apiKey = "TOP_SECRET_HTTP_KEY_987654321";

    await withLoopbackServer(
      (req, res) => {
        if (req.url === "/redirected") {
          redirectTargetHit = true;
          res.writeHead(200);
          res.end("{}");
          return;
        }
        requestCount += 1;
        req.resume();
        if (mode === "302") {
          res.writeHead(302, { location: "/redirected" });
          res.end();
        } else if (mode === "401-boundary") {
          res.writeHead(401, { "content-type": "text/plain" });
          // Secret crosses raw index 512 (495 + 29 = 524); tail ensures redacted length > 512
          res.end("e".repeat(495) + apiKey + " tail-padding-extra");
        } else if (mode === "401-overcap") {
          res.writeHead(401, { "content-type": "text/plain" });
          // Secret straddles maxResponseBytes = 64 (55..84)
          res.end("p".repeat(55) + apiKey + "q".repeat(50));
        } else if (mode === "403") {
          res.writeHead(403);
          res.end("forbidden");
        } else if (mode === "429") {
          res.writeHead(429);
          res.end("rate limit");
        } else if (mode === "500") {
          res.writeHead(500);
          res.end("server error");
        } else if (mode === "503") {
          res.writeHead(503);
          res.end("unavailable");
        } else if (mode === "400") {
          res.writeHead(400);
          res.end("bad request");
        } else if (mode === "oversize-200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("a".repeat(2048));
        } else if (mode === "bad-outer-json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("NOT_JSON");
        } else if (mode === "missing-content") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: {} }] }));
        } else if (mode === "bad-inner-json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "{bad" } }] }));
        } else if (mode === "invalid-schema") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      version: 1,
                      summary: "x",
                      findings: [],
                      resolutions: [],
                      extra: 1,
                    }),
                  },
                },
              ],
            }),
          );
        } else if (mode === "stall-body") {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"choices":[');
          // Leave stream open without ending
        } else if (mode === "slow") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end("{}");
            }
          }, 15000).unref();
        }
      },
      async (endpoint) => {
        const makeRunner = (extraCfg = {}, extraOpts = {}) =>
          createHttpRunner(
            {
              type: "http",
              endpoint,
              model: "m",
              apiKeyEnv: "TEST_API_KEY",
              ...extraCfg,
            },
            { env: { TEST_API_KEY: apiKey }, ...extraOpts },
          ).value;

        // Preflight MISSING_API_KEY sends 0 fetchImpl calls and 0 server requests
        requestCount = 0;
        let preflightFetchCalls = 0;
        const missingRes = await makeRunner(
          {},
          {
            env: {},
            fetchImpl: async (...args) => {
              preflightFetchCalls += 1;
              return fetch(...args);
            },
          },
        ).run(makeRequest());
        assert.equal(missingRes.ok, false);
        assert.equal(missingRes.code, "MISSING_API_KEY");
        assert.equal(missingRes.message.includes("TEST_API_KEY"), true);
        assert.equal(preflightFetchCalls, 0);
        assert.equal(requestCount, 0);

        // Pre-aborted signal settles before setImmediate and sends 0 fetchImpl calls
        const preAbort = new AbortController();
        preAbort.abort();
        let immFired = false;
        let preAbortFetchCalls = 0;
        const imm = setImmediate(() => {
          immFired = true;
        });
        const preAbortRes = await makeRunner(
          {},
          {
            fetchImpl: async (...args) => {
              preAbortFetchCalls += 1;
              return fetch(...args);
            },
          },
        ).run(makeRequest(), { signal: preAbort.signal });
        clearImmediate(imm);
        assert.equal(immFired, false);
        assert.equal(preAbortRes.ok, false);
        assert.equal(preAbortRes.code, "RUNNER_ABORTED");
        assert.equal(preAbortFetchCalls, 0);
        assert.equal(requestCount, 0);

        // 302 redirect refused, redirect target never hit, 1 request only
        mode = "302";
        requestCount = 0;
        const redirRes = await makeRunner().run(makeRequest());
        assert.equal(redirRes.ok, false);
        assert.equal(redirRes.code, "RUNNER_REDIRECT_REFUSED");
        assert.equal(redirectTargetHit, false);
        assert.equal(requestCount, 1);

        // opaqueredirect via mock fetchImpl (including non-promise body.cancel) -> RUNNER_REDIRECT_REFUSED (single attempt)
        let opaqueCalls = 0;
        const opaqueRes = await makeRunner(
          {},
          {
            fetchImpl: async () => {
              opaqueCalls += 1;
              return {
                type: "opaqueredirect",
                status: 0,
                body: {
                  cancel() {
                    return undefined;
                  },
                },
              };
            },
          },
        ).run(makeRequest());
        assert.equal(opaqueRes.ok, false);
        assert.equal(opaqueRes.code, "RUNNER_REDIRECT_REFUSED");
        assert.equal(opaqueCalls, 1);

        // 401 echoing trimmed form of a whitespace-padded API key -> redacted in result
        const trimmedSecret = "sk-padded-secret-token-7777";
        const paddedSecret = `  ${trimmedSecret}\n`;
        const paddedRes = await makeRunner(
          {},
          {
            env: { TEST_API_KEY: paddedSecret },
            fetchImpl: async () =>
              new Response(`unauthorized token ${trimmedSecret}`, { status: 401 }),
          },
        ).run(makeRequest());
        assert.equal(paddedRes.ok, false);
        assert.equal(paddedRes.code, "RUNNER_AUTH_ERROR");
        assert.equal(paddedRes.message.includes(trimmedSecret), false);
        assert.equal(paddedRes.message.includes(paddedSecret), false);
        assert.equal(paddedRes.message.includes("[REDACTED]"), true);

        // Invalid NaN status -> RUNNER_NETWORK_ERROR (never enters 2xx path)
        const nanStatusRes = await makeRunner(
          {},
          {
            fetchImpl: async () => ({ status: Number.NaN, body: null }),
          },
        ).run(makeRequest());
        assert.equal(nanStatusRes.ok, false);
        assert.equal(nanStatusRes.code, "RUNNER_NETWORK_ERROR");

        // 401 redaction across raw index 512
        mode = "401-boundary";
        requestCount = 0;
        const authBoundaryRes = await makeRunner().run(makeRequest());
        assert.equal(authBoundaryRes.ok, false);
        assert.equal(authBoundaryRes.code, "RUNNER_AUTH_ERROR");
        assert.equal(authBoundaryRes.message.includes("TOP_SECRET"), false);
        assert.equal(authBoundaryRes.message.includes("[REDACTED]"), true);
        const excerpt = authBoundaryRes.message.replace(/^HTTP request failed with status 401: /, "");
        assert.equal(excerpt.length, MAX_ERROR_EXCERPT_CHARS);
        assert.equal(requestCount, 1);

        // 401 over maxResponseBytes (64) where key straddles byte 64 -> excerpt omitted, zero leak
        mode = "401-overcap";
        requestCount = 0;
        const overCap401 = await makeRunner({}, { maxResponseBytes: 64 }).run(makeRequest());
        assert.equal(overCap401.ok, false);
        assert.equal(overCap401.code, "RUNNER_AUTH_ERROR");
        assert.equal(overCap401.message.includes("TOP_SECRET"), false);
        assert.equal(overCap401.message.includes("ppp"), false);
        assert.match(overCap401.message, /omitted/);
        assert.equal(requestCount, 1);

        // Status classifications & zero retries
        for (const [m, expectedCode] of [
          ["403", "RUNNER_AUTH_ERROR"],
          ["429", "RUNNER_RATE_LIMITED"],
          ["500", "RUNNER_UPSTREAM_ERROR"],
          ["503", "RUNNER_UPSTREAM_ERROR"],
          ["400", "RUNNER_HTTP_ERROR"],
          ["bad-outer-json", "RUNNER_MALFORMED_OUTPUT"],
          ["missing-content", "RUNNER_MALFORMED_OUTPUT"],
          ["bad-inner-json", "RUNNER_MALFORMED_OUTPUT"],
          ["invalid-schema", "RUNNER_INVALID_RESPONSE"],
        ]) {
          mode = m;
          requestCount = 0;
          const res = await makeRunner().run(makeRequest());
          assert.equal(res.ok, false, `expected failure for mode ${m}`);
          assert.equal(res.code, expectedCode, `wrong code for mode ${m}`);
          assert.equal(requestCount, 1, `expected zero retries for mode ${m}`);
        }

        // Oversize 200 response -> RUNNER_OUTPUT_TOO_LARGE
        mode = "oversize-200";
        requestCount = 0;
        const bigRes = await makeRunner({}, { maxResponseBytes: 256 }).run(makeRequest());
        assert.equal(bigRes.ok, false);
        assert.equal(bigRes.code, "RUNNER_OUTPUT_TOO_LARGE");
        assert.equal(requestCount, 1);

        // Network failure -> RUNNER_NETWORK_ERROR (single attempt, redacted, safe against hostile error getter)
        let netCalls = 0;
        const netRes = await makeRunner(
          {},
          {
            fetchImpl: async () => {
              netCalls += 1;
              throw new Error(`connection refused with ${apiKey}`);
            },
          },
        ).run(makeRequest());
        assert.equal(netRes.ok, false);
        assert.equal(netRes.code, "RUNNER_NETWORK_ERROR");
        assert.equal(netRes.message.includes(apiKey), false);
        assert.equal(netRes.message.includes("[REDACTED]"), true);
        assert.equal(netCalls, 1);

        // Hostile rejection with throwing .message getter never rejects run()
        const hostileErr = {};
        Object.defineProperty(hostileErr, "message", {
          get() {
            throw new Error("boom getter");
          },
        });
        const hostileRes = await makeRunner(
          {},
          {
            fetchImpl: async () => {
              throw hostileErr;
            },
          },
        ).run(makeRequest());
        assert.equal(hostileRes.ok, false);
        assert.equal(hostileRes.code, "RUNNER_NETWORK_ERROR");

        // Real loopback connection-refused network failure
        const closedServer = http.createServer();
        await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
        const closedPort = closedServer.address().port;
        await new Promise((resolve) => closedServer.close(resolve));
        const realNetRes = await createHttpRunner(
          {
            type: "http",
            endpoint: `http://127.0.0.1:${closedPort}`,
            model: "m",
            apiKeyEnv: "TEST_API_KEY",
          },
          { env: { TEST_API_KEY: apiKey } },
        ).value.run(makeRequest());
        assert.equal(realNetRes.ok, false);
        assert.equal(realNetRes.code, "RUNNER_NETWORK_ERROR");

        // Stalled body stream timeout -> RUNNER_TIMEOUT (real server + independent mock ReadableStream)
        mode = "stall-body";
        const stallRes = await makeRunner({ timeoutSeconds: 1 }).run(makeRequest());
        assert.equal(stallRes.ok, false);
        assert.equal(stallRes.code, "RUNNER_TIMEOUT");

        const independentStallRes = await makeRunner(
          { timeoutSeconds: 1 },
          {
            fetchImpl: async () => ({
              status: 200,
              body: new ReadableStream({
                start() {
                  // Never enqueues or closes, ignoring AbortSignal
                },
              }),
            }),
          },
        ).run(makeRequest());
        assert.equal(independentStallRes.ok, false);
        assert.equal(independentStallRes.code, "RUNNER_TIMEOUT");

        // Mid-flight AbortSignal (with earlier stopImmediatePropagation listener) -> RUNNER_ABORTED
        mode = "slow";
        const midAbort = new AbortController();
        midAbort.signal.addEventListener("abort", (ev) => ev.stopImmediatePropagation());
        setTimeout(() => midAbort.abort(), 100);
        const abortRes = await makeRunner({ timeoutSeconds: 10 }).run(makeRequest(), {
          signal: midAbort.signal,
        });
        assert.equal(abortRes.ok, false);
        assert.equal(abortRes.code, "RUNNER_ABORTED");
      },
    );
  });

  it("validates examples/http-command-wrapper.mjs error paths and never calls process.exit", async () => {
    const wrapperSource = readFileSync(wrapperPath, "utf8");
    assert.equal(wrapperSource.includes("process.exit("), false);

    // Missing required flags -> exit 1
    const missingFlags = spawnSync(process.execPath, [wrapperPath], { encoding: "utf8" });
    assert.equal(missingFlags.status, 1);
    assert.match(missingFlags.stderr, /required options/);

    // Unknown flag carrying the env API key -> exit 1, empty stdout, non-empty redacted stderr
    const flagSecret = "sk-unknown-flag-secret-value-9999";
    const unknownFlag = spawnSync(
      process.execPath,
      [wrapperPath, "--api-key-env", "TEST_API_KEY", `--${flagSecret}`],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_API_KEY: flagSecret },
      },
    );
    assert.equal(unknownFlag.status, 1);
    assert.equal(unknownFlag.stdout, "");
    assert.equal(unknownFlag.stderr.trim().length > 0, true);
    assert.equal(unknownFlag.stderr.includes(flagSecret), false);

    // Duplicate flag -> exit 1
    const dupFlag = spawnSync(
      process.execPath,
      [
        wrapperPath,
        "--endpoint",
        "http://127.0.0.1:1",
        "--endpoint",
        "http://127.0.0.1:2",
        "--model",
        "m",
        "--api-key-env",
        "KEY",
      ],
      { encoding: "utf8" },
    );
    assert.equal(dupFlag.status, 1);
    assert.match(dupFlag.stderr, /duplicate option/);

    // Invalid --timeout-seconds -> exit 1
    const badTimeout = spawnSync(
      process.execPath,
      [
        wrapperPath,
        "--endpoint",
        "http://127.0.0.1:1",
        "--model",
        "m",
        "--api-key-env",
        "KEY",
        "--timeout-seconds",
        "10abc",
      ],
      { encoding: "utf8" },
    );
    assert.equal(badTimeout.status, 1);
    assert.match(badTimeout.stderr, /positive integer/);

    // Malformed stdin JSON -> exit 1
    const badStdin = spawnSync(
      process.execPath,
      [
        wrapperPath,
        "--endpoint",
        "http://127.0.0.1:1",
        "--model",
        "m",
        "--api-key-env",
        "KEY",
      ],
      { input: "{bad-json", encoding: "utf8" },
    );
    assert.equal(badStdin.status, 1);
    assert.match(badStdin.stderr, /not valid JSON/);

    // HTTP failure through wrapper: spawn wrapper directly and verify raw stderr redaction, empty stdout, and exit code 1
    const secret = "WRAPPER_SECRET_TOKEN_XYZ";
    await withLoopbackServer(
      (_req, res) => {
        res.writeHead(401);
        res.end(`bad key ${secret}`);
      },
      async (endpoint) => {
        const directRun = await new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              wrapperPath,
              "--endpoint",
              endpoint,
              "--model",
              "m",
              "--api-key-env",
              "WRAP_KEY",
            ],
            {
              env: { PATH: process.env.PATH ?? "", WRAP_KEY: secret },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (c) => {
            stdout += c;
          });
          child.stderr.on("data", (c) => {
            stderr += c;
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(JSON.stringify(makeRequest()), "utf8");
        });
        assert.equal(directRun.code, 1);
        assert.equal(directRun.stdout, "");
        assert.match(directRun.stderr, /RUNNER_AUTH_ERROR/);
        assert.equal(directRun.stderr.includes(secret), false);
        assert.equal(directRun.stderr.includes("[REDACTED]"), true);
      },
    );
  });
});
