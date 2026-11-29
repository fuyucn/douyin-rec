/**
 * Built-in upload-part execution is held until a qualified per-part observer exists.
 * Workflow policy, legacy ACKs and persisted history cannot authorize submission or cleanup.
 */
import { PART_KINDS, PART_WORKFLOW_TEMPLATES, type ProcessContext, type ProcessJob, type ProcessResult, type Processor } from "@drec/core";
import type { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import type { BiliupDeps, Supervisor } from "./biliup.js";

/** Explicit workflow mode in job.params; missing/invalid = no chaining (fail-closed). */
export const PART_WORKFLOW_PARAM = "partWorkflow";

const UPLOAD_PART_PROOF_HOLD = "upload-part executor has no qualified per-part observation; preserve source and history for manual review";

export interface UploadPartDeps extends BiliupDeps {
  /** Retained injection contract; held execution does not inspect the file fingerprint. */
  stat?: (path: string) => { size: number; mtimeMs: number };
  now?: () => number;
  /** Retained injection contract; held execution does not associate a season. */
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

/** Preserve the direct-entry contract without allowing a bypass around processor admission. */
export async function runOneBiliupPart(
  _job: ProcessJob, _context: ProcessContext, _deps: UploadPartDeps, _supervisor: Supervisor,
): Promise<ProcessResult> {
  throw new Error(UPLOAD_PART_PROOF_HOLD);
}

export function makeUploadPartProcessor(_deps: UploadPartDeps = {}): Processor {
  return {
    kind: PART_KINDS.upload,
    resource: "upload",
    lane: "biliup",
    retryable: false,
    interruptible: false,
    validate(): string { return UPLOAD_PART_PROOF_HOLD; },
    estimateDiskBytes(): number { return 0; },
    async run(): Promise<ProcessResult> { throw new Error(UPLOAD_PART_PROOF_HOLD); },
    verifyStopped(): Promise<"safe" | "uncertain"> { return Promise.resolve("uncertain"); },
    recover(): Promise<"uncertain"> { return Promise.resolve("uncertain"); },
  };
}

export const uploadPartProcessor: Processor = makeUploadPartProcessor();
