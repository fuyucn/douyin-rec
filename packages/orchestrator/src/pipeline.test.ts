import { describe, it, expect, vi, type Mock } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupSourcesShared, consecutiveSidecarSkips, removeEmptyStageDir, xmlKeepRule, runPipeline, SIDECAR_SKIP_PREFIX, SIDECAR_UNKNOWN_PREFIX, type PipelineCfg, type PipelineDeps } from "./pipeline.js";
import { ResourcePool } from "./workflow.js";
import { appendMasterParts, bindMasterPlan, createMasterArchive, masterUploadFailurePlan } from "./master-upload.js";
import { SyncLedger } from "./ledger.js";
import { UPLOAD_FINALIZATION_HOLD } from "./upload-finalization.js";
import { APPEND_AMBIGUOUS_MARKER, closeStageReady, STAGE_READY } from "@drec/core";
import { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import type { Broadcast } from "./identity.js";
import type { NodeRecording, Transport } from "./transport.js";
import type { NotifyEvent } from "@drec/core";
import { fakeUploadTarget } from "@drec/core";
import type { UploadTarget } from "@drec/core";
// 稿件号按拼接生成(隐私闸门禁止字面量):仅测试用的假号。
const BV_EXISTING = "BV" + "existing";

// Concatenated so the privacy guard does not flag a fake BV literal.
const SHARED_BV2 = ["B", "V", "1shared2"].join("");

// node:fs 走 spy(默认透传真实实现)—— 只有需要覆盖「硬链接不可用」分支的用例才
// 临时把 linkSync 打桩成抛错;其余用例行为与未 mock 时完全一致。
vi.mock("node:fs", { spy: true });

// 全局 setup 已先于本文件加载 @drec/core(其 node:fs 绑定不受上面的 spy 影响),
// 故「硬链接不可用」改经 linkOrCopy 的注入口(fs)模拟 EXDEV。
const linkFail = vi.hoisted(() => ({ on: false }));
vi.mock("@drec/bilibili-api", async (orig) => {
  const s = await orig<typeof import("@drec/bilibili-api")>();
  return {
    ...s,
    addArchiveToSeasonIfConfigured: vi.fn(async (o: Parameters<typeof s.addArchiveToSeasonIfConfigured>[0]) =>
      o.sectionId
        ? { status: "added" as const, sectionId: o.sectionId, aid: 1, cid: 1, title: "t" }
        : { status: "skipped" as const, reason: "season section id is off" }),
  };
});

vi.mock("@drec/core", async (orig) => {
  const m = await orig<typeof import("@drec/core")>();
  const fs = await import("node:fs");
  return {
    ...m,
    linkOrCopy: (s: string, d: string, o?: Parameters<typeof m.linkOrCopy>[2]) =>
      m.linkOrCopy(s, d, linkFail.on ? {
        ...o,
        fs: {
          linkSync: () => { throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }); },
          copyFileSync: fs.copyFileSync,
          statSync: fs.statSync,
        },
      } : o),
  };
});

function freshLedger(): SyncLedger {
  return new SyncLedger(join(mkdtempSync(join(tmpdir(), "pipeline-test-")), "test.db"));
}

function makeRec(overrides: Partial<NodeRecording> = {}): NodeRecording {
  return {
    roomSlug: "test-room",
    platform: "douyin",
    sessionBase: "主播名_2026-06-27_08-00-00",
    tsFiles: ["/remote/a.ts", "/remote/b.ts"],
    xmlPath: "/remote/danmu.xml",
    durationSec: 3600,
    startMs: Date.now() - 3_600_000,
    endMs: Date.now(),
    totalGapSec: 0,
    ...overrides,
  };
}

function makeBroadcast(members: Array<{ workerId: string; rec: NodeRecording }>): Broadcast {
  return {
    streamKey: "douyin:test-room:2026-06-27",
    platform: "douyin",
    roomSlug: "test-room",
    startMs: Date.now() - 3_600_000,
    members,
  };
}

function makeTransport(workerId: string, exists = true): Transport {
  return {
    id: workerId,
    listInventory: vi.fn().mockResolvedValue({ workerId, recordings: [] }),
    isDone: vi.fn().mockResolvedValue(true),
    pull: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(exists),
    // Both real transports implement ping; include it so the sidecar recheck can distinguish
    // "reachable + file gone" (a real deletion) from "unreachable".
    ping: vi.fn().mockResolvedValue(undefined),
    cleanup: vi.fn().mockResolvedValue(undefined),
  };
}

type TestDeps = Omit<PipelineDeps, "sh" | "upload" | "notify"> & {
  sh: Mock<(cmd: string) => Promise<void>>;
  upload: UploadTarget;
  uploadPlain: Mock<(plain: { video?: string; public?: boolean }) => Promise<string>>;
  appendGroup: Mock<(o: { bv: string; files: string[]; cookies: string; public: boolean }) => Promise<void>>;
  notify: Mock<(e: NotifyEvent) => void>;
  transports: Map<string, Transport>;
  ledger: SyncLedger;
};

function makeDeps(overrides: Partial<PipelineDeps> = {}): TestDeps {
  const ledger = freshLedger();
  // 核验的「重查等 B站 pages 同步」默认 5 次 × 3s 退避(≈45s);测试全局注入 no-op 免真等。
  // (与 append 重试同一注入点;生产走真实 setTimeout。)
  const t1 = makeTransport("node-1");
  const t2 = makeTransport("node-2");
  const transports = new Map([["node-1", t1], ["node-2", t2]]);
  const cfg: PipelineCfg = {
    cleanMaxGapSec: 30,
    stageDir: mkdtempSync(join(tmpdir(), "pipeline-stage-")),
    cookies: "/tmp/cookies.json",
    uploadMode: "upload",
    uploadMeta: { tag: "直播录像", tid: 21, desc: "直播录像" },
    ...(overrides.cfg ?? {}),
  };
  const stageSub = join(cfg.stageDir, "douyin_test-room_2026-06-27");
  const fallbackStem = "主播名_2026-06-27";
  const stemOf = (cmd: string): string => {
    const quoted = /--out-base\s+'([^']+)'/.exec(cmd);
    if (quoted?.[1]) return quoted[1];
    const bare = /--out-base\s+(\S+)/.exec(cmd);
    return bare?.[1] ?? fallbackStem;
  };
  // 模拟 merge/burn 的真实产物,让 workflow 输入/输出安全阀通过(与真实子命令一致)。
  const sh = vi.fn<(cmd: string) => Promise<void>>().mockImplementation(async (cmd: string) => {
    if (cmd.includes(" merge ")) {
      const dateName = stemOf(cmd);
      mkdirSync(stageSub, { recursive: true });
      writeFileSync(join(stageSub, "src.ts"), "x");
      writeFileSync(join(stageSub, "danmu.xml"), "x");
      writeFileSync(join(stageSub, `${dateName}.mp4`), "x");
      writeFileSync(join(stageSub, `${dateName}.xml`), "x");
    } else if (cmd.includes("--style danmu") || cmd.includes("--style livechat")) {
      const video = /--video\s+(\S+)/.exec(cmd)?.[1] ?? "";
      const stem = (video.split("/").pop() ?? fallbackStem).replace(/\.mp4$/i, "");
      const style = cmd.includes("--style livechat") ? "_livechat.mp4" : "_danmu.mp4";
      writeFileSync(join(stageSub, stem + style), "x");
    }
  });
  const uploadPlain = vi.fn<(plain: { video?: string; public?: boolean }) => Promise<string>>().mockResolvedValue("BV123");
  const appendGroup = vi.fn<(o: { bv: string; files: string[]; cookies: string; public: boolean }) => Promise<void>>().mockResolvedValue(undefined);
  const notify = vi.fn<(e: NotifyEvent) => void>();
  // 默认资源池:内存闸门关(本机/CI 空闲内存可能 < 2GB)、cpu/net 各串成一个。
  const pool = new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, maxNetParallel: 1, uploadRateLimit: 0 });

  const base: PipelineDeps = {
    transports,
    ledger,
    sh,
    upload: fakeUploadTarget({ uploadPlain, appendGroup }),
    pool,
    // 默认 passthrough(不切);个别用例覆盖以模拟超限切分。
    splitForUpload: async (mp4: string) => [mp4],
    notify,
    cfg,
    // 核验重查(B站 pages 同步)默认 5 次 × 3s 退避 ≈45s;测试统一 no-op 免真等。
    // 个别用例若显式覆盖 sleep 则以覆盖值为准。
    sleep: async () => {},
    ...overrides,
    countParts: overrides.countParts ? vi.fn(overrides.countParts) : undefined,
  };
  return base as unknown as TestDeps;
}

// streamKey "douyin:test-room:2026-06-27" → sanitized "douyin_test-room_2026-06-27"
const STREAM_KEY = "douyin:test-room:2026-06-27";

function expectFinalizationHeld(deps: TestDeps): void {
  expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
  expect(deps.ledger.get(STREAM_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
  for (const transport of deps.transports.values()) {
    if (vi.isMockFunction(transport.cleanup)) expect(transport.cleanup).not.toHaveBeenCalled();
  }
  if (vi.isMockFunction(deps.rmStage)) expect(deps.rmStage).not.toHaveBeenCalled();
  if (vi.isMockFunction(deps.countParts)) expect(deps.countParts).not.toHaveBeenCalled();
  expect(deps.notify.mock.calls.some(([event]) => event.kind === "uploadDone")).toBe(false);
}

function expectFinalizationAlert(deps: TestDeps, streamKey = STREAM_KEY, outcome: "held" | "changed" = "held"): void {
  const message = outcome === "held" ? UPLOAD_FINALIZATION_HOLD
    : "Upload finalization blocked; durable hold unconfirmed (" + outcome + "); evidence and sources retained for manual review";
  expect(deps.notify.mock.calls).toEqual([[{
    kind: "error", stage: "finalization", message,
    ctx: { streamKey, step: "upload-finalization", result: "error", next: "Review native member identity before cleanup" },
  }]]);
}

function stageSubOf(deps: TestDeps): string {
  return join(deps.cfg.stageDir, "douyin_test-room_2026-06-27");
}

/** 模拟 merge 子命令的真实产物(源 .ts/.xml + plain.mp4/.xml),喂 workflow 安全阀。 */
function writePlainArtifacts(deps: TestDeps): void {
  const sub = stageSubOf(deps);
  mkdirSync(sub, { recursive: true });
  const dateName = "主播名_2026-06-27";
  writeFileSync(join(sub, "src.ts"), "x");
  writeFileSync(join(sub, "danmu.xml"), "x");
  writeFileSync(join(sub, `${dateName}.mp4`), "x");
  writeFileSync(join(sub, `${dateName}.xml`), "x");
}

async function seedVerifiedMasterArchive(
  deps: TestDeps,
  broadcast: Broadcast,
  bv: string,
  completedGroups: Array<"append_danmu" | "append_livechat"> = [],
): Promise<void> {
  const dateName = "主播名_2026-06-27";
  const stageSub = stageSubOf(deps);
  mkdirSync(stageSub, { recursive: true });
  const plainFile = join(stageSub, dateName + ".mp4");
  if (!existsSync(plainFile)) writeFileSync(plainFile, "x");
  for (const group of completedGroups) {
    const suffix = group === "append_danmu" ? "_danmu.mp4" : "_livechat.mp4";
    const file = join(stageSub, dateName + suffix);
    if (!existsSync(file)) writeFileSync(file, "x");
  }
  bindMasterPlan(deps.ledger, broadcast.streamKey, "sources", {
    members: broadcast.members.map((member) => [member.workerId, member.rec.sessionBase, member.rec.tsFiles, member.rec.xmlPath]).sort(),
    steps: deps.cfg.steps,
    minSegmentSec: deps.cfg.minSegmentSec ?? 2,
    segmentGroupSec: deps.cfg.segmentGroupSec ?? 0,
    uploadBatchSize: deps.cfg.uploadBatchSize ?? 1,
    outputFormat: deps.cfg.outputFormat,
    visibility: deps.cfg.uploadPrivate === false ? "public" : "private",
  });
  const upload = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
  upload.uploadPlain.mockResolvedValueOnce(bv);
  await createMasterArchive(deps, broadcast.streamKey, {
    video: plainFile,
    cookies: deps.cfg.cookies,
    title: "test",
    tag: deps.cfg.uploadMeta.tag,
    tid: deps.cfg.uploadMeta.tid,
    public: false,
    desc: deps.cfg.uploadMeta.desc,
  });
  for (const group of completedGroups) {
    const suffix = group === "append_danmu" ? "_danmu.mp4" : "_livechat.mp4";
    await appendMasterParts(deps, broadcast.streamKey, bv, group, [0], [join(stageSub, dateName + suffix)], false);
    deps.ledger.logStep(broadcast.streamKey, group, "done");
  }
  upload.uploadPlain.mockClear();
  upload.appendGroup.mockClear();
}

// plans/051 P0 / issue #49: characterization, not a new executor or an idealized DAG.
// Keep these beside the existing helpers instead of cloning a second PipelineDeps fixture.
describe("runPipeline P0 execution trace (#49)", () => {
  const noBurn = { burnDanmu: false, burnLivechat: false };
  const skippedBurns = [
    ["append_danmu", "skipped"], ["append_livechat", "skipped"],
    ["burn_danmu", "skipped"], ["burn_livechat", "skipped"],
  ];
  const selectTrace = [["select", "start", null], ["select", "done", null]];
  const cases = [
    {
      mode: "merge",
      steps: [
        ...selectTrace,
        ["pull", "start", null], ["pull", "done", "2 文件 ← node-1"],
        ["merge", "start", null], ["merge", "done", "2 段 → 1B"],
        ["upload_plain", "start", null], ["upload_plain", "done", "→ 1B"],
      ],
      events: ["pending", "syncing", "merging", "needs_manual"],
      nodes: [...skippedBurns, ["merge", "done"], ["upload_plain", "done"]],
    },
    {
      mode: "segments",
      steps: [
        ...selectTrace,
        ["pull", "start", null], ["pull", "done", "2 文件 · 2B ← node-1"],
        ["merge", "start", null], ["merge", "done", "2 段 → 2 个分 P"],
        ["upload_plain", "start", null], ["upload_plain", "done", "P1 + 1 段"],
      ],
      events: ["pending", "syncing", "merging", "uploading", "needs_manual"],
      nodes: [...skippedBurns, ["merge", "done"], ["upload_plain", "done"]],
    },
    {
      mode: "node-side",
      steps: [
        ...selectTrace,
      ],
      events: ["pending", "syncing", "needs_manual"],
      // Current blocking node-side path has no sync_parts baseline / clean_verify and no uploadDone notification.
      // Absent burn/append rows are NOT synthetic skipped steps; freeze the difference, don't fix it in P0.
      nodes: [],
    },
  ] as const;

  it("$mode: preserves the exact ledger trace and notifications before the native-proof hold (table cases) | missing sidecar: records a real skipped phase/detail without advancing the job or doing work", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of (cases).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (baseline) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 5, 27, 9));
    const deps = makeDeps({
      remuxSegment: async (_src, out) => { writeFileSync(out, "x"); },
      segmentDuration: async () => 60,
      rmStage: vi.fn(async () => {}),
      countParts: vi.fn(async () => baseline.mode === "segments" ? 2 : 1),
      sideCheckDelayMs: 0,
    });
    try {
      deps.cfg.steps = { ...noBurn, mergeSegments: baseline.mode !== "segments", nodeSideUpload: baseline.mode === "node-side" };
      deps.cfg.cleanup = { sourceAfterDone: true, stageSourceAfterMerge: true };
      const rec = makeRec({ xmlPath: undefined });
      const broadcast = makeBroadcast([{ workerId: "node-1", rec }]);
      const transport = deps.transports.get("node-1")!;
      if (baseline.mode === "node-side") {
        // Same capability/result seam as test/orchestrator/node-side-upload.test.ts; no SSH or child process.
        transport.nodeCapabilities = vi.fn(async () => ({ biliup: true, cookies: true, diskFreeGB: 100 }));
        transport.nodePipeline = vi.fn(async () => ({ ok: true, bv: "BV123", products: ["plain.mp4"] }));
      } else if (baseline.mode === "segments") {
        vi.mocked(transport.pull).mockImplementation(async (_files, dest) => {
          mkdirSync(dest, { recursive: true });
          for (const f of ["a.ts", "b.ts"]) writeFileSync(join(dest, f), "x");
        });
      } else {
        writePlainArtifacts(deps); // Existing merge fixture: fake sh produces bytes, never runs ffmpeg.
      }
      deps.ledger.upsertPending(STREAM_KEY);

      expect(await runPipeline(broadcast, deps)).toEqual({ state: "needs_manual", bv: baseline.mode === "node-side" ? null : "BV123" });
      // Strip only timestamps and the constant streamKey; preserve order, null detail and every event.
      expect(deps.ledger.getSteps(STREAM_KEY).map(({ step, phase, detail }) => [step, phase, detail])).toEqual(baseline.steps);
      expect(deps.ledger.getEvents(STREAM_KEY).map(({ state }) => state)).toEqual(baseline.events);
      expect(deps.ledger.getNodeStates(STREAM_KEY).map(({ node, state }) => [node, state]).sort()).toEqual([...baseline.nodes].sort());
      expectFinalizationAlert(deps);
      const upload = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      expect(upload.uploadPlain).toHaveBeenCalledTimes(baseline.mode === "node-side" ? 0 : 1);
      expect(upload.appendGroup).toHaveBeenCalledTimes(baseline.mode === "segments" ? 1 : 0);
      expect(deps.countParts).not.toHaveBeenCalled();
      expect(transport.pull).toHaveBeenCalledTimes(baseline.mode === "node-side" ? 0 : 1);
      expect(deps.sh).toHaveBeenCalledTimes(baseline.mode === "merge" ? 1 : 0);
      expect(transport.cleanup).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
    } finally {
      deps.ledger.close();
      rmSync(deps.cfg.stageDir, { recursive: true, force: true });
      clock.mockRestore();
    }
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
    const deps = makeDeps();
    const transport = deps.transports.get("node-1")!;
    vi.mocked(transport.exists!).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const rec = makeRec({ sessionJsonPath: "/remote/session.session.json" });
    deps.ledger.upsertPending(STREAM_KEY);
    try {
      expect(await runPipeline(makeBroadcast([{ workerId: "node-1", rec }]), deps)).toEqual({ state: "pending" });
      expect(deps.ledger.getSteps(STREAM_KEY).map(({ step, phase, detail }) => [step, phase, detail])).toEqual([
        ...selectTrace,
        ["pull", "skipped", "跳过·会话边车扫描后消失(session.session.json),第 1/3 次"],
      ]);
      expect(deps.ledger.getEvents(STREAM_KEY).map(({ state }) => state)).toEqual(["pending"]);
      expect(deps.ledger.getNodeStates(STREAM_KEY)).toEqual([]);
      expect(deps.notify).not.toHaveBeenCalled();
      expect(transport.pull).not.toHaveBeenCalled();
      expect(transport.cleanup).not.toHaveBeenCalled();
      expect(deps.sh).not.toHaveBeenCalled();
      const upload = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      expect(upload.uploadPlain).not.toHaveBeenCalled();
      expect(upload.appendGroup).not.toHaveBeenCalled();
    } finally {
      deps.ledger.close();
      rmSync(deps.cfg.stageDir, { recursive: true, force: true });
    }
  })();
}, 60000);
});

describe("runPipeline", () => {
  it("merged historical done resume holds a pending season without network or re-uploading | a legacy row with no season state is never associated", async () => {
  await (async () => {
    vi.mocked(addArchiveToSeasonIfConfigured).mockClear();
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
    const deps = makeDeps();
    deps.cfg = { ...deps.cfg, uploadMeta: { ...deps.cfg.uploadMeta, seasonSectionId: 456 } };
    deps.ledger.upsertPending(broadcast.streamKey);
    deps.ledger.markDone(broadcast.streamKey, "BVresume1");
    deps.ledger.setSeasonState(broadcast.streamKey, "pending");

    await runPipeline(broadcast, deps);

    expect(vi.mocked(addArchiveToSeasonIfConfigured)).not.toHaveBeenCalled();
    expect(deps.ledger.get(broadcast.streamKey)).toMatchObject({ state: "needs_manual", bv: "BVresume1", seasonState: "pending" });

    await runPipeline(broadcast, deps);
    expect(vi.mocked(addArchiveToSeasonIfConfigured)).not.toHaveBeenCalled();
    expect(deps.ledger.get(broadcast.streamKey)).toMatchObject({ state: "needs_manual", bv: "BVresume1", seasonState: "pending" });
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
    deps.ledger.close();
  })();
  await (async () => {
    vi.mocked(addArchiveToSeasonIfConfigured).mockClear();
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
    const deps = makeDeps();
    deps.cfg = { ...deps.cfg, uploadMeta: { ...deps.cfg.uploadMeta, seasonSectionId: 456 } };
    deps.ledger.upsertPending(broadcast.streamKey);
    deps.ledger.setBv(broadcast.streamKey, SHARED_BV2);

    await runPipeline(broadcast, deps);

    expect(vi.mocked(addArchiveToSeasonIfConfigured)).not.toHaveBeenCalled();
    expect(deps.ledger.get(broadcast.streamKey)?.seasonState ?? null).toBeNull();
    deps.ledger.close();
  })();
}, 10000);

  describe("xmlKeepRule(.xml/.ass 副本不变量:两处不能同时删光)", () => {
    it("保留 stage(stageAfterDone=false):可删节点源 .xml,不删 stage .xml | 清空 stage(stageAfterDone=true):不删节点源 .xml(成最后一份),可删 stage .xml", async () => {
  await (() => {
      expect(xmlKeepRule("node", false)).toBe(true);   // 节点源可删(副本在 stage)
      expect(xmlKeepRule("stage", false)).toBe(false); // stage 保留 → 不删
    })();
  await (() => {
      expect(xmlKeepRule("node", true)).toBe(false);   // 节点是最后一份 → 保留
      expect(xmlKeepRule("stage", true)).toBe(true);   // stage 可删
    })();
}, 10000);
  });

  describe("分段产出(steps.mergeSegments=false)", () => {
    /** 造一个分段模式的 deps:段源文件落在 stage(模拟已 pull),并拦截 remux/burn 调用。 */
    function segmentDeps(): TestDeps {
      const rmStage = vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined);
      const deps = makeDeps({
        // 注入 remux/时长/烧录接缝(否则会 spawn 真 ffmpeg)。
        remuxSegment: async (src: string, out: string) => { writeFileSync(out, "x"); },
        segmentDuration: async () => 60,
        burnSegment: async ({ out }: { out: string }) => { writeFileSync(out, "x"); },
        // 拦截 stage 删除(否则真删 tmp 目录里的模拟文件;断言也需要)。
        rmStage,
      });
      // 覆盖 cfg:分段模式 + upload。
      (deps as { cfg: PipelineCfg }).cfg = {
        cleanMaxGapSec: 30,
        stageDir: deps.cfg.stageDir,
        cookies: "/tmp/cookies.json",
        uploadMode: "upload",
        uploadMeta: { tag: "直播录像", tid: 21, desc: "直播录像" },
        steps: { mergeSegments: false },
      };
      const sub = stageSubOf(deps);
      mkdirSync(sub, { recursive: true });
      // 3 个源段 + 会话级 xml(模拟 pull 后的 stage)。
      // xml 名与 makeRec 的 xmlPath(/remote/danmu.xml)一致 → 段窗口可用。
      for (const f of ["s_000.ts", "s_001.ts", "s_002.ts", "danmu.xml"]) writeFileSync(join(sub, f), "x");
      return deps;
    }

    it("segment case retries only explicitly rejected members, then holds finalization (table cases) | shapes ordered segment create and append requests, then holds finalization", async () => {
  await (async () => {
      for (const [__caseIndex, __caseRow] of (["plain", "danmu"] as const).entries()) {
        try {
          const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
          await ((async (track) => {
      const deps = segmentDeps();
      deps.pool = new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 });
      const target = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts"] }) }]);
      deps.ledger.upsertPending(broadcast.streamKey);
      if (track === "plain") target.appendGroup.mockRejectedValueOnce(new Error("code: 601 upload rate limit"));
      else target.appendGroup.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error("code: 601 upload rate limit"));
      await expect(runPipeline(broadcast, deps)).rejects.toThrow("601");
      expect(masterUploadFailurePlan(deps.ledger, broadcast.streamKey)?.class).toBe("resume-append");
      deps.ledger.setState(broadcast.streamKey, "failed");
      deps.ledger.setFailurePlan(broadcast.streamKey, { failureClass: "resume-append", nextAttemptAt: 0 });
      expect((await runPipeline(broadcast, deps)).state).toBe("needs_manual");
      expect(target.uploadPlain).toHaveBeenCalledTimes(1);
      expect(deps.ledger.doneParts(broadcast.streamKey, "plain")).toEqual(new Set([0, 1]));
      expect(deps.ledger.doneParts(broadcast.streamKey, "append_danmu")).toEqual(new Set([0, 1]));
      expectFinalizationHeld(deps);
      deps.ledger.close();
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
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }) }]);
      const deps = segmentDeps();
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      expect(result.bv).toBe("BV123");
      // 绝不调用 merge 子命令(分段模式的核心:不合并)
      const cmds = (deps.sh as Mock).mock.calls.map((c) => c[0] as string);
      expect(cmds.some((c) => c.includes(" merge "))).toBe(false);
      // P1 单文件建稿(不一次塞多文件):uploadPlain 只收第一段
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).toHaveBeenCalledTimes(1);
      const first = ((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0] as { video?: string; videos?: string[] };
      expect(first.video).toContain("_000.mp4"); // 规范上传名
      expect(first.videos).toBeUndefined();
      // 其余 plain 段 append(批大小 5 → 2 段一批);再加两个烧录组各 3 段(danmu/livechat)
      // 共 1(plain 批)+ 2(danmu/livechat,已过滤碎片后各 3 段)批
      const groups = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.map((c) => (c[0] as { files: string[] }).files);
      const flat = groups.flat();
      // 顺序:先 plain 组(_001, _002),再 danmu 组(3),再 livechat 组(3)
      expect(flat.filter((f) => /_\d{3}\.mp4$/.test(f))).toHaveLength(2);
      expect(flat.filter((f) => f.includes("_danmu")).length).toBeGreaterThan(0);
      expect(flat.filter((f) => f.includes("_livechat")).length).toBeGreaterThan(0);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 60000);

    // ── T11/T12 在分段路径上的同口径行为 ────────────────────────────────────────
  describe("segment native-proof holds precede count verification and cleanup", () => {
      const SEG_BC = () => makeBroadcast([{
        workerId: "node-1",
        rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }),
      }]);

    /** Segment fixtures keep cleanup enabled to verify that the hold prevents deletion. */
      function segUploadDeps(overrides: Partial<PipelineDeps> = {}): TestDeps {
        const deps = segmentDeps();
        (deps as { cfg: PipelineCfg }).cfg = {
          ...deps.cfg,
          cleanup: { sourceAfterDone: true },
          ...(overrides.cfg ? { cfg: overrides.cfg } : {}),
        } as PipelineCfg;
        const o = { ...overrides };
        delete o.cfg;
        Object.assign(deps, o);
        return deps;
      }

      it("issue #335: the segment hold retains the session directory despite stage cleanup", async () => {
        const deps = segUploadDeps();
        (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, cleanup: { stageAfterDone: true } };
        // Configure a deletion-capable callback that the native-proof hold must keep unreachable.
        Object.assign(deps, {
          rmStage: async (paths: string[]) => { for (const p of paths) rmSync(p, { force: true, recursive: true }); },
          makeRunLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
        });
        const b = SEG_BC();
        deps.ledger.upsertPending(b.streamKey);
        expect((await runPipeline(b, deps)).state).toBe("needs_manual");
        expect(existsSync(stageSubOf(deps))).toBe(true);
        expectFinalizationHeld(deps);
      deps.ledger.close();
      });
      async function runSeg(deps: TestDeps) {
        const b = SEG_BC();
        deps.ledger.upsertPending(b.streamKey);
        return runPipeline(b, deps);
      }

      it("matching configured counts cannot authorize segment source cleanup | short configured counts leave segment sources held without readback or uploadDone", async () => {
  await (async () => {
        const deps = segUploadDeps({ countParts: async () => 9 });
        const r = await runSeg(deps);
        expect(r.state).toBe("needs_manual");
        // Existing append group names are retained evidence, not count-based cleanup authority.
        expect(deps.ledger.doneParts(STREAM_KEY, "append_danmu").size).toBe(3);
        expect(deps.ledger.doneParts(STREAM_KEY, "plain").size).toBe(3);
        expect(deps.ledger.getNodeState(STREAM_KEY, "clean_verify")?.state).toBeUndefined();
        expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
        expectFinalizationHeld(deps);
      })();
  await (async () => {
        const notify = vi.fn();
        const deps = segUploadDeps({ countParts: async () => 8, notify });
        const r = await runSeg(deps);
        expect(r.state).toBe("needs_manual");
        expect(r.bv).toBe("BV123"); // upload itself succeeded (biliup exit 0); only cleanup is withheld
        expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
        expect(deps.ledger.get(STREAM_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
        expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
        expectFinalizationAlert(deps);
        expectFinalizationHeld(deps);
      })();
}, 10000);

      it("missing countParts cannot authorize segment cleanup or completion | countParts=null(一直读不到)→ 同样保留源并转人工(#327)", async () => {
  await (async () => {
        const deps = segUploadDeps();
        const r = await runSeg(deps);
        expect(r.state).toBe("needs_manual");
        expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
        expectFinalizationHeld(deps);
      })();
  await (async () => {
        const deps = segUploadDeps({ countParts: async () => null });
        const r = await runSeg(deps);
        expect(r.state).toBe("needs_manual");
        expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      })();
}, 10000);

      it("a failing segment stage-cleanup callback remains unreachable behind the hold", async () => {
        const deps = segUploadDeps({
          countParts: async () => 9,
          rmStage: async () => { throw new Error("stage 只读"); },
          cfg: { ...segUploadDeps().cfg, cleanup: { sourceAfterDone: true, stageAfterDone: true } },
        } as Partial<PipelineDeps>);
        const r = await runSeg(deps);
        expect(r.state).toBe("needs_manual");
        expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
        expectFinalizationHeld(deps);
      });
    });

    // ── issue #7:分段模式**派生** per-分P 弹幕 xml(「A 同时存在」附加产物)────────
    describe("per-分P 弹幕 xml 派生(issue #7)", () => {
      const DATE_NAME = "主播名_2026-06-27";
      const SEG_TS = ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"];
      const VST = 1_700_000_000_000;
      /** 会话级 xml:video_start_time=VST;条目相对时间 10/65/70/100s(跨 3 个分P窗口)。 */
      const sessionXml = (): string =>
        `<?xml version="1.0" encoding="utf-8"?>\n<i>\n  <metadata><video_start_time>${VST}</video_start_time></metadata>\n`
        + [
          `<d p="10.000,1,25,16777215,${VST + 10_000},0,9,9,0" user="a">十秒</d>`,
          `<d p="65.000,1,25,16777215,${VST + 65_000},0,8,8,0" user="b">六五</d>`,
          `<d p="70.000,1,25,16777215,${VST + 70_000},0,7,7,0" user="c">七十</d>`,
          `<d p="100.000,1,25,16777215,${VST + 100_000},0,6,6,0" user="d">一百</d>`,
        ].join("\n")
        + "\n</i>\n";
      /** 段时长 60/30/60 → 分P窗口 [0,60) / [60,90) / [90,150)。 */
      const unevenDurations = async (p: string): Promise<number> => (p.includes("s_001") ? 30 : 60);

      it("preserves per-part XML names and rebased timelines while finalization is held | 幂等:目标已存在 → 跳过,不覆盖(重跑不产出/不改成错位文件)", async () => {
  await (async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps();
        const sub = stageSubOf(deps);
        writeFileSync(join(sub, "danmu.xml"), sessionXml());
        (deps as { segmentDuration: (p: string) => Promise<number> }).segmentDuration = unevenDurations;
        deps.ledger.upsertPending(broadcast.streamKey);

        const result = await runPipeline(broadcast, deps);
        expect(result.state).toBe("needs_manual");

        // 派生 xml 与分P mp4 同名 stem(`{base}_NNN.xml` 命名,既有消费点可直接识别)。
        expect(existsSync(join(sub, `${DATE_NAME}_000.mp4`))).toBe(true);
        const p0 = readFileSync(join(sub, `${DATE_NAME}_000.xml`), "utf-8");
        const p1 = readFileSync(join(sub, `${DATE_NAME}_001.xml`), "utf-8");
        const p2 = readFileSync(join(sub, `${DATE_NAME}_002.xml`), "utf-8");
        // P1 窗 [0,60):只有 10s 那条,原样(重定基 -0)。
        expect(p0).toContain(`p="10.000,`);
        expect(p0).toContain("十秒");
        expect(p0).not.toContain("六五");
        // P2 窗 [60,90):65/70 → 重定基 -60 得 5/10;窗口外的 10s/100s 不收。
        expect(p1).toContain(`p="5.000,`);
        expect(p1).toContain(`p="10.000,`);
        expect(p1).toContain("六五");
        expect(p1).toContain("七十");
        expect(p1).not.toContain("十秒");
        expect(p1).not.toContain("一百");
        // P3 窗 [90,150):100s → 重定基 -90 得 10。
        expect(p2).toContain(`p="10.000,`);
        expect(p2).toContain("一百");
        expect(p2).not.toContain("七十");
        // 每份都是结构完整的 biliLive xml(保留 video_start_time、仅一个 </i>)。
        for (const x of [p0, p1, p2]) {
          expect(x).toContain(`<video_start_time>${VST}</video_start_time>`);
          expect((x.match(/<\/i>/g) ?? []).length).toBe(1);
        }
        // 会话级 xml 原样保留(唯一权威源,既有行为未变)。
        expect(readFileSync(join(sub, "danmu.xml"), "utf-8")).toBe(sessionXml());
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
  await (async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps();
        const sub = stageSubOf(deps);
        writeFileSync(join(sub, "danmu.xml"), sessionXml());
        writeFileSync(join(sub, `${DATE_NAME}_000.xml`), "SENTINEL");
        deps.ledger.upsertPending(broadcast.streamKey);

        await runPipeline(broadcast, deps);

        expect(readFileSync(join(sub, `${DATE_NAME}_000.xml`), "utf-8")).toBe("SENTINEL");
        deps.ledger.close();
      })();
}, 10000);

      it("时长探测失败 → 该会话整场不派生(不静默产出错位文件)+ 显式告警", async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps();
        const sub = stageSubOf(deps);
        writeFileSync(join(sub, "danmu.xml"), sessionXml());
        (deps as { segmentDuration: (p: string) => Promise<number> }).segmentDuration =
          async (p) => { if (p.includes("s_001")) throw new Error("ffprobe 失败"); return 60; };
        deps.ledger.upsertPending(broadcast.streamKey);

        await runPipeline(broadcast, deps);

        for (let i = 0; i < 3; i++) {
          expect(existsSync(join(sub, `${DATE_NAME}_00${i}.xml`))).toBe(false);
        }
        expect((deps.notify as Mock).mock.calls.some((c) => (c[0] as { stage?: string }).stage === "分段派生")).toBe(true);
        deps.ledger.close();
      });
    });

    it("stage 模式:逐段产出落盘待人工,不建稿 | stage 模式 + sourceAfterDone:只删节点源,**绝不碰 stage**(回归:分P成品即交付物)", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }) }]);
      const deps = segmentDeps();
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, uploadMode: "stage" };
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 契约只有 upload:两个旧 mock 挂在 fake target 上,「一次都没调」仍然可断言。
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
  await (async () => {
      const tsFiles = ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"];
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles }) }]);
      const deps = segmentDeps();
      // 未开 stageAfterDone → 保留 stage → 节点源 .ts + .xml 一起删(xml 副本在 stage)。
      (deps as { cfg: PipelineCfg }).cfg = {
        ...deps.cfg, uploadMode: "stage",
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true },
      };
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 节点源被清(否则 VPS 上源 .ts 永久残留)。
      expect(deps.transports.get("node-1")!.cleanup).toHaveBeenCalled();
      const cleaned = (deps.transports.get("node-1")!.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
      expect(cleaned).toEqual([...tsFiles, "/remote/danmu.xml"]);
      // **关键**:分P模式下 stage 里的文件就是交付物 → 删源时绝不从 stage 删。
      expect(deps.rmStage).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
}, 10000);

    it("stage 模式 + 无 cleanup:落盘后不动任何文件(不误删) | stage 模式 + cleanup 全开:只删节点源,stage 完全保留(未上传 → 不删 stage)", async () => {
  await (async () => {
      const tsFiles = ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"];
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles }) }]);
      const deps = segmentDeps();
      // stage 模式且 cleanup 全关 → 只落盘待人工,节点源/stage 源都保留。
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, uploadMode: "stage" };
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect(deps.rmStage).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
  await (async () => {
      const tsFiles = ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"];
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles }) }]);
      const deps = segmentDeps();
      // 复刻真实规则(douyin.27471901912):stage 模式 + 三开关全开。
      (deps as { cfg: PipelineCfg }).cfg = {
        ...deps.cfg, uploadMode: "stage",
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
      };
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 节点源全删(.ts;stageAfterDone=true → 节点 .xml 保留,那是弹幕源最后一份)。
      expect(deps.transports.get("node-1")!.cleanup).toHaveBeenCalled();
      const nodeCleaned = (deps.transports.get("node-1")!.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
      expect(nodeCleaned).toEqual(tsFiles);
      // **关键**:未上传 → stage 一律不删(即使 stageAfterDone=true 也不清,因为没上传成功)。
      expect(deps.rmStage).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
}, 10000);

    it("stage 模式落盘必须写 STAGE_READY 作显式标记(空 error 会被队列当异常) | stage 模式 + 全碎片:无任何分P产物 → 绝不删源,且 error 不是 STAGE_READY(真事故)", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts"] }) }]);
      const deps = segmentDeps();
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, uploadMode: "stage" };
      deps.ledger.upsertPending(broadcast.streamKey);
      await runPipeline(broadcast, deps);
      expect(deps.ledger.get(broadcast.streamKey)?.error).toBe(STAGE_READY);
      deps.ledger.close();
    })();
  await (async () => {
      const tsFiles = ["/remote/s_000.ts", "/remote/s_001.ts"];
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles }) }]);
      const deps = segmentDeps();
      (deps as { cfg: PipelineCfg }).cfg = {
        ...deps.cfg, uploadMode: "stage",
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
      };
      // 所有段都 < minSegmentSec(2s) → 全判碎片 → uploadParts=[]
      (deps as { segmentDuration: (p: string) => Promise<number> }).segmentDuration = async () => 0.2;
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 零产物 → 源和 stage 都不许删(否则「源和副本全删、零成品」)。
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect(deps.rmStage).not.toHaveBeenCalled();
      // 零成品是事故,不能被标成「stage 正常收口」而混进中性色收件箱;
      // 更不能退化成空 error(会被判成数据异常且没有原因可显示)。
      const err = deps.ledger.get(broadcast.streamKey)?.error ?? "";
      expect(err).not.toBe(STAGE_READY);
      expect(err.trim()).not.toBe("");
      deps.ledger.close();
    })();
}, 10000);

    it("an existing segment archive does not authorize source or workspace cleanup | historical segment done is held without cleanup or illegal-transition warnings", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts"] }) }]);
      const deps = segmentDeps();
      (deps as { cfg: PipelineCfg }).cfg = {
        ...deps.cfg,
        cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
      };
      deps.ledger.upsertPending(broadcast.streamKey);
      deps.ledger.markDone(broadcast.streamKey, "BVseg");

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();  // 绝不重传 P1

      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();

      const stageCleaned = (deps.rmStage as Mock).mock.calls.flatMap((c) => c[0] as string[]);
      expect(stageCleaned).toEqual([]);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts"] }) }]);
      const deps = segmentDeps();
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, cleanup: { sourceAfterDone: true } };
      deps.ledger.upsertPending(broadcast.streamKey);
      deps.ledger.setBv(broadcast.streamKey, "BVseg");
      deps.ledger.markDone(broadcast.streamKey, "BVseg"); // 已 done,reconciler 补跑收尾
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      expect(deps.ledger.get(broadcast.streamKey)?.state).toBe("needs_manual");
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("[ledger] 拒绝"))).toEqual([]);
      warn.mockRestore();
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("filters undersized fragments before ordered submits and the finalization hold | preserves grouped segment names and inputs before holding finalization", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }) }]);
      const deps = segmentDeps();
      // 段 1 只有 0.2s(碎片),段 0/2 正常;阈值默认 2s → 段 1 应被跳过
      (deps as { segmentDuration: (p: string) => Promise<number> }).segmentDuration =
        async (p: string) => (p.includes("s_001") ? 0.2 : 60);
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 产出 2 段(seg000, seg001 —— 碎片跳过后重编号连续),碎片不进任何上传
      const first = ((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0] as { video?: string };
      expect(first.video).toContain("_000.mp4"); // 规范上传名
      const allFiles = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.flatMap((c) => (c[0] as { files: string[] }).files);
      // 不应出现第 3 个 plain 段(seg002.mp4);danmu/livechat 也只 2 段
      expect(allFiles.filter((f) => /_\d{3}\.mp4$/.test(f)).length).toBe(1); // 只剩 _001 plain
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }) }]);
      const deps = segmentDeps();
      const merges: Array<{ inputs: string[]; out: string }> = [];
      (deps as { mergeSegments: (i: string[], o: string) => Promise<void> }).mergeSegments =
        async (inputs: string[], out: string) => { merges.push({ inputs, out }); writeFileSync(out, "x"); };
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, segmentGroupSec: 3600 }; // 3×60s 全并成 1 组
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      // 合并确实发生了(而不是被 existsSync 跳过)
      expect(merges).toHaveLength(1);
      expect(merges[0].inputs).toHaveLength(3);
      // 组产物名含 _000(hub 约定),不与成员段 seg000.mp4 同名
      expect(merges[0].out).toMatch(/_000\.mp4$/);
      expect(merges[0].out).not.toContain("_seg");
      // 上传的是合并产物,不是单个成员段
      expect(((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0].video).toMatch(/_000\.mp4$/);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("preserves canonical upload names with segment grouping disabled, then holds", async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"] }) }]);
      const deps = segmentDeps(); // 默认 cfg 无 segmentGroupSec → 逐段上传
      deps.ledger.upsertPending(broadcast.streamKey);

      const result = await runPipeline(broadcast, deps);

      expect(result.state).toBe("needs_manual");
      const first = ((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0] as { video?: string };
      expect(first.video).toMatch(/_000\.mp4$/);
      expect(first.video).not.toContain("_seg");
      const allFiles = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.flatMap((c) => (c[0] as { files: string[] }).files);
      expect(allFiles.some((f) => f.includes("_seg"))).toBe(false);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    });

    /**
     * issue #6:中间产物(`.work/<段号>.mp4`)→ 规范上传名(`{dateName}_{NNN}.mp4`)改「同盘硬链接优先」。
     *
     * 改前是真拷贝:同一份数据在 stage 存两遍,上传进行中峰值磁盘翻倍(实测某场 15.5G / 盘 49G)。
     * 两者同在 stage 子目录、同一文件系统 ⇒ 硬链接零额外空间。不可用(跨设备/不支持)时回落复制。
     */
    describe("中间产物 → 规范上传名:同盘硬链接(issue #6)", () => {
      const SEG_TS = ["/remote/s_000.ts", "/remote/s_001.ts", "/remote/s_002.ts"];
      const canonicalOf = (sub: string, i: number): string =>
        join(sub, `主播名_2026-06-27_${String(i).padStart(3, "0")}.mp4`);
      const workOf = (sub: string, i: number): string =>
        join(sub, ".work", `${String(i).padStart(3, "0")}.mp4`);

      it("retains same-inode segment and workspace artifacts behind the finalization hold | retains copied segment bytes and distinct inodes after hardlink fallback", async () => {
  await (async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps(); // 默认 cfg 无 segmentGroupSec → 全是单段组(走 link 分支)
        deps.ledger.upsertPending(broadcast.streamKey);

        const result = await runPipeline(broadcast, deps);

        expect(result.state).toBe("needs_manual");
        const sub = stageSubOf(deps);
        for (let i = 0; i < SEG_TS.length; i++) {
          const canonical = canonicalOf(sub, i);
          const work = workOf(sub, i);
          expect(existsSync(canonical)).toBe(true);
          // 同一 inode = 同一份数据(改前是两个不同 inode 的真副本)。
          expect(statSync(canonical).ino).toBe(statSync(work).ino);
          expect(statSync(canonical).nlink).toBe(2); // .work 与规范名各一个名字
        }
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
  await (async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps();
        deps.ledger.upsertPending(broadcast.streamKey);
        // 只让「硬链接」这一步失败(其余 fs 调用保持真实,否则测试自身读写也会挂)。
        linkFail.on = true;
        try {
          const result = await runPipeline(broadcast, deps);

          expect(result.state).toBe("needs_manual");
          const sub = stageSubOf(deps);
          for (let i = 0; i < SEG_TS.length; i++) {
            const canonical = canonicalOf(sub, i);
            const work = workOf(sub, i);
            expect(existsSync(canonical)).toBe(true);
            expect(statSync(canonical).ino).not.toBe(statSync(work).ino); // 真复制
            expect(readFileSync(canonical, "utf-8")).toBe(readFileSync(work, "utf-8"));
          }
        } finally {
          linkFail.on = false; // 别把打桩泄漏给后面的用例
        }
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
}, 10000);

      it("reuses existing segment products without remux or relink, then holds finalization", async () => {
        const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0, tsFiles: SEG_TS }) }]);
        const deps = segmentDeps();
        const remux = vi.fn(async (_src: string, out: string) => { writeFileSync(out, "x"); });
        (deps as { remuxSegment: (s: string, o: string) => Promise<void> }).remuxSegment = remux;
        deps.ledger.upsertPending(broadcast.streamKey);
        await runPipeline(broadcast, deps);
        const sub = stageSubOf(deps);
        const inosBefore = SEG_TS.map((_, i) => statSync(canonicalOf(sub, i)).ino);
        expect(remux).toHaveBeenCalledTimes(SEG_TS.length);

        // 「中断重跑」:新账本(无 bv)→ 走完整路径,但 stage 里产物都在 → 必须全部跳过。
        const firstLedger = deps.ledger;
        (deps as { ledger: SyncLedger }).ledger = freshLedger();
        firstLedger.close(); // 旧账本句柄别泄漏(它已落过 bv,本轮不再用)
        deps.ledger.upsertPending(broadcast.streamKey);
        const result = await runPipeline(broadcast, deps);

        expect(result.state).toBe("needs_manual");
        expect(remux).toHaveBeenCalledTimes(SEG_TS.length); // 没多 remux 一次(若改成 rename/mv 这里会翻倍)
        for (let i = 0; i < SEG_TS.length; i++) {
          // 规范名与 .work 仍是同一 inode(未被重建成第二份真副本)
          expect(statSync(canonicalOf(sub, i)).ino).toBe(inosBefore[i]);
          expect(statSync(canonicalOf(sub, i)).ino).toBe(statSync(workOf(sub, i)).ino);
        }
        expectFinalizationHeld(deps);
      deps.ledger.close();
      });
    });
  });

  it("makeRunLogger 注入 → job.log 经该 ScopedLogger 写入(不直接 appendFileSync) | a clean private winner preserves pull, burn and submit shaping before the native-proof hold", async () => {
  await (async () => {
    const lines: string[] = [];
    const fakeLogger = { info: (...a: unknown[]) => lines.push(a.join(" ")), warn: () => {}, error: () => {} };
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) },
      { workerId: "node-2", rec: makeRec({ totalGapSec: 200 }) },
    ]);
    const deps = makeDeps({ makeRunLogger: () => fakeLogger });
    deps.ledger.upsertPending(broadcast.streamKey);
    await runPipeline(broadcast, deps);
    expect(lines.some((l) => l.includes("pipeline start"))).toBe(true);
    expect(lines.some((l) => l.includes("选优: winner=node-1"))).toBe(true);
    deps.ledger.close();
  })();
  await (async () => {
    const cleanRec = makeRec({ totalGapSec: 0 });    // winner: totalGapSec=0, coverage=1
    const dirtyRec = makeRec({ totalGapSec: 200 });   // loser: totalGapSec=200

    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: cleanRec },
      { workerId: "node-2", rec: dirtyRec },
    ]);

    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);


    expect(result.state).toBe("needs_manual");
    expect(result.bv).toBe("BV123");

    // transport.pull should be called with the stageSub path
    const winnerTransport = deps.transports.get("node-1")!;
    expect(winnerTransport.pull).toHaveBeenCalledTimes(1);
    const pullCall = (winnerTransport.pull as Mock).mock.calls[0];
    expect(pullCall[0]).toEqual(["/remote/a.ts", "/remote/b.ts", "/remote/danmu.xml"]);
    expect(pullCall[1]).toBe(stageSubOf(deps));

    // sh should be called 3 times: merge + burn danmu + burn livechat
    expect(deps.sh).toHaveBeenCalledTimes(3);
    const shCalls = deps.sh.mock.calls.map((c) => c[0] as string);
    // merge --in uses stageSub
    expect(shCalls[0]).toContain("merge");
    expect(shCalls[0]).toContain(stageSubOf(deps));
    // burn uses files inside stageSub
    expect(shCalls[1]).toContain("burn");
    expect(shCalls[1]).toContain("danmu");
    expect(shCalls[1]).toContain(stageSubOf(deps));
    expect(shCalls[2]).toContain("burn");
    expect(shCalls[2]).toContain("livechat");
    expect(shCalls[2]).toContain(stageSubOf(deps));

    // 穿插上传:uploadPlain 一次(P1)+ 每逻辑组一条 appendGroup(danmu、livechat 各一,串行)
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).toHaveBeenCalledTimes(1);
    expect(((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0].video).toContain(".mp4");
    expect(((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0].public).toBe(false); // auto-private → 仅自己可见
    expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(2);
    const apCalls = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.map((c) => c[0] as { bv: string; files: string[] });
    expect(apCalls[0].bv).toBe("BV123");
    expect(apCalls[0].files[0]).toContain("_danmu");
    expect(apCalls[1].files[0]).toContain("_livechat");

    // The upload succeeds, but the unqualified finalization must report its hold.
    const errorNotifications = (deps.notify.mock.calls as Array<[NotifyEvent]>)
      .filter(([e]) => e.kind === "error");
    expect(errorNotifications).toHaveLength(1);
    expectFinalizationAlert(deps, broadcast.streamKey);


    const uploadDone = (deps.notify.mock.calls as Array<[NotifyEvent]>)
      .map(([e]) => e)
      .find((e) => e.kind === "uploadDone");
    expect(uploadDone).toBeUndefined();


    const job = deps.ledger.get(broadcast.streamKey);
    expect(job?.state).toBe("needs_manual");
    expect(job?.bv).toBe("BV123");

    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  it("job.log: 每场写专属日志(选优/步骤/终态可复盘) | 场景2: 都断(无完整 worker) → 直接中断+通知,**不 pull/不 merge/不删源**, ledger=needs_manual", async () => {
  await (async () => {
    const { readFileSync, rmSync } = await import("node:fs");
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) },
      { workerId: "node-2", rec: makeRec({ totalGapSec: 200 }) },
    ]);
    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);
    await runPipeline(broadcast, deps);
    const log = readFileSync(join(stageSubOf(deps), "job.log"), "utf-8");
    expect(log).toContain("pipeline start");
    expect(log).toContain("选优: winner=node-1");
    expect(log).toContain("pull 完成");
    expect(log).toContain("P1 上传完成: BV123");
    expect(log).toContain(UPLOAD_FINALIZATION_HOLD);
    expect(log).toContain("pipeline end: needs_manual bv=BV123");
    expectFinalizationHeld(deps);
    deps.ledger.close();
  })();
  await (async () => {
    // 两节点各 1 会话但都断流(gap 200 > 30)→ 无完整 worker → 直接中断,保留全部源。
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ totalGapSec: 200 }) },
      { workerId: "node-2", rec: makeRec({ totalGapSec: 200 }) },
    ]);

    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);

    expect(result.state).toBe("needs_manual");
    expect(result.bv).toBeUndefined();

    // 都断流 → 直接中断:不 pull、不 merge/burn、不上传、**不删任何源**(保护数据)。
    expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
    expect(deps.transports.get("node-2")!.pull).not.toHaveBeenCalled();
    expect(deps.sh).toHaveBeenCalledTimes(0);
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).toHaveBeenCalledTimes(0);
    expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
    expect(deps.transports.get("node-2")!.cleanup).not.toHaveBeenCalled();

    // notify error「同步」,带「断流」提示
    const errs = (deps.notify.mock.calls as Array<[NotifyEvent]>).filter(([e]) => e.kind === "error");
    expect(errs).toHaveLength(1);
    const [errEvent] = errs[0];
    if (errEvent.kind === "error") {
      expect(errEvent.stage).toBe("同步");
      expect(errEvent.message).toContain("断流");
    }
    expect(deps.ledger.get(broadcast.streamKey)?.state).toBe("needs_manual");
    deps.ledger.close();
  })();
}, 10000);

  it("preserves the rendered stage stem, submission title and outputStem while held | merges gap-free reconnect sessions in order, then holds unqualified finalization", async () => {
  await (async () => {
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) },
    ]);
    const seed = makeDeps();
    const deps = makeDeps({
      cfg: { ...seed.cfg, uploadMeta: { ...seed.cfg.uploadMeta, titleTemplate: "{name}_{date}_{HHmmss}" } },
    });
    seed.ledger.close();
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    expect(deps.ledger.get(broadcast.streamKey)?.outputStem).toBe("主播名_2026-06-27_080000");
    const uploaded = ((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain as Mock).mock.calls[0][0] as { title?: string; video?: string };
    expect(uploaded.title).toBe("主播名_2026-06-27_080000");
    expect(uploaded.video).toContain("主播名_2026-06-27_080000.mp4");
    const mergeCmd = deps.sh.mock.calls.map((c) => c[0] as string).find((c) => c.includes(" merge "));
    expect(mergeCmd).toContain("--out-base '主播名_2026-06-27_080000'");
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    // Gap-free reconnect sessions remain valid merge inputs, not native cleanup proof.
    const s1 = {
      tsFiles: [
        "/remote/主播名_2026-06-27_08-00-00-PART000.ts",
        "/remote/主播名_2026-06-27_08-00-00-PART001.ts",
      ],
      xmlPath: "/remote/主播名_2026-06-27_08-00-00.xml",
    };
    const s2 = {
      tsFiles: [
        "/remote/主播名_2026-06-27_08-02-00-PART000.ts",
        "/remote/主播名_2026-06-27_08-02-00-PART001.ts",
      ],
      xmlPath: "/remote/主播名_2026-06-27_08-02-00.xml",
    };
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ sessionBase: "主播名_2026-06-27_08-00-00", durationSec: 1800, totalGapSec: 0, ...s1 }) },
      { workerId: "node-1", rec: makeRec({ sessionBase: "主播名_2026-06-27_08-02-00", durationSec: 3000, totalGapSec: 0, ...s2 }) },
    ]);
    const rmStage = vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined);
    const deps = makeDeps({
      rmStage,
      cfg: { ...makeDeps().cfg, cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true } },
    });
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    // 两个会话的全部 ts + 会话级 xml 拉到 stage(共 6 个文件)
    const pullCall = (deps.transports.get("node-1")!.pull as Mock).mock.calls[0];
    expect(pullCall[0]).toEqual([...s1.tsFiles, s1.xmlPath, ...s2.tsFiles, s2.xmlPath]);
    const shCalls = deps.sh.mock.calls.map((c) => c[0] as string);
    expect(shCalls[0]).toContain("merge --in");
    expect(shCalls[0]).toContain("--merge-sessions");
    // sourceAfterDone + stageSourceAfterMerge(未开 stageAfterDone → 保留 stage)。

    expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
    const cleaned = (deps.transports.get("node-1")!.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
    expect(cleaned).toEqual([]);
    // 未开 stageAfterDone → 保留 stage → stage 里的 .xml/.ass 不删
    expect(deps.ledger.getNodeState(broadcast.streamKey, "merge")?.state).toBe("done");
    const stageCleaned = rmStage.mock.calls.flatMap((c) => c[0] as string[]);
    expect(stageCleaned).toHaveLength(0); // 只清 4 个 stage 源 .ts
    expect(stageCleaned.every((p) => /\.ts$/.test(p))).toBe(true);
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  it("preserves split danmu request membership before the native-proof hold | excludes a confirmed missing member before shaping and the finalization hold", async () => {
  await (async () => {
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    const deps = makeDeps({
      // 模拟今天:danmu 超限切 2 段,livechat 不切
      splitForUpload: async (mp4: string) => {
        if (!mp4.includes("_danmu")) return [mp4];
        const files = [mp4.replace(/\.mp4$/, "_part0.mp4"), mp4.replace(/\.mp4$/, "_part1.mp4")];
        files.forEach((file) => writeFileSync(file, "part"));
        return files;
      },
    });
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");

    // danmu append 组含两 part、livechat 组 1 段(两条独立 appendGroup)
    const apCalls = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.map((c) => c[0] as { files: string[] });
    expect(apCalls).toHaveLength(2);
    expect(apCalls[0].files).toHaveLength(2);
    expect(apCalls[0].files[0]).toContain("_danmu_part0");
    expect(apCalls[0].files[1]).toContain("_danmu_part1");
    expect(apCalls[1].files).toEqual([expect.stringContaining("_livechat.mp4")]);

    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // node-1 时长更长(本应胜),但其文件已不存在(exists=false)→ 应被剔除,winner=node-2
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ durationSec: 9999, totalGapSec: 0 }) },
      { workerId: "node-2", rec: makeRec({ durationSec: 3600, totalGapSec: 0 }) },
    ]);
    const deps = makeDeps();
    deps.transports.set("node-1", makeTransport("node-1", false)); // 文件缺失
    deps.transports.set("node-2", makeTransport("node-2", true));
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    // winner 应是 node-2(node-1 被剔除),pull 在 node-2 上调用
    expect(deps.ledger.get(broadcast.streamKey)?.winnerWorker).toBe("node-2");
    expect(deps.transports.get("node-2")!.pull).toHaveBeenCalledTimes(1);
    expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();

    warnSpy.mockRestore();
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  it("retains an unconfirmed member during selection, then holds finalization | 场景5(#1 全缺失): 所有成员文件都没了 → failed", async () => {
  await (async () => {
    // An unconfirmed probe is not a deletion. Dropping node-1 here would silently hand the win to
    // node-2 even though node-1 has the more complete recording.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ durationSec: 9999, totalGapSec: 0 }) },
      { workerId: "node-2", rec: makeRec({ durationSec: 3600, totalGapSec: 0 }) },
    ]);
    const deps = makeDeps();
    const t1 = makeTransport("node-1", true);
    (t1.exists as Mock).mockRejectedValue(new Error("ssh rc=255"));
    (t1.pull as Mock).mockImplementation(async (paths: string[], dir: string) => {
      mkdirSync(dir, { recursive: true });
      for (const p of paths) writeFileSync(join(dir, p.split("/").pop()!), "x");
    });
    deps.transports.set("node-1", t1);
    deps.transports.set("node-2", makeTransport("node-2", true));
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);   // 不抛错
    expect(result.state).toBe("needs_manual");
    expect(deps.ledger.get(broadcast.streamKey)?.winnerWorker).toBe("node-1");
    expect(deps.transports.get("node-1")!.pull).toHaveBeenCalledTimes(1);
    expect(deps.transports.get("node-2")!.pull).not.toHaveBeenCalled();

    warnSpy.mockRestore();
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    const deps = makeDeps();
    deps.transports.set("node-1", makeTransport("node-1", false));
    deps.ledger.upsertPending(broadcast.streamKey);

    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("failed");
    expect(deps.ledger.get(broadcast.streamKey)?.fails).toBe(1);
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();

    warnSpy.mockRestore();
    deps.ledger.close();
  })();
}, 10000);

  it("场景6(步骤开关): burnDanmu=false → 不烧 danmu、danmu 组空不 append,只 livechat", async () => {
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { burnDanmu: false } } });
    deps.ledger.upsertPending(broadcast.streamKey);
    await runPipeline(broadcast, deps);
    const shCalls = deps.sh.mock.calls.map((c) => c[0] as string);
    expect(shCalls.some((c) => c.includes("--style danmu"))).toBe(false);   // 没烧 danmu
    expect(shCalls.some((c) => c.includes("--style livechat"))).toBe(true); // 烧了 livechat
    // danmu 组空 → 不 append;只 livechat 一条 append
    expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1);
    expect(((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls[0][0].files[0]).toContain("_livechat");
    deps.ledger.close();
  });

  describe("并行双轨(拆 pipeline)", () => {
    it("serializes ready burn nodes with one CPU slot before holding finalization | serializes danmu and livechat appends before the native-proof hold", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
      const deps = makeDeps();
      const burnResolvers: Array<() => void> = [];
      deps.sh.mockImplementation(async (cmd: string) => {
        if (cmd.includes(" merge ")) { writePlainArtifacts(deps); return; }
        if (cmd.includes("burn")) {
          await new Promise<void>((resolve) => { burnResolvers.push(resolve); });
          const dateName = "主播名_2026-06-27";
          const style = cmd.includes("--style danmu") ? "danmu" : "livechat";
          writeFileSync(join(stageSubOf(deps), `${dateName}_${style}.mp4`), "x");
        }
      });
      deps.ledger.upsertPending(broadcast.streamKey);
      const runPromise = runPipeline(broadcast, deps);
      // 第一条 burn 已发出;第二条还拿不到 cpu 锁,不得同时发命令。
      await vi.waitFor(() => {
        const calls = deps.sh.mock.calls.map((c) => c[0] as string);
        expect(calls.filter((c) => c.includes("burn"))).toHaveLength(1);
      });
      const calls = deps.sh.mock.calls.map((c) => c[0] as string);
      expect(calls.some((c) => c.includes("--style danmu"))).toBe(true);
      expect(calls.some((c) => c.includes("--style livechat"))).toBe(false);
      burnResolvers.shift()!(); // 放行第一条 → 第二条才能起
      await vi.waitFor(() => {
        const calls = deps.sh.mock.calls.map((c) => c[0] as string);
        expect(calls.some((c) => c.includes("--style livechat"))).toBe(true);
      });
      burnResolvers.shift()!();
      const r = await runPromise;
      expect(r.state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
      const deps = makeDeps();
      let releaseDanmuAppend: () => void = () => {};
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mockImplementation(async (o: { files: string[] }) => {
        if (o.files[0].includes("_danmu")) {
          return new Promise<void>((resolve) => { releaseDanmuAppend = resolve; });
        }
        return undefined;
      });
      deps.ledger.upsertPending(broadcast.streamKey);
      const runPromise = runPipeline(broadcast, deps);
      await vi.waitFor(() => {
        expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1);
        expect(((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls[0][0].files[0]).toContain("_danmu");
      });
      // danmu append 挂起中 → livechat 不得并发发起
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1);
      releaseDanmuAppend();
      const r = await runPromise;
      expect(r.state).toBe("needs_manual");
      const appended = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock).mock.calls.map((c) => c[0].files.join(","));
      expect(appended[0]).toContain("_danmu");
      expect(appended[1]).toContain("_livechat");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("P1 提交结果未知 → 双轨跳过 append,不悬挂,转人工", async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
      const deps = makeDeps();
      (deps.upload as unknown as { uploadPlain: Mock }).uploadPlain.mockRejectedValue(new Error("network down"));
      deps.ledger.upsertPending(broadcast.streamKey);
      const r = await Promise.race([
        runPipeline(broadcast, deps),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("deadlock timeout")), 3000)),
      ]);
      expect(r.state).toBe("needs_manual");
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
      expect(deps.ledger.get(broadcast.streamKey)?.state).toBe("needs_manual");
      expect(deps.ledger.get(broadcast.streamKey)?.fails).toBe(0);
      deps.ledger.close();
    });
  });

  it("CLI 单节点重跑的 stage 收口同样必须带 STAGE_READY(issue #188 一轮 High 的回归测试) | historical done with a failed burn node holds without reburning or cleanup", async () => {
  await (() => {
    // 该调用点在 cli.ts 内不可直接 import,断言它委托的唯一收口入口会写 error。
    const writes: Array<{ streamKey: string; state: string; error: string }> = [];
    closeStageReady(
      { setState: (k, st, patch) => { writes.push({ streamKey: k, state: st, error: patch.error }); } },
      "douyin:R:2026-10-01", "stage",
    );
    expect(writes).toEqual([{ streamKey: "douyin:R:2026-10-01", state: "needs_manual", error: STAGE_READY }]);
    // upload 模式没有这条收口路径 → 明确抛错,不静默写空 error。
    expect(() => closeStageReady({ setState: () => {} }, "douyin:R:2026-10-01", "upload")).toThrow();
  })();
  await (async () => {
    const stageDir = mkdtempSync(join(tmpdir(), "reburn-"));
    const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
    deps.ledger.upsertPending(b.streamKey);
    for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
    deps.ledger.markDone(b.streamKey, "BVdone");
    const sub = join(stageDir, "douyin_test-room_2026-06-27");
    mkdirSync(sub, { recursive: true });
    for (const f of [".mp4", "_danmu.mp4", "_livechat.mp4"]) writeFileSync(join(sub, "主播名_2026-06-27" + f), "x");
    deps.ledger.syncNodeState(b.streamKey, "burn_danmu", "failed", { error: "" });
    (deps.sh as Mock).mockImplementation(async () => { throw new Error(""); });
    const r = await runPipeline(b, deps);
    expect(r.state).toBe("needs_manual");
    expect(deps.sh).not.toHaveBeenCalled();
    expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  it("非 done 场续跑重烧失败 → needs_manual 的 error 必须非空(空串不得落库,issue #188 回归) | 合并模式 stage 收口必须写 STAGE_READY(线上噪音主来源,空 error 会被判红灯)", async () => {
  await (async () => {
    const stageDir = mkdtempSync(join(tmpdir(), "reburn-"));
    const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
    deps.ledger.upsertPending(b.streamKey);
    const sub = join(stageDir, "douyin_test-room_2026-06-27");
    mkdirSync(sub, { recursive: true });
    for (const f of [".mp4", "_danmu.mp4", "_livechat.mp4"]) writeFileSync(join(sub, "主播名_2026-06-27" + f), "x");
    await seedVerifiedMasterArchive(deps, b, "BVing");
    for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
    deps.ledger.syncNodeState(b.streamKey, "burn_danmu", "failed", { error: "" });
    (deps.sh as Mock).mockImplementation(async () => { throw new Error(""); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await runPipeline(b, deps);
    warn.mockRestore();
    expect(deps.sh).toHaveBeenCalled(); // 确认真走到重烧分支,不是被前置分支转人工
    expect(r.state).toBe("needs_manual");
    expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
    expect((deps.ledger.get(b.streamKey)?.error ?? "").trim()).not.toBe("");
    deps.ledger.close();
  })();
  await (async () => {
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    const deps = makeDeps({ cfg: { ...makeDeps().cfg, uploadMode: "stage" } });
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    expect(deps.ledger.get(broadcast.streamKey)?.error).toBe(STAGE_READY);
    deps.ledger.close();
  })();
}, 10000);

  it("所有节点断流未录全 → 转人工且必须带 error(否则会被渲染成「待上传」而非红灯) | 场景8(硬约束): 旧规则带 includeXmlAss 也绝不删 .xml(源 xml 与 plain xml 都保留)", async () => {
  await (async () => {
    // 单节点但缺口超过阈值 → clean=false → 走「全部断流」中断支。
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 4000 }) }]);
    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    const err = deps.ledger.get(broadcast.streamKey)?.error ?? "";
    expect(err).not.toBe("");
    expect(err).not.toBe(STAGE_READY);
    deps.ledger.close();
  })();
  await (async () => {
    const rmStage = vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined);
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    // 模拟生产里遗留的规则文件:仍带 includeXmlAss: true(类型已移除,清理逻辑必须忽略它)
    const legacyCleanup = { stageSourceAfterMerge: true, includeXmlAss: true } as unknown as NonNullable<PipelineCfg["cleanup"]>;
    const deps = makeDeps({
      rmStage,
      cfg: { ...makeDeps().cfg, uploadMode: "stage", cleanup: legacyCleanup },
    });
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    const stageSub = stageSubOf(deps);
    const PLAIN_XML = join(stageSub, "主播名_2026-06-27.xml");
    const SOURCE_XML = join(stageSub, "danmu.xml"); // basename of /remote/danmu.xml
    // 只删拉来的源 .ts;源 xml / plain xml 产物都不许碰
    const deleted = rmStage.mock.calls.flatMap((c) => c[0]);
    expect(deleted.every((p) => /\.ts$/i.test(p))).toBe(true);
    expect(deleted).not.toContain(SOURCE_XML);
    expect(deleted).not.toContain(PLAIN_XML);
    deps.ledger.close();
  })();
}, 10000);

  it("stageAfterDone cannot delete upload products, XML or ASS before qualification | sourceAfterDone cannot invoke member cleanup before qualification", async () => {
  await (async () => {
    const rmStage = vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined);
    const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    const cleanup = { stageAfterDone: true } as NonNullable<PipelineCfg["cleanup"]>;
    const deps = makeDeps({
      rmStage,
      cfg: { ...makeDeps().cfg, uploadMode: "upload", cleanup },
    });
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");
    const stageSub = stageSubOf(deps);
    const deleted = rmStage.mock.calls.flatMap((c) => c[0]);
    expect(deleted).toEqual([]);      // 合成 mp4 照删

    expect(deleted.some((p) => /\.(xml|ass)$/i.test(p))).toBe(false);
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) },
      { workerId: "node-2", rec: makeRec({ totalGapSec: 0 }) },
    ]);
    const deps = makeDeps({ cfg: { ...makeDeps().cfg, cleanup: { sourceAfterDone: true } } });
    deps.ledger.upsertPending(broadcast.streamKey);
    const result = await runPipeline(broadcast, deps);
    expect(result.state).toBe("needs_manual");

    expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
    expect(deps.transports.get("node-2")!.cleanup).not.toHaveBeenCalled();
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  describe("step detail", () => {
    it("retains merge detail without fabricating cleanup steps while upload finalization is held", async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, uploadMode: "upload", cleanup: { sourceAfterDone: true } } });
      const b = makeBroadcast([
        { workerId: "node-1", rec: makeRec({ tsFiles: ["/r/a.ts", "/r/b.ts", "/r/c.ts", "/r/d.ts"] }) },
      ]);
      deps.ledger.upsertPending(b.streamKey);
      await runPipeline(b, deps);
      const steps = deps.ledger.getSteps(b.streamKey);
      const merge = steps.find((s) => s.step === "merge" && s.phase === "done");
      expect(merge?.detail).toContain("4 段");
      const cleanSrc = steps.find((s) => s.step === "clean_source" && s.phase === "done");
      expect(cleanSrc).toBeUndefined();
      expectFinalizationHeld(deps);
      deps.ledger.close();
    });
  });

  describe("上传重试(主路径)", () => {
    it("merged case preserves explicit-rejection retry budgets, then holds finalization (table cases) | P1 上传成功后立即 setBv 落库(append 之前 job.bv 已存在)", async () => {
  await (async () => {
      for (const [__caseIndex, __caseRow] of (["create", "append"] as const).entries()) {
        try {
          const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
          await ((async (step) => {
      const deps = makeDeps({ pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) });
      const target = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      (step === "create" ? target.uploadPlain : target.appendGroup)
        .mockRejectedValueOnce(new Error("code: 601 upload rate limit"));
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("failed");
      const plan = masterUploadFailurePlan(deps.ledger, b.streamKey)!;
      expect(plan.class).toBe(step === "create" ? "safe-retry" : "resume-append");
      deps.ledger.setFailurePlan(b.streamKey, { failureClass: plan.class, nextAttemptAt: 0 });
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(target.uploadPlain).toHaveBeenCalledTimes(step === "create" ? 2 : 1);
      expect(target.appendGroup).toHaveBeenCalledTimes(step === "create" ? 2 : 3);
      expect(deps.ledger.doneParts(b.streamKey, "plain")).toEqual(new Set([0]));
      expectFinalizationHeld(deps);
      deps.ledger.close();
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
      const deps = makeDeps();
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mockImplementation(async () => {
        expect(deps.ledger.get(STREAM_KEY)?.bv).toBe("BV123"); // append 时 bv 已落库
      });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      await runPipeline(b, deps);
      expect(deps.ledger.get(STREAM_KEY)?.bv).toBe("BV123");
      deps.ledger.close();
    })();
}, 60000);

    it("appendGroup 超时结果未知 → 只调用一次并保留提交意图(不重传 P1) | appendGroup 多文件组结果未知 → 不整体重试(无 per-part checkpoint,重试会重复分P)", async () => {
  await (async () => {
      const deps = makeDeps({ sleep: async () => {} }); // 注入 noop sleep,免真等退避
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup
        .mockRejectedValueOnce(new Error("Connection timed out"))
        .mockResolvedValue(undefined);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const r = await runPipeline(b, deps);
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).toHaveBeenCalledTimes(1);                    // 绝不重传 P1
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1);
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.get(STREAM_KEY)?.uploadJournal).toContain('"state":"intent"');
      deps.ledger.close();
    })();
  await (async () => {
      // 模拟 >16GB 切分:danmu / livechat 各 2 段
      const deps = makeDeps({ sleep: async () => {}, splitForUpload: async (mp4: string) => {
        writeFileSync(mp4 + ".part2", "part");
        return [mp4, mp4 + ".part2"];
      } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mockRejectedValue(new Error("Connection timed out"));

      const r = await runPipeline(b, deps);

      expect(r.state).toBe("needs_manual");
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1); // 撤修复:3 次
      deps.ledger.close();
    })();
}, 10000);

    it("skips completed append checkpoints without granting finalization authority", async () => {
      const deps = makeDeps();
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      writePlainArtifacts(deps);
      writeFileSync(join(stageSubOf(deps), "主播名_2026-06-27_danmu.mp4"), "x");
      writeFileSync(join(stageSubOf(deps), "主播名_2026-06-27_livechat.mp4"), "x");
      await seedVerifiedMasterArchive(deps, b, "BV123", ["append_danmu"]);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      const appended = (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mock.calls.map((c) => c[0].files.join(",")).join("|");
      expect(appended).not.toContain("_danmu.mp4"); // 已 done → 跳过
      expect(appended).toContain("_livechat.mp4");  // 只补 livechat
      expectFinalizationHeld(deps);
      deps.ledger.close();
    });
  });

  describe("续跑分支(已建稿)", () => {
    it("resumes missing append groups without recreating or reburning, then holds finalization | 续跑:append 抛结果不确定 → 只调用一次，不自动重试(防重复分P)", async () => {
  await (async () => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-stage-"));
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      // 预置:已建稿 + danmu 已 append 完
      deps.ledger.upsertPending(b.streamKey);
      // 预置 stage 产物(dateName 由 deriveProducts 从目录反推)
      const dateName = "主播名_2026-06-27";
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, dateName + suf), "x");
      await seedVerifiedMasterArchive(deps, b, BV_EXISTING, ["append_danmu"]);
      for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);

      const r = await runPipeline(b, deps);

      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();  // 绝不重传 P1(防重核心)
      expect(deps.sh).not.toHaveBeenCalled();           // 不 merge/burn
      const appended = (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mock.calls.map((c) => c[0].files.join(",")).join("|");
      expect(appended).not.toContain("_danmu.mp4");     // danmu 已 done,跳过
      expect(appended).toContain("_livechat.mp4");      // 只补 livechat
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup.mock.calls.every((c) => c[0].bv === BV_EXISTING)).toBe(true);
      expect(r).toEqual({ state: "needs_manual", bv: BV_EXISTING });
      expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-ambiguous-"));
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, "主播名_2026-06-27" + suf), "x");
      await seedVerifiedMasterArchive(deps, b, "BV" + "existing", ["append_danmu"]);
      for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mockRejectedValue(new Error(APPEND_AMBIGUOUS_MARKER + " append 结果无法确认"));

      await expect(runPipeline(b, deps)).rejects.toThrow(APPEND_AMBIGUOUS_MARKER);

      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1); // 撤修复:单文件组固定 5 次
      expect(deps.ledger.get(b.streamKey)?.bv).toBe("BV" + "existing");
      deps.ledger.close();
    })();
}, 10000);

    it("续跑:601 单次拒绝退出上传槽,保留证据交给持久调度(不原地重试)", async () => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-601-"));
      // 601 会让 pool 记冷却；测试把冷却压到 0，只验证「限流仍会重试」而非真等 30 分钟。
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, stageDir },
        pool: new ResourcePool({ minBurnFreeMemMB: 0, maxCpuParallel: 1, maxNetParallel: 1, uploadRateLimit: 0, uploadCooldownMs: 0 }),
      });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, "主播名_2026-06-27" + suf), "x");
      await seedVerifiedMasterArchive(deps, b, "BV" + "existing", ["append_danmu"]);
      for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
      (deps.upload as unknown as { appendGroup: Mock }).appendGroup.mockRejectedValueOnce(new Error("code: 601 您上传视频过快")).mockResolvedValue(undefined);

      await expect(runPipeline(b, deps)).rejects.toThrow("601");
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalledTimes(1);
      expect(deps.ledger.get(STREAM_KEY)?.uploadJournal).toContain('"state":"not-submitted"');
      deps.ledger.close();
    });

    describe("#70 resume × member killed mid-create (no BV of its own)", () => {
      // Concatenated so the fake id does not look like a real BV literal to the privacy guard.
      const EXISTING_BV = "BV" + "existing";
      async function resumeWith(killed: Partial<NodeRecording> | null) {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const stageDir = mkdtempSync(join(tmpdir(), "resume-mixed-"));
        const deps = makeDeps({
          cfg: { ...makeDeps().cfg, stageDir, cleanup: { sourceAfterDone: true, stageSourceAfterMerge: true } },
        });
        const members = [{ workerId: "node-1", rec: makeRec({ rolling: { bv: "BVrolled", confirmed: [0] } }) }];
        if (killed) members.push({ workerId: "node-2", rec: makeRec({ sessionBase: "killed_session", tsFiles: ["/remote/k.ts"], ...killed }) });
        const b = makeBroadcast(members);
        deps.ledger.upsertPending(b.streamKey);
        for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
        const sub = join(stageDir, "douyin_test-room_2026-06-27");
        mkdirSync(sub, { recursive: true });
        for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, "主播名_2026-06-27" + suf), "x");
        await seedVerifiedMasterArchive(deps, b, EXISTING_BV);
        const r = await runPipeline(b, deps);
        return { r, deps, b };
      }

      it("ledger has BV + member with case and no BV → needs_manual, no append, no cleanup (table cases) | an existing BV with clean members permits shaped appends but not final completion", async () => {
  await (async () => {
        for (const [__caseIndex, __caseRow] of ([
        ["create intent", { rolling: { uploading: { index: 0, kind: "create" as const } } }],
        ["ambiguous segment", { rolling: { ambiguous: ["seg0"] } }],
      ]).entries()) {
          try {
            const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
            await ((async (_n, killed) => {
        const { r, deps, b } = await resumeWith(killed as Partial<NodeRecording>);
        expect(r).toEqual({ state: "needs_manual", bv: EXISTING_BV });
        expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
        expect(deps.ledger.get(b.streamKey)?.error).toContain("无稿件号");
        expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error", message: expect.stringContaining("无稿件号") }));
        expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
        expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
        expect(deps.sh).not.toHaveBeenCalled();
        expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
        expect(deps.transports.get("node-2")!.cleanup).not.toHaveBeenCalled();
        deps.ledger.close();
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
        const { r, deps, b } = await resumeWith({ rolling: { confirmed: [] } });
        expect(r).toEqual({ state: "needs_manual", bv: EXISTING_BV });
        expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
        expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
        expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).toHaveBeenCalled();
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
}, 60000);
    });

    it("resumed archive facts cannot authorize node source cleanup | 续跑:有 bv 但 stage 产物缺失 → needs_manual + 通知,绝不重传", async () => {
  await (async () => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-clean-"));
      const tsFiles = ["/remote/a.ts", "/remote/b.ts"];
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, stageDir, cleanup: { sourceAfterDone: true, stageSourceAfterMerge: true } },
      });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ tsFiles }) }]);
      deps.ledger.upsertPending(b.streamKey);
      deps.ledger.setState(b.streamKey, "syncing");
      deps.ledger.setState(b.streamKey, "merging");
      deps.ledger.setState(b.streamKey, "uploading");
      const dateName = "主播名_2026-06-27";
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, dateName + suf), "x");
      await seedVerifiedMasterArchive(deps, b, BV_EXISTING);

      const r = await runPipeline(b, deps);

      expect(r).toEqual({ state: "needs_manual", bv: BV_EXISTING });

      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      const cleaned = (deps.transports.get("node-1")!.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);

      expect(cleaned).toEqual([]);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const stageDir = mkdtempSync(join(tmpdir(), "resume-missing-"));
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      deps.ledger.setBv(b.streamKey, BV_EXISTING);
      // 不创建任何 stage 产物文件

      const r = await runPipeline(b, deps);

      // 契约只有 upload;两个旧 mock 挂在 fake target 上,「一次都没调」仍可断言。
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
      expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
      deps.ledger.close();
    })();
}, 10000);

    it("recovers canonical products from retained upload aliases before appending and holding | Critical: P1 成功后 burn 失败 → bv 已落库,pipeline 收口 failed,重试走续跑绝不重传 P1", async () => {
  await (async () => {
      const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-alias-"));
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
      const dateName = "主播名_2026-06-27";
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4", ".xml"]) writeFileSync(join(sub, dateName + suf), `x${suf}`);
      // 模拟「手删规范名」:数据只由 .upload 别名(硬链接 + 清单)持有
      const { prepareUploadAlias } = await import("./session-plan.js");
      for (const [suf, alias] of [["_danmu.mp4", "P2_danmu"], ["_livechat.mp4", "P3_livechat"]] as const) {
        const canonical = join(sub, dateName + suf);
        prepareUploadAlias(sub, "danmu", canonical, alias);
        rmSync(canonical);
      }
      await seedVerifiedMasterArchive(deps, b, BV_EXISTING);
      deps.ledger.logStep(b.streamKey, "append_danmu", "start"); // Both append groups are still pending.

      const r = await runPipeline(b, deps);

      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled(); // 绝不重传 P1
      const appended = ((deps.upload as unknown as { appendGroup: Mock }).appendGroup as Mock)
        .mock.calls.map((c) => (c[0] as { files: string[] }).files.join(",")).join("|");
      expect(appended).toContain("_danmu.mp4");    // 恢复后照常补 P2
      expect(appended).toContain("_livechat.mp4"); // 恢复后照常补 P3
      expect(r).toEqual({ state: "needs_manual", bv: BV_EXISTING });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      // merge 成功、burn 抛错(模拟 P1 已建稿后烧录失败)
      deps.sh.mockImplementation(async (cmd: string) => {
        if (cmd.includes(" merge ")) { writePlainArtifacts(deps); return; }
        if (cmd.includes("burn")) throw new Error("ffmpeg boom");
      });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const r = await runPipeline(b, deps);
      expect(r.state).toBe("failed");
      expect(deps.ledger.get(b.streamKey)?.fails).toBe(1);
      expect(deps.ledger.get(b.streamKey)?.bv).toBe("BV123"); // P1 成功即落库(即使随后 burn 失败)
      // 模拟 reconciler 重试:同 ledger 再跑 → 有 bv → 续跑分支,绝不重传 P1
      (deps.upload as unknown as { uploadPlain: Mock }).uploadPlain.mockClear();
      const r2 = await runPipeline(b, deps);
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled(); // 防重复稿:绝不再传 P1
      expect(r2.state).toBe("needs_manual");            // stage 无真产物 → 安全阀
      deps.ledger.close();
    })();
}, 10000);

    it("resumes an unsplit submitted P1 after single-file rejection, then holds finalization | refuses resume when a private archive plan changes to public", async () => {
  await (async () => {
      const stageDir = mkdtempSync(join(tmpdir(), "resume-large-p1-"));
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, stageDir, steps: { burnDanmu: true, burnLivechat: false } },
        pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
        splitForUpload: async (file: string) => {
          if (file.endsWith("_danmu.mp4")) return [file];
          const parts = [file + ".part1", file + ".part2"];
          for (const part of parts) writeFileSync(part, "split part");
          return parts;
        },
      });
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(broadcast.streamKey);
      const upload = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      upload.appendGroup.mockRejectedValueOnce(new Error("code: 601 upload rate limit"));

      const first = await runPipeline(broadcast, deps);
      expect(first.state).toBe("failed");
      expect(deps.ledger.get(broadcast.streamKey)?.bv).toBe("BV123");

      const resumed = await runPipeline(broadcast, deps);

      expect(resumed).toEqual({ state: "needs_manual", bv: "BV123" });
      expect(upload.uploadPlain).toHaveBeenCalledTimes(1);
      expect(upload.appendGroup).toHaveBeenCalledTimes(2);
      expect(deps.ledger.get(broadcast.streamKey)?.state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const stageDir = mkdtempSync(join(tmpdir(), "resume-private-archive-"));
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, stageDir, steps: { burnDanmu: true, burnLivechat: false }, uploadPrivate: true },
        pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
      });
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(broadcast.streamKey);
      const upload = deps.upload as unknown as { uploadPlain: Mock; appendGroup: Mock };
      upload.appendGroup.mockRejectedValueOnce(new Error("code: 601 upload rate limit"));

      const first = await runPipeline(broadcast, deps);

      expect(first.state).toBe("failed");
      expect(upload.uploadPlain.mock.calls[0]?.[0]?.public).toBe(false);
      expect(upload.appendGroup).toHaveBeenCalledTimes(1);

      const publicConfig = { ...deps, cfg: { ...deps.cfg, uploadPrivate: false,
        steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } };
      const node = publicConfig.transports.get("node-1")!;
      const nodePipeline = vi.fn().mockResolvedValue({ ok: true, bv: "BVnode" });
      node.nodeCapabilities = vi.fn().mockResolvedValue({ biliup: true, cookies: true, diskFreeGB: 50 });
      node.nodePipeline = nodePipeline;
      await expect(runPipeline(broadcast, publicConfig)).rejects.toThrow("plan changed after submission");

      expect(upload.uploadPlain).toHaveBeenCalledTimes(1);
      expect(upload.appendGroup).toHaveBeenCalledTimes(1);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(deps.ledger.get(broadcast.streamKey)?.bv).toBe("BV123");
      deps.ledger.close();
    })();
}, 10000);

    it("续跑遇多段组(>1 段)→ needs_manual,不 append(防重复分 P)", async () => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-multipart-"));
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, stageDir },
        splitForUpload: async (mp4: string) => [mp4, mp4 + ".part2"], // 模拟 >16GB 切 2 段
      });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      deps.ledger.setBv(b.streamKey, BV_EXISTING);
      const dateName = "主播名_2026-06-27";
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const suf of [".mp4", "_danmu.mp4", "_livechat.mp4"]) writeFileSync(join(sub, dateName + suf), "x");

      const r = await runPipeline(b, deps);

      expect(r.state).toBe("needs_manual");
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled(); // 绝不盲目重传多段组
      expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
      deps.ledger.close();
    });
  });

  // Historical done, missing products and prior cleanup failures retain facts without cleanup authority.
  describe("historical done resume cannot authorize append or cleanup", () => {
    async function doneResume(over: Partial<PipelineDeps>, files: string[], cleanup: PipelineCfg["cleanup"] = { stageAfterDone: true }) {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const stageDir = mkdtempSync(join(tmpdir(), "resume-done-"));
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, stageDir, cleanup }, ...over });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      for (const st of ["syncing", "merging", "uploading"] as const) deps.ledger.setState(b.streamKey, st);
      deps.ledger.markDone(b.streamKey, "BVdone");
      deps.ledger.syncNodeState(b.streamKey, "clean_stage", "failed", { error: "旧失败" });
      const sub = join(stageDir, "douyin_test-room_2026-06-27");
      mkdirSync(sub, { recursive: true });
      for (const f of files) writeFileSync(join(sub, "主播名_2026-06-27" + f), "x");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const r = await runPipeline(b, deps);
      const rejected = warn.mock.calls.filter((c) => String(c[0]).includes("[ledger]"));
      warn.mockRestore();
      return { r, deps, b, rejected };
    }
    const noRedo = (deps: PipelineDeps, b: Broadcast): void => {
      expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
      expect(deps.ledger.get(b.streamKey)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(deps.ledger.get(b.streamKey)?.bv).toBe("BVdone");
      // 契约只有 upload;两个旧 mock 挂在 fake target 上,「一次都没调」仍可断言。
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
      expect((deps.notify as Mock).mock.calls.filter((c) => /删稿重来|产物缺失|多段组/.test(String((c[0] as { message?: string }).message)))).toEqual([]);
    };

    it("historical done with missing products holds and retains the prior stage-cleanup failure | historical done keeps failed-cleanup evidence without invoking the configured cleanup trap", async () => {
  await (async () => {
      const { r, deps, b, rejected } = await doneResume({}, [".mp4"]);
      expect(r.state).toBe("needs_manual");
      noRedo(deps, b);
      expect(rejected).toEqual([]);
      expect(deps.ledger.getNodeState(b.streamKey, "clean_stage")).toMatchObject({ state: "failed", error: "旧失败" });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const { r, deps, b } = await doneResume({ rmStage: async () => { throw new Error("busy"); } }, [".mp4"]);
      expect(r.state).toBe("needs_manual");
      noRedo(deps, b);
      expect(deps.ledger.getNodeState(b.streamKey, "clean_stage")?.state).toBe("failed");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("historical done with multiple product parts holds without another append", async () => {
      const { r, deps, b, rejected } = await doneResume(
        { splitForUpload: async (mp4: string) => [mp4, mp4 + ".part2"] },
        [".mp4", "_danmu.mp4", "_livechat.mp4"],
      );
      expect(r.state).toBe("needs_manual");
      noRedo(deps, b);
      expect(rejected).toEqual([]);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    });
  });

  // ── 节点侧上传(experimental,见 plans/027)──────────────────────────────────
  describe("nodeSideUpload", () => {
    /** 给 transport 挂上节点侧能力(默认:支持 + biliup + cookie)。 */
    function withNodePipeline(t: Transport, over: Partial<{
      caps: { biliup: boolean; cookies: boolean; diskFreeGB: number };
      result: { ok: boolean; bv?: string; products?: string[]; error?: string };
      throwOnCall: boolean;
    }> = {}): { nodePipeline: Mock; nodeCapabilities: Mock } {
      const caps = over.caps ?? { biliup: true, cookies: true, diskFreeGB: 50 };
      const result = over.result ?? { ok: true, bv: "BVnode" };
      const nodeCapabilities = vi.fn().mockResolvedValue(caps);
      const nodePipeline = vi.fn().mockImplementation(async () => {
        if (over.throwOnCall) throw new Error("ssh 超时");
        return result;
      });
      (t as Transport).nodeCapabilities = nodeCapabilities;
      (t as Transport).nodePipeline = nodePipeline;
      return { nodePipeline, nodeCapabilities };
    }

    it("stage 模式 + flag on → 必须回落 pull 回 master(产物需落 master,节点侧无收益) | shouldUseNodeSideUpload:纯判定(全局开关/stage/烧录/未开启)", async () => {
  await (async () => {
      // stage 模式的产物必须出现在 master 的 stage 目录;省回传会让该模式失去意义。
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, uploadMode: "stage", steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled(); // 绝不走节点侧
      expect(t.pull).toHaveBeenCalled();           // 现状:pull 回 master
      deps.ledger.close();
    })();
  await (async () => {
      const { shouldUseNodeSideUpload } = await import("./node-side-upload.js");
      const burnOff = { burnDanmu: false, burnLivechat: false };
      const burnOn = { burnDanmu: true, burnLivechat: false };
      // 未开启
      expect(shouldUseNodeSideUpload({ uploadMode: "upload", steps: {} }, burnOff).ok).toBe(false);
      // stage 模式
      const stageR = shouldUseNodeSideUpload({ uploadMode: "stage", steps: { nodeSideUpload: true } }, burnOff);
      expect(stageR.ok).toBe(false);
      // 需烧录
      expect(shouldUseNodeSideUpload({ uploadMode: "upload", steps: { nodeSideUpload: true } }, burnOn).ok).toBe(false);
      // 全部满足
      expect(shouldUseNodeSideUpload({ uploadMode: "upload", steps: { nodeSideUpload: true } }, burnOff).ok).toBe(true);
      // 全局开关关闭(issue #471):其它条件全满足也不走节点侧
      const disabled = shouldUseNodeSideUpload({ uploadMode: "upload", steps: { nodeSideUpload: true } }, burnOff, false);
      expect(disabled.ok).toBe(false);
      if (!disabled.ok) expect(disabled.reason).toContain("NODE_SIDE_UPLOAD_ENABLED");
    })();
}, 10000);

    it("diskWatermarkGate:纯判定(低于拦 / 等于高于放行 / 阈值缺失或<=0 关闭) | flag off(默认)→ 行为与现状一致:走 pull 回 master,不调 nodePipeline", async () => {
  await (async () => {
      const { diskWatermarkGate } = await import("./node-side-upload.js");
      // 低于阈值 → 拦下 + 原因字符串(调用方据此写日志,绝不静默)
      const blocked = diskWatermarkGate(3.2, 10);
      expect(blocked.ok).toBe(false);
      expect(blocked.ok === false && blocked.reason).toContain("3.2GB");
      expect(blocked.ok === false && blocked.reason).toContain("10GB");
      // 等于 / 高于 → 放行(边界取「低于」,与 reconciler 的 `freeGB < diskMinGB` 同口径)
      expect(diskWatermarkGate(10, 10).ok).toBe(true);
      expect(diskWatermarkGate(50, 10).ok).toBe(true);
      // 阈值未配置 / <=0 / NaN → 关闭闸门(向后兼容,与 reconciler 看门狗同语义)
      expect(diskWatermarkGate(0.1, undefined).ok).toBe(true);
      expect(diskWatermarkGate(0.1, 0).ok).toBe(true);
      expect(diskWatermarkGate(0.1, -1).ok).toBe(true);
      // 非数字(NaN/字符串)→ 回落默认 10GB(issue #38:不得静默绕过)
      expect(diskWatermarkGate(0.1, Number.NaN).ok).toBe(false);
      expect(diskWatermarkGate(0.1, "abc" as unknown as number).ok).toBe(false);
      expect(diskWatermarkGate(50, "abc" as unknown as number).ok).toBe(true);
      // 读数完全拿不到(旧/自定义 transport 不给该字段)→ 不因磁盘拦,靠 reconciler 看门狗兜底
      expect(diskWatermarkGate(undefined, 10).ok).toBe(true);
      expect(diskWatermarkGate(Number.NaN, 10).ok).toBe(true);
      // 读数为 0(真·盘满,线上实测形态)→ 拦下
      expect(diskWatermarkGate(0, 10).ok).toBe(false);
    })();
  await (async () => {
      const deps = makeDeps();
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).toHaveBeenCalled(); // 现状:仍 pull 回 master
      deps.ledger.close();
    })();
}, 10000);

    it("enabled node-side mode holds before dispatch, pull or a new BV checkpoint", async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 真实路径由 reconciler 先建行(直接调 runPipeline 需自建)
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).not.toHaveBeenCalled();           // **关键:没有录像回传**
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expect(deps.ledger.get(b.streamKey)?.bv).toBeNull();
      expectFinalizationHeld(deps);
      deps.ledger.close();
    });

    // Historical node completion cannot authorize another dispatch or cleanup.
  describe("historical node completion retains evidence on reentry", () => {
      const nodeSideCfg = (): Partial<PipelineCfg> => ({
        ...makeDeps().cfg,
        steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false },
        cleanup: { sourceAfterDone: true },
      });
      const doneJob = (deps: TestDeps, key: string): void => {
        deps.ledger.upsertPending(key);
        deps.ledger.setBv(key, "BVdone");
        deps.ledger.markDone(key, "BVdone");
      };

      it("historical node done reports one finalization alert without selection, pull, dispatch or cleanup | historical node finalization retains its last source XML without cleanup", async () => {
  await (async () => {
        const deps = makeDeps({ cfg: nodeSideCfg() as PipelineCfg });
        const t = deps.transports.get("node-1")!;
        const { nodePipeline } = withNodePipeline(t);
        const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
        doneJob(deps, b.streamKey);

        const r = await runPipeline(b, deps);

        expect(r).toEqual({ state: "needs_manual", bv: "BVdone" });
        expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
        expect(nodePipeline).not.toHaveBeenCalled();
        expect(t.pull).not.toHaveBeenCalled();
        expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
        expectFinalizationAlert(deps, b.streamKey);
        expect(t.cleanup).not.toHaveBeenCalled();
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
  await (async () => {
        const deps = makeDeps({ cfg: nodeSideCfg() as PipelineCfg });
        const t = deps.transports.get("node-1")!;
        withNodePipeline(t);
        const rec = makeRec();
        const b = makeBroadcast([{ workerId: "node-1", rec }]);
        doneJob(deps, b.streamKey);

        await runPipeline(b, deps);

        const removed = (t.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
        expect(removed).toEqual([]);
        expect(removed.some((p) => /\.(xml|ass)$/i.test(p))).toBe(false);
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
}, 10000);

      it("historical segment node finalization holds without resubmission and retains XML | changed node-side settings cannot authorize cleanup of historical node sources", async () => {
  await (async () => {
        const deps = makeDeps({ cfg: { ...nodeSideCfg(), steps: { nodeSideUpload: true, mergeSegments: false, burnDanmu: false, burnLivechat: false } } as PipelineCfg });
        const t = deps.transports.get("node-1")!;
        const { nodePipeline } = withNodePipeline(t);
        const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
        doneJob(deps, b.streamKey);

        const r = await runPipeline(b, deps);

        expect(r).toEqual({ state: "needs_manual", bv: "BVdone" });
        expect(nodePipeline).not.toHaveBeenCalled();
        expect(t.pull).not.toHaveBeenCalled();
        expectFinalizationAlert(deps, b.streamKey);
        const removed = (t.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
        expect(removed).toEqual([]);
        expect(removed.some((p) => /\.(xml|ass)$/i.test(p))).toBe(false);
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
  await (async () => {
        // Preserve the last source XML even after node-side configuration changes.
        const deps = makeDeps({ cfg: { ...nodeSideCfg(), steps: { nodeSideUpload: false, burnDanmu: true, burnLivechat: false }, cleanup: { sourceAfterDone: true, stageAfterDone: false } } as PipelineCfg });
        const t = deps.transports.get("node-1")!;
        const { nodePipeline } = withNodePipeline(t);
        const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
        doneJob(deps, b.streamKey);
        deps.ledger.syncNodeState(b.streamKey, "node_upload", "done"); // 首轮确实由节点侧上传

        const r = await runPipeline(b, deps);

        expect(r).toEqual({ state: "needs_manual", bv: "BVdone" });
        expect(nodePipeline).not.toHaveBeenCalled();
        expect(t.pull).not.toHaveBeenCalled();
        const removed = (t.cleanup as Mock).mock.calls.flatMap((c) => c[0] as string[]);
        expect(removed).toEqual([]);
        expect(removed.some((p) => /\.(xml|ass)$/i.test(p))).toBe(false);
        expectFinalizationHeld(deps);
      deps.ledger.close();
      })();
}, 10000);

      it("repeated historical node reentry with case journal preserves exact evidence without remote execution (table cases) | 未 done 但已有 bv(非补跑)→ 护栏照旧转人工并通知(不放宽重复投稿保护)", async () => {
  await (async () => {
        for (const [__caseIndex, __caseRow] of (["absent", "malformed"] as const).entries()) {
          try {
            const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
            await ((async (journalState) => {
        const deps = makeDeps({
          cfg: nodeSideCfg() as PipelineCfg,
          rmStage: vi.fn<(paths: string[]) => Promise<void>>().mockResolvedValue(undefined),
        });
        const t = deps.transports.get("node-1")!;
        const { nodePipeline } = withNodePipeline(t);
        const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
        doneJob(deps, b.streamKey);
        if (journalState === "malformed") deps.ledger.saveUploadJournal(b.streamKey, null, "{malformed-journal");
        const nodes = deps.ledger.getNodeStates(b.streamKey);
        expect(await runPipeline(b, deps)).toEqual({ state: "needs_manual", bv: "BVdone" });
        expectFinalizationAlert(deps, b.streamKey);
        expect(deps.ledger.ackManual(b.streamKey, "Retain historical node evidence")).toBe(true);
        const heldRow = deps.ledger.get(b.streamKey)!;
        expect(heldRow).toMatchObject({
          error: UPLOAD_FINALIZATION_HOLD, ackedAt: expect.any(Number), ackNote: "Retain historical node evidence",
          uploadJournal: journalState === "malformed" ? "{malformed-journal" : null,
        });
        const snapshot = deps.ledger.captureFinalizationSnapshot(b.streamKey);
        const events = deps.ledger.getEvents(b.streamKey);
        expect(events.filter((event) => event.state === "needs_manual")).toHaveLength(1);
        for (let attempt = 1; attempt < 3; attempt++) {
          expect(await runPipeline(b, deps)).toEqual({ state: "needs_manual", bv: "BVdone" });
          expect(deps.ledger.get(b.streamKey)).toEqual(heldRow);
          expect(deps.ledger.captureFinalizationSnapshot(b.streamKey)).toEqual(snapshot);
          expect(deps.ledger.getEvents(b.streamKey)).toEqual(events);
          expectFinalizationAlert(deps, b.streamKey);
        }
        expectFinalizationAlert(deps, b.streamKey);
        expect(deps.ledger.get(b.streamKey)).toMatchObject({ state: "needs_manual", bv: "BVdone" });
        expect(deps.ledger.getNodeStates(b.streamKey)).toEqual(nodes);
        expect(nodePipeline).not.toHaveBeenCalled();
        expect(t.pull).not.toHaveBeenCalled();
        expect(t.cleanup).not.toHaveBeenCalled();
        expect(deps.rmStage).not.toHaveBeenCalled();
        expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
        expect((deps.upload as unknown as { appendGroup: Mock }).appendGroup).not.toHaveBeenCalled();
        deps.ledger.close();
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
        const deps = makeDeps({ cfg: nodeSideCfg() as PipelineCfg });
        const t = deps.transports.get("node-1")!;
        const { nodePipeline } = withNodePipeline(t);
        const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
        deps.ledger.upsertPending(b.streamKey);
        deps.ledger.setBv(b.streamKey, "BVhalf");

        const r = await runPipeline(b, deps);

        expect(r.state).toBe("needs_manual");
        expect(nodePipeline).not.toHaveBeenCalled();
        expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
        expect(deps.notify.mock.calls.filter((c) => c[0].kind === "error")).toHaveLength(1);
        deps.ledger.close();
      })();
}, 60000);
    });

    it("flag on + 要烧录 → 回落现状(pull 回 master),不调 nodePipeline | an unsupported node falls back to normal shaping, not unqualified finalization", async () => {
  await (async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: true } } });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).toHaveBeenCalled();
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!; // 无 nodePipeline/nodeCapabilities
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(t.pull).toHaveBeenCalled();

      expect(r).toEqual({ state: "needs_manual", bv: "BV123" });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("flag on 但节点无 biliup(upload 模式)→ 回落现状", async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: false, cookies: true, diskFreeGB: 50 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).toHaveBeenCalled();
      deps.ledger.close();
    });

    /**
     * 磁盘水位闸门(issue #8)。节点盘写满时仍走节点侧 → 本地 remux 写盘 ENOSPC → 节点进程非 0
     * 退出 → ssh rc≠0 → 保守转人工(线上实测一整簇)。阈值与 reconciler 看门狗同源(cfg.diskMinGB)。
     */
    function nodeSideDeps(cfgExtra: Partial<PipelineCfg> = {}): { deps: TestDeps; lines: string[] } {
      const lines: string[] = [];
      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false }, ...cfgExtra },
        makeRunLogger: () => ({ info: (...a: unknown[]) => lines.push(a.join(" ")), warn: () => {}, error: () => {} }),
      });
      deps.ledger.upsertPending(STREAM_KEY); // 真实路径由 reconciler 先建行(直接调 runPipeline 需自建)
      return { deps, lines };
    }

    it("① 节点剩余磁盘 < 阈值 → 不选节点侧,回落 pull 回 master,并记明回落原因 | disk space at the threshold does not bypass the node predispatch hold", async () => {
  await (async () => {
      const { deps, lines } = nodeSideDeps({ diskMinGB: 10 });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: true, cookies: true, diskFreeGB: 0.5 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled(); // 绝不走节点侧(盘满会让 remux 写盘 ENOSPC)
      expect(t.pull).toHaveBeenCalled();           // 现状:pull 回 master(节点侧出现前的原有路径)
      // 绝不静默:必须写明「低于阈值」这个原因
      expect(lines.some((l) => l.includes("节点侧上传不可用") && l.includes("0.5GB") && l.includes("阈值 10GB"))).toBe(true);
      deps.ledger.close();
    })();
  await (async () => {
      const { deps } = nodeSideDeps({ diskMinGB: 10 });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: true, cookies: true, diskFreeGB: 10 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).not.toHaveBeenCalled();
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("disk space above the threshold does not authorize node dispatch | an unset disk threshold does not bypass node upload qualification", async () => {
  await (async () => {
      const { deps } = nodeSideDeps({ diskMinGB: 10 });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: true, cookies: true, diskFreeGB: 50 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      // An unset threshold bypasses only the disk gate, not upload qualification.
      const { deps } = nodeSideDeps(); // 无 diskMinGB
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: true, cookies: true, diskFreeGB: 0.1 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).not.toHaveBeenCalled();
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("a disabled disk gate does not bypass the node predispatch hold | missing disk telemetry does not authorize node dispatch", async () => {
  await (async () => {
      const { deps } = nodeSideDeps({ diskMinGB: 0 });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t, { caps: { biliup: true, cookies: true, diskFreeGB: 0.1 } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      // 拿不到读数 ≠ 盘满:拦下等于把「探测异常」当「盘满」白放弃省回传。与 serve.ts freeBytes 返 null 同口径。
      const { deps } = nodeSideDeps({ diskMinGB: 10 });
      const t = deps.transports.get("node-1")!;
      const caps = { biliup: true, cookies: true } as unknown as { biliup: boolean; cookies: boolean; diskFreeGB: number };
      const { nodePipeline } = withNodePipeline(t, { caps });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).not.toHaveBeenCalled();
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("a configured node failure remains unreachable before qualification | a configured SSH exception remains unreachable before qualification", async () => {
  await (async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      withNodePipeline(t, { result: { ok: false, error: "biliup 退出码 1" } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(r.state).toBe("needs_manual");
      expectFinalizationAlert(deps, b.streamKey);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      withNodePipeline(t, { throwOnCall: true });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey); // 直接调 runPipeline 需自建行(真实路径由 reconciler 建)
      const r = await runPipeline(b, deps);
      expect(r.state).toBe("needs_manual");
      expectFinalizationAlert(deps, b.streamKey);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("segment node-side mode also holds before dispatch or pull | node-side cleanup settings cannot authorize dispatch or source deletion", async () => {
  await (async () => {


      const deps = makeDeps({
        cfg: { ...makeDeps().cfg, uploadMode: "upload", steps: { nodeSideUpload: true, mergeSegments: false, burnDanmu: false, burnLivechat: false } },
      });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();
      expect(t.pull).not.toHaveBeenCalled();          // **关键:没有录像回传**
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {


      const deps = makeDeps({
        cfg: {
          ...makeDeps().cfg,
          steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false },
          cleanup: { sourceAfterDone: true, stageAfterDone: true },
        },
      });
      const t = deps.transports.get("node-1")!;
      withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      const r = await runPipeline(b, deps);
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expect(t.cleanup).not.toHaveBeenCalled();
      const paths = (t.cleanup as Mock).mock.calls.flatMap((call) => call[0] as string[]);
      expect(paths).toEqual([]);
      expect(paths).not.toContain("/remote/danmu.xml"); // stageAfterDone=true → 节点 .xml 是最后一份
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("the node predispatch hold retains both winning and losing member sources | 已建稿(bv 已落库)→ 走节点侧前先拦下,转人工、绝不重复投稿", async () => {
  await (async () => {

      const deps = makeDeps({
        cfg: {
          ...makeDeps().cfg,
          steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false },
          cleanup: { sourceAfterDone: true, stageAfterDone: true },
        },
      });
      const t1 = deps.transports.get("node-1")!;
      const t2 = deps.transports.get("node-2")!;
      withNodePipeline(t1);
      const now = Date.now();
      const b = makeBroadcast([
        // node-1 录满整场(winner);node-2 只录到前半场(落败)
        { workerId: "node-1", rec: makeRec({ startMs: now - 3_600_000, endMs: now }) },
        { workerId: "node-2", rec: makeRec({ startMs: now - 3_600_000, endMs: now - 1_800_000, durationSec: 1800, tsFiles: ["/remote2/c.ts"], xmlPath: "/remote2/danmu.xml" }) },
      ]);
      deps.ledger.upsertPending(b.streamKey);
      const r = await runPipeline(b, deps);
      expect(r).toEqual({ state: "needs_manual", bv: null });
      expect(t1.cleanup).not.toHaveBeenCalled();
      expect(t2.cleanup).not.toHaveBeenCalled(); // 落败节点同样被清
      expect((t2.cleanup as Mock).mock.calls.flatMap((call) => call[0] as string[])).toEqual([]);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      // 节点侧上传绕过 master 的 append 续跑接缝:若本场已建过稿,再执行一次 = 重复投稿
      // (B站不支持改稿件视频内容,只能删稿重传)。护栏必须挡在**调用节点之前**。
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false } } });
      const t = deps.transports.get("node-1")!;
      const { nodePipeline } = withNodePipeline(t);
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey);
      deps.ledger.setBv(b.streamKey, "BVold");
      const r = await runPipeline(b, deps);
      expect(nodePipeline).not.toHaveBeenCalled();     // 绝不在已建稿后再执行一次
      expect(t.pull).not.toHaveBeenCalled();           // 也不 pull(源可能在清理中/已清)
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.get(b.streamKey)?.bv).toBe("BVold");
      expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
      deps.ledger.close();
    })();
}, 10000);
  });

  // Native-proof holds precede count readback and every cleanup callback.
  describe("native-proof holds precede merged count verification and cleanup", () => {
    const CLEANUP_CFG = { sourceAfterDone: true } as const;

    /** Merge-path fixtures retain enabled cleanup traps behind the native-proof hold. */
    function uploadDeps(overrides: Partial<PipelineDeps> = {}, cfgExtra: Partial<PipelineCfg> = {}): TestDeps {
      const deps = makeDeps(overrides);
      (deps as { cfg: PipelineCfg }).cfg = { ...deps.cfg, cleanup: CLEANUP_CFG, ...cfgExtra };
      return deps;
    }
    /** pipeline 假定 job 行已由 reconciler 建好;直接调 runPipeline 的用例需先 upsert。 */
    function run(deps: TestDeps, members = [{ workerId: "node-1", rec: makeRec() }]) {
      const b = makeBroadcast(members);
      deps.ledger.upsertPending(b.streamKey, b.startMs);
      return runPipeline(b, deps);
    }

    it("matching configured merged counts cannot authorize source cleanup | short configured merged counts cannot bypass the source-retention hold", async () => {
  await (async () => {
      const deps = uploadDeps({ countParts: async () => 3 });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      // Canonical checkpoints remain evidence, not native-member cleanup proof.
      expect(deps.ledger.doneParts(STREAM_KEY, "plain").size).toBe(1);
      expect(deps.ledger.doneParts(STREAM_KEY, "append_danmu").size).toBe(1);
      expect(deps.ledger.getNodeState(STREAM_KEY, "clean_verify")?.state).toBeUndefined();
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
    })();
  await (async () => {
      const notify = vi.fn();
      const deps = uploadDeps({ countParts: async () => 2, notify });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(r.bv).toBe("BV123");                    // 上传确实成功了(biliup 返回 0),只是不删源
      expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
      expect(deps.ledger.get(STREAM_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect(notify.mock.calls.map(([e]) => (e as { kind: string }).kind)).not.toContain("uploadDone");
      expect(notify.mock.calls.filter(([e]) => (e as { kind: string }).kind === "error")).toHaveLength(1);
      expectFinalizationAlert(deps);
      expectFinalizationHeld(deps);
    })();
}, 10000);

    it("a configured delayed count match cannot authorize cleanup or completion | countParts 返回 null(一直读不到)→ 保留源并转人工(#327)", async () => {
  await (async () => {
      let n = 0;
      const notify = vi.fn();
      const deps = uploadDeps({ countParts: async () => (++n < 3 ? 2 : 3), notify });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect(notify.mock.calls.map(([e]) => (e as { kind: string }).kind)).not.toContain("uploadDone");
      expect(n).toBe(0);
      expectFinalizationHeld(deps);
    })();
  await (async () => {
      const deps = uploadDeps({ countParts: async () => null });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
    })();
}, 10000);

    it("missing countParts cannot authorize merged cleanup or completion | a failing source-cleanup callback remains unreachable before qualification", async () => {
  await (async () => {
      const deps = uploadDeps();
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.getNodeState(STREAM_KEY, "clean_verify")?.state).toBeUndefined(); // 走 skipped 分支
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
    })();
  await (async () => {
      const t1 = makeTransport("node-1");
      (t1.cleanup as Mock).mockRejectedValue(new Error("磁盘只读"));
      const deps = uploadDeps({ transports: new Map([["node-1", t1]]), countParts: async () => 3 });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");                                            // 终态不被清理失败改写
      expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
      expect(deps.ledger.getNodeState(STREAM_KEY, "clean_source")).toBeNull();
      expect(deps.ledger.get(STREAM_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
      expectFinalizationHeld(deps);
    })();
}, 10000);

    it("an ENOENT cleanup fixture cannot bypass the native-proof hold | a missing transport cleanup method cannot authorize finalization", async () => {
  await (async () => {
      const t1 = makeTransport("node-1");
      const deps = uploadDeps({ transports: new Map([["node-1", t1]]), countParts: async () => 3 });
      await run(deps);
      expect(deps.ledger.getNodeState(STREAM_KEY, "clean_source")?.state).not.toBe("failed");
      // Configure an ENOENT cleanup trap that the hold must keep unreachable.
      (t1.cleanup as Mock).mockRejectedValue(new Error("ENOENT: no such file"));
      const out = await cleanupSourcesShared({
        streamKey: STREAM_KEY, ledger: deps.ledger, transports: deps.transports,
        members: [{ workerId: "node-1", rec: makeRec() }], cleanup: CLEANUP_CFG,
        rmStage: async () => {}, log: () => {},
      });
      expect(out.ok).toBe(false);
      expect(out.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(out.failed[0]).toEqual({ target: "upload-finalization", error: UPLOAD_FINALIZATION_HOLD });
      expect(t1.cleanup).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
    })();
  await (async () => {
      const t1 = makeTransport("node-1");
      delete (t1 as { cleanup?: unknown }).cleanup;
      const deps = uploadDeps({ transports: new Map([["node-1", t1]]), countParts: async () => 3 });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.getNodeState(STREAM_KEY, "clean_source")).toBeNull();
      expect(deps.ledger.get(STREAM_KEY)?.error).toBe(UPLOAD_FINALIZATION_HOLD);
      expectFinalizationHeld(deps);
    })();
}, 10000);

    it("historical done with an empty stage still requires native member qualification | issue #335: cleanup-only reentry retains the stage directory without upload or deletion", async () => {
  await (async () => {



      const deps = uploadDeps({ countParts: async () => 3 }, { cleanup: { sourceAfterDone: true, stageAfterDone: true } });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey, b.startMs);
      deps.ledger.setBv(b.streamKey, "BV123");
      deps.ledger.markDone(b.streamKey, "BV123");
      deps.ledger.syncNodeState(b.streamKey, "clean_source", "failed", { error: "上一轮磁盘满" });
      // stage 目录里没有产物(已清理)。
      const r = await runPipeline(b, deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");

      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();   // 绝不重复投稿
      expectFinalizationHeld(deps);
    })();
  await (async () => {
      const deps = uploadDeps({ countParts: async () => 3 }, { cleanup: { sourceAfterDone: true, stageAfterDone: true } });
      Object.assign(deps, { makeRunLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) });
      const b = makeBroadcast([{ workerId: "node-1", rec: makeRec() }]);
      deps.ledger.upsertPending(b.streamKey, b.startMs);
      deps.ledger.setBv(b.streamKey, "BV123");
      deps.ledger.markDone(b.streamKey, "BV123");
      mkdirSync(stageSubOf(deps), { recursive: true });
      writeFileSync(join(stageSubOf(deps), "leftover.ts"), "x"); // a video leftover the first run missed
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(existsSync(stageSubOf(deps))).toBe(true);
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("a failing stage-cleanup callback remains unreachable behind the hold", async () => {
      const deps = uploadDeps({
        countParts: async () => 3,
        rmStage: async () => { throw new Error("stage 挂载掉了"); },
      }, { cleanup: { ...CLEANUP_CFG, stageAfterDone: true } });
      const r = await run(deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.ledger.get(STREAM_KEY)?.state).toBe("needs_manual");
      expectFinalizationHeld(deps);
    });
  });
});

// ── 边录边传(T-33)识别短路:录制节点已自己建稿 → 绝不重复建稿 ─────────────────
describe("runPipeline — 边录边传识别短路", () => {
  it("rolling.bv 存在且无不确定段 → 直接 done,绝不 pull/upload | rolling.bv 但存在不确定段(ambiguous)→ needs_manual,保留源,不自动重传", async () => {
  await (async () => {
    const rec = makeRec({ totalGapSec: 0, tsFiles: [] }); // 段已被节点删空
    rec.rolling = { bv: "BV1rolling", confirmed: [0, 1], ambiguous: [] };
    const broadcast = makeBroadcast([{ workerId: "node-1", rec }]);
    // 成员「文件已不存在」不被剔除(rolling.bv 且 tsFiles 空 → 预期)。
    const deps = makeDeps();
    deps.transports.get("node-1")!.exists = vi.fn().mockResolvedValue(false);
    deps.ledger.upsertPending(broadcast.streamKey);

    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("done");
    expect(r.bv).toBe("BV1rolling");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled(); // 绝不重复建稿
    expect(deps.sh).not.toHaveBeenCalled();          // 也不该走 merge/burn
  })();
  await (async () => {
    const rec = makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts"] });
    rec.rolling = { bv: "BV1rolling2", confirmed: [0], ambiguous: [1] };
    const broadcast = makeBroadcast([{ workerId: "node-2", rec }]);
    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);

    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("needs_manual");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
  })();
}, 10000);

  it("rolling.bv 但磁盘仍剩未确认分段 → needs_manual(不静默 done,防丢片) | 多节点各建稿(BV 不一致)→ needs_manual(防重复稿隐患)", async () => {
  await (async () => {
    const rec = makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_005.ts"] });
    rec.rolling = { bv: "BV1rolling3", confirmed: [0, 1], ambiguous: [] };
    const broadcast = makeBroadcast([{ workerId: "node-1", rec }]);
    const deps = makeDeps();
    deps.transports.get("node-1")!.exists = vi.fn().mockResolvedValue(true);
    deps.ledger.upsertPending(broadcast.streamKey);
    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("needs_manual");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
  })();
  await (async () => {
    const r1 = makeRec({ totalGapSec: 0, tsFiles: [] });
    r1.rolling = { bv: "BV1aaa", confirmed: [0], ambiguous: [] };
    const r2 = makeRec({ totalGapSec: 0, tsFiles: [] });
    r2.rolling = { bv: "BV1bbb", confirmed: [0], ambiguous: [] };
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: r1 },
      { workerId: "node-2", rec: r2 },
    ]);
    const deps = makeDeps();
    deps.ledger.upsertPending(broadcast.streamKey);

    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("needs_manual");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
  })();
}, 10000);

  // Issue #148: reconnect sessions of one broadcast share a BV; the master must see one submission.
  it("同节点两会话共用一个 BV(续稿)→ 视为一稿 done;回读期望分P数=两会话确认段之和 | 同节点两会话共用 BV,但后会话磁盘仍剩未确认分段 → needs_manual(不静默 done)", async () => {
  await (async () => {
    const a = makeRec({ sessionBase: "主播名_2026-06-27_08-00-00", totalGapSec: 0, tsFiles: [] });
    a.rolling = { bv: "BV1shared", confirmed: [0, 1], ambiguous: [] };
    const b = makeRec({ sessionBase: "主播名_2026-06-27_08-40-00", totalGapSec: 0, tsFiles: [] });
    b.rolling = { bv: "BV1shared", confirmed: [0], ambiguous: [] }; // B's indices restart at 0
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: a },
      { workerId: "node-1", rec: b },
    ]);
    const countParts = vi.fn().mockResolvedValue(3);
    const deps = makeDeps({ countParts });
    deps.transports.get("node-1")!.exists = vi.fn().mockResolvedValue(false);
    deps.ledger.upsertPending(broadcast.streamKey);

    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("done");
    expect(r.bv).toBe("BV1shared");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(countParts).toHaveBeenCalledWith("BV1shared"));
    const readJobLogs = (): string => readdirSync(deps.cfg.stageDir, { recursive: true, encoding: "utf-8" })
      .filter((f) => f.endsWith("job.log"))
      .map((f) => readFileSync(join(deps.cfg.stageDir, f), "utf-8"))
      .join("\n");
    // Readback verdict: 2 + 1 confirmed segments vs 3 actual parts = consistent (a merged-index count would say 2).
    await vi.waitFor(() => expect(readJobLogs()).toContain("分 P 数与已确认段数一致(3)"));
  })();
  await (async () => {
    const a = makeRec({ sessionBase: "主播名_2026-06-27_08-00-00", totalGapSec: 0, tsFiles: [] });
    a.rolling = { bv: SHARED_BV2, confirmed: [0], ambiguous: [] };
    const b = makeRec({ sessionBase: "主播名_2026-06-27_08-40-00", totalGapSec: 0, tsFiles: ["/remote/b_001.ts"] });
    b.rolling = { bv: SHARED_BV2, confirmed: [0], ambiguous: [] };
    const broadcast = makeBroadcast([
      { workerId: "node-1", rec: a },
      { workerId: "node-1", rec: b },
    ]);
    const deps = makeDeps();
    deps.transports.get("node-1")!.exists = vi.fn().mockResolvedValue(true);
    deps.ledger.upsertPending(broadcast.streamKey);

    const r = await runPipeline(broadcast, deps);
    expect(r.state).toBe("needs_manual");
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
  })();
}, 10000);

  it("missing rolling BV allows normal request shaping, not unqualified finalization", async () => {
    const rec = makeRec({ totalGapSec: 0, tsFiles: ["/remote/s_000.ts"] });
    const broadcast = makeBroadcast([{ workerId: "node-1", rec }]);
    const deps = makeDeps();
    // 模拟 merge/burn 产物,让常规 workflow 通过(与既有 runDeps 同口径)。
    const stageSub = join(deps.cfg.stageDir, "douyin_test-room_2026-06-27");
    mkdirSync(stageSub, { recursive: true });
    writeFileSync(join(stageSub, "src.ts"), "x");
    writeFileSync(join(stageSub, "danmu.xml"), "x");
    writeFileSync(join(stageSub, "主播名_2026-06-27.mp4"), "x");
    writeFileSync(join(stageSub, "主播名_2026-06-27.xml"), "x");
    deps.ledger.upsertPending(broadcast.streamKey);
    const r = await runPipeline(broadcast, deps);
    // 常规路径:uploadPlain 被调用(建稿),未触发 rolling 短路。
    expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).toHaveBeenCalled();
    expect(r.state).toBe("needs_manual");
    expectFinalizationHeld(deps);
  });

  describe("issue #143:拉取的视频分段必须全被 stage 会话认领", () => {
    const A = "主播名_2026-06-27_08-00-00";
    const B = "主播名_2026-06-27_09-00-00";
    /** 让 pull 把给定文件名真实落进 stage(模拟 rsync/硬链接)。 */
    const pullWrites = (deps: TestDeps, pulledSidecar: { v?: string[] } = {}) => {
      (deps.transports.get("node-1")!.pull as Mock).mockImplementation(async (paths: string[], dir: string) => {
        pulledSidecar.v = paths;
        mkdirSync(dir, { recursive: true });
        for (const p of paths) {
          const name = p.split("/").pop()!;
          writeFileSync(join(dir, name), name.endsWith(".session.json") ? JSON.stringify({ nodeFormat: "mkv" }) : "x");
        }
      });
    };
    const recs = (withSidecar: boolean) => makeRec({
      sessionBase: A,
      tsFiles: [`/remote/${A}.mkv`, `/remote/${B}.ts`],
      xmlPath: undefined,
      ...(withSidecar ? { sessionJsonPath: `/remote/${A}.session.json` } : {}),
    });

    it("pulls declared sidecars and merges mixed containers before holding finalization | 边车缺失(旧 bundle):mkv 无人认领 → needs_manual + 告警,不 merge、不上传、不删源", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, cleanup: { sourceAfterDone: true } } });
      const seen: { v?: string[] } = {};
      pullWrites(deps, seen);
      deps.ledger.upsertPending(broadcast.streamKey);
      const r = await runPipeline(broadcast, deps);
      expect(seen.v).toContain(`/remote/${A}.session.json`);
      expect(r.state).toBe("needs_manual");
      expect(deps.sh.mock.calls.some((c) => String(c[0]).includes(" merge "))).toBe(true);
      // 清理只认 tsFiles:边车绝不当视频删。
      const cleaned = ((deps.transports.get("node-1")!.cleanup as Mock).mock.calls.flat(2)) as string[];
      expect(cleaned.some((p) => p.endsWith(".session.json"))).toBe(false);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: recs(false) }]);
      const deps = makeDeps({ cfg: { ...makeDeps().cfg, cleanup: { sourceAfterDone: true, stageSourceAfterMerge: true } } });
      pullWrites(deps);
      deps.ledger.upsertPending(broadcast.streamKey);
      const r = await runPipeline(broadcast, deps);
      expect(r.state).toBe("needs_manual");
      expect(deps.sh.mock.calls.some((c) => String(c[0]).includes(" merge "))).toBe(false);
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      const err = deps.notify.mock.calls.map((c) => c[0] as { kind: string; message?: string }).find((e) => e.kind === "error");
      expect(err?.message).toContain("1 个");
      expect(deps.ledger.get(broadcast.streamKey)?.state).toBe("needs_manual");
      deps.ledger.close();
    })();
}, 10000);

    // issue #146: sidecar removed between scan and pull -> skip the round, then regroup on rescan.
    const sidecarGone = (deps: TestDeps) => {
      (deps.transports.get("node-1")!.exists as Mock).mockImplementation(async (paths: string[]) => !paths.some((p) => p.endsWith(".session.json")));
    };

    it("a vanished sidecar defers the first scan; a later scan still holds finalization | issue #146:边车消失 → 跳过时必须留痕:job 日志含「会话边车扫描后已消失 … 本轮跳过」,台账 pull 步骤记明原因", async () => {
  await (async () => {
      const deps = makeDeps();
      sidecarGone(deps);
      pullWrites(deps);
      const first = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(first.streamKey);
      const r1 = await runPipeline(first, deps);
      expect(r1.state).toBe("pending");
      expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
      expect(deps.ledger.get(first.streamKey)?.state).toBe("pending"); // 仍在 RETRYABLE,不卡在 syncing
      expect(deps.ledger.get(first.streamKey)?.state).not.toBe("failed");
      expect(deps.notify.mock.calls.some((c) => (c[0] as { kind: string }).kind === "error")).toBe(false);
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      // The next scan may resume shaping, but must still hold unqualified finalization.
      const second = makeBroadcast([{ workerId: "node-1", rec: makeRec({ sessionBase: B, tsFiles: [`/remote/${B}.ts`], xmlPath: undefined }) }]);
      const r2 = await runPipeline(second, deps);
      expect(r2.state).toBe("needs_manual");
      expect(deps.ledger.get(first.streamKey)?.state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const lines: string[] = [];
      const deps = makeDeps({ makeRunLogger: () => ({ info: (...a: unknown[]) => lines.push(a.join(" ")), warn: (...a: unknown[]) => lines.push(a.join(" ")), error: () => {} }) });
      sidecarGone(deps);
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      await runPipeline(b, deps);
      expect(lines.some((l) => l.includes("会话边车扫描后已消失") && l.includes(`${A}.session.json`) && l.includes("本轮跳过"))).toBe(true);
      const skip = deps.ledger.getSteps(b.streamKey).filter((s) => s.step === "pull");
      expect(skip).toHaveLength(1);
      expect(skip[0].detail).toContain("会话边车扫描后消失");
      expect(deps.ledger.get(b.streamKey)?.state).toBe("pending"); // 标注不改 state
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:持续缺失 → 连续跳过 3 轮后第 4 轮转 needs_manual + 告警恰一次(不无限 pending、不删源) | a restored sidecar resets skip tracking before shaping and the native-proof hold", async () => {
  await (async () => {
      const deps = makeDeps();
      sidecarGone(deps);
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      for (let i = 0; i < 3; i++) {
        expect((await runPipeline(b, deps)).state).toBe("pending");
        expect(deps.notify.mock.calls.some((c) => (c[0] as { kind: string }).kind === "error")).toBe(false);
      }
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(deps.ledger.get(b.streamKey)?.state).toBe("needs_manual");
      const errs = deps.notify.mock.calls.map((c) => c[0] as { kind: string; message?: string }).filter((e) => e.kind === "error");
      expect(errs).toHaveLength(1);
      expect(errs[0].message).toContain("连续 3 轮");
      expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      expect((deps.upload as unknown as { uploadPlain: Mock }).uploadPlain).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      const exists = deps.transports.get("node-1")!.exists as Mock;
      exists.mockImplementation(async (paths: string[]) => !paths.some((p) => p.endsWith(".session.json")));
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(1);
      // The restored sidecar permits pull and shaping, not unqualified finalization.
      exists.mockResolvedValue(true);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(deps.ledger.getSteps(b.streamKey).some((s) => s.step === "pull" && s.phase === "done")).toBe(true);
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(0);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:winner 有 2 个会话、仅第 2 个会话的边车消失 → 本轮跳过(逐会话复核) | an unclaimed MKV stays outside the rescan while visible TS finalization is held", async () => {
  await (async () => {
      const t0 = Date.now() - 3_600_000;
      const mk = (base: string, start: number, ts: string) => makeRec({
        sessionBase: base, tsFiles: [ts], xmlPath: undefined, startMs: start, endMs: start + 1_800_000,
        durationSec: 1800, sessionJsonPath: `/remote/${base}.session.json`,
      });
      const b = makeBroadcast([
        { workerId: "node-1", rec: mk(A, t0, `/remote/${A}.ts`) },
        { workerId: "node-1", rec: mk(B, t0 + 1_800_000, `/remote/${B}.ts`) },
      ]);
      const deps = makeDeps();
      (deps.transports.get("node-1")!.exists as Mock).mockImplementation(async (paths: string[]) => !paths.some((p) => p.endsWith(`${B}.session.json`)));
      pullWrites(deps);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      sidecarGone(deps);
      pullWrites(deps);
      const first = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(first.streamKey);
      expect((await runPipeline(first, deps)).state).toBe("pending");
      // 真实重扫:无边车 → mkv 不进清单,只剩原生 .ts。
      const second = makeBroadcast([{ workerId: "node-1", rec: makeRec({ sessionBase: B, tsFiles: [`/remote/${B}.ts`], xmlPath: undefined }) }]);
      expect((await runPipeline(second, deps)).state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:exists 抛错(探测本身失败)→ 本轮跳过,不 pull、不 failed、不计入上限 | issue #146:exists=false 但 ping 失败(节点不可达)→ 跳过且不计入上限,反复抖动也永不转人工", async () => {
  await (async () => {
      const deps = makeDeps();
      (deps.transports.get("node-1")!.exists as Mock).mockImplementation(async (paths: string[]) => {
        if (paths.some((p) => p.endsWith(".session.json"))) throw new Error("ssh down");
        return true;
      });
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
      // A failed probe carries no evidence and must not accumulate toward the limit.
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(0);
      expect(deps.ledger.getSteps(b.streamKey).some((s) => s.detail?.startsWith(SIDECAR_UNKNOWN_PREFIX))).toBe(true);
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      sidecarGone(deps);
      (deps.transports.get("node-1")!.ping as Mock).mockRejectedValue(new Error("ssh 超时"));
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      // Far more rounds than the limit: a healthy session must never be escalated by a flaky link.
      for (let i = 0; i < 6; i++) expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(0);
      expect(deps.ledger.get(b.streamKey)?.state).toBe("pending");
      expect(deps.notify.mock.calls.some((c) => (c[0] as { kind: string }).kind === "error")).toBe(false);
      expect(deps.transports.get("node-1")!.pull).not.toHaveBeenCalled();
      expect(deps.transports.get("node-1")!.cleanup).not.toHaveBeenCalled();
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:确认缺失与不可达交替 → 不可达轮既不计数也不清零(已确认的证据仍然成立) | issue #146:连续确认缺失满上限后转人工;若中途只有不可达轮,则永不到上限", async () => {
  await (async () => {
      const deps = makeDeps();
      const ping = deps.transports.get("node-1")!.ping as Mock;
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      // Round 1: confirmed missing (reachable + file absent).
      sidecarGone(deps);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(1);
      // Round 2: node unreachable - neither counts nor resets.
      ping.mockRejectedValue(new Error("ssh 超时"));
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(1);
      // Round 3: reachable again and still missing -> evidence continues, count reaches 2.
      ping.mockResolvedValue(undefined);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(2);
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      const ping = deps.transports.get("node-1")!.ping as Mock;
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      // 2 confirmed + 2 unreachable rounds: unreachable rounds do not advance the count.
      sidecarGone(deps);
      await runPipeline(b, deps);
      await runPipeline(b, deps);
      ping.mockRejectedValue(new Error("ssh 超时"));
      await runPipeline(b, deps);
      await runPipeline(b, deps);
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(2);
      expect(deps.ledger.get(b.streamKey)?.state).toBe("pending");
      // Reachable again -> the 3rd confirmed round hits the limit, the next one escalates.
      ping.mockResolvedValue(undefined);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(3);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      const errs = deps.notify.mock.calls.map((c) => c[0] as { kind: string }).filter((e) => e.kind === "error");
      expect(errs).toHaveLength(1);
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:无 ping 能力的 transport 保留旧口径(exists=false 即计入上限) | issue #146:已到上限时,一个「无法确认」的轮次不得转人工(只有确认缺失才触发)", async () => {
  await (async () => {
      const deps = makeDeps();
      const tp = deps.transports.get("node-1")!;
      delete (tp as { ping?: unknown }).ping;   // legacy / third-party transport
      sidecarGone(deps);
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(1);
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      const ping = deps.transports.get("node-1")!.ping as Mock;
      sidecarGone(deps);
      pullWrites(deps);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      // Accumulate 3 confirmed-missing rounds (at the limit).
      for (let i = 0; i < 3; i++) expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(3);
      // An unreachable round must not escalate even when the prior count is already at the limit.
      ping.mockRejectedValue(new Error("ssh 超时"));
      expect((await runPipeline(b, deps)).state).toBe("pending");
      expect(deps.ledger.get(b.streamKey)?.state).toBe("pending");
      expect(deps.notify.mock.calls.some((c) => (c[0] as { kind: string }).kind === "error")).toBe(false);
      // Reachable again and still missing -> only now escalate, with exactly one alert.
      ping.mockResolvedValue(undefined);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      const errs = deps.notify.mock.calls.map((c) => c[0] as { kind: string }).filter((e) => e.kind === "error");
      expect(errs).toHaveLength(1);
      deps.ledger.close();
    })();
}, 10000);

    it("issue #146:混合轮(同节点两会话:一个确认缺失 + 一个探测失败)→ 两种台账标注都写,计数只 +1 | a present sidecar permits pull and shaping but not unqualified finalization", async () => {
  await (async () => {
      const t0 = Date.now() - 3_600_000;
      const mk = (base: string, start: number) => makeRec({
        sessionBase: base, tsFiles: [`/remote/${base}.ts`], xmlPath: undefined, startMs: start, endMs: start + 1_800_000,
        durationSec: 1800, sessionJsonPath: `/remote/${base}.session.json`,
      });
      // winnerMembers = the winner node's own sessions, so both must belong to node-1.
      const b = makeBroadcast([
        { workerId: "node-1", rec: mk(A, t0) },
        { workerId: "node-1", rec: mk(B, t0 + 1_800_000) },
      ]);
      const deps = makeDeps();
      // Session A: reachable, sidecar gone. Session B: the probe itself fails.
      (deps.transports.get("node-1")!.exists as Mock).mockImplementation(async (paths: string[]) => {
        if (paths.some((p) => p.endsWith(`${B}.session.json`))) throw new Error("ssh down");
        return !paths.some((p) => p.endsWith(".session.json"));
      });
      pullWrites(deps);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("pending");
      const steps = deps.ledger.getSteps(b.streamKey).filter((s) => s.step === "pull");
      expect(steps.some((s) => s.detail?.startsWith(SIDECAR_SKIP_PREFIX))).toBe(true);
      expect(steps.some((s) => s.detail?.startsWith(SIDECAR_UNKNOWN_PREFIX))).toBe(true);
      // New rows use the dedicated phase; `done` with a skip prefix is only accepted as legacy input.
      const skipRows = steps.filter((s) => s.detail?.startsWith(SIDECAR_SKIP_PREFIX) || s.detail?.startsWith(SIDECAR_UNKNOWN_PREFIX));
      expect(skipRows.every((s) => s.step === "pull" && s.phase === "skipped")).toBe(true);
      expect(consecutiveSidecarSkips(deps.ledger.getSteps(b.streamKey))).toBe(1); // only the confirmed session counts
      deps.ledger.close();
    })();
  await (async () => {
      const deps = makeDeps();
      const seen: { v?: string[] } = {};
      pullWrites(deps, seen);
      const b = makeBroadcast([{ workerId: "node-1", rec: recs(true) }]);
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(seen.v).toContain(`/remote/${A}.session.json`);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("legacy native TS inputs permit normal shaping but not unqualified finalization | 分段模式不套该检查(逐段用显式路径,不经 groupSessions):边车缺失也不转人工", async () => {
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: makeRec({ sessionBase: B, tsFiles: [`/remote/${B}.ts`], xmlPath: undefined }) }]);
      const deps = makeDeps();
      pullWrites(deps);
      deps.ledger.upsertPending(broadcast.streamKey);
      expect((await runPipeline(broadcast, deps)).state).toBe("needs_manual");
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const broadcast = makeBroadcast([{ workerId: "node-1", rec: recs(false) }]);
      const base = makeDeps();
      const deps = makeDeps({ cfg: { ...base.cfg, uploadMode: "stage", steps: { mergeSegments: false } } });
      pullWrites(deps);
      deps.ledger.upsertPending(broadcast.streamKey);
      // 分段模式会真跑 remux(本测试不关心其结果):只断言兜底没拦它。
      await runPipeline(broadcast, deps).catch(() => undefined);
      const err = deps.notify.mock.calls.map((c) => c[0] as { message?: string }).find((e) => e.message?.includes("未被任何会话认领"));
      expect(err).toBeUndefined();
      expect(deps.ledger.get(broadcast.streamKey)?.state).not.toBe("needs_manual");
      deps.ledger.close();
    })();
}, 10000);
  });
});

describe("consecutiveSidecarSkips legacy rows (issue #176)", () => {
  it("skips logged as `done` before the `skipped` phase existed still count; a real pull resets", () => {
    const skip = (phase: string, n: number) => ({ step: "pull", phase, detail: `${SIDECAR_SKIP_PREFIX}gone ${n}` });
    const unknown = (phase: string) => ({ step: "pull", phase, detail: `${SIDECAR_UNKNOWN_PREFIX}unreachable` });
    expect(consecutiveSidecarSkips([skip("done", 1), unknown("done"), skip("skipped", 2)])).toBe(2);
    expect(consecutiveSidecarSkips([skip("done", 1), { step: "pull", phase: "done", detail: "2 文件" }, skip("skipped", 2)])).toBe(1);
  });
});

describe("empty stage dir removal after stageAfterDone (issue #335)", () => {
  const cleanupCfg = (deps: TestDeps, over: Partial<PipelineCfg> = {}): PipelineCfg => ({ ...deps.cfg, cleanup: { stageAfterDone: true }, ...over });
  /** The merge input safety check needs a non-empty stage dir; pull is mocked, so seed one source file. */
  const seedStage = (deps: TestDeps): void => {
    mkdirSync(stageSubOf(deps), { recursive: true });
    writeFileSync(join(stageSubOf(deps), "src.ts"), "x");
  };
  const capture = (): { lines: string[]; logger: PipelineDeps["makeRunLogger"] } => {
    const lines: string[] = [];
    const push = (...a: unknown[]): void => { lines.push(a.join(" ")); };
    return { lines, logger: () => ({ info: push, warn: push, error: () => {} }) };
  };

  it("historical done retains known upload products and the session directory", async () => {
    const base = makeDeps();
    const log = capture();
    const deps = makeDeps({ cfg: cleanupCfg(base), makeRunLogger: log.logger });
    seedStage(deps);
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    const r = await runPipeline(b, deps);
    expect(r.state).toBe("needs_manual");
    expect(existsSync(stageSubOf(deps))).toBe(true);
    expectFinalizationHeld(deps);
      deps.ledger.close();
  });

  describe("stage layout switch (issue #336)", () => {
    /**
     * pull is where the stage session dir first gets used: the mock records the dir the pipeline chose (dest)
     * and seeds it, and the merge/burn mock writes its products there, so the test sees the pipeline's own choice.
     */
    const layoutDeps = (layout: "room" | undefined, stageAfterDone: boolean): { deps: TestDeps; chosen: () => string; stageRoot: string } => {
      const base = makeDeps();
      let chosen = "";
      const sh = vi.fn<(cmd: string) => Promise<void>>().mockImplementation(async (cmd: string) => {
        if (cmd.includes(" merge ")) {
          const stem = /--out-base\s+'([^']+)'/.exec(cmd)?.[1] ?? "主播名_2026-06-27";
          for (const f of ["danmu.xml", `${stem}.mp4`, `${stem}.xml`]) writeFileSync(join(chosen, f), "x");
        } else if (cmd.includes("--style danmu") || cmd.includes("--style livechat")) {
          const video = /--video\s+(\S+)/.exec(cmd)?.[1] ?? "";
          const stem = (video.split("/").pop() ?? "x").replace(/\.mp4$/i, "");
          writeFileSync(join(chosen, stem + (cmd.includes("--style livechat") ? "_livechat.mp4" : "_danmu.mp4")), "x");
        }
      });
      const deps = makeDeps({
        cfg: { ...base.cfg, ...(stageAfterDone ? { cleanup: { stageAfterDone: true } } : {}) },
        sh: sh as never,
        ...(layout ? { stageLayout: () => layout } : {}),
        makeRunLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
      });
      for (const t of deps.transports.values()) {
        (t as { pull: unknown }).pull = vi.fn(async (_files: string[], dest: string) => {
          chosen = dest;
          mkdirSync(dest, { recursive: true });
          writeFileSync(join(dest, "src.ts"), "x");
        });
      }
      return { deps, chosen: () => chosen, stageRoot: base.cfg.stageDir };
    };
    const bc = (): Broadcast => makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);

    it("room-layout mode preserves the rendered session path while finalization is held | room-layout stageAfterDone retains session and room directories behind the hold", async () => {
  await (async () => {
      const { deps, chosen, stageRoot } = layoutDeps("room", false);
      const b = bc();
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(chosen()).toBe(join(stageRoot, "主播名_douyin_test-room", "2026-06-27"));
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const { deps, chosen, stageRoot } = layoutDeps("room", true);
      const b = bc();
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(existsSync(chosen())).toBe(true);
      expect(existsSync(join(stageRoot, "主播名_douyin_test-room"))).toBe(true);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);

    it("default layout remains unchanged while unqualified finalization is held | room-layout mode reuses the existing legacy session directory while held", async () => {
  await (async () => {
      const { deps, chosen, stageRoot } = layoutDeps(undefined, false);
      const b = bc();
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(chosen()).toBe(join(stageRoot, "douyin_test-room_2026-06-27"));
      expect(existsSync(join(stageRoot, "主播名_douyin_test-room"))).toBe(false);
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
  await (async () => {
      const { deps, chosen, stageRoot } = layoutDeps("room", false);
      mkdirSync(join(stageRoot, "douyin_test-room_2026-06-27"), { recursive: true });
      const b = bc();
      deps.ledger.upsertPending(b.streamKey);
      expect((await runPipeline(b, deps)).state).toBe("needs_manual");
      expect(chosen()).toBe(join(stageRoot, "douyin_test-room_2026-06-27"));
      expectFinalizationHeld(deps);
      deps.ledger.close();
    })();
}, 10000);
  });

  it("the finalization hold retains unknown stage files without invoking deletion | the hold prevents a destructive failing stage-cleanup callback from running", async () => {
  await (async () => {
    const log = capture();
    const base = makeDeps();
    const stageSub = join(base.cfg.stageDir, "douyin_test-room_2026-06-27");
    const deps = makeDeps({
      cfg: cleanupCfg(base),
      makeRunLogger: log.logger,

      rmStage: async (paths: string[]) => {
        for (const p of paths) rmSync(p, { force: true, recursive: true });
        writeFileSync(join(stageSub, "mystery.bin"), "x");
      },
    });
    seedStage(deps);
    writeFileSync(join(stageSubOf(deps), "mystery.bin"), "x");
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    const r = await runPipeline(b, deps);
    expect(r.state).toBe("needs_manual");
    expect(existsSync(join(stageSubOf(deps), "mystery.bin"))).toBe(true);
    expect(log.lines.some((line) => line.includes(UPLOAD_FINALIZATION_HOLD))).toBe(true);
    expect(readFileSync(join(stageSubOf(deps), "mystery.bin"), "utf8")).toBe("x");
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    const base = makeDeps();
    const deps = makeDeps({
      cfg: cleanupCfg(base),
      makeRunLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),

      rmStage: async (paths: string[]) => {
        for (const p of paths) rmSync(p, { force: true, recursive: true });
        throw new Error("simulated cleanup failure");
      },
    });
    seedStage(deps);
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    expect((await runPipeline(b, deps)).state).toBe("needs_manual");
    expect(existsSync(stageSubOf(deps))).toBe(true);
    expect(deps.ledger.getNodeStates(b.streamKey).find((node) => node.node === "clean_stage")).toBeUndefined();
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
}, 10000);

  it("disabled stage cleanup retains the directory and files while finalization is held | stage delivery mode (nothing uploaded): never touched even with stageAfterDone", async () => {
  await (async () => {
    const base = makeDeps();
    const deps = makeDeps({ cfg: { ...base.cfg, cleanup: { sourceAfterDone: true } } });
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    expect((await runPipeline(b, deps)).state).toBe("needs_manual");
    expect(existsSync(stageSubOf(deps))).toBe(true);
    expectFinalizationHeld(deps);
      deps.ledger.close();
  })();
  await (async () => {
    const base = makeDeps();
    const deps = makeDeps({ cfg: cleanupCfg(base, { uploadMode: "stage" }) });
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    await runPipeline(b, deps);
    expect(existsSync(stageSubOf(deps))).toBe(true);
    expect(readdirSync(stageSubOf(deps)).length).toBeGreaterThan(0);
    deps.ledger.close();
  })();
}, 10000);

  it("no BV: the job never reaches done and the directory and its files are untouched", async () => {
    const base = makeDeps();
    const deps = makeDeps({ cfg: cleanupCfg(base) });
    (deps.upload as unknown as { uploadPlain: Mock }).uploadPlain.mockResolvedValue("");
    seedStage(deps);
    const b = makeBroadcast([{ workerId: "node-1", rec: makeRec({ totalGapSec: 0 }) }]);
    deps.ledger.upsertPending(b.streamKey);
    const r = await runPipeline(b, deps);
    expect(r.state).not.toBe("done");
    expect(readdirSync(stageSubOf(deps)).length).toBeGreaterThan(0);
    deps.ledger.close();
  });

  describe("removeEmptyStageDir", () => {
    const mkRoot = (): { root: string; sub: string; lines: string[]; log: (m: string) => void } => {
      const root = mkdtempSync(join(tmpdir(), "stagedir-"));
      const sub = join(root, "douyin_x_2026-01-01");
      const lines: string[] = [];
      return { root, sub, lines, log: (m) => lines.push(m) };
    };

    it("removes an empty dir; a rerun after a crash is a safe no-op | keeps a non-empty dir untouched (never recursive) and reports the names", async () => {
  await (() => {
      const t = mkRoot();
      mkdirSync(t.sub);
      expect(removeEmptyStageDir(t.root, t.sub, t.log)).toBe("removed");
      expect(removeEmptyStageDir(t.root, t.sub, t.log)).toBe("missing");
      expect(t.lines).toEqual([]);
    })();
  await (() => {
      const t = mkRoot();
      mkdirSync(join(t.sub, "nested"), { recursive: true });
      writeFileSync(join(t.sub, "a.xml"), "x");
      expect(removeEmptyStageDir(t.root, t.sub, t.log)).toBe("kept");
      expect(existsSync(join(t.sub, "a.xml"))).toBe(true);
      expect(t.lines[0]).toContain("stage dir kept");
    })();
}, 10000);
    it("a file that appears between the listing and the rmdir keeps the dir (ENOTEMPTY is not forced) | never removes the stage root or anything outside it", async () => {
  await (async () => {
      const t = mkRoot();
      mkdirSync(t.sub);
      const fs = await import("node:fs");
      vi.mocked(fs.rmdirSync).mockImplementationOnce(() => {
        writeFileSync(join(t.sub, "late.bin"), "x");
        throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
      });
      expect(removeEmptyStageDir(t.root, t.sub, t.log)).toBe("kept");
      expect(existsSync(join(t.sub, "late.bin"))).toBe(true);
      expect(t.lines[0]).toContain("late.bin");
    })();
  await (() => {
      const t = mkRoot();
      expect(removeEmptyStageDir(t.root, t.root, t.log)).toBe("failed");
      expect(existsSync(t.root)).toBe(true);
      const outside = mkdtempSync(join(tmpdir(), "outside-"));
      expect(removeEmptyStageDir(t.root, outside, t.log)).toBe("failed");
      expect(existsSync(outside)).toBe(true);
    })();
}, 10000);
    it("does not follow or remove a symlink", () => {
      const t = mkRoot();
      const target = mkdtempSync(join(tmpdir(), "linktarget-"));
      symlinkSync(target, t.sub);
      expect(removeEmptyStageDir(t.root, t.sub, t.log)).toBe("missing");
      expect(existsSync(target)).toBe(true);
    });
  });
});
