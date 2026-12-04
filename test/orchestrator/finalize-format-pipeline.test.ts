/**
 * plans/036 T9b: upload history holds survivor remux; history-free stage delivery
 * retains nonblocking dispatch, format selection and native source-only inputs.
 */
import { afterEach, describe, it, expect, vi, type Mock } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnqueueRequest, EnqueueResponse, NotifyEvent } from "@drec/core";
import { runPipeline, type PipelineCfg, type PipelineDeps } from "../../packages/orchestrator/src/pipeline.js";
import { ResourcePool } from "../../packages/orchestrator/src/workflow.js";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { _resetFinalizeFormatState, parseFollowups } from "../../packages/orchestrator/src/finalize-format.js";
import type { Broadcast } from "../../packages/orchestrator/src/identity.js";
import type { NodeRecording, Transport } from "../../packages/orchestrator/src/transport.js";
import { fakeUploadTarget } from "@drec/core";
import { UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";

const STREAM_KEY = "douyin:test-room:2026-06-27";
const SUB = "douyin_test-room_2026-06-27";
const STEM = "主播名_2026-06-27";
const BASE = "主播名_2026-06-27_08-00-00";
const REC = "/remote";

const rec = (tsFiles: string[], over: Partial<NodeRecording> = {}): NodeRecording => ({
  roomSlug: "test-room", platform: "douyin", sessionBase: BASE,
  tsFiles, xmlPath: `${REC}/danmu.xml`, sessionJsonPath: `${REC}/${BASE}.session.json`, durationSec: 3600,
  startMs: Date.now() - 3_600_000, endMs: Date.now(), totalGapSec: 0, ...over,
});
const broadcast = (tsFiles: string[], over: Partial<NodeRecording> = {}): Broadcast => ({
  streamKey: STREAM_KEY, platform: "douyin", roomSlug: "test-room", startMs: Date.now() - 3_600_000,
  members: [{ workerId: "node-1", rec: rec(tsFiles, over) }],
});

interface Harness {
  deps: PipelineDeps & { ledger: SyncLedger };
  stageSub: string;
  nodeEnqueue: Mock<(req: EnqueueRequest) => Promise<EnqueueResponse>>;
  stageEnqueue: Mock<(req: EnqueueRequest) => EnqueueResponse>;
  /** 每次 enqueue 发生时观察到的 job 状态 + 已发生的清理调用数(证明「done + 清理之后」)。 */
  seen: Array<{ target: "node" | "stage"; state: string | undefined; cleaned: { node: number; stage: number } }>;
  nodeCleanup: Mock;
  rmStage: Mock;
  uploadPlain: Mock;
  appendGroup: Mock;
  countParts: Mock;
}

function makeHarness(cfgOver: Partial<PipelineCfg>, o: { finalize?: boolean; hang?: boolean; stageProc?: boolean } = {}): Harness {
  const stageDir = mkdtempSync(join(tmpdir(), "ff-pipe-stage-"));
  const stageSub = join(stageDir, SUB);
  const ledger = new SyncLedger(join(mkdtempSync(join(tmpdir(), "ff-pipe-ledger-")), "t.db"));
  const seen: Harness["seen"] = [];
  const nodeCleanup = vi.fn().mockResolvedValue(undefined);
  const rmStage = vi.fn().mockResolvedValue(undefined);
  const uploadPlain = vi.fn().mockResolvedValue("BV1");
  const appendGroup = vi.fn().mockResolvedValue(undefined);
  const countParts = vi.fn().mockResolvedValue(3);
  const cleaned = (): { node: number; stage: number } => ({ node: nodeCleanup.mock.calls.length, stage: rmStage.mock.calls.length });
  const ok = (req: EnqueueRequest): EnqueueResponse => ({ v: 1, results: req.jobs.map((j) => ({ jobId: j.jobId.replace(/@#g/, "@7-1#g"), state: "pending" as const })) });
  const nodeEnqueue = vi.fn(async (req: EnqueueRequest): Promise<EnqueueResponse> => {
    seen.push({ target: "node", state: ledger.get(STREAM_KEY)?.state, cleaned: cleaned() });
    if (o.hang) return await new Promise<EnqueueResponse>(() => {});
    return ok(req);
  });
  const stageEnqueue = vi.fn((req: EnqueueRequest): EnqueueResponse => {
    seen.push({ target: "stage", state: ledger.get(STREAM_KEY)?.state, cleaned: cleaned() });
    return ok(req);
  });
  const transport = {
    id: "node-1",
    listInventory: vi.fn().mockResolvedValue({ workerId: "node-1", recordings: [] }),
    isDone: vi.fn().mockResolvedValue(true),
    // 模拟 rsync 拉取:源段 + 边车副本进 stage
    pull: vi.fn(async (paths: string[], localDir: string) => {
      mkdirSync(localDir, { recursive: true });
      for (const p of paths) writeFileSync(join(localDir, p.split("/").pop()!), "x");
    }),
    exists: vi.fn().mockResolvedValue(true),
    cleanup: nodeCleanup,
    enqueue: nodeEnqueue,
    procStatus: vi.fn().mockResolvedValue([]),
  } as unknown as Transport;
  const sh = vi.fn<(cmd: string) => Promise<void>>().mockImplementation(async (cmd) => {
    mkdirSync(stageSub, { recursive: true });
    if (cmd.includes(" merge ")) {
      const stem = /--out-base\s+'([^']+)'/.exec(cmd)?.[1] ?? STEM;
      const ext = /--format\s+(\w+)/.exec(cmd)?.[1] ?? "mp4";
      writeFileSync(join(stageSub, "src.ts"), "x");
      writeFileSync(join(stageSub, "danmu.xml"), "x");
      writeFileSync(join(stageSub, `${stem}.${ext}`), "x");
      writeFileSync(join(stageSub, `${stem}.xml`), "x");
    } else if (cmd.includes("--style ")) {
      const video = /--video\s+(\S+)/.exec(cmd)?.[1] ?? "";
      const style = cmd.includes("--style livechat") ? "livechat" : "danmu";
      writeFileSync(video.replace(/(\.[^./]+)$/, `_${style}$1`), "x");
    }
  });
  const cfg: PipelineCfg = {
    cleanMaxGapSec: 30, stageDir, cookies: "/tmp/cookies.json", uploadMode: "upload",
    uploadMeta: { tag: "t", tid: 21, desc: "d" }, ...cfgOver,
  };
  const deps = {
    transports: new Map([["node-1", transport]]), ledger, sh,
    upload: fakeUploadTarget({ uploadPlain, appendGroup }), countParts,
    pool: new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, maxNetParallel: 1, uploadRateLimit: 0 }),
    splitForUpload: async (p: string) => [p], rmStage,
    notify: vi.fn<(e: NotifyEvent) => void>(), sleep: async () => {}, cfg,
    ...(o.finalize === false ? {} : {
      finalizeFormat: { ...(o.stageProc === false ? {} : { stageProc: { enqueue: stageEnqueue, procStatus: async () => [] } }) },
    }),
  } as unknown as PipelineDeps & { ledger: SyncLedger };
  return { deps, stageSub, nodeEnqueue, stageEnqueue, seen, nodeCleanup, rmStage, uploadPlain, appendGroup, countParts };
}

const flush = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 20)); };
const tsFiles = [`${REC}/${BASE}_000.ts`, `${REC}/${BASE}_001.ts`];

function expectUploadHeld(harness: Harness): void {
  const row = harness.deps.ledger.get(STREAM_KEY)!;
  expect(row).toMatchObject({ state: "needs_manual", bv: "BV1", error: UPLOAD_FINALIZATION_HOLD });
  expect(JSON.parse(row.uploadJournal!).entries[0]).toMatchObject({ proof: "created", bv: "BV1" });
  expect(harness.deps.ledger.doneParts(STREAM_KEY, "plain").size).toBeGreaterThan(0);
  expect(harness.uploadPlain).toHaveBeenCalledTimes(1);
  expect(harness.nodeEnqueue).not.toHaveBeenCalled();
  expect(harness.stageEnqueue).not.toHaveBeenCalled();
  expect(harness.nodeCleanup).not.toHaveBeenCalled();
  expect(harness.rmStage).not.toHaveBeenCalled();
  expect(harness.countParts).not.toHaveBeenCalled();
  expect(harness.seen).toEqual([]);
  expect(harness.deps.ledger.getFollowups(STREAM_KEY)).toBeNull();
  for (const path of tsFiles) {
    expect(readFileSync(join(harness.stageSub, path.split("/").pop()!), "utf8")).toBe("x");
  }
  expect(readdirSync(harness.stageSub).filter((name) => name.endsWith(".mp4")).length).toBeGreaterThanOrEqual(3);
  expect((harness.deps.notify as Mock).mock.calls.some(([event]) => event.kind === "uploadDone")).toBe(false);
}

describe("T9b survivor remux: upload containment and history-free stage controls", () => {
  afterEach(() => { _resetFinalizeFormatState(); });
  it("upload receipts do not authorize stage cleanup or survivor remux", async () => {
    const h = makeHarness({ outputFormat: "mkv", cleanup: { stageAfterDone: true } });
    const b = broadcast(tsFiles);
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(b, h.deps);
    expect(r.state).toBe("needs_manual");
    await flush();
    expectUploadHeld(h);
    expect(r.bv).toBe("BV1");
    h.deps.ledger.close();
  });

  it("上传仍用 mp4:所选 mkv 不改变投稿产物容器", async () => {
    const h = makeHarness({ outputFormat: "mkv" });
    h.deps.ledger.upsertPending(STREAM_KEY);
    await runPipeline(broadcast(tsFiles), h.deps);
    const video = ((h.deps as unknown as { upload: { uploadPlain: Mock } }).upload.uploadPlain as Mock).mock.calls[0]![0] as { video?: string; videos?: string[] };
    // 断言「有路径且是 mp4」：可选链直接交给 toMatch，undefined 会让断言失败而不是静默跳过。
    expect(video.video ?? video.videos?.[0]).toMatch(/\.mp4$/);
    h.deps.ledger.close();
  });

  it("upload products, XML and sidecars remain staged without any survivor input dispatch", async () => {
    const h = makeHarness({ outputFormat: "mkv" }); // 不清理:stage 里源段副本 + 边车副本都在
    // 拉取时把边车副本也带进 stage(#143)
    (h.deps.transports.get("node-1")!.pull as Mock).mockImplementation(async (paths: string[], localDir: string) => {
      mkdirSync(localDir, { recursive: true });
      for (const p of paths) writeFileSync(join(localDir, p.split("/").pop()!), "x");
      writeFileSync(join(localDir, `${BASE}.session.json`), "{}");
    });
    h.deps.ledger.upsertPending(STREAM_KEY);
    await runPipeline(broadcast(tsFiles), h.deps);
    await flush();
    const allInputs = [...h.nodeEnqueue.mock.calls, ...h.stageEnqueue.mock.calls].flatMap(([req]) => req.jobs.flatMap((j) => j.inputs));
    expect(allInputs.every((i) => /\.(ts|flv)$/.test(i))).toBe(true);
    expect(readdirSync(h.stageSub).some((f) => /_danmu\.mp4$/.test(f))).toBe(true); // 三分 P 确实在 stage
    expect(allInputs).toEqual([]);
    expect(readFileSync(join(h.stageSub, `${BASE}.session.json`), "utf8")).toBe("{}");
    expectUploadHeld(h);
    h.deps.ledger.close();
  });

  it("an unresolved enqueue trap is never entered by an unqualified upload", async () => {
    const h = makeHarness({ outputFormat: "mkv" }, { hang: true });
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await Promise.race([
      runPipeline(broadcast(tsFiles), h.deps),
      new Promise<"blocked">((res) => setTimeout(() => res("blocked"), 1500)),
    ]);
    expect(r).not.toBe("blocked");
    expect((r as { state: string }).state).toBe("needs_manual");
    expect(h.deps.ledger.get(STREAM_KEY)!.state).toBe("needs_manual");
    expectUploadHeld(h);
    h.deps.ledger.close();
  });

  it("stage 交付模式正常终点(stageReady,清理之后)→ 派发:全留存时节点源与 stage 副本都转(MAJOR-2)", async () => {
    const h = makeHarness({ outputFormat: "mkv", uploadMode: "stage" });
    (h.deps.transports.get("node-1")!.pull as Mock).mockImplementation(async (paths: string[], localDir: string) => {
      mkdirSync(localDir, { recursive: true });
      for (const p of paths) writeFileSync(join(localDir, p.split("/").pop()!), "x");
      writeFileSync(join(localDir, `${BASE}.session.json`), "{}");
    });
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles), h.deps);
    expect(r.state).toBe("needs_manual");
    expect((r as { stageReady?: boolean }).stageReady).toBe(true);
    await flush();
    expect(h.nodeEnqueue).toHaveBeenCalledTimes(1);
    expect(h.nodeEnqueue.mock.calls[0][0].jobs.map((j) => j.inputs[0]).sort()).toEqual(tsFiles);
    for (const job of h.nodeEnqueue.mock.calls[0][0].jobs) {
      expect(job.params).toMatchObject({ format: "mkv", sidecar: `${REC}/${BASE}.session.json` });
      expect(job.inputs.some((path) => /\.session\.json$|\.xml$/.test(path))).toBe(false);
    }
    expect(h.stageEnqueue).toHaveBeenCalledTimes(1);
    expect(h.stageEnqueue.mock.calls[0][0].jobs).toHaveLength(2);
    const stageJobs = h.stageEnqueue.mock.calls[0][0].jobs;
    expect(stageJobs.map((job) => job.inputs[0]).sort()).toEqual(tsFiles.map((path) => join(h.stageSub, path.split("/").pop()!)).sort());
    for (const job of stageJobs) expect(job.params).toMatchObject({ format: "mkv", sidecar: join(h.stageSub, `${BASE}.session.json`) });
    const allInputs = [...h.nodeEnqueue.mock.calls, ...h.stageEnqueue.mock.calls].flatMap(([request]) => request.jobs.flatMap((job) => job.inputs));
    expect(allInputs).toHaveLength(4);
    expect(allInputs.every((path) => /\.(ts|flv)$/.test(path))).toBe(true);
    expect(h.uploadPlain).not.toHaveBeenCalled();
    expect(h.appendGroup).not.toHaveBeenCalled();
    expect(h.countParts).not.toHaveBeenCalled();
    const fu = parseFollowups(h.deps.ledger.getFollowups(STREAM_KEY))!;
    expect(fu.items).toHaveLength(4);
    h.deps.ledger.close();
  });

  it("history-free stage remux follows source cleanup and never redispatches deleted node sources", async () => {
    const h = makeHarness({ outputFormat: "mkv", uploadMode: "stage", cleanup: { sourceAfterDone: true } });
    (h.deps.transports.get("node-1")!.pull as Mock).mockImplementation(async (paths: string[], localDir: string) => {
      mkdirSync(localDir, { recursive: true });
      for (const path of paths) writeFileSync(join(localDir, path.split("/").pop()!), "x");
      writeFileSync(join(localDir, `${BASE}.session.json`), "{}");
    });
    h.deps.ledger.upsertPending(STREAM_KEY);
    expect(await runPipeline(broadcast(tsFiles), h.deps)).toMatchObject({ state: "needs_manual", stageReady: true });
    await flush();
    expect(h.nodeEnqueue).not.toHaveBeenCalled();
    expect(h.nodeCleanup).toHaveBeenCalledTimes(1);
    expect(h.stageEnqueue).toHaveBeenCalledTimes(1);
    expect(h.seen).toEqual([{ target: "stage", state: "needs_manual", cleaned: { node: 1, stage: 0 } }]);
    expect(h.rmStage).not.toHaveBeenCalled();
    expect(h.uploadPlain).not.toHaveBeenCalled();
    h.deps.ledger.close();
  });

  it("stage 交付模式失败(节点失败 → failed,非 stageReady)→ 不派发", async () => {
    const h = makeHarness({ outputFormat: "mkv", uploadMode: "stage" });
    (h.deps.sh as Mock).mockRejectedValue(new Error("merge boom"));
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles), h.deps);
    expect(r.state).not.toBe("done");
    expect((r as { stageReady?: boolean }).stageReady).toBeUndefined();
    await flush();
    expect(h.nodeEnqueue).not.toHaveBeenCalled();
    expect(h.stageEnqueue).not.toHaveBeenCalled();
    expect(h.deps.ledger.getFollowups(STREAM_KEY)).toBeNull();
    h.deps.ledger.close();
  });

  it("分段管线 stage 交付终点(stageReady)同样派发(M2b 守护:撤 segment-pipeline 的 stageReady 返回即红)", async () => {
    const h = makeHarness({ outputFormat: "mkv", uploadMode: "stage", steps: { mergeSegments: false } });
    Object.assign(h.deps, {
      remuxSegment: async (_s: string, out: string) => { mkdirSync(join(out, ".."), { recursive: true }); writeFileSync(out, "x"); },
      segmentDuration: async () => 60,
      burnSegment: async ({ out }: { out: string }) => { writeFileSync(out, "x"); },
    });
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles), h.deps);
    expect(r.state).toBe("needs_manual");
    expect((r as { stageReady?: boolean }).stageReady).toBe(true);
    await flush();
    expect(h.nodeEnqueue).toHaveBeenCalledTimes(1);
    h.deps.ledger.close();
  });

  it("真正失败的 needs_manual(所有节点断流未录全,留人工)→ 不派发(M6 守护:派发条件放宽成任何 needs_manual 即红)", async () => {
    const h = makeHarness({ outputFormat: "mkv" });
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles, { totalGapSec: 600 }), h.deps);
    expect(r.state).toBe("needs_manual");
    expect(h.deps.ledger.get(STREAM_KEY)!.error ?? "").not.toMatch(/stage/);
    expect((r as { stageReady?: boolean }).stageReady).toBeUndefined();
    await flush();
    expect(h.nodeEnqueue).not.toHaveBeenCalled();
    expect(h.stageEnqueue).not.toHaveBeenCalled();
    expect(h.deps.ledger.getFollowups(STREAM_KEY)).toBeNull();
    h.deps.ledger.close();
  });

  it("upload hold remains mandatory for original, unset format and absent finalizer", async () => {
    for (const [fmt, fin] of [["original", true], [undefined, true], ["mkv", false]] as const) {
      const h = makeHarness({ outputFormat: fmt }, { finalize: fin });
      h.deps.ledger.upsertPending(STREAM_KEY);
      const r = await runPipeline(broadcast(tsFiles), h.deps);
      expect(r.state).toBe("needs_manual");
      await flush();
      expect(h.nodeEnqueue).not.toHaveBeenCalled();
      expect(h.deps.ledger.getFollowups(STREAM_KEY)).toBeNull();
      expectUploadHeld(h);
      h.deps.ledger.close();
    }
  });

  it("sourceAfterDone + stageAfterDone 全清理 → 不派发(无留存)", async () => {
    const h = makeHarness({ outputFormat: "mkv", cleanup: { sourceAfterDone: true, stageAfterDone: true } });
    h.deps.ledger.upsertPending(STREAM_KEY);
    await runPipeline(broadcast(tsFiles), h.deps);
    await flush();
    expect(h.nodeEnqueue).not.toHaveBeenCalled();
    expect(h.stageEnqueue).not.toHaveBeenCalled();
    h.deps.ledger.close();
  });

  it("an unsupported-node trap cannot authorize dispatch or alter retained upload facts", async () => {
    const h = makeHarness({ outputFormat: "mkv", cleanup: { stageAfterDone: true } });
    const { ProcUnsupported } = await import("../../packages/orchestrator/src/transport.js");
    h.nodeEnqueue.mockRejectedValue(new ProcUnsupported());
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles), h.deps);
    expect(r.state).toBe("needs_manual");
    await flush();
    expect(h.deps.ledger.get(STREAM_KEY)!.state).toBe("needs_manual");
    expectUploadHeld(h);
    h.deps.ledger.close();
  });

  it("segmented upload receipts cannot authorize survivor remux or stage cleanup", async () => {
    const h = makeHarness({ outputFormat: "mkv", steps: { mergeSegments: false }, cleanup: { stageAfterDone: true } });
    Object.assign(h.deps, {
      remuxSegment: async (_s: string, out: string) => { mkdirSync(join(out, ".."), { recursive: true }); writeFileSync(out, "x"); },
      segmentDuration: async () => 60,
      burnSegment: async ({ out }: { out: string }) => { writeFileSync(out, "x"); },
    });
    h.deps.ledger.upsertPending(STREAM_KEY);
    const r = await runPipeline(broadcast(tsFiles), h.deps);
    expect(r.state).toBe("needs_manual");
    await flush();
    expectUploadHeld(h);
    h.deps.ledger.close();
  });

  it("held upload reentry in case mode preserves exact submission evidence and part checkpoints (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["upload", "stage"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const h = makeHarness({ outputFormat: "mkv", cleanup: { stageAfterDone: true } });
    h.deps.ledger.upsertPending(STREAM_KEY);
    await runPipeline(broadcast(tsFiles), h.deps);
    await flush();
    expectUploadHeld(h);
    expect(h.deps.ledger.ackManual(STREAM_KEY, "Retain reviewed upload evidence")).toBe(true);
    const heldRow = h.deps.ledger.get(STREAM_KEY)!;
    expect(heldRow).toMatchObject({ ackedAt: expect.any(Number), ackNote: "Retain reviewed upload evidence" });
    const journal = heldRow.uploadJournal;
    const snapshot = h.deps.ledger.captureFinalizationSnapshot(STREAM_KEY);
    const events = h.deps.ledger.getEvents(STREAM_KEY);
    const parts = ["plain", "append_danmu", "append_livechat"].map((group) => [...h.deps.ledger.doneParts(STREAM_KEY, group)]);
    const files = readdirSync(h.stageSub).filter((name) => name !== "job.log").map((name) => [name, readFileSync(join(h.stageSub, name), "utf8")]);
    const appendCalls = h.appendGroup.mock.calls.length;
    h.deps.cfg.uploadMode = mode;
    expect(await runPipeline(broadcast(tsFiles), h.deps)).toEqual({ state: "needs_manual", bv: "BV1" });
    await flush();
    expectUploadHeld(h);
    expect(h.deps.ledger.get(STREAM_KEY)!.uploadJournal).toBe(journal);
    expect(h.deps.ledger.get(STREAM_KEY)).toEqual(heldRow);
    expect(h.deps.ledger.captureFinalizationSnapshot(STREAM_KEY)).toEqual(snapshot);
    expect(h.deps.ledger.getEvents(STREAM_KEY)).toEqual(events);
    expect(["plain", "append_danmu", "append_livechat"].map((group) => [...h.deps.ledger.doneParts(STREAM_KEY, group)])).toEqual(parts);
    expect(readdirSync(h.stageSub).filter((name) => name !== "job.log").map((name) => [name, readFileSync(join(h.stageSub, name), "utf8")])).toEqual(files);
    expect(h.appendGroup).toHaveBeenCalledTimes(appendCalls);
    h.deps.ledger.close();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("history-free stage delivery returns stageReady without awaiting a real hanging remux enqueue", async () => {
    const harness = makeHarness({ outputFormat: "mkv", uploadMode: "stage" }, { hang: true });
    harness.deps.ledger.upsertPending(STREAM_KEY);
    const result = await Promise.race([
      runPipeline(broadcast(tsFiles), harness.deps),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1500)),
    ]);
    expect(result).not.toBe("blocked");
    expect(result).toMatchObject({ state: "needs_manual", stageReady: true });
    await flush();
    expect(harness.nodeEnqueue).toHaveBeenCalledTimes(1);
    expect(harness.uploadPlain).not.toHaveBeenCalled();
    expect(harness.appendGroup).not.toHaveBeenCalled();
    harness.deps.ledger.close();
  });

  it("history-free stage delivery preserves format selection without remux: case, finalizer=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([["original", true], [undefined, true], ["mkv", false]] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (format, finalize) => {
      const harness = makeHarness({ outputFormat: format, uploadMode: "stage" }, { finalize });
      harness.deps.ledger.upsertPending(STREAM_KEY);
      expect(await runPipeline(broadcast(tsFiles), harness.deps)).toMatchObject({ state: "needs_manual", stageReady: true });
      await flush();
      expect(harness.nodeEnqueue).not.toHaveBeenCalled();
      expect(harness.stageEnqueue).not.toHaveBeenCalled();
      expect(harness.deps.ledger.getFollowups(STREAM_KEY)).toBeNull();
      expect(harness.uploadPlain).not.toHaveBeenCalled();
      expect(harness.appendGroup).not.toHaveBeenCalled();
      harness.deps.ledger.close();
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("history-free stage delivery records an unsupported-node note without turning it into upload authority", async () => {
    const harness = makeHarness({ outputFormat: "mkv", uploadMode: "stage" });
    const { ProcUnsupported } = await import("../../packages/orchestrator/src/transport.js");
    harness.nodeEnqueue.mockRejectedValue(new ProcUnsupported());
    harness.deps.ledger.upsertPending(STREAM_KEY);
    expect(await runPipeline(broadcast(tsFiles), harness.deps)).toMatchObject({ state: "needs_manual", stageReady: true });
    await flush();
    expect(harness.nodeEnqueue).toHaveBeenCalledTimes(1);
    const followups = parseFollowups(harness.deps.ledger.getFollowups(STREAM_KEY))!;
    expect(followups.notes.filter((note) => note.includes("不支持处理任务表"))).toHaveLength(1);
    expect(harness.deps.ledger.get(STREAM_KEY)!.bv).toBeNull();
    expect(harness.uploadPlain).not.toHaveBeenCalled();
    expect(harness.appendGroup).not.toHaveBeenCalled();
    harness.deps.ledger.close();
  });
});
