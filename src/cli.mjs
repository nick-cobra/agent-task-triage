import { randomUUID } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { applyReview, createSession, prepareReview } from "./core/dialogue.mjs";
import { validateRunnerBinding } from "./core/schemas.mjs";
import { loadAnswersFile, loadPolicyFile, loadTaskFile } from "./loader.mjs";
import { createCommandRunner } from "./runners/command.mjs";
import { createHttpRunner } from "./runners/http.mjs";
import { redactSecrets } from "./runners/shared.mjs";
import { readSession, withSessionLock, writeSession, writeSessionReport } from "./store.mjs";
import { PACKAGE_VERSION } from "./version.mjs";

export const DEFAULT_STATE_DIR = ".agent-task-triage";

const CLI_OPTIONS_KEYS = new Set([
  "cwd",
  "env",
  "stdout",
  "stderr",
  "runner",
  "signal",
  "idGenerator",
]);

const SUBCOMMANDS = new Set(["start", "respond", "restart", "status", "inspect"]);

const USAGE = [
  "Usage: agent-task-triage [--version | --help | <command> <options>]",
  "",
  "Commands:",
  "  start    --task <file> --policy <file> [--root <dir>] [--state-dir <dir>] [--session <id>] [--context <file>...] [--json]",
  "  respond  --session <id> --answers <file> --policy <file> [--task <file>] [--root <dir>] [--state-dir <dir>] [--context <file>...] [--json]",
  "  restart  --session <id> --task <file> --policy <file> [--root <dir>] [--state-dir <dir>] [--context <file>...] [--json]",
  "  status   --session <id> [--state-dir <dir>] [--json]",
  "  inspect  --session <id> [--state-dir <dir>] [--json]",
  "",
  "Path resolution:",
  "  --task       Resolved relative to cwd.",
  "  --root       Defaults to cwd; explicit --root keeps default task.id consistent across working directories.",
  "  --context    Resolved relative to --root (absolute paths are refused).",
  "  --state-dir  Defaults to .agent-task-triage (resolved relative to cwd).",
  "",
  "Options:",
  "  --version    Print the package version and exit.",
  "  --help       Print this usage message and exit.",
  "",
  "Exit codes:",
  "  0  Success (--version, --help, status, inspect, or verdict 'ready').",
  "  1  Error or refusal.",
  "  2  Mutating command ended with verdict 'in-progress'.",
  "  3  Mutating command ended with verdict 'needs-input'.",
].join("\n");

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkUnknownKeys(obj, allowedKeys, context) {
  const keys = Object.getOwnPropertyNames(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!allowedKeys.has(key)) {
      return { code: "UNKNOWN_PROPERTY", message: `${context}.${key}: unknown property "${key}"` };
    }
  }
  const symbols = Object.getOwnPropertySymbols(obj);
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i];
    if (Object.prototype.propertyIsEnumerable.call(obj, sym)) {
      return {
        code: "UNKNOWN_PROPERTY",
        message: `${context}[${String(sym)}]: unknown symbol property`,
      };
    }
  }
  return null;
}

function safeErrorMessage(err, fallback) {
  try {
    if (err && typeof err.message === "string" && err.message.trim().length > 0) {
      return err.message;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function collectSecretValues(policy, env) {
  const names = [];
  if (policy.runner.type === "command") {
    const secretEnvNames = policy.runner.secretEnvNames ?? [];
    for (let i = 0; i < secretEnvNames.length; i += 1) {
      names.push(secretEnvNames[i]);
    }
  } else if (policy.runner.type === "http") {
    names.push(policy.runner.apiKeyEnv);
  }
  const secrets = [];
  for (let i = 0; i < names.length; i += 1) {
    let raw;
    try {
      raw = env[names[i]];
    } catch {
      raw = undefined;
    }
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    secrets.push(raw);
    if (trimmed !== raw) {
      secrets.push(trimmed);
    }
  }
  return secrets;
}

function containsSecret(value, secretValues) {
  if (secretValues.length === 0) return false;
  if (typeof value === "string") {
    for (let i = 0; i < secretValues.length; i += 1) {
      if (value.includes(secretValues[i])) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (containsSecret(value[i], secretValues)) {
        return true;
      }
    }
    return false;
  }
  if (value && typeof value === "object") {
    const values = Object.values(value);
    for (let i = 0; i < values.length; i += 1) {
      if (containsSecret(values[i], secretValues)) {
        return true;
      }
    }
  }
  return false;
}

function redactDeep(value, secretValues) {
  if (secretValues.length === 0) return value;
  if (typeof value === "string") {
    return redactSecrets(value, secretValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, secretValues));
  }
  if (value && typeof value === "object") {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      out[k] = redactDeep(value[k], secretValues);
    }
    return out;
  }
  return value;
}

function computeOpenBlockers(rounds) {
  if (!Array.isArray(rounds) || rounds.length === 0) {
    return [];
  }
  let open = rounds[0].findings.filter((f) => f.severity === "blocking");
  for (let i = 1; i < rounds.length; i += 1) {
    const round = rounds[i];
    const resolutionMap = new Map();
    for (let j = 0; j < round.resolutions.length; j += 1) {
      const r = round.resolutions[j];
      resolutionMap.set(r.findingId, r.status);
    }
    const upheld = open.filter((f) => resolutionMap.get(f.id) === "upheld");
    const added = round.findings.filter((f) => f.severity === "blocking");
    open = [...upheld, ...added];
  }
  return open;
}

function verdictToExitCode(verdict) {
  if (verdict === "ready") return 0;
  if (verdict === "in-progress") return 2;
  if (verdict === "needs-input") return 3;
  return 1;
}

function buildReportObject(session, openBlockers, latestSummary, secretValues) {
  const lastRound = session.rounds[session.rounds.length - 1];
  const raw = {
    sessionId: session.id,
    assessmentId: session.assessmentId,
    taskId: session.taskId,
    revision: session.revision,
    title: lastRound.taskSnapshot.title,
    verdict: session.verdict,
    roundCount: session.rounds.length,
    openBlockers,
    latestSummary,
    findings: lastRound.findings,
    resolutions: lastRound.resolutions,
    priorAssessments: session.priorAssessments,
  };
  return redactDeep(raw, secretValues);
}

function renderReportText(reportObj) {
  const lines = [
    `Session: ${reportObj.sessionId}`,
    `Assessment: ${reportObj.assessmentId}`,
    `Task: ${reportObj.taskId} (${reportObj.title})`,
    `Revision: ${reportObj.revision}`,
    `Verdict: ${reportObj.verdict}`,
    `Rounds: ${reportObj.roundCount}`,
    `Summary: ${reportObj.latestSummary}`,
  ];
  if (reportObj.openBlockers.length === 0) {
    lines.push("Open blockers: none");
  } else {
    lines.push(`Open blockers: ${reportObj.openBlockers.length}`);
    for (let i = 0; i < reportObj.openBlockers.length; i += 1) {
      const f = reportObj.openBlockers[i];
      lines.push(`  - ${f.id}: ${f.consequence}`);
    }
  }
  if (reportObj.priorAssessments.length === 0) {
    lines.push("Prior assessments: none");
  } else {
    lines.push(`Prior assessments: ${reportObj.priorAssessments.length}`);
    for (let i = 0; i < reportObj.priorAssessments.length; i += 1) {
      const p = reportObj.priorAssessments[i];
      lines.push(`  - ${p.assessmentId} (${p.revision}): ${p.verdict}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildStatusObject(session) {
  const openBlockers = computeOpenBlockers(session.rounds);
  return {
    sessionId: session.id,
    assessmentId: session.assessmentId,
    taskId: session.taskId,
    revision: session.revision,
    verdict: session.verdict,
    roundCount: session.rounds.length,
    openBlockerCount: openBlockers.length,
    priorAssessmentCount: session.priorAssessments.length,
  };
}

function renderStatusText(statusObj) {
  return `${[
    `Session: ${statusObj.sessionId}`,
    `Assessment: ${statusObj.assessmentId}`,
    `Task: ${statusObj.taskId}`,
    `Revision: ${statusObj.revision}`,
    `Verdict: ${statusObj.verdict}`,
    `Rounds: ${statusObj.roundCount}`,
    `Open blockers: ${statusObj.openBlockerCount}`,
    `Prior assessments: ${statusObj.priorAssessmentCount}`,
  ].join("\n")}\n`;
}

function buildInspectObject(session) {
  return {
    sessionId: session.id,
    assessmentId: session.assessmentId,
    taskId: session.taskId,
    revision: session.revision,
    verdict: session.verdict,
    runnerBinding: session.runnerBinding,
    rounds: session.rounds.map((r) => ({
      round: r.round,
      revision: r.revision,
      findings: r.findings,
      resolutions: r.resolutions,
    })),
    priorAssessments: session.priorAssessments,
  };
}

function renderInspectText(session) {
  const statusObj = buildStatusObject(session);
  const lines = [renderStatusText(statusObj).trimEnd()];
  if (session.rounds.length === 0) {
    lines.push("Round history: none");
  } else {
    lines.push("Round history:");
    for (let i = 0; i < session.rounds.length; i += 1) {
      const r = session.rounds[i];
      lines.push(`  Round ${r.round} (revision ${r.revision}):`);
      if (r.findings.length === 0) {
        lines.push("    Findings: none");
      } else {
        lines.push("    Findings:");
        for (let j = 0; j < r.findings.length; j += 1) {
          const f = r.findings[j];
          lines.push(`      - [${f.severity}] ${f.id}: ${f.consequence}`);
        }
      }
      if (r.resolutions.length === 0) {
        lines.push("    Resolutions: none");
      } else {
        lines.push("    Resolutions:");
        for (let j = 0; j < r.resolutions.length; j += 1) {
          const res = r.resolutions[j];
          lines.push(`      - ${res.findingId} (${res.status}): ${res.note}`);
        }
      }
    }
  }
  if (session.priorAssessments.length === 0) {
    lines.push("Prior assessments: none");
  } else {
    lines.push(`Prior assessments: ${session.priorAssessments.length}`);
    for (let i = 0; i < session.priorAssessments.length; i += 1) {
      const p = session.priorAssessments[i];
      lines.push(`  - ${p.assessmentId} (${p.revision}): ${p.verdict}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseSubcommandFlags(subArgs, optionSpec, multiValueNames = new Set()) {
  let parsed;
  try {
    parsed = parseArgs({
      args: subArgs,
      strict: true,
      allowPositionals: false,
      tokens: true,
      options: optionSpec,
    });
  } catch (err) {
    return { ok: false, code: "INVALID_ARGS", message: safeErrorMessage(err, "invalid arguments") };
  }

  const seen = new Set();
  for (let i = 0; i < parsed.tokens.length; i += 1) {
    const tok = parsed.tokens[i];
    if (tok.kind === "option" && !multiValueNames.has(tok.name)) {
      if (seen.has(tok.name)) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          message: `duplicate option --${tok.name}`,
        };
      }
      seen.add(tok.name);
    }
  }
  return { ok: true, values: parsed.values };
}

function generateAssessmentId(idGenerator) {
  if (idGenerator === null) {
    return { ok: true, value: `a_${randomUUID()}` };
  }
  let generated;
  try {
    generated = idGenerator();
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_VALUE",
      message: `idGenerator threw: ${safeErrorMessage(err, "unknown error")}`,
    };
  }
  if (typeof generated !== "string" || generated.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_VALUE",
      message: "idGenerator must return a non-empty string",
    };
  }
  return { ok: true, value: generated };
}

function resolveRunner(policy, injectedRunner, env, cwd) {
  if (injectedRunner !== null) {
    return { ok: true, value: injectedRunner };
  }
  if (policy.runner.type === "command") {
    return createCommandRunner(policy.runner, { env, cwd });
  }
  return createHttpRunner(policy.runner, { env });
}

export async function runCli(argv, options) {
  let stdout = process.stdout;
  let stderr = process.stderr;
  let cwd = process.cwd();
  let env = process.env;
  let injectedRunner = null;
  let signal = undefined;
  let idGenerator = null;
  let secretValues = [];
  let jsonMode = false;

  const emitError = (code, message, includeUsage = false) => {
    const redactedMessage = redactSecrets(String(message), secretValues);
    if (jsonMode) {
      const payload = redactDeep(
        { ok: false, error: { code, message: redactedMessage } },
        secretValues,
      );
      stderr.write(`${JSON.stringify(payload)}\n`);
    } else if (includeUsage) {
      stderr.write(`agent-task-triage: ${redactedMessage}\n${USAGE}\n`);
    } else {
      stderr.write(`agent-task-triage: ${redactedMessage}\n`);
    }
    return {
      exitCode: 1,
      error: { code, message: redactedMessage },
    };
  };

  try {
    // Validate options first (capture stdout/stderr if valid so errors go to caller's stderr)
    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return emitError("INVALID_TYPE", "options: expected plain object");
      }
      if (options.stderr !== undefined && options.stderr !== null) {
        if (typeof options.stderr !== "object" || typeof options.stderr.write !== "function") {
          return emitError("INVALID_TYPE", "options.stderr: expected writable stream with write()");
        }
        stderr = options.stderr;
      }
      if (options.stdout !== undefined && options.stdout !== null) {
        if (typeof options.stdout !== "object" || typeof options.stdout.write !== "function") {
          return emitError("INVALID_TYPE", "options.stdout: expected writable stream with write()");
        }
        stdout = options.stdout;
      }
      const unknownErr = checkUnknownKeys(options, CLI_OPTIONS_KEYS, "options");
      if (unknownErr) {
        return emitError(unknownErr.code, unknownErr.message);
      }

      if (options.cwd !== undefined && options.cwd !== null) {
        if (typeof options.cwd !== "string") {
          return emitError("INVALID_TYPE", "options.cwd: expected non-empty string");
        }
        if (options.cwd.trim().length === 0) {
          return emitError("INVALID_VALUE", "options.cwd: must be a non-empty string");
        }
        cwd = options.cwd;
      }

      if (options.env !== undefined && options.env !== null) {
        if (typeof options.env !== "object" || Array.isArray(options.env)) {
          return emitError("INVALID_TYPE", "options.env: expected object");
        }
        env = options.env;
      }

      if (options.runner !== undefined && options.runner !== null) {
        if (!isPlainObject(options.runner)) {
          return emitError("INVALID_TYPE", "options.runner: expected plain object { binding, run }");
        }
        if (typeof options.runner.run !== "function") {
          return emitError("INVALID_TYPE", "options.runner.run: expected function");
        }
        const bindingRes = validateRunnerBinding(options.runner.binding);
        if (!bindingRes.ok) {
          return emitError(bindingRes.code, bindingRes.message);
        }
        injectedRunner = { binding: bindingRes.value, run: options.runner.run };
      }

      if (options.signal !== undefined && options.signal !== null) {
        if (!(options.signal instanceof AbortSignal)) {
          return emitError("INVALID_TYPE", "options.signal: expected AbortSignal");
        }
        signal = options.signal;
      }

      if (options.idGenerator !== undefined && options.idGenerator !== null) {
        if (typeof options.idGenerator !== "function") {
          return emitError("INVALID_TYPE", "options.idGenerator: expected function");
        }
        idGenerator = options.idGenerator;
      }
    }

    // Validate argv
    if (!Array.isArray(argv) || !argv.every((item) => typeof item === "string")) {
      return emitError("INVALID_ARGS", "argv must be an array of strings");
    }

    if (argv.length === 0) {
      return emitError("INVALID_ARGS", "missing command or option", true);
    }

    if (argv.length === 1 && argv[0] === "--version") {
      stdout.write(`${PACKAGE_VERSION}\n`);
      return { exitCode: 0 };
    }

    if (argv.length === 1 && argv[0] === "--help") {
      stdout.write(`${USAGE}\n`);
      return { exitCode: 0 };
    }

    const command = argv[0];
    if (!SUBCOMMANDS.has(command)) {
      return emitError("INVALID_ARGS", `unknown arguments: ${argv.join(" ")}`, true);
    }

    const subArgs = argv.slice(1);
    jsonMode = subArgs.includes("--json");
    const resolvedCwd = path.resolve(cwd);

    // Read-only commands: status & inspect
    if (command === "status" || command === "inspect") {
      const parsed = parseSubcommandFlags(subArgs, {
        session: { type: "string" },
        "state-dir": { type: "string" },
        json: { type: "boolean" },
      });
      if (!parsed.ok) {
        return emitError(parsed.code, parsed.message);
      }
      const sessionId = parsed.values.session;
      if (!sessionId || sessionId.trim().length === 0) {
        return emitError("INVALID_ARGS", `${command}: missing required option --session`);
      }
      const stateDirArg = parsed.values["state-dir"] ?? DEFAULT_STATE_DIR;
      const resolvedStateDir = path.resolve(resolvedCwd, stateDirArg);

      const readRes = await readSession({ stateDir: resolvedStateDir, sessionId });
      if (!readRes.ok) {
        return emitError(readRes.code, readRes.message);
      }
      const session = readRes.value;
      if (command === "status") {
        const statusObj = buildStatusObject(session);
        stdout.write(jsonMode ? `${JSON.stringify(statusObj)}\n` : renderStatusText(statusObj));
      } else {
        const inspectObj = buildInspectObject(session);
        stdout.write(jsonMode ? `${JSON.stringify(inspectObj)}\n` : renderInspectText(session));
      }
      return {
        exitCode: 0,
        verdict: session.verdict,
        sessionId: session.id,
        assessmentId: session.assessmentId,
      };
    }

    // Mutating commands: start, respond, restart
    const mutatingOptionSpec = {
      policy: { type: "string" },
      task: { type: "string" },
      root: { type: "string" },
      "state-dir": { type: "string" },
      session: { type: "string" },
      context: { type: "string", multiple: true },
      json: { type: "boolean" },
      ...(command === "respond" ? { answers: { type: "string" } } : {}),
    };

    const parsed = parseSubcommandFlags(subArgs, mutatingOptionSpec, new Set(["context"]));
    if (!parsed.ok) {
      return emitError(parsed.code, parsed.message);
    }

    const policyPath = parsed.values.policy;
    const taskPath = parsed.values.task;
    const answersPath = parsed.values.answers;
    const rootArg = parsed.values.root;
    const stateDirArg = parsed.values["state-dir"] ?? DEFAULT_STATE_DIR;
    const sessionArg = parsed.values.session;
    const contextArgs = parsed.values.context;

    if (!policyPath || policyPath.trim().length === 0) {
      return emitError("INVALID_ARGS", `${command}: missing required option --policy`);
    }
    if ((command === "start" || command === "restart") && (!taskPath || taskPath.trim().length === 0)) {
      return emitError("INVALID_ARGS", `${command}: missing required option --task`);
    }
    if ((command === "respond" || command === "restart") && (!sessionArg || sessionArg.trim().length === 0)) {
      return emitError("INVALID_ARGS", `${command}: missing required option --session`);
    }
    if (command === "respond" && (!answersPath || answersPath.trim().length === 0)) {
      return emitError("INVALID_ARGS", "respond: missing required option --answers");
    }
    if (command === "respond" && !taskPath && contextArgs && contextArgs.length > 0) {
      return emitError("INVALID_VALUE", "respond: --context requires --task");
    }

    const resolvedStateDir = path.resolve(resolvedCwd, stateDirArg);
    const resolvedRootDir = rootArg !== undefined ? path.resolve(resolvedCwd, rootArg) : resolvedCwd;

    // Load policy first so we have secretValues for redaction on any subsequent error
    const policyRes = await loadPolicyFile(policyPath, { cwd: resolvedCwd });
    if (!policyRes.ok) {
      return emitError(policyRes.code, policyRes.message);
    }
    const policy = policyRes.value;
    secretValues = collectSecretValues(policy, env);

    // Load answers if respond
    let answers = [];
    if (command === "respond") {
      const ansRes = await loadAnswersFile(answersPath, { cwd: resolvedCwd });
      if (!ansRes.ok) {
        return emitError(ansRes.code, ansRes.message);
      }
      answers = ansRes.value;
    }

    // Load task if provided
    let loadedTask = null;
    if (taskPath !== undefined) {
      const taskRes = await loadTaskFile(taskPath, {
        cwd: resolvedCwd,
        rootDir: resolvedRootDir,
        stateDir: resolvedStateDir,
        contextPaths: contextArgs ?? [],
      });
      if (!taskRes.ok) {
        return emitError(taskRes.code, taskRes.message);
      }
      loadedTask = taskRes.value;
    }

    const sessionId = command === "start" ? (sessionArg ?? loadedTask.id) : sessionArg;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      return emitError("INVALID_VALUE", "sessionId must be a non-empty string");
    }

    // Resolve runner (lazy: only constructs configured policy.runner.type)
    const runnerRes = resolveRunner(policy, injectedRunner, env, resolvedCwd);
    if (!runnerRes.ok) {
      return emitError(runnerRes.code, runnerRes.message);
    }
    const runner = runnerRes.value;

    // Execute mutating command under exclusive session lock
    const lockRes = await withSessionLock(
      { stateDir: resolvedStateDir, sessionId },
      async () => {
        let baseSession;
        let taskForRound = loadedTask;

        if (command === "start") {
          const existingRes = await readSession({ stateDir: resolvedStateDir, sessionId });
          if (existingRes.ok) {
            return {
              ok: false,
              code: "SESSION_ALREADY_EXISTS",
              message: `session "${sessionId}" already exists; use respond or restart`,
            };
          }
          if (existingRes.code !== "SESSION_NOT_FOUND") {
            return { ok: false, code: existingRes.code, message: existingRes.message };
          }
          const aidRes = generateAssessmentId(idGenerator);
          if (!aidRes.ok) return aidRes;

          const created = createSession({
            id: sessionId,
            assessmentId: aidRes.value,
            task: taskForRound,
            runnerBinding: runner.binding,
            priorAssessments: [],
          });
          if (!created.ok) return created;
          baseSession = created.value;
        } else if (command === "respond") {
          const existingRes = await readSession({ stateDir: resolvedStateDir, sessionId });
          if (!existingRes.ok) {
            return { ok: false, code: existingRes.code, message: existingRes.message };
          }
          baseSession = existingRes.value;
          if (taskForRound === null) {
            if (baseSession.rounds.length === 0) {
              return {
                ok: false,
                code: "INVALID_SESSION_HISTORY",
                message: "cannot respond without --task when session has no prior rounds",
              };
            }
            taskForRound = baseSession.rounds[baseSession.rounds.length - 1].taskSnapshot;
          }
        } else {
          // restart
          const existingRes = await readSession({ stateDir: resolvedStateDir, sessionId });
          if (!existingRes.ok) {
            return { ok: false, code: existingRes.code, message: existingRes.message };
          }
          const existing = existingRes.value;
          if (taskForRound.id !== existing.taskId) {
            return {
              ok: false,
              code: "TASK_ID_MISMATCH",
              message: `task.id "${taskForRound.id}" does not match existing session taskId "${existing.taskId}"`,
            };
          }
          const aidRes = generateAssessmentId(idGenerator);
          if (!aidRes.ok) return aidRes;
          const newAssessmentId = aidRes.value;
          const usedIds = new Set([
            existing.assessmentId,
            ...existing.priorAssessments.map((p) => p.assessmentId),
          ]);
          if (usedIds.has(newAssessmentId)) {
            return {
              ok: false,
              code: "DUPLICATE_ASSESSMENT_ID",
              message: `generated assessmentId "${newAssessmentId}" collides with an existing assessment`,
            };
          }
          const priorAssessments = [
            ...existing.priorAssessments,
            {
              assessmentId: existing.assessmentId,
              revision: existing.revision,
              verdict: existing.verdict,
            },
          ];
          const created = createSession({
            id: sessionId,
            assessmentId: newAssessmentId,
            task: taskForRound,
            runnerBinding: runner.binding,
            priorAssessments,
          });
          if (!created.ok) return created;
          baseSession = created.value;
        }

        const prepRes = prepareReview({
          session: baseSession,
          task: taskForRound,
          policy,
          runnerBinding: runner.binding,
          answers,
        });
        if (!prepRes.ok) return prepRes;

        if (signal?.aborted) {
          return { ok: false, code: "RUNNER_ABORTED", message: "operation aborted before runner start" };
        }

        let runRes;
        try {
          runRes = await runner.run(prepRes.value, { signal });
        } catch (err) {
          if (signal?.aborted) {
            return {
              ok: false,
              code: "RUNNER_ABORTED",
              message: "operation aborted during runner execution; session not modified",
            };
          }
          return {
            ok: false,
            code: "RUNNER_ERROR",
            message: `runner threw: ${safeErrorMessage(err, "unknown error")}`,
          };
        }

        if (signal?.aborted) {
          return {
            ok: false,
            code: "RUNNER_ABORTED",
            message: "operation aborted after runner resolved; session not modified",
          };
        }

        if (
          !isPlainObject(runRes) ||
          typeof runRes.ok !== "boolean" ||
          (runRes.ok && !Object.prototype.hasOwnProperty.call(runRes, "value"))
        ) {
          return {
            ok: false,
            code: "RUNNER_ERROR",
            message: "runner returned malformed result object",
          };
        }

        if (!runRes.ok) {
          return {
            ok: false,
            code: typeof runRes.code === "string" && runRes.code.length > 0 ? runRes.code : "RUNNER_ERROR",
            message: typeof runRes.message === "string" ? runRes.message : "runner failed",
          };
        }

        if (containsSecret(runRes.value, secretValues)) {
          return {
            ok: false,
            code: "SECRET_LEAK_REFUSED",
            message: "challenger response echoed a configured secret; refusing to persist",
          };
        }

        const applyRes = applyReview({
          session: baseSession,
          task: taskForRound,
          policy,
          runnerBinding: runner.binding,
          answers,
          response: runRes.value,
        });
        if (!applyRes.ok) return applyRes;

        const { session: nextSession, verdict, openBlockers } = applyRes.value;

        // Write order: (1) authoritative session.json, (2) report.json, (3) report.txt
        const saveRes = await writeSession({ stateDir: resolvedStateDir, session: nextSession });
        if (!saveRes.ok) return saveRes;

        const reportObj = buildReportObject(
          nextSession,
          openBlockers,
          runRes.value.summary,
          secretValues,
        );
        const reportJsonText = `${JSON.stringify(reportObj, null, 2)}\n`;
        const reportTxtText = renderReportText(reportObj);

        const repJsonRes = await writeSessionReport({
          stateDir: resolvedStateDir,
          sessionId: nextSession.id,
          filename: "report.json",
          content: reportJsonText,
        });
        if (!repJsonRes.ok) {
          return {
            ok: false,
            code: repJsonRes.code,
            message: `session.json was saved, but writing report.json failed: ${repJsonRes.message}`,
          };
        }

        const repTxtRes = await writeSessionReport({
          stateDir: resolvedStateDir,
          sessionId: nextSession.id,
          filename: "report.txt",
          content: reportTxtText,
        });
        if (!repTxtRes.ok) {
          return {
            ok: false,
            code: repTxtRes.code,
            message: `session.json was saved, but writing report.txt failed: ${repTxtRes.message}`,
          };
        }

        return {
          ok: true,
          value: {
            session: nextSession,
            verdict,
            reportObj,
            reportTxtText,
          },
        };
      },
    );

    if (!lockRes.ok) {
      return emitError(lockRes.code, lockRes.message);
    }

    const inner = lockRes.value;
    if (!inner.ok) {
      return emitError(inner.code, inner.message);
    }

    const { session: finalSession, verdict, reportObj, reportTxtText } = inner.value;
    stdout.write(jsonMode ? `${JSON.stringify(reportObj)}\n` : reportTxtText);

    return {
      exitCode: verdictToExitCode(verdict),
      verdict,
      sessionId: finalSession.id,
      assessmentId: finalSession.assessmentId,
    };
  } catch (err) {
    return emitError("UNEXPECTED_ERROR", safeErrorMessage(err, "unexpected error"));
  }
}
