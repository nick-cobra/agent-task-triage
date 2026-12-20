import { createHash } from "node:crypto";
import { validatePolicy } from "../core/schemas.mjs";

export const DEFAULT_MAX_OUTPUT_BYTES = 1048576;
export const DEFAULT_KILL_GRACE_MS = 1000;
export const MAX_ERROR_EXCERPT_CHARS = 512;

const RUN_OPTIONS_KEYS = new Set(["signal"]);

export function ok(value) {
  return { ok: true, value };
}

export function fail(code, message) {
  return { ok: false, code, message };
}

export function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function checkUnknownKeys(obj, allowedKeys, context) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PROPERTY", `${context}.${key}: unknown property "${key}"`);
    }
  }
  return null;
}

export function validateRunOptions(runOptions) {
  if (runOptions === undefined || runOptions === null) {
    return ok({ signal: undefined });
  }
  if (!isPlainObject(runOptions)) {
    return fail("INVALID_TYPE", "runOptions: expected plain object");
  }
  const unknownErr = checkUnknownKeys(runOptions, RUN_OPTIONS_KEYS, "runOptions");
  if (unknownErr) return unknownErr;

  const signal = runOptions.signal;
  if (signal !== undefined && signal !== null) {
    if (!(signal instanceof AbortSignal)) {
      return fail("INVALID_TYPE", "runOptions.signal: expected AbortSignal");
    }
    return ok({ signal });
  }
  return ok({ signal: undefined });
}

export function redactSecrets(text, secretValues) {
  if (typeof text !== "string") {
    return "";
  }
  if (!Array.isArray(secretValues) || secretValues.length === 0) {
    return text;
  }
  const unique = Array.from(
    new Set(secretValues.filter((v) => typeof v === "string" && v.length > 0)),
  ).sort((a, b) => b.length - a.length);

  let out = text;
  for (let i = 0; i < unique.length; i += 1) {
    out = out.split(unique[i]).join("[REDACTED]");
  }
  return out;
}

export function truncateExcerpt(text, maxChars = MAX_ERROR_EXCERPT_CHARS) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return typeof text === "string" ? text : "";
  }
  return text.slice(0, maxChars);
}

export function computeRunnerBinding(runnerConfig) {
  const policyRes = validatePolicy({
    version: 1,
    rules: [],
    runner: runnerConfig,
  });
  if (!policyRes.ok) {
    return policyRes;
  }
  const runner = policyRes.value.runner;
  let canonical;
  if (runner.type === "command") {
    canonical = {
      type: "command",
      executable: runner.executable,
      args: runner.args ?? [],
      envAllowlist: [...(runner.envAllowlist ?? [])].sort(),
      secretEnvNames: [...(runner.secretEnvNames ?? [])].sort(),
    };
  } else {
    canonical = {
      type: "http",
      endpoint: runner.endpoint.replace(/\/+$/, ""),
      model: runner.model,
      apiKeyEnv: runner.apiKeyEnv,
    };
  }
  const identityDigest = createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
  return ok({
    type: runner.type,
    identityDigest,
  });
}
