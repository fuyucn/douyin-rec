/**
 * core/processor.ts — 后处理「处理器」一等抽象:契约 + 注册表 + jobId 约定 + 任务状态机(plans/036 §2.1)。
 *
 * 纯类型 + 纯函数 + 模块级注册表,无 I/O、无调用方(T1 只立契约;任务表 `@drec/proc-queue` 与具体处理器
 * `@drec/processors` 在后续任务)。形态对齐 `platform.ts` / `engine.ts`:模块级 `Map`、重复注册抛错、
 * `_reset*` 仅测试用。
 *
 * 唯一真理源:全仓只此一处拼/拆 jobId(`jobIdOf`/`parseJobId`)、只此一份状态迁移表(`PROC_TRANSITIONS`)、
 * 只此一处判定 job 路径合法性(`assertJobInvariants`)。
 */

import { isAbsolute, relative, resolve } from "node:path";
import type { ObservedPartReceipt, PartReceipt, PartReceiptPort } from "./part-receipt.js";
import type { ArchiveWriteFence, DeliverPartResult } from "./part-delivery.js";
import type { UploadProgressDTO } from "./api-types.js";
import type { UploadTargetState } from "./upload-target.js";
import { isVideoFileName } from "./output-format.js";
import { rollingSidecarPathOf } from "./rolling.js";
import { isUploadRateLimited } from "./upload-contract.js";

export type ResourceClass = "cpu" | "net" | "upload";

/** Per-part queue kinds (plan 046 PR1): contracts only; no processor or caller is wired here yet. */
export const PART_KINDS = Object.freeze({
  upload: "upload-part",
  cleanup: "cleanup-part",
  reconcile: "reconcile-part",
} as const);
/**
 * Plan 046 PR6 switch: when on, the recorder's seal hook only enqueues upload-part rows (方案 A)
 * instead of uploading from the recorder process. Default off: the legacy path stays byte-identical.
 */

/**
 * The single logical key for one part row: every producer (recorder enqueue, hub-owned skip, runner
 * bv inheritance) must use this so a segment can never have two job ids.
 */
export function partLogicalKey(orderKey: string, seq: number): string {
  return orderKey + ":part:" + String(seq);
}

/** Persisted in `params.ctx`; one upload/reconcile row points at exactly one video part. */
export interface PartCtx {
  v: 1;
  orderKey: string;
  index: number;
  file: string;
  fp: { size: number; mtimeMs: number };
  bv?: string;
}

export interface PartWorkflowTemplate {
  /** Never enqueue an upload task in this mode (streaming stays in the recorder process). */
  uploadAt: "never" | "seal" | "broadcast-end";
  cleanupAt: "part-confirmed" | "order-confirmed";
  cleanupScope: "part" | "order";
}

/** Single source of truth for when the three modes enqueue part upload and cleanup (plan 046 section 4.2). */
export const PART_WORKFLOW_TEMPLATES: Readonly<Record<"live-pump" | "rolling" | "whole-order", PartWorkflowTemplate>> = Object.freeze({
  "live-pump": Object.freeze({ uploadAt: "never", cleanupAt: "part-confirmed", cleanupScope: "part" }),
  rolling: Object.freeze({ uploadAt: "seal", cleanupAt: "part-confirmed", cleanupScope: "part" }),
  "whole-order": Object.freeze({ uploadAt: "broadcast-end", cleanupAt: "order-confirmed", cleanupScope: "order" }),
});

function assertPartCtx(ctx: unknown, kind: string, bad: (why: string) => never): void {
  if (kind !== PART_KINDS.upload && kind !== PART_KINDS.reconcile) return;
  if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) bad("part-chain job requires params.ctx");
  const c = ctx as Record<string, unknown>;
  if (c.v !== 1) bad("params.ctx.v must be 1");
  if (typeof c.orderKey !== "string" || c.orderKey === "") bad("params.ctx.orderKey must be a non-empty string");
  if (!Number.isSafeInteger(c.index) || (c.index as number) < 1) bad("params.ctx.index must be an integer >= 1");
  if (typeof c.file !== "string" || c.file === "" || c.file.includes("\0") || !isAbsolute(c.file)) {
    bad("params.ctx.file must be a non-empty absolute path");
  }
  if (!isVideoFileName(c.file)) bad("params.ctx.file must be a video file (xml/ass/sidecars are forbidden)");
  if (typeof c.fp !== "object" || c.fp === null || Array.isArray(c.fp)) bad("params.ctx.fp must be an object");
  const fp = c.fp as Record<string, unknown>;
  for (const key of ["size", "mtimeMs"] as const) {
    if (typeof fp[key] !== "number" || !Number.isFinite(fp[key]) || (fp[key] as number) < 0) {
      bad("params.ctx.fp." + key + " must be a finite non-negative number");
    }
  }
  if (c.bv !== undefined && (typeof c.bv !== "string" || c.bv === "")) bad("params.ctx.bv must be a non-empty string when present");
}

/**
 * `params.sidecarPath` is written by the processor, so it is never taken from a caller: a remote
 * `_enqueue` payload could otherwise overwrite any file on the node (path traversal / symlink escape).
 * The only accepted value is the canonical sidecar of `ctx.file` (same directory, session base +
 * `.rolling.json`), which is derived here from the validated video path.
 */
function assertSidecarPath(params: Record<string, unknown>, ctx: unknown, bad: (why: string) => never): void {
  const raw = params.sidecarPath;
  // The recorder-side index written into `confirmed` is caller data too: a bogus value would corrupt
  // the session's upload ledger (rework addendum 9).
  const index = params.sidecarIndex;
  if (index !== undefined && (!Number.isSafeInteger(index) || (index as number) < 0)) {
    bad("params.sidecarIndex must be a non-negative safe integer");
  }
  if (raw === undefined) return;
  if (typeof raw !== "string" || raw === "" || raw.includes("\0") || !isAbsolute(raw)) {
    bad("params.sidecarPath must be a non-empty absolute path");
  }
  const file = (ctx as Record<string, unknown>).file;
  if (typeof file !== "string" || file === "") bad("params.sidecarPath requires params.ctx.file");
  const expected = rollingSidecarPathOf(file);
  if (resolve(raw) !== resolve(expected)) {
    bad("params.sidecarPath must be the canonical sidecar of params.ctx.file (same directory, .rolling.json)");
  }
}

export interface ProcessJob {
  /** = jobIdOf(kind, logicalKey, generation);派发方给定、确定性 → 幂等。 */
  jobId: string;
  /** 第一期只有 "remux";第二期 "merge" | "burn" | "biliup"。 */
  kind: string;
  /** 逻辑键(同一逻辑工作单元跨重派不变),约定见 plans/036 §2.1。 */
  logicalKey: string;
  /** 从 1 起;只由「stale 重派」或人工重试递增。 */
  generation: number;
  /** 绝对路径,显式列出;处理器不得扫目录。 */
  inputs: string[];
  /** 期望产物(merge/burn 必填;remux 由 params.format 推出)。 */
  outputs?: string[];
  params: Record<string, unknown>;
  /** true = 校验通过后删除 inputs(只允许视频扩展名,拒 xml/ass/会话边车)。 */
  replaceInputs: boolean;
  owner: { taskId?: number; streamKey?: string };
  createdAt: number;
  /** plan 038: ordering key shared by one session (null/absent when no ordering is needed, e.g. remux). */
  orderKey?: string | null;
  /** plan 038: 1-based position within the session; meaningless without orderKey. */
  seq?: number | null;
  /** plan 038: not claimable before this epoch ms. */
  notBefore?: number | null;
  /** plan 038: upload-prep jobId a biliup row waits on. */
  prepJobId?: string | null;
}

/** 处理器运行期上下文(由 runner 注入;处理器只经它感知租约/取消,不直接碰任务表)。 */
export interface ProcessContext {
  partDelivery?: PartReceiptPort;
  partWriteFence?: ArchiveWriteFence;
  observedPart?: () => ObservedPartReceipt | null;
  /** 取消/关停信号(interruptible 处理器应响应并清理临时文件)。 */
  signal: AbortSignal;
  /** 租约已丢(被接管/fencing)时抛错;处理器在删 inputs 等不可逆动作前必须调用。 */
  assertLease(): void;
  /** 上报进度(喂租约心跳 / 卡死看门狗)。 */
  markProgress(): void;
  log(msg: string): void;
  /**
   * 告警回调(recover 判 uncertain、磁盘不足、校验失败等须让人看见的事件;不等同于 `log`)。
   * proc-queue 不依赖 observability(0.5),故告警经此回调注入;**按 `job.owner.taskId` 路由到该任务的
   * 通知/事件中心由 runner 负责**(plans/036 §2.2 / §2.3),处理器只管调用。
   */
  alert(msg: string): void;
  /** Persisted season-association checkpoint at claim time (null = never attempted). */
  seasonState?: "pending" | "done" | "failed" | null;
  /** Persist observable progress fields (step / bv / child pid). Processor never touches the store. */
  setState?(patch: {
    step?: string | null; bv?: string | null; seasonState?: "pending" | "done" | "failed" | null;
    childPid?: number | null; childPidStartedAt?: string | null; progress?: UploadProgress | null;
    /** Opaque target checkpoint (plans/049 `6). When present it supersedes bv / seasonState. */
    targetState?: UploadTargetState;
  }): void;
}

/** Byte progress of a running transfer; the shape lives in api-types so the web build can share it. */
export type UploadProgress = UploadProgressDTO;

export interface ProcessResult {
  partDelivery?: DeliverPartResult;
  /** 实际产物绝对路径。 */
  outputs: string[];
  /** 人类可读备注(入表 / 展示)。 */
  note?: string;
  /** BV created by this run (biliup). */
  bv?: string;
  /**
   * Plan 046 §5.4: local proof that this part was fully sent and the in-queue fingerprint still matches.
   * ackedBytes is null when no tcp sample was readable at the transfer boundary (unknown, not zero;
   * the processor logs the degraded check, issue #532).
   */
  confirmed?: { size: number; mtimeMs: number; ackedBytes: number | null };
  /**
   * Ask the runner to retry later. Omitted reason = `transfer-retry` (failed/stalled transfer, child
   * confirmed stopped); `slot-busy` = the node-wide upload slot was taken, nothing was uploaded (PR4).
   */
  retry?: { notBefore: number; reason?: "transfer-retry" | "slot-busy" };
}

export interface Processor {
  kind: string;
  resource: ResourceClass;
  /** 同资源类内的独立通道:remux = "copy",不与烧录抢 cpu 槽。 */
  lane?: string;
  /** biliup = false。 */
  retryable: boolean;
  /** 关停时可直接 abort 回 pending(remux/merge/burn = true;biliup = false)。 */
  interruptible: boolean;
  /** 返回 null = 合法;否则返回拒绝原因。 */
  validate(job: ProcessJob): string | null;
  estimateDiskBytes(job: ProcessJob): number;
  run(job: ProcessJob, ctx: ProcessContext): Promise<ProcessResult>;
  observePart?(job: ProcessJob, ctx: ProcessContext): Promise<ProcessResult>;
  /** 接管中断的 running job 时判定:重跑 / 已完成 / 无法判定(→ uncertain)。 */
  recover?(job: ProcessJob, ctx: ProcessContext): Promise<"rerun" | "done" | "uncertain">;
  /** Shutdown verification: may this running row safely return to pending? */
  verifyStopped?(job: ProcessJob, ctx: ProcessContext): Promise<"safe" | "uncertain">;
  /** Extra capability strings this processor advertises beyond its kind (e.g. "biliup-queue"). */
  capabilities?: readonly string[];
}

/** Capability a node advertises once biliup stall death and submit alerts exist (plan 038 T15). */
export const BILIUP_QUEUE_CAPABILITY = "biliup-queue";

/** Capability a node advertises once rolling upload and queue upload share one node-wide slot (plan 038 PR4). */
export const BILIUP_SLOT_CAPABILITY = "biliup-slot";

/**
 * Thrown by a processor when the outcome cannot be known and its child may still be running
 * (plan 038 T15: submit past maxWallMs). The runner records it as cancelled-with-intent.
 * Duck-typed so a copy bundled twice still matches.
 */
export class UncertainOutcome extends Error {
  readonly uncertain = true;
}

export function isUncertainOutcome(e: unknown): boolean {
  return (e as { uncertain?: unknown } | null)?.uncertain === true;
}

export const RETRY_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
export const STUCK_ALERT_MS = 6 * 60 * 60_000;

export type RetryFailureKind = "transient" | "deterministic" | "rate-limit";
export type RetryFailureCode =
  | "unknown" | "rate-limit" | "login-expired" | "credentials-invalid" | "forbidden" | "not-found";

export interface RetryFailureClassification {
  kind: RetryFailureKind;
  code: RetryFailureCode;
  retry: boolean;
  /** Whether this failure belongs in the stuck-counter / backoff sequence (rate-limit does not). */
  countsAsFailure: boolean;
}

const DETERMINISTIC_CODES: Readonly<Record<Exclude<RetryFailureCode, "unknown" | "rate-limit">, readonly string[]>> = Object.freeze({
  "login-expired": Object.freeze(["login-expired"]),
  "credentials-invalid": Object.freeze(["credentials-invalid", "invalid-cookies", "cookie-expired", "cookie-invalid"]),
  forbidden: Object.freeze(["permission-denied"]),
  "not-found": Object.freeze(["missing-cookies", "missing-cookies-path"]),
});

function failureMessage(err: unknown): string {
  return String((err as Error)?.message ?? err);
}

function explicitCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code.toLowerCase() : null;
}

/** One enumerable classification gate; callers must not duplicate string heuristics.
 *  Rate limits retry without consuming an attempt (`countsAsFailure=false`). */
export function classifyRetryableFailure(err: unknown): RetryFailureClassification {
  if (isUploadRateLimited(err)) return { kind: "rate-limit", code: "rate-limit", retry: true, countsAsFailure: false };
  const code = explicitCode(err);
  if (code) {
    if (code === "unknown" || code === "rate-limit") return { kind: "transient", code: "unknown", retry: true, countsAsFailure: true };
    if (code in DETERMINISTIC_CODES) {
      return { kind: "deterministic", code: code as Exclude<RetryFailureCode, "unknown" | "rate-limit">, retry: false, countsAsFailure: false };
    }
    return { kind: "transient", code: "unknown", retry: true, countsAsFailure: true };
  }
  const message = failureMessage(err).toLowerCase();
  for (const [deterministicCode, patterns] of Object.entries(DETERMINISTIC_CODES) as Array<[Exclude<RetryFailureCode, "unknown" | "rate-limit">, readonly string[]]>) {
    if (patterns.some((pattern) => message.includes(pattern))) {
      return { kind: "deterministic", code: deterministicCode, retry: false, countsAsFailure: false };
    }
  }
  return { kind: "transient", code: "unknown", retry: true, countsAsFailure: true };
}

/** Five minutes, doubling to a one-hour cap; repeated failures never terminate by count. */
export function retryBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.floor(consecutiveFailures) - 1);
  return Math.min(MAX_BACKOFF_MS, RETRY_BACKOFF_MS * 2 ** exponent);
}

// ───────────────────────── 注册表 ─────────────────────────

const processors = new Map<string, Processor>();

/** 注册处理器;同 kind 重复注册抛错(静默覆盖会让两份实现悄悄互换)。 */
export function registerProcessor(p: Processor): void {
  if (processors.has(p.kind)) throw new Error(`[processor] kind 已注册: ${p.kind}`);
  processors.set(p.kind, p);
}

export function getProcessor(kind: string): Processor | undefined {
  return processors.get(kind);
}

export function listProcessors(): Processor[] {
  return [...processors.values()];
}

/** What a node reports in `_node-capabilities.processors`: registered kinds plus declared capabilities. */
export function advertisedCapabilities(): string[] {
  return [...new Set(listProcessors().flatMap((p) => [p.kind, ...(p.capabilities ?? [])]))];
}

/** 仅供测试:清空注册表。 */
export function _resetProcessors(): void {
  processors.clear();
}

// ───────────────────────── jobId ─────────────────────────

const KIND_RE = /^[a-z][a-z0-9-]*$/;
const GENERATION_MARK = "#g";

/** `${kind}:${logicalKey}#g${generation}`。全仓唯一拼接点;非法入参抛错(不产出无法被 parse 的 id)。 */
export function jobIdOf(kind: string, logicalKey: string, generation: number): string {
  if (!KIND_RE.test(kind)) throw new Error(`[processor] 非法 kind: ${JSON.stringify(kind)}`);
  if (logicalKey === "") throw new Error("[processor] logicalKey 不能为空");
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error(`[processor] generation 须为 ≥1 的整数: ${generation}`);
  }
  return `${kind}:${logicalKey}${GENERATION_MARK}${generation}`;
}

/**
 * `jobIdOf` 的逆。kind 取首个 `:` 之前、generation 取**最后**一个 `#g` 之后,
 * 因此 logicalKey 内可含 `:` / `#`(如 streamKey、fileTag)。格式不符返回 null。
 */
export function parseJobId(jobId: string): { kind: string; logicalKey: string; generation: number } | null {
  const colon = jobId.indexOf(":");
  const mark = jobId.lastIndexOf(GENERATION_MARK);
  if (colon < 0 || mark <= colon + 1) return null;
  const kind = jobId.slice(0, colon);
  const genText = jobId.slice(mark + GENERATION_MARK.length);
  if (!KIND_RE.test(kind) || !/^[1-9]\d*$/.test(genText)) return null;
  const generation = Number(genText);
  if (!Number.isSafeInteger(generation)) return null;
  return { kind, logicalKey: jobId.slice(colon + 1, mark), generation };
}

// ───────────────────────── 契约不变量 ─────────────────────────

/**
 * p 是否严格位于 root 之下(纯字符串口径,先 resolve 消掉 `..`;**不跟符号链接**——
 * `<root>/link -> /etc` 下的路径会被放行,节点侧(plans/036 T9a)须另做 realpath 校验)。
 */
function isUnderRoot(p: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(p));
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

/**
 * 校验 job 的契约不变量,违反则抛错(拒绝入队/执行):
 * - jobId 须可 parse 且与 kind/logicalKey/generation 一致;
 * - inputs 非空,inputs/outputs 全部是绝对路径(无 NUL);
 * - `replaceInputs` 时 inputs 必须全是视频扩展名(拒 xml/ass/会话边车 —— 不可再生);
 * - `replaceInputs` 时 outputs 与 inputs 不得重叠(否则「删原文件」会删掉产物);
 * - 任一路径不在 `allowedRoots` 之下(空 allowedRoots = 全拒,fail-closed)。
 *
 * `allowedRoots` 必须是绝对路径:空串与相对路径一律忽略(不按 cwd 解析,同一配置判定不随 cwd 变),
 * 全被忽略即全拒。`"/"` 会放行全盘,由构造方(T9a)保证不传。
 */
export function assertJobInvariants(job: ProcessJob, opts: { allowedRoots: readonly string[] }): void {
  const bad = (why: string): never => {
    throw new Error(`[processor] job 违反契约 (${job.jobId}): ${why}`);
  };
  const parsed = parseJobId(job.jobId);
  if (!parsed) bad("jobId 格式非法");
  else if (parsed.kind !== job.kind || parsed.logicalKey !== job.logicalKey || parsed.generation !== job.generation) {
    bad("jobId 与 kind/logicalKey/generation 不一致");
  }
  if (!Array.isArray(job.inputs) || job.inputs.length === 0) bad("inputs 为空");
  if (!isRecord(job.params)) bad("params 须为对象");
  if (job.kind === PART_KINDS.cleanup && (job.orderKey != null || job.seq != null)) {
    bad("cleanup-part must not carry orderKey/seq (cleanup and upload run in parallel)");
  }
  const paths = [...job.inputs, ...(job.outputs ?? [])];
  for (const p of paths) {
    if (typeof p !== "string" || p === "" || p.includes("\0")) bad("路径非法");
    if (!isAbsolute(p)) bad(`路径须为绝对路径: ${p}`);
  }
  if (job.replaceInputs) {
    for (const p of job.inputs) {
      if (!isVideoFileName(p)) bad(`replaceInputs 只允许视频扩展名(拒 xml/ass/边车): ${p}`);
    }
  }
  if (job.replaceInputs && job.outputs) {
    const ins = new Set(job.inputs.map((p) => resolve(p)));
    for (const o of job.outputs) {
      if (ins.has(resolve(o))) bad(`replaceInputs 时 outputs 不得与 inputs 重叠: ${o}`);
    }
  }
  const roots = opts.allowedRoots.filter((r) => isAbsolute(r));
  for (const p of paths) {
    if (!roots.some((r) => isUnderRoot(p, r))) bad(`路径不在 allowedRoots 内: ${p}`);
  }
  assertPartCtx(job.params.ctx, job.kind, bad);
  if (job.kind === PART_KINDS.upload || job.kind === PART_KINDS.reconcile) {
    assertSidecarPath(job.params, job.params.ctx, bad);
  }
  const ctx = job.params.ctx as PartCtx | undefined;
  if (ctx && typeof ctx.file === "string" && !roots.some((r) => isUnderRoot(ctx.file, r))) {
    bad(`params.ctx.file 不在 allowedRoots 内: ${ctx.file}`);
  }
}

// ───────────────────────── 状态机 ─────────────────────────

export type JobState = "pending" | "running" | "done" | "failed" | "uncertain" | "cancelled" | "skipped" | "reconciling";

/**
 * 合法迁移**边集**(必要条件)。带条件的边还须过 `canTransition`:
 * - pending → cancelled:仅从未被认领;
 * - running → pending:仅租约过期且 recover()=rerun,或关停时 interruptible job 被 abort;
 * - running → reconciling:提交阶段结果不明,自动对账中(非终态);
 * - reconciling → pending:仅 settle 窗口外确认「无稿」且允许重传;
 * - reconciling → done:对账确认「有稿」;
 * - reconciling → reconciling:对账仍不明,保持非终态;
 * - running → skipped:无副作用的跳过(hub 托管 / 源文件消失);
 * - reconciling → failed:对账时间盒耗尽,转入人工;
 * - failed → pending:只经 requeue;
 * - uncertain → failed:人工 ackUncertain(uncertain 不可直接回 pending/done);
 * - done / cancelled / skipped 终态(skipped 不链出后续)。
 */
export const PROC_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = Object.freeze({
  pending: Object.freeze(["running", "cancelled"] as const),
  running: Object.freeze(["done", "failed", "uncertain", "cancelled", "pending", "reconciling", "skipped"] as const),
  reconciling: Object.freeze(["done", "failed", "pending", "reconciling"] as const),
  failed: Object.freeze(["pending"] as const),
  uncertain: Object.freeze(["failed"] as const),
  done: Object.freeze([] as const),
  cancelled: Object.freeze([] as const),
  skipped: Object.freeze([] as const),
});

export type TransitionReason =
  | "lease-expired-rerun" // 租约过期 + recover()=rerun
  | "shutdown-abort" // 关停时 interruptible job 被 abort
  | "requeue" // failed → pending
  | "ack-uncertain" // uncertain → failed
  | "transfer-retry" // running → pending after a failed/stalled transfer (child confirmed stopped)
  | "slot-busy" // running → pending after waiting in vain for the node-wide upload slot (nothing done)
  | "reconcile-start" // running → reconciling after an interrupted submit
  | "reconcile-unknown" // reconciling → reconciling while the archive lookup stays unknown
  | "reconcile-yes" // reconciling → done after a positive archive match
  | "reconcile-no-resend" // reconciling → pending after a settled negative archive match
  | "reconcile-timeout" // reconciling → failed after the reconciliation time box
  | "skip-hub-owned" // running → skipped when the master owns the room's upload
  | "skip-source-gone" // running → skipped when the source is gone without side effects
  | "order-blocked"; // cascade cancel of later seq rows in the same generation

export interface TransitionContext {
  /** pending → cancelled 的前提:该行从未被认领(原子条件更新由 store 保证)。 */
  neverClaimed?: boolean;
  reason?: TransitionReason;
  /** reason=shutdown-abort 时,job 的处理器是否 interruptible。 */
  interruptible?: boolean;
  /** plan 038: transfer-retry is only allowed for biliup at gate_wait/transfer, with the child confirmed stopped. */
  kind?: string;
  step?: string | null;
  childConfirmedStopped?: boolean;
  /** Explicit opt-in after a measured settle window exists; default false keeps "no" conservative. */
  allowReconcileResend?: boolean;
}

/**
 * 迁移是否合法(边在表内 + 条件满足);缺条件一律 false(fail-closed)。
 *
 * ⚠️ 本函数**不**执行「biliup 已写 intent → uncertain」:`running → cancelled` 无条件放行。
 * store 的 `finish(cancelled)` 必须先经 `cancelOutcome(kind, hasIntent)` 判定落点,
 * 结果为 `uncertain` 时走 running → uncertain(第二期 T15 落地 biliup 时在 store 里强制,plans/036)。
 */
export function canTransition(from: JobState, to: JobState, ctx: TransitionContext = {}): boolean {
  if (!PROC_TRANSITIONS[from].includes(to)) return false;
  if (from === "running" && to === "reconciling") return ctx.reason === "reconcile-start";
  if (from === "reconciling" && to === "reconciling") return ctx.reason === "reconcile-unknown";
  if (from === "reconciling" && to === "done") return ctx.reason === "reconcile-yes";
  if (from === "reconciling" && to === "pending") {
    return ctx.reason === "reconcile-no-resend" && ctx.allowReconcileResend === true;
  }
  if (from === "reconciling" && to === "failed") return ctx.reason === "reconcile-timeout";
  if (from === "running" && to === "skipped") return ctx.reason === "skip-hub-owned" || ctx.reason === "skip-source-gone";
  if (from === "pending" && to === "cancelled") return ctx.neverClaimed === true;
  if (from === "running" && to === "pending") {
    // A busy slot means no upload was attempted, so no child-stopped proof is needed.
    if (ctx.reason === "slot-busy") return ctx.kind === "biliup";
    if (ctx.reason === "transfer-retry") {
      return ctx.kind === "biliup" && (ctx.step === "gate_wait" || ctx.step === "transfer") && ctx.childConfirmedStopped === true;
    }
    return ctx.reason === "lease-expired-rerun" || (ctx.reason === "shutdown-abort" && ctx.interruptible === true);
  }
  if (from === "failed" && to === "pending") return ctx.reason === "requeue";
  if (from === "uncertain" && to === "failed") return ctx.reason === "ack-uncertain";
  return true;
}

/**
 * 取消落在哪个终态:biliup 写 intent(已发起不可逆外部动作)之后被取消 → `uncertain`(须人工确认,
 * 防二次建稿);其余 → `cancelled`。
 */
export function cancelOutcome(kind: string, hasIntent: boolean): "cancelled" | "uncertain" {
  return kind === "biliup" && hasIntent ? "uncertain" : "cancelled";
}

// ───────────────────────── 派发 / 回执 ─────────────────────────

/** `_enqueue <dataRoot> <base64>` 的请求体。 */
export interface EnqueueRequest {
  v: 1;
  jobs: ProcessJob[];
  /** All-or-nothing enqueue for an ordered part chain. */
  batch?: boolean;
}

export type EnqueueState = "pending" | "running" | "reconciling" | "skipped" | "done" | "stale" | "rejected";

export interface EnqueueResult {
  partReceipt?: PartReceipt;
  jobId: string;
  state: EnqueueState;
  /** 仅 state=stale:节点 store 算出的下一代,派发方原样以此作 generation 重发(N1)。 */
  nextGeneration?: number;
  /** state=rejected 时的原因(可选,供标注)。 */
  error?: string;
  /** 仅 state=rejected 且因「同 jobId 已有终态行」被拒:该行现态。入队方据此区分「须人工处理」与契约/stat 失败(后者可回落)。 */
  existingState?: Exclude<JobState, "pending" | "running" | "done">;
}

/** `_enqueue` 的单行 JSON 响应。 */
export interface EnqueueResponse {
  v: 1;
  results: EnqueueResult[];
}

/** `_proc-status` 回执。 */
export interface ProcessReceipt {
  partReceipt?: PartReceipt;
  jobId: string;
  state: JobState;
  /** Node-local durable state timestamp; lets masters discard out-of-order status snapshots. */
  stateUpdatedAt?: number;
  error?: string;
  /** Persisted BV once known (biliup create/append). */
  bv?: string;
  /** Observable upload step (gate_wait/transfer/submit). */
  step?: string;
  /** Result outputs once `state=done` (e.g. the stage parts an upload-prep job produced). */
  outputs?: string[];
  /** 持有租约的执行者是否存活(master 据此判「节点无执行者」)。 */
  leaseAlive: boolean;
  /** Claims so far (plan 038 PR5, display only; old nodes omit these). */
  attempts?: number;
  /** Earliest time a retry may be claimed (backoff); null/absent = none. */
  notBefore?: number | null;
  /** Last runner lease heartbeat for this kind (epoch ms). */
  heartbeatAt?: number | null;
  /** Latest byte progress reported by the processor. */
  progress?: UploadProgress | null;
  /** Opaque target checkpoint written by the node-side processor. */
  targetState?: UploadTargetState | null;
}

/** Status envelope: receipts plus an explicit processing-table authority marker. */
export interface ProcStatusResult {
  receipts: ProcessReceipt[];
  /**
   * True requires a successful processing-table query, including empty ID requests.
   * False means the database is absent; missing jobs are not authoritative evidence.
   * Legacy nodes omit the marker; consumers normalize that to false (unknown, fail-closed).
   */
  queuePresent: boolean;
}

export function decodeProcStatus(raw: unknown): ProcStatusResult {
  if (!isRecord(raw) || !Array.isArray(raw.receipts) || raw.receipts.some((receipt: unknown) =>
    !isRecord(receipt) || typeof receipt.jobId !== "string" || !receipt.jobId ||
    typeof receipt.state !== "string" || !Object.hasOwn(PROC_TRANSITIONS, receipt.state) ||
    typeof receipt.leaseAlive !== "boolean" || (receipt.error !== undefined && typeof receipt.error !== "string"))) {
    throw new Error("Invalid _proc-status receipts");
  }
  return { receipts: raw.receipts, queuePresent: raw.queuePresent === true };
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function decodeJob(raw: unknown, i: number): ProcessJob {
  const bad = (why: string): never => {
    throw new Error(`[processor] EnqueueRequest.jobs[${i}] ${why}`);
  };
  if (!isRecord(raw)) return bad("不是对象");
  const strArr = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === "string");
  if (typeof raw.jobId !== "string" || typeof raw.kind !== "string" || typeof raw.logicalKey !== "string") {
    return bad("jobId/kind/logicalKey 须为字符串");
  }
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 1) return bad("generation 非法");
  if (!strArr(raw.inputs)) return bad("inputs 须为字符串数组");
  if (raw.outputs !== undefined && !strArr(raw.outputs)) return bad("outputs 须为字符串数组");
  if (!isRecord(raw.params)) return bad("params 须为对象");
  if (typeof raw.replaceInputs !== "boolean") return bad("replaceInputs 须为布尔");
  if (!isRecord(raw.owner)) return bad("owner 须为对象");
  const { taskId, streamKey } = raw.owner;
  if (taskId !== undefined && !Number.isSafeInteger(taskId)) return bad("owner.taskId 须为整数");
  if (streamKey !== undefined && typeof streamKey !== "string") return bad("owner.streamKey 须为字符串");
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return bad("createdAt 非法");
  // 白名单重建:未知字段不透传(防被原样序列化进 params/行 JSON)。
  const job: ProcessJob = {
    jobId: raw.jobId,
    kind: raw.kind,
    logicalKey: raw.logicalKey,
    generation: raw.generation as number,
    inputs: raw.inputs,
    params: raw.params,
    replaceInputs: raw.replaceInputs,
    owner: {
      ...(taskId !== undefined ? { taskId: taskId as number } : {}),
      ...(streamKey !== undefined ? { streamKey: streamKey as string } : {}),
    },
    createdAt: raw.createdAt,
  };
  if (raw.outputs !== undefined) job.outputs = raw.outputs;
  decodeOrdering(raw, job, bad);
  return job;
}

/** Ordering fields survive the wire (they were silently dropped before, which disabled remote ordering/prep gating). */
function decodeOrdering(raw: Record<string, unknown>, job: ProcessJob, bad: (why: string) => never): void {
  const { orderKey, seq, notBefore, prepJobId } = raw;
  if (orderKey != null) {
    if (typeof orderKey !== "string" || orderKey === "") bad("orderKey must be a non-empty string");
    job.orderKey = orderKey as string;
  }
  if (seq != null) {
    if (!Number.isSafeInteger(seq) || (seq as number) < 1) bad("seq must be an integer >= 1");
    job.seq = seq as number;
  }
  if (notBefore != null) {
    if (typeof notBefore !== "number" || !Number.isFinite(notBefore)) bad("notBefore is invalid");
    job.notBefore = notBefore as number;
  }
  if (prepJobId != null) {
    if (typeof prepJobId !== "string" || prepJobId === "") bad("prepJobId must be a non-empty string");
    job.prepJobId = prepJobId as string;
  }
  if (job.orderKey && job.seq == null) bad("orderKey requires seq");
}

/** 编码 `EnqueueRequest` 为 base64(`_enqueue` 命令行参数)。 */
export function encodeEnqueue(req: EnqueueRequest): string {
  return Buffer.from(JSON.stringify(req), "utf8").toString("base64");
}

/** 解码 + 校验 `_enqueue` 的 base64 参数;v≠1 / 结构非法 / 非 JSON 一律抛错(不静默当空请求)。 */
export function decodeEnqueue(b64: string): EnqueueRequest {
  let parsed: unknown;
  try {
    const buf = Buffer.from(b64, "base64");
    // 往返校验:Buffer 对非法字符/尾部垃圾静默容错,此处拒绝(忽略填充差异)。
    if (buf.toString("base64").replace(/=+$/, "") !== b64.replace(/=+$/, "")) throw new Error("非法 base64");
    parsed = JSON.parse(buf.toString("utf8"));
  } catch (e) {
    throw new Error(`[processor] EnqueueRequest 无法解码: ${(e as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error("[processor] EnqueueRequest 不是对象");
  if (parsed.v !== 1) throw new Error(`[processor] 不支持的 EnqueueRequest 版本: ${String(parsed.v)}`);
  if (!Array.isArray(parsed.jobs)) throw new Error("[processor] EnqueueRequest.jobs 须为数组");
  const jobs = parsed.jobs.map(decodeJob);
  const seen = new Set<string>();
  for (const j of jobs) {
    if (seen.has(j.jobId)) throw new Error(`[processor] EnqueueRequest 含重复 jobId: ${j.jobId}`);
    seen.add(j.jobId);
  }
  return { v: 1, jobs, ...(parsed.batch === true ? { batch: true } : {}) };
}
