// plan 038 T17: runNow / -N 409 rules, keyed by the suffix-free broadcast key.
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { isDerivedKey, isSameBroadcast, runNowConflict } from "../../packages/orchestrator/src/run-now-guard.js";

const BASE = "douyin:1:2026-10-17";
const fresh = (): SyncLedger => new SyncLedger(join(mkdtempSync(join(tmpdir(), "rng-")), "j.db"));
const order = (l: SyncLedger, key: string): void => { l.upsertPending(key); };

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
    order(l, BASE);
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE,
      { force: false, ignoreBusyKeys: [BASE] })).toBeNull();
  })();
  await (async () => {
    const l = fresh();
    const sibling = BASE + "-1";
    order(l, BASE);
    order(l, sibling);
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
    order(l, BASE); l.setBv(BASE, "BV1aaaaaaaaa"); // issue-guard: allow (fake BV fixture)
    const log = vi.fn();
    const msg = await runNowConflict({ ledger: l, transports: new Map(), log }, BASE, { force: false });
    expect(msg).toMatch(/BV1aaaaaaaaa/); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map(), log }, BASE, { force: true })).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("BV1aaaaaaaaa")); // issue-guard: allow (fake BV fixture)
  })();
  await (async () => {
    const l = fresh();
    order(l, `${BASE}-1`); l.setBv(`${BASE}-1`, "BV1bbbbbbbbb"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false })).toMatch(/-1 already has BV/);
  })();
}, 10000);

  it("legacy node upload queue evidence blocks a same-broadcast rerun, even with force", async () => {
    const l = fresh();
    order(l, BASE);
    l.claimUploadPlan(BASE, JSON.stringify({ nodeId: "n1", orderKey: BASE, generation: 1, prepJobId: "p", biliupJobId: "b", input: {} }));
    const msg = await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}-1`, { force: false });
    expect(msg).toMatch(/rerun blocked:.*legacy node upload queue evidence/i);
    expect(await runNowConflict({ ledger: l, transports: new Map() }, `${BASE}-1`, { force: true }))
      .toMatch(/rerun blocked:.*legacy node upload queue evidence/i);
  });

  it("force cannot bypass legacy upload history without a durable journal | another broadcast's BV does not interfere", async () => {
  await (async () => {
    const l = fresh();
    order(l, BASE);
    l.logStep(BASE, "upload_plain", "start");

    const ordinary = await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false, targetKey: BASE });
    const forced = await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: true, targetKey: BASE });
    expect(ordinary).toMatch(/rerun blocked:.*legacy/i);
    expect(forced).toBe(ordinary);
  })();
  await (async () => {
    const l = fresh();
    order(l, "douyin:1:2026-10-16"); l.setBv("douyin:1:2026-10-16", "BV1ccccccccc"); // issue-guard: allow (fake BV fixture)
    expect(await runNowConflict({ ledger: l, transports: new Map() }, BASE, { force: false })).toBeNull();
  })();
}, 10000);
});

describe("same-day derived `_HHMM` keys share the base key's guard (issue #292)", () => {
  const HOUR = 3_600_000;
  const t0 = Date.UTC(2026, 9, 17, 0, 0, 0);
  const span = (l: SyncLedger, key: string, startMs: number, endMs: number): void =>
    l.recordCandidates(key, [{ workerId: "n1", coverage: 1, durationSec: 1, startMs, endMs, totalGapSec: 0 }], "n1");
  const withBv = (l: SyncLedger, key: string, bv: string): void => { order(l, key); l.setBv(key, bv); };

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
