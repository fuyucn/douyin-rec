import { createReadStream, existsSync, readFileSync, statSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  appendArchiveReceipt, createArchiveReceipt, classifyRetryableFailure, classifyUploadOutcome,
  isAppendAmbiguous, isPlainNoBv, isJobAbort, isUncertainOutcome, isUploadRateLimited, throwIfAborted,
  PROC_TRANSITIONS, type AppendPartsResult, type ArchiveRef, type CreateArchiveResult, type UploadFailurePlan, type UploadOpts,
} from "@drec/core";
import type { StepName, SyncLedger } from "./ledger.js";
import type { PipelineDeps } from "./pipeline.js";
import type { UploadDispatch, UploadPlan } from "./node-upload-plan.js";
import { PART_GROUP_CANONICAL, type CanonicalPartGroup } from "./verify.js";
import type { ProcessReceipt, UploadTargetState } from "@drec/core";
import {
  archiveOfPart, hasPinnedPartProof, partRevisionCanAdvance, plannedPartReceipt,
  sameUploadEvidence, validQualifiedNodeReceipt,
} from "./node-upload-proof.js";
import type { PartReceipt } from "@drec/core";
import { assertDailyDraftSubmission, claimDailyDraft } from "./daily-draft-upload.js";

export const MASTER_UPLOAD_STEPS = new Set(["upload_plain", "append_danmu", "append_livechat"]);
const UPLOAD_GROUPS: readonly CanonicalPartGroup[] = Object.values(PART_GROUP_CANONICAL);
const SUBMISSION_PROOFS = ["created", "found-existing", "accepted", "observed", "confirmed-not-submitted", "unknown"] as const;
const NODE_RECEIPT_STATES = ["pending", "running", "done", "failed", "uncertain", "cancelled", "skipped", "reconciling"] as const;
type Submission = {
  kind: "create" | "append"; group: CanonicalPartGroup; indices: number[]; fingerprint: string;
  state: "intent" | "submitted" | "not-submitted";
  proof?: typeof SUBMISSION_PROOFS[number]; bv?: string;
  ref?: ArchiveRef;
};
type Failure = { message: string; code: string; ambiguous: boolean; runId?: string; rateLimitAttempt?: number };
type MasterUploadFailurePlan = UploadFailurePlan & { retryAttempt?: number };
type UploadIdentity = { targetId: string; accountKey: string; credentialFingerprint: string; generation: string };
type FileFingerprint = { size: number; sha256: string };
type Journal = {
  version: 1; legacy: boolean; entries: Submission[]; failure?: Failure; plans?: Record<string, string>;
  generation?: string; identity?: UploadIdentity; runId?: string; nodeReceipts?: NodeUploadReceipt[];
};

export type NodeUploadReceipt = {
  nodeId: string;
  jobId: string;
  planGeneration: number;
  targetId?: string;
  archiveId?: string;
  proof?: "accepted";
  partReceipt?: PartReceipt;
  state: ProcessReceipt["state"];
  nodeStateUpdatedAt?: number;
  receivedAt: number;
};

function validNodeReceipt(value: unknown): value is NodeUploadReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.partReceipt !== undefined) return validQualifiedNodeReceipt(value);
  return typeof r.nodeId === "string" && r.nodeId !== ""
    && typeof r.jobId === "string" && r.jobId !== ""
    && Number.isSafeInteger(r.planGeneration) && (r.planGeneration as number) >= 1
    && typeof r.targetId === "string" && r.targetId !== ""
    && typeof r.archiveId === "string" && r.archiveId !== ""
    && r.proof === "accepted"
    && NODE_RECEIPT_STATES.includes(r.state as typeof NODE_RECEIPT_STATES[number])
    && (r.nodeStateUpdatedAt === undefined || (typeof r.nodeStateUpdatedAt === "number" && Number.isFinite(r.nodeStateUpdatedAt) && r.nodeStateUpdatedAt >= 0))
    && Number.isFinite(r.receivedAt);
}

function nodeReceiptCanAdvance(previous: NodeUploadReceipt, next: NodeUploadReceipt): boolean {
  if (previous.state === next.state) {
    return previous.nodeStateUpdatedAt === undefined || next.nodeStateUpdatedAt === undefined
      || next.nodeStateUpdatedAt >= previous.nodeStateUpdatedAt;
  }
  if (!PROC_TRANSITIONS[previous.state].includes(next.state)) return false;
  const hasNewerNodeTimestamp = previous.nodeStateUpdatedAt !== undefined
    && next.nodeStateUpdatedAt !== undefined
    && next.nodeStateUpdatedAt > previous.nodeStateUpdatedAt;
  if (previous.nodeStateUpdatedAt !== undefined && !hasNewerNodeTimestamp) return false;
  const requiresFreshNodeTimestamp = (previous.state === "running" && next.state === "pending")
    || (previous.state === "reconciling" && next.state === "pending")
    || (previous.state === "failed" && next.state === "pending")
    || (previous.state === "uncertain" && next.state === "failed");
  return !requiresFreshNodeTimestamp || hasNewerNodeTimestamp;
}

function sameNodeReceipt(previous: NodeUploadReceipt, next: NodeUploadReceipt): boolean {
  return previous.nodeId === next.nodeId
    && previous.jobId === next.jobId
    && previous.planGeneration === next.planGeneration
    && previous.targetId === next.targetId
    && previous.archiveId === next.archiveId
    && previous.proof === next.proof
    && previous.state === next.state
    && (next.nodeStateUpdatedAt === undefined || previous.nodeStateUpdatedAt === next.nodeStateUpdatedAt);
}

function hasTargetCheckpoint(receipt: ProcessReceipt): boolean {
  const target = receipt.targetState;
  return !!target && typeof target === "object"
    && typeof target.targetId === "string" && target.targetId !== ""
    && typeof target.archiveId === "string" && target.archiveId !== "";
}

function redactNodeReceipt(receipt: ProcessReceipt): ProcessReceipt {
  const redacted = { ...receipt };
  delete redacted.bv;
  delete redacted.targetState;
  delete redacted.partReceipt;
  return redacted;
}

export interface NodeUploadDispatchCoverage {
  /** Every planned job id for this dispatch, in plan order. */
  expectedJobIds: readonly string[];
  /** Job ids whose target checkpoint was durably persisted or exactly replayed. */
  persistedJobIds: readonly string[];
  /** Planned or received ids whose checkpoint was absent, rejected, stale or conflicting. */
  uncoveredJobIds: readonly string[];
  /** True only when every planned checkpoint is covered and no unexpected/duplicate id exists. */
  complete: boolean;
}

function parseJournal(raw: string | null | undefined): Journal | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Journal;
    if (j.version !== 1 || typeof j.legacy !== "boolean" || !Array.isArray(j.entries)) return null;
    if (!j.entries.every((e) => e && ["create", "append"].includes(e.kind)
      && UPLOAD_GROUPS.includes(e.group) && typeof e.fingerprint === "string"
      && Array.isArray(e.indices) && e.indices.length > 0
      && e.indices.every((i) => Number.isSafeInteger(i) && i >= 0)
      && new Set(e.indices).size === e.indices.length
      && ["intent", "submitted", "not-submitted"].includes(e.state)
      && (e.proof === undefined || SUBMISSION_PROOFS.includes(e.proof))
      && (e.ref === undefined || (e.ref && typeof e.ref.id === "string" && !!e.ref.id
        && typeof e.ref.targetId === "string" && !!e.ref.targetId))
      && (e.state !== "submitted" || (typeof e.bv === "string" && !!e.bv
        && ["created", "accepted", "observed"].includes(e.proof ?? ""))))) return null;
    if (j.entries.some((e, index) => j.entries.slice(index + 1)
      .some((other) => e.group === other.group && e.indices.some((i) => other.indices.includes(i))))) return null;
    if (j.plans && (typeof j.plans !== "object" || Array.isArray(j.plans)
      || !Object.values(j.plans).every((value) => typeof value === "string"))) return null;
    if (j.generation != null && (typeof j.generation !== "string" || !j.generation)) return null;
    if (j.runId != null && (typeof j.runId !== "string" || !j.runId)) return null;
    if (j.nodeReceipts !== undefined && (!Array.isArray(j.nodeReceipts) || !j.nodeReceipts.every(validNodeReceipt))) return null;
    if (j.identity != null && (typeof j.identity.targetId !== "string" || !j.identity.targetId
      || typeof j.identity.accountKey !== "string" || !j.identity.accountKey
      || typeof j.identity.credentialFingerprint !== "string" || !j.identity.credentialFingerprint
      || typeof j.identity.generation !== "string" || !j.identity.generation)) return null;
    if (j.failure && (typeof j.failure.message !== "string" || typeof j.failure.code !== "string"
      || typeof j.failure.ambiguous !== "boolean"
      || (j.failure.runId != null && (typeof j.failure.runId !== "string" || !j.failure.runId))
      || (j.failure.rateLimitAttempt != null && (!Number.isSafeInteger(j.failure.rateLimitAttempt)
        || j.failure.rateLimitAttempt < 1)))) return null;
    return j;
  } catch { return null; }
}

/**
 * Persist a node queue's factual archive reference in the existing master journal.
 * This is deliberately an accepted receipt only: it does not create part checkpoints, settle the order,
 * authorize cleanup, or make a future retry safe. A missing or conflicting identity is ignored/held.
 */
export function recordNodeUploadReceipt(
  ledger: Pick<SyncLedger, "get" | "getUploadPlan" | "saveUploadJournal">,
  streamKey: string,
  nodeId: string,
  planGeneration: number,
  jobId: string,
  receipt: ProcessReceipt,
  now = Date.now(),
): boolean {
  const planRaw = ledger.getUploadPlan(streamKey);
  let plan: UploadPlan | undefined;
  try { plan = planRaw ? JSON.parse(planRaw) as UploadPlan : undefined; } catch { return false; }
  if (receipt.partReceipt !== undefined || plan?.partProof !== undefined) {
    return !!plan && !!planRaw && recordQualifiedNodeReceipt(ledger, streamKey, planRaw, plan, nodeId, planGeneration, jobId, receipt, now);
  }
  const target: UploadTargetState | null | undefined = receipt.targetState;
  if (!target || typeof target !== "object" || typeof target.targetId !== "string" || !target.targetId
    || typeof target.archiveId !== "string" || !target.archiveId
    || !NODE_RECEIPT_STATES.includes(receipt.state as typeof NODE_RECEIPT_STATES[number])
    || (receipt.stateUpdatedAt !== undefined && (!Number.isFinite(receipt.stateUpdatedAt) || receipt.stateUpdatedAt < 0))
    || !Number.isSafeInteger(planGeneration) || planGeneration < 1) return false;
  if (!nodeId || !jobId || receipt.jobId !== jobId || !Number.isFinite(now)) return false;
  if (receipt.bv !== undefined && receipt.bv !== target.archiveId) return false;
  const persistedPlan = ledger.getUploadPlan(streamKey);
  if (!persistedPlan) return false;
  try {
    const plan = JSON.parse(persistedPlan) as { nodeId?: unknown; generation?: unknown; biliupJobId?: unknown; uploadJobIds?: unknown };
    const jobIds = [plan.biliupJobId, ...(Array.isArray(plan.uploadJobIds) ? plan.uploadJobIds : [])];
    if (plan.nodeId !== nodeId || plan.generation !== planGeneration || !jobIds.includes(jobId)) return false;
  } catch { return false; }
  const row = ledger.get(streamKey);
  const raw = row?.uploadJournal ?? null;
  const journal = parseJournal(raw);
  if (!journal || journal.legacy) return false;
  if (row?.bv && row.bv !== target.archiveId) return false;
  const nextReceipt: NodeUploadReceipt = {
    nodeId, jobId, planGeneration, targetId: target.targetId, archiveId: target.archiveId,
    proof: "accepted", state: receipt.state,
    ...(Number.isFinite(receipt.stateUpdatedAt) ? { nodeStateUpdatedAt: receipt.stateUpdatedAt } : {}), receivedAt: now,
  };
  const receipts = [...(journal.nodeReceipts ?? [])];
  const index = receipts.findIndex((item) => item.jobId === jobId);
  if (index >= 0) {
    const existing = receipts[index]!;
    const sameIdentity = existing.nodeId === nextReceipt.nodeId
      && existing.planGeneration === nextReceipt.planGeneration
      && existing.targetId === nextReceipt.targetId
      && existing.archiveId === nextReceipt.archiveId;
    if (!sameIdentity) return false;
    if (!nodeReceiptCanAdvance(existing, nextReceipt)) return false;
    const unchanged = existing.state === nextReceipt.state
      && (nextReceipt.nodeStateUpdatedAt === undefined || existing.nodeStateUpdatedAt === nextReceipt.nodeStateUpdatedAt);
    if (!unchanged) receipts[index] = nextReceipt;
  } else receipts.push(nextReceipt);
  const next = JSON.stringify({ ...journal, nodeReceipts: receipts });
  try {
    ledger.saveUploadJournal(streamKey, raw, next, {
      bv: target.archiveId, group: "node_upload", indices: [],
    }, persistedPlan);
    return true;
  } catch {
    const currentRow = ledger.get(streamKey);
    const current = parseJournal(currentRow?.uploadJournal);
    const replayed = current?.nodeReceipts?.find((item) => item.jobId === jobId);
    return currentRow?.bv === target.archiveId && ledger.getUploadPlan(streamKey) === persistedPlan
      && currentRow.uploadJournal === next && !!replayed && sameNodeReceipt(replayed, nextReceipt);
  }
}

function recordQualifiedNodeReceipt(
  ledger: Pick<SyncLedger, "get" | "getUploadPlan" | "saveUploadJournal">,
  streamKey: string, planRaw: string, plan: UploadPlan, nodeId: string, generation: number,
  jobId: string, incoming: ProcessReceipt, now: number,
): boolean {
  try {
    if (!hasPinnedPartProof(plan) || plan.orderKey !== streamKey || plan.nodeId !== nodeId
      || plan.generation !== generation || incoming.jobId !== jobId || !plan.enrollment?.attempted) return false;
    const part = plannedPartReceipt(plan, jobId, incoming.partReceipt);
    if (!part) return false;
    const ref = archiveOfPart(part);
    if ((incoming.bv !== undefined && incoming.bv !== ref?.id)
      || (incoming.targetState != null && (!ref || incoming.targetState.targetId !== ref.targetId || incoming.targetState.archiveId !== ref.id))) return false;
    const row = ledger.get(streamKey);
    const raw = row?.uploadJournal ?? null;
    const journal = parseJournal(raw);
    if (!journal || journal.legacy || journal.generation !== plan.partProof!.journalGeneration
      || journal.entries.length !== 0 || (row?.bv && row.bv !== ref?.id)) return false;
    const nextReceipt: NodeUploadReceipt = { nodeId, jobId, planGeneration: generation, state: incoming.state,
      ...(incoming.stateUpdatedAt === undefined ? {} : { nodeStateUpdatedAt: incoming.stateUpdatedAt }),
      receivedAt: now, partReceipt: part };
    if (!validQualifiedNodeReceipt(nextReceipt)) return false;
    const receipts = [...(journal.nodeReceipts ?? [])];
    if (new Set(receipts.map(item => item.jobId)).size !== receipts.length) return false;
    const index = receipts.findIndex(item => item.jobId === jobId);
    if (index >= 0) {
      const previous = receipts[index]!;
      if (!previous.partReceipt || !validQualifiedNodeReceipt(previous)
        || !partRevisionCanAdvance(previous.partReceipt, part)) return false;
      const newerFact = part.revision > previous.partReceipt.revision;
      if (previous.nodeStateUpdatedAt !== undefined && (nextReceipt.nodeStateUpdatedAt === undefined
        || nextReceipt.nodeStateUpdatedAt < previous.nodeStateUpdatedAt)) return false;
      if (!nodeReceiptCanAdvance(previous, nextReceipt)
        && !(newerFact && (previous.state === "pending" || previous.state === "running")
          && nextReceipt.state !== "pending")) return false;
      if (sameUploadEvidence(previous.partReceipt, part) && previous.state === nextReceipt.state
        && previous.nodeStateUpdatedAt === nextReceipt.nodeStateUpdatedAt) {
        return ledger.getUploadPlan(streamKey) === planRaw && ledger.get(streamKey)?.uploadJournal === raw;
      }
      receipts[index] = nextReceipt;
    } else receipts.push(nextReceipt);
    const next = JSON.stringify({ ...journal, nodeReceipts: receipts });
    try {
      ledger.saveUploadJournal(streamKey, raw, next, undefined, planRaw);
      return true;
    } catch {
      return ledger.getUploadPlan(streamKey) === planRaw && ledger.get(streamKey)?.uploadJournal === next;
    }
  } catch { return false; }
}

/** Persist every target checkpoint exposed by one node-queue observation. */
export function recordNodeUploadDispatch(
  ledger: Pick<SyncLedger, "get" | "getUploadPlan" | "saveUploadJournal">,
  streamKey: string,
  plan: UploadPlan,
  dispatch: UploadDispatch,
  now = Date.now,
): boolean {
  return recordNodeUploadDispatchCoverage(ledger, streamKey, plan, dispatch, now).complete;
}

/**
 * Persist each factual checkpoint independently while returning job-ID keyed coverage for the
 * held-dispatch boundary. A sibling failure must not hide a sibling that was durably recorded.
 */
export function recordNodeUploadDispatchCoverage(
  ledger: Pick<SyncLedger, "get" | "getUploadPlan" | "saveUploadJournal">,
  streamKey: string,
  plan: UploadPlan,
  dispatch: UploadDispatch,
  now = Date.now,
): NodeUploadDispatchCoverage {
  if (dispatch.phase === "blocked" && dispatch.receipts && plan.partProof !== undefined) {
    return recordNodeUploadDispatchCoverage(ledger, streamKey, plan, { phase: "part-chain-waiting", receipts: dispatch.receipts }, now);
  }
  if (dispatch.phase === "part-chain-enqueued" && plan.partProof !== undefined) {
    const receipts: ProcessReceipt[] = [];
    for (const result of dispatch.results) {
      if (result.state !== "stale" && result.state !== "rejected") receipts.push({ ...result, state: result.state, leaseAlive: false });
    }
    return recordNodeUploadDispatchCoverage(ledger, streamKey, plan, { phase: "part-chain-waiting", receipts }, now);
  }
  if (dispatch.phase === "biliup") {
    const persisted = recordNodeUploadReceipt(ledger, streamKey, plan.nodeId, plan.generation, plan.biliupJobId, dispatch.receipt, now());
    return {
      expectedJobIds: [plan.biliupJobId],
      persistedJobIds: persisted ? [plan.biliupJobId] : [],
      uncoveredJobIds: persisted ? [] : [plan.biliupJobId],
      complete: persisted,
    };
  }
  if (dispatch.phase !== "part-chain" && dispatch.phase !== "part-chain-waiting") {
    return { expectedJobIds: [], persistedJobIds: [], uncoveredJobIds: [], complete: true };
  }
  const ids = plan.uploadJobIds ?? [];
  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    return { expectedJobIds: ids, persistedJobIds: [], uncoveredJobIds: ids, complete: false };
  }
  const planned = new Set(ids);
  if (plan.partProof !== undefined) {
    try {
      const current = ledger.getUploadPlan(streamKey);
      if (!current || !sameUploadEvidence(JSON.parse(current), plan)) {
        return { expectedJobIds: ids, persistedJobIds: [], uncoveredJobIds: ids, complete: false };
      }
    } catch { return { expectedJobIds: ids, persistedJobIds: [], uncoveredJobIds: ids, complete: false }; }
  }
  const byJobId = new Map<string, ProcessReceipt>();
  const duplicateIds = new Set<string>();
  const unexpectedIds = new Set<string>();
  for (const receipt of dispatch.receipts) {
    if (!receipt.jobId || !planned.has(receipt.jobId)) {
      if (receipt.jobId) unexpectedIds.add(receipt.jobId);
      continue;
    }
    if (byJobId.has(receipt.jobId)) {
      duplicateIds.add(receipt.jobId);
      continue;
    }
    byJobId.set(receipt.jobId, receipt);
  }
  const persistedJobIds: string[] = [];
  const uncoveredJobIds = new Set<string>([...duplicateIds, ...unexpectedIds]);
  for (const jobId of ids) {
    const receipt = byJobId.get(jobId);
    if (!receipt || duplicateIds.has(jobId) || (!receipt.partReceipt && !hasTargetCheckpoint(receipt))
      || !recordNodeUploadReceipt(ledger, streamKey, plan.nodeId, plan.generation, jobId, receipt, now())) {
      uncoveredJobIds.add(jobId);
      continue;
    }
    persistedJobIds.push(jobId);
  }
  const complete = dispatch.receipts.length === ids.length
    && unexpectedIds.size === 0
    && duplicateIds.size === 0
    && persistedJobIds.length === ids.length;
  return { expectedJobIds: ids, persistedJobIds, uncoveredJobIds: [...uncoveredJobIds], complete };
}

/** Prevent an unjournaled node checkpoint from becoming a master or part-chain checkpoint. */
export function holdUnjournaledNodeDispatch(
  dispatch: UploadDispatch,
  coverage: boolean | NodeUploadDispatchCoverage,
): UploadDispatch {
  const complete = typeof coverage === "boolean" ? coverage : coverage.complete;
  const persisted = typeof coverage === "boolean" ? new Set<string>() : new Set(coverage.persistedJobIds);
  if (dispatch.phase === "blocked" && dispatch.receipts && !complete) {
    return { ...dispatch, receipts: dispatch.receipts.map(receipt => persisted.has(receipt.jobId) ? receipt : redactNodeReceipt(receipt)) };
  }
  if (dispatch.phase === "part-chain-enqueued" && !complete) {
    return { ...dispatch, results: dispatch.results.map(result => {
      if (persisted.has(result.jobId)) return result;
      const redacted = { ...result };
      delete redacted.partReceipt;
      delete (redacted as { bv?: unknown }).bv;
      delete (redacted as { targetState?: unknown }).targetState;
      return redacted;
    }) };
  }
  if (dispatch.phase === "part-chain" || dispatch.phase === "part-chain-waiting") {
    if (complete) return dispatch;
    return {
      ...dispatch,
      receipts: dispatch.receipts.map((receipt) =>
        persisted.has(receipt.jobId) ? receipt : redactNodeReceipt(receipt)),
    };
  }
  if (dispatch.phase !== "biliup") return dispatch;
  if (complete && dispatch.receipt.state !== "pending" && dispatch.receipt.state !== "running") return dispatch;
  if (!complete && typeof coverage !== "boolean" && persisted.has(dispatch.receipt.jobId)) return dispatch;
  return { phase: "biliup", receipt: redactNodeReceipt(dispatch.receipt) };
}

type MasterHistoryLedger = Pick<SyncLedger, "get" | "getSteps" | "doneParts" | "getNodeStates">;

function hasPreviousMasterUploadActivity(ledger: MasterHistoryLedger, key: string): boolean {
  const history = ledger.getSteps(key).some((step) =>
    (MASTER_UPLOAD_STEPS.has(step.step) || step.step === "node_upload") && step.phase !== "skipped");
  const parts = UPLOAD_GROUPS.some((group) => ledger.doneParts(key, group).size > 0);
  const nodes = ledger.getNodeStates(key).some((node) => (MASTER_UPLOAD_STEPS.has(node.node) || node.node === "node_upload")
    && !["pending", "skipped", "blocked"].includes(node.state));
  return history || parts || nodes;
}

function hasNodeUploadActivity(ledger: MasterHistoryLedger, key: string): boolean {
  const history = ledger.getSteps(key).some((step) => step.step === "node_upload" && step.phase !== "skipped");
  const nodes = ledger.getNodeStates(key).some((node) => node.node === "node_upload"
    && !["pending", "skipped", "blocked"].includes(node.state));
  return history || nodes;
}

export function masterUploadMayOwnArchive(ledger: MasterHistoryLedger, key: string): boolean {
  const job = ledger.get(key);
  if (!job) return false;
  const raw = job.uploadJournal ?? null;
  if (raw == null) return hasPreviousMasterUploadActivity(ledger, key);
  const journal = parseJournal(raw);
  if (!journal || journal.legacy) return true;
  return !!job.bv || hasNodeUploadActivity(ledger, key)
    || UPLOAD_GROUPS.some((group) => ledger.doneParts(key, group).size > 0)
    || journal.entries.some((entry) => entry.state !== "not-submitted")
    || (journal.nodeReceipts?.length ?? 0) > 0;
}

export function masterUploadHasUnresolvedSubmission(ledger: MasterHistoryLedger, key: string): boolean {
  const job = ledger.get(key);
  if (!job) return false;
  const raw = job.uploadJournal ?? null;
  if (raw == null) return hasPreviousMasterUploadActivity(ledger, key);
  const journal = parseJournal(raw);
  return !journal || journal.legacy
    || (!job.bv && hasNodeUploadActivity(ledger, key))
    || (journal.nodeReceipts?.length ?? 0) > 0
    || journal.entries.some((entry) => entry.state === "intent" || entry.proof === "accepted");
}

/** Called before workflow start events: absence of old upload evidence is not retroactive proof. */
export function prepareMasterUpload(ledger: SyncLedger, key: string): void {
  const job = ledger.get(key);
  if (!job || job.uploadJournal != null) return;
  // A leftover queue plan/status is upload history even when the old dispatcher never logged a step.
  // Treating it as fresh would let the master create a second archive next to pending node rows.
  const legacy = !!job.bv || job.uploadPlan != null || job.uploadStatus != null || hasPreviousMasterUploadActivity(ledger, key);
  ledger.saveUploadJournal(key, null, JSON.stringify({
    version: 1, legacy, entries: [], generation: randomUUID(), runId: randomUUID(),
  } satisfies Journal));
}

export function freshNodeUploadJournalGeneration(ledger: MasterHistoryLedger, key: string): string | null {
  const row = ledger.get(key);
  const journal = parseJournal(row?.uploadJournal);
  return journal && !journal.legacy && journal.generation && !row?.bv && !journal.identity && !journal.failure
    && journal.entries.length === 0 && !journal.nodeReceipts?.length && !hasPreviousMasterUploadActivity(ledger, key)
    ? journal.generation : null;
}

/** Bind failure evidence to one pipeline execution so old upload errors cannot classify later failures. */
export function beginMasterUploadRun(ledger: SyncLedger, key: string): void {
  prepareMasterUpload(ledger, key);
  const raw = ledger.get(key)?.uploadJournal ?? null;
  const journal = parseJournal(raw);
  if (!journal) throw ambiguous("missing or malformed master upload evidence");
  journal.runId = randomUUID();
  ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
}

/** Freeze source membership and the logical per-part map before any request can have an effect. */
export function bindMasterPlan(ledger: SyncLedger, key: string, scope: string, identity: unknown): void {
  prepareMasterUpload(ledger, key);
  const raw = ledger.get(key)?.uploadJournal ?? null;
  const journal = parseJournal(raw);
  if (!journal) throw ambiguous("missing master source plan evidence");
  const next = JSON.stringify(identity);
  const existing = journal.plans?.[scope];
  if (existing === next) return;
  if (journal.entries.length > 0 || (journal.legacy && existing !== undefined)) {
    const message = "source or part plan changed after submission";
    journal.failure = { message: "[append-ambiguous] " + message, code: "unknown", ambiguous: true, runId: journal.runId };
    ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
    throw ambiguous(message);
  }
  // A rescan may legitimately change the plan before any submit was attempted.
  journal.plans = { ...journal.plans, [scope]: next };
  ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
}

type Fingerprint = { value: string; stamps: string[] };

function fileStamp(st: Stats): string {
  return JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]);
}

function sameFileStamps(files: string[], expected: string[]): boolean {
  try {
    return files.length === expected.length && files.every((file, index) => fileStamp(statSync(file)) === expected[index]);
  } catch { return false; }
}

async function fingerprint(files: string[]): Promise<Fingerprint> {
  const entries: Array<{ size: number; sha256: string }> = [];
  const stamps: string[] = [];
  for (const file of files) {
    const st = statSync(file);
    if (!st.isFile() || st.size <= 0) throw new Error("upload input missing or empty");
    const stamp = fileStamp(st);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const after = statSync(file);
    if (fileStamp(after) !== stamp) {
      throw new Error("upload input changed while fingerprinting");
    }
    entries.push({ size: st.size, sha256: hash.digest("hex") });
    stamps.push(stamp);
  }
  return { value: JSON.stringify(entries), stamps };
}

function bindUploadIdentity(deps: PipelineDeps, key: string, journal: Journal, raw: string | null, cookies: string): string | null {
  const targetId = deps.upload.id;
  const accountKey = deps.upload.accountKey({ targetId, locator: cookies });
  const generation = journal.generation ?? randomUUID();
  const credentialFingerprint = createHash("sha256")
    .update(generation)
    .update("\0")
    .update(cookies)
    .update("\0")
    .update(existsSync(cookies) ? readFileSync(cookies) : "missing")
    .digest("hex");
  if (journal.entries.length > 0 && !journal.identity) {
    journal.failure = { message: "[append-ambiguous] upload identity missing for existing submission evidence", code: "unknown", ambiguous: true, runId: journal.runId };
    deps.ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
    throw ambiguous("upload identity missing for existing submission evidence");
  }
  if (journal.identity && (journal.identity.targetId !== targetId || journal.identity.accountKey !== accountKey
    || journal.identity.credentialFingerprint !== credentialFingerprint || journal.identity.generation !== generation)) {
    journal.failure = { message: "[append-ambiguous] upload target or account changed during retry", code: "unknown", ambiguous: true, runId: journal.runId };
    deps.ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
    throw ambiguous("upload target or account changed during retry");
  }
  if (journal.generation !== generation || !journal.identity) {
    journal.generation = generation;
    journal.identity = { targetId, accountKey, credentialFingerprint, generation };
    const next = JSON.stringify(journal);
    try { deps.ledger.saveUploadJournal(key, raw, next); }
    catch {
      const latest = deps.ledger.get(key)?.uploadJournal ?? null;
      const current = parseJournal(latest);
      if (!current?.identity || current.identity.targetId !== targetId || current.identity.accountKey !== accountKey
        || current.identity.credentialFingerprint !== credentialFingerprint || current.identity.generation !== generation) throw ambiguous("upload identity changed concurrently");
      return latest;
    }
    return next;
  }
  return raw;
}

/** Validate persisted successful parts before a resume path skips their upload calls. */
export async function validateMasterParts(
  ledger: SyncLedger, key: string, group: string, files: string[], requireComplete = false,
): Promise<void> {
  const raw = ledger.get(key)?.uploadJournal;
  const journal = parseJournal(raw);
  if (!journal) {
    if (raw != null) throw ambiguous("missing or malformed master upload evidence");
    if (requireComplete && files.length > 0) throw ambiguous("completed upload group has no submission evidence");
    return;
  }
  if (journal.entries.some((entry) => entry.state === "intent")) {
    throw ambiguous("submission has an unresolved intent; refusing completion");
  }
  const submittedEntries = journal.entries.filter((entry) => entry.group === group && entry.state === "submitted");
  for (const entry of submittedEntries) {
    let parsed: unknown;
    try { parsed = JSON.parse(entry.fingerprint) as unknown; }
    catch { rejectJournal(ledger, key, raw!, journal, "submitted part fingerprint is malformed"); }
    const validFingerprint = (value: unknown): value is FileFingerprint => typeof value === "object" && value !== null
      && "size" in value && typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size > 0
      && "sha256" in value && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256);
    if (!Array.isArray(parsed) || parsed.length !== entry.indices.length || !parsed.every(validFingerprint)) {
      rejectJournal(ledger, key, raw!, journal, "submitted part fingerprint is malformed");
    }
    const recorded = parsed;
    for (let offset = 0; offset < entry.indices.length; offset++) {
      const index = entry.indices[offset]!;
      if (index >= files.length) rejectJournal(ledger, key, raw!, journal, `submitted part ${group}[${index}] is missing from the current upload plan (${files.length} parts)`);
      let current: string;
      try { current = (await fingerprint([files[index]!])).value; }
      catch { rejectJournal(ledger, key, raw!, journal, "submitted part is missing or unreadable"); }
      if (current !== JSON.stringify([recorded[offset]])) rejectJournal(ledger, key, raw!, journal, "submitted part changed after confirmation");
    }
  }
  if (requireComplete) {
    const expected = new Set(files.map((_, index) => index));
    const submitted = new Set(submittedEntries.flatMap((entry) => entry.indices));
    const observed = new Set(submittedEntries.filter((entry) => entry.proof !== "accepted").flatMap((entry) => entry.indices));
    const checkpointed = ledger.doneParts(key, group);
    const sameIndices = (left: Set<number>, right: Set<number>): boolean =>
      left.size === right.size && [...left].every((index) => right.has(index));
    if (!sameIndices(submitted, expected) || !sameIndices(checkpointed, observed)) {
      rejectJournal(ledger, key, raw!, journal, "completed upload group does not cover the current part plan");
    }
  }
}

function rejectJournal(ledger: SyncLedger, key: string, raw: string, journal: Journal, message: string): never {
  journal.failure = { message: "[append-ambiguous] " + message, code: "unknown", ambiguous: true, runId: journal.runId };
  ledger.saveUploadJournal(key, raw, JSON.stringify(journal));
  throw ambiguous(message);
}

function ambiguous(message: string): Error {
  return new Error(`[append-ambiguous] ${message}`);
}

function preserveSubmissionReceipt(
  deps: PipelineDeps, key: string, intent: string, journal: Journal, entry: Submission, reason: string,
): never {
  entry.state = "intent";
  const subject = entry.proof === "created" ? `archive creation returned BV=${entry.bv}` : `${entry.proof ?? "unknown"} submission`;
  const message = `[append-ambiguous] ${subject}: ${reason}; evidence remains unresolved`;
  journal.failure = { message, code: "unknown", ambiguous: true, runId: journal.runId };
  const next = JSON.stringify(journal);
  const knownBv = ["created", "accepted", "observed"].includes(entry.proof ?? "")
    && entry.ref?.targetId === journal.identity?.targetId && entry.ref?.id === entry.bv ? entry.bv : undefined;
  try {
    deps.ledger.saveUploadJournal(key, intent, next, knownBv ? { bv: knownBv, group: entry.group, indices: [] } : undefined);
  } catch {
    if (!matchesJournal(deps.ledger, key, next)) {
      throw ambiguous(`${message}; receipt checkpoint could not be confirmed`);
    }
  }
  throw ambiguous(message.slice("[append-ambiguous] ".length));
}

function matchesJournal(ledger: SyncLedger, key: string, expected: string): boolean {
  try { return ledger.get(key)?.uploadJournal === expected; }
  catch { return false; }
}

function hasDailyOwnerCreateProof(
  ledger: SyncLedger,
  key: string,
  daily: { bv: string | null; ownerStreamKey: string | null } | undefined,
  identity: Pick<UploadIdentity, "targetId" | "accountKey">,
  bv: string,
): boolean {
  if (!daily || daily.bv !== bv || !daily.ownerStreamKey || daily.ownerStreamKey === key) return false;
  const owner = ledger.dailyDrafts.get(daily.ownerStreamKey);
  const ownerRow = ledger.get(daily.ownerStreamKey);
  const ownerJournal = parseJournal(ownerRow?.uploadJournal);
  return owner?.state === "submitted" && ownerRow?.bv === bv && !!ownerJournal && !ownerJournal.legacy
    && ownerJournal.identity?.targetId === identity.targetId
    && ownerJournal.identity.accountKey === identity.accountKey
    && ownerJournal.entries.some((entry) => entry.kind === "create" && entry.state === "submitted"
      && entry.proof === "created" && entry.bv === bv && entry.ref?.id === bv
      && entry.ref.targetId === identity.targetId);
}

/** Validate both representations of successful submissions, never infer a missing part from visibility. */
function consistent(ledger: SyncLedger, key: string, journal: Journal): boolean {
  const bv = ledger.get(key)?.bv;
  const groups = UPLOAD_GROUPS;
  for (const group of groups) {
    const submitted = journal.entries.filter((e) => e.group === group && e.state === "submitted");
    const expected = new Set(submitted.filter((entry) => entry.proof !== "accepted").flatMap((e) => e.indices));
    const actual = ledger.doneParts(key, group);
    if (expected.size !== actual.size || [...expected].some((i) => !actual.has(i))) return false;
    if (submitted.some((e) => e.bv !== bv)) return false;
  }
  if (!bv || journal.entries.some((e) => e.kind === "create" && e.state === "submitted" && e.bv === bv)) return true;
  const daily = ledger.dailyDrafts.get(key);
  return !!journal.identity && hasDailyOwnerCreateProof(ledger, key, daily, journal.identity, bv)
    && journal.entries.some((entry) => entry.kind === "append" && entry.group === PART_GROUP_CANONICAL.plain
      && entry.state === "submitted" && entry.proof === "observed" && entry.bv === bv && entry.indices.includes(0));
}

export function masterUploadFailurePlan(ledger: SyncLedger, key: string, error?: unknown): MasterUploadFailurePlan | null {
  const job = ledger.get(key);
  const journal = parseJournal(job?.uploadJournal);
  if (!journal) return job?.uploadJournal == null ? null : classifyUploadOutcome({ ambiguous: true });
  const failureIsCurrent = !!journal.failure?.runId && journal.failure.runId === journal.runId;
  const durableRateLimit = failureIsCurrent && journal.failure?.code === "rate-limit" && !journal.failure.ambiguous;
  const last = durableRateLimit ? journal.failure!.message : error ?? job?.error ?? journal.failure;
  if (journal.legacy || journal.entries.length === 0 || journal.entries.some((entry) => entry.proof === "accepted")
    || !consistent(ledger, key, journal)) {
    return classifyUploadOutcome({ ambiguous: true, error: last });
  }
  const hasSingleRateLimitedRejection = journal.failure?.code === "rate-limit"
    && failureIsCurrent
    && !journal.failure.ambiguous
    && journal.entries.some((entry) => entry.state === "not-submitted" && entry.indices.length === 1);
  if (!hasSingleRateLimitedRejection) return classifyUploadOutcome({ ambiguous: true, error: last });
  const unknown = journal.entries.some((e) => e.state === "intent");
  return {
    ...classifyUploadOutcome({
    bv: job?.bv, intentCommitted: unknown,
    partsConfirmed: !unknown, ambiguous: unknown || journal.failure?.ambiguous,
    error: last,
    }),
    ...(hasSingleRateLimitedRejection ? { retryAttempt: journal.failure?.rateLimitAttempt ?? 1 } : {}),
  };
}

type SubmitInput = {
  deps: PipelineDeps; key: string; group: CanonicalPartGroup; indices: number[]; files: string[];
  bv?: string; create?: UploadOpts; deferred?: boolean;
};

function assertMasterSubmissionActive(ledger: SyncLedger, key: string): void {
  const state = ledger.get(key)?.state;
  if (!state || state === "done" || state === "needs_manual") throw ambiguous("master submission owner is terminal or missing");
}

/** Every master submit is write-ahead fenced. The caller still owns the existing upload slot. */
async function submit(input: SubmitInput): Promise<string> {
  const { deps, key, group, indices, files } = input;
  throwIfAborted(key);
  const daily = assertDailyDraftSubmission(deps, key, !!input.create);
  assertMasterSubmissionActive(deps.ledger, key);
  prepareMasterUpload(deps.ledger, key);
  const raw = deps.ledger.get(key)?.uploadJournal ?? null;
  const journal = parseJournal(raw);
  if (!journal) throw ambiguous("missing or malformed master upload evidence");
  bindUploadIdentity(deps, key, journal, raw, input.create?.cookies ?? deps.cfg.cookies);
  const boundRaw = deps.ledger.get(key)?.uploadJournal ?? null;
  const boundJournal = parseJournal(boundRaw);
  if (!boundJournal) throw ambiguous("missing or malformed master upload identity");
  if (boundJournal.legacy) rejectJournal(deps.ledger, key, boundRaw!, boundJournal, "legacy upload history has no submission proof");
  if (!deps.ledger.get(key)?.bv && hasNodeUploadActivity(deps.ledger, key)) {
    rejectJournal(deps.ledger, key, boundRaw!, boundJournal, "node upload history has no submission proof");
  }
  if (!boundJournal.legacy && !consistent(deps.ledger, key, boundJournal)) throw ambiguous("submission checkpoints disagree");
  if (!files.length || indices.length !== files.length || new Set(indices).size !== indices.length) {
    throw ambiguous("invalid submission part indices");
  }
  const currentBv = deps.ledger.get(key)?.bv;
  const sharedPlainAppend = !!daily?.bv && daily.bv === input.bv && !currentBv
    && group === PART_GROUP_CANONICAL.plain && indices.includes(0);
  if (sharedPlainAppend && !hasDailyOwnerCreateProof(deps.ledger, key, daily, boundJournal.identity!, input.bv!)) {
    rejectJournal(deps.ledger, key, boundRaw!, boundJournal, "daily draft owner create proof is unavailable");
  }
  if ((input.create && currentBv) || (!input.create && (!input.bv
    || (currentBv !== input.bv && !sharedPlainAppend)))) {
    throw ambiguous("upload archive identity changed");
  }
  const fp = await fingerprint(files);
  assertMasterSubmissionActive(deps.ledger, key);
  const overlapping = boundJournal.entries.filter((e) => e.group === group && e.indices.some((i) => indices.includes(i)));
  const previous = overlapping[0];
  if (overlapping.length > 1 || (previous && (JSON.stringify(previous.indices) !== JSON.stringify(indices)
    || previous.kind !== (input.create ? "create" : "append")
    || (previous.fingerprint !== fp.value && previous.state !== "not-submitted")))) {
    throw ambiguous("upload inputs changed since submission");
  }
  if (boundJournal.entries.some((e) => e.state === "intent")) throw ambiguous("unresolved submission intent; refusing to resend");
  if (previous?.state === "submitted") {
    if (!consistent(deps.ledger, key, boundJournal)) throw ambiguous("submission checkpoints disagree");
    return previous.bv!;
  }
  if (daily?.state === "submitted" || daily?.state === "empty") {
    throw ambiguous("daily draft member is already settled; refusing a new submission");
  }
  const entry: Submission = { kind: input.create ? "create" : "append", group, indices, fingerprint: fp.value, state: "intent" };
  const priorRateLimitAttempt = boundJournal.failure?.code === "rate-limit" && !boundJournal.failure.ambiguous
    ? boundJournal.failure.rateLimitAttempt ?? 1 : 0;
  if (previous) boundJournal.entries.splice(boundJournal.entries.indexOf(previous), 1, entry);
  else boundJournal.entries.push(entry);
  delete boundJournal.failure;
  const intent = JSON.stringify(boundJournal);
  try { deps.ledger.saveUploadJournal(key, boundRaw, intent); }
  catch {
    const latestRaw = deps.ledger.get(key)?.uploadJournal ?? null;
    const latest = parseJournal(latestRaw);
    if (latest?.entries.some((entry) => entry.state === "intent")) throw ambiguous("unresolved submission intent; refusing to resend");
    const completed = latest?.entries.find((entry) => entry.group === group && entry.kind === (input.create ? "create" : "append")
      && entry.state === "submitted" && JSON.stringify(entry.indices) === JSON.stringify(indices) && entry.fingerprint === fp.value);
    if (completed && consistent(deps.ledger, key, latest!)) return completed.bv!;
    throw ambiguous("upload evidence changed concurrently");
  }
  if (!sameFileStamps(files, fp.stamps)) {
    entry.state = "not-submitted";
    boundJournal.failure = { message: "[append-ambiguous] upload input changed before submission", code: "unknown", ambiguous: true, runId: boundJournal.runId };
    try { deps.ledger.saveUploadJournal(key, intent, JSON.stringify(boundJournal)); }
    catch { throw ambiguous("upload input changed before submission; durable status remains blocked"); }
    throw ambiguous("upload input changed before submission");
  }
  let receipt: CreateArchiveResult | AppendPartsResult;
  assertMasterSubmissionActive(deps.ledger, key);
  const activeDaily = assertDailyDraftSubmission(deps, key, !!input.create);
  const appendDaily = daily ?? activeDaily;
  if (!input.create && appendDaily && appendDaily.ownerStreamKey !== key
    && !hasDailyOwnerCreateProof(deps.ledger, key, activeDaily, boundJournal.identity!, input.bv!)) {
    throw ambiguous("daily draft owner create proof is unavailable");
  }
  try {
    if (input.create) receipt = await createArchiveReceipt(deps.upload, { ...input.create, proofOnly: true });
    else {
      receipt = await appendArchiveReceipt(deps.upload, {
        bv: input.bv!, files, cookies: deps.cfg.cookies, public: deps.cfg.uploadPrivate === false,
        deferVerificationUntilCleanup: input.deferred, proofOnly: true,
      });
    }
  } catch (error) {
    const unknown = isAppendAmbiguous(error) || isPlainNoBv(error) || isUncertainOutcome(error);
    // Multi-file rejection may follow partial success; the batch is indivisible without server proof.
    const rejected = files.length === 1 && !unknown && !isJobAbort(error) && isUploadRateLimited(error);
    entry.state = rejected ? "not-submitted" : "intent";
    boundJournal.failure = {
      message: String((error as Error)?.message ?? error).slice(-2000),
      code: classifyRetryableFailure(error).code, ambiguous: !rejected, runId: boundJournal.runId,
      ...(rejected ? { rateLimitAttempt: priorRateLimitAttempt + 1 } : {}),
    };
    deps.ledger.saveUploadJournal(key, intent, JSON.stringify(boundJournal));
    if (isJobAbort(error) || rejected) throw error;
    throw ambiguous(boundJournal.failure.message);
  }
  const bv = input.create ? receipt.ref?.id : input.bv;
  if (receipt.ref) entry.ref = { targetId: receipt.ref.targetId, id: receipt.ref.id };
  if (bv) entry.bv = bv;
  if (SUBMISSION_PROOFS.includes(receipt.proof)) entry.proof = receipt.proof;
  if (!bv || (receipt.ref && (receipt.ref.targetId !== boundJournal.identity?.targetId || receipt.ref.id !== bv))
    || (input.create ? receipt.proof !== "created" : !["accepted", "observed"].includes(receipt.proof))) {
    return preserveSubmissionReceipt(deps, key, intent, boundJournal, entry, "target returned no matching submission receipt");
  }
  if (!sameFileStamps(files, fp.stamps)) {
    return preserveSubmissionReceipt(deps, key, intent, boundJournal, entry, "the source file changed after submission");
  }
  entry.state = "submitted";
  entry.bv = bv;
  const completed = JSON.stringify(boundJournal);
  try {
    deps.ledger.saveUploadJournal(key, intent, completed, {
      bv, group, indices: receipt.proof === "accepted" ? [] : indices, seasonPending: !!input.create && !!deps.cfg.uploadMeta.seasonSectionId,
    });
  } catch (error) {
    if (matchesJournal(deps.ledger, key, completed) && consistent(deps.ledger, key, boundJournal)) return bv;
    const reason = `the local success checkpoint failed: ${String((error as Error)?.message ?? error).slice(-200)}`;
    return preserveSubmissionReceipt(deps, key, intent, boundJournal, entry, reason);
  }
  return bv;
}

export async function createMasterArchive(deps: PipelineDeps, key: string, opts: UploadOpts): Promise<string> {
  const files = opts.videos?.length ? opts.videos : opts.video ? [opts.video] : [];
  const daily = claimDailyDraft(deps, key);
  const base = { deps, key, group: PART_GROUP_CANONICAL.plain, indices: files.map((_, index) => index), files };
  if (daily?.bv) return submit({ ...base, bv: daily.bv });
  return submit({ ...base, create: opts });
}

export async function appendMasterParts(
  deps: PipelineDeps, key: string, bv: string, group: CanonicalPartGroup, indices: number[], files: string[], deferred: boolean,
): Promise<void> {
  if (!files.length) return;
  await submit({ deps, key, bv, group, indices, files, deferred });
}

export function hasVerifiedMasterHistory(ledger: SyncLedger, key: string): boolean {
  const journal = parseJournal(ledger.get(key)?.uploadJournal);
  return !!journal && !journal.legacy && !journal.entries.some((entry) => entry.state === "intent" || entry.proof === "accepted")
    && consistent(ledger, key, journal);
}

export function hasResumableMasterHistory(ledger: SyncLedger, key: string): boolean {
  const journal = parseJournal(ledger.get(key)?.uploadJournal);
  return !!journal && !journal.legacy && !journal.failure?.ambiguous
    && !journal.entries.some((entry) => entry.state === "intent") && consistent(ledger, key, journal);
}

export function submittedMasterPartCount(ledger: SyncLedger, key: string, group: CanonicalPartGroup): number {
  if (!hasResumableMasterHistory(ledger, key)) return 0;
  const journal = parseJournal(ledger.get(key)?.uploadJournal)!;
  return new Set(journal.entries.filter((entry) => entry.group === group && entry.state === "submitted")
    .flatMap((entry) => entry.indices)).size;
}

export function hasCompletedDailyUploadGroups(
  ledger: SyncLedger, key: string, groups: readonly { node: StepName; group: CanonicalPartGroup }[],
): boolean {
  const row = ledger.get(key);
  const journal = parseJournal(row?.uploadJournal);
  if (!row?.bv || !journal || journal.legacy || journal.failure || !journal.identity
    || (journal.nodeReceipts?.length ?? 0) > 0 || !consistent(ledger, key, journal)
    || journal.entries.some((entry) => entry.state !== "submitted"
      || entry.proof !== (entry.kind === "create" ? "created" : "observed"))) return false;
  return groups.length > 0 && groups.every(({ node, group }) => {
    const state = ledger.getNodeState(key, node)?.state;
    if (state === "skipped") {
      return ((node === "append_danmu" && group === PART_GROUP_CANONICAL.danmu)
        || (node === "append_livechat" && group === PART_GROUP_CANONICAL.livechat))
        && !journal.entries.some((entry) => entry.group === group)
        && ledger.doneParts(key, group).size === 0;
    }
    if (state !== "done") return false;
    const entries = journal.entries.filter((entry) => entry.group === group && entry.state === "submitted");
    const indices = entries.flatMap((entry) => entry.indices).sort((left, right) => left - right);
    return indices.length > 0 && indices.every((index, offset) => index === offset)
      && entries.every((entry) => entry.bv === row.bv);
  });
}

export function hasMasterUploadFailure(ledger: SyncLedger, key: string): boolean {
  const raw = ledger.get(key)?.uploadJournal;
  const journal = parseJournal(raw);
  return !!raw && (!journal || !!journal.failure || journal.entries.some((e) => e.state === "intent"));
}

/** Pipeline-returned failures and thrown failures share one counting rule. */
export function markMasterFailure(deps: Pick<PipelineDeps, "ledger">, key: string, message: string): void {
  const plan = hasMasterUploadFailure(deps.ledger, key) ? masterUploadFailurePlan(deps.ledger, key, message) : null;
  if (plan && !plan.retryable) {
    deps.ledger.setState(key, "needs_manual", { error: message });
    return;
  }
  deps.ledger.markFailed(key, message, !(plan?.retryable && !plan.countsAsFailure));
}
