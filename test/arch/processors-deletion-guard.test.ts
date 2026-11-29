// Held cleanup-part has no deletion allowance. Only the three legacy sites remain pinned.
// Pinned sites are text anchors: a new deletion call or a missing anchor must fail this guard.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 阶段 1b 步 1 把 biliup / upload-part 的实现在两个包里分了家,所以删除点要两处都扫:
// 只扫 processors 会让「搬走一个删除点」变成「删除点消失」,那是放宽而不是收紧。
const SRCS = [
  join(import.meta.dirname, "..", "..", "packages", "processors", "src"),
  join(import.meta.dirname, "..", "..", "packages", "bilibili-upload", "src"),
];
// Call-shaped only (identifier + "("): comments like "unlink below is irreversible" do not match.
const DELETION_RE = /\b(?:unlinkSync|unlink|rmdirSync|rmdir|rmSync|rimraf|fs\.rm|rm)\s*\(/;

/** Cleanup stays held; it must never gain a deletion allowance through the legacy pins. */
const HELD_CLEANUP = "cleanup-part.ts";

/** Pinned sites as normalized call-text prefixes; each must match exactly one scanned line. */
const PINNED: ReadonlyArray<{ file: string; call: string }> = [
  // legacy (pre-plan-046) sites, unchanged until their owners refactor:
  { file: "biliup.ts", call: "rmSync(dst, { force: true });" },
  { file: "remux.ts", call: "try { rmSync(p, { force: true }); } catch" },
  { file: "remux.ts", call: "try { rmSync(src); }" },
];

const normalize = (line: string): string => line.trim().replace(/\s+/g, " ");

function scanDeletionSites(): Array<{ file: string; call: string }> {
  const hits: Array<{ file: string; call: string }> = [];
  for (const src of SRCS) for (const name of readdirSync(src).filter((f) => f.endsWith(".ts")).sort()) {
    for (const raw of readFileSync(join(src, name), "utf8").split("\n")) {
      if (/^\s*(import|export .*from|\s*\*)/.test(raw)) continue;
      if (!DELETION_RE.test(raw)) continue;
      hits.push({ file: name, call: normalize(raw) });
    }
  }
  return hits;
}

describe("processors deletion guard (plan 046 §8 risk 3)", () => {
  it("every deletion site is pinned; held cleanup-part must not delete", () => {
    const unmatched = scanDeletionSites();
    expect(unmatched.filter((site) => site.file === HELD_CLEANUP), "held cleanup-part must contain no deletion calls").toEqual([]);
    const missing: string[] = [];
    for (const p of PINNED) {
      const i = unmatched.findIndex((h) => h.file === p.file && (h.call === p.call || h.call.startsWith(p.call)));
      if (i < 0) missing.push(p.file + ": " + p.call);
      else unmatched.splice(i, 1);
    }
    expect(missing, "a pinned deletion site disappeared or changed beyond recognition").toEqual([]);
    expect(unmatched, "a new deletion call outside the pinned whitelist").toEqual([]);
  });

  it("only the legacy three deletions are pinned; cleanup-part has no allowance", () => {
    const legacy = PINNED.filter((site) => site.file !== HELD_CLEANUP).map((site) => site.file);
    expect([...new Set(legacy)].sort()).toEqual(["biliup.ts", "remux.ts"]);
    expect(PINNED).toHaveLength(3);
    expect(PINNED.filter((site) => site.file === HELD_CLEANUP)).toHaveLength(0);
  });
});
