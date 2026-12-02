/**
 * Durable node-order plan types (formerly the whole-order queue, removed in #769).
 *
 * The queue dispatch/poller is gone; these shapes remain only so historical `sync_jobs.uploadPlan`
 * evidence and node receipts can still be parsed and held for manual review.
 */
import type { EnqueueResult, ObservationPolicy, PartSubject, ProcessJob, ProcessReceipt, TitleContext } from "@drec/core";
import type { QUALIFIED_PART_RECEIPT_CAPABILITY } from "@drec/core";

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
