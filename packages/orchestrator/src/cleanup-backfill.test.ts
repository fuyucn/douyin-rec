/**
 * T33 回归:两个「成功却永不删源」的漏网之鱼。
 *
 * 实测背景(2026-10-11):6 个房间 ~28G 源录像删不掉,最终撑爆磁盘致 master 崩溃。
 * 两个成因:
 *  ① 上传成功后被核验误判 mismatch → 在 mismatch 分支**提前 return**,`cleanupSources()`
 *     根本不被调用 → 台账里连 `clean_source` 这一行都**不存在**(不是 failed,是缺失),
 *     而旧 `cleanupBackfillDue` 只认「节点存在且 failed」→ 永远轮不到它补跑。
 *  ② 观察期放宽 mismatch 后,若 B站**少了**分 P(可能真丢片 / 也可能只是没同步完),
 *     仍照删节点源 = 不可逆地销毁最后一份源。
 */
import { describe, it, expect, vi } from "vitest";
import { Reconciler } from "./reconciler.js";
import { runPipeline } from "./pipeline.js";
import { SyncLedger } from "./ledger.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PipelineDeps, PipelineCfg } from "./pipeline.js";
import { fakeUploadTarget } from "@drec/core";

/** 直接调私有方法(它承载判定逻辑;绕开 reconcileAll 的编排,单测只验判定)。 */
function due(ledger: SyncLedger, segmentMode = false): string | null {
  const r = new Reconciler({
    platform: "douyin",
    transports: new Map(),
    ledger,
    pipelineDeps: { ledger } as unknown as PipelineDeps,
    // 节流置 0:测试要立刻可补跑(生产默认 15 分钟防刷屏)。
    cleanupBackfillThrottleMs: 0,
  });
  return (r as unknown as { cleanupBackfillDue: (k: string, segmentMode?: boolean) => string | null })
    .cleanupBackfillDue("douyin:test:2026-10-11", segmentMode);
}

describe("cleanupBackfillDue:**不再**因「clean_source 缺失」补跑(2026-10-11 撤回了这条)", () => {
  // 撤回原因:补跑走的是整条 runPipeline(不是只删源)。mergeSegments=false 的房间会走
  // runSegmentPipeline,那条路径即使 bv 已存在也**先 select + pull 源回 stage** ——
  // 实测把 14G 从节点拉回 master(磁盘不降反升),且有重复 append/重复投稿风险。
  // 「为省空间反而更费空间、还可能重传」→ 撤回。删源需要独立的收口入口(留 T33 后续)。
  it("done + 有 bv + clean_source 缺失 → **仍返回 null**(不派发,避免 pull 回灌/重传) | clean_source=failed → 仍走原分支补跑(回归:这条本来就有,没被撤回影响)", async () => {
  await (() => {
    const l = new SyncLedger(":memory:");
    l.upsertPending("douyin:test:2026-10-11");
    l.markDone("douyin:test:2026-10-11", "BV1");
    l.syncNodeState("douyin:test:2026-10-11", "clean_verify", "failed");
    l.syncNodeState("douyin:test:2026-10-11", "upload_plain", "done");
    expect(due(l)).toBeNull();
  })();
  await (() => {
    const l = new SyncLedger(":memory:");
    l.upsertPending("douyin:test:2026-10-11");
    l.markDone("douyin:test:2026-10-11", "BV1");
    l.syncNodeState("douyin:test:2026-10-11", "clean_source", "failed", { error: "磁盘满" });
    expect(due(l)).toContain("clean_source");
  })();
}, 10000);

  it("clean_verify=pending(旧版遗留软状态)→ 不再补跑(issue #92:核验改旁路,据它补跑会反复重入且无法收敛)", () => {
    const l = new SyncLedger(":memory:");
    l.upsertPending("douyin:test:2026-10-11");
    l.markDone("douyin:test:2026-10-11", "BV1");
    l.syncNodeState("douyin:test:2026-10-11", "clean_verify", "pending");
    expect(due(l)).toBeNull();
  });
});

describe("cleanupBackfillDue:分段模式不补跑 / 合并模式上限 3(issue #429)", () => {
  const K = "douyin:test:2026-10-11";
  const failed = (attempts?: number) => {
    const l = new SyncLedger(":memory:");
    l.upsertPending(K);
    l.markDone(K, "BV1");
    l.syncNodeState(K, "clean_source", "failed", { error: "磁盘满", ...(attempts != null ? { attempts } : {}) });
    return l;
  };
  it("分段模式(mergeSegments=false):clean_* failed 也不补跑 | 合并模式:attempts 0/1/2 仍可补跑,达 3 不再补跑", async () => {
  await (() => {
    expect(due(failed(), true)).toBeNull();
  })();
  await (() => {
    for (const a of [0, 1, 2]) expect(due(failed(a)), `attempts=${a}`).toContain("clean_source");
    expect(due(failed(3))).toBeNull();
    expect(due(failed(9))).toBeNull();
  })();
}, 10000);
});

describe("count-only finalization retains sources without native member identity", () => {
  function deps(actual: number | null) {
    const dir = mkdtempSync(join(tmpdir(), "t33-"));
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "a.ts"), "x");
    const ledger = new SyncLedger(":memory:");
    const cfg = {
      cleanMaxGapSec: 30, stageDir: dir, cookies: "/tmp/c.json", uploadMode: "upload",
      uploadMeta: { tag: "t", tid: 21, desc: "d" }, cleanup: { sourceAfterDone: true },
    } as PipelineCfg;
    const countParts = vi.fn(async () => actual);
    const pipelineDeps = {
      ledger,
      sh: async () => {},
      upload: fakeUploadTarget({ uploadPlain: async () => "BV1" }),

      splitForUpload: async (m: string) => [m],
      notify: () => {},
      cfg,
      countParts,
      sleep: async () => {},
    } as unknown as PipelineDeps;
    return { pipelineDeps, dir, countParts };
  }

  const finalizeWith = async (actual: number | null, parts: number) => {
    const { finalizeAfterUpload } = await import("./pipeline.js");
    const { pipelineDeps, dir, countParts } = deps(actual);
    const { ledger } = pipelineDeps;
    const source = join(dir, "sub", "a.ts");
    try {
      ledger.upsertPending("k");
      ledger.setBv("k", "BV1");
      for (let index = 0; index < parts; index++) ledger.markPartDone("k", "plain", index);
      const before = ledger.get("k")!, recordedParts = ledger.doneParts("k", "plain");
      const cleanup = vi.fn(async () => { rmSync(source); return { ok: true, failed: [] }; });
      const commitDone = vi.fn(() => ledger.markDone("k", "BV1"));
      const notify = vi.fn();
      const result = await finalizeAfterUpload({
        streamKey: "k", bv: "BV1", deps: pipelineDeps, log: () => {},
        cleanupSources: cleanup, commitDone,
        on: { plain: true, danmu: false, livechat: false }, notify,
      });
      expect(result).toEqual({ ok: false, failed: [], blocked: expect.stringContaining("native member identity") });
      expect(countParts).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(commitDone).not.toHaveBeenCalled();
      expect(ledger.get("k")).toEqual({ ...before, state: "needs_manual", error: result.blocked, updatedAt: expect.any(Number) });
      expect(ledger.doneParts("k", "plain")).toEqual(recordedParts);
      expect(readFileSync(source, "utf8")).toBe("x");
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({
        kind: "error", stage: "finalization", ctx: expect.objectContaining({ streamKey: "k" }),
      }));
      return { cleaned: cleanup.mock.calls.length, state: ledger.get("k")?.state };
    } finally {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("a short count cannot authorize cleanup or a new readback | a matching count still holds without native member identity", async () => {
  await (async () => {
    const result = await finalizeWith(1, 3);
    expect(result.cleaned).toBe(0);
    expect(result.state).toBe("needs_manual");
  })();
  await (async () => {
    const result = await finalizeWith(3, 3);
    expect(result.cleaned).toBe(0);
    expect(result.state).toBe("needs_manual");
  })();
}, 10000);

  it("an excess count cannot authorize cleanup or a new readback", async () => {
    const result = await finalizeWith(5, 1);
    expect(result.cleaned).toBe(0);
    expect(result.state).toBe("needs_manual");
  });
});

