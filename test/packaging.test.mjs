import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "att-pack-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function runAsync(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function extractShellCliLines(markdown) {
  const lines = markdown.split(/\r?\n/);
  const extracted = [];
  let inShellFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inShellFence) {
      if (/^```(?:sh|bash)\s*$/.test(line)) {
        inShellFence = true;
      }
      continue;
    }
    if (/^```\s*$/.test(line)) {
      inShellFence = false;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("agent-task-triage ")) {
      extracted.push(trimmed);
    }
  }
  return extracted;
}

function isAllowedTarballPath(relPath) {
  if (
    relPath === "package.json" ||
    relPath === "LICENSE" ||
    relPath === "README.md" ||
    relPath === "CHANGELOG.md" ||
    relPath === "SKILL.md" ||
    relPath === "examples/http-command-wrapper.mjs"
  ) {
    return true;
  }
  if (relPath.startsWith("bin/") || relPath.startsWith("src/")) {
    return !relPath.split("/").some((seg) => seg.startsWith("."));
  }
  return false;
}

describe("preview packaging, offline install, example projects, and docs/SKILL.md verification", () => {
  it("packs cleanly, installs offline in isolation, runs Example Projects A and B, and validates SKILL.md and README.md CLI lines", async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
    assert.equal(pkg.version, "0.1.0-preview.1");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);

    const skillMd = await readFile(path.join(repoRoot, "SKILL.md"), "utf8");
    const readmeMd = await readFile(path.join(repoRoot, "README.md"), "utf8");
    const changelogMd = await readFile(path.join(repoRoot, "CHANGELOG.md"), "utf8");

    // Zero Cobra references anywhere in SKILL.md (including CobraHQ, nick-cobra)
    assert.equal(/cobra/i.test(skillMd), false, "SKILL.md must contain zero Cobra references");
    assert.match(readmeMd, /## Known v0\.1 limitations/);
    assert.match(readmeMd, /## Second-user trial checklist/);
    assert.match(changelogMd, /## \[0\.1\.0-preview\.1\]/);

    await withTempDir(async (tmp) => {
      const packDir = path.join(tmp, "pack");
      const installDir = path.join(tmp, "install");
      const shimDir = path.join(tmp, "shims");
      const markerDir = path.join(tmp, "markers");
      const npmCacheDir = path.join(tmp, "npm-cache");
      const npmUserConfig = path.join(tmp, "npmrc");

      await mkdir(packDir, { recursive: true });
      await mkdir(installDir, { recursive: true });
      await mkdir(shimDir, { recursive: true });
      await mkdir(markerDir, { recursive: true });
      await mkdir(npmCacheDir, { recursive: true });
      await writeFile(npmUserConfig, "", "utf8");

      // Create PATH shims for gh, codex, and claude that record a marker file and exit 1
      for (const tool of ["gh", "codex", "claude"]) {
        const shimPath = path.join(shimDir, tool);
        const markerPath = path.join(markerDir, `${tool}.invoked`);
        const script = [
          "#!/bin/sh",
          `echo invoked > "${markerPath}"`,
          "exit 1",
          "",
        ].join("\n");
        await writeFile(shimPath, script, "utf8");
        await chmod(shimPath, 0o755);
      }

      const restrictedPath = [
        shimDir,
        path.dirname(process.execPath),
        "/usr/bin",
        "/bin",
      ].join(path.delimiter);

      const isolatedEnv = {
        PATH: restrictedPath,
        HOME: tmp,
        npm_config_cache: npmCacheDir,
        npm_config_userconfig: npmUserConfig,
      };

      // 1. Pack preview tarball and verify strict file allowlist
      const packRes = await runAsync(
        npmBin,
        ["pack", "--json", "--pack-destination", packDir],
        { cwd: repoRoot, env: isolatedEnv },
      );
      assert.equal(packRes.code, 0, `npm pack failed: ${packRes.stderr}`);
      const packInfo = JSON.parse(packRes.stdout);
      assert.equal(Array.isArray(packInfo), true);
      assert.equal(packInfo.length, 1);

      const tarballName = packInfo[0].filename;
      assert.equal(tarballName, "agent-task-triage-0.1.0-preview.1.tgz");
      const packedPaths = packInfo[0].files.map((f) => f.path);
      assert.equal(packedPaths.includes("SKILL.md"), true);
      assert.equal(packedPaths.includes("examples/http-command-wrapper.mjs"), true);
      assert.equal(packedPaths.includes("bin/agent-task-triage.mjs"), true);
      for (const rel of packedPaths) {
        assert.equal(
          isAllowedTarballPath(rel),
          true,
          `unexpected file in packed tarball: ${rel}`,
        );
      }

      // 2. Offline install into isolated non-Git temp directory with minimal package.json
      await writeFile(
        path.join(installDir, "package.json"),
        JSON.stringify({ name: "isolated-smoke", private: true }),
        "utf8",
      );
      const tarballPath = path.join(packDir, tarballName);
      const installRes = await runAsync(
        npmBin,
        ["install", "--offline", "--ignore-scripts", tarballPath],
        { cwd: installDir, env: isolatedEnv },
      );
      assert.equal(installRes.code, 0, `offline npm install failed: ${installRes.stderr}`);

      const installedBin = path.join(installDir, "node_modules", ".bin", "agent-task-triage");
      const installedWrapper = path.join(
        installDir,
        "node_modules",
        "agent-task-triage",
        "examples",
        "http-command-wrapper.mjs",
      );

      // Verify installed binary --version
      const verRes = await runAsync(installedBin, ["--version"], {
        cwd: installDir,
        env: isolatedEnv,
      });
      assert.equal(verRes.code, 0);
      assert.equal(verRes.stdout, "0.1.0-preview.1\n");

      // 3. Example Project A (stub external-command runner): start (exit 2) -> respond (exit 0 ready) -> status/inspect -> restart
      const projA = path.join(tmp, "project-a");
      await mkdir(projA, { recursive: true });
      const stubCmd = [
        'let raw = "";',
        'process.stdin.on("data", (c) => (raw += c));',
        'process.stdin.on("end", () => {',
        "  const req = JSON.parse(raw);",
        "  if (req.round === 1 && !req.task.body.includes(\"Timeout is 30 seconds.\")) {",
        '    process.stdout.write(JSON.stringify({ version: 1, summary: "Missing timeout", findings: [{ id: "F1", severity: "blocking", quote: "Initial spec", evidence: "No timeout", consequence: "May hang" }], resolutions: [] }));',
        "  } else if (req.round === 2) {",
        '    process.stdout.write(JSON.stringify({ version: 1, summary: "Ready", findings: [], resolutions: [{ findingId: "F1", status: "resolved", note: "Timeout added" }] }));',
        "  } else {",
        '    process.stdout.write(JSON.stringify({ version: 1, summary: "Restarted ready", findings: [], resolutions: [] }));',
        "  }",
        "});",
      ].join("\n");
      await writeFile(path.join(projA, "stub.mjs"), stubCmd, "utf8");
      await writeFile(
        path.join(projA, "policy.json"),
        JSON.stringify({
          version: 1,
          rules: ["Tasks must define timeouts."],
          runner: { type: "command", executable: process.execPath, args: ["stub.mjs"] },
        }),
        "utf8",
      );
      await writeFile(path.join(projA, "task.md"), "# Project A\nInitial spec.\n", "utf8");

      const aStart = await runAsync(
        installedBin,
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "proj-a", "--json"],
        { cwd: projA, env: isolatedEnv },
      );
      assert.equal(aStart.code, 2, aStart.stderr);
      assert.equal(JSON.parse(aStart.stdout).verdict, "in-progress");

      await writeFile(
        path.join(projA, "task.md"),
        "# Project A\nInitial spec.\nTimeout is 30 seconds.\n",
        "utf8",
      );
      await writeFile(
        path.join(projA, "answers.json"),
        JSON.stringify([
          {
            findingId: "F1",
            disposition: "accepted",
            explanation: "Added 30s timeout.",
            citation: { path: "task", quote: "Timeout is 30 seconds." },
          },
        ]),
        "utf8",
      );
      const aRespond = await runAsync(
        installedBin,
        [
          "respond",
          "--session",
          "proj-a",
          "--answers",
          "answers.json",
          "--policy",
          "policy.json",
          "--task",
          "task.md",
          "--json",
        ],
        { cwd: projA, env: isolatedEnv },
      );
      assert.equal(aRespond.code, 0, aRespond.stderr);
      assert.equal(JSON.parse(aRespond.stdout).verdict, "ready");

      const aStatus = await runAsync(
        installedBin,
        ["status", "--session", "proj-a", "--json"],
        { cwd: projA, env: isolatedEnv },
      );
      assert.equal(aStatus.code, 0);
      assert.equal(JSON.parse(aStatus.stdout).verdict, "ready");

      const aInspect = await runAsync(
        installedBin,
        ["inspect", "--session", "proj-a", "--json"],
        { cwd: projA, env: isolatedEnv },
      );
      assert.equal(aInspect.code, 0);
      assert.equal(JSON.parse(aInspect.stdout).verdict, "ready");

      const aRestart = await runAsync(
        installedBin,
        ["restart", "--session", "proj-a", "--task", "task.md", "--policy", "policy.json", "--json"],
        { cwd: projA, env: isolatedEnv },
      );
      assert.equal(aRestart.code, 0, aRestart.stderr);
      const aRestartJson = JSON.parse(aRestart.stdout);
      assert.equal(aRestartJson.verdict, "ready");
      assert.equal(aRestartJson.priorAssessments.length, 1);
      assert.equal(aRestartJson.priorAssessments[0].verdict, "ready");

      // 4. Example Project B (local loopback OpenAI-compatible HTTP fixture): needs-input (exit 3) + packaged wrapper check
      const loopbackRequests = [];
      await withLoopbackServer(
        (req, res) => {
          loopbackRequests.push({
            method: req.method,
            url: req.url,
            authorization: req.headers.authorization,
          });
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        version: 1,
                        summary: "Human decision needed",
                        findings: [
                          {
                            id: "F1",
                            severity: "blocking",
                            quote: "Billing tier TBD",
                            evidence: "Pricing decision required",
                            consequence: "Cannot implement billing without decision",
                            needsHumanDecision: true,
                          },
                        ],
                        resolutions: [],
                      }),
                    },
                  },
                ],
              }),
            );
          });
        },
        async (baseUrl) => {
          const projB = path.join(tmp, "project-b");
          await mkdir(projB, { recursive: true });
          const fixtureEnv = { ...isolatedEnv, FIXTURE_API_KEY: "fixture-dummy-key-123" };

          await writeFile(path.join(projB, "task.md"), "# Project B\nBilling tier TBD.\n", "utf8");
          await writeFile(
            path.join(projB, "policy-http.json"),
            JSON.stringify({
              version: 1,
              rules: ["All billing decisions must be resolved."],
              runner: {
                type: "http",
                endpoint: baseUrl,
                model: "fixture-model",
                apiKeyEnv: "FIXTURE_API_KEY",
              },
            }),
            "utf8",
          );

          const bStart = await runAsync(
            installedBin,
            ["start", "--task", "task.md", "--policy", "policy-http.json", "--session", "proj-b", "--json"],
            { cwd: projB, env: fixtureEnv },
          );
          assert.equal(bStart.code, 3, bStart.stderr);
          assert.equal(JSON.parse(bStart.stdout).verdict, "needs-input");

          const bStatus = await runAsync(
            installedBin,
            ["status", "--session", "proj-b", "--json"],
            { cwd: projB, env: fixtureEnv },
          );
          assert.equal(bStatus.code, 0);
          assert.equal(JSON.parse(bStatus.stdout).verdict, "needs-input");

          const bInspect = await runAsync(
            installedBin,
            ["inspect", "--session", "proj-b", "--json"],
            { cwd: projB, env: fixtureEnv },
          );
          assert.equal(bInspect.code, 0);
          assert.equal(JSON.parse(bInspect.stdout).verdict, "needs-input");

          // Packaged examples/http-command-wrapper.mjs via command policy against loopback fixture
          await writeFile(
            path.join(projB, "policy-wrapper.json"),
            JSON.stringify({
              version: 1,
              rules: ["All billing decisions must be resolved."],
              runner: {
                type: "command",
                executable: process.execPath,
                args: [
                  installedWrapper,
                  "--endpoint",
                  baseUrl,
                  "--model",
                  "fixture-model",
                  "--api-key-env",
                  "FIXTURE_API_KEY",
                ],
                secretEnvNames: ["FIXTURE_API_KEY"],
              },
            }),
            "utf8",
          );

          const countBeforeWrap = loopbackRequests.length;
          const bWrap = await runAsync(
            installedBin,
            ["start", "--task", "task.md", "--policy", "policy-wrapper.json", "--session", "proj-b-wrap", "--json"],
            { cwd: projB, env: fixtureEnv },
          );
          assert.equal(bWrap.code, 3, bWrap.stderr);
          assert.equal(JSON.parse(bWrap.stdout).verdict, "needs-input");
          assert.equal(loopbackRequests.length, countBeforeWrap + 1);
          assert.equal(
            loopbackRequests[loopbackRequests.length - 1].authorization,
            "Bearer fixture-dummy-key-123",
          );

          // Verify README.md policy & answers JSON blocks (bare "node", cwd-relative wrapper path, timeoutSeconds) and programmatic runCli from installed package
          const jsonBlocks = Array.from(readmeMd.matchAll(/```json\r?\n([\s\S]*?)```/g)).map((m) =>
            JSON.parse(m[1]),
          );
          const readmeHttpPolicy = jsonBlocks.find((b) => !Array.isArray(b) && b.runner?.type === "http");
          const readmeCmdPolicy = jsonBlocks.find((b) => !Array.isArray(b) && b.runner?.type === "command");
          const readmeAnswers = jsonBlocks.find((b) => Array.isArray(b));
          assert.ok(readmeHttpPolicy, "README.md must include an http policy JSON block");
          assert.ok(readmeCmdPolicy, "README.md must include a command policy JSON block");
          assert.ok(readmeAnswers, "README.md must include an answers.json array block");

          const installedPkg = await import(
            new URL(`file://${path.join(installDir, "node_modules", "agent-task-triage", "src", "index.mjs")}`).href
          );
          await writeFile(path.join(installDir, "readme-answers.json"), JSON.stringify(readmeAnswers), "utf8");
          const readmeAnsRes = await installedPkg.loadAnswersFile("readme-answers.json", { cwd: installDir });
          assert.equal(readmeAnsRes.ok, true, readmeAnsRes.message);

          readmeHttpPolicy.runner.endpoint = baseUrl;
          readmeCmdPolicy.runner.args = readmeCmdPolicy.runner.args.map((a) =>
            a === "https://api.example.com" ? baseUrl : a,
          );
          await writeFile(path.join(installDir, "task.md"), "# README Smoke\nBilling tier TBD.\n", "utf8");
          await writeFile(path.join(installDir, "policy-readme-http.json"), JSON.stringify(readmeHttpPolicy), "utf8");
          await writeFile(path.join(installDir, "policy-readme-cmd.json"), JSON.stringify(readmeCmdPolicy), "utf8");

          const readmeEnv = { ...isolatedEnv, TRIAGE_API_KEY: "fixture-dummy-key-123" };

          // Run BOTH README policy blocks through the installed CLI binary
          for (const [policyFile, sessId] of [
            ["policy-readme-http.json", "readme-cli-http"],
            ["policy-readme-cmd.json", "readme-cli-cmd"],
          ]) {
            const cliRun = await runAsync(
              installedBin,
              ["start", "--task", "task.md", "--policy", policyFile, "--session", sessId, "--json"],
              { cwd: installDir, env: readmeEnv },
            );
            assert.equal(cliRun.code, 3, `${policyFile} CLI failed: ${cliRun.stderr}`);
            assert.equal(JSON.parse(cliRun.stdout).verdict, "needs-input");
          }

          // Run BOTH README policy blocks through installedPkg.runCli
          for (const [policyFile, sessId] of [
            ["policy-readme-http.json", "readme-api-http"],
            ["policy-readme-cmd.json", "readme-api-cmd"],
          ]) {
            let cliOut = "";
            let cliErr = "";
            const progRes = await installedPkg.runCli(
              ["start", "--task", "task.md", "--policy", policyFile, "--session", sessId, "--json"],
              {
                cwd: installDir,
                env: readmeEnv,
                stdout: { write: (s) => ((cliOut += s), true) },
                stderr: { write: (s) => ((cliErr += s), true) },
              },
            );
            assert.equal(progRes.exitCode, 3, `${policyFile} runCli failed: ${cliErr}`);
            assert.equal(progRes.verdict, "needs-input");
            assert.equal(JSON.parse(cliOut).verdict, "needs-input");
          }

          // Verify README.md programmatic JS snippet verbatim (bare 'agent-task-triage' import + result.exitCode/result.verdict)
          const jsMatch = readmeMd.match(/```js\r?\n([\s\S]*?)```/);
          assert.ok(jsMatch, "README.md must include a js runCli example block");
          await writeFile(path.join(installDir, "policy.json"), JSON.stringify(readmeHttpPolicy), "utf8");
          await writeFile(path.join(installDir, "run-readme-snippet.mjs"), jsMatch[1], "utf8");
          const snippetRun = await runAsync(process.execPath, ["run-readme-snippet.mjs"], {
            cwd: installDir,
            env: readmeEnv,
          });
          assert.equal(snippetRun.code, 0, snippetRun.stderr);
          assert.match(snippetRun.stdout, /\b3 needs-input\b/);
        },
      );

      // 5. Verify every `agent-task-triage ...` line in fenced sh/bash blocks of SKILL.md and README.md
      const emptyDir = path.join(tmp, "empty-check");
      await mkdir(emptyDir, { recursive: true });

      for (const [docName, docText] of [
        ["SKILL.md", skillMd],
        ["README.md", readmeMd],
      ]) {
        const cliLines = extractShellCliLines(docText);
        assert.equal(cliLines.length > 0, true, `${docName} must contain at least one CLI example`);
        const seenSubcommands = new Set(cliLines.map((l) => l.split(/\s+/)[1]));
        for (const reqSub of ["start", "respond", "status", "inspect", "restart"]) {
          assert.equal(
            seenSubcommands.has(reqSub),
            true,
            `${docName} must include at least one '${reqSub}' invocation`,
          );
        }
        for (const line of cliLines) {
          const tokens = line.split(/\s+/).slice(1);
          const isMeta = tokens.length === 1 && (tokens[0] === "--version" || tokens[0] === "--help");
          const execArgs =
            isMeta || tokens.includes("--json") ? tokens : [...tokens, "--json"];
          const res = await runAsync(installedBin, execArgs, {
            cwd: emptyDir,
            env: isolatedEnv,
          });
          if (isMeta) {
            assert.equal(res.code, 0, `${docName} line "${line}" failed: ${res.stderr}`);
          } else {
            assert.equal(res.code, 1, `${docName} line "${line}" expected exit 1 in empty dir`);
            let parsedErr;
            try {
              parsedErr = JSON.parse(res.stderr);
            } catch {
              assert.fail(`${docName} line "${line}" emitted non-JSON stderr: ${res.stderr}`);
            }
            assert.equal(parsedErr.ok, false);
            assert.notEqual(
              parsedErr.error?.code,
              "INVALID_ARGS",
              `${docName} line "${line}" failed CLI argument parsing: ${res.stderr}`,
            );
          }
        }
      }

      // 6. Assert none of the gh/codex/claude PATH shims were ever invoked
      for (const tool of ["gh", "codex", "claude"]) {
        const markerPath = path.join(markerDir, `${tool}.invoked`);
        await assert.rejects(() => stat(markerPath), { code: "ENOENT" });
      }
    });
  });
});
