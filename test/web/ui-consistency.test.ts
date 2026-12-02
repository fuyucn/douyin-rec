/**
 * ui-consistency.test.ts — no emoji glyphs (⚠ ⏳) in components: they render differently per OS;
 * use the lucide icons instead.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..", "..", "packages", "web", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|css)$/.test(p)) out.push(p);
  }
  return out;
}

describe("no emoji glyphs in UI code", () => {
  it("⚠ / ⏳ appear only in the log-level regex, never in components", () => {
    const hits: string[] = [];
    for (const f of walk(SRC)) {
      if (f.endsWith(`${join("lib", "logLevel.ts")}`)) continue; // classifies log lines that contain ⚠
      if (/[⚠⏳]/.test(readFileSync(f, "utf-8"))) hits.push(f.slice(SRC.length + 1));
    }
    expect(hits).toEqual([]);
  });
});
