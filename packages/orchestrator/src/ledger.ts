import { DatabaseSync } from "node:sqlite";

import { initFreshDb } from "@drec/core";
import type { HubJobState, HubNodeStateName, HubStepName } from "@drec/core";
import { isDailyDraftRecoveryHold, DailyDraftStore, type DailyDraftRegistration } from "./daily-draft-ledger.js";
import { hasPinnedPartProof, qualifyNodeUpload, sameUploadEvidence } from "./node-upload-proof.js";
import type { UploadPlan } from "./node-upload-plan.js";
import { PART_GROUP_CANONICAL } from "./verify.js";
import { advancesRollingProjection, observedProjection, readRollingProjection, type RollingProjection } from "./rolling-proof.js";

/**
 * 写端等锁预算(issue #428):台账有多个写端(serve 长连接、直播直传收尾的 record 子进程每次
 * `new SyncLedger`、删除房间历史),撞上他人写事务时等锁而不是立刻 `SQLITE_BUSY`,
 * 否则 pipeline 步骤会被误记 failed(稿件已传、台账没记)。
 */
const LEDGER_BUSY_TIMEOUT_MS = 5000;
/** journal_mode 切换的退避重试上限(同 proc-queue 的 initWal:2 进程并发首开实测约 43% 失败)。 */
const WAL_RETRIES = 200;

/**
 * Every table/column the first-generation schema must contain. Existing tables are validated before
 * any CREATE INDEX/table runs, so an old ledger is refused without being altered.
 */
const EXPECTED_SCHEMA: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["sync_jobs", ["streamKey", "state", "winnerWorker", "bv", "error", "fails", "startMs", "outputStem",
    "followups", "uploadPlan", "uploadStatus", "ackedAt", "ackNote", "seasonState", "failureClass", "nextAttemptAt", "retryDeferredAt", "uploadJournal",
    "updatedAt"]],
  ["sync_candidates", ["streamKey", "workerId", "coverage", "durationSec", "startMs", "endMs",
    "totalGapSec", "isWinner", "danmuCount", "updatedAt"]],
  ["sync_job_events", ["streamKey", "state", "at"]],
  ["sync_job_steps", ["streamKey", "step", "phase", "at", "detail"]],
  ["sync_node_states", ["streamKey", "node", "state", "error", "attempts", "updatedAt"]],
  ["sync_parts", ["streamKey", "groupName", "partIndex", "updatedAt"]],
  ["sync_daily_drafts", ["dayKey", "platform", "roomSlug", "date", "timeZone", "bv", "ownerStreamKey", "activeStreamKey", "identity"]],
  ["sync_daily_draft_members", ["streamKey", "dayKey", "startMs", "endMs", "state", "error", "claimed", "checkpointed"]],
];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 状态/步骤名的**唯一真理 = core 的只读契约**(app 的 hub 任务页只读同一张库,靠它对齐)。
export type JobState = HubJobState;

/**
 * job 状态转换白名单(from → 允许的 to)。**由现有调用点推导**,不是凭空设计:
 * - 主线 pending → syncing(pipeline 选优后)→ merging → uploading(仅分段上传)→ done / needs_manual;
 * - 任意非终态可 → failed(markFailed / sweepStale)、→ needs_manual(停止 / 转人工)、→ done(上传成功是事实);
 * - 重入:failed → syncing(reconciler 自动重试)、{非 done} → retrying(runNow / retryNode);
 * - needs_manual 只能被人工 → retrying / done(hub-recheck 翻正);**不得 → failed**,否则
 *   「用户已停止」的场被还在跑的 pipeline 迟到的 markFailed 改回 failed,reconciler 会自动重跑。
 * - done 是终态,无出边;人工重跑须显式 `{ force: true }`(runNow / retryNode)。
 * 同态(含 done → done 的幂等收尾、failed → failed 的 fails 自增)恒允许,不列在表里。
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  pending: ["settling", "syncing", "retrying", "failed", "needs_manual", "done"],
  settling: ["syncing", "retrying", "failed", "needs_manual", "done"],
  syncing: ["merging", "retrying", "failed", "needs_manual", "done"],
  merging: ["uploading", "retrying", "failed", "needs_manual", "done"],
  uploading: ["retrying", "failed", "needs_manual", "done"],
  retrying: ["syncing", "failed", "needs_manual", "done"],
  failed: ["syncing", "retrying", "needs_manual", "done"],
  needs_manual: ["retrying", "done"],
  done: [],
};

/** from→to 是否合法。库里不认识的旧状态一律放行:行仍可读,也允许被改写回合法状态自愈。 */
export function isTransitionAllowed(from: string, to: JobState): boolean {
  if (from === to) return true;
  const allowed = (ALLOWED_TRANSITIONS as Record<string, readonly JobState[] | undefined>)[from];
  return allowed === undefined || allowed.includes(to);
}

/** 状态写入的显式覆盖:仅供人工重跑(runNow / retryNode)把 done 拨回进行中。 */
export interface TransitionOpts { force?: boolean }

export interface JobRow {
  streamKey: string;
  state: JobState;
  winnerWorker?: string;
  bv?: string;
  error?: string;
  fails: number;
  /** 该场第一簇的开录时间(供同日多场 key 去重判断;旧库为 null)。 */
  startMs?: number | null;
  /** 本场 stage stem / B 站标题(首次 merge 锁定,改模板不影响重跑)。旧库为 null。 */
  outputStem?: string | null;
  /** 收尾后留存转格式的跟随状态(JSON,见 finalize-format `Followups`;plans/036 T9b)。旧库 / 未派发为 null。 */
  followups?: string | null;
  /** Historical node-order plan (JSON, see `node-upload-plan`). Old rows / never queued: null. */
  uploadPlan?: string | null;
  /** Last queue poll snapshot (JSON `NodeUploadStatusDTO`; plan 038 PR5, display only). */
  uploadStatus?: string | null;
  /**
   * Manual review mark on a `needs_manual` row (issue #312): when a person/agent confirmed the case needs no
   * further action. The row keeps its state, history and log; the queue inbox just stops listing it.
   * Cleared automatically when the job changes state or re-enters needs_manual for a different reason.
   */
  ackedAt?: number | null;
  ackNote?: string | null;
  /**
   * Bilibili season association state for this archive (issue #364).
   * NULL = feature off / never attempted; "pending" = BV persisted but the add may not have landed;
   * "done" = the archive is confirmed in the section; "failed" = a definite failure, surfaced to a human.
   */
  seasonState?: "pending" | "done" | "failed" | null;
  /**
   * 上传失败的处置分类(issue #752,见 core `classifyUploadOutcome`):
   * `safe-retry` = 无副作用可重试;`resume-append` = 已建稿且逐P证据完整、只补缺段;
   * `verify-manual` = 结果不确定,只能只读核验或人工。NULL = 未分类(旧行,按人工处理)。
   */
  failureClass?: "safe-retry" | "resume-append" | "verify-manual" | null;
  /** 下一次自动唤醒时刻(ms;仅 safe-retry / resume-append 有意义)。NULL = 不排队。 */
  nextAttemptAt?: number | null;
  /** Start of the current non-active retry deferral window; NULL when no deferral is being timed. */
  retryDeferredAt?: number | null;
  /** Master submission evidence; NULL is legacy/unknown, never proof of no submission. */
  uploadJournal?: string | null;
  updatedAt: number;
}

export interface FinalizationSnapshot {
  streamKey: string;
  image: string;
}

export type FinalizationHold = "held" | "already-held" | "changed" | "missing" | "unconfirmed";

/** 一个节点候选的选优指标(落库供复盘"为什么这台赢")。 */
export interface CandidateRow {
  streamKey: string;
  workerId: string;
  coverage: number;
  durationSec: number;
  startMs: number;
  endMs: number;
  totalGapSec: number;
  /** 该 worker 本场弹幕条目数(0 = 无弹幕/仅表头空 xml;旧库/未统计为 NULL)。 */
  danmuCount?: number | null;
  isWinner: number; // 0/1（sqlite 无 bool）
  updatedAt: number;
}

/** 一次状态转换事件(时间线复盘:每步起点 = 该事件时刻,步骤耗时 = 相邻事件差)。 */
export interface JobEvent { streamKey: string; state: JobState; at: number; }

/** pipeline 细粒度子步骤规范名(流程图节点)。upload/append 仅 upload 模式有。 */
export type StepName = HubStepName;
/**
 * Sub-step events: start/done pair for duration and the currently running step (parallel branches
 * each have their own pair). `skipped` means the step was deliberately not run this round.
 */
export type StepPhase = "start" | "done" | "skipped";
export interface StepEvent { streamKey: string; step: StepName; phase: StepPhase; at: number; detail?: string }

/** 单节点状态(workflow 安全阀 + 单节点重跑)。与 StepName 同 key。 */
export type NodeStateName = HubNodeStateName;
export interface NodeStateRow {
  streamKey: string;
  node: StepName;
  state: NodeStateName;
  error: string | null;
  attempts: number;
  updatedAt: number;
}

export class SyncLedger {
  private db: DatabaseSync;
  readonly dailyDrafts: DailyDraftStore;
  constructor(private readonly dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    try {
      this.initSchema();
      this.dailyDrafts = new DailyDraftStore(this.db);
    } catch (e) {
      // 连接打开成功但初始化(initWal/建表)失败 → 先关连接再抛,不泄漏文件句柄(issue #428 复审)。
      try { this.db.close(); } catch { /* 已关闭 */ }
      throw e;
    }
  }

  /** busy_timeout + 建表 + WAL。任一步抛错由构造函数统一 close 后重抛。 */
  private initSchema(): void {
    // busy_timeout 必须在首个写语句之前生效(每连接设置,不落库;issue #428)。
    this.db.exec(`PRAGMA busy_timeout=${LEDGER_BUSY_TIMEOUT_MS}`);
    initFreshDb(this.db, this.dbPath, () => {
      this.assertExistingSchema();
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_jobs(
        streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
        winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0,
        startMs INTEGER, outputStem TEXT, followups TEXT, uploadPlan TEXT, uploadStatus TEXT,
        ackedAt INTEGER, ackNote TEXT, seasonState TEXT, failureClass TEXT, nextAttemptAt INTEGER,
        retryDeferredAt INTEGER, uploadJournal TEXT, updatedAt INTEGER NOT NULL)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_candidates(
        streamKey TEXT NOT NULL, workerId TEXT NOT NULL,
        coverage REAL NOT NULL, durationSec REAL NOT NULL,
        startMs INTEGER NOT NULL, endMs INTEGER NOT NULL, totalGapSec REAL NOT NULL,
        danmuCount INTEGER, isWinner INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY(streamKey, workerId))`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_job_events(
        streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_job_events_key ON sync_job_events(streamKey, at)");
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_job_steps(
        streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_job_steps_key ON sync_job_steps(streamKey, at)");
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_node_states(
        streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
        error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL,
        PRIMARY KEY(streamKey, node))`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_parts(
        streamKey TEXT NOT NULL, groupName TEXT NOT NULL, partIndex INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, groupName, partIndex))`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_daily_drafts(
        dayKey TEXT PRIMARY KEY, platform TEXT NOT NULL, roomSlug TEXT NOT NULL, date TEXT NOT NULL,
        timeZone TEXT NOT NULL, bv TEXT, ownerStreamKey TEXT, activeStreamKey TEXT, identity TEXT)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS sync_daily_draft_members(
        streamKey TEXT PRIMARY KEY, dayKey TEXT NOT NULL REFERENCES sync_daily_drafts(dayKey),
        startMs INTEGER NOT NULL, endMs INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','submitted','empty','needs_manual')), error TEXT,
        claimed INTEGER NOT NULL DEFAULT 0, checkpointed INTEGER NOT NULL DEFAULT 0)`);
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_daily_draft_order ON sync_daily_draft_members(dayKey,startMs,streamKey)");
      this.assertSchema();
    });
    this.initWal();
  }

  /** Refuse an existing table with an older shape before any DDL touches the file. */
  private assertExistingSchema(): void {
    const problems: string[] = [];
    for (const [table, expected] of EXPECTED_SCHEMA) {
      const cols = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (cols.size === 0) continue;
      const missing = expected.filter((c) => !cols.has(c));
      if (missing.length) problems.push(`${table}: missing ${missing.join(", ")}`);
    }
    if (problems.length) throw new Error(`ledger schema incompatible — ${problems.join("; ")}`);
  }

  /**
   * Verify every expected table/column exists after creation. A missing column means an old/incompatible
   * database; this release refuses it instead of adding or renaming columns.
   */
  private assertSchema(): void {
    const problems: string[] = [];
    for (const [table, expected] of EXPECTED_SCHEMA) {
      const cols = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (cols.size === 0) { problems.push(`${table} (table missing)`); continue; }
      const missing = expected.filter((c) => !cols.has(c));
      if (missing.length) problems.push(`${table}: missing ${missing.join(", ")}`);
    }
    if (problems.length) throw new Error(`ledger schema incompatible — ${problems.join("; ")}`);
  }

  /**
   * 切 WAL(幂等,issue #428)。已是 WAL 直接返回;否则退避重试 `locked/busy`:并发首开时
   * busy_timeout 对 journal_mode 切换**不生效**(需排他锁,busy handler 不被调用),不重试会让
   * 后到的进程(直播直传收尾的 record 子进程)直接抛 `database is locked`。做法同 proc-queue。
   */
  private initWal(): void {
    for (let i = 0; ; i++) {
      try {
        const cur = (this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string }).journal_mode;
        if (String(cur).toLowerCase() === "wal") return;
        this.db.exec("PRAGMA journal_mode=WAL");
        return;
      } catch (e) {
        if (i >= WAL_RETRIES || !/locked|busy/i.test((e as Error).message)) throw e;
        sleepSync(5 + Math.random() * 25);
      }
    }
  }
  private logEvent(streamKey: string, state: JobState, at: number): void {
    this.db.prepare("INSERT INTO sync_job_events(streamKey,state,at) VALUES(?,?,?)").run(streamKey, state, at);
  }
  /** 记一个子步骤 start/done(pipeline 调用;流程图用)。 */
  logStep(streamKey: string, step: StepName, phase: StepPhase, detail?: string): void {
    this.db.prepare("INSERT INTO sync_job_steps(streamKey,step,phase,at,detail) VALUES(?,?,?,?,?)")
      .run(streamKey, step, phase, this.now(), detail ?? null);
  }
  /** 某场的子步骤事件流(升序)。 */
  getSteps(streamKey: string): StepEvent[] {
    return this.db.prepare("SELECT streamKey,step,phase,at,detail FROM sync_job_steps WHERE streamKey=? ORDER BY at ASC, rowid ASC")
      .all(streamKey) as unknown as StepEvent[];
  }
  /** 上次发出的时间戳(见 now 的单调性保证)。 */
  private lastNow = 0;
  /**
   * 毫秒时间戳,**进程内严格单调递增**(同毫秒内多次调用 +1 递推)。
   * 旧实现用 sqlite unixepoch 只有秒精度 → 同秒内多次状态转换的 updatedAt/事件时序不可分,
   * listRecent 排序与事件时间线都会乱。
   */
  private now(): number {
    let t = Date.now();
    if (t <= this.lastNow) t = this.lastNow + 1;
    this.lastNow = t;
    return t;
  }
  enrollDailyDraft(input: DailyDraftRegistration): { isNew: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.get(input.streamKey);
      const recoverableHold = existing?.state === "needs_manual"
        && isDailyDraftRecoveryHold(existing.error)
        && !existing.bv && !existing.uploadJournal && !existing.uploadPlan && !existing.uploadStatus && !existing.winnerWorker
        && this.getCandidates(input.streamKey).length === 0 && this.getNodeStates(input.streamKey).length === 0
        && this.getSteps(input.streamKey).length === 0;
      if (existing && !this.dailyDrafts.get(input.streamKey) && !recoverableHold) {
        this.db.exec("COMMIT");
        return { isNew: false };
      }
      const result = this.upsertPending(input.streamKey, input.startMs);
      this.dailyDrafts.register(input);
      if (recoverableHold) this.db.prepare("UPDATE sync_jobs SET startMs=? WHERE streamKey=?").run(input.startMs, input.streamKey);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  upsertPending(streamKey: string, startMs?: number): { isNew: boolean } {
    const existing = this.get(streamKey);
    if (existing) {
      // 旧库没存过 startMs 时顺手回填,让后续同日多场判断有据可依。
      if (existing.startMs == null && startMs != null) {
        this.db.prepare("UPDATE sync_jobs SET startMs=?, updatedAt=updatedAt WHERE streamKey=?").run(startMs, streamKey);
      }
      return { isNew: false };
    }
    const at = this.now();
    this.db.prepare("INSERT INTO sync_jobs(streamKey,state,startMs,updatedAt) VALUES(?,?,?,?)")
      .run(streamKey, "pending", startMs ?? null, at);
    this.logEvent(streamKey, "pending", at);
    return { isNew: true };
  }
  get(streamKey: string): JobRow | null {
    const r = this.db.prepare("SELECT * FROM sync_jobs WHERE streamKey=?").get(streamKey) as unknown as JobRow | undefined;
    return r ?? null;
  }
  /**
   * 受白名单约束的状态写入:合法才写库 + 记事件,返回 true;
   * 非法(含无此 job、并发下已被别处改走)→ 不写库、不动 updatedAt、console.warn、返回 false,**不 throw**。
   * 用「按读到的旧状态比较再写」(CAS)而非先查后盲写,并发/重入下也不会覆盖终态。
   */
  private transition(
    streamKey: string,
    to: JobState,
    set: string,
    args: Array<string | number | null>,
    force = false,
    reopen: (cur: JobRow) => boolean = (cur) => cur.state !== to,
  ): boolean {
    const cur = this.get(streamKey);
    if (!cur) {
      console.warn(`[ledger] 拒绝状态转换 ${streamKey}: → ${to}(无此 job)`);
      return false;
    }
    if (!force && !isTransitionAllowed(cur.state, to)) {
      console.warn(`[ledger] 拒绝非法状态转换 ${streamKey}: ${cur.state} → ${to}`);
      return false;
    }
    const at = this.now();
    // A state change (or a new needs_manual reason) is a new case: drop any earlier review mark.
    const clearAck = reopen(cur) ? "ackedAt=NULL, ackNote=NULL, " : "";
    // 收口(done / needs_manual)时清掉失败处置计划,避免过期唤醒把已定案的场重新拉起来。
    const clearPlan = to === "done" || to === "needs_manual"
      ? "failureClass=NULL, nextAttemptAt=NULL, retryDeferredAt=NULL, " : "";
    const r = this.db.prepare(`UPDATE sync_jobs SET state=?, ${set}, ${clearAck}${clearPlan}updatedAt=? WHERE streamKey=? AND state=?`)
      .run(to, ...args, at, streamKey, cur.state);
    if (Number(r.changes) === 0) {
      console.warn(`[ledger] 拒绝状态转换 ${streamKey}: ${cur.state} → ${to}(状态已被并发改写)`);
      return false;
    }
    this.logEvent(streamKey, to, at);
    return true;
  }
  setState(
    streamKey: string,
    state: JobState,
    patch: { winnerWorker?: string; error?: string } = {},
    opts: TransitionOpts = {},
  ): boolean {
    // Idempotent no-op: the reconciler re-attempts a blocked daily-draft enrollment every tick with an
    // identical transition. Replaying it would append a redundant sync_job_events row and churn updatedAt on
    // a terminal/manual-blocked row, so skip the write and still report success. Do not short-circuit when the
    // transition would clear a stale failure plan (done/needs_manual re-entry); that is a real state change.
    const current = this.get(streamKey);
    const clearsPlan = state === "done" || state === "needs_manual";
    const planAlreadyClean = !clearsPlan
      || (current?.failureClass == null && current?.nextAttemptAt == null && current?.retryDeferredAt == null);
    if (current && current.state === state
      && (patch.error ?? null) === (current.error ?? null)
      && (patch.winnerWorker === undefined || patch.winnerWorker === current.winnerWorker)
      && planAlreadyClean) return true;
    return this.transition(streamKey, state, "winnerWorker=COALESCE(?,winnerWorker), error=?",
      [patch.winnerWorker ?? null, patch.error ?? null], opts.force === true,
      (cur) => cur.state !== state || (state === "needs_manual" && (patch.error ?? null) !== (cur.error ?? null)));
  }
  /**
   * Set (note = text) or clear (note = null) the manual review mark of a `needs_manual` row (issue #312).
   * Compare-and-set on the state: a row that moved on meanwhile is left alone and false is returned.
   * Does not change state, events or `updatedAt` (the age of the case stays the age of the case).
   */
  ackManual(streamKey: string, note: string | null): boolean {
    const at = note === null ? null : this.now();
    const r = this.db.prepare("UPDATE sync_jobs SET ackedAt=?, ackNote=? WHERE streamKey=? AND state='needs_manual'")
      .run(at, note, streamKey);
    return Number(r.changes) > 0;
  }
  /**
   * 流程内推进(syncing/merging/uploading):done 场的收尾补跑会重入这些阶段,
   * done 是终态 → 静默跳过(不 warn、不改库),流程照常往下走到收尾。
   */
  advanceState(
    streamKey: string,
    state: JobState,
    patch: { winnerWorker?: string; error?: string } = {},
  ): boolean {
    if (this.get(streamKey)?.state === "done") return false;
    return this.setState(streamKey, state, patch);
  }
  /**
   * 记录上传失败的处置计划(issue #752):分类 + 下次唤醒时刻。
   * 只写这两列,不改 state(状态由 `setState` 按分类决定:retrying / needs_manual)。
   */
  setFailurePlan(streamKey: string, plan: {
    failureClass: JobRow["failureClass"]; nextAttemptAt?: number | null;
    retryDeferredAt?: number | null; touchUpdatedAt?: boolean;
  }): boolean {
    // 人工分类不许带唤醒时间(带了也不会被取,但留着会在页面上误导);未分类同理。
    const retryable = plan.failureClass === "safe-retry" || plan.failureClass === "resume-append";
    const next = retryable ? (plan.nextAttemptAt ?? null) : null;
    const deferredAt = retryable ? (plan.retryDeferredAt ?? null) : null;
    const r = plan.touchUpdatedAt === false
      ? this.db.prepare("UPDATE sync_jobs SET failureClass=?, nextAttemptAt=?, retryDeferredAt=? WHERE streamKey=?")
        .run(plan.failureClass ?? null, next, deferredAt, streamKey)
      : this.db.prepare("UPDATE sync_jobs SET failureClass=?, nextAttemptAt=?, retryDeferredAt=?, updatedAt=? WHERE streamKey=?")
        .run(plan.failureClass ?? null, next, deferredAt, this.now(), streamKey);
    return Number(r.changes) > 0;
  }

  /** 清掉处置计划(收口/转入新阶段时调用,避免过期唤醒)。 */
  clearFailurePlan(streamKey: string): boolean {
    const r = this.db.prepare("UPDATE sync_jobs SET failureClass=NULL, nextAttemptAt=NULL, retryDeferredAt=NULL, updatedAt=? WHERE streamKey=?")
      .run(this.now(), streamKey);
    return Number(r.changes) > 0;
  }

  /** Compare-and-set evidence, optionally committing submission checkpoints in the same transaction. */
  saveUploadJournal(streamKey: string, previous: string | null, next: string, success?: {
    bv: string; group: string; indices: number[]; seasonPending?: boolean;
  }, expectedUploadPlan?: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (expectedUploadPlan !== undefined && this.getUploadPlan(streamKey) !== expectedUploadPlan) {
        throw new Error("node upload plan changed concurrently");
      }
      const changed = this.db.prepare(
        "UPDATE sync_jobs SET uploadJournal=?, updatedAt=? WHERE streamKey=? AND uploadJournal IS ?",
      ).run(next, this.now(), streamKey, previous);
      if (Number(changed.changes) !== 1) throw new Error("upload evidence changed concurrently or job missing");
      if (success) {
        const current = this.get(streamKey)?.bv;
        if (current && current !== success.bv) throw new Error("upload archive identity conflict");
        if (success.seasonPending) {
          this.setBvAndSeasonState(streamKey, success.bv, "pending");
        } else this.setBv(streamKey, success.bv);
        for (const index of success.indices) this.markPartDone(streamKey, success.group, index);
        if (this.dailyDrafts.get(streamKey)) this.dailyDrafts.checkpoint(streamKey, success.bv);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private finalizationImage(streamKey: string): string {
    return JSON.stringify({
      job: this.get(streamKey) ?? null,
      parts: this.db.prepare("SELECT * FROM sync_parts WHERE streamKey=? ORDER BY groupName, partIndex").all(streamKey),
      nodes: this.db.prepare("SELECT * FROM sync_node_states WHERE streamKey=? ORDER BY node").all(streamKey),
      steps: this.db.prepare("SELECT * FROM sync_job_steps WHERE streamKey=? ORDER BY rowid").all(streamKey),
      events: this.db.prepare("SELECT * FROM sync_job_events WHERE streamKey=? ORDER BY rowid").all(streamKey),
    });
  }

  saveRollingProjection(snapshot: FinalizationSnapshot, projection: RollingProjection): "done" | "pending" {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.finalizationImage(snapshot.streamKey) !== snapshot.image) throw new Error("Rolling projection authority changed");
      const row = this.get(snapshot.streamKey);
      const old = readRollingProjection(row?.uploadJournal);
      if (!row || row.uploadPlan || (row.uploadJournal && !old) || (row.bv && !old)
        || !["pending", "settling", "syncing", "merging", "uploading", "retrying", "failed", "done"].includes(row.state)
        || !advancesRollingProjection(old, projection)) throw new Error("Rolling evidence conflicts with existing history");
      const proof = observedProjection(projection);
      if ((row.bv && row.bv !== proof?.bv) || (row.state === "done" && !proof)) throw new Error("Rolling completion evidence changed");
      const indices = projection.status?.manifest.sources.filter(source => source.jobId).map(source => source.seq!) ?? [];
      const done = this.doneParts(snapshot.streamKey, PART_GROUP_CANONICAL.plain);
      if (this.db.prepare("SELECT 1 FROM sync_parts WHERE streamKey=? AND groupName<>? LIMIT 1").get(snapshot.streamKey, PART_GROUP_CANONICAL.plain)
        || [...done].some(index => !indices.includes(index)) || (!proof && done.size > 0)) throw new Error("Rolling completion checkpoints conflict");
      if (row.uploadJournal !== JSON.stringify(projection) || (!proof && row.state !== "pending")) {
        this.db.prepare("UPDATE sync_jobs SET uploadJournal=?, state=?, updatedAt=? WHERE streamKey=?")
          .run(JSON.stringify(projection), proof ? row.state : "pending", this.now(), snapshot.streamKey);
      }
      if (proof && row.state !== "done") {
        for (const index of indices) this.markPartDone(snapshot.streamKey, PART_GROUP_CANONICAL.plain, index);
        this.syncNodeState(snapshot.streamKey, "node_upload", "done");
        this.logStep(snapshot.streamKey, "node_upload", "done", "Closed node rolling order: every native member independently observed");
        if (!this.markDone(snapshot.streamKey, proof.bv)) throw new Error("Rolling completion state changed");
      }
      this.db.exec("COMMIT");
      return proof ? "done" : "pending";
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  captureFinalizationSnapshot(streamKey: string): FinalizationSnapshot {
    this.db.exec("BEGIN");
    try {
      const image = this.finalizationImage(streamKey);
      this.db.exec("COMMIT");
      return { streamKey, image };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  holdUnqualifiedFinalization(snapshot: FinalizationSnapshot, reason: string): FinalizationHold {
    let postImage: string | undefined;
    let began = false;
    try {
      const at = this.now();
      this.db.exec("BEGIN IMMEDIATE");
      began = true;
      const current = this.get(snapshot.streamKey);
      let result: FinalizationHold = "missing";
      if (current) {
        if (this.finalizationImage(snapshot.streamKey) !== snapshot.image) result = "changed";
        else if (current.state === "needs_manual" && current.error === reason
          && current.failureClass == null && current.nextAttemptAt == null && current.retryDeferredAt == null) result = "already-held";
        else {
          this.db.prepare("UPDATE sync_jobs SET state='needs_manual', error=?, ackedAt=NULL, ackNote=NULL, "
            + "failureClass=NULL, nextAttemptAt=NULL, retryDeferredAt=NULL, updatedAt=? WHERE streamKey=?")
            .run(reason, at, snapshot.streamKey);
          this.logEvent(snapshot.streamKey, "needs_manual", at);
          postImage = this.finalizationImage(snapshot.streamKey);
          result = "held";
        }
      }
      this.db.exec("COMMIT");
      return result;
    } catch {
      if (began) { try { this.db.exec("ROLLBACK"); } catch {} }
      if (postImage) {
        try {
          if (this.captureFinalizationSnapshot(snapshot.streamKey).image === postImage) return "held";
        } catch {}
      }
      return "unconfirmed";
    }
  }

  /** 到期该被唤醒的 job(按 nextAttemptAt 升序;喂给调度 tick)。 */
  dueForRetry(now = this.now(), limit = 20): JobRow[] {
    // 只取「可自动重试」且「还没收口」的行:人工分类 / done / needs_manual 即使残留时间戳也不许进队列,
    // 否则最早的几条会永久占住 LIMIT、把后面真正到期的任务饿死。
    return (this.db.prepare(
      `SELECT * FROM sync_jobs
         WHERE nextAttemptAt IS NOT NULL AND nextAttemptAt <= ?
           AND failureClass IN ('safe-retry','resume-append')
           AND state IN ('failed','retrying')
         ORDER BY nextAttemptAt LIMIT ?`,
    ).all(now, limit) as unknown as JobRow[]);
  }

  markDone(streamKey: string, bv: string): boolean {
    return this.transition(streamKey, "done", "bv=?, error=NULL", [bv]);
  }

  /** The plan, factual receipts and all existing completion bookkeeping have one SQLite commit. */
  completeNodeUpload(streamKey: string, expectedPlan: string, expectedJournal: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.get(streamKey);
      const proof = qualifyNodeUpload(expectedPlan, expectedJournal);
      if (!row || row.uploadPlan !== expectedPlan || row.uploadJournal !== expectedJournal || !proof
        || (row.bv && row.bv !== proof.archive.id)) throw new Error("Node completion authority changed or is unqualified");
      const recordedParts = this.doneParts(streamKey, PART_GROUP_CANONICAL.plain);
      const otherParts = this.db.prepare("SELECT 1 FROM sync_parts WHERE streamKey=? AND groupName<>? LIMIT 1")
        .get(streamKey, PART_GROUP_CANONICAL.plain);
      if (otherParts || [...recordedParts].some(index => !proof.indices.includes(index))) throw new Error("Conflicting node completion part history");
      if (row.state === "done") {
        if (row.bv !== proof.archive.id || recordedParts.size !== proof.indices.length
          || this.getNodeState(streamKey, "node_upload")?.state !== "done" || !this.isStepDone(streamKey, "node_upload")) {
          throw new Error("Incomplete prior node completion bookkeeping");
        }
      } else {
        if (!["pending", "syncing", "merging", "uploading"].includes(row.state)) throw new Error("Node order is not eligible for automatic completion");
        for (const index of proof.indices) this.markPartDone(streamKey, PART_GROUP_CANONICAL.plain, index);
        this.syncNodeState(streamKey, "node_upload", "done");
        this.logStep(streamKey, "node_upload", "done", "Qualified native members observed; sources retained");
        if (!this.markDone(streamKey, proof.archive.id)) throw new Error("Node completion state changed");
      }
      this.db.exec("COMMIT");
      return true;
    } catch {
      try { this.db.exec("ROLLBACK"); } catch {}
      const row = this.get(streamKey);
      const proof = qualifyNodeUpload(expectedPlan, expectedJournal);
      return !!proof && row?.state === "done" && row.bv === proof.archive.id
        && row.uploadPlan === expectedPlan && row.uploadJournal === expectedJournal
        && !this.db.prepare("SELECT 1 FROM sync_parts WHERE streamKey=? AND groupName<>? LIMIT 1").get(streamKey, PART_GROUP_CANONICAL.plain)
        && this.doneParts(streamKey, PART_GROUP_CANONICAL.plain).size === proof.indices.length
        && proof.indices.every(index => this.doneParts(streamKey, PART_GROUP_CANONICAL.plain).has(index))
        && this.getNodeState(streamKey, "node_upload")?.state === "done" && this.isStepDone(streamKey, "node_upload");
    }
  }
  /** checkpoint:P1 上传成功即落 bv 列(不改 state、不写事件)。续跑靠它判断"已建稿"。 */
  setBv(streamKey: string, bv: string): void {
    const at = this.now();
    this.db.prepare("UPDATE sync_jobs SET bv=?, updatedAt=? WHERE streamKey=?").run(bv, at, streamKey);
  }
  /** Persist the BV and season intent atomically so a kill cannot leave one without the other. */
  setBvAndSeasonState(streamKey: string, bv: string, state: JobRow["seasonState"]): void {
    this.db.prepare("UPDATE sync_jobs SET bv=?, seasonState=?, updatedAt=? WHERE streamKey=?")
      .run(bv, state ?? null, this.now(), streamKey);
  }
  /** Season association state (issue #364); NULL clears it when the feature is off. */
  setSeasonState(streamKey: string, state: JobRow["seasonState"]): void {
    this.db.prepare("UPDATE sync_jobs SET seasonState=?, updatedAt=? WHERE streamKey=?").run(state ?? null, this.now(), streamKey);
  }
  /** 锁定本场产物 stem(不改 state、不写事件)。已有值不覆盖。 */
  setOutputStem(streamKey: string, stem: string): void {
    const existing = this.get(streamKey)?.outputStem?.trim();
    if (existing) return;
    const at = this.now();
    this.db.prepare("UPDATE sync_jobs SET outputStem=?, updatedAt=? WHERE streamKey=?").run(stem, at, streamKey);
  }
  /**
   * 认领「收尾后留存转格式」的派发权(T9b):仅当 `followups` 仍为 NULL 时写入初值并返回 true;
   * 已被认领(含历史派发过的场)→ false。这是「每场只派发一次」的唯一闸门(done 场收尾补跑会重入 runPipeline)。
   * 不改 state、不写事件、**不碰 updatedAt**(跟随状态不该扰动 listRecent 排序与 sweepStale 判定)。
   */
  claimFollowups(streamKey: string, initial: string): boolean {
    const r = this.db.prepare("UPDATE sync_jobs SET followups=? WHERE streamKey=? AND followups IS NULL").run(initial, streamKey);
    return Number(r.changes) > 0;
  }
  /** 覆盖写跟随状态(不碰 updatedAt)。无此 job → 无操作。 */
  setFollowups(streamKey: string, json: string): void {
    this.db.prepare("UPDATE sync_jobs SET followups=? WHERE streamKey=?").run(json, streamKey);
  }
  getFollowups(streamKey: string): string | null {
    const r = this.db.prepare("SELECT followups FROM sync_jobs WHERE streamKey=?").get(streamKey) as { followups?: string | null } | undefined;
    return r?.followups ?? null;
  }
  /**
   * Claim the right to persist the upload plan: writes only while `uploadPlan` is NULL (first writer wins).
   * Must happen before any enqueue so a re-entry reuses the same job ids and generation.
   * Does not touch state, events or `updatedAt`.
   */
  claimUploadPlan(streamKey: string, json: string): boolean {
    const r = this.db.prepare("UPDATE sync_jobs SET uploadPlan=? WHERE streamKey=? AND uploadPlan IS NULL").run(json, streamKey);
    return Number(r.changes) > 0;
  }
  /** Overwrite the plan (recovery moves an order to a new generation). No such job: no-op. */
  setUploadPlan(streamKey: string, json: string): void {
    this.db.prepare("UPDATE sync_jobs SET uploadPlan=? WHERE streamKey=?").run(json, streamKey);
  }
  compareAndSetUploadPlan(streamKey: string, previous: string, next: string): void {
    let expectedJournal: string | null = null;
    let wrote = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.get(streamKey);
      // An identical no-op refresh is allowed after the order was stopped, so read-only observation can keep
      // the journal current. Any actual plan change still requires a non-terminal, non-stopped order.
      if (!row || row.uploadPlan !== previous || row.state === "done"
        || (row.state === "needs_manual" && next !== previous)) throw new Error("Node upload plan changed concurrently");
      const before = JSON.parse(previous) as UploadPlan;
      const after = JSON.parse(next) as UploadPlan;
      expectedJournal = row.uploadJournal ?? null;
      if (before.partProof !== undefined || after.partProof !== undefined) {
        const journal = JSON.parse(row.uploadJournal ?? "null");
        const identity = (plan: UploadPlan): unknown => {
          const { uploadJobIds: _ids, enrollment: _enrollment, ...fixed } = plan;
          return fixed;
        };
        if (!hasPinnedPartProof(before) || !hasPinnedPartProof(after) || after.orderKey !== streamKey
          || !sameUploadEvidence(identity(before), identity(after)) || journal?.version !== 1 || journal.legacy !== false
          || journal.generation !== after.partProof!.journalGeneration || journal.failure !== undefined
          || !Array.isArray(journal.entries) || journal.entries.length !== 0
          || (before.uploadJobIds?.length && !sameUploadEvidence(before.uploadJobIds, after.uploadJobIds))
          || (before.enrollment && (!after.enrollment || !sameUploadEvidence(before.enrollment.jobs, after.enrollment.jobs)
            || (before.enrollment.attempted && !after.enrollment.attempted)
            || before.enrollment.subjects.some(subject => !after.enrollment!.subjects.some(other => sameUploadEvidence(subject, other)))))) {
          throw new Error("Pinned node enrollment authority changed");
        }
      }
      const changed = this.db.prepare("UPDATE sync_jobs SET uploadPlan=? WHERE streamKey=? AND uploadPlan IS ?").run(next, streamKey, previous);
      if (Number(changed.changes) !== 1) throw new Error("Node upload plan CAS failed");
      wrote = true;
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch {}
      const row = this.get(streamKey);
      if (wrote && row?.uploadPlan === next && (row.uploadJournal ?? null) === expectedJournal
        && row.state !== "done" && (row.state !== "needs_manual" || next === previous)) return;
      throw error;
    }
  }
  /** Store the latest queue observation; does not bump updatedAt (the poller's touch owns liveness). */
  setUploadStatus(streamKey: string, json: string): void {
    this.db.prepare("UPDATE sync_jobs SET uploadStatus=? WHERE streamKey=?").run(json, streamKey);
  }
  getUploadPlan(streamKey: string): string | null {
    const r = this.db.prepare("SELECT uploadPlan FROM sync_jobs WHERE streamKey=?").get(streamKey) as { uploadPlan?: string | null } | undefined;
    return r?.uploadPlan ?? null;
  }
  /** Orders that have a queue plan and are not yet terminal in the ledger (the queue poller's work list). */
  listUploadPlans(): Array<{ streamKey: string; state: JobState; uploadPlan: string }> {
    return this.db.prepare("SELECT streamKey, state, uploadPlan FROM sync_jobs WHERE uploadPlan IS NOT NULL AND state NOT IN('done','needs_manual')")
      .all() as unknown as Array<{ streamKey: string; state: JobState; uploadPlan: string }>;
  }
  /**
   * Stopped orders whose node queue is already enrolled. Their plan cannot enqueue anything new, so the
   * poller may still read receipts (observe-only) to keep the journal current; the ledger state never moves.
   */
  listManualUploadPlans(): Array<{ streamKey: string; state: JobState; uploadPlan: string }> {
    return this.db.prepare("SELECT streamKey, state, uploadPlan FROM sync_jobs WHERE uploadPlan IS NOT NULL AND state='needs_manual'")
      .all() as unknown as Array<{ streamKey: string; state: JobState; uploadPlan: string }>;
  }
  /** Refresh `updatedAt` without changing state: proof of life for a running queue-managed order.
   *  The predicate is in the UPDATE itself, so a concurrent stop cannot be touched after it lands. */
  touch(streamKey: string): void {
    this.db.prepare("UPDATE sync_jobs SET updatedAt=? WHERE streamKey=? AND state NOT IN('done','needs_manual')").run(this.now(), streamKey);
  }
  /**
   * 仍有未终结项的场(对账轮询用)。判据 = JSON 里的 `"open":true`(finalize-format 写入,`JSON.stringify` 无空格);
   * 全部终结后写回 `open:false`,于是历史 done 场不会每轮被扫描解析。
   */
  listOpenFollowups(): Array<{ streamKey: string; followups: string }> {
    return this.db.prepare("SELECT streamKey, followups FROM sync_jobs WHERE followups LIKE '%\"open\":true%'")
      .all() as unknown as Array<{ streamKey: string; followups: string }>;
  }
  /** 某 step 的最新事件是否为 done(续跑用:跳过已完成的 append 组)。无该 step 事件 → false。 */
  isStepDone(streamKey: string, step: StepName): boolean {
    const r = this.db
      .prepare("SELECT phase FROM sync_job_steps WHERE streamKey=? AND step=? ORDER BY at DESC, rowid DESC LIMIT 1")
      .get(streamKey, step) as { phase?: string } | undefined;
    return r?.phase === "done";
  }

  /** 分段模式:记录某个分 P(组 + 段号)已成功提交(append 成功即写,续跑据此跳过)。 */
  markPartDone(streamKey: string, groupName: string, partIndex: number): void {
    this.db.prepare(
      "INSERT INTO sync_parts(streamKey,groupName,partIndex,updatedAt) VALUES(?,?,?,?) " +
      "ON CONFLICT(streamKey,groupName,partIndex) DO UPDATE SET updatedAt=excluded.updatedAt",
    ).run(streamKey, groupName, partIndex, this.now());
  }
  /** 分段模式:该组已成功提交的段号集合(续跑跳过它们)。 */
  doneParts(streamKey: string, groupName: string): Set<number> {
    const rows = this.db
      .prepare("SELECT partIndex FROM sync_parts WHERE streamKey=? AND groupName=?")
      .all(streamKey, groupName) as unknown as Array<{ partIndex: number }>;
    return new Set(rows.map((r) => r.partIndex));
  }
  /** 记录/覆盖单节点状态(workflow 执行器 + retryNode 用)。 */
  syncNodeState(
    streamKey: string,
    node: StepName,
    state: NodeStateName,
    opts: { error?: string | null; attempts?: number } = {},
  ): void {
    const row = this.getNodeState(streamKey, node);
    const attempts = opts.attempts ?? ((row?.attempts ?? 0) + (state === "running" ? 1 : 0));
    const at = this.now();
    this.db.prepare(
      `INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)
       ON CONFLICT(streamKey,node) DO UPDATE SET
         state=excluded.state, error=excluded.error, attempts=excluded.attempts, updatedAt=excluded.updatedAt`,
    ).run(streamKey, node, state, opts.error ?? null, attempts, at);
  }
  getNodeState(streamKey: string, node: StepName): NodeStateRow | null {
    const r = this.db.prepare("SELECT * FROM sync_node_states WHERE streamKey=? AND node=?")
      .get(streamKey, node) as unknown as NodeStateRow | undefined;
    return r ?? null;
  }
  getNodeStates(streamKey: string): NodeStateRow[] {
    return this.db.prepare("SELECT * FROM sync_node_states WHERE streamKey=? ORDER BY node ASC")
      .all(streamKey) as unknown as NodeStateRow[];
  }
  /** 某场 failed 节点清单(workflow 失败收口 / reconciler 自动重试判定用)。 */
  getFailedNodes(streamKey: string): NodeStateRow[] {
    return this.db.prepare("SELECT * FROM sync_node_states WHERE streamKey=? AND state='failed'")
      .all(streamKey) as unknown as NodeStateRow[];
  }
  /**
   * 旧 run 回填:没有 sync_node_states 的 job,按 sync_job_steps 最新事件回填。
   * done → done;只有 start 没有 done → failed(错误「上次中断/失败」);bv 已落库 → upload_plain 回填 done。
   * select/pull/merge 等新节点无事件也回填(merge 按事件;其余不臆造)。
   */
  backfillNodeStates(streamKey: string): void {
    if (this.getNodeStates(streamKey).length > 0) return;
    const job = this.get(streamKey);
    const steps = this.getSteps(streamKey);
    const last = new Map<string, { phase: string; at: number }>();
    for (const s of steps) last.set(s.step, { phase: s.phase, at: s.at });
    for (const [step, e] of last) {
      // 前奏不进节点表(UI 仍按 steps 画)。node_upload 与 pull 同为「拉取/处理后上传」的前奏:
      // 回填它 = 给旧 job 造一个可能被 reconciler 当成可重试的节点 —— 而节点侧一旦跑过就可能已建稿,
      // 故与 pull 同口径排除(真正的闸门仍是失败路径写的 upload_plain failed)。
      if (step === "select" || step === "pull" || step === "node_upload") continue;
      const name = step as StepName;
      // A skip is not a failure and not a completion: it carries no node verdict at all.
      if (e.phase === "skipped") continue;
      this.syncNodeState(streamKey, name, e.phase === "done" ? "done" : "failed", {
        error: e.phase === "done" ? undefined : "上次中断/失败",
      });
    }
    if (job?.bv) this.syncNodeState(streamKey, "upload_plain", "done");
  }
  /**
   * 崩溃恢复 sweep:超过 staleMs 的 retrying job / running 节点 → 标 failed(「进程重启中断」),
   * 让 reconciler/UI 可重入。会先回填旧 run 的节点状态,否则升级前的失败 job 没有重跑入口。
   * isStreamActive(可选):本进程正在执行该场 pipeline(长 merge/burn 会超过 staleMs)→
   * 不误杀还在跑的节点;重启后本进程没有该场执行,才按 stale 清理。
   */
  sweepStale(staleMs: number, isStreamActive: (streamKey: string) => boolean = () => false): void {
    const cutoff = this.now() - staleMs;
    for (const job of this.listActive()) {
      this.backfillNodeStates(job.streamKey);
      // 非终态 job 整场卡住(含 running 节点已 failed、job 仍是 merging/uploading 的僵尸态)
      // → 同步 failed,让 reconciler 下一轮重入。本进程正在跑的场(长 merge/burn/上传)不误杀。
      if (job.state !== "failed" && job.updatedAt <= cutoff && !isStreamActive(job.streamKey)) {
        this.setState(job.streamKey, "failed", { error: "进程重启中断" });
      }
    }
    const staleNodes = this.db.prepare(
      "SELECT streamKey FROM sync_node_states WHERE state='running' AND updatedAt<=?",
    ).all(cutoff) as unknown as Array<{ streamKey: string }>;
    const sweptKeys = [...new Set(staleNodes.map((r) => r.streamKey))].filter((k) => {
      if (isStreamActive(k)) return false;
      const job = this.get(k);
      // needs_manual / done 是终态:用户停止后 running 节点可能还没刷盘,sweep 不得改写。
      return job?.state !== "needs_manual" && job?.state !== "done";
    });
    if (sweptKeys.length === 0) return;
    this.db.prepare(
      "UPDATE sync_node_states SET state='failed', error='进程重启中断', updatedAt=? WHERE streamKey IN (" +
      sweptKeys.map(() => "?").join(",") + ") AND state='running'",
    ).run(this.now(), ...sweptKeys);
    // job 级状态同步到 failed:reconciler 只重入 pending/failed。只标 running 节点不更新 job,
    // 会留下 merging/uploading 的僵尸 job 永远跳过(本次线上卡住即此 bug)。
    for (const streamKey of sweptKeys) {
      const job = this.get(streamKey);
      if (job && job.state !== "failed" && job.state !== "needs_manual" && job.state !== "done") {
        this.setState(streamKey, "failed", { error: "进程重启中断" });
      }
    }
  }

  /** runNow 前把 blocked/running 节点拨回 pending,清 error,让 DAG 能再起。 */
  resetActiveNodes(streamKey: string): void {
    for (const row of this.getNodeStates(streamKey)) {
      if (row.state === "blocked" || row.state === "running") {
        this.syncNodeState(streamKey, row.node, "pending", { error: null });
      }
    }
  }
  /** pipeline 抛错时:置 failed + 记 error + fails 自增(供重试上限判定)。 */
  markFailed(streamKey: string, error: string, countsAsFailure = true): boolean {
    return this.transition(streamKey, "failed", `error=?, fails=fails+${countsAsFailure ? 1 : 0}`, [error]);
  }
  /** 某场的状态转换时间线(升序)。 */
  getEvents(streamKey: string): JobEvent[] {
    return this.db.prepare("SELECT * FROM sync_job_events WHERE streamKey=? ORDER BY at ASC, rowid ASC")
      .all(streamKey) as unknown as JobEvent[];
  }
  /** 最近 N 个 job(updatedAt 倒序,Web hub 任务页用)。 */
  listRecent(limit = 20): JobRow[] {
    return this.db.prepare("SELECT * FROM sync_jobs ORDER BY updatedAt DESC LIMIT ?").all(limit) as unknown as JobRow[];
  }
  listActive(): JobRow[] {
    return this.db.prepare("SELECT * FROM sync_jobs WHERE state NOT IN('done','needs_manual')").all() as unknown as JobRow[];
  }
  /** 全部 job key + 开录时间/最后更新时间:给聚类做同日 key 去重,防第二场复用已 done 的 base key。 */
  listKeys(): Array<{ streamKey: string; startMs: number | null; updatedAt: number }> {
    return this.db.prepare("SELECT streamKey, startMs, updatedAt FROM sync_jobs").all() as unknown as Array<{
      streamKey: string;
      startMs: number | null;
      updatedAt: number;
    }>;
  }
  /** 记录某场各节点的选优候选指标(幂等覆盖)。winnerWorkerId 标记哪台胜出。 */
  recordCandidates(
    streamKey: string,
    cands: Array<{ workerId: string; coverage: number; durationSec: number; startMs: number; endMs: number; totalGapSec: number; danmuCount?: number }>,
    winnerWorkerId?: string,
  ): void {
    const now = this.now();
    const stmt = this.db.prepare(
      `INSERT INTO sync_candidates(streamKey,workerId,coverage,durationSec,startMs,endMs,totalGapSec,danmuCount,isWinner,updatedAt)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(streamKey,workerId) DO UPDATE SET
         coverage=excluded.coverage, durationSec=excluded.durationSec,
         startMs=excluded.startMs, endMs=excluded.endMs, totalGapSec=excluded.totalGapSec,
         danmuCount=excluded.danmuCount,
         isWinner=excluded.isWinner, updatedAt=excluded.updatedAt`,
    );
    for (const c of cands) {
      stmt.run(streamKey, c.workerId, c.coverage, c.durationSec, c.startMs, c.endMs, c.totalGapSec, c.danmuCount ?? null,
        c.workerId === winnerWorkerId ? 1 : 0, now);
    }
  }
  /** 取某场的候选明细(复盘用)。 */
  getCandidates(streamKey: string): CandidateRow[] {
    return this.db.prepare("SELECT * FROM sync_candidates WHERE streamKey=? ORDER BY isWinner DESC, coverage DESC")
      .all(streamKey) as unknown as CandidateRow[];
  }
  close(): void { this.db.close(); }
}
