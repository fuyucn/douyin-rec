import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  PART_KINDS, PART_WORKFLOW_TEMPLATES, QUALIFIED_PART_RECEIPT_CAPABILITY, RETRY_BACKOFF_MS,
  assertJobInvariants, decodePartReceipt, formatPartTitle, redactProcLog, validObservationPolicy,
  type PartCtx, type PartReceipt, type ProcessContext, type ProcessJob, type ProcessResult,
  type Processor, type UploadTarget,
} from "@drec/core";
import { seasonCheckpointState } from "@drec/bilibili-api";
import type { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import { UposRateLimited } from "@drec/zero-upload";
import { cookiesOf, params, type BiliupDeps, type Supervisor } from "./biliup.js";
import { UPOS_TARGET_ID } from "./upos-target.js";

/** Explicit workflow mode in job.params; missing/invalid = no chaining (fail-closed). */
export const PART_WORKFLOW_PARAM = "partWorkflow";

const UPLOAD_PART_PROOF_HOLD = "upload-part executor has no qualified per-part observation; preserve source and history for manual review";

export interface UploadPartDeps extends BiliupDeps {
  targetFor?: (job: ProcessJob) => UploadTarget;
  stat?: (path: string) => { size: number; mtimeMs: number };
  now?: () => number;
  addSeason?: typeof addArchiveToSeasonIfConfigured;
}

function workflowMode(job: ProcessJob): keyof typeof PART_WORKFLOW_TEMPLATES | null {
  const value: unknown = job.params[PART_WORKFLOW_PARAM];
  return value === "live-pump" || value === "rolling" || value === "whole-order" ? value : null;
}

/** Workflow policy only; this does not qualify observation or authorize execution/cleanup. */
export function shouldChainCleanup(job: ProcessJob): boolean {
  const mode = workflowMode(job);
  return mode !== null && PART_WORKFLOW_TEMPLATES[mode].cleanupAt === "part-confirmed";
}

export async function runOneBiliupPart(
  job: ProcessJob, context: ProcessContext, deps: UploadPartDeps, _supervisor: Supervisor,
): Promise<ProcessResult> {
  return executePart(job, context, deps, false);
}

function validateQualified(job: ProcessJob): string | null {
  const raw = Object.getOwnPropertyDescriptor(job, "params")?.value as ProcessJob["params"] | undefined;
  if (raw?.partWorkflow === "whole-order") return "Node whole-order upload was removed; source retained for manual review";
  if (raw?.partReceiptVersion !== 1 || raw.partWorkflow !== "rolling") return UPLOAD_PART_PROOF_HOLD;
  if (raw.observationPolicy !== null && !validObservationPolicy(raw.observationPolicy))
    return "Explicit null or a valid selected observation policy is required; source retained";
  const origin = raw.partOrigin as import("@drec/core").PartOrigin | undefined;
  if (!origin || origin.orderKey !== job.orderKey
    || (origin.kind === "hub" ? origin.planGeneration : origin.kind === "local" ? origin.generation : 0) !== job.generation)
    return "Pinned fresh part origin is required; source retained";
  if (raw.targetId !== undefined && raw.targetId !== UPOS_TARGET_ID) return "Qualified native upload target required; source retained";
  if (job.inputs.length !== 1 || job.replaceInputs || job.kind !== PART_KINDS.upload)
    return "Qualified part requires exactly one retained source";
  try { assertJobInvariants(job, { allowedRoots: [dirname(job.inputs[0]!)] }); }
  catch (error) { return String((error as Error).message); }
  return null;
}

function currentReceipt(job: ProcessJob, context: ProcessContext): PartReceipt {
  const decoded = decodePartReceipt(context.partDelivery?.current());
  if (decoded.kind !== "qualified") throw new Error(UPLOAD_PART_PROOF_HOLD);
  const receipt = decoded.receipt;
  const part = job.params.ctx as PartCtx;
  if (receipt.subject.jobId !== job.jobId || receipt.subject.index !== job.seq
    || receipt.subject.index !== part.index || receipt.subject.source.path !== job.inputs[0]
    || part.file !== receipt.subject.source.path || part.orderKey !== receipt.subject.origin.orderKey
    || part.fp.size !== receipt.subject.source.fp.size || part.fp.mtimeMs !== receipt.subject.source.fp.mtimeMs
    || !isDeepStrictEqual(receipt.subject.origin, job.params.partOrigin)
    || !isDeepStrictEqual(receipt.policy, job.params.observationPolicy))
    throw new Error("Qualified receipt does not match the original job; source retained");
  context.partDelivery!.assertCurrent(receipt.revision);
  return receipt;
}

async function executePart(job: ProcessJob, context: ProcessContext, deps: UploadPartDeps, observeOnly: boolean): Promise<ProcessResult> {
  const invalid = validateQualified(job);
  if (invalid) throw new Error(invalid);
  const receipt = currentReceipt(job, context);
  const target = deps.targetFor?.(job);
  if (target?.id !== UPOS_TARGET_ID || !target.deliverPart || receipt.subject.account.targetId !== target.id)
    throw new Error("Qualified native target unavailable; source retained");
  const selected = params(job);
  const cookies = cookiesOf(selected, deps);
  const cred = target.resolveCredential({ dataRoot: "", explicitPath: cookies });
  if (!cookies || cred.locator !== cookies || cred.targetId !== receipt.subject.account.targetId)
    throw new Error("Original selected native credentials unavailable; source retained");
  const base = { cred, checkpoint: context.partDelivery!, signal: context.signal, log: (m: string) => context.log(redactProcLog(m)), assertOwner: () => {
    context.assertLease(); context.signal.throwIfAborted();
  } };
  if (receipt.stage === "submitted") {
    const partDelivery = await target.deliverPart({ ...base, mode: "observe", receipt });
    if (partDelivery.kind === "hold") context.log("delivery held: " + partDelivery.reason);
    // Recovery: a retryable season failure (or a crash after acceptance) is retried here when the
    // runner re-runs the job. observePart() stays GET-only; only full runs may POST the association.
    if (!observeOnly) await associateDeliveredSeason(deps, selected, { outputs: [], partDelivery }, cookies, context);
    return { outputs: [], partDelivery };
  }
  if (observeOnly || receipt.stage === "rejected") throw new Error("No protected submission to observe; source retained");
  const fence = context.partWriteFence;
  if (!fence) throw new Error("Complete immutable accepted archive prefix unavailable; source retained");
  let title = basename(receipt.subject.source.path);
  if (selected.partTitleTemplate && selected.titleCtx)
    title = formatPartTitle(selected.partTitleTemplate, { ...selected.titleCtx, partIndex: receipt.subject.index }, "plain") ?? title;
  let safePreuploadRejection = false;
  const deliver = async (): Promise<ProcessResult> => {
    base.assertOwner();
    try {
      const partDelivery = await target.deliverPart!({
        ...base, assertOwner: () => { base.assertOwner(); deps.slot?.touch(); context.markProgress(); },
        mode: "submit", receipt, fence,
        file: { path: receipt.subject.source.path, size: receipt.subject.source.fp.size, title },
        archive: { title: selected.title, ...(selected.tid > 0 ? { tid: selected.tid } : {}),
          tags: selected.tag.split(",").filter(Boolean), desc: selected.desc ?? "",
          policy: { visibility: selected.public === true ? "public" : "private", watermark: false, copyright: "self" } },
      });
      if (partDelivery.kind === "hold") context.log("delivery held: " + partDelivery.reason);
      return { outputs: [], partDelivery };
    } catch (error) {
      // UposRateLimited is only thrown for explicit pre-submit refusals (601/406/21566/21540/21186).
      // The native target also reaches here after rolling its receipt back to prepared.
      if (error instanceof UposRateLimited) {
        const current = currentReceipt(job, context);
        if (current.stage === "queued" || current.stage === "prepared") {
          safePreuploadRejection = true;
          context.log("upload rejected before submit: " + error.message);
          throw new Error("upload rate limit; explicit preupload rejection before metadata intent; source retained");
        }
      }
      throw error;
    }
  };
  base.assertOwner();
  context.setState?.({ step: "gate_wait" });
  const slot = deps.slot;
  if (slot && !(await slot.acquire("queue", deps.slotWaitMs ?? 6 * 3600_000)))
    return { outputs: [], retry: { reason: "slot-busy", notBefore: (deps.now ?? Date.now)() + RETRY_BACKOFF_MS } };
  let delivered: ProcessResult;
  try {
    base.assertOwner();
    const gate = deps.gate?.();
    delivered = gate ? await gate.run(deps.accountKey?.(cookies) ?? "", deliver) : await deliver();
  } catch (error) {
    if (safePreuploadRejection) {
      const current = currentReceipt(job, context);
      if (current.stage === "queued" || current.stage === "prepared")
        return { outputs: [], retry: { reason: "transfer-retry", notBefore: (deps.now ?? Date.now)() + RETRY_BACKOFF_MS } };
    }
    throw error;
  } finally { slot?.release(); }
  // Season association is best-effort and idempotent; it runs after the upload slot is released and
  // never turns a successful submission into a failed retry. The checkpoint makes later parts retry
  // a pending association without resubmitting video.
  await associateDeliveredSeason(deps, selected, delivered, cookies, context);
  return delivered;
}

/** Apply the configured Bilibili season association for an accepted submission. */
export async function associateDeliveredSeason(
  deps: UploadPartDeps,
  selected: { seasonSectionId?: number },
  delivered: ProcessResult,
  cookies: string,
  context: Pick<ProcessContext, "seasonState" | "setState" | "log">,
): Promise<void> {
  const sectionId = selected.seasonSectionId;
  if (!sectionId || context.seasonState === "done" || context.seasonState === "failed") return;
  const partDelivery = delivered.partDelivery;
  if (!partDelivery || partDelivery.kind === "deferred-before-submit" || partDelivery.kind === "hold") return;
  const receipt = partDelivery.receipt;
  const ref = "submission" in receipt && receipt.submission.state === "accepted" ? receipt.submission.ref : null;
  const addSeason = deps.addSeason;
  if (!ref || !addSeason) return;
  try {
    const outcome = await addSeason({
      bvid: ref.id, cookiesPath: cookies, sectionId,
      reconcileFirst: context.seasonState === "pending", note: message => context.log(message),
    });
    context.setState?.({ seasonState: seasonCheckpointState(outcome) });
  } catch (error) {
    // addArchiveToSeasonIfConfigured already converts failures into outcomes; this is defensive.
    context.log("season association failed; checkpoint left unchanged: " + String((error as Error)?.message ?? error).slice(0, 160));
  }
}

export function makeUploadPartProcessor(deps: UploadPartDeps = {}): Processor {
  const supported = typeof Object.getOwnPropertyDescriptor(deps, "targetFor")?.value === "function";
  return {
    kind: PART_KINDS.upload,
    resource: "upload",
    lane: "biliup",
    retryable: false,
    interruptible: false,
    capabilities: supported ? [QUALIFIED_PART_RECEIPT_CAPABILITY] : [],
    validate: validateQualified,
    estimateDiskBytes(): number { return 0; },
    run: (job, context) => executePart(job, context, deps, false),
    observePart: (job, context) => executePart(job, context, deps, true),
    verifyStopped(): Promise<"safe" | "uncertain"> { return Promise.resolve("uncertain"); },
    recover(): Promise<"uncertain"> { return Promise.resolve("uncertain"); },
  };
}

export const uploadPartProcessor: Processor = makeUploadPartProcessor();
