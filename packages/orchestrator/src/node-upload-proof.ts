import { isDeepStrictEqual } from "node:util";
import {
  archivePrefixHash, decodePartReceipt, jobIdOf, PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY, qualifyObservedPart,
  validObservationPolicy, type ArchiveRef, type PartReceipt, type PartSubject, type ProcessReceipt,
} from "@drec/core";
import type { UploadPlan } from "./node-upload-queue.js";

export interface QualifiedNodeReceipt {
  nodeId: string;
  jobId: string;
  planGeneration: number;
  state: ProcessReceipt["state"];
  nodeStateUpdatedAt?: number;
  receivedAt: number;
  partReceipt: PartReceipt;
}

export const sameUploadEvidence = isDeepStrictEqual;

export function hasPinnedPartProof(plan: UploadPlan): boolean {
  const proof = plan.partProof;
  return plan.v === 2 && plan.mode === "part-chain" && !!proof && proof.version === 1
    && proof.capability === QUALIFIED_PART_RECEIPT_CAPABILITY && proof.workflow === "whole-order"
    && typeof proof.journalGeneration === "string" && proof.journalGeneration.trim().length > 0
    && (proof.observationPolicy === null || validObservationPolicy(proof.observationPolicy));
}

export function partOriginForPlan(plan: UploadPlan): PartSubject["origin"] {
  if (!hasPinnedPartProof(plan)) throw new Error("Upload plan has no pinned native receipt proof");
  return { kind: "hub", nodeId: plan.nodeId, orderKey: plan.orderKey,
    planGeneration: plan.generation, journalGeneration: plan.partProof!.journalGeneration };
}

export function validPartEnrollmentPlan(plan: UploadPlan): boolean {
  if (!hasPinnedPartProof(plan) || !plan.nodeId || !plan.orderKey || !Number.isSafeInteger(plan.generation)
    || plan.generation < 1 || !Array.isArray(plan.uploadJobIds) || !plan.enrollment
    || !Array.isArray(plan.enrollment.jobs) || !Array.isArray(plan.enrollment.subjects)
    || typeof plan.enrollment.attempted !== "boolean") return false;
  const ids = plan.uploadJobIds;
  const enrollment = plan.enrollment;
  if (!ids.length || ids.length !== enrollment.jobs.length || new Set(ids).size !== ids.length
    || plan.prepJobId !== jobIdOf("upload-prep", plan.orderKey + ":prep", plan.generation) || plan.biliupJobId !== ""
    || !plan.input?.meta || !plan.input.owner) return false;
  const origin = partOriginForPlan(plan);
  return enrollment.jobs.every((job, offset) => job && job.jobId === ids[offset]
    && job.jobId === jobIdOf(PART_KINDS.upload, plan.orderKey + ":part:" + (offset + 1), plan.generation)
    && job.kind === PART_KINDS.upload && job.logicalKey === plan.orderKey + ":part:" + (offset + 1)
    && job.generation === plan.generation && job.orderKey === plan.orderKey && job.seq === offset + 1
    && job.prepJobId === plan.prepJobId && job.replaceInputs === false
    && Array.isArray(job.inputs) && job.inputs.length === 1 && typeof job.inputs[0] === "string"
    && Number.isFinite(job.createdAt) && job.createdAt >= 0 && isDeepStrictEqual(job.owner, plan.input.owner)
    && isDeepStrictEqual(job.params, { ...plan.input.meta, partWorkflow: "whole-order",
      ctx: { v: 1, orderKey: plan.orderKey, index: offset + 1, file: job.inputs[0], fp: { size: 0, mtimeMs: 0 } },
      partReceiptVersion: 1, partOrigin: origin, observationPolicy: plan.partProof!.observationPolicy }))
    && new Set(enrollment.subjects.map(subject => subject.jobId)).size === enrollment.subjects.length
    && enrollment.subjects.every(subject => ids.includes(subject.jobId));
}

export function plannedPartReceipt(plan: UploadPlan, jobId: string, value: unknown, requirePin = true): PartReceipt | null {
  if (!validPartEnrollmentPlan(plan)) return null;
  const decoded = decodePartReceipt(value);
  if (decoded.kind !== "qualified") return null;
  const receipt = decoded.receipt;
  const offset = plan.uploadJobIds!.indexOf(jobId);
  const original = plan.enrollment!.subjects.find(subject => subject.jobId === jobId);
  if (offset < 0 || receipt.subject.jobId !== jobId || receipt.subject.index !== offset + 1
    || !isDeepStrictEqual(receipt.subject.origin, partOriginForPlan(plan))
    || !isDeepStrictEqual(receipt.policy, plan.partProof!.observationPolicy)
    || receipt.subject.source.path !== plan.enrollment!.jobs[offset]!.inputs[0]
    || (requirePin && !original) || (original && !isDeepStrictEqual(receipt.subject, original))) return null;
  const others = plan.enrollment!.subjects.filter(subject => subject.jobId !== jobId);
  if (others.some(subject => !isDeepStrictEqual(subject.account, receipt.subject.account)
    || subject.source.path === receipt.subject.source.path)) return null;
  return receipt;
}

export function archiveOfPart(receipt: PartReceipt): ArchiveRef | null {
  if (receipt.stage !== "submitted") return null;
  if (receipt.observation.state === "observed") return receipt.observation.ref;
  return receipt.submission.state === "accepted" ? receipt.submission.ref : receipt.intent.archive;
}

export function validQualifiedNodeReceipt(value: unknown): value is QualifiedNodeReceipt {
  if (!value || typeof value !== "object") return false;
  const receipt = value as QualifiedNodeReceipt;
  if (!receipt.partReceipt || typeof receipt.partReceipt !== "object" || Array.isArray(receipt.partReceipt)) return false;
  if (Object.keys(receipt).some(key => !["nodeId", "jobId", "planGeneration", "state", "nodeStateUpdatedAt", "receivedAt", "partReceipt"].includes(key))) return false;
  const decoded = decodePartReceipt(receipt.partReceipt);
  return decoded.kind === "qualified" && decoded.receipt.subject.origin.kind === "hub"
    && receipt.jobId === decoded.receipt.subject.jobId
    && receipt.nodeId === decoded.receipt.subject.origin.nodeId
    && receipt.planGeneration === decoded.receipt.subject.origin.planGeneration
    && ["pending", "running", "done", "failed", "uncertain", "cancelled", "skipped", "reconciling"].includes(receipt.state)
    && (receipt.state !== "done" || (decoded.receipt.stage === "submitted" && decoded.receipt.observation.state === "observed"))
    && (decoded.receipt.stage !== "submitted" || receipt.state !== "pending")
    && Number.isFinite(receipt.receivedAt) && receipt.receivedAt >= 0
    && (receipt.nodeStateUpdatedAt === undefined || (Number.isFinite(receipt.nodeStateUpdatedAt) && receipt.nodeStateUpdatedAt >= 0));
}

export function partRevisionCanAdvance(previous: PartReceipt, next: PartReceipt): boolean {
  if (!isDeepStrictEqual(previous.subject, next.subject) || !isDeepStrictEqual(previous.policy, next.policy)) return false;
  if (next.revision <= previous.revision) return next.revision === previous.revision && isDeepStrictEqual(previous, next);
  if (previous.stage === "rejected") return false;
  if (previous.stage === "queued") return next.stage !== "queued";
  if (next.stage === "queued") return false;
  if (previous.nativePartKey !== next.nativePartKey || previous.transferredBytes !== next.transferredBytes
    || previous.transferSha256 !== next.transferSha256 || !isDeepStrictEqual(previous.member, next.member)) return false;
  if (previous.stage === "prepared") return true;
  if (next.stage !== "submitted" || !isDeepStrictEqual(previous.intent, next.intent)) return false;
  if (previous.submission.state === "accepted" && !isDeepStrictEqual(previous.submission, next.submission)) return false;
  if (previous.submission.state === "unknown" && !isDeepStrictEqual(previous.submission, next.submission)) return false;
  if (previous.observation.state === "observed") return isDeepStrictEqual(previous.observation, next.observation);
  return next.observation.accounting.attempts >= previous.observation.accounting.attempts
    && next.observation.accounting.consumedActiveMs >= previous.observation.accounting.consumedActiveMs;
}

export type NodeOrderQualification = { archive: ArchiveRef; indices: number[] };

/** Qualifies only committed native facts. Accepted prefixes are never completion or deletion proof. */
export function qualifyNodeUpload(planRaw: string, journalRaw: string): NodeOrderQualification | null {
  try {
    const plan = JSON.parse(planRaw) as UploadPlan;
    const journal = JSON.parse(journalRaw) as Record<string, unknown>;
    if (!validPartEnrollmentPlan(plan) || !plan.enrollment!.attempted
      || plan.enrollment!.subjects.length !== plan.uploadJobIds!.length
      || journal.version !== 1 || journal.legacy !== false || journal.generation !== plan.partProof!.journalGeneration
      || !Array.isArray(journal.entries) || journal.entries.length !== 0 || journal.failure !== undefined || journal.identity !== undefined
      || !Array.isArray(journal.nodeReceipts) || journal.nodeReceipts.length !== plan.uploadJobIds!.length) return null;
    const byId = new Map<string, QualifiedNodeReceipt>();
    for (const entry of journal.nodeReceipts) {
      if (!validQualifiedNodeReceipt(entry) || byId.has(entry.jobId) || !plan.uploadJobIds!.includes(entry.jobId)) return null;
      byId.set(entry.jobId, entry);
    }
    let archive: ArchiveRef | null = null;
    const nativeKeys = new Set<string>();
    const prefix: Parameters<typeof archivePrefixHash>[0][number][] = [];
    for (const jobId of plan.uploadJobIds!) {
      const entry = byId.get(jobId);
      if (!entry || entry.state !== "done") return null;
      const receipt = plannedPartReceipt(plan, jobId, entry.partReceipt);
      const subject = plan.enrollment!.subjects.find(item => item.jobId === jobId)!;
      const observed = receipt && qualifyObservedPart(receipt, subject);
      if (!observed || nativeKeys.has(observed.nativePartKey)) return null;
      if (!isDeepStrictEqual(observed.intent.requiredPredecessors, [...nativeKeys])
        || observed.intent.prefixHash !== archivePrefixHash(prefix)
        || !isDeepStrictEqual(observed.intent.archive, archive)) return null;
      nativeKeys.add(observed.nativePartKey);
      if (archive && !isDeepStrictEqual(archive, observed.observation.ref)) return null;
      archive = observed.observation.ref;
      prefix.push({ subject, nativePartKey: observed.nativePartKey, ref: archive,
        member: observed.member, transferSha256: observed.transferSha256 });
    }
    return archive ? { archive, indices: plan.uploadJobIds!.map((_, offset) => offset) } : null;
  } catch { return null; }
}
