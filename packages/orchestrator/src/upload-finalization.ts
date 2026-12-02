import type { NotifyEvent } from "@drec/core";
import type { FinalizationHold, FinalizationSnapshot, SyncLedger } from "./ledger.js";
import { MASTER_UPLOAD_STEPS } from "./master-upload.js";
import { PART_GROUP_CANONICAL } from "./verify.js";
import { hasPinnedPartProof, qualifyNodeUpload } from "./node-upload-proof.js";
import type { UploadPlan } from "./node-upload-queue.js";
import type { JobState } from "./ledger.js";

export const UPLOAD_FINALIZATION_HOLD = "Upload finalization requires native member identity qualification; evidence and sources retained for manual review";

/** Queue ownership never opens cleanup. Only the existing atomic ledger operation may finish it. */
export function ownedNodeUploadState(ledger: SyncLedger, streamKey: string): { state: JobState; bv?: string } | null {
  const row = ledger.get(streamKey);
  if (!row?.uploadPlan) return null;
  try {
    const plan = JSON.parse(row.uploadPlan) as UploadPlan;
    if (!hasPinnedPartProof(plan) || plan.orderKey !== streamKey) return null;
    if (row.uploadJournal && qualifyNodeUpload(row.uploadPlan, row.uploadJournal)
      && ledger.completeNodeUpload(streamKey, row.uploadPlan, row.uploadJournal)) {
      return { state: "done", bv: ledger.get(streamKey)?.bv };
    }
    return row.state === "done" ? null : { state: row.state, bv: row.bv };
  } catch { return null; }
}

const reporting = new WeakMap<SyncLedger, Set<string>>();

function logFinalization(log: (message: string) => void, message: string): void {
  try { log(message); }
  catch { try { console.error(message + " (logging failed)"); } catch {} }
}

function releaseFinalizationReport(ledger: SyncLedger, streamKey: string): void {
  const active = reporting.get(ledger);
  active?.delete(streamKey);
  if (!active?.size) reporting.delete(ledger);
}

function reportFinalization(ledger: SyncLedger, streamKey: string, result: FinalizationHold, log: (message: string) => void, notify?: (event: NotifyEvent) => void): void {
  const active = reporting.get(ledger) ?? new Set<string>();
  if (active.has(streamKey)) return;
  reporting.set(ledger, active); active.add(streamKey);
  let pending = false;
  try {
    logFinalization(log, UPLOAD_FINALIZATION_HOLD + " (" + result + ")");
    if (result === "already-held" || !notify) return;
    const message = result === "held" ? UPLOAD_FINALIZATION_HOLD
      : "Upload finalization blocked; durable hold unconfirmed (" + result + "); evidence and sources retained for manual review";
    const failed = (): void => logFinalization(console.error, "Upload finalization notification failed; cleanup remains blocked");
    try {
      const sent = notify({ kind: "error", stage: "finalization", message,
        ctx: { streamKey, step: "upload-finalization", result: "error", next: "Review native member identity before cleanup" } });
      pending = true;
      Promise.resolve(sent).catch(failed).finally(() => releaseFinalizationReport(ledger, streamKey));
    } catch { failed(); }
  } finally { if (!pending) releaseFinalizationReport(ledger, streamKey); }
}

export function blockUploadFinalization(ledger: SyncLedger, streamKey: string, log: (message: string) => void, original?: FinalizationSnapshot, notify?: (event: NotifyEvent) => void): string {
  let result: FinalizationHold = "unconfirmed";
  try {
    const snapshot = original ?? ledger.captureFinalizationSnapshot(streamKey);
    if (snapshot.streamKey !== streamKey) throw new Error("Finalization operation identity changed");
    result = ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD);
  } catch {}
  reportFinalization(ledger, streamKey, result, log, notify);
  return UPLOAD_FINALIZATION_HOLD;
}

export function hasUploadFinalizationHistory(ledger: SyncLedger, streamKey: string): boolean {
  const row = ledger.get(streamKey);
  return !row || row.state === "done" || !!row.bv || row.uploadJournal != null || row.uploadPlan != null || row.uploadStatus != null
    || Object.values(PART_GROUP_CANONICAL).some((group) => ledger.doneParts(streamKey, group).size > 0)
    || ledger.getNodeStates(streamKey).some((node) => node.state !== "skipped" && node.state !== "pending"
      && (MASTER_UPLOAD_STEPS.has(node.node) || node.node === "node_upload"))
    || ledger.getSteps(streamKey).some((step) => MASTER_UPLOAD_STEPS.has(step.step) || step.step === "node_upload");
}
