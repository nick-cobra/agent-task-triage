#!/usr/bin/env node
import { runCli } from "../src/index.mjs";

const result = await runCli(process.argv.slice(2));
process.exitCode = result.exitCode;
