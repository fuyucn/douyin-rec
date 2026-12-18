import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeUploadTarget } from "@drec/core";
import { SyncLedger } from "./ledger.js";
import { Reconciler } from "./reconciler.js";
import type { Broadcast } from "./identity.js";
import type { PipelineDeps } from "./pipeline.js";
import type { NodeRecording, Transport } from "./transport.js";

const START = Date.parse("2026-06-22T01:00:00Z");
const directories: string[] = [];
const ledgers: SyncLedger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function recording(startMs: number, platform = "douyin"): NodeRecording {
  return {
    platform, roomSlug: "test-room", sessionBase: String(startMs), tsFiles: ["/test/source.ts"],
    xmlPath: "/test/source.xml", durationSec: 600, startMs, endMs: startMs + 600_000, totalGapSec: 0,
  };
}

function setup(recordings: NodeRecording[], enabled = true, since = START - 1, blockedManualRounds = 12) {
  const directory = mkdtempSync(join(tmpdir(), "daily-reconciler-"));
  directories.push(directory);
  let ledger = new SyncLedger(join(directory, "drec.db"));
  ledgers.push(ledger);
  const transport: Transport = {
    id: "test-node", listInventory: vi.fn(async () => ({ workerId: "test-node", recordings })),
    isDone: vi.fn(async () => true), pull: vi.fn(async () => undefined),
  };
  const transports = new Map([[transport.id, transport]]);
  const deps: PipelineDeps = {
    ledger, transports, sh: vi.fn(async () => undefined), upload: fakeUploadTarget(), notify: vi.fn(),
    cfg: {
      stageDir: directory, cleanMaxGapSec: 30, cookies: "/test/cookies", uploadMode: "upload",
      uploadMeta: { tag: "test", tid: 21, desc: "test" }, singleDayDraft: enabled, singleDayDraftSince: since,
    },
  };
  const seen: string[] = [];
  const run = vi.fn(async (broadcast: Broadcast) => {
    seen.push(broadcast.streamKey);
    ledger.recordCandidates(broadcast.streamKey, broadcast.members.map((member) => ({
      workerId: member.workerId, coverage: 1, durationSec: member.rec.durationSec,
      startMs: member.rec.startMs, endMs: member.rec.endMs, totalGapSec: member.rec.totalGapSec,
    })));
    const member = ledger.dailyDrafts.get(broadcast.streamKey);
    if (member) {
      ledger.dailyDrafts.claim(broadcast.streamKey, "test-identity");
      ledger.saveUploadJournal(broadcast.streamKey, ledger.get(broadcast.streamKey)!.uploadJournal ?? null,
        JSON.stringify({ bv: "BV_TEST" }), { bv: "BV_TEST", group: "plain", indices: [0], seasonPending: true });
      ledger.dailyDrafts.complete(broadcast.streamKey);
    }
    ledger.markDone(broadcast.streamKey, "BV_TEST");
    return { state: "done" as const, bv: "BV_TEST" };
  });
  const createReconciler = () => new Reconciler({
    platform: "douyin", transports, ledger, pipelineDeps: deps, runPipeline: run,
    reconnectWindowMs: 0, settle: { maxWaitMs: 5, pollMs: 1 }, timeZone: () => "UTC", diskMinGB: 0, blockedManualRounds,
  });
  const restart = () => {
    ledger.close();
    ledgers.splice(ledgers.indexOf(ledger), 1);
    ledger = new SyncLedger(join(directory, "drec.db"));
    ledgers.push(ledger);
    deps.ledger = ledger;
    return { ledger, reconciler: createReconciler() };
  };
  return { ledger, reconciler: createReconciler(), transport, transports, seen, run, restart, deps };
}

async function setupEnrollmentFailure() {
  const recordings = [recording(START)];
  const context = setup(recordings);
  await context.reconciler.reconcileAll();
  expect(context.run).toHaveBeenCalledTimes(1);
  context.deps.cfg.timeZone = "Asia/Shanghai";
  recordings.push(recording(START + 7_200_000));
  await context.reconciler.reconcileAll();
  const blocked = context.ledger.listKeys().find((job) => context.ledger.get(job.streamKey)?.state === "needs_manual");
  expect(blocked).toBeDefined();
  expect(context.ledger.get(blocked!.streamKey)?.error).toContain("[daily-draft enrollment blocked]");
  expect(context.ledger.dailyDrafts.get(blocked!.streamKey)).toBeUndefined();
  return { ...context, key: blocked!.streamKey };
}

describe("daily draft dispatch", () => {
  it("keeps a fractional session crossing midnight in one daily draft after restart", async () => {
    const midnight = Date.parse("2026-06-23T00:00:00Z");
    const session = recording(midnight - 0.25);
    const { ledger, reconciler, run, restart } = setup([session]);
    const key = "douyin:test-room:2026-06-22";

    await reconciler.reconcileAll();
    const enrolled = ledger.dailyDrafts.get(key);
    expect(enrolled).toMatchObject({
      date: "2026-06-22", startMs: midnight - 1, endMs: midnight + 600_000,
      state: "submitted", bv: "BV_TEST", ownerStreamKey: key,
    });

    const recovered = restart();
    await recovered.reconciler.reconcileAll();
    expect(recovered.ledger.listKeys().map(({ streamKey }) => streamKey)).toEqual([key]);
    expect(recovered.ledger.dailyDrafts.get(key)).toEqual(enrolled);
    expect(recovered.ledger.get(key)?.state).toBe("done");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "NaN end", endMs: Number.NaN },
    { name: "infinite end", endMs: Number.POSITIVE_INFINITY },
    { name: "end before start within one millisecond", endMs: START + 0.25 },
  ])("blocks enrollment for $name", async ({ endMs }) => {
    const { ledger, reconciler, run } = setup([{ ...recording(START + 0.75), endMs }]);
    const key = "douyin:test-room:2026-06-22";

    await reconciler.reconcileAll();

    expect(ledger.get(key)?.state).toBe("needs_manual");
    expect(ledger.get(key)?.error).toContain("daily draft registration has invalid session times");
    expect(ledger.dailyDrafts.get(key)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { name: "ordinary retry", force: false, suffix: "" },
    { name: "forced retry", force: true, suffix: "" },
    { name: "forced new submission", force: true, suffix: "-1" },
  ])("rejects $name after enrollment failure instead of creating an ordinary draft", async ({ force, suffix }) => {
    const { reconciler, ledger, run, key } = await setupEnrollmentFailure();
    const result = await reconciler.runNow({ streamKey: key + suffix, force, wait: true });
    expect(result).toMatchObject({ ok: false, code: 409, forceable: false });
    expect(result.error).toContain("registration");
    expect(ledger.dailyDrafts.get(key)).toBeUndefined();
    expect(ledger.get(key)?.state).toBe("needs_manual");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps enrollment failure blocked after restart even when the daily switch is disabled", async () => {
    const { restart, deps, key, run } = await setupEnrollmentFailure();
    deps.cfg.singleDayDraft = false;
    const recovered = restart();
    const result = await recovered.reconciler.runNow({ streamKey: key, force: true, wait: true });
    expect(result).toMatchObject({ ok: false, code: 409, forceable: false });
    expect(recovered.ledger.dailyDrafts.get(key)).toBeUndefined();
    expect(recovered.ledger.get(key)?.state).toBe("needs_manual");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("repeated reconcile ticks on a blocked enrollment add no duplicate events and do not churn updatedAt", async () => {
    const { reconciler, ledger, key } = await setupEnrollmentFailure();
    const events = ledger.getEvents(key);
    const updatedAt = ledger.get(key)!.updatedAt;
    await reconciler.reconcileAll();
    await reconciler.reconcileAll();
    await reconciler.reconcileAll();
    expect(ledger.get(key)!.state).toBe("needs_manual");
    expect(ledger.getEvents(key)).toEqual(events);
    expect(ledger.get(key)!.updatedAt).toBe(updatedAt);
    expect(ledger.dailyDrafts.get(key)).toBeUndefined();
  });

  it("retries enrollment after the time zone is restored and reuses the established archive", async () => {
    const { restart, deps, key, run } = await setupEnrollmentFailure();
    deps.cfg.timeZone = "UTC";
    const recovered = restart();
    const result = await recovered.reconciler.runNow({ streamKey: key, force: true, wait: true });
    expect(result.ok).toBe(true);
    expect(recovered.ledger.dailyDrafts.get(key)).toMatchObject({ state: "submitted", bv: "BV_TEST", timeZone: "UTC" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("recovers original eligibility after disabling and re-enabling daily drafts (force=%s)", async (force) => {
    const { restart, deps, key, run } = await setupEnrollmentFailure();
    deps.cfg.singleDayDraft = false;
    let recovered = restart();
    expect(await recovered.reconciler.runNow({ streamKey: key, force: true, wait: true }))
      .toMatchObject({ ok: false, code: 409, forceable: false });
    deps.cfg.singleDayDraft = true;
    deps.cfg.singleDayDraftSince = START + 14_400_000;
    deps.cfg.timeZone = "UTC";
    recovered = restart();
    const result = await recovered.reconciler.runNow({ streamKey: key, force, wait: true });
    expect(result.ok).toBe(true);
    expect(recovered.ledger.dailyDrafts.get(key)).toMatchObject({ state: "submitted", bv: "BV_TEST", timeZone: "UTC" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("enrolls the whole inventory before dispatch and runs later sessions after the earlier submission", async () => {
    const { ledger, reconciler, seen } = setup([recording(START + 7_200_000), recording(START)]);
    await reconciler.reconcileAll();
    await reconciler.reconcileAll();
    expect(seen).toHaveLength(2);
    const first = ledger.dailyDrafts.get(seen[0]!)!;
    const later = ledger.dailyDrafts.get(seen[1]!)!;
    expect(first.startMs).toBe(START);
    expect(later.startMs).toBe(START + 7_200_000);
    expect(later.dayKey).toBe(first.dayKey);
    expect(later).toMatchObject({ state: "submitted", bv: "BV_TEST", ownerStreamKey: seen[0] });
    await reconciler.reconcileAll();
    expect(seen).toHaveLength(2);
  });

  it("does not enroll historical jobs or sessions that predate enabling", async () => {
    const { ledger, reconciler } = setup([recording(START)], true, START + 1);
    await reconciler.reconcileAll();
    const [job] = ledger.listKeys();
    expect(ledger.dailyDrafts.get(job!.streamKey)).toBeUndefined();
    const second = setup([recording(START)]);
    second.ledger.upsertPending("douyin:test-room:2026-06-22", START);
    await second.reconciler.reconcileAll();
    expect(second.ledger.dailyDrafts.get("douyin:test-room:2026-06-22")).toBeUndefined();
  });

  it("keeps default-off jobs outside daily targets", async () => {
    const { ledger, reconciler } = setup([recording(START)], false);
    await reconciler.reconcileAll();
    expect(ledger.listKeys()).toHaveLength(1);
    expect(ledger.dailyDrafts.get(ledger.listKeys()[0]!.streamKey)).toBeUndefined();
  });

  it("does not skip an unresolved earlier member or count waiting as upload failures", async () => {
    const { ledger, reconciler, run } = setup([recording(START + 7_200_000)]);
    const early = "douyin:test-room:2026-06-22";
    ledger.enrollDailyDraft({ streamKey: early, platform: "douyin", roomSlug: "test-room", startMs: START,
      endMs: START + 600_000, timeZone: "UTC" });
    ledger.dailyDrafts.claim(early, "test-identity");
    ledger.setState(early, "needs_manual", { error: "uncertain submission" });
    await reconciler.reconcileAll();
    expect(run).not.toHaveBeenCalled();
    const later = ledger.listKeys().find((job) => job.streamKey !== early)!;
    expect(ledger.get(later.streamKey)).toMatchObject({ state: "pending", fails: 0 });
  });

  it("does not dispatch while selected worker inventory is unknown", async () => {
    const { reconciler, transport, run } = setup([recording(START)]);
    vi.mocked(transport.listInventory).mockRejectedValue(new Error("unreachable"));
    await reconciler.reconcileAll();
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a forced new submission of an enrolled member", async () => {
    const { reconciler, run } = setup([recording(START)]);
    const result = await reconciler.runNow({ streamKey: "douyin:test-room:2026-06-22-1", force: true, wait: true });
    expect(result).toMatchObject({ ok: false, code: 409, forceable: false });
    expect(result.error).toContain("duplicate parts");
    expect(run).not.toHaveBeenCalled();
  });

  it("does not allow force to skip an unresolved earlier daily member", async () => {
    const { ledger, reconciler, run } = setup([recording(START), recording(START + 7_200_000)]);
    const result = await reconciler.runNow({ streamKey: "douyin:test-room:2026-06-22_0300", force: true, wait: true });
    expect(result).toMatchObject({ ok: false, code: 409, forceable: false });
    expect(run).not.toHaveBeenCalled();
    expect(ledger.dailyDrafts.get("douyin:test-room:2026-06-22_0100")?.state).toBe("pending");
  });

  it("does not silently activate raw legacy flags without a server activation time", async () => {
    const { ledger, reconciler } = setup([recording(START)], true, Number.NaN);
    await reconciler.reconcileAll();
    expect(ledger.dailyDrafts.get(ledger.listKeys()[0]!.streamKey)).toBeUndefined();
  });

  it("does not let force bypass unknown selected inventory for a daily target", async () => {
    const { reconciler, transports, run } = setup([recording(START)]);
    transports.set("missing", {
      id: "missing", listInventory: vi.fn(async () => { throw new Error("unreachable"); }),
      isDone: vi.fn(async () => true), pull: vi.fn(async () => undefined),
    });
    const result = await reconciler.runNow({ streamKey: "douyin:test-room:2026-06-22", force: true, wait: true });
    expect(result).toMatchObject({ ok: false, code: 409, forceable: false });
    expect(result.error).toContain("order is unknown");
    expect(run).not.toHaveBeenCalled();
  });

  it("waits for complete inventory before freezing a broadcast start and daily order", async () => {
    const { reconciler, transports, ledger, run } = setup([recording(START + 60_000)], true, START - 60_000);
    const missing: Transport = {
      id: "missing", listInventory: vi.fn(async () => { throw new Error("unreachable"); }),
      isDone: vi.fn(async () => true), pull: vi.fn(async () => undefined),
    };
    transports.set(missing.id, missing);
    await reconciler.reconcileAll();
    expect(ledger.listKeys()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    missing.listInventory = vi.fn(async () => ({ workerId: missing.id, recordings: [recording(START)] }));
    await reconciler.reconcileAll();
    expect(run).toHaveBeenCalledTimes(1);
    const key = ledger.listKeys()[0]!.streamKey;
    expect(ledger.dailyDrafts.get(key)).toMatchObject({ startMs: START, state: "submitted" });
  });

  it("enrolls a parked new job after restart and inventory recovery without adopting historical jobs", async () => {
    const { reconciler, transports, ledger, run, restart } = setup([recording(START)], true, START - 1, 2);
    const missing: Transport = {
      id: "missing", listInventory: vi.fn(async () => { throw new Error("unreachable"); }),
      isDone: vi.fn(async () => true), pull: vi.fn(async () => undefined),
    };
    transports.set(missing.id, missing);
    await reconciler.reconcileAll();
    await reconciler.reconcileAll();
    const key = "douyin:test-room:2026-06-22";
    expect(ledger.get(key)?.state).toBe("needs_manual");
    expect(ledger.dailyDrafts.get(key)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    const recovered = restart();
    missing.listInventory = vi.fn(async () => ({ workerId: missing.id, recordings: [recording(START)] }));
    await recovered.reconciler.reconcileAll();
    expect(recovered.ledger.dailyDrafts.get(key)).toMatchObject({ startMs: START, state: "pending" });
    expect(run).not.toHaveBeenCalled();
    const result = await recovered.reconciler.runNow({ streamKey: key, wait: true });
    expect(result.ok).toBe(true);
    expect(recovered.ledger.dailyDrafts.get(key)).toMatchObject({ state: "submitted", bv: "BV_TEST" });
  });
});
