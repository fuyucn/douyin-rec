// plan 046 PR5: master part-chain plan (v2), atomic upload-part enqueue and completion mapping.
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetProcessors, PART_KINDS, registerProcessor, rollingSidecarPathOf, type EnqueueRequest, type EnqueueResponse, type ProcessJob, type ProcessReceipt } from "@drec/core";
import { makeUploadPartProcessor } from "@drec/bilibili-upload";
import { makeCleanupPartProcessor } from "@drec/processors";
import { ProcRunner, type ProcJobRecord } from "@drec/proc-queue";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { advanceUpload, ensureUploadPlan, partJobIds, type BiliupMeta, type PrepSpec, type UploadInput } from "../../packages/orchestrator/src/node-upload-queue.js";
import { completeFromDispatch, mapUploadOutcome } from "../../packages/orchestrator/src/node-upload-complete.js";
import { createUploadQueuePoller } from "../../packages/orchestrator/src/node-upload-poll.js";
import { handleEnqueue, handleProcStatus } from "../../packages/app/src/node-enqueue.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";
import { prepareMasterUpload } from "../../packages/orchestrator/src/master-upload.js";
import { makeEnv, type Env } from "../proc-queue/helpers.js";

const KEY = "douyin:1:2026-10-17";
const dbPath = (): string => join(mkdtempSync(join(tmpdir(), "nuq5-")), "j.db");
const fresh = (): SyncLedger => { const l = new SyncLedger(dbPath()); l.upsertPending(KEY); return l; };
const prep: PrepSpec = {
  segments: ["/n/recordings/a.ts"], stageDir: "/n/stage/k", stem: "s",
  mergeSegments: true, segmentGroupSec: 3600, minSegmentSec: 2, tsDirect: false,
};
const meta: BiliupMeta = { cookies: "/n/c.json", title: "t", tid: 21, tag: "x", expectedDurationSec: 900 };
const input = (): UploadInput => ({ prep, meta, owner: { streamKey: KEY } });

function fakeNode(o: { rejectSecond?: boolean } = {}) {
  const receipts = new Map<string, ProcessReceipt>();
  const jobs: ProcessJob[] = [];
  const requests: EnqueueRequest[] = [];
  const n = {
    id: "n1",
    enqueue: vi.fn(async (req: EnqueueRequest): Promise<EnqueueResponse> => {
      requests.push(req);
      const results = req.jobs.map((job, i) => {
        if (o.rejectSecond && i === 1) return { jobId: job.jobId, state: "rejected" as const, error: "bad" };
        jobs.push(job);
        receipts.set(job.jobId, { jobId: job.jobId, state: "pending", leaseAlive: true });
        return { jobId: job.jobId, state: "pending" as const };
      });
      return { v: 1, results };
    }),
    procStatus: vi.fn(async (ids: string[]) => ids.map((id) => receipts.get(id)).filter(Boolean) as ProcessReceipt[]),
  };
  return { n: n as unknown as Transport, receipts, jobs, requests };
}

describe("part-chain plan (v2)", () => {
  it("enqueues every upload-part atomically after prep, persists deterministic ids, then holds historical all-done receipts", async () => {
    const l = fresh();
    const plan = ensureUploadPlan(l, KEY, "n1", input(), 1, { partChain: true });
    expect(plan).toMatchObject({ v: 2, mode: "part-chain", uploadJobIds: [] });
    const { n, receipts, jobs, requests } = fakeNode();
    const persist = (p: typeof plan): void => l.setUploadPlan(KEY, JSON.stringify(p));
    expect(await advanceUpload(n, plan, { now: () => 1000, persist })).toMatchObject({ phase: "prep-enqueued" });
    receipts.set(plan.prepJobId, { jobId: plan.prepJobId, state: "done", outputs: ["/n/stage/one.mp4", "/n/stage/two.mp4"], leaseAlive: true });
    const d = await advanceUpload(n, plan, { now: () => 2000, persist });
    expect(d.phase).toBe("part-chain-enqueued");
    expect(requests[1]?.batch).toBe(true);
    const parts = jobs.filter((j) => j.kind === "upload-part");
    expect(parts.map((j) => j.seq)).toEqual([1, 2]);
    expect(parts[0]?.params).toMatchObject({ partWorkflow: "whole-order", ctx: { index: 1, file: "/n/stage/one.mp4" } });
    expect(parts[1]?.params).toMatchObject({ ctx: { index: 2, file: "/n/stage/two.mp4" } });
    expect(parts.map((j) => j.jobId)).toEqual(partJobIds(KEY, 1, 2));
    const saved = JSON.parse(l.getUploadPlan(KEY)!) as typeof plan;
    expect(saved.uploadJobIds).toEqual(partJobIds(KEY, 1, 2));
    const ids = saved.uploadJobIds!;
    for (const id of ids) receipts.set(id, { jobId: id, state: "pending", leaseAlive: true });
    expect(ensureUploadPlan(l, KEY, "n1", input(), 1, { partChain: true })).toEqual(saved);
    await advanceUpload(n, saved, { now: () => 2500, persist });
    expect(requests).toHaveLength(2);
    receipts.set(ids[0]!, { jobId: ids[0]!, state: "done", bv: "BVa", leaseAlive: true }); // issue-guard: allow
    receipts.set(ids[1]!, { jobId: ids[1]!, state: "done", bv: "BVb", leaseAlive: true }); // issue-guard: allow
    const done = await advanceUpload(n, saved, { now: () => 3000, persist });
    expect(done.phase).toBe("part-chain");
    expect(mapUploadOutcome(done)).toEqual({ action: "needs_manual", reason: expect.stringContaining("qualified per-part observation") });
    expect(done).toMatchObject({ receipts: [{ bv: "BVa" }, { bv: "BVb" }] }); // issue-guard: allow
  });

  it("a rejected part rolls the whole batch back and does not persist upload ids", async () => {
    const l = fresh();
    const plan = ensureUploadPlan(l, KEY, "n1", input(), 1, { partChain: true });
    const { n, receipts } = fakeNode({ rejectSecond: true });
    receipts.set(plan.prepJobId, { jobId: plan.prepJobId, state: "done", outputs: ["/n/stage/one.mp4", "/n/stage/two.mp4"], leaseAlive: true });
    const d = await advanceUpload(n, plan, { now: () => 1000, persist: (p) => l.setUploadPlan(KEY, JSON.stringify(p)) });
    expect(d).toMatchObject({ phase: "part-chain-failed", state: "rejected" });
    expect((JSON.parse(l.getUploadPlan(KEY)!) as typeof plan).uploadJobIds).toEqual([]);
  });

  it("a historical done part holds even beside a rate-limited pending part; pending alone still waits", () => {
    expect(mapUploadOutcome({ phase: "part-chain-waiting", receipts: [
      { jobId: "a", state: "done", bv: "BVa", leaseAlive: true }, // issue-guard: allow
      { jobId: "b", state: "pending", notBefore: 1, leaseAlive: true },
    ] })).toEqual({ action: "needs_manual", reason: expect.stringContaining("qualified per-part observation") });
    expect(mapUploadOutcome({ phase: "part-chain-waiting", receipts: [{ jobId: "c", state: "pending", leaseAlive: true }] }))
      .toEqual({ action: "none" });
  });

  it("poller parses a persisted v2 plan after a master restart without duplicating part rows", async () => {
    const l = fresh();
    const plan = ensureUploadPlan(l, KEY, "n1", input(), 1, { partChain: true });
    const { n, receipts, requests } = fakeNode();
    receipts.set(plan.prepJobId, { jobId: plan.prepJobId, state: "done", outputs: ["/n/stage/only.mp4"], leaseAlive: true });
    const opts = { ledger: l, transports: () => new Map([["n1", n]]), unreachableAlertMs: 1e9 };
    await createUploadQueuePoller(opts).poll();
    expect(requests).toHaveLength(1);
    await createUploadQueuePoller(opts).poll();
    expect(requests).toHaveLength(1);
  });

  it("a permanent part enqueue error becomes a rejected receipt, not an endless transport retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "nuq5-enq-"));
    const stage = join(root, "stage", "s");
    mkdirSync(stage, { recursive: true });
    const good = join(stage, "one.mp4");
    writeFileSync(good, "x");
    const missing = join(stage, "missing.mp4");
    const l = fresh();
    const plan = ensureUploadPlan(l, KEY, "n1", input(), 1, { partChain: true });
    const n = {
      enqueue: async (req: EnqueueRequest): Promise<EnqueueResponse> => handleEnqueue(root, req, { remoteKinds: ["upload-part"] }),
      procStatus: async (ids: string[]): Promise<ProcessReceipt[]> => ids.includes(plan.prepJobId)
        ? [{ jobId: plan.prepJobId, state: "done", outputs: [good, missing], leaseAlive: true }] : [],
    } as unknown as Transport;
    const d = await advanceUpload(n, plan, { now: () => 1000, persist: (p) => l.setUploadPlan(KEY, JSON.stringify(p)) });
    expect(d).toMatchObject({ phase: "part-chain-failed", state: "rejected" });
    expect(mapUploadOutcome(d)).toMatchObject({ action: "needs_manual" });
    expect((JSON.parse(l.getUploadPlan(KEY)!) as typeof plan).uploadJobIds).toEqual([]);
  });

  it("failed and missing parts are conservative manual outcomes, never failed/retried", () => {
    expect(mapUploadOutcome({ phase: "part-chain-failed", state: "failed", error: "x" })).toMatchObject({ action: "needs_manual" });
    expect(mapUploadOutcome({ phase: "part-chain-failed", state: "missing", error: "lost" })).toMatchObject({ action: "needs_manual" });
    expect(mapUploadOutcome({ phase: "part-chain-enqueued", results: [{ jobId: "a", state: "rejected", error: "bad" }] }))
      .toMatchObject({ action: "needs_manual" });
  });
});

describe("real node SQLite admission through the existing master poller", () => {
  let environment: Env;
  let ledger: SyncLedger;
  const runners: ProcRunner[] = [];
  beforeEach(() => {
    _resetProcessors();
    environment = makeEnv();
    ledger = new SyncLedger(join(environment.root, "control.db"));
    ledger.upsertPending(KEY);
  });
  afterEach(async () => {
    for (const runner of runners.splice(0)) await runner.stop();
    ledger.close();
    vi.restoreAllMocks();
    _resetProcessors();
    environment.cleanup();
  });

  const inventory = (paths: string[]) => paths.map((path) => {
    const stat = lstatSync(path);
    return { path, bytes: readFileSync(path), dev: stat.dev, ino: stat.ino, size: stat.size,
      links: stat.nlink, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  });
  const facts = (row: ProcJobRecord | null) => row && ({ jobId: row.jobId, generation: row.generation,
    inputs: row.inputs, params: row.params, owner: row.owner, orderKey: row.orderKey, seq: row.seq,
    targetState: row.targetState, bv: row.bv, seasonState: row.seasonState, childPid: row.childPid,
    childPidStartedAt: row.childPidStartedAt, resultOutputs: row.resultOutputs });

  it.each([false, true])("historical done rows with allDone=%s stay manual through real SQLite master polling and restart", async (allDone) => {
    let store = environment.open();
    const files = [environment.file("old-one.mp4", "first-media"), environment.file("old-two.mp4", "second-media")];
    const aliases = files.map((file) => { const alias = file + ".upload"; linkSync(file, alias); return alias; });
    const beforeSources = inventory([...files, ...aliases]);
    const generation = 4;
    const plan = ensureUploadPlan(ledger, KEY, "n1", input(), generation, { partChain: true });
    plan.uploadJobIds = partJobIds(KEY, generation, files.length);
    ledger.setUploadPlan(KEY, JSON.stringify(plan));
    ledger.setBv(KEY, "MASTER-ARCHIVE");
    prepareMasterUpload(ledger, KEY);
    const journal = ledger.get(KEY)!.uploadJournal!;
    const jobs = files.map((file, offset) => {
      const index = offset + 1;
      const stat = lstatSync(file);
      const queued = environment.job("old-" + index + ".mp4", { inputs: [file], jobId: plan.uploadJobIds![offset]!,
        kind: PART_KINDS.upload, logicalKey: KEY + ":part:" + index, generation, orderKey: KEY, seq: index,
        params: { ...meta, partWorkflow: "whole-order", ctx: { v: 1, orderKey: KEY, index, file,
          fp: { size: stat.size, mtimeMs: stat.mtimeMs } } } });
      expect(store.enqueue(queued, { allowedRoots: [environment.root] })).toMatchObject({ state: "pending" });
      expect(store.setTargetState(queued.jobId, { targetId: "bilibili-upos", archiveId: "NODE-ARCHIVE", parts: index })).toBe(true);
      return queued;
    });
    expect(store.acquireLease(PART_KINDS.upload, "historical", { pid: process.pid }).acquired).toBe(true);
    for (const queued of jobs.slice(0, allDone ? 2 : 1)) {
      expect(store.claim({ kinds: [PART_KINDS.upload], owner: "historical" })?.jobId).toBe(queued.jobId);
      expect(store.finish(queued.jobId, "historical", { state: "done", outputs: queued.inputs, note: "historical ACK" })).toBe(true);
    }
    expect(store.releaseLease(PART_KINDS.upload, "historical")).toBe(true);
    const nodeRows = store.list({ kind: PART_KINDS.upload });
    expect(nodeRows.map((row) => row.state)).toEqual(allDone ? ["done", "done"] : ["done", "pending"]);
    store.close();
    store = environment.open();
    ledger.close();
    ledger = new SyncLedger(join(environment.root, "control.db"));
    const enqueue = vi.fn(async () => { throw new Error("historical receipts cannot authorize enqueue"); });
    const fallback = vi.fn(async () => { throw new Error("no blocking fallback"); });
    const status = vi.fn(async (ids: string[]) => handleProcStatus(environment.root, ids));
    const transport = { id: "n1", enqueue, procStatus: status, nodePipeline: fallback } as unknown as Transport;
    const notify = vi.fn();
    const poll = () => createUploadQueuePoller({ ledger, transports: () => new Map([["n1", transport]]),
      unreachableAlertMs: 0, notify, onDispatch: (key, _plan, dispatch) => completeFromDispatch(ledger, key, dispatch, notify) }).poll();
    await poll();
    expect(ledger.get(KEY)).toMatchObject({ state: "needs_manual", bv: "MASTER-ARCHIVE", uploadJournal: journal,
      error: expect.stringContaining("qualified per-part observation") });
    const heldMaster = ledger.get(KEY);
    expect(ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
    ledger.close();
    ledger = new SyncLedger(join(environment.root, "control.db"));
    await poll();
    expect(ledger.get(KEY)).toEqual(heldMaster);
    expect(ledger.getUploadPlan(KEY)).toBe(JSON.stringify(plan));
    expect(ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
    expect(store.list({ kind: PART_KINDS.upload })).toEqual(nodeRows);
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
    expect(store.list({ kind: "biliup" })).toEqual([]);
    expect(inventory([...files, ...aliases])).toEqual(beforeSources);
    expect(status).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each(["whole-order", "rolling", undefined].flatMap((workflow) => [false, true].flatMap((orphan) =>
    ["built-in", "extension"].map((processor) => ({ workflow, orphan, processor })))))(
    "workflow=$workflow orphan=$orphan processor=$processor holds without upload, fallback or cleanup after both restarts",
    async ({ workflow, orphan, processor }) => {
      let store = environment.open();
      const files = [1, 2].map((index) => environment.file("part-" + index + ".mp4", "original-media-" + index));
      const aliases = files.map((file) => { const alias = file + ".upload"; linkSync(file, alias); return alias; });
      const sidecars = files.map((file) => {
        const sidecar = rollingSidecarPathOf(file);
        writeFileSync(sidecar, JSON.stringify({ bv: "KNOWN-ARCHIVE", confirmed: [0], uploading: 1 }));
        return sidecar;
      });
      const paths = [...files, ...aliases, ...sidecars];
      const beforeSources = inventory(paths);
      const generation = 3;
      const plan = ensureUploadPlan(ledger, KEY, "n1", input(), generation, { partChain: true });
      plan.uploadJobIds = partJobIds(KEY, generation, files.length);
      ledger.setUploadPlan(KEY, JSON.stringify(plan));
      ledger.setBv(KEY, "KNOWN-ARCHIVE");
      prepareMasterUpload(ledger, KEY);
      const journal = ledger.get(KEY)!.uploadJournal!;
      expect(JSON.parse(journal)).toMatchObject({ version: 1, legacy: true, entries: [] });
      const jobs = files.map((file, offset) => {
        const index = offset + 1;
        const stat = lstatSync(file);
        const queued = environment.job("part-" + index + ".mp4", { jobId: plan.uploadJobIds![offset]!,
          kind: PART_KINDS.upload, logicalKey: KEY + ":part:" + index, generation, orderKey: KEY, seq: index,
          params: { ...(workflow === undefined ? {} : { partWorkflow: workflow }), ...meta, sidecarPath: sidecars[offset]!,
            ctx: { v: 1, orderKey: KEY, index, file, fp: { size: stat.size, mtimeMs: stat.mtimeMs } } } });
        expect(store.enqueue(queued, { allowedRoots: [environment.root] })).toEqual({ jobId: queued.jobId, state: "pending" });
        return queued;
      });
      const first = jobs[0]!, successor = jobs[1]!;
      const targetState = { targetId: "bilibili-upos", archiveId: "KNOWN-ARCHIVE", parts: 4, season: "pending" as const };
      expect(store.setTargetState(first.jobId, targetState)).toBe(true);
      const beforeFacts = jobs.map((queued) => facts(store.get(queued.jobId)));
      if (orphan) {
        expect(store.acquireLease(PART_KINDS.upload, "historical", { pid: process.pid }).acquired).toBe(true);
        expect(store.claim({ kinds: [PART_KINDS.upload], owner: "historical" })?.jobId).toBe(first.jobId);
        expect(store.releaseLease(PART_KINDS.upload, "historical")).toBe(true);
      }
      store.close();
      store = environment.open();
      const submit = vi.fn(async () => "must never submit");
      const builtin = makeUploadPartProcessor({ run: submit });
      const callbacks = {
        estimateDiskBytes: vi.fn(builtin.estimateDiskBytes),
        validate: vi.fn(processor === "built-in" ? builtin.validate : () => null),
        run: vi.fn(processor === "built-in" ? builtin.run : async () => ({ outputs: [], bv: "UNSAFE-ACK" })),
        recover: vi.fn(processor === "built-in" ? builtin.recover! : async () => "done" as const),
        verifyStopped: vi.fn(builtin.verifyStopped!),
      };
      registerProcessor({ ...builtin, ...callbacks });
      const unlink = vi.fn();
      const cleanup = makeCleanupPartProcessor({ allowedRoots: () => [environment.root], unlink });
      const cleanupRun = vi.fn(cleanup.run);
      registerProcessor({ ...cleanup, run: cleanupRun });
      const retry = vi.fn((_perform: () => void, _delay: number) => () => {});
      const alerts = vi.fn();
      const startRunner = (owner: string) => {
        const runner = new ProcRunner({ store, owner, timers: false, now: environment.now, diskMinGB: () => 0,
          alert: alerts, scheduleRetry: retry, chainAllowedRoots: [environment.root], shutdownWaitMs: 0, abortWaitMs: 0 });
        runners.push(runner);
        runner.start();
        runner.tick();
        return runner;
      };
      const runner = startRunner("proof-aware");
      await vi.waitFor(() => expect(store.get(first.jobId)?.state).toBe("uncertain"));
      expect(store.get(first.jobId)).toMatchObject({ attempts: 1, bv: "KNOWN-ARCHIVE", generation,
        error: expect.stringContaining(orphan ? "Legacy or malformed part proof requires manual review; source retained"
          : "qualified per-part observation") });
      expect(store.get(successor.jobId)).toMatchObject({ state: "cancelled", attempts: 0, error: expect.stringContaining("order-blocked") });
      expect(jobs.map((queued) => facts(store.get(queued.jobId)))).toEqual(beforeFacts);
      expect(store.targetState(first.jobId)).toEqual(targetState);
      const enqueue = vi.fn(async (request: EnqueueRequest) => handleEnqueue(environment.root, request, { remoteKinds: [PART_KINDS.upload] }));
      const fallback = vi.fn(async () => { throw new Error("no blocking fallback"); });
      const status = vi.fn(async (ids: string[]) => handleProcStatus(environment.root, ids));
      const transport = { id: "n1", enqueue, procStatus: status, nodePipeline: fallback } as unknown as Transport;
      const notify = vi.fn();
      const poll = () => createUploadQueuePoller({ ledger, transports: () => new Map([["n1", transport]]),
        unreachableAlertMs: 0, notify, onDispatch: (key, _plan, dispatch) => completeFromDispatch(ledger, key, dispatch, notify) }).poll();
      await poll();
      expect(status).toHaveBeenCalledTimes(1);
      expect(ledger.get(KEY)).toMatchObject({ state: "needs_manual", bv: "KNOWN-ARCHIVE", uploadJournal: journal,
        error: expect.stringContaining("upload-part chain uncertain") });
      expect(ledger.getUploadPlan(KEY)).toBe(JSON.stringify(plan));
      expect(ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
      expect(notify).toHaveBeenCalledTimes(1);
      const heldRows = jobs.map((queued) => store.get(queued.jobId));
      const heldMaster = ledger.get(KEY);
      await runner.stop();
      store.close();
      store = environment.open();
      ledger.close();
      ledger = new SyncLedger(join(environment.root, "control.db"));
      const restarted = startRunner("after-restart");
      await poll();
      await restarted.stop();
      expect(jobs.map((queued) => store.get(queued.jobId))).toEqual(heldRows);
      expect(ledger.get(KEY)).toEqual(heldMaster);
      expect(ledger.getUploadPlan(KEY)).toBe(JSON.stringify(plan));
      expect(ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
      expect(inventory(paths)).toEqual(beforeSources);
      expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
      expect(store.list({ kind: "biliup" })).toHaveLength(0);
      for (const callback of [...Object.values(callbacks), submit, enqueue, fallback, unlink, cleanupRun, retry]) {
        expect(callback).not.toHaveBeenCalled();
      }
      expect(alerts).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledTimes(1);
    });
});

