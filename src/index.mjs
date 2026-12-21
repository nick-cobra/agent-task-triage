export { PACKAGE_VERSION } from "./version.mjs";

export {
  DEFAULT_MAX_ROUNDS,
  DEFAULT_TIMEOUT_SECONDS,
  ENV_VAR_NAME_PATTERN,
  FINDING_CONFIDENCES,
  MAX_RESPONSE_SCHEMA_DEPTH,
  SCHEMA_VERSION,
  SHA256_HEX_PATTERN,
  SOURCE_LOCATION_PATTERN,
  validateAnswer,
  validateChallengerRequest,
  validateChallengerResponse,
  validateFinding,
  validatePolicy,
  validateResolution,
  validateRunnerBinding,
  validateSession,
  validateTaskSnapshot,
  validateVerdict,
} from "./core/schemas.mjs";

export {
  CHALLENGER_RESPONSE_SCHEMA,
  applyReview,
  createSession,
  prepareReview,
} from "./core/dialogue.mjs";

export {
  MAX_LINE_PAIRS,
  addedText,
  diffLines,
  unifiedDiff,
} from "./core/diff.mjs";

export {
  encodeSessionId,
  readSession,
  withSessionLock,
  writeSession,
  writeSessionReport,
} from "./store.mjs";

export {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_ERROR_EXCERPT_CHARS,
  computeRunnerBinding,
  redactSecrets,
} from "./runners/shared.mjs";

export { createCommandRunner } from "./runners/command.mjs";
export { createHttpRunner } from "./runners/http.mjs";

export {
  DEFAULT_MAX_ANSWERS_BYTES,
  DEFAULT_MAX_CONTEXT_FILE_BYTES,
  DEFAULT_MAX_CONTEXT_FILES,
  DEFAULT_MAX_POLICY_BYTES,
  DEFAULT_MAX_TASK_BYTES,
  DEFAULT_MAX_TOTAL_CONTEXT_BYTES,
  loadAnswersFile,
  loadPolicyFile,
  loadTaskFile,
} from "./loader.mjs";

export { DEFAULT_STATE_DIR, runCli } from "./cli.mjs";
