import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_STATE_DIR,
  PACKAGE_VERSION,
  SCHEMA_VERSION,
  computeRunnerBinding,
  encodeSessionId,
  readSession,
  runCli,
  writeSession,
} from "../src/index.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "att-cli-"));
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

function makeCapture() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
        return true;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function makeCommandPolicy(extra = {}) {
  return {
    version: 1,
    rules: ["Every task must specify acceptance criteria."],
    runner: {
      type: "command",
      executable: process.execPath,
      args: ["stub-runner.mjs"],
      secretEnvNames: ["CMD_SECRET"],
      ...extra,
    },
  };
}

function makeHttpPolicy(endpoint, extra = {}) {
  return {
    version: 1,
    rules: ["Every task must specify acceptance criteria."],
    runner: {
      type: "http",
      endpoint,
      model: "gpt-test",
      apiKeyEnv: "HTTP_API_KEY",
      ...extra,
    },
  };
}

function makeStubRunner(policy, handler) {
  const bindingRes = computeRunnerBinding(policy.runner);
  assert.equal(bindingRes.ok, true);
  return {
    binding: bindingRes.value,
    run: handler,
  };
}

describe("readiness triage CLI (runCli and bin entrypoint)", () => {
  it("re-exports DEFAULT_STATE_DIR, runCli, and PACKAGE_VERSION and validates argv and options strictly", async () => {
    assert.equal(DEFAULT_STATE_DIR, ".agent-task-triage");
    assert.equal(typeof runCli, "function");
    assert.equal(PACKAGE_VERSION, "0.1.0-preview.1");

    // null options accepted as absent
    const vCap = makeCapture();
    const vRes = await runCli(["--version"], { stdout: vCap.stdout, stderr: vCap.stderr, cwd: null, env: null, runner: null, signal: null, idGenerator: null });
    assert.equal(vRes.exitCode, 0);
    assert.equal(vCap.getOut(), `${PACKAGE_VERSION}\n`);
    assert.equal(vCap.getErr(), "");

    // --help prints all 5 commands, path resolution rules, and exit codes
    const hCap = makeCapture();
    const hRes = await runCli(["--help"], { stdout: hCap.stdout, stderr: hCap.stderr });
    assert.equal(hRes.exitCode, 0);
    assert.match(hCap.getOut(), /start/);
    assert.match(hCap.getOut(), /respond/);
    assert.match(hCap.getOut(), /restart/);
    assert.match(hCap.getOut(), /status/);
    assert.match(hCap.getOut(), /inspect/);
    assert.match(hCap.getOut(), /--root/);
    assert.match(hCap.getOut(), /--context/);

    // Invalid argv
    const badArgvCap = makeCapture();
    const badArgv = await runCli("not-an-array", { stdout: badArgvCap.stdout, stderr: badArgvCap.stderr });
    assert.equal(badArgv.exitCode, 1);
    assert.equal(badArgv.error.code, "INVALID_ARGS");

    const badArgvElem = await runCli([123], { stdout: makeCapture().stdout, stderr: makeCapture().stderr });
    assert.equal(badArgvElem.exitCode, 1);
    assert.equal(badArgvElem.error.code, "INVALID_ARGS");

    // Invalid options: unknown key, non-enumerable key, enumerable symbol, bad types
    const cap = makeCapture();
    const optsBase = { stdout: cap.stdout, stderr: cap.stderr };
    assert.equal((await runCli(["--version"], { ...optsBase, bogus: 1 })).error.code, "UNKNOWN_PROPERTY");

    const nonEnum = { ...optsBase };
    Object.defineProperty(nonEnum, "hidden", { value: 1, enumerable: false });
    assert.equal((await runCli(["--version"], nonEnum)).error.code, "UNKNOWN_PROPERTY");

    const sym = Symbol("x");
    assert.equal((await runCli(["--version"], { ...optsBase, [sym]: 1 })).error.code, "UNKNOWN_PROPERTY");
    assert.equal((await runCli(["--version"], { ...optsBase, cwd: 123 })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, cwd: "  " })).error.code, "INVALID_VALUE");
    assert.equal((await runCli(["--version"], { ...optsBase, env: [] })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, stdout: {} })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, stderr: {} })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, runner: {} })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, signal: {} })).error.code, "INVALID_TYPE");
    assert.equal((await runCli(["--version"], { ...optsBase, idGenerator: "bad" })).error.code, "INVALID_TYPE");

    // Non-plain options objects and invalid runner.binding
    for (const badOpts of [[], new Date(), "not-an-object"]) {
      const r = await runCli(["--version"], badOpts);
      assert.equal(r.exitCode, 1);
      assert.equal(r.error.code, "INVALID_TYPE");
    }
    const badBindingRes = await runCli(["--version"], {
      ...optsBase,
      runner: { binding: {}, run: async () => ({ ok: true, value: {} }) },
    });
    assert.equal(badBindingRes.exitCode, 1);
    assert.equal(badBindingRes.error.code, "MISSING_FIELD");

    // Subcommand parse errors: unknown flag (--json), duplicate flag, missing required flags, stray positional
    const parseJsonCap = makeCapture();
    const parseJsonRes = await runCli(["status", "--unknown-opt", "--json"], {
      stdout: parseJsonCap.stdout,
      stderr: parseJsonCap.stderr,
    });
    assert.equal(parseJsonRes.exitCode, 1);
    assert.equal(parseJsonRes.error.code, "INVALID_ARGS");
    assert.equal(parseJsonCap.getOut(), "");
    const errEnvelope = JSON.parse(parseJsonCap.getErr());
    assert.deepEqual(Object.keys(errEnvelope).sort(), ["error", "ok"]);
    assert.deepEqual(Object.keys(errEnvelope.error).sort(), ["code", "message"]);
    assert.equal(errEnvelope.ok, false);
    assert.equal(errEnvelope.error.code, "INVALID_ARGS");

    const dupOptRes = await runCli(["status", "--session", "a", "--session", "b"], {
      stdout: makeCapture().stdout,
      stderr: makeCapture().stderr,
    });
    assert.equal(dupOptRes.exitCode, 1);
    assert.equal(dupOptRes.error.code, "INVALID_ARGS");

    const missingPolicyRes = await runCli(["start", "--task", "t.md"], {
      stdout: makeCapture().stdout,
      stderr: makeCapture().stderr,
    });
    assert.equal(missingPolicyRes.exitCode, 1);
    assert.equal(missingPolicyRes.error.code, "INVALID_ARGS");

    const missingAnswersRes = await runCli(
      ["respond", "--session", "s1", "--policy", "p.json"],
      { stdout: makeCapture().stdout, stderr: makeCapture().stderr },
    );
    assert.equal(missingAnswersRes.exitCode, 1);
    assert.equal(missingAnswersRes.error.code, "INVALID_ARGS");

    const strayPosRes = await runCli(["status", "--session", "a", "stray-positional"], {
      stdout: makeCapture().stdout,
      stderr: makeCapture().stderr,
    });
    assert.equal(strayPosRes.exitCode, 1);
    assert.equal(strayPosRes.error.code, "INVALID_ARGS");
  });

  it("runs the full CLI lifecycle (start -> status/inspect -> 3-round respond -> restart -> needs-input) with exact output shapes", async () => {
    await withTempDir(async (tmp) => {
      const policy = makeCommandPolicy();
      await writeFile(path.join(tmp, "policy.json"), JSON.stringify(policy), "utf8");
      await writeFile(
        path.join(tmp, "task.md"),
        "# Build Widget\nInitial body with SECRET_BODY_TEXT.\n",
        "utf8",
      );
      await writeFile(path.join(tmp, "ctx.txt"), "CONTEXT_SECRET_DATA", "utf8");

      let callNum = 0;
      const responses = [
        // Round 1 (start): blocking F1 -> in-progress (exit 2)
        {
          version: 1,
          summary: "Round 1 found missing edge case.",
          findings: [
            {
              id: "F1",
              severity: "blocking",
              quote: "Initial body",
              evidence: "No timeout specified",
              consequence: "Widget may hang",
            },
          ],
          resolutions: [],
        },
        // Round 2 (respond with revised task): F1 upheld, new blocking F2 -> in-progress (exit 2), 2 open blockers
        {
          version: 1,
          summary: "Round 2 upheld F1 and raised F2 on new text.",
          findings: [
            {
              id: "F2",
              severity: "blocking",
              quote: "Added timeout 5s",
              evidence: "Retry cap missing",
              consequence: "Infinite retries possible",
            },
          ],
          resolutions: [
            { findingId: "F1", status: "upheld", note: "Timeout still lacks retry cap." },
          ],
        },
        // Round 3 (respond WITHOUT --task, reusing round 2's snapshot): both F1 and F2 resolved -> ready (exit 0)
        {
          version: 1,
          summary: "All blockers resolved.",
          findings: [],
          resolutions: [
            { findingId: "F1", status: "resolved", note: "Accepted." },
            { findingId: "F2", status: "resolved", note: "Accepted." },
          ],
        },
        // Restart #1: needsHumanDecision -> needs-input (exit 3)
        {
          version: 1,
          summary: "Needs human decision on pricing tier.",
          findings: [
            {
              id: "F3",
              severity: "blocking",
              quote: "Added timeout 5s",
              evidence: "Product choice required",
              consequence: "Cannot pick default without human",
              needsHumanDecision: true,
            },
          ],
          resolutions: [],
        },
        // Restart #2: ready (exit 0), proving cumulative priorAssessments (2 entries)
        {
          version: 1,
          summary: "Restart #2 ready.",
          findings: [],
          resolutions: [],
        },
      ];

      const stubRunner = makeStubRunner(policy, async () => ({
        ok: true,
        value: responses[callNum++],
      }));

      let idSeq = 0;
      const idGenerator = () => `assess-${++idSeq}`;

      // 1. start -> in-progress (exit 2)
      const startCap = makeCapture();
      const startRes = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--context", "ctx.txt", "--json"],
        { cwd: tmp, stdout: startCap.stdout, stderr: startCap.stderr, runner: stubRunner, idGenerator },
      );
      assert.equal(startRes.exitCode, 2);
      assert.equal(startRes.verdict, "in-progress");
      assert.equal(startRes.sessionId, "task.md");
      assert.equal(startRes.assessmentId, "assess-1");
      assert.equal(startCap.getErr(), "");

      const startJson = JSON.parse(startCap.getOut());
      assert.deepEqual(startJson, {
        sessionId: "task.md",
        assessmentId: "assess-1",
        taskId: "task.md",
        revision: startJson.revision,
        title: "Build Widget",
        verdict: "in-progress",
        roundCount: 1,
        openBlockers: responses[0].findings,
        latestSummary: responses[0].summary,
        findings: responses[0].findings,
        resolutions: [],
        priorAssessments: [],
      });

      // Verify persisted report.json and exact report.txt
      const encoded = encodeSessionId("task.md").value;
      const sessionDir = path.join(tmp, DEFAULT_STATE_DIR, "sessions", encoded);
      const savedReportJson = JSON.parse(await readFile(path.join(sessionDir, "report.json"), "utf8"));
      assert.deepEqual(savedReportJson, startJson);
      const savedReportTxt = await readFile(path.join(sessionDir, "report.txt"), "utf8");
      const expectedReportTxt = [
        "Session: task.md",
        "Assessment: assess-1",
        "Task: task.md (Build Widget)",
        `Revision: ${startJson.revision}`,
        "Verdict: in-progress",
        "Rounds: 1",
        "Summary: Round 1 found missing edge case.",
        "Open blockers: 1",
        "  - F1: Widget may hang",
        "Prior assessments: none",
        "",
      ].join("\n");
      assert.equal(savedReportTxt, expectedReportTxt);

      // 2. status & inspect (exact text and --json shapes; never emit task body, context, or answers)
      const stTxtCap = makeCapture();
      const stTxtRes = await runCli(["status", "--session", "task.md"], {
        cwd: tmp,
        stdout: stTxtCap.stdout,
        stderr: stTxtCap.stderr,
      });
      assert.equal(stTxtRes.exitCode, 0);
      assert.equal(
        stTxtCap.getOut(),
        [
          "Session: task.md",
          "Assessment: assess-1",
          "Task: task.md",
          `Revision: ${startJson.revision}`,
          "Verdict: in-progress",
          "Rounds: 1",
          "Open blockers: 1",
          "Prior assessments: 0",
          "",
        ].join("\n"),
      );

      const stJsonCap = makeCapture();
      const stJsonRes = await runCli(["status", "--session", "task.md", "--json"], {
        cwd: tmp,
        stdout: stJsonCap.stdout,
        stderr: stJsonCap.stderr,
      });
      assert.equal(stJsonRes.exitCode, 0);
      const stObj = JSON.parse(stJsonCap.getOut());
      assert.deepEqual(stObj, {
        sessionId: "task.md",
        assessmentId: "assess-1",
        taskId: "task.md",
        revision: startJson.revision,
        verdict: "in-progress",
        roundCount: 1,
        openBlockerCount: 1,
        priorAssessmentCount: 0,
      });

      const inspJsonCap = makeCapture();
      const inspJsonRes = await runCli(["inspect", "--session", "task.md", "--json"], {
        cwd: tmp,
        stdout: inspJsonCap.stdout,
        stderr: inspJsonCap.stderr,
      });
      assert.equal(inspJsonRes.exitCode, 0);
      const inspObj = JSON.parse(inspJsonCap.getOut());
      assert.deepEqual(inspObj, {
        sessionId: "task.md",
        assessmentId: "assess-1",
        taskId: "task.md",
        revision: startJson.revision,
        verdict: "in-progress",
        runnerBinding: stubRunner.binding,
        rounds: [
          {
            round: 1,
            revision: startJson.revision,
            findings: responses[0].findings,
            resolutions: [],
          },
        ],
        priorAssessments: [],
      });
      assert.equal("summary" in inspObj.rounds[0], false);
      assert.equal(inspJsonCap.getOut().includes("SECRET_BODY_TEXT"), false);
      assert.equal(inspJsonCap.getOut().includes("CONTEXT_SECRET_DATA"), false);

      const inspTxtCap = makeCapture();
      const inspTxtRes = await runCli(["inspect", "--session", "task.md"], {
        cwd: tmp,
        stdout: inspTxtCap.stdout,
        stderr: inspTxtCap.stderr,
      });
      assert.equal(inspTxtRes.exitCode, 0);
      assert.equal(
        inspTxtCap.getOut(),
        [
          "Session: task.md",
          "Assessment: assess-1",
          "Task: task.md",
          `Revision: ${startJson.revision}`,
          "Verdict: in-progress",
          "Rounds: 1",
          "Open blockers: 1",
          "Prior assessments: 0",
          "Round history:",
          `  Round 1 (revision ${startJson.revision}):`,
          "    Findings:",
          "      - [blocking] F1: Widget may hang",
          "    Resolutions: none",
          "Prior assessments: none",
          "",
        ].join("\n"),
      );
      assert.equal(inspTxtCap.getOut().includes("SECRET_BODY_TEXT"), false);
      assert.equal(inspTxtCap.getOut().includes("CONTEXT_SECRET_DATA"), false);

      // 3. Round 2 respond (upholds F1 + raises F2 -> 2 open blockers, proving upheld carry-over in status)
      await writeFile(
        path.join(tmp, "task.md"),
        "# Build Widget\nInitial body with SECRET_BODY_TEXT.\nAdded timeout 5s.\n",
        "utf8",
      );
      await writeFile(
        path.join(tmp, "ans1.json"),
        JSON.stringify([
          {
            findingId: "F1",
            disposition: "accepted",
            explanation: "ANSWER_PRIVATE_EXPLANATION_1",
            citation: { path: "task", quote: "Added timeout 5s" },
          },
        ]),
        "utf8",
      );
      const r2Cap = makeCapture();
      const r2Res = await runCli(
        ["respond", "--session", "task.md", "--answers", "ans1.json", "--policy", "policy.json", "--task", "task.md", "--json"],
        { cwd: tmp, stdout: r2Cap.stdout, stderr: r2Cap.stderr, runner: stubRunner },
      );
      assert.equal(r2Res.exitCode, 2);
      const r2Json = JSON.parse(r2Cap.getOut());
      assert.deepEqual(r2Json.findings, responses[1].findings);
      assert.deepEqual(r2Json.resolutions, responses[1].resolutions);
      assert.deepEqual(r2Json.openBlockers, [...responses[0].findings, ...responses[1].findings]);
      assert.notEqual(r2Json.revision, startJson.revision);

      // Decisive status check after round 2: upheld F1 + new F2 = 2 open blockers (discriminates replay from last-round-only)
      const st2Cap = makeCapture();
      const st2Res = await runCli(["status", "--session", "task.md", "--json"], {
        cwd: tmp,
        stdout: st2Cap.stdout,
        stderr: st2Cap.stderr,
      });
      assert.equal(st2Res.exitCode, 0);
      assert.equal(JSON.parse(st2Cap.getOut()).openBlockerCount, 2);

      // 4. Round 3 respond WITHOUT --task (reuses round 2's taskSnapshot and revision, NOT round 1's; resolves F1 & F2 -> ready exit 0)
      await writeFile(
        path.join(tmp, "ans2.json"),
        JSON.stringify([
          {
            findingId: "F1",
            disposition: "rejected",
            explanation: "ANSWER_PRIVATE_EXPLANATION_2",
          },
          {
            findingId: "F2",
            disposition: "rejected",
            explanation: "ANSWER_PRIVATE_EXPLANATION_3",
          },
        ]),
        "utf8",
      );
      const r3Cap = makeCapture();
      const r3Res = await runCli(
        ["respond", "--session", "task.md", "--answers", "ans2.json", "--policy", "policy.json", "--json"],
        { cwd: tmp, stdout: r3Cap.stdout, stderr: r3Cap.stderr, runner: stubRunner },
      );
      assert.equal(r3Res.exitCode, 0);
      assert.equal(r3Res.verdict, "ready");
      const r3Json = JSON.parse(r3Cap.getOut());
      assert.deepEqual(r3Json.findings, []);
      assert.deepEqual(r3Json.resolutions, responses[2].resolutions);
      assert.deepEqual(r3Json.openBlockers, []);
      assert.equal(r3Json.revision, r2Json.revision);
      const persistedAfterR3 = (await readSession({ stateDir: path.join(tmp, DEFAULT_STATE_DIR), sessionId: "task.md" })).value;
      assert.deepEqual(persistedAfterR3.rounds[2].taskSnapshot, persistedAfterR3.rounds[1].taskSnapshot);

      // Status after round 3 agrees with report.json openBlockers.length (0)
      const st3Cap = makeCapture();
      const st3Res = await runCli(["status", "--session", "task.md", "--json"], {
        cwd: tmp,
        stdout: st3Cap.stdout,
        stderr: st3Cap.stderr,
      });
      assert.equal(st3Res.exitCode, 0);
      assert.equal(JSON.parse(st3Cap.getOut()).openBlockerCount, r3Json.openBlockers.length);

      // Inspect never emits answer explanations
      const insp3Cap = makeCapture();
      const insp3Res = await runCli(["inspect", "--session", "task.md", "--json"], {
        cwd: tmp,
        stdout: insp3Cap.stdout,
        stderr: insp3Cap.stderr,
      });
      assert.equal(insp3Res.exitCode, 0);
      assert.equal(insp3Cap.getOut().includes("ANSWER_PRIVATE_EXPLANATION"), false);

      // 5. restart #1 -> preserves priorAssessments[0] and enters needs-input (exit 3)
      const restCap = makeCapture();
      const restRes = await runCli(
        ["restart", "--session", "task.md", "--task", "task.md", "--policy", "policy.json", "--json"],
        { cwd: tmp, stdout: restCap.stdout, stderr: restCap.stderr, runner: stubRunner, idGenerator },
      );
      assert.equal(restRes.exitCode, 3);
      assert.equal(restRes.verdict, "needs-input");
      assert.equal(restRes.assessmentId, "assess-2");
      const restJson = JSON.parse(restCap.getOut());
      assert.equal(restJson.priorAssessments.length, 1);
      assert.equal(restJson.priorAssessments[0].assessmentId, "assess-1");
      assert.equal(restJson.priorAssessments[0].verdict, "ready");

      // 6. restart #2 -> cumulatively preserves [assess-1, assess-2] in order
      const rest2Cap = makeCapture();
      const rest2Res = await runCli(
        ["restart", "--session", "task.md", "--task", "task.md", "--policy", "policy.json", "--json"],
        { cwd: tmp, stdout: rest2Cap.stdout, stderr: rest2Cap.stderr, runner: stubRunner, idGenerator },
      );
      assert.equal(rest2Res.exitCode, 0);
      assert.equal(rest2Res.assessmentId, "assess-3");
      const rest2Json = JSON.parse(rest2Cap.getOut());
      assert.equal(rest2Json.priorAssessments.length, 2);
      assert.equal(rest2Json.priorAssessments[0].assessmentId, "assess-1");
      assert.equal(rest2Json.priorAssessments[0].verdict, "ready");
      assert.equal(rest2Json.priorAssessments[1].assessmentId, "assess-2");
      assert.equal(rest2Json.priorAssessments[1].verdict, "needs-input");

      // 7. restart colliding with FIRST prior assessmentId ("assess-1") -> DUPLICATE_ASSESSMENT_ID
      const dupPriorRes = await runCli(
        ["restart", "--session", "task.md", "--task", "task.md", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: stubRunner,
          idGenerator: () => "assess-1",
        },
      );
      assert.equal(dupPriorRes.exitCode, 1);
      assert.equal(dupPriorRes.error.code, "DUPLICATE_ASSESSMENT_ID");
    });
  });

  it("executes end-to-end with real external-command runner and loopback HTTP runner independently", async () => {
    await withTempDir(async (tmp) => {
      await writeFile(path.join(tmp, "task.md"), "# E2E Task\nComplete specification.\n", "utf8");

      // 1. Command runner end-to-end (no HTTP config needed)
      const stubScript = [
        'let data = "";',
        'process.stdin.on("data", (c) => (data += c));',
        'process.stdin.on("end", () => {',
        '  JSON.parse(data);',
        '  process.stdout.write(JSON.stringify({ version: 1, summary: "Command OK", findings: [], resolutions: [] }));',
        "});",
      ].join("\n");
      await writeFile(path.join(tmp, "stub-runner.mjs"), stubScript, "utf8");
      const cmdPolicy = makeCommandPolicy();
      await writeFile(path.join(tmp, "policy-cmd.json"), JSON.stringify(cmdPolicy), "utf8");

      const cmdCap = makeCapture();
      const cmdRes = await runCli(
        ["start", "--task", "task.md", "--policy", "policy-cmd.json", "--session", "cmd-sess"],
        {
          cwd: tmp,
          env: { PATH: process.env.PATH, CMD_SECRET: "cmd-super-secret" },
          stdout: cmdCap.stdout,
          stderr: cmdCap.stderr,
        },
      );
      assert.equal(cmdRes.exitCode, 0);
      assert.equal(cmdRes.verdict, "ready");
      assert.match(cmdCap.getOut(), /Summary: Command OK/);

      // 2. HTTP runner end-to-end against loopback OpenAI-compatible server (no command config needed)
      await withLoopbackServer(
        (req, res) => {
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
                        summary: "HTTP OK",
                        findings: [],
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
          const httpPolicy = makeHttpPolicy(baseUrl);
          await writeFile(path.join(tmp, "policy-http.json"), JSON.stringify(httpPolicy), "utf8");

          const httpCap = makeCapture();
          const httpRes = await runCli(
            ["start", "--task", "task.md", "--policy", "policy-http.json", "--session", "http-sess"],
            {
              cwd: tmp,
              env: { HTTP_API_KEY: "sk-http-secret" },
              stdout: httpCap.stdout,
              stderr: httpCap.stderr,
            },
          );
          assert.equal(httpRes.exitCode, 0);
          assert.equal(httpRes.verdict, "ready");
          assert.match(httpCap.getOut(), /Summary: HTTP OK/);
        },
      );
    });
  });

  it("keeps status/inspect strictly read-only and renders hand-written 'failed' sessions cleanly", async () => {
    await withTempDir(async (tmp) => {
      const stateDir = path.join(tmp, "state");
      const cap = makeCapture();
      const missingRes = await runCli(["status", "--session", "nope", "--state-dir", "state"], {
        cwd: tmp,
        stdout: cap.stdout,
        stderr: cap.stderr,
      });
      assert.equal(missingRes.exitCode, 1);
      assert.equal(missingRes.error.code, "SESSION_NOT_FOUND");
      // State directory was NOT created
      await assert.rejects(() => stat(stateDir), { code: "ENOENT" });

      // Hand-written session with verdict: "failed"
      const policy = makeCommandPolicy();
      const binding = computeRunnerBinding(policy.runner).value;
      const writeRes = await writeSession({
        stateDir,
        session: {
          version: SCHEMA_VERSION,
          id: "failed-sess",
          assessmentId: "a-failed",
          taskId: "task.md",
          revision: "rev-1",
          verdict: "failed",
          runnerBinding: binding,
          rounds: [],
          priorAssessments: [],
        },
      });
      assert.equal(writeRes.ok, true);

      const stCap = makeCapture();
      const stRes = await runCli(["status", "--session", "failed-sess", "--state-dir", "state", "--json"], {
        cwd: tmp,
        stdout: stCap.stdout,
        stderr: stCap.stderr,
      });
      assert.equal(stRes.exitCode, 0);
      assert.equal(JSON.parse(stCap.getOut()).verdict, "failed");

      const inspCap = makeCapture();
      const inspRes = await runCli(["inspect", "--session", "failed-sess", "--state-dir", "state"], {
        cwd: tmp,
        stdout: inspCap.stdout,
        stderr: inspCap.stderr,
      });
      assert.equal(inspRes.exitCode, 0);
      assert.match(inspCap.getOut(), /Verdict: failed/);
    });
  });

  it("enforces error refusals, lock contention, abort, applyReview rejection, and report-write recovery", async () => {
    await withTempDir(async (tmp) => {
      const policy = makeCommandPolicy();
      await writeFile(path.join(tmp, "policy.json"), JSON.stringify(policy), "utf8");
      await writeFile(path.join(tmp, "task.md"), "# Task\nBody text.\n", "utf8");
      await writeFile(path.join(tmp, "other.md"), "# Other\nBody text.\n", "utf8");
      await writeFile(path.join(tmp, "answers.json"), JSON.stringify([]), "utf8");

      const stateDir = path.join(tmp, DEFAULT_STATE_DIR);

      // 1. Runner failure on start leaves no session.json so retry succeeds (zero retries)
      let failCalls = 0;
      const failingRunner = makeStubRunner(policy, async () => {
        failCalls += 1;
        return { ok: false, code: "RUNNER_TIMEOUT", message: "timed out" };
      });
      const failStart = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s1"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: failingRunner },
      );
      assert.equal(failStart.exitCode, 1);
      assert.equal(failStart.error.code, "RUNNER_TIMEOUT");
      assert.equal(failCalls, 1);
      assert.equal((await readSession({ stateDir, sessionId: "s1" })).code, "SESSION_NOT_FOUND");

      // Injected runner throwing -> RUNNER_ERROR, zero retries, no session persisted
      let throwCalls = 0;
      const throwingRunner = makeStubRunner(policy, async () => {
        throwCalls += 1;
        throw new Error("boom");
      });
      const throwRes = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s1"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: throwingRunner },
      );
      assert.equal(throwRes.exitCode, 1);
      assert.equal(throwRes.error.code, "RUNNER_ERROR");
      assert.equal(throwCalls, 1);
      assert.equal((await readSession({ stateDir, sessionId: "s1" })).code, "SESSION_NOT_FOUND");

      // idGenerator returning blank string on start -> INVALID_VALUE, no session persisted
      const blankIdRes = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s1"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: throwingRunner,
          idGenerator: () => "",
        },
      );
      assert.equal(blankIdRes.exitCode, 1);
      assert.equal(blankIdRes.error.code, "INVALID_VALUE");
      assert.equal((await readSession({ stateDir, sessionId: "s1" })).code, "SESSION_NOT_FOUND");

      // 2. Successful start (in-progress) followed by duplicate start refusal
      const inProgRunner = makeStubRunner(policy, async () => ({
        ok: true,
        value: {
          version: 1,
          summary: "Blocking F1",
          findings: [
            { id: "F1", severity: "blocking", quote: "Body text.", evidence: "e", consequence: "c" },
          ],
          resolutions: [],
        },
      }));
      const okStart = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s1"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: inProgRunner,
          idGenerator: () => "a-fixed",
        },
      );
      assert.equal(okStart.exitCode, 2);

      const dupStart = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s1"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: inProgRunner },
      );
      assert.equal(dupStart.exitCode, 1);
      assert.equal(dupStart.error.code, "SESSION_ALREADY_EXISTS");

      // 3. respond without --task: --context refused, DISALLOWED_NEW_BLOCKER persists nothing
      const ctxNoTask = await runCli(
        ["respond", "--session", "s1", "--answers", "answers.json", "--policy", "policy.json", "--context", "other.md"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: inProgRunner },
      );
      assert.equal(ctxNoTask.exitCode, 1);
      assert.equal(ctxNoTask.error.code, "INVALID_VALUE");

      const s1SessionPath = path.join(stateDir, "sessions", encodeSessionId("s1").value, "session.json");
      const s1BeforeBytes = await readFile(s1SessionPath, "utf8");

      await writeFile(
        path.join(tmp, "ans-f1.json"),
        JSON.stringify([
          { findingId: "F1", disposition: "rejected", explanation: "Not needed." },
        ]),
        "utf8",
      );
      let newBlockerCalls = 0;
      const newBlockerRunner = makeStubRunner(policy, async () => {
        newBlockerCalls += 1;
        return {
          ok: true,
          value: {
            version: 1,
            summary: "Unrelated new blocker",
            findings: [
              { id: "F2", severity: "blocking", quote: "Body text.", evidence: "e", consequence: "c" },
            ],
            resolutions: [{ findingId: "F1", status: "resolved", note: "ok" }],
          },
        };
      });
      const disallowed = await runCli(
        ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: newBlockerRunner },
      );
      assert.equal(disallowed.exitCode, 1);
      assert.equal(disallowed.error.code, "DISALLOWED_NEW_BLOCKER");
      assert.equal(newBlockerCalls, 1);
      assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);

      // 3b. Malformed runner outputs on respond and restart -> exit 1, RUNNER_ERROR, 1 call, byte-identical session.json
      for (const badPayload of [{ ok: true }, "not-an-object", {}]) {
        let badCalls = 0;
        const badRunner = makeStubRunner(policy, async () => {
          badCalls += 1;
          return badPayload;
        });
        const badResp = await runCli(
          ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
          { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: badRunner },
        );
        assert.equal(badResp.exitCode, 1);
        assert.equal(badResp.error.code, "RUNNER_ERROR");
        assert.equal(badCalls, 1);
        assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);

        badCalls = 0;
        const badRestart = await runCli(
          ["restart", "--session", "s1", "--task", "task.md", "--policy", "policy.json"],
          {
            cwd: tmp,
            stdout: makeCapture().stdout,
            stderr: makeCapture().stderr,
            runner: badRunner,
            idGenerator: () => "a-malformed",
          },
        );
        assert.equal(badRestart.exitCode, 1);
        assert.equal(badRestart.error.code, "RUNNER_ERROR");
        assert.equal(badCalls, 1);
        assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);
      }

      // 4. Abort during runner.run (even when runner returns non-abort failure or throws) AND abort after runner resolves
      const duringAbort = new AbortController();
      const abortDuringRunner = makeStubRunner(policy, async (_req, { signal }) => {
        duringAbort.abort();
        assert.equal(signal.aborted, true);
        return { ok: false, code: "RUNNER_NETWORK_ERROR", message: "socket closed" };
      });
      const ab1 = await runCli(
        ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: abortDuringRunner,
          signal: duringAbort.signal,
        },
      );
      assert.equal(ab1.exitCode, 1);
      assert.equal(ab1.error.code, "RUNNER_ABORTED");
      assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);

      const throwAbort = new AbortController();
      const abortThrowRunner = makeStubRunner(policy, async () => {
        throwAbort.abort();
        throw new Error("interrupted");
      });
      const abThrow = await runCli(
        ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: abortThrowRunner,
          signal: throwAbort.signal,
        },
      );
      assert.equal(abThrow.exitCode, 1);
      assert.equal(abThrow.error.code, "RUNNER_ABORTED");
      assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);

      const postAbort = new AbortController();
      const abortAfterRunner = makeStubRunner(policy, async () => {
        postAbort.abort();
        return {
          ok: true,
          value: {
            version: 1,
            summary: "Resolved",
            findings: [],
            resolutions: [{ findingId: "F1", status: "resolved", note: "ok" }],
          },
        };
      });
      const ab2 = await runCli(
        ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: abortAfterRunner,
          signal: postAbort.signal,
        },
      );
      assert.equal(ab2.exitCode, 1);
      assert.equal(ab2.error.code, "RUNNER_ABORTED");
      assert.equal((await readSession({ stateDir, sessionId: "s1" })).value.rounds.length, 1);

      // 5. Live-PID lock contention -> LOCK_HELD, runner not called, session.json unchanged
      const s1Dir = path.join(stateDir, "sessions", encodeSessionId("s1").value);
      const lockPath = path.join(s1Dir, "lock.json");
      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, hostname: os.hostname(), acquiredAt: new Date().toISOString() }),
        "utf8",
      );
      let lockRunnerCalls = 0;
      const lockCheckRunner = makeStubRunner(policy, async () => {
        lockRunnerCalls += 1;
        return { ok: true, value: { version: 1, summary: "x", findings: [], resolutions: [] } };
      });
      const lockedRes = await runCli(
        ["respond", "--session", "s1", "--answers", "ans-f1.json", "--policy", "policy.json"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: lockCheckRunner },
      );
      assert.equal(lockedRes.exitCode, 1);
      assert.equal(lockedRes.error.code, "LOCK_HELD");
      assert.equal(lockRunnerCalls, 0);
      assert.equal(await readFile(s1SessionPath, "utf8"), s1BeforeBytes);
      await rm(lockPath, { force: true });

      // 6. restart errors: missing session, TASK_ID_MISMATCH, DUPLICATE_ASSESSMENT_ID
      const restMissing = await runCli(
        ["restart", "--session", "no-such", "--task", "task.md", "--policy", "policy.json"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: inProgRunner },
      );
      assert.equal(restMissing.exitCode, 1);
      assert.equal(restMissing.error.code, "SESSION_NOT_FOUND");

      const restMismatch = await runCli(
        ["restart", "--session", "s1", "--task", "other.md", "--policy", "policy.json"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: inProgRunner },
      );
      assert.equal(restMismatch.exitCode, 1);
      assert.equal(restMismatch.error.code, "TASK_ID_MISMATCH");

      const restDupId = await runCli(
        ["restart", "--session", "s1", "--task", "task.md", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: inProgRunner,
          idGenerator: () => "a-fixed",
        },
      );
      assert.equal(restDupId.exitCode, 1);
      assert.equal(restDupId.error.code, "DUPLICATE_ASSESSMENT_ID");

      // 7. respond without --task on empty rounds -> INVALID_SESSION_HISTORY
      await writeSession({
        stateDir,
        session: {
          version: SCHEMA_VERSION,
          id: "empty-rounds",
          assessmentId: "a-empty",
          taskId: "task.md",
          revision: "rev-0",
          verdict: "in-progress",
          runnerBinding: computeRunnerBinding(policy.runner).value,
          rounds: [],
          priorAssessments: [],
        },
      });
      const emptyRoundsRes = await runCli(
        ["respond", "--session", "empty-rounds", "--answers", "answers.json", "--policy", "policy.json"],
        { cwd: tmp, stdout: makeCapture().stdout, stderr: makeCapture().stderr, runner: inProgRunner },
      );
      assert.equal(emptyRoundsRes.exitCode, 1);
      assert.equal(emptyRoundsRes.error.code, "INVALID_SESSION_HISTORY");

      // 8. Report write failure after writeSession on a ready verdict -> IO_ERROR, session.json authoritative, restart recovers
      const readyRunner = makeStubRunner(policy, async () => ({
        ok: true,
        value: { version: 1, summary: "All good", findings: [], resolutions: [] },
      }));
      const s2Dir = path.join(stateDir, "sessions", encodeSessionId("s2").value);
      const blockingReportDir = path.join(s2Dir, "report.json");
      await mkdir(blockingReportDir, { recursive: true });

      const repFailCap = makeCapture();
      const repFailRes = await runCli(
        ["start", "--task", "task.md", "--policy", "policy.json", "--session", "s2"],
        {
          cwd: tmp,
          stdout: repFailCap.stdout,
          stderr: repFailCap.stderr,
          runner: readyRunner,
          idGenerator: () => "a-s2-1",
        },
      );
      assert.equal(repFailRes.exitCode, 1);
      assert.equal(repFailRes.error.code, "IO_ERROR");
      assert.match(repFailCap.getErr(), /session\.json was saved/);

      // Authoritative session.json is readable by status and inspect (text and --json, exit 0)
      const s2StatusCap = makeCapture();
      const s2Status = await runCli(["status", "--session", "s2", "--json"], {
        cwd: tmp,
        stdout: s2StatusCap.stdout,
        stderr: s2StatusCap.stderr,
      });
      assert.equal(s2Status.exitCode, 0);
      assert.equal(JSON.parse(s2StatusCap.getOut()).verdict, "ready");

      const s2InspectTxtCap = makeCapture();
      const s2InspectTxt = await runCli(["inspect", "--session", "s2"], {
        cwd: tmp,
        stdout: s2InspectTxtCap.stdout,
        stderr: s2InspectTxtCap.stderr,
      });
      assert.equal(s2InspectTxt.exitCode, 0);
      assert.match(s2InspectTxtCap.getOut(), /Verdict: ready/);

      const s2InspectJsonCap = makeCapture();
      const s2InspectJson = await runCli(["inspect", "--session", "s2", "--json"], {
        cwd: tmp,
        stdout: s2InspectJsonCap.stdout,
        stderr: s2InspectJsonCap.stderr,
      });
      assert.equal(s2InspectJson.exitCode, 0);
      assert.equal(JSON.parse(s2InspectJsonCap.getOut()).verdict, "ready");

      // Remove blocking directory and recover via restart -> writes fresh report.json and report.txt
      await rm(blockingReportDir, { recursive: true, force: true });
      const s2Restart = await runCli(
        ["restart", "--session", "s2", "--task", "task.md", "--policy", "policy.json"],
        {
          cwd: tmp,
          stdout: makeCapture().stdout,
          stderr: makeCapture().stderr,
          runner: readyRunner,
          idGenerator: () => "a-s2-2",
        },
      );
      assert.equal(s2Restart.exitCode, 0);
      const freshReportJson = JSON.parse(await readFile(path.join(s2Dir, "report.json"), "utf8"));
      assert.equal(freshReportJson.assessmentId, "a-s2-2");
      assert.equal(freshReportJson.verdict, "ready");
      const freshReportTxt = await readFile(path.join(s2Dir, "report.txt"), "utf8");
      assert.match(freshReportTxt, /Assessment: a-s2-2/);
    });
  });

  it("refuses echoed secrets and redacts raw and JSON-escaped secrets in reports, stdout, and stderr for both runner types", async () => {
    await withTempDir(async (tmp) => {
      const trickySecret = 'sk-"quoted"\\slash-9876';
      const escapedSecret = JSON.stringify(trickySecret).slice(1, -1);

      const cases = [
        {
          name: "command",
          policy: makeCommandPolicy(),
          env: { CMD_SECRET: trickySecret },
        },
        {
          name: "http",
          policy: makeHttpPolicy("https://api.example.com"),
          env: { HTTP_API_KEY: trickySecret },
        },
      ];

      for (const tc of cases) {
        const policyFile = `policy-${tc.name}.json`;
        const taskFile = `task-${tc.name}.md`;
        await writeFile(path.join(tmp, policyFile), JSON.stringify(tc.policy), "utf8");
        await writeFile(
          path.join(tmp, taskFile),
          `# Task with ${trickySecret} in title\nClean body.\n`,
          "utf8",
        );

        // 1. Secret echoed by challenger -> SECRET_LEAK_REFUSED, nothing persisted
        const echoRunner = makeStubRunner(tc.policy, async () => ({
          ok: true,
          value: {
            version: 1,
            summary: `Leaked ${trickySecret}`,
            findings: [],
            resolutions: [],
          },
        }));
        const echoCap = makeCapture();
        const echoRes = await runCli(
          ["start", "--task", taskFile, "--policy", policyFile, "--session", `echo-${tc.name}`, "--json"],
          { cwd: tmp, env: tc.env, stdout: echoCap.stdout, stderr: echoCap.stderr, runner: echoRunner },
        );
        assert.equal(echoRes.exitCode, 1);
        assert.equal(echoRes.error.code, "SECRET_LEAK_REFUSED");
        assert.equal(echoCap.getErr().includes(trickySecret), false);
        assert.equal(echoCap.getErr().includes(escapedSecret), false);
        assert.equal(
          (await readSession({ stateDir: path.join(tmp, DEFAULT_STATE_DIR), sessionId: `echo-${tc.name}` })).code,
          "SESSION_NOT_FOUND",
        );

        // 2. Unredacted error from injected runner -> CLI redacts both raw and escaped forms in --json stderr
        const errRunner = makeStubRunner(tc.policy, async () => ({
          ok: false,
          code: "RUNNER_NETWORK_ERROR",
          message: `raw failure with ${trickySecret}`,
        }));
        const errCap = makeCapture();
        const errRes = await runCli(
          ["start", "--task", taskFile, "--policy", policyFile, "--session", `err-${tc.name}`, "--json"],
          { cwd: tmp, env: tc.env, stdout: errCap.stdout, stderr: errCap.stderr, runner: errRunner },
        );
        assert.equal(errRes.exitCode, 1);
        assert.equal(errCap.getErr().includes(trickySecret), false);
        assert.equal(errCap.getErr().includes(escapedSecret), false);
        assert.match(errCap.getErr(), /\[REDACTED\]/);

        // 3. Secret in task title -> CLI redacts report.json, report.txt, and --json stdout
        const cleanRunner = makeStubRunner(tc.policy, async () => ({
          ok: true,
          value: { version: 1, summary: "Clean", findings: [], resolutions: [] },
        }));
        const okCap = makeCapture();
        const okRes = await runCli(
          ["start", "--task", taskFile, "--policy", policyFile, "--session", `red-${tc.name}`, "--json"],
          { cwd: tmp, env: tc.env, stdout: okCap.stdout, stderr: okCap.stderr, runner: cleanRunner },
        );
        assert.equal(okRes.exitCode, 0);
        assert.equal(okCap.getOut().includes(trickySecret), false);
        assert.equal(okCap.getOut().includes(escapedSecret), false);
        assert.match(okCap.getOut(), /\[REDACTED\]/);

        const sDir = path.join(tmp, DEFAULT_STATE_DIR, "sessions", encodeSessionId(`red-${tc.name}`).value);
        const repJsonRaw = await readFile(path.join(sDir, "report.json"), "utf8");
        const repTxtRaw = await readFile(path.join(sDir, "report.txt"), "utf8");
        assert.equal(repJsonRaw.includes(trickySecret), false);
        assert.equal(repJsonRaw.includes(escapedSecret), false);
        assert.match(repJsonRaw, /\[REDACTED\]/);
        assert.equal(repTxtRaw.includes(trickySecret), false);
        assert.equal(repTxtRaw.includes(escapedSecret), false);
        assert.match(repTxtRaw, /\[REDACTED\]/);
      }
    });
  });
});
