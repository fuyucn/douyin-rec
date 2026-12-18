import { abortJob, effectiveReconnectWindowMs, isJobAbort, isJobLive, processTimeZone, resolveDiskMinGB, retryBackoffMs, MAX_BACKOFF_MS, SAME_BROADCAST_GAP_MS, USER_STOP } from "@drec/core";
import { masterUploadFailurePlan, hasMasterUploadFailure, markMasterFailure, MASTER_UPLOAD_STEPS } from "./master-upload.js";
import type { Transport, NodeInventory, NodeRecording } from "./transport.js";
import type { UnclaimedSegment } from "./unclaimed.js";
import type { JobState, StepName, SyncLedger } from "./ledger.js";
import type { PipelineDeps, PipelineCfg } from "./pipeline.js";
import { runPipeline, CLEANUP_BACKFILL_MAX } from "./pipeline.js";
import { blockUploadFinalization, hasUploadFinalizationHistory } from "./upload-finalization.js";
import { pollFollowups } from "./finalize-format.js";
import { isDerivedKey, runNowConflict, sameBroadcastJobKeys } from "./run-now-guard.js";
import { clusterBroadcasts, type Broadcast } from "./identity.js";
import type { HubBlockedBroadcastDTO, StatsSessionInput } from "@drec/core";
import { gateWorkers, explainRejections, isWorkerAssigned, isWorkerTargeted } from "@drec/core";
import { JobDispatcher } from "./job-dispatcher.js";
import { DAILY_DRAFT_ENROLLMENT_HOLD, DAILY_DRAFT_INVENTORY_HOLD, isDailyDraftRecoveryHold } from "./daily-draft-ledger.js";
import { readRollingProjection } from "./rolling-proof.js";

const RETRY_SKIP_DELAY_MS = 60_000;
const RETRY_SKIP_MAX_MS = MAX_BACKOFF_MS;

function streamIdentity(streamKey: string): { platform: string; roomSlug: string } | null {
  const first = streamKey.indexOf(":");
  const second = streamKey.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1) return null;
  return { platform: streamKey.slice(0, first), roomSlug: streamKey.slice(first + 1, second) };
}

function retryBroadcastKey(streamKey: string): string | null {
  return /^(.+?:\d{4}-\d{2}-\d{2}(?:_\d{4})?)-\d+$/.exec(streamKey)?.[1] ?? null;
}

export interface SettleConfig {
  maxWaitMs: number;
  pollMs: number;
}

export interface ReconcilerDeps {
  platform: string;
  transports: Map<string, Transport>;
  ledger: SyncLedger;
  pipelineDeps: PipelineDeps;
  /** Injectable for testing; defaults to the real runPipeline. */
  runPipeline?: typeof runPipeline;
  /** Settle config: poll isDone on all transports before running the pipeline. */
  settle?: SettleConfig;
  /** Injectable sleep for testing; defaults to real setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** 单个租户 listInventory 的超时(ms);挂起即降级为空,防一个 hung 节点锁死整轮对账。默认 60s。 */
  inventoryTimeoutMs?: number;
  /**
   * 每轮清单成功后回调(workerId + 该节点清单里的会话子集),用于直播统计落库(plans/041)。
   * **旁路**:回调内部的异常被吞掉,绝不影响对账/录制;未注入 = 不采集。
   */
  observeInventory?: (workerId: string, sessions: StatsSessionInput[]) => void;
  /** 节点连续多少轮清单失联(超时/报错)后发一次「节点失联」通知。默认 6;<=0 关闭。 */
  unreachableAlertRounds?: number;
  /**
   * A broadcast blocked by an unreachable selected worker for this many consecutive rounds becomes `needs_manual`
   * (never selects/uploads/deletes; a human decides). Default 12; <=0 disables (the broadcast stays blocked and visible).
   */
  blockedManualRounds?: number;
  /**
   * 按平台 + 房间解析该场的 pipeline 配置(来自 hub 任务文件 config/hub/{platform}.{roomSlug}.json)。
   * 返回 null → 该房间没开 hub(无配置文件 / 已禁用)→ **跳过不处理**。
   * 不提供 → 用全局 pipelineDeps.cfg(兼容旧的全局模式 / 测试)。
   * 带 platform 入参 → 多平台天然就绪(douyin/bilibili 同房间号不撞)。
   */
  resolveCfg?: (platform: string, roomSlug: string) => PipelineCfg | null;
  /** streamKey 日期所用时区(设置时区,每轮现读);省略 → 进程生效时区。 */
  timeZone?: () => string;
  /** pipeline 失败的最大自动重试次数;达到后升级 needs_manual 不再重入。默认 3。 */
  maxRetries?: number;
  /** retrying job / running 节点超过该时长视为进程重启中断,标 failed 后可重入。默认 600s。 */
  staleMs?: number;
  /**
   * 断流重连合并窗(ms):结束时间距现在不足该窗的场先不处理(等可能的重连并成一簇);
   * 同时作为同房间聚类容差(窗口内开播的新会话并入同一场)。默认 10 分钟。
   */
  reconnectWindowMs?: number;
  /**
   * 磁盘看门狗阈值(GB):节点数据根剩余低于此值 → master 发告警。0/负 = 关闭。默认 10。
   * 目的:worker 常不配 DISCORD_WEBHOOK(告警发不出去),由 master 统一兜底 → 防爆盘无人知。
   */
  diskMinGB?: number;
  /** 达重试上限升级 needs_manual 时发一次通知(webhook/UI)。省略 → 只转状态不通知。 */
  notify?: (e: import("@drec/core").NotifyEvent) => void;
  /**
   * 取某 worker 的能力标签(能力门控用)。配合规则 `requires` 过滤成员:能力不满足的房间要求
   * → 该 worker 不参与本场。省略 → 视为所有 worker 无能力(只对写了 requires 的规则有影响)。
   */
  workerCapabilities?: (workerId: string) => string[] | undefined;
  /**
   * 实时重载(Approach A):每轮 reconcileAll 开头调用重建 transports Map。
   * 无状态 transport 重建极廉价。省略 → 用构造时的 transports(旧行为/测试)。
   */
  loadTransports?: () => Map<string, Transport>;
  /**
   * T12:同一场两次「上传后收尾补跑」的最小间隔(ms,默认 15 分钟)。用于节流持续性清理故障
   * (磁盘满 / ssh 不通 / 权限不足)—— 每轮对账重试只会刷屏且无收益。
   */
  cleanupBackfillThrottleMs?: number;
  /**
   * T7:跨房间的**调度**并发上限(同时派发几场的 pull/merge/burn/upload 流程)。
   * 缺省 2。不等于 CPU 并行度 —— merge/burn 仍由 ResourcePool 的 maxCpuParallel
   * 闸住(缺省 1 = 串行),上传链全局串行是设计如此(防 601)。
   */
  maxConcurrentPipelines?: number;
  /**
   * 并发上限的**热读取值器**(T15):传函数则每轮对账取当前值,UI 改完立即生效。
   * 与 `maxConcurrentPipelines` 二选一,getter 优先(它是唯一「唯一消费点」)。
   */
  maxConcurrentPipelinesLive?: () => number;
}

const DEFAULT_SETTLE: SettleConfig = { maxWaitMs: 600_000, pollMs: 15_000 };
const DEFAULT_INVENTORY_TIMEOUT_MS = 60_000;
const DEFAULT_UNREACHABLE_ALERT_ROUNDS = 6;
const DEFAULT_BLOCKED_MANUAL_ROUNDS = 12;

/**
 * 单节点清单结果三态:ok=有录像;empty=可达但确实没录像;unreachable=超时/报错(**不知道**有没有)。
 * unreachable 绝不能当 empty —— 否则会拿剩余节点错误选优、推进、删源。
 */
export type InventoryResult =
  | { status: "ok" | "empty"; workerId: string; recordings: NodeInventory["recordings"]; unclaimedSegments?: UnclaimedSegment[]; unclaimedTruncated?: number }
  | { status: "unreachable"; workerId: string; recordings: []; reason: string };
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_STALE_MS = 600_000;
const DEFAULT_CLEANUP_BACKFILL_THROTTLE_MS = 15 * 60_000;
const DEFAULT_MAX_CONCURRENT_PIPELINES = 2;
/** Upper bound for a needs_manual review note (issue #312). */
const ACK_NOTE_MAX = 500;
const DEFAULT_SLEEP = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 清单行 → 统计采集输入(只取统计需要的字段;orchestrator 不碰统计库)。 */
function toStatsInput(r: NodeRecording): StatsSessionInput {
  return {
    platform: r.platform,
    roomSlug: r.roomSlug,
    sessionBase: r.sessionBase,
    startMs: r.startMs,
    endMs: r.endMs,
    durationSec: r.durationSec,
    totalGapSec: r.totalGapSec,
    danmuCount: r.danmuCount,
    totalBytes: r.totalBytes,
    title: r.title,
  };
}

const RETRYABLE = new Set<JobState>(["pending", "failed"]);


/** 收尾补跑日志(统一前缀,便于 grep)。 */
const jlogInfo = (msg: string): void => console.info(msg);

/** 收尾待补的节点:清理失败(clean_*)。回读闸门不产生待补跑状态(issues #92 / #327:不符直接转人工)。 */
const CLEANUP_BACKFILL_NODES = new Set(["clean_source", "clean_stage_src", "clean_stage"]);

export class Reconciler {
  private platform: string;
  private transports: Map<string, Transport>;
  private ledger: SyncLedger;
  private pipelineDeps: PipelineDeps;
  private _runPipeline: typeof runPipeline;
  private settle: SettleConfig;
  private sleep: (ms: number) => Promise<void>;
  private inventoryTimeoutMs: number;
  /** 清单采集旁路(直播统计);未注入 = 不采集。 */
  private observeInventory?: (workerId: string, sessions: StatsSessionInput[]) => void;
  private unreachableAlertRounds: number;
  private blockedManualRounds: number;
  /** Broadcasts currently blocked by an unreachable selected worker (rebuilt each reconcileAll round). */
  private blocked = new Map<string, HubBlockedBroadcastDTO>();
  /** 节点 → 连续失联轮数(仅 reconcileAll 每轮更新一次;恢复即清零)。 */
  private readonly unreachableStreak = new Map<string, number>();
  /** 已发过「失联」通知的节点(恢复后复位 → 再次失联可再报),保证一次失联期只发一条。 */
  private readonly unreachableAlerted = new Set<string>();
  /** Last failed daily-draft registration input per stream, so a repeated blocked tick with identical input
   *  skips the `BEGIN IMMEDIATE` write lock instead of replaying a registration that will fail the same way. */
  private readonly failedDailyRegistration = new Map<string, { startMs: number; endMs: number; timeZone: string; error: string }>();
  /** Last logged orphan-segment signature per worker, so an unchanged state is logged once. */
  private readonly unclaimedLogSig = new Map<string, string>();
  /** Last emitted signature per expected-skip log key; repeats are suppressed until the signature changes or the repeat window passes. */
  private readonly skipLogState = new Map<string, { sig: string; at: number }>();
  private static readonly SKIP_LOG_REPEAT_MS = 30 * 60_000;
  /** done keys already alerted for recordings the job never claimed (issue #324), so each is reported once. */
  private readonly doneUnclaimedAlerted = new Set<string>();
  private maxRetries: number;
  private staleMs: number;
  private reconnectWindowMs: number;
  private warnedWindowValues = new Set<number>();
  private timeZone?: () => string;
  /** 磁盘看门狗:节点数据根剩余 < 阈值(GB) → 告警。0/负 = 关闭。缺省 10。 */
  private diskMinGB: number;
  private notify?: (e: import("@drec/core").NotifyEvent) => void;
  private resolveCfg?: (platform: string, roomSlug: string) => PipelineCfg | null;
  private workerCapabilities?: (workerId: string) => string[] | undefined;
  private loadTransports?: () => Map<string, Transport>;
  /** 已警告过「显式 workers 过滤后无成员」的 streamKey(幽灵 worker id),避免每轮刷屏。 */
  private readonly warnedGhostWorkers = new Set<string>();
  /** 已警告过「能力门控过滤后无成员」的 streamKey,避免每轮刷屏。 */
  private readonly warnedCapabilityWorkers = new Set<string>();
  /** 已告警过的低磁盘节点 id(回升后复位,避免每轮刷屏)。 */
  private readonly diskAlerted = new Set<string>();
  /** T12:同一场两次收尾补跑的最小间隔(ms);持续性故障(磁盘满/ssh 不通)不该每轮重试。 */
  private cleanupBackfillThrottleMs: number;
  /**
   * T7:有界并发派发器。作为**实例字段**(不是每次 reconcileAll 新建)——
   * 活动 key 集合必须跨调用存活,否则并发跑的两轮 reconcileAll 各自去重,
   * 同一场会被派发两次(withStreamLock 只串行不 dedup → 重复投稿 P1)。
   */
  private readonly dispatcher: JobDispatcher;

  constructor(deps: ReconcilerDeps) {
    this.platform = deps.platform;
    this.transports = deps.transports;
    this.ledger = deps.ledger;
    this.pipelineDeps = deps.pipelineDeps;
    this._runPipeline = deps.runPipeline ?? runPipeline;
    this.settle = deps.settle ?? DEFAULT_SETTLE;
    this.sleep = deps.sleep ?? DEFAULT_SLEEP;
    this.inventoryTimeoutMs = deps.inventoryTimeoutMs ?? DEFAULT_INVENTORY_TIMEOUT_MS;
    this.observeInventory = deps.observeInventory;
    this.unreachableAlertRounds = deps.unreachableAlertRounds ?? DEFAULT_UNREACHABLE_ALERT_ROUNDS;
    this.blockedManualRounds = deps.blockedManualRounds ?? DEFAULT_BLOCKED_MANUAL_ROUNDS;
    this.maxRetries = deps.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.staleMs = deps.staleMs ?? DEFAULT_STALE_MS;
    this.reconnectWindowMs = this.resolveWindowMs(deps.reconnectWindowMs);
    // 与 daemon / 上传闸门同一解析(core):缺省 10、非数字回落 10 并告警、<=0 关闭。
    this.diskMinGB = resolveDiskMinGB(deps.diskMinGB, (m) => console.warn(m)).gb;
    this.notify = deps.notify;
    this.resolveCfg = deps.resolveCfg;
    this.timeZone = deps.timeZone;
    this.workerCapabilities = deps.workerCapabilities;
    this.loadTransports = deps.loadTransports;
    this.cleanupBackfillThrottleMs = deps.cleanupBackfillThrottleMs ?? DEFAULT_CLEANUP_BACKFILL_THROTTLE_MS;
    this.dispatcher = new JobDispatcher({
      maxConcurrent: deps.maxConcurrentPipelines ?? DEFAULT_MAX_CONCURRENT_PIPELINES,
      // 热读优先:没传 getter 才用上面的静态值(T7 行为不变)。
      ...(deps.maxConcurrentPipelinesLive
        ? { maxConcurrentLive: deps.maxConcurrentPipelinesLive }
        : {}),
      log: (m) => jlogInfo(m),
    });
  }

  /** 调度并发上限(只读,便于测试/诊断)。 */
  get maxConcurrentPipelines(): number {
    return this.dispatcher.maxConcurrent;
  }

  /**
   * 磁盘看门狗:并发查各节点数据根剩余空间,低于 diskMinGB 时由 **master** 发告警
   * (`notify({kind:"error",stage:"磁盘"})`)。每节点只在「进入低水位」时报一次,回升复位。
   * 任何失败(transport 无此能力 / ssh 不通)静默跳过 —— 看门狗绝不反噬主流程。
   */
  private async checkDiskSpace(transports: Map<string, Transport>): Promise<void> {
    if (this.diskMinGB <= 0) return;
    await Promise.all([...transports.values()].map(async (t) => {
      if (!t.diskFreeGB) return;
      let freeGB: number;
      try {
        freeGB = await t.diskFreeGB();
      } catch {
        return; // 查不到(不支持/网络问题)→ 跳过,不误报
      }
      if (!Number.isFinite(freeGB)) return;
      if (freeGB < this.diskMinGB) {
        if (!this.diskAlerted.has(t.id)) {
          this.diskAlerted.add(t.id);
          this.notify?.({
            kind: "error",
            stage: "磁盘",
            message: `节点 ${t.id} 剩余 ${freeGB.toFixed(1)}GB,低于阈值 ${this.diskMinGB}GB —— 继续录制可能写满导致损坏,pull/清理后恢复`,
          });
        }
      } else {
        this.diskAlerted.delete(t.id);
      }
    }));
  }

  /** Log one line per worker when its orphan-segment summary changes (log-only; no behavior change). */
  private logUnclaimedSummary(invs: InventoryResult[]): void {
    for (const inv of invs) {
      if (inv.status === "unreachable") continue;
      const segs = inv.unclaimedSegments;
      const sessions = segs ? [...new Set(segs.map((s) => s.sessionBase))].sort() : [];
      const truncated = inv.unclaimedTruncated ?? 0;
      const sig = segs === undefined ? "unknown" : `${segs.length}|${truncated}|${sessions.join(",")}`;
      const prev = this.unclaimedLogSig.get(inv.workerId);
      if (sig === prev) continue;
      this.unclaimedLogSig.set(inv.workerId, sig);
      if (prev === undefined && segs?.length === 0 && truncated === 0) continue;
      console.warn(segs === undefined
        ? `[reconciler] worker ${inv.workerId} orphan state unknown (worker does not report unclaimed segments)`
        : `[reconciler] worker ${inv.workerId} unclaimed segments: ${segs.length} in ${sessions.length} sessions (truncated ${truncated})`);
    }
  }

  /**
   * 把本轮清单里的会话写进统计库(plans/041)。**旁路**:任何异常只记一行,不影响对账。
   * unreachable 的节点整轮跳过 —— 它这一轮「不知道有没有新录像」,写进去等于把「不知道」当成事实。
   */
  private recordStats(invs: InventoryResult[]): void {
    const observe = this.observeInventory;
    if (!observe) return;
    for (const inv of invs) {
      if (inv.status === "unreachable" || inv.recordings.length === 0) continue;
      try {
        observe(inv.workerId, inv.recordings.map(toStatsInput));
      } catch (e) {
        console.warn(`[reconciler] worker ${inv.workerId} 统计采集失败(不影响对账): ${String((e as Error)?.message ?? e)}`);
      }
    }
  }

  /**
   * listInventory 包超时,返回三态:挂起超过 inventoryTimeoutMs 或 reject → unreachable
   * (该节点本轮「不知道有没有录像」,不是「没录像」);正常返回按有无录像分 ok / empty。
   */
  private async inventoryWithTimeout(t: Transport): Promise<InventoryResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<InventoryResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({ status: "unreachable", workerId: t.id, recordings: [], reason: `listInventory 超时 ${this.inventoryTimeoutMs}ms` });
      }, this.inventoryTimeoutMs);
    });
    try {
      return await Promise.race([
        (async (): Promise<InventoryResult> => {
          try {
            const inv = await t.listInventory();
            return {
              status: inv.recordings.length > 0 ? "ok" : "empty",
              workerId: t.id,
              recordings: inv.recordings,
              ...(inv.unclaimedSegments ? { unclaimedSegments: inv.unclaimedSegments, unclaimedTruncated: inv.unclaimedTruncated ?? 0 } : {}),
            };
          } catch (err) {
            return { status: "unreachable", workerId: t.id, recordings: [], reason: String((err as Error)?.message ?? err).slice(0, 200) };
          }
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 本场「规则选中」的节点里当前失联的那些(未被规则选中的节点失联不影响本场)。
   * 选中集 = cfg.workers(显式非空)或全部 transport,再按 requires 能力门控过滤 —— 与成员过滤同口径。
   */
  private blockingUnreachable(
    cfg: PipelineCfg,
    transports: Map<string, Transport>,
    unreachable: Map<string, string>,
  ): string[] {
    if (unreachable.size === 0) return [];
    let ids = cfg.workers?.length ? cfg.workers : [...transports.keys()];
    ids = ids.filter((id) => unreachable.has(id));
    // 选中 ∧ 能力满足:与 master 下发同一判定(core isWorkerAssigned;cfg 无 enabled → 视为启用)。
    return ids.filter((id) => isWorkerAssigned(cfg, id, this.workerCapabilities?.(id)));
  }

  /** 每轮对账更新一次失联轮数;连续达阈值发一条通知(只通知,不转人工、不删任何东西)。 */
  private trackUnreachable(transports: Map<string, Transport>, unreachable: Map<string, string>): void {
    for (const id of [...this.unreachableStreak.keys()]) {
      if (!transports.has(id) || !unreachable.has(id)) {
        this.unreachableStreak.delete(id);
        this.unreachableAlerted.delete(id);
      }
    }
    for (const [id, reason] of unreachable) {
      const n = (this.unreachableStreak.get(id) ?? 0) + 1;
      this.unreachableStreak.set(id, n);
      if (this.unreachableAlertRounds > 0 && n >= this.unreachableAlertRounds && !this.unreachableAlerted.has(id)) {
        this.unreachableAlerted.add(id);
        this.notify?.({
          kind: "error",
          stage: "同步",
          message: `节点 ${id} 清单已连续 ${n} 轮失联(${reason}),涉及该节点的场暂停选优/收口,恢复后自动继续`,
        });
      }
    }
  }

  private enrollDailyBroadcasts(
    broadcasts: Broadcast[], cfgByKey: Map<string, PipelineCfg>,
    transports: Map<string, Transport>, unreachable: Map<string, string>,
  ): Set<string> {
    const created = new Set<string>();
    for (const broadcast of [...broadcasts].sort((first, second) => first.startMs - second.startMs || first.streamKey.localeCompare(second.streamKey))) {
      const cfg = cfgByKey.get(broadcast.streamKey) ?? this.pipelineDeps.cfg;
      if (broadcast.members.length === 0 || !cfg?.singleDayDraft || cfg.uploadMode !== "upload") continue;
      if (this.blockingUnreachable(cfg, transports, unreachable).length > 0) continue;
      const existingJob = this.ledger.get(broadcast.streamKey);
      const recoverableHold = existingJob?.state === "needs_manual"
        && isDailyDraftRecoveryHold(existingJob.error);
      if (cfg.singleDayDraftSince == null || !Number.isSafeInteger(cfg.singleDayDraftSince)
        || cfg.singleDayDraftSince < 0 || (!recoverableHold && broadcast.startMs < cfg.singleDayDraftSince)) continue;
      if (broadcast.members.some((member) => member.rec.rolling?.bv || member.rec.rolling?.active)) continue;
      if (existingJob && !this.ledger.dailyDrafts.get(broadcast.streamKey) && !recoverableHold) continue;
      const startMs = broadcast.startMs;
      const endMs = Math.max(...broadcast.members.map((member) => member.rec.endMs));
      const input = {
        streamKey: broadcast.streamKey, platform: broadcast.platform, roomSlug: broadcast.roomSlug,
        startMs: Math.floor(startMs), endMs: Math.ceil(endMs),
        timeZone: cfg.timeZone ?? this.timeZone?.() ?? processTimeZone(),
      };
      try {
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
          throw new Error("daily draft registration has invalid session times");
        }
        // A recovery hold with an identical input to the last failed registration cannot succeed: skip the
        // write lock instead of replaying a deterministic validation failure every reconcile tick.
        const lastFailed = this.failedDailyRegistration.get(input.streamKey);
        if (recoverableHold && lastFailed && lastFailed.startMs === input.startMs
          && lastFailed.endMs === input.endMs && lastFailed.timeZone === input.timeZone
          && lastFailed.error === (this.ledger.get(input.streamKey)?.error ?? null)) {
          continue;
        }
        const result = this.ledger.enrollDailyDraft(input);
        this.failedDailyRegistration.delete(input.streamKey);
        if (result.isNew) created.add(broadcast.streamKey);
        const member = this.ledger.dailyDrafts.get(broadcast.streamKey);
        if (member?.state === "needs_manual") this.ledger.setState(broadcast.streamKey, "needs_manual", { error: member.error ?? undefined });
      } catch (error) {
        const holdError = DAILY_DRAFT_ENROLLMENT_HOLD + String(error).slice(0, 300);
        // Only cache deterministic registration failures; transient storage errors still retry next tick.
        if (String(error).includes("daily draft")) {
          this.failedDailyRegistration.set(input.streamKey, {
            startMs: input.startMs, endMs: input.endMs, timeZone: input.timeZone, error: holdError,
          });
        }
        this.ledger.upsertPending(broadcast.streamKey, broadcast.startMs);
        this.ledger.setState(broadcast.streamKey, "needs_manual", { error: holdError });
      }
    }
    return created;
  }

  private independentDailySiblings(broadcast: Broadcast): string[] {
    const member = this.ledger.dailyDrafts.get(broadcast.streamKey);
    if (!member) return [];
    const endMs = Math.max(...broadcast.members.map((item) => item.rec.endMs));
    return this.ledger.listKeys().flatMap(({ streamKey }) => {
      if (streamKey === broadcast.streamKey) return [];
      const sibling = this.ledger.dailyDrafts.get(streamKey);
      if (!sibling || sibling.dayKey !== member.dayKey) return [];
      const gap = Math.max(broadcast.startMs - sibling.endMs, sibling.startMs - endMs);
      if (gap < 0) return [];
      return gap > SAME_BROADCAST_GAP_MS ? [streamKey] : [];
    });
  }

  /**
   * Emit an expected-skip log once per (key, signature). Re-emits when the signature changes, when the
   * condition cleared in between (`clearSkipLog`), or after SKIP_LOG_REPEAT_MS. Logging only; never gates behavior.
   */
  private logSkipOnce(key: string, sig: string, emit: () => void): void {
    const now = Date.now();
    const prev = this.skipLogState.get(key);
    if (prev && prev.sig === sig && now - prev.at < Reconciler.SKIP_LOG_REPEAT_MS) return;
    this.skipLogState.set(key, { sig, at: now });
    emit();
  }

  private clearSkipLog(key: string): void {
    this.skipLogState.delete(key);
  }

  private isStreamBusy(key: string): boolean {
    return this.dispatcher.isScheduled(key) || isJobLive(key) || (this.pipelineDeps.pool?.hasStreamLock(key) ?? false);
  }

  /**
   * 轮询各成员 isDone(roomSlug) 直到全部收播或 maxWaitMs 超时。无 isDone 的 transport 视为已收播。
   * isDone 抛错按"未收播"算(但不中止循环)。
   * **返回仍未收播的成员 key 集合(`workerId:roomSlug`)** —— 调用方据此跳过仍在录制的场,
   * 避免边录边合并残片(Bug B:之前超时即"继续对账"处理残片 → job 标终态 → 真收播被跳过)。
   */
  private async settleAll(broadcasts: ReturnType<typeof clusterBroadcasts>): Promise<Set<string>> {
    const { maxWaitMs, pollMs } = this.settle;
    const deadline = Date.now() + maxWaitMs;

    // Collect unique (workerId, roomSlug) pairs across all broadcasts
    const pending = new Set<string>();
    const memberMap = new Map<string, { workerId: string; roomSlug: string }>();
    for (const b of broadcasts) {
      for (const m of b.members) {
        const key = `${m.workerId}:${m.rec.roomSlug}`;
        pending.add(key);
        memberMap.set(key, { workerId: m.workerId, roomSlug: m.rec.roomSlug });
      }
    }

    while (pending.size > 0 && Date.now() < deadline) {
      // Check all pending members this round
      const toRemove: string[] = [];
      for (const key of pending) {
        const { workerId, roomSlug } = memberMap.get(key)!;
        const transport = this.transports.get(workerId);
        if (typeof transport?.isDone !== "function") {
          // Transport doesn't support isDone → treat as done
          toRemove.push(key);
          continue;
        }
        try {
          const done = await transport.isDone(roomSlug);
          if (done) toRemove.push(key);
        } catch {
          // Error counts as "not done" this round; loop continues
        }
      }
      for (const key of toRemove) pending.delete(key);

      if (pending.size === 0) break;
      if (Date.now() < deadline) await this.sleep(pollMs);
    }

    // Expected state (still recording), not a fault: log once per (room-session, node set).
    for (const b of broadcasts) {
      const nodes = b.members
        .filter((m) => pending.has(`${m.workerId}:${m.rec.roomSlug}`))
        .map((m) => `${m.workerId}/${m.rec.roomSlug}`);
      const key = `settle:${b.streamKey}`;
      if (nodes.length === 0) { this.clearSkipLog(key); continue; }
      const sorted = [...new Set(nodes)].sort();
      this.logSkipOnce(key, sorted.join(","), () => console.warn(
        `[reconciler] ${b.streamKey} 仍在录制，跳过本轮，待录完后续轮再处理: ${sorted.join(", ")}`,
      ));
    }
    return pending;
  }

  /**
   * 第二份清单里新出现的成员(第一份快照后才开录/才被扫到)没进过 settleAll 的等待集。
   * 逐个现查一次 isDone;未收播 → 并入 stillRecording,调用方跳过该场。
   * 无 isDone 的 transport 视为已收播(与 settleAll 一致);isDone 抛错按未收播算。
   */
  private async settleLateMembers(
    first: ReturnType<typeof clusterBroadcasts>,
    current: ReturnType<typeof clusterBroadcasts>,
    stillRecording: Set<string>,
  ): Promise<void> {
    const firstKeys = new Set<string>();
    for (const b of first) {
      for (const m of b.members) firstKeys.add(`${m.workerId}:${m.rec.roomSlug}`);
    }
    for (const b of current) {
      for (const m of b.members) {
        const key = `${m.workerId}:${m.rec.roomSlug}`;
        if (firstKeys.has(key) || stillRecording.has(key)) continue;
        const transport = this.transports.get(m.workerId);
        if (typeof transport?.isDone !== "function") continue;
        try {
          if (!(await transport.isDone(m.rec.roomSlug))) {
            console.warn(
              `[reconciler] 清单刷新后新出现的成员 ${m.workerId}/${m.rec.roomSlug} 仍在录,本轮跳过其所在场`,
            );
            stillRecording.add(key);
          }
        } catch {
          console.warn(`[reconciler] 成员 ${m.workerId}/${m.rec.roomSlug} isDone 查询失败,按未收播处理,本轮跳过其所在场`);
          stillRecording.add(key);
        }
      }
    }
  }

  /**
   * 收一份权威清单并聚类:
   * 1. Concurrently fetch all inventories; 超时/报错的节点标 unreachable(不当空清单,
   *    不锁死整轮、不中止其余节点),由调用方决定涉及它的场如何处理。
   * 2. Cluster recordings across nodes into broadcasts —— 按每条录像的 platform 聚类(多平台)。
   *    this.platform 仅作旧录像(meta 无 platform)的兜底默认。
   * 2.5 按每场规则解析 cfg + **worker 硬过滤**(单一插入点:聚类后、settle 前)。
   *   - resolveCfg 返回 null(房间没开 hub)→ 清空 members → settle 不等它、循环跳过。
   *   - cfg.workers 显式非空 → 只留 workerId∈workers 的成员;缺省/空 = 全部(向后兼容)。
   */
  /**
   * Resolve a configured reconnect window to the effective one (never below SAME_BROADCAST_GAP_MS unless
   * disabled with <= 0). A raised value is logged once per distinct configured value, never silently.
   */
  private resolveWindowMs(configured: number | undefined): number {
    const { ms, clamped } = effectiveReconnectWindowMs(configured);
    if (clamped && !this.warnedWindowValues.has(configured!)) {
      this.warnedWindowValues.add(configured!);
      console.warn(`[reconciler] reconnectWindowMs=${configured} 低于同场口径 ${SAME_BROADCAST_GAP_MS}ms,已按 ${ms}ms 生效(请把配置改为 >= 1800000)`);
    }
    return ms;
  }

  private async collect(
    transports: Map<string, Transport>,
    knownKeys: Iterable<{ streamKey: string; startMs?: number | null; updatedAt?: number }> = [],
  ): Promise<{
    broadcasts: ReturnType<typeof clusterBroadcasts>;
    cfgByKey: Map<string, PipelineCfg>;
    /** 本轮清单失联的节点 id → 原因(超时/报错)。 */
    unreachable: Map<string, string>;
  }> {
    const invs = await Promise.all(
      [...transports.values()].map((t) => this.inventoryWithTimeout(t)),
    );
    const unreachable = new Map<string, string>();
    for (const i of invs) {
      if (i.status !== "unreachable") continue;
      unreachable.set(i.workerId, i.reason);
      console.warn(`[reconciler] worker ${i.workerId} 清单失联(${i.reason}),不当作「无录像」;涉及它的场本轮不选优`);
    }
    this.logUnclaimedSummary(invs);
    this.recordStats(invs);

    const broadcasts = clusterBroadcasts(
      invs.map((i) => ({ workerId: i.workerId, recordings: i.recordings })),
      // Clustering always uses the same-broadcast constant (like rolling upload and live-pump do);
      // reconnectWindowMs only controls how long to wait before processing a finished broadcast.
      SAME_BROADCAST_GAP_MS,
      this.platform,
      knownKeys,
      this.timeZone?.(),
    );

    const cfgByKey = new Map<string, PipelineCfg>();
    for (const b of broadcasts) {
      let cfg = this.pipelineDeps.cfg;
      if (this.resolveCfg) {
        const resolved = this.resolveCfg(b.platform, b.roomSlug); // 按本场 platform 取配置(多平台)
        if (!resolved) { b.members = []; continue; }              // 房间未开 hub → 本场不处理
        cfg = resolved;
      }
      if (cfg.workers?.length) {
        const before = b.members.length;
        const recordedBy = b.members.map((m) => m.workerId);
        b.members = b.members.filter((m) => isWorkerTargeted(cfg, m.workerId));
        // 显式勾选却过滤到一个不剩:本场录制节点不在规则勾选内(勾选或节点 id 可能已变)。
        // 不静默 —— 否则表现为「录了却永远不合并/上传」。每个 streamKey 只报一次。
        if (before > 0 && b.members.length === 0 && !this.warnedGhostWorkers.has(b.streamKey)) {
          this.warnedGhostWorkers.add(b.streamKey);
          console.warn(
            `[reconciler] ${b.streamKey} 的规则 workers=[${cfg.workers.join(", ")}] 与本场实际录制节点 ` +
              `[${recordedBy.join(", ")}] 不相交(规则勾选或节点 id 可能已变),本场不会进入后处理 —— 请检查该房间的 hub 规则。`,
          );
        }
      }
      // 能力门控:房间要求的能力(requires)未满足的 worker 不参与本场。
      // 与 workers 勾选取交集 —— 只做过滤,不做去重,不改变「多节点冗余录制」语义。
      if (cfg.requires?.length) {
        const before = b.members.length;
        const { eligible, rejected } = gateWorkers(
          b.members.map((m) => m.workerId),
          (id) => this.workerCapabilities?.(id),
          cfg.requires,
        );
        const keep = new Set(eligible);
        b.members = b.members.filter((m) => keep.has(m.workerId));
        // 有人被能力门控排除、且过滤后一个不剩 → 不静默(否则表现为「录了却永远不合并/上传」)。
        if (before > 0 && b.members.length === 0 && !this.warnedCapabilityWorkers.has(b.streamKey)) {
          this.warnedCapabilityWorkers.add(b.streamKey);
          console.warn(
            `[reconciler] ${b.streamKey} 需要能力 [${cfg.requires.join(", ")}],` +
              `${explainRejections(rejected, (id) => id)} —— 本场不会进入后处理,请检查 hub 规则/worker 能力配置。`,
          );
        }
      }
      cfgByKey.set(b.streamKey, cfg);   // 过滤后仍有/无成员都缓存;空成员在循环里跳过
    }
    return { broadcasts, cfgByKey, unreachable };
  }


/**
 * A `done` key that never went through selection (no candidate rows) but whose scanned members carry no manuscript
 * of that job: something else marked the key done (e.g. a zero-disk run on the same room and day, issue #324), and
 * these recordings would otherwise be skipped forever without a trace. Alert once per key; the state stays done
 * (done has no exits) and nothing is uploaded automatically.
 */
private alertUnclaimedOnDone(b: Broadcast, job: { bv?: string | null }): void {
  if (this.doneUnclaimedAlerted.has(b.streamKey)) return;
  if (this.ledger.getCandidates(b.streamKey).length > 0) return;
  // Only rolling sessions carry their own manuscript id, so only they can prove "not this job's". A plain
  // recording next to a rolling one is normal dual recording (the rolling short-circuit closed the broadcast).
  const unclaimed = b.members.filter((m) => m.rec.tsFiles.length > 0 && m.rec.rolling != null && (m.rec.rolling.bv ?? null) !== (job.bv ?? null));
  if (unclaimed.length === 0) return;
  this.doneUnclaimedAlerted.add(b.streamKey);
  const sessions = unclaimed.map((m) => `${m.workerId}:${m.rec.sessionBase}`).join(", ");
  const message = `${b.streamKey} 已是 done(稿件 ${job.bv ?? "无"}),但节点上还有不属于该稿件的录像 [${sessions}],不会被自动处理,请人工核对是否需要补传`;
  console.warn(`[reconciler] ${message}`);
  this.notify?.({ kind: "error", stage: "同步", message });
}

/**
 * T12:该 job 是否**到点该补跑收尾**(清理失败 / 核验软状态)。
 *
 * 节流:同一场两次补跑之间至少 `cleanupBackfillThrottleMs`(默认 15 分钟)——
 * 清理失败往往是「磁盘满 / 节点 ssh 不通 / 权限」这类**持续性**故障,每 30 分钟对账轮
 * 反复重试只会刷屏且无收益。
 *
 * @returns 可补跑的节点名(供日志);null = 无需补跑。
 */
private cleanupBackfillDue(streamKey: string, segmentMode = false): string | null {
  // 分段模式(mergeSegments=false)清理失败只告警、不补跑:补跑会重跑整条管线并把整场源拉回 master(见下「已撤回」注释)。
  if (segmentMode) return null;
  const nodes = this.ledger.getNodeStates(streamKey);
  const now = Date.now();
  const due: string[] = [];
  for (const n of nodes) {
    // clean_verify=pending 是旧版遗留的软状态(issue #92 起不再产生 pending):
    // 不再据它补跑。补跑走整条 pipeline(分段模式会把源拉回 master,见下面「已撤回」注释),
    // 为一个只剩观察意义的软状态付这个代价不值得;存量 pending 场次的源需人工清理。
    const matches = CLEANUP_BACKFILL_NODES.has(n.node) && n.state === "failed";
    if (!matches) continue;
    // 合并模式补跑上限(issue #429):attempts = 已发起的补跑次数(派发时 +1,清理成功复位为 0)。耗尽后只剩已发出的那次告警。
    if (n.attempts >= CLEANUP_BACKFILL_MAX) continue;
    // `Math.max(0, ...)`:台账的 now() 是**进程内单调递增**(同毫秒多次调用会 +1 递推),
    // 而这里用 Date.now() 读墙钟 → 同一 tick 内 `Date.now() - updatedAt` 可能是**负数**
    // (updatedAt 是未来 1ms 的递推值)。不夹到 0 的话,throttleMs=0 也会被当成「刚失败」而跳过。
    const age = Math.max(0, now - n.updatedAt);
    if (age < this.cleanupBackfillThrottleMs) continue;
    due.push(n.node);
  }
  // ⚠️ **已撤回**「done + clean_source 缺失 → 补跑」这条(2026-10-11 实测发现它有害)。
  //
  // 原本想用它回收「上传成功却没删源」的积压(实测 ~28G,撑爆过磁盘)。但实测发现:
  // 补跑走的是 **整条 runPipeline**,不是「只删源」。对 `mergeSegments=false` 的房间会走
  // `runSegmentPipeline`,那条路径在 `existing?.bv` 时仍**先 select + pull 源回 stage**
  // (实测正把 14G 从节点拉回 master)→ ①磁盘不降反升 ②存在**重复 append / 重复投稿**风险。
  // 「为了省空间反而更费空间、还可能重传」—— 必须撤回,不能留着。
  //
  // 正确做法(留 T33 后续):删源**不该借道 pipeline**,应有一个**只删源、不做 select/pull/
  // append/上传**的独立收尾入口(或 pipeline 支持「只跑 cleanup」的收尾模式)。
  // 在那之前,积压源录像**保持现状**(安全第一:源不能因为清理动作本身被重复上传)。
  return due.length > 0 ? due.join(",") : null;
}

  /** Broadcasts currently waiting on an unreachable selected worker (read-only snapshot for the queue API). */
  blockedBroadcasts(): HubBlockedBroadcastDTO[] {
    return [...this.blocked.values()].map((b) => ({ ...b, workers: [...b.workers] }));
  }

  /** Due-only scan has its own hub timer, but shares this instance's dispatcher and stream locks. */
  async pollUploadRetries(): Promise<void> {
    const due = this.ledger.dueForRetry(Date.now(), -1);
    const ready = new Set<string>();
    for (const job of due) {
      const key = job.streamKey;
      if (this.isStreamBusy(key)) {
        this.deferUploadRetry(key, undefined, false);
        continue;
      }
      if (job.state === "retrying") {
        this.deferUploadRetry(key);
        continue;
      }
      const identity = streamIdentity(key);
      const cfg = identity && this.resolveCfg
        ? this.resolveCfg(identity.platform, identity.roomSlug)
        : this.resolveCfg ? null : this.pipelineDeps.cfg;
      if (!cfg || cfg.uploadMode !== "upload") {
        this.stopUploadRetry(key, !cfg ? "room rule is missing or disabled" : "room is no longer in master upload mode");
        continue;
      }
      ready.add(key);
    }
    if (ready.size > 0) await this.reconcileAll(ready);
  }

  private deferUploadRetry(
    key: string,
    reason = "retry prerequisite remains unavailable",
    countTowardLimit = true,
  ): void {
    const job = this.ledger.get(key);
    if (!job || (job.failureClass !== "safe-retry" && job.failureClass !== "resume-append")) return;
    const now = Date.now();
    const deferredAt = countTowardLimit ? (job.retryDeferredAt ?? now) : null;
    if (countTowardLimit && now - deferredAt! >= RETRY_SKIP_MAX_MS) {
      this.stopUploadRetry(key, reason + " for " + Math.round(RETRY_SKIP_MAX_MS / 60_000) + " minutes");
      return;
    }
    // Time only persistent non-active refusals. Queue waits and active work clear the timer, so a long upload
    // cannot be mistaken for a stalled prerequisite after a restart.
    this.ledger.setFailurePlan(key, {
      failureClass: job.failureClass,
      nextAttemptAt: now + RETRY_SKIP_DELAY_MS,
      retryDeferredAt: deferredAt,
      touchUpdatedAt: false,
    });
  }

  private async isBroadcastStillRecording(b: Broadcast, transports: Map<string, Transport>): Promise<boolean> {
    for (const member of b.members) {
      const transport = transports.get(member.workerId);
      if (typeof transport?.isDone !== "function") continue;
      try {
        if (!(await transport.isDone(member.rec.roomSlug))) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  private stopUploadRetry(key: string, reason: string): void {
    const job = this.ledger.get(key);
    if (!job || (job.state !== "pending" && job.state !== "failed" && job.state !== "retrying")) return;
    this.ledger.setState(key, "needs_manual", { error: (job.error || "upload retry") + "; " + reason });
    this.notify?.({ kind: "error", stage: "同步", message: key + " 自动重试已停止并转人工: " + reason });
  }

  private planUploadRetry(key: string, error?: unknown, allowAutomaticRetry = true): boolean {
    const job = this.ledger.get(key);
    if (job?.state !== "failed") return false;
    const identity = streamIdentity(key);
    const cfg = identity && this.resolveCfg
      ? this.resolveCfg(identity.platform, identity.roomSlug)
      : this.resolveCfg ? null : this.pipelineDeps.cfg;
    if (!cfg || cfg.uploadMode !== "upload") return false;
    const uploadFailed = this.ledger.getFailedNodes(key).some((n) => MASTER_UPLOAD_STEPS.has(n.node));
    if (!uploadFailed && !hasMasterUploadFailure(this.ledger, key)) return false;
    const plan = masterUploadFailurePlan(this.ledger, key, error);
    const exhaustedRateLimit = plan?.class === "safe-retry"
      && plan.retryAttempt != null && plan.retryAttempt >= this.maxRetries;
    if (!plan?.retryable || (plan.countsAsFailure && job.fails >= this.maxRetries) || exhaustedRateLimit) {
      const reason = exhaustedRateLimit
        ? "单文件限流失败已达到自动重试上限 " + this.maxRetries + " 次"
        : plan?.reason ?? "缺少上传提交证据,禁止自动重传";
      this.ledger.setState(key, "needs_manual", { error: `${job.error || "上传失败"}; ${reason}` });
      this.notify?.({ kind: "error", stage: "同步", message: `${key} ${reason},已转人工` });
      return true;
    }
    if (!allowAutomaticRetry) {
      const reason = "单节点手动选源的任务不能安全地自动重新选源,请人工重跑";
      this.ledger.setState(key, "needs_manual", { error: `${job.error || "上传失败"}; ${reason}` });
      this.notify?.({ kind: "error", stage: "同步", message: `${key} ${reason}` });
      return true;
    }
    const retryAttempt = plan.retryAttempt ?? Math.max(1, job.fails);
    const delay = Math.min(MAX_BACKOFF_MS, Math.round(retryBackoffMs(retryAttempt) * (0.8 + Math.random() * 0.4)));
    const cooldown = this.pipelineDeps.pool?.snapshot().upload.cooldownUntil ?? 0;
    this.ledger.setFailurePlan(key, {
      failureClass: plan.class, nextAttemptAt: Math.max(Date.now() + delay, cooldown),
    });
    if (retryAttempt === 1) {
      this.notify?.({ kind: "error", stage: "同步", message: `${key} 上传失败已自动回队列:${plan.reason}` });
    }
    return true;
  }

  private consumeUploadRetryPlan(key: string): void {
    const job = this.ledger.get(key);
    if (!job || (job.failureClass !== "safe-retry" && job.failureClass !== "resume-append")) return;
    this.ledger.clearFailurePlan(key);
  }

  async reconcileAll(onlyDue?: ReadonlySet<string>): Promise<void> {
    // 实时重载:重建 transports(反映 hub.config.json 最新 workers);同步给 pipeline 用的那份。
    if (this.loadTransports) this.transports = this.loadTransports();
    const transports = this.transports;
    // 磁盘看门狗:每轮对账顺带查各节点剩余空间 → 低了由 **master 自己**告警。
    // 不依赖 worker 侧 DISCORD_WEBHOOK(worker 常不配,告警发不出去 → 爆盘无人知)。
    // 与主流程并行、不阻塞:查不到(transport 不支持/ssh 失败)就跳过该节点。
    if (!onlyDue) void this.checkDiskSpace(transports);
    // 收尾后留存转格式的回执轮询(T9b):与主流程并行,本方法返回前 await(永不抛;不可达的节点只跳过本轮)。
    const followupPoll = onlyDue ? Promise.resolve() : pollFollowups({
      ledger: this.ledger, transports, stageProc: this.pipelineDeps.finalizeFormat?.stageProc,
      notify: this.notify, log: (m) => console.info(m),
    }).catch(() => undefined);
    // 崩溃恢复:retrying job / running 节点超过 staleMs → 标 failed(「进程重启中断」),下一段逻辑决定重跑/人工。
    // 本进程正在跑的场(长 merge/burn/上传超过 staleMs 属正常)不误杀;重启后无活动才清理。
    // A restarted master has no stream lock; the pool lock is the only proof that a run is still active.
    this.ledger.sweepStale(this.staleMs, (streamKey) =>
      (this.pipelineDeps.pool?.hasStreamLock(streamKey) ?? false));

    // 第一份清单只用来确定「要等哪些场收播」;settle 期间节点可能还在写新分段,
    // 旧快照会漏尾巴 → settle 后必须再收一份权威清单,选优/合并只用新快照。
    const first = onlyDue ? { broadcasts: [] } : await this.collect(transports);

    // Retry ticks check activity once instead of occupying the timer while waiting for recording to end.
    const stillRecording = onlyDue ? new Set<string>() : await this.settleAll(first.broadcasts);

    // 已知 job key 传给聚类:同一天已有 base key 的 job(哪怕已 done)→ 本簇强制 _HHMM,
    // 否则第二场直播会复用 base key 被幂等跳过。
    const collected = await this.collect(transports, this.ledger.listKeys());
    const { cfgByKey, unreachable } = collected;
    const broadcasts = onlyDue ? [...onlyDue].flatMap((key) => {
      const exact = collected.broadcasts.find((b) => b.streamKey === key);
      const base = exact ? null : retryBroadcastKey(key);
      const source = exact ?? collected.broadcasts.find((b) => b.streamKey === base);
      if (!source) return [];
      if (source.streamKey === key) return [source];
      const cfg = cfgByKey.get(source.streamKey);
      if (cfg) cfgByKey.set(key, cfg);
      return [{ ...source, streamKey: key }];
    }) : collected.broadcasts;
    for (const { streamKey: key } of this.ledger.listKeys()) {
      if (onlyDue && !onlyDue.has(key)) continue;
      const job = this.ledger.get(key);
      if (!readRollingProjection(job?.uploadJournal) || broadcasts.some(b => b.streamKey === key)) continue;
      const identity = streamIdentity(key);
      if (identity) broadcasts.push({ streamKey: key, ...identity, startMs: job!.startMs ?? 0, members: [] });
    }
    if (onlyDue) {
      const present = new Set(broadcasts.map((b) => b.streamKey));
      for (const key of onlyDue) {
        const job = this.ledger.get(key);
        if (!job || !RETRYABLE.has(job.state) || present.has(key)) continue;
        if (unreachable.size > 0) this.deferUploadRetry(key);
        else this.stopUploadRetry(key, "source recordings are no longer available for this retry");
      }
    }
    if (!onlyDue) this.trackUnreachable(transports, unreachable);

    // 3.5 第一份快照之后才出现的成员没经过 settle 等待(典型:首快照为空 → settle 秒回 →
    // 第二份快照才发现刚开播的分段)。现查 isDone,未收播则本轮跳过,防边录边合并残片。
    await this.settleLateMembers(onlyDue ? [] : first.broadcasts, broadcasts, stillRecording);

    const createdDaily = onlyDue ? new Set<string>() : this.enrollDailyBroadcasts(broadcasts, cfgByKey, transports, unreachable);

    // 4. For each broadcast: 建 job 行(快)→ 派发给有界并发调度器(慢 IO 在那边)。
    //
    // T7 两阶段:旧实现是在这个循环里 `await this._runPipeline(b, …)`,于是**房间 N+1 的
    // job 行要等房间 N 的 merge/burn/upload 全跑完才创建**(队列/UI 假死),后一场的
    // pull(网络 IO)也没机会与前一场的 CPU 编码重叠。现在 ①同步建全部 job 行;
    // ②执行交给 JobDispatcher 有界并发。
    //
    // `await dispatcher.drain()` **保留在本方法内**:startHub 的 running 守卫只覆盖
    // reconcileAll 返回前的 promise;提前返回会让 recordEnd 触发的下一轮重复派发
    // 「state 还是 pending」的房间(withStreamLock 只串行不 dedup → 同一场跑两次 = 重复投稿 P1)。
    // 赢的是**跨房间并发派发**,不是「提前返回」。
    //
    // 诚实边界:ResourcePool 的 maxCpuParallel 缺省仍是 1 → merge/burn **依旧串行**;
    // 上传链全局串行是设计如此(防 601)。T7 真正交付的是「后一场的 job 行立即可见」
    // + 后一场的 pull/net/upload 可与前一场的 CPU 工作重叠。
    const dispatched: Promise<void>[] = [];
    const blockedNow = new Map<string, HubBlockedBroadcastDTO>();
    for (const b of broadcasts) {
      try {
        const rolling = readRollingProjection(this.ledger.get(b.streamKey)?.uploadJournal)
          || b.members.some(member => member.rec.rolling !== undefined);
        if (rolling) {
          // Terminal rows never re-enter the rolling reconciler: a done projection is already
          // committed, and a manual hold must be released by a human (runNow), not by a scan.
          const job = this.ledger.get(b.streamKey);
          if (job?.state === "done") {
            // Keep the unclaimed-recording alert: another session may not belong to this done manuscript.
            this.alertUnclaimedOnDone(b, job);
            continue;
          }
          if (job?.state === "needs_manual") continue;
          // A live recorder still owns its sidecar/queue. Judging now would treat its in-flight
          // intent as interrupted; wait until the owner pid/heartbeat goes stale.
          const ownerBusy = b.members.filter((m) => m.rec.rolling?.active === true);
          if (ownerBusy.length > 0) {
            if (onlyDue) this.deferUploadRetry(b.streamKey, "rolling upload still owns the broadcast", false);
            const nodes = [...new Set(ownerBusy.map((m) => m.workerId))].sort().join(",");
            this.logSkipOnce(`rolling:${b.streamKey}`, nodes, () => console.info(
              `[reconciler] ${b.streamKey} 边录边传进程仍在处理会话(${nodes}),本轮跳过`,
            ));
            continue;
          }
          this.clearSkipLog(`rolling:${b.streamKey}`);
          this.ledger.upsertPending(b.streamKey, b.startMs);
          const cfg = cfgByKey.get(b.streamKey) ?? this.pipelineDeps.cfg;
          const settled = this.dispatcher.tryDispatch(b.streamKey, async () => {
            await this._runPipeline(b, { ...this.pipelineDeps, transports, cfg });
          });
          if (settled) dispatched.push(settled);
          continue;
        }
        // 过滤后无成员 → 房间没开 hub / 选中 worker 没人录到 → 跳过(不建 job)。
        if (b.members.length === 0) {
          if (onlyDue) this.stopUploadRetry(b.streamKey, "no eligible source recordings are available");
          continue;
        }
        // 仍有成员在录制 → 本轮跳过(不建 job、不合并残片),待其录完的后续轮再处理。
        if (b.members.some((m) => stillRecording.has(`${m.workerId}:${m.rec.roomSlug}`))) {
          if (onlyDue) this.deferUploadRetry(b.streamKey, "broadcast is still recording", false);
          this.clearSkipLog(`window:${b.streamKey}`);
          this.clearSkipLog(`rolling:${b.streamKey}`);
          continue;
        }
        // Issue #309: recording ended but the node's rolling uploader still owns a session of this broadcast
        // (waiting for the upload slot or uploading the tail). Judging now would read its write-ahead intent or
        // unsent tail as "interrupted" and park the broadcast in needs_manual; wait for the owner instead.
        const ownerBusy = b.members.filter((m) => m.rec.rolling?.active === true);
        if (ownerBusy.length > 0) {
          if (onlyDue) this.deferUploadRetry(b.streamKey, "rolling upload still owns the broadcast", false);
          const nodes = [...new Set(ownerBusy.map((m) => m.workerId))].sort().join(",");
          this.logSkipOnce(`rolling:${b.streamKey}`, nodes, () => console.info(
            `[reconciler] ${b.streamKey} 边录边传进程仍在处理会话(${nodes}),本轮跳过`,
          ));
          continue;
        }
        this.clearSkipLog(`rolling:${b.streamKey}`);

        const cfg = cfgByKey.get(b.streamKey) ?? this.pipelineDeps.cfg;
        // 断流重连窗口:最后一段结束还没超过 reconnectWindowMs,先不处理(可能马上重连并成同一场)。
        const latestEndMs = Math.max(...b.members.map((m) => m.rec.endMs));
        const windowMs = cfg.reconnectWindowMs != null ? this.resolveWindowMs(cfg.reconnectWindowMs) : this.reconnectWindowMs;
        if (windowMs > 0 && Date.now() - latestEndMs < windowMs) {
          if (onlyDue) this.deferUploadRetry(b.streamKey, "broadcast is within the reconnect window", false);
          const nodes = [...new Set(b.members.map((m) => m.workerId))].sort().join(",");
          this.logSkipOnce(`window:${b.streamKey}`, nodes, () => console.info(
            `[reconciler] ${b.streamKey} 结束 ${Math.round((Date.now() - latestEndMs) / 1000)}s 前,重连窗内等待(防第二场撞 key/防拆场)`,
          ));
          continue;
        }
        this.clearSkipLog(`window:${b.streamKey}`);

        const job = this.ledger.get(b.streamKey);
        if (onlyDue && job && RETRYABLE.has(job.state) && await this.isBroadcastStillRecording(b, transports)) {
          this.deferUploadRetry(b.streamKey, "broadcast is still recording", false);
          continue;
        }

        // T12 补跑:done 但「清理失败 / 核验待重试」的 job —— **在终态短路之前**判定,
        // 否则永远看不到这些 job(它们已经是终态,不会走下面的失败重试逻辑)。
        // 复用 pipeline 已有的幂等续跑(bv 已在库 → 只补 append + 收尾闸门),
        // 成员清单来自本轮 inventory —— 清理失败的源文件**仍在节点上**(没删成),故能被扫到。
        if (job?.state === "done") {
          // 分段模式按**该房间当前配置**判(cleanupBackfillDue 对其恒 false)。
          const due = this.cleanupBackfillDue(b.streamKey, cfg.steps?.mergeSegments === false);
          if (due) {
            if (cfg.uploadMode === "upload" || hasUploadFinalizationHistory(this.ledger, b.streamKey)) {
              blockUploadFinalization(this.ledger, b.streamKey, jlogInfo, undefined, this.notify);
              continue;
            }
            jlogInfo(`[reconciler] ${b.streamKey} 上传后收尾未完成(${due}) → 补跑`);
            // 也派发出去(收尾补跑同样是长 IO)—— 失败**不改终态**:上传已成功,
            // 不该把 job 打成 failed(会诱导重传 = 重复稿)。只记日志 + 下轮再来。
            const settled = this.dispatcher.tryDispatch(b.streamKey, async () => {
              try {
                await this._runPipeline(b, { ...this.pipelineDeps, transports, cfg });
              } catch (err) {
                if (isJobAbort(err)) { this.ledger.setState(b.streamKey, "needs_manual", { error: USER_STOP }); return; }
                console.error(`[reconciler] ${b.streamKey} 收尾补跑失败:`, err);
              }
            });
            // 补跑次数只在派发真正被接受时 +1(被活动去重挡掉不计);不依赖补跑里是否又记了失败:补跑抛错 / 提前返回也必须收敛。
            if (settled) {
              dispatched.push(settled);
              for (const node of due.split(",")) {
                const row = this.ledger.getNodeState(b.streamKey, node as StepName);
                if (row) this.ledger.syncNodeState(b.streamKey, node as StepName, row.state, { error: row.error, attempts: row.attempts + 1 });
              }
            }
          }
          this.alertUnclaimedOnDone(b, job);
          continue;
        }

        // Skip terminal states(needs_manual 属人工决策,reconciler 不自动推进)。
        if (job?.state === "needs_manual") continue;

        // The nodeUpload queue is gone. A row that still carries its plan/status is leftover evidence:
        // never re-enter it into the blocking pipeline (that could race an old node's pending rows).
        // Surface it once as manual work instead of leaving a non-terminal job silently stuck.
        if (job && (job.uploadPlan != null || job.uploadStatus != null)) {
          this.ledger.setState(b.streamKey, "needs_manual", {
            error: "节点上传队列已移除；旧订单证据需人工核对后处理",
          });
          this.notify?.({ kind: "error", stage: "同步", message: `${b.streamKey} 仍有已移除的节点上传队列证据，已转人工、未自动重跑。` });
          continue;
        }

        // Periodic reconcile and the retry timer share the same persisted due-time gate.
        const planned = job?.failureClass === "safe-retry" || job?.failureClass === "resume-append";
        if (job?.state === "failed" && !planned && this.planUploadRetry(b.streamKey)) continue;
        if (planned && (job.nextAttemptAt == null || job.nextAttemptAt > Date.now())) continue;
        if (job?.state === "failed" && !planned && (job.fails ?? 0) >= this.maxRetries) {
          this.ledger.setState(b.streamKey, "needs_manual", { error: job.error || "达重试上限" });
          this.notify?.({
            kind: "error",
            stage: "同步",
            message: `${b.streamKey} 上传重试 ${job.fails} 次仍失败,已转人工(needs_manual)。最后错误:${(job.error ?? "").slice(0, 200)}`,
          });
          continue;
        }

        // 三态:规则选中的节点里有失联的 → 本场不知道缺了谁的录像,选优可能选错 → 本轮跳过选优与收口,
        // 下一轮重试。放在 done/needs_manual 短路之后(已收口的场不受影响)、建 job 之前(不留半截状态)。
        const lost = this.blockingUnreachable(cfg, transports, unreachable);
        if (lost.length > 0) {
          if (onlyDue) {
            this.deferUploadRetry(b.streamKey);
            continue;
          }
          console.warn(
            `[reconciler] ${b.streamKey} 参与节点 ${lost.map((id) => `${id}(${unreachable.get(id)})`).join(", ")} 清单失联,` +
              `本轮跳过选优与收口,下轮重试`,
          );
          // Only a not-yet-started broadcast (no job / pending / failed) is tracked and parked; a job already in
          // flight is left untouched.
          if (job && !RETRYABLE.has(job.state)) continue;
          const prev = this.blocked.get(b.streamKey);
          const rounds = (prev && prev.workers.join() === lost.join() ? prev.rounds : 0) + 1;
          const entry: HubBlockedBroadcastDTO = {
            streamKey: b.streamKey, platform: b.platform, roomSlug: b.roomSlug, workers: lost,
            sinceMs: prev && prev.workers.join() === lost.join() ? prev.sinceMs : Date.now(),
            rounds, threshold: this.blockedManualRounds,
          };
          if (this.blockedManualRounds > 0 && rounds >= this.blockedManualRounds) {
            let why = `节点 ${lost.join("、")} 清单已连续 ${rounds} 轮失联(${lost.map((id) => unreachable.get(id)).join("; ")}),` +
              `本场暂停选优/收口,已转人工(未选优、未上传、未删源);节点恢复后请手动「立即执行」`;
            if (!job && cfg.singleDayDraft === true && cfg.uploadMode === "upload"
              && Number.isSafeInteger(cfg.singleDayDraftSince) && cfg.singleDayDraftSince! >= 0
              && b.startMs >= cfg.singleDayDraftSince!) why = DAILY_DRAFT_INVENTORY_HOLD + why;
            this.ledger.upsertPending(b.streamKey, b.startMs);
            this.ledger.setState(b.streamKey, "needs_manual", { error: why });
            this.notify?.({ kind: "error", stage: "同步", message: `${b.streamKey} ${why}`.slice(0, 400) });
            continue;
          }
          blockedNow.set(b.streamKey, entry);
          continue;
        }

        // A derived `_HHMM` key whose same-day family already has a submission (or a queued upload) may be the same
        // broadcast under a drifted start (issue #292). Never auto-run it: park it for a human instead.
        // Every member already carries a node-created BV (rolling): the master closes it out without creating a
        // manuscript, so there is no second draft to guard against (issue #320: a re-broadcast with a new live id
        // gets its own `_HHMM` key and must not be parked).
        const nodeOwned = b.members.length > 0 && b.members.every((m) => !!m.rec.rolling?.bv);
        if ((!job || createdDaily.has(b.streamKey)) && isDerivedKey(b.streamKey) && !nodeOwned) {
          const conflict = await runNowConflict(
            { ledger: this.ledger, transports, isBusy: (key) => this.isStreamBusy(key) },
            b.streamKey,
            { force: false, ignoreKeys: [b.streamKey, ...this.independentDailySiblings(b)], self: { startMs: b.startMs, endMs: Math.max(...b.members.map((m) => m.rec.endMs)) } },
          );
          if (conflict) {
            this.ledger.upsertPending(b.streamKey, b.startMs);
            this.ledger.setState(b.streamKey, "needs_manual", { error: `同场守卫:${conflict}` });
            this.notify?.({
              kind: "error",
              stage: "同步",
              message: `${b.streamKey} 可能与已有稿件是同一场,已转人工、未新建第二稿。${conflict.slice(0, 200)}`,
            });
            continue;
          }
        }

        const { isNew } = this.ledger.upsertPending(b.streamKey, b.startMs);

        // 新建 job(同一场只一次)→ 通知「hub 任务开始」(站内 toast + 全局 webhook)。
        if (isNew || createdDaily.has(b.streamKey)) {
          this.notify?.({
            kind: "hubTaskStart",
            streamKey: b.streamKey,
            room: b.roomSlug,
            workers: b.members.map((m) => m.workerId),
            mode: cfg.uploadMode,
          });
        }

        // Don't re-enter an in-progress job unless it was retryable.
        if (!isNew && job && !RETRYABLE.has(job.state)) continue;

        if (!this.ledger.dailyDrafts.canStart(b.streamKey)) continue;

        // 执行阶段:有界并发派发(同 key 活动去重 → 同一场永不并发、不重复建稿)。
        // 失败语义**必须随执行一起搬进派发闭包**:旧实现在循环的 try/catch 里 markFailed,
        // 一旦把 await 挪进 dispatcher 就落到 dispatcher 的兜底日志上 → job 卡在
        // pending/retrying 且不计入 fails,重试上限形同虚设。所以在这里自己处理。
        const settled = this.dispatcher.dispatch(b.streamKey, async () => {
          const current = this.ledger.get(b.streamKey);
          if (!current) return;
          if (!RETRYABLE.has(current.state)) {
            this.ledger.clearFailurePlan(b.streamKey);
            return;
          }
          if (this.pipelineDeps.pool?.hasStreamLock(b.streamKey)) {
            if (current.failureClass) this.deferUploadRetry(b.streamKey, "upload is still active", false);
            return;
          }
          const freshCfg = this.resolveCfg ? this.resolveCfg(b.platform, b.roomSlug) : cfg;
          if (!freshCfg) {
            if (current.failureClass) this.stopUploadRetry(b.streamKey, "room rule is missing or disabled");
            return;
          }
          if (JSON.stringify([cfg.workers, cfg.requires]) !== JSON.stringify([freshCfg.workers, freshCfg.requires])) {
            if (current.failureClass) this.stopUploadRetry(b.streamKey, "selected workers changed during retry");
            return;
          }
          if (current.failureClass && freshCfg.uploadMode !== "upload") {
            this.stopUploadRetry(b.streamKey, "room is no longer in master upload mode");
            return;
          }
          if (current.nextAttemptAt != null && current.nextAttemptAt > Date.now()) return;
          if (freshCfg.uploadMode === "upload" && !nodeOwned) {
            const conflict = await runNowConflict(
              { ledger: this.ledger, transports, isBusy: (key) => this.isStreamBusy(key) },
              b.streamKey,
              { force: false, ignoreKeys: [b.streamKey, ...this.independentDailySiblings(b)], self: { startMs: b.startMs, endMs: Math.max(...b.members.map((m) => m.rec.endMs)) } },
            );
            if (conflict) {
              const reason = "same-broadcast guard: " + conflict;
              if (current.failureClass) this.stopUploadRetry(b.streamKey, reason);
              else {
                this.ledger.setState(b.streamKey, "needs_manual", { error: reason });
                this.notify?.({ kind: "error", stage: "同步", message: `${b.streamKey} ${reason},已转人工` });
              }
              return;
            }
          }
          const beforeFails = current.fails;
          try {
            const result = await this._runPipeline(b, { ...this.pipelineDeps, transports, cfg: freshCfg });
            this.consumeUploadRetryPlan(b.streamKey);
            const currentFailure = result.state === "failed" ? this.ledger.get(b.streamKey)?.error ?? "pipeline failed" : undefined;
            this.planUploadRetry(b.streamKey, currentFailure);
          } catch (err) {
            // 用户停止 → 转人工,绝不能 markFailed(failed 会自动重试)。
            if (isJobAbort(err)) {
              this.consumeUploadRetryPlan(b.streamKey);
              this.ledger.setState(b.streamKey, "needs_manual", { error: USER_STOP });
              return;
            }
            // Per-broadcast 出错:置 job=failed(可见 + 重试上限内自动重试),不中止其余 broadcast。
            console.error(`[reconciler] broadcast ${b.streamKey} failed:`, err);
            this.consumeUploadRetryPlan(b.streamKey);
            if ((this.ledger.get(b.streamKey)?.fails ?? 0) === beforeFails) {
              markMasterFailure(this.pipelineDeps, b.streamKey, String((err as Error)?.message ?? err).slice(-2000));
            }
            this.planUploadRetry(b.streamKey, err);
          }
        });
        // 去重命中时 dispatch 返回 resolved promise(活动 key 已在跑,本轮不必等它)——
        // dispatcher 内部已打日志说明跳过,不静默。
        dispatched.push(settled);
      } catch (err) {
        // 下面这层 catch 现在只覆盖「建 job / 判定阶段」的异常(执行期异常已在派发闭包内处理)。
        // 用户停止 → 转人工,绝不能 markFailed(failed 会自动重试)。
        if (isJobAbort(err)) {
          this.ledger.setState(b.streamKey, "needs_manual", { error: USER_STOP });
          continue;
        }
        // Per-broadcast 出错:置 job=failed(可见 + 重试上限内自动重试),不中止其余 broadcast。
        console.error(`[reconciler] broadcast ${b.streamKey} failed:`, err);
        this.ledger.markFailed(b.streamKey, String((err as Error)?.message ?? err).slice(0, 300));
      }
    }
    if (!onlyDue) this.blocked = blockedNow;
    // 等**本轮派发出去**的场全部跑完(保留 running 守卫语义,见上方说明)。
    // 只等自己派发的那些:并发进来的另一轮所派的活跟本轮无关,不该把本轮卡住。
    if (!onlyDue) await Promise.all([...dispatched, followupPoll]);
  }

  /**
   * 停一场后处理(rsync/ffmpeg/biliup),不动录制。
   * 无 job → 200 且不建行;done → 409;已 needs_manual → 200。
   * 空闲 pending/failed 也标 needs_manual,否则 reconciler 会按 RETRYABLE 重入。
   */
  async stopJob(streamKey: string): Promise<{ ok: boolean; error?: string; code?: number }> {
    const job = this.ledger.get(streamKey);
    if (!job) return { ok: true };
    if (job.state === "done") return { ok: false, error: "已完成,不能停止", code: 409 };
    if (job.state === "needs_manual") return { ok: true };
    abortJob(streamKey); // 非 live → false,不留 aborted 痕迹
    this.ledger.setState(streamKey, "needs_manual", { error: USER_STOP });
    return { ok: true };
  }

  /**
   * Mark a needs_manual run as reviewed (issue #312), or clear the mark with `undo`.
   * The run keeps its state, history and job.log; only the queue inbox stops listing it. A note is
   * required so the ledger records why nothing more is needed. Never changes state, so nothing re-runs.
   */
  ackJob(streamKey: string, opts: { note?: string; undo?: boolean }): { ok: boolean; error?: string; code?: number } {
    const job = this.ledger.get(streamKey);
    if (!job) return { ok: false, error: `没有这个任务: ${streamKey}`, code: 404 };
    if (job.state !== "needs_manual") {
      return { ok: false, error: `只有待人工(needs_manual)的任务能标记核对,当前状态 ${job.state}`, code: 409 };
    }
    let note: string | null = null;
    if (!opts.undo) {
      note = (opts.note ?? "").trim();
      if (!note) return { ok: false, error: "核对备注必填(写明为什么不再需要处理)", code: 400 };
      if (note.length > ACK_NOTE_MAX) return { ok: false, error: `核对备注过长(上限 ${ACK_NOTE_MAX} 字)`, code: 400 };
    }
    if (!this.ledger.ackManual(streamKey, note)) {
      return { ok: false, error: "任务状态已变化,请刷新后重试", code: 409 };
    }
    return { ok: true };
  }

  /**
   * 立刻跑一场已有录像的后处理:跳过 settle / 断流重连窗。
   * wait 默认 false → 点火后返回 202。
   */
  async runNow(opts: {
    streamKey: string;
    winnerWorker?: string;
    wait?: boolean;
    /** Override the BV / queue 409 (plan 038 T17). Never overrides "already running". */
    force?: boolean;
  }): Promise<{ ok: boolean; error?: string; code?: number; streamKey?: string; forceable?: boolean }> {
    const streamKey = opts.streamKey?.trim() ?? "";
    if (!streamKey) return { ok: false, error: "streamKey 必填", code: 400 };
    const wait = opts.wait === true;
    const winnerWorker = opts.winnerWorker?.trim() || undefined;

    if (this.loadTransports) this.transports = this.loadTransports();
    const transports = this.transports;
    const { broadcasts, cfgByKey, unreachable } = await this.collect(transports, this.ledger.listKeys());
    this.enrollDailyBroadcasts(broadcasts, cfgByKey, transports, unreachable);
    // 新建任务(UI 用 -1/-2 后缀):录像身份仍是 base key,但 job/stage 用带后缀的新 key,
    // 这样每次「立即执行」都是独立 hub 任务,不会续跑旧任务。
    // 注意不能用裸 /-\d+$/ 判断:日期本身以 -DD 结尾(2026-08-27 会误判成 -27 后缀)。
    const newSub = /^(.+?:\d{4}-\d{2}-\d{2}(?:_\d{4})?)-(\d+)$/.exec(streamKey);
    const isNewSubmission = newSub != null;
    const baseKey = isNewSubmission ? newSub![1] : streamKey;
    const found = pickBroadcast(broadcasts, baseKey);
    if (!found || found.members.length === 0) {
      return { ok: false, error: `没有可跑的录像: ${baseKey}`, code: 404 };
    }
    if (isNewSubmission && (readRollingProjection(this.ledger.get(baseKey)?.uploadJournal)
      || found.members.some(member => member.rec.rolling !== undefined))) {
      return { ok: false, error: "节点分 P 队列不能作为 Hub 新稿重跑", code: 409, forceable: false };
    }

    const existingDailyHold = this.ledger.get(found.streamKey)?.error;
    if (!this.ledger.dailyDrafts.get(found.streamKey) && isDailyDraftRecoveryHold(existingDailyHold)) {
      return {
        ok: false, code: 409, forceable: false,
        error: "daily draft registration is still blocked; resolve the recorded issue before retrying",
      };
    }
    const members = winnerWorker
      ? found.members.filter((m) => m.workerId === winnerWorker)
      : found.members.slice();
    if (members.length === 0) {
      return { ok: false, error: `节点 ${winnerWorker} 没有这场录像`, code: 404 };
    }
    const b: Broadcast = {
      ...found,
      streamKey: isNewSubmission ? streamKey : this.ledger.get(streamKey) ? streamKey : found.streamKey,
      members,
    };
    const key = b.streamKey;
    if (isNewSubmission && this.ledger.dailyDrafts.get(found.streamKey)) {
      return { ok: false, code: 409, forceable: false, error: "daily draft members must resume their original job; a new submission would duplicate parts" };
    }
    if (!this.ledger.dailyDrafts.canStart(key)) {
      return { ok: false, code: 409, forceable: false, error: "daily draft is waiting for an earlier member or needs manual review" };
    }
    if (isJobLive(key) || (this.pipelineDeps.pool?.hasStreamLock(key) ?? false)) {
      return { ok: false, error: "任务正在执行", code: 409 };
    }
    const existing = [this.ledger.get(streamKey), this.ledger.get(key)].find((job) =>
      (job?.failureClass === "safe-retry" || job?.failureClass === "resume-append")
      && job.nextAttemptAt != null && job.nextAttemptAt > Date.now());
    if (existing?.nextAttemptAt != null && opts.force !== true) {
      return {
        ok: false,
        error: "重试已排期，请等到 " + new Date(existing.nextAttemptAt).toISOString(),
        code: 429,
        streamKey: key,
      };
    }
    // Both guards are evaluated before any force bypass so a single 409 lists every reason; one force cannot skip a
    // reason the user never saw.
    // 1) A selected worker of this room is unreachable: its recordings are unknown, so the winner could be the worse
    //    copy and a cleanup would drop the reachable sources.
    const foundCfg = cfgByKey.get(found.streamKey) ?? this.pipelineDeps.cfg;
    const missing = this.blockingUnreachable(foundCfg, transports, unreachable);
    const missingDetail = missing.map((id) => `${id}(${unreachable.get(id)})`).join(", ");
    if (missing.length > 0 && (foundCfg.singleDayDraft || this.ledger.dailyDrafts.get(key))) {
      return { ok: false, code: 409, forceable: false, error: `daily draft order is unknown while selected nodes are unreachable: ${missingDetail}` };
    }
    // 2) By the original (suffix-free) key: any earlier BV or an unfinished queue row for this broadcast means a
    //    rerun could post a second draft.
    const conflict = await runNowConflict(
      { ledger: this.ledger, transports, isBusy: (key) => this.isStreamBusy(key), log: (m) => console.info(m) }, baseKey,
      { force: opts.force === true, ignoreBusyKeys: [streamKey, key], targetKey: key,
        ignoreKeys: this.ledger.dailyDrafts.get(key) ? [key, ...this.independentDailySiblings(b)] : [],
        self: { startMs: b.startMs, endMs: Math.max(...members.map((m) => m.rec.endMs)) } },
    );
    if (opts.force === true && conflict?.startsWith("rerun blocked:")) {
      return { ok: false, error: conflict, code: 409 };
    }
    if (opts.force !== true) {
      const reasons: string[] = [];
      if (missing.length > 0) {
        reasons.push(`选中节点 ${missingDetail} 清单失联,可能漏掉其上的录像(force 后将只用可达节点选优)`);
      }
      if (conflict) reasons.push(conflict);
      // Issue #309: a node's rolling uploader still owns a session of this broadcast (slot wait / tail upload).
      const busy = members.filter((m) => m.rec.rolling?.active === true).map((m) => m.workerId);
      if (busy.length > 0) reasons.push(`节点 ${busy.join(",")} 的边录边传仍在处理本场(等槽或上传末段),现在重跑可能重复建稿`);
      if (reasons.length > 0) {
        return {
          ok: false, code: 409, forceable: !conflict?.startsWith("rerun blocked:"),
          error: reasons.length === 1 && !missing.length ? reasons[0]! : `${reasons.join(";")};确认全部原因后用 force 继续`,
        };
      }
    } else if (missing.length > 0) {
      console.warn(`[runNow] force over unreachable node(s): ${missingDetail}`);
    }
    if (opts.force === true) {
      const family = sameBroadcastJobKeys(
        { ledger: this.ledger, transports, isBusy: (candidate) => this.isStreamBusy(candidate) },
        baseKey, { startMs: b.startMs, endMs: Math.max(...members.map((m) => m.rec.endMs)) },
      );
      const siblings = new Set([baseKey, ...family]);
      const activeSibling = [...siblings].find((sibling) => {
        if (sibling === streamKey || sibling === key) return false;
        const job = this.ledger.get(sibling);
        return this.isStreamBusy(sibling) || job?.state === "retrying";
      });
      if (activeSibling) {
        return { ok: false, error: `同场任务 ${activeSibling} 已开始执行,请刷新后重试`, code: 409, forceable: false };
      }
      for (const sibling of siblings) {
        const job = this.ledger.get(sibling);
        if (sibling === streamKey || sibling === key) continue;
        if (job?.state !== "pending" && job?.state !== "failed") continue;
        this.ledger.setState(sibling, "needs_manual", {
          error: (job.error || "same-broadcast job") + "; superseded by forced same-broadcast rerun " + key,
        });
      }
    }

    this.ledger.upsertPending(key, b.startMs);
    this.ledger.resetActiveNodes(key);
    this.ledger.setState(key, "retrying", {}, { force: true }); // 人工重跑:允许把 done(无 bv)拨回进行中

    // 配置按广播身份(found.streamKey)缓存;新建任务 key 带 -N 后缀,直接按任务 key 查会
    // miss 而回落成全局 stage 默认 → 上传节点全 skip。必须按 found 的原始广播身份查。
    const cfg = cfgByKey.get(found.streamKey) ?? cfgByKey.get(key) ?? this.pipelineDeps.cfg;
    const consumeRetryPlans = (): void => {
      this.consumeUploadRetryPlan(streamKey);
      if (key !== streamKey) this.consumeUploadRetryPlan(key);
    };
    const fire = async (): Promise<void> => {
      const beforeFails = this.ledger.get(key)?.fails ?? 0;
      try {
        const result = await this._runPipeline(b, { ...this.pipelineDeps, transports, cfg });
        consumeRetryPlans();
        const currentFailure = result.state === "failed" ? this.ledger.get(key)?.error ?? "pipeline failed" : undefined;
        this.planUploadRetry(key, currentFailure, winnerWorker === undefined);
      } catch (err) {
        if (isJobAbort(err)) {
          consumeRetryPlans();
          this.ledger.setState(key, "needs_manual", { error: USER_STOP });
          return;
        }
        console.error(`[reconciler] runNow ${key} failed:`, err);
        if ((this.ledger.get(key)?.fails ?? 0) === beforeFails) {
          markMasterFailure(this.pipelineDeps, key, String((err as Error)?.message ?? err).slice(-2000));
        }
        consumeRetryPlans();
        this.planUploadRetry(key, err, winnerWorker === undefined);
        if (wait) throw err;
      }
    };
    if (wait) {
      try {
        await fire();
      } catch (err) {
        return { ok: false, error: String((err as Error)?.message ?? err).slice(0, 300), code: 500, streamKey: key };
      }
      return { ok: true, code: 200, streamKey: key };
    }
    void fire();
    return { ok: true, code: 202, streamKey: key };
  }
}

/** 精确 key 优先;否则同日前缀 `_HHMM`;多场取 startMs 最新。 */
function pickBroadcast(broadcasts: Broadcast[], streamKey: string): Broadcast | undefined {
  const exact = broadcasts.find((b) => b.streamKey === streamKey);
  if (exact) return exact;
  const prefix = `${streamKey}_`;
  const matches = broadcasts.filter((b) => b.streamKey.startsWith(prefix));
  if (matches.length === 0) return undefined;
  return matches.reduce((a, b) => (a.startMs >= b.startMs ? a : b));
}
