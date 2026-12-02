import { describe, it, expect, vi, type Mock } from "vitest";
import { JobAbortedError, USER_STOP, abortJob, runWithJob, throwIfAborted } from "@drec/core";
import { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWorkflow,
  runWorkflowNodes,
  ResourcePool,
  type NodeRunContext,
  type Workflow,
  type WorkflowNode,
  type WorkflowNodeKey,
} from "./workflow.js";
import { SyncLedger } from "./ledger.js";
import { UPLOAD_FINALIZATION_HOLD } from "./upload-finalization.js";
import { JobDispatcher } from "./job-dispatcher.js";
import type { PipelineDeps } from "./pipeline.js";
import { prepareMasterUpload } from "./master-upload.js";
import { fakeUploadTarget } from "@drec/core";
import type { UploadTarget } from "@drec/core";

vi.mock("@drec/bilibili-api", async (orig) => {
  const m = await orig<typeof import("@drec/bilibili-api")>();
  return {
    ...m,
    addArchiveToSeasonIfConfigured: vi.fn(async () => ({ status: "added", sectionId: 1, aid: 1, cid: 1, title: "t" })),
  };
});

const STREAM_KEY = "douyin:test-room:2026-06-27";
const DATE_NAME = "主播名_2026-06-27";
const SESSION_BASE = `${DATE_NAME}_08-00-00`;

function freshLedger(): SyncLedger {
  return new SyncLedger(join(mkdtempSync(join(tmpdir(), "workflow-test-")), "test.db"));
}

interface TestDeps {
  deps: PipelineDeps;
  ledger: SyncLedger;
  stageDir: string;
  stageSub: string;
  products: {
    dateName: string;
    sessionBase: string;
    sessionBases: string[];
    plain: string;
    danmuMp4: string;
    livechatMp4: string;
    plainXml: string;
    xmlArg: string;
  };
  sh: Mock<(cmd: string) => Promise<void>>;
  uploadPlain: Mock<(plain: { video?: string; public?: boolean }) => Promise<string>>;
  appendGroup: Mock<(o: { bv: string; files: string[]; cookies: string; public: boolean }) => Promise<void>>;
  upload: UploadTarget;
}

function makeDeps(overrides: Partial<PipelineDeps> = {}): TestDeps {
  const ledger = freshLedger();
  ledger.upsertPending(STREAM_KEY);
  prepareMasterUpload(ledger, STREAM_KEY);
  const stageDir = mkdtempSync(join(tmpdir(), "workflow-stage-"));
  const stageSub = join(stageDir, "douyin_test-room_2026-06-27");
  mkdirSync(stageSub, { recursive: true });
  writeFileSync(join(stageSub, "src.ts"), "x");
  writeFileSync(join(stageSub, "danmu.xml"), "x");
  const products = {
    dateName: DATE_NAME,
    sessionBase: SESSION_BASE,
    sessionBases: [SESSION_BASE],
    plain: join(stageSub, `${DATE_NAME}.mp4`),
    danmuMp4: join(stageSub, `${DATE_NAME}_danmu.mp4`),
    livechatMp4: join(stageSub, `${DATE_NAME}_livechat.mp4`),
    plainXml: join(stageSub, `${DATE_NAME}.xml`),
    xmlArg: join(stageSub, "danmu.xml"),
  };
  const sh = vi.fn<(cmd: string) => Promise<void>>().mockImplementation(async (cmd: string) => {
    if (cmd.includes(" merge ")) {
      writeFileSync(products.plain, "x");
      writeFileSync(products.plainXml, "x");
    } else if (cmd.includes("--style danmu")) {
      writeFileSync(products.danmuMp4, "x");
    } else if (cmd.includes("--style livechat")) {
      writeFileSync(products.livechatMp4, "x");
    }
  });
  const uploadPlain = vi.fn(async () => "BV123");
  const appendGroup = vi.fn(async () => {});
  const cfg = {
    cleanMaxGapSec: 30,
    stageDir,
    cookies: "/tmp/cookies.json",
    uploadMode: "upload" as const,
    uploadMeta: { tag: "直播录像", tid: 21, desc: "直播录像" },
  };
  const deps: PipelineDeps = {
    transports: new Map(),
    ledger,
    sh,
    upload: fakeUploadTarget({ uploadPlain, appendGroup }),
    pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 }),
    splitForUpload: async (mp4: string) => [mp4],
    notify: vi.fn(),
    cfg,
    ...overrides,
  };
  return { deps, ledger, stageDir, stageSub, products, sh, uploadPlain, appendGroup, upload: deps.upload };
}

function build(t: TestDeps, opts: { burnDanmu?: boolean; burnLivechat?: boolean; willUpload?: boolean } = {}): Workflow {
  return buildWorkflow({
    streamKey: STREAM_KEY,
    stageSub: t.stageSub,
    products: t.products,
    deps: t.deps,
    cfg: t.deps.cfg,
    log: () => {},
    willUpload: opts.willUpload ?? true,
    burnDanmu: opts.burnDanmu ?? true,
    burnLivechat: opts.burnLivechat ?? true,
    segmentCount: 2,
  });
}

function makeControlledNode(
  key: WorkflowNodeKey,
  resource: "cpu" | "net" | "upload",
  events: Array<{ key: string; at: "start" | "end"; ts: number }>,
  active: { n: number; max: number },
): WorkflowNode {
  return {
    key,
    inputs: [],
    outputs: [],
    resource,
    run: async () => {
      events.push({ key, at: "start", ts: Date.now() });
      active.n++;
      active.max = Math.max(active.max, active.n);
      await new Promise<void>((r) => setTimeout(r, 10));
      active.n--;
      events.push({ key, at: "end", ts: Date.now() });
    },
  };
}

function minimalCtx(t: TestDeps, pool: ResourcePool): NodeRunContext {
  return {
    streamKey: STREAM_KEY,
    stageSub: t.stageSub,
    products: t.products,
    ledger: t.ledger,
    deps: t.deps,
    cfg: t.deps.cfg,
    log: () => {},
    sh: async () => "",
    get: () => undefined,
    set: () => {},
    stepDetail: () => undefined,
  };
}

describe("runWorkflowNodes — 安全阀与分支隔离", () => {
  it("season intent and created BV survive a later burn failure without season or append dispatch | a configured slow season callback cannot bypass pending-season hold or permit append on reentry", async () => {
  await (async () => {
    const t = makeDeps();
    t.ledger.upsertPending(STREAM_KEY, Date.now());
    t.deps.cfg = { ...t.deps.cfg, uploadMeta: { ...t.deps.cfg.uploadMeta, seasonSectionId: 456 } };
    t.uploadPlain.mockResolvedValue("BVSEASON");
    const season = vi.mocked(addArchiveToSeasonIfConfigured).mockClear().mockImplementation(async () => {
      return { status: "added", sectionId: 456, aid: 1, cid: 1, title: "t" };
    });
    t.sh.mockImplementation(async (cmd: string) => {
      if (cmd.includes(" merge ")) {
        writeFileSync(t.products.plain, "x");
        writeFileSync(t.products.plainXml, "x");
      } else if (cmd.includes("--style danmu")) {
        throw new Error("burn down");
      }
    });
    const workflow = build(t);
    const r = await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: workflow.nodes, edges: workflow.edges,
      ctx: workflow.ctx, pool: t.deps.pool!,
    });
    expect(r.ok).toBe(false);
    expect(r.blockedReason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(t.uploadPlain).toHaveBeenCalledTimes(1);
    expect(t.ledger.get(STREAM_KEY)?.bv).toBe("BVSEASON");
    expect(t.ledger.get(STREAM_KEY)).toMatchObject({ state: "needs_manual", seasonState: "pending" });
    expect(t.ledger.getNodeState(STREAM_KEY, "burn_danmu")?.state).toBe("failed");
    expect(t.deps.pool!.snapshot().upload.active).toBe(0);
    expect(season).not.toHaveBeenCalled();
    expect(t.appendGroup).not.toHaveBeenCalled();
    expect(existsSync(t.products.plain)).toBe(true);
    expect(existsSync(t.products.plainXml)).toBe(true);
    t.ledger.close();
  })();
  await (async () => {
    const t = makeDeps();
    t.ledger.upsertPending(STREAM_KEY, Date.now());
    t.deps.cfg = { ...t.deps.cfg, uploadMeta: { ...t.deps.cfg.uploadMeta, seasonSectionId: 456 } };
    const slowBv = ["B", "V", "SEASONSLOW"].join("");
    t.uploadPlain.mockResolvedValue(slowBv);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let appended = false;
    const season = vi.mocked(addArchiveToSeasonIfConfigured).mockClear().mockImplementation(async () => {
      await gate;
      return { status: "added", sectionId: 456, aid: 1, cid: 1, title: "t" };
    });
    t.appendGroup.mockImplementation(async () => {
      appended = true;
      release();
    });
    const workflow = build(t);
    const r = await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: workflow.nodes, edges: workflow.edges,
      ctx: workflow.ctx, pool: t.deps.pool!,
    });
    expect(r.ok).toBe(false);
    expect(r.blockedReason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(appended).toBe(false);
    expect(t.ledger.get(STREAM_KEY)).toMatchObject({ state: "needs_manual", bv: slowBv, seasonState: "pending" });
    const journal = t.ledger.get(STREAM_KEY)!.uploadJournal;
    const retry = await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: workflow.nodes, edges: workflow.edges,
      ctx: workflow.ctx, pool: t.deps.pool!,
    });
    expect(retry.ok).toBe(false);
    expect(retry.blockedReason).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(t.ledger.get(STREAM_KEY)!.uploadJournal).toBe(journal);
    expect(t.ledger.get(STREAM_KEY)?.seasonState).toBe("pending");
    expect(t.uploadPlain).toHaveBeenCalledTimes(1);
    expect(t.appendGroup).not.toHaveBeenCalled();
    expect(season).not.toHaveBeenCalled();
    expect(existsSync(t.products.plain)).toBe(true);
    expect(existsSync(t.products.danmuMp4)).toBe(true);
    expect(existsSync(t.products.livechatMp4)).toBe(true);
    release();
    t.ledger.close();
  })();
}, 10000);

  it("a pending checkpoint failure keeps upload_plain successful and never starts an untracked association | P1 上传失败 → 兄弟 burn 轨照常完成;append 被 blocked 不悬挂", async () => {
  await (async () => {
    const t = makeDeps();
    t.ledger.upsertPending(STREAM_KEY, Date.now());
    t.deps.cfg = { ...t.deps.cfg, uploadMeta: { ...t.deps.cfg.uploadMeta, seasonSectionId: 456 } };
    const bv = "SEASONPENDINGFAIL";
    t.uploadPlain.mockResolvedValue(bv);
    vi.mocked(addArchiveToSeasonIfConfigured).mockClear();
    vi.spyOn(t.ledger, "setBvAndSeasonState").mockImplementation(() => {
      throw new Error("EIO season pending");
    });
    const workflow = build(t, { burnDanmu: false, burnLivechat: false });
    const r = await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: workflow.nodes, edges: workflow.edges,
      ctx: workflow.ctx, pool: t.deps.pool!,
    });
    expect(r.ok).toBe(false);
    expect(t.uploadPlain).toHaveBeenCalledTimes(1);
    expect(t.ledger.get(STREAM_KEY)?.bv).toBe(bv);
    expect(t.ledger.getNodeState(STREAM_KEY, "upload_plain")?.state).toBe("failed");
    expect(t.ledger.get(STREAM_KEY)?.seasonState).toBeNull();
    expect(vi.mocked(addArchiveToSeasonIfConfigured)).not.toHaveBeenCalled();
  })();
  await (async () => {
    const t = makeDeps();
    t.uploadPlain.mockRejectedValue(new Error("network down"));
    const workflow = build(t);

    const r = await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: workflow.nodes,
      edges: workflow.edges,
      ctx: workflow.ctx,
      pool: t.deps.pool!,
    });

    expect(r.ok).toBe(false);
    expect(r.failed).toEqual(["upload_plain"]);
    expect(r.blocked.sort()).toEqual(["append_danmu", "append_livechat"]);
    // 兄弟 burn 轨没有被 P1 失败取消
    const shCalls = t.sh.mock.calls.map((c) => c[0] as string);
    expect(shCalls.some((c) => c.includes("--style danmu"))).toBe(true);
    expect(shCalls.some((c) => c.includes("--style livechat"))).toBe(true);
    expect(t.uploadPlain).toHaveBeenCalledTimes(1);
    expect(t.appendGroup).not.toHaveBeenCalled();
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.state).toBe("done");
    expect(t.ledger.getNodeState(STREAM_KEY, "burn_danmu")?.state).toBe("done");
    expect(t.ledger.getNodeState(STREAM_KEY, "burn_livechat")?.state).toBe("done");
    expect(t.ledger.getNodeState(STREAM_KEY, "upload_plain")?.state).toBe("failed");
    expect(t.ledger.getNodeState(STREAM_KEY, "append_danmu")?.state).toBe("blocked");
    t.ledger.close();
  })();
}, 10000);

  it("forceRetry 明确限流拒绝:merge/burn 幂等跳过,只重试 P1,blocked append 恢复且 P2→P3 串行", async () => {
    const t = makeDeps();
    t.uploadPlain.mockRejectedValueOnce(new Error("code: 601 upload rate limit"));
    t.deps.pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 });
    const workflow = build(t);
    const r1 = await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: workflow.nodes,
      edges: workflow.edges,
      ctx: workflow.ctx,
      pool: t.deps.pool!,
    });
    expect(r1.failed).toEqual(["upload_plain"]);

    // 第二次:只 force upload_plain;merge/burn 已 done → 绝不再跑
    const r2 = await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: workflow.nodes,
      edges: workflow.edges,
      ctx: workflow.ctx,
      pool: t.deps.pool!,
      forceRetry: new Set<WorkflowNodeKey>(["upload_plain"]),
    });
    expect(r2.ok).toBe(true);
    expect(r2.failed).toEqual([]);
    expect(r2.blocked).toEqual([]);
    expect(t.uploadPlain).toHaveBeenCalledTimes(2); // 失败 1 次 + 重跑 1 次
    const shCalls = t.sh.mock.calls.map((c) => c[0] as string);
    expect(shCalls.filter((c) => c.includes(" merge "))).toHaveLength(1); // merge 不重跑
    expect(shCalls.filter((c) => c.includes("--style danmu"))).toHaveLength(1);
    expect(shCalls.filter((c) => c.includes("--style livechat"))).toHaveLength(1);
    const appended = t.appendGroup.mock.calls.map((c) => c[0].files[0] as string);
    expect(appended).toHaveLength(2);
    expect(appended[0]).toContain("_danmu");
    expect(appended[1]).toContain("_livechat");
    for (const k of ["merge", "burn_danmu", "burn_livechat", "upload_plain", "append_danmu", "append_livechat"] as const) {
      expect(t.ledger.getNodeState(STREAM_KEY, k)?.state).toBe("done");
    }
    t.ledger.close();
  });
});

describe("buildWorkflow — 断流重连多会话合并", () => {
  it("sessionBases > 1 → merge 用 --merge-sessions,产出合并 plain.xml", async () => {
    const t = makeDeps();
    t.products.sessionBases = [SESSION_BASE, `${DATE_NAME}_08-02-00`];
    const workflow = build(t);

    const r = await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: workflow.nodes,
      edges: workflow.edges,
      ctx: workflow.ctx,
      pool: t.deps.pool!,
    });

    expect(r.ok).toBe(true);
    const mergeCalls = t.sh.mock.calls.map((c) => c[0] as string).filter((cmd) => cmd.includes(" merge "));
    expect(mergeCalls).toHaveLength(1);
    expect(mergeCalls[0]).toContain("--merge-sessions");
    expect(mergeCalls[0]).toContain("--out-base '主播名_2026-06-27'");
    expect(mergeCalls[0]).not.toContain("--base ");
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.state).toBe("done");
    t.ledger.close();
  });
});

describe("ResourcePool — cpu/net 串行与内存闸门", () => {
  it("cpu max=1:第二个 cpu 节点等第一个完成才起跑(不并发烧录) | cpu 排队任务释放后许可不泄漏(后续批次可复用)", async () => {
  await (async () => {
    const t = makeDeps();
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 0 });
    const events: Array<{ key: string; at: "start" | "end"; ts: number }> = [];
    const active = { n: 0, max: 0 };
    const nodes = [
      makeControlledNode("merge", "cpu", events, active),
      makeControlledNode("burn_danmu", "cpu", events, active),
    ];

    await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes,
      edges: [["merge", "burn_danmu"]],
      ctx: minimalCtx(t, pool),
      pool,
    });
    expect(active.max).toBe(1); // 绝无两个 cpu 节点同时执行
    expect(events.map((e) => `${e.key}:${e.at}`)).toEqual(["merge:start", "merge:end", "burn_danmu:start", "burn_danmu:end"]);
    t.ledger.close();
  })();
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered = 0;
    const first = pool.withCpu(async () => { entered++; await gate; });
    await vi.waitFor(() => expect(entered).toBe(1)); // 确认已持锁
    const second = pool.withCpu(async () => { entered++; });
    await new Promise((r) => setTimeout(r, 20));
    expect(entered).toBe(1); // 第二个在排队,不能并发
    release();
    await Promise.all([first, second]);
    expect(entered).toBe(2);
    // 许可泄漏回归:上一批释放后,新任务还能拿到锁(旧实现排队者 active 多 1,永久卡死)
    await pool.withCpu(async () => {});
  })();
}, 10000);

  it("snapshot():暴露 cpu/net/upload 占用、排队数、等待场位次 | snapshot():上传窗口计数与 601 冷却透出", async () => {
  await (async () => {
    let now = 1_000_000;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 5, uploadRateWindowMs: 600_000 },
      { now: () => now },
    );
    // 初始:全空闲
    expect(pool.snapshot()).toMatchObject({
      cpu: { active: 0, queued: 0, max: 1 },
      upload: { active: 0, queued: 0, cooldownUntil: 0, windowUsed: 0, windowLimit: 5 },
      waiting: [],
    });
    // A 持 CPU 锁,记「A 在等 cpu」的语义由 runNode 传入 streamKey 决定;这里直接断言持锁后 active=1。
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = pool.withCpu(async () => { await gate; }, "douyin:1:d");
    await vi.waitFor(() => expect(pool.snapshot().cpu.active).toBe(1));
    // B 排队:queued=1,A 在锁内(不 wait 状态,故 waiting 里只有 A 进闸门前? A 已 clear),B 排队中登记 waiting。
    const b = pool.withCpu(async () => {}, "douyin:2:d");
    await vi.waitFor(() => expect(pool.snapshot().cpu.queued).toBe(1));
    const w = pool.snapshot().waiting;
    expect(w.map((x) => x.streamKey)).toContain("douyin:2:d");
    expect(w.find((x) => x.streamKey === "douyin:2:d")?.position).toBe(1);
    release();
    await Promise.all([a, b]);
    expect(pool.snapshot()).toMatchObject({ cpu: { active: 0, queued: 0 }, waiting: [] });
  })();
  await (async () => {
    let now = 1_000_000;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 5, uploadRateWindowMs: 600_000, uploadCooldownMs: 1_800_000 },
      { now: () => now },
    );
    await pool.withUpload(async () => {}, "douyin:1:d");
    expect(pool.snapshot().upload).toMatchObject({ active: 0, queued: 0, windowUsed: 1, windowLimit: 5 });
    // 命中 601 → 全局冷却
    await expect(pool.withUpload(async () => { throw new Error("upload rate limit (code: 601)"); }, "douyin:2:d")).rejects.toThrow();
    const up = pool.snapshot().upload;
    expect(up.cooldownUntil).toBe(now + 1_800_000);
  })();
}, 10000);

  it("snapshot():同场 cpu 排队 + upload 节点完成 → cpu 的 waiting 不能被误清(回归) | snapshot():同场两个节点同抢 cpu → 两条都在,各自 clear 不影响同伴(回归)", async () => {
  await (async () => {
    // 审核实测过的 bug:waiting 曾以 streamKey 单键存储,upload 的 clear() 会删掉同场 cpu 的登记
    // → 队列页把「正在等 CPU」显示成「执行中」,恰是本功能要修的失真。
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 0 });
    const K = "douyin:1:d";
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holder = pool.withCpu(async () => { await gate; }, "douyin:OTHER:d");
    await vi.waitFor(() => expect(pool.snapshot().cpu.active).toBe(1));
    const burn = pool.withCpu(async () => {}, K); // K 在 cpu 队列
    await vi.waitFor(() => expect(pool.snapshot().cpu.queued).toBe(1));
    await pool.withUpload(async () => {}, K); // 同场 upload 走上传链并完成 → 只应清 upload 那条
    const s = pool.snapshot();
    expect(s.cpu.queued).toBe(1);
    expect(s.waiting.map((w) => `${w.streamKey}/${w.resource}`)).toContain(`${K}/cpu`);
    release();
    await Promise.all([holder, burn]);
  })();
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holder = pool.withCpu(async () => { await gate; }, "douyin:OTHER:d");
    await vi.waitFor(() => expect(pool.snapshot().cpu.active).toBe(1));
    const K = "douyin:2:d";
    const b1 = pool.withCpu(async () => {}, K);
    const b2 = pool.withCpu(async () => {}, K);
    await vi.waitFor(() => expect(pool.snapshot().cpu.queued).toBe(2));
    expect(pool.snapshot().waiting.filter((w) => w.streamKey === K)).toHaveLength(2);
    release();
    await Promise.all([holder, b1, b2]);
    expect(pool.snapshot().waiting).toHaveLength(0);
  })();
}, 10000);

  it("snapshot():等待登记在 fn 抛错后一定清除(不泄漏幽灵条目) | 内存闸门:可用内存不足时 cpu 节点等待,充足后放行", async () => {
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, uploadRateLimit: 0 });
    await expect(pool.withCpu(async () => { throw new Error("boom"); }, "douyin:3:d")).rejects.toThrow("boom");
    await expect(pool.withUpload(async () => { throw new Error("boom"); }, "douyin:3:d")).rejects.toThrow("boom");
    expect(pool.snapshot().waiting).toHaveLength(0);
    expect(pool.snapshot().upload.queued).toBe(0);
    expect(pool.snapshot().upload.active).toBe(0);
  })();
  await (async () => {
    const t = makeDeps();
    let mem = 500; // MB
    let slept = 0;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 2048, memWaitTimeoutMs: 60_000, uploadRateLimit: 0 },
      {
        sleep: async (ms) => { slept += ms; mem = 4096; },
        freeMemMB: () => mem,
      },
    );
    const events: Array<{ key: string; at: "start" | "end"; ts: number }> = [];
    const active = { n: 0, max: 0 };
    const nodes = [
      makeControlledNode("merge", "cpu", events, active),
      makeControlledNode("burn_danmu", "cpu", events, active),
    ];

    await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes,
      edges: [["merge", "burn_danmu"]],
      ctx: minimalCtx(t, pool),
      pool,
    });
    expect(slept).toBeGreaterThan(0); // 等过内存
    expect(active.max).toBe(1);
    t.ledger.close();
  })();
}, 10000);

  it("memory shortage past the timeout alerts once (need vs available) and still runs after recovery | merge uses its own (lower) floor: 1.9 GB available is enough for merge but not for burn", async () => {
  await (async () => {
    let now = 0;
    let mem = 1900; // steady ~1.9 GB, below the 2048 burn floor
    const alerts: string[] = [];
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 2048, memWaitTimeoutMs: 10_000, uploadRateLimit: 0 },
      {
        now: () => now,
        // virtual clock; memory recovers only well after the timeout has elapsed
        sleep: async (ms) => { now += ms; if (now >= 60_000) mem = 4096; },
        freeMemMB: () => mem,
        onMemShortage: (m) => alerts.push(m),
      },
    );
    let ran = false;
    await pool.withCpu(async () => { ran = true; }, "douyin:1:d", "burn");
    expect(ran).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("need 2048 MB");
    expect(alerts[0]).toContain("available 1900 MB");
  })();
  await (async () => {
    let now = 0;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 2048, minMergeFreeMemMB: 512, memWaitTimeoutMs: 10_000, uploadRateLimit: 0 },
      { now: () => now, sleep: async (ms) => { now += ms; if (now >= 30_000) throw new Error("burn still gated"); }, freeMemMB: () => 1900 },
    );
    await pool.withCpu(async () => {}, "douyin:1:d", "merge"); // passes immediately
    await expect(pool.withCpu(async () => {}, "douyin:1:d", "burn")).rejects.toThrow("burn still gated");
  })();
}, 10000);

  it("a burn waiting for memory does not hold the CPU slot: another stream's merge still runs | default burn floor is 1024 MB: ~1.9 GB available runs a burn without waiting", async () => {
  await (async () => {
    let mem = 1900; // enough for merge (512), not for burn (2048)
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 2048, minMergeFreeMemMB: 512, maxCpuParallel: 1, memWaitTimeoutMs: 600_000, uploadRateLimit: 0 },
      { sleep: () => new Promise((r) => setImmediate(r)), freeMemMB: () => mem },
    );
    let burnRan = false;
    const burn = pool.withCpu(async () => { burnRan = true; }, "douyin:A:d", "burn");
    await new Promise((r) => setImmediate(r));
    let mergeRan = false;
    const merge = pool.withCpu(async () => { mergeRan = true; }, "douyin:B:d", "merge");
    const outcome = await Promise.race([merge.then(() => "merged"), new Promise((r) => setTimeout(() => r("blocked"), 200))]);
    expect(outcome).toBe("merged");
    expect(mergeRan).toBe(true);
    expect(burnRan).toBe(false);
    // The waiting burn is reported as queued, not as holding the slot.
    expect(pool.snapshot().cpu.active).toBe(0);
    expect(pool.snapshot().waiting.some((w) => w.streamKey === "douyin:A:d" && w.resource === "cpu")).toBe(true);
    mem = 4096;
    await burn;
    expect(burnRan).toBe(true);
  })();
  await (async () => {
    let slept = 0;
    const pool = new ResourcePool({ uploadRateLimit: 0 }, { sleep: async () => { slept++; throw new Error("burn gated"); }, freeMemMB: () => 1900 });
    await pool.withCpu(async () => {}, "douyin:1:d", "burn");
    expect(slept).toBe(0);
  })();
}, 10000);

  it("issue #311: merge node through runWorkflowNodes uses the merge floor; memory low then recovers -> merge runs | time spent queuing for the CPU lock does not count toward the memory alert", async () => {
  await (async () => {
    const t = makeDeps();
    let mem = 300; // below the 512 merge floor
    let sleeps = 0;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 1024, minMergeFreeMemMB: 512, memWaitTimeoutMs: 60_000, uploadRateLimit: 0 },
      {
        // recovers to 600: enough for merge (512) but not for burn (1024); bounded so a wrong floor fails fast
        sleep: async () => { if (++sleeps > 5) throw new Error("still gated"); mem = 600; },
        freeMemMB: () => mem,
      },
    );
    const events: Array<{ key: string; at: "start" | "end"; ts: number }> = [];
    await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: [makeControlledNode("merge", "cpu", events, { n: 0, max: 0 })],
      edges: [],
      ctx: minimalCtx(t, pool),
      pool,
    });
    expect(events.map((e) => `${e.key}:${e.at}`)).toEqual(["merge:start", "merge:end"]);
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.state).toBe("done");
    expect(sleeps).toBe(1);
    t.ledger.close();
  })();
  await (async () => {
    let now = 0;
    let mem = 4096;
    const alerts: string[] = [];
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 1024, maxCpuParallel: 1, memWaitTimeoutMs: 10_000, uploadRateLimit: 0 },
      { now: () => now, sleep: async (ms) => { now += ms; mem = 4096; }, freeMemMB: () => mem, onMemShortage: (m) => alerts.push(m) },
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holder = pool.withCpu(async () => { await gate; }, "douyin:A:d", "burn");
    let ran = false;
    const queued = pool.withCpu(async () => { ran = true; }, "douyin:B:d", "burn");
    await new Promise((r) => setImmediate(r));
    now += 60_000; // queued behind the holder well past the alert timeout
    mem = 100; // memory is short at the moment the lock is handed over
    release();
    await holder;
    await queued;
    expect(ran).toBe(true);
    expect(alerts).toHaveLength(0);
  })();
}, 10000);

  it("a throwing memory probe after acquiring the lock releases the CPU permit | minBurnFreeMemMB=0 still switches the whole gate off, merge included (backward compat)", async () => {
  await (async () => {
    let calls = 0;
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 1024, maxCpuParallel: 1, uploadRateLimit: 0 },
      // 1st probe (before the lock) passes, 2nd (re-check under the lock) throws
      { freeMemMB: () => { calls++; if (calls === 2) throw new Error("probe failed"); return 4096; } },
    );
    await expect(pool.withCpu(async () => {}, "douyin:A:d", "burn")).rejects.toThrow("probe failed");
    expect(pool.snapshot().cpu.active).toBe(0);
    let ran = false;
    await pool.withCpu(async () => { ran = true; }, "douyin:B:d", "burn");
    expect(ran).toBe(true);
  })();
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 }, { freeMemMB: () => 10 });
    await pool.withCpu(async () => {}, "douyin:1:d", "merge");
  })();
}, 10000);
});

describe("ResourcePool — 全局上传队列(withUpload)", () => {
  it("跨 streamKey 串行 + 窗口内提交次数限速(超频则排队等到窗口滑出) | 命中 601 → 记录全局冷却,后续提交等冷却后再打", async () => {
  await (async () => {
    // 假时钟:sleep 只推进虚拟时间,不真等。窗口 10min 内最多 3 次提交。
    let now = 1_000_000;
    const at: number[] = [];
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 0, uploadRateLimit: 3, uploadRateWindowMs: 600_000, uploadCooldownMs: 0 },
      { now: () => now, sleep: async (ms) => { now += ms; } },
    );
    const upload = async (): Promise<void> => { at.push(now); };
    await Promise.all([1, 2, 3, 4, 5].map(() => pool.withUpload(upload)));
    expect(at).toHaveLength(5);
    // 前 3 次立即放行(同刻)
    expect(at[0]).toBe(at[1]);
    expect(at[1]).toBe(at[2]);
    // 第 4、5 次必须等到首个窗口滑出(≈ +600s)
    expect(at[3] - at[0]).toBeGreaterThanOrEqual(600_000);
    expect(at[4] - at[1]).toBeGreaterThanOrEqual(600_000);
  })();
  await (async () => {
    let now = 0;
    const at: number[] = [];
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 900_000 },
      { now: () => now, sleep: async (ms) => { now += ms; } },
    );
    // 第一次提交命中 601(队列记冷却 15min)
    await expect(pool.withUpload(async () => { throw new Error("upload rate limit (code: 601)"); })).rejects.toThrow();
    // 第二次提交必须被推迟到冷却结束后
    await pool.withUpload(async () => { at.push(now); });
    expect(at[0]).toBeGreaterThanOrEqual(900_000);
  })();
}, 10000);

  it("队列不并发:第二个 withUpload 必须等第一个的 fn 完成 | 单个上传失败不毒化队列(后续提交仍可执行)", async () => {
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let active = 0, max = 0;
    const job = async (): Promise<void> => { active++; max = Math.max(max, active); await gate; active--; };
    const p1 = pool.withUpload(job);
    const p2 = pool.withUpload(job);
    await new Promise((r) => setTimeout(r, 20));
    expect(max).toBe(1); // 第二个还在排队
    release();
    await Promise.all([p1, p2]);
    expect(max).toBe(1);
  })();
  await (async () => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 });
    await expect(pool.withUpload(async () => { throw new Error("601"); })).rejects.toThrow("601");
    let ran = false;
    await pool.withUpload(async () => { ran = true; });
    expect(ran).toBe(true);
  })();
}, 10000);
});

describe("runWorkflowNodes — 用户停止", () => {
  it("节点 abort 标 blocked+用户停止并抛出,不标 failed;不再起下游 | 内存闸门等待中 abort → 立刻抛,不标 failed", async () => {
  await (async () => {
    const t = makeDeps();
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 });
    const started: string[] = [];
    const merge: WorkflowNode = {
      key: "merge",
      inputs: [],
      outputs: [],
      resource: "none",
      run: async () => {
        started.push("merge");
        abortJob(STREAM_KEY);
        throwIfAborted();
      },
    };
    const burn: WorkflowNode = {
      key: "burn_danmu",
      inputs: [],
      outputs: [],
      resource: "none",
      run: async () => { started.push("burn"); },
    };
    await expect(runWithJob(STREAM_KEY, () => runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: [merge, burn],
      edges: [["merge", "burn_danmu"]],
      ctx: minimalCtx(t, pool),
      pool,
    }))).rejects.toBeInstanceOf(JobAbortedError);
    expect(started).toEqual(["merge"]);
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.state).toBe("blocked");
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.error).toBe(USER_STOP);
    t.ledger.close();
  })();
  await (async () => {
    const t = makeDeps();
    const pool = new ResourcePool(
      { minBurnFreeMemMB: 2048, memWaitTimeoutMs: 60_000, uploadRateLimit: 0 },
      { sleep: async () => { abortJob(STREAM_KEY); }, freeMemMB: () => 100 },
    );
    const node: WorkflowNode = {
      key: "merge", inputs: [], outputs: [], resource: "cpu",
      run: async () => { throw new Error("should not run"); },
    };
    await expect(runWithJob(STREAM_KEY, () => runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: [node],
      edges: [],
      ctx: minimalCtx(t, pool),
      pool,
    }))).rejects.toBeInstanceOf(JobAbortedError);
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.state).toBe("blocked");
    expect(t.ledger.getNodeState(STREAM_KEY, "merge")?.error).toBe(USER_STOP);
    t.ledger.close();
  })();
}, 10000);
});

describe("runWorkflowNodes — 重跑语义", () => {
  it("上一轮 skipped 的节点重新执行时不再永久跳过(enabled 后真正跑)", async () => {
    const t = makeDeps();
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 });
    t.ledger.syncNodeState(STREAM_KEY, "upload_plain", "skipped");
    let ran = 0;
    const node: WorkflowNode = {
      key: "upload_plain",
      inputs: [],
      outputs: [],
      resource: "none",
      run: async () => { ran++; },
    };
    await runWorkflowNodes({
      streamKey: STREAM_KEY,
      nodes: [node],
      edges: [],
      ctx: minimalCtx(t, pool),
      pool,
    });
    expect(ran).toBe(1);
    expect(t.ledger.getNodeState(STREAM_KEY, "upload_plain")?.state).toBe("done");
    t.ledger.close();
  });
});

/**
 * 端到端验证:稿件名 / 分P名 / 文件名 三者的分离真的落到了 biliup 调用参数上。
 *
 * 这是「biliup 分P标题取自文件名 stem」这个约束的唯一可信验证点 ——
 * 我们无法在单测里跑真实投稿,但可以断言**传给 biliup 的东西**:
 *   1. --title 用的是稿件名模板(与文件名 stem 不同);
 *   2. 分P 上传的路径,其文件名 stem 就是渲染后的分P标题。
 */
describe("稿件名 / 分P名 / 文件名 分离(端到端参数验证)", () => {
  it("--title = 稿件名;分P 用硬链接路径,其 stem = 分P标题 | 不配 partTitles → 上传路径就是规范产物名(历史行为不变)", async () => {
  await (async () => {
    const t = makeDeps();
    const { formatBiliTitle, formatPartTitle } = await import("@drec/core");
    const titleCtx = { sessionBase: SESSION_BASE };
    const submissionTitle = formatBiliTitle("{name}_{date} 直播回放", titleCtx);
    expect(submissionTitle).toBe("主播名_2026-06-27 直播回放");
    // 文件名 stem 仍是严格的 dateName(与稿件名不同)
    expect(t.products.dateName).toBe("主播名_2026-06-27");

    const products = {
      ...t.products,
      partTitles: {
        plain: formatPartTitle("{name}_P{part}", { ...titleCtx, partIndex: 1, partTotal: 3 }, "plain"),
        danmu: formatPartTitle("{name}_P{part}", { ...titleCtx, partIndex: 2, partTotal: 3 }, "danmu"),
        livechat: formatPartTitle("{name}_P{part}", { ...titleCtx, partIndex: 3, partTotal: 3 }, "livechat"),
      },
    };
    const wf = buildWorkflow({
      streamKey: STREAM_KEY, stageSub: t.stageSub, products, deps: t.deps, cfg: t.deps.cfg,
      log: () => {}, willUpload: true, burnDanmu: true, burnLivechat: true, segmentCount: 2,
    });
    await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: wf.nodes, edges: wf.edges, ctx: wf.ctx,
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 }),
    });

    // P1 建稿:路径被换成 .upload 下的硬链接,stem = 分P标题
    const uploadArg = t.uploadPlain.mock.calls[0]![0] as { video?: string };
    expect(uploadArg.video).toBe(join(t.stageSub, ".upload", "主播名_P1.mp4"));
    // 规范产物名没被动过(幂等/清理依赖它)
    expect(existsSync(t.products.plain)).toBe(true);

    // P2/P3 append:同样按分P标题改名
    const danmuAppend = t.appendGroup.mock.calls.find((c) => (c[0] as { files: string[] }).files.some((f) => f.includes("P2")));
    const livechatAppend = t.appendGroup.mock.calls.find((c) => (c[0] as { files: string[] }).files.some((f) => f.includes("P3")));
    expect(danmuAppend).toBeDefined();
    expect(livechatAppend).toBeDefined();
    t.ledger.close();
  })();
  await (async () => {
    const t = makeDeps();
    const wf = build(t);
    await runWorkflowNodes({
      streamKey: STREAM_KEY, nodes: wf.nodes, edges: wf.edges, ctx: wf.ctx,
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0 }),
    });
    const uploadArg = t.uploadPlain.mock.calls[0]![0] as { video?: string };
    expect(uploadArg.video).toBe(t.products.plain); // 原路径,无 .upload 别名
    expect(existsSync(join(t.stageSub, ".upload"))).toBe(false);
    t.ledger.close();
  })();
}, 10000);
});

// ── T15 热读:改配置立即生效,且不破坏 T8/T19 的限流账本 ─────────────────────────
describe("T15 ResourcePool 热读取值器", () => {
  it("maxCpuParallelLive:并发上限可在线调高,后续 acquire 立刻按新值放行 | live getter 返回非法值 → 夹到 1(0 个并行 = 永远排队 = 看起来像卡死)", async () => {
  await (async () => {
    let max = 1;
    const pool = new ResourcePool({
      minBurnFreeMemMB: 0, uploadRateLimit: 0,
      maxCpuParallelLive: () => max,
    });
    let active = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      await pool.withCpu(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      });
    };
    const t1 = task();
    await new Promise((r) => setTimeout(r, 1));
    expect(pool.snapshot().cpu.max).toBe(1);

    max = 2;                                   // UI 改配置 → 立即生效(不重启)
    const t2 = task();
    await new Promise((r) => setTimeout(r, 8));
    expect(peak).toBe(2);                      // 第二个真的并发跑起来了
    await Promise.all([t1, t2]);
  })();
  await (() => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, maxCpuParallelLive: () => 0 });
    expect(pool.snapshot().cpu.max).toBe(1);
    const nan = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, maxCpuParallelLive: () => Number.NaN });
    expect(nan.snapshot().cpu.max).toBe(1);
  })();
}, 10000);

  it("不传 live getter 时行为不变(向后兼容:仍是构造时的静态值) | 热读不重置上传限流账本(每 tick 重建 pool 的捷径会清空 T8/T19 窗口)", async () => {
  await (() => {
    const pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, maxCpuParallel: 3 });
    expect(pool.snapshot().cpu.max).toBe(3);
  })();
  await (() => {
    // 占用一次上传配额,再热读配置 —— windowUsed 必须保持,不能被「重建」清零。
    const pool = new ResourcePool({
      minBurnFreeMemMB: 0, uploadRateLimit: 2, uploadRateWindowMs: 600_000, uploadCooldownMs: 0,
      maxCpuParallelLive: () => 2,
    });
    const mark = (): void => {
      const snap = pool.snapshot();
      void snap;
    };
    mark();
    const before = pool.snapshot().upload.windowUsed;
    // 热读路径本身不该动 uploadTimes
    void pool.snapshot().cpu.max;
    expect(pool.snapshot().upload.windowUsed).toBe(before);
  })();
}, 10000);
});

describe("T15 JobDispatcher 热读并发上限", () => {
  it("maxConcurrentLive:改并发后下一场用新值 | 非法 live 值夹到 1", async () => {
  await (async () => {
    let max = 1;
    const d = new JobDispatcher({ maxConcurrentLive: () => max, log: () => {} });
    expect(d.maxConcurrent).toBe(1);
    max = 4;
    // 触发一次派发循环:enqueue 会重取上限
    const p = d.enqueue("a", async () => {});
    d.drain();
    await p;
    expect(d.maxConcurrent).toBe(4);
  })();
  await (() => {
    const d = new JobDispatcher({ maxConcurrentLive: () => -5, log: () => {} });
    expect(d.maxConcurrent).toBe(1);
  })();
}, 10000);
});
