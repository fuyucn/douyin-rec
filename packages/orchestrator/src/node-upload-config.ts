/**
 * nodeUpload config + the queue/blocking decision (plan 038 T13).
 *
 * Everything here fails closed toward the existing blocking path: queue mode needs an explicit opt-in AND
 * every safety condition below, and any value we cannot confirm counts as "not safe".
 */
import { BILIUP_QUEUE_CAPABILITY, BILIUP_SLOT_CAPABILITY, validObservationPolicy, type ObservationPolicy, type ProcessReceipt } from "@drec/core";
import { ProcUnsupported, type Transport } from "./transport.js";

/** Capability a node advertises once stall death, deploy guard and the -N gate are all in place (T15). */
export const QUEUE_CAPABILITY = BILIUP_QUEUE_CAPABILITY;
/** Advertised once the node serialises queue and rolling uploads on one node-wide slot (plan 038 PR4). */
export const SLOT_CAPABILITY = BILIUP_SLOT_CAPABILITY;

export interface NodeUploadConfig {
  mode: "blocking" | "queue";
  /** How often the master polls each node's queue (ms). */
  pollMs: number;
  /** Warn once when a node has been unreachable for this long (ms). */
  unreachableAlertMs: number;
  /** Default biliup concurrency per node; the node's own setting wins. */
  concurrency: number;
  /** Opt-in per-part upload chain (default false; old prep -> biliup path stays byte-identical). */
  partChain: boolean;
  /**
   * Explicit observation selection for qualified whole-order parts (default null = the supported
   * no-auto-observer mode: durable intent/acceptance only, never done). Absent or invalid stays null.
   */
  observationPolicy: ObservationPolicy | null;
}

export const DEFAULT_NODE_UPLOAD: Readonly<NodeUploadConfig> = {
  mode: "blocking",
  pollMs: 60_000,
  unreachableAlertMs: 10 * 60_000,
  concurrency: 1,
  partChain: false,
  observationPolicy: null,
};

const posInt = (v: unknown, fallback: number, min = 1): number =>
  typeof v === "number" && Number.isFinite(v) && Math.floor(v) >= min ? Math.floor(v) : fallback;

/** Parse `hub.config.json#nodeUpload`. Missing or malformed values fall back to the safe defaults. */
export function parseNodeUploadConfig(raw: unknown, warn?: (message: string) => void): NodeUploadConfig {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const policy = o.observationPolicy;
  const observationPolicy = validObservationPolicy(policy) ? { ...policy, delaysMs: [...policy.delaysMs] } : null;
  // An operator typo must not silently disable observation. Explicit null is the supported no-auto-observer
  // sentinel (and appears in the example config), so only non-null invalid values warn.
  if (policy !== undefined && policy !== null && observationPolicy === null) {
    warn?.("nodeUpload.observationPolicy is invalid; qualified whole-order parts stay in no-auto-observer mode (null)");
  }
  // This combination can enqueue and submit parts but can never observe them; such orders hold at needs_manual.
  if (o.mode === "queue" && o.partChain === true && observationPolicy === null) {
    warn?.("nodeUpload.mode=queue + partChain without observationPolicy: orders can reach accepted but never observed/done");
  }
  return {
    // Only the exact string "queue" opts in; anything else (typos included) stays blocking.
    mode: o.mode === "queue" ? "queue" : "blocking",
    pollMs: posInt(o.pollMs, DEFAULT_NODE_UPLOAD.pollMs, 5_000),
    unreachableAlertMs: posInt(o.unreachableAlertMs, DEFAULT_NODE_UPLOAD.unreachableAlertMs, 1_000),
    concurrency: posInt(o.concurrency, DEFAULT_NODE_UPLOAD.concurrency),
    partChain: o.partChain === true,
    observationPolicy,
  };
}

export interface QueueGateInput {
  cfg: NodeUploadConfig;
  /** Processor kinds / capability strings reported by `_node-capabilities`. */
  capabilities?: readonly string[];
  /** Number of tasks on the node with rolling upload enabled; null/undefined = could not be determined. */
  rollingEnabledCount?: number | null;
  /** True only once the `-N`/runNow 409 gate exists (T17); without it a manual rerun could double-post. */
  runNowGuard: boolean;
}

export type UploadModeDecision = { mode: "queue" } | { mode: "blocking"; reason: string };

/**
 * Rolling upload blocks queue mode until the node can serialise the two on one slot: before that, both would
 * run biliup side by side on the same uplink and account (120s vs 30min budget mismatch). A node advertising
 * `biliup-slot` has the shared slot, so rolling no longer rules queue mode out.
 */
export function rollingBlocksQueue(i: Pick<QueueGateInput, "capabilities" | "rollingEnabledCount">): string | null {
  const slot = i.capabilities?.includes(SLOT_CAPABILITY) === true;
  if (i.rollingEnabledCount == null) return "could not confirm whether rolling upload is enabled on the node";
  if (i.rollingEnabledCount === 0) return null;
  if (slot) return null;
  return `${i.rollingEnabledCount} task(s) on the node use rolling upload`;
}

/** Pure decision: queue only when explicitly configured and every precondition is confirmed. */
export function decideUploadMode(i: QueueGateInput): UploadModeDecision {
  const no = (reason: string): UploadModeDecision => ({ mode: "blocking", reason });
  if (i.cfg.mode !== "queue") return no("nodeUpload.mode is blocking (default)");
  if (!i.capabilities?.includes(QUEUE_CAPABILITY)) return no(`node does not advertise ${QUEUE_CAPABILITY}`);
  const rolling = rollingBlocksQueue(i);
  if (rolling) return no(rolling);
  if (!i.runNowGuard) return no("the -N/runNow 409 gate is not in place");
  return { mode: "queue" };
}

/**
 * How many tasks on the node have rolling upload enabled, read from the node's task list (config, not a
 * snapshot of what is recording right now: a disabled task can be started by the schedule at any minute).
 * null = unknown (no channel, node unreachable, or an old bundle whose DTO has no rolling fields).
 */
export async function rollingEnabledCount(t: Transport): Promise<number | null> {
  if (!t.listTasks) return null;
  try {
    const { tasks } = await t.listTasks();
    if (tasks.some((x) => typeof x.rollingEffective !== "boolean" && typeof x.rollingUpload !== "boolean")) return null;
    return tasks.filter((x) => x.rollingEffective === true || x.rollingUpload === true).length;
  } catch {
    return null;
  }
}

const BLOCKING_STATES: ReadonlySet<ProcessReceipt["state"]> = new Set(["pending", "running", "uncertain"]);

/**
 * May this order fall back to the blocking path? Refused while any of its queue rows is pending, running or
 * uncertain (uncertain is terminal in proc-queue but the outcome is unknown), and whenever the node cannot be
 * asked: an unknown queue state must never be treated as an empty queue.
 */
export async function canFallbackToBlocking(
  t: Transport, ids: readonly string[],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!t.procStatus) return { ok: false, reason: "node has no status channel; queue state unknown" };
  let receipts: ProcessReceipt[];
  try {
    receipts = await t.procStatus([...ids]);
  } catch (e) {
    const why = e instanceof ProcUnsupported ? "node does not support queue status" : `node unreachable (${(e as Error).message})`;
    return { ok: false, reason: `${why}; queue state unknown` };
  }
  const open = receipts.filter((r) => BLOCKING_STATES.has(r.state));
  if (open.length === 0) return { ok: true };
  return { ok: false, reason: `queue rows still ${[...new Set(open.map((r) => r.state))].join("/")}: ${open.map((r) => r.jobId).join(", ")}` };
}
