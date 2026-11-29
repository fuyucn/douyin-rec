import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobAbortedError } from "@drec/core";
import type { Transport } from "@drec/orchestrator";
import { FULL_CLEANUP, Scenario } from "./harness/scenario.js";
import { pastStartMs } from "./harness/fake-recordings.js";
import { expectSubmittedHeld } from "./harness/invariants.js";
import { cleanupSourcesShared, defaultRmStage, recordCleanFailure, type PipelineCleanup } from "../../packages/orchestrator/src/pipeline.js";
import { hasUploadFinalizationHistory, UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";
import { PART_GROUP_CANONICAL } from "../../packages/orchestrator/src/verify.js";

const COMMON = { sourceAfterDone: true, stageAfterDone: true, stageSourceAfterMerge: false } as const;
const CLEAN_ALERT = "清理";

let s: Scenario;
afterEach(() => s?.dispose());

const record = (sc: Scenario): void => {
  sc.record({ sessions: [
    { startMs: pastStartMs(0, 10, 0), segments: 3, segSec: 600 },
    { startMs: pastStartMs(0, 10, 30) + 10_000, segments: 3, segSec: 600 },
  ] });
};
const cleanAlerts = (sc: Scenario): number =>
  sc.notifications.filter((n) => n.kind === "error" && n.stage === CLEAN_ALERT).length;

const stageImage = (sc: Scenario) => sc.stageResidue().map((file) => [file, readFileSync(join(sc.stageDir, file), "hex")]);
const sourceImage = (sc: Scenario) => sc.sessions.flatMap((session) => [...session.tsFiles, session.xmlPath, session.sessionJson])
  .map((file) => [file, existsSync(file) ? readFileSync(file, "hex") : null]);
const partImage = (sc: Scenario) => Object.values(PART_GROUP_CANONICAL).map((group) => [group, [...sc.ledger.doneParts(sc.onlyKey(), group)]]);

function expectStageOwner(sc: Scenario): void {
  expect(sc.jobState(sc.onlyKey())).toBe("needs_manual");
  expect(hasUploadFinalizationHistory(sc.ledger, sc.onlyKey())).toBe(false);
  expect(sc.fake.calls).toEqual([]);
  expect(sc.notifications.filter((event) => event.kind === "stageReady")).toHaveLength(1);
}

function sharedCleanup(sc: Scenario, options: {
  merged?: boolean; rmStage?: typeof defaultRmStage; cleanup?: PipelineCleanup;
} = {}) {
  const key = sc.onlyKey();
  return cleanupSourcesShared({
    streamKey: key, ledger: sc.ledger, transports: sc.transports,
    members: sc.sessions.map((session) => ({ workerId: "local", rec: session })),
    cleanup: options.cleanup ?? COMMON,
    ...(options.merged ? { stagePulledSources: sc.sessions.flatMap((session) => session.tsFiles.map((file) => join(sc.stageSubOf(key), basename(file)))) } : {}),
    rmStage: options.rmStage ?? defaultRmStage, log: () => {},
    notify: (event) => sc.notifications.push(event),
  });
}

function historicalFailure(sc: Scenario, node: "clean_source" | "clean_stage_src" | "clean_stage", error = "historical cleanup failure"): void {
  recordCleanFailure({ ledger: sc.ledger, streamKey: sc.onlyKey(), node, error,
    notify: (event) => sc.notifications.push(event), log: () => {} });
}

/** 包一层 transport:统计 cleanup / pull 调用;`onCleanup` 可在每次删源前注入失败或播种。 */
function probe(onCleanup: (calls: number) => void) {
  const calls = { cleanup: 0, pull: 0 };
  const wrap = (base: Transport): Transport => {
    const t = Object.create(base) as Transport;
    t.cleanup = async (paths) => { calls.cleanup++; onCleanup(calls.cleanup); return base.cleanup!(paths); };
    t.pull = async (remote, dir) => { calls.pull++; return base.pull(remote, dir); };
    return t;
  };
  return { calls, wrap };
}

describe("e2e: 分段模式清理失败只告警、不补跑(#429)", () => {
  it("segmented stage cleanup reports one source failure and restart does not repull or retry", async () => {
    let fail = true;
    const p = probe(() => { if (fail) throw new Error("注入:节点磁盘只读"); });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", steps: { mergeSegments: false }, cleanup: { ...FULL_CLEANUP } },
      cleanupBackfillThrottleMs: 0,
      wrapTransport: (base) => p.wrap(base),
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    expect(s.ledger.getNodeState(key, "clean_source")?.state).toBe("failed");
    expect(cleanAlerts(s)).toBe(1);
    expect(p.calls.cleanup).toBeGreaterThan(0);
    const failure = s.ledger.getNodeState(key, "clean_source");
    const retained = stageImage(s);
    const pulls = p.calls.pull;
    const cleanups = p.calls.cleanup;

    fail = false;
    for (let i = 0; i < 3; i++) { await s.restart(); await s.reconcile(); }
    expect(p.calls.pull, "补跑会把整场源 pull 回 master").toBe(pulls);
    expect(p.calls.cleanup).toBe(cleanups);
    expect(s.ledger.getNodeState(key, "clean_source")?.state).toBe("failed");
    expectStageOwner(s);
    expect(s.ledger.getNodeState(key, "clean_source")).toEqual(failure);
    expect(stageImage(s)).toEqual(retained);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(cleanAlerts(s)).toBe(1);
  });
});

describe("e2e: 合并模式补跑次数上限 3(#429)", () => {
  it("a historical done owner at the three-attempt cap cannot authorize more cleanup", async () => {
    const p = probe(() => { throw new Error("注入:节点磁盘只读"); });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { ...COMMON } },
      cleanupBackfillThrottleMs: 0,
      wrapTransport: (base) => p.wrap(base),
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    const perRun = p.calls.cleanup;
    expect(perRun).toBeGreaterThan(0);
    s.ledger.syncNodeState(key, "clean_source", "failed", { attempts: 3 });
    s.ledger.setState(key, "done", {}, { force: true });
    const failure = s.ledger.getNodeState(key, "clean_source");
    const retained = stageImage(s);
    for (let i = 0; i < 6; i++) { await s.restart(); await s.reconcile(); }
    expect(p.calls.cleanup).toBe(perRun);
    expect(s.ledger.getNodeState(key, "clean_source")?.state).toBe("failed");
    expect(s.ledger.getNodeState(key, "clean_source")?.attempts).toBe(3);
    expect(s.jobState(key)).toBe("done");
    expect(cleanAlerts(s)).toBe(1);
    const outcome = await sharedCleanup(s);
    expect(outcome).toMatchObject({ ok: false, blocked: UPLOAD_FINALIZATION_HOLD });
    expect(s.jobState(key)).toBe("needs_manual");
    expect(p.calls.cleanup).toBe(perRun);
    expect(s.ledger.getNodeState(key, "clean_source")).toEqual(failure);
    expect(stageImage(s)).toEqual(retained);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(s.fake.calls).toEqual([]);
    expect(cleanAlerts(s)).toBe(1);
  });

  it("a real history-free shared retry resets source failure and attempts without automatic replay", async () => {
    let fail = true;
    const p = probe(() => { if (fail) throw new Error("注入:节点磁盘只读"); });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { ...COMMON } },
      cleanupBackfillThrottleMs: 0,
      wrapTransport: (base) => p.wrap(base),
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    expect(s.ledger.getNodeState(key, "clean_source")?.state).toBe("failed");
    s.ledger.syncNodeState(key, "clean_source", "failed", { attempts: 2 });
    const retained = stageImage(s);
    fail = false;
    await s.restart(); await s.reconcile();
    expect(s.ledger.getNodeState(key, "clean_source")).toMatchObject({ state: "failed", attempts: 2 });
    const result = await sharedCleanup(s);
    expect(result.ok).toBe(true);
    expect(s.ledger.getNodeState(key, "clean_source")).toMatchObject({ state: "done", attempts: 0 });
    const n = p.calls.cleanup;
    await s.restart(); await s.reconcile();
    expect(p.calls.cleanup).toBe(n);
    expect(stageImage(s)).toEqual(retained);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toEqual([]);
    expectStageOwner(s);
    expect(cleanAlerts(s)).toBe(1);
  });
});

describe("e2e: history-free cleanup resets only the steps it actually completes (#429)", () => {
  it("merged stage source cleanup resets its own failure but preserves historical whole-stage failure", async () => {
    s = await Scenario.create({ cfg: { uploadMode: "stage", cleanup: { sourceAfterDone: false, stageAfterDone: true, stageSourceAfterMerge: false } } });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    s.ledger.syncNodeState(key, "clean_stage_src", "failed", { error: "old redundant-source failure", attempts: 2 });
    s.ledger.syncNodeState(key, "clean_stage", "failed", { error: "old product cleanup failure", attempts: 2 });
    const wholeStage = s.ledger.getNodeState(key, "clean_stage");
    const products = s.stageResidue().filter((file) => file.endsWith(".mp4"));
    expect(products).toHaveLength(3);
    const result = await sharedCleanup(s, { merged: true, cleanup: { ...FULL_CLEANUP, sourceAfterDone: false } });
    expect(result.ok).toBe(true);
    expect(s.ledger.getNodeState(key, "clean_stage_src")).toMatchObject({ state: "done", attempts: 0, error: null });
    expect(s.ledger.getNodeState(key, "clean_stage")).toEqual(wholeStage);
    expect(s.stageResidue().filter((file) => file.endsWith(".ts"))).toEqual([]);
    expect(s.stageResidue().filter((file) => file.endsWith(".mp4"))).toEqual(products);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expectStageOwner(s);
  });

  it("segmented stage delivery clears an inapplicable source-copy failure without deleting its products", async () => {
    s = await Scenario.create({ cfg: { uploadMode: "stage", steps: { mergeSegments: false }, cleanup: { sourceAfterDone: false, stageAfterDone: true, stageSourceAfterMerge: false } } });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    s.ledger.syncNodeState(key, "clean_stage_src", "failed", { error: "old source-copy failure", attempts: 2 });
    s.ledger.syncNodeState(key, "clean_stage", "failed", { error: "old product cleanup failure", attempts: 2 });
    const wholeStage = s.ledger.getNodeState(key, "clean_stage");
    const retained = stageImage(s);
    const result = await sharedCleanup(s, { cleanup: { ...FULL_CLEANUP } });
    expect(result.ok).toBe(true);
    expect(s.ledger.getNodeState(key, "clean_stage_src")).toMatchObject({ state: "done", attempts: 0, error: null });
    expect(s.ledger.getNodeState(key, "clean_stage")).toEqual(wholeStage);
    expect(stageImage(s)).toEqual(retained);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toEqual([]);
    expectStageOwner(s);
  });

  it("a real redundant-source removal failure resets after shared retry while product failure remains", async () => {
    let fail = true;
    const rmStage = vi.fn(async (paths: string[]) => {
      if (fail) throw new Error("injected read-only stage");
      await defaultRmStage(paths);
    });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { stageAfterDone: true, sourceAfterDone: false, stageSourceAfterMerge: true } },
      cleanupBackfillThrottleMs: 0,
      deps: { rmStage },
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    expect(rmStage).toHaveBeenCalledTimes(1);
    expect(s.ledger.getNodeState(key, "clean_stage_src")?.state).toBe("failed");
    s.ledger.syncNodeState(key, "clean_stage_src", "failed", { attempts: 2 });
    s.ledger.syncNodeState(key, "clean_stage", "failed", { error: "historical product cleanup failure", attempts: 2 });
    const wholeStage = s.ledger.getNodeState(key, "clean_stage");
    const products = s.stageResidue().filter((file) => file.endsWith(".mp4"));
    expect(cleanAlerts(s)).toBe(1);
    fail = false;
    await s.restart(); await s.reconcile();
    expect(rmStage).toHaveBeenCalledTimes(1);
    const result = await sharedCleanup(s, { merged: true, cleanup: { ...FULL_CLEANUP, sourceAfterDone: false }, rmStage });
    expect(result.ok).toBe(true);
    expect(rmStage).toHaveBeenCalledTimes(2);
    expect(s.ledger.getNodeState(key, "clean_stage_src")).toMatchObject({ state: "done", attempts: 0, error: null });
    expect(s.ledger.getNodeState(key, "clean_stage")).toEqual(wholeStage);
    expect(s.stageResidue().filter((file) => file.endsWith(".mp4"))).toEqual(products);
    expect(cleanAlerts(s)).toBe(1);
    expectStageOwner(s);
  });
});

describe("e2e: 用户停止不记 failed(#429)", () => {
  it("an actual stage-source removal abort is not recorded as cleanup failure or alerted", async () => {
    const rmStage = vi.fn(async () => { throw new JobAbortedError(); });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { ...COMMON, sourceAfterDone: false, stageSourceAfterMerge: true } },
      deps: { rmStage },
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    expect(rmStage).toHaveBeenCalledTimes(1);
    expect(s.ledger.getNodeState(key, "clean_stage_src")?.state).not.toBe("failed");
    expect(s.ledger.getNodeState(key, "clean_stage")?.state).not.toBe("failed");
    expect(cleanAlerts(s)).toBe(0);
    expect(s.stageResidue().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
  });

  it("an actual node-source cleanup abort is not recorded as failure or alerted", async () => {
    const p = probe(() => { throw new JobAbortedError(); });
    s = await Scenario.create({ cfg: { uploadMode: "stage", cleanup: { ...COMMON } }, wrapTransport: (base) => p.wrap(base) });
    record(s);
    await s.reconcile();
    expectStageOwner(s);
    expect(p.calls.cleanup).toBeGreaterThan(0);
    expect(s.ledger.getNodeState(s.onlyKey(), "clean_source")?.state ?? "none").not.toBe("failed");
    expect(cleanAlerts(s)).toBe(0);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
  });
});

describe("e2e: 补跑次数只在派发被接受时计数(#429 二轮)", () => {
  it("a busy dispatcher and later idle slot cannot authorize historical done cleanup or increase attempts", async () => {
    let fail = true;
    const p = probe(() => { if (fail) throw new Error("注入:节点磁盘只读"); });
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { ...COMMON } },
      cleanupBackfillThrottleMs: 0,
      wrapTransport: (base) => p.wrap(base),
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectStageOwner(s);
    expect(p.calls.cleanup).toBeGreaterThan(0);
    expect(s.ledger.getNodeState(key, "clean_source")?.attempts).toBe(0);
    s.ledger.setState(key, "done", {}, { force: true });
    const failure = s.ledger.getNodeState(key, "clean_source");
    const retained = stageImage(s);
    fail = false;
    await s.restart();
    const before = p.calls.cleanup;
    const d = (s.reconciler as unknown as { dispatcher: { tryDispatch: (k: string, r: () => Promise<void>) => Promise<void> | null } }).dispatcher;
    expect(d.tryDispatch(key, () => new Promise<void>((r) => setTimeout(r, 100)))).not.toBeNull();
    await s.reconcile();
    expect(p.calls.cleanup).toBe(before);
    expect(s.ledger.getNodeState(key, "clean_source")?.attempts).toBe(0);
    await s.restart(); await s.reconcile();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(p.calls.cleanup).toBe(before);
    expect(s.ledger.getNodeState(key, "clean_source")).toEqual(failure);
    expect(stageImage(s)).toEqual(retained);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(s.fake.calls).toEqual([]);
    expect(cleanAlerts(s)).toBe(1);
  });
});

describe("e2e: done 场补跑只清理(#429 二轮)", () => {
  it("historical done with partially missing products holds without replay or erasing cleanup failure", async () => {
    const rmStage = vi.fn(async () => { throw new Error("injected read-only stage"); });
    s = await Scenario.create({
      cfg: { cleanup: { stageAfterDone: true, sourceAfterDone: false, stageSourceAfterMerge: false } },
      cleanupBackfillThrottleMs: 0,
      deps: { rmStage },
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectSubmittedHeld(s, key, { parts: 3 });
    historicalFailure(s, "clean_stage");
    s.ledger.setState(key, "done", {}, { force: true });
    expect(s.ledger.getNodeState(key, "clean_stage")?.state).toBe("failed");
    // 部分成品已被(人工 / 上一轮部分成功)删掉:只剩 plain
    const sub = s.stageSubOf(key);
    for (const f of readdirSync(sub)) if (/_(danmu|livechat)\.mp4$/.test(f)) rmSync(`${sub}/${f}`, { force: true });
    const calls = s.fake.calls.length;
    const failure = s.ledger.getNodeState(key, "clean_stage");
    const retained = stageImage(s);
    const sources = sourceImage(s);
    const parts = partImage(s);
    const row = s.ledger.get(key)!;
    await s.restart(); await s.reconcile();
    expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD,
      bv: row.bv, uploadJournal: row.uploadJournal, uploadPlan: row.uploadPlan, uploadStatus: row.uploadStatus });
    expect(s.fake.calls).toHaveLength(calls);
    expect(s.notifications.filter((n) => /删稿重来|产物缺失/.test(String((n as { message?: string }).message)))).toEqual([]);
    expect(s.ledger.getNodeState(key, "clean_stage")).toEqual(failure);
    expect(rmStage).not.toHaveBeenCalled();
    expect(stageImage(s)).toEqual(retained);
    expect(sourceImage(s)).toEqual(sources);
    expect(partImage(s)).toEqual(parts);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(cleanAlerts(s)).toBe(1);
  });
});

describe("e2e: 分段续跑 resumeSegmentAppends 清理复位 / 记账分支(#429 二轮)", () => {
  const cfg = { steps: { mergeSegments: false, burnDanmu: false, burnLivechat: false }, cleanup: { ...FULL_CLEANUP, sourceAfterDone: false } } as const;
  const interrupt = async (sc: Scenario): Promise<string> => {
    sc.record({ sessions: [{ startMs: pastStartMs(0, 10, 0), segments: 2, segSec: 600 }] });
    await sc.reconcile();
    const key = sc.onlyKey();
    expectSubmittedHeld(sc, key, { parts: 2 });
    sc.ledger.setState(key, "failed", { error: "进程重启中断" }, { force: true });
    return key;
  };

  it("segmented finalization resume preserves failed cleanup facts rather than resetting them without authority", async () => {
    const rmStage = vi.fn(defaultRmStage);
    s = await Scenario.create({ cfg, deps: { rmStage } });
    const key = await interrupt(s);
    s.ledger.syncNodeState(key, "clean_stage_src", "failed", { error: "旧", attempts: 2 });
    s.ledger.syncNodeState(key, "clean_stage", "failed", { error: "旧", attempts: 2 });
    const failures = [s.ledger.getNodeState(key, "clean_stage_src"), s.ledger.getNodeState(key, "clean_stage")];
    const retained = stageImage(s);
    const sources = sourceImage(s);
    const parts = partImage(s);
    const calls = s.fake.calls.length;
    const bv = s.ledger.get(key)?.bv;
    await s.reconcile();
    expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD, bv });
    expect([s.ledger.getNodeState(key, "clean_stage_src"), s.ledger.getNodeState(key, "clean_stage")]).toEqual(failures);
    expect(rmStage).not.toHaveBeenCalled();
    expect(s.fake.calls).toHaveLength(calls);
    expect(stageImage(s)).toEqual(retained);
    expect(sourceImage(s)).toEqual(sources);
    expect(partImage(s)).toEqual(parts);
    expect(cleanAlerts(s)).toBe(0);
  });

  it("segmented resume retains historical cleanup failures and their one-time alerts without retrying removal", async () => {
    let fail = false;
    const rmStage = vi.fn(async (paths: string[]) => {
      if (fail) throw new Error("injected read-only stage");
      await defaultRmStage(paths);
    });
    s = await Scenario.create({
      cfg,
      deps: { rmStage },
    });
    const key = await interrupt(s);
    historicalFailure(s, "clean_stage_src");
    historicalFailure(s, "clean_stage");
    expect(cleanAlerts(s)).toBe(2);
    const failures = [s.ledger.getNodeState(key, "clean_stage_src"), s.ledger.getNodeState(key, "clean_stage")];
    const retained = stageImage(s);
    const sources = sourceImage(s);
    const parts = partImage(s);
    const calls = s.fake.calls.length;
    const bv = s.ledger.get(key)?.bv;
    fail = true;
    await s.reconcile();
    expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD, bv });
    expect(s.ledger.getNodeState(key, "clean_stage_src")?.state).toBe("failed");
    expect(s.ledger.getNodeState(key, "clean_stage")?.state).toBe("failed");
    expect([s.ledger.getNodeState(key, "clean_stage_src"), s.ledger.getNodeState(key, "clean_stage")]).toEqual(failures);
    expect(rmStage).not.toHaveBeenCalled();
    expect(s.fake.calls).toHaveLength(calls);
    expect(stageImage(s)).toEqual(retained);
    expect(sourceImage(s)).toEqual(sources);
    expect(partImage(s)).toEqual(parts);
    expect(cleanAlerts(s)).toBe(2);
  });
});
