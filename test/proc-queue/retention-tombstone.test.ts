import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { PART_KINDS, jobIdOf, partLogicalKey, type PartSubject, type ProcessJob } from "@drec/core";
import { GC_RETAIN_MS, ProcQueueStore } from "@drec/proc-queue";
import { migrateSchema, SCHEMA_VERSION } from "../../packages/proc-queue/src/schema.js";
import { makeEnv, type Env } from "./helpers.js";
import { archive, checkpoint, enroll, receiptOf, submit } from "./part-receipt-fixture.js";

let env: Env;
beforeEach(() => { env = makeEnv(); });
afterEach(() => env.cleanup());

const roots = () => ({ allowedRoots: [env.rec, realpathSync(env.rec)] });
const raw = <Result>(read: (db: DatabaseSync) => Result): Result => {
  const db = new DatabaseSync(env.dbPath);
  try { return read(db); } finally { db.close(); }
};
const tombstones = () => raw(db => db.prepare("SELECT * FROM proc_upload_tombstones ORDER BY jobId").all());

function legacy(index = 1, order = "legacy", generation = 1): ProcessJob {
  const file = realpathSync(env.file(order + "-" + index + ".ts", "legacy-bytes"));
  const source = statSync(file), logicalKey = partLogicalKey(order, index);
  return {
    jobId: jobIdOf(PART_KINDS.upload, logicalKey, generation), kind: PART_KINDS.upload, logicalKey, generation,
    inputs: [file], replaceInputs: false, owner: { streamKey: order }, createdAt: env.now(), orderKey: order, seq: index,
    params: { ctx: { v: 1, orderKey: order, index, file, fp: { size: source.size, mtimeMs: source.mtimeMs } } },
  };
}

function subjectFor(job: ProcessJob): PartSubject {
  const root = realpathSync(env.rec), source = statSync(job.inputs[0]!), directory = statSync(root);
  return {
    jobId: job.jobId, index: job.seq!, origin: { kind: "local", orderKey: job.orderKey!, generation: job.generation },
    account: { targetId: archive.targetId, accountHash: "a".repeat(64) },
    source: { path: job.inputs[0]!, root, rootDev: directory.dev, rootIno: directory.ino, ctimeMs: source.ctimeMs,
      fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } },
  };
}

function claim(store: ProcQueueStore, job: ProcessJob): void {
  expect(store.acquireLease(job.kind, "owner", { pid: process.pid }).acquired).toBe(true);
  expect(store.claim({ kinds: [job.kind], owner: "owner", accept: row => row.jobId === job.jobId })?.jobId).toBe(job.jobId);
}

function finishLegacy(store: ProcQueueStore, job: ProcessJob, state: "done" | "cancelled" | "uncertain" | "failed"): void {
  expect(store.enqueue(job, roots()).state).toBe("pending");
  claim(store, job);
  expect(store.finish(job.jobId, "owner", state === "done" ? { state, outputs: [] }
    : state === "cancelled" ? { state } : { state, error: "legacy fixture" })).toBe(true);
}

describe("legacy upload retention and durable anti-replay identities", () => {
  it("purges an acknowledged uncertain full row, retaining only a non-executable identity after reopen", () => {
    const store = env.open(), job = legacy(1, "uncertain", 3);
    finishLegacy(store, job, "uncertain");
    expect(store.gc({ purgeFailed: true })).toBe(0);
    expect(store.ackUncertain(job.jobId)).toBe(true);
    expect(store.gc({ purgeFailed: true })).toBe(1);
    expect(store.get(job.jobId)).toBeNull();
    expect(tombstones()).toEqual([{
      jobId: job.jobId, logicalKey: job.logicalKey, generation: 3, orderKey: job.orderKey, seq: 1,
      retiredState: "failed", retiredAt: env.now(),
    }]);
    store.close();
    const reopened = env.open();
    expect(reopened.list()).toEqual([]);
    expect(reopened.active()).toEqual({ running: {}, pending: {} });
    expect(reopened.readPartReceipt(job.jobId)).toEqual({ kind: "legacy-or-missing" });
    expect(reopened.requeue(job.jobId)).toBe(false);
    expect(reopened.ackUncertain(job.jobId)).toBe(false);
    expect(reopened.enqueue(job, roots())).toMatchObject({ state: "rejected", error: expect.stringContaining("Retired upload identity") });
    expect(reopened.enqueueSkipped(job, roots()).state).toBe("rejected");
    expect(reopened.enqueueSourceGone(job, roots()).state).toBe("rejected");
    const qualified = { ...job, params: { ...job.params, partWorkflow: "whole-order" } };
    expect(reopened.enqueue(qualified, { ...roots(), partReceipt: { subject: subjectFor(job), policy: null } }).state).toBe("rejected");
    expect(() => reopened.initializePartReceipt(qualified, subjectFor(job), null)).toThrow(/Retired upload identity/);
    const independent = legacy(1, "independent");
    expect(() => reopened.enqueueBatch([independent, job], roots())).toThrow(/Retired upload identity/);
    expect(reopened.get(independent.jobId)).toBeNull();
    expect(reopened.claim({ kinds: [PART_KINDS.upload], owner: "owner" })).toBeNull();
    expect(reopened.gc({ purgeFailed: true, retainMs: 0 })).toBe(0);
    expect(tombstones()).toHaveLength(1);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("keeps generation, sequence and rollback fences without permitting a renamed or upgraded replay", () => {
    const store = env.open(), job = legacy(4, "history", 5);
    finishLegacy(store, job, "failed");
    expect(store.gc({ purgeFailed: true })).toBe(1);
    const reopened = env.open({ readOnly: true });
    expect(reopened.nextGeneration(PART_KINDS.upload, job.logicalKey)).toBe(6);
    expect(reopened.currentOrderGeneration("history")).toBe(5);
    expect(reopened.nextOrderGeneration("history")).toBe(6);
    expect(reopened.maxPartSeq("history")).toBe(4);
    expect(reopened.countOrderRows("history")).toBe(1);
    expect(reopened.countOpenOrderRows("history")).toBe(1);
    expect(reopened.rowsForOrderSeq("history", 4)).toEqual([]);
    expect(reopened.nextGeneration("remux", job.logicalKey)).toBe(1);
    expect(reopened.countOrderRows("history", "remux")).toBe(0);
    expect(reopened.countOpenOrderRows("history", "remux")).toBe(0);
    const nextGeneration = { ...job, generation: 6, jobId: jobIdOf(job.kind, job.logicalKey, 6) };
    const renamed = { ...nextGeneration, logicalKey: "renamed-history", jobId: jobIdOf(job.kind, "renamed-history", 6) };
    expect(store.enqueue(nextGeneration, roots()).state).toBe("rejected");
    expect(store.enqueue(renamed, roots()).state).toBe("rejected");
    expect(store.enqueueSkipped(renamed, roots()).state).toBe("rejected");
    expect(store.enqueueSourceGone(renamed, roots()).state).toBe("rejected");
    expect(() => enroll(env, store, 1, { order: "history" })).toThrow(/Historical upload order/);
    raw(db => expect(() => db.prepare("INSERT INTO proc_jobs(jobId,kind,logicalKey,generation,state,inputs,params,replaceInputs,createdAt,updatedAt,orderKey,seq) VALUES(?,?,?,?,'pending','[]','{}',0,0,0,?,?)")
      .run(renamed.jobId, renamed.kind, renamed.logicalKey, 6, "history", 4)).toThrow(/Retired upload identity/));
    expect(store.get(renamed.jobId)).toBeNull();
  });

  it.each(["done", "cancelled"] as const)("collects claimed legacy %s rows strictly after seven days, never reusing the identity", state => {
    const store = env.open(), job = legacy();
    finishLegacy(store, job, state);
    env.clock.t += GC_RETAIN_MS;
    expect(store.gc()).toBe(0);
    env.clock.t++;
    expect(store.gc()).toBe(1);
    expect(store.get(job.jobId)).toBeNull();
    store.close();
    const reopened = env.open();
    expect(reopened.enqueue(job, roots()).state).toBe("rejected");
    expect(tombstones()).toEqual([expect.objectContaining({ jobId: job.jobId, retiredState: state })]);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("does not turn a stale legacy result into permission for a new generation after GC", () => {
    const store = env.open(), job = legacy(), output = env.file("result.mp4");
    expect(store.enqueue(job, roots()).state).toBe("pending");
    claim(store, job);
    expect(store.finish(job.jobId, "owner", { state: "done", outputs: [output] })).toBe(true);
    rmSync(output);
    expect(store.enqueue(job, roots())).toMatchObject({ state: "stale", nextGeneration: 2 });
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc()).toBe(1);
    const reopened = env.open(), generation = reopened.nextGeneration(job.kind, job.logicalKey);
    expect(generation).toBe(2);
    expect(reopened.enqueue({ ...job, generation, jobId: jobIdOf(job.kind, job.logicalKey, generation) }, roots()).state).toBe("rejected");
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("collects never-claimed skipped and cancelled rows without adding history or changing nonupload retention", () => {
    const store = env.open(), skipped = legacy(1, "skipped"), cancelled = legacy(1, "cancelled");
    expect(store.enqueueSkipped(skipped, roots()).state).toBe("skipped");
    expect(store.enqueue(cancelled, roots()).state).toBe("pending");
    expect(store.requestCancel(cancelled.jobId)).toBe("cancelled");
    const remux = env.job("remux.ts", { kind: "remux" });
    const remuxId = store.enqueue(remux, roots()).jobId;
    expect(store.acquireLease("remux", "owner", { pid: process.pid }).acquired).toBe(true);
    expect(store.claim({ kinds: ["remux"], owner: "owner" })?.jobId).toBe(remuxId);
    expect(store.finish(remuxId, "owner", { state: "failed", error: "fixture" })).toBe(true);
    expect(store.gc({ purgeFailed: true })).toBe(1);
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc()).toBe(2);
    expect(tombstones()).toEqual([]);
    expect(store.enqueue(skipped, roots()).state).toBe("pending");
    expect(store.enqueue(cancelled, roots()).state).toBe("pending");
    expect(store.enqueue(remux, roots()).state).toBe("pending");
  });

  it.each(["failed", "cancelled"] as const)("preserves the legacy %s predecessor scheduling fence after compaction", state => {
    const store = env.open(), first = legacy(), next = legacy(2);
    finishLegacy(store, first, state);
    expect(store.enqueue(next, roots()).state).toBe("pending");
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc({ purgeFailed: true })).toBe(1);
    store.close();
    const reopened = env.open();
    expect(reopened.acquireLease(PART_KINDS.upload, "owner", { pid: process.pid }).acquired).toBe(true);
    expect(reopened.claim({ kinds: [PART_KINDS.upload], owner: "owner" })).toBeNull();
    expect(reopened.get(next.jobId)?.state).toBe("pending");
  });

  it("does not let an already pending alternate ID execute a newly retired part", () => {
    const store = env.open(), first = legacy();
    finishLegacy(store, first, "done");
    const alias = { ...first, logicalKey: "alias", jobId: jobIdOf(first.kind, "alias", 1) };
    expect(store.enqueue(alias, roots()).state).toBe("pending");
    const otherConnection = env.open();
    env.clock.t++;
    expect(store.gc({ retainMs: 0 })).toBe(1);
    expect(otherConnection.claim({ kinds: [PART_KINDS.upload], owner: "owner" })).toBeNull();
    expect(otherConnection.get(alias.jobId)?.state).toBe("pending");
    expect(otherConnection.enqueue(alias, roots()).state).toBe("rejected");
  });

  it("rolls back tombstone creation when full-row deletion fails", () => {
    const store = env.open(), job = legacy();
    finishLegacy(store, job, "failed");
    raw(db => db.exec("CREATE TRIGGER retention_delete_fault BEFORE DELETE ON proc_jobs BEGIN SELECT RAISE(ABORT,'injected retention delete failure'); END"));
    expect(() => store.gc({ purgeFailed: true })).toThrow(/injected retention delete failure/);
    expect(store.get(job.jobId)?.state).toBe("failed");
    expect(tombstones()).toEqual([]);
    raw(db => db.exec("DROP TRIGGER retention_delete_fault"));
    expect(store.gc({ purgeFailed: true })).toBe(1);
    expect(tombstones()).toHaveLength(1);
  });

  it.each(["accepted", "observed"] as const)("retains full qualified %s proof and schedules its exact successor after GC and reopen", stage => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    claim(store, first);
    submit(store, first.jobId, "owner", env.now());
    if (stage === "observed") {
      checkpoint(store, first.jobId, "owner", { kind: "reserve-observation-request", now: env.now() });
      const receipt = receiptOf(store, first.jobId);
      checkpoint(store, first.jobId, "owner", { kind: "observed", ref: archive, account: receipt.subject.account,
        nativePartKey: "native-order-fixture-1", at: env.now(), activeMs: 1 });
    }
    const proof = receiptOf(store, first.jobId);
    store.settlePartExecution(first.jobId, { owner: "owner", attempts: 1, expectedRevision: proof.revision });
    expect(store.ackUncertain(first.jobId)).toBe(false);
    expect(store.requeue(first.jobId)).toBe(false);
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc({ purgeFailed: true })).toBe(0);
    store.close();
    const reopened = env.open();
    expect(receiptOf(reopened, first.jobId)).toEqual(proof);
    expect(reopened.writeFenceForPart(next.jobId)?.requiredPredecessors).toEqual(["native-order-fixture-1"]);
    claim(reopened, next);
    expect(tombstones()).toEqual([]);
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toEqual([]);
    expect(existsSync(first.inputs[0]!)).toBe(true);
  });

  it("does not compact malformed receipt blobs or let manual acknowledgement upgrade them", () => {
    const store = env.open(), first = enroll(env, store), next = enroll(env, store, 2);
    raw(db => db.prepare("UPDATE proc_jobs SET partReceipt=?,state='uncertain',everClaimed=1,finishedAt=? WHERE jobId=?")
      .run("{broken", env.now(), first.jobId));
    expect(store.ackUncertain(first.jobId)).toBe(false);
    expect(store.requeue(first.jobId)).toBe(false);
    raw(db => db.prepare("UPDATE proc_jobs SET state='failed' WHERE jobId=?").run(first.jobId));
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc({ purgeFailed: true })).toBe(0);
    const reopened = env.open();
    expect(reopened.get(first.jobId)?.partReceipt.kind).toBe("invalid");
    expect(reopened.writeFenceForPart(next.jobId)).toBeNull();
    expect(reopened.acquireLease(PART_KINDS.upload, "owner", { pid: process.pid }).acquired).toBe(true);
    expect(reopened.claim({ kinds: [PART_KINDS.upload], owner: "owner" })).toBeNull();
    expect(tombstones()).toEqual([]);
    expect(existsSync(first.inputs[0]!)).toBe(true);
  });

  it.each(["done", "cancelled", "failed"] as const)("does not let a %s state overwrite make a retained qualified receipt collectable", state => {
    const store = env.open(), job = enroll(env, store);
    const receipt = receiptOf(store, job.jobId);
    raw(db => db.prepare("UPDATE proc_jobs SET state=?,finishedAt=? WHERE jobId=?").run(state, env.now(), job.jobId));
    env.clock.t += GC_RETAIN_MS + 1;
    expect(store.gc({ purgeFailed: true })).toBe(0);
    expect(receiptOf(env.open(), job.jobId)).toEqual(receipt);
    expect(tombstones()).toEqual([]);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });
});

describe("v8 upload tombstone migration", () => {
  function downgrade(): void {
    raw(db => db.exec("DROP TRIGGER proc_upload_retired_insert; DROP TABLE proc_upload_tombstones; PRAGMA user_version=7"));
  }

  it("upgrades a real v7 queue transactionally and idempotently before collecting any legacy row", () => {
    const store = env.open(), job = legacy();
    finishLegacy(store, job, "failed");
    store.close();
    downgrade();
    const reopened = env.open();
    expect(reopened.get(job.jobId)?.state).toBe("failed");
    expect(tombstones()).toEqual([]);
    raw(db => {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
      migrateSchema(db);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    });
    expect(reopened.gc({ purgeFailed: true })).toBe(1);
    reopened.close();
    expect(env.open().enqueue(job, roots()).state).toBe("rejected");
  });

  it("rolls back the table, indexes and version together when v8 migration cannot finish", () => {
    env.open().close();
    downgrade();
    raw(db => {
      db.exec("CREATE TABLE idx_proc_upload_retired_logical(marker TEXT)");
      expect(() => migrateSchema(db)).toThrow();
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 7 });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('proc_upload_tombstones','proc_upload_retired_insert')").all()).toEqual([]);
      db.exec("DROP TABLE idx_proc_upload_retired_logical");
      migrateSchema(db);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    });
  });

  it("fails closed on upload replay and claimed-row GC while an old database migration is unavailable", () => {
    const store = env.open(), job = legacy();
    finishLegacy(store, job, "failed");
    const pending = legacy(1, "pending-order");
    expect(store.enqueue(pending, roots()).state).toBe("pending");
    store.close();
    downgrade();
    const warnings: string[] = [];
    const legacyStore = new ProcQueueStore(env.dbPath, { now: env.now,
      migrate: () => { throw new Error("injected migration failure"); }, log: message => warnings.push(message) });
    try {
      expect(warnings).toHaveLength(1);
      expect(legacyStore.gc({ purgeFailed: true })).toBe(0);
      expect(legacyStore.get(job.jobId)?.state).toBe("failed");
      expect(legacyStore.enqueue(legacy(1, "new-order"), roots())).toMatchObject({ state: "rejected", error: expect.stringContaining("protection is unavailable") });
      expect(legacyStore.enqueueSkipped(job, roots()).state).toBe("rejected");
      expect(legacyStore.claim({ kinds: [PART_KINDS.upload], owner: "owner" })).toBeNull();
      expect(legacyStore.enqueue(env.job("generic.ts"), roots()).state).toBe("pending");
    } finally { legacyStore.close(); }
    const migrated = env.open();
    expect(migrated.gc({ purgeFailed: true })).toBe(1);
    expect(migrated.enqueue(job, roots()).state).toBe("rejected");
  });
});
