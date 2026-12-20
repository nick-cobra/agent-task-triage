import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
    assert.equal(PACKAGE_VERSION, "0.0.0");
  });

  it("supports --version and --help and exits 1 on unknown or missing arguments", () => {
    const versionRun = spawnSync(process.execPath, [binPath, "--version"], {
      cwd: fileURLToPath(rootDir),
      encoding: "utf8",
    });
    assert.equal(versionRun.status, 0);
    assert.equal(versionRun.stdout, "0.0.0\n");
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
