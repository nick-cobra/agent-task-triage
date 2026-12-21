import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_LINE_PAIRS, addedText, diffLines, unifiedDiff } from "../src/index.mjs";

describe("pure zero-I/O bounded line-level LCS diff helpers", () => {
  it("re-exports MAX_LINE_PAIRS, diffLines, unifiedDiff, and addedText from src/index.mjs", () => {
    assert.equal(MAX_LINE_PAIRS, 4_000_000);
    assert.equal(typeof diffLines, "function");
    assert.equal(typeof unifiedDiff, "function");
    assert.equal(typeof addedText, "function");
  });

  it("handles identical inputs, pure additions, pure deletions, tie-breaking, and edit-at-end/multi-hunk unifiedDiff", () => {
    // Identical inputs
    const sameDl = diffLines("a\nb", "a\nb");
    assert.deepEqual(sameDl, { ok: true, value: [[" ", "a"], [" ", "b"]] });
    assert.deepEqual(unifiedDiff("a\nb", "a\nb"), {
      ok: true,
      value: "--- reviewed\n+++ current",
    });
    assert.deepEqual(addedText("a\nb", "a\nb"), { ok: true, value: "" });

    // Pure additions ("a" -> "a\nb\nc")
    assert.deepEqual(diffLines("a", "a\nb\nc"), {
      ok: true,
      value: [[" ", "a"], ["+", "b"], ["+", "c"]],
    });
    assert.deepEqual(addedText("a", "a\nb\nc"), { ok: true, value: "b\nc" });

    // Pure deletions ("a\nb\nc" -> "a")
    assert.deepEqual(diffLines("a\nb\nc", "a"), {
      ok: true,
      value: [[" ", "a"], ["-", "b"], ["-", "c"]],
    });
    assert.deepEqual(addedText("a\nb\nc", "a"), { ok: true, value: "" });

    // Tie-breaking determinism: "+" before "-"
    assert.deepEqual(diffLines("old", "new"), {
      ok: true,
      value: [["+", "new"], ["-", "old"]],
    });
    assert.deepEqual(unifiedDiff("old", "new"), {
      ok: true,
      value: "--- reviewed\n+++ current\n@@\n+new\n-old",
    });

    // Edit-at-end with contextLines: 0 emits "@@" before first kept hunk
    assert.deepEqual(unifiedDiff("a\nb\nc\nd\ne", "a\nb\nc\nd\nX", { contextLines: 0 }), {
      ok: true,
      value: "--- reviewed\n+++ current\n@@\n+X\n-e",
    });

    // Exact contextLines: 2 and default (2) with 4 unchanged neighbours on each side
    const beforeCtx2 = "1\n2\n3\n4\nOLD\n6\n7\n8\n9";
    const afterCtx2 = "1\n2\n3\n4\nNEW\n6\n7\n8\n9";
    const expectedCtx2 = [
      "--- reviewed",
      "+++ current",
      "@@",
      " 3",
      " 4",
      "+NEW",
      "-OLD",
      " 6",
      " 7",
    ].join("\n");
    assert.deepEqual(unifiedDiff(beforeCtx2, afterCtx2, { contextLines: 2 }), {
      ok: true,
      value: expectedCtx2,
    });
    assert.deepEqual(unifiedDiff(beforeCtx2, afterCtx2), {
      ok: true,
      value: expectedCtx2,
    });

    // Multiple separated hunks with @@ dividers + custom contextLines and labels
    const beforeMulti = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10";
    const afterMulti = "1\nTWO\n3\n4\n5\n6\n7\n8\nNINE\n10";
    assert.deepEqual(
      unifiedDiff(beforeMulti, afterMulti, {
        contextLines: 1,
        beforeLabel: "--- old",
        afterLabel: "+++ new",
      }),
      {
        ok: true,
        value: [
          "--- old",
          "+++ new",
          "@@",
          " 1",
          "+TWO",
          "-2",
          " 3",
          "@@",
          " 8",
          "+NINE",
          "-9",
          " 10",
        ].join("\n"),
      },
    );

    // addedText trims leading/trailing whitespace
    assert.deepEqual(addedText("a", "a\n  added line  \n  "), {
      ok: true,
      value: "added line",
    });
  });

  it("enforces maxLinePairs cap after common prefix/suffix trimming", () => {
    // 4 x 4 = 16 > 10 -> DIFF_TOO_LARGE
    const before = "a1\na2\na3\na4";
    const after = "b1\nb2\nb3\nb4";
    assert.equal(diffLines(before, after, { maxLinePairs: 10 }).code, "DIFF_TOO_LARGE");
    assert.equal(unifiedDiff(before, after, { maxLinePairs: 10 }).code, "DIFF_TOO_LARGE");
    assert.equal(addedText(before, after, { maxLinePairs: 10 }).code, "DIFF_TOO_LARGE");

    // Large identical outer prefix/suffix trimmed so mid is only 1 x 1 <= 1
    const prefix = Array.from({ length: 500 }, (_, i) => `p${i}`).join("\n");
    const suffix = Array.from({ length: 500 }, (_, i) => `s${i}`).join("\n");
    const trimmedOk = addedText(`${prefix}\nOLD\n${suffix}`, `${prefix}\nNEW\n${suffix}`, {
      maxLinePairs: 1,
    });
    assert.deepEqual(trimmedOk, { ok: true, value: "NEW" });
  });

  it("validates inputs, options, null-as-absent, unknown keys, getters, non-enumerable keys, and throwing proxies", () => {
    // Non-string before/after
    for (const fn of [diffLines, unifiedDiff, addedText]) {
      assert.equal(fn(123, "a").code, "INVALID_TYPE");
      assert.equal(fn("a", null).code, "INVALID_TYPE");
      assert.equal(fn("a", "b", "not-obj").code, "INVALID_TYPE");
      assert.equal(fn("a", "b", []).code, "INVALID_TYPE");
      assert.equal(fn("a", "b", null).ok, true);
      assert.equal(fn("a", "b", { maxLinePairs: null }).ok, true);
      assert.equal(fn("a", "b", { maxLinePairs: undefined }).ok, true);
      assert.equal(fn("a", "b", { foo: undefined }).code, "UNKNOWN_PROPERTY");
      assert.equal(fn("a", "b", { maxLinePairs: -1 }).code, "INVALID_VALUE");
      assert.equal(fn("a", "b", { maxLinePairs: MAX_LINE_PAIRS + 1 }).code, "INVALID_VALUE");
      assert.equal(fn("a", "b", { maxLinePairs: 1.5 }).code, "INVALID_VALUE");
      assert.equal(fn("a", "b", { maxLinePairs: "10" }).code, "INVALID_TYPE");

      // Non-enumerable unknown key -> UNKNOWN_PROPERTY
      const nonEnumUnknown = {};
      Object.defineProperty(nonEnumUnknown, "secret", { value: 1, enumerable: false });
      assert.equal(fn("a", "b", nonEnumUnknown).code, "UNKNOWN_PROPERTY");

      // Enumerable symbol key -> UNKNOWN_PROPERTY
      const sym = Symbol("x");
      assert.equal(fn("a", "b", { [sym]: 1 }).code, "UNKNOWN_PROPERTY");

      // Getter-defined known option -> INVALID_TYPE
      const getterOpts = {};
      Object.defineProperty(getterOpts, "maxLinePairs", {
        enumerable: true,
        get() {
          return 10;
        },
      });
      assert.equal(fn("a", "b", getterOpts).code, "INVALID_TYPE");

      // Non-enumerable known option -> treated as absent (not honoured)
      const nonEnumKnown = {};
      Object.defineProperty(nonEnumKnown, "maxLinePairs", { value: 0, enumerable: false });
      assert.equal(fn("old", "new", nonEnumKnown).ok, true);

      // Throwing Proxy -> INVALID_TYPE (never throws)
      const throwingProxy = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error("boom");
          },
        },
      );
      assert.equal(fn("a", "b", throwingProxy).code, "INVALID_TYPE");
    }

    // diffLines and addedText reject unifiedDiff-only options even when null
    assert.equal(diffLines("a", "b", { contextLines: null }).code, "UNKNOWN_PROPERTY");
    assert.equal(addedText("a", "b", { beforeLabel: null }).code, "UNKNOWN_PROPERTY");

    // unifiedDiff-specific option validation
    assert.equal(unifiedDiff("a", "b", { contextLines: -1 }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { contextLines: 1001 }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { contextLines: 1.5 }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { contextLines: "2" }).code, "INVALID_TYPE");
    assert.equal(unifiedDiff("a", "b", { beforeLabel: "   " }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { beforeLabel: "a\nb" }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { beforeLabel: 123 }).code, "INVALID_TYPE");
    assert.equal(unifiedDiff("a", "b", { afterLabel: "  " }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { afterLabel: "a\rb" }).code, "INVALID_VALUE");
    assert.equal(unifiedDiff("a", "b", { afterLabel: 123 }).code, "INVALID_TYPE");
  });
});
