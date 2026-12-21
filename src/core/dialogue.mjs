import {
  SCHEMA_VERSION,
  validateAnswer,
  validateChallengerResponse,
  validatePolicy,
  validateRunnerBinding,
  validateSession,
  validateTaskSnapshot,
} from "./schemas.mjs";

const INTERNAL_SOURCE_LOCATION_PATTERN = /[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+:\d+/;

const CREATE_SESSION_KEYS = new Set([
  "id",
  "assessmentId",
  "task",
  "runnerBinding",
  "priorAssessments",
]);
const PREPARE_REVIEW_KEYS = new Set(["session", "task", "policy", "runnerBinding", "answers"]);
const APPLY_REVIEW_KEYS = new Set([
  "session",
  "task",
  "policy",
  "runnerBinding",
  "answers",
  "response",
]);

function buildChallengerResponseSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["version", "summary", "findings", "resolutions"],
    properties: {
      version: { type: "integer", const: 1 },
      summary: { type: "string" },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "severity", "quote", "evidence", "consequence"],
          properties: {
            id: { type: "string", minLength: 1 },
            severity: { type: "string", enum: ["blocking", "advisory"] },
            quote: { type: "string", minLength: 1 },
            evidence: { type: "string", minLength: 1 },
            consequence: { type: "string", minLength: 1 },
            needsHumanDecision: { type: "boolean" },
            dimension: { type: "string", minLength: 1 },
            confidence: { type: "string", enum: ["high", "medium", "low"] },
          },
        },
      },
      resolutions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["findingId", "status", "note"],
          properties: {
            findingId: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["resolved", "upheld", "withdrawn"] },
            note: { type: "string", minLength: 1 },
          },
        },
      },
    },
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value);
    const values = Object.values(value);
    for (let i = 0; i < values.length; i += 1) {
      deepFreeze(values[i]);
    }
  }
  return value;
}

export const CHALLENGER_RESPONSE_SCHEMA = deepFreeze(buildChallengerResponseSchema());

function ok(value) {
  return { ok: true, value };
}

function fail(code, message) {
  return { ok: false, code, message };
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkUnknownProperties(obj, allowedKeys, path) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PROPERTY", `${path}.${key}: unknown property "${key}"`);
    }
  }
  return null;
}

function readField(obj, key, path, required) {
  const fieldPath = `${path}.${key}`;
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc) {
    if (required) {
      return fail("MISSING_FIELD", `${fieldPath}: missing required field`);
    }
    return { ok: true, present: false, value: undefined };
  }
  if (!desc.enumerable) {
    if (required) {
      return fail("MISSING_FIELD", `${fieldPath}: missing required field`);
    }
    if (!Object.hasOwn(desc, "value")) {
      return fail("INVALID_TYPE", `${fieldPath}: accessor properties are not allowed`);
    }
    return { ok: true, present: false, value: undefined };
  }
  if (!Object.hasOwn(desc, "value")) {
    return fail("INVALID_TYPE", `${fieldPath}: accessor properties are not allowed`);
  }
  if (desc.value === undefined) {
    if (required) {
      return fail("MISSING_FIELD", `${fieldPath}: missing required field`);
    }
    return { ok: true, present: false, value: undefined };
  }
  return { ok: true, present: true, value: desc.value };
}

function validateAnswersList(raw, path) {
  if (!Array.isArray(raw)) {
    return fail("INVALID_TYPE", `${path}: expected array`);
  }
  const lenDesc = Object.getOwnPropertyDescriptor(raw, "length");
  if (
    !lenDesc ||
    !Object.hasOwn(lenDesc, "value") ||
    typeof lenDesc.value !== "number" ||
    !Number.isInteger(lenDesc.value) ||
    lenDesc.value < 0 ||
    lenDesc.value > 0xffffffff
  ) {
    return fail("INVALID_TYPE", `${path}: expected array with valid integer length`);
  }
  const len = lenDesc.value;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (!desc || !desc.enumerable) {
      return fail("INVALID_TYPE", `${path}[${i}]: sparse or non-enumerable array elements are not allowed`);
    }
    if (!Object.hasOwn(desc, "value")) {
      return fail("INVALID_TYPE", `${path}[${i}]: accessor properties are not allowed`);
    }
    const res = validateAnswer(desc.value);
    if (!res.ok) {
      return fail(res.code, `${path}[${i}]: ${res.message}`);
    }
    out[i] = res.value;
  }
  return ok(out);
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n?/g, "\n");
}

function collectTaskLines(taskSnapshot) {
  const lines = [];
  const pushLines = (text) => {
    const parts = normalizeLineEndings(text).split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      lines.push(parts[i]);
    }
  };
  pushLines(taskSnapshot.title);
  pushLines(taskSnapshot.body);
  for (let i = 0; i < taskSnapshot.contextFiles.length; i += 1) {
    pushLines(taskSnapshot.contextFiles[i].content);
  }
  return lines;
}

function computeChangedText(prevSnapshot, currSnapshot) {
  const prevLines = new Set(collectTaskLines(prevSnapshot));
  const currLines = collectTaskLines(currSnapshot);
  const changed = [];
  for (let i = 0; i < currLines.length; i += 1) {
    const line = currLines[i];
    if (line.length > 0 && !prevLines.has(line)) {
      changed.push(line);
    }
  }
  return changed;
}

function cloneFinding(finding) {
  const copy = {
    id: finding.id,
    severity: finding.severity,
    quote: finding.quote,
    evidence: finding.evidence,
    consequence: finding.consequence,
  };
  if (Object.hasOwn(finding, "needsHumanDecision")) {
    copy.needsHumanDecision = finding.needsHumanDecision;
  }
  if (Object.hasOwn(finding, "dimension")) {
    copy.dimension = finding.dimension;
  }
  if (Object.hasOwn(finding, "confidence")) {
    copy.confidence = finding.confidence;
  }
  return copy;
}

function cloneAnswer(answer) {
  const copy = {
    findingId: answer.findingId,
    disposition: answer.disposition,
    explanation: answer.explanation,
  };
  if (Object.hasOwn(answer, "citation")) {
    copy.citation = {
      path: answer.citation.path,
      quote: answer.citation.quote,
    };
  }
  if (Object.hasOwn(answer, "humanDecision")) {
    copy.humanDecision = {
      question: answer.humanDecision.question,
      options: [...answer.humanDecision.options],
      default: answer.humanDecision.default,
    };
  }
  return copy;
}

function buildInstructions(round, priorOpenBlockers, seenFindingIds, dimensions) {
  const lines = [
    "Review the task snapshot and return a single JSON object matching responseSchema (version: 1, summary, findings, resolutions).",
  ];
  if (round === 1) {
    lines.push("Every finding id must be unique within this response.");
    lines.push("On round 1, resolutions must be an empty array [].");
  } else {
    const avoidIds = JSON.stringify(Array.from(seenFindingIds));
    const openIds = JSON.stringify(priorOpenBlockers.map((f) => f.id));
    lines.push(
      `Every finding id must be unique and must not reuse any prior finding id (prior finding ids: ${avoidIds}).`,
    );
    lines.push(
      `On round ${round}, resolutions must contain exactly one entry (resolved, upheld, or withdrawn) for every open blocking finding id (open blocker ids: ${openIds}).`,
    );
    lines.push(
      `On round ${round}, any new finding with severity "blocking" must quote text appearing verbatim in changedText.`,
    );
  }
  if (Array.isArray(dimensions) && dimensions.length > 0) {
    lines.push(`Every blocking finding must include a dimension from: ${dimensions.join(", ")}.`);
  }
  return lines.join("\n");
}

function runPreChecks(input, allowedKeys, fnName, requireResponse) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", `${fnName}: expected plain object input`);
  }
  const unknownErr = checkUnknownProperties(input, allowedKeys, fnName);
  if (unknownErr) return unknownErr;

  const sessionField = readField(input, "session", fnName, true);
  if (!sessionField.ok) return sessionField;
  const sessionRes = validateSession(sessionField.value);
  if (!sessionRes.ok) return sessionRes;
  const session = sessionRes.value;

  const taskField = readField(input, "task", fnName, true);
  if (!taskField.ok) return taskField;
  const taskRes = validateTaskSnapshot(taskField.value);
  if (!taskRes.ok) return taskRes;
  const task = taskRes.value;

  const policyField = readField(input, "policy", fnName, true);
  if (!policyField.ok) return policyField;
  const policyRes = validatePolicy(policyField.value);
  if (!policyRes.ok) return policyRes;
  const policy = policyRes.value;

  const bindingField = readField(input, "runnerBinding", fnName, true);
  if (!bindingField.ok) return bindingField;
  const bindingRes = validateRunnerBinding(bindingField.value);
  if (!bindingRes.ok) return bindingRes;
  const runnerBinding = bindingRes.value;

  const answersField = readField(input, "answers", fnName, false);
  if (!answersField.ok) return answersField;
  let answers = [];
  if (answersField.present) {
    const answersRes = validateAnswersList(answersField.value, `${fnName}.answers`);
    if (!answersRes.ok) return answersRes;
    answers = answersRes.value;
  }

  let response = null;
  if (requireResponse) {
    const respField = readField(input, "response", fnName, true);
    if (!respField.ok) return respField;
    const respRes = validateChallengerResponse(respField.value);
    if (!respRes.ok) return respRes;
    response = respRes.value;
  }

  // 2. SESSION_TERMINAL
  if (session.verdict !== "in-progress") {
    return fail(
      "SESSION_TERMINAL",
      `session "${session.id}" is already terminal with verdict "${session.verdict}"`,
    );
  }

  // 3. RUNNER_BINDING_MISMATCH
  if (
    runnerBinding.type !== session.runnerBinding.type ||
    runnerBinding.identityDigest !== session.runnerBinding.identityDigest ||
    policy.runner.type !== runnerBinding.type
  ) {
    return fail(
      "RUNNER_BINDING_MISMATCH",
      "runnerBinding does not match session.runnerBinding or policy.runner.type",
    );
  }

  // 4. TASK_ID_MISMATCH
  if (task.id !== session.taskId) {
    return fail(
      "TASK_ID_MISMATCH",
      `task.id "${task.id}" does not match session.taskId "${session.taskId}"`,
    );
  }

  // 5. INVALID_SESSION_HISTORY
  const seenFindingIds = new Set();
  let openBlockers = [];
  for (let i = 0; i < session.rounds.length; i += 1) {
    const r = session.rounds[i];
    if (r.round !== i + 1) {
      return fail(
        "INVALID_SESSION_HISTORY",
        `rounds[${i}].round expected ${i + 1}, got ${r.round}`,
      );
    }
    if (r.taskSnapshot.id !== session.taskId) {
      return fail(
        "INVALID_SESSION_HISTORY",
        `rounds[${i}].taskSnapshot.id "${r.taskSnapshot.id}" does not match session.taskId`,
      );
    }
    if (r.revision !== r.taskSnapshot.revision) {
      return fail(
        "INVALID_SESSION_HISTORY",
        `rounds[${i}].revision does not match rounds[${i}].taskSnapshot.revision`,
      );
    }
    if (i === 0 && (r.answers.length > 0 || r.resolutions.length > 0)) {
      return fail(
        "INVALID_SESSION_HISTORY",
        "rounds[0] must not contain answers or resolutions",
      );
    }
    for (let j = 0; j < r.findings.length; j += 1) {
      const f = r.findings[j];
      if (seenFindingIds.has(f.id)) {
        return fail(
          "INVALID_SESSION_HISTORY",
          `duplicate finding id "${f.id}" in rounds[${i}]`,
        );
      }
      seenFindingIds.add(f.id);
    }
    if (i > 0) {
      const prevOpenIds = new Set(openBlockers.map((f) => f.id));
      const resStatusById = new Map();
      for (let j = 0; j < r.resolutions.length; j += 1) {
        const res = r.resolutions[j];
        if (resStatusById.has(res.findingId)) {
          return fail(
            "INVALID_SESSION_HISTORY",
            `duplicate resolution for "${res.findingId}" in rounds[${i}]`,
          );
        }
        if (!prevOpenIds.has(res.findingId)) {
          return fail(
            "INVALID_SESSION_HISTORY",
            `resolution references unknown open blocker "${res.findingId}" in rounds[${i}]`,
          );
        }
        resStatusById.set(res.findingId, res.status);
      }
      for (let j = 0; j < openBlockers.length; j += 1) {
        if (!resStatusById.has(openBlockers[j].id)) {
          return fail(
            "INVALID_SESSION_HISTORY",
            `missing resolution for open blocker "${openBlockers[j].id}" in rounds[${i}]`,
          );
        }
      }
      const upheld = openBlockers.filter((f) => resStatusById.get(f.id) === "upheld");
      const newBlockers = r.findings.filter((f) => f.severity === "blocking");
      openBlockers = [...upheld, ...newBlockers];
    } else {
      openBlockers = r.findings.filter((f) => f.severity === "blocking");
    }
  }
  if (
    session.rounds.length > 0 &&
    session.revision !== session.rounds[session.rounds.length - 1].revision
  ) {
    return fail(
      "INVALID_SESSION_HISTORY",
      "session.revision does not match the last completed round revision",
    );
  }

  // 6. MAX_ROUNDS_EXCEEDED
  if (session.rounds.length >= policy.maxRounds) {
    return fail(
      "MAX_ROUNDS_EXCEEDED",
      `session already completed ${session.rounds.length} rounds (policy.maxRounds=${policy.maxRounds})`,
    );
  }

  // 7. Answers validation
  if (session.rounds.length === 0 && answers.length > 0) {
    return fail("UNEXPECTED_ANSWERS", "answers are not allowed on round 1");
  }
  const priorOpenIds = new Set(openBlockers.map((f) => f.id));
  const seenAnswerIds = new Set();
  for (let i = 0; i < answers.length; i += 1) {
    const ans = answers[i];
    if (seenAnswerIds.has(ans.findingId)) {
      return fail("DUPLICATE_ANSWER", `duplicate answer for findingId "${ans.findingId}"`);
    }
    seenAnswerIds.add(ans.findingId);
  }
  for (let i = 0; i < answers.length; i += 1) {
    const ans = answers[i];
    if (!priorOpenIds.has(ans.findingId)) {
      return fail("UNKNOWN_FINDING_ID", `answer references unknown open blocker "${ans.findingId}"`);
    }
  }
  if (session.rounds.length > 0) {
    for (let i = 0; i < openBlockers.length; i += 1) {
      if (!seenAnswerIds.has(openBlockers[i].id)) {
        return fail("MISSING_ANSWER", `missing answer for open blocker "${openBlockers[i].id}"`);
      }
    }
  }

  // Policy answer guards (after coverage checks, before citation resolution)
  if (session.rounds.length > 0 && policy.requireRevisionChangeOnAccept === true) {
    const lastRevision = session.rounds[session.rounds.length - 1].revision;
    if (task.revision === lastRevision) {
      for (let i = 0; i < answers.length; i += 1) {
        if (answers[i].disposition === "accepted") {
          return fail(
            "UNCHANGED_TASK_ON_ACCEPT",
            `answer for "${answers[i].findingId}" is "accepted", but task.revision did not change from "${lastRevision}"`,
          );
        }
      }
    }
  }

  if (session.rounds.length > 0 && policy.requireSourceCitation === true) {
    for (let i = 0; i < answers.length; i += 1) {
      const ans = answers[i];
      if (
        ans.disposition === "rejected" &&
        !Object.hasOwn(ans, "citation") &&
        !INTERNAL_SOURCE_LOCATION_PATTERN.test(ans.explanation)
      ) {
        return fail(
          "MISSING_SOURCE_CITATION",
          `rejected answer for "${ans.findingId}" requires either a structured citation or a file:line source reference in explanation`,
        );
      }
    }
  }

  // Citation resolution
  const contextByPath = new Map();
  for (let i = 0; i < task.contextFiles.length; i += 1) {
    contextByPath.set(task.contextFiles[i].path, task.contextFiles[i].content);
  }
  const taskTarget = normalizeLineEndings(`${task.title}\n${task.body}`);
  for (let i = 0; i < answers.length; i += 1) {
    const ans = answers[i];
    if (!Object.hasOwn(ans, "citation")) {
      continue;
    }
    const { path: citPath, quote: citQuote } = ans.citation;
    let normalizedTarget;
    if (citPath === "task") {
      normalizedTarget = taskTarget;
    } else if (contextByPath.has(citPath)) {
      normalizedTarget = normalizeLineEndings(contextByPath.get(citPath));
    } else {
      return fail(
        "UNRESOLVABLE_CITATION",
        `citation path "${citPath}" does not exist in current taskSnapshot`,
      );
    }
    if (!normalizedTarget.includes(normalizeLineEndings(citQuote))) {
      return fail(
        "UNRESOLVABLE_CITATION",
        `citation quote not found in "${citPath}" at current revision`,
      );
    }
  }

  return ok({
    session,
    task,
    policy,
    runnerBinding,
    answers,
    response,
    seenFindingIds,
    priorOpenBlockers: openBlockers,
  });
}

function createSessionInternal(input) {
  if (!isPlainObject(input)) {
    return fail("INVALID_TYPE", "createSession: expected plain object input");
  }
  const unknownErr = checkUnknownProperties(input, CREATE_SESSION_KEYS, "createSession");
  if (unknownErr) return unknownErr;

  const idField = readField(input, "id", "createSession", true);
  if (!idField.ok) return idField;

  const assessmentIdField = readField(input, "assessmentId", "createSession", true);
  if (!assessmentIdField.ok) return assessmentIdField;

  const taskField = readField(input, "task", "createSession", true);
  if (!taskField.ok) return taskField;
  const taskRes = validateTaskSnapshot(taskField.value);
  if (!taskRes.ok) return taskRes;

  const bindingField = readField(input, "runnerBinding", "createSession", true);
  if (!bindingField.ok) return bindingField;
  const bindingRes = validateRunnerBinding(bindingField.value);
  if (!bindingRes.ok) return bindingRes;

  const priorField = readField(input, "priorAssessments", "createSession", false);
  if (!priorField.ok) return priorField;

  return validateSession({
    version: SCHEMA_VERSION,
    id: idField.value,
    assessmentId: assessmentIdField.value,
    taskId: taskRes.value.id,
    revision: taskRes.value.revision,
    runnerBinding: bindingRes.value,
    rounds: [],
    priorAssessments: priorField.present && priorField.value !== null ? priorField.value : [],
    verdict: "in-progress",
  });
}

function prepareReviewInternal(input) {
  const pre = runPreChecks(input, PREPARE_REVIEW_KEYS, "prepareReview", false);
  if (!pre.ok) return pre;

  const { session, task, policy, answers, seenFindingIds, priorOpenBlockers } = pre.value;
  const nextRound = session.rounds.length + 1;
  const changedText =
    nextRound === 1
      ? []
      : computeChangedText(session.rounds[session.rounds.length - 1].taskSnapshot, task);

  const priorRounds = session.rounds.map((r, index) => {
    const roundAnswers =
      index < session.rounds.length - 1 ? session.rounds[index + 1].answers : answers;
    return {
      round: r.round,
      revision: r.revision,
      findings: r.findings.map(cloneFinding),
      answers: roundAnswers.map(cloneAnswer),
    };
  });

  return ok({
    version: SCHEMA_VERSION,
    round: nextRound,
    instructions: buildInstructions(
      nextRound,
      priorOpenBlockers,
      seenFindingIds,
      policy.dimensions,
    ),
    policyRules: [...policy.rules],
    task,
    changedText,
    priorRounds,
    responseSchema: buildChallengerResponseSchema(),
  });
}

function applyReviewInternal(input) {
  const pre = runPreChecks(input, APPLY_REVIEW_KEYS, "applyReview", true);
  if (!pre.ok) return pre;

  const { session, task, policy, answers, response, seenFindingIds, priorOpenBlockers } = pre.value;
  const nextRound = session.rounds.length + 1;

  // 1. DUPLICATE_FINDING_ID
  const newFindingIds = new Set();
  for (let i = 0; i < response.findings.length; i += 1) {
    const f = response.findings[i];
    if (newFindingIds.has(f.id) || seenFindingIds.has(f.id)) {
      return fail("DUPLICATE_FINDING_ID", `duplicate or reused finding id "${f.id}"`);
    }
    newFindingIds.add(f.id);
  }

  // 2. DUPLICATE_RESOLUTION
  const resStatusById = new Map();
  for (let i = 0; i < response.resolutions.length; i += 1) {
    const res = response.resolutions[i];
    if (resStatusById.has(res.findingId)) {
      return fail("DUPLICATE_RESOLUTION", `duplicate resolution for findingId "${res.findingId}"`);
    }
    resStatusById.set(res.findingId, res.status);
  }

  // 3. UNKNOWN_FINDING_ID
  const priorOpenIds = new Set(priorOpenBlockers.map((f) => f.id));
  for (let i = 0; i < response.resolutions.length; i += 1) {
    const res = response.resolutions[i];
    if (!priorOpenIds.has(res.findingId)) {
      return fail(
        "UNKNOWN_FINDING_ID",
        `resolution references unknown open blocker "${res.findingId}"`,
      );
    }
  }

  // 4. MISSING_RESOLUTION
  if (nextRound > 1) {
    for (let i = 0; i < priorOpenBlockers.length; i += 1) {
      if (!resStatusById.has(priorOpenBlockers[i].id)) {
        return fail(
          "MISSING_RESOLUTION",
          `missing resolution for open blocker "${priorOpenBlockers[i].id}"`,
        );
      }
    }
  }

  // 4b. INVALID_FINDING_DIMENSION (blocking findings only)
  if (Array.isArray(policy.dimensions) && policy.dimensions.length > 0) {
    const allowedDims = new Set(policy.dimensions);
    for (let i = 0; i < response.findings.length; i += 1) {
      const f = response.findings[i];
      if (f.severity === "blocking") {
        if (!Object.hasOwn(f, "dimension") || !allowedDims.has(f.dimension)) {
          return fail(
            "INVALID_FINDING_DIMENSION",
            `blocking finding "${f.id}" must include a dimension from [${policy.dimensions.join(", ")}]`,
          );
        }
      }
    }
  }

  // 5. DISALLOWED_NEW_BLOCKER
  if (nextRound > 1) {
    const changedText = computeChangedText(
      session.rounds[session.rounds.length - 1].taskSnapshot,
      task,
    );
    const changedBlock = changedText.join("\n");
    for (let i = 0; i < response.findings.length; i += 1) {
      const f = response.findings[i];
      if (f.severity === "blocking" && !changedBlock.includes(normalizeLineEndings(f.quote))) {
        return fail(
          "DISALLOWED_NEW_BLOCKER",
          `new blocking finding "${f.id}" quotes text not present in changedText`,
        );
      }
    }
  }

  // 6. Open blockers & verdict
  const upheldPriorBlockers = priorOpenBlockers.filter(
    (f) => resStatusById.get(f.id) === "upheld",
  );
  const newBlockers = response.findings.filter((f) => f.severity === "blocking");
  const openBlockers = [...upheldPriorBlockers, ...newBlockers].map(cloneFinding);

  const hasHumanDecision =
    response.findings.some((f) => f.needsHumanDecision === true) ||
    answers.some((a) => a.disposition === "human-decision");

  let verdict;
  if (openBlockers.length === 0 && !hasHumanDecision) {
    verdict = "ready";
  } else if (hasHumanDecision) {
    verdict = "needs-input";
  } else if (nextRound >= policy.maxRounds) {
    verdict = "needs-input";
  } else {
    verdict = "in-progress";
  }

  // 7. Build updated session
  const updatedSession = {
    ...session,
    revision: task.revision,
    rounds: [
      ...session.rounds,
      {
        round: nextRound,
        revision: task.revision,
        taskSnapshot: task,
        findings: response.findings,
        answers,
        resolutions: response.resolutions,
      },
    ],
    verdict,
  };

  return ok({
    session: updatedSession,
    verdict,
    openBlockers,
  });
}

function runSafely(fn, input) {
  try {
    return fn(input);
  } catch {
    return fail("INVALID_TYPE", "unexpected input error");
  }
}

export function createSession(input) {
  return runSafely(createSessionInternal, input);
}

export function prepareReview(input) {
  return runSafely(prepareReviewInternal, input);
}

export function applyReview(input) {
  return runSafely(applyReviewInternal, input);
}
