import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateSession } from "./core/schemas.mjs";

const MAX_SESSION_ID_UTF8_BYTES = 120;
const ALLOWED_REPORT_FILENAMES = new Set(["report.json", "report.txt"]);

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

function validateNonEmptyString(value, name) {
  if (typeof value !== "string") {
    return fail("INVALID_TYPE", `${name}: expected non-empty string`);
  }
  if (value.trim().length === 0) {
    return fail("INVALID_VALUE", `${name}: must be a non-empty string`);
  }
  return ok(value);
}

function normalizeStateDir(rawStateDir) {
  const strRes = validateNonEmptyString(rawStateDir, "stateDir");
  if (!strRes.ok) return strRes;
  return ok(path.resolve(strRes.value));
}

export function encodeSessionId(sessionId) {
  const strRes = validateNonEmptyString(sessionId, "sessionId");
  if (!strRes.ok) return strRes;
  if (!sessionId.isWellFormed()) {
    return fail("INVALID_VALUE", "sessionId: must be a well-formed UTF-16 string");
  }
  if (Buffer.byteLength(sessionId, "utf8") > MAX_SESSION_ID_UTF8_BYTES) {
    return fail(
      "INVALID_VALUE",
      `sessionId: exceeds maximum length of ${MAX_SESSION_ID_UTF8_BYTES} UTF-8 bytes`,
    );
  }
  return ok(`s_${Buffer.from(sessionId, "utf8").toString("hex")}`);
}

async function checkNotSymlink(targetPath) {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      return fail("SYMLINK_REFUSED", `refusing symbolic link at "${targetPath}"`);
    }
    return ok({ exists: true, stat: st });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return ok({ exists: false, stat: null });
    }
    return fail("IO_ERROR", `failed to inspect "${targetPath}": ${err?.code ?? "unknown error"}`);
  }
}

async function readTextNoFollow(filePath) {
  const symCheck = await checkNotSymlink(filePath);
  if (!symCheck.ok) return symCheck;
  if (!symCheck.value.exists) {
    return { ok: false, code: "ENOENT", message: `file not found: "${filePath}"` };
  }
  if (!symCheck.value.stat.isFile()) {
    return fail("IO_ERROR", `expected regular file at "${filePath}"`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh = null;
  try {
    fh = await open(filePath, flags);
    const content = await fh.readFile({ encoding: "utf8" });
    return ok(content);
  } catch (err) {
    if (err && err.code === "ELOOP") {
      return fail("SYMLINK_REFUSED", `refusing symbolic link at "${filePath}"`);
    }
    if (err && err.code === "ENOENT") {
      return { ok: false, code: "ENOENT", message: `file not found: "${filePath}"` };
    }
    return fail("IO_ERROR", `failed to read "${filePath}": ${err?.code ?? "unknown error"}`);
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function ensureDirectory(dirPath, { createParents = false } = {}) {
  const existing = await checkNotSymlink(dirPath);
  if (!existing.ok) return existing;
  if (existing.value.exists) {
    if (!existing.value.stat.isDirectory()) {
      return fail("IO_ERROR", `expected directory at "${dirPath}"`);
    }
    return ok(dirPath);
  }
  if (createParents) {
    const parent = path.dirname(dirPath);
    if (parent && parent !== dirPath) {
      try {
        await mkdir(parent, { recursive: true, mode: 0o700 });
      } catch (err) {
        if (!err || err.code !== "EEXIST") {
          return fail(
            "IO_ERROR",
            `failed to create parent directory "${parent}": ${err?.code ?? "unknown"}`,
          );
        }
      }
    }
  }
  let createdByUs = false;
  try {
    await mkdir(dirPath, { mode: 0o700 });
    createdByUs = true;
  } catch (err) {
    if (!err || err.code !== "EEXIST") {
      return fail("IO_ERROR", `failed to create directory "${dirPath}": ${err?.code ?? "unknown"}`);
    }
  }
  if (createdByUs) {
    await chmod(dirPath, 0o700).catch(() => {});
  }
  const verify = await checkNotSymlink(dirPath);
  if (!verify.ok) return verify;
  if (!verify.value.exists || !verify.value.stat.isDirectory()) {
    return fail("IO_ERROR", `expected directory at "${dirPath}"`);
  }
  return ok(dirPath);
}

async function ensureSessionDirs(stateDir, encodedId) {
  const rootRes = await ensureDirectory(stateDir, { createParents: true });
  if (!rootRes.ok) return rootRes;
  const sessionsDir = path.join(stateDir, "sessions");
  const sessionsRes = await ensureDirectory(sessionsDir);
  if (!sessionsRes.ok) return sessionsRes;
  const sessionDir = path.join(sessionsDir, encodedId);
  const sessionRes = await ensureDirectory(sessionDir);
  if (!sessionRes.ok) return sessionRes;
  return ok(sessionDir);
}

async function writeFileAtomic(targetPath, content) {
  const preCheck = await checkNotSymlink(targetPath);
  if (!preCheck.ok) return preCheck;
  if (preCheck.value.exists && !preCheck.value.stat.isFile()) {
    return fail("IO_ERROR", `target path is not a regular file: "${targetPath}"`);
  }
  let tmpPath = null;
  let tmpCreated = false;
  let fh = null;
  try {
    tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    fh = await open(tmpPath, "wx", 0o600);
    tmpCreated = true;
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = null;

    const renameCheck = await checkNotSymlink(targetPath);
    if (!renameCheck.ok) {
      await unlink(tmpPath).catch(() => {});
      tmpCreated = false;
      return renameCheck;
    }
    await rename(tmpPath, targetPath);
    tmpCreated = false;
    return ok(targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    if (tmpCreated && tmpPath) {
      await unlink(tmpPath).catch(() => {});
    }
    return fail("IO_ERROR", `failed to write "${targetPath}": ${err?.code ?? "unknown error"}`);
  }
}

export async function readSession(input) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", "readSession: expected plain object input");
  }
  const stateDirRes = normalizeStateDir(input.stateDir);
  if (!stateDirRes.ok) return stateDirRes;
  const encodedRes = encodeSessionId(input.sessionId);
  if (!encodedRes.ok) return encodedRes;

  const stateDir = stateDirRes.value;
  const sessionsDir = path.join(stateDir, "sessions");
  const sessionDir = path.join(sessionsDir, encodedRes.value);
  const sessionPath = path.join(sessionDir, "session.json");

  for (const dirPath of [stateDir, sessionsDir, sessionDir]) {
    const check = await checkNotSymlink(dirPath);
    if (!check.ok) return check;
    if (!check.value.exists) {
      return fail("SESSION_NOT_FOUND", `session "${input.sessionId}" not found`);
    }
    if (!check.value.stat.isDirectory()) {
      return fail("IO_ERROR", `expected directory at "${dirPath}"`);
    }
  }

  const readRes = await readTextNoFollow(sessionPath);
  if (!readRes.ok) {
    if (readRes.code === "ENOENT") {
      return fail("SESSION_NOT_FOUND", `session "${input.sessionId}" not found`);
    }
    return readRes;
  }

  let parsed;
  try {
    parsed = JSON.parse(readRes.value);
  } catch {
    return fail("CORRUPT_SESSION", `malformed JSON in "${sessionPath}"`);
  }

  const validated = validateSession(parsed);
  if (!validated.ok) {
    return fail("CORRUPT_SESSION", `invalid session schema in "${sessionPath}": ${validated.message}`);
  }
  if (validated.value.id !== input.sessionId) {
    return fail(
      "CORRUPT_SESSION",
      `session.id "${validated.value.id}" does not match requested sessionId "${input.sessionId}"`,
    );
  }
  return ok(validated.value);
}

export async function writeSession(input) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", "writeSession: expected plain object input");
  }
  const stateDirRes = normalizeStateDir(input.stateDir);
  if (!stateDirRes.ok) return stateDirRes;

  const validated = validateSession(input.session);
  if (!validated.ok) return validated;

  const encodedRes = encodeSessionId(validated.value.id);
  if (!encodedRes.ok) return encodedRes;

  const dirRes = await ensureSessionDirs(stateDirRes.value, encodedRes.value);
  if (!dirRes.ok) return dirRes;

  const sessionPath = path.join(dirRes.value, "session.json");
  const payload = `${JSON.stringify(validated.value, null, 2)}\n`;
  const writeRes = await writeFileAtomic(sessionPath, payload);
  if (!writeRes.ok) return writeRes;

  return ok({ path: sessionPath, session: validated.value });
}

export async function writeSessionReport(input) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", "writeSessionReport: expected plain object input");
  }
  const stateDirRes = normalizeStateDir(input.stateDir);
  if (!stateDirRes.ok) return stateDirRes;
  const encodedRes = encodeSessionId(input.sessionId);
  if (!encodedRes.ok) return encodedRes;

  if (typeof input.filename !== "string") {
    return fail("INVALID_TYPE", "filename: expected string");
  }
  if (!ALLOWED_REPORT_FILENAMES.has(input.filename)) {
    return fail("INVALID_VALUE", 'filename: must be "report.json" or "report.txt"');
  }
  if (typeof input.content !== "string") {
    return fail("INVALID_TYPE", "content: expected string");
  }

  const dirRes = await ensureSessionDirs(stateDirRes.value, encodedRes.value);
  if (!dirRes.ok) return dirRes;

  const reportPath = path.join(dirRes.value, input.filename);
  const writeRes = await writeFileAtomic(reportPath, input.content);
  if (!writeRes.ok) return writeRes;

  return ok({ path: reportPath });
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function safeCheckAlive(checkAlive, pid) {
  try {
    return Boolean(await checkAlive(pid));
  } catch {
    return true;
  }
}

function parseLockRecord(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    return null;
  }
  if (typeof parsed.host !== "string") return null;
  if (typeof parsed.acquiredAt !== "string") return null;
  if (typeof parsed.nonce !== "string" || parsed.nonce.length === 0) return null;
  return {
    pid: parsed.pid,
    host: parsed.host,
    acquiredAt: parsed.acquiredAt,
    nonce: parsed.nonce,
  };
}

function lockRecordsMatch(a, b) {
  return (
    a !== null &&
    b !== null &&
    a.pid === b.pid &&
    a.host === b.host &&
    a.acquiredAt === b.acquiredAt &&
    a.nonce === b.nonce
  );
}

function formatLockHeldMessage(lockPath, holderDesc) {
  return `lock held at "${lockPath}" (${holderDesc}); confirm no active process holds this session before deleting "${lockPath}"`;
}

async function tryLinkLock(tmpPath, lockPath) {
  try {
    await link(tmpPath, lockPath);
    return ok(true);
  } catch (err) {
    if (err && err.code === "EEXIST") {
      return { ok: false, code: "EEXIST", message: "lock already exists" };
    }
    return fail("IO_ERROR", `failed to link lock "${lockPath}": ${err?.code ?? "unknown error"}`);
  }
}

async function releaseOwnLock(lockPath, nonce) {
  try {
    const readRes = await readTextNoFollow(lockPath);
    if (!readRes.ok) return;
    const record = parseLockRecord(readRes.value);
    if (record && record.nonce === nonce) {
      await unlink(lockPath);
    }
  } catch {
    // Release errors are swallowed best-effort after fn settles.
  }
}

export async function withSessionLock(input, fn) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", "withSessionLock: expected plain object options");
  }
  if (typeof fn !== "function") {
    return fail("INVALID_TYPE", "withSessionLock: callback must be a function");
  }

  const stateDirRes = normalizeStateDir(input.stateDir);
  if (!stateDirRes.ok) return stateDirRes;
  const encodedRes = encodeSessionId(input.sessionId);
  if (!encodedRes.ok) return encodedRes;

  let host;
  if (input.hostname !== undefined && input.hostname !== null) {
    const hostRes = validateNonEmptyString(input.hostname, "hostname");
    if (!hostRes.ok) return hostRes;
    host = hostRes.value;
  } else {
    host = os.hostname();
  }

  let ownerPid;
  if (input.pid !== undefined && input.pid !== null) {
    if (typeof input.pid !== "number") {
      return fail("INVALID_TYPE", "pid: expected positive integer");
    }
    if (!Number.isInteger(input.pid) || input.pid <= 0) {
      return fail("INVALID_VALUE", "pid: must be a positive integer");
    }
    ownerPid = input.pid;
  } else {
    ownerPid = process.pid;
  }

  let checkAlive;
  if (input.isPidAlive !== undefined && input.isPidAlive !== null) {
    if (typeof input.isPidAlive !== "function") {
      return fail("INVALID_TYPE", "isPidAlive: expected function");
    }
    checkAlive = input.isPidAlive;
  } else {
    checkAlive = defaultIsPidAlive;
  }

  const dirRes = await ensureSessionDirs(stateDirRes.value, encodedRes.value);
  if (!dirRes.ok) return dirRes;

  const sessionDir = dirRes.value;
  const lockPath = path.join(sessionDir, "lock.json");
  const breakPath = path.join(sessionDir, "lock.json.break");

  const lockSymCheck = await checkNotSymlink(lockPath);
  if (!lockSymCheck.ok) return lockSymCheck;

  let nonce = null;
  let tmpPath = null;
  let tmpCreated = false;
  let acquired = false;
  let fh = null;
  try {
    nonce = randomBytes(16).toString("hex");
    const recordPayload = `${JSON.stringify(
      {
        pid: ownerPid,
        host,
        acquiredAt: new Date().toISOString(),
        nonce,
      },
      null,
      2,
    )}\n`;
    tmpPath = `${lockPath}.tmp-${ownerPid}-${randomBytes(8).toString("hex")}`;
    fh = await open(tmpPath, "wx", 0o600);
    tmpCreated = true;
    await fh.writeFile(recordPayload, "utf8");
    await fh.sync();
    await fh.close();
    fh = null;

    const firstLink = await tryLinkLock(tmpPath, lockPath);
    if (firstLink.ok) {
      acquired = true;
    } else if (firstLink.code !== "EEXIST") {
      return firstLink;
    } else {
      const existingRead = await readTextNoFollow(lockPath);
      if (!existingRead.ok) {
        if (existingRead.code === "SYMLINK_REFUSED") {
          return existingRead;
        }
        if (existingRead.code === "ENOENT") {
          const retryLink = await tryLinkLock(tmpPath, lockPath);
          if (retryLink.ok) {
            acquired = true;
          } else if (retryLink.code === "EEXIST") {
            return fail("LOCK_HELD", formatLockHeldMessage(lockPath, "acquired concurrently"));
          } else {
            return retryLink;
          }
        } else {
          return fail("LOCK_HELD", formatLockHeldMessage(lockPath, "unreadable lockfile"));
        }
      } else {
        const observed = parseLockRecord(existingRead.value);
        if (!observed) {
          return fail("LOCK_HELD", formatLockHeldMessage(lockPath, "corrupt lockfile"));
        }
        if (observed.host !== host) {
          return fail(
            "LOCK_HELD",
            formatLockHeldMessage(lockPath, `pid=${observed.pid} host=${observed.host}`),
          );
        }
        const alive = await safeCheckAlive(checkAlive, observed.pid);
        if (alive) {
          return fail(
            "LOCK_HELD",
            formatLockHeldMessage(lockPath, `pid=${observed.pid} host=${observed.host}`),
          );
        }

        // Stale same-host dead-PID lock: break safely under lock.json.break guard
        const breakSym = await checkNotSymlink(breakPath);
        if (!breakSym.ok) return breakSym;

        let breakFh = null;
        try {
          breakFh = await open(breakPath, "wx", 0o600);
        } catch (err) {
          if (err && err.code === "EEXIST") {
            return fail(
              "LOCK_HELD",
              `stale-lock recovery in progress ("${breakPath}" exists for "${lockPath}"); confirm no active process holds this session before deleting "${breakPath}" and "${lockPath}"`,
            );
          }
          return fail(
            "IO_ERROR",
            `failed to create break guard "${breakPath}": ${err?.code ?? "unknown error"}`,
          );
        }
        await breakFh.close().catch(() => {});

        try {
          const reRead = await readTextNoFollow(lockPath);
          if (!reRead.ok) {
            if (reRead.code === "SYMLINK_REFUSED") {
              return reRead;
            }
            if (reRead.code !== "ENOENT") {
              return fail("LOCK_HELD", formatLockHeldMessage(lockPath, "unreadable lockfile"));
            }
          } else {
            const current = parseLockRecord(reRead.value);
            if (lockRecordsMatch(observed, current)) {
              await unlink(lockPath).catch((err) => {
                if (!err || err.code !== "ENOENT") throw err;
              });
            }
          }

          const retryLink = await tryLinkLock(tmpPath, lockPath);
          if (retryLink.ok) {
            acquired = true;
          } else if (retryLink.code === "EEXIST") {
            return fail(
              "LOCK_HELD",
              formatLockHeldMessage(lockPath, "replaced concurrently during stale recovery"),
            );
          } else {
            return retryLink;
          }
        } catch (err) {
          return fail(
            "IO_ERROR",
            `failed during stale-lock recovery for "${lockPath}": ${err?.code ?? "unknown error"}`,
          );
        } finally {
          await unlink(breakPath).catch(() => {});
        }
      }
    }
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    return fail("IO_ERROR", `failed to prepare lock "${lockPath}": ${err?.code ?? "unknown error"}`);
  } finally {
    if (tmpCreated && tmpPath) {
      await unlink(tmpPath).catch(() => {});
    }
  }

  if (!acquired) {
    return fail("LOCK_HELD", formatLockHeldMessage(lockPath, "not acquired"));
  }

  try {
    const value = await fn();
    return ok(value);
  } finally {
    await releaseOwnLock(lockPath, nonce);
  }
}
