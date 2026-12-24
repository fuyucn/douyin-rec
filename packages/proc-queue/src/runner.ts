/**
 * proc-queue/runner.ts — `ProcRunner`:租约 / 心跳 / fencing / 限额 / 磁盘准入 / 接管 recover / 关停(plans/036 §2.3)。
 *
 * 只经 core 注册表(`listProcessors`/`getProcessor`)找处理器,**不 import 任何处理器**;告警经注入的
 * `alert` 回调(proc-queue 不依赖 observability)。无注册处理器时空转(不抢租约、不建行)。
 */
import { existsSync, statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  classifyRetryableFailure, freeBytesOf, isSameChild, isUncertainOutcome, listProcessors, PART_KINDS,
  probeChild, retryBackoffMs, STUCK_ALERT_MS,
  qualifyObservedPart,
  type ChildFingerprint, type PartCtx, type ProcActiveDTO, type ProcessContext, type Processor,
} from "@drec/core";

import { appendProcLog } from "./job-log.js";
import { GC_RETAIN_MS, LEASE_MS, ProcQueueStore, procQueueDbPath, type ProcJobRecord } from "./store.js";

/**
 * 并发槽。第一期内置简单计数器({@link SimpleSlotLimiter});第二期 T2 换成 core `ResourceLimiter` 时
 * 只需实现本接口。`tryAcquire` 成功返回释放函数,满了返回 null。
 */
export interface SlotLimiter {
  tryAcquire(resource: string, lane: string): (() => void) | null;
}

/** 按 `(resource, lane)` 计数;上限由 `limitOf` 现读(节点 settings 热改生效)。 */
export class SimpleSlotLimiter implements SlotLimiter {
  private readonly used = new Map<string, number>();
  constructor(private readonly limitOf: (resource: string, lane: string) => number = () => 1) {}
  tryAcquire(resource: string, lane: string): (() => void) | null {
    const key = `${resource}/${lane}`;
    const n = this.used.get(key) ?? 0;
    if (n >= Math.max(1, Math.floor(this.limitOf(resource, lane)) || 1)) return null;
    this.used.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used.set(key, (this.used.get(key) ?? 1) - 1);
    };
  }
}

export interface ProcRunnerOpts {
  store: ProcQueueStore;
  /** 本进程唯一身份(租约 owner);serve / record 各自不同。 */
  owner: string;
  /** 现读的磁盘水位(GB;0 = 关闭)。与 daemon 同一来源由调用方注入。 */
  diskMinGB: () => number;
  /** 告警(处理器 `ctx.alert` / 磁盘不足 / recover 判 uncertain);taskId 由 `job.owner.taskId` 带出。 */
  alert: (taskId: number | undefined, msg: string) => void;
  log?: (m: string) => void;
  /** 任务过程日志目录(`<logs>/proc`);省略 = 不写。写失败不影响任务。 */
  logDir?: string;
  /** 遇他人存活持有者时是否置 `handoverRequested`(serve = true;record = false)。 */
  requestHandover?: boolean;
  limiter?: SlotLimiter;
  /** 取目录所在卷剩余字节;null = 查不到 → 放行。默认 `statfsSync` + core `freeBytesOf`。 */
  freeBytes?: (dir: string) => number | null;
  leaseMs?: number;
  heartbeatMs?: number;
  tickMs?: number;
  gcIntervalMs?: number;
  /** 非 interruptible job 关停时的最长等待(默认 15min,节点 settings `procShutdownWaitMs`)。 */
  shutdownWaitMs?: number;
  /** interruptible job abort 后的最长等待(默认 5s)。 */
  abortWaitMs?: number;
  /** false = 不起定时器(测试手动驱动 `tick()` / `heartbeat()`)。 */
  timers?: boolean;
  /** Injectable child fingerprint probe (tests). */
  probeChild?: (pid: number) => ChildFingerprint | null;
  /** How often a finished job's still-alive child is re-checked before its slot is released (default 5s). */
  childPollMs?: number;
  /** First continuous-failure alert threshold (default 6h). */
  stuckAlertMs?: number;
  /** Injectable epoch clock for backoff and continuous-failure alerts (defaults to Date.now). */
  now?: () => number;
  /** Injectable retry scheduler; tests can advance the clock without waiting real time. */
  scheduleRetry?: (fn: () => void, delayMs: number) => () => void;
  /** Pause every upload task for one account after a deterministic credential/permission error.
   *  Intentionally unwired in production (wiring tracked as T-156); runner-side dedup is memory-only. */
  pauseUploadAccount?: (accountKey: string, reason: string) => void;
  /** Explicit PR3 opt-in; default true keeps reconciliation read-only. */
  reconcileShadowMode?: boolean;
  /** Time box for a reconciling row (default 24h); only used when shadowMode is explicitly false. */
  reconcileMaxMs?: number;
  /** Explicit opt-in after a measured settle window exists; default false. */
  reconcileAllowResend?: boolean;
  /** Compatibility option for deferred qualified cleanup chaining; no current executor authorizes it. */
  chainAllowedRoots?: readonly string[];
  /** Read-only archive query seam for tests; production may leave undefined. */
  reconcileQuery?: (job: ProcJobRecord) => Promise<"yes" | "no" | "unknown">;
}

export const DEFAULT_RECONCILE_MAX_MS = 24 * 3600_000;
export const RECONCILE_SHADOW_LOG = "@@DREC_RECONCILE_SHADOW@@";

const defaultFreeBytes = (dir: string): number | null => {
  try {
    let p = resolve(dir);
    while (!existsSync(p)) {
      const up = dirname(p);
      if (up === p) break;
      p = up;
    }
    return freeBytesOf(statfsSync(p));
  } catch {
    return null;
  }
};

async function withTimeout(ps: Promise<void>[], ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); timer.unref?.(); });
  const done = Promise.all(ps).then(() => true);
  try { return await Promise.race([done, timeout]); } finally { if (timer) clearTimeout(timer); }
}

interface Inflight {
  job: ProcJobRecord;
  proc: Processor;
  ac: AbortController;
  release: () => void;
  /** abort 的原因:决定收尾落点。 */
  reason: "shutdown" | "cancel" | "fenced" | null;
  /** 本次尝试是否失败(可重试的失败会立刻回 pending,只看行状态看不出来)。 */
  failed: boolean;
  settled: Promise<void>;
}

interface FailureRun {
  firstFailedAt: number;
  failures: number;
  alerted: boolean;
  notBefore: number;
}

export class ProcRunner {
  private readonly o: ProcRunnerOpts;
  private readonly limiter: SlotLimiter;
  private readonly freeBytes: (dir: string) => number | null;
  private readonly leaseMs: number;
  /** 本进程当前持有租约的 kind。 */
  private readonly held = new Set<string>();
  /** 收到 handover 请求、正在让出的 kind(不再认领,跑完当前 job 就删租约)。 */
  private readonly yielding = new Set<string>();
  private readonly inflight = new Map<string, Inflight>();
  private readonly partObservers = new Map<string, { job: ProcJobRecord; ac: AbortController; active: boolean; startedAt: number; consumedAtStart: number }>();
  private readonly partHoldAlerted = new Set<string>();
  /**
   * Bounded, process-local retry delay for observation attempts that failed **before** a GET
   * reservation existed (source digest / credential resolution / transport setup). Without it the
   * same due row is selected every reconcile tick and can starve every other part. Lost on runner
   * restart by design; the persisted receipt still carries attempts and active-time accounting.
   */
  private readonly observationBackoff = new Map<string, { notBefore: number; failures: number }>();
  /** Retry state for an interrupted-observation repair whose first write failed after a restart. */
  private observationRecovery: { notBefore: number; failures: number } | null = null;
  private readonly diskAlerted = new Set<string>();
  /**
   * Continuous-failure tracking for the generic retry policy. **In-memory only:** the
   * backoff window, alert-dedup flag and failure count are not persisted. A runner
   * restart, fence/takeover, or second runner instance loses this state and re-counts
   * from zero; the rows themselves remain pending and continue to converge. Persisting
   * notBefore / failure runs in DB is planned later (tracked as T-156).
   */
  private readonly failureRuns = new Map<string, FailureRun>();
  private readonly pausedAccounts = new Set<string>();
  private readonly now: () => number;
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private readonly cancelRetryTimers = new Set<() => void>();
  /** 正在做孤儿处置(recover + settleOrphan)的 jobId:同一行同一时刻只允许一份处置(D1)。 */
  private readonly settling = new Set<string>();
  private readonly hbFails = new Map<string, number>();
  private logWriteFailing = false;
  /** One timeout alert per reconciling row; cleared when the row leaves that state. */
  private readonly reconcileTimeoutAlerted = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private started = false;
  private stopping = false;

  constructor(opts: ProcRunnerOpts) {
    this.o = opts;
    this.limiter = opts.limiter ?? new SimpleSlotLimiter();
    this.freeBytes = opts.freeBytes ?? defaultFreeBytes;
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
    this.now = opts.now ?? Date.now;
    if (opts.stuckAlertMs !== undefined && !(opts.stuckAlertMs > 0)) throw new Error("stuckAlertMs must be positive");
  }

  private log(m: string): void {
    this.o.log?.(`[proc] ${m}`);
  }

  /** 写任务过程日志;返回日志路径,未启用或写不进去返回 null。永不抛。 */
  private jobLog(job: Pick<ProcJobRecord, "jobId" | "attempts">, message: string): string | null {
    if (!this.o.logDir) return null;
    try {
      const path = appendProcLog(this.o.logDir, job.jobId, job.attempts, message);
      this.logWriteFailing = false;
      return path;
    } catch (e) {
      // 只在开始写不进时报一次,磁盘满时不刷屏。
      if (!this.logWriteFailing) {
        this.logWriteFailing = true;
        try { this.log(`${job.jobId}: 过程日志写入失败,任务照常处理 (${(e as NodeJS.ErrnoException).code ?? "UNKNOWN"})`); }
        catch { /* 日志通道本身坏了也不影响任务 */ }
      }
      return null;
    }
  }

  private trace(job: Pick<ProcJobRecord, "jobId" | "attempts">, message: string): void {
    this.log(`${job.jobId}: ${message}`);
    this.jobLog(job, message);
  }

  private emitAlert(job: ProcJobRecord, message: string): void {
    this.jobLog(job, `告警: ${message}`);
    this.o.alert(job.owner.taskId, message);
  }

  /** 一次尝试(或孤儿处置)结束:记结果与错误原文;失败的行在备注里留日志路径,`error` 不动。 */
  private concludeAttempt(job: ProcJobRecord, failed = false): void {
    if (!this.o.logDir) return;
    try {
      const row = this.o.store.get(job.jobId);
      if (!row) return;
      const path = this.jobLog(job, `结束: state=${row.state}${row.error ? ` error=${row.error}` : ""}`);
      if (path && (failed || row.state === "failed" || row.state === "uncertain")) {
        this.o.store.appendNote(job.jobId, `过程日志: ${path}`);
      }
    } catch (e) {
      this.log(`${job.jobId}: 过程日志收尾失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private accountKeyOf(job: ProcJobRecord): string {
    const configured = job.params.accountKey ?? job.params.cookies;
    return typeof configured === "string" && configured !== "" ? configured : "default";
  }

  private isUploadTask(job: ProcJobRecord): boolean {
    return job.kind === "biliup" || job.kind === "upload-part" || job.kind === "upload-prep" || job.kind === "reconcile-part";
  }

  /** Fill seq>1 upload-part ctx.bv from the latest done predecessor row in this order. */
  private inheritPartBv(job: ProcJobRecord): void {
    if (job.kind !== PART_KINDS.upload || !job.orderKey) return;
    const ctx = job.params.ctx as PartCtx | undefined;
    if (!ctx || ctx.index <= 1 || ctx.bv) return;
    for (let seq = ctx.index - 1; seq >= 1; seq -= 1) {
      // Kind+generation filtered (orderKey, seq) covers rows written by an older logical-key spelling
      // (PR7) but never a row from another generation: an old generation's bv would be wrong here.
      const rows = this.o.store.rowsForOrderSeq(job.orderKey, seq, PART_KINDS.upload, job.generation);
      // Missing / non-done predecessor: fail closed (creating a draft here would duplicate the archive).
      if (rows.length === 0) throw new Error("upload-part cannot inherit: lower-seq row " + seq + " is missing");
      // A skipped placeholder carries no draft: keep looking backwards.
      if (rows.every((r) => r.state === "skipped")) continue;
      const done = rows.find((r) => r.state === "done");
      if (!done) {
        throw new Error("upload-part cannot inherit: lower-seq row " + seq + " is " + rows.map((r) => r.state).join(","));
      }
      if (done.bv) {
        job.params = { ...job.params, ctx: { ...ctx, bv: done.bv } };
        return;
      }
    }
    // No confirmed predecessor: this part creates the draft (e.g. earlier parts were empty placeholders).
  }

  /** A terminal part failure blocks every later pending part in the same order. */
  private cascadePartBlocked(job: ProcJobRecord): void {
    if (job.kind !== PART_KINDS.upload || !job.orderKey || job.seq == null) return;
    try { this.o.store.cascadeOrderBlocked(job.orderKey, job.generation, job.seq); }
    catch (e) { this.trace(job, `cascade order-blocked failed: ${e instanceof Error ? e.message : String(e)}`); }
  }

  private alertSafely(job: ProcJobRecord, msg: string): boolean {
    try {
      this.emitAlert(job, msg);
      return true;
    } catch (e) {
      this.trace(job, `alert failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private finishGeneralFailure(job: ProcJobRecord, proc: Processor, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    const classification = classifyRetryableFailure(e);
    if (classification.kind === "deterministic") {
      this.failureRuns.delete(job.jobId);
      const accountKey = this.accountKeyOf(job);
      if (this.isUploadTask(job) && !this.pausedAccounts.has(accountKey)) {
        this.pausedAccounts.add(accountKey);
        this.o.pauseUploadAccount?.(accountKey, msg);
      }
      if (!this.o.store.finish(job.jobId, this.o.owner, { state: "failed", error: msg })) {
        this.trace(job, `deterministic finish rejected (holder moved)`);
        return;
      }
      this.cascadePartBlocked(job);
      this.alertSafely(job, `${job.kind} 任务确定性失败,停止重试: ${msg}`);
      return;
    }
    if (!proc.retryable && classification.kind !== "rate-limit") {
      this.failureRuns.delete(job.jobId);
      if (!this.o.store.finish(job.jobId, this.o.owner, { state: "failed", error: msg })) {
        this.trace(job, `finish rejected (holder moved)`);
        return;
      }
      this.cascadePartBlocked(job);
      this.alertSafely(job, `${job.kind} 任务失败: ${msg}`);
      return;
    }
    const now = this.now();
    const run = this.failureRuns.get(job.jobId) ?? { firstFailedAt: now, failures: 0, alerted: false, notBefore: 0 };
    const isRateLimit = classification.kind === "rate-limit";
    if (classification.countsAsFailure) run.failures += 1;
    run.notBefore = now + retryBackoffMs(Math.max(1, run.failures));
    if (!this.o.store.finish(job.jobId, this.o.owner, { state: "failed", error: msg })) {
      this.failureRuns.delete(job.jobId);
      this.trace(job, `finish rejected before requeue (holder moved)`);
      return;
    }
    // Retryable processors always follow the backoff path. A rate limit also follows it for
    // non-retryable processors because the rejected submit created no archive/part.
    if (!this.o.store.requeue(job.jobId, { retryable: true })) {
      this.failureRuns.delete(job.jobId);
      this.alertSafely(job, `${job.kind} 任务重试入队失败,保留 failed 待处置: ${msg}`);
      return;
    }
    const delayMs = Math.max(0, run.notBefore - this.now());
    if (this.o.scheduleRetry) {
      const cancel = this.o.scheduleRetry(() => {
        this.cancelRetryTimers.delete(cancel);
        this.tick();
      }, delayMs);
      this.cancelRetryTimers.add(cancel);
    } else {
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.tick();
      }, delayMs);
      timer.unref?.();
      this.retryTimers.add(timer);
    }
    if (isRateLimit) {
      this.alertSafely(job, `${job.kind} 任务账号限流,不计入尝试,${Math.round(delayMs / 60_000)} 分钟后重新入队: ${msg}`);
    } else if (classification.countsAsFailure && !run.alerted && now - run.firstFailedAt >= (this.o.stuckAlertMs ?? STUCK_ALERT_MS)) {
      if (this.alertSafely(job, `${job.kind} 任务连续失败满 ${Math.round((now - run.firstFailedAt) / 60_000)} 分钟,仍在自动重试: ${msg}`)) run.alerted = true;
    }
    this.failureRuns.set(job.jobId, run);
  }

  private noteGeneralSuccess(job: ProcJobRecord): void {
    const run = this.failureRuns.get(job.jobId);
    if (!run) return;
    this.failureRuns.delete(job.jobId);
    if (run.alerted) this.alertSafely(job, `${job.kind} 任务连续失败后已恢复`);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    if (this.o.timers === false) return;
    // 先跑首个 gc / tick 再建定时器:`tick()` 不抛(内部兜住),即便首轮失败也不会留下对已关闭 store 空转的定时器。
    this.gc();
    this.tick();
    // 定时回调里的同步 DB 异常(锁超时等)不得变成 uncaughtException 拖垮 serve:吞掉但必留痕。
    const t = (fn: () => void, ms: number): void => {
      const h = setInterval(() => {
        try { fn(); } catch (e) { this.log(`定时任务异常: ${e instanceof Error ? e.message : String(e)}`); }
      }, ms);
      h.unref?.();
      this.timers.push(h);
    };
    t(() => this.heartbeat(), this.o.heartbeatMs ?? 10_000);
    t(() => this.tick(), this.o.tickMs ?? 2_000);
    t(() => this.gc(), this.o.gcIntervalMs ?? 3600_000);
  }

  // ───────────────────────── 租约 / 心跳 / fencing ─────────────────────────

  /** 心跳:续约;失败(换人)→ fencing;发现 handover → 让出;发现 cancelRequested → abort 对应 job。 */
  heartbeat(): void {
    const { store, owner } = this.o;
    for (const kind of [...this.held]) {
      let hb: { ok: boolean; handoverRequested: boolean };
      try {
        hb = store.heartbeat(kind, owner, this.leaseMs);
        this.hbFails.delete(kind);
      } catch (e) {
        // 写失败(DB 锁超时等):连续失败累计到一个租约时长 → 视为失租,fencing(别带着可能已过期的租约继续干活)。
        const n = (this.hbFails.get(kind) ?? 0) + 1;
        this.hbFails.set(kind, n);
        this.log(`${kind}: 心跳写失败(第 ${n} 次): ${e instanceof Error ? e.message : String(e)}`);
        if (n * (this.o.heartbeatMs ?? 10_000) >= this.leaseMs) this.fence(kind, "心跳连续写失败,租约视为已丢");
        continue;
      }
      if (!hb.ok) {
        this.fence(kind, "租约丢失(心跳写失败或持有者已换人)");
        continue;
      }
      if (hb.handoverRequested && !this.yielding.has(kind)) {
        this.log(`${kind}: 收到 handover 请求,跑完当前 job 后让出`);
        this.yielding.add(kind);
      }
    }
    for (const row of store.runningOf(owner)) {
      const f = this.inflight.get(row.jobId);
      if (f && row.cancelRequested && !f.reason) {
        f.reason = "cancel";
        f.ac.abort();
      }
    }
    this.finishYields();
  }

  private finishYields(): void {
    for (const kind of [...this.yielding]) {
      if ([...this.inflight.values()].some((f) => f.job.kind === kind)) continue;
      if (kind === PART_KINDS.upload) this.cancelPartObservers();
      // Reserved for the requester for one lease period (DB-wide, so sibling record processes
      // cannot grab it either); if the requester never comes, any runner may take it afterwards.
      try {
        this.o.store.yieldLease(kind, this.o.owner, this.leaseMs);
      } catch (e) {
        // Also reached from launch().finally(): never throw (unhandled rejection kills the process on
        // Node 24). Stay in `yielding`; the next heartbeat retries.
        this.log(`${kind}: 让出租约写库失败,下次心跳重试: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      this.held.delete(kind);
      this.yielding.delete(kind);
      this.log(`${kind}: 已让出租约`);
    }
  }

  /** 失租:abort 该 kind 全部 job(收尾不写表 —— 行已不归我们),不再认领。 */
  private fence(kind: string, why: string): void {
    if (kind === PART_KINDS.upload) this.cancelPartObservers();
    this.log(`${kind}: ${why},abort 本进程该类全部 job`);
    this.held.delete(kind);
    this.yielding.delete(kind);
    this.hbFails.delete(kind);
    for (const f of this.inflight.values()) {
      if (f.job.kind !== kind) continue;
      f.reason = "fenced";
      f.ac.abort();
    }
  }

  /** 处理器在不可逆动作前调用:DB 里本进程仍是有效租约持有者才放行。 */
  private leaseOk(kind: string): boolean {
    return this.held.has(kind) && this.o.store.leaseValid(kind, this.o.owner);
  }

  // ───────────────────────── 认领循环 ─────────────────────────

  /**
   * 一轮:抢租约(+ 接管 recover)→ 按限额 / 磁盘准入认领。
   * **永不抛**:租约 / claim 的 DB 异常(锁超时等)按 kind 兜住并留痕,下一轮重试(F1:异步补跑的 tick
   * 若抛错会成为 unhandled rejection,Node 24 下直接拖垮 serve)。
   */
  tick(): void {
    if (!this.started || this.stopping) return;
    const procs = listProcessors();
    for (const p of procs) {
      if (this.held.has(p.kind) || this.yielding.has(p.kind)) continue;
      let r: { acquired: boolean; takeover: boolean };
      try {
        r = this.o.store.acquireLease(p.kind, this.o.owner, {
          leaseMs: this.leaseMs, requestHandover: this.o.requestHandover ?? false,
        });
      } catch (e) {
        this.log(`${p.kind}: 抢租约失败: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (!r.acquired) continue;
      this.held.add(p.kind);
      if (p.kind === PART_KINDS.upload) {
        try { this.o.store.resumePartObservations(this.o.owner); this.observationRecovery = null; }
        catch (error) {
          this.log(`upload: qualified observation recovery held: ${String(error)}`);
          this.deferObservationRecovery();
        }
      }
      this.log(`${p.kind}: 取得租约${r.takeover ? "(接管)" : ""}`);
      // recover 完成后立刻再跑一轮认领(rerun 的行才能马上被接走,不必等下一个 tickMs)。catch 必须在链尾。
      void this.recoverKind(p)
        .catch((e: unknown) => this.log(`${p.kind}: recover 异常 ${String(e)}`))
        .then(() => this.tick())
        .catch((e: unknown) => this.log(`${p.kind}: recover 后补跑 tick 异常 ${String(e)}`));
    }
    for (const p of procs) {
      if (!this.held.has(p.kind) || this.yielding.has(p.kind)) continue;
      try {
        this.claimLoop(p);
      } catch (e) {
        this.log(`${p.kind}: 认领失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.reconcileTick();
  }

  private reconcileTick(): void {
    this.maybeResumePartObservations();
    try { this.tickPartObservations(); }
    catch (error) { this.log("Qualified observation scan held: " + String(error)); }
    const shadowMode = this.o.reconcileShadowMode !== false;
    const maxMs = this.o.reconcileMaxMs ?? DEFAULT_RECONCILE_MAX_MS;
    const now = Date.now();
    let rows: ProcJobRecord[];
    try { rows = this.o.store.listReconciling(); }
    catch (e) { this.log("[proc] reconciling scan failed: " + String(e)); return; }
    for (const row of rows) {
      if (row.kind === PART_KINDS.upload) {
        this.notePartHold(row.jobId);
        continue;
      }
      const confirmedAt = Number(row.params.confirmedAt ?? row.params.ackedAt ?? row.updatedAt ?? now);
      const timedOut = Number.isFinite(confirmedAt) && now - confirmedAt >= maxMs;
      if (!timedOut) this.reconcileTimeoutAlerted.delete(row.jobId);
      const proof = timedOut ? "unknown" : (this.o.reconcileQuery?.(row) ?? Promise.resolve("unknown" as const));
      void Promise.resolve(proof).then((value) => {
        const outcome = timedOut ? "timeout" : value;
        const wouldBe = timedOut ? "failed" : value === "yes" ? "done"
          : value === "no" && this.o.reconcileAllowResend === true ? "pending" : "reconciling";
        this.log(RECONCILE_SHADOW_LOG + " " + JSON.stringify({
          v: 1, jobId: row.jobId, outcome: outcome === "no" && wouldBe === "reconciling" ? "no(not enabled)" : outcome,
          wouldBe, shadowMode, at: now,
        }));
        if (timedOut && !this.reconcileTimeoutAlerted.has(row.jobId)) {
          this.reconcileTimeoutAlerted.add(row.jobId);
          this.emitAlert(row, "reconcile timeout, manual check required: " + row.jobId);
        }
        if (shadowMode && !timedOut) return;
        const settled = timedOut
          ? this.o.store.settleReconciling(row.jobId, this.o.owner, "timeout")
          : value === "yes"
            ? this.o.store.settleReconciling(row.jobId, this.o.owner, "yes")
            : value === "no"
              ? this.o.store.settleReconciling(row.jobId, this.o.owner, "no", { allowResend: this.o.reconcileAllowResend === true })
              : this.o.store.settleReconciling(row.jobId, this.o.owner, "unknown");
        if (!settled) this.log("[proc] reconcile settle rejected: " + row.jobId);
        else if (timedOut) this.concludeAttempt(row, true);
      }).catch((e: unknown) => {
        this.log("[proc] reconcile query failed: " + String(e));
        this.jobLog(row, "reconcile query failed: " + String(e));
      });
    }
  }

  private finishPartObserver(jobId: string): void {
    const observer = this.partObservers.get(jobId);
    if (!observer) return;
    observer.active = false;
    observer.ac.abort();
    this.partObservers.delete(jobId);
    try {
      const row = this.o.store.get(jobId);
      if (!row || row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.stage !== "submitted") return;
      const receipt = row.partReceipt.receipt;
      if (receipt.observation.state === "pending" && receipt.observation.accounting.activeDeadlineAt !== null) {
        const alreadyCharged = receipt.observation.accounting.consumedActiveMs - observer.consumedAtStart;
        this.o.store.checkpointPartReceipt(jobId, { owner: this.o.owner, attempts: observer.job.attempts, expectedRevision: receipt.revision }, {
          kind: "observation-unresolved", now: this.now(), activeMs: Math.max(0, performance.now() - observer.startedAt - alreadyCharged),
        });
      }
      this.notePartHold(jobId);
    } catch (error) {
      this.log(jobId + ": observation pause checkpoint held: " + String(error));
      this.jobLog(observer.job, "observation pause checkpoint held: " + String(error));
    }
  }

  private cancelPartObservers(): void {
    for (const jobId of [...this.partObservers.keys()]) this.finishPartObserver(jobId);
  }

  private notePartHold(jobId: string): void {
    const row = this.o.store.get(jobId);
    if (!row || row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.stage !== "submitted") return;
    const receipt = row.partReceipt.receipt;
    if (receipt.observation.state !== "held") return;
    const key = jobId + ":" + receipt.observation.reason;
    if (this.partHoldAlerted.has(key)) return;
    if (receipt.policy === null) this.trace(row, receipt.observation.reason);
    else if (!this.alertSafely(row, receipt.observation.reason)) return;
    // Held receipts are permanent and exempt from GC; keep the in-process alert dedupe bounded
    // rather than growing one key per held part for the life of the process.
    if (this.partHoldAlerted.size >= 4096) this.partHoldAlerted.clear();
    this.partHoldAlerted.add(key);
  }

  /** Persist a repair retry after a transient failure while this runner still owns the upload lease. */
  private deferObservationRecovery(): void {
    const failures = (this.observationRecovery?.failures ?? 0) + 1;
    const delay = Math.min(10 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 5));
    this.observationRecovery = { notBefore: this.now() + delay, failures };
  }

  private maybeResumePartObservations(): void {
    if (this.observationRecovery === null || this.now() < this.observationRecovery.notBefore) return;
    if (!this.leaseOk(PART_KINDS.upload) || this.partObservers.size > 0) return;
    try {
      this.o.store.resumePartObservations(this.o.owner);
      this.observationRecovery = null;
    } catch (error) {
      this.log(`upload: qualified observation recovery retry held: ${String(error)}`);
      this.deferObservationRecovery();
    }
  }

  private tickPartObservations(): void {
    if (!this.started || this.stopping || !this.leaseOk(PART_KINDS.upload)
      || this.yielding.has(PART_KINDS.upload)) return;
    for (const proof of this.o.store.listObservedPartSettlements()) {
      if (this.partObservers.has(proof.subject.jobId) || this.inflight.has(proof.subject.jobId)) continue;
      const row = this.o.store.get(proof.subject.jobId);
      if (!row || row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.revision !== proof.revision) continue;
      try {
        this.o.store.completeObservedAndChain(row.jobId,
          { owner: this.o.owner, attempts: row.attempts, expectedRevision: proof.revision }, proof);
      } catch (error) { this.trace(row, "local observed settlement held: " + String(error)); }
    }
    if (this.partObservers.size > 0) return;
    const processor = listProcessors().find(candidate => candidate.kind === PART_KINDS.upload);
    if (!processor?.observePart) return;
    for (const receipt of this.o.store.listDuePartObservations(this.now())) {
      if (receipt.policy === null) continue;
      const row = this.o.store.get(receipt.subject.jobId);
      if (!row || row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.revision !== receipt.revision) continue;
      const backoff = this.observationBackoff.get(row.jobId);
      if (backoff && backoff.notBefore > this.now()) continue;
      const ac = new AbortController();
      const observer = { job: row, ac, active: true, startedAt: performance.now(), consumedAtStart: receipt.observation.accounting.consumedActiveMs };
      this.partObservers.set(row.jobId, observer);
      const active = () => observer.active && this.partObservers.get(row.jobId) === observer;
      const context = this.ctxFor(row, ac, active);
      const remaining = receipt.policy.maxActiveMs - receipt.observation.accounting.consumedActiveMs;
      const timer = setTimeout(() => ac.abort(), Math.min(remaining, 2_147_483_647));
      timer.unref?.();
      const cancelled = new Promise<never>((_resolve, reject) => {
        ac.signal.addEventListener("abort", () => reject(new Error("Qualified observation stopped or active budget exhausted")), { once: true });
      });
      void Promise.race([Promise.resolve().then(() => processor.observePart!(row, context)), cancelled]).then(() => {
        if (!active() || !this.leaseOk(PART_KINDS.upload)) return;
        const current = this.o.store.get(row.jobId);
        if (!current || current.partReceipt.kind !== "qualified") return;
        const observed = qualifyObservedPart(current.partReceipt.receipt, current.partReceipt.receipt.subject);
        if (observed) {
          this.observationBackoff.delete(row.jobId);
          this.o.store.completeObservedAndChain(row.jobId,
            { owner: this.o.owner, attempts: row.attempts, expectedRevision: observed.revision }, observed);
        }
      }).catch((error: unknown) => {
        if (active()) {
          this.trace(row, "qualified observation held: " + String(error));
          // A failure before the GET reservation leaves the receipt due at the same nextAt. Back it off
          // locally so one permanently failing digest/credential cannot monopolize the observer slot.
          try {
            const current = this.o.store.get(row.jobId);
            const receipt = current?.partReceipt.kind === "qualified" ? current.partReceipt.receipt : null;
            if (receipt?.stage === "submitted" && receipt.observation.state === "pending"
              && receipt.observation.accounting.activeDeadlineAt === null) {
              const failures = (this.observationBackoff.get(row.jobId)?.failures ?? 0) + 1;
              const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 5));
              this.observationBackoff.set(row.jobId, { notBefore: this.now() + delay, failures });
            }
          } catch (checkpointError) { this.trace(row, "observation backoff not saved: " + String(checkpointError)); }
        }
      }).finally(() => {
        clearTimeout(timer);
        if (this.partObservers.get(row.jobId) === observer) this.finishPartObserver(row.jobId);
      });
      break;
    }
  }


  private claimLoop(p: Processor): void {
    const lane = p.lane ?? "default";
    for (;;) {
      const release = this.limiter.tryAcquire(p.resource, lane);
      if (!release) return;
      let job: ProcJobRecord | null;
      let denied: { job: ProcJobRecord; msg: string } | null = null;
      try {
        // accept 在认领写事务内执行:只做纯判定,告警等副作用移到事务之后(不把事件发送带进写锁区间)。
        job = this.o.store.claim({
          kinds: [p.kind], owner: this.o.owner,
          accept: (j) => {
          const retryAfter = this.failureRuns.get(j.jobId)?.notBefore ?? 0;
          if (retryAfter > this.now()) return false;
            const msg = this.diskDenied(p, j);
            if (msg !== null) denied ??= { job: j, msg };
            return msg === null;
          },
        });
      } catch (e) {
        release(); // 不泄漏并发槽
        throw e;
      }
      if (denied) this.alertDiskOnce(p, denied);
      if (!job) {
        release();
        return;
      }
      this.diskAlerted.delete(p.kind);
      this.launch(p, job, release);
    }
  }

  /** 磁盘准入(纯判定):`free − estimate ≥ diskMinGB` → null;不足 → 返回告警文案(保持 pending)。
   * T-221 (review P1): 预计不占新磁盘的任务(`estimate === 0`,如 spool 直传的 upload-part、不
   * 产生新文件的 cleanup-part)在低水位下仍放行 —— 它们正是释放磁盘的工作,拦住会形成
   * "水位低 → 不上传/不清理 → 永不释放"的循环等待。 */
  private diskDenied(p: Processor, job: ProcJobRecord): string | null {
    if (job.kind === PART_KINDS.upload) return null;
    const minGB = this.o.diskMinGB();
    if (!(minGB > 0)) return null;
    const dir = dirname(job.outputs?.[0] ?? job.inputs[0]);
    const free = this.freeBytes(dir);
    if (free == null) return null;
    const need = p.estimateDiskBytes(job);
    // T-221 (review F9): only an exact, finite zero estimate counts as "no new disk usage" (the
    // drain exception). Unknown/NaN/negative estimates must NOT bypass the watermark: deny.
    if (need === 0) return null;
    const bounded = Number.isFinite(need) && need > 0 ? need : Number.MAX_SAFE_INTEGER;
    if (free - bounded >= minGB * 1e9) return null;
    return `磁盘剩余 ${(free / 1e9).toFixed(1)}GB,预计需 ${(need / 1e9).toFixed(1)}GB,低于水位 ${minGB}GB —— ${p.kind} 任务保持排队`;
  }

  /** 按 kind 告警一次(认领成功后清标记 → 恢复后再不足可再告警)。 */
  private alertDiskOnce(p: Processor, d: { job: ProcJobRecord; msg: string }): void {
    if (this.diskAlerted.has(p.kind)) return;
    this.diskAlerted.add(p.kind);
    this.emitAlert(d.job, d.msg);
  }

  private ctxFor(job: ProcJobRecord, ac: AbortController, active: () => boolean = () => true): ProcessContext {
    const context: ProcessContext = {
      signal: ac.signal,
      assertLease: () => {
        if (job.partReceipt.kind === "qualified") {
          ac.signal.throwIfAborted();
          if (!this.started || this.stopping || !active()) throw new Error("Part delivery lifecycle is no longer active");
        }
        // 被 fence 的 job 即便同一持有者之后重获租约也不得再做不可逆动作(N2:行已按孤儿处置)。
        if (this.inflight.get(job.jobId)?.reason === "fenced" || !this.leaseOk(job.kind)) throw new Error(`[proc] 租约已丢,拒绝执行不可逆动作 (${job.jobId})`);
      },
      markProgress: () => {},
      setState: (patch) => {
        if (job.partReceipt.kind === "qualified") context.assertLease();
        if (patch.step !== undefined) {
          this.o.store.updateStep(job.jobId, patch.step);
          if (patch.step !== null) this.jobLog(job, `步骤: ${patch.step}`);
        }
        if (patch.targetState) {
          // The checkpoint supersedes the legacy pair: setTargetState mirrors bv / seasonState itself.
          if (!this.o.store.setTargetState(job.jobId, patch.targetState)) {
            throw new Error(`[proc] target checkpoint write missed its row (${job.jobId})`);
          }
        } else if (patch.bv !== undefined && patch.seasonState !== undefined) {
          if (!this.o.store.setBvAndSeasonState(job.jobId, patch.bv ?? "", patch.seasonState)) {
            throw new Error(`[proc] upload checkpoint write missed its row (${job.jobId})`);
          }
        } else {
          if (patch.bv !== undefined) this.o.store.setBv(job.jobId, patch.bv ?? "");
          if (patch.seasonState !== undefined && !this.o.store.setSeasonState(job.jobId, patch.seasonState)) {
            throw new Error(`[proc] season checkpoint write missed its row (${job.jobId})`);
          }
        }
        if (patch.childPid !== undefined) this.o.store.setChildPid(job.jobId, patch.childPid, patch.childPidStartedAt ?? null);
        if (patch.progress !== undefined) this.o.store.setProgress(job.jobId, patch.progress);
      },
      log: (m) => this.trace(job, m),
      alert: (m) => this.emitAlert(job, m),
      seasonState: job.seasonState,
    };
    if (job.kind === PART_KINDS.cleanup) context.observedPart = () => {
      context.assertLease();
      ac.signal.throwIfAborted();
      return this.o.store.observedForCleanup(job);
    };
    if (job.kind === PART_KINDS.upload && job.partReceipt.kind === "qualified") {
      let revision = job.partReceipt.receipt.revision;
      const current = () => {
        context.assertLease();
        return this.o.store.assertPartReceiptCurrent(job.jobId, { owner: this.o.owner, attempts: job.attempts, expectedRevision: revision });
      };
      context.partDelivery = {
        current,
        assertCurrent: expected => {
          if (expected !== revision) throw new Error("Part delivery callback revision is stale");
          current();
        },
        commit: (expected, change) => {
          if (expected !== revision) throw new Error("Part delivery transition revision is stale");
          current();
          const next = this.o.store.checkpointPartReceipt(job.jobId,
            { owner: this.o.owner, attempts: job.attempts, expectedRevision: expected }, change);
          revision = next.revision;
          return next;
        },
      };
      context.partWriteFence = this.o.store.writeFenceForPart(job.jobId) ?? undefined;
    }
    return context;
  }

  private launch(proc: Processor, job: ProcJobRecord, release: () => void): void {
    const ac = new AbortController();
    const f: Inflight = { job, proc, ac, release, reason: null, failed: false, settled: Promise.resolve() };
    this.inflight.set(job.jobId, f);
    this.jobLog(job, `开始执行 kind=${job.kind} input=${job.inputs[0] ?? ""}`);
    f.settled = this.execute(f).catch((e: unknown) => {
      // 收尾写表失败等:行留在 running,由租约过期后的接管 recover 处置;这里必须留痕并告警。
      this.trace(job, `执行收尾异常: ${e instanceof Error ? e.message : String(e)}`);
      this.emitAlert(job, `${job.kind} 任务收尾异常,待接管处置: ${job.jobId}`);
    }).then(() => {
      // 已失租的行不归本进程,不写备注。
      if (f.reason !== "fenced") this.concludeAttempt(job, f.failed);
    }).then(() => this.holdWhileChildAlive(job.jobId)).finally(() => {
      release();
      this.inflight.delete(job.jobId);
      this.finishYields();
      // N1:被 fence 的 job 收尾时不写表;若本进程此后已重新持有该类型租约(recoverKind 不会再跑),自行按孤儿处置。
      // 尚未重获租约则留给之后取得租约时的 recoverKind(此时已不在 inflight)。
      if (f.reason === "fenced" && !this.stopping && this.held.has(job.kind)) {
        void this.settleFenced(proc, job.jobId)
          .catch((e: unknown) => this.trace(job, `fence 后孤儿处置异常 ${String(e)}`))
          .then(() => this.tick())
          .catch((e: unknown) => this.trace(job, `fence 后补跑 tick 异常 ${String(e)}`));
      }
    });
  }

  private async settleFenced(p: Processor, jobId: string): Promise<void> {
    const row = this.o.store.runningOfKind(p.kind).find((r) => r.jobId === jobId);
    if (row) await this.settleOrphanRow(p, row, true);
  }

  /** True only when the recorded child is gone or its pid/start fingerprint no longer matches. */
  private async childStopped(job: ProcJobRecord | null): Promise<boolean> {
    if (!job || job.childPid == null) return true; // nothing spawned
    const probe = this.o.probeChild ?? probeChild;
    const current = probe(job.childPid);
    return !isSameChild({ pid: job.childPid, startedAt: job.childPidStartedAt }, current);
  }

  /**
   * The slot is bound to the child, not the row (plan 038 §4.2): a row may end uncertain while its biliup
   * child still runs, and releasing then would let a second upload start beside it. Poll until it exits.
   */
  private async holdWhileChildAlive(jobId: string): Promise<void> {
    let logged = false;
    while (!this.stopping) {
      const row = this.o.store.get(jobId);
      if (row?.childPid == null) return;
      if (!isSameChild({ pid: row.childPid, startedAt: row.childPidStartedAt }, (this.o.probeChild ?? probeChild)(row.childPid))) return;
      if (!logged) this.log(`${jobId}: child pid ${row.childPid} still running; slot held until it exits`);
      logged = true;
      await new Promise((r) => setTimeout(r, this.o.childPollMs ?? 5_000));
    }
  }

  private holdUnqualifiedUpload(job: ProcJobRecord): void {
    if (this.o.store.get(job.jobId)?.state !== "running") return;
    const error = "Queued upload executor lacks qualified per-part observation; preserve sources for manual review";
    if (!this.o.store.finish(job.jobId, this.o.owner, { state: "uncertain", error })) {
      this.trace(job, `observation hold could not be persisted`);
      this.alertSafely(job, "upload-part: observation hold could not be persisted");
      return;
    }
    this.cascadePartBlocked(job);
    this.alertSafely(job, `${job.kind}: ${error}`);
  }

  private holdUploadOnShutdown(job: ProcJobRecord): boolean {
    if (job.kind !== PART_KINDS.upload) return false;
    const current = this.o.store.get(job.jobId);
    if (current?.partReceipt.kind === "qualified") {
      this.o.store.settleOrphan(job.jobId, this.o.owner, "uncertain", { allowSelf: true, attempts: job.attempts });
      return true;
    }
    try {
      this.holdUnqualifiedUpload(job);
    } catch (error) {
      this.alertSafely(job, `upload-part: shutdown observation hold failed; preserve running history: ${String(error)}`);
    }
    return true;
  }

  private async execute(f: Inflight): Promise<void> {
    const { job, proc, ac } = f;
    const { store, owner } = this.o;
    const qualifiedPart = job.kind === PART_KINDS.upload && job.partReceipt.kind === "qualified";
    if (job.kind === PART_KINDS.upload && !qualifiedPart) {
      this.holdUnqualifiedUpload(job);
      return;
    }
    let executionActive = true;
    const ctx = this.ctxFor(job, ac, () => executionActive);
    let unqualifiedUpload: { bv?: string } | undefined;
    try {
      const bad = proc.validate(job);
      if (bad !== null) {
        f.failed = true;
        store.finish(job.jobId, owner, { state: "failed", error: `validate: ${bad}` });
        this.cascadePartBlocked(job);
        this.emitAlert(job, `${job.kind} 任务被拒: ${bad}`);
        return;
      }
      if (job.kind === PART_KINDS.upload && !qualifiedPart) this.inheritPartBv(job);
      const res = await proc.run(job, ctx);
      if (qualifiedPart) {
        if (f.reason === "fenced") return;
        const current = store.get(job.jobId);
        if (!current || current.partReceipt.kind !== "qualified") throw new Error("Qualified part receipt disappeared");
        const receipt = current.partReceipt.receipt;
        const claim = { owner, attempts: job.attempts, expectedRevision: receipt.revision };
        const observed = qualifyObservedPart(receipt, receipt.subject);
        if (observed) store.completeObservedAndChain(job.jobId, claim, observed);
        else if (res.retry && (receipt.stage === "queued" || receipt.stage === "prepared")) {
          store.deferUnsubmittedPart(job.jobId, claim, receipt, res.retry.notBefore);
        } else if (res.partDelivery?.kind === "deferred-before-submit" && receipt.stage === "prepared") {
          store.deferPreparedPart(job.jobId, claim, receipt, res.partDelivery.nextAt);
        } else store.settlePartExecution(job.jobId, claim);
        this.notePartHold(job.jobId);
        return;
      }
      if (job.kind === PART_KINDS.upload && !res.retry) unqualifiedUpload = res;
      if (f.reason === "fenced") return; // 已失租:行不归我们,不写表
      if (res.note) this.jobLog(job, `备注: ${res.note}`);
      if (res.retry) this.jobLog(job, `稍后重试: ${res.retry.reason ?? "transfer-retry"}`);
      if (res.bv) store.setBv(job.jobId, res.bv);
      if (res.retry) {
        let ok: boolean;
        if (res.retry.reason === "slot-busy") {
          // No child was ever spawned, so there is nothing to stop and nothing to prove.
          ok = store.requeueSlotBusy(job.jobId, owner, res.retry.notBefore);
        } else {
          if (proc.interruptible) store.updateStep(job.jobId, "transfer");
          ok = store.retryTransfer(job.jobId, owner, res.retry.notBefore, await this.childStopped(store.get(job.jobId)));
        }
        if (!ok) {
          store.finish(job.jobId, owner, { state: "failed", error: "retry requested but not allowed" });
          this.cascadePartBlocked(job);
        }
        return;
      }
      if (job.kind === PART_KINDS.upload) {
        this.holdUnqualifiedUpload(job);
        return;
      } else if (!store.finish(job.jobId, owner, { state: "done", outputs: res.outputs, note: res.note })) {
        this.trace(job, `完成但收尾失败(持有者已换人),忽略`);
        return;
      }
      this.noteGeneralSuccess(job);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.jobLog(job, f.reason ? `执行中止(${f.reason}): ${msg}` : `执行失败: ${msg}`);
      if (f.reason === "fenced") return;
      f.failed = f.reason === null;
      if (qualifiedPart) {
        try {
          const current = store.get(job.jobId);
          if (current?.state === "running" && current.partReceipt.kind === "qualified") {
            const receipt = current.partReceipt.receipt;
            const classification = classifyRetryableFailure(e);
            // A never-submitted part can be retried after its source is re-verified by the store.
            // Without this, one preupload 5xx/network failure becomes a permanent uncertain row
            // that blocks every later part of the same order.
            if ((receipt.stage === "queued" || receipt.stage === "prepared") && classification.retry) {
              try {
                store.deferUnsubmittedPart(job.jobId, { owner, attempts: job.attempts, expectedRevision: receipt.revision },
                  receipt, this.now() + retryBackoffMs(1));
                return;
              } catch (deferError) {
                this.trace(job, "unsubmitted retry rejected: " + String(deferError));
              }
            }
            store.settlePartExecution(job.jobId, { owner, attempts: job.attempts, expectedRevision: receipt.revision });
          }
        } catch (error) { this.trace(job, "protected settlement held: " + String(error)); }
        this.alertSafely(job, "Qualified part source and intent retained: " + msg);
        return;
      }
      if (unqualifiedUpload) {
        const error = "Queued upload result requires observation; only checkpoint repair is permitted: " + msg;
        try {
          if (unqualifiedUpload.bv) store.setBv(job.jobId, unqualifiedUpload.bv);
          if (store.finish(job.jobId, owner, { state: "uncertain", error })) this.cascadePartBlocked(job);
        } catch (writeError) {
          this.trace(job, `observation hold repair failed: ${String(writeError)}`);
        }
        this.alertSafely(job, error);
        return;
      }
      if (f.reason === "shutdown") {
        // 关停 abort:interruptible 回 pending(attempts 回退);非 interruptible 由 stop() 统一落 uncertain。
        if (proc.interruptible) store.releaseForShutdown(job.jobId, owner, true);
        return;
      }
      if (f.reason === "cancel") {
        store.finish(job.jobId, owner, { state: "cancelled", error: "已取消" });
        this.cascadePartBlocked(job);
        return;
      }
      if (isUncertainOutcome(e)) {
        // Outcome unknown (e.g. submit past maxWallMs): cancelled-with-intent → uncertain for biliup, never retried.
        store.finish(job.jobId, owner, { state: "cancelled", hasIntent: true, error: msg });
        this.cascadePartBlocked(job);
        this.emitAlert(job, `${job.kind} 任务结果无法确定,需人工确认: ${msg}`);
        return;
      }
      this.finishGeneralFailure(job, proc, e);
    } finally {
      executionActive = false;
    }
  }

  // ───────────────────────── 接管 recover ─────────────────────────

  /** 刚取得租约:对该 kind 非本进程在跑的 running 行逐个 `recover()`(只碰该行列出的路径)。 */
  private async recoverKind(p: Processor): Promise<void> {
    const { store, owner } = this.o;
    for (const row of store.runningOfKind(p.kind)) {
      // 本进程仍在跑的行不碰(含被 fence 但尚未退出的:N1 —— 它收尾时由 launch 的 finally 自行按孤儿处置,
      // 不在此等待,否则无视 abort 的处理器会让该行永远停在 running)。
      if (this.inflight.has(row.jobId)) continue;
      if (!(await this.settleOrphanRow(p, row, row.claimedBy === owner))) return;
    }
  }

  /** 对一行孤儿:`recover()` 判定 → settleOrphan 落点 + 告警。返回 false = recover 期间失租(调用方应停止)。 */
  private async settleOrphanRow(p: Processor, row: ProcJobRecord, allowSelf: boolean): Promise<boolean> {
    // D1:按行占位,settleFenced 与 recoverKind 不得并发处置同一行(recover 只调一次)。已占 → 跳过并继续后续行。
    if (this.settling.has(row.jobId)) return true;
    this.settling.add(row.jobId);
    try {
      // R4-1:快照可能已过期(循环开头取的行,期间别的路径已处置并回 pending / 重新认领)。占位后同步重读:
      // 不再是「同一轮的 running」就不调 recover(recover 可能删新一轮的 tmp)。占位 + 同步重读之间无其他路径可改该行。
      const cur = this.o.store.get(row.jobId);
      if (!cur || cur.state !== "running" || cur.attempts !== row.attempts) {
        this.trace(row, `孤儿处置跳过(行已不在原 running 轮次:state=${cur?.state ?? "缺失"} attempts=${cur?.attempts ?? "-"},快照 attempts=${row.attempts})`);
        return true;
      }
      return await this.settleOrphanRowInner(p, row, allowSelf);
    } finally {
      this.settling.delete(row.jobId);
    }
  }

  private async settleOrphanRowInner(p: Processor, row: ProcJobRecord, allowSelf: boolean): Promise<boolean> {
    const { store, owner } = this.o;
    if (row.kind === PART_KINDS.upload && row.partReceipt.kind === "qualified") {
      const settled = store.settleOrphan(row.jobId, owner, "uncertain", { allowSelf, attempts: row.attempts });
      if (!settled) this.trace(row, "protected orphan owner or attempt changed");
      else {
        this.concludeAttempt(row);
        this.notePartHold(row.jobId);
      }
      return this.leaseOk(p.kind);
    }
    let outcome: "rerun" | "done" | "uncertain" = "uncertain";
    let why = "该处理器未实现 recover";
    if (row.kind === PART_KINDS.upload) {
      why = "Queued upload recovery lacks qualified per-part observation; preserve sources for manual review";
    } else if (p.recover) {
      try {
        outcome = await p.recover(row, this.ctxFor(row, new AbortController()));
        why = "recover() 判定无法确定";
      } catch (e) {
        why = `recover 异常: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (!this.leaseOk(p.kind)) return false; // recover 期间失租,不再写
    // 以快照行 attempts 做代际 CAS:行已被重新认领(新一轮在跑)则拒写,不打回、不告警、不记 recover 落点。
    if (!store.settleOrphan(row.jobId, owner, outcome, { error: why, allowSelf, attempts: row.attempts })) {
      this.trace(row, `孤儿处置被拒(${this.rejectReason(row, allowSelf, p.kind)}),跳过`);
      return true;
    }
    if (outcome === "uncertain") {
      this.cascadePartBlocked(row);
      this.concludeAttempt(row, true);
      this.emitAlert(row, `${row.kind} 任务上次执行被中断且无法判定结果(${why}),需人工确认: ${row.jobId}`);
    }
    this.trace(row, `接管 recover → ${outcome}`);
    return true;
  }

  /** settleOrphan 拒写后的具体原因(排障用;只读 store,与 settleOrphan 内的判定顺序一致)。 */
  private rejectReason(row: ProcJobRecord, allowSelf: boolean, kind: string): string {
    const cur = this.o.store.get(row.jobId);
    if (!cur || cur.state !== "running") return `行状态已变为 ${cur?.state ?? "缺失"}`;
    if (cur.attempts !== row.attempts) return `行已被重新认领 attempts ${row.attempts}→${cur.attempts}`;
    if (cur.claimedBy === this.o.owner && !allowSelf) return "行属本持有者且未确认已被 fence";
    if (!this.o.store.leaseValid(kind, this.o.owner)) return "租约已失效";
    return "原因未知";
  }

  // ───────────────────────── 保留 ─────────────────────────

  private gc(): void {
    try {
      const n = this.o.store.gc({ retainMs: GC_RETAIN_MS });
      if (n > 0) this.log(`gc 清理 ${n} 行(done/cancelled > 7 天)`);
    } catch (e) {
      this.log(`gc 失败: ${String(e)}`);
    }
  }

  // ───────────────────────── 关停 ─────────────────────────

  /**
   * 关停(serve shutdown 首步):停止认领 → interruptible 的 running 立即 abort 回 pending(attempts 不变)→
   * 非 interruptible 等待至完成(上限 `shutdownWaitMs`),到点 abort 并记 `uncertain` → 删自己的租约行。
   * 不删 inputs(那是处理器的不可逆动作,须 `assertLease`;租约先于 job 收尾之后才删,且 abort 后处理器应删 tmp)。
   */
  async stop(): Promise<void> {
    if (this.stopping && !this.started) return;
    this.stopping = true;
    this.started = false;
    this.cancelPartObservers();
    for (const h of this.timers) clearInterval(h);
    this.timers = [];
    for (const h of this.retryTimers) clearTimeout(h);
    this.retryTimers.clear();
    for (const cancel of this.cancelRetryTimers) cancel();
    this.cancelRetryTimers.clear();
    const { store, owner } = this.o;
    const all = [...this.inflight.values()];
    for (const f of all) {
      if (!f.proc.interruptible || f.reason) continue;
      f.reason = "shutdown";
      f.ac.abort();
    }
    const abortWait = this.o.abortWaitMs ?? 5_000;
    const waitMs = this.o.shutdownWaitMs ?? 15 * 60_000;
    const interruptible = all.filter((f) => f.proc.interruptible);
    if (!(await withTimeout(interruptible.map((f) => f.settled), abortWait))) {
      // 处理器无视 abort:强制回 pending(租约随后删除,其后续 assertLease 必失败)。
      for (const f of interruptible) {
        if (!this.inflight.has(f.job.jobId) || this.holdUploadOnShutdown(f.job)) continue;
        store.releaseForShutdown(f.job.jobId, owner, true, { kind: f.job.kind, step: f.job.step });
      }
    }
    const rest = all.filter((f) => !f.proc.interruptible);
    if (!(await withTimeout(rest.map((f) => f.settled), waitMs))) {
      for (const f of rest) {
        if (!this.inflight.has(f.job.jobId)) continue;
        f.reason = "shutdown";
        f.ac.abort();
        if (this.holdUploadOnShutdown(f.job)) {
          this.concludeAttempt(f.job);
          continue;
        }
        const current = store.get(f.job.jobId);
        const stopped = await this.childStopped(current);
        const verified = f.job.kind !== PART_KINDS.upload && stopped && f.proc.verifyStopped
          ? await f.proc.verifyStopped(current ?? f.job, this.ctxFor(f.job, f.ac)).catch(() => "uncertain")
          : "uncertain";
        if (verified === "safe") {
          // biliup has no intent before submit; a verified stop may safely return to pending.
          if (f.proc.interruptible || (f.job.kind === "biliup" && (current?.step === "gate_wait" || current?.step === "transfer" || current?.step == null))) {
            store.releaseForShutdown(f.job.jobId, owner, true, { kind: f.job.kind, step: current?.step ?? f.job.step });
          } else {
            store.finish(f.job.jobId, owner, { state: "cancelled", hasIntent: true, error: "关停等待超时,执行被中止,结果无法确定" });
          }
        } else {
          // 取消落点走契约 `cancelOutcome`(不自造):已进入不可打断动作 → hasIntent=true(biliup → uncertain,其余 → cancelled)。
          store.finish(f.job.jobId, owner, { state: "cancelled", hasIntent: true, error: "关停等待超时,执行被中止,结果无法确定" });
        }
        this.concludeAttempt(f.job, true);
        this.emitAlert(f.job, `${f.job.kind} 任务关停超时,结果无法确定,需人工确认: ${f.job.jobId}`);
      }
    }
    for (const kind of [...this.held]) store.releaseLease(kind, owner);
    this.held.clear();
    this.yielding.clear();
  }

  // ───────────────────────── 快照 ─────────────────────────

  /** `GET /api/proc/active` 的 body。running/pending 含已注册 kind(无行为 0)。 */
  active(): ProcActiveDTO {
    const { running, pending } = this.o.store.active();
    const dto: ProcActiveDTO = { host: this.started && !this.stopping, running: { ...running }, pending: { ...pending }, leaseAlive: {} };
    const kinds = new Set([...listProcessors().map((p) => p.kind), ...Object.keys(running), ...Object.keys(pending)]);
    for (const k of kinds) {
      dto.running[k] ??= 0;
      dto.pending[k] ??= 0;
      dto.leaseAlive[k] = this.o.store.leaseAlive(k);
    }
    return dto;
  }
}

/**
 * 只读快照(`_node-status` 用):库不存在 / 未建表 → 全空(不创建文件、不跑迁移);存在则只读连接查询。
 * `host` 恒 false(调用方是独立 CLI 进程,不是 runner 宿主)。
 */
export function readProcActive(dataRoot: string): ProcActiveDTO {
  const path = procQueueDbPath(dataRoot);
  const empty: ProcActiveDTO = { host: false, running: {}, pending: {}, leaseAlive: {} };
  if (!existsSync(path)) return empty;
  let store: ProcQueueStore;
  try {
    store = new ProcQueueStore(path, { readOnly: true }); // 只读连接:不切 WAL、不建表、不跑写事务
  } catch {
    return empty;
  }
  try {
    const { running, pending } = store.active();
    const kinds = new Set([...Object.keys(running), ...Object.keys(pending), ...store.leaseKinds()]);
    const dto: ProcActiveDTO = { host: false, running, pending, leaseAlive: {} };
    for (const k of kinds) {
      dto.running[k] ??= 0;
      dto.pending[k] ??= 0;
      dto.leaseAlive[k] = store.leaseAlive(k);
    }
    return dto;
  } catch {
    return empty; // 库存在但尚未建表(表缺失)等:视为空快照
  } finally {
    store.close();
  }
}
