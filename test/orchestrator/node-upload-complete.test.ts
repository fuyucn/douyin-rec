// plan 038 T13c: queue observations -> ledger. Success needs a BV; everything else is needs_manual; no deletion.
import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NotifyEvent, ProcessReceipt } from "@drec/core";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { applyUploadOutcome, completeFromDispatch, mapUploadOutcome } from "../../packages/orchestrator/src/node-upload-complete.js";
import { createUploadQueuePoller } from "../../packages/orchestrator/src/node-upload-poll.js";
import { ensureUploadPlan, planJobIds, type UploadDispatch, type UploadInput } from "../../packages/orchestrator/src/node-upload-queue.js";
import { holdUnjournaledNodeDispatch, prepareMasterUpload, recordNodeUploadDispatch, recordNodeUploadDispatchCoverage, recordNodeUploadReceipt } from "../../packages/orchestrator/src/master-upload.js";
import type { UploadPlan } from "../../packages/orchestrator/src/node-upload-queue.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";
import { PART_GROUP_CANONICAL } from "../../packages/orchestrator/src/verify.js";

const KEY = "douyin:1:2026-10-17";
const BV = "BV1abcdefghi"; // issue-guard: allow (fake BV fixture)
const receipt = (over: Partial<ProcessReceipt>): ProcessReceipt => ({ jobId: "j", state: "done", leaseAlive: true, ...over });
const biliup = (over: Partial<ProcessReceipt>): UploadDispatch => ({ phase: "biliup", receipt: receipt(over) });

function uploadingLedger(dbPath = join(mkdtempSync(join(tmpdir(), "nuc-")), "j.db")): SyncLedger {
  const l = new SyncLedger(dbPath);
  l.upsertPending(KEY);
  l.setState(KEY, "syncing"); l.setState(KEY, "merging"); l.setState(KEY, "uploading");
  return l;
}

describe("mapUploadOutcome", () => {
  it("$phase does not promote historical part ACKs into completion or a BV checkpoint (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { phase: "part-chain-enqueued", results: [{ jobId: "part", state: "done" }] },
    { phase: "part-chain-waiting", receipts: [receipt({ state: "done", bv: BV }), receipt({ jobId: "pending", state: "pending" })] },
    { phase: "part-chain", receipts: [receipt({ state: "done", bv: BV })] },
  ] satisfies UploadDispatch[]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((dispatch) => {
    expect(mapUploadOutcome(dispatch)).toEqual({ action: "needs_manual", reason: expect.stringContaining("qualified per-part observation") });
    expect(mapUploadOutcome(dispatch)).not.toHaveProperty("bv");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("done with a BV remains unverified until qualified observation; done without a BV needs a human", () => {
    expect(mapUploadOutcome(biliup({ state: "done", bv: BV }))).toEqual({
      action: "needs_manual", reason: expect.stringContaining("no qualified per-part observation"),
    });
    expect(mapUploadOutcome(biliup({ state: "done" }))).toMatchObject({ action: "needs_manual", reason: expect.stringMatching(/without reporting a BV/) });
  });

  it("pending/running only checkpoints a known BV", () => {
    expect(mapUploadOutcome(biliup({ state: "running", bv: BV }))).toEqual({ action: "checkpoint", bv: BV });
    expect(mapUploadOutcome(biliup({ state: "pending" }))).toEqual({ action: "none" });
  });

  it("case needs a human and keeps the error, step and draft hint (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["failed", "uncertain", "cancelled"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((state) => {
    const o = mapUploadOutcome(biliup({ state, error: "boom", step: "submit", bv: BV }));
    expect(o).toMatchObject({ action: "needs_manual" });
    const reason = (o as { reason: string }).reason;
    expect(reason).toContain(state);
    expect(reason).toContain("boom");
    expect(reason).toContain("submit");
    expect(reason).toContain("recover-order --bv");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("prep failure, blocked prep and rejected/stale enqueues need a human; in-progress phases do nothing", () => {
    expect(mapUploadOutcome({ phase: "prep-failed", state: "failed", error: "x" })).toMatchObject({ action: "needs_manual", reason: expect.stringContaining("recover-order --prep") });
    expect(mapUploadOutcome({ phase: "blocked", reason: "no outputs" })).toEqual({ action: "needs_manual", reason: "no outputs" });
    expect(mapUploadOutcome({ phase: "biliup-enqueued", result: { jobId: "j", state: "rejected", error: "bad", existingState: "failed" } }))
      .toMatchObject({ action: "needs_manual", reason: expect.stringMatching(/rejected: bad.*existing row failed/) });
    expect(mapUploadOutcome({ phase: "prep-enqueued", result: { jobId: "j", state: "stale" } })).toMatchObject({ action: "needs_manual" });
    expect(mapUploadOutcome({ phase: "prep-enqueued", result: { jobId: "j", state: "pending" } })).toEqual({ action: "none" });
    expect(mapUploadOutcome({ phase: "prep-waiting", state: "running" })).toEqual({ action: "none" });
  });
});

describe("applyUploadOutcome", () => {
  it("a node's accepted BV does not mark the master order done", () => {
    const l = uploadingLedger();
    completeFromDispatch(l, KEY, biliup({ state: "done", bv: BV }));
    expect(l.get(KEY)).toMatchObject({ state: "needs_manual", error: expect.stringContaining("qualified per-part observation") });
  });

  it("failure maps to needs_manual (never failed) and notifies exactly once across repeated polls", () => {
    const l = uploadingLedger();
    const notify = vi.fn<(e: NotifyEvent) => void>();
    for (let i = 0; i < 3; i++) completeFromDispatch(l, KEY, biliup({ state: "uncertain", error: "submit unknown" }), notify);
    expect(l.get(KEY)).toMatchObject({ state: "needs_manual", error: expect.stringContaining("submit unknown") });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a checkpoint records the BV without changing state", () => {
    const l = uploadingLedger();
    applyUploadOutcome(l, KEY, { action: "checkpoint", bv: BV });
    expect(l.get(KEY)).toMatchObject({ state: "uploading", bv: BV });
  });
});

describe("queue completion never touches recordings", () => {
  it("does not promote a checkpoint from a stale persisted plan", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const oldPlan = {
      v: 1, nodeId: "n1", orderKey: KEY, generation: 1, prepJobId: "prep-1", biliupJobId: "upload-1", input: {},
    } as unknown as UploadPlan;
    const currentPlan = { ...oldPlan, generation: 2, prepJobId: "prep-2", biliupJobId: "upload-2" };
    l.setUploadPlan(KEY, JSON.stringify(currentPlan));
    const dispatch: UploadDispatch = { phase: "biliup", receipt: receipt({
      jobId: "upload-1", state: "running", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV },
    }) };

    expect(recordNodeUploadDispatch(l, KEY, oldPlan, dispatch)).toBe(false);
    completeFromDispatch(l, KEY, holdUnjournaledNodeDispatch(dispatch, false));
    expect(l.get(KEY)).toMatchObject({ state: "uploading", bv: null });
  });

  it("records target checkpoints from a part-chain dispatch in the same master journal", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 2, mode: "part-chain", nodeId: "n1", orderKey: KEY, generation: 3,
      prepJobId: "prep", biliupJobId: "", uploadJobIds: ["part-1", "part-2"], input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    expect(recordNodeUploadDispatch(l, KEY, plan, {
      phase: "part-chain-waiting", receipts: [
        receipt({ jobId: "part-1", state: "done", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 1 } }),
        receipt({ jobId: "part-2", state: "running", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 1 } }),
      ],
    }, () => 123)).toBe(true);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!)).toMatchObject({
      nodeReceipts: [
        { nodeId: "n1", jobId: "part-1", planGeneration: 3, targetId: "bilibili-biliup", archiveId: BV, state: "done" },
        { nodeId: "n1", jobId: "part-2", planGeneration: 3, targetId: "bilibili-biliup", archiveId: BV, state: "running" },
      ],
    });
  });

  it("matches part receipts by job id, not response position", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 2, mode: "part-chain", nodeId: "n1", orderKey: KEY, generation: 4,
      prepJobId: "prep", biliupJobId: "", uploadJobIds: ["part-1", "part-2"], input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    const dispatch: UploadDispatch = {
      phase: "part-chain-waiting",
      receipts: [
        receipt({ jobId: "part-2", state: "running", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 2 } }),
        receipt({ jobId: "part-1", state: "done", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 1 } }),
      ],
    };
    expect(recordNodeUploadDispatchCoverage(l, KEY, plan, dispatch, () => 123)).toMatchObject({
      complete: true, persistedJobIds: ["part-1", "part-2"], uncoveredJobIds: [],
    });
    expect(JSON.parse(l.get(KEY)!.uploadJournal!).nodeReceipts.map((r: { jobId: string }) => r.jobId))
      .toEqual(["part-1", "part-2"]);
  });

  it("persists a valid sibling when a later journal write fails, but holds the failed fact at handoff", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 2, mode: "part-chain", nodeId: "n1", orderKey: KEY, generation: 5,
      prepJobId: "prep", biliupJobId: "", uploadJobIds: ["part-1", "part-2"], input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    const save = l.saveUploadJournal.bind(l);
    let writes = 0;
    vi.spyOn(l, "saveUploadJournal").mockImplementation((...args) => {
      writes++;
      if (writes === 2) throw new Error("journal write failed");
      return save(...args);
    });
    const dispatch: UploadDispatch = {
      phase: "part-chain-waiting",
      receipts: [
        receipt({ jobId: "part-1", state: "done", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 1 } }),
        receipt({ jobId: "part-2", state: "done", bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: 2 } }),
      ],
    };
    const coverage = recordNodeUploadDispatchCoverage(l, KEY, plan, dispatch, () => 123);
    expect(coverage).toMatchObject({ complete: false, persistedJobIds: ["part-1"] });
    const held = holdUnjournaledNodeDispatch(dispatch, coverage);
    expect(held).toMatchObject({ phase: "part-chain-waiting", receipts: [
      { jobId: "part-1", bv: BV, targetState: { archiveId: BV } },
      { jobId: "part-2" },
    ] });
    expect(held).not.toMatchObject({ receipts: [{ jobId: "part-1", targetState: undefined }] });
    expect(JSON.parse(l.get(KEY)!.uploadJournal!).nodeReceipts).toMatchObject([{ jobId: "part-1" }]);
  });

  it("holds $name without forwarding an uncovered checkpoint (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { name: "unexpected id", receipts: ["part-1", "unexpected"] },
    { name: "missing id", receipts: ["part-1"] },
    { name: "duplicate id", receipts: ["part-1", "part-1"] },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((({ receipts: receiptIds }) => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 2, mode: "part-chain", nodeId: "n1", orderKey: KEY, generation: 6,
      prepJobId: "prep", biliupJobId: "", uploadJobIds: ["part-1", "part-2"], input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    const dispatch: UploadDispatch = {
      phase: "part-chain-waiting",
      receipts: receiptIds.map((jobId, index) => receipt({
        jobId, state: index === 0 ? "done" : "running", bv: BV,
        targetState: { targetId: "bilibili-biliup", archiveId: BV, parts: index + 1 },
      })),
    };
    const coverage = recordNodeUploadDispatchCoverage(l, KEY, plan, dispatch, () => 123);
    expect(coverage.complete).toBe(false);
    const held = holdUnjournaledNodeDispatch(dispatch, coverage);
    const heldReceipts = (held as Extract<UploadDispatch, { phase: "part-chain-waiting" }>).receipts;
    for (const r of heldReceipts.filter((r) => !coverage.persistedJobIds.includes(r.jobId))) {
      expect(r).not.toHaveProperty("bv");
      expect(r).not.toHaveProperty("targetState");
      expect(r).not.toHaveProperty("partReceipt");
    }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("accepts an all-valid dispatch replay without changing persisted coverage", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 2, mode: "part-chain", nodeId: "n1", orderKey: KEY, generation: 7,
      prepJobId: "prep", biliupJobId: "", uploadJobIds: ["part-1", "part-2"], input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    const dispatch: UploadDispatch = {
      phase: "part-chain-waiting",
      receipts: [
        receipt({ jobId: "part-1", state: "done", stateUpdatedAt: 10, bv: BV, targetState: { targetId: "bilibili-upos", archiveId: BV } }),
        receipt({ jobId: "part-2", state: "running", stateUpdatedAt: 20, bv: BV, targetState: { targetId: "bilibili-upos", archiveId: BV } }),
      ],
    };
    const first = recordNodeUploadDispatchCoverage(l, KEY, plan, dispatch, () => 123);
    const persisted = l.get(KEY)!.uploadJournal;
    const replay = recordNodeUploadDispatchCoverage(l, KEY, plan, dispatch, () => 456);
    expect(first.complete).toBe(true);
    expect(replay).toEqual(first);
    expect(l.get(KEY)!.uploadJournal).toBe(persisted);
  });

  it("does not let an out-of-order node snapshot downgrade a persisted terminal receipt", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 1, nodeId: "n1", orderKey: KEY, generation: 1, prepJobId: "prep", biliupJobId: "upload", input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    expect(recordNodeUploadReceipt(l, KEY, "n1", 1, "upload", receipt({
      jobId: "upload", state: "done", stateUpdatedAt: 200, bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV },
    }), 300)).toBe(true);
    expect(recordNodeUploadReceipt(l, KEY, "n1", 1, "upload", receipt({
      jobId: "upload", state: "running", stateUpdatedAt: 100, bv: BV, targetState: { targetId: "bilibili-biliup", archiveId: BV },
    }), 400)).toBe(false);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!)).toMatchObject({
      nodeReceipts: [{ state: "done", nodeStateUpdatedAt: 200, receivedAt: 300 }],
    });
  });

  it("accepts a failed-to-pending retry only with a newer node state timestamp", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const plan = {
      v: 1, nodeId: "n1", orderKey: KEY, generation: 1, prepJobId: "prep", biliupJobId: "upload", input: {},
    } as unknown as UploadPlan;
    l.setUploadPlan(KEY, JSON.stringify(plan));
    const accepted = (state: ProcessReceipt["state"], stateUpdatedAt: number) => recordNodeUploadReceipt(
      l, KEY, "n1", 1, "upload", receipt({ jobId: "upload", state, stateUpdatedAt, targetState: { targetId: "bilibili-biliup", archiveId: BV } }), stateUpdatedAt,
    );
    expect(accepted("failed", 200)).toBe(true);
    expect(accepted("pending", 100)).toBe(false);
    expect(accepted("pending", 300)).toBe(true);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!).nodeReceipts).toMatchObject([{ state: "pending", nodeStateUpdatedAt: 300 }]);
  });

  it("rejects malformed node receipt state and timestamp values", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    l.setUploadPlan(KEY, JSON.stringify({
      v: 1, nodeId: "n1", orderKey: KEY, generation: 1, prepJobId: "prep", biliupJobId: "upload", input: {},
    }));
    const base = { targetState: { targetId: "bilibili-biliup", archiveId: BV } };
    expect(recordNodeUploadReceipt(l, KEY, "n1", 1, "upload", receipt({ ...base, state: "invalid" as ProcessReceipt["state"] }))).toBe(false);
    expect(recordNodeUploadReceipt(l, KEY, "n1", 1, "upload", receipt({ ...base, stateUpdatedAt: Number.NaN }))).toBe(false);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!)).not.toHaveProperty("nodeReceipts");
  });

  it("rejects a receipt whose job id does not match the planned queue row", () => {
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    l.setUploadPlan(KEY, JSON.stringify({
      v: 1, nodeId: "n1", orderKey: KEY, generation: 1, prepJobId: "prep", biliupJobId: "upload", input: {},
    }));
    expect(recordNodeUploadReceipt(l, KEY, "n1", 1, "upload", receipt({
      jobId: "other-upload", state: "done", bv: BV,
      targetState: { targetId: "bilibili-biliup", archiveId: BV },
    }))).toBe(false);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!)).not.toHaveProperty("nodeReceipts");
  });

  it("poller -> accepted node receipt holds the master order and source until observation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nuc-rec-"));
    const rec = join(dir, "a.ts");
    writeFileSync(rec, "x");
    const l = uploadingLedger();
    prepareMasterUpload(l, KEY);
    const input: UploadInput = {
      prep: { segments: [rec], stageDir: join(dir, "stage"), stem: "s", mergeSegments: true, segmentGroupSec: 0, minSegmentSec: 2, tsDirect: false },
      meta: { cookies: "/c.json", title: "t", tid: 21, tag: "x", expectedDurationSec: 60 },
      owner: { streamKey: KEY },
    };
    const plan = ensureUploadPlan(l, KEY, "n1", input);
    const ids = planJobIds(KEY, 1);
    const calls: string[] = [];
    const t = {
      id: "n1",
      procStatus: async (): Promise<ProcessReceipt[]> => {
        calls.push("procStatus");
        return [receipt({ jobId: ids.biliupJobId, state: "done", bv: BV,
          targetState: { targetId: "bilibili-biliup", archiveId: BV } })];
      },
      enqueue: async () => { calls.push("enqueue"); return { v: 1 as const, results: [] }; },
      pull: async () => { calls.push("pull"); },
      abortNodePipeline: async () => { calls.push("abort"); return { aborted: true }; },
    } as unknown as Transport;
    const poller = createUploadQueuePoller({
      ledger: l, transports: () => new Map([["n1", t]]), unreachableAlertMs: 1e9,
      onDispatch: (key, _plan, dispatch) => completeFromDispatch(l, key, dispatch),
    });
    await poller.poll();
    expect(plan.nodeId).toBe("n1");
    expect(l.get(KEY)).toMatchObject({ state: "needs_manual", error: expect.stringContaining("qualified per-part observation") });
    expect(existsSync(rec)).toBe(true);
    expect(calls).toEqual(["procStatus"]);
    expect(JSON.parse(l.get(KEY)!.uploadJournal!).nodeReceipts).toEqual([expect.objectContaining({
      nodeId: "n1", jobId: ids.biliupJobId, planGeneration: 1, targetId: "bilibili-biliup", archiveId: BV, proof: "accepted",
    })]);
  });
});

describe("node receipt journal CAS", () => {
  const opened = new Set<SyncLedger>();
  const conflictingBv = BV.replace("a", "z");

  afterEach(() => {
    vi.restoreAllMocks();
    for (const ledger of opened) ledger.close();
    opened.clear();
  });

  function fixture() {
    const dbPath = join(mkdtempSync(join(tmpdir(), "nuc-cas-")), "j.db");
    const ledger = uploadingLedger(dbPath);
    opened.add(ledger);
    prepareMasterUpload(ledger, KEY);
    const input: UploadInput = {
      prep: { segments: ["/recording.ts"], stageDir: "/stage", stem: "s", mergeSegments: true, segmentGroupSec: 0, minSegmentSec: 2, tsDirect: false },
      meta: { cookies: "/c.json", title: "t", tid: 21, tag: "x", expectedDurationSec: 60 },
      owner: { streamKey: KEY },
    };
    const plan = ensureUploadPlan(ledger, KEY, "receipt-node", input, 7);
    const nodeReceipt = receipt({
      jobId: plan.biliupJobId, state: "running", stateUpdatedAt: 200, bv: BV,
      targetState: { targetId: "node-receipt-target", archiveId: BV, parts: 3 },
    });
    const concurrent = new SyncLedger(dbPath);
    opened.add(concurrent);
    return { ledger, concurrent, dbPath, plan, nodeReceipt };
  }

  it("commits the actual receipt and known BV in the existing journal transaction without completing parts", () => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    const previous = ledger.get(KEY)!.uploadJournal!;
    const save = ledger.saveUploadJournal.bind(ledger);
    let committed: ReturnType<SyncLedger["get"]> | undefined = undefined;
    const journalWrite = vi.spyOn(ledger, "saveUploadJournal").mockImplementation((...args) => {
      save(...args);
      committed = concurrent.get(KEY);
    });
    const markPartDone = vi.spyOn(ledger, "markPartDone");
    const markDone = vi.spyOn(ledger, "markDone");

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(true);
    expect(journalWrite).toHaveBeenCalledTimes(1);
    expect(journalWrite.mock.calls[0]![1]).toBe(previous);
    expect(journalWrite.mock.calls[0]![3]).toMatchObject({ bv: BV, indices: [] });
    expect(committed).toMatchObject({ state: "uploading", bv: BV, uploadJournal: journalWrite.mock.calls[0]![2] });
    expect(JSON.parse(committed!.uploadJournal!)).toMatchObject({
      entries: [], nodeReceipts: [{
        nodeId: plan.nodeId, jobId: plan.biliupJobId, planGeneration: 7,
        targetId: "node-receipt-target", archiveId: BV, proof: "accepted",
        state: "running", nodeStateUpdatedAt: 200, receivedAt: 300,
      }],
    });
    expect(markPartDone).not.toHaveBeenCalled();
    expect(markDone).not.toHaveBeenCalled();
    for (const group of Object.values(PART_GROUP_CANONICAL)) expect(concurrent.doneParts(KEY, group).size).toBe(0);
  });

  it("rejects a $name mutation by another connection between the read and journal CAS (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { name: "node identity", change: (plan: UploadPlan) => JSON.stringify({ ...plan, nodeId: "other-node" }) },
    { name: "generation", change: (plan: UploadPlan) => JSON.stringify({ ...plan, generation: plan.generation + 1 }) },
    { name: "order identity", change: (plan: UploadPlan) => JSON.stringify({ ...plan, orderKey: KEY + ":other" }) },
    { name: "prep job only", change: (plan: UploadPlan) => JSON.stringify({ ...plan, prepJobId: "other-prep" }) },
    { name: "upload job identity", change: (plan: UploadPlan) => JSON.stringify({ ...plan, biliupJobId: "other-upload" }) },
    { name: "upload membership", change: (plan: UploadPlan) => JSON.stringify({ ...plan, uploadJobIds: ["other-part"] }) },
    { name: "input metadata only", change: (plan: UploadPlan) => JSON.stringify({ ...plan, input: { ...plan.input, meta: { ...plan.input.meta, title: "changed" } } }) },
    { name: "serialized plan image only", change: (plan: UploadPlan) => JSON.stringify(plan, null, 2) },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((({ change }) => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    const previous = ledger.get(KEY)!.uploadJournal!;
    const changedPlan = change(plan);
    const save = ledger.saveUploadJournal.bind(ledger);
    const journalWrite = vi.spyOn(ledger, "saveUploadJournal").mockImplementation((...args) => {
      concurrent.setUploadPlan(KEY, changedPlan);
      save(...args);
    });

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(false);
    expect(journalWrite).toHaveBeenCalledTimes(1);
    expect(concurrent.get(KEY)).toMatchObject({ state: "uploading", uploadJournal: previous, bv: null, uploadPlan: changedPlan });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects a conflicting existing BV written case without changing the journal (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["before read", "before CAS"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((timing) => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    const previous = ledger.get(KEY)!.uploadJournal!;
    if (timing === "before read") concurrent.setBv(KEY, conflictingBv);
    const save = ledger.saveUploadJournal.bind(ledger);
    const journalWrite = vi.spyOn(ledger, "saveUploadJournal").mockImplementation((...args) => {
      if (timing === "before CAS") concurrent.setBv(KEY, conflictingBv);
      save(...args);
    });

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(false);
    if (timing === "before CAS") expect(journalWrite).toHaveBeenCalledTimes(1);
    expect(concurrent.get(KEY)).toMatchObject({ state: "uploading", uploadJournal: previous, bv: conflictingBv });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("accepts lost-ACK readback only for an exact current plan, BV and receipt: case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["exact", "changed plan", "changed BV", "missing BV", "changed receipt"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((readback) => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    const save = ledger.saveUploadJournal.bind(ledger);
    let persisted: ReturnType<SyncLedger["get"]> | undefined = undefined;
    const journalWrite = vi.spyOn(ledger, "saveUploadJournal").mockImplementation((...args) => {
      save(...args);
      if (readback === "changed plan") concurrent.setUploadPlan(KEY, JSON.stringify({ ...plan, prepJobId: "other-prep" }));
      if (readback === "changed BV") concurrent.setBv(KEY, conflictingBv);
      if (readback === "missing BV") concurrent.setBv(KEY, "");
      if (readback === "changed receipt") {
        const journal = JSON.parse(args[2]);
        journal.nodeReceipts[0].nodeStateUpdatedAt += 1;
        concurrent.saveUploadJournal(KEY, args[2], JSON.stringify(journal));
      }
      persisted = concurrent.get(KEY);
      throw new Error("journal commit acknowledgment lost");
    });

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(readback === "exact");
    expect(journalWrite).toHaveBeenCalledTimes(1);
    expect(ledger.get(KEY)).toEqual(persisted);
    const expectedBv = readback === "missing BV" ? "" : readback === "changed BV" ? conflictingBv : BV;
    expect(persisted).toMatchObject({ state: "uploading", bv: expectedBv });
    expect(JSON.parse(persisted!.uploadJournal!).nodeReceipts).toMatchObject([{ archiveId: BV, proof: "accepted", state: "running" }]);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains the persisted node timestamp on a timestamp-less same-state replay and rejects a later stale snapshot", () => {
    const { ledger, plan, nodeReceipt } = fixture();
    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(true);
    const persisted = ledger.get(KEY)!.uploadJournal!;

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, {
      ...nodeReceipt, stateUpdatedAt: undefined,
    }, 400)).toBe(true);
    expect(ledger.get(KEY)!.uploadJournal).toBe(persisted);
    expect(JSON.parse(persisted).nodeReceipts).toMatchObject([{ nodeStateUpdatedAt: 200, receivedAt: 300 }]);
    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, {
      ...nodeReceipt, stateUpdatedAt: 100,
    }, 500)).toBe(false);
    expect(ledger.get(KEY)!.uploadJournal).toBe(persisted);
  });

  it("rechecks the plan atomically for an idempotent receipt replay", () => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 300)).toBe(true);
    const persistedJournal = ledger.get(KEY)!.uploadJournal;
    const changedPlan = JSON.stringify({ ...plan, prepJobId: "replacement-prep" });
    const get = ledger.get.bind(ledger);
    vi.spyOn(ledger, "get").mockImplementation((key) => {
      concurrent.setUploadPlan(KEY, changedPlan);
      return get(key);
    });

    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, nodeReceipt, 400)).toBe(false);
    expect(ledger.getUploadPlan(KEY)).toBe(changedPlan);
    expect(ledger.get(KEY)!.uploadJournal).toBe(persistedJournal);
    expect(ledger.get(KEY)!.bv).toBe(BV);
  });

  it("does not let the poller completion callback checkpoint a BV after a real journal CAS failure", async () => {
    const { ledger, concurrent, plan, nodeReceipt } = fixture();
    const previous = ledger.get(KEY)!.uploadJournal!;
    const competing = JSON.stringify({ ...JSON.parse(previous), runId: "competing-run" });
    const save = ledger.saveUploadJournal.bind(ledger);
    const journalWrite = vi.spyOn(ledger, "saveUploadJournal").mockImplementation((...args) => {
      concurrent.saveUploadJournal(KEY, previous, competing);
      save(...args);
    });
    const setBv = vi.spyOn(ledger, "setBv");
    const enqueue = vi.fn(async () => ({ v: 1 as const, results: [] }));
    const transport = { id: plan.nodeId, procStatus: vi.fn(async () => [nodeReceipt]), enqueue } as unknown as Transport;
    const onDispatch = vi.fn((key: string, _plan: UploadPlan, dispatch: UploadDispatch) => completeFromDispatch(ledger, key, dispatch));
    const poller = createUploadQueuePoller({
      ledger, transports: () => new Map([[plan.nodeId, transport]]), unreachableAlertMs: 1e9, onDispatch,
    });

    await poller.poll();
    expect(journalWrite).toHaveBeenCalledTimes(1);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onDispatch.mock.calls[0]![2]).toMatchObject({
      phase: "biliup",
      receipt: { jobId: plan.biliupJobId, state: nodeReceipt.state, leaseAlive: true },
    });
    expect(onDispatch.mock.calls[0]![2]).not.toHaveProperty("receipt.bv");
    expect(onDispatch.mock.calls[0]![2]).not.toHaveProperty("receipt.targetState");
    expect(onDispatch.mock.calls[0]![2]).not.toHaveProperty("receipt.partReceipt");
    expect(setBv).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(ledger.get(KEY)).toMatchObject({ state: "uploading", bv: null, uploadJournal: competing });
  });

  it("preserves receipt evidence across a ledger restart without another enqueue or HTTP POST", async () => {
    const { ledger, concurrent, dbPath, plan, nodeReceipt } = fixture();
    const accepted = { ...nodeReceipt, state: "done" as const };
    expect(recordNodeUploadReceipt(ledger, KEY, plan.nodeId, plan.generation, plan.biliupJobId, accepted, 300)).toBe(true);
    const persisted = ledger.get(KEY)!.uploadJournal!;
    ledger.close();
    concurrent.close();
    opened.clear();
    const restarted = new SyncLedger(dbPath);
    opened.add(restarted);
    expect(restarted.get(KEY)).toMatchObject({ state: "uploading", bv: BV, uploadJournal: persisted });
    const enqueue = vi.fn(async () => ({ v: 1 as const, results: [] }));
    const procStatus = vi.fn(async () => [accepted]);
    const http = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected metadata POST"));
    const transport = { id: plan.nodeId, procStatus, enqueue } as unknown as Transport;
    const poller = createUploadQueuePoller({
      ledger: restarted, transports: () => new Map([[plan.nodeId, transport]]), unreachableAlertMs: 1e9,
      onDispatch: (key, _plan, dispatch) => completeFromDispatch(restarted, key, dispatch),
    });

    await poller.poll();
    await poller.poll();
    expect(procStatus).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(restarted.get(KEY)).toMatchObject({ state: "needs_manual", bv: BV, uploadJournal: persisted });
    expect(JSON.parse(persisted).nodeReceipts).toMatchObject([{ nodeId: plan.nodeId, jobId: plan.biliupJobId, planGeneration: 7, archiveId: BV, proof: "accepted" }]);
    for (const group of Object.values(PART_GROUP_CANONICAL)) expect(restarted.doneParts(KEY, group).size).toBe(0);
  });
});
