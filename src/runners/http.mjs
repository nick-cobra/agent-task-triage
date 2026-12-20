import { addAbortListener } from "node:events";
import {
  validateChallengerRequest,
  validateChallengerResponse,
  validatePolicy,
} from "../core/schemas.mjs";
import {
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

const HTTP_OPTIONS_KEYS = new Set(["env", "fetchImpl", "maxResponseBytes"]);
const MAX_ALLOWED_RESPONSE_BYTES = 16777216;

function classifyNon2xxStatus(status) {
  if (status === 401 || status === 403) return "RUNNER_AUTH_ERROR";
  if (status === 429) return "RUNNER_RATE_LIMITED";
  if (status >= 500 && status <= 599) return "RUNNER_UPSTREAM_ERROR";
  return "RUNNER_HTTP_ERROR";
}

function safeErrorMessage(err, fallback) {
  try {
    return err && typeof err.message === "string" && err.message.length > 0
      ? err.message
      : fallback;
  } catch {
    return fallback;
  }
}

function cancelQuietly(target) {
  try {
    const result = target?.cancel?.();
    if (result !== undefined && result !== null) {
      Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Best-effort cancellation.
  }
}

async function readBoundedStream(body, maxBytes, signal) {
  if (!body || typeof body.getReader !== "function") {
    return { truncated: false, text: "" };
  }
  const reader = body.getReader();
  const chunks = [];
  let totalBytes = 0;

  let abortDisposable = null;
  const abortPromise = new Promise((_, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    abortDisposable = addAbortListener(signal, () => {
      reject(new Error("aborted"));
    });
  });
  // Prevent unhandled rejection if read completes before abort fires.
  abortPromise.catch(() => {});

  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        cancelQuietly(reader);
        return { truncated: true, text: "" };
      }
      chunks.push(buf);
    }
  } catch (err) {
    cancelQuietly(reader);
    throw err;
  } finally {
    if (abortDisposable) {
      abortDisposable[Symbol.dispose]();
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader already released.
    }
  }
  return {
    truncated: false,
    text: Buffer.concat(chunks).toString("utf8"),
  };
}

export function createHttpRunner(config, options) {
  const policyRes = validatePolicy({
    version: 1,
    rules: [],
    runner: config,
  });
  if (!policyRes.ok) {
    return policyRes;
  }
  const runnerConfig = policyRes.value.runner;
  if (runnerConfig.type !== "http") {
    return fail("INVALID_VALUE", 'createHttpRunner: expected runner.type === "http"');
  }

  let env = process.env;
  let fetchImpl = globalThis.fetch;
  let maxResponseBytes = DEFAULT_MAX_OUTPUT_BYTES;

  if (options !== undefined && options !== null) {
    if (!isPlainObject(options)) {
      return fail("INVALID_TYPE", "options: expected plain object");
    }
    const unknownErr = checkUnknownKeys(options, HTTP_OPTIONS_KEYS, "options");
    if (unknownErr) return unknownErr;

    if (options.env !== undefined && options.env !== null) {
      if (typeof options.env !== "object" || Array.isArray(options.env)) {
        return fail("INVALID_TYPE", "options.env: expected object");
      }
      env = options.env;
    }

    if (options.fetchImpl !== undefined && options.fetchImpl !== null) {
      if (typeof options.fetchImpl !== "function") {
        return fail("INVALID_TYPE", "options.fetchImpl: expected function");
      }
      fetchImpl = options.fetchImpl;
    }

    if (options.maxResponseBytes !== undefined && options.maxResponseBytes !== null) {
      if (typeof options.maxResponseBytes !== "number") {
        return fail("INVALID_TYPE", "options.maxResponseBytes: expected integer");
      }
      if (
        !Number.isInteger(options.maxResponseBytes) ||
        options.maxResponseBytes < 1 ||
        options.maxResponseBytes > MAX_ALLOWED_RESPONSE_BYTES
      ) {
        return fail(
          "INVALID_VALUE",
          `options.maxResponseBytes: must be an integer between 1 and ${MAX_ALLOWED_RESPONSE_BYTES}`,
        );
      }
      maxResponseBytes = options.maxResponseBytes;
    }
  }

  if (typeof fetchImpl !== "function") {
    return fail("INVALID_TYPE", "fetchImpl: global fetch is not available");
  }

  const bindingRes = computeRunnerBinding(runnerConfig);
  if (!bindingRes.ok) {
    return bindingRes;
  }
  const binding = bindingRes.value;
  const targetUrl = `${runnerConfig.endpoint.replace(/\/+$/, "")}/v1/chat/completions`;

  async function run(request, runOptions) {
    let rawApiKey;
    try {
      rawApiKey = env[runnerConfig.apiKeyEnv];
    } catch {
      rawApiKey = undefined;
    }
    const trimmedApiKey = typeof rawApiKey === "string" ? rawApiKey.trim() : "";
    const secretValues = [];
    if (typeof rawApiKey === "string" && rawApiKey.length > 0) {
      secretValues.push(rawApiKey);
    }
    if (trimmedApiKey.length > 0 && trimmedApiKey !== rawApiKey) {
      secretValues.push(trimmedApiKey);
    }
    const redact = (msg) => redactSecrets(msg, secretValues);
    const failRedacted = (code, msg) => fail(code, redact(msg));

    let timeoutTimer = null;
    let abortDisposable = null;
    let timedOut = false;
    let externallyAborted = false;
    let signal = undefined;

    try {
      const reqRes = validateChallengerRequest(request);
      if (!reqRes.ok) {
        return failRedacted(reqRes.code, reqRes.message);
      }
      const runOptsRes = validateRunOptions(runOptions);
      if (!runOptsRes.ok) {
        return failRedacted(runOptsRes.code, runOptsRes.message);
      }
      signal = runOptsRes.value.signal;
      if (signal?.aborted) {
        return failRedacted("RUNNER_ABORTED", "http runner aborted before start");
      }

      if (trimmedApiKey.length === 0) {
        return failRedacted(
          "MISSING_API_KEY",
          `missing required API key environment variable "${runnerConfig.apiKeyEnv}"`,
        );
      }

      const controller = new AbortController();
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, runnerConfig.timeoutSeconds * 1000);
      timeoutTimer.unref?.();

      if (signal) {
        if (signal.aborted) {
          externallyAborted = true;
          controller.abort();
        } else {
          abortDisposable = addAbortListener(signal, () => {
            externallyAborted = true;
            controller.abort();
          });
        }
      }

      const payload = JSON.stringify({
        model: runnerConfig.model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: reqRes.value.instructions },
          { role: "user", content: JSON.stringify(reqRes.value) },
        ],
      });

      const response = await fetchImpl(targetUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${trimmedApiKey}`,
        },
        body: payload,
        signal: controller.signal,
      });

      if (
        !response ||
        typeof response !== "object" ||
        typeof response.status !== "number" ||
        !Number.isInteger(response.status) ||
        response.status < 0 ||
        response.status > 999
      ) {
        return failRedacted("RUNNER_NETWORK_ERROR", "invalid HTTP response object");
      }

      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status <= 399)
      ) {
        cancelQuietly(response.body);
        return failRedacted(
          "RUNNER_REDIRECT_REFUSED",
          `HTTP redirects are not allowed (status ${response.status})`,
        );
      }

      if (response.status < 200 || response.status > 299) {
        const code = classifyNon2xxStatus(response.status);
        const bodyRead = await readBoundedStream(
          response.body,
          maxResponseBytes,
          controller.signal,
        );
        if (bodyRead.truncated) {
          return failRedacted(
            code,
            `HTTP request failed with status ${response.status} (error body exceeded ${maxResponseBytes} bytes; omitted)`,
          );
        }
        const redactedBody = redact(bodyRead.text).trim();
        const excerpt = truncateExcerpt(redactedBody, MAX_ERROR_EXCERPT_CHARS);
        const msg = excerpt
          ? `HTTP request failed with status ${response.status}: ${excerpt}`
          : `HTTP request failed with status ${response.status}`;
        return failRedacted(code, msg);
      }

      const bodyRead = await readBoundedStream(
        response.body,
        maxResponseBytes,
        controller.signal,
      );
      if (bodyRead.truncated) {
        return failRedacted(
          "RUNNER_OUTPUT_TOO_LARGE",
          `HTTP response body exceeded ${maxResponseBytes} bytes`,
        );
      }

      let outer;
      try {
        outer = JSON.parse(bodyRead.text);
      } catch {
        return failRedacted("RUNNER_MALFORMED_OUTPUT", "HTTP response body was not valid JSON");
      }

      const content = outer?.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        return failRedacted(
          "RUNNER_MALFORMED_OUTPUT",
          "HTTP response missing string choices[0].message.content",
        );
      }

      let inner;
      try {
        inner = JSON.parse(content);
      } catch {
        return failRedacted(
          "RUNNER_MALFORMED_OUTPUT",
          "HTTP response choices[0].message.content was not valid JSON",
        );
      }

      const validated = validateChallengerResponse(inner);
      if (!validated.ok) {
        return failRedacted(
          "RUNNER_INVALID_RESPONSE",
          `invalid challenger response: ${validated.message}`,
        );
      }

      return ok(validated.value);
    } catch (err) {
      if (timedOut) {
        return failRedacted(
          "RUNNER_TIMEOUT",
          `HTTP request timed out after ${runnerConfig.timeoutSeconds}s`,
        );
      }
      if (externallyAborted || signal?.aborted) {
        return failRedacted("RUNNER_ABORTED", "http runner aborted");
      }
      const detail = safeErrorMessage(err, "network error");
      return failRedacted("RUNNER_NETWORK_ERROR", `HTTP request failed: ${detail}`);
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (abortDisposable) {
        abortDisposable[Symbol.dispose]();
      }
    }
  }

  return ok({ binding, run });
}
