import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  advancePartReceipt, archivePrefixHash, decodePartReceipt, QUALIFIED_PART_RECEIPT_CAPABILITY,
  type ArchiveRef, type EnqueueRequest, type ObservationPolicy, type PartReceipt, type PartSubject, type ProcessJob, type ProcessReceipt,
} from "@drec/core";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import {
  holdUnjournaledNodeDispatch, prepareMasterUpload, recordNodeUploadDispatchCoverage, recordNodeUploadReceipt,
} from "../../packages/orchestrator/src/master-upload.js";
import { completeFromDispatch } from "../../packages/orchestrator/src/node-upload-complete.js";
import { createUploadQueuePoller } from "../../packages/orchestrator/src/node-upload-poll.js";
import {
  advanceUpload, ensureUploadPlan, uploadPlanCheckpoint, type UploadDispatch, type UploadInput, type UploadPlan,
} from "../../packages/orchestrator/src/node-upload-queue.js";
import { partOriginForPlan, qualifyNodeUpload } from "../../packages/orchestrator/src/node-upload-proof.js";
import { ownedNodeUploadState } from "../../packages/orchestrator/src/upload-finalization.js";
import { tryNodeSideUpload, type NodeSideUploadArgs } from "../../packages/orchestrator/src/node-side-upload.js";
import { DEFAULT_NODE_UPLOAD } from "../../packages/orchestrator/src/node-upload-config.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";

const KEY = "native-receipt-order";
const ARCHIVE: ArchiveRef = { targetId: "test-native", id: "test-archive" };
const ACCOUNT = { targetId: ARCHIVE.targetId, accountHash: "a".repeat(64) };
const POLICY: ObservationPolicy = { maxAttempts: 3, maxActiveMs: 1000, delaysMs: [0, 20] };
const opened: SyncLedger[] = [];
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const ledger of opened.splice(0)) ledger.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(count = 2, policy: UploadInput["observationPolicy"] = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-receipt-")));
  roots.push(root);
  const dbPath = join(root, "drec.db");
  const ledger = new SyncLedger(dbPath);
  opened.push(ledger);
  ledger.upsertPending(KEY);
  ledger.setState(KEY, "syncing");
  prepareMasterUpload(ledger, KEY);
  const files = Array.from({ length: count }, (_, offset) => {
    const file = join(root, "part-" + (offset + 1) + ".mp4");
    writeFileSync(file, "source-bytes");
    return file;
  });
  const input: UploadInput = {
    prep: { segments: files, stageDir: root, stem: "fixture", mergeSegments: false, segmentGroupSec: 1, minSegmentSec: 1, tsDirect: false },
    meta: { cookies: "fixture-credential", title: "Fixture", tid: 1, tag: "test", expectedDurationSec: count },
    owner: { streamKey: KEY }, observationPolicy: policy,
  };
  const plan = ensureUploadPlan(ledger, KEY, "fixture-node", input, 1, { partChain: true,
    qualified: { journalGeneration: JSON.parse(ledger.get(KEY)!.uploadJournal!).generation, capabilities: [QUALIFIED_PART_RECEIPT_CAPABILITY] } });
  const receipts = new Map<string, ProcessReceipt>([[plan.prepJobId, { jobId: plan.prepJobId, state: "done", outputs: files, leaseAlive: true }]]);
  const jobs = new Map<string, ProcessJob>();
  const requests: ProcessJob[][] = [];
  let loseAck = false;
  const transport: Transport = {
    id: plan.nodeId,
    procStatus: async ids => ids.flatMap(jobId => receipts.has(jobId) ? [structuredClone(receipts.get(jobId)!)] : []),
    enqueue: async request => {
      requests.push(structuredClone(request.jobs));
      for (const job of request.jobs) {
        if (jobs.has(job.jobId)) continue;
        jobs.set(job.jobId, structuredClone(job));
        const source = statSync(job.inputs[0]!);
        const directory = statSync(root);
        const partReceipt: PartReceipt = { version: 1, revision: 1, stage: "queued", policy: plan.partProof!.observationPolicy,
          subject: { jobId: job.jobId, index: job.seq!, origin: partOriginForPlan(plan), account: ACCOUNT,
            source: { path: job.inputs[0]!, root, rootDev: directory.dev, rootIno: directory.ino, ctimeMs: source.ctimeMs,
              fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } } } };
        receipts.set(job.jobId, { jobId: job.jobId, state: "pending", leaseAlive: true, partReceipt });
      }
      if (loseAck) { loseAck = false; throw new Error("Lost enqueue acknowledgement"); }
      return { v: 1, results: request.jobs.map(job => ({ jobId: job.jobId, state: "pending", partReceipt: receipts.get(job.jobId)!.partReceipt })) };
    },
  } as Transport;
  const current = (): UploadPlan => JSON.parse(ledger.getUploadPlan(KEY)!) as UploadPlan;
  const advance = async (): Promise<UploadDispatch> => {
    const checkpoint = uploadPlanCheckpoint(ledger, KEY, current());
    checkpoint.assertCurrent();
    return advanceUpload(transport, checkpoint.current(), { now: () => 1000, persist: checkpoint.persist });
  };
  const wrap = (partReceipt: PartReceipt, state: ProcessReceipt["state"]): ProcessReceipt => ({
    jobId: partReceipt.subject.jobId, state, leaseAlive: false, stateUpdatedAt: 1000 + partReceipt.revision,
    partReceipt,
    ...(partReceipt.stage === "submitted" && (partReceipt.submission.state === "accepted" || partReceipt.observation.state === "observed")
      ? { bv: ARCHIVE.id, targetState: { targetId: ARCHIVE.targetId, archiveId: ARCHIVE.id } } : {}),
  });
  const prepared = (receipt: PartReceipt): PartReceipt => advancePartReceipt(receipt, { kind: "prepared",
    nativePartKey: "native-" + receipt.subject.index, transferredBytes: receipt.subject.source.fp.size,
    transferSha256: createHash("sha256").update("source-bytes").digest("hex"), member: { title: "Part " + receipt.subject.index, description: "Frozen description" } });
  const submit = (receipt: PartReceipt, prefix: PartReceipt[], acceptance: "accepted" | "unknown" | "intent" = "accepted"): PartReceipt => {
    let next = prepared(receipt);
    const members: Parameters<typeof archivePrefixHash>[0][number][] = prefix.map(part => {
      if (part.stage !== "submitted") throw new Error("Invalid fixture prefix");
      return { subject: part.subject, nativePartKey: part.nativePartKey, ref: ARCHIVE, member: part.member, transferSha256: part.transferSha256 };
    });
    next = advancePartReceipt(next, { kind: "intent", intent: { archive: prefix.length ? ARCHIVE : null, startedAt: 1000,
      requiredPredecessors: members.map(part => part.nativePartKey), prefixHash: archivePrefixHash(members) } });
    if (acceptance !== "intent") next = advancePartReceipt(next, acceptance === "accepted"
      ? { kind: "accepted", ref: ARCHIVE, at: 1000 } : { kind: "unknown", reason: "Lost metadata response" });
    return next;
  };
  const observe = (receipt: PartReceipt): PartReceipt => {
    const reserved = advancePartReceipt(receipt, { kind: "reserve-observation-request", now: 1001 });
    if (reserved.stage !== "submitted") throw new Error("Invalid fixture observation");
    return advancePartReceipt(reserved, { kind: "observed", ref: ARCHIVE, account: ACCOUNT,
      nativePartKey: reserved.nativePartKey, at: 1002, activeMs: 1 });
  };
  const hold = (receipt: PartReceipt): PartReceipt => {
    const reserved = advancePartReceipt(receipt, { kind: "reserve-observation-request", now: 1001 });
    if (reserved.stage !== "submitted") throw new Error("Invalid fixture hold");
    return advancePartReceipt(reserved, { kind: "observation-hold", reason: "Selected observation budget exhausted", now: 1002 });
  };
  const chain = (acceptance: "accepted" | "unknown" | "intent" | "observed" = "accepted"): PartReceipt[] => {
    const result: PartReceipt[] = [];
    for (const jobId of current().uploadJobIds!) {
      let receipt = submit(receipts.get(jobId)!.partReceipt!, result, acceptance === "observed" ? "accepted" : acceptance);
      if (acceptance === "observed") receipt = observe(receipt);
      result.push(receipt);
    }
    return result;
  };
  const record = (parts: PartReceipt[], state: ProcessReceipt["state"] = "reconciling") => {
    const dispatch: UploadDispatch = { phase: state === "done" ? "part-chain" : "part-chain-waiting", receipts: parts.map(part => wrap(part, state)) };
    const coverage = recordNodeUploadDispatchCoverage(ledger, KEY, current(), dispatch, () => 2000);
    return { dispatch, coverage, held: holdUnjournaledNodeDispatch(dispatch, coverage) };
  };
  return { ledger, root, dbPath, files, input, plan, current, transport, receipts, jobs, requests, advance, wrap, prepared, submit, observe, hold, chain, record,
    loseAck: () => { loseAck = true; } };
}

describe("fresh versioned Hub enrollment", () => {
  it("normalizes producer policy case to explicit null before first enqueue (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, false, null] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async policy => {
    const env = fixture(1);
    delete env.input.observationPolicy;
    const separate = "new-order";
    env.ledger.upsertPending(separate);
    const plan = ensureUploadPlan(env.ledger, separate, "fixture-node", { ...env.input, observationPolicy: policy }, 1, { partChain: true,
      qualified: { journalGeneration: "existing-journal", capabilities: [QUALIFIED_PART_RECEIPT_CAPABILITY] } });
    expect(plan.partProof).toMatchObject({ version: 1, workflow: "whole-order", observationPolicy: null });
    expect(env.requests).toHaveLength(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("persists exact IDs and replayable jobs before enqueue, then pins original enrollment subjects", async () => {
    const env = fixture();
    const send = env.transport.enqueue!;
    env.transport.enqueue = vi.fn(async (request: EnqueueRequest) => {
      const stored = env.current();
      expect(stored.enrollment).toMatchObject({ attempted: true, jobs: request.jobs, subjects: [] });
      expect(stored.uploadJobIds).toEqual(request.jobs.map(job => job.jobId));
      expect(request.jobs[0]!.params).toMatchObject({ partReceiptVersion: 1, partWorkflow: "whole-order", observationPolicy: null,
        partOrigin: { kind: "hub", nodeId: env.plan.nodeId, journalGeneration: env.plan.partProof!.journalGeneration } });
      return send(request);
    });
    expect((await env.advance()).phase).toBe("part-chain-enqueued");
    expect(env.current().enrollment!.subjects).toHaveLength(2);
    expect(env.current().enrollment!.jobs).toEqual(env.requests[0]);
  });

  it("failed pre-enqueue persistence causes zero node writes", async () => {
    const env = fixture();
    vi.spyOn(env.ledger, "compareAndSetUploadPlan").mockImplementation(() => { throw new Error("disk full"); });
    await expect(env.advance()).rejects.toThrow("disk full");
    expect(env.requests).toHaveLength(0);
  });

  it("failed intent-to-enqueue persistence causes zero node writes", async () => {
    const env = fixture();
    const save = env.ledger.compareAndSetUploadPlan.bind(env.ledger);
    vi.spyOn(env.ledger, "compareAndSetUploadPlan").mockImplementation((key, previous, next) => {
      if (JSON.parse(next).enrollment?.attempted) throw new Error("attempt persistence failed");
      save(key, previous, next);
    });
    await expect(env.advance()).rejects.toThrow("attempt persistence failed");
    expect(env.current().enrollment!.attempted).toBe(false);
    expect(env.requests).toHaveLength(0);
  });

  it("lost plan ACK reuses persisted enrollment bytes before its first node request", async () => {
    const env = fixture();
    const save = env.ledger.compareAndSetUploadPlan.bind(env.ledger);
    let lose = true;
    vi.spyOn(env.ledger, "compareAndSetUploadPlan").mockImplementation((...args) => {
      save(...args);
      if (lose && JSON.parse(args[2]).enrollment?.attempted === false) { lose = false; throw new Error("Lost plan ACK"); }
    });
    await expect(env.advance()).rejects.toThrow("Lost plan ACK");
    expect(env.requests).toHaveLength(0);
    const originalJobs = structuredClone(env.current().enrollment!.jobs);
    await env.advance();
    expect(env.requests).toEqual([originalJobs]);
  });

  it("the actual node-side entry opts in only with pinned native capability and no new observer policy", async () => {
    const env = fixture(1);
    const db = new DatabaseSync(env.dbPath);
    try { db.prepare("UPDATE sync_jobs SET uploadPlan=NULL, uploadJournal=NULL WHERE streamKey=?").run(KEY); }
    finally { db.close(); }
    const enqueue = vi.fn(async (request: EnqueueRequest) => ({ v: 1 as const,
      results: request.jobs.map(job => ({ jobId: job.jobId, state: "pending" as const })) }));
    const transport = { id: env.plan.nodeId, enqueue, procStatus: async () => [],
      nodeCapabilities: async () => ({ biliup: true, cookies: true, diskFreeGB: 100,
        processors: ["biliup-queue", "upload-prep", "upload-part", QUALIFIED_PART_RECEIPT_CAPABILITY] }),
      listTasks: async () => ({ workerId: env.plan.nodeId, tasks: [] }) } as unknown as Transport;
    const member = { workerId: env.plan.nodeId, rec: { tsFiles: env.files, durationSec: 30 } };
    const args = { streamKey: KEY, ledger: env.ledger, transport, winner: member, winnerMembers: [member],
      members: [member], cfg: { stageDir: env.root, cookies: "fixture-cookie", uploadMode: "upload",
        steps: { nodeSideUpload: true, mergeSegments: false }, uploadMeta: { titleTemplate: "fixture", tag: "test", tid: 1 } },
      deps: { nodeUpload: { ...DEFAULT_NODE_UPLOAD, mode: "queue", partChain: true } }, jlog: vi.fn(), notify: vi.fn(),
    } as unknown as NodeSideUploadArgs;
    expect(await tryNodeSideUpload(args)).toMatchObject({ state: "syncing" });
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0]![0].jobs[0]!.kind).toBe("upload-prep");
    expect(env.current().partProof).toMatchObject({ version: 1, observationPolicy: null,
      journalGeneration: JSON.parse(env.ledger.get(KEY)!.uploadJournal!).generation });
    expect(await tryNodeSideUpload(args)).toMatchObject({ state: "syncing" });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("lost enqueue ACK recovers original rows and subjects without a second enqueue", async () => {
    const env = fixture();
    env.loseAck();
    await expect(env.advance()).rejects.toThrow("Lost enqueue acknowledgement");
    const submittedJobs = structuredClone(env.current().enrollment!.jobs);
    const reopened = new SyncLedger(env.dbPath);
    opened.push(reopened);
    const checkpoint = uploadPlanCheckpoint(reopened, KEY, JSON.parse(reopened.getUploadPlan(KEY)!));
    expect((await advanceUpload(env.transport, checkpoint.current(), { persist: checkpoint.persist })).phase).toBe("part-chain-waiting");
    expect(checkpoint.current().enrollment!.subjects).toHaveLength(2);
    expect(checkpoint.current().enrollment!.jobs).toEqual(submittedJobs);
    expect(env.requests).toHaveLength(1);
  });

  it("missing rows after uncertain enqueue never bind replacement bytes or mint a generation", async () => {
    const env = fixture();
    env.loseAck();
    await expect(env.advance()).rejects.toThrow();
    const original = env.ledger.getUploadPlan(KEY);
    env.receipts.clear();
    writeFileSync(env.files[0]!, "replacement!");
    expect(await env.advance()).toMatchObject({ phase: "blocked", reason: expect.stringContaining("never rebind") });
    expect(env.ledger.getUploadPlan(KEY)).toBe(original);
    expect(env.requests).toHaveLength(1);
  });

  it("preserves a valid sibling fact even when actual status recovery must hold a missing enrollment", async () => {
    const env = fixture();
    env.loseAck();
    await expect(env.advance()).rejects.toThrow();
    const first = env.current().uploadJobIds![0]!;
    const second = env.current().uploadJobIds![1]!;
    const accepted = env.submit(env.receipts.get(first)!.partReceipt!, []);
    env.receipts.set(first, env.wrap(accepted, "reconciling"));
    env.receipts.delete(second);
    const dispatch = await env.advance();
    expect(dispatch.phase).toBe("blocked");
    const coverage = recordNodeUploadDispatchCoverage(env.ledger, KEY, env.current(), dispatch);
    expect(coverage).toMatchObject({ complete: false, persistedJobIds: [first], uncoveredJobIds: [second] });
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).nodeReceipts[0].partReceipt).toEqual(accepted);
    expect(env.requests).toHaveLength(1);
  });

  it("pins the original account and source across later node reports", async () => {
    const env = fixture();
    await env.advance();
    const original = env.ledger.getUploadPlan(KEY);
    const jobId = env.current().uploadJobIds![0]!;
    const receipt = structuredClone(env.receipts.get(jobId)!.partReceipt!);
    const changed = { ...receipt, subject: { ...receipt.subject, account: { ...ACCOUNT, accountHash: "b".repeat(64) } } };
    env.receipts.set(jobId, env.wrap(changed, "pending"));
    expect(await env.advance()).toMatchObject({ phase: "blocked" });
    expect(env.ledger.getUploadPlan(KEY)).toBe(original);
    expect(env.files.every(file => existsSync(file))).toBe(true);
  });

  it("rejects a changed original source fingerprint even at the same path", async () => {
    const env = fixture(1);
    await env.advance();
    const jobId = env.current().uploadJobIds![0]!;
    const original = env.receipts.get(jobId)!.partReceipt!;
    const changed = { ...original, subject: { ...original.subject, source: { ...original.subject.source,
      fp: { ...original.subject.source.fp, ino: original.subject.source.fp.ino + 1 } } } };
    env.receipts.set(jobId, env.wrap(changed, "pending"));
    expect(await env.advance()).toMatchObject({ phase: "blocked" });
    expect(env.current().enrollment!.subjects[0]).toEqual(original.subject);
    expect(env.requests).toHaveLength(1);
  });

  it("does not upgrade an existing unversioned plan", () => {
    const env = fixture();
    const old = { ...env.plan };
    delete old.partProof;
    env.ledger.setUploadPlan(KEY, JSON.stringify(old));
    const loaded = ensureUploadPlan(env.ledger, KEY, env.plan.nodeId, env.input, 1, { partChain: true,
      qualified: { journalGeneration: env.plan.partProof!.journalGeneration, capabilities: [QUALIFIED_PART_RECEIPT_CAPABILITY] } });
    expect(loaded).not.toHaveProperty("partProof");
  });
});

describe("same-journal full native receipt revisions", () => {
  it("redacts real valid part proof when the Hub journal fails to commit", async () => {
    const env = fixture(1);
    await env.advance();
    const accepted = env.chain();
    expect(decodePartReceipt(accepted[0]).kind).toBe("qualified");
    vi.spyOn(env.ledger, "saveUploadJournal").mockImplementation(() => { throw new Error("Injected journal write failure"); });
    const { coverage, held } = env.record(accepted);
    expect(coverage).toMatchObject({ complete: false, persistedJobIds: [] });
    if (held.phase !== "part-chain-waiting") throw new Error("Unexpected fixture phase");
    expect(held.receipts[0]).not.toHaveProperty("partReceipt");
    expect(held.receipts[0]).not.toHaveProperty("targetState");
    expect(held.receipts[0]).not.toHaveProperty("bv");
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!)).not.toHaveProperty("nodeReceipts");
  });

  it("journals case without fabricating archive proof or completion (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["queued", "prepared", "intent", "accepted", "unknown"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async stage => {
    const env = fixture(1);
    await env.advance();
    const queued = env.receipts.get(env.current().uploadJobIds![0]!)!.partReceipt!;
    const part = stage === "queued" ? queued : stage === "prepared" ? env.prepared(queued) : env.submit(queued, [], stage);
    const { coverage, held } = env.record([part], stage === "queued" ? "pending" : "reconciling");
    expect(coverage.complete).toBe(true);
    const journal = JSON.parse(env.ledger.get(KEY)!.uploadJournal!);
    expect(journal.nodeReceipts[0].partReceipt).toEqual(part);
    expect(journal.nodeReceipts[0]).not.toHaveProperty("proof");
    completeFromDispatch(env.ledger, KEY, held, undefined, env.current());
    expect(env.ledger.get(KEY)).toMatchObject({ state: "syncing", bv: null });
    expect(env.ledger.doneParts(KEY, "plain").size).toBe(0);
    expect(env.files.every(file => existsSync(file))).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("accepts shuffled complete membership by ID, never by response position", async () => {
    const env = fixture(2, POLICY);
    await env.advance();
    const parts = env.chain("observed");
    const { coverage, held } = env.record([...parts].reverse(), "done");
    expect(coverage.complete).toBe(true);
    completeFromDispatch(env.ledger, KEY, held, undefined, env.current());
    expect(env.ledger.get(KEY)).toMatchObject({ state: "done", bv: ARCHIVE.id });
    expect(env.files.every(file => existsSync(file))).toBe(true);
  });

  it("holds case dispatch membership with per-job committed coverage (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "duplicate", "unexpected"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async defect => {
    const env = fixture(2, POLICY);
    await env.advance();
    const parts = env.chain("observed");
    const rows = parts.map(part => env.wrap(part, "done"));
    if (defect === "missing") rows.pop();
    if (defect === "duplicate") rows[1] = rows[0]!;
    if (defect === "unexpected") rows[1] = { ...rows[1]!, jobId: "unexpected-job" };
    const dispatch: UploadDispatch = { phase: "part-chain", receipts: rows };
    const coverage = recordNodeUploadDispatchCoverage(env.ledger, KEY, env.current(), dispatch);
    expect(coverage.complete).toBe(false);
    completeFromDispatch(env.ledger, KEY, holdUnjournaledNodeDispatch(dispatch, coverage), undefined, env.current());
    expect(env.ledger.get(KEY)!.state).toBe("syncing");
    expect(env.files.every(file => existsSync(file))).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("same revision and full payload is idempotent; stale or conflicting full payload holds", async () => {
    const env = fixture(1, POLICY);
    await env.advance();
    const accepted = env.chain()[0]!;
    expect(env.record([accepted]).coverage.complete).toBe(true);
    const original = env.ledger.get(KEY)!.uploadJournal;
    expect(env.record([accepted]).coverage.complete).toBe(true);
    expect(env.ledger.get(KEY)!.uploadJournal).toBe(original);
    const conflicting = { ...accepted, member: { title: "Changed payload", description: "Changed" } } as PartReceipt;
    expect(env.record([conflicting]).coverage.complete).toBe(false);
    const queued = env.receipts.get(accepted.subject.jobId)!.partReceipt!;
    expect(env.record([queued], "pending").coverage.complete).toBe(false);
    expect(env.ledger.get(KEY)!.uploadJournal).toBe(original);
  });

  it("lost journal ACK succeeds only on exact full plan and full journal readback", async () => {
    const env = fixture(1, POLICY);
    await env.advance();
    const save = env.ledger.saveUploadJournal.bind(env.ledger);
    vi.spyOn(env.ledger, "saveUploadJournal").mockImplementation((...args) => { save(...args); throw new Error("Lost journal ACK"); });
    const accepted = env.chain();
    expect(env.record(accepted).coverage.complete).toBe(true);
    const other = new SyncLedger(env.dbPath);
    opened.push(other);
    vi.spyOn(env.ledger, "saveUploadJournal").mockImplementation((...args) => {
      save(...args);
      const raw = other.get(KEY)!.uploadJournal!;
      other.saveUploadJournal(KEY, raw, JSON.stringify({ ...JSON.parse(raw), failure: { message: "Keep failure", code: "unknown", ambiguous: true } }));
      throw new Error("Concurrent journal changed after commit");
    });
    expect(env.record([env.observe(accepted[0]!)], "done").coverage.complete).toBe(false);
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).failure).toMatchObject({ message: "Keep failure" });
  });

  it("keeps a sibling checkpoint covered when another job fails journal CAS", async () => {
    const env = fixture();
    await env.advance();
    const parts = env.chain();
    const save = env.ledger.saveUploadJournal.bind(env.ledger);
    vi.spyOn(env.ledger, "saveUploadJournal").mockImplementation((...args) => {
      if (JSON.parse(args[2]).nodeReceipts.length === 2) throw new Error("Second write failed");
      save(...args);
    });
    const { coverage, held } = env.record(parts);
    expect(coverage).toMatchObject({ complete: false, persistedJobIds: [parts[0]!.subject.jobId] });
    if (held.phase !== "part-chain-waiting") throw new Error("Unexpected fixture phase");
    expect(held.receipts[0]!.partReceipt).toEqual(parts[0]);
    expect(held.receipts[1]).not.toHaveProperty("partReceipt");
  });
});

describe("atomic qualified Hub completion", () => {
  it("reopens SQLite and completes all bookkeeping once while retaining every source", async () => {
    const env = fixture(2, POLICY);
    await env.advance();
    const queued = [...env.receipts.values()].filter(row => row.partReceipt).map(row => row.partReceipt!);
    expect(env.record(queued, "pending").coverage.complete).toBe(true);
    expect(env.record(env.chain("observed"), "done").coverage.complete).toBe(true);
    const reopened = new SyncLedger(env.dbPath);
    opened.push(reopened);
    const row = reopened.get(KEY)!;
    const db = new DatabaseSync(env.dbPath);
    try {
      for (let iteration = 0; iteration < 2; iteration++) expect(reopened.completeNodeUpload(KEY, row.uploadPlan!, row.uploadJournal!)).toBe(true);
      expect(reopened.get(KEY)).toMatchObject({ state: "done", bv: ARCHIVE.id });
      expect([...reopened.doneParts(KEY, "plain")]).toEqual([0, 1]);
      expect(reopened.getNodeState(KEY, "node_upload")!.state).toBe("done");
      expect(reopened.getSteps(KEY).filter(step => step.step === "node_upload" && step.phase === "done")).toHaveLength(1);
      expect(db.prepare("SELECT COUNT(*) AS total FROM sync_job_events WHERE streamKey=? AND state='done'").get(KEY)).toMatchObject({ total: 1 });
      expect(env.files.every(file => existsSync(file))).toBe(true);
    } finally { db.close(); }
  });

  it("rejects concurrent case drift without partial bookkeeping (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["plan", "journal", "generation"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async authority => {
    const env = fixture(1, POLICY);
    await env.advance();
    env.record(env.chain("observed"), "done");
    const row = env.ledger.get(KEY)!;
    if (authority === "plan") env.ledger.setUploadPlan(KEY, JSON.stringify({ ...env.current(), nodeId: "replacement-node" }));
    else {
      const journal = JSON.parse(row.uploadJournal!);
      if (authority === "generation") journal.generation = "changed-generation";
      else journal.runId = "concurrent-run";
      env.ledger.saveUploadJournal(KEY, row.uploadJournal!, JSON.stringify(journal));
    }
    expect(env.ledger.completeNodeUpload(KEY, row.uploadPlan!, row.uploadJournal!)).toBe(false);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "syncing", bv: null });
    expect(env.ledger.doneParts(KEY, "plain").size).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rolls back BV, parts, events and node bookkeeping after an injected completion failure", async () => {
    const env = fixture(2, POLICY);
    await env.advance();
    env.record(env.chain("observed"), "done");
    const row = env.ledger.get(KEY)!;
    vi.spyOn(env.ledger, "logStep").mockImplementation(() => { throw new Error("Disk full writing completion event"); });
    expect(env.ledger.completeNodeUpload(KEY, row.uploadPlan!, row.uploadJournal!)).toBe(false);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "syncing", bv: null });
    expect(env.ledger.doneParts(KEY, "plain").size).toBe(0);
    expect(env.ledger.getNodeState(KEY, "node_upload")).toBeNull();
    expect(env.ledger.getSteps(KEY)).toEqual([]);
  });

  it("null observer acceptance and unknown intent stay queue-owned across finalization re-entry", async () => {
    const env = fixture(1);
    await env.advance();
    env.record(env.chain("unknown"));
    expect(ownedNodeUploadState(env.ledger, KEY)).toMatchObject({ state: "syncing" });
    expect(env.ledger.get(KEY)).toMatchObject({ state: "syncing", bv: null });
    expect(env.files.every(file => existsSync(file))).toBe(true);
  });

  it("polls with the actual newly pinned plan and atomically completes only committed observations", async () => {
    const env = fixture(1, POLICY);
    env.loseAck();
    await expect(env.advance()).rejects.toThrow();
    const part = env.chain("observed")[0]!;
    env.receipts.set(part.subject.jobId, env.wrap(part, "done"));
    const callback = vi.fn((key: string, plan: UploadPlan, dispatch: UploadDispatch) => completeFromDispatch(env.ledger, key, dispatch, undefined, plan));
    const poller = createUploadQueuePoller({ ledger: env.ledger, transports: () => new Map([[env.plan.nodeId, env.transport]]), unreachableAlertMs: 1000, onDispatch: callback });
    await poller.poll();
    expect(callback.mock.calls[0]![1].enrollment!.subjects).toHaveLength(1);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "done", bv: ARCHIVE.id });
    expect(env.requests).toHaveLength(1);
  });

  it("never qualifies a legacy receipt, mixed node, duplicate member, or altered frozen prefix", async () => {
    const env = fixture(2, POLICY);
    await env.advance();
    env.record(env.chain("observed"), "done");
    const planRaw = env.ledger.getUploadPlan(KEY)!;
    const journalRaw = env.ledger.get(KEY)!.uploadJournal!;
    expect(qualifyNodeUpload(planRaw, journalRaw)).not.toBeNull();
    for (const defect of ["legacy", "mixed-node", "duplicate", "prefix", "metadata"] as const) {
      const journal = JSON.parse(journalRaw);
      if (defect === "legacy") delete journal.nodeReceipts[0].partReceipt;
      if (defect === "mixed-node") journal.nodeReceipts[0].nodeId = "other-node";
      if (defect === "duplicate") journal.nodeReceipts[1] = journal.nodeReceipts[0];
      if (defect === "prefix") journal.nodeReceipts[1].partReceipt.intent.prefixHash = "b".repeat(64);
      if (defect === "metadata") journal.nodeReceipts[0].partReceipt.member.title = "Mutated replacement payload";
      expect(qualifyNodeUpload(planRaw, JSON.stringify(journal))).toBeNull();
    }
  });
});

describe("stopped orders keep their native receipts observed", () => {
  it("polls an enrolled qualified plan in needs_manual without enqueueing anything", async () => {
    const env = fixture(2, POLICY);
    const first = await env.advance();
    expect(first.phase).toBe("part-chain-enqueued");
    expect(env.current().enrollment?.attempted).toBe(true);
    expect(env.requests).toHaveLength(1);
    env.ledger.setState(KEY, "needs_manual", { error: "用户停止" });
    const stoppedAt = env.ledger.get(KEY)!.updatedAt;
    const callback = vi.fn((key: string, plan: UploadPlan, dispatch: UploadDispatch) => completeFromDispatch(env.ledger, key, dispatch, undefined, plan));
    const poller = createUploadQueuePoller({ ledger: env.ledger, transports: () => new Map([[env.plan.nodeId, env.transport]]), unreachableAlertMs: 1000, onDispatch: callback });
    await poller.poll();
    expect(env.requests).toHaveLength(1);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "needs_manual" });
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).nodeReceipts).toHaveLength(2);
    const afterFirstObservation = env.ledger.get(KEY)!.updatedAt;
    await poller.poll();
    expect(env.ledger.get(KEY)!.updatedAt).toBe(afterFirstObservation);
    for (const part of env.chain("observed")) env.receipts.set(part.subject.jobId, env.wrap(part, "done"));
    await poller.poll();
    expect(env.requests).toHaveLength(1);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "needs_manual" });
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).nodeReceipts
      .every((row: { partReceipt?: PartReceipt }) => row.partReceipt?.stage === "submitted" && row.partReceipt.observation.state === "observed")).toBe(true);
    const procStatus = env.transport.procStatus!;
    let settledPolls = 0;
    env.transport.procStatus = async (ids) => { settledPolls += 1; return procStatus(ids); };
    await poller.poll();
    expect(settledPolls).toBe(0);
  });

  it("does not poll a stopped plan whose parts hold observation permanently", async () => {
    const env = fixture(2, POLICY);
    await env.advance();
    env.ledger.setState(KEY, "needs_manual", { error: "用户停止" });
    const held = env.chain("accepted").map(part => env.hold(part));
    env.record(held, "reconciling");
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).nodeReceipts
      .every((row: { partReceipt?: PartReceipt }) => row.partReceipt?.observation.state === "held")).toBe(true);
    const procStatus = env.transport.procStatus!;
    let settledPolls = 0;
    env.transport.procStatus = async (ids) => { settledPolls += 1; return procStatus(ids); };
    const poller = createUploadQueuePoller({ ledger: env.ledger, transports: () => new Map([[env.plan.nodeId, env.transport]]), unreachableAlertMs: 1000 });
    await poller.poll();
    expect(settledPolls).toBe(0);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "needs_manual" });
  });

  it("does not poll a stopped plan that has not enrolled its parts (it could still enqueue)", async () => {
    const env = fixture(1, POLICY);
    env.ledger.setState(KEY, "needs_manual", { error: "用户停止" });
    const poller = createUploadQueuePoller({ ledger: env.ledger, transports: () => new Map([[env.plan.nodeId, env.transport]]), unreachableAlertMs: 1000 });
    await poller.poll();
    expect(env.requests).toHaveLength(0);
    expect(env.ledger.get(KEY)).toMatchObject({ state: "needs_manual" });
  });

  it("does not observe a stopped plan whose enrollment was attempted before subjects were persisted", async () => {
    const env = fixture(1, POLICY);
    await env.advance();
    const plan = env.current();
    env.ledger.setUploadPlan(KEY, JSON.stringify({ ...plan, enrollment: { ...plan.enrollment!, subjects: [] } }));
    env.ledger.setState(KEY, "needs_manual", { error: "用户停止" });
    const callback = vi.fn((key: string, plan: UploadPlan, dispatch: UploadDispatch) => completeFromDispatch(env.ledger, key, dispatch, undefined, plan));
    const poller = createUploadQueuePoller({ ledger: env.ledger, transports: () => new Map([[env.plan.nodeId, env.transport]]), unreachableAlertMs: 1000, onDispatch: callback });
    await poller.poll();
    expect(env.requests).toHaveLength(1);
    expect(callback).not.toHaveBeenCalled();
    expect(JSON.parse(env.ledger.get(KEY)!.uploadJournal!).nodeReceipts).toBeUndefined();
  });
});
