import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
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
      if (options.cwd.length === 0) {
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
    // Snapshot all configured secret env values once upfront so every error path redacts them
    // and childEnv receives the exact same snapshotted values.
    const secretNames = runnerConfig.secretEnvNames ?? [];
    const secretEntries = new Map();
    const secretValues = [];
    let missingSecretName = null;
    for (let i = 0; i < secretNames.length; i += 1) {
      const name = secretNames[i];
      let val;
      try {
        val = env[name];
      } catch {
        val = undefined;
      }
      if (typeof val === "string" && val.length > 0) {
        secretEntries.set(name, val);
        secretValues.push(val);
      } else if (missingSecretName === null) {
        missingSecretName = name;
      }
    }

    const redact = (msg) => redactSecrets(msg, secretValues);
    const failRedacted = (code, msg) => fail(code, redact(msg));

    const reqRes = validateChallengerRequest(request);
    if (!reqRes.ok) {
      return failRedacted(reqRes.code, reqRes.message);
    }
    const runOptsRes = validateRunOptions(runOptions);
    if (!runOptsRes.ok) {
      return failRedacted(runOptsRes.code, runOptsRes.message);
    }
    const { signal } = runOptsRes.value;
    if (signal?.aborted) {
      return failRedacted("RUNNER_ABORTED", "command runner aborted before start");
    }

    if (missingSecretName !== null) {
      return failRedacted(
        "MISSING_SECRET_ENV",
        `missing required secret environment variable "${missingSecretName}"`,
      );
    }

    // Build null-prototype childEnv containing strictly PATH, envAllowlist, and secretEnvNames.
    const childEnv = Object.create(null);
    const allowlist = runnerConfig.envAllowlist ?? [];
    const allowSet = new Set(allowlist);
    const secretSet = new Set(secretNames);

    // Suppress Node 22 automatic forwarding of ambient NODE_V8_COVERAGE unless explicitly allowed.
    if (!allowSet.has("NODE_V8_COVERAGE") && !secretSet.has("NODE_V8_COVERAGE")) {
      childEnv.NODE_V8_COVERAGE = undefined;
    }

    try {
      if (typeof env.PATH === "string") {
        childEnv.PATH = env.PATH;
      }
    } catch {
      // Ignore unreadable PATH accessor.
    }
    for (let i = 0; i < allowlist.length; i += 1) {
      const name = allowlist[i];
      try {
        const val = env[name];
        if (typeof val === "string") {
          childEnv[name] = val;
        }
      } catch {
        // Ignore unreadable allowlisted accessor.
      }
    }
    for (const [name, val] of secretEntries) {
      childEnv[name] = val;
    }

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
        resolve(failRedacted("RUNNER_SPAWN_ERROR", `failed to spawn command: ${msg}`));
        return;
      }

      let settled = false;
      let childExited = false;
      let forcedReason = null;
      let oversizeStream = null;
      let timeoutTimer = null;
      let killTimer = null;
      let abortDisposable = null;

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
        if (abortDisposable) {
          abortDisposable[Symbol.dispose]();
          abortDisposable = null;
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const buildForcedResult = () => {
        if (forcedReason === "timeout") {
          return failRedacted(
            "RUNNER_TIMEOUT",
            `command timed out after ${runnerConfig.timeoutSeconds}s`,
          );
        }
        if (forcedReason === "abort") {
          return failRedacted("RUNNER_ABORTED", "command runner aborted");
        }
        return failRedacted(
          "RUNNER_OUTPUT_TOO_LARGE",
          `command ${oversizeStream ?? "output"} exceeded ${maxOutputBytes} bytes`,
        );
      };

      child.on("error", (err) => {
        if (forcedReason !== null) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildForcedResult());
          return;
        }
        const detail = err && typeof err.code === "string" ? err.code : err?.message ?? "spawn error";
        finish(failRedacted("RUNNER_SPAWN_ERROR", `failed to spawn command: ${detail}`));
      });

      const terminateChild = (reason, streamName = null) => {
        if (forcedReason !== null) return;
        forcedReason = reason;
        oversizeStream = streamName;

        if (childExited) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildForcedResult());
          return;
        }

        // Schedule SIGKILL escalation before signalling SIGTERM so synchronous kill errors cannot orphan timers.
        killTimer = setTimeout(() => {
          if (settled || childExited) return;
          try {
            child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
        }, killGraceMs);
        killTimer.unref?.();

        try {
          child.kill("SIGTERM");
        } catch {
          // Child may have exited or refused SIGTERM; killTimer/exit will settle.
        }
      };

      const onAbort = () => {
        terminateChild("abort");
      };

      if (signal) {
        if (signal.aborted) {
          terminateChild("abort");
        } else {
          abortDisposable = addAbortListener(signal, onAbort);
        }
      }

      timeoutTimer = setTimeout(() => {
        terminateChild("timeout");
      }, runnerConfig.timeoutSeconds * 1000);
      timeoutTimer.unref?.();

      child.stdin?.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });

      child.stdout?.on("data", (chunk) => {
        if (forcedReason !== null) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          terminateChild("oversize", "stdout");
          child.stdout?.destroy();
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk) => {
        if (forcedReason !== null) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxOutputBytes) {
          terminateChild("oversize", "stderr");
          child.stderr?.destroy();
          return;
        }
        stderrChunks.push(chunk);
      });

      child.on("exit", () => {
        childExited = true;
        if (forcedReason !== null) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildForcedResult());
        }
      });

      child.on("close", (code, exitSignal) => {
        if (settled) return;
        if (forcedReason !== null) {
          finish(buildForcedResult());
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
          finish(failRedacted("RUNNER_MALFORMED_OUTPUT", "command stdout was not valid JSON"));
          return;
        }

        const validated = validateChallengerResponse(parsed);
        if (!validated.ok) {
          finish(
            failRedacted(
              "RUNNER_INVALID_RESPONSE",
              `invalid challenger response: ${validated.message}`,
            ),
          );
          return;
        }

        finish(ok(validated.value));
      });

      try {
        child.stdin?.end(`${JSON.stringify(reqRes.value)}\n`, "utf8");
      } catch {
        // Ignore synchronous write error if stdin already closed.
      }
    });
  }

  return ok({ binding, run });
}
