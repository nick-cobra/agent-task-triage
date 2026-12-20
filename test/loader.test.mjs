import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_MAX_ANSWERS_BYTES,
  DEFAULT_MAX_CONTEXT_FILE_BYTES,
  DEFAULT_MAX_CONTEXT_FILES,
  DEFAULT_MAX_POLICY_BYTES,
  DEFAULT_MAX_TASK_BYTES,
  DEFAULT_MAX_TOTAL_CONTEXT_BYTES,
  SCHEMA_VERSION,
  loadAnswersFile,
  loadPolicyFile,
  loadTaskFile,
} from "../src/index.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "att-loader-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("local task, context, policy, and answers loader", () => {
  it("re-exports all loader constants and functions from src/index.mjs", () => {
    assert.equal(DEFAULT_MAX_TASK_BYTES, 262144);
    assert.equal(DEFAULT_MAX_CONTEXT_FILE_BYTES, 262144);
    assert.equal(DEFAULT_MAX_TOTAL_CONTEXT_BYTES, 1048576);
    assert.equal(DEFAULT_MAX_CONTEXT_FILES, 32);
    assert.equal(DEFAULT_MAX_POLICY_BYTES, 131072);
    assert.equal(DEFAULT_MAX_ANSWERS_BYTES, 262144);
    assert.equal(typeof loadPolicyFile, "function");
    assert.equal(typeof loadTaskFile, "function");
    assert.equal(typeof loadAnswersFile, "function");
  });

  it("loads Markdown and JSON tasks with heading extraction, stem fallback, context union/dedup/sort, and deterministic revision", async () => {
    await withTempDir(async (tmp) => {
      const repo = path.join(tmp, "repo");
      await mkdir(path.join(repo, "tasks"), { recursive: true });
      await mkdir(path.join(repo, "docs"), { recursive: true });

      await writeFile(path.join(repo, "docs", "b.txt"), "context B\n", "utf8");
      await writeFile(path.join(repo, "docs", "a.txt"), "context A\n", "utf8");

      // Markdown with fenced code block containing a fake heading before real heading
      const mdContent = [
        "```sh",
        "# not a heading inside fence",
        "```",
        "",
        "~~~md",
        "# also not a heading",
        "~~~",
        "",
        "#   Real Task Title  ",
        "",
        "Implement the widget cleanly.",
      ].join("\n");
      await writeFile(path.join(repo, "tasks", "feature.MD"), mdContent, "utf8");

      const mdRes = await loadTaskFile("repo/tasks/feature.MD", {
        cwd: tmp,
        rootDir: "repo",
        contextPaths: ["docs/b.txt", "./docs/a.txt", "docs/b.txt"],
      });
      assert.equal(mdRes.ok, true);
      assert.equal(mdRes.value.version, SCHEMA_VERSION);
      assert.equal(mdRes.value.id, "tasks/feature.MD");
      assert.equal(mdRes.value.title, "Real Task Title");
      assert.equal(mdRes.value.body, mdContent.trim());
      assert.deepEqual(
        mdRes.value.contextFiles.map((f) => f.path),
        ["docs/a.txt", "docs/b.txt"],
      );
      assert.equal(
        mdRes.value.contextFiles[0].sha256,
        createHash("sha256").update("context A\n", "utf8").digest("hex"),
      );
      assert.equal(mdRes.value.contextFiles[0].content, "context A\n");
      const expectedMdRevision = createHash("sha256")
        .update(
          JSON.stringify({
            id: "tasks/feature.MD",
            title: "Real Task Title",
            body: mdContent.trim(),
            contextFiles: [
              {
                path: "docs/a.txt",
                sha256: createHash("sha256").update("context A\n", "utf8").digest("hex"),
              },
              {
                path: "docs/b.txt",
                sha256: createHash("sha256").update("context B\n", "utf8").digest("hex"),
              },
            ],
          }),
          "utf8",
        )
        .digest("hex");
      assert.equal(mdRes.value.revision, expectedMdRevision);

      // Mixed fence markers / differing lengths follow AC4 toggle rule
      const mixedFenceMd = [
        "````sh",
        "# ignored inside fence",
        "~~~",
        "# Heading After Mixed Toggle",
        "Body",
      ].join("\n");
      await writeFile(path.join(repo, "tasks", "mixed-fence.md"), mixedFenceMd, "utf8");
      const mixedFenceRes = await loadTaskFile("tasks/mixed-fence.md", { cwd: repo });
      assert.equal(mixedFenceRes.ok, true);
      assert.equal(mixedFenceRes.value.title, "Heading After Mixed Toggle");

      // Identical call produces identical revision
      const mdRes2 = await loadTaskFile("repo/tasks/feature.MD", {
        cwd: tmp,
        rootDir: "repo",
        contextPaths: ["docs/a.txt", "docs/b.txt"],
      });
      assert.equal(mdRes2.ok, true);
      assert.equal(mdRes2.value.revision, mdRes.value.revision);

      // Changing context content changes revision
      await writeFile(path.join(repo, "docs", "a.txt"), "context A v2\n", "utf8");
      const mdRes3 = await loadTaskFile("repo/tasks/feature.MD", {
        cwd: tmp,
        rootDir: "repo",
        contextPaths: ["docs/a.txt", "docs/b.txt"],
      });
      assert.equal(mdRes3.ok, true);
      assert.notEqual(mdRes3.value.revision, mdRes.value.revision);

      // Markdown with no heading -> filename stem fallback
      await writeFile(path.join(repo, "tasks", "no-heading.md"), "Just a body.\n", "utf8");
      const stemRes = await loadTaskFile("tasks/no-heading.md", { cwd: repo });
      assert.equal(stemRes.ok, true);
      assert.equal(stemRes.value.title, "no-heading");
      assert.equal(stemRes.value.body, "Just a body.");

      // In-root symlinked directory preserves lexical rootDir-relative POSIX path
      await symlink(path.join(repo, "docs"), path.join(repo, "alias"));
      const aliasCtxRes = await loadTaskFile("tasks/no-heading.md", {
        cwd: repo,
        contextPaths: ["alias/a.txt"],
      });
      assert.equal(aliasCtxRes.ok, true);
      assert.deepEqual(
        aliasCtxRes.value.contextFiles.map((f) => f.path),
        ["alias/a.txt"],
      );

      // Empty / whitespace-only Markdown -> INVALID_VALUE
      await writeFile(path.join(repo, "tasks", "blank.md"), "   \n\t  \n", "utf8");
      const blankMd = await loadTaskFile("tasks/blank.md", { cwd: repo });
      assert.equal(blankMd.ok, false);
      assert.equal(blankMd.code, "INVALID_VALUE");

      // JSON task with omitted id/revision/title (stem default) + union of JSON contextFiles & options.contextPaths
      await writeFile(
        path.join(repo, "tasks", "stem-task.Json"),
        JSON.stringify({
          body: "JSON body text",
          contextFiles: ["docs/b.txt"],
        }),
        "utf8",
      );
      const jsonStem = await loadTaskFile("tasks/stem-task.Json", {
        cwd: repo,
        contextPaths: ["docs/a.txt", "docs/b.txt"],
      });
      assert.equal(jsonStem.ok, true);
      assert.equal(jsonStem.value.version, SCHEMA_VERSION);
      assert.equal(jsonStem.value.id, "tasks/stem-task.Json");
      assert.equal(jsonStem.value.title, "stem-task");
      assert.equal(jsonStem.value.body, "JSON body text");
      assert.deepEqual(
        jsonStem.value.contextFiles.map((f) => f.path),
        ["docs/a.txt", "docs/b.txt"],
      );
      const expectedJsonRevision = createHash("sha256")
        .update(
          JSON.stringify({
            id: "tasks/stem-task.Json",
            title: "stem-task",
            body: "JSON body text",
            contextFiles: [
              {
                path: "docs/a.txt",
                sha256: createHash("sha256").update("context A v2\n", "utf8").digest("hex"),
              },
              {
                path: "docs/b.txt",
                sha256: createHash("sha256").update("context B\n", "utf8").digest("hex"),
              },
            ],
          }),
          "utf8",
        )
        .digest("hex");
      assert.equal(jsonStem.value.revision, expectedJsonRevision);

      // JSON task with explicit id, title, revision
      await writeFile(
        path.join(repo, "tasks", "explicit.json"),
        JSON.stringify({
          id: "custom-id-1",
          revision: "rev-42",
          title: "Explicit Title",
          body: "Explicit Body",
        }),
        "utf8",
      );
      const jsonExplicit = await loadTaskFile("tasks/explicit.json", { cwd: repo });
      assert.equal(jsonExplicit.ok, true);
      assert.equal(jsonExplicit.value.id, "custom-id-1");
      assert.equal(jsonExplicit.value.revision, "rev-42");
      assert.equal(jsonExplicit.value.title, "Explicit Title");
      assert.deepEqual(jsonExplicit.value.contextFiles, []);

      // JSON task validation errors: missing body, blank body, blank title, unknown key, user-supplied version
      await writeFile(path.join(repo, "tasks", "no-body.json"), JSON.stringify({ title: "x" }), "utf8");
      const noBody = await loadTaskFile("tasks/no-body.json", { cwd: repo });
      assert.equal(noBody.ok, false);
      assert.equal(noBody.code, "MISSING_FIELD");

      await writeFile(path.join(repo, "tasks", "blank-body.json"), JSON.stringify({ body: "   " }), "utf8");
      const blankBody = await loadTaskFile("tasks/blank-body.json", { cwd: repo });
      assert.equal(blankBody.ok, false);
      assert.equal(blankBody.code, "INVALID_VALUE");

      await writeFile(
        path.join(repo, "tasks", "blank-title.json"),
        JSON.stringify({ title: " ", body: "ok" }),
        "utf8",
      );
      const blankTitle = await loadTaskFile("tasks/blank-title.json", { cwd: repo });
      assert.equal(blankTitle.ok, false);
      assert.equal(blankTitle.code, "INVALID_VALUE");

      await writeFile(
        path.join(repo, "tasks", "unknown-key.json"),
        JSON.stringify({ body: "ok", extra: 1 }),
        "utf8",
      );
      const unknownKey = await loadTaskFile("tasks/unknown-key.json", { cwd: repo });
      assert.equal(unknownKey.ok, false);
      assert.equal(unknownKey.code, "UNKNOWN_PROPERTY");

      await writeFile(
        path.join(repo, "tasks", "user-version.json"),
        JSON.stringify({ version: 1, body: "ok" }),
        "utf8",
      );
      const userVersion = await loadTaskFile("tasks/user-version.json", { cwd: repo });
      assert.equal(userVersion.ok, false);
      assert.equal(userVersion.code, "UNKNOWN_PROPERTY");

      await writeFile(
        path.join(repo, "tasks", "bad-ctx.json"),
        JSON.stringify({ body: "ok", contextFiles: "not-an-array" }),
        "utf8",
      );
      const badCtx = await loadTaskFile("tasks/bad-ctx.json", { cwd: repo });
      assert.equal(badCtx.ok, false);
      assert.equal(badCtx.code, "INVALID_TYPE");

      await writeFile(
        path.join(repo, "tasks", "null-ctx.json"),
        JSON.stringify({ body: "ok", contextFiles: null }),
        "utf8",
      );
      const nullCtx = await loadTaskFile("tasks/null-ctx.json", { cwd: repo });
      assert.equal(nullCtx.ok, false);
      assert.equal(nullCtx.code, "INVALID_TYPE");

      await writeFile(
        path.join(repo, "tasks", "empty-ctx-item.json"),
        JSON.stringify({ body: "ok", contextFiles: ["  "] }),
        "utf8",
      );
      const emptyCtxItem = await loadTaskFile("tasks/empty-ctx-item.json", { cwd: repo });
      assert.equal(emptyCtxItem.ok, false);
      assert.equal(emptyCtxItem.code, "INVALID_VALUE");
    });
  });

  it("enforces path containment, symlink refusals, stateDir exclusion, reserved 'task' path, and UTF-8 checks", async () => {
    await withTempDir(async (tmp) => {
      const repo = path.join(tmp, "repo");
      const outside = path.join(tmp, "outside");
      await mkdir(repo, { recursive: true });
      await mkdir(outside, { recursive: true });

      await writeFile(path.join(repo, "ok.md"), "# OK\nBody", "utf8");
      await writeFile(path.join(outside, "secret.md"), "# Secret\nOutside", "utf8");
      await writeFile(path.join(outside, "secret.txt"), "outside context", "utf8");
      await writeFile(path.join(repo, "task"), "reserved file", "utf8");
      await writeFile(path.join(repo, "bad-utf8.md"), Buffer.from([0xff, 0xfe, 0x00, 0x41]));

      // Missing / non-directory rootDir -> IO_ERROR
      const missingRoot = await loadTaskFile("ok.md", { cwd: tmp, rootDir: "does-not-exist" });
      assert.equal(missingRoot.ok, false);
      assert.equal(missingRoot.code, "IO_ERROR");

      const fileRoot = await loadTaskFile("ok.md", { cwd: repo, rootDir: "ok.md" });
      assert.equal(fileRoot.ok, false);
      assert.equal(fileRoot.code, "IO_ERROR");

      // Task path traversal outside root -> PATH_OUTSIDE_ROOT (precedes extension check)
      const outsideTask = await loadTaskFile("../outside/secret.txt", { cwd: repo });
      assert.equal(outsideTask.ok, false);
      assert.equal(outsideTask.code, "PATH_OUTSIDE_ROOT");

      // Unsupported extension -> UNSUPPORTED_TASK_FORMAT
      await writeFile(path.join(repo, "notes.txt"), "plain", "utf8");
      const badExt = await loadTaskFile("notes.txt", { cwd: repo });
      assert.equal(badExt.ok, false);
      assert.equal(badExt.code, "UNSUPPORTED_TASK_FORMAT");

      // Non-regular task file (directory named dir.md) -> IO_ERROR
      await mkdir(path.join(repo, "dir.md"), { recursive: true });
      const dirTask = await loadTaskFile("dir.md", { cwd: repo });
      assert.equal(dirTask.ok, false);
      assert.equal(dirTask.code, "IO_ERROR");

      // Symlink task target -> SYMLINK_REFUSED
      await symlink(path.join(repo, "ok.md"), path.join(repo, "link.md"));
      const symTask = await loadTaskFile("link.md", { cwd: repo });
      assert.equal(symTask.ok, false);
      assert.equal(symTask.code, "SYMLINK_REFUSED");

      // Symlinked parent directory escaping rootDir -> PATH_OUTSIDE_ROOT
      await symlink(outside, path.join(repo, "escape-dir"));
      const escapeTask = await loadTaskFile("escape-dir/secret.md", { cwd: repo });
      assert.equal(escapeTask.ok, false);
      assert.equal(escapeTask.code, "PATH_OUTSIDE_ROOT");

      // Context path traversal and absolute path -> PATH_OUTSIDE_ROOT
      const travCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        contextPaths: ["../outside/secret.txt"],
      });
      assert.equal(travCtx.ok, false);
      assert.equal(travCtx.code, "PATH_OUTSIDE_ROOT");

      const absCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        contextPaths: [path.join(repo, "notes.txt")],
      });
      assert.equal(absCtx.ok, false);
      assert.equal(absCtx.code, "PATH_OUTSIDE_ROOT");

      // Context symlink target -> SYMLINK_REFUSED; symlinked parent escaping root -> PATH_OUTSIDE_ROOT
      await symlink(path.join(repo, "notes.txt"), path.join(repo, "link-ctx.txt"));
      const symCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        contextPaths: ["link-ctx.txt"],
      });
      assert.equal(symCtx.ok, false);
      assert.equal(symCtx.code, "SYMLINK_REFUSED");

      const escapeCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        contextPaths: ["escape-dir/secret.txt"],
      });
      assert.equal(escapeCtx.ok, false);
      assert.equal(escapeCtx.code, "PATH_OUTSIDE_ROOT");

      // Reserved citation path "task" -> INVALID_VALUE
      const reservedCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        contextPaths: ["task"],
      });
      assert.equal(reservedCtx.ok, false);
      assert.equal(reservedCtx.code, "INVALID_VALUE");

      // stateDir exclusion for non-existing stateDir (precedes FILE_NOT_FOUND)
      const nonExistStateTask = await loadTaskFile(".state/missing.md", {
        cwd: repo,
        stateDir: ".state",
      });
      assert.equal(nonExistStateTask.ok, false);
      assert.equal(nonExistStateTask.code, "STATE_DIR_EXCLUDED");

      const nonExistStateCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        stateDir: ".state",
        contextPaths: [".state/session.json"],
      });
      assert.equal(nonExistStateCtx.ok, false);
      assert.equal(nonExistStateCtx.code, "STATE_DIR_EXCLUDED");

      // stateDir exclusion for existing stateDir (relative to cwd !== process.cwd())
      await mkdir(path.join(repo, ".state"), { recursive: true });
      await writeFile(path.join(repo, ".state", "session.json"), '{"body":"x"}', "utf8");
      const existStateTask = await loadTaskFile("repo/.state/session.json", {
        cwd: tmp,
        rootDir: "repo",
        stateDir: "repo/.state",
      });
      assert.equal(existStateTask.ok, false);
      assert.equal(existStateTask.code, "STATE_DIR_EXCLUDED");

      const existStateCtx = await loadTaskFile("repo/ok.md", {
        cwd: tmp,
        rootDir: "repo",
        stateDir: "repo/.state",
        contextPaths: [".state/session.json"],
      });
      assert.equal(existStateCtx.ok, false);
      assert.equal(existStateCtx.code, "STATE_DIR_EXCLUDED");

      // In-root symlinked directory resolving into existing stateDir -> STATE_DIR_EXCLUDED (exercises stateDirReal)
      await symlink(path.join(repo, ".state"), path.join(repo, "state-alias"));
      const realStateTask = await loadTaskFile("state-alias/session.json", {
        cwd: repo,
        stateDir: ".state",
      });
      assert.equal(realStateTask.ok, false);
      assert.equal(realStateTask.code, "STATE_DIR_EXCLUDED");

      const realStateCtx = await loadTaskFile("ok.md", {
        cwd: repo,
        stateDir: ".state",
        contextPaths: ["state-alias/session.json"],
      });
      assert.equal(realStateCtx.ok, false);
      assert.equal(realStateCtx.code, "STATE_DIR_EXCLUDED");

      // Invalid UTF-8 -> INVALID_VALUE
      const badUtf8 = await loadTaskFile("bad-utf8.md", { cwd: repo });
      assert.equal(badUtf8.ok, false);
      assert.equal(badUtf8.code, "INVALID_VALUE");
    });
  });

  it("enforces size/count caps, option validation, null-as-absent, and error codes", async () => {
    await withTempDir(async (tmp) => {
      await writeFile(path.join(tmp, "t.md"), "# Title\n1234567890", "utf8");
      await writeFile(path.join(tmp, "c1.txt"), "123456", "utf8");
      await writeFile(path.join(tmp, "c2.txt"), "abcdef", "utf8");

      // null options and null option fields are treated as absent
      const taskAbsPath = path.join(tmp, "t.md");
      const relFromCwd = path.relative(process.cwd(), taskAbsPath);
      const isInsideProcessCwd =
        relFromCwd !== "" &&
        relFromCwd !== ".." &&
        !relFromCwd.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relFromCwd);
      const nullOpts = await loadTaskFile(taskAbsPath, null);
      if (isInsideProcessCwd) {
        assert.equal(nullOpts.ok, true);
      } else {
        assert.equal(nullOpts.ok, false);
        assert.equal(nullOpts.code, "PATH_OUTSIDE_ROOT");
      }

      const nullFields = await loadTaskFile("t.md", {
        cwd: tmp,
        rootDir: null,
        stateDir: null,
        contextPaths: null,
        maxTaskBytes: null,
        maxContextFileBytes: null,
        maxTotalContextBytes: null,
        maxContextFiles: null,
      });
      assert.equal(nullFields.ok, true);

      // maxTaskBytes cap
      const bigTask = await loadTaskFile("t.md", { cwd: tmp, maxTaskBytes: 5 });
      assert.equal(bigTask.ok, false);
      assert.equal(bigTask.code, "FILE_TOO_LARGE");

      // maxContextFileBytes cap
      const bigCtx = await loadTaskFile("t.md", {
        cwd: tmp,
        contextPaths: ["c1.txt"],
        maxContextFileBytes: 4,
      });
      assert.equal(bigCtx.ok, false);
      assert.equal(bigCtx.code, "FILE_TOO_LARGE");

      // maxTotalContextBytes cap
      const bigTotal = await loadTaskFile("t.md", {
        cwd: tmp,
        contextPaths: ["c1.txt", "c2.txt"],
        maxTotalContextBytes: 10,
      });
      assert.equal(bigTotal.ok, false);
      assert.equal(bigTotal.code, "CONTEXT_TOO_LARGE");

      // maxContextFiles === 0 allows zero context files and refuses 1 (even if file does not exist -> pre-I/O cap)
      const zeroOk = await loadTaskFile("t.md", { cwd: tmp, maxContextFiles: 0 });
      assert.equal(zeroOk.ok, true);

      const preIoCap = await loadTaskFile("t.md", {
        cwd: tmp,
        maxContextFiles: 0,
        contextPaths: ["does-not-exist.txt"],
      });
      assert.equal(preIoCap.ok, false);
      assert.equal(preIoCap.code, "TOO_MANY_CONTEXT_FILES");

      // Missing file -> FILE_NOT_FOUND
      const missing = await loadTaskFile("missing.md", { cwd: tmp });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, "FILE_NOT_FOUND");

      // Invalid JSON -> INVALID_JSON
      await writeFile(path.join(tmp, "bad.json"), "{not json", "utf8");
      const badJson = await loadTaskFile("bad.json", { cwd: tmp });
      assert.equal(badJson.ok, false);
      assert.equal(badJson.code, "INVALID_JSON");

      // Invalid option keys (including non-enumerable), symbol keys, types, and bounds
      const sym = Symbol("extra");
      const nonEnumOpts = { cwd: tmp };
      Object.defineProperty(nonEnumOpts, "hidden", { value: 1, enumerable: false });
      assert.equal((await loadTaskFile("t.md", nonEnumOpts)).code, "UNKNOWN_PROPERTY");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, bogus: 1 })).code, "UNKNOWN_PROPERTY");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, [sym]: 1 })).code, "UNKNOWN_PROPERTY");
      assert.equal((await loadTaskFile("t.md", "not-obj")).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile(123, { cwd: tmp })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("   ", { cwd: tmp })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxTaskBytes: 0 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxTaskBytes: 67108865 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxTaskBytes: 1.5 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxTaskBytes: "10" })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxContextFileBytes: 67108865 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxTotalContextBytes: 67108865 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxContextFiles: -1 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxContextFiles: 1025 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, maxContextFiles: 1.5 })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: 123 })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("t.md", { cwd: "   " })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, rootDir: 123 })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, rootDir: "   " })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, stateDir: 123 })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, stateDir: "   " })).code, "INVALID_VALUE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, contextPaths: "c1.txt" })).code, "INVALID_TYPE");
      assert.equal((await loadTaskFile("t.md", { cwd: tmp, contextPaths: [""] })).code, "INVALID_VALUE");
    });
  });

  it("loads and validates policy and answers files with symlink, size, and schema checks", async () => {
    await withTempDir(async (tmp) => {
      const cmdPolicyPath = path.join(tmp, "policy-cmd.json");
      const httpPolicyPath = path.join(tmp, "policy-http.json");
      const answersPath = path.join(tmp, "answers.json");

      await writeFile(
        cmdPolicyPath,
        JSON.stringify({
          version: 1,
          rules: ["Rule A"],
          runner: { type: "command", executable: "node", args: ["stub.mjs"] },
        }),
        "utf8",
      );
      await writeFile(
        httpPolicyPath,
        JSON.stringify({
          version: 1,
          rules: [],
          runner: {
            type: "http",
            endpoint: "https://api.example.com",
            model: "gpt-test",
            apiKeyEnv: "API_KEY",
          },
        }),
        "utf8",
      );
      await writeFile(
        answersPath,
        JSON.stringify([
          {
            findingId: "F1",
            disposition: "accepted",
            explanation: "Updated the spec",
            citation: { path: "task", quote: "Updated" },
          },
        ]),
        "utf8",
      );

      // Both command and http policies load cleanly without constructing any runner (including null options)
      const cmdRes = await loadPolicyFile("policy-cmd.json", { cwd: tmp });
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.value.runner.type, "command");

      const cmdNullOpts = await loadPolicyFile(cmdPolicyPath, null);
      assert.equal(cmdNullOpts.ok, true);
      assert.equal(cmdNullOpts.value.runner.type, "command");

      const httpRes = await loadPolicyFile("policy-http.json", { cwd: tmp });
      assert.equal(httpRes.ok, true);
      assert.equal(httpRes.value.runner.type, "http");

      // Answers load and validate (including null options)
      const ansRes = await loadAnswersFile("answers.json", { cwd: tmp });
      assert.equal(ansRes.ok, true);
      assert.equal(ansRes.value.length, 1);
      assert.equal(ansRes.value[0].findingId, "F1");

      const ansNullOpts = await loadAnswersFile(answersPath, null);
      assert.equal(ansNullOpts.ok, true);
      assert.equal(ansNullOpts.value.length, 1);

      // Symlinks refused in both loadPolicyFile and loadAnswersFile
      await symlink(cmdPolicyPath, path.join(tmp, "policy-link.json"));
      await symlink(answersPath, path.join(tmp, "answers-link.json"));
      assert.equal((await loadPolicyFile("policy-link.json", { cwd: tmp })).code, "SYMLINK_REFUSED");
      assert.equal((await loadAnswersFile("answers-link.json", { cwd: tmp })).code, "SYMLINK_REFUSED");

      // Size caps
      assert.equal(
        (await loadPolicyFile("policy-cmd.json", { cwd: tmp, maxBytes: 10 })).code,
        "FILE_TOO_LARGE",
      );
      assert.equal(
        (await loadAnswersFile("answers.json", { cwd: tmp, maxBytes: 10 })).code,
        "FILE_TOO_LARGE",
      );

      // Missing files & invalid JSON & non-array answers & invalid answer item
      assert.equal((await loadPolicyFile("missing.json", { cwd: tmp })).code, "FILE_NOT_FOUND");
      assert.equal((await loadAnswersFile("missing.json", { cwd: tmp })).code, "FILE_NOT_FOUND");

      await writeFile(path.join(tmp, "bad.json"), "{oops", "utf8");
      assert.equal((await loadPolicyFile("bad.json", { cwd: tmp })).code, "INVALID_JSON");
      assert.equal((await loadAnswersFile("bad.json", { cwd: tmp })).code, "INVALID_JSON");

      await writeFile(path.join(tmp, "obj.json"), JSON.stringify({ not: "array" }), "utf8");
      assert.equal((await loadAnswersFile("obj.json", { cwd: tmp })).code, "INVALID_TYPE");

      await writeFile(path.join(tmp, "bad-ans.json"), JSON.stringify([{ findingId: "" }]), "utf8");
      const badAns = await loadAnswersFile("bad-ans.json", { cwd: tmp });
      assert.equal(badAns.ok, false);

      // Option validation on loadPolicyFile & loadAnswersFile
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: tmp, extra: 1 })).code, "UNKNOWN_PROPERTY");
      assert.equal((await loadAnswersFile("answers.json", { cwd: tmp, extra: 1 })).code, "UNKNOWN_PROPERTY");
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: tmp, maxBytes: 0 })).code, "INVALID_VALUE");
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: tmp, maxBytes: 67108865 })).code, "INVALID_VALUE");
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: tmp, maxBytes: 1.5 })).code, "INVALID_VALUE");
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: 123 })).code, "INVALID_TYPE");
      assert.equal((await loadPolicyFile("policy-cmd.json", { cwd: "   " })).code, "INVALID_VALUE");
      assert.equal((await loadAnswersFile("answers.json", { cwd: tmp, maxBytes: 0 })).code, "INVALID_VALUE");
      assert.equal((await loadAnswersFile("answers.json", { cwd: tmp, maxBytes: 67108865 })).code, "INVALID_VALUE");
      assert.equal((await loadAnswersFile("answers.json", { cwd: tmp, maxBytes: 1.5 })).code, "INVALID_VALUE");
      assert.equal((await loadAnswersFile("answers.json", { cwd: 123 })).code, "INVALID_TYPE");
      assert.equal((await loadAnswersFile("answers.json", { cwd: "   " })).code, "INVALID_VALUE");
    });
  });
});
