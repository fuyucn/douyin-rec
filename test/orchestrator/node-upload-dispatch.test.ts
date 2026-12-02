// plan 038 T15b: the master queue entry point (decide → persist plan → advance once; plan owns the order).
import { describe, it, expect, vi } from "vitest";
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnqueueRequest, EnqueueResponse, ProcessJob } from "@drec/core";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { tryQueueUpload, queueUploadInput } from "../../packages/orchestrator/src/node-upload-dispatch.js";
import { tryNodeSideUpload, type NodeSideUploadArgs } from "../../packages/orchestrator/src/node-side-upload.js";
import { DEFAULT_NODE_UPLOAD, type NodeUploadConfig } from "../../packages/orchestrator/src/node-upload-config.js";
import type { PipelineCfg } from "../../packages/orchestrator/src/pipeline.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";
import { UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";

const KEY = "douyin:1:2026-10-17";
const QUEUE: NodeUploadConfig = { ...DEFAULT_NODE_UPLOAD, mode: "queue" };
const cfg = {
  stageDir: "/master/stage", cookies: "/master/c.json", uploadMode: "upload", uploadPrivate: true, timeZone: "Asia/Shanghai",
  steps: { nodeSideUpload: true, mergeSegments: false }, minSegmentSec: 2,
  uploadMeta: { tag: "t", tid: 21, titleTemplate: "{name}_{date}", submissionTitleTemplate: "{title} 回放", partTitleTemplate: "P{part}" },
} as unknown as PipelineCfg;

function node(caps: string[] = ["upload-prep", "biliup", "biliup-queue"], rolling = 0) {
  const jobs: ProcessJob[] = [];
  return {
    jobs,
    t: {
      id: "n1",
      nodeCapabilities: async () => ({ biliup: true, cookies: true, diskFreeGB: 100, processors: caps }),
      nodePipeline: vi.fn(async () => ({ ok: true, bv: "BV1TEST" })),
      listTasks: async () => ({ workerId: "n1", tasks: Array.from({ length: rolling }, () => ({ rollingEffective: true, rollingUpload: true })).concat([{ rollingEffective: false, rollingUpload: false }]) }),
      enqueue: vi.fn(async (req: EnqueueRequest): Promise<EnqueueResponse> => {
        jobs.push(...req.jobs);
        return { v: 1, results: req.jobs.map((j) => ({ jobId: j.jobId, state: "pending" as const })) };
      }),
      procStatus: vi.fn<NonNullable<Transport["procStatus"]>>(async () => []),
    },
  };
}

function args(t: unknown, nodeUpload?: NodeUploadConfig, durationSec = 900): NodeSideUploadArgs {
  const ledger = new SyncLedger(join(mkdtempSync(join(tmpdir(), "nud-")), "j.db"));
  ledger.upsertPending(KEY);
  ledger.setState(KEY, "syncing"); // the pipeline is past select/sync when it reaches node-side upload
  const member = { workerId: "n1", rec: { tsFiles: ["/n/rec/a.ts", "/n/rec/b.ts"], durationSec } };
  return {
    streamKey: KEY, cfg, winner: member, winnerMembers: [member], transport: t as never, ledger,
    jlog: () => {}, notify: () => {}, deps: { nodeUpload } as never,
    earliest: { rec: { sessionBase: "主播_2026-10-17_20-00-00", startMs: Date.UTC(2026, 9, 17, 12), title: "夜聊" } },
  };
}

describe("tryQueueUpload", () => {
  it("default config is blocking: nothing is enqueued or persisted | queue mode without the node capability, or beside rolling upload, stays blocking", async () => {
  await (async () => {
    const n = node();
    const a = args(n.t);
    expect(await tryQueueUpload(a, ["biliup-queue"])).toBeNull();
    expect(n.t.enqueue).not.toHaveBeenCalled();
    expect(a.ledger.getUploadPlan(KEY)).toBeNull();
  })();
  await (async () => {
    expect(await tryQueueUpload(args(node(["biliup"]).t, QUEUE), ["biliup"])).toBeNull();
    const rolling = node(undefined, 1);
    expect(await tryQueueUpload(args(rolling.t, QUEUE), ["biliup-queue"])).toBeNull();
    expect(rolling.t.enqueue).not.toHaveBeenCalled();
  })();
}, 10000);

  it("unknown duration (no no-draft proof possible) stays blocking | queue: plan pinned to the winner, prep enqueued once, ledger state unchanged", async () => {
  await (async () => {
    const n = node();
    expect(await tryQueueUpload(args(n.t, QUEUE, 0), ["biliup-queue"])).toBeNull();
    expect(n.t.enqueue).not.toHaveBeenCalled();
  })();
  await (async () => {
    const n = node();
    const a = args(n.t, QUEUE);
    expect(await tryQueueUpload(a, ["biliup-queue"])).toEqual({ state: "syncing" });
    const plan = JSON.parse(a.ledger.getUploadPlan(KEY)!);
    expect(plan).toMatchObject({ v: 1, nodeId: "n1", orderKey: KEY });
    expect(n.jobs.map((j) => j.kind)).toEqual(["upload-prep"]);
    expect(n.jobs[0]!.inputs).toEqual(["/n/rec/a.ts", "/n/rec/b.ts"]);
  })();
}, 10000);

  it("records an already-existing node receipt during the initial advance | the v1 queue log keeps its original byte-for-byte shape", async () => {
  await (async () => {
    const n = node();
    n.t.procStatus = vi.fn(async (jobIds: string[]) => [{
      jobId: jobIds[1]!, state: "done" as const, bv: "BV1INITIAL", leaseAlive: true,
      targetState: { targetId: "bilibili-biliup", archiveId: "BV1INITIAL" },
    }]);
    const a = args(n.t, QUEUE);

    await expect(tryQueueUpload(a, ["biliup-queue"])).resolves.toEqual({ state: "needs_manual" });
    expect(JSON.parse(a.ledger.get(KEY)!.uploadJournal!)).toMatchObject({
      nodeReceipts: [{ nodeId: "n1", jobId: expect.any(String), planGeneration: 1, targetId: "bilibili-biliup", archiveId: "BV1INITIAL", proof: "accepted", state: "done" }],
    });
    expect(n.t.procStatus).toHaveBeenCalledTimes(1);
    expect(n.t.enqueue).not.toHaveBeenCalled();
  })();
  await (async () => {
    const n = node();
    const a = args(n.t, QUEUE);
    const logs: string[] = [];
    a.jlog = (m) => logs.push(m);
    await tryQueueUpload(a, ["biliup-queue"]);
    const plan = JSON.parse(a.ledger.getUploadPlan(KEY)!);
    expect(logs).toContain(`节点侧上传进入队列: node=n1 prep=${plan.prepJobId} biliup=${plan.biliupJobId}`);
  })();
}, 10000);

  it("partChain opts in only when the node advertises upload-part; otherwise the old v1 plan is used | qualified whole-order parts carry the explicitly selected observation policy (absent stays null)", async () => {
  await (async () => {
    const cap = node(["upload-prep", "biliup", "biliup-queue", "upload-part"]);
    const a = args(cap.t, { ...QUEUE, partChain: true });
    expect(await tryQueueUpload(a, ["biliup-queue", "upload-part"])).toEqual({ state: "syncing" });
    expect(JSON.parse(a.ledger.getUploadPlan(KEY)!)).toMatchObject({ v: 2, mode: "part-chain", uploadJobIds: [] });
    const old = node();
    const b = args(old.t, { ...QUEUE, partChain: true });
    expect(await tryQueueUpload(b, ["biliup-queue"])).toEqual({ state: "syncing" });
    expect(JSON.parse(b.ledger.getUploadPlan(KEY)!)).toMatchObject({ v: 1 });
  })();
  await (async () => {
    const caps = ["upload-prep", "biliup", "biliup-queue", "upload-part", "upload-part-receipt-v1"];
    const policy = { maxAttempts: 3, maxActiveMs: 120_000, delaysMs: [5_000, 15_000] };
    const cap = node(caps);
    const a = args(cap.t, { ...QUEUE, partChain: true, observationPolicy: policy });
    expect(await tryQueueUpload(a, caps)).toEqual({ state: "syncing" });
    expect(JSON.parse(a.ledger.getUploadPlan(KEY)!).partProof).toMatchObject({ version: 1, workflow: "whole-order", observationPolicy: policy });
    const noPolicy = node(caps);
    const b = args(noPolicy.t, { ...QUEUE, partChain: true });
    expect(await tryQueueUpload(b, caps)).toEqual({ state: "syncing" });
    expect(JSON.parse(b.ledger.getUploadPlan(KEY)!).partProof).toMatchObject({ observationPolicy: null });
  })();
}, 10000);

  it("tryNodeSideUpload: once a plan exists no blocking upload is ever started", async () => {
    const worker = node();
    const input = args(worker.t, QUEUE);
    const directory = mkdtempSync(join(tmpdir(), "nud-retained-"));
    const sources = [join(directory, "source-a.ts"), join(directory, "source-b.ts")];
    const xml = join(directory, "session.xml");
    const alias = join(directory, "source-alias.ts");
    sources.forEach((file, index) => writeFileSync(file, "original source " + index));
    writeFileSync(xml, "<i>retained danmu</i>");
    linkSync(sources[0]!, alias);
    const member = { ...input.winner, rec: { ...input.winner.rec, tsFiles: sources, xmlPath: xml } };
    input.winner = member;
    input.winnerMembers = [member];
    const image = () => [...sources, xml, alias].map((file) => {
      const metadata = lstatSync(file);
      return { file, bytes: readFileSync(file, "hex"), dev: metadata.dev, ino: metadata.ino, size: metadata.size, mtimeMs: metadata.mtimeMs };
    });
    const original = image();
    try {
      expect(await tryQueueUpload(input, ["biliup-queue"])).toEqual({ state: "syncing" });
      const plan = input.ledger.getUploadPlan(KEY);
      expect(plan).not.toBeNull();
      expect((await tryNodeSideUpload(input))?.state).toBe("needs_manual");
      expect(input.ledger.get(KEY)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD });
      const held = input.ledger.captureFinalizationSnapshot(KEY).image;
      expect((await tryNodeSideUpload({ ...input, deps: { nodeUpload: DEFAULT_NODE_UPLOAD } as never }))?.state).toBe("needs_manual");
      expect(input.ledger.captureFinalizationSnapshot(KEY).image).toBe(held);
      expect(input.ledger.getUploadPlan(KEY)).toBe(plan);
      expect(worker.t.nodePipeline).not.toHaveBeenCalled();
      expect(worker.t.enqueue).toHaveBeenCalledTimes(1);
      expect(worker.jobs).toHaveLength(1);
      expect(image()).toEqual(original);
    } finally {
      input.ledger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("queueUploadInput", () => {
  it("renders the submission title and carries the part-title template + context to the node | anchor name with emoji/dots: stem is sanitized, submission title keeps original chars (#171)", async () => {
  await (() => {
    const i = queueUploadInput(args(node().t, QUEUE));
    expect(i.meta).toMatchObject({ title: "夜聊 回放", public: false, expectedDurationSec: 900, partTitleTemplate: "P{part}" });
    expect(i.meta.titleCtx).toMatchObject({ liveTitle: "夜聊", timeZone: "Asia/Shanghai" });
    expect(i.prep).toMatchObject({ mergeSegments: false, minSegmentSec: 2, tsDirect: false });
  })();
  await (() => {
    const a = args(node().t, QUEUE);
    a.cfg = { ...cfg, uploadMeta: { ...cfg.uploadMeta, submissionTitleTemplate: undefined } } as PipelineCfg;
    a.earliest = { rec: { sessionBase: "主播🌟.喵_2026-10-17_20-00-00", startMs: Date.UTC(2026, 9, 17, 12) } } as never;
    const i = queueUploadInput(a);
    expect(i.prep.stem).toBe("主播-喵_2026-10-17");
    expect(i.meta.title).toBe("主播🌟.喵_2026-10-17");
  })();
}, 10000);
});
