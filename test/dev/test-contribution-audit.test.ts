import { describe, expect, it } from "vitest";
import {
  matchPredecessors,
  matchExecutionCosts, parseCases, reconcileRunnerList, tokenHash, validateInventory, summaryPathFor,
  type Inventory,
} from "../../scripts/enrich-test-contribution.mjs";

function inventory(): Inventory {
  return {
    schema: "t254-test-contribution-inventory/v1",
    auditedRevision: "a".repeat(40), collection: { errors: [] }, counts: { cases: 3, files: 1 },
    files: [{ file: "test/a.test.ts", sourceSha256: "b".repeat(64), errors: [], discoveredCases: 3 }],
    cases: ["first", "first", "skipped"].map((name, index) => ({
      identity: String(index), file: "test/a.test.ts", suite: ["suite"], name,
      status: index === 2 ? "skipped" : "discovered", location: { line: 1, column: 1 },
    })),
  };
}

describe("test contribution evidence", () => {
  it("preserves duplicate display names and excludes explicit skip rows only in CLI reconciliation", () => {
    const data = inventory();
    expect(validateInventory(data)).toBe(true);
    expect(summaryPathFor("report.json.gz")).toBe("report.summary.json");
    expect(summaryPathFor("report.gz")).toBe("report.gz.summary.json");
    expect(reconcileRunnerList(data, "test/a.test.ts > suite > first\ntest/a.test.ts > suite > first\n").equal).toBe(true);
    const result = reconcileRunnerList(data, "test/a.test.ts > suite > first\n");
    expect(result.equal).toBe(false);
    expect(result.missing).toEqual([{ displayName: "test/a.test.ts > suite > first", count: 1 }]);
    expect(reconcileRunnerList(data, "test/a.test.ts > suite > first\ntest/a.test.ts > suite > first\nextra\n").extra).toHaveLength(1);
  });

  it("rejects incomplete collection, duplicate identities and inconsistent counts", () => {
    const data = inventory();
    expect(() => validateInventory({ ...data, collection: {} } as Inventory)).toThrow("Missing collection-error evidence");
    expect(() => validateInventory({ ...data, files: [{ ...data.files[0], errors: undefined }] } as unknown as Inventory)).toThrow("Missing collection-error evidence");
    expect(() => validateInventory({ ...data, files: [{ ...data.files[0], sourceSha256: "" }] })).toThrow("Missing collected-source hash");
    data.collection.errors.push(new Error("collection failed"));
    expect(() => validateInventory(data)).toThrow("Collection errors");
    data.collection.errors = [];
    data.files[0].errors.push(new Error("file failed"));
    expect(() => validateInventory(data)).toThrow("Collection errors");
    data.files[0].errors = [];
    data.cases[1].identity = data.cases[0].identity;
    expect(() => validateInventory(data)).toThrow("Duplicate case identity");
    data.cases[1].identity = "second";
    data.files[0].discoveredCases = 2;
    expect(() => validateInventory(data)).toThrow("Per-file inventory counts");
    data.files[0].discoveredCases = 3;
    data.counts.cases = 4;
    expect(() => validateInventory(data)).toThrow("Inventory counts disagree");
  });

  it("records current wrapper timings without guessing duplicate identities or skipped costs", () => {
    const data = inventory();
    data.cases[1].name = "second";
    const report = { success: true, testResults: [{ name: "test/a.test.ts", assertionResults: [
      { ancestorTitles: ["suite"], title: "first", status: "passed", duration: 1.5 },
      { ancestorTitles: ["suite"], title: "second", status: "passed", duration: 0 },
      { ancestorTitles: ["suite"], title: "skipped", status: "pending", duration: 0 },
    ] }] };
    expect(matchExecutionCosts(data, report).measuredCases).toBe(2);
    expect(matchExecutionCosts(data, report).byIdentity.get("2")?.executionCostMs).toBeNull();
    data.cases[1].name = "first";
    expect(matchExecutionCosts(data, report).measuredCases).toBe(0);
    expect(() => matchExecutionCosts(data, { ...report, success: false })).toThrow("unsuccessful");
  });

  it("matches Vitest's curried call location for expanded each and skipIf registrations", () => {
    const text = 'describe("suite", () => {\n  it.each([1, 2])("row %s", (row) => { expect(row).toBeTruthy() });\n  it.skipIf(true)("conditional", () => {});\n})';
    const cases = parseCases(text);
    expect(cases).toHaveLength(2);
    expect(cases[0].runnerLocation).toEqual({ line: 2, column: 18 });
    expect(cases[0].each?.rows).toHaveLength(2);
    expect(cases[1].runnerLocation).toEqual({ line: 3, column: 17 });
    expect(cases[1].modifiers).toContain("skipIf");
  });

  it("tracks local literal and spread table rows without evaluating source", () => {
    const cases = parseCases('const first = [[1], [2]]; const all = [...first, [3]]; it.each(all)("row", () => {});');
    expect(cases[0].each?.rows?.map((row) => row.index)).toEqual([0, 1, 2]);
    expect(parseCases('const rows = [[1], [2]]; rows.reverse(); it.each(rows)("mutated", () => {});')[0].each?.rows).toBeNull();
    expect(parseCases('const rows = [[1], [2]]; escape(rows); it.each(rows)("escaped", () => {});')[0].each?.rows).toBeNull();
    expect(parseCases('export const rows = [[1], [2]]; it.each(rows)("exported", () => {});')[0].each?.rows).toBeNull();
    const dynamic = parseCases('it.each(globalThis.auditMustNotExecute())("row", () => {});');
    expect(dynamic[0].each?.rows).toBeNull();
    expect(parseCases('const rows = [[1]]; function register(rows) { it.each(rows)("shadowed", () => {}); }')[0].each?.rows).toBeNull();
    expect(parseCases('const rows = [[1]]; function register() { it.each(rows)("TDZ", () => {}); const rows = [[2]]; }')[0].each?.rows).toBeNull();
    expect(parseCases('const loop = [...loop]; it.each(loop)("cycle", () => {});')[0].each?.rows).toBeNull();
  });

  it("does not confuse one merged wrapper with two independently scheduled scenarios", () => {
    const before = parseCases('describe("suite", () => { it("one", () => { expect(1).toBe(1) }); it("two", () => { expect(2).toBe(2) }); })');
    const after = parseCases('describe("suite", () => { it("one | two", async () => { await (() => { expect(1).toBe(1) })(); await (() => { expect(2).toBe(2) })(); }); })')[0];
    expect(after.paired).toBe(true);
    expect(after.segments).toHaveLength(2);
    expect(matchPredecessors(after, before).map((match) => match.status)).toEqual(["source-lineage-confirmed", "source-lineage-confirmed"]);
  });

  it("maps renamed each wrappers through the original callback without calling input changes equivalent", () => {
    const before = parseCases('describe("suite", () => { it.each([[1], [2]])("row %s", (value) => { expect(value).toBeTruthy() }); })');
    const after = parseCases('describe("suite", () => { it("row (table cases)", async () => { for (const [__caseIndex, __caseRow] of ([[1], [2]]).entries()) { await ((value) => { expect(value).toBeTruthy() }).apply(undefined, __caseRow); } }); })')[0];
    const match = matchPredecessors(after, before)[0];
    expect(match.status).toBe("source-lineage-confirmed");
    expect(matchPredecessors(before[0], before)[0].matches[0].tableInputTokensIdentical).toBe(true);
    const dynamic = parseCases('describe("suite", () => { it.each(getRows())("row %s", (value) => { expect(value).toBeTruthy() }); })')[0];
    expect(matchPredecessors(dynamic, before)[0].matches[0].tableInputTokensIdentical).toBeNull();
    expect(match.matches[0].tableInputTokensIdentical).toBe(true);
    const different = parseCases('describe("suite", () => { it("row (table cases)", async () => { for (const [__caseIndex, __caseRow] of ([[9]]).entries()) { await ((value) => { expect(value).toBeTruthy() }).apply(undefined, __caseRow); } }); })')[0];
    expect(matchPredecessors(different, before)[0].matches[0].tableInputTokensIdentical).toBe(false);
    expect(after.segments[0].loops[0].isIndependentFailureBoundary).toBe(false);
  });

  it("keeps ambiguous predecessors and edited callbacks UNKNOWN", () => {
    const before = parseCases('it("same", () => { expect(1).toBe(1) }); it("same", () => { expect(1).toBe(1) });');
    const current = parseCases('it("same", () => { expect(1).toBe(1) });')[0];
    expect(matchPredecessors(current, before)[0].status).toBe("ambiguous-UNKNOWN");
    const edited = parseCases('it("same", () => { expect(1).toBe(2) });')[0];
    expect(matchPredecessors(edited, before)[0].status).toBe("unresolved-UNKNOWN");
    expect(tokenHash("{ expect(1).toBe(1) }")).toBe(tokenHash("{ /* only formatting */ expect(1).toBe(1) }"));
    expect(tokenHash('{ expect(/[//]a/.test("a")).toBe(true) }')).not.toBe(tokenHash('{ expect(/[//]b/.test("a")).toBe(false) }'));
    expect(tokenHash('const s = ' + String.fromCharCode(96) + 'a' + String.fromCharCode(36) + '{1}b' + String.fromCharCode(96))).not.toBe(tokenHash('const s = ' + String.fromCharCode(96) + 'a' + String.fromCharCode(36) + '{2}b' + String.fromCharCode(96)));
    expect(tokenHash("{ expect(1).toBe(1) }")).not.toBe(tokenHash("{ expect(1).toBe(2) }"));
  });
});
