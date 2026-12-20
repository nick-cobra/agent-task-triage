import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createSession,
  encodeSessionId,
  readSession,
  withSessionLock,
  writeSession,
  writeSessionReport,
} from "../src/index.mjs";

const DIGEST_A = "a".repeat(64);

function makeTask(id = "task-1") {
  return {
    version: 1,
    id,
    revision: "rev-1",
    title: "Persist sessions",
    body: "Atomic writes and lock.",
    contextFiles: [],
  };
}

function makeBinding() {
  return {
    type: "command",
    identityDigest: DIGEST_A,
  };
}

function makeSession(sessionId = "sess-1") {
  const res = createSession({
    id: sessionId,
    assessmentId: "assess-1",
    task: makeTask(),
    runnerBinding: makeBinding(),
  });
  assert.equal(res.ok, true);
  return res.value;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-task-triage-store-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("atomic local session store and exclusive lock", () => {
  it("encodes session IDs deterministically as lowercase hex with well-formedness and 120-byte limits", () => {
    const a = encodeSessionId("abc");
    const b = encodeSessionId("abI");
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.value, "s_616263");
    assert.equal(b.value, "s_616249");
    assert.match(a.value, /^s_[0-9a-f]+$/);
    assert.notEqual(a.value.toLowerCase(), b.value.toLowerCase());

    const trav = encodeSessionId("../evil");
    const slash = encodeSessionId("a/b");
    assert.equal(trav.ok, true);
    assert.equal(slash.ok, true);
    assert.equal(trav.value, "s_2e2e2f6576696c");
    assert.equal(slash.value, "s_612f62");
    assert.match(slash.value, /^s_[0-9a-f]+$/);
    assert.equal(slash.value.includes("/"), false);
    assert.equal(trav.value.includes("/"), false);
    assert.equal(trav.value.includes(".."), false);
    assert.notEqual(trav.value, slash.value);

    // Exact 120-byte UTF-8 accepted, 121-byte rejected
    assert.equal(encodeSessionId("x".repeat(120)).ok, true);
    const tooLong = encodeSessionId("x".repeat(121));
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, "INVALID_VALUE");

    // Multi-byte UTF-8 boundary (30 * 4 = 120 bytes ok, 31 * 4 = 124 rejected)
    assert.equal(encodeSessionId("😀".repeat(30)).ok, true);
    assert.equal(encodeSessionId("😀".repeat(31)).code, "INVALID_VALUE");

    // Lone surrogate rejected
    const lone = encodeSessionId("\uD800");
    assert.equal(lone.ok, false);
    assert.equal(lone.code, "INVALID_VALUE");

    // Non-string & blank rejected
    assert.equal(encodeSessionId(123).code, "INVALID_TYPE");
    assert.equal(encodeSessionId(null).code, "INVALID_TYPE");
    assert.equal(encodeSessionId("").code, "INVALID_VALUE");
    assert.equal(encodeSessionId("   ").code, "INVALID_VALUE");
  });

  it("writes and reads sessions atomically with 0700/0600 permissions, normalized serialization, and overwrite", async () => {
    await withTempDir(async (tmp) => {
      const stateDir = path.join(tmp, "state");
      const session = makeSession("sess-roundtrip");

      // Attach a hostile own toJSON on rounds to prove writeSession serializes validated clone, not raw input
      const rawWithToJson = { ...session, rounds: [...session.rounds] };
      rawWithToJson.rounds.toJSON = () => "corrupted";

      const w1 = await writeSession({ stateDir, session: rawWithToJson });
      assert.equal(w1.ok, true);
      assert.deepEqual(w1.value.session, session);

      const enc = encodeSessionId("sess-roundtrip").value;
      const sessionDir = path.join(stateDir, "sessions", enc);
      const entries = await readdir(sessionDir);
      assert.deepEqual(entries, ["session.json"]);

      if (process.platform !== "win32") {
        assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
        assert.equal((await stat(path.join(stateDir, "sessions"))).mode & 0o777, 0o700);
        assert.equal((await stat(sessionDir)).mode & 0o777, 0o700);
        assert.equal((await stat(w1.value.path)).mode & 0o777, 0o600);
      }

      const r1 = await readSession({ stateDir, sessionId: "sess-roundtrip" });
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.value, session);

      // Overwrite existing session cleanly with no leftover .tmp-*
      const updated = { ...session, verdict: "ready" };
      const w2 = await writeSession({ stateDir, session: updated });
      assert.equal(w2.ok, true);
      assert.deepEqual(await readdir(sessionDir), ["session.json"]);
      const r2 = await readSession({ stateDir, sessionId: "sess-roundtrip" });
      assert.equal(r2.ok, true);
      assert.equal(r2.value.verdict, "ready");

      // Missing parent ancestor of stateDir is created with 0o700
      const nestedParent = path.join(tmp, "missing-parent");
      const nestedState = path.join(nestedParent, "state");
      const wNested = await writeSession({ stateDir: nestedState, session });
      assert.equal(wNested.ok, true);
      if (process.platform !== "win32") {
        assert.equal((await stat(nestedParent)).mode & 0o777, 0o700);
        assert.equal((await stat(nestedState)).mode & 0o777, 0o700);
      }

      // Existing wider-mode stateDir keeps its permissions unchanged
      const existingDir = path.join(tmp, "existing-755");
      await mkdir(existingDir, { mode: 0o755 });
      if (process.platform !== "win32") {
        await chmod(existingDir, 0o755);
      }
      const wExisting = await writeSession({ stateDir: existingDir, session });
      assert.equal(wExisting.ok, true);
      if (process.platform !== "win32") {
        assert.equal((await stat(existingDir)).mode & 0o777, 0o755);
      }

      // 121-byte session.id rejected by encodeSessionId passthrough
      const longSession = makeSession("x".repeat(121));
      const wLong = await writeSession({ stateDir, session: longSession });
      assert.equal(wLong.ok, false);
      assert.equal(wLong.code, "INVALID_VALUE");
    });
  });

  it("writes report.json and report.txt atomically and validates filename and content", async () => {
    await withTempDir(async (tmp) => {
      const stateDir = path.join(tmp, "state");
      const rJson = await writeSessionReport({
        stateDir,
        sessionId: "sess-rep",
        filename: "report.json",
        content: '{"verdict":"ready"}\n',
      });
      assert.equal(rJson.ok, true);
      assert.equal(await readFile(rJson.value.path, "utf8"), '{"verdict":"ready"}\n');

      const rTxt = await writeSessionReport({
        stateDir,
        sessionId: "sess-rep",
        filename: "report.txt",
        content: "verdict: ready\n",
      });
      assert.equal(rTxt.ok, true);
      assert.equal(await readFile(rTxt.value.path, "utf8"), "verdict: ready\n");

      const enc = encodeSessionId("sess-rep").value;
      const entries = (await readdir(path.join(stateDir, "sessions", enc))).sort();
      assert.deepEqual(entries, ["report.json", "report.txt"]);

      assert.equal(
        (await writeSessionReport({ stateDir, sessionId: "sess-rep", filename: 42, content: "x" }))
          .code,
        "INVALID_TYPE",
      );
      assert.equal(
        (
          await writeSessionReport({
            stateDir,
            sessionId: "sess-rep",
            filename: "../evil.txt",
            content: "x",
          })
        ).code,
        "INVALID_VALUE",
      );
      assert.equal(
        (
          await writeSessionReport({
            stateDir,
            sessionId: "sess-rep",
            filename: "report.txt",
            content: 123,
          })
        ).code,
        "INVALID_TYPE",
      );
    });
  });

  it("returns SESSION_NOT_FOUND without creating directories and returns CORRUPT_SESSION on bad data or ID mismatch", async () => {
    await withTempDir(async (tmp) => {
      const missingState = path.join(tmp, "never-created");
      const missingRes = await readSession({ stateDir: missingState, sessionId: "s-none" });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.code, "SESSION_NOT_FOUND");
      await assert.rejects(() => stat(missingState), { code: "ENOENT" });

      const stateDir = path.join(tmp, "state");
      const enc = encodeSessionId("s-bad").value;
      const sessionDir = path.join(stateDir, "sessions", enc);
      await mkdir(sessionDir, { recursive: true });
      const sessionPath = path.join(sessionDir, "session.json");

      // Malformed JSON
      await writeFile(sessionPath, "{not-json", "utf8");
      const badJson = await readSession({ stateDir, sessionId: "s-bad" });
      assert.equal(badJson.ok, false);
      assert.equal(badJson.code, "CORRUPT_SESSION");

      // Schema-invalid JSON
      await writeFile(sessionPath, JSON.stringify({ version: 1, bad: true }), "utf8");
      const badSchema = await readSession({ stateDir, sessionId: "s-bad" });
      assert.equal(badSchema.ok, false);
      assert.equal(badSchema.code, "CORRUPT_SESSION");

      // Valid schema but session.id !== requested sessionId
      const otherSession = makeSession("s-other");
      await writeFile(sessionPath, JSON.stringify(otherSession), "utf8");
      const mismatch = await readSession({ stateDir, sessionId: "s-bad" });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.code, "CORRUPT_SESSION");
    });
  });

  it("refuses symlinks at every managed path component", async () => {
    await withTempDir(async (tmp) => {
      const realTargetDir = path.join(tmp, "real-dir");
      const realTargetFile = path.join(tmp, "real-file.json");
      await mkdir(realTargetDir, { recursive: true });
      await writeFile(realTargetFile, "{}", "utf8");

      const session = makeSession("s-sym");
      const enc = encodeSessionId("s-sym").value;

      // 1. stateDir symlink (including trailing "/" and "/." aliases)
      const symState = path.join(tmp, "sym-state");
      await symlink(realTargetDir, symState);
      for (const alias of [symState, `${symState}/`, `${symState}/.`]) {
        assert.equal((await readSession({ stateDir: alias, sessionId: "s-sym" })).code, "SYMLINK_REFUSED");
        assert.equal((await writeSession({ stateDir: alias, session })).code, "SYMLINK_REFUSED");
      }

      // 2. sessions dir symlink
      const state2 = path.join(tmp, "state2");
      await mkdir(state2, { recursive: true });
      await symlink(realTargetDir, path.join(state2, "sessions"));
      assert.equal((await readSession({ stateDir: state2, sessionId: "s-sym" })).code, "SYMLINK_REFUSED");
      assert.equal((await writeSession({ stateDir: state2, session })).code, "SYMLINK_REFUSED");

      // 3. encoded session dir symlink
      const state3 = path.join(tmp, "state3");
      await mkdir(path.join(state3, "sessions"), { recursive: true });
      await symlink(realTargetDir, path.join(state3, "sessions", enc));
      assert.equal((await readSession({ stateDir: state3, sessionId: "s-sym" })).code, "SYMLINK_REFUSED");
      assert.equal((await writeSession({ stateDir: state3, session })).code, "SYMLINK_REFUSED");

      // 4. session.json, lock.json, lock.json.break, report.json, report.txt symlinks
      const state4 = path.join(tmp, "state4");
      const sDir = path.join(state4, "sessions", enc);
      await mkdir(sDir, { recursive: true });

      await symlink(realTargetFile, path.join(sDir, "session.json"));
      assert.equal((await readSession({ stateDir: state4, sessionId: "s-sym" })).code, "SYMLINK_REFUSED");
      assert.equal((await writeSession({ stateDir: state4, session })).code, "SYMLINK_REFUSED");
      await unlink(path.join(sDir, "session.json"));

      await symlink(realTargetFile, path.join(sDir, "report.json"));
      assert.equal(
        (
          await writeSessionReport({
            stateDir: state4,
            sessionId: "s-sym",
            filename: "report.json",
            content: "{}",
          })
        ).code,
        "SYMLINK_REFUSED",
      );
      await unlink(path.join(sDir, "report.json"));

      await symlink(realTargetFile, path.join(sDir, "report.txt"));
      assert.equal(
        (
          await writeSessionReport({
            stateDir: state4,
            sessionId: "s-sym",
            filename: "report.txt",
            content: "ok",
          })
        ).code,
        "SYMLINK_REFUSED",
      );
      await unlink(path.join(sDir, "report.txt"));

      await symlink(realTargetFile, path.join(sDir, "lock.json"));
      assert.equal(
        (await withSessionLock({ stateDir: state4, sessionId: "s-sym" }, async () => "ok")).code,
        "SYMLINK_REFUSED",
      );
      await unlink(path.join(sDir, "lock.json"));

      // lock.json.break symlink during stale recovery
      await writeFile(
        path.join(sDir, "lock.json"),
        JSON.stringify({ pid: 999999, host: "h1", acquiredAt: "2026-01-01T00:00:00Z", nonce: "n1" }),
        "utf8",
      );
      await symlink(realTargetFile, path.join(sDir, "lock.json.break"));
      assert.equal(
        (
          await withSessionLock(
            { stateDir: state4, sessionId: "s-sym", hostname: "h1", isPidAlive: () => false },
            async () => "ok",
          )
        ).code,
        "SYMLINK_REFUSED",
      );
    });
  });

  it("enforces exclusive locking, option validation, stale-lock recovery, staggered race safety, and read-only reads", async () => {
    await withTempDir(async (tmp) => {
      const stateDir = path.join(tmp, "state");
      const sessionId = "s-lock";
      const enc = encodeSessionId(sessionId).value;
      const sessionDir = path.join(stateDir, "sessions", enc);
      const lockPath = path.join(sessionDir, "lock.json");
      const breakPath = path.join(sessionDir, "lock.json.break");

      // Option validation
      assert.equal((await withSessionLock(null, async () => {})).code, "INVALID_TYPE");
      assert.equal((await withSessionLock({ stateDir, sessionId }, "not-fn")).code, "INVALID_TYPE");
      assert.equal(
        (await withSessionLock({ stateDir, sessionId, hostname: 5 }, async () => {})).code,
        "INVALID_TYPE",
      );
      assert.equal(
        (await withSessionLock({ stateDir, sessionId, hostname: "  " }, async () => {})).code,
        "INVALID_VALUE",
      );
      assert.equal(
        (await withSessionLock({ stateDir, sessionId, pid: "1" }, async () => {})).code,
        "INVALID_TYPE",
      );
      assert.equal(
        (await withSessionLock({ stateDir, sessionId, pid: 0 }, async () => {})).code,
        "INVALID_VALUE",
      );
      assert.equal(
        (await withSessionLock({ stateDir, sessionId, isPidAlive: true }, async () => {})).code,
        "INVALID_TYPE",
      );

      // Nullish optional lock options default cleanly per ??
      const nullOptsRes = await withSessionLock(
        { stateDir, sessionId, hostname: null, pid: null, isPidAlive: null },
        async () => "null-defaults-ok",
      );
      assert.deepEqual(nullOptsRes, { ok: true, value: "null-defaults-ok" });

      // Clean acquire + release + readSession works while lock is held
      const session = makeSession(sessionId);
      assert.equal((await writeSession({ stateDir, session })).ok, true);

      const cleanRes = await withSessionLock({ stateDir, sessionId }, async () => {
        const readWhileLocked = await readSession({ stateDir, sessionId });
        assert.equal(readWhileLocked.ok, true);
        assert.equal(readWhileLocked.value.id, sessionId);
        // Second caller while live lock is held -> LOCK_HELD
        const contended = await withSessionLock({ stateDir, sessionId }, async () => "never");
        assert.equal(contended.ok, false);
        assert.equal(contended.code, "LOCK_HELD");
        assert.equal(contended.message.includes(lockPath), true);
        assert.match(contended.message, /pid=/);
        assert.match(contended.message, /confirm no active process/);
        return "done";
      });
      assert.deepEqual(cleanRes, { ok: true, value: "done" });
      assert.deepEqual(await readdir(sessionDir), ["session.json"]);

      // Releases lock when fn throws
      await assert.rejects(
        () =>
          withSessionLock({ stateDir, sessionId }, async () => {
            throw new Error("caller failure");
          }),
        /caller failure/,
      );
      assert.deepEqual(await readdir(sessionDir), ["session.json"]);

      // Different host -> LOCK_HELD with lockPath, holder, and recovery guidance
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 4242, host: "other-host", acquiredAt: "2026-01-01T00:00:00Z", nonce: "n-other" }),
        "utf8",
      );
      const diffHost = await withSessionLock(
        { stateDir, sessionId, hostname: "local-host", isPidAlive: () => false },
        async () => "never",
      );
      assert.equal(diffHost.ok, false);
      assert.equal(diffHost.code, "LOCK_HELD");
      assert.equal(diffHost.message.includes(lockPath), true);
      assert.equal(diffHost.message.includes("pid=4242"), true);
      assert.equal(diffHost.message.includes("other-host"), true);
      assert.match(diffHost.message, /confirm no active process/);

      // Corrupt lockfile -> LOCK_HELD with lockPath, corruption label, and recovery guidance
      await writeFile(lockPath, "{corrupt", "utf8");
      const corruptRes = await withSessionLock({ stateDir, sessionId }, async () => "never");
      assert.equal(corruptRes.ok, false);
      assert.equal(corruptRes.code, "LOCK_HELD");
      assert.equal(corruptRes.message.includes(lockPath), true);
      assert.match(corruptRes.message, /corrupt lockfile/);
      assert.match(corruptRes.message, /confirm no active process/);
      assert.equal(
        (await readdir(sessionDir)).some((name) => name.includes(".tmp-")),
        false,
      );

      // Rejecting/throwing isPidAlive -> fail-closed LOCK_HELD with lockPath, holder, and recovery guidance
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 4242, host: "local-host", acquiredAt: "2026-01-01T00:00:00Z", nonce: "n-throw" }),
        "utf8",
      );
      const throwAlive = await withSessionLock(
        {
          stateDir,
          sessionId,
          hostname: "local-host",
          isPidAlive: async () => {
            throw new Error("probe failed");
          },
        },
        async () => "never",
      );
      assert.equal(throwAlive.ok, false);
      assert.equal(throwAlive.code, "LOCK_HELD");
      assert.equal(throwAlive.message.includes(lockPath), true);
      assert.equal(throwAlive.message.includes("pid=4242"), true);
      assert.match(throwAlive.message, /confirm no active process/);

      // Stale recovery accepts empty-string acquiredAt per schema
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 4242, host: "local-host", acquiredAt: "", nonce: "n-empty-ts" }),
        "utf8",
      );
      const emptyTsRes = await withSessionLock(
        { stateDir, sessionId, hostname: "local-host", isPidAlive: () => false },
        async () => "recovered-empty-ts",
      );
      assert.deepEqual(emptyTsRes, { ok: true, value: "recovered-empty-ts" });

      // Pre-existing lock.json.break alongside dead-PID lock.json -> LOCK_HELD naming both paths and recovery
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 4242, host: "local-host", acquiredAt: "2026-01-01T00:00:00Z", nonce: "n-break" }),
        "utf8",
      );
      await writeFile(breakPath, "", "utf8");
      const existingBreak = await withSessionLock(
        { stateDir, sessionId, hostname: "local-host", isPidAlive: () => false },
        async () => "never",
      );
      assert.equal(existingBreak.ok, false);
      assert.equal(existingBreak.code, "LOCK_HELD");
      assert.equal(existingBreak.message.includes(breakPath), true);
      assert.equal(existingBreak.message.includes(lockPath), true);
      assert.match(existingBreak.message, /confirm no active process/);
      await unlink(breakPath);

      // Real dead PID (ESRCH) stale lock cleanup using default isPidAlive
      const deadChild = spawnSync(process.execPath, ["-e", ""]);
      assert.equal(deadChild.status, 0);
      assert.equal(typeof deadChild.pid, "number");
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: deadChild.pid,
          host: os.hostname(),
          acquiredAt: "2026-01-01T00:00:00Z",
          nonce: "n-dead-real",
        }),
        "utf8",
      );
      const realStaleRes = await withSessionLock({ stateDir, sessionId }, async () => "recovered");
      assert.deepEqual(realStaleRes, { ok: true, value: "recovered" });
      assert.deepEqual(await readdir(sessionDir), ["session.json"]);

      // Does not delete a replacement lock with a different nonce, and swallows release errors after fn resolves
      const replaceNonceRes = await withSessionLock({ stateDir, sessionId }, async () => {
        await writeFile(
          lockPath,
          JSON.stringify({ pid: 7777, host: "other", acquiredAt: "2026-01-01T00:00:00Z", nonce: "different-nonce" }),
          "utf8",
        );
        return "kept";
      });
      assert.deepEqual(replaceNonceRes, { ok: true, value: "kept" });
      const remainingLock = JSON.parse(await readFile(lockPath, "utf8"));
      assert.equal(remainingLock.nonce, "different-nonce");
      await unlink(lockPath);

      const releaseErrRes = await withSessionLock({ stateDir, sessionId }, async () => {
        await unlink(lockPath);
        await mkdir(lockPath); // Replace lockPath with a directory so release fails best-effort
        return "committed";
      });
      assert.deepEqual(releaseErrRes, { ok: true, value: "committed" });
      await rm(lockPath, { recursive: true, force: true });

      // Staggered stale-break race test:
      // Call B observes the stale record first, pauses in isPidAlive until Call A has broken the stale lock,
      // linked A's lock with A's nonce, released lock.json.break, and entered A's fn.
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: 55555,
          host: "race-host",
          acquiredAt: "2026-01-01T00:00:00Z",
          nonce: "stale-nonce",
        }),
        "utf8",
      );

      let bObservedStale;
      const bObservedPromise = new Promise((resolve) => {
        bObservedStale = resolve;
      });
      let aEnteredFn;
      const aEnteredPromise = new Promise((resolve) => {
        aEnteredFn = resolve;
      });
      let releaseA;
      const aGatePromise = new Promise((resolve) => {
        releaseA = resolve;
      });

      let fnCalls = 0;
      let aNonce = null;

      const callB = withSessionLock(
        {
          stateDir,
          sessionId,
          hostname: "race-host",
          pid: 2002,
          isPidAlive: async () => {
            bObservedStale();
            await aEnteredPromise;
            return false;
          },
        },
        async () => {
          fnCalls += 1;
          return "B";
        },
      );

      // Wait until B has definitely read the stale lock record before A breaks it
      await bObservedPromise;

      const callA = withSessionLock(
        {
          stateDir,
          sessionId,
          hostname: "race-host",
          pid: 1001,
          isPidAlive: () => false,
        },
        async () => {
          fnCalls += 1;
          aNonce = JSON.parse(await readFile(lockPath, "utf8")).nonce;
          aEnteredFn();
          await aGatePromise;
          return "A";
        },
      );

      const bRes = await callB;
      assert.equal(bRes.ok, false);
      assert.equal(bRes.code, "LOCK_HELD");
      assert.equal(fnCalls, 1);

      // Verify lock.json still belongs to A with A's exact captured nonce
      const activeLock = JSON.parse(await readFile(lockPath, "utf8"));
      assert.equal(activeLock.pid, 1001);
      assert.equal(typeof aNonce, "string");
      assert.notEqual(aNonce, "stale-nonce");
      assert.equal(activeLock.nonce, aNonce);

      releaseA();
      const aRes = await callA;
      assert.deepEqual(aRes, { ok: true, value: "A" });
      assert.equal(fnCalls, 1);
      assert.deepEqual(await readdir(sessionDir), ["session.json"]);
    });
  });
});
