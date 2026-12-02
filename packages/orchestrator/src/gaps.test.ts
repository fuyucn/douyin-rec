import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGaps, totalGapSecOf } from "./gaps.js";

describe("gaps sidecar", () => {
  it("totalGapSecOf 累加区间秒数 | readGaps 解析合法文件", async () => {
  await (() => {
    expect(totalGapSecOf([{ startMs: 0, endMs: 10_000 }, { startMs: 20_000, endMs: 25_000 }])).toBe(15);
  })();
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "gaps-"));
    const p = join(dir, "s.gaps.json");
    writeFileSync(p, JSON.stringify({ sessionBase: "s", gaps: [{ startMs: 0, endMs: 5000 }], totalGapSec: 5, roomSlug: "465721793855" }));
    expect(readGaps(p)?.totalGapSec).toBe(5);
    expect(readGaps(p)?.roomSlug).toBe("465721793855");   // Bug A:权威 slug 随 gaps 走
  })();
}, 10000);
  it("缺失/损坏 → null", () => {
    expect(readGaps("/no/such.json")).toBeNull();
  });
});
