// plan 038 T17: runNow / -N 409 rules, keyed by the suffix-free broadcast key.
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessReceipt } from "@drec/core";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { isDerivedKey, isSameBroadcast, runNowConflict } from "../../packages/orchestrator/src/run-now-guard.js";
import { ProcUnsupported, type Transport } from "../../packages/orchestrator/src/transport.js";

const BASE = "douyin:1:2026-10-17";
const fresh = (): SyncLedger => new SyncLedger(join(mkdtempSync(join(tmpdir(), "rng-")), "j.db"));
const planJson = (key: string, nodeId = "n1"): string => JSON.stringify({
  v: 1, nodeId, orderKey: key, generation: 1, prepJobId: `prep:${key}`, biliupJobId: `up:${key}`, input: {},
});
const partPlanJson = (key: string, nodeId = "n1"): string => JSON.stringify({
  v: 2, mode: "part-chain", nodeId, orderKey: key, generation: 1, prepJobId: `prep:${key}`, biliupJobId: "",
  uploadJobIds: [`part:${key}:1`, `part:${key}:2`], input: {},
});
const rec = (state: ProcessReceipt["state"]): ProcessReceipt => ({ jobId: "x", state, leaseAlive: true });
const node = (procStatus: Transport["procStatus"]): Map<string, Transport> => new Map([["n1", { procStatus } as Transport]]);
const order = (l: SyncLedger, key: string, plan = true): void => { l.upsertPending(key); if (plan) l.claimUploadPlan(key, planJson(key)); };

describe("isSameBroadcast", () => {
  it("matches the base key and numeric -N suffixes only", () => {
    expect(isSameBroadcast(BASE, BASE)).toBe(true);
    expect(isSameBroadcast(`${BASE}-2`, BASE)).toBe(true);
    expect(isSameBroadcast(`${BASE}-x`, BASE)).toBe(false);
    expect(isSameBroadcast("douyin:1:2026-10-18", BASE)).toBe(false);
    expect(isSameBroadcast(`${BASE}0`, BASE)).toBe(false);
  });
});

describe("runNowConflict", () => {
  it("allows a broadcast with no BV and no queue plan | blocks a same-broadcast sibling job even without upload evidence", async () => {
  await (async () => {
    const l = fresh();
    order(l, BASE, false);
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE,
      { force: false, ignoreBusyKeys: [BASE] })).toBeNull();
  })();
  await (async () => {
    const l = fresh();
    const sibling = BASE + "-1";
    order(l, BASE, false);
    order(l, sibling, false);
    const msg = await runNowConflict({ ledger: l, transports: new Map() }, BASE,
      { force: false, targetKey: sibling, ignoreBusyKeys: [sibling] });
    expect(msg).toContain(BASE + " has an existing same-broadcast job that may still submit");
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE,
      { force: true, targetKey: sibling, ignoreBusyKeys: [sibling] })).toBeNull();
  })();
}, 10000);

  it("a BV on the base key blocks the -N submission too, and force passes with a log | a BV on a -N row blocks the base key", async () => {
  await (async () => {
    const l = fresh();
    order(l, BASE, false); l.setBv(BASE, "BV1aaaaaaaaa"); // issue-guard: allow (fake BV fixture)
    const log = vi.fn();
    const msg = await runNowConflict({ ledger: l, transports: new Map(), log }, BASE, { force: false });
    expect(msg).toMatch(/BV1aaaaaaaaa/); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map(), log }, BASE, { force: true })).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("BV1aaaaaaaaa")); // issue-guard: allow (fake BV fixture)
  })();
  await (async () => {
    const l = fresh();
    order(l, `${BASE}-1`, false); l.setBv(`${BASE}-1`, "BV1bbbbbbbbb"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false })).toMatch(/-1 already has BV/);
  })();
}, 10000);

  it("force cannot bypass legacy upload history without a durable journal | another broadcast's BV does not interfere", async () => {
  await (async () => {
    const l = fresh();
    order(l, BASE, false);
    l.logStep(BASE, "upload_plain", "start");

    const ordinary = await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false, targetKey: BASE });
    const forced = await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: true, targetKey: BASE });
    expect(ordinary).toMatch(/rerun blocked:.*legacy/i);
    expect(forced).toBe(ordinary);
  })();
  await (async () => {
    const l = fresh();
    order(l, "douyin:1:2026-10-16", false); l.setBv("douyin:1:2026-10-16", "BV1ccccccccc"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false })).toBeNull();
  })();
}, 10000);

  it("pending, running and uncertain queue rows block; failed and cancelled do not | a v2 part-chain plan blocks on its upload-part rows, not on the empty biliup id", async () => {
  await (async () => {
    for (const state of ["pending", "running", "uncertain"] as const) {
      const l = fresh(); order(l, BASE);
      expect(await runNowConflict({ ledger: l, transports: node(async () => [rec(state)]) }, BASE, { force: false })).toMatch(state);
    }
    for (const state of ["failed", "cancelled"] as const) {
      const l = fresh(); order(l, BASE);
      expect(await runNowConflict({ ledger: l, transports: node(async () => [rec(state)]) }, BASE, { force: false })).toBeNull();
    }
  })();
  await (async () => {
    for (const state of ["pending", "running"] as const) {
      const l = fresh(); l.upsertPending(BASE); l.claimUploadPlan(BASE, partPlanJson(BASE));
      const seen: string[][] = [];
      const msg = await runNowConflict({
        ledger: l,
        transports: node(async (ids: string[]) => {
          seen.push(ids);
          return ids.filter((id) => id !== "").map((jobId) => ({ jobId, state: jobId === `prep:${BASE}` ? "done" : state, leaseAlive: true }));
        }),
      }, BASE, { force: false });
      expect(msg).toMatch(state);
      expect(seen[0]).toEqual([`prep:${BASE}`, `part:${BASE}:1`, `part:${BASE}:2`]);
    }
  })();
}, 10000);

  it("an unreadable node (unreachable, unsupported, missing, no plan) blocks instead of passing | force refuses an unknown queue state and logs why", async () => {
  await (async () => {
    const cases: Array<[string, Map<string, Transport>, string?]> = [
      ["unreachable", node(async () => { throw new Error("ssh timeout"); })],
      ["unsupported", node(async () => { throw new ProcUnsupported("old"); })],
      ["node gone from config", new Map()],
      ["no status channel", new Map([["n1", {} as Transport]])],
    ];
    for (const [, transports] of cases) {
      const l = fresh(); order(l, BASE);
      expect(await runNowConflict({ ledger: l, transports }, BASE, { force: false })).toMatch(/queue|queued|unknown/i);
    }
    const l = fresh(); order(l, BASE, false); l.claimUploadPlan(BASE, "{not json");
    expect(await runNowConflict({ ledger: l, transports: node(async () => []) }, BASE, { force: false })).toMatch(/cannot be read/);
  })();
  await (async () => {
    const l = fresh(); order(l, BASE);
    const log = vi.fn();
    expect(await runNowConflict({ ledger: l, transports: node(async () => { throw new Error("x"); }), log }, BASE, { force: true }))
      .toMatch(/rerun blocked:.*queue state unknown/i);
    expect(log).toHaveBeenCalledOnce();
  })();
}, 10000);
});

describe("same-day derived `_HHMM` keys share the base key's guard (issue #292)", () => {
  const HOUR = 3_600_000;
  const t0 = Date.UTC(2026, 9, 17, 0, 0, 0);
  const span = (l: SyncLedger, key: string, startMs: number, endMs: number): void =>
    l.recordCandidates(key, [{ workerId: "n1", coverage: 1, durationSec: 1, startMs, endMs, totalGapSec: 0 }], "n1");
  const withBv = (l: SyncLedger, key: string, bv: string): void => { order(l, key, false); l.setBv(key, bv); };

  it("isDerivedKey only matches `_HHMM` | a derived job overlapping the base broadcast is blocked by the base BV (drifted start)", async () => {
  await (() => {
    expect(isDerivedKey(`${BASE}_1325`)).toBe(true);
    expect(isDerivedKey(`${BASE}_1325-2`)).toBe(true);
    expect(isDerivedKey(BASE)).toBe(false);
    expect(isDerivedKey(`${BASE}-2`)).toBe(false);
  })();
  await (async () => {
    const l = fresh();
    withBv(l, BASE, "BV1ddddddddd"); // issue-guard: allow (fake BV fixture)
    span(l, BASE, t0, t0 + 3 * HOUR);
    const msg = await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}_0130`,
      { force: false, self: { startMs: t0 + 90 * 60_000, endMs: t0 + 3 * HOUR } });
    expect(msg).toMatch(/already has BV/);
    // force still passes (explicit human override).
    expect(await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}_0130`,
      { force: true, self: { startMs: t0 + 90 * 60_000, endMs: t0 + 3 * HOUR } })).toBeNull();
  })();
}, 10000);

  it("the same applies to the rerun path (`_HHMM-N`'s base key) and in the other direction | boundary: gap 30 min is the same broadcast (blocked), 31 min is a new one (allowed)", async () => {
  await (async () => {
    const l = fresh();
    withBv(l, `${BASE}_0130`, "BV1eeeeeeeee"); // issue-guard: allow (fake BV fixture)
    span(l, `${BASE}_0130`, t0 + 90 * 60_000, t0 + 3 * HOUR);
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE,
      { force: false, self: { startMs: t0, endMs: t0 + 3 * HOUR } })).toMatch(/already has BV/);
  })();
  await (async () => {
    for (const [gapMin, blocked] of [[29, true], [30, true], [31, false]] as const) {
      const l = fresh();
      withBv(l, BASE, "BV1fffffffff"); // issue-guard: allow (fake BV fixture)
      span(l, BASE, t0, t0 + 2 * HOUR);
      const start = t0 + 2 * HOUR + gapMin * 60_000;
      const msg = await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}_1000`,
        { force: false, self: { startMs: start, endMs: start + HOUR } });
      expect(msg === null, `gap ${gapMin}`).toBe(!blocked);
    }
  })();
}, 10000);

  it("unknown spans fail closed: a same-day sibling with a BV and no recorded span blocks | a different day is never a sibling", async () => {
  await (async () => {
    const l = fresh();
    withBv(l, BASE, "BV1ggggggggg"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}_2200`,
      { force: false, self: { startMs: t0 + 20 * HOUR, endMs: t0 + 21 * HOUR } })).toMatch(/already has BV/);
  })();
  await (async () => {
    const l = fresh();
    withBv(l, "douyin:1:2026-10-16", "BV1hhhhhhhhh"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}_0130`,
      { force: false, self: { startMs: t0, endMs: t0 + HOUR } })).toBeNull();
  })();
}, 10000);
});
