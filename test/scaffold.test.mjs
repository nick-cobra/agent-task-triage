import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PACKAGE_VERSION } from "../src/index.mjs";

const rootDir = new URL("../", import.meta.url);
const binPath = fileURLToPath(new URL("../bin/agent-task-triage.mjs", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("package scaffold", () => {
  it("declares zero-dependency MIT Node 22 ESM metadata matching PACKAGE_VERSION", () => {
    assert.equal(pkg.name, "agent-task-triage");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.engines?.node, ">=22.0.0");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(PACKAGE_VERSION, pkg.version);
    assert.equal(PACKAGE_VERSION, "0.1.0-preview.1");
  });

  it("supports --version and --help and exits 1 on unknown or missing arguments", () => {
    const versionRun = spawnSync(process.execPath, [binPath, "--version"], {
      cwd: fileURLToPath(rootDir),
      encoding: "utf8",
    });
    assert.equal(versionRun.status, 0);
    assert.equal(versionRun.stdout, "0.1.0-preview.1\n");
    assert.equal(versionRun.stderr, "");

    const helpRun = spawnSync(process.execPath, [binPath, "--help"], {
      cwd: fileURLToPath(rootDir),
      encoding: "utf8",
    });
    assert.equal(helpRun.status, 0);
    assert.match(helpRun.stdout, /Usage: agent-task-triage/);
    assert.equal(helpRun.stderr, "");

    const unknownRun = spawnSync(process.execPath, [binPath, "--unknown-flag"], {
      cwd: fileURLToPath(rootDir),
      encoding: "utf8",
    });
    assert.equal(unknownRun.status, 1);
    assert.match(unknownRun.stderr, /unknown arguments/);

    const emptyRun = spawnSync(process.execPath, [binPath], {
      cwd: fileURLToPath(rootDir),
      encoding: "utf8",
    });
    assert.equal(emptyRun.status, 1);
    assert.match(emptyRun.stderr, /missing command or option/);
  });

  it("flushes stdout and stderr cleanly over pipes without calling process.exit", async () => {
    const cliSource = readFileSync(new URL("../bin/agent-task-triage.mjs", import.meta.url), "utf8");
    assert.equal(cliSource.includes("process.exit("), false, "CLI must set process.exitCode, not call process.exit()");

    const runPiped = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [binPath, ...args], {
          cwd: fileURLToPath(rootDir),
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
        child.on("close", (code) => {
          resolve({ code, stdout, stderr });
        });
      });

    const versionRes = await runPiped(["--version"]);
    assert.equal(versionRes.code, 0);
    assert.equal(versionRes.stdout, "0.1.0-preview.1\n");
    assert.equal(versionRes.stderr, "");

    const helpRes = await runPiped(["--help"]);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /Usage: agent-task-triage/);
    assert.equal(helpRes.stderr, "");

    const errRes = await runPiped(["--bad-flag"]);
    assert.equal(errRes.code, 1);
    assert.match(errRes.stderr, /unknown arguments: --bad-flag/);
  });

  it("records all 7 Cobra concepts and their dispositions in docs/source-inventory.md", () => {
    const doc = readFileSync(new URL("../docs/source-inventory.md", import.meta.url), "utf8");
    const independent = ["triage-dialogue", "triage-rounds", "triage-input-transport"];
    const excluded = ["triage-engines", "triage-selection", "triage-publication", "triage-set"];
    for (const concept of independent) {
      assert.match(doc, new RegExp(`\\|\\s*\`${concept}\`\\s*\\|\\s*\\*\\*Implemented independently \\(provider-neutral\\)\\*\\*`));
    }
    for (const concept of excluded) {
      assert.match(doc, new RegExp(`\\|\\s*\`${concept}\`\\s*\\|\\s*\\*\\*Excluded \\(Cobra/GitHub-specific\\)\\*\\*`));
    }
  });
});
