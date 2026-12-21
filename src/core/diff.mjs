export const MAX_LINE_PAIRS = 4_000_000;

const MAX_CONTEXT_LINES = 1000;
const DIFF_LINES_KEYS = new Set(["maxLinePairs"]);
const UNIFIED_DIFF_KEYS = new Set(["maxLinePairs", "contextLines", "beforeLabel", "afterLabel"]);
const ADDED_TEXT_KEYS = new Set(["maxLinePairs"]);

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

function checkUnknownKeys(obj, allowedKeys, context) {
  const names = Object.getOwnPropertyNames(obj);
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i];
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PROPERTY", `${context}.${key}: unknown property "${key}"`);
    }
  }
  const symbols = Object.getOwnPropertySymbols(obj);
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i];
    if (Object.prototype.propertyIsEnumerable.call(obj, sym)) {
      return fail("UNKNOWN_PROPERTY", `${context}[${String(sym)}]: unknown symbol property`);
    }
  }
  return null;
}

function readOption(obj, key, context) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !desc.enumerable) {
    return { ok: true, present: false, value: undefined };
  }
  if (typeof desc.get === "function" || typeof desc.set === "function") {
    return fail("INVALID_TYPE", `${context}.${key}: getter/setter properties are not allowed`);
  }
  if (desc.value === undefined || desc.value === null) {
    return { ok: true, present: false, value: undefined };
  }
  return { ok: true, present: true, value: desc.value };
}

function validateMaxLinePairs(optRes, context) {
  if (!optRes.ok) return optRes;
  if (!optRes.present) return ok(MAX_LINE_PAIRS);
  const val = optRes.value;
  if (typeof val !== "number") {
    return fail("INVALID_TYPE", `${context}.maxLinePairs: expected integer`);
  }
  if (!Number.isSafeInteger(val) || val < 0 || val > MAX_LINE_PAIRS) {
    return fail(
      "INVALID_VALUE",
      `${context}.maxLinePairs: must be an integer between 0 and ${MAX_LINE_PAIRS}`,
    );
  }
  return ok(val);
}

function validateContextLines(optRes, context) {
  if (!optRes.ok) return optRes;
  if (!optRes.present) return ok(2);
  const val = optRes.value;
  if (typeof val !== "number") {
    return fail("INVALID_TYPE", `${context}.contextLines: expected integer`);
  }
  if (!Number.isSafeInteger(val) || val < 0 || val > MAX_CONTEXT_LINES) {
    return fail(
      "INVALID_VALUE",
      `${context}.contextLines: must be an integer between 0 and ${MAX_CONTEXT_LINES}`,
    );
  }
  return ok(val);
}

function validateLabel(optRes, key, defaultValue, context) {
  if (!optRes.ok) return optRes;
  if (!optRes.present) return ok(defaultValue);
  const val = optRes.value;
  if (typeof val !== "string") {
    return fail("INVALID_TYPE", `${context}.${key}: expected non-empty string`);
  }
  if (val.trim().length === 0 || val.includes("\n") || val.includes("\r")) {
    return fail(
      "INVALID_VALUE",
      `${context}.${key}: must be a single-line string with non-whitespace characters`,
    );
  }
  return ok(val);
}

function computeDiffLines(before, after, maxLinePairs) {
  const a = before.split("\n");
  const b = after.split("\n");

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > maxLinePairs) {
    return fail(
      "DIFF_TOO_LARGE",
      `line diff size (${midA.length} x ${midB.length}) exceeds maxLinePairs (${maxLinePairs})`,
    );
  }

  const lcs = Array.from({ length: midA.length + 1 }, () => new Uint32Array(midB.length + 1));
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) {
        lcs[i][j] = lcs[i + 1][j + 1] + 1;
      } else {
        lcs[i][j] = lcs[i + 1][j] >= lcs[i][j + 1] ? lcs[i + 1][j] : lcs[i][j + 1];
      }
    }
  }

  const middle = [];
  let i = 0;
  let j = 0;
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
      middle.push([" ", midA[i]]);
      i += 1;
      j += 1;
    } else if (j < midB.length && (i === midA.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      middle.push(["+", midB[j]]);
      j += 1;
    } else {
      middle.push(["-", midA[i]]);
      i += 1;
    }
  }

  const out = [];
  for (let k = 0; k < start; k += 1) {
    out.push([" ", a[k]]);
  }
  for (let k = 0; k < middle.length; k += 1) {
    out.push(middle[k]);
  }
  for (let k = endA; k < a.length; k += 1) {
    out.push([" ", a[k]]);
  }
  return ok(out);
}

export function diffLines(before, after, options) {
  try {
    if (typeof before !== "string") {
      return fail("INVALID_TYPE", "diffLines.before: expected string");
    }
    if (typeof after !== "string") {
      return fail("INVALID_TYPE", "diffLines.after: expected string");
    }

    let maxLinePairs = MAX_LINE_PAIRS;
    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "diffLines.options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, DIFF_LINES_KEYS, "diffLines.options");
      if (unknownErr) return unknownErr;

      const maxRes = validateMaxLinePairs(
        readOption(options, "maxLinePairs", "diffLines.options"),
        "diffLines.options",
      );
      if (!maxRes.ok) return maxRes;
      maxLinePairs = maxRes.value;
    }

    return computeDiffLines(before, after, maxLinePairs);
  } catch {
    return fail("INVALID_TYPE", "unexpected input error");
  }
}

export function unifiedDiff(before, after, options) {
  try {
    if (typeof before !== "string") {
      return fail("INVALID_TYPE", "unifiedDiff.before: expected string");
    }
    if (typeof after !== "string") {
      return fail("INVALID_TYPE", "unifiedDiff.after: expected string");
    }

    let maxLinePairs = MAX_LINE_PAIRS;
    let contextLines = 2;
    let beforeLabel = "--- reviewed";
    let afterLabel = "+++ current";

    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "unifiedDiff.options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, UNIFIED_DIFF_KEYS, "unifiedDiff.options");
      if (unknownErr) return unknownErr;

      const maxRes = validateMaxLinePairs(
        readOption(options, "maxLinePairs", "unifiedDiff.options"),
        "unifiedDiff.options",
      );
      if (!maxRes.ok) return maxRes;
      maxLinePairs = maxRes.value;

      const ctxRes = validateContextLines(
        readOption(options, "contextLines", "unifiedDiff.options"),
        "unifiedDiff.options",
      );
      if (!ctxRes.ok) return ctxRes;
      contextLines = ctxRes.value;

      const beforeRes = validateLabel(
        readOption(options, "beforeLabel", "unifiedDiff.options"),
        "beforeLabel",
        "--- reviewed",
        "unifiedDiff.options",
      );
      if (!beforeRes.ok) return beforeRes;
      beforeLabel = beforeRes.value;

      const afterRes = validateLabel(
        readOption(options, "afterLabel", "unifiedDiff.options"),
        "afterLabel",
        "+++ current",
        "unifiedDiff.options",
      );
      if (!afterRes.ok) return afterRes;
      afterLabel = afterRes.value;
    }

    const diffRes = computeDiffLines(before, after, maxLinePairs);
    if (!diffRes.ok) return diffRes;

    const lines = diffRes.value;
    const keep = new Uint8Array(lines.length);
    let dist = contextLines + 1;
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (lines[idx][0] !== " ") {
        dist = 0;
      } else if (dist <= contextLines) {
        dist += 1;
      }
      if (dist <= contextLines) {
        keep[idx] = 1;
      }
    }
    dist = contextLines + 1;
    for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
      if (lines[idx][0] !== " ") {
        dist = 0;
      } else if (dist <= contextLines) {
        dist += 1;
      }
      if (dist <= contextLines) {
        keep[idx] = 1;
      }
    }

    const out = [beforeLabel, afterLabel];
    let previous = -2;
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (keep[idx] === 0) continue;
      if (idx !== previous + 1) {
        out.push("@@");
      }
      out.push(`${lines[idx][0]}${lines[idx][1]}`);
      previous = idx;
    }
    return ok(out.join("\n"));
  } catch {
    return fail("INVALID_TYPE", "unexpected input error");
  }
}

export function addedText(before, after, options) {
  try {
    if (typeof before !== "string") {
      return fail("INVALID_TYPE", "addedText.before: expected string");
    }
    if (typeof after !== "string") {
      return fail("INVALID_TYPE", "addedText.after: expected string");
    }

    let maxLinePairs = MAX_LINE_PAIRS;
    if (options !== undefined && options !== null) {
      if (!isPlainObject(options)) {
        return fail("INVALID_TYPE", "addedText.options: expected plain object");
      }
      const unknownErr = checkUnknownKeys(options, ADDED_TEXT_KEYS, "addedText.options");
      if (unknownErr) return unknownErr;

      const maxRes = validateMaxLinePairs(
        readOption(options, "maxLinePairs", "addedText.options"),
        "addedText.options",
      );
      if (!maxRes.ok) return maxRes;
      maxLinePairs = maxRes.value;
    }

    const diffRes = computeDiffLines(before, after, maxLinePairs);
    if (!diffRes.ok) return diffRes;

    const added = [];
    for (let i = 0; i < diffRes.value.length; i += 1) {
      if (diffRes.value[i][0] === "+") {
        added.push(diffRes.value[i][1]);
      }
    }
    return ok(added.join("\n").trim());
  } catch {
    return fail("INVALID_TYPE", "unexpected input error");
  }
}
