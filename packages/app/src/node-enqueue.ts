/**
 * app/node-enqueue.ts — 节点侧「远端入队通道」(plans/036 §2.4 / T9a):`_enqueue` / `_proc-status` 隐藏命令与
 * 本机 LocalTransport 共用的执行体。**本步无派发方**(T9b 才接),线上行为不变。
 *
 * 安全口径(节点侧,master 传来的路径一律不可信):
 * - 第一期只受理 `kind=remux`;
 * - `assertJobInvariants` 用本节点 `allowedRoots` = 数据根下 `recordings/`、`stage/` + 本节点各任务的输出目录
 *   + 本机 `effectiveHubConfig().stageDir`(可在数据根外,N3);
 * - **realpath 校验**:core 的路径判定是纯字符串、不跟符号链接,`<root>/link -> /etc` 下的路径会放行。
 *   这里把 inputs/outputs 与根都解到真实路径(不存在的路径取「存在的最深祖先 realpath + 余下段」)后再判一次。
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertJobInvariants, decodeProcStatus, getProcessor, stageSessionDir, type EnqueueRequest, type EnqueueResponse, type EnqueueResult, type ProcessJob,
  PART_KINDS, type PartCtx, type ProcessReceipt, type ProcStatusResult, type Processor,
  QUALIFIED_PART_RECEIPT_CAPABILITY, validObservationPolicy, type PartOrigin, type RollingOrderStatus,
} from "@drec/core";
import { BatchRejected, ProcQueueStore, procQueueDbPath, type PartReceiptEnrollment, type ProcJobRecord } from "@drec/proc-queue";
import { readLivePumpAccountIdentity } from "@drec/zero-upload";
import { UPOS_TARGET_ID } from "@drec/bilibili-upload";
import { effectiveHubConfig } from "./disk-gate.js";
import { readOutputLayout, rootStageDir } from "./paths.js";
import { TaskStore } from "./store.js";

/** Kinds accepted over the remote channel: remux plus rolling's upload-part only. */
export function remoteEnqueueKinds(capabilities: readonly string[] = []): readonly string[] {
  return [
    "remux",
    ...(capabilities.includes(PART_KINDS.upload) ? [PART_KINDS.upload] : []),
  ];
}

/** 解析路径到真实路径:存在 → realpath;不存在 → 最深的存在祖先 realpath + 余下段(产物路径可能尚未创建)。 */
export function realpathDeep(p: string): string {
  const abs = resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const up = dirname(cur);
      if (up === cur) return abs; // 到根仍解不开 → 按字面(后续根判定自然拒)
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}

export interface NodeRootsOpts {
  dbPath?: string;
  /** 测试注入:各任务输出目录(缺省读节点 db)。 */
  taskOutDirs?: string[];
  /** 测试注入:hub stageDir(缺省读 effectiveHubConfig)。 */
  stageDir?: string | null;
}

function nodeQueueDbPath(dataRoot: string, dbPath?: string): string {
  return dbPath ?? process.env.DOUYIN_REC_DB ?? procQueueDbPath(dataRoot);
}

function readTaskOutDirs(dataRoot: string, dbPath?: string): string[] {
  // 控制库(issue #750);旧库名不再产生新数据,读了会拿到过时的 outDir。
  const dbFile = nodeQueueDbPath(dataRoot, dbPath);
  if (!existsSync(dbFile)) return [];
  try {
    const store = new TaskStore(dbFile);
    try {
      const fallback = process.env.DOUYIN_REC_OUTPUT ?? join(dataRoot, "recordings");
      return store.listTasks().map((t) => t.outDir ?? fallback);
    } finally {
      store.close();
    }
  } catch {
    return []; // db 打不开 → 只剩固定根(fail-closed 方向:根更少而非更多)
  }
}

function readHubStageDir(): string | null {
  try {
    const eff = effectiveHubConfig();
    const text = eff.json ?? (eff.path && existsSync(eff.path) ? readFileSync(eff.path, "utf-8") : undefined);
    if (!text) return null;
    const dir = (JSON.parse(text) as { stageDir?: unknown }).stageDir;
    return typeof dir === "string" && dir !== "" ? dir : null;
  } catch {
    return null;
  }
}

/** 本节点入队允许根(绝对路径;排除文件系统根,防一条配置放行全盘)。 */
export function nodeAllowedRoots(dataRoot: string, opts: NodeRootsOpts = {}): string[] {
  const root = resolve(dataRoot);
  const stage = opts.stageDir !== undefined ? opts.stageDir : readHubStageDir();
  const cand = [join(root, "recordings"), join(root, "stage"), ...(opts.taskOutDirs ?? readTaskOutDirs(root, opts.dbPath)), ...(stage ? [stage] : [])];
  const out = new Set<string>();
  for (const c of cand) {
    if (!isAbsolute(c)) continue;
    const r = resolve(c);
    if (dirname(r) === r) continue; // "/" 不算根
    out.add(r);
  }
  return [...out];
}

/**
 * realpath 口径的 `assertJobInvariants`:路径与根都解到真实路径后再判(权威),违反抛错;返回**真实路径版**的 job
 * (入队用它:任务表里存真实路径,也就不会在校验后被换链接指向别处)。
 * 先做一次结构预检(根判定放开为 "/",仅此内部调用):必须在 realpath 之前 —— realpathDeep 会把相对路径按 cwd
 * 解成绝对路径,掩盖「须为绝对路径」。
 */
export function assertJobInvariantsReal(job: ProcessJob, allowedRoots: readonly string[]): ProcessJob {
  assertJobInvariants(job, { allowedRoots: [parse(resolve(".")).root] });
  const real: ProcessJob = {
    ...job,
    inputs: job.inputs.map(realpathDeep),
    ...(job.outputs ? { outputs: job.outputs.map(realpathDeep) } : {}),
  };
  assertJobInvariants(real, { allowedRoots: allowedRoots.map(realpathDeep) });
  return real;
}

export interface HandleEnqueueOpts extends NodeRootsOpts {
  /** 测试注入:处理器查找(缺省走 core 注册表)。 */
  getProcessor?: (kind: string) => Processor | undefined;
  log?: (msg: string) => void;
  /** Explicit allow-list (tests); otherwise derived from capabilities. */
  remoteKinds?: readonly string[];
  /** Node capabilities from `_node-capabilities` (processors list). */
  capabilities?: readonly string[];
  /** Force batch semantics: all-or-nothing for biliup groups. */
  batch?: boolean;
}

/**
 * upload-prep writes its parts to this node's stage, never to whatever path the master sent (that is the
 * master's stage; same rule as the blocking node pipeline). Deterministic, so a re-sent job stays identical.
 */
export function localizePrepStage(job: ProcessJob): ProcessJob {
  if (job.kind !== "upload-prep") return job;
  const key = job.orderKey ?? job.logicalKey;
  return { ...job, params: { ...job.params, stageDir: stageSessionDir(rootStageDir(), key, { layout: readOutputLayout() }) } };
}

/**
 * The master cannot stat the node's stage files. The node fills the exact fingerprint at enqueue time;
 * the processor later re-checks it after the transfer before confirming the part.
 */
export function localizeUploadPart(job: ProcessJob, existing?: ProcJobRecord | null): ProcessJob {
  if (job.kind !== PART_KINDS.upload) return job;
  const file = realpathDeep(job.inputs[0]);
  if (!file) throw new Error("upload-part requires one input");
  const st = existing?.partReceipt.kind === "qualified" ? existing.partReceipt.receipt.subject.source.fp : statSync(file);
  const raw: unknown = job.params.ctx;
  const ctx = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Partial<PartCtx> : {};
  return { ...job, params: { ...job.params,
    ctx: { ...ctx, file, fp: { size: st.size, mtimeMs: st.mtimeMs } } } };
}

export function enrollPart(job: ProcessJob, roots: readonly string[], dataRoot: string, opts: HandleEnqueueOpts, existing?: ProcJobRecord | null): PartReceiptEnrollment | undefined {
  if (job.kind !== PART_KINDS.upload) return undefined;
  if (job.params.partWorkflow === "whole-order") throw new Error("Node whole-order upload was removed");
  if (job.params.partReceipt !== undefined) throw new Error("Caller-supplied part proof is forbidden");
  if (job.params.partReceiptVersion !== 1 || job.params.partWorkflow !== "rolling") {
    if (job.params.partReceiptVersion === undefined && job.params.partOrigin === undefined
      && existing?.partReceipt.kind !== "qualified") return undefined;
    throw new Error("Fresh pinned rolling part receipt version is required");
  }
  if (!opts.capabilities?.includes(QUALIFIED_PART_RECEIPT_CAPABILITY)) {
    throw new Error("Qualified part receipt capability is unavailable");
  }
  const selectedPolicy = job.params.observationPolicy;
  if (selectedPolicy !== null && !validObservationPolicy(selectedPolicy)) {
    throw new Error("Explicit null or a valid selected observation policy is required");
  }
  const local = process.env.BILIUP_COOKIE ?? join(dataRoot, "config", "biliup", "cookies.json");
  const cookies = existsSync(local) ? local : String(job.params.cookies ?? "");
  const targetId = job.params.targetId === undefined ? UPOS_TARGET_ID : job.params.targetId;
  if (targetId !== UPOS_TARGET_ID) throw new Error("Selected target does not support qualified native part receipts");
  const account = readLivePumpAccountIdentity(cookies, targetId);
  if (existing && existing.partReceipt.kind !== "qualified")
    throw new Error("Original sealed source identity is unqualified; legacy work requires manual review");
  if (existing?.partReceipt.kind === "qualified") {
    const original = existing.partReceipt.receipt;
    if (!isDeepStrictEqual(original.subject.origin, job.params.partOrigin)
      || !isDeepStrictEqual(original.policy, selectedPolicy)
      || !isDeepStrictEqual(original.subject.account, account)) throw new Error("Protected enrollment inputs or selected account changed");
    return { subject: original.subject, policy: original.policy };
  }
  const origin = job.params.partOrigin as PartOrigin | undefined;
  if (!origin || origin.orderKey !== job.orderKey
    || (origin.kind === "hub" ? origin.planGeneration : origin.kind === "local" ? origin.generation : 0) !== job.generation) {
    throw new Error("Pinned part origin is required before upload enrollment");
  }
  const file = realpathSync(job.inputs[0]!);
  const root = roots.map(realpathDeep).filter(candidate => {
    const suffix = relative(candidate, file);
    return suffix !== ".." && !suffix.startsWith("../") && !suffix.startsWith("..\\") && !isAbsolute(suffix);
  }).sort((left, right) => right.length - left.length)[0];
  if (!root) throw new Error("Sealed source has no allowed root");
  const source = lstatSync(file), sourceRoot = lstatSync(root);
  if (!source.isFile() || !sourceRoot.isDirectory()) throw new Error("Upload source or root is not sealed");
  return {
    subject: { jobId: job.jobId, index: job.seq!, origin, account,
      source: { path: file, root, rootDev: sourceRoot.dev, rootIno: sourceRoot.ino, ctimeMs: source.ctimeMs,
        fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } } },
    policy: selectedPolicy,
  };
}

/** `_enqueue` 执行体:逐 job 受理,单个 job 的拒绝不影响其余。库打不开 → 抛错(命令非零退出,派发方当失败)。 */
export function handleEnqueue(dataRoot: string, req: EnqueueRequest, opts: HandleEnqueueOpts = {}): EnqueueResponse {
  const roots = nodeAllowedRoots(dataRoot, opts);
  const lookup = opts.getProcessor ?? getProcessor;
  const store = new ProcQueueStore(nodeQueueDbPath(dataRoot, opts.dbPath), { log: opts.log });
  try {
    if (opts.batch || req.batch === true) {
      try {
        const kinds = opts.remoteKinds ?? remoteEnqueueKinds(opts.capabilities);
        const jobs: ProcessJob[] = [];
        const partReceipts = new Map<string, PartReceiptEnrollment>();
        for (const job of req.jobs) {
          if (!kinds.includes(job.kind)) throw new Error(`remote enqueue does not accept kind=${job.kind}`);
          const existing = store.get(job.jobId);
          const real = assertJobInvariantsReal(localizeUploadPart(localizePrepStage(job), existing), roots);
          const enrollment = enrollPart(real, roots, dataRoot, opts, existing);
          if (enrollment) partReceipts.set(real.jobId, enrollment);
          jobs.push(real);
        }
        return { v: 1, results: store.enqueueBatch(jobs, { allowedRoots: roots.map(realpathDeep), partReceipts }) };
      } catch (e) {
        // A batch is all-or-nothing. Surface a normal rejected receipt so master maps it to needs_manual
        // instead of treating a permanent item error as an unreachable node and retrying forever.
        const error = e instanceof BatchRejected ? e.message : String((e as Error)?.message ?? e);
        return { v: 1, results: req.jobs.map((job) => ({ jobId: job.jobId, state: "rejected", error })) };
      }
    }
    const results: EnqueueResult[] = req.jobs.map((job) => {
      const reject = (error: string): EnqueueResult => ({ jobId: job.jobId, state: "rejected", error });
      const kinds = opts.remoteKinds ?? remoteEnqueueKinds(opts.capabilities);
      if (!kinds.includes(job.kind)) return reject(`remote enqueue does not accept kind=${job.kind}`);
      let real: ProcessJob;
      let partReceipt: PartReceiptEnrollment | undefined;
      try {
        const existing = store.get(job.jobId);
        real = assertJobInvariantsReal(localizeUploadPart(localizePrepStage(job), existing), roots);
        partReceipt = enrollPart(real, roots, dataRoot, opts, existing);
      } catch (e) {
        return reject((e as Error).message);
      }
      const proc = lookup(job.kind);
      if (!proc) return reject(`节点未注册处理器: ${job.kind}`);
      const why = proc.validate(real);
      if (why) return reject(why);
      // 入队真实路径版 job + 真实路径根:store 内部的字面校验与 realpath 口径一致。
      try { return store.enqueue(real, { allowedRoots: roots.map(realpathDeep), partReceipt }); }
      catch (error) { return reject(String((error as Error).message)); }
    });
    return { v: 1, results };
  } finally {
    store.close();
  }
}

/** One-line reason for a failed queue read (surfaces through the hidden command's `{error}`). */
function shortError(e: unknown): string {
  return String((e as Error)?.message ?? e).slice(0, 200);
}

/**
 * `_proc-status` execution body (issue #470 / #484).
 *
 * - no db file: **queue state unknown** → `queuePresent: false`, receipts empty. Callers must NOT read this as
 *   "that job is not queued": the table may have been deleted, rolled back, or never created. Issue #484.
 * - unreadable db or a failing query: THROW. The hidden command turns that into `{error}` + exit 1,
 *   both transports reject, and the master treats the round as "queue state unknown". A transient db
 *   error must never look like "that job is not queued": that verdict ends format-conversion
 *   followups for good and can bypass the queued-upload guard.
 * - readable db: `queuePresent: true`, receipts are authoritative (absent jobId = not queued).
 *
 * Unknown job ids stay absent from the receipts (readers take absence as "not queued" **only when
 * `queuePresent` is true**).
 */
export function handleProcStatus(dataRoot: string, jobIds: string[], dbPath?: string): ProcStatusResult {
  const path = nodeQueueDbPath(dataRoot, dbPath);
  if (!existsSync(path)) return { receipts: [], queuePresent: false };

  let store: ProcQueueStore;
  try {
    store = new ProcQueueStore(path, { readOnly: true });
  } catch (e) {
    throw new Error(`proc-queue status unavailable: ${shortError(e)}`);
  }
  try {
    if (jobIds.length === 0) store.list({ limit: 0 });
    const out: ProcessReceipt[] = [];
    for (const id of jobIds) {
      const row = store.get(id);
      if (!row) continue;
      out.push({
        jobId: id, state: row.state, stateUpdatedAt: row.updatedAt, ...(row.error ? { error: row.error } : {}), ...(row.bv ? { bv: row.bv } : {}), ...(row.step ? { step: row.step } : {}),
        ...(row.state === "done" && row.resultOutputs ? { outputs: row.resultOutputs } : {}), leaseAlive: store.leaseAlive(row.kind),
        ...(row.targetState ? { targetState: row.targetState } : {}),
        ...(row.partReceipt.kind === "qualified" ? { partReceipt: row.partReceipt.receipt } : {}),
        // Display-only fields for the master queue page (plan 038 PR5).
        attempts: row.attempts, notBefore: row.notBefore, heartbeatAt: store.getLease(row.kind)?.heartbeatAt ?? null,
        ...(row.state === "running" && row.progress ? { progress: row.progress } : {}),
      });
    }
    return decodeProcStatus({ receipts: out, queuePresent: true });
  } catch (e) {
    // Existing but unreadable (not a db, missing tables, lock): report "unknown", never an empty queue.
    throw new Error(`proc-queue status unavailable: ${shortError(e)}`);
  } finally {
    try { store.close(); } catch { /* closing never changes the verdict */ }
  }
}

/** `_proc-status` 的 base64 参数解码(JSON 字符串数组;非法抛错)。 */
export function handleRollingStatus(dataRoot: string, orderKey: string, dbPath?: string): RollingOrderStatus | null {
  if (!orderKey) throw new Error("Rolling order key is required");
  const path = nodeQueueDbPath(dataRoot, dbPath);
  if (!existsSync(path)) return null;
  const store = new ProcQueueStore(path, { readOnly: true });
  try { return store.rollingOrder(orderKey); } finally { store.close(); }
}

export function decodeJobIds(b64: string): string[] {
  const buf = Buffer.from(b64, "base64");
  if (buf.toString("base64").replace(/=+$/, "") !== b64.replace(/=+$/, "")) throw new Error("非法 base64");
  const v = JSON.parse(buf.toString("utf8")) as unknown;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error("jobIds 须为字符串数组");
  return v as string[];
}

export function encodeJobIds(ids: string[]): string {
  return Buffer.from(JSON.stringify(ids), "utf8").toString("base64");
}

/** `_proc-cancel`: request cancel; pending rows are cancelled, running rows are left to the runner. */
export function handleProcCancel(dataRoot: string, jobIds: string[], dbPath?: string): ProcessReceipt[] {
  const path = nodeQueueDbPath(dataRoot, dbPath);
  if (!existsSync(path)) return [];
  const store = new ProcQueueStore(path);
  try {
    const out: ProcessReceipt[] = [];
    for (const id of jobIds) {
      const row = store.get(id);
      if (!row) continue;
      if (row.state === "pending") {
        store.requestCancel(id);
        out.push({ jobId: id, state: store.get(id)?.state ?? "pending", leaseAlive: store.leaseAlive(row.kind) });
      } else {
        store.requestCancel(id);
        out.push({ jobId: id, state: row.state, leaseAlive: store.leaseAlive(row.kind) });
      }
    }
    return out;
  } finally {
    store.close();
  }
}
