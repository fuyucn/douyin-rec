import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY, jobIdOf, partLogicalKey, rollingSidecarPathOf,
  type ObservationPolicy, type PartCtx, type ProcessJob, type RollingOrderStatus, type TitleContext,
} from "@drec/core";
import { ProcQueueStore, type ProcJobRecord } from "@drec/proc-queue";
import { drecRoot } from "./paths.js";
import { resolveDbPath } from "./db.js";
import { enrollPart, nodeAllowedRoots } from "./node-enqueue.js";

export const ROLLING_OBSERVATION_POLICY: ObservationPolicy = {
  maxAttempts: 12, maxActiveMs: 120_000, delaysMs: [5_000, 15_000, 30_000, 60_000],
};

export interface QueueMeta {
  cookies: string;
  title: string;
  tid: number;
  tag: string;
  desc?: string;
  public: boolean;
  seasonSectionId?: number;
  partTitleTemplate?: string;
  /** Immutable rendering context for `partTitleTemplate` (plans/049 part title parity). */
  titleCtx?: TitleContext;
}

export interface QueuePartInput {
  file: string;
  index: number;
  seq?: number;
  orderKey: string;
  bv?: string;
  meta: QueueMeta;
  expectedDurationSec?: number;
  taskId?: number;
  /** Trusted local recording root for a standalone `record --out` outside the data root. */
  recordRoot?: string;
  log?: (message: string) => void;
}

export type EnqueuePartResult = "queued" | "already" | "failed" | "terminal" | "blocked";

function partJob(input: QueuePartInput, seq: number, generation: number, pinned?: ProcessJob): ProcessJob {
  const logicalKey = partLogicalKey(input.orderKey, seq);
  const source = statSync(input.file);
  const ctx: PartCtx = { v: 1, orderKey: input.orderKey, index: seq, file: input.file,
    fp: { size: source.size, mtimeMs: source.mtimeMs } };
  const metadata = pinned ? Object.fromEntries(["cookies", "title", "tid", "tag", "desc", "public", "seasonSectionId", "partTitleTemplate", "titleCtx"]
    .filter(key => pinned.params[key] !== undefined).map(key => [key, pinned.params[key]])) : input.meta;
  return {
    jobId: jobIdOf(PART_KINDS.upload, logicalKey, generation), kind: PART_KINDS.upload, logicalKey, generation,
    inputs: [input.file], replaceInputs: false, orderKey: input.orderKey, seq,
    owner: { streamKey: input.orderKey, ...(input.taskId !== undefined ? { taskId: input.taskId } : {}) }, createdAt: Date.now(),
    params: { ...metadata, ctx, partWorkflow: "rolling", partReceiptVersion: 1,
      partOrigin: { kind: "local", orderKey: input.orderKey, generation }, observationPolicy: ROLLING_OBSERVATION_POLICY,
      sidecarPath: rollingSidecarPathOf(input.file), sidecarIndex: input.index, queueOrderKey: input.orderKey,
      ...(input.expectedDurationSec ? { expectedDurationSec: input.expectedDurationSec } : {}),
    },
  };
}

function enqueue(input: QueuePartInput, skip: boolean): EnqueuePartResult {
  let store: ProcQueueStore | undefined;
  try {
    store = new ProcQueueStore(resolveDbPath());
    const file = existsSync(input.file) ? realpathSync(input.file) : input.file;
    // A standalone `record --out <custom-dir>` writes outside the data root; its recorder explicitly
    // supplies that root. Remote `_enqueue` keeps the narrower `nodeAllowedRoots` boundary.
    const roots = [...nodeAllowedRoots(drecRoot())];
    if (input.recordRoot) {
      const root = resolve(input.recordRoot);
      try { roots.push(realpathSync(root)); } catch { roots.push(root); }
    }
    const status = store.rollingOrder(input.orderKey);
    const prior = status?.manifest.sources.find(source => source.file === file);
    const first = status?.manifest.sources.find(source => source.jobId);
    const pinned = first?.jobId ? store.get(first.jobId) : null;
    const source = { file, index: input.index, session: rollingSidecarPathOf(file) };
    const skipSource = prior ? !prior.jobId : skip;
    const state = store.enqueueRollingSource(source, input.orderKey, roots, skipSource ? undefined : (seq, generation, existing?: ProcJobRecord) => {
      const job = existing ?? partJob({ ...input, file }, seq, generation, pinned ?? undefined);
      const enrollment = enrollPart(job, roots, drecRoot(), { capabilities: [QUALIFIED_PART_RECEIPT_CAPABILITY] }, existing);
      if (!enrollment) throw new Error("Qualified rolling enrollment is unavailable");
      if (pinned?.partReceipt.kind === "qualified"
        && JSON.stringify(enrollment.subject.account) !== JSON.stringify(pinned.partReceipt.receipt.subject.account)) throw new Error("Rolling upload account changed");
      return { job, enrollment };
    });
    if (state === "done" || state === "skipped") return "already";
    if (state === "pending" || state === "running" || state === "reconciling") return "queued";
    return "terminal";
  } catch (error) {
    input.log?.("[rolling-queue] Admission held; preserve source: " + String((error as Error).message));
    return "failed";
  } finally { store?.close(); }
}

export function enqueueRollingUploadPart(input: QueuePartInput): EnqueuePartResult { return enqueue(input, false); }
export function enqueueRollingSkipPart(input: QueuePartInput): EnqueuePartResult { return enqueue(input, true); }

export function importRollingConfirmedPart(input: QueuePartInput & { bv: string; withCleanup?: boolean }): EnqueuePartResult {
  input.log?.("[rolling-queue] Legacy confirmations cannot authorize replay or deletion; manual review required");
  return "blocked";
}

export function sealRollingQueue(orderKey: string, files: readonly string[], broadcastEnded: boolean): void {
  if (files.length === 0) return;
  // Admission stores realpaths; a recording root may be a symlink, so sealing must use the same canon.
  const canonical = files.map(file => { try { return realpathSync(file); } catch { return file; } });
  const store = new ProcQueueStore(resolveDbPath());
  try { store.sealRollingSession(orderKey, rollingSidecarPathOf(canonical[0]!), canonical, broadcastEnded); }
  finally { store.close(); }
}

export function rollingQueueStatus(orderKey: string): RollingOrderStatus | null {
  const store = new ProcQueueStore(resolveDbPath());
  try { return store.rollingOrder(orderKey); } finally { store.close(); }
}

export function queueOrderHasRows(orderKey: string): boolean {
  const store = new ProcQueueStore(resolveDbPath());
  try { return !!store.rollingOrder(orderKey) || store.countOpenOrderRows(orderKey, PART_KINDS.upload) > 0; }
  finally { store.close(); }
}

export function rollingQueueMaxSeq(orderKey: string): number {
  const store = new ProcQueueStore(resolveDbPath());
  try { return store.rollingOrder(orderKey)?.manifest.sources.length ?? store.maxPartSeq(orderKey); }
  finally { store.close(); }
}
