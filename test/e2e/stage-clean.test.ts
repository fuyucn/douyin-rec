import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario } from "./harness/scenario.js";
import { pastStartMs } from "./harness/fake-recordings.js";
import { expectSubmittedHeld } from "./harness/invariants.js";
import type { Transport } from "@drec/orchestrator";
import { cleanupSourcesShared, defaultRmStage } from "../../packages/orchestrator/src/pipeline.js";
import { hasUploadFinalizationHistory, UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";

// #60:常见配置 = 只开「完成后删源 + 完成后清 stage」,不开「合并后删 stage 源段」。
const COMMON = { sourceAfterDone: true, stageAfterDone: true, stageSourceAfterMerge: false } as const;
const VIDEO = /\.(ts|flv|mp4)$/i;

let s: Scenario;
afterEach(() => s?.dispose());

const record = (sc: Scenario): void => {
  sc.record({ sessions: [
    { startMs: pastStartMs(0, 10, 0), segments: 3, segSec: 600 },
    { startMs: pastStartMs(0, 10, 30) + 10_000, segments: 3, segSec: 600 },
  ] });
};
const stageVideos = (sc: Scenario): string[] => sc.stageResidue().filter((f) => VIDEO.test(f) || /(^|\/)\.(work|upload)\//.test(f));

describe("e2e: 完成后清 stage 一并清视频类内容(#60)", () => {
  it("merged submission retains pulled sources and products without native member qualification", async () => {
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } } });
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(stageVideos(s).filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(stageVideos(s).some((file) => file.endsWith(".mp4"))).toBe(true);
  });

  it("segmented submission retains source copies and intermediate products on finalization hold", async () => {
    s = await Scenario.create({ cfg: { steps: { mergeSegments: false }, cleanup: { ...COMMON } } });
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 18 });
    expect(stageVideos(s).filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    expect(stageVideos(s).some((file) => file.endsWith(".mp4"))).toBe(true);
  });

  it("未开 stageAfterDone → stage 视频一概不动(回归)", async () => {
    s = await Scenario.create({ cfg: { cleanup: { sourceAfterDone: true, stageAfterDone: false, stageSourceAfterMerge: false } } });
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(stageVideos(s).filter((f) => f.endsWith(".ts"))).toHaveLength(6);
    expect(stageVideos(s).some((f) => f.endsWith(".mp4"))).toBe(true);
  });

  it("stage 模式(无稿件号、needs_manual)→ 即便开了 stageAfterDone 也不动 stage", async () => {
    s = await Scenario.create({ cfg: { uploadMode: "stage", cleanup: { ...COMMON } } });
    record(s);
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(stageVideos(s).filter((f) => f.endsWith(".ts"))).toHaveLength(6);
    expect(stageVideos(s).some((f) => f.endsWith(".mp4"))).toBe(true);
    expect(s.ledger.get(s.onlyKey())?.uploadJournal ?? null).toBeNull();
    expect(hasUploadFinalizationHistory(s.ledger, s.onlyKey())).toBe(false);
    expect(s.fake.calls).toEqual([]);
    expect(s.notifications.filter((event) => event.kind === "stageReady")).toHaveLength(1);
  });

  it("unavailable count remains diagnostic and retains submitted stage and node sources", async () => {
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } } });
    s.fake.countAvailable = false;
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(await s.fake.countVideoParts(s.fake.onlyArchive.bv)).toBeNull();
    expect(stageVideos(s).filter((f) => f.endsWith(".ts"))).toHaveLength(6);
    expect(stageVideos(s).some((f) => f.endsWith(".mp4"))).toBe(true);
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
  });

  it("a short diagnostic count cannot authorize cleanup or replace the native qualification reason", async () => {
    const countParts = vi.fn(async () => 1);
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } }, deps: { countParts } });
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(countParts).not.toHaveBeenCalled();
    expect(await countParts()).toBe(1);
    await s.reconcile();
    expect(countParts).toHaveBeenCalledTimes(1);
    expect(s.ledger.get(s.onlyKey())?.error).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(stageVideos(s).some((f) => f.endsWith(".mp4"))).toBe(true);
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
  });

  it("lagging then matching diagnostic counts never authorize deletion", async () => {
    const countParts = vi.fn(async (bv: string) => s.fake.countVideoParts(bv));
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } }, deps: { countParts } });
    s.fake.countLagReads = 2;
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(countParts).not.toHaveBeenCalled();
    const before = s.stageResidue();
    const bv = s.fake.onlyArchive.bv;
    expect(await countParts(bv)).toBe(2);
    expect(await countParts(bv)).toBe(2);
    expect(await countParts(bv)).toBe(3);
    await s.reconcile();
    expect(countParts).toHaveBeenCalledTimes(3);
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(s.stageResidue()).toEqual(before);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
  });

  it("an absent count callback cannot authorize stage cleanup", async () => {
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } }, deps: { countParts: undefined } });
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 3 });
    expect(stageVideos(s).filter((file) => file.endsWith(".ts"))).toHaveLength(6);
  });

  // ── 收尾补跑 ──
  const keep = (sc: Scenario): string[] => sc.stageResidue().filter((f) => /\.(xml|ass)$|\.session\.json$/.test(f));

  it("回读取不到分P数:首轮转人工后再对账一轮不产生变化、不重复上传、不重复清理", async () => {
    s = await Scenario.create({ cfg: { cleanup: { ...COMMON } }, cleanupBackfillThrottleMs: 0 });
    s.fake.countAvailable = false;
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expectSubmittedHeld(s, key, { parts: 3 });
    const before = s.stageResidue();
    const row = s.ledger.get(key);
    const events = s.ledger.getEvents(key);
    const calls = s.fake.calls.length;
    await s.reconcile();
    expect(s.stageResidue()).toEqual(before);
    expect(s.ledger.get(key)).toEqual(row);
    expect(s.ledger.getEvents(key)).toEqual(events);
    expect(s.fake.calls, "补跑不得重复上传").toHaveLength(calls);
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
  });

  it("history-free stage cleanup retains products, session metadata, job log and the last node XML", async () => {
    s = await Scenario.create({ cfg: { uploadMode: "stage", cleanup: { ...COMMON, stageSourceAfterMerge: true } }, cleanupBackfillThrottleMs: 0 });
    record(s);
    await s.reconcile();
    expect(stageVideos(s).filter((file) => file.endsWith(".ts"))).toEqual([]);
    expect(stageVideos(s).filter((file) => file.endsWith(".mp4"))).toHaveLength(3);
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(hasUploadFinalizationHistory(s.ledger, s.onlyKey())).toBe(false);
    expect(s.fake.calls).toEqual([]);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toEqual([]);
    expect(s.recordingFiles().filter((file) => file.endsWith(".session.json"))).toHaveLength(2);
    expect(existsSync(join(s.stageSubOf(s.onlyKey()), "job.log"))).toBe(true);
    expect(s.recordingFiles().some((f) => f.endsWith(".xml"))).toBe(true);
    expect(s.notifications.filter((event) => event.kind === "stageReady")).toHaveLength(1);
  });

  const tsCount = (sc: Scenario): number => stageVideos(sc).filter((f) => f.endsWith(".ts")).length;
  const NO_READBACK = [
    { name: "未注入分P查询", mk: (_scenario: Scenario): void => {}, deps: { countParts: undefined } },
  ] as const;

  it("分段主路径 回读取不到 → 保留 stage 与节点源 + needs_manual(#327)", async () => {
    s = await Scenario.create({ cfg: { steps: { mergeSegments: false }, cleanup: { ...COMMON } } });
    s.fake.countAvailable = false;
    record(s);
    await s.reconcile();
    expectSubmittedHeld(s, s.onlyKey(), { parts: 18 });
    expect(tsCount(s)).toBe(6);
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
  });

  describe.each(NO_READBACK)("$name", ({ mk, deps }) => {
    it("merged resume completes preprocessing and submission but holds all sources without readback", async () => {
      let boom = true;
      s = await Scenario.create({
        cfg: { cleanup: { ...COMMON } }, deps,
        shellFault: (cmd) => boom && /\bburn\b/.test(cmd) && /--style\s+livechat/.test(cmd),
      });
      mk(s);
      record(s);
      await s.reconcile();
      const key = s.onlyKey();
      expect(s.jobState(key)).toBe("failed");           // 中途中断
      expect(s.ledger.get(key)?.bv).toBeTruthy();       // 稿件号已落库
      expect(tsCount(s)).toBe(6);
      boom = false;
      await s.reconcile();                              // 续跑(resumeAppends)
      expectSubmittedHeld(s, key, { parts: 3 });
      expect(tsCount(s)).toBe(6);
      expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
    });

    it("segmented submission without readback holds stage copies and node sources", async () => {
      s = await Scenario.create({ cfg: { steps: { mergeSegments: false }, cleanup: { ...COMMON } }, deps });
      mk(s);
      record(s);
      await s.reconcile();
      expectSubmittedHeld(s, s.onlyKey(), { parts: 18 });
      expect(tsCount(s)).toBe(6);
      expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(6);
    });

    it("interrupted segmented finalization retains submitted artifacts without replay", async () => {
      s = await Scenario.create({ cfg: { steps: { mergeSegments: false }, cleanup: { ...COMMON, sourceAfterDone: false, stageAfterDone: false } }, deps }); // Keep submitted artifacts to model a crash before final cleanup.
      mk(s);
      record(s);
      await s.reconcile();
      const key = s.onlyKey();
      expectSubmittedHeld(s, key, { parts: 18 });
      expect(s.ledger.get(key)?.bv).toBeTruthy();
      // 模拟「进程重启中断」:job 退回 failed(稿件号与 stage 产物保留),下一轮对账走 resumeSegmentAppends。
      // merge 节点标 failed(而非全部 done)= 不走「所有节点已完成 → 仅收尾」的幂等捷径。
      s.ledger.setState(key, "failed", { error: "进程重启中断" }, { force: true });
      s.ledger.syncNodeState(key, "merge", "failed", { error: "进程重启中断" });
      const calls = s.fake.calls.length;
      const bv = s.ledger.get(key)?.bv;
      const retained = s.stageResidue().map((file) => [file, readFileSync(join(s.stageDir, file), "hex")]);
      s.patchConfig({ cleanup: { ...COMMON, sourceAfterDone: false, stageAfterDone: true } });
      await s.reconcile();
      expect(s.jobState(key)).toBe("needs_manual");
      expect(s.ledger.get(key)).toMatchObject({ bv, error: UPLOAD_FINALIZATION_HOLD });
      expect(s.fake.calls, "续跑不得重复上传").toHaveLength(calls);
      expect(s.stageResidue().map((file) => [file, readFileSync(join(s.stageDir, file), "hex")])).toEqual(retained);
      expect(s.fake.onlyArchive.parts).toHaveLength(18);
      expect(tsCount(s)).toBe(6);
      expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    });
  });

  it("合并模式续跑发现已提交 P1 内容变化 → 转人工并保留源", async () => {
    s = await Scenario.create({ cfg: { steps: { burnDanmu: false, burnLivechat: false },
      cleanup: { ...COMMON, sourceAfterDone: false, stageAfterDone: false } } });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    const plain = readdirSync(s.stageSubOf(key)).find((file) => file.endsWith(".mp4"));
    expect(plain).toBeTruthy();
    writeFileSync(join(s.stageSubOf(key), plain!), "changed submitted P1");
    s.ledger.setState(key, "failed", { error: "simulated interruption before final cleanup" }, { force: true });
    const calls = s.fake.calls.length;

    await s.reconcile();

    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("submitted part changed");
    expect(s.fake.calls).toHaveLength(calls);
    expect(stageVideos(s).length).toBeGreaterThan(0);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
  });
});

// Failed append attempts must retain sources on both resume paths.
describe("e2e: 续跑里 append 返回非 0 → 不 markDone、不清 stage / 节点源(#92)", () => {
  const stageTs = (sc: Scenario): number => sc.stageResidue().filter((f) => f.endsWith(".ts")).length;

  it("合并续跑:append 持续失败 → job 不为 done,stage 源段副本与节点源都保留", async () => {
    let boom = true;
    s = await Scenario.create({
      cfg: { cleanup: { ...COMMON } },
      shellFault: (cmd) => boom && /\bburn\b/.test(cmd) && /--style\s+livechat/.test(cmd),
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("failed");
    expect(s.ledger.get(key)?.bv).toBeTruthy();
    boom = false;
    s.fake.inject({ op: "append", mode: "timeout", times: 50 });
    await s.reconcile();                               // 续跑(resumeAppends),append 全部失败
    expect(s.jobState(key)).not.toBe("done");
    expect(stageTs(s), "append 失败不得清 stage 源段").toBe(6);
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts")), "append 失败不得删节点源").toHaveLength(6);
  });

  it("分段续跑:plain 分P append 持续失败 → job 不为 done(不 markDone、不清理)", async () => {
    s = await Scenario.create({ cfg: { steps: { mergeSegments: false }, cleanup: { ...COMMON, sourceAfterDone: false } } });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)?.bv).toBeTruthy();
    s.ledger.setState(key, "failed", { error: "进程重启中断" }, { force: true });
    s.ledger.syncNodeState(key, "merge", "failed", { error: "进程重启中断" });
    // 让已记录的 plain 分P检查点失效,迫使续跑重新 append 这些分P(否则幂等跳过,看不到 append 失败)
    (s.ledger as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare("DELETE FROM sync_parts WHERE streamKey = ?").run(key);
    s.fake.inject({ op: "append", mode: "timeout", times: 200 });
    await s.reconcile();
    expect(s.jobState(key)).not.toBe("done");
  });
});


// ── issue #429:清理失败必须可见(transport.cleanup 抛错 → clean_source failed)且可补跑 ──
describe("e2e: 清理失败可见并可补跑(issue #429)", () => {
  it("history-free stage source cleanup reports failure and a real shared retry resets it without upload", async () => {
    let failCleanup = true;
    s = await Scenario.create({
      cfg: { uploadMode: "stage", cleanup: { ...COMMON } },
      cleanupBackfillThrottleMs: 0, // 补跑节流关:第二轮立即重派
      wrapTransport: (base) => {
        const t = Object.create(base) as Transport;
        t.cleanup = async (paths) => {
          if (failCleanup) throw new Error("注入:节点磁盘只读");
          return base.cleanup(paths);
        };
        return t;
      },
    });
    record(s);
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(hasUploadFinalizationHistory(s.ledger, key)).toBe(false);
    expect(s.fake.calls).toEqual([]);
    expect(s.ledger.getNodeState(key, "clean_source")?.state).toBe("failed");
    expect(s.ledger.getNodeState(key, "clean_source")?.error).toContain("节点磁盘只读");
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts")), "清理失败的源必须仍在").toHaveLength(6);
    const retained = s.stageResidue();
    const failure = s.ledger.getNodeState(key, "clean_source");
    failCleanup = false;
    await s.restart();
    await s.reconcile();
    expect(s.ledger.getNodeState(key, "clean_source")).toEqual(failure);
    expect(s.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(6);
    const result = await cleanupSourcesShared({
      streamKey: key, ledger: s.ledger, transports: s.transports,
      members: s.sessions.map((session) => ({ workerId: "local", rec: session })),
      cleanup: { ...COMMON }, rmStage: defaultRmStage, log: () => {},
      notify: (event) => s.notifications.push(event),
    });
    expect(result.ok).toBe(true);
    expect(s.recordingFiles().filter((f) => f.endsWith(".ts"))).toHaveLength(0);
    expect(s.ledger.getNodeState(key, "clean_source")).toMatchObject({ state: "done", attempts: 0, error: null });
    expect(s.stageResidue()).toEqual(retained);
    expect(s.fake.calls).toEqual([]);
    expect(s.notifications.filter((event) => event.kind === "error" && event.stage === "清理")).toHaveLength(1);
  });
});
