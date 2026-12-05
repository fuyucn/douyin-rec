import { describe, it, expect, vi } from "vitest";
import { finalizeAfterUpload } from "./pipeline.js";
import type { SyncLedger } from "./ledger.js";
import { UPLOAD_FINALIZATION_HOLD } from "./upload-finalization.js";

function fakeLedger(parts: Record<string, number[]>) {
  const calls = {
    setState: [] as Array<{ state: string; error?: string; force?: boolean }>,
    nodeState: [] as Array<{ node: string; state: string; error?: string | null }>,
    logStep: [] as Array<{ step: string; phase: string; detail?: string }>,
    holds: [] as Array<{ snapshot: { streamKey: string; image: string }; reason: string }>,
  };
  const ledger = {
    get: () => undefined,
    captureFinalizationSnapshot: (streamKey: string) => ({ streamKey, image: JSON.stringify(parts) }),
    holdUnqualifiedFinalization: (snapshot: { streamKey: string; image: string }, reason: string) => {
      calls.holds.push({ snapshot, reason });
      return "held";
    },
    doneParts: (_k: string, g: string) => new Set(parts[g] ?? []),
    setState: (_k: string, state: string, patch?: { error?: string }, opts?: { force?: boolean }) => {
      calls.setState.push({ state, error: patch?.error, force: opts?.force });
    },
    syncNodeState: (_k: string, node: string, state: string, patch?: { error?: string | null }) => { calls.nodeState.push({ node, state, error: patch?.error }); },
    logStep: (_k: string, step: string, phase: string, detail?: string) => { calls.logStep.push({ step, phase, detail }); },
  } as unknown as SyncLedger;
  return { ledger, calls };
}

const ALL_ON = { plain: true, danmu: true, livechat: true };

function expectFinalizationAlert(notify: ReturnType<typeof vi.fn>, outcome = "held"): void {
  const message = outcome === "held" ? UPLOAD_FINALIZATION_HOLD
    : "Upload finalization blocked; durable hold unconfirmed (" + outcome + "); evidence and sources retained for manual review";
  expect(notify.mock.calls).toEqual([[{
    kind: "error", stage: "finalization", message,
    ctx: { streamKey: "k", step: "upload-finalization", result: "error", next: "Review native member identity before cleanup" },
  }]]);
}

/** Scripted countParts + fake sleep (records requested waits, never really waits). */
function harness(ledger: SyncLedger, reads: Array<number | null | "throw"> | "no-count", extra: Record<string, unknown> = {}) {
  const waits: number[] = [];
  let n = 0;
  const d: Record<string, unknown> = { ledger, sleep: async (ms: number) => { waits.push(ms); }, ...extra };
  if (reads !== "no-count") {
    d.countParts = async () => {
      const r = reads[Math.min(n, reads.length - 1)];
      n++;
      if (r === "throw") throw new Error("net down");
      return r;
    };
  }
  return { deps: d as unknown as Parameters<typeof finalizeAfterUpload>[0]["deps"], waits, reads: () => n };
}

async function run(h: ReturnType<typeof harness>, notify: (e: unknown) => void = () => {}, commitDone?: () => void) {
  const cleanup = vi.fn(async () => ({ ok: true as const, failed: [] as never[] }));
  const r = await finalizeAfterUpload({
    streamKey: "k", bv: "BV1", deps: h.deps, log: () => {},
    cleanupSources: cleanup, on: ALL_ON, notify: notify as never, commitDone,
  });
  return { r, cleanup };
}

describe("finalizeAfterUpload: counts never authorize cleanup without native member proof", () => {
  it("first read short, later read correct -> hold precedes all readback, cleanup and done | the old delayed-read schedule cannot defer the immediate native-proof hold", async () => {
  await (async () => {
    const { ledger, calls } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [2, 2, 3]);
    const notify = vi.fn();
    const commit = vi.fn();
    const { r, cleanup } = await run(h, notify, commit);
    expect(r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(h.reads()).toBe(0);
    expect(cleanup).not.toHaveBeenCalled();
    expectFinalizationAlert(notify);
    expect(calls.setState).toEqual([]);
    expect(commit).not.toHaveBeenCalled();
    expect(calls.holds).toEqual([{ snapshot: { streamKey: "k", image: JSON.stringify({ plain: [0, 1, 2] }) }, reason: UPLOAD_FINALIZATION_HOLD }]);
  })();
  await (async () => {
    const { ledger } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [1]);
    const result = await run(h);
    expect(h.waits).toEqual([]);
    expect(h.reads()).toBe(0);
    expect(result.r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(result.cleanup).not.toHaveBeenCalled();
  })();
}, 10000);

  it("the existing sideCheckDelayMs knob cannot authorize cleanup | persistent short -> sources kept, atomic manual hold, no readback or commit", async () => {
  await (async () => {
    const { ledger } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [3], { sideCheckDelayMs: 1000 });
    const result = await run(h);
    expect(h.waits).toEqual([]);
    expect(h.reads()).toBe(0);
    expect(result.r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(result.cleanup).not.toHaveBeenCalled();
  })();
  await (async () => {
    const { ledger, calls } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [2]);
    const notify = vi.fn();
    const commit = vi.fn();
    const { r, cleanup } = await run(h, notify, commit);
    expect(cleanup).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(calls.holds).toHaveLength(1);
    expect(calls.holds[0]?.reason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(calls.setState).toEqual([]);
    expectFinalizationAlert(notify);
    expect(h.reads()).toBe(0);
  })();
}, 10000);

  it("unreadable (case) every time -> same as short (table cases) | read-back higher than expected -> kept + needs_manual (possible duplicate)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([["null", null], ["throws", "throw"]] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (_n, v) => {
    const { ledger, calls } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [v]);
    const notify = vi.fn();
    const { r, cleanup } = await run(h, notify, () => {});
    expect(cleanup).not.toHaveBeenCalled();
    expect(r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(calls.holds[0]?.reason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(h.reads()).toBe(0);
    expectFinalizationAlert(notify);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    const { ledger, calls } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [5]);
    const notify = vi.fn();
    const { r, cleanup } = await run(h, notify, () => {});
    expect(cleanup).not.toHaveBeenCalled();
    expect(r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(calls.holds[0]?.reason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(h.reads()).toBe(0);
    expectFinalizationAlert(notify);
  })();
}, 60000);

  it("already-done cleanup backfill uses the atomic hold rather than a forced generic transition | no countParts or no baseline -> immediate hold, never default cleanup authority", async () => {
  await (async () => {
    const { ledger, calls } = fakeLedger({ plain: [0, 1, 2] });
    const h = harness(ledger, [1]);
    const result = await run(h);
    expect(calls.holds[0]?.reason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(calls.setState).toEqual([]);
    expect(result.r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(result.cleanup).not.toHaveBeenCalled();
  })();
  await (async () => {
    const a = fakeLedger({ plain: [0, 1, 2] });
    const h1 = harness(a.ledger, "no-count");
    const first = await run(h1);
    expect(first.cleanup).not.toHaveBeenCalled();
    expect(first.r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(h1.waits).toEqual([]);
    const b = fakeLedger({});
    const h2 = harness(b.ledger, [1]);
    const r2 = await run(h2);
    expect(r2.cleanup).not.toHaveBeenCalled();
    expect(r2.r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(h2.waits).toEqual([]);
    expect(h2.reads()).toBe(0);
  })();
}, 10000);

  it("a failing cleanup callback stays unreachable before native proof, with a negative outcome", async () => {
    const { ledger } = fakeLedger({ plain: [0] });
    const h = harness(ledger, [1]);
    const cleanupSources = vi.fn(async () => ({ ok: false, failed: [{ target: "x", error: "e" }] } as never));
    const r = await finalizeAfterUpload({
      streamKey: "k", bv: "BV1", deps: h.deps, log: () => {},
      cleanupSources,
      on: ALL_ON, notify: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(cleanupSources).not.toHaveBeenCalled();
  });
});
