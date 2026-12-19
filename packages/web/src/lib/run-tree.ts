/**
 * run-tree.ts — pure model of one run's horizontal runtime tree (issue #401).
 *
 * Two shapes, chosen by what really happens:
 *  - `parts`: live upload / rolling — root -> node -> one branch per part (parts are produced one by one).
 *  - `pipeline`: hub post-processing — root -> candidate nodes -> select -> the hub step chain.
 * Nothing here invents progress: a step with no source stays `unknown` / `waiting`.
 */
import type { HubJobDTO, HubPipelineConfig, RollingDeliveryDTO } from "../api/client";
import type { LivePartView, LiveUploadSnapshot } from "@drec/contracts";
import { STAGE_READY } from "@drec/hub-ledger-contract";
import { deriveStepStatuses, stepDetail as detailFromEvents } from "./hub-job-steps";
import { isRetryableNode } from "./hub-job-retry";

export type FlowCfg = HubPipelineConfig;
export type StepState = "done" | "running" | "waiting" | "failed" | "blocked" | "skipped" | "unknown";

export interface TreeStep { key: string; state: StepState; labelKey?: string; detail?: string; durationSec?: number | null; retryable?: boolean }

export interface PartRow {
  index: number;
  steps: TreeStep[];
  state: StepState;
  error?: string;
  bytes?: number;
  capBytes?: number;
  /** Confirmed parts fold into one line; the current / failed one stays open. */
  collapsed: boolean;
}

export interface PartsNode {
  id: string;
  name: string;
  role: "winner" | "candidate" | "standby";
  parts: PartRow[];
  /** Rolling has counts only: parts after the listed ones that are not yet uploaded. */
  pending: number;
  /** Rolling segments whose upload result is unknown (needs a manual check). */
  ambiguous: number;
  confirmed: number;
}

export interface PartsTree { kind: "parts"; nodes: PartsNode[] }

export interface PipelineCandidate {
  id: string;
  name: string;
  winner: boolean;
  coverage: number;
  durationSec: number;
  complete: boolean;
  danmuCount?: number | null;
  cleanState?: StepState;
}

export interface PipelineTree {
  kind: "pipeline";
  candidates: PipelineCandidate[];
  selectState: StepState;
  winnerWorker: string | null;
  steps: TreeStep[];
}

export type RunTree = PartsTree | PipelineTree;

const PART_STEPS = ["stream", "seal", "submit", "confirm"] as const;
const TERMINAL_STATES = new Set(["done", "failed", "needs_manual"]);
const PIPELINE_STEP_ORDER = [
  "pull", "merge", "burn_danmu", "burn_livechat", "clean_verify", "upload_plain",
  "append_danmu", "append_livechat", "clean_stage_src", "clean_source", "clean_stage",
] as const;
const OPTIONAL_STEPS = [
  "burn_danmu", "burn_livechat", "clean_verify", "clean_stage_src",
  "upload_plain", "append_danmu", "append_livechat", "clean_source", "clean_stage",
] as const;

export function presentSet(job: HubJobDTO, cfg: FlowCfg | undefined): Set<string> {
  const has = (key: string): boolean => job.steps.some((step) => step.step === key)
    || job.nodeStates.some((node) => node.node === key);
  const present = new Set<string>(["select"]);
  if (has("node_upload")) present.add("node_upload");
  else present.add("pull");
  if (!has("node_upload")) present.add("merge");
  for (const key of OPTIONAL_STEPS) if (has(key)) present.add(key);
  if (!TERMINAL_STATES.has(job.state) && cfg && !has("node_upload")) {
    const steps = cfg.steps ?? {};
    const upload = cfg.upload?.mode === "upload" || cfg.upload?.mode === "rolling";
    const cleanup = cfg.cleanup ?? {};
    if (steps.burnDanmu !== false) present.add("burn_danmu");
    if (steps.burnLivechat !== false) present.add("burn_livechat");
    if (upload) {
      present.add("clean_verify");
      present.add("upload_plain");
    }
    if (upload && steps.burnDanmu !== false) present.add("append_danmu");
    if (upload && steps.burnLivechat !== false) present.add("append_livechat");
    if (cleanup.stageSourceAfterMerge) present.add("clean_stage_src");
    if (cleanup.stageAfterDone) present.add("clean_stage");
    if (cleanup.sourceAfterDone) present.add("clean_source");
  }
  return present;
}

/** Per-step state of one live-upload part, from its phase. */
export function partSteps(phase: LivePartView["phase"]): TreeStep[] {
  const at = (states: StepState[]): TreeStep[] => PART_STEPS.map((key, i) => ({ key, state: states[i] }));
  switch (phase) {
    case "streaming": return at(["running", "waiting", "waiting", "waiting"]);
    case "sealing": return at(["done", "running", "waiting", "waiting"]);
    case "submitting": return at(["done", "done", "running", "waiting"]);
    case "confirmed": return at(["done", "done", "done", "done"]);
    case "unconfirmed": return at(["done", "done", "done", "unknown"]);
    // The snapshot only keeps the phase, so the step that failed is lost: claim none of them.
    case "failed": return at(["unknown", "unknown", "unknown", "unknown"]);
  }
}

function rowState(steps: TreeStep[]): StepState {
  if (steps.some((s) => s.state === "failed")) return "failed";
  if (steps.some((s) => s.state === "running")) return "running";
  if (steps.every((s) => s.state === "done")) return "done";
  if (steps.some((s) => s.state === "unknown")) return "unknown";
  return "waiting";
}

/** Live-upload snapshot -> one node with one row per part (current part included). */
export function liveNode(snapshot: LiveUploadSnapshot, id: string, name: string, role: PartsNode["role"]): PartsNode {
  const byIndex = new Map<number, PartRow>();
  for (const p of snapshot.parts) {
    const steps = partSteps(p.phase);
    byIndex.set(p.index, {
      index: p.index,
      steps,
      state: p.phase === "failed" ? "failed" : rowState(steps),
      ...(p.error ? { error: p.error } : {}),
      bytes: p.bytes ?? p.uploadedBytes,
      collapsed: p.phase === "confirmed",
    });
  }
  const cur = snapshot.currentPart;
  if (cur && cur.phase !== "confirmed") {
    const steps = partSteps(cur.phase);
    byIndex.set(cur.index, {
      index: cur.index,
      steps,
      state: cur.phase === "failed" ? "failed" : rowState(steps),
      bytes: cur.uploadedBytes,
      ...(cur.bytes ? { capBytes: cur.bytes } : {}),
      collapsed: false,
    });
  }
  const parts = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return { id, name, role, parts, pending: 0, ambiguous: 0, confirmed: parts.filter((p) => p.state === "done").length };
}

/** Rolling progress only has counts, so earlier parts are one summary and only the live one is a row. */
export function rollingNode(rows: RollingDeliveryDTO[], id: string, name: string, role: PartsNode["role"]): PartsNode {
  const confirmed = rows.reduce((n, r) => n + r.confirmed, 0);
  const total = rows.reduce((n, r) => n + r.total, 0);
  const up = rows.find((r) => r.uploading)?.uploading ?? null;
  const parts: PartRow[] = [];
  if (up) {
    const steps: TreeStep[] = [
      { key: "stream", state: "done" }, { key: "seal", state: "done" },
      { key: "submit", state: "running" }, { key: "confirm", state: "waiting" },
    ];
    parts.push({ index: up.index, steps, state: "running", collapsed: false });
  }
  const ambiguous = rows.reduce((n, r) => n + r.ambiguous, 0);
  return { id, name, role, parts, confirmed, ambiguous, pending: Math.max(0, total - confirmed - (up ? 1 : 0) - ambiguous) };
}

/**
 * The live snapshots that are on air (a `waiting` pump is not on air yet, issue #408) and the root state
 * derived from them. Nothing on air -> `waiting`, so the caller can skip the whole tree.
 */
export function liveBroadcast<T>(items: T[], stateOf: (item: T) => string): { onAir: T[]; state: StepState } {
  const onAir = items.filter((item) => stateOf(item) !== "waiting");
  return { onAir, state: liveRootState(onAir.map(stateOf)) };
}

function liveRootState(states: string[]): StepState {
  if (states.some((s) => s === "streaming" || s === "submitting")) return "running";
  if (states.some((s) => s === "failed")) return "failed";
  if (states.some((s) => s === "stopped")) return "skipped";
  if (states.some((s) => s === "finished")) return "done";
  return "waiting";
}

function stepState(job: HubJobDTO, key: string): StepState {
  const node = job.nodeStates.find((item) => item.node === key);
  if (node) {
    switch (node.state) {
      case "pending": return "waiting";
      case "running": return "running";
      case "done": return "done";
      case "failed": return "failed";
      case "blocked": return "blocked";
      case "skipped": return "skipped";
      default: return "unknown";
    }
  }
  if (!job.steps.some((item) => item.step === key)) return TERMINAL_STATES.has(job.state) ? "unknown" : "waiting";
  const status = deriveStepStatuses(job, [key])[key]?.status;
  switch (status) {
    case "done": return "done";
    case "active": return "running";
    case "skipped": return "skipped";
    case "failed": return "failed";
    case "blocked": return "blocked";
    case "todo": return "waiting";
    default: return "unknown";
  }
}

function stepDetail(job: HubJobDTO, key: string): string | undefined {
  return job.nodeStates.find((node) => node.node === key && node.state !== "done")?.error
    ?? detailFromEvents(job.steps, key);
}

function retryable(key: string, job: HubJobDTO, cfg: HubPipelineConfig | undefined): boolean {
  if (!TERMINAL_STATES.has(job.state) || !isRetryableNode(key, { mergeSegments: cfg?.steps?.mergeSegments })) return false;
  return job.nodeStates.some((node) => node.node === key && (node.state === "failed" || node.state === "blocked"));
}

export function pipelineTree(job: HubJobDTO, cfg: FlowCfg | undefined, workerName: (id: string) => string): PipelineTree {
  const present = presentSet(job, cfg);
  const derived = deriveStepStatuses(job, PIPELINE_STEP_ORDER);
  const steps: TreeStep[] = PIPELINE_STEP_ORDER
    .filter((key) => present.has(key))
    .map((key) => ({
      key,
      state: stepState(job, key),
      labelKey: key === "merge" && cfg?.steps?.mergeSegments === false ? "merge_segments" : key,
      durationSec: derived[key]?.sec ?? null,
      ...(stepDetail(job, key) ? { detail: stepDetail(job, key) } : {}),
      ...(retryable(key, job, cfg) ? { retryable: true } : {}),
    }));
  if (present.has("node_upload")) {
    steps.unshift({ key: "node_upload", state: stepState(job, "node_upload"), ...(stepDetail(job, "node_upload") ? { detail: stepDetail(job, "node_upload") } : {}) });
  }
  const selected = job.candidates.length > 0 || job.steps.some((step) => step.step === "select" && step.phase === "done");
  const selectState: StepState = selected ? "done" : job.state === "failed" ? "failed" : TERMINAL_STATES.has(job.state) ? "unknown" : "running";
  const cleanSource = steps.find((step) => step.key === "clean_source");
  return {
    kind: "pipeline",
    candidates: job.candidates.map((candidate) => ({
      id: candidate.worker,
      name: workerName(candidate.worker),
      winner: candidate.isWinner,
      coverage: candidate.coverage,
      durationSec: candidate.durationSec,
      complete: candidate.complete,
      danmuCount: candidate.danmuCount ?? null,
      ...(cleanSource ? { cleanState: cleanSource.state } : {}),
    })),
    selectState,
    winnerWorker: job.winnerWorker ? workerName(job.winnerWorker) : null,
    steps,
  };
}

/** The run's own state for the root card. A stage/archive close-out and a user stop are `needs_manual` but not faults. */
export function rootStateOf(job: Pick<HubJobDTO, "state" | "error">): StepState {
  if (job.state === "done") return "done";
  if (job.state === "failed") return "failed";
  if (job.state === "needs_manual") {
    if (job.error === STAGE_READY) return "done";
    if (job.error === "用户停止") return "skipped"; // exact value of core's USER_STOP (api-types: error === "用户停止")
    return "failed";
  }
  return "running";
}

export type TreeEdge = [from: string, to: string, dashed?: boolean];

/** Connector list; ids match the `data-tr-id` of the cards the component renders. */
export function treeEdges(tree: RunTree): TreeEdge[] {
  const out: TreeEdge[] = [];
  if (tree.kind === "parts") {
    for (const n of tree.nodes) {
      out.push(["root", `n:${n.id}`]);
      for (const p of n.parts) if (!p.collapsed) out.push([`n:${n.id}`, `p:${n.id}:${p.index}`]);
      if (foldedCount(n) > 0 || n.pending > 0 || n.ambiguous > 0) out.push([`n:${n.id}`, `s:${n.id}`]);
    }
    return out;
  }
  if (tree.candidates.length === 0) out.push(["root", "sel"]);
  for (const c of tree.candidates) {
    out.push(["root", `c:${c.id}`]);
    out.push([`c:${c.id}`, "sel", !c.winner]);
  }
  if (tree.steps.length > 0) out.push(["sel", `h:${tree.steps[0].key}`]);
  // The hub chain reads left to right: each step is linked to the next one.
  for (let i = 1; i < tree.steps.length; i++) out.push([`h:${tree.steps[i - 1].key}`, `h:${tree.steps[i].key}`]);
  return out;
}

/** Confirmed parts shown as one folded line. */
export function foldedCount(n: PartsNode): number {
  return Math.max(n.confirmed, n.parts.filter((p) => p.collapsed).length);
}
