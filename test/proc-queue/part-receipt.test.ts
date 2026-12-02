import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { PART_KINDS, qualifyObservedPart, type PartReceipt, type SubmittedPartReceipt } from "@drec/core";
import type { ProcQueueStore } from "@drec/proc-queue";
import { makeEnv, type Env } from "./helpers.js";
import { archive, checkpoint, enroll, prepare, receiptOf, submit } from "./part-receipt-fixture.js";

let env: Env;
beforeEach(() => { env = makeEnv(); });
afterEach(() => env.cleanup());

const claim = (store: ProcQueueStore, owner: string, jobId?: string) => {
  expect(store.acquireLease(PART_KINDS.upload, owner, { pid: process.pid }).acquired).toBe(true);
  return store.claim({ kinds: [PART_KINDS.upload], owner, accept: row => !jobId || row.jobId === jobId });
};
const settle = (store: ProcQueueStore, jobId: string, owner: string) => store.settlePartExecution(jobId, {
  owner, attempts: store.get(jobId)!.attempts, expectedRevision: receiptOf(store, jobId).revision,
});
function rewrite(store: ProcQueueStore, jobId: string, change: (receipt: PartReceipt) => unknown): void {
  const database = new DatabaseSync(env.dbPath);
  try { database.prepare("UPDATE proc_jobs SET partReceipt=? WHERE jobId=?").run(JSON.stringify(change(receiptOf(store, jobId))), jobId); }
  finally { database.close(); }
}

describe("same-row qualified part persistence", () => {
  it("rejects a reopened queued source change and refuses to refresh its discriminator under the same job ID", () => {
    const store = env.open(), job = enroll(env, store);
    claim(store, "A", job.jobId);
    const original = receiptOf(store, job.jobId), before = statSync(job.inputs[0]!);
    writeFileSync(job.inputs[0]!, "source-bytes");
    utimesSync(job.inputs[0]!, before.atimeMs / 1000, before.mtimeMs / 1000);
    const current = statSync(job.inputs[0]!), reopened = env.open();
    expect(current.ctimeMs).not.toBe(original.subject.source.ctimeMs);
    expect(receiptOf(reopened, job.jobId)).toEqual(original);
    expect(() => prepare(reopened, job.jobId, "A")).toThrow(/Sealed source changed/);
    const refresh = { ...original.subject, source: { ...original.subject.source, ctimeMs: current.ctimeMs } };
    expect(reopened.enqueue(job, { allowedRoots: [original.subject.source.root],
      partReceipt: { subject: refresh, policy: original.policy } }).state).toBe("rejected");
    expect(receiptOf(reopened, job.jobId)).toEqual(original);
    expect(() => reopened.deferUnsubmittedPart(job.jobId, { owner: "A", attempts: 1, expectedRevision: original.revision },
      original, env.now() + 10)).toThrow(/Only sealed/);
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toEqual([]);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });
  it("recovers only local observed settlement from a reopened database with owner, attempt and revision fences", () => {
    const store = env.open(), first = enroll(env, store);
    expect(claim(store, "A", first.jobId)?.jobId).toBe(first.jobId);
    submit(store, first.jobId, "A", env.now());
    settle(store, first.jobId, "A");
    const reserved = checkpoint(store, first.jobId, "A", { kind: "reserve-observation-request", now: env.now() }) as SubmittedPartReceipt;
    const receipt = checkpoint(store, first.jobId, "A", { kind: "observed", ref: archive,
      account: reserved.subject.account, nativePartKey: reserved.nativePartKey, at: env.now(), activeMs: 1 });
    const proof = qualifyObservedPart(receipt, receipt.subject)!;
    const reopened = env.open();
    expect(reopened.listObservedPartSettlements()).toEqual([proof]);
    expect(reopened.listDuePartObservations(env.now() + 100_000)).toEqual([]);
    expect(() => reopened.completeObservedAndChain(first.jobId, { owner: "A", attempts: 1, expectedRevision: proof.revision - 1 }, proof)).toThrow(/stale/);
    store.releaseLease(PART_KINDS.upload, "A");
    expect(reopened.acquireLease(PART_KINDS.upload, "B").acquired).toBe(true);
    expect(() => store.completeObservedAndChain(first.jobId, { owner: "A", attempts: 1, expectedRevision: proof.revision }, proof)).toThrow(/stale/);
    expect(() => reopened.completeObservedAndChain(first.jobId, { owner: "B", attempts: 2, expectedRevision: proof.revision }, proof)).toThrow(/stale/);
    reopened.completeObservedAndChain(first.jobId, { owner: "B", attempts: 1, expectedRevision: proof.revision }, proof);
    expect(reopened.get(first.jobId)?.state).toBe("done");
    expect(receiptOf(reopened, first.jobId)).toEqual(receipt);
    expect(reopened.listObservedPartSettlements()).toEqual([]);
    expect(() => reopened.completeObservedAndChain(first.jobId, { owner: "B", attempts: 1, expectedRevision: proof.revision }, proof)).toThrow(/stale/);
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toEqual([]);
    expect(existsSync(first.inputs[0]!)).toBe(true);
  });
  it("schedules an accepted predecessor without GET or completion when no policy is selected", () => {
    const store = env.open(), first = enroll(env, store, 1, { policy: null }), next = enroll(env, store, 2, { policy: null });
    expect(claim(store, "A")?.jobId).toBe(first.jobId);
    submit(store, first.jobId, "A", env.now());
    settle(store, first.jobId, "A");
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    expect(receiptOf(store, first.jobId)).toMatchObject({ policy: null, submission: { state: "accepted" }, observation: { state: "held" } });
    expect(store.listDuePartObservations(env.now() + 1_000_000)).toEqual([]);
    expect(claim(store, "A", next.jobId)?.jobId).toBe(next.jobId);
    expect(store.writeFenceForPart(next.jobId)).toMatchObject({ ref: archive, members: [{ title: "Part 1", description: "frozen" }] });
    expect(qualifyObservedPart(receiptOf(store, first.jobId), receiptOf(store, first.jobId).subject)).toBeNull();
    expect(existsSync(first.inputs[0]!)).toBe(true);
  });

  it("blocks an unknown predecessor but releases independent orders", () => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    const independent = enroll(env, store, 1, { order: "independent" });
    expect(claim(store, "A", first.jobId)?.jobId).toBe(first.jobId);
    submit(store, first.jobId, "A", env.now(), false);
    settle(store, first.jobId, "A");
    expect(claim(store, "A", next.jobId)).toBeNull();
    expect(store.writeFenceForPart(next.jobId)).toBeNull();
    expect(claim(store, "A", independent.jobId)?.jobId).toBe(independent.jobId);
  });

  it("does not make an unreadable receipt in another order a global upload gate", () => {
    const store = env.open(), blocked = enroll(env, store), next = enroll(env, store, 2);
    const independent = enroll(env, store, 1, { order: "independent" });
    const database = new DatabaseSync(env.dbPath);
    try { database.prepare("UPDATE proc_jobs SET partReceipt=?, state='uncertain' WHERE jobId=?").run("{broken", blocked.jobId); }
    finally { database.close(); }
    expect(claim(store, "A", next.jobId)).toBeNull();
    expect(claim(store, "A", independent.jobId)?.jobId).toBe(independent.jobId);
    expect(submit(store, independent.jobId, "A", env.now()).stage).toBe("submitted");
  });

  it("keeps the prefix hash stable across accepted-to-observed revisions", () => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    claim(store, "A", first.jobId);
    submit(store, first.jobId, "A", env.now());
    settle(store, first.jobId, "A");
    claim(store, "A", next.jobId);
    prepare(store, next.jobId, "A");
    const fence = store.writeFenceForPart(next.jobId)!;
    checkpoint(store, first.jobId, "A", { kind: "reserve-observation-request", now: env.now() });
    const observed = checkpoint(store, first.jobId, "A", { kind: "observed", ref: archive,
      account: receiptOf(store, first.jobId).subject.account,
      nativePartKey: (receiptOf(store, first.jobId) as SubmittedPartReceipt).nativePartKey, at: env.now(), activeMs: 1 });
    store.completeObservedAndChain(first.jobId, { owner: "A", attempts: 1, expectedRevision: observed.revision },
      qualifyObservedPart(observed, observed.subject)!);
    expect(store.writeFenceForPart(next.jobId)?.prefixHash).toBe(fence.prefixHash);
    expect(checkpoint(store, next.jobId, "A", { kind: "intent", intent: {
      archive: fence.ref, startedAt: env.now(), requiredPredecessors: fence.requiredPredecessors, prefixHash: fence.prefixHash,
    } }).stage).toBe("submitted");
  });

  it.each(["description", "source", "native", "digest"])("rejects stale prefix CAS after immutable %s changed", field => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    claim(store, "A", first.jobId);
    submit(store, first.jobId, "A", env.now());
    settle(store, first.jobId, "A");
    claim(store, "A", next.jobId);
    prepare(store, next.jobId, "A");
    const fence = store.writeFenceForPart(next.jobId)!;
    rewrite(store, first.jobId, raw => {
      const receipt = raw as SubmittedPartReceipt;
      return field === "description" ? { ...receipt, member: { ...receipt.member, description: "changed" } }
        : field === "native" ? { ...receipt, nativePartKey: "changed-native" }
          : field === "digest" ? { ...receipt, transferSha256: "f".repeat(64) }
          : { ...receipt, subject: { ...receipt.subject, source: { ...receipt.subject.source,
            fp: { ...receipt.subject.source.fp, ino: receipt.subject.source.fp.ino + 1 } } } };
    });
    expect(() => checkpoint(store, next.jobId, "A", { kind: "intent", intent: {
      archive: fence.ref, startedAt: env.now(), requiredPredecessors: fence.requiredPredecessors, prefixHash: fence.prefixHash,
    } })).toThrow(/predecessor fence/);
    expect(receiptOf(store, next.jobId).stage).toBe("prepared");
  });

  it("fences generic resend, completion and checkpoint bypasses after intent", () => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    submit(store, first.jobId, "A", env.now(), false);
    expect(store.releaseForShutdown(first.jobId, "A", true)).toBe(false);
    expect(store.requeueSlotBusy(first.jobId, "A", env.now())).toBe(false);
    expect(store.retryTransfer(first.jobId, "A", env.now(), true)).toBe(false);
    expect(store.finish(first.jobId, "A", { state: "done", outputs: [] })).toBe(false);
    expect(() => store.setBv(first.jobId, "another-archive")).toThrow(/protected archive/);
    settle(store, first.jobId, "A");
    for (const outcome of ["yes", "no", "timeout", "unknown"] as const) {
      expect(store.settleReconciling(first.jobId, "A", outcome, { allowResend: true })).toBe(false);
    }
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    expect(store.requeue(first.jobId)).toBe(false);
  });

  it.each([80, 110, -1])("preserves interrupted reservation charge on lease handoff at delta %i", elapsed => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    submit(store, first.jobId, "A", env.now());
    settle(store, first.jobId, "A");
    const reserved = checkpoint(store, first.jobId, "A", { kind: "reserve-observation-request", now: env.now() });
    env.clock.t += elapsed;
    store.releaseLease(PART_KINDS.upload, "A");
    const second = env.open();
    expect(second.acquireLease(PART_KINDS.upload, "B", { pid: process.pid }).acquired).toBe(true);
    second.resumePartObservations("B");
    expect(receiptOf(second, first.jobId)).toMatchObject({ submission: { state: "accepted" }, observation: {
      state: elapsed === 80 ? "pending" : "held",
      accounting: { attempts: 1, consumedActiveMs: elapsed === 80 ? 80 : 100, activeDeadlineAt: null },
    } });
    expect(() => store.checkpointPartReceipt(first.jobId, { owner: "A", attempts: 1, expectedRevision: reserved.revision },
      { kind: "observation-unresolved", now: env.now(), activeMs: 0 })).toThrow(/stale/);
  });

  it("takes over an intent-only running row as GET-only without resetting its reservation", () => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    submit(store, first.jobId, "A", env.now(), false);
    checkpoint(store, first.jobId, "A", { kind: "reserve-observation-request", now: env.now() });
    env.clock.t += 80;
    store.releaseLease(PART_KINDS.upload, "A");
    const reopened = env.open();
    reopened.acquireLease(PART_KINDS.upload, "B", { pid: process.pid });
    expect(reopened.settleOrphan(first.jobId, "B", "rerun", { attempts: 1 })).toBe(true);
    expect(reopened.get(first.jobId)?.state).toBe("reconciling");
    expect(receiptOf(reopened, first.jobId)).toMatchObject({ submission: { state: "unknown" },
      observation: { accounting: { attempts: 1, consumedActiveMs: 80, activeDeadlineAt: null } } });
    expect(claim(reopened, "B", first.jobId)).toBeNull();
  });

  it("rejects old revision, wrong attempt/owner and source replacement before intent", () => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    const revision = receiptOf(store, first.jobId).revision;
    prepare(store, first.jobId, "A");
    for (const values of [{ owner: "A", attempts: 1, expectedRevision: revision },
      { owner: "B", attempts: 1, expectedRevision: revision + 1 }, { owner: "A", attempts: 2, expectedRevision: revision + 1 }]) {
      expect(() => store.assertPartReceiptCurrent(first.jobId, values)).toThrow(/stale/);
    }
    const fence = store.writeFenceForPart(first.jobId)!;
    writeFileSync(first.inputs[0]!, "replacement-content");
    expect(() => checkpoint(store, first.jobId, "A", { kind: "intent", intent: {
      archive: null, startedAt: env.now(), requiredPredecessors: [], prefixHash: fence.prefixHash,
    } })).toThrow(/Sealed source changed/);
  });

  it("defers a prepared part without losing its native key and fences the old attempt", () => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    const prepared = prepare(store, first.jobId, "A");
    if (prepared.stage !== "prepared") throw new Error("Expected prepared receipt");
    store.deferPreparedPart(first.jobId, { owner: "A", attempts: 1, expectedRevision: prepared.revision }, prepared, env.now() + 10);
    expect(claim(store, "A", first.jobId)).toBeNull();
    env.clock.t += 10;
    expect(claim(store, "A", first.jobId)?.attempts).toBe(2);
    expect(receiptOf(store, first.jobId)).toEqual(prepared);
    expect(() => store.assertPartReceiptCurrent(first.jobId, { owner: "A", attempts: 1, expectedRevision: prepared.revision })).toThrow(/stale/);
    expect(() => prepare(store, first.jobId, "A")).toThrow(/already prepared/);
    const fence = store.writeFenceForPart(first.jobId)!;
    expect(checkpoint(store, first.jobId, "A", { kind: "intent", intent: { archive: null, startedAt: env.now(),
      requiredPredecessors: [], prefixHash: fence.prefixHash } })).toMatchObject({ nativePartKey: prepared.nativePartKey });
  });

  it.each([null, "{broken"])("holds legacy or malformed predecessors rather than skipping the prefix %s", blob => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    const database = new DatabaseSync(env.dbPath);
    try { database.prepare("UPDATE proc_jobs SET partReceipt=?, state='skipped' WHERE jobId=?").run(blob, first.jobId); }
    finally { database.close(); }
    expect(store.writeFenceForPart(next.jobId)).toBeNull();
    expect(claim(store, "A", next.jobId)).toBeNull();
  });

  it("keeps post-intent tombstones through GC and rejects generation replacement", () => {
    const store = env.open(), first = enroll(env, store);
    claim(store, "A");
    submit(store, first.jobId, "A", env.now());
    checkpoint(store, first.jobId, "A", { kind: "reserve-observation-request", now: env.now() });
    const observed = checkpoint(store, first.jobId, "A", { kind: "observed", ref: archive,
      account: receiptOf(store, first.jobId).subject.account,
      nativePartKey: (receiptOf(store, first.jobId) as SubmittedPartReceipt).nativePartKey, at: env.now(), activeMs: 1 });
    store.completeObservedAndChain(first.jobId, { owner: "A", attempts: 1, expectedRevision: observed.revision },
      qualifyObservedPart(observed, observed.subject)!);
    expect(store.get(first.jobId)?.state).toBe("done");
    env.clock.t += 30 * 24 * 3600_000;
    store.gc({ retainMs: 0, purgeFailed: true });
    expect(receiptOf(store, first.jobId).stage).toBe("submitted");
    expect(store.nextGeneration(first.kind, first.logicalKey)).toBe(2);
    const read = receiptOf(store, first.jobId);
    const replacement = { ...first, generation: 2, jobId: first.jobId.replace("#g1", "#g2") };
    expect(() => store.enqueue(replacement, { allowedRoots: [read.subject.source.root], partReceipt: {
      subject: { ...read.subject, jobId: replacement.jobId, origin: { kind: "local", orderKey: first.orderKey!, generation: 2 } }, policy: null,
    } })).toThrow(/generation/);
    expect(existsSync(first.inputs[0]!)).toBe(true);
  });
});
