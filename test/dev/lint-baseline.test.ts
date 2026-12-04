import { describe, expect, it } from "vitest";
import { compareBaseline, fingerprintDiagnostic, parseBaseline, type BaselineEntry, type OxlintDiagnostic } from "../../scripts/lint.js";

const entry: BaselineEntry = {
  rule: "eslint(no-unused-expressions)", file: "packages/app/src/example.ts", severity: "error",
  message: "Expected expression to be used", context: ["before();\nvalue;\nafter();"], count: 1,
};

const diagnostic: OxlintDiagnostic = {
  code: entry.rule, filename: entry.file, severity: "error", message: entry.message,
  labels: [{ span: { line: 3 } }],
};

describe("exact lint baseline comparison", () => {
  it("accepts reordered exact matches without modifying its inputs", () => {
    const other = { ...entry, file: "test/example.test.ts" };
    const actual = [other, entry];
    const baseline = [entry, other];
    expect(compareBaseline(actual, baseline)).toEqual({ added: [], stale: [] });
    expect(actual).toEqual([other, entry]);
    expect(baseline).toEqual([entry, other]);
  });

  it.each([
    { rule: "eslint(no-eval)" },
    { file: "test/example.test.ts" },
    { severity: "warning" as const },
    { message: "A different diagnostic" },
    { context: ["before();\nother;\nafter();"] },
  ])("rejects a changed fingerprint: %j", change => {
    const changed = { ...entry, ...change };
    expect(compareBaseline([changed], [entry])).toEqual({ added: [changed], stale: [entry] });
  });

  it("does not let a new defect replace a fixed one at the same total count", () => {
    const replacement = { ...entry, context: ["replacement;"] };
    expect(compareBaseline([replacement], [entry])).toEqual({ added: [replacement], stale: [entry] });
  });

  it("counts duplicate actual occurrences and rejects increases", () => {
    expect(compareBaseline([entry, entry], [entry])).toEqual({ added: [entry], stale: [] });
    expect(compareBaseline([entry, entry], [{ ...entry, count: 2 }])).toEqual({ added: [], stale: [] });
  });

  it("requires reduced duplicate counts to be removed from the baseline", () => {
    expect(compareBaseline([entry], [{ ...entry, count: 2 }])).toEqual({ added: [], stale: [entry] });
  });

  it("rejects completely stale entries", () => {
    expect(compareBaseline([], [{ ...entry, count: 2 }])).toEqual({ added: [], stale: [{ ...entry, count: 2 }] });
  });

  it("accepts a genuinely clean repository with an empty baseline", () => {
    expect(compareBaseline([], [])).toEqual({ added: [], stale: [] });
  });

  it("normalizes platform path separators without widening the file match", () => {
    expect(compareBaseline([{ ...entry, file: "packages\\app\\src\\example.ts" }], [entry]))
      .toEqual({ added: [], stale: [] });
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid counts: %s", count => {
    expect(() => compareBaseline([{ ...entry, count }], [entry])).toThrow("Invalid lint baseline entry");
  });

  it.each(["../outside.ts", "/outside.ts", "C:\\outside.ts"])("rejects paths outside the repository: %s", file => {
    expect(() => compareBaseline([{ ...entry, file }], [])).toThrow("repository-relative");
  });
});

describe("reviewed baseline format", () => {
  it("accepts the versioned format", () => {
    const baseline = { version: 1, oxlintVersion: "1.96.0", entries: [entry] };
    expect(parseBaseline(baseline)).toEqual(baseline);
  });

  it.each([
    null,
    { version: 2, oxlintVersion: "1.96.0", entries: [] },
    { version: 1, entries: [] },
    { version: 1, oxlintVersion: "1.96.0", entries: [{ ...entry, context: [] }] },
    { version: 1, oxlintVersion: "1.96.0", entries: [{ ...entry, count: 0 }] },
  ])("fails closed for malformed baseline data: %j", value => {
    expect(() => parseBaseline(value)).toThrow();
  });

  it("rejects duplicate baseline rows rather than silently increasing the allowance", () => {
    expect(() => parseBaseline({ version: 1, oxlintVersion: "1.96.0", entries: [entry, entry] }))
      .toThrow("Duplicate lint baseline fingerprint");
  });
});

describe("diagnostic source fingerprints", () => {
  const source = "outside();\nbefore();\nvalue;\nafter();\nlast();";

  it("captures source context and a stable diagnostic message", () => {
    expect(fingerprintDiagnostic(diagnostic, source)).toEqual(entry);
  });

  it("ignores unrelated line-number shifts but not changed source context", () => {
    expect(fingerprintDiagnostic({ ...diagnostic, labels: [{ span: { line: 4 } }] }, "extra();\n" + source)).toEqual(entry);
    expect(fingerprintDiagnostic(diagnostic, source.replace("value;", "other;"))).not.toEqual(entry);
  });

  it("normalizes CRLF source", () => {
    expect(fingerprintDiagnostic(diagnostic, source.replaceAll("\n", "\r\n"))).toEqual(entry);
  });

  it("fingerprints secondary labels as well as the primary location", () => {
    const actual = fingerprintDiagnostic({ ...diagnostic, labels: [{ span: { line: 3 } }, { span: { line: 5 } }] }, source);
    expect(actual.context).toEqual([...entry.context, "after();\nlast();"]);
  });

  it.each([0, 6, 1.5])("rejects invalid source locations: %s", line => {
    expect(() => fingerprintDiagnostic({ ...diagnostic, labels: [{ span: { line } }] }, source)).toThrow("invalid source location");
  });

  it("rejects diagnostics without a location instead of baseline-matching them", () => {
    expect(() => fingerprintDiagnostic({ ...diagnostic, labels: [] }, source)).toThrow("no source location");
  });
});
