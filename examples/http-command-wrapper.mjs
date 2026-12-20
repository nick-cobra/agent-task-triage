#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  createHttpRunner,
  redactSecrets,
} from "../src/index.mjs";

async function readBoundedStdin(maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      return { ok: false, message: `stdin exceeded maximum size of ${maxBytes} bytes` };
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      strict: true,
      allowPositionals: false,
      tokens: true,
      options: {
        endpoint: { type: "string" },
        model: { type: "string" },
        "api-key-env": { type: "string" },
        "timeout-seconds": { type: "string" },
      },
    });
  } catch {
    process.stderr.write("http-command-wrapper: invalid command-line arguments\n");
    process.exitCode = 1;
    return;
  }

  const seenOptions = new Set();
  for (const token of parsed.tokens) {
    if (token.kind === "option") {
      if (seenOptions.has(token.name)) {
        process.stderr.write(`http-command-wrapper: duplicate option --${token.name}\n`);
        process.exitCode = 1;
        return;
      }
      seenOptions.add(token.name);
    }
  }

  const endpoint = parsed.values.endpoint;
  const model = parsed.values.model;
  const apiKeyEnv = parsed.values["api-key-env"];
  const timeoutRaw = parsed.values["timeout-seconds"];

  if (!endpoint || !model || !apiKeyEnv) {
    process.stderr.write(
      "http-command-wrapper: required options --endpoint, --model, and --api-key-env\n",
    );
    process.exitCode = 1;
    return;
  }

  const config = {
    type: "http",
    endpoint,
    model,
    apiKeyEnv,
  };

  if (timeoutRaw !== undefined) {
    if (!/^[0-9]+$/.test(timeoutRaw)) {
      process.stderr.write(
        "http-command-wrapper: --timeout-seconds must be a positive integer\n",
      );
      process.exitCode = 1;
      return;
    }
    config.timeoutSeconds = Number.parseInt(timeoutRaw, 10);
  }

  const rawApiKey = typeof process.env[apiKeyEnv] === "string" ? process.env[apiKeyEnv] : "";
  const trimmedApiKey = rawApiKey.trim();
  const secretValues = [];
  if (rawApiKey.length > 0) secretValues.push(rawApiKey);
  if (trimmedApiKey.length > 0 && trimmedApiKey !== rawApiKey) secretValues.push(trimmedApiKey);
  const redact = (msg) => redactSecrets(msg, secretValues);

  const runnerRes = createHttpRunner(config);
  if (!runnerRes.ok) {
    process.stderr.write(`http-command-wrapper: ${redact(runnerRes.message)}\n`);
    process.exitCode = 1;
    return;
  }

  const stdinRes = await readBoundedStdin(DEFAULT_MAX_OUTPUT_BYTES);
  if (!stdinRes.ok) {
    process.stderr.write(`http-command-wrapper: ${redact(stdinRes.message)}\n`);
    process.exitCode = 1;
    return;
  }

  let request;
  try {
    request = JSON.parse(stdinRes.text);
  } catch {
    process.stderr.write("http-command-wrapper: stdin was not valid JSON\n");
    process.exitCode = 1;
    return;
  }

  const runRes = await runnerRes.value.run(request);
  if (!runRes.ok) {
    process.stderr.write(`http-command-wrapper: ${runRes.code}: ${redact(runRes.message)}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`${JSON.stringify(runRes.value)}\n`);
  process.exitCode = 0;
}

await main();
