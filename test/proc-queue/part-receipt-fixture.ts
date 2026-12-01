import { realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  PART_KINDS, jobIdOf, partLogicalKey,
  type ArchiveRef, type ObservationPolicy, type PartReceipt, type PartSubject, type ProcessJob, type ReceiptTransition,
} from "@drec/core";
import type { ProcQueueStore } from "@drec/proc-queue";
import type { Env } from "./helpers.js";

export const archive: ArchiveRef = { targetId: "bilibili-upos", id: "archive-fixture" };
export const selectedPolicy: ObservationPolicy = { maxAttempts: 5, maxActiveMs: 100, delaysMs: [0, 10] };

export function enroll(env: Env, store: ProcQueueStore, index = 1, options: {
  order?: string; policy?: ObservationPolicy | null; workflow?: string;
} = {}): ProcessJob {
  const order = options.order ?? "order-fixture";
  const file = realpathSync(env.file(order + "-" + index + ".ts", "source-bytes"));
  const root = realpathSync(env.rec), source = statSync(file), directory = statSync(root);
  const logicalKey = partLogicalKey(order, index);
  const job: ProcessJob = {
    jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey,
    generation: 1, inputs: [file], params: { partWorkflow: options.workflow ?? "whole-order",
      ctx: { v: 1, orderKey: order, index, file, fp: { size: source.size, mtimeMs: source.mtimeMs } } },
    replaceInputs: false, owner: { streamKey: order }, createdAt: env.now(), orderKey: order, seq: index,
  };
  const subject: PartSubject = {
    jobId: job.jobId, index, origin: { kind: "local", orderKey: order, generation: 1 },
    account: { targetId: archive.targetId, accountHash: "a".repeat(64) },
    source: { path: file, root, rootDev: directory.dev, rootIno: directory.ino, ctimeMs: source.ctimeMs,
      fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } },
  };
  const result = store.enqueue(job, { allowedRoots: [root],
    partReceipt: { subject, policy: options.policy === undefined ? selectedPolicy : options.policy } });
  if (!result.partReceipt) throw new Error(result.error ?? "Enrollment did not persist");
  return job;
}

export function receiptOf(store: ProcQueueStore, jobId: string): PartReceipt {
  const read = store.readPartReceipt(jobId);
  if (read.kind !== "qualified") throw new Error("Expected qualified receipt");
  return read.receipt;
}

export function checkpoint(store: ProcQueueStore, jobId: string, owner: string, transition: ReceiptTransition): PartReceipt {
  const row = store.get(jobId)!;
  return store.checkpointPartReceipt(jobId, { owner, attempts: row.attempts,
    expectedRevision: receiptOf(store, jobId).revision }, transition);
}

export function prepare(store: ProcQueueStore, jobId: string, owner: string): PartReceipt {
  const receipt = receiptOf(store, jobId);
  return checkpoint(store, jobId, owner, { kind: "prepared", nativePartKey: "native-" + receipt.subject.origin.orderKey + "-" + receipt.subject.index,
    transferredBytes: receipt.subject.source.fp.size, transferSha256: createHash("sha256").update("source-bytes").digest("hex"),
    member: { title: "Part " + receipt.subject.index, description: "frozen" } });
}

export function submit(store: ProcQueueStore, jobId: string, owner: string, now: number, accepted = true): PartReceipt {
  prepare(store, jobId, owner);
  const fence = store.writeFenceForPart(jobId)!;
  checkpoint(store, jobId, owner, { kind: "intent", intent: { archive: fence.ref,
    startedAt: now, requiredPredecessors: fence.requiredPredecessors, prefixHash: fence.prefixHash } });
  return checkpoint(store, jobId, owner, accepted
    ? { kind: "accepted", ref: archive, at: now }
    : { kind: "unknown", reason: "Response lost after durable intent" });
}
