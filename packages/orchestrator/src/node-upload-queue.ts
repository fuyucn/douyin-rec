/**
 * Node upload queue dispatch (plan 038 T12): master side of "prep, then biliup" on one pinned node.
 *
 * Two phases because a biliup row needs real input files at enqueue time (the store stats inputs[0]) and the
 * stage part layout is only known once upload-prep has run:
 *   1. enqueue one `upload-prep` row (seq 1);
 *   2. once its receipt is `done`, enqueue one `biliup` row (seq 2) whose inputs are the prep outputs.
 * Both job ids are fixed up front and persisted in `sync_jobs.uploadPlan`, so any re-entry (ssh timeout,
 * master restart) reuses them and the node's idempotent enqueue answers instead of creating a second job.
 * This module never uploads directly, never deletes anything and never calls `_node-abort`.
 */
import { jobIdOf, PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY, validObservationPolicy, type ObservationPolicy, type PartSubject, type EnqueueResult, type PartCtx, type ProcessJob, type ProcessReceipt, type TitleContext } from "@drec/core";
import type { SyncLedger } from "./ledger.js";
import { ProcUnsupported, type Transport } from "./transport.js";
import { hasPinnedPartProof, partOriginForPlan, plannedPartReceipt, sameUploadEvidence, validPartEnrollmentPlan } from "./node-upload-proof.js";

/** Everything needed to enqueue both phases; persisted so the poller can finish an order after a master restart. */
export interface UploadInput {
  prep: PrepSpec;
  meta: BiliupMeta;
  owner: ProcessJob["owner"];
  observationPolicy?: ObservationPolicy | null | false;
}

export interface UploadPlan {
  v: 1 | 2;
  /** Execution node, pinned for the life of the order (the winner may change between rounds, this must not). */
  nodeId: string;
  orderKey: string;
  generation: number;
  prepJobId: string;
  biliupJobId: string;
  /** v2: deterministic upload-part rows, in seq order. Empty until prep reports its parts. */
  uploadJobIds?: string[];
  mode?: "part-chain";
  input: UploadInput;
  partProof?: {
    version: 1;
    capability: typeof QUALIFIED_PART_RECEIPT_CAPABILITY;
    workflow: "whole-order";
    journalGeneration: string;
    observationPolicy: ObservationPolicy | null;
  };
  enrollment?: { jobs: ProcessJob[]; subjects: PartSubject[]; attempted: boolean };
}

export interface PrepSpec {
  segments: string[];
  stageDir: string;
  stem: string;
  mergeSegments: boolean;
  segmentGroupSec: number;
  minSegmentSec: number;
  tsDirect: boolean;
}

export interface BiliupMeta {
  cookies: string;
  title: string;
  tid: number;
  tag: string;
  desc?: string;
  public?: boolean;
  /** Total expected duration of the parts; required for the node's no-draft proof. */
  expectedDurationSec: number;
  /** Part title template + render context; the node uploads each part under its rendered title. */
  partTitleTemplate?: string;
  titleCtx?: TitleContext;
  /** Optional Bilibili season section id; added by the node after its P1 create succeeds. */
  seasonSectionId?: number;
}

export type UploadDispatch =
  | { phase: "prep-enqueued"; result: EnqueueResult }
  | { phase: "prep-waiting"; state: ProcessReceipt["state"] }
  | { phase: "prep-failed"; state: ProcessReceipt["state"]; error?: string }
  | { phase: "blocked"; reason: string; receipts?: ProcessReceipt[] }
  | { phase: "biliup-enqueued"; result: EnqueueResult }
  | { phase: "biliup"; receipt: ProcessReceipt }
  | { phase: "part-chain-enqueued"; results: EnqueueResult[] }
  | { phase: "part-chain-waiting"; receipts: ProcessReceipt[] }
  | { phase: "part-chain-failed"; state: string; error?: string }
  | { phase: "part-chain"; receipts: ProcessReceipt[] };

type LedgerPlanApi = Pick<SyncLedger, "getUploadPlan" | "claimUploadPlan" | "setUploadPlan">;

export function uploadPlanCheckpoint(
  ledger: Pick<SyncLedger, "compareAndSetUploadPlan">, streamKey: string, original: UploadPlan,
): { current(): UploadPlan; persist(plan: UploadPlan): void; assertCurrent(): void } {
  let current = original;
  const persist = (next: UploadPlan): void => {
    ledger.compareAndSetUploadPlan(streamKey, JSON.stringify(current), JSON.stringify(next));
    current = next;
  };
  return { current: () => current, persist, assertCurrent: () => persist(current) };
}

export function planJobIds(orderKey: string, generation: number): Pick<UploadPlan, "prepJobId" | "biliupJobId"> {
  return {
    prepJobId: jobIdOf("upload-prep", `${orderKey}:prep`, generation),
    biliupJobId: jobIdOf("biliup", `${orderKey}:up`, generation),
  };
}

export function partJobIds(orderKey: string, generation: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) => jobIdOf(PART_KINDS.upload, `${orderKey}:part:${i + 1}`, generation));
}

function parsePlan(json: string): UploadPlan {
  const p = JSON.parse(json) as Partial<UploadPlan>;
  const common = typeof p.nodeId === "string" && typeof p.orderKey === "string"
    && Number.isSafeInteger(p.generation) && typeof p.prepJobId === "string" && typeof p.biliupJobId === "string"
    && typeof p.input === "object" && p.input !== null && Array.isArray(p.input.prep?.segments) && typeof p.input.meta === "object";
  const ok = common && (p.v === 1 || (p.v === 2 && p.mode === "part-chain" && Array.isArray(p.uploadJobIds)
    && p.uploadJobIds.every((id) => typeof id === "string" && id !== "")));
  if (!ok) throw new Error("persisted uploadPlan is malformed");
  return p as UploadPlan;
}

/**
 * Load the persisted plan or create it (first writer wins). An existing plan is never recomputed, and an
 * existing plan pinned to another node is an error: switching nodes could produce a second draft.
 */
export function ensureUploadPlan(
  ledger: LedgerPlanApi, streamKey: string, nodeId: string, input: UploadInput, generation = 1,
  opts: { partChain?: boolean; qualified?: { journalGeneration: string; capabilities: readonly string[] } } = {},
): UploadPlan {
  const existing = ledger.getUploadPlan(streamKey);
  if (existing) return checkPinned(parsePlan(existing), nodeId);
  // Fail before persisting: a plan without the duration could never enqueue its biliup row.
  if (!(input.meta.expectedDurationSec > 0)) throw new Error("expectedDurationSec is required to plan a biliup upload");
  const ids = planJobIds(streamKey, generation);
  const plan: UploadPlan = opts.partChain
    ? { v: 2, mode: "part-chain", nodeId, orderKey: streamKey, generation, prepJobId: ids.prepJobId, biliupJobId: "", uploadJobIds: [], input }
    : { v: 1, nodeId, orderKey: streamKey, generation, ...ids, input };
  if (opts.qualified) {
    if (!opts.partChain || !opts.qualified.capabilities.includes(QUALIFIED_PART_RECEIPT_CAPABILITY)
      || !opts.qualified.journalGeneration) throw new Error("Fresh native part proof capability and journal generation are required");
    const selected = input.observationPolicy;
    const policy = selected === undefined || selected === false ? null : selected;
    if (policy !== null && !validObservationPolicy(policy)) throw new Error("Invalid selected observation policy");
    plan.partProof = { version: 1, capability: QUALIFIED_PART_RECEIPT_CAPABILITY, workflow: "whole-order",
      journalGeneration: opts.qualified.journalGeneration, observationPolicy: policy };
  }
  if (!ledger.claimUploadPlan(streamKey, JSON.stringify(plan))) {
    const raced = ledger.getUploadPlan(streamKey);
    if (!raced) throw new Error(`no ledger row for ${streamKey}; cannot persist uploadPlan`);
    return checkPinned(parsePlan(raced), nodeId);
  }
  return plan;
}

function checkPinned(plan: UploadPlan, nodeId: string): UploadPlan {
  if (plan.nodeId !== nodeId) throw new Error(`order ${plan.orderKey} is pinned to node ${plan.nodeId}, not ${nodeId}`);
  return plan;
}

function prepJob(plan: UploadPlan, spec: PrepSpec, owner: ProcessJob["owner"], now: number): ProcessJob {
  const { segments, ...params } = spec;
  return {
    jobId: plan.prepJobId, kind: "upload-prep", logicalKey: `${plan.orderKey}:prep`, generation: plan.generation,
    inputs: segments, params, replaceInputs: false, owner, createdAt: now, orderKey: plan.orderKey, seq: 1,
  };
}

function biliupJob(plan: UploadPlan, meta: BiliupMeta, parts: string[], owner: ProcessJob["owner"], now: number): ProcessJob {
  return {
    jobId: plan.biliupJobId, kind: "biliup", logicalKey: `${plan.orderKey}:up`, generation: plan.generation,
    inputs: parts, params: { ...meta }, replaceInputs: false, owner, createdAt: now,
    orderKey: plan.orderKey, seq: 2, prepJobId: plan.prepJobId,
  };
}

function uploadPartJob(plan: UploadPlan, meta: BiliupMeta, file: string, index: number, owner: ProcessJob["owner"], now: number): ProcessJob {
  const logicalKey = `${plan.orderKey}:part:${index}`;
  const jobId = jobIdOf(PART_KINDS.upload, logicalKey, plan.generation);
  // The stage file lives on the node, so the master cannot stat it. The node fills the exact fp at enqueue.
  const ctx: PartCtx = { v: 1, orderKey: plan.orderKey, index, file, fp: { size: 0, mtimeMs: 0 } };
  return {
    jobId, kind: PART_KINDS.upload, logicalKey, generation: plan.generation, inputs: [file],
    params: { ...meta, partWorkflow: "whole-order", ctx,
      ...(hasPinnedPartProof(plan) ? { partReceiptVersion: 1, partOrigin: partOriginForPlan(plan),
        observationPolicy: plan.partProof!.observationPolicy } : {}) }, replaceInputs: false, owner, createdAt: now,
    orderKey: plan.orderKey, seq: index, prepJobId: plan.prepJobId,
  };
}

async function advanceQualifiedPartChain(
  transport: Transport, original: UploadPlan, now: number, persist?: (plan: UploadPlan) => void,
): Promise<UploadDispatch> {
  let plan = original;
  const hold = (reason: string, receipts?: ProcessReceipt[]): UploadDispatch => ({ phase: "blocked", reason, ...(receipts ? { receipts } : {}) });
  if (!persist) return hold("Qualified node upload requires durable plan CAS before any enqueue");
  const save = (next: UploadPlan): void => {
    if (!persist) throw new Error("Qualified upload enrollment requires durable plan CAS before enqueue");
    persist(next);
    plan = next;
  };
  const ids = plan.uploadJobIds ?? [];
  if (plan.enrollment === undefined && ids.length === 0) {
    const prepRows = await transport.procStatus!([plan.prepJobId]);
    if (prepRows.length > 1 || prepRows.some(row => row.jobId !== plan.prepJobId)) return hold("Conflicting upload preparation receipts");
    const prep = prepRows[0];
    if (!prep) return { phase: "prep-enqueued", result: await enqueueOne(transport, prepJob(plan, plan.input.prep, plan.input.owner, now)) };
    if (prep.state === "pending" || prep.state === "running") return { phase: "prep-waiting", state: prep.state };
    if (prep.state !== "done") return { phase: "prep-failed", state: prep.state, error: prep.error };
    if (!prep.outputs?.length || new Set(prep.outputs).size !== prep.outputs.length) return hold("Preparation has no exact unique part outputs");
    const jobs = prep.outputs.map((file, offset) => uploadPartJob(plan, plan.input.meta, file, offset + 1, plan.input.owner, now));
    save({ ...plan, uploadJobIds: jobs.map(job => job.jobId), enrollment: { jobs, subjects: [], attempted: false } });
  }
  if (!validPartEnrollmentPlan(plan)) return hold("Malformed or historical native enrollment; source and history retained");
  if (!plan.enrollment!.attempted) {
    save({ ...plan, enrollment: { ...plan.enrollment!, attempted: true } });
    if (!transport.enqueue) throw new ProcUnsupported("transport has no enqueue channel");
    const response = await transport.enqueue({ v: 1, jobs: structuredClone(plan.enrollment!.jobs), batch: true });
    const expected = plan.uploadJobIds!;
    if (response.results.length !== expected.length || new Set(response.results.map(row => row.jobId)).size !== expected.length
      || response.results.some(row => !expected.includes(row.jobId))) return hold("Ambiguous native enrollment acknowledgement; inspect original node rows");
    const bad = response.results.find(row => row.state === "rejected" || row.state === "stale");
    if (bad) return { phase: "part-chain-failed", state: bad.state, error: bad.error };
    const subjects: PartSubject[] = [];
    for (const jobId of expected) {
      const row = response.results.find(item => item.jobId === jobId)!;
      const receipt = plannedPartReceipt({ ...plan, enrollment: { ...plan.enrollment!, subjects } }, jobId, row.partReceipt, false);
      if (!receipt) return hold("Node did not return the original qualified enrollment identity");
      subjects.push(receipt.subject);
    }
    save({ ...plan, enrollment: { ...plan.enrollment!, subjects } });
    return { phase: "part-chain-enqueued", results: response.results };
  }
  const receipts = await transport.procStatus!(plan.uploadJobIds!);
  const expected = plan.uploadJobIds!;
  let unsafe = receipts.length !== expected.length || new Set(receipts.map(row => row.jobId)).size !== expected.length
    || receipts.some(row => !expected.includes(row.jobId));
  let subjects = [...plan.enrollment!.subjects];
  for (const jobId of expected) {
    const matches = receipts.filter(item => item.jobId === jobId);
    if (matches.length !== 1) { unsafe = true; continue; }
    const row = matches[0]!;
    const receipt = plannedPartReceipt({ ...plan, enrollment: { ...plan.enrollment!, subjects } }, jobId, row.partReceipt, false);
    if (!receipt) { unsafe = true; continue; }
    if (!subjects.some(subject => subject.jobId === jobId)) subjects.push(receipt.subject);
  }
  subjects = expected.flatMap(jobId => subjects.filter(subject => subject.jobId === jobId));
  if (!sameUploadEvidence(subjects, plan.enrollment!.subjects)) save({ ...plan, enrollment: { ...plan.enrollment!, subjects } });
  if (unsafe) return hold("Original node enrollment is missing or conflicting; never rebind or replay submission", receipts);
  const ordered = expected.map(jobId => receipts.find(row => row.jobId === jobId)!);
  return { phase: ordered.every(row => row.state === "done") ? "part-chain" : "part-chain-waiting", receipts: ordered };
}

async function advancePartChain(
  t: Transport, plan: UploadPlan, now: number, persist?: (plan: UploadPlan) => void,
): Promise<UploadDispatch> {
  const ids = plan.uploadJobIds ?? [];
  const receipts = await t.procStatus!([plan.prepJobId, ...ids]);
  const byId = new Map(receipts.map((r) => [r.jobId, r]));
  if (ids.length === 0) {
    const prep = byId.get(plan.prepJobId);
    if (!prep) return { phase: "prep-enqueued", result: await enqueueOne(t, prepJob(plan, plan.input.prep, plan.input.owner, now)) };
    if (prep.state === "pending" || prep.state === "running") return { phase: "prep-waiting", state: prep.state };
    if (prep.state !== "done") return { phase: "prep-failed", state: prep.state, ...(prep.error ? { error: prep.error } : {}) };
    if (!prep.outputs?.length) return { phase: "blocked", reason: "prep is done but the receipt carries no outputs (old node bundle?)" };
    const jobs = prep.outputs.map((file, i) => uploadPartJob(plan, plan.input.meta, file, i + 1, plan.input.owner, now));
    if (!t.enqueue) throw new ProcUnsupported("transport has no enqueue channel");
    const res = await t.enqueue({ v: 1, jobs, batch: true });
    const bad = res.results.find((r) => r.state === "rejected" || r.state === "stale");
    if (bad) return { phase: "part-chain-failed", state: bad.state, ...(bad.error ? { error: bad.error } : {}) };
    persist?.({ ...plan, uploadJobIds: jobs.map((j) => j.jobId) });
    return { phase: "part-chain-enqueued", results: res.results };
  }
  if (ids.some((id) => !byId.has(id))) {
    const missing = ids.filter((id) => !byId.has(id));
    return { phase: "part-chain-failed", state: "missing", error: `node lost upload-part rows: ${missing.join(", ")}` };
  }
  const parts = ids.map((id) => byId.get(id)!);
  const bad = parts.find((r) => r.state !== "done" && r.state !== "pending" && r.state !== "running" && r.state !== "reconciling");
  if (bad) return { phase: "part-chain-failed", state: bad.state, ...(bad.error ? { error: bad.error } : {}) };
  if (parts.every((r) => r.state === "done")) return { phase: "part-chain", receipts: parts };
  return { phase: "part-chain-waiting", receipts: parts };
}

async function enqueueOne(t: Transport, job: ProcessJob): Promise<EnqueueResult> {
  if (!t.enqueue) throw new ProcUnsupported("transport has no enqueue channel");
  const res = await t.enqueue({ v: 1, jobs: [job] });
  const r = res.results.find((x) => x.jobId === job.jobId);
  if (!r) throw new Error(`enqueue response is missing ${job.jobId}`);
  return r;
}

/**
 * Advance one order by at most one step. Safe to call every poll: it only enqueues what the node does not
 * already know, and a transport failure is simply retried by the next call (ids are fixed by the plan).
 */
export async function advanceUpload(
  t: Transport, plan: UploadPlan, opts: { now?: () => number; persist?: (plan: UploadPlan) => void } = {},
): Promise<UploadDispatch> {
  if (!t.procStatus) throw new ProcUnsupported("transport has no status channel");
  const { prep: prepSpec, meta, owner } = plan.input;
  const now = (opts.now ?? Date.now)();
  if (plan.partProof !== undefined) {
    if (!hasPinnedPartProof(plan)) return { phase: "blocked", reason: "Invalid native proof pin; preserve historical work" };
    return advanceQualifiedPartChain(t, plan, now, opts.persist);
  }
  if (plan.v === 2) return advancePartChain(t, plan, now, opts.persist);
  const receipts = await t.procStatus([plan.prepJobId, plan.biliupJobId]);
  const byId = new Map(receipts.map((r) => [r.jobId, r]));
  const up = byId.get(plan.biliupJobId);
  if (up) return { phase: "biliup", receipt: up };
  const prep = byId.get(plan.prepJobId);
  if (!prep) return { phase: "prep-enqueued", result: await enqueueOne(t, prepJob(plan, prepSpec, owner, now)) };
  if (prep.state === "pending" || prep.state === "running") return { phase: "prep-waiting", state: prep.state };
  if (prep.state !== "done") return { phase: "prep-failed", state: prep.state, ...(prep.error ? { error: prep.error } : {}) };
  if (!prep.outputs?.length) return { phase: "blocked", reason: "prep is done but the receipt carries no outputs (old node bundle?)" };
  return { phase: "biliup-enqueued", result: await enqueueOne(t, biliupJob(plan, meta, prep.outputs, owner, now)) };
}
