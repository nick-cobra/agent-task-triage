export const SCHEMA_VERSION = 1;
export const DEFAULT_MAX_ROUNDS = 3;
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_RESPONSE_SCHEMA_DEPTH = 64;
export const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const SOURCE_LOCATION_PATTERN = /[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+:\d+/;
export const FINDING_CONFIDENCES = Object.freeze(["high", "medium", "low"]);

const INTERNAL_ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const INTERNAL_SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const FINDING_SEVERITIES = new Set(["blocking", "advisory"]);
const INTERNAL_FINDING_CONFIDENCES = new Set(["high", "medium", "low"]);
const ANSWER_DISPOSITIONS = new Set(["accepted", "rejected", "human-decision"]);
const RESOLUTION_STATUSES = new Set(["resolved", "upheld", "withdrawn"]);
const RUNNER_TYPES = new Set(["command", "http"]);
const VERDICTS = new Set(["ready", "needs-input", "in-progress", "failed"]);

const CONTEXT_FILE_KEYS = new Set(["path", "sha256", "content"]);
const TASK_SNAPSHOT_KEYS = new Set(["version", "id", "revision", "title", "body", "contextFiles"]);
const POLICY_KEYS = new Set([
  "version",
  "maxRounds",
  "rules",
  "runner",
  "dimensions",
  "requireSourceCitation",
  "requireRevisionChangeOnAccept",
]);
const COMMAND_RUNNER_KEYS = new Set([
  "type",
  "executable",
  "args",
  "envAllowlist",
  "secretEnvNames",
  "timeoutSeconds",
]);
const HTTP_RUNNER_KEYS = new Set(["type", "endpoint", "model", "apiKeyEnv", "timeoutSeconds"]);
const FINDING_KEYS = new Set([
  "id",
  "severity",
  "quote",
  "evidence",
  "consequence",
  "needsHumanDecision",
  "dimension",
  "confidence",
]);
const CITATION_KEYS = new Set(["path", "quote"]);
const HUMAN_DECISION_KEYS = new Set(["question", "options", "default"]);
const ANSWER_KEYS = new Set([
  "findingId",
  "disposition",
  "explanation",
  "citation",
  "humanDecision",
]);
const RESOLUTION_KEYS = new Set(["findingId", "status", "note"]);
const PRIOR_ROUND_KEYS = new Set(["round", "revision", "findings", "answers"]);
const CHALLENGER_REQUEST_KEYS = new Set([
  "version",
  "round",
  "instructions",
  "policyRules",
  "task",
  "changedText",
  "priorRounds",
  "responseSchema",
]);
const CHALLENGER_RESPONSE_KEYS = new Set(["version", "summary", "findings", "resolutions"]);
const RUNNER_BINDING_KEYS = new Set(["type", "identityDigest"]);
const SESSION_ROUND_KEYS = new Set([
  "round",
  "revision",
  "taskSnapshot",
  "findings",
  "answers",
  "resolutions",
]);
const PRIOR_ASSESSMENT_KEYS = new Set(["assessmentId", "revision", "verdict"]);
const SESSION_KEYS = new Set([
  "version",
  "id",
  "assessmentId",
  "taskId",
  "revision",
  "runnerBinding",
  "rounds",
  "priorAssessments",
  "verdict",
]);

function ok(value) {
  return { ok: true, value };
}

function fail(code, path, detail) {
  return { ok: false, code, message: `${path}: ${detail}` };
}

function joinPath(base, key) {
  return base ? `${base}.${key}` : key;
}

function joinIndex(base, index) {
  return `${base}[${index}]`;
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkUnknownProperties(obj, allowedKeys, path) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PROPERTY", joinPath(path, key), `unknown property "${key}"`);
    }
  }
  return null;
}

function readField(obj, key, path, required) {
  const fieldPath = joinPath(path, key);
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !desc.enumerable) {
    if (required) {
      return fail("MISSING_FIELD", fieldPath, "missing required field");
    }
    return { ok: true, present: false, value: undefined };
  }
  if (!Object.hasOwn(desc, "value")) {
    return fail("INVALID_TYPE", fieldPath, "accessor properties are not allowed");
  }
  if (desc.value === undefined) {
    if (required) {
      return fail("MISSING_FIELD", fieldPath, "missing required field");
    }
    return { ok: true, present: false, value: undefined };
  }
  return { ok: true, present: true, value: desc.value };
}

function validateVersionValue(value, path) {
  if (typeof value !== "number") {
    return fail("INVALID_TYPE", path, "expected number");
  }
  if (value !== SCHEMA_VERSION) {
    return fail("INVALID_VERSION", path, `expected version ${SCHEMA_VERSION}`);
  }
  return ok(value);
}

function validateString(value, path) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", path, "expected string");
  }
  return ok(value);
}

function validateNonEmptyString(value, path) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", path, "expected non-empty string");
  }
  if (value.trim().length === 0) {
    return fail("INVALID_VALUE", path, "must be a non-empty string");
  }
  return ok(value);
}

function validatePatternString(value, pattern, label, path) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", path, `expected ${label} string`);
  }
  if (!pattern.test(value)) {
    return fail("INVALID_VALUE", path, `must match ${label}`);
  }
  return ok(value);
}

function validateEnum(value, allowed, label, path) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", path, `expected ${label} string`);
  }
  if (!allowed.has(value)) {
    return fail("INVALID_VALUE", path, `invalid ${label} "${value}"`);
  }
  return ok(value);
}

function validateIntegerRange(value, min, max, path) {
  if (typeof value !== "number") {
    return fail("INVALID_TYPE", path, "expected integer");
  }
  if (!Number.isInteger(value)) {
    return fail("INVALID_VALUE", path, "must be an integer");
  }
  if (value < min || (max !== null && value > max)) {
    const range = max === null ? `>= ${min}` : `between ${min} and ${max}`;
    return fail("INVALID_VALUE", path, `must be an integer ${range}`);
  }
  return ok(value);
}

function validateBoolean(value, path) {
  if (typeof value !== "boolean") {
    return fail("INVALID_TYPE", path, "expected boolean");
  }
  return ok(value);
}

function readArrayLength(arr, path) {
  const lenDesc = Object.getOwnPropertyDescriptor(arr, "length");
  if (
    !lenDesc ||
    !Object.hasOwn(lenDesc, "value") ||
    typeof lenDesc.value !== "number" ||
    !Number.isInteger(lenDesc.value) ||
    lenDesc.value < 0 ||
    lenDesc.value > 0xffffffff
  ) {
    return fail("INVALID_TYPE", path, "expected array with valid integer length");
  }
  return ok(lenDesc.value);
}

function validateArray(value, path, itemValidator) {
  if (!Array.isArray(value)) {
    return fail("INVALID_TYPE", path, "expected array");
  }
  const lenRes = readArrayLength(value, path);
  if (!lenRes.ok) return lenRes;
  const len = lenRes.value;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const itemPath = joinIndex(path, i);
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc || !desc.enumerable) {
      return fail("INVALID_TYPE", itemPath, "sparse or non-enumerable array elements are not allowed");
    }
    if (!Object.hasOwn(desc, "value")) {
      return fail("INVALID_TYPE", itemPath, "accessor properties are not allowed");
    }
    const res = itemValidator(desc.value, itemPath);
    if (!res.ok) {
      return res;
    }
    out[i] = res.value;
  }
  return ok(out);
}

function validateEndpoint(value, path) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", path, "expected endpoint URL string");
  }
  if (value.trim().length === 0) {
    return fail("INVALID_VALUE", path, "endpoint must be non-empty");
  }
  if (value.includes("@") || value.includes("?") || value.includes("#")) {
    return fail("INVALID_VALUE", path, "endpoint must not contain userinfo, query, or fragment");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return fail("INVALID_VALUE", path, "endpoint must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return fail("INVALID_VALUE", path, "endpoint must not contain userinfo, query, or fragment");
  }
  if (parsed.protocol === "https:") {
    // allowed
  } else if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
      return fail("INVALID_VALUE", path, "http endpoint is only allowed on loopback hosts");
    }
  } else {
    return fail("INVALID_VALUE", path, "endpoint protocol must be https or loopback http");
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (
    lowerPath.endsWith("/v1/chat/completions") ||
    lowerPath.endsWith("/v1/chat/completions/")
  ) {
    return fail("INVALID_VALUE", path, "endpoint must be a base URL without /v1/chat/completions");
  }
  return ok(value);
}

function validateContextFile(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, CONTEXT_FILE_KEYS, path);
  if (unknownErr) return unknownErr;

  const pathField = readField(input, "path", path, true);
  if (!pathField.ok) return pathField;
  const pathVal = validateNonEmptyString(pathField.value, joinPath(path, "path"));
  if (!pathVal.ok) return pathVal;

  const shaField = readField(input, "sha256", path, true);
  if (!shaField.ok) return shaField;
  const shaVal = validatePatternString(
    shaField.value,
    INTERNAL_SHA256_HEX_PATTERN,
    "64-hex lowercase sha256",
    joinPath(path, "sha256"),
  );
  if (!shaVal.ok) return shaVal;

  const contentField = readField(input, "content", path, true);
  if (!contentField.ok) return contentField;
  const contentVal = validateString(contentField.value, joinPath(path, "content"));
  if (!contentVal.ok) return contentVal;

  return ok({
    path: pathVal.value,
    sha256: shaVal.value,
    content: contentVal.value,
  });
}

function validateTaskSnapshotInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, TASK_SNAPSHOT_KEYS, path);
  if (unknownErr) return unknownErr;

  const versionField = readField(input, "version", path, true);
  if (!versionField.ok) return versionField;
  const versionVal = validateVersionValue(versionField.value, joinPath(path, "version"));
  if (!versionVal.ok) return versionVal;

  const idField = readField(input, "id", path, true);
  if (!idField.ok) return idField;
  const idVal = validateNonEmptyString(idField.value, joinPath(path, "id"));
  if (!idVal.ok) return idVal;

  const revField = readField(input, "revision", path, true);
  if (!revField.ok) return revField;
  const revVal = validateNonEmptyString(revField.value, joinPath(path, "revision"));
  if (!revVal.ok) return revVal;

  const titleField = readField(input, "title", path, true);
  if (!titleField.ok) return titleField;
  const titleVal = validateString(titleField.value, joinPath(path, "title"));
  if (!titleVal.ok) return titleVal;

  const bodyField = readField(input, "body", path, true);
  if (!bodyField.ok) return bodyField;
  const bodyVal = validateString(bodyField.value, joinPath(path, "body"));
  if (!bodyVal.ok) return bodyVal;

  const filesField = readField(input, "contextFiles", path, true);
  if (!filesField.ok) return filesField;
  const filesVal = validateArray(
    filesField.value,
    joinPath(path, "contextFiles"),
    validateContextFile,
  );
  if (!filesVal.ok) return filesVal;

  return ok({
    version: versionVal.value,
    id: idVal.value,
    revision: revVal.value,
    title: titleVal.value,
    body: bodyVal.value,
    contextFiles: filesVal.value,
  });
}

function validateRunnerConfig(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const typeField = readField(input, "type", path, true);
  if (!typeField.ok) return typeField;
  const typeVal = validateEnum(typeField.value, RUNNER_TYPES, "runner type", joinPath(path, "type"));
  if (!typeVal.ok) return typeVal;

  if (typeVal.value === "command") {
    const unknownErr = checkUnknownProperties(input, COMMAND_RUNNER_KEYS, path);
    if (unknownErr) return unknownErr;

    const execField = readField(input, "executable", path, true);
    if (!execField.ok) return execField;
    const execVal = validateNonEmptyString(execField.value, joinPath(path, "executable"));
    if (!execVal.ok) return execVal;

    const out = {
      type: "command",
      executable: execVal.value,
    };

    const argsField = readField(input, "args", path, false);
    if (!argsField.ok) return argsField;
    if (argsField.present) {
      const argsVal = validateArray(argsField.value, joinPath(path, "args"), validateString);
      if (!argsVal.ok) return argsVal;
      out.args = argsVal.value;
    }

    const allowField = readField(input, "envAllowlist", path, false);
    if (!allowField.ok) return allowField;
    if (allowField.present) {
      const allowVal = validateArray(allowField.value, joinPath(path, "envAllowlist"), (v, p) =>
        validatePatternString(v, INTERNAL_ENV_VAR_NAME_PATTERN, "env var name", p),
      );
      if (!allowVal.ok) return allowVal;
      out.envAllowlist = allowVal.value;
    }

    const secretField = readField(input, "secretEnvNames", path, false);
    if (!secretField.ok) return secretField;
    if (secretField.present) {
      const secretVal = validateArray(
        secretField.value,
        joinPath(path, "secretEnvNames"),
        (v, p) => validatePatternString(v, INTERNAL_ENV_VAR_NAME_PATTERN, "env var name", p),
      );
      if (!secretVal.ok) return secretVal;
      out.secretEnvNames = secretVal.value;
    }

    const timeoutField = readField(input, "timeoutSeconds", path, false);
    if (!timeoutField.ok) return timeoutField;
    if (timeoutField.present) {
      const timeoutVal = validateIntegerRange(
        timeoutField.value,
        1,
        1800,
        joinPath(path, "timeoutSeconds"),
      );
      if (!timeoutVal.ok) return timeoutVal;
      out.timeoutSeconds = timeoutVal.value;
    } else {
      out.timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
    }

    return ok(out);
  }

  const unknownErr = checkUnknownProperties(input, HTTP_RUNNER_KEYS, path);
  if (unknownErr) return unknownErr;

  const endpointField = readField(input, "endpoint", path, true);
  if (!endpointField.ok) return endpointField;
  const endpointVal = validateEndpoint(endpointField.value, joinPath(path, "endpoint"));
  if (!endpointVal.ok) return endpointVal;

  const modelField = readField(input, "model", path, true);
  if (!modelField.ok) return modelField;
  const modelVal = validateNonEmptyString(modelField.value, joinPath(path, "model"));
  if (!modelVal.ok) return modelVal;

  const apiKeyField = readField(input, "apiKeyEnv", path, true);
  if (!apiKeyField.ok) return apiKeyField;
  const apiKeyVal = validatePatternString(
    apiKeyField.value,
    INTERNAL_ENV_VAR_NAME_PATTERN,
    "env var name",
    joinPath(path, "apiKeyEnv"),
  );
  if (!apiKeyVal.ok) return apiKeyVal;

  const timeoutField = readField(input, "timeoutSeconds", path, false);
  if (!timeoutField.ok) return timeoutField;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (timeoutField.present) {
    const timeoutVal = validateIntegerRange(
      timeoutField.value,
      1,
      1800,
      joinPath(path, "timeoutSeconds"),
    );
    if (!timeoutVal.ok) return timeoutVal;
    timeoutSeconds = timeoutVal.value;
  }

  return ok({
    type: "http",
    endpoint: endpointVal.value,
    model: modelVal.value,
    apiKeyEnv: apiKeyVal.value,
    timeoutSeconds,
  });
}

function validatePolicyInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, POLICY_KEYS, path);
  if (unknownErr) return unknownErr;

  const versionField = readField(input, "version", path, true);
  if (!versionField.ok) return versionField;
  const versionVal = validateVersionValue(versionField.value, joinPath(path, "version"));
  if (!versionVal.ok) return versionVal;

  const maxRoundsField = readField(input, "maxRounds", path, false);
  if (!maxRoundsField.ok) return maxRoundsField;
  let maxRounds = DEFAULT_MAX_ROUNDS;
  if (maxRoundsField.present) {
    const maxRoundsVal = validateIntegerRange(
      maxRoundsField.value,
      1,
      10,
      joinPath(path, "maxRounds"),
    );
    if (!maxRoundsVal.ok) return maxRoundsVal;
    maxRounds = maxRoundsVal.value;
  }

  const rulesField = readField(input, "rules", path, true);
  if (!rulesField.ok) return rulesField;
  const rulesVal = validateArray(rulesField.value, joinPath(path, "rules"), validateNonEmptyString);
  if (!rulesVal.ok) return rulesVal;

  const runnerField = readField(input, "runner", path, true);
  if (!runnerField.ok) return runnerField;
  const runnerVal = validateRunnerConfig(runnerField.value, joinPath(path, "runner"));
  if (!runnerVal.ok) return runnerVal;

  const out = {
    version: versionVal.value,
    maxRounds,
    rules: rulesVal.value,
    runner: runnerVal.value,
  };

  const dimsField = readField(input, "dimensions", path, false);
  if (!dimsField.ok) return dimsField;
  if (dimsField.present) {
    const dimsPath = joinPath(path, "dimensions");
    const dimsVal = validateArray(dimsField.value, dimsPath, validateNonEmptyString);
    if (!dimsVal.ok) return dimsVal;
    if (dimsVal.value.length < 1 || dimsVal.value.length > 64) {
      return fail("INVALID_VALUE", dimsPath, "must contain between 1 and 64 dimensions");
    }
    const seenDims = new Set();
    for (let i = 0; i < dimsVal.value.length; i += 1) {
      if (seenDims.has(dimsVal.value[i])) {
        return fail("INVALID_VALUE", joinIndex(dimsPath, i), `duplicate dimension "${dimsVal.value[i]}"`);
      }
      seenDims.add(dimsVal.value[i]);
    }
    out.dimensions = dimsVal.value;
  }

  const reqCitField = readField(input, "requireSourceCitation", path, false);
  if (!reqCitField.ok) return reqCitField;
  if (reqCitField.present) {
    const reqCitVal = validateBoolean(reqCitField.value, joinPath(path, "requireSourceCitation"));
    if (!reqCitVal.ok) return reqCitVal;
    out.requireSourceCitation = reqCitVal.value;
  }

  const reqRevField = readField(input, "requireRevisionChangeOnAccept", path, false);
  if (!reqRevField.ok) return reqRevField;
  if (reqRevField.present) {
    const reqRevVal = validateBoolean(
      reqRevField.value,
      joinPath(path, "requireRevisionChangeOnAccept"),
    );
    if (!reqRevVal.ok) return reqRevVal;
    out.requireRevisionChangeOnAccept = reqRevVal.value;
  }

  return ok(out);
}

function validateFindingInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, FINDING_KEYS, path);
  if (unknownErr) return unknownErr;

  const idField = readField(input, "id", path, true);
  if (!idField.ok) return idField;
  const idVal = validateNonEmptyString(idField.value, joinPath(path, "id"));
  if (!idVal.ok) return idVal;

  const sevField = readField(input, "severity", path, true);
  if (!sevField.ok) return sevField;
  const sevVal = validateEnum(
    sevField.value,
    FINDING_SEVERITIES,
    "severity",
    joinPath(path, "severity"),
  );
  if (!sevVal.ok) return sevVal;

  const quoteField = readField(input, "quote", path, true);
  if (!quoteField.ok) return quoteField;
  const quoteVal = validateNonEmptyString(quoteField.value, joinPath(path, "quote"));
  if (!quoteVal.ok) return quoteVal;

  const evidenceField = readField(input, "evidence", path, true);
  if (!evidenceField.ok) return evidenceField;
  const evidenceVal = validateNonEmptyString(evidenceField.value, joinPath(path, "evidence"));
  if (!evidenceVal.ok) return evidenceVal;

  const consField = readField(input, "consequence", path, true);
  if (!consField.ok) return consField;
  const consVal = validateNonEmptyString(consField.value, joinPath(path, "consequence"));
  if (!consVal.ok) return consVal;

  const out = {
    id: idVal.value,
    severity: sevVal.value,
    quote: quoteVal.value,
    evidence: evidenceVal.value,
    consequence: consVal.value,
  };

  const humanField = readField(input, "needsHumanDecision", path, false);
  if (!humanField.ok) return humanField;
  if (humanField.present) {
    const humanVal = validateBoolean(humanField.value, joinPath(path, "needsHumanDecision"));
    if (!humanVal.ok) return humanVal;
    out.needsHumanDecision = humanVal.value;
  }

  const dimField = readField(input, "dimension", path, false);
  if (!dimField.ok) return dimField;
  if (dimField.present) {
    const dimVal = validateNonEmptyString(dimField.value, joinPath(path, "dimension"));
    if (!dimVal.ok) return dimVal;
    out.dimension = dimVal.value;
  }

  const confField = readField(input, "confidence", path, false);
  if (!confField.ok) return confField;
  if (confField.present) {
    const confVal = validateEnum(
      confField.value,
      INTERNAL_FINDING_CONFIDENCES,
      "confidence",
      joinPath(path, "confidence"),
    );
    if (!confVal.ok) return confVal;
    out.confidence = confVal.value;
  }

  return ok(out);
}

function validateCitation(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, CITATION_KEYS, path);
  if (unknownErr) return unknownErr;

  const pathField = readField(input, "path", path, true);
  if (!pathField.ok) return pathField;
  const pathVal = validateNonEmptyString(pathField.value, joinPath(path, "path"));
  if (!pathVal.ok) return pathVal;

  const quoteField = readField(input, "quote", path, true);
  if (!quoteField.ok) return quoteField;
  const quoteVal = validateNonEmptyString(quoteField.value, joinPath(path, "quote"));
  if (!quoteVal.ok) return quoteVal;

  return ok({
    path: pathVal.value,
    quote: quoteVal.value,
  });
}

function validateHumanDecision(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, HUMAN_DECISION_KEYS, path);
  if (unknownErr) return unknownErr;

  const qField = readField(input, "question", path, true);
  if (!qField.ok) return qField;
  const qPath = joinPath(path, "question");
  const qVal = validateNonEmptyString(qField.value, qPath);
  if (!qVal.ok) return qVal;
  if (qVal.value.length > 1000) {
    return fail("INVALID_VALUE", qPath, "must be at most 1000 characters");
  }

  const optsField = readField(input, "options", path, true);
  if (!optsField.ok) return optsField;
  const optsPath = joinPath(path, "options");
  const optsVal = validateArray(optsField.value, optsPath, validateNonEmptyString);
  if (!optsVal.ok) return optsVal;
  if (optsVal.value.length < 2 || optsVal.value.length > 10) {
    return fail("INVALID_VALUE", optsPath, "must contain between 2 and 10 options");
  }
  const seenOpts = new Set();
  for (let i = 0; i < optsVal.value.length; i += 1) {
    const opt = optsVal.value[i];
    if (opt.length > 200) {
      return fail("INVALID_VALUE", joinIndex(optsPath, i), "option must be at most 200 characters");
    }
    if (seenOpts.has(opt)) {
      return fail("INVALID_VALUE", joinIndex(optsPath, i), `duplicate option "${opt}"`);
    }
    seenOpts.add(opt);
  }

  const defField = readField(input, "default", path, true);
  if (!defField.ok) return defField;
  const defPath = joinPath(path, "default");
  if (typeof defField.value !== "string") {
    return fail("INVALID_TYPE", defPath, "expected string");
  }
  if (!seenOpts.has(defField.value)) {
    return fail("INVALID_VALUE", defPath, "default must be one of options");
  }

  return ok({
    question: qVal.value,
    options: optsVal.value,
    default: defField.value,
  });
}

function validateAnswerInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, ANSWER_KEYS, path);
  if (unknownErr) return unknownErr;

  const findingIdField = readField(input, "findingId", path, true);
  if (!findingIdField.ok) return findingIdField;
  const findingIdVal = validateNonEmptyString(findingIdField.value, joinPath(path, "findingId"));
  if (!findingIdVal.ok) return findingIdVal;

  const dispField = readField(input, "disposition", path, true);
  if (!dispField.ok) return dispField;
  const dispVal = validateEnum(
    dispField.value,
    ANSWER_DISPOSITIONS,
    "disposition",
    joinPath(path, "disposition"),
  );
  if (!dispVal.ok) return dispVal;

  const expField = readField(input, "explanation", path, true);
  if (!expField.ok) return expField;
  const expVal = validateNonEmptyString(expField.value, joinPath(path, "explanation"));
  if (!expVal.ok) return expVal;

  const out = {
    findingId: findingIdVal.value,
    disposition: dispVal.value,
    explanation: expVal.value,
  };

  const citField = readField(input, "citation", path, false);
  if (!citField.ok) return citField;
  if (citField.present) {
    const citVal = validateCitation(citField.value, joinPath(path, "citation"));
    if (!citVal.ok) return citVal;
    out.citation = citVal.value;
  }

  const hdField = readField(input, "humanDecision", path, false);
  if (!hdField.ok) return hdField;
  if (hdField.present) {
    const hdPath = joinPath(path, "humanDecision");
    if (dispVal.value !== "human-decision") {
      return fail(
        "INVALID_VALUE",
        hdPath,
        'humanDecision is only allowed when disposition is "human-decision"',
      );
    }
    const hdVal = validateHumanDecision(hdField.value, hdPath);
    if (!hdVal.ok) return hdVal;
    out.humanDecision = hdVal.value;
  }

  return ok(out);
}

function validateResolutionInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, RESOLUTION_KEYS, path);
  if (unknownErr) return unknownErr;

  const findingIdField = readField(input, "findingId", path, true);
  if (!findingIdField.ok) return findingIdField;
  const findingIdVal = validateNonEmptyString(findingIdField.value, joinPath(path, "findingId"));
  if (!findingIdVal.ok) return findingIdVal;

  const statusField = readField(input, "status", path, true);
  if (!statusField.ok) return statusField;
  const statusVal = validateEnum(
    statusField.value,
    RESOLUTION_STATUSES,
    "resolution status",
    joinPath(path, "status"),
  );
  if (!statusVal.ok) return statusVal;

  const noteField = readField(input, "note", path, true);
  if (!noteField.ok) return noteField;
  const noteVal = validateNonEmptyString(noteField.value, joinPath(path, "note"));
  if (!noteVal.ok) return noteVal;

  return ok({
    findingId: findingIdVal.value,
    status: statusVal.value,
    note: noteVal.value,
  });
}

function validatePriorRound(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, PRIOR_ROUND_KEYS, path);
  if (unknownErr) return unknownErr;

  const roundField = readField(input, "round", path, true);
  if (!roundField.ok) return roundField;
  const roundVal = validateIntegerRange(roundField.value, 1, null, joinPath(path, "round"));
  if (!roundVal.ok) return roundVal;

  const revField = readField(input, "revision", path, true);
  if (!revField.ok) return revField;
  const revVal = validateNonEmptyString(revField.value, joinPath(path, "revision"));
  if (!revVal.ok) return revVal;

  const findingsField = readField(input, "findings", path, true);
  if (!findingsField.ok) return findingsField;
  const findingsVal = validateArray(
    findingsField.value,
    joinPath(path, "findings"),
    validateFindingInternal,
  );
  if (!findingsVal.ok) return findingsVal;

  const answersField = readField(input, "answers", path, true);
  if (!answersField.ok) return answersField;
  const answersVal = validateArray(
    answersField.value,
    joinPath(path, "answers"),
    validateAnswerInternal,
  );
  if (!answersVal.ok) return answersVal;

  return ok({
    round: roundVal.value,
    revision: revVal.value,
    findings: findingsVal.value,
    answers: answersVal.value,
  });
}

function cloneJsonNode(node, path, depth, visited) {
  if (node === null || typeof node === "boolean" || typeof node === "string") {
    return ok(node);
  }
  if (typeof node === "number") {
    if (!Number.isFinite(node)) {
      return fail("INVALID_VALUE", path, "non-finite numbers are not allowed in responseSchema");
    }
    return ok(node);
  }
  if (Array.isArray(node)) {
    if (depth > MAX_RESPONSE_SCHEMA_DEPTH) {
      return fail(
        "INVALID_VALUE",
        path,
        `responseSchema nesting depth exceeds maximum of ${MAX_RESPONSE_SCHEMA_DEPTH}`,
      );
    }
    if (visited.has(node)) {
      return fail("INVALID_VALUE", path, "repeated object or array reference in responseSchema");
    }
    visited.add(node);
    const lenRes = readArrayLength(node, path);
    if (!lenRes.ok) return lenRes;
    const len = lenRes.value;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) {
      const itemPath = joinIndex(path, i);
      const desc = Object.getOwnPropertyDescriptor(node, i);
      if (!desc || !desc.enumerable) {
        return fail("INVALID_TYPE", itemPath, "sparse or non-enumerable array elements are not allowed");
      }
      if (!Object.hasOwn(desc, "value")) {
        return fail("INVALID_TYPE", itemPath, "accessor properties are not allowed");
      }
      const res = cloneJsonNode(desc.value, itemPath, depth + 1, visited);
      if (!res.ok) return res;
      out[i] = res.value;
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const idx = Number(key);
      if (Number.isInteger(idx) && idx >= 0 && idx < 0xffffffff && String(idx) === key) {
        if (idx < len) {
          continue;
        }
        return fail("INVALID_TYPE", joinIndex(path, idx), "array index outside captured length");
      }
      const propPath = joinPath(path, key);
      const desc = Object.getOwnPropertyDescriptor(node, key);
      if (!desc || !desc.enumerable) {
        continue;
      }
      if (!Object.hasOwn(desc, "value")) {
        return fail("INVALID_TYPE", propPath, "accessor properties are not allowed");
      }
      const res = cloneJsonNode(desc.value, propPath, depth + 1, visited);
      if (!res.ok) return res;
      Object.defineProperty(out, key, {
        value: res.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return ok(out);
  }
  if (isPlainObject(node)) {
    if (depth > MAX_RESPONSE_SCHEMA_DEPTH) {
      return fail(
        "INVALID_VALUE",
        path,
        `responseSchema nesting depth exceeds maximum of ${MAX_RESPONSE_SCHEMA_DEPTH}`,
      );
    }
    if (visited.has(node)) {
      return fail("INVALID_VALUE", path, "repeated object or array reference in responseSchema");
    }
    visited.add(node);
    const out = {};
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const childPath = joinPath(path, key);
      const desc = Object.getOwnPropertyDescriptor(node, key);
      if (!desc || !desc.enumerable) {
        continue;
      }
      if (!Object.hasOwn(desc, "value")) {
        return fail("INVALID_TYPE", childPath, "accessor properties are not allowed");
      }
      const res = cloneJsonNode(desc.value, childPath, depth + 1, visited);
      if (!res.ok) return res;
      Object.defineProperty(out, key, {
        value: res.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return ok(out);
  }
  return fail("INVALID_TYPE", path, "expected JSON-compatible value");
}

function validateResponseSchema(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  return cloneJsonNode(input, path, 0, new Set());
}

function validateChallengerRequestInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, CHALLENGER_REQUEST_KEYS, path);
  if (unknownErr) return unknownErr;

  const versionField = readField(input, "version", path, true);
  if (!versionField.ok) return versionField;
  const versionVal = validateVersionValue(versionField.value, joinPath(path, "version"));
  if (!versionVal.ok) return versionVal;

  const roundField = readField(input, "round", path, true);
  if (!roundField.ok) return roundField;
  const roundVal = validateIntegerRange(roundField.value, 1, null, joinPath(path, "round"));
  if (!roundVal.ok) return roundVal;

  const instrField = readField(input, "instructions", path, true);
  if (!instrField.ok) return instrField;
  const instrVal = validateNonEmptyString(instrField.value, joinPath(path, "instructions"));
  if (!instrVal.ok) return instrVal;

  const rulesField = readField(input, "policyRules", path, true);
  if (!rulesField.ok) return rulesField;
  const rulesVal = validateArray(
    rulesField.value,
    joinPath(path, "policyRules"),
    validateNonEmptyString,
  );
  if (!rulesVal.ok) return rulesVal;

  const taskField = readField(input, "task", path, true);
  if (!taskField.ok) return taskField;
  const taskVal = validateTaskSnapshotInternal(taskField.value, joinPath(path, "task"));
  if (!taskVal.ok) return taskVal;

  const changedField = readField(input, "changedText", path, true);
  if (!changedField.ok) return changedField;
  const changedVal = validateArray(
    changedField.value,
    joinPath(path, "changedText"),
    validateString,
  );
  if (!changedVal.ok) return changedVal;

  const priorField = readField(input, "priorRounds", path, true);
  if (!priorField.ok) return priorField;
  const priorVal = validateArray(
    priorField.value,
    joinPath(path, "priorRounds"),
    validatePriorRound,
  );
  if (!priorVal.ok) return priorVal;

  const schemaField = readField(input, "responseSchema", path, true);
  if (!schemaField.ok) return schemaField;
  const schemaVal = validateResponseSchema(schemaField.value, joinPath(path, "responseSchema"));
  if (!schemaVal.ok) return schemaVal;

  return ok({
    version: versionVal.value,
    round: roundVal.value,
    instructions: instrVal.value,
    policyRules: rulesVal.value,
    task: taskVal.value,
    changedText: changedVal.value,
    priorRounds: priorVal.value,
    responseSchema: schemaVal.value,
  });
}

function validateChallengerResponseInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, CHALLENGER_RESPONSE_KEYS, path);
  if (unknownErr) return unknownErr;

  const versionField = readField(input, "version", path, true);
  if (!versionField.ok) return versionField;
  const versionVal = validateVersionValue(versionField.value, joinPath(path, "version"));
  if (!versionVal.ok) return versionVal;

  const summaryField = readField(input, "summary", path, true);
  if (!summaryField.ok) return summaryField;
  const summaryVal = validateString(summaryField.value, joinPath(path, "summary"));
  if (!summaryVal.ok) return summaryVal;

  const findingsField = readField(input, "findings", path, true);
  if (!findingsField.ok) return findingsField;
  const findingsVal = validateArray(
    findingsField.value,
    joinPath(path, "findings"),
    validateFindingInternal,
  );
  if (!findingsVal.ok) return findingsVal;

  const resField = readField(input, "resolutions", path, true);
  if (!resField.ok) return resField;
  const resVal = validateArray(
    resField.value,
    joinPath(path, "resolutions"),
    validateResolutionInternal,
  );
  if (!resVal.ok) return resVal;

  return ok({
    version: versionVal.value,
    summary: summaryVal.value,
    findings: findingsVal.value,
    resolutions: resVal.value,
  });
}

function validateRunnerBindingInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, RUNNER_BINDING_KEYS, path);
  if (unknownErr) return unknownErr;

  const typeField = readField(input, "type", path, true);
  if (!typeField.ok) return typeField;
  const typeVal = validateEnum(typeField.value, RUNNER_TYPES, "runner type", joinPath(path, "type"));
  if (!typeVal.ok) return typeVal;

  const digestField = readField(input, "identityDigest", path, true);
  if (!digestField.ok) return digestField;
  const digestVal = validatePatternString(
    digestField.value,
    INTERNAL_SHA256_HEX_PATTERN,
    "64-hex lowercase sha256",
    joinPath(path, "identityDigest"),
  );
  if (!digestVal.ok) return digestVal;

  return ok({
    type: typeVal.value,
    identityDigest: digestVal.value,
  });
}

function validateVerdictInternal(input, path) {
  return validateEnum(input, VERDICTS, "verdict", path);
}

function validateSessionRound(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, SESSION_ROUND_KEYS, path);
  if (unknownErr) return unknownErr;

  const roundField = readField(input, "round", path, true);
  if (!roundField.ok) return roundField;
  const roundVal = validateIntegerRange(roundField.value, 1, null, joinPath(path, "round"));
  if (!roundVal.ok) return roundVal;

  const revField = readField(input, "revision", path, true);
  if (!revField.ok) return revField;
  const revVal = validateNonEmptyString(revField.value, joinPath(path, "revision"));
  if (!revVal.ok) return revVal;

  const taskField = readField(input, "taskSnapshot", path, true);
  if (!taskField.ok) return taskField;
  const taskVal = validateTaskSnapshotInternal(taskField.value, joinPath(path, "taskSnapshot"));
  if (!taskVal.ok) return taskVal;

  const findingsField = readField(input, "findings", path, true);
  if (!findingsField.ok) return findingsField;
  const findingsVal = validateArray(
    findingsField.value,
    joinPath(path, "findings"),
    validateFindingInternal,
  );
  if (!findingsVal.ok) return findingsVal;

  const answersField = readField(input, "answers", path, true);
  if (!answersField.ok) return answersField;
  const answersVal = validateArray(
    answersField.value,
    joinPath(path, "answers"),
    validateAnswerInternal,
  );
  if (!answersVal.ok) return answersVal;

  const resField = readField(input, "resolutions", path, true);
  if (!resField.ok) return resField;
  const resVal = validateArray(
    resField.value,
    joinPath(path, "resolutions"),
    validateResolutionInternal,
  );
  if (!resVal.ok) return resVal;

  return ok({
    round: roundVal.value,
    revision: revVal.value,
    taskSnapshot: taskVal.value,
    findings: findingsVal.value,
    answers: answersVal.value,
    resolutions: resVal.value,
  });
}

function validatePriorAssessment(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, PRIOR_ASSESSMENT_KEYS, path);
  if (unknownErr) return unknownErr;

  const idField = readField(input, "assessmentId", path, true);
  if (!idField.ok) return idField;
  const idVal = validateNonEmptyString(idField.value, joinPath(path, "assessmentId"));
  if (!idVal.ok) return idVal;

  const revField = readField(input, "revision", path, true);
  if (!revField.ok) return revField;
  const revVal = validateNonEmptyString(revField.value, joinPath(path, "revision"));
  if (!revVal.ok) return revVal;

  const verdictField = readField(input, "verdict", path, true);
  if (!verdictField.ok) return verdictField;
  const verdictVal = validateVerdictInternal(verdictField.value, joinPath(path, "verdict"));
  if (!verdictVal.ok) return verdictVal;

  return ok({
    assessmentId: idVal.value,
    revision: revVal.value,
    verdict: verdictVal.value,
  });
}

function validateSessionInternal(input, path) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", path, "expected plain object");
  }
  const unknownErr = checkUnknownProperties(input, SESSION_KEYS, path);
  if (unknownErr) return unknownErr;

  const versionField = readField(input, "version", path, true);
  if (!versionField.ok) return versionField;
  const versionVal = validateVersionValue(versionField.value, joinPath(path, "version"));
  if (!versionVal.ok) return versionVal;

  const idField = readField(input, "id", path, true);
  if (!idField.ok) return idField;
  const idVal = validateNonEmptyString(idField.value, joinPath(path, "id"));
  if (!idVal.ok) return idVal;

  const assessmentIdField = readField(input, "assessmentId", path, true);
  if (!assessmentIdField.ok) return assessmentIdField;
  const assessmentIdVal = validateNonEmptyString(
    assessmentIdField.value,
    joinPath(path, "assessmentId"),
  );
  if (!assessmentIdVal.ok) return assessmentIdVal;

  const taskIdField = readField(input, "taskId", path, true);
  if (!taskIdField.ok) return taskIdField;
  const taskIdVal = validateNonEmptyString(taskIdField.value, joinPath(path, "taskId"));
  if (!taskIdVal.ok) return taskIdVal;

  const revField = readField(input, "revision", path, true);
  if (!revField.ok) return revField;
  const revVal = validateNonEmptyString(revField.value, joinPath(path, "revision"));
  if (!revVal.ok) return revVal;

  const bindingField = readField(input, "runnerBinding", path, true);
  if (!bindingField.ok) return bindingField;
  const bindingVal = validateRunnerBindingInternal(
    bindingField.value,
    joinPath(path, "runnerBinding"),
  );
  if (!bindingVal.ok) return bindingVal;

  const roundsField = readField(input, "rounds", path, true);
  if (!roundsField.ok) return roundsField;
  const roundsVal = validateArray(
    roundsField.value,
    joinPath(path, "rounds"),
    validateSessionRound,
  );
  if (!roundsVal.ok) return roundsVal;

  const priorField = readField(input, "priorAssessments", path, true);
  if (!priorField.ok) return priorField;
  const priorVal = validateArray(
    priorField.value,
    joinPath(path, "priorAssessments"),
    validatePriorAssessment,
  );
  if (!priorVal.ok) return priorVal;

  const verdictField = readField(input, "verdict", path, true);
  if (!verdictField.ok) return verdictField;
  const verdictVal = validateVerdictInternal(verdictField.value, joinPath(path, "verdict"));
  if (!verdictVal.ok) return verdictVal;

  return ok({
    version: versionVal.value,
    id: idVal.value,
    assessmentId: assessmentIdVal.value,
    taskId: taskIdVal.value,
    revision: revVal.value,
    runnerBinding: bindingVal.value,
    rounds: roundsVal.value,
    priorAssessments: priorVal.value,
    verdict: verdictVal.value,
  });
}

function runSafely(validator, input, rootPath) {
  try {
    return validator(input, rootPath);
  } catch {
    return fail("INVALID_TYPE", rootPath, "unexpected input error");
  }
}

export function validateTaskSnapshot(input) {
  return runSafely(validateTaskSnapshotInternal, input, "taskSnapshot");
}

export function validatePolicy(input) {
  return runSafely(validatePolicyInternal, input, "policy");
}

export function validateFinding(input) {
  return runSafely(validateFindingInternal, input, "finding");
}

export function validateAnswer(input) {
  return runSafely(validateAnswerInternal, input, "answer");
}

export function validateResolution(input) {
  return runSafely(validateResolutionInternal, input, "resolution");
}

export function validateChallengerRequest(input) {
  return runSafely(validateChallengerRequestInternal, input, "challengerRequest");
}

export function validateChallengerResponse(input) {
  return runSafely(validateChallengerResponseInternal, input, "challengerResponse");
}

export function validateRunnerBinding(input) {
  return runSafely(validateRunnerBindingInternal, input, "runnerBinding");
}

export function validateVerdict(input) {
  return runSafely(validateVerdictInternal, input, "verdict");
}

export function validateSession(input) {
  return runSafely(validateSessionInternal, input, "session");
}
