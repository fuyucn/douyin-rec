/**
 * proc-queue/store.ts — 每节点持久任务表 `ProcQueueStore`(plans/036 §2.3)。
 *
 * `<root>/db/drec.db`(`node:sqlite`,WAL + busy_timeout)。**任何进程首开只建第一代 schema**
 * (`PRAGMA user_version=1` + 当前 DDL,包在 `BEGIN IMMEDIATE` 内;旧库直接拒绝)。
 * 多进程同时首开:首次切 WAL 需排他锁,busy_timeout 对它不生效(直接报 `database is locked`),
 * 故 `PRAGMA journal_mode=WAL` 单独带退避重试(`initWal`);test/proc-queue/store-multiproc.test.ts 用真进程钉住。
 * 全部写操作是同步的、单条 `BEGIN IMMEDIATE` 事务 → 跨进程(serve / record)互斥靠 sqlite 文件锁。
 *
 * 只经 core 的状态机(`canTransition` / `cancelOutcome`)判迁移合法性,不自造第二套;不 import 任何处理器、
 * 不扫目录(只 `stat` 回填文件标识)。
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertJobInvariants, canTransition, cancelOutcome, jobIdOf,
  PART_KINDS, type PartCtx,
  type EnqueueResult, type JobState, type ProcessJob, type TransitionReason, type UploadProgress,
  type UploadTargetState,
  advancePartReceipt, archivePrefixHash, decodePartReceipt, interruptedObservationActiveMs, qualifyObservedPart,
  type ArchiveRef, type ArchiveWriteFence, type ObservationPolicy, type ObservedPartReceipt,
  type PartReceipt, type PartReceiptRead, type PartSubject, type PreparedPartReceipt, type PartMemberMetadata,
  type ReceiptTransition, type SealedSource, type SubmittedPartReceipt,
  validRollingManifest, rollingSidecarPathOf, type RollingOrderManifest, type RollingOrderStatus, type RollingSource,
} from "@drec/core";
import { migrateSchema } from "./schema.js";
import { ProcLeaseStore } from "./lease.js";
import { nodeDbPath } from "@drec/core";

const WAL_RETRIES = 200;

/** Legacy rows predate the target axis; the queue never branches on the value. */
const LEGACY_TARGET_ID = "bilibili";

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `<dataRoot>/db/drec.db`。路径单点(app/orchestrator/cli 都经它,不各拼一份)。 */
export function procQueueDbPath(dataRoot: string): string {
  return nodeDbPath(dataRoot);
}

/** logicalKey 以此结尾 = 派发方不知道文件标识,由执行节点 enqueue 时对 `inputs[0]` stat 回填 `${ino}-${size}`。 */
export const FILE_TAG_PLACEHOLDER = "@";

/**
 * `${ino}-${size}`。用 bigint stat:64 位 inode(xfs/btrfs 大盘)可能超 2^53,Number 会丢精度(N8)。
 * 文件不存在 / 不可读 → 抛错。
 */
export function fileTagOf(path: string, stat: typeof statSync = statSync): string {
  const st = stat(path, { bigint: true });
  return `${String(st.ino)}-${String(st.size)}`;
}

export { LEASE_MS } from "./lease-types.js";
import { LEASE_MS } from "./lease-types.js";
import type { LeaseRow } from "./lease-types.js";
export const GC_RETAIN_MS = 7 * 24 * 3600_000;

export interface PartClaim {
  owner: string;
  attempts: number;
  expectedRevision: number;
}

export interface PartReceiptEnrollment {
  subject: PartSubject;
  policy: ObservationPolicy | null;
}

function sourceStillSealed(source: SealedSource): boolean {
  try {
    const path = relative(source.root, source.path);
    if (isAbsolute(path) || path === ".." || path.startsWith("../") || path.startsWith("..\\")
      || realpathSync(source.path) !== source.path || realpathSync(source.root) !== source.root) return false;
    const file = lstatSync(source.path), root = lstatSync(source.root);
    return file.isFile() && root.isDirectory() && file.dev === source.fp.dev && file.ino === source.fp.ino
      && file.size === source.fp.size && file.mtimeMs === source.fp.mtimeMs
      && Number.isFinite(source.ctimeMs) && file.ctimeMs === source.ctimeMs
      && root.dev === source.rootDev && root.ino === source.rootIno;
  } catch { return false; }
}

function receiptMatchesJob(receipt: PartReceipt, job: ProcessJob): boolean {
  const subject = receipt.subject, origin = subject.origin;
  return job.kind === PART_KINDS.upload && subject.jobId === job.jobId
    && origin.orderKey === job.orderKey && subject.index === job.seq
    && (origin.kind === "hub" ? origin.planGeneration : origin.generation) === job.generation
    && job.inputs.length === 1 && subject.source.path === job.inputs[0]
    && (job.owner.streamKey === undefined || job.owner.streamKey === origin.orderKey);
}

function receiptArchive(receipt: PartReceipt): ArchiveRef | null {
  if (receipt.stage !== "submitted") return receipt.stage === "rejected" ? receipt.intent.archive : null;
  if (receipt.observation.state === "observed") return receipt.observation.ref;
  return receipt.submission.state === "accepted" ? receipt.submission.ref : receipt.intent.archive;
}

function samePartOrigin(left: PartSubject, right: PartSubject): boolean {
  return isDeepStrictEqual(left.origin, right.origin) && isDeepStrictEqual(left.account, right.account);
}

/** 任务行(契约字段 + 执行态)。 */
export interface ProcJobRecord extends ProcessJob {
  partReceipt: PartReceiptRead;
  state: JobState;
  attempts: number;
  claimedBy: string | null;
  /** 曾经被认领过(只增不减;`cancelIfUnclaimed` 的判据 —— attempts 会因关停回退而不可靠)。 */
  everClaimed: boolean;
  cancelRequested: boolean;
  /** done 时的实际产物。 */
  resultOutputs: string[] | null;
  note: string | null;
  error: string | null;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  notBefore: number | null;
  orderKey: string | null;
  seq: number | null;
  step: string | null;
  bv: string | null;
  seasonState: "pending" | "done" | "failed" | null;
  /** Opaque target checkpoint (plans/049 §6); bv / seasonState are its legacy mirror. */
  targetState: UploadTargetState | null;
  childPid: number | null;
  childPidStartedAt: string | null;
  prepJobId: string | null;
  /** Latest byte progress reported by the processor (display only). */
  progress: UploadProgress | null;
}

/** Merge one field into the checkpoint; unknown fields are dropped, never guessed. */
function mergeTarget(
  cur: UploadTargetState | null,
  patch: { archiveId: string; season?: "pending" | "done" | "failed" | null; parts?: number },
): UploadTargetState {
  const next: UploadTargetState = {
    targetId: cur?.targetId ?? LEGACY_TARGET_ID,
    archiveId: patch.archiveId,
  };
  const season = patch.season !== undefined ? patch.season : cur?.season;
  if (season !== undefined) next.season = season;
  const parts = patch.parts !== undefined ? patch.parts : cur?.parts;
  if (parts !== undefined) next.parts = parts;
  return next;
}

export type { LeaseRow } from "./lease-types.js";

/** A batch was rejected and rolled back; `results` lists earlier entries plus the failure. */
export class BatchRejected extends Error {
  constructor(message: string, readonly results: EnqueueResult[]) { super(message); this.name = "BatchRejected"; }
}

export type FinishOutcome =
  | { state: "done"; outputs: string[]; note?: string }
  | { state: "failed"; error: string }
  | { state: "uncertain"; error: string }
  | { state: "reconciling"; error: string; reason: "reconcile-start" }
  | { state: "skipped"; error?: string; reason: "skip-hub-owned" | "skip-source-gone" }
  /** 取消落点经 `cancelOutcome(kind, hasIntent)`;第一期无 intent 概念,hasIntent 缺省 false。 */
  | { state: "cancelled"; hasIntent?: boolean; error?: string };

/** Atomic "finish one row and enqueue its successor" receipt (plan 046 PR1). */
export interface ChainJob {
  logicalKey: string;
  generation: number;
  ctx: PartCtx;
  owner: { taskId?: number; streamKey?: string };
  /** Optional fault-injection seam for tests; production callers omit it. */
  beforeInsert?: () => void;
}

export type CompleteAndChainResult =
  | { ok: true; nextJobId: string; chained: boolean }
  | { ok: false; error: string };

/** Explicit PR3 settlement outcomes; each reason is re-checked against canTransition inside the write transaction. */
export type ReconcileOutcome = "yes" | "no" | "unknown" | "timeout";

export interface ReconcileSettleContext {
  /** Explicit opt-in after a measured settle window exists; default false maps "no" to "unknown". */
  allowResend?: boolean;
  bv?: string;
  note?: string;
  error?: string;
}

export interface ProcQueueStoreOpts {
  now?: () => number;
  /** pid 是否存活(测试可注入);默认 `process.kill(pid, 0)`。仅用于提前接管,过期才是权威。 */
  isPidAlive?: (pid: number) => boolean;
  log?: (m: string) => void;
  /** sqlite busy_timeout(默认 5000ms;测试可调小以快速观察锁冲突)。 */
  busyTimeoutMs?: number;
  /** 只读打开:不建目录、不切 WAL、不建表、只读连接;库/表缺失时查询抛错由调用方兜。 */
  readOnly?: boolean;
}

const defaultPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // 存在但无权限 = 活着
  }
};

type Row = Record<string, unknown>;

function toRecord(r: Row): ProcJobRecord {
  const outputs = r.outputs == null ? undefined : (JSON.parse(String(r.outputs)) as string[]);
  const target = parseTargetState(r.targetState);
  const legacySeason = r.seasonState === "pending" || r.seasonState === "done" || r.seasonState === "failed"
    ? r.seasonState
    : null;
  const rec: ProcJobRecord = {
    partReceipt: decodePartReceipt(r.partReceipt),
    jobId: String(r.jobId),
    kind: String(r.kind),
    logicalKey: String(r.logicalKey),
    generation: Number(r.generation),
    inputs: JSON.parse(String(r.inputs)) as string[],
    params: JSON.parse(String(r.params)) as Record<string, unknown>,
    replaceInputs: Number(r.replaceInputs) === 1,
    owner: {
      ...(r.ownerTaskId != null ? { taskId: Number(r.ownerTaskId) } : {}),
      ...(r.ownerStreamKey != null ? { streamKey: String(r.ownerStreamKey) } : {}),
    },
    createdAt: Number(r.createdAt),
    state: String(r.state) as JobState,
    attempts: Number(r.attempts),
    claimedBy: r.claimedBy == null ? null : String(r.claimedBy),
    everClaimed: Number(r.everClaimed) === 1,
    cancelRequested: Number(r.cancelRequested) === 1,
    resultOutputs: r.resultOutputs == null ? null : (JSON.parse(String(r.resultOutputs)) as string[]),
    note: r.note == null ? null : String(r.note),
    error: r.error == null ? null : String(r.error),
    updatedAt: Number(r.updatedAt),
    startedAt: r.startedAt == null ? null : Number(r.startedAt),
    finishedAt: r.finishedAt == null ? null : Number(r.finishedAt),
    notBefore: r.notBefore == null ? null : Number(r.notBefore),
    orderKey: r.orderKey == null ? null : String(r.orderKey),
    seq: r.seq == null ? null : Number(r.seq),
    step: r.step == null ? null : String(r.step),
    bv: target?.archiveId ?? (r.bv == null ? null : String(r.bv)),
    seasonState: target && target.season !== undefined ? target.season : legacySeason,
    targetState: target,
    childPid: r.childPid == null ? null : Number(r.childPid),
    childPidStartedAt: r.childPidStartedAt == null ? null : String(r.childPidStartedAt),
    prepJobId: r.prepJobId == null ? null : String(r.prepJobId),
    progress: parseProgress(r.progress),
  };
  if (outputs) rec.outputs = outputs;
  return rec;
}

/** Display-only JSON: anything malformed reads as "no progress", never as an error. */
function parseProgress(raw: unknown): UploadProgress | null {
  if (raw == null) return null;
  try {
    const p = JSON.parse(String(raw)) as Partial<UploadProgress>;
    const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
    if (!num(p.doneBytes) || !num(p.totalBytes) || !num(p.at)) return null;
    return { doneBytes: p.doneBytes, totalBytes: p.totalBytes, bps: num(p.bps) ? p.bps : null, at: p.at };
  } catch { return null; }
}

/**
 * Parse the opaque checkpoint. Anything malformed reads as "no checkpoint" so the legacy columns
 * stay authoritative and a corrupted blob can never fail a queue read (plans/049 §6.2).
 */
function parseTargetState(raw: unknown): UploadTargetState | null {
  if (raw == null) return null;
  try {
    const t = JSON.parse(String(raw)) as Partial<UploadTargetState>;
    if (typeof t.targetId !== "string" || t.targetId === "") return null;
    if (typeof t.archiveId !== "string" || t.archiveId === "") return null;
    const out: UploadTargetState = { targetId: t.targetId, archiveId: t.archiveId };
    if (typeof t.parts === "number" && Number.isFinite(t.parts) && t.parts >= 0) out.parts = Math.floor(t.parts);
    if (t.season === "pending" || t.season === "done" || t.season === "failed" || t.season === null) out.season = t.season;
    return out;
  } catch {
    return null;
  }
}

function toLease(r: Row): LeaseRow {
  return {
    kind: String(r.kind), owner: String(r.owner), pid: Number(r.pid),
    heartbeatAt: Number(r.heartbeatAt), expiresAt: Number(r.expiresAt),
    handoverRequested: Number(r.handoverRequested) === 1,
  };
}

export interface ListFilter {
  kind?: string;
  state?: JobState;
  ownerTaskId?: number;
  limit?: number;
}

export class ProcQueueStore {
  private readonly db: DatabaseSync;
  private readonly leases!: ProcLeaseStore;
  private readonly now: () => number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly log?: (m: string) => void;
  private hasTargetState = false;
  private hasPartReceipt = false;
  private hasUploadTombstones = false;

  constructor(readonly dbPath: string, opts: ProcQueueStoreOpts = {}) {
    this.now = opts.now ?? Date.now;
    this.isPidAlive = opts.isPidAlive ?? defaultPidAlive;
    this.log = opts.log;
    if (opts.readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      this.db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs ?? 5000}`);
      this.leases = new ProcLeaseStore(this.db, { now: this.now, isPidAlive: this.isPidAlive });
      this.hasPartReceipt = (this.db.prepare("PRAGMA table_info(proc_jobs)").all() as Row[]).some(row => row.name === "partReceipt");
      this.hasUploadTombstones = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proc_upload_tombstones'").get();
      return;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs ?? 5000}`);
      // Validate/refuse an old database before switching its journal mode.
      this.migrate();
      this.initWal();
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
    this.leases = new ProcLeaseStore(this.db, { now: this.now, isPidAlive: this.isPidAlive });
  }

  /**
   * 切 WAL(幂等)。已是 WAL 直接返回;否则退避重试 `locked/busy`:并发首开时 busy_timeout 对
   * journal_mode 切换不生效,不重试会让后到的进程直接抛 `database is locked`(F3 实测 2 进程 43% 失败)。
   */
  private initWal(): void {
    for (let i = 0; ; i++) {
      try {
        const cur = (this.db.prepare("PRAGMA journal_mode").get() as Row).journal_mode;
        if (String(cur).toLowerCase() === "wal") return;
        this.db.exec("PRAGMA journal_mode=WAL");
        return;
      } catch (e) {
        if (i >= WAL_RETRIES || !/locked|busy/i.test((e as Error).message)) throw e;
        sleepSync(5 + Math.random() * 25);
      }
    }
  }

  /** Create the first queue schema. Failure closes the store; it never falls back to old columns. */
  private migrate(): void {
    migrateSchema(this.db, this.dbPath);
    this.hasTargetState = true;
    this.hasPartReceipt = true;
    this.hasUploadTombstones = true;
  }

  /** `BEGIN IMMEDIATE` 事务;抛错回滚并重抛。 */
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
      throw e;
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }

  // ───────────────────────── 读 ─────────────────────────

  get(jobId: string): ProcJobRecord | null {
    const r = this.db.prepare("SELECT * FROM proc_jobs WHERE jobId=?").get(jobId) as Row | undefined;
    return r ? toRecord(r) : null;
  }

  list(f: ListFilter = {}): ProcJobRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (f.kind !== undefined) { where.push("kind=?"); args.push(f.kind); }
    if (f.state !== undefined) { where.push("state=?"); args.push(f.state); }
    if (f.ownerTaskId !== undefined) { where.push("ownerTaskId=?"); args.push(f.ownerTaskId); }
    const sql = `SELECT * FROM proc_jobs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY createdAt, rowid LIMIT ?`;
    args.push(f.limit ?? 1000);
    return (this.db.prepare(sql).all(...args) as Row[]).map(toRecord);
  }

  /** Lightweight per-tick scan for non-terminal reconciliation rows; claim() intentionally does not see them. */
  listReconciling(limit = 100): ProcJobRecord[] {
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE state='reconciling' ORDER BY updatedAt, rowid LIMIT ?")
      .all(limit) as Row[]).map(toRecord);
  }

  /** 各 kind 的 running / pending 计数(只含有行的 kind)。 */
  active(): { running: Record<string, number>; pending: Record<string, number> } {
    const out = { running: {} as Record<string, number>, pending: {} as Record<string, number> };
    const rows = this.db
      .prepare("SELECT kind, state, COUNT(*) AS n FROM proc_jobs WHERE state IN ('running','pending') GROUP BY kind, state")
      .all() as Row[];
    for (const r of rows) out[String(r.state) as "running" | "pending"][String(r.kind)] = Number(r.n);
    return out;
  }

  private retiredUploadConflict(job: ProcessJob, logicalKey: string, enrolling = false): string | null {
    if (job.kind !== PART_KINDS.upload) return null;
    if (!this.hasUploadTombstones) return "Upload replay protection is unavailable; preserve history for manual review";
    if (this.db.prepare("SELECT 1 FROM proc_upload_tombstones WHERE jobId=? OR logicalKey=? OR (orderKey=? AND seq=?) LIMIT 1")
      .get(jobIdOf(job.kind, logicalKey, job.generation), logicalKey, job.orderKey ?? null, job.seq ?? null))
      return "Retired upload identity cannot be re-enqueued or upgraded; source retained";
    if (enrolling && job.orderKey && this.db.prepare("SELECT 1 FROM proc_upload_tombstones WHERE orderKey=? LIMIT 1").get(job.orderKey))
      return "Historical upload order cannot acquire new qualified proof; manual review required";
    return null;
  }

  /** Next generation includes compact upload identity history, never permission to replay it. */
  nextGeneration(kind: string, logicalKey: string): number {
    const r = this.db
      .prepare("SELECT MAX(generation) AS g FROM proc_jobs WHERE kind=? AND logicalKey=?")
      .get(kind, logicalKey) as Row;
    const retired = kind === PART_KINDS.upload && this.hasUploadTombstones
      ? this.db.prepare("SELECT MAX(generation) AS g FROM proc_upload_tombstones WHERE logicalKey=?").get(logicalKey) as Row : undefined;
    return Math.max(Number(r.g ?? 0), Number(retired?.g ?? 0)) + 1;
  }

  /** Generation used by a live order; 1 when no rows exist. Unlike nextGeneration, repeated calls stay stable. */
  currentOrderGeneration(orderKey: string): number {
    const r = this.db
      .prepare("SELECT MAX(generation) AS g FROM proc_jobs WHERE orderKey=?")
      .get(orderKey) as Row;
    const retired = this.hasUploadTombstones
      ? this.db.prepare("SELECT MAX(generation) AS g FROM proc_upload_tombstones WHERE orderKey=?").get(orderKey) as Row : undefined;
    return Math.max(1, Number(r.g ?? 0), Number(retired?.g ?? 0));
  }

  // ───────────────────────── 入队 ─────────────────────────

  rollingOrder(orderKey: string): RollingOrderStatus | null {
    if (this.db.isTransaction) return this.readRollingOrder(orderKey);
    this.db.exec("BEGIN");
    try {
      const status = this.readRollingOrder(orderKey);
      this.db.exec("COMMIT");
      return status;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private readRollingOrder(orderKey: string): RollingOrderStatus | null {
    const available = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proc_rolling_orders'").get();
    if (!available) return null;
    const row = this.db.prepare("SELECT manifest FROM proc_rolling_orders WHERE orderKey=?").get(orderKey) as Row | undefined;
    if (!row) return null;
    const manifest = JSON.parse(String(row.manifest)) as RollingOrderManifest;
    if (!validRollingManifest(manifest) || manifest.orderKey !== orderKey) throw new Error("Rolling manifest is unreadable; manual review required");
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM proc_jobs WHERE orderKey=? AND kind=?").get(orderKey, PART_KINDS.upload) as Row;
    if (Number(count.n) !== manifest.sources.filter(source => source.jobId).length) throw new Error("Rolling order has untracked writers; manual review required");
    const parts = manifest.sources.filter(source => source.jobId).map(source => {
      const part = this.get(source.jobId!);
      return { jobId: source.jobId!, state: part?.state ?? "missing",
        ...(part?.partReceipt.kind === "qualified" ? { receipt: part.partReceipt.receipt } : {}) };
    });
    return { manifest, parts };
  }

  enqueueRollingSource(source: RollingSource, orderKey: string, allowedRoots: readonly string[],
    prepare?: (seq: number, generation: number, existing?: ProcJobRecord) => { job: ProcessJob; enrollment: PartReceiptEnrollment }): string {
    return this.tx(() => {
      if (!orderKey || !isAbsolute(source.file) || source.session !== rollingSidecarPathOf(source.file)
        || !Number.isSafeInteger(source.index) || source.index < 0 || source.jobId || source.seq || source.subject)
        throw new Error("Invalid rolling source identity");
      const old = this.rollingOrder(orderKey);
      const prior = old?.manifest.sources.find(entry => entry.file === source.file);
      if (prior) {
        if (prior.session !== source.session || prior.index !== source.index || !!prior.jobId !== !!prepare) throw new Error("Rolling source identity changed");
        if (!prior.jobId) return "skipped";
        const existing = this.get(prior.jobId);
        if (!existing || existing.partReceipt.kind !== "qualified") throw new Error("Rolling source receipt is missing");
        const checked = prepare!(prior.seq!, existing.generation, existing);
        if (!isDeepStrictEqual(checked.enrollment.subject, prior.subject)) throw new Error("Rolling source proof changed");
        return existing.state;
      }
      if (old?.manifest.closed || old?.manifest.sealedSessions.includes(source.session)) throw new Error("Rolling session is already sealed");
      if (old?.manifest.sources.some(entry => entry.session !== source.session && !old.manifest.sealedSessions.includes(entry.session)))
        throw new Error("Rolling predecessor has unadmitted tail; preserve source and retry later");
      const generation = this.currentOrderGeneration(orderKey);
      if (!old && (this.db.prepare("SELECT 1 FROM proc_jobs WHERE orderKey=? LIMIT 1").get(orderKey)
        || this.db.prepare("SELECT 1 FROM proc_upload_tombstones WHERE orderKey=? LIMIT 1").get(orderKey))) throw new Error("Legacy rolling order requires manual review");
      const manifest: RollingOrderManifest = old?.manifest ?? { v: 1, orderKey, generation, revision: 0, sources: [], sealedSessions: [], closed: false };
      if (manifest.generation !== generation) throw new Error("Rolling generation changed");
      const expectedIndex = manifest.sources.filter(entry => entry.session === source.session).length;
      if (source.index !== expectedIndex) throw new Error("Rolling source order has a gap; preserve source");
      let state = "skipped";
      if (prepare) {
        const seq = manifest.sources.filter(entry => entry.jobId).length + 1;
        const { job, enrollment } = prepare(seq, generation);
        assertJobInvariants(job, { allowedRoots });
        if (job.kind !== PART_KINDS.upload || job.params.partWorkflow !== "rolling" || job.orderKey !== orderKey
          || job.seq !== seq || job.generation !== generation || job.inputs[0] !== source.file) throw new Error("Rolling enrollment identity mismatch");
        const first = manifest.sources.find(entry => entry.jobId);
        if (first?.jobId) {
          const pinned = this.get(first.jobId);
          if (!pinned || pinned.partReceipt.kind !== "qualified" || !isDeepStrictEqual(pinned.partReceipt.receipt.subject.account, enrollment.subject.account)
            || !isDeepStrictEqual(pinned.params.observationPolicy, job.params.observationPolicy)) throw new Error("Rolling account or observation policy changed");
          for (const key of ["cookies", "title", "tid", "tag", "desc", "public", "seasonSectionId", "partTitleTemplate", "titleCtx"])
            if (!isDeepStrictEqual(pinned.params[key], job.params[key])) throw new Error("Rolling metadata changed");
        }
        const result = this.enqueueTx(job, job.logicalKey, enrollment);
        if (result.state !== "pending") throw new Error(result.error ?? "Rolling admission rejected");
        source = { ...source, jobId: job.jobId, seq, subject: enrollment.subject };
        state = result.state;
      } else {
        const root = allowedRoots.find(candidate => {
          const suffix = relative(candidate, source.file);
          return suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix);
        });
        if (!root || !lstatSync(source.file).isFile() || realpathSync(source.file) !== source.file) throw new Error("Skipped rolling source is not sealed");
      }
      manifest.sources.push(source);
      manifest.revision++;
      this.db.prepare("INSERT INTO proc_rolling_orders(orderKey,manifest) VALUES (?,?) ON CONFLICT(orderKey) DO UPDATE SET manifest=excluded.manifest")
        .run(orderKey, JSON.stringify(manifest));
      return state;
    });
  }

  sealRollingSession(orderKey: string, session: string, files: readonly string[], broadcastEnded: boolean): void {
    this.tx(() => {
      const status = this.rollingOrder(orderKey);
      if (!status) throw new Error("Rolling order has no admitted sources");
      const manifest = status.manifest;
      const admitted = manifest.sources.filter(source => source.session === session).map(source => source.file);
      if (admitted.length === 0 || new Set(files).size !== files.length || files.length !== admitted.length
        || files.some(file => !admitted.includes(file))) throw new Error("Rolling session has unadmitted sources");
      if (manifest.closed || (manifest.sealedSessions.includes(session) && !broadcastEnded)) return;
      if (!manifest.sealedSessions.includes(session)) manifest.sealedSessions.push(session);
      if (broadcastEnded) {
        if (manifest.sources.some(source => !manifest.sealedSessions.includes(source.session))) throw new Error("Rolling predecessor session is not sealed");
        manifest.closed = true;
      }
      manifest.revision++;
      this.db.prepare("UPDATE proc_rolling_orders SET manifest=? WHERE orderKey=?").run(JSON.stringify(manifest), orderKey);
    });
  }

  /**
   * 幂等入队。`allowedRoots` 必传(fail-closed):违反契约 → `rejected`(不抛)。
   * 顺序:契约校验 → stat `inputs[0]`(失败 → `rejected`)→ 回填 fileTag(logicalKey 以 `@` 结尾时)→
   * 同 jobId 已存在:done 且产物缺失 → `stale`(附 `nextGeneration`);否则原样回报现态,**不改任何行**。
   * 返回的 `jobId` 是回填后的最终 id。
   */
  enqueue(job: ProcessJob, opts: { allowedRoots: readonly string[]; partReceipt?: PartReceiptEnrollment }): EnqueueResult {
    try {
      assertJobInvariants(job, { allowedRoots: opts.allowedRoots });
    } catch (e) {
      return { jobId: job.jobId, state: "rejected", error: (e as Error).message };
    }
    let tag: string;
    try {
      tag = fileTagOf(job.inputs[0]);
    } catch (e) {
      return { jobId: job.jobId, state: "rejected", error: `inputs[0] cannot be stat-ed: ${(e as Error).message}` };
    }
    const logicalKey = job.logicalKey.endsWith(FILE_TAG_PLACEHOLDER) ? `${job.logicalKey}${tag}` : job.logicalKey;
    return this.tx(() => this.enqueueTx(job, logicalKey, opts.partReceipt));
  }

  /**
   * plan 046 PR7: write a terminal skipped(hub-owned) history row at seal time. It is never claimable
   * and never chains cleanup; repeated calls are idempotent. Any existing non-skipped row is left
   * untouched (a real upload row must not be converted into a skip).
   */
  enqueueSkipped(job: ProcessJob, opts: { allowedRoots: readonly string[]; reason?: "skip-hub-owned" }): EnqueueResult {
    return this.enqueueTerminalSkip(job, opts);
  }

  /** Plan 046 PR6: empty/discarded sealed parts keep a skipped placeholder so seq never gaps. */
  enqueueSourceGone(job: ProcessJob, opts: { allowedRoots: readonly string[] }): EnqueueResult {
    return this.enqueueTerminalSkip(job, { ...opts, reason: "skip-source-gone" });
  }

  importConfirmedPart(
    job: ProcessJob,
    opts: { allowedRoots: readonly string[]; bv: string; cleanupJob?: ProcessJob },
  ): EnqueueResult {
    try {
      assertJobInvariants(job, { allowedRoots: opts.allowedRoots });
    } catch (e) {
      return { jobId: job.jobId, state: "rejected", error: (e as Error).message };
    }
    return {
      jobId: job.jobId, state: "rejected",
      error: "Legacy confirmation has no qualified per-part observation; preserve source and history for manual review",
    };
  }

  private enqueueTerminalSkip(
    job: ProcessJob,
    opts: { allowedRoots: readonly string[]; reason?: "skip-hub-owned" | "skip-source-gone" },
  ): EnqueueResult {
    try {
      assertJobInvariants(job, { allowedRoots: opts.allowedRoots });
    } catch (e) {
      return { jobId: job.jobId, state: "rejected", error: (e as Error).message };
    }
    let tag: string;
    try {
      tag = fileTagOf(job.inputs[0]);
    } catch (e) {
      return { jobId: job.jobId, state: "rejected", error: "inputs[0] cannot be stat-ed: " + (e as Error).message };
    }
    const logicalKey = job.logicalKey.endsWith(FILE_TAG_PLACEHOLDER) ? job.logicalKey + tag : job.logicalKey;
    const jobId = jobIdOf(job.kind, logicalKey, job.generation);
    return this.tx(() => {
      const retired = this.retiredUploadConflict(job, logicalKey);
      if (retired) return { jobId, state: "rejected", error: retired };
      const existing = this.get(jobId);
      if (existing) {
        if (existing.state === "skipped") return { jobId, state: "skipped" };
        return {
          jobId, state: "rejected", error: "已存在且 state=" + existing.state + "(需人工处理)",
          existingState: existing.state as Exclude<JobState, "pending" | "running" | "done">,
        };
      }
      const t = this.now();
      this.db.prepare(
        "INSERT INTO proc_jobs(jobId, kind, logicalKey, generation, state, inputs, outputs, params, replaceInputs, " +
        "ownerTaskId, ownerStreamKey, createdAt, updatedAt, finishedAt, error, orderKey, seq, notBefore, prepJobId) " +
        "VALUES(?, ?, ?, ?, 'skipped', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        jobId, job.kind, logicalKey, job.generation, JSON.stringify(job.inputs),
        job.outputs ? JSON.stringify(job.outputs) : null, JSON.stringify(job.params), job.replaceInputs ? 1 : 0,
        job.owner.taskId ?? null, job.owner.streamKey ?? null, t, t, t,
        opts.reason ?? "skip-hub-owned", job.orderKey ?? null, job.seq ?? null, job.notBefore ?? null, job.prepJobId ?? null,
      );
      return { jobId, state: "skipped" };
    });
  }

  private enqueueTx(job: ProcessJob, logicalKey: string, enrollment?: PartReceiptEnrollment): EnqueueResult {
    const jobId = jobIdOf(job.kind, logicalKey, job.generation);
    const retired = this.retiredUploadConflict(job, logicalKey, enrollment !== undefined);
    if (retired) return { jobId, state: "rejected", error: retired };
    const existing = this.get(jobId);
    if (existing) {
      if (enrollment || existing.partReceipt.kind !== "legacy-or-missing") {
        if (existing.partReceipt.kind !== "qualified"
          || !isDeepStrictEqual(existing.inputs, job.inputs) || !isDeepStrictEqual(existing.owner, job.owner)
          || !isDeepStrictEqual(existing.params, job.params) || existing.orderKey !== (job.orderKey ?? null)
          || existing.seq !== (job.seq ?? null)
          || (enrollment && (!isDeepStrictEqual(existing.partReceipt.receipt.subject, enrollment.subject)
            || !isDeepStrictEqual(existing.partReceipt.receipt.policy, enrollment.policy)))) {
          return { jobId, state: "rejected", error: "Protected receipt enrollment conflicts or legacy proof is missing" };
        }
        if ((existing.partReceipt.receipt.stage === "queued" || existing.partReceipt.receipt.stage === "prepared")
          && !sourceStillSealed(existing.partReceipt.receipt.subject.source))
          return { jobId, state: "rejected", error: "Protected enrolled source changed; original proof retained" };
        if (existing.state === "pending" || existing.state === "running" || existing.state === "reconciling" || existing.state === "done") {
          return { jobId, state: existing.state, partReceipt: existing.partReceipt.receipt };
        }
      }
      switch (existing.state) {
        case "pending": return { jobId, state: "pending" };
        case "running":
        case "reconciling": return { jobId, state: existing.state };
        case "done": {
          const targets = existing.resultOutputs ?? existing.outputs ?? [];
          if (targets.some((p) => !existsSync(p))) {
            return { jobId, state: "stale", nextGeneration: this.nextGeneration(job.kind, logicalKey) };
          }
          return { jobId, state: "done" };
        }
        default:
          // failed / uncertain / cancelled / skipped / reconciling: never revive implicitly.
          return {
            jobId, state: "rejected", error: `已存在且 state=${existing.state}(需人工处理)`,
            existingState: existing.state as Exclude<JobState, "pending" | "running" | "done">,
          };
      }
    }
    let receipt: PartReceipt | undefined;
    if (enrollment) {
      if (!this.hasPartReceipt) throw new Error("Qualified part receipt storage is unavailable");
      if (this.db.prepare("SELECT 1 FROM proc_jobs WHERE kind=? AND orderKey=? AND generation<>? AND partReceipt IS NOT NULL LIMIT 1")
        .get(PART_KINDS.upload, job.orderKey ?? null, job.generation)) throw new Error("Protected order generation cannot be replaced automatically");
      const decoded = decodePartReceipt({ version: 1, revision: 1, stage: "queued", subject: enrollment.subject, policy: enrollment.policy });
      if (decoded.kind !== "qualified" || !receiptMatchesJob(decoded.receipt, { ...job, jobId })
        || !sourceStillSealed(decoded.receipt.subject.source)) throw new Error("Invalid sealed part enrollment");
      receipt = decoded.receipt;
    }
    const t = this.now();
    this.db.prepare(
      `INSERT INTO proc_jobs(jobId, kind, logicalKey, generation, state, inputs, outputs, params, replaceInputs,
         ownerTaskId, ownerStreamKey, createdAt, updatedAt, orderKey, seq, notBefore, prepJobId)
       VALUES(?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      jobId, job.kind, logicalKey, job.generation, JSON.stringify(job.inputs),
      job.outputs ? JSON.stringify(job.outputs) : null, JSON.stringify(job.params), job.replaceInputs ? 1 : 0,
      job.owner.taskId ?? null, job.owner.streamKey ?? null, t, t,
      job.orderKey ?? null, job.seq ?? null, job.notBefore ?? null, job.prepJobId ?? null,
    );
    if (receipt) this.db.prepare("UPDATE proc_jobs SET partReceipt=? WHERE jobId=?").run(JSON.stringify(receipt), jobId);
    return { jobId, state: "pending", ...(receipt ? { partReceipt: receipt } : {}) };
  }

  private insertPendingTx(job: ProcessJob, jobId: string): void {
    const retired = this.retiredUploadConflict(job, job.logicalKey);
    if (retired) throw new Error(retired);
    const t = this.now();
    this.db.prepare(
      `INSERT INTO proc_jobs(jobId, kind, logicalKey, generation, state, inputs, outputs, params, replaceInputs,
         ownerTaskId, ownerStreamKey, createdAt, updatedAt, orderKey, seq, notBefore, prepJobId)
       VALUES(?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      jobId, job.kind, job.logicalKey, job.generation, JSON.stringify(job.inputs),
      job.outputs ? JSON.stringify(job.outputs) : null, JSON.stringify(job.params), job.replaceInputs ? 1 : 0,
      job.owner.taskId ?? null, job.owner.streamKey ?? null, t, t,
      job.orderKey ?? null, job.seq ?? null, job.notBefore ?? null, job.prepJobId ?? null,
    );
  }

  /** Next generation for one orderKey (shared by the whole session, not per logicalKey). */
  nextOrderGeneration(orderKey: string): number {
    const r = this.db
      .prepare("SELECT MAX(generation) AS g FROM proc_jobs WHERE orderKey=?")
      .get(orderKey) as Row;
    const retired = this.hasUploadTombstones
      ? this.db.prepare("SELECT MAX(generation) AS g FROM proc_upload_tombstones WHERE orderKey=?").get(orderKey) as Row : undefined;
    return Math.max(Number(r.g ?? 0), Number(retired?.g ?? 0)) + 1;
  }

  /** Highest upload-part seq for one order key (restart/same-broadcast continuation; SQL, not a truncated list). */
  maxPartSeq(orderKey: string): number {
    const r = this.db
      .prepare("SELECT MAX(seq) AS s FROM proc_jobs WHERE kind=? AND orderKey=?")
      .get(PART_KINDS.upload, orderKey) as Row;
    const retired = this.hasUploadTombstones
      ? this.db.prepare("SELECT MAX(seq) AS s FROM proc_upload_tombstones WHERE orderKey=?").get(orderKey) as Row : undefined;
    return Math.max(Number(r.s ?? 0), Number(retired?.s ?? 0));
  }

  /**
   * Rows of one kind already recorded for (orderKey, seq), regardless of logical-key spelling (PR7 back-compat).
   *
   * `generation` narrows the answer to the live generation of the order. Without it a done row from an
   * older generation makes a fresh part look handled (never uploaded), and an old-generation pending
   * row makes a caller enqueue a second job id for the same part (claimable twice).
   */
  rowsForOrderSeq(orderKey: string, seq: number, kind: string = PART_KINDS.upload, generation?: number): ProcJobRecord[] {
    if (generation === undefined) {
      return (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND orderKey=? AND seq=?")
        .all(kind, orderKey, seq) as Row[]).map(toRecord);
    }
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND orderKey=? AND seq=? AND generation=?")
      .all(kind, orderKey, seq, generation) as Row[]).map(toRecord);
  }

  /** Historical identities of one kind, including compact retired upload identities. */
  countOrderRows(orderKey: string, kind: string = PART_KINDS.upload): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM proc_jobs WHERE kind=? AND orderKey=?")
      .get(kind, orderKey) as Row;
    const retired = kind === PART_KINDS.upload && this.hasUploadTombstones
      ? this.db.prepare("SELECT COUNT(*) AS n FROM proc_upload_tombstones WHERE orderKey=?").get(orderKey) as Row : undefined;
    return Number(r.n ?? 0) + Number(retired?.n ?? 0);
  }

  /**
   * Rows of one order that the queue still owns: everything except the success/discard terminals
   * (done / cancelled / skipped). The PR6 rollback guard counts THESE, not every row: once an order is
   * fully drained, the legacy path may continue without racing the runner, and waiting for the 7-day GC
   * would block a new session of the same broadcast for no reason (rework addendum 9).
   * failed / uncertain are included because they can still be requeued (runner or a human) and would
   * then upload the same part twice. Retired claimed failures keep that legacy rollback fence.
   */
  countOpenOrderRows(orderKey: string, kind: string = PART_KINDS.upload): number {
    const r = this.db.prepare(
      "SELECT COUNT(*) AS n FROM proc_jobs WHERE kind=? AND orderKey=? AND state NOT IN ('done','cancelled','skipped')",
    ).get(kind, orderKey) as Row;
    const retired = kind === PART_KINDS.upload && this.hasUploadTombstones
      ? this.db.prepare("SELECT COUNT(*) AS n FROM proc_upload_tombstones WHERE orderKey=? AND retiredState='failed'").get(orderKey) as Row : undefined;
    return Number(r.n ?? 0) + Number(retired?.n ?? 0);
  }

  /**
   * Atomic batch enqueue: either every job lands as pending, or none does.
   * Any `rejected` or `stale` throws `BatchRejected` and rolls back the whole transaction,
   * so an ordered session never gets a gap in its seq sequence.
   */
  enqueueBatch(jobs: readonly ProcessJob[], opts: { allowedRoots: readonly string[]; partReceipts?: ReadonlyMap<string, PartReceiptEnrollment> }): EnqueueResult[] {
    return this.tx(() => {
      const out: EnqueueResult[] = [];
      for (const job of jobs) {
        let logicalKey: string;
        try {
          assertJobInvariants(job, { allowedRoots: opts.allowedRoots });
          let tag: string;
          try { tag = fileTagOf(job.inputs[0]); }
          catch (e) { throw new Error(`inputs[0] cannot be stat-ed: ${(e as Error).message}`); }
          logicalKey = job.logicalKey.endsWith(FILE_TAG_PLACEHOLDER) ? `${job.logicalKey}${tag}` : job.logicalKey;
        } catch (e) {
          const error = (e as Error).message;
          const failed = { jobId: job.jobId, state: "rejected" as const, error };
          const err = new BatchRejected(`batch enqueue rejected (${job.jobId}): ${error}`, [...out, failed]);
          throw err;
        }
        const r = this.enqueueTx(job, logicalKey, opts.partReceipts?.get(job.jobId));
        if (r.state === "stale") {
          throw new BatchRejected(`batch enqueue hit stale (${r.jobId}): re-dispatch with a new generation`, [...out, r]);
        }
        if (r.state === "rejected") {
          throw new BatchRejected(`batch enqueue rejected (${job.jobId}): ${r.error ?? "unknown"}`, [...out, r]);
        }
        out.push(r);
      }
      return out;
    });
  }

  /**
   * Persist byte progress of a running job (display only). Does not bump updatedAt: progress is
   * written every few seconds and must not look like a state change to anything sorting by it.
   */
  setProgress(jobId: string, progress: UploadProgress | null): boolean {
    return this.tx(() => this.db.prepare("UPDATE proc_jobs SET progress=? WHERE jobId=? AND state='running'")
      .run(progress ? JSON.stringify(progress) : null, jobId).changes > 0);
  }

  /** Advance the observable step; does not change the state machine. */
  updateStep(jobId: string, step: string | null): boolean {
    return this.tx(() => this.db.prepare("UPDATE proc_jobs SET step=?, updatedAt=? WHERE jobId=? AND state='running'")
      .run(step, this.now(), jobId).changes > 0);
  }

  readPartReceipt(jobId: string): PartReceiptRead {
    return this.get(jobId)?.partReceipt ?? { kind: "legacy-or-missing" };
  }

  initializePartReceipt(job: ProcessJob, subject: PartSubject, policy: ObservationPolicy | null): void {
    const result = this.enqueue(job, { allowedRoots: [subject.source.root], partReceipt: { subject, policy } });
    if (!result.partReceipt) throw new Error(result.error ?? "Qualified part enrollment did not persist");
  }

  writeFenceForPart(jobId: string): ArchiveWriteFence | null {
    const row = this.get(jobId);
    if (!row || row.partReceipt.kind !== "qualified" || !receiptMatchesJob(row.partReceipt.receipt, row)) return null;
    const subject = row.partReceipt.receipt.subject;
    if (!this.hasUploadTombstones || this.db.prepare("SELECT 1 FROM proc_upload_tombstones WHERE orderKey=? LIMIT 1")
      .get(row.orderKey)) return null;
    const rows = (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND orderKey=? AND generation=? AND seq<? ORDER BY seq, jobId")
      .all(PART_KINDS.upload, row.orderKey, row.generation, subject.index) as Row[]).map(toRecord);
    const predecessors: Array<{ jobId: string; revision: number }> = [];
    const prefix: Array<{ subject: PartSubject; nativePartKey: string; ref: ArchiveRef; member: PartMemberMetadata; transferSha256: string }> = [];
    const keys: string[] = [];
    let archive: ArchiveRef | null = null;
    let expected = 1;
    for (const previous of rows) {
      if (previous.seq !== expected++) return null;
      if (previous.cancelRequested || (previous.state !== "done" && previous.state !== "reconciling")) return null;
      if (previous.partReceipt.kind !== "qualified" || !receiptMatchesJob(previous.partReceipt.receipt, previous)) return null;
      const receipt = previous.partReceipt.receipt;
      if (receipt.stage !== "submitted" || !samePartOrigin(receipt.subject, subject)) return null;
      if (!isDeepStrictEqual(receipt.intent.requiredPredecessors, keys)
        || !isDeepStrictEqual(receipt.intent.archive, archive)
        || receipt.intent.prefixHash !== archivePrefixHash(prefix)) return null;
      const observed = qualifyObservedPart(receipt, receipt.subject);
      if (!observed && receipt.submission.state !== "accepted") return null;
      const reference = receiptArchive(receipt);
      if (!reference || (archive && !isDeepStrictEqual(reference, archive)) || keys.includes(receipt.nativePartKey)) return null;
      archive = reference;
      keys.push(receipt.nativePartKey);
      prefix.push({ subject: receipt.subject, nativePartKey: receipt.nativePartKey, ref: reference,
        member: receipt.member, transferSha256: receipt.transferSha256 });
      predecessors.push({ jobId: previous.jobId, revision: receipt.revision });
    }
    if (expected !== subject.index) return null;
    return { ref: archive, requiredPredecessors: keys, prefixHash: archivePrefixHash(prefix),
      members: prefix.map(part => ({ nativePartKey: part.nativePartKey, ...part.member })), predecessorRevisions: predecessors };
  }

  assertPartReceiptCurrent(jobId: string, claim: PartClaim): PartReceipt {
    const row = this.get(jobId);
    if (!row || row.partReceipt.kind !== "qualified" || row.cancelRequested || row.attempts !== claim.attempts
      || row.partReceipt.receipt.revision !== claim.expectedRevision || !receiptMatchesJob(row.partReceipt.receipt, row)
      || !this.leaseValid(row.kind, claim.owner)
      || (row.state === "running" ? row.claimedBy !== claim.owner : row.state !== "reconciling")) {
      throw new Error("Part receipt owner, attempt, lease or revision is stale");
    }
    return row.partReceipt.receipt;
  }

  checkpointPartReceipt(jobId: string, claim: PartClaim, change: ReceiptTransition): PartReceipt {
    let proposed: PartReceipt | undefined;
    try {
      return this.tx(() => {
        const receipt = this.assertPartReceiptCurrent(jobId, claim);
        const row = this.get(jobId)!;
        const observationChange = change.kind === "observed" || change.kind === "reserve-observation-request" || change.kind.startsWith("observation-");
        if (row.state === "reconciling" && !observationChange) throw new Error("Reconciliation is GET-only");
        if ((change.kind === "prepared" || change.kind === "intent") && !sourceStillSealed(receipt.subject.source)) {
          throw new Error("Sealed source changed; preserve original receipt");
        }
        if (change.kind === "intent") {
          const fence = this.writeFenceForPart(jobId);
          if (!fence || !isDeepStrictEqual(change.intent.archive, fence.ref)
            || change.intent.prefixHash !== fence.prefixHash
            || !isDeepStrictEqual(change.intent.requiredPredecessors, fence.requiredPredecessors)) {
            throw new Error("Archive predecessor fence changed before metadata intent");
          }
        }
        proposed = advancePartReceipt(receipt, change);
        if (change.kind === "prepared") {
          for (const raw of this.db.prepare("SELECT jobId, orderKey, partReceipt FROM proc_jobs WHERE partReceipt IS NOT NULL AND jobId<>?").all(jobId) as Row[]) {
            const other = decodePartReceipt(raw.partReceipt);
            if (other.kind === "invalid" && raw.orderKey === row.orderKey) throw new Error("Protected order native-key reservation is unreadable");
            if (other.kind === "qualified" && other.receipt.stage !== "queued"
              && isDeepStrictEqual(other.receipt.subject.account, receipt.subject.account)
              && other.receipt.nativePartKey === change.nativePartKey) throw new Error("Native part key is reserved by another subject");
          }
        }
        const reference = receiptArchive(proposed);
        if (reference && row.bv && row.bv !== reference.id) throw new Error("Protected archive identity conflict");
        const target = reference ? { targetId: reference.targetId, archiveId: reference.id, ...(row.seasonState ? { season: row.seasonState } : {}) } : row.targetState;
        const raw = (this.db.prepare("SELECT partReceipt FROM proc_jobs WHERE jobId=?").get(jobId) as Row).partReceipt;
        if (!this.leaseValid(row.kind, claim.owner)) throw new Error("Part receipt lease expired during write");
        const heldReason = proposed.stage === "submitted" && proposed.observation.state === "held" ? proposed.observation.reason : row.error;
        const result = this.db.prepare("UPDATE proc_jobs SET partReceipt=?, bv=?, targetState=?, error=?, updatedAt=? WHERE jobId=? AND partReceipt IS ? AND state=? AND attempts=? AND claimedBy IS ?")
          .run(JSON.stringify(proposed), reference?.id ?? row.bv, target ? JSON.stringify(target) : null, heldReason, this.now(), jobId, raw as string,
            row.state, claim.attempts, row.claimedBy);
        if (Number(result.changes) !== 1) throw new Error("Part receipt compare-and-set failed");
        return proposed;
      });
    } catch (error) {
      if (proposed) {
        try {
          const persisted = this.assertPartReceiptCurrent(jobId, { ...claim, expectedRevision: proposed.revision });
          if (isDeepStrictEqual(persisted, proposed)) return persisted;
        } catch {}
      }
      throw error;
    }
  }

  settlePartExecution(jobId: string, claim: PartClaim): void {
    this.tx(() => this.settlePartExecutionTx(jobId, claim));
  }

  private settlePartExecutionTx(jobId: string, claim: PartClaim): void {
    const receipt = this.assertPartReceiptCurrent(jobId, claim);
    const observed = qualifyObservedPart(receipt, receipt.subject);
    const state = observed ? "done" : receipt.stage === "submitted" ? "reconciling" : "uncertain";
    const row = this.get(jobId)!;
    if (row.state !== "running" && row.state !== "reconciling") throw new Error("Part execution has already settled");
    const reason = state === "reconciling" ? (row.state === "reconciling" ? "reconcile-unknown" : "reconcile-start")
      : state === "done" && row.state === "reconciling" ? "reconcile-yes" : undefined;
    if (!canTransition(row.state, state, { reason })) throw new Error("Invalid protected part settlement");
    this.db.prepare("UPDATE proc_jobs SET state=?, claimedBy=NULL, resultOutputs=?, finishedAt=?, updatedAt=?, error=? WHERE jobId=? AND state=? AND attempts=?")
      .run(state, observed ? JSON.stringify(row.outputs ?? []) : null, state === "reconciling" ? null : this.now(), this.now(),
        observed ? null : receipt.stage === "submitted" && receipt.observation.state === "held"
          ? receipt.observation.reason : "Source retained pending qualified per-part observation", jobId, row.state, claim.attempts);
  }

  deferPreparedPart(jobId: string, claim: PartClaim, prepared: PreparedPartReceipt, nextAt: number): void {
    if (prepared.stage !== "prepared") throw new Error("Only prepared work may use prepared deferral");
    this.deferUnsubmittedPart(jobId, claim, prepared, nextAt);
  }

  deferUnsubmittedPart(jobId: string, claim: PartClaim, expected: PartReceipt, nextAt: number): void {
    this.tx(() => {
      const receipt = this.assertPartReceiptCurrent(jobId, claim);
      const row = this.get(jobId)!;
      if (row.state !== "running" || (receipt.stage !== "prepared" && receipt.stage !== "queued")
        || !isDeepStrictEqual(receipt, expected) || !sourceStillSealed(receipt.subject.source)
        || !Number.isFinite(nextAt) || nextAt < this.now()) throw new Error("Only sealed, never-submitted work may defer");
      this.db.prepare("UPDATE proc_jobs SET state='pending', claimedBy=NULL, notBefore=?, updatedAt=? WHERE jobId=? AND state='running' AND attempts=?")
        .run(nextAt, this.now(), jobId, claim.attempts);
    });
  }

  listDuePartObservations(now: number): readonly SubmittedPartReceipt[] {
    if (!this.hasPartReceipt) return [];
    // Permanently held receipts are retained authority but never due again; excluding them in SQL keeps
    // long-lived nodes from decoding every historical hold on each reconcile tick.
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND state='reconciling' AND partReceipt IS NOT NULL"
      + " AND (json_valid(partReceipt)=0 OR json_extract(partReceipt,'$.receipt.observation.state') IS NOT 'held') ORDER BY updatedAt, jobId")
      .all(PART_KINDS.upload) as Row[]).map(toRecord).flatMap(row => {
      if (row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.stage !== "submitted") return [];
      const receipt = row.partReceipt.receipt;
      return receipt.policy !== null && receipt.observation.state === "pending" && !receipt.observation.accounting.exhausted
        && receipt.observation.accounting.activeDeadlineAt === null && receipt.observation.accounting.nextAt <= now ? [receipt] : [];
    });
  }

  listObservedPartSettlements(): readonly ObservedPartReceipt[] {
    if (!this.hasPartReceipt) return [];
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND state='reconciling' AND partReceipt IS NOT NULL"
      + " AND (json_valid(partReceipt)=0 OR json_extract(partReceipt,'$.receipt.observation.state') IS NOT 'held') ORDER BY updatedAt, jobId")
      .all(PART_KINDS.upload) as Row[]).map(toRecord).flatMap(row => {
      if (row.partReceipt.kind !== "qualified") return [];
      const proof = qualifyObservedPart(row.partReceipt.receipt, row.partReceipt.receipt.subject);
      return proof ? [proof] : [];
    });
  }

  resumePartObservations(owner: string): void {
    if (!this.hasPartReceipt || !this.leaseValid(PART_KINDS.upload, owner)) return;
    const rows = (this.db.prepare("SELECT * FROM proc_jobs WHERE kind=? AND state='reconciling' AND partReceipt IS NOT NULL").all(PART_KINDS.upload) as Row[]).map(toRecord);
    for (const row of rows) {
      if (row.partReceipt.kind !== "qualified" || row.partReceipt.receipt.stage !== "submitted") continue;
      const receipt = row.partReceipt.receipt;
      if (receipt.observation.state === "pending" && receipt.observation.accounting.activeDeadlineAt !== null) {
        this.checkpointPartReceipt(row.jobId, { owner, attempts: row.attempts, expectedRevision: receipt.revision },
          { kind: "observation-unresolved", now: this.now(), activeMs: interruptedObservationActiveMs(receipt, this.now()) });
      }
    }
  }

  observedForCleanup(cleanupJob: ProcessJob): ObservedPartReceipt | null {
    const context = cleanupJob.params.ctx as PartCtx | undefined;
    if (cleanupJob.kind !== PART_KINDS.cleanup || !context) return null;
    const rows = this.rowsForOrderSeq(context.orderKey, context.index, PART_KINDS.upload, cleanupJob.generation);
    if (rows.length !== 1) return null;
    const predecessor = rows[0]!;
    if (predecessor.state !== "done" || predecessor.partReceipt.kind !== "qualified") return null;
    const proof = qualifyObservedPart(predecessor.partReceipt.receipt, predecessor.partReceipt.receipt.subject);
    if (!proof || !receiptMatchesJob(proof, predecessor) || proof.subject.source.path !== context.file
      || proof.subject.source.fp.size !== context.fp.size || proof.subject.source.fp.mtimeMs !== context.fp.mtimeMs) return null;
    return proof;
  }

  completeObservedAndChain(jobId: string, claim: PartClaim, proof: ObservedPartReceipt): void {
    const receipt = this.assertPartReceiptCurrent(jobId, claim);
    if (!isDeepStrictEqual(receipt, proof) || !qualifyObservedPart(receipt, receipt.subject)) throw new Error("Cleanup requires current persisted observation");
    const row = this.get(jobId)!;
    const workflow = row.params.partWorkflow;
    if (workflow !== "rolling" && workflow !== "live-pump") { this.settlePartExecution(jobId, claim); return; }
    const context = row.params.ctx as PartCtx;
    const result = this.completeAndChain(jobId, claim.owner, { state: "done", outputs: [] }, {
      logicalKey: row.logicalKey, generation: row.generation, ctx: context, owner: row.owner,
    }, { allowedRoots: [proof.subject.source.root], attempts: claim.attempts, receiptRevision: proof.revision });
    if (!result.ok) throw new Error(result.error);
  }


  /** Target checkpoint as stored (null = legacy row or a malformed blob). */
  targetState(jobId: string): UploadTargetState | null {
    const row = this.db.prepare("SELECT targetState FROM proc_jobs WHERE jobId=?").get(jobId) as Row | undefined;
    return row ? parseTargetState(row.targetState) : null;
  }

  private assertCompatiblePartArchive(jobId: string, archiveId: string, targetId?: string): void {
    const receipt = this.readPartReceipt(jobId);
    if (receipt.kind === "legacy-or-missing") return;
    if (receipt.kind !== "qualified") throw new Error("Protected receipt is malformed");
    const reference = receiptArchive(receipt.receipt);
    if (!reference || reference.id !== archiveId || (targetId !== undefined && targetId !== reference.targetId)) {
      throw new Error("Legacy checkpoint cannot change protected archive identity");
    }
  }

  /** Write the checkpoint and mirror it into the legacy columns (dual-write, plans/049 §6.1). */
  setTargetState(jobId: string, state: UploadTargetState): boolean {
    return this.tx(() => {
      this.assertCompatiblePartArchive(jobId, state.archiveId, state.targetId);
      return this.db.prepare(
      "UPDATE proc_jobs SET targetState=?, bv=?, seasonState=?, updatedAt=? WHERE jobId=?",
      ).run(JSON.stringify(state), state.archiveId, state.season ?? null, this.now(), jobId).changes > 0;
    });
  }

  setBv(jobId: string, bv: string): boolean {
    return this.tx(() => {
      this.assertCompatiblePartArchive(jobId, bv);
      if (!this.hasTargetState) {
        return this.db.prepare("UPDATE proc_jobs SET bv=?, updatedAt=? WHERE jobId=?")
          .run(bv, this.now(), jobId).changes > 0;
      }
      const cur = this.targetState(jobId);
      return this.db.prepare("UPDATE proc_jobs SET bv=?, targetState=?, updatedAt=? WHERE jobId=?")
        .run(bv, JSON.stringify(mergeTarget(cur, { archiveId: bv })), this.now(), jobId).changes > 0;
    });
  }

  /** Persist a newly created BV together with its season intent in one row update. */
  setBvAndSeasonState(jobId: string, bv: string, state: "pending" | "done" | "failed" | null): boolean {
    return this.tx(() => {
      this.assertCompatiblePartArchive(jobId, bv);
      if (!this.hasTargetState) {
        return this.db.prepare("UPDATE proc_jobs SET bv=?, seasonState=?, updatedAt=? WHERE jobId=?")
          .run(bv, state, this.now(), jobId).changes > 0;
      }
      const cur = this.targetState(jobId);
      return this.db.prepare("UPDATE proc_jobs SET bv=?, seasonState=?, targetState=?, updatedAt=? WHERE jobId=?")
        .run(bv, state, JSON.stringify(mergeTarget(cur, { archiveId: bv, season: state })), this.now(), jobId).changes > 0;
    });
  }

  /** Persist the best-effort Bilibili season association checkpoint. */
  setSeasonState(jobId: string, state: "pending" | "done" | "failed" | null): boolean {
    return this.tx(() => {
      const cur = this.hasTargetState ? this.targetState(jobId) : null;
      // No archive yet -> the checkpoint has nothing to attach to; the legacy column carries the intent.
      if (!cur) {
        return this.db.prepare("UPDATE proc_jobs SET seasonState=?, updatedAt=? WHERE jobId=?")
          .run(state, this.now(), jobId).changes > 0;
      }
      return this.db.prepare("UPDATE proc_jobs SET seasonState=?, targetState=?, updatedAt=? WHERE jobId=?")
        .run(state, JSON.stringify(mergeTarget(cur, { archiveId: cur.archiveId, season: state })), this.now(), jobId).changes > 0;
    });
  }

  setChildPid(jobId: string, pid: number | null, startedAt: string | null = null): boolean {
    return this.tx(() => this.db.prepare("UPDATE proc_jobs SET childPid=?, childPidStartedAt=?, updatedAt=? WHERE jobId=?")
      .run(pid, startedAt, this.now(), jobId).changes > 0);
  }

  /**
   * Transfer retry: running -> pending with a backoff, without consuming an extra attempt
   * (claim already incremented it). Only for biliup in gate_wait/transfer with a stopped child.
   */
  retryTransfer(jobId: string, owner: string, notBefore: number, childConfirmedStopped: boolean): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running" || row.claimedBy !== owner) return false;
      if (!this.partMayReturnToPending(row)) return false;
      if (!canTransition("running", "pending", {
        reason: "transfer-retry", kind: row.kind, step: row.step, childConfirmedStopped,
      })) return false;
      this.db.prepare(
        "UPDATE proc_jobs SET state='pending', claimedBy=NULL, notBefore=?, updatedAt=? WHERE jobId=? AND state='running'",
      ).run(notBefore, this.now(), jobId);
      return true;
    });
  }

  /**
   * Busy node-wide upload slot: running -> pending with backoff, no child-stopped proof needed because no
   * upload was started (plan 038 PR4).
   */
  requeueSlotBusy(jobId: string, owner: string, notBefore: number): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running" || row.claimedBy !== owner) return false;
      if (!this.partMayReturnToPending(row)) return false;
      if (!canTransition("running", "pending", { reason: "slot-busy", kind: row.kind })) return false;
      this.db.prepare(
        "UPDATE proc_jobs SET state='pending', claimedBy=NULL, notBefore=?, updatedAt=?, progress=NULL WHERE jobId=? AND state='running'",
      ).run(notBefore, this.now(), jobId);
      return true;
    });
  }

  /** Cancel later pending rows of one order/generation; returns how many rows changed. */
  cascadeOrderBlocked(orderKey: string, generation: number, afterSeq: number, reason = "order-blocked"): number {
    return this.tx(() => this.db.prepare(
      `UPDATE proc_jobs SET state='cancelled', error=?, finishedAt=?, updatedAt=?
       WHERE orderKey=? AND generation=? AND seq>? AND state='pending'`,
    ).run(`cancelled (${reason})`, this.now(), this.now(), orderKey, generation, afterSeq).changes as number);
  }

  /** Cancel every pending biliup row of one order/generation after its prep failed. */
  cascadePrepFailed(orderKey: string, generation: number): number {
    return this.tx(() => this.db.prepare(
      `UPDATE proc_jobs SET state='cancelled', error=?, finishedAt=?, updatedAt=?
       WHERE orderKey=? AND generation=? AND state='pending' AND kind='biliup'`,
    ).run("cancelled (order-prep-failed)", this.now(), this.now(), orderKey, generation).changes as number);
  }

  clearChildPid(jobId: string): boolean {
    return this.tx(() => this.db.prepare("UPDATE proc_jobs SET childPid=NULL, childPidStartedAt=NULL, updatedAt=? WHERE jobId=?")
      .run(this.now(), jobId).changes > 0);
  }

  // ───────────────────────── Lease (implemented in lease.ts) ─────────────────────────

  getLease(kind: string): LeaseRow | null { return this.leases.getLease(kind); }
  leaseKinds(): string[] { return this.leases.leaseKinds(); }
  leaseAlive(kind: string): boolean { return this.leases.leaseAlive(kind); }
  leaseValid(kind: string, owner: string): boolean { return this.leases.leaseValid(kind, owner); }
  acquireLease(kind: string, owner: string, o: Parameters<ProcLeaseStore["acquireLease"]>[2] = {}) {
    return this.leases.acquireLease(kind, owner, o);
  }
  heartbeat(kind: string, owner: string, leaseMs?: number) { return this.leases.heartbeat(kind, owner, leaseMs); }
  releaseLease(kind: string, owner: string): boolean { return this.leases.releaseLease(kind, owner); }
  yieldLease(kind: string, owner: string, reserveMs?: number): boolean { return this.leases.yieldLease(kind, owner, reserveMs); }
  reservedUntil(kind: string): number { return this.leases.reservedUntil(kind); }

  // ───────────────────────── 认领 / 执行态 ─────────────────────────

  /**
   * 认领最老的 pending 行(`BEGIN IMMEDIATE`,两连接并发只一个成功)。
   * 只认领 `kinds` 内、且 `owner` 持有**有效租约**的 kind(DB 级 fencing)。
   * `cancelRequested` 的待执行行(曾认领、关停回退后才被取消)**不执行**,认领时直接落终态(经
   * `cancelOutcome`,等价 pending→running→cancelled 一步完成,`attempts` 不增),避免永远停在 pending。
   * `accept` 在事务内逐候选同步判定(须纯判定,不得做告警等副作用):返回 false 则跳过该候选,不改行。
   */
  claim(o: { kinds: readonly string[]; owner: string; accept?: (job: ProcJobRecord) => boolean }): ProcJobRecord | null {
    if (o.kinds.length === 0) return null;
    return this.tx(() => {
      const t = this.now();
      const marks = o.kinds.map(() => "?").join(",");
      const cands = this.db.prepare(
        `SELECT j.* FROM proc_jobs j JOIN proc_runner_lease l ON l.kind=j.kind AND l.owner=? AND l.expiresAt>?
         WHERE j.state='pending' AND j.kind IN (${marks})
           AND (j.notBefore IS NULL OR j.notBefore<=?)
           AND (j.prepJobId IS NULL OR EXISTS (
             SELECT 1 FROM proc_jobs q WHERE q.jobId=j.prepJobId AND q.state='done'))
         ORDER BY COALESCE((SELECT c.lastClaimedAt FROM proc_order_cursor c
                            WHERE c.orderKey=j.orderKey AND c.generation=j.generation), 0),
                  j.createdAt, j.rowid`,
      ).all(o.owner, t, ...o.kinds, t) as Row[];
      for (const c of cands) {
        const rec = toRecord(c);
        if (this.retiredUploadConflict(rec, rec.logicalKey, rec.partReceipt.kind === "qualified")) continue;
        if (rec.orderKey) {
          if (this.hasUploadTombstones && this.db.prepare("SELECT 1 FROM proc_upload_tombstones WHERE orderKey=? AND generation=? AND seq<? AND retiredState IN ('failed','cancelled') LIMIT 1")
            .get(rec.orderKey, rec.generation, rec.seq)) continue;
          const blocking = this.db.prepare("SELECT jobId, kind FROM proc_jobs WHERE orderKey=? AND generation=? AND seq<? AND state NOT IN ('done','skipped')")
            .all(rec.orderKey, rec.generation, rec.seq) as Row[];
          const qualified = rec.kind === PART_KINDS.upload && rec.partReceipt.kind === "qualified";
          if (qualified && blocking.some(previous => previous.kind !== PART_KINDS.upload)) continue;
          if ((blocking.length > 0 || qualified) && (!qualified || !this.writeFenceForPart(rec.jobId))) continue;
        }
        if (rec.cancelRequested) {
          const to = cancelOutcome(rec.kind, false);
          this.db.prepare(
            `UPDATE proc_jobs SET state=?, error='已取消(认领前已请求取消)', finishedAt=?, updatedAt=?
             WHERE jobId=? AND state='pending'`,
          ).run(to, t, t, rec.jobId);
          continue;
        }
        if (o.accept && !o.accept(rec)) continue;
        this.db.prepare(
          `UPDATE proc_jobs SET state='running', claimedBy=?, attempts=attempts+1, everClaimed=1,
             startedAt=?, updatedAt=?, error=NULL, progress=NULL WHERE jobId=? AND state='pending'`,
        ).run(o.owner, t, t, rec.jobId);
        if (rec.orderKey) {
          this.db.prepare(
            `INSERT INTO proc_order_cursor(orderKey, generation, lastClaimedAt) VALUES(?,?,?)
             ON CONFLICT(orderKey, generation) DO UPDATE SET lastClaimedAt=excluded.lastClaimedAt`,
          ).run(rec.orderKey, rec.generation, t);
        }
        return this.get(rec.jobId);
      }
      return null;
    });
  }

  /** running 行的当前状态读取(runner 心跳时查 `cancelRequested`)。 */
  runningOf(owner: string): ProcJobRecord[] {
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE state='running' AND claimedBy=?").all(owner) as Row[]).map(toRecord);
  }

  /** 某 kind 的全部 running 行(接管时 recover 用)。 */
  runningOfKind(kind: string): ProcJobRecord[] {
    return (this.db.prepare("SELECT * FROM proc_jobs WHERE state='running' AND kind=?").all(kind) as Row[]).map(toRecord);
  }

  /**
   * 收尾:校验行为 running 且 `claimedBy===owner`、迁移合法;否则返回 false(调用方已失去该 job,不得再动其产物)。
   */
  finish(jobId: string, owner: string, outcome: FinishOutcome): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running" || row.claimedBy !== owner) return false;
      return this.applyFinish(row, outcome);
    });
  }

  /**
   * Independent PR3 entry point: running -> reconciling after an interrupted submit. The old
   * applyFinish guard remains intentionally, so no legacy finish call can strand a row in a state
   * that only this API and settleReconciling can advance.
   */
  startReconciliation(jobId: string, owner: string, info: { error: string }): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running" || row.claimedBy !== owner) return false;
      if (!this.leaseValid(row.kind, owner)) return false;
      if (!canTransition("running", "reconciling", { reason: "reconcile-start" })) return false;
      const t = this.now();
      const res = this.db.prepare(
        "UPDATE proc_jobs SET state='reconciling', claimedBy=NULL, error=?, finishedAt=NULL, updatedAt=? WHERE jobId=? AND state='running' AND claimedBy=?",
      ).run(info.error, t, jobId, owner);
      return Number(res.changes) > 0;
    });
  }

  /** The only writer of reconciling out-edges; reason and lease are re-checked atomically. */
  settleReconciling(
    jobId: string,
    owner: string,
    outcome: ReconcileOutcome,
    ctx: ReconcileSettleContext = {},
  ): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "reconciling" || !this.leaseValid(row.kind, owner)) return false;
      if (row.kind === PART_KINDS.upload) return false;
      let to: JobState;
      let reason: TransitionReason;
      if (outcome === "yes") { to = "done"; reason = "reconcile-yes"; }
      else if (outcome === "no") {
        if (ctx.allowResend !== true) { to = "reconciling"; reason = "reconcile-unknown"; }
        else { to = "pending"; reason = "reconcile-no-resend"; }
      } else if (outcome === "timeout") { to = "failed"; reason = "reconcile-timeout"; }
      else { to = "reconciling"; reason = "reconcile-unknown"; }
      if (!canTransition("reconciling", to, {
        reason,
        ...(reason === "reconcile-no-resend" ? { allowReconcileResend: ctx.allowResend === true } : {}),
      })) return false;
      const t = this.now();
      const error = to === "failed" ? (ctx.error ?? "对账时间盒耗尽,转人工核对") : null;
      const note = to === "done" ? (ctx.note ?? "对账确认稿件已存在") : null;
      const resultOutputs = to === "done" ? JSON.stringify(row.outputs ?? []) : null;
      const res = this.db.prepare(
        "UPDATE proc_jobs SET state=?, claimedBy=NULL, error=?, note=?, resultOutputs=?, updatedAt=?, finishedAt=? WHERE jobId=? AND state='reconciling'",
      ).run(to, error, note, resultOutputs, t, to === "reconciling" ? null : t, jobId);
      return Number(res.changes) > 0;
    });
  }

  /**
   * Finish the current running upload row and insert its deterministic cleanup successor in one
   * transaction only with qualified per-part observation. No current queued executor supplies
   * that authority, so both running results and historical done receipts preserve their rows.
   */
  completeAndChain(
    jobId: string,
    owner: string,
    _finish: { state: "done"; outputs: string[]; note?: string },
    next: ChainJob,
    opts: { allowedRoots: readonly string[]; attempts?: number; receiptRevision?: number },
  ): CompleteAndChainResult {
    if (!Number.isSafeInteger(next.generation) || next.generation < 1) return { ok: false, error: "invalid generation" };
    const nextJobId = jobIdOf(PART_KINDS.cleanup, next.logicalKey, next.generation);
    const nextJob: ProcessJob = {
      ...next,
      jobId: nextJobId, kind: PART_KINDS.cleanup,
      inputs: [next.ctx.file], params: { ctx: next.ctx }, replaceInputs: false,
      createdAt: this.now(),
    };
    return this.tx(() => {
      const row = this.get(jobId);
      const successor = this.get(nextJobId);
      if (!row) return { ok: false, error: "unknown job" };
      const proof = row.partReceipt.kind === "qualified" ? qualifyObservedPart(row.partReceipt.receipt, row.partReceipt.receipt.subject) : null;
      if (row.state === "done") {
        if (!successor) return { ok: false, error: "done without successor" };
        if (!proof || proof.revision !== opts.receiptRevision || !receiptMatchesJob(proof, row)) {
          return { ok: false, error: "Cleanup requires current persisted qualified per-part observation" };
        }
        return successor && isDeepStrictEqual(successor.params.ctx, { ...next.ctx, bv: row.bv })
          ? { ok: true, nextJobId, chained: false } : { ok: false, error: "done without matching observed successor" };
      }
      if (row.state !== "running" && row.state !== "reconciling") return { ok: false, error: "job is not running or done" };
      if (row.state === "running" && row.claimedBy !== owner) return { ok: false, error: "lease owner mismatch" };
      if (opts.attempts !== undefined && row.attempts !== opts.attempts) return { ok: false, error: "generation CAS mismatch" };
      if (!this.leaseValid(row.kind, owner)) return { ok: false, error: "lease invalid or expired" };
      if (successor) return { ok: false, error: "successor exists while predecessor is still running" };
      if (row.kind !== PART_KINDS.upload) return { ok: false, error: "predecessor is not an upload-part" };
      const ctx = row.params.ctx as PartCtx | undefined;
      if (!ctx || ctx.file !== next.ctx.file || ctx.index !== next.ctx.index || ctx.orderKey !== next.ctx.orderKey
        || ctx.fp.size !== next.ctx.fp.size || ctx.fp.mtimeMs !== next.ctx.fp.mtimeMs) {
        return { ok: false, error: "successor ctx does not match the confirmed upload" };
      }
      if (!row.bv) return { ok: false, error: "confirmed upload has no draft identifier" };
      // bv 单一真理 = 已确认的上传行:覆盖调用方带入的 bv,再对最终落库的 job 校验一次(P3)。
      const finalNext: ProcessJob = { ...nextJob, params: { ctx: { ...next.ctx, bv: row.bv } } };
      try {
        assertJobInvariants(finalNext, { allowedRoots: opts.allowedRoots });
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
      if (!proof || proof.revision !== opts.receiptRevision || !receiptMatchesJob(proof, row)) {
        return { ok: false, error: "Cleanup requires current persisted qualified per-part observation" };
      }
      if (row.cancelRequested || !sourceStillSealed(proof.subject.source)) return { ok: false, error: "Observed source changed or cancelled" };
      this.settlePartExecutionTx(jobId, { owner, attempts: row.attempts, expectedRevision: proof.revision });
      next.beforeInsert?.();
      this.insertPendingTx(finalNext, nextJobId);
      return { ok: true, nextJobId, chained: true };
    });
  }

  /** 在备注末尾追加一段(已含则不动)。不改 updatedAt:备注不是状态变化。 */
  appendNote(jobId: string, text: string): void {
    this.tx(() => this.db.prepare(
      `UPDATE proc_jobs SET note=CASE WHEN note IS NULL OR note='' THEN ? WHEN instr(note, ?)>0 THEN note
       ELSE note || '; ' || ? END WHERE jobId=?`,
    ).run(text, text, text, jobId));
  }

  private applyFinish(row: ProcJobRecord, outcome: FinishOutcome): boolean {
    if (row.kind === PART_KINDS.upload && row.partReceipt.kind !== "legacy-or-missing" && outcome.state === "done"
      && (row.partReceipt.kind !== "qualified" || !qualifyObservedPart(row.partReceipt.receipt, row.partReceipt.receipt.subject))) return false;
    const t = this.now();
    let to: JobState = outcome.state;
    if (outcome.state === "cancelled") to = cancelOutcome(row.kind, outcome.hasIntent ?? false);
    // PR1 只立契约(P2):reconciling 的全部出边由 PR3 的 settleReconciling 落地;在此之前拒绝写入,
    // 否则会产生没有任何 API 能推进/回收的搁浅行(claim 看不见、gc 不删、人工也无法恢复)。
    if (to === "reconciling") return false;
    if (!canTransition("running", to, { reason: outcome.state === "reconciling" || outcome.state === "skipped" ? outcome.reason : undefined })) return false;
    const error = "error" in outcome ? (outcome.error ?? null) : null;
    let resultOutputs: string | null = null;
    let note: string | null = null;
    if (outcome.state === "done") {
      resultOutputs = JSON.stringify(outcome.outputs);
      note = outcome.note ?? null;
    }
    this.db.prepare(
      `UPDATE proc_jobs SET state=?, resultOutputs=?, note=?, error=?, updatedAt=?, finishedAt=?
       WHERE jobId=? AND state='running'`,
    ).run(
      to, resultOutputs, note, error, t, t, row.jobId,
    );
    return true;
  }

  /**
   * running → pending(关停 abort):只允许 `interruptible` 的 job;`attempts` 回退(关停不算一次尝试)。
   * 校验持有者。返回是否成功。
   */
  private partMayReturnToPending(row: ProcJobRecord): boolean {
    if (row.kind !== PART_KINDS.upload) return true;
    return row.partReceipt.kind === "qualified"
      && (row.partReceipt.receipt.stage === "queued" || row.partReceipt.receipt.stage === "prepared")
      && this.leaseValid(row.kind, row.claimedBy ?? "")
      && sourceStillSealed(row.partReceipt.receipt.subject.source);
  }

  releaseForShutdown(jobId: string, owner: string, interruptible: boolean, ctx: { kind?: string; step?: string | null } = {}): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running" || row.claimedBy !== owner) return false;
      if (!this.partMayReturnToPending(row)) return false;
      const shutdownAllowed = interruptible
        || (ctx.kind === "biliup" && (ctx.step === "gate_wait" || ctx.step === "transfer"));
      if (!canTransition("running", "pending", { reason: "shutdown-abort", interruptible: shutdownAllowed })) return false;
      this.db.prepare(
        `UPDATE proc_jobs SET state='pending', claimedBy=NULL, attempts=MAX(attempts-1,0), updatedAt=? WHERE jobId=?`,
      ).run(this.now(), jobId);
      return true;
    });
  }

  /**
   * 接管后处置前任遗留的 running 行(`recover()` 的结果落库)。调用方须已持有该 kind 的有效租约。
   * rerun → pending(`attempts` 保持:那次尝试已发生);done → done;uncertain → uncertain(不自动重跑)。
   * `info.attempts` 给出时为代际 CAS:与当前行不一致则不写、返回 false。
   */
  settleOrphan(
    jobId: string, newOwner: string, outcome: "rerun" | "done" | "uncertain",
    info: { error?: string; allowSelf?: boolean; attempts?: number } = {},
  ): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row || row.state !== "running") return false;
      // 代际 CAS(D1):传入快照行的 attempts,已被重新认领(attempts 变了)的新一轮不得被旧快照的处置打回/收尾。
      if (info.attempts !== undefined && row.attempts !== info.attempts) return false;
      // 本持有者名下的行默认拒绝(可能正在跑);仅 runner 确认「已被 fence、不在执行」时 allowSelf(F2)。
      if (row.claimedBy === newOwner && !info.allowSelf) return false;
      if (!this.leaseValid(row.kind, newOwner)) return false;
      if (row.kind === PART_KINDS.upload && row.partReceipt.kind === "qualified") {
        let receipt = row.partReceipt.receipt;
        if (receipt.stage === "submitted" && receipt.observation.state === "pending"
          && receipt.observation.accounting.activeDeadlineAt !== null) {
          receipt = advancePartReceipt(receipt, { kind: "observation-unresolved", now: this.now(),
            activeMs: interruptedObservationActiveMs(receipt, this.now()) });
          this.db.prepare("UPDATE proc_jobs SET partReceipt=? WHERE jobId=?").run(JSON.stringify(receipt), jobId);
        }
        const observed = qualifyObservedPart(receipt, receipt.subject);
        const state = observed ? "done" : receipt.stage === "submitted" ? "reconciling"
          : (receipt.stage === "queued" || receipt.stage === "prepared") && sourceStillSealed(receipt.subject.source) ? "pending" : "uncertain";
        this.db.prepare("UPDATE proc_jobs SET state=?, claimedBy=NULL, finishedAt=?, updatedAt=?, error=? WHERE jobId=? AND state='running' AND attempts=?")
          .run(state, state === "done" || state === "uncertain" ? this.now() : null, this.now(),
            state === "uncertain" ? "Protected part recovery requires manual review" : null, jobId, row.attempts);
        return true;
      }
      if (row.kind === PART_KINDS.upload) return this.applyFinish(row,
        { state: "uncertain", error: "Legacy or malformed part proof requires manual review; source retained" });
      if (outcome === "rerun") {
        if (!canTransition("running", "pending", { reason: "lease-expired-rerun" })) return false;
        this.db.prepare("UPDATE proc_jobs SET state='pending', claimedBy=NULL, updatedAt=? WHERE jobId=?").run(this.now(), jobId);
        return true;
      }
      return this.applyFinish(
        row,
        outcome === "done"
          ? { state: "done", outputs: row.outputs ?? [], note: "接管后判定已完成" }
          : { state: "uncertain", error: info.error ?? "接管后无法判定上次执行结果" },
      );
    });
  }

  // ───────────────────────── 人工 / 取消 ─────────────────────────

  /** failed → pending(唯一入口)。`retryable=false`(如 biliup)拒绝。返回是否成功。 */
  requeue(jobId: string, o: { retryable?: boolean } = {}): boolean {
    if (o.retryable === false) return false;
    return this.tx(() => {
      const row = this.get(jobId);
      if (row?.partReceipt.kind !== "legacy-or-missing") return false;
      if (!row || !canTransition(row.state, "pending", { reason: "requeue" })) return false;
      this.db.prepare(
        `UPDATE proc_jobs SET state='pending', claimedBy=NULL, error=NULL, finishedAt=NULL, updatedAt=? WHERE jobId=?`,
      ).run(this.now(), jobId);
      return true;
    });
  }

  /** uncertain → failed(人工确认「已知结果不确定」后才能 requeue / purge)。 */
  ackUncertain(jobId: string): boolean {
    return this.tx(() => {
      const row = this.get(jobId);
      if (row?.partReceipt.kind !== "legacy-or-missing") return false;
      if (!row || !canTransition(row.state, "failed", { reason: "ack-uncertain" })) return false;
      this.db.prepare("UPDATE proc_jobs SET state='failed', updatedAt=? WHERE jobId=?").run(this.now(), jobId);
      return true;
    });
  }

  /** pending → cancelled,**仅当从未被认领**(原子条件更新)。已认领 → false。 */
  cancelIfUnclaimed(jobId: string): boolean {
    const t = this.now();
    const res = this.db.prepare(
      `UPDATE proc_jobs SET state='cancelled', finishedAt=?, updatedAt=?
       WHERE jobId=? AND state='pending' AND everClaimed=0`,
    ).run(t, t, jobId);
    return Number(res.changes) > 0;
  }

  /**
   * 取消:从未认领的 pending 直接 cancelled;running 置 `cancelRequested`(执行者心跳时发现并 abort);
   * pending 但已认领过(关停回退)也置标记,下次 `claim` 扫到时直接落终态(不执行)。其余状态 noop。
   */
  requestCancel(jobId: string): "cancelled" | "requested" | "noop" {
    return this.tx(() => {
      const row = this.get(jobId);
      if (!row) return "noop";
      if (row.state === "pending" && !row.everClaimed) {
        return this.cancelIfUnclaimed(jobId) ? "cancelled" : "noop";
      }
      if (row.state === "pending" || row.state === "running") {
        this.db.prepare("UPDATE proc_jobs SET cancelRequested=1, updatedAt=? WHERE jobId=?").run(this.now(), jobId);
        return "requested";
      }
      return "noop";
    });
  }

  // ───────────────────────── 保留 ─────────────────────────

  /**
   * 清理:done/cancelled/skipped 超过 `retainMs`(默认 7 天)删;**failed / uncertain / reconciling 不自动删**。
   * `purgeFailed` 时额外删 failed(人工清,`_proc-gc --purge-failed` / `POST /api/proc/purge`);
   * uncertain 须先 `ackUncertain` 转 failed 才会被删。返回删除行数。
   */
  gc(o: { retainMs?: number; purgeFailed?: boolean } = {}): number {
    const cutoff = this.now() - (o.retainMs ?? GC_RETAIN_MS);
    const eligible = "((state IN ('done','cancelled','skipped') AND finishedAt IS NOT NULL AND finishedAt<?)"
      + (o.purgeFailed ? " OR state='failed')" : ")") + (this.hasPartReceipt ? " AND partReceipt IS NULL" : "");
    const canRetire = this.hasUploadTombstones && this.hasPartReceipt;
    return this.tx(() => {
      // A raw non-null receipt, even malformed, remains full prefix/intent authority. Only legacy
      // claimed uploads compact; their deterministic identities never expire or become native proof.
      if (canRetire) this.db.prepare("INSERT INTO proc_upload_tombstones(jobId,logicalKey,generation,orderKey,seq,retiredState,retiredAt) "
        + "SELECT jobId,logicalKey,generation,orderKey,seq,state,? FROM proc_jobs WHERE " + eligible
        + " AND kind='upload-part' AND everClaimed=1").run(this.now(), cutoff);
      return Number(this.db.prepare("DELETE FROM proc_jobs WHERE " + eligible
        + (canRetire ? "" : " AND NOT (kind='upload-part' AND everClaimed=1)")).run(cutoff).changes);
    });
  }
}
