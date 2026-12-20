import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  SCHEMA_VERSION,
  validateAnswer,
  validatePolicy,
  validateTaskSnapshot,
} from "./core/schemas.mjs";

export const DEFAULT_MAX_TASK_BYTES = 262144;
export const DEFAULT_MAX_CONTEXT_FILE_BYTES = 262144;
export const DEFAULT_MAX_TOTAL_CONTEXT_BYTES = 1048576;
export const DEFAULT_MAX_CONTEXT_FILES = 32;
export const DEFAULT_MAX_POLICY_BYTES = 131072;
export const DEFAULT_MAX_ANSWERS_BYTES = 262144;

const MAX_ALLOWED_BYTES = 67108864;
const MAX_ALLOWED_CONTEXT_FILES = 1024;
const READ_CHUNK_BYTES = 65536;

const POLICY_OPTIONS_KEYS = new Set(["cwd", "maxBytes"]);
const ANSWERS_OPTIONS_KEYS = new Set(["cwd", "maxBytes"]);
const TASK_OPTIONS_KEYS = new Set([
  "cwd",
  "rootDir",
  "stateDir",
  "contextPaths",
  "maxTaskBytes",
  "maxContextFileBytes",
  "maxTotalContextBytes",
  "maxContextFiles",
]);
const JSON_TASK_KEYS = new Set(["id", "revision", "title", "body", "contextFiles"]);

function ok(value) {
  return { ok: true, value };
}

function fail(code, message) {
  return { ok: false, code, message };
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkUnknownKeys(obj, allowedKeys, context) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PROPERTY", `${context}.${key}: unknown property "${key}"`);
    }
  }
  const symbols = Object.getOwnPropertySymbols(obj);
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i];
    if (Object.prototype.propertyIsEnumerable.call(obj, sym)) {
      return fail("UNKNOWN_PROPERTY", `${context}[${String(sym)}]: unknown symbol property`);
    }
  }
  return null;
}

function validateNonEmptyString(value, name) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", `${name}: expected non-empty string`);
  }
  if (value.trim().length === 0) {
    return fail("INVALID_VALUE", `${name}: must be a non-empty string`);
  }
  return ok(value);
}

function validateOptionalPath(value, name) {
  if (value === undefined || value === null) {
    return ok(null);
  }
  return validateNonEmptyString(value, name);
}

function validateByteLimit(value, name, defaultValue) {
  if (value === undefined || value === null) {
    return ok(defaultValue);
  }
  if (typeof value !== "number") {
    return fail("INVALID_TYPE", `${name}: expected integer`);
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ALLOWED_BYTES) {
    return fail(
      "INVALID_VALUE",
      `${name}: must be an integer between 1 and ${MAX_ALLOWED_BYTES}`,
    );
  }
  return ok(value);
}

function validateCountLimit(value, name, defaultValue) {
  if (value === undefined || value === null) {
    return ok(defaultValue);
  }
  if (typeof value !== "number") {
    return fail("INVALID_TYPE", `${name}: expected integer`);
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_ALLOWED_CONTEXT_FILES) {
    return fail(
      "INVALID_VALUE",
      `${name}: must be an integer between 0 and ${MAX_ALLOWED_CONTEXT_FILES}`,
    );
  }
  return ok(value);
}

function validateStringArray(value, name) {
  if (value === undefined || value === null) {
    return ok([]);
  }
  if (!Array.isArray(value)) {
    return fail("INVALID_TYPE", `${name}: expected array of non-empty strings`);
  }
  const result = [];
  for (let i = 0; i < value.length; i += 1) {
    const itemRes = validateNonEmptyString(value[i], `${name}[${i}]`);
    if (!itemRes.ok) return itemRes;
    result.push(itemRes.value);
  }
  return ok(result);
}

function isPathInside(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isStrictlyInside(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function toPosixRelative(baseDir, targetPath) {
  return path.relative(baseDir, targetPath).split(path.sep).join("/");
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function inspectTargetFile(targetPath) {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      return fail("SYMLINK_REFUSED", `refusing symbolic link at "${targetPath}"`);
    }
    if (!st.isFile()) {
      return fail("IO_ERROR", `expected regular file at "${targetPath}"`);
    }
    return ok(st);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return fail("FILE_NOT_FOUND", `file not found: "${targetPath}"`);
    }
    return fail("IO_ERROR", `failed to inspect "${targetPath}": ${err?.code ?? "unknown error"}`);
  }
}

async function readBoundedUtf8File(filePath, maxBytes) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh = null;
  try {
    fh = await open(filePath, flags);
    const st = await fh.stat();
    if (!st.isFile()) {
      return fail("IO_ERROR", `expected regular file at "${filePath}"`);
    }
    const chunks = [];
    let totalBytes = 0;
    const limit = maxBytes + 1;
    while (totalBytes < limit) {
      const toRead = Math.min(READ_CHUNK_BYTES, limit - totalBytes);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return fail(
          "FILE_TOO_LARGE",
          `file "${filePath}" exceeds maximum size of ${maxBytes} bytes`,
        );
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    const rawBytes = Buffer.concat(chunks, totalBytes);
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    } catch {
      return fail("INVALID_VALUE", `file "${filePath}" is not valid UTF-8`);
    }
    return ok({ text, bytes: rawBytes });
  } catch (err) {
    if (err && err.code === "ELOOP") {
      return fail("SYMLINK_REFUSED", `refusing symbolic link at "${filePath}"`);
    }
    if (err && err.code === "ENOENT") {
      return fail("FILE_NOT_FOUND", `file not found: "${filePath}"`);
    }
    return fail("IO_ERROR", `failed to read "${filePath}": ${err?.code ?? "unknown error"}`);
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

function extractMarkdownTitle(trimmedText, fallbackTitle) {
  const lines = trimmedText.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) {
      continue;
    }
    const headingMatch = /^#[ \t]+(.+)$/.exec(line);
    if (headingMatch) {
      const candidate = headingMatch[1].trim();
      if (candidate.length > 0) {
        return candidate;
      }
    }
  }
  return fallbackTitle;
}

export async function loadPolicyFile(policyPath, options) {
  try {
    const pathRes = validateNonEmptyString(policyPath, "policyPath");
    if (!pathRes.ok) return pathRes;

    let cwd = process.cwd();
    let maxBytes = DEFAULT_MAX_POLICY_BYTES;

    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, POLICY_OPTIONS_KEYS, "options");
      if (unknownErr) return unknownErr;

      const cwdRes = validateOptionalPath(options.cwd, "options.cwd");
      if (!cwdRes.ok) return cwdRes;
      if (cwdRes.value !== null) cwd = cwdRes.value;

      const maxRes = validateByteLimit(options.maxBytes, "options.maxBytes", DEFAULT_MAX_POLICY_BYTES);
      if (!maxRes.ok) return maxRes;
      maxBytes = maxRes.value;
    }

    const resolvedPath = path.resolve(cwd, pathRes.value);
    const inspectRes = await inspectTargetFile(resolvedPath);
    if (!inspectRes.ok) return inspectRes;

    const readRes = await readBoundedUtf8File(resolvedPath, maxBytes);
    if (!readRes.ok) return readRes;

    let parsed;
    try {
      parsed = JSON.parse(readRes.value.text);
    } catch {
      return fail("INVALID_JSON", `policy file "${resolvedPath}" is not valid JSON`);
    }

    return validatePolicy(parsed);
  } catch (err) {
    return fail("IO_ERROR", `failed to load policy file: ${err?.code ?? "unexpected error"}`);
  }
}

export async function loadAnswersFile(answersPath, options) {
  try {
    const pathRes = validateNonEmptyString(answersPath, "answersPath");
    if (!pathRes.ok) return pathRes;

    let cwd = process.cwd();
    let maxBytes = DEFAULT_MAX_ANSWERS_BYTES;

    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, ANSWERS_OPTIONS_KEYS, "options");
      if (unknownErr) return unknownErr;

      const cwdRes = validateOptionalPath(options.cwd, "options.cwd");
      if (!cwdRes.ok) return cwdRes;
      if (cwdRes.value !== null) cwd = cwdRes.value;

      const maxRes = validateByteLimit(
        options.maxBytes,
        "options.maxBytes",
        DEFAULT_MAX_ANSWERS_BYTES,
      );
      if (!maxRes.ok) return maxRes;
      maxBytes = maxRes.value;
    }

    const resolvedPath = path.resolve(cwd, pathRes.value);
    const inspectRes = await inspectTargetFile(resolvedPath);
    if (!inspectRes.ok) return inspectRes;

    const readRes = await readBoundedUtf8File(resolvedPath, maxBytes);
    if (!readRes.ok) return readRes;

    let parsed;
    try {
      parsed = JSON.parse(readRes.value.text);
    } catch {
      return fail("INVALID_JSON", `answers file "${resolvedPath}" is not valid JSON`);
    }

    if (!Array.isArray(parsed)) {
      return fail("INVALID_TYPE", "answers: expected JSON array");
    }

    const validated = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const ansRes = validateAnswer(parsed[i]);
      if (!ansRes.ok) {
        return fail(ansRes.code, `answers[${i}]: ${ansRes.message}`);
      }
      validated.push(ansRes.value);
    }

    return ok(validated);
  } catch (err) {
    return fail("IO_ERROR", `failed to load answers file: ${err?.code ?? "unexpected error"}`);
  }
}

export async function loadTaskFile(taskPath, options) {
  try {
    const pathRes = validateNonEmptyString(taskPath, "taskPath");
    if (!pathRes.ok) return pathRes;

    let cwd = process.cwd();
    let rootDirOpt = null;
    let stateDirOpt = null;
    let optContextPaths = [];
    let maxTaskBytes = DEFAULT_MAX_TASK_BYTES;
    let maxContextFileBytes = DEFAULT_MAX_CONTEXT_FILE_BYTES;
    let maxTotalContextBytes = DEFAULT_MAX_TOTAL_CONTEXT_BYTES;
    let maxContextFiles = DEFAULT_MAX_CONTEXT_FILES;

    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, TASK_OPTIONS_KEYS, "options");
      if (unknownErr) return unknownErr;

      const cwdRes = validateOptionalPath(options.cwd, "options.cwd");
      if (!cwdRes.ok) return cwdRes;
      if (cwdRes.value !== null) cwd = cwdRes.value;

      const rootRes = validateOptionalPath(options.rootDir, "options.rootDir");
      if (!rootRes.ok) return rootRes;
      rootDirOpt = rootRes.value;

      const stateRes = validateOptionalPath(options.stateDir, "options.stateDir");
      if (!stateRes.ok) return stateRes;
      stateDirOpt = stateRes.value;

      const ctxRes = validateStringArray(options.contextPaths, "options.contextPaths");
      if (!ctxRes.ok) return ctxRes;
      optContextPaths = ctxRes.value;

      const maxTaskRes = validateByteLimit(
        options.maxTaskBytes,
        "options.maxTaskBytes",
        DEFAULT_MAX_TASK_BYTES,
      );
      if (!maxTaskRes.ok) return maxTaskRes;
      maxTaskBytes = maxTaskRes.value;

      const maxCtxFileRes = validateByteLimit(
        options.maxContextFileBytes,
        "options.maxContextFileBytes",
        DEFAULT_MAX_CONTEXT_FILE_BYTES,
      );
      if (!maxCtxFileRes.ok) return maxCtxFileRes;
      maxContextFileBytes = maxCtxFileRes.value;

      const maxTotalRes = validateByteLimit(
        options.maxTotalContextBytes,
        "options.maxTotalContextBytes",
        DEFAULT_MAX_TOTAL_CONTEXT_BYTES,
      );
      if (!maxTotalRes.ok) return maxTotalRes;
      maxTotalContextBytes = maxTotalRes.value;

      const maxCountRes = validateCountLimit(
        options.maxContextFiles,
        "options.maxContextFiles",
        DEFAULT_MAX_CONTEXT_FILES,
      );
      if (!maxCountRes.ok) return maxCountRes;
      maxContextFiles = maxCountRes.value;
    }

    const resolvedCwd = path.resolve(cwd);
    const resolvedRoot = rootDirOpt !== null ? path.resolve(resolvedCwd, rootDirOpt) : resolvedCwd;
    const resolvedStateDir =
      stateDirOpt !== null ? path.resolve(resolvedCwd, stateDirOpt) : null;

    let rootReal;
    try {
      const rootStat = await stat(resolvedRoot);
      if (!rootStat.isDirectory()) {
        return fail("IO_ERROR", `rootDir is not a directory: "${resolvedRoot}"`);
      }
      rootReal = await realpath(resolvedRoot);
    } catch (err) {
      return fail(
        "IO_ERROR",
        `failed to resolve rootDir "${resolvedRoot}": ${err?.code ?? "unknown error"}`,
      );
    }

    let stateDirReal = null;
    if (resolvedStateDir !== null) {
      try {
        stateDirReal = await realpath(resolvedStateDir);
      } catch {
        stateDirReal = null;
      }
    }

    // Step 3: Lexical containment of taskPath inside resolvedRoot
    const resolvedTask = path.resolve(resolvedCwd, pathRes.value);
    if (!isStrictlyInside(resolvedRoot, resolvedTask)) {
      return fail(
        "PATH_OUTSIDE_ROOT",
        `task path "${pathRes.value}" resolves outside rootDir "${resolvedRoot}"`,
      );
    }

    // Step 4: Lexical stateDir exclusion (before filesystem checks)
    if (resolvedStateDir !== null && isPathInside(resolvedStateDir, resolvedTask)) {
      return fail(
        "STATE_DIR_EXCLUDED",
        `task path "${pathRes.value}" is inside excluded stateDir`,
      );
    }

    // Step 5: Extension check
    const ext = path.extname(resolvedTask);
    const lowerExt = ext.toLowerCase();
    if (lowerExt !== ".md" && lowerExt !== ".json") {
      return fail(
        "UNSUPPORTED_TASK_FORMAT",
        `unsupported task file extension "${ext || "(none)"}" (expected .md or .json)`,
      );
    }

    // Step 6: Filesystem lstat, parent realpath containment, and bounded O_NOFOLLOW read
    const taskInspect = await inspectTargetFile(resolvedTask);
    if (!taskInspect.ok) return taskInspect;

    let taskParentReal;
    try {
      taskParentReal = await realpath(path.dirname(resolvedTask));
    } catch (err) {
      return fail(
        "IO_ERROR",
        `failed to resolve parent directory of "${resolvedTask}": ${err?.code ?? "unknown error"}`,
      );
    }

    const taskReal = path.join(taskParentReal, path.basename(resolvedTask));
    if (!isStrictlyInside(rootReal, taskReal)) {
      return fail(
        "PATH_OUTSIDE_ROOT",
        `task path "${pathRes.value}" escapes rootDir via symlink`,
      );
    }
    if (stateDirReal !== null && isPathInside(stateDirReal, taskReal)) {
      return fail(
        "STATE_DIR_EXCLUDED",
        `task path "${pathRes.value}" resolves inside excluded stateDir`,
      );
    }

    const taskRead = await readBoundedUtf8File(resolvedTask, maxTaskBytes);
    if (!taskRead.ok) return taskRead;

    const stem = path.basename(resolvedTask, ext);
    const defaultId = toPosixRelative(rootReal, taskReal);

    let id = defaultId;
    let title;
    let body;
    let explicitRevision;
    let jsonContextPaths = [];

    if (lowerExt === ".md") {
      const trimmed = taskRead.value.text.trim();
      if (trimmed.length === 0) {
        return fail("INVALID_VALUE", "task markdown file must not be empty");
      }
      title = extractMarkdownTitle(trimmed, stem);
      body = trimmed;
    } else {
      let parsed;
      try {
        parsed = JSON.parse(taskRead.value.text);
      } catch {
        return fail("INVALID_JSON", `task file "${resolvedTask}" is not valid JSON`);
      }
      if (!isPlainObject(parsed)) {
        return fail("INVALID_TYPE", "task JSON: expected plain object");
      }
      const unknownErr = checkUnknownKeys(parsed, JSON_TASK_KEYS, "task");
      if (unknownErr) return unknownErr;

      if (!Object.prototype.hasOwnProperty.call(parsed, "body") || parsed.body === undefined) {
        return fail("MISSING_FIELD", "task.body: missing required field");
      }
      const bodyRes = validateNonEmptyString(parsed.body, "task.body");
      if (!bodyRes.ok) return bodyRes;
      body = bodyRes.value;

      if (Object.prototype.hasOwnProperty.call(parsed, "title") && parsed.title !== undefined) {
        const titleRes = validateNonEmptyString(parsed.title, "task.title");
        if (!titleRes.ok) return titleRes;
        title = titleRes.value;
      } else {
        title = stem;
      }

      if (Object.prototype.hasOwnProperty.call(parsed, "id") && parsed.id !== undefined) {
        const idRes = validateNonEmptyString(parsed.id, "task.id");
        if (!idRes.ok) return idRes;
        id = idRes.value;
      }

      if (
        Object.prototype.hasOwnProperty.call(parsed, "revision") &&
        parsed.revision !== undefined
      ) {
        const revRes = validateNonEmptyString(parsed.revision, "task.revision");
        if (!revRes.ok) return revRes;
        explicitRevision = revRes.value;
      }

      if (
        Object.prototype.hasOwnProperty.call(parsed, "contextFiles") &&
        parsed.contextFiles !== undefined
      ) {
        if (!Array.isArray(parsed.contextFiles)) {
          return fail("INVALID_TYPE", "task.contextFiles: expected array of non-empty strings");
        }
        const jsonCtxRes = validateStringArray(parsed.contextFiles, "task.contextFiles");
        if (!jsonCtxRes.ok) return jsonCtxRes;
        jsonContextPaths = jsonCtxRes.value;
      }
    }

    // Context file lexical validation, deduplication, and count cap BEFORE any context filesystem I/O
    const combinedRaw = [...jsonContextPaths, ...optContextPaths];
    const uniqueByLexicalRel = new Map();

    for (let i = 0; i < combinedRaw.length; i += 1) {
      const rawCtx = combinedRaw[i];
      if (path.isAbsolute(rawCtx)) {
        return fail(
          "PATH_OUTSIDE_ROOT",
          `context path "${rawCtx}" must be relative to rootDir`,
        );
      }
      const resolvedCtx = path.resolve(resolvedRoot, rawCtx);
      if (!isStrictlyInside(resolvedRoot, resolvedCtx)) {
        return fail(
          "PATH_OUTSIDE_ROOT",
          `context path "${rawCtx}" resolves outside rootDir "${resolvedRoot}"`,
        );
      }
      if (resolvedStateDir !== null && isPathInside(resolvedStateDir, resolvedCtx)) {
        return fail(
          "STATE_DIR_EXCLUDED",
          `context path "${rawCtx}" is inside excluded stateDir`,
        );
      }
      const lexicalRel = toPosixRelative(resolvedRoot, resolvedCtx);
      if (lexicalRel === "task") {
        return fail(
          "INVALID_VALUE",
          'context path "task" is reserved for task citations',
        );
      }
      if (!uniqueByLexicalRel.has(lexicalRel)) {
        uniqueByLexicalRel.set(lexicalRel, { rawCtx, resolvedCtx });
      }
    }

    if (uniqueByLexicalRel.size > maxContextFiles) {
      return fail(
        "TOO_MANY_CONTEXT_FILES",
        `context file count (${uniqueByLexicalRel.size}) exceeds maximum of ${maxContextFiles}`,
      );
    }

    const sortedLexicalKeys = Array.from(uniqueByLexicalRel.keys()).sort(compareLex);
    const loadedByCanonical = new Map();
    let totalContextBytes = 0;

    for (let i = 0; i < sortedLexicalKeys.length; i += 1) {
      const key = sortedLexicalKeys[i];
      const { rawCtx, resolvedCtx } = uniqueByLexicalRel.get(key);

      const ctxInspect = await inspectTargetFile(resolvedCtx);
      if (!ctxInspect.ok) return ctxInspect;

      let ctxParentReal;
      try {
        ctxParentReal = await realpath(path.dirname(resolvedCtx));
      } catch (err) {
        return fail(
          "IO_ERROR",
          `failed to resolve parent directory of "${resolvedCtx}": ${err?.code ?? "unknown error"}`,
        );
      }

      const ctxReal = path.join(ctxParentReal, path.basename(resolvedCtx));
      if (!isStrictlyInside(rootReal, ctxReal)) {
        return fail(
          "PATH_OUTSIDE_ROOT",
          `context path "${rawCtx}" escapes rootDir via symlink`,
        );
      }
      if (stateDirReal !== null && isPathInside(stateDirReal, ctxReal)) {
        return fail(
          "STATE_DIR_EXCLUDED",
          `context path "${rawCtx}" resolves inside excluded stateDir`,
        );
      }

      const canonicalRel = toPosixRelative(rootReal, ctxReal);
      if (canonicalRel === "task") {
        return fail(
          "INVALID_VALUE",
          'context path "task" is reserved for task citations',
        );
      }
      if (loadedByCanonical.has(canonicalRel)) {
        continue;
      }

      const ctxRead = await readBoundedUtf8File(resolvedCtx, maxContextFileBytes);
      if (!ctxRead.ok) return ctxRead;

      totalContextBytes += ctxRead.value.bytes.byteLength;
      if (totalContextBytes > maxTotalContextBytes) {
        return fail(
          "CONTEXT_TOO_LARGE",
          `total context size exceeds maximum of ${maxTotalContextBytes} bytes`,
        );
      }

      const sha256 = createHash("sha256").update(ctxRead.value.bytes).digest("hex");
      loadedByCanonical.set(canonicalRel, {
        path: canonicalRel,
        sha256,
        content: ctxRead.value.text,
      });
    }

    const contextFiles = Array.from(loadedByCanonical.keys())
      .sort(compareLex)
      .map((k) => loadedByCanonical.get(k));

    const revision =
      explicitRevision !== undefined
        ? explicitRevision
        : createHash("sha256")
            .update(
              JSON.stringify({
                id,
                title,
                body,
                contextFiles: contextFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
              }),
              "utf8",
            )
            .digest("hex");

    return validateTaskSnapshot({
      version: SCHEMA_VERSION,
      id,
      revision,
      title,
      body,
      contextFiles,
    });
  } catch (err) {
    return fail("IO_ERROR", `failed to load task file: ${err?.code ?? "unexpected error"}`);
  }
}
