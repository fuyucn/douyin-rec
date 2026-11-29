import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { finalizeAfterUpload, type PipelineDeps } from "../../packages/orchestrator/src/pipeline.js";
import { UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";

const KEY = "douyin:123:2026-10-12";
let dir: string;
let ledger: SyncLedger;
let warn: ReturnType<typeof vi.spyOn>;

function expectFinalizationAlert(notify: ReturnType<typeof vi.fn>, outcome = "held"): void {
  const message = outcome === "held" ? UPLOAD_FINALIZATION_HOLD
    : "Upload finalization blocked; durable hold unconfirmed (" + outcome + "); evidence and sources retained for manual review";
  expect(notify.mock.calls).toEqual([[{
    kind: "error", stage: "finalization", message,
    ctx: { streamKey: KEY, step: "upload-finalization", result: "error", next: "Review native member identity before cleanup" },
  }]]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "finalize-block-"));
  ledger = new SyncLedger(join(dir, "sync.db"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("finalizeAfterUpload native-proof hold with real SyncLedger", () => {
  const on = { plain: true, danmu: false, livechat: false };
  const seedUploading = (): void => {
    ledger.upsertPending(KEY);
    for (const s of ["syncing", "merging", "uploading"] as const) ledger.setState(KEY, s);
    ledger.markPartDone(KEY, "plain", 0); // baseline: 1 part expected
  };

  it("late matching counts cannot authorize done or cleanup without native proof", async () => {
    seedUploading();
    const seen: string[] = [];
    let reads = 0;
    const cleanupSources = vi.fn(async () => ({ ok: true }) as never);
    const notify = vi.fn();
    const result = await finalizeAfterUpload({
      streamKey: KEY, bv: "BV1", log: () => {}, notify, cleanupSources, on,
      deps: {
        ledger, sleep: async () => { seen.push(String(ledger.get(KEY)?.state)); },
        countParts: async () => (++reads < 3 ? 0 : 1),
      } as unknown as PipelineDeps,
      commitDone: () => { ledger.markDone(KEY, "BV1"); },
    });
    expect(seen.every((st) => st === "uploading")).toBe(true);
    expect(seen).toEqual([]);
    expect(reads).toBe(0);
    expect(result.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([0]));
    expect(cleanupSources).not.toHaveBeenCalled();
    expectFinalizationAlert(notify);
  });

  it("persistent short on a not-yet-done job is held before readback, with sources kept", async () => {
    seedUploading();
    const cleanupSources = vi.fn(async () => ({ ok: true }) as never);
    const notify = vi.fn();
    const commit = vi.fn();
    await finalizeAfterUpload({
      streamKey: KEY, bv: "BV1", log: () => {}, notify, cleanupSources, on, commitDone: commit,
      deps: { ledger, countParts: async () => 0, sleep: async () => {} } as unknown as PipelineDeps,
    });
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    expect(ledger.get(KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([0]));
    expect(commit).not.toHaveBeenCalled();
    expect(cleanupSources).not.toHaveBeenCalled();
    expectFinalizationAlert(notify);
    expect(warn).not.toHaveBeenCalled();
  });

  it("diagnostic titles and durations cannot authorize cleanup or bypass the native-proof hold", async () => {
    seedUploading();
    const cleanupSources = vi.fn(async () => ({ ok: true }) as never);
    const readParts = vi.fn(async () => [{ page: 1, title: "P1", durationSec: 3601 }]);
    await finalizeAfterUpload({
      streamKey: KEY, bv: "BV1", log: () => {}, notify: () => {}, cleanupSources, on,
      deps: {
        ledger, countParts: async () => 0, sleep: async () => {},
        readParts,
      } as unknown as PipelineDeps,
    });
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    expect(ledger.get(KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(readParts).not.toHaveBeenCalled();
    expect(cleanupSources).not.toHaveBeenCalled();
  });

  it("already-done job (cleanup backfill), persistent mismatch -> forced to needs_manual, sources kept, no illegal-transition warn", async () => {
    seedUploading();
    ledger.markDone(KEY, "BV1");
    const cleanupSources = vi.fn(async () => ({ ok: true }) as never);
    const notify = vi.fn();
    await finalizeAfterUpload({
      streamKey: KEY, bv: "BV1", log: () => {}, notify, cleanupSources, on,
      deps: { ledger, countParts: async () => 3, sleep: async () => {} } as unknown as PipelineDeps,
    });
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    expect(cleanupSources).not.toHaveBeenCalled();
    expectFinalizationAlert(notify);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("advanceState:done 场补跑", () => {
  it("done 时静默跳过(不改库、不 warn);非 done 照常推进", () => {
    ledger.upsertPending(KEY);
    expect(ledger.advanceState(KEY, "syncing")).toBe(true);
    ledger.markDone(KEY, "BV1");
    expect(ledger.advanceState(KEY, "merging")).toBe(false);
    expect(ledger.advanceState(KEY, "uploading")).toBe(false);
    expect(ledger.get(KEY)?.state).toBe("done");
    expect(warn).not.toHaveBeenCalled();
  });
});
