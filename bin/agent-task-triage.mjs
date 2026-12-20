#!/usr/bin/env node
import { PACKAGE_VERSION } from "../src/index.mjs";

const USAGE = [
  "Usage: agent-task-triage [--version | --help]",
  "",
  "Options:",
  "  --version  Print the package version and exit.",
  "  --help     Print this usage message and exit.",
].join("\n");

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === "--version") {
  process.stdout.write(`${PACKAGE_VERSION}\n`);
  process.exitCode = 0;
} else if (args.length === 1 && args[0] === "--help") {
  process.stdout.write(`${USAGE}\n`);
  process.exitCode = 0;
} else {
  const detail =
    args.length === 0 ? "missing command or option" : `unknown arguments: ${args.join(" ")}`;
  process.stderr.write(`agent-task-triage: ${detail}\n${USAGE}\n`);
  process.exitCode = 1;
}
