import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PART_KINDS, decodePartReceipt, fakeUploadTarget, qualifyObservedPart, rollingSidecarPathOf,
  type PartSubject, type ProcessJob, type RollingOrderStatus,
} from "@drec/core";
import type { ProcQueueStore } from "@drec/proc-queue";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { runPipeline, type PipelineDeps } from "../../packages/orchestrator/src/pipeline.js";
import { reconcileRolling } from "../../packages/orchestrator/src/rolling-reconcile.js";
import { advancesRollingProjection, observedProjection, readRollingProjection, type RollingProjection } from "../../packages/orchestrator/src/rolling-proof.js";
import type { Broadcast } from "../../packages/orchestrator/src/identity.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";
import { gate, makeEnv, type Env } from "../proc-queue/helpers.js";
import { archive, checkpoint, enroll, receiptOf, submit } from "../proc-queue/part-receipt-fixture.js";

const KEY = "douyin:test-room:2026-12-03";
const ORDER = "qualified-rolling-order";
const WORKER = "node-1";
const OWNER = "rolling-fixture";
let env: Env;
let store: ProcQueueStore;
let ledger: SyncLedger;

beforeEach(() => {
  env = makeEnv();
  store = env.open();
  ledger = new SyncLedger(env.dbPath);
  ledger.upsertPending(KEY);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected Hub network request"));
});
afterEach(() => {
  vi.restoreAllMocks();
  ledger.close();
  env.cleanup();
});

function observe(jobs: ProcessJob[]): void {
  for (const job of jobs) {
    const reserved = checkpoint(store, job.jobId, OWNER, { kind: "reserve-observation-request", now: env.now() });
    if (reserved.stage !== "submitted") throw new Error("Expected submitted receipt");
    const receipt = checkpoint(store, job.jobId, OWNER, {
      kind: "observed", ref: archive, account: reserved.subject.account,
      nativePartKey: reserved.nativePartKey, at: env.now(), activeMs: 1,
    });
    const proof = qualifyObservedPart(receipt, receipt.subject);
    if (!proof) throw new Error("Expected independently observed receipt");
    store.completeObservedAndChain(job.jobId, {
      owner: OWNER, attempts: store.get(job.jobId)!.attempts, expectedRevision: proof.revision,
    }, proof);
  }
}

function statusOf(jobs: ProcessJob[], closed = true): RollingOrderStatus {
  const sources = jobs.map((job, offset) => ({
    file: job.inputs[0]!, session: rollingSidecarPathOf(job.inputs[0]!), index: 0,
    jobId: job.jobId, seq: offset + 1, subject: receiptOf(store, job.jobId).subject,
  }));
  return {
    manifest: {
      v: 1, orderKey: ORDER, generation: 1, revision: 1, sources,
      sealedSessions: [...new Set(sources.map(source => source.session))], closed,
    },
    parts: jobs.map(job => ({ jobId: job.jobId, state: store.get(job.jobId)!.state, receipt: receiptOf(store, job.jobId) })),
  };
}

function makeOrder(options: { observed?: boolean; closed?: boolean; unknownLast?: boolean } = {}) {
  const jobs = [1, 2].map(index => enroll(env, store, index, { order: ORDER, workflow: "rolling" }));
  expect(store.acquireLease(PART_KINDS.upload, OWNER, { pid: process.pid }).acquired).toBe(true);
  for (const [offset, job] of jobs.entries()) {
    expect(store.claim({ kinds: [PART_KINDS.upload], owner: OWNER, accept: row => row.jobId === job.jobId })?.jobId).toBe(job.jobId);
    submit(store, job.jobId, OWNER, env.now(), !(options.unknownLast && offset === jobs.length - 1));
    store.settlePartExecution(job.jobId, {
      owner: OWNER, attempts: store.get(job.jobId)!.attempts, expectedRevision: receiptOf(store, job.jobId).revision,
    });
  }
  if (options.observed !== false && !options.unknownLast) observe(jobs);
  const status = statusOf(jobs, options.closed ?? true);
  for (const part of status.parts) expect(decodePartReceipt(part.receipt).kind).toBe("qualified");
  if (options.observed !== false && !options.unknownLast && options.closed !== false) {
    expect(observedProjection(projectionOf(status))).toEqual({ bv: archive.id });
  }
  return { jobs, status };
}

function projectionOf(status: RollingOrderStatus | null): RollingProjection {
  return { v: 1, kind: "rolling", workerId: WORKER, orderKey: ORDER, status };
}

function membersOf(status: RollingOrderStatus, retained = true): Broadcast["members"] {
  return status.manifest.sources.map((source, offset) => ({
    workerId: WORKER,
    rec: {
      roomSlug: "test-room", platform: "douyin", sessionBase: basename(source.session, ".rolling.json"),
      tsFiles: retained ? [source.file] : [], startMs: 1_000 + offset * 1_000,
      endMs: 2_000 + offset * 1_000, durationSec: 1, totalGapSec: 0,
      rolling: { queueProtocolVersion: 1, queueOrderKey: ORDER, bv: archive.id, confirmed: [0], ambiguous: [] },
    },
  }));
}

function harness(status: RollingOrderStatus | null, members: Broadcast["members"] = status ? membersOf(status) : []) {
  const rollingStatus = vi.fn<NonNullable<Transport["rollingStatus"]>>().mockResolvedValue(status);
  const pull = vi.fn<Transport["pull"]>().mockResolvedValue(undefined);
  const cleanup = vi.fn<NonNullable<Transport["cleanup"]>>().mockResolvedValue(undefined);
  const enqueue = vi.fn<NonNullable<Transport["enqueue"]>>().mockRejectedValue(new Error("Unexpected Hub queue submission"));
  const transport: Transport = {
    id: WORKER, rollingStatus, pull, cleanup, enqueue,
    listInventory: vi.fn(async () => ({ workerId: WORKER, recordings: [] })),
    isDone: vi.fn(async () => true), exists: vi.fn(async () => false),
  };
  const uploadPlain = vi.fn(async () => "BV" + "unexpected-hub-create");
  const appendGroup = vi.fn(async () => {});
  const upload = fakeUploadTarget({ uploadPlain, appendGroup });
  const create = vi.spyOn(upload, "create");
  const append = vi.spyOn(upload, "append");
  const notify = vi.fn();
  const jlog = vi.fn();
  const sh = vi.fn(async () => { throw new Error("Unexpected Hub command"); });
  const rmStage = vi.fn(async () => {});
  const countParts = vi.fn(async () => 2);
  const readParts = vi.fn(async () => null);
  const transforms = {
    remuxSegment: vi.fn(async () => { throw new Error("Unexpected Hub remux"); }),
    mergeSegments: vi.fn(async () => { throw new Error("Unexpected Hub merge"); }),
    burnSegment: vi.fn(async () => { throw new Error("Unexpected Hub burn"); }),
    segmentDuration: vi.fn(async () => 1),
    splitForUpload: vi.fn(async () => [] as string[]),
  };
  const deps: PipelineDeps = {
    ledger, transports: new Map([[WORKER, transport]]), upload, sh, rmStage, countParts, readParts, notify, ...transforms,
    cfg: {
      stageDir: join(env.root, "stage"), cleanMaxGapSec: 0, reconnectWindowMs: 0,
      cookies: join(env.root, "unused-cookies.json"), uploadMode: "upload", uploadMeta: { tag: "test", tid: 21 },
      steps: { burnDanmu: false, burnLivechat: false },
      cleanup: { stageSourceAfterMerge: true, sourceAfterDone: true, stageAfterDone: true },
    },
  };
  const broadcast: Broadcast = { streamKey: KEY, roomSlug: "test-room", platform: "douyin", startMs: 1_000, members };
  const assertNodeQueueUnchanged = async <T>(operation: () => Promise<T>): Promise<T> => {
    const before = structuredClone(store.list());
    const result = await operation();
    expect(store.list()).toEqual(before);
    return result;
  };
  const reconcile = () => assertNodeQueueUnchanged(() =>
    reconcileRolling({ streamKey: KEY, members, ledger, transports: deps.transports, notify, jlog }));
  const run = () => assertNodeQueueUnchanged(() => runPipeline(broadcast, deps));
  const noHubEffects = () => {
    for (const spy of [pull, cleanup, enqueue, create, append, uploadPlain, appendGroup, sh, rmStage, countParts, readParts,
      ...Object.values(transforms), globalThis.fetch]) expect(spy).not.toHaveBeenCalled();
    for (const file of status?.manifest.sources.map(source => source.file) ?? []) expect(existsSync(file)).toBe(true);
  };
  const incomplete = () => {
    expect(ledger.get(KEY)?.state).not.toBe("done");
    expect(ledger.get(KEY)?.bv ?? null).toBeNull();
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set());
    expect(ledger.getNodeStates(KEY).some(row => row.state === "done")).toBe(false);
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
    noHubEffects();
  };
  return { run, reconcile, rollingStatus, transport, deps, notify, noHubEffects, incomplete };
}

function rebindSecondPart(status: RollingOrderStatus, change: Partial<PartSubject["account"]>, archiveId = archive.id): void {
  const part = status.parts[1]!;
  const receipt = part.receipt!;
  if (receipt.stage !== "submitted" || receipt.submission.state !== "accepted" || receipt.observation.state !== "observed") {
    throw new Error("Expected observed accepted receipt");
  }
  const account = { ...receipt.subject.account, ...change };
  const ref = { targetId: account.targetId, id: archiveId };
  part.receipt = {
    ...receipt, subject: { ...receipt.subject, account },
    intent: { ...receipt.intent, archive: receipt.intent.archive ? ref : null },
    submission: { ...receipt.submission, ref }, observation: { ...receipt.observation, account, ref },
  };
  status.manifest.sources[1]!.subject = part.receipt.subject;
  expect(decodePartReceipt(part.receipt).kind).toBe("qualified");
  expect(qualifyObservedPart(part.receipt, part.receipt.subject)).not.toBeNull();
}

describe("closed native rolling completion", () => {
  it("commits exact observed receipts despite retained source files, without pulling or deleting them", async () => {
    const { status } = makeOrder();
    const context = harness(status);
    await expect(context.run()).resolves.toMatchObject({ state: "done", bv: archive.id, nodeRolling: true });
    expect(context.rollingStatus).toHaveBeenCalledWith(ORDER);
    expect(ledger.get(KEY)).toMatchObject({ state: "done", bv: archive.id });
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(status));
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([1, 2]));
    expect(ledger.getNodeStates(KEY)).toEqual([expect.objectContaining({ node: "node_upload", state: "done" })]);
    expect(ledger.getSteps(KEY)).toContainEqual(expect.objectContaining({ step: "node_upload", phase: "done" }));
    expect(context.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone", bv: archive.id }));
    context.noHubEffects();
  });

  it("publishes the projection, per-P checkpoints and done verdict in the same SQLite commit", async () => {
    const { status } = makeOrder();
    const context = harness(status);
    const observer = new DatabaseSync(env.dbPath);
    const markDone = ledger.markDone.bind(ledger);
    const checkpoint = vi.spyOn(ledger, "markDone").mockImplementation((streamKey, bv) => {
      expect(observer.prepare("SELECT state, bv, uploadJournal FROM sync_jobs WHERE streamKey=?").get(KEY))
        .toMatchObject({ state: "pending", bv: null, uploadJournal: JSON.stringify(projectionOf(null)) });
      for (const table of ["sync_parts", "sync_node_states"]) {
        expect(observer.prepare("SELECT count(*) AS total FROM " + table + " WHERE streamKey=?").get(KEY)).toMatchObject({ total: 0 });
      }
      expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([1, 2]));
      expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(status));
      return markDone(streamKey, bv);
    });
    try {
      await expect(context.run()).resolves.toMatchObject({ state: "done" });
      expect(checkpoint).toHaveBeenCalledTimes(1);
      expect(observer.prepare("SELECT state, bv FROM sync_jobs WHERE streamKey=?").get(KEY)).toMatchObject({ state: "done", bv: archive.id });
      expect(observer.prepare("SELECT count(*) AS total FROM sync_parts WHERE streamKey=?").get(KEY)).toMatchObject({ total: 2 });
      context.noHubEffects();
    } finally { observer.close(); }
  });

  it("rolls back every completion write when the final done transition fails", async () => {
    const { status } = makeOrder();
    const context = harness(status);
    const checkpoint = vi.spyOn(ledger, "markDone").mockReturnValue(false);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(null));
    expect(ledger.getNodeStates(KEY)).toEqual([]);
    expect(ledger.getSteps(KEY).filter(step => step.phase === "done")).toEqual([]);
    context.incomplete();
  });
});

const corruptions: Array<[string, (status: RollingOrderStatus) => void]> = [
  ["missing P", status => { status.parts.pop(); }],
  ["duplicate receipt", status => { status.parts[1] = structuredClone(status.parts[0]!); }],
  ["duplicate source", status => { status.manifest.sources[1] = structuredClone(status.manifest.sources[0]!); }],
  ["wrong generation", status => { status.manifest.generation += 1; }],
  ["foreign order", status => { status.manifest.orderKey = "foreign-order"; }],
  ["mismatched manifest subject", status => { status.manifest.sources[0]!.subject = status.parts[1]!.receipt!.subject; }],
  ["receipt attached to another P", status => { status.parts[0]!.receipt = status.parts[1]!.receipt; }],
  ["missing receipt", status => { delete status.parts[0]!.receipt; }],
  ["sequence gap", status => { status.manifest.sources[1]!.seq = 3; }],
  ["unsealed session", status => { status.manifest.sealedSessions.pop(); }],
  ["incomplete node state", status => { status.parts[1]!.state = "reconciling"; }],
];

describe("exact manifest and receipt identity", () => {
  it.each(corruptions)("never certifies a closed order with %s, even after files disappear from inventory", async (_name, corrupt) => {
    const { status: original } = makeOrder();
    const members = membersOf(original, false);
    const status = structuredClone(original);
    corrupt(status);
    expect(observedProjection(projectionOf(status))).toBeNull();
    const context = harness(status, members);
    expect((await context.run()).state).not.toBe("done");
    context.incomplete();
  });

  it.each(["account", "target", "archive"] as const)("rejects individually qualified observed receipts from a different %s", async kind => {
    const { status: original } = makeOrder();
    const status = structuredClone(original);
    rebindSecondPart(status, kind === "account" ? { accountHash: "b".repeat(64) }
      : kind === "target" ? { targetId: "another-target" } : {}, kind === "archive" ? "another-archive" : archive.id);
    expect(observedProjection(projectionOf(status))).toBeNull();
    const context = harness(status);
    expect((await context.run()).state).not.toBe("done");
    context.incomplete();
  });

  it("holds uncovered sessions on the authoritative node instead of ignoring their retained sources", async () => {
    const { status } = makeOrder();
    const members = membersOf(status);
    members.push({ ...members[0]!, rec: { ...members[0]!.rec, sessionBase: "uncovered-session",
      tsFiles: [env.file("uncovered-session.ts")], rolling: undefined } });
    const context = harness(status, members);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    context.incomplete();
  });

  it("does not confuse redundant recordings on another node with the exact writer's manifest", async () => {
    const { status } = makeOrder();
    const members = membersOf(status);
    members.push({ ...members[0]!, workerId: "node-2", rec: { ...members[0]!.rec, rolling: undefined } });
    const context = harness(status, members);
    await expect(context.run()).resolves.toMatchObject({ state: "done", bv: archive.id });
    context.noHubEffects();
  });

  it("holds multiple node/order writers without querying or replaying either order", async () => {
    const { status } = makeOrder();
    const members = membersOf(status);
    members.push({ ...members[0]!, workerId: "node-2" });
    const context = harness(status, members);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    expect(context.rollingStatus).not.toHaveBeenCalled();
    context.incomplete();
  });
});

describe("accepted work is not observed completion", () => {
  it("admits later accepted P without waiting for earlier observation, then reconciles without any Hub POST", async () => {
    const { jobs, status } = makeOrder({ observed: false });
    expect(status.parts.map(part => part.state)).toEqual(["reconciling", "reconciling"]);
    for (const part of status.parts) expect(part.receipt).toMatchObject({ stage: "submitted", submission: { state: "accepted" } });
    const context = harness(status);
    await expect(context.run()).resolves.toMatchObject({ state: "pending", nodeRolling: true });
    await expect(context.run()).resolves.toMatchObject({ state: "pending" });
    expect(ledger.get(KEY)?.state).toBe("pending");
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(status));
    context.incomplete();
    observe(jobs);
    const observed = statusOf(jobs);
    context.rollingStatus.mockResolvedValue(observed);
    await expect(context.run()).resolves.toMatchObject({ state: "done", bv: archive.id });
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([1, 2]));
    context.noHubEffects();
  });

  it("keeps a fully observed order pending until its manifest is closed", async () => {
    const { status } = makeOrder({ closed: false });
    const context = harness(status);
    await expect(context.run()).resolves.toMatchObject({ state: "pending" });
    expect(ledger.get(KEY)?.state).toBe("pending");
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(status));
    context.incomplete();
  });

  it.each(["failed", "uncertain", "cancelled", "missing"])("holds a %s node part without creating a Hub upload", async state => {
    const { status } = makeOrder({ observed: false });
    status.parts[1]!.state = state;
    const context = harness(status);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    context.incomplete();
  });

  it("retains a real unknown submission as manual evidence and never resubmits its durable intent", async () => {
    const { status } = makeOrder({ observed: false, unknownLast: true });
    expect(status.parts[1]!.receipt).toMatchObject({ stage: "submitted", submission: { state: "unknown" } });
    const context = harness(status);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    const held = ledger.get(KEY);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual" });
    expect(ledger.get(KEY)).toEqual(held);
    context.incomplete();
  });

  it("pins ownership before the RPC and waits pending when first admission has no manifest yet", async () => {
    const { status } = makeOrder({ observed: false });
    const context = harness(status);
    context.rollingStatus.mockImplementation(async () => {
      expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(null));
      expect(ledger.get(KEY)?.state).toBe("pending");
      return null;
    });
    await expect(context.run()).resolves.toMatchObject({ state: "pending", nodeRolling: true });
    await expect(context.run()).resolves.toMatchObject({ state: "pending", nodeRolling: true });
    expect(context.rollingStatus).toHaveBeenCalledTimes(2);
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(null));
    expect(context.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
    context.incomplete();
  });

  it("holds a missing pinned order after a qualified manifest was previously persisted", async () => {
    const { status } = makeOrder({ observed: false });
    expect(ledger.saveRollingProjection(ledger.captureFinalizationSnapshot(KEY), projectionOf(status))).toBe("pending");
    const context = harness(status);
    context.rollingStatus.mockResolvedValue(null);
    await expect(context.run()).resolves.toMatchObject({ state: "needs_manual", nodeRolling: true });
    expect(ledger.get(KEY)?.state).toBe("needs_manual");
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(status));
    context.incomplete();
  });

  it.each(["unsupported node", "unreachable node"])("does not fall back when the pinned receipt query reports %s", async failure => {
    const { status } = makeOrder({ observed: false });
    const context = harness(status);
    if (failure === "unsupported node") delete context.transport.rollingStatus;
    else context.rollingStatus.mockRejectedValue(new Error("Node unreachable"));
    await expect(context.run()).resolves.toMatchObject({ state: failure === "unreachable node" ? "pending" : "needs_manual" });
    expect(ledger.get(KEY)?.state).toBe(failure === "unreachable node" ? "pending" : "needs_manual");
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(null));
    context.incomplete();
  });

  it("waits for first native admission rather than selecting a whole-order uploader", async () => {
    const { status } = makeOrder({ observed: false });
    const members = membersOf(status);
    for (const member of members) member.rec.rolling = { queueProtocolVersion: 1 };
    const context = harness(status, members);
    await expect(context.run()).resolves.toMatchObject({ state: "pending" });
    expect(context.rollingStatus).not.toHaveBeenCalled();
    context.incomplete();
  });
});

describe("reconciliation authority survives awaits and restart", () => {
  it.each(["needs_manual", "done", "retrying"] as const)("does not overwrite a human %s change while receipt I/O is pending", async state => {
    const { status } = makeOrder();
    const context = harness(status);
    const response = gate<RollingOrderStatus | null>();
    const entered = gate();
    context.rollingStatus.mockImplementation(() => { entered.resolve(); return response.promise; });
    const running = context.run();
    await entered.promise;
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(null));
    if (state === "done") ledger.markDone(KEY, "BV" + "human-decision");
    else {
      ledger.setState(KEY, state, { error: "Human changed authority during receipt read" }, { force: true });
      if (state === "needs_manual") ledger.ackManual(KEY, "Do not replay");
    }
    expect(ledger.get(KEY)?.state).toBe(state);
    const image = {
      row: ledger.get(KEY), events: ledger.getEvents(KEY), steps: ledger.getSteps(KEY), nodes: ledger.getNodeStates(KEY),
      parts: ledger.doneParts(KEY, "plain"),
    };
    response.resolve(status);
    const result = await running;
    expect(result).toMatchObject({ state, nodeRolling: true });
    expect(result.bv ?? null).toBe(image.row?.bv ?? null);
    expect({
      row: ledger.get(KEY), events: ledger.getEvents(KEY), steps: ledger.getSteps(KEY), nodes: ledger.getNodeStates(KEY),
      parts: ledger.doneParts(KEY, "plain"),
    }).toEqual(image);
    expect(context.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
    context.noHubEffects();
  });

  it("queries the durable pinned node after restart even when inventory contains no members", async () => {
    const { jobs, status } = makeOrder({ observed: false });
    expect(ledger.saveRollingProjection(ledger.captureFinalizationSnapshot(KEY), projectionOf(status))).toBe("pending");
    ledger.close();
    ledger = new SyncLedger(env.dbPath);
    observe(jobs);
    const observed = statusOf(jobs);
    const context = harness(observed, []);
    const decoyStatus = vi.fn<NonNullable<Transport["rollingStatus"]>>().mockResolvedValue(null);
    context.deps.transports.set("node-2", { ...context.transport, id: "node-2", rollingStatus: decoyStatus });
    await expect(context.run()).resolves.toMatchObject({ state: "done", bv: archive.id });
    expect(context.rollingStatus).toHaveBeenCalledTimes(1);
    expect(context.rollingStatus).toHaveBeenCalledWith(ORDER);
    expect(decoyStatus).not.toHaveBeenCalled();
    expect(readRollingProjection(ledger.get(KEY)?.uploadJournal)).toEqual(projectionOf(observed));
    expect(ledger.doneParts(KEY, "plain")).toEqual(new Set([1, 2]));
    context.noHubEffects();
  });

  it("does not claim an ordinary broadcast without rolling evidence in either inventory or ledger", async () => {
    const context = harness(null);
    await expect(context.reconcile()).resolves.toBeNull();
    expect(ledger.get(KEY)?.state).toBe("pending");
    expect(context.rollingStatus).not.toHaveBeenCalled();
    context.noHubEffects();
  });
});

describe("rolling projection after an explicit pre-submit refusal", () => {
  it("accepts intent -> prepared -> retried intent without treating it as lost proof", () => {
    const job = enroll(env, store, 1, { order: ORDER, workflow: "rolling" });
    expect(store.acquireLease(PART_KINDS.upload, OWNER, { pid: process.pid }).acquired).toBe(true);
    expect(store.claim({ kinds: [PART_KINDS.upload], owner: OWNER, accept: row => row.jobId === job.jobId })?.jobId).toBe(job.jobId);
    checkpoint(store, job.jobId, OWNER, { kind: "prepared", nativePartKey: "native-retry",
      transferredBytes: receiptOf(store, job.jobId).subject.source.fp.size, transferSha256: "b".repeat(64),
      member: { title: "Part 1", description: "" } });
    const fence = store.writeFenceForPart(job.jobId)!;
    const intent = { archive: fence.ref, startedAt: env.now(), requiredPredecessors: fence.requiredPredecessors, prefixHash: fence.prefixHash };
    checkpoint(store, job.jobId, OWNER, { kind: "intent", intent });
    const before = projectionOf(statusOf([job]));
    checkpoint(store, job.jobId, OWNER, { kind: "rate-limited-before-submit" });
    expect(advancesRollingProjection(before, projectionOf(statusOf([job])))).toBe(true);
    checkpoint(store, job.jobId, OWNER, { kind: "intent", intent: { ...intent, startedAt: env.now() + 1 } });
    const retried = projectionOf(statusOf([job]));
    expect(advancesRollingProjection(before, retried)).toBe(true);
    const changed = structuredClone(statusOf([job]));
    (changed.parts[0]!.receipt as unknown as { intent: { prefixHash: string } }).intent.prefixHash = "c".repeat(64);
    expect(advancesRollingProjection(retried, projectionOf(changed))).toBe(false);
  });
});
