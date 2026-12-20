import { spawn } from "node:child_process";
import {
  validateChallengerRequest,
  validateChallengerResponse,
  validatePolicy,
} from "../core/schemas.mjs";
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_ERROR_EXCERPT_CHARS,
  checkUnknownKeys,
  computeRunnerBinding,
  fail,
  isPlainObject,
  ok,
  redactSecrets,
  truncateExcerpt,
  validateRunOptions,
} from "./shared.mjs";

const COMMAND_OPTIONS_KEYS = new Set(["env", "maxOutputBytes", "killGraceMs", "cwd"]);
const MAX_ALLOWED_OUTPUT_BYTES = 16777216;
const MAX_ALLOWED_KILL_GRACE_MS = 30000;

export function createCommandRunner(config, options) {
  const policyRes = validatePolicy({
    version: 1,
    rules: [],
    runner: config,
  });
  if (!policyRes.ok) {
    return policyRes;
  }
  const runnerConfig = policyRes.value.runner;
  if (runnerConfig.type !== "command") {
    return fail("INVALID_VALUE", 'createCommandRunner: expected runner.type === "command"');
  }

  let env = process.env;
  let maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;
  let killGraceMs = DEFAULT_KILL_GRACE_MS;
  let cwd = undefined;

  if (options !== undefined && options !== null) {
    if (!isPlainObject(options)) {
      return fail("INVALID_TYPE", "options: expected plain object");
    }
    const unknownErr = checkUnknownKeys(options, COMMAND_OPTIONS_KEYS, "options");
    if (unknownErr) return unknownErr;

    if (options.env !== undefined && options.env !== null) {
      if (typeof options.env !== "object" || Array.isArray(options.env)) {
        return fail("INVALID_TYPE", "options.env: expected object");
      }
      env = options.env;
    }

    if (options.maxOutputBytes !== undefined && options.maxOutputBytes !== null) {
      if (typeof options.maxOutputBytes !== "number") {
        return fail("INVALID_TYPE", "options.maxOutputBytes: expected integer");
      }
      if (
        !Number.isInteger(options.maxOutputBytes) ||
        options.maxOutputBytes < 1 ||
        options.maxOutputBytes > MAX_ALLOWED_OUTPUT_BYTES
      ) {
        return fail(
          "INVALID_VALUE",
          `options.maxOutputBytes: must be an integer between 1 and ${MAX_ALLOWED_OUTPUT_BYTES}`,
        );
      }
      maxOutputBytes = options.maxOutputBytes;
    }

    if (options.killGraceMs !== undefined && options.killGraceMs !== null) {
      if (typeof options.killGraceMs !== "number") {
        return fail("INVALID_TYPE", "options.killGraceMs: expected integer");
      }
      if (
        !Number.isInteger(options.killGraceMs) ||
        options.killGraceMs < 1 ||
        options.killGraceMs > MAX_ALLOWED_KILL_GRACE_MS
      ) {
        return fail(
          "INVALID_VALUE",
          `options.killGraceMs: must be an integer between 1 and ${MAX_ALLOWED_KILL_GRACE_MS}`,
        );
      }
      killGraceMs = options.killGraceMs;
    }

    if (options.cwd !== undefined && options.cwd !== null) {
      if (typeof options.cwd !== "string") {
        return fail("INVALID_TYPE", "options.cwd: expected non-empty string");
      }
      if (options.cwd.trim().length === 0) {
        return fail("INVALID_VALUE", "options.cwd: must be a non-empty string");
      }
      cwd = options.cwd;
    }
  }

  const bindingRes = computeRunnerBinding(runnerConfig);
  if (!bindingRes.ok) {
    return bindingRes;
  }
  const binding = bindingRes.value;

  async function run(request, runOptions) {
    const reqRes = validateChallengerRequest(request);
    if (!reqRes.ok) {
      return reqRes;
    }
    const runOptsRes = validateRunOptions(runOptions);
    if (!runOptsRes.ok) {
      return runOptsRes;
    }
    const { signal } = runOptsRes.value;
    if (signal?.aborted) {
      return fail("RUNNER_ABORTED", "command runner aborted before start");
    }

    const secretNames = runnerConfig.secretEnvNames ?? [];
    const secretValues = [];
    for (let i = 0; i < secretNames.length; i += 1) {
      const name = secretNames[i];
      const val = env[name];
      if (typeof val !== "string" || val.length === 0) {
        return fail("MISSING_SECRET_ENV", `missing required secret environment variable "${name}"`);
      }
      secretValues.push(val);
    }

    const childEnv = {};
    if (typeof env.PATH === "string") {
      childEnv.PATH = env.PATH;
    }
    const allowlist = runnerConfig.envAllowlist ?? [];
    for (let i = 0; i < allowlist.length; i += 1) {
      const name = allowlist[i];
      if (typeof env[name] === "string") {
        childEnv[name] = env[name];
      }
    }
    for (let i = 0; i < secretNames.length; i += 1) {
      const name = secretNames[i];
      childEnv[name] = env[name];
    }

    const redact = (msg) => redactSecrets(msg, secretValues);

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(runnerConfig.executable, runnerConfig.args ?? [], {
          shell: false,
          env: childEnv,
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        const msg = err && typeof err.message === "string" ? err.message : "spawn failed";
        resolve(fail("RUNNER_SPAWN_ERROR", redact(`failed to spawn command: ${msg}`)));
        return;
      }

      let settled = false;
      let forcedReason = null;
      let oversizeStream = null;
      let timeoutTimer = null;
      let killTimer = null;

      const stdoutChunks = [];
      let stdoutBytes = 0;
      const stderrChunks = [];
      let stderrBytes = 0;

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const terminateChild = (reason, streamName = null) => {
        if (forcedReason !== null) return;
        forcedReason = reason;
        oversizeStream = streamName;
        try {
          child.kill("SIGTERM");
        } catch {
          // Child may have already exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
        }, killGraceMs);
        killTimer.unref?.();
      };

      const onAbort = () => {
        terminateChild("abort");
      };

      if (signal) {
        if (signal.aborted) {
          terminateChild("abort");
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      timeoutTimer = setTimeout(() => {
        terminateChild("timeout");
      }, runnerConfig.timeoutSeconds * 1000);
      timeoutTimer.unref?.();

      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });

      child.stdout.on("data", (chunk) => {
        if (forcedReason !== null) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          terminateChild("oversize", "stdout");
          child.stdout.destroy();
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk) => {
        if (forcedReason !== null) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxOutputBytes) {
          terminateChild("oversize", "stderr");
          child.stderr.destroy();
          return;
        }
        stderrChunks.push(chunk);
      });

      child.on("error", (err) => {
        const detail = err && typeof err.code === "string" ? err.code : err?.message ?? "spawn error";
        finish(fail("RUNNER_SPAWN_ERROR", redact(`failed to spawn command: ${detail}`)));
      });

      child.on("exit", () => {
        if (forcedReason !== null) {
          child.stdout.destroy();
          child.stderr.destroy();
          if (forcedReason === "timeout") {
            finish(
              fail(
                "RUNNER_TIMEOUT",
                `command timed out after ${runnerConfig.timeoutSeconds}s`,
              ),
            );
          } else if (forcedReason === "abort") {
            finish(fail("RUNNER_ABORTED", "command runner aborted"));
          } else {
            finish(
              fail(
                "RUNNER_OUTPUT_TOO_LARGE",
                `command ${oversizeStream ?? "output"} exceeded ${maxOutputBytes} bytes`,
              ),
            );
          }
        }
      });

      child.on("close", (code, exitSignal) => {
        if (settled) return;
        if (forcedReason === "timeout") {
          finish(
            fail("RUNNER_TIMEOUT", `command timed out after ${runnerConfig.timeoutSeconds}s`),
          );
          return;
        }
        if (forcedReason === "abort") {
          finish(fail("RUNNER_ABORTED", "command runner aborted"));
          return;
        }
        if (forcedReason === "oversize") {
          finish(
            fail(
              "RUNNER_OUTPUT_TOO_LARGE",
              `command ${oversizeStream ?? "output"} exceeded ${maxOutputBytes} bytes`,
            ),
          );
          return;
        }

        if (code !== 0 || exitSignal !== null) {
          const fullStderr = Buffer.concat(stderrChunks).toString("utf8");
          const redactedStderr = redact(fullStderr).trim();
          const excerpt = truncateExcerpt(redactedStderr, MAX_ERROR_EXCERPT_CHARS);
          const statusDesc = exitSignal ? `signal ${exitSignal}` : `exit code ${code}`;
          const msg = excerpt
            ? `command failed with ${statusDesc}: ${excerpt}`
            : `command failed with ${statusDesc}`;
          finish(fail("RUNNER_FAILED", msg));
          return;
        }

        const fullStdout = Buffer.concat(stdoutChunks).toString("utf8");
        let parsed;
        try {
          parsed = JSON.parse(fullStdout);
        } catch {
          finish(fail("RUNNER_MALFORMED_OUTPUT", "command stdout was not valid JSON"));
          return;
        }

        const validated = validateChallengerResponse(parsed);
        if (!validated.ok) {
          finish(
            fail(
              "RUNNER_INVALID_RESPONSE",
              redact(`invalid challenger response: ${validated.message}`),
            ),
          );
          return;
        }

        finish(ok(validated.value));
      });

      try {
        child.stdin.end(`${JSON.stringify(reqRes.value)}\n`, "utf8");
      } catch {
        // Ignore synchronous write error if stdin already closed.
      }
    });
  }

  return ok({ binding, run });
}
