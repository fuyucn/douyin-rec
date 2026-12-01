/**
 * Map queue observations onto the ledger (plan 038 T13c).
 *
 * Only the ledger and a notifier are reachable from here, on purpose: finishing or failing a queued upload
 * must never delete recordings (source cleanup stays with the existing, explicitly configured cleanup path).
 * Every non-success outcome goes to needs_manual, never to failed: `failed` would let the reconciler retry
 * and a retry after a possibly-created draft is how duplicate drafts happen.
 */
import type { NotifyEvent } from "@drec/core";
import type { SyncLedger } from "./ledger.js";
import type { UploadDispatch, UploadPlan } from "./node-upload-queue.js";
import { hasPinnedPartProof, plannedPartReceipt, qualifyNodeUpload, sameUploadEvidence } from "./node-upload-proof.js";

export type UploadOutcome =
  | { action: "none" }
  /** BV known but the order is not finished yet (checkpoint only). */
  | { action: "checkpoint"; bv: string }
  | { action: "done"; bv: string }
  | { action: "needs_manual"; reason: string };

const manual = (reason: string): UploadOutcome => ({ action: "needs_manual", reason });
const PART_CHAIN_OBSERVATION_HOLD = "Queued part receipts lack qualified per-part observation; preserve source and history for manual review";

function enqueueFailure(what: string, r: { state: string; error?: string; existingState?: string }): UploadOutcome | null {
  if (r.state === "rejected") return manual(`${what} enqueue rejected: ${r.error ?? "unknown"}${r.existingState ? ` (existing row ${r.existingState})` : ""}`);
  if (r.state === "stale") return manual(`${what} enqueue is stale: its earlier outputs are gone`);
  return null;
}

/** Pure mapping from one poll observation to the action the ledger should take. */
export function mapUploadOutcome(d: UploadDispatch): UploadOutcome {
  switch (d.phase) {
    case "prep-enqueued": return enqueueFailure("prep", d.result) ?? { action: "none" };
    case "biliup-enqueued": return enqueueFailure("biliup", d.result) ?? { action: "none" };
    case "prep-waiting": return { action: "none" };
    case "prep-failed": return manual(`prep ${d.state}${d.error ? `: ${d.error}` : ""} (recover with recover-order --prep)`);
    case "blocked": return manual(d.reason);
    case "biliup": return mapReceipt(d.receipt);
    case "part-chain-enqueued": {
      for (const r of d.results) {
        const bad = enqueueFailure("upload-part", r);
        if (bad) return bad;
        if (r.state === "done") return manual(PART_CHAIN_OBSERVATION_HOLD);
      }
      return { action: "none" };
    }
    case "part-chain-waiting": {
      return d.receipts.some((receipt) => receipt.state === "done")
        ? manual(PART_CHAIN_OBSERVATION_HOLD) : { action: "none" };
    }
    case "part-chain-failed":
      return manual(`upload-part chain ${d.state}${d.error ? `: ${d.error}` : ""} (sources kept; verify the draft)`);
    case "part-chain": {
      return manual(PART_CHAIN_OBSERVATION_HOLD);
    }
  }
}

function mapReceipt(r: { state: string; bv?: string; error?: string; step?: string }): UploadOutcome {
  switch (r.state) {
    case "done":
      return manual(r.bv
        ? "Node upload was accepted, but no qualified per-part observation exists; preserve source and history for manual review"
        : "biliup finished without reporting a BV; verify on the creator center");
    case "pending":
    case "running":
      return r.bv ? { action: "checkpoint", bv: r.bv } : { action: "none" };
    default: {
      const where = r.step ? ` at step ${r.step}` : "";
      const bv = r.bv ? ` (draft ${r.bv} exists; use recover-order --bv)` : "";
      return manual(`biliup ${r.state}${where}${r.error ? `: ${r.error}` : ""}${bv}`);
    }
  }
}

/** Apply an outcome to the ledger. Notifies only when the ledger actually moved to needs_manual. */
export function applyUploadOutcome(
  ledger: Pick<SyncLedger, "get" | "markDone" | "setBv" | "setState">, streamKey: string, o: UploadOutcome, notify?: (e: NotifyEvent) => void,
): void {
  // The ledger accepts same-state writes, so guard here: a settled order is never re-notified or rewritten.
  const cur = ledger.get(streamKey)?.state;
  if (o.action !== "none" && (cur === "done" || (cur === "needs_manual" && o.action !== "done"))) return;
  switch (o.action) {
    case "none": return;
    case "checkpoint": ledger.setBv(streamKey, o.bv); return;
    case "done":
      applyUploadOutcome(ledger, streamKey, manual(PART_CHAIN_OBSERVATION_HOLD), notify);
      return;
    case "needs_manual":
      if (ledger.setState(streamKey, "needs_manual", { error: o.reason })) {
        notify?.({ kind: "error", stage: "同步", message: `${streamKey} queued upload needs manual handling: ${o.reason}` });
      }
  }
}

/** Poller callback: observation -> outcome -> ledger. */
export function completeFromDispatch(
  ledger: Pick<SyncLedger, "get" | "markDone" | "setBv" | "setState"> & Partial<Pick<SyncLedger, "completeNodeUpload">>,
  streamKey: string, d: UploadDispatch, notify?: (e: NotifyEvent) => void, plan?: UploadPlan,
): void {
  if (plan?.partProof !== undefined) {
    if (!hasPinnedPartProof(plan) || plan.orderKey !== streamKey) return;
    if (d.phase === "part-chain" || d.phase === "part-chain-waiting") {
      const expected = plan.uploadJobIds ?? [];
      if (!expected.length || d.receipts.length !== expected.length || new Set(d.receipts.map(item => item.jobId)).size !== expected.length) return;
      for (const jobId of expected) {
        const incoming = d.receipts.find(item => item.jobId === jobId);
        const receipt = incoming && plannedPartReceipt(plan, jobId, incoming.partReceipt);
        if (!incoming || incoming.state !== "done" || !receipt || receipt.stage !== "submitted" || receipt.observation.state !== "observed") return;
      }
      const row = ledger.get(streamKey);
      if (!row?.uploadPlan || !row.uploadJournal || !ledger.completeNodeUpload) return;
      try {
        if (!sameUploadEvidence(JSON.parse(row.uploadPlan), plan) || !qualifyNodeUpload(row.uploadPlan, row.uploadJournal)) return;
        const journal = JSON.parse(row.uploadJournal) as { nodeReceipts: Array<{ jobId: string; partReceipt: unknown; state: string }> };
        if (!d.receipts.every(incoming => journal.nodeReceipts.some(saved => saved.jobId === incoming.jobId
          && saved.state === incoming.state && sameUploadEvidence(saved.partReceipt, incoming.partReceipt)))) return;
        ledger.completeNodeUpload(streamKey, row.uploadPlan, row.uploadJournal);
      } catch {}
      return;
    }
    if (d.phase === "part-chain-enqueued" || d.phase === "prep-enqueued" || d.phase === "prep-waiting") {
      if (d.phase === "part-chain-enqueued" && d.results.some(result => result.state === "rejected" || result.state === "stale")) {
        applyUploadOutcome(ledger, streamKey, mapUploadOutcome(d), notify);
      } else if (d.phase === "prep-enqueued") applyUploadOutcome(ledger, streamKey, mapUploadOutcome(d), notify);
      return;
    }
  }
  applyUploadOutcome(ledger, streamKey, mapUploadOutcome(d), notify);
}
