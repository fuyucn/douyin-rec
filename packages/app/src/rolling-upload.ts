/**
 * rolling-upload.ts — 「边录边传」录制端的封口收集器(节点队列模式,唯一路径)。
 *
 * 录制进程不 spawn biliup,也不持有上传闸门/槽。每个**已封口**分段只做两件事:
 * 固定本场场键与元数据,然后把该段作为一条 `upload-part` 入节点本地持久队列
 * (`<root>/db/proc-queue.db`)。上传由该节点的 ProcRunner 执行;`accepted` 不是完成,
 * 只有该 P 自己拿到独立 `observed` 回执(账号/稿件/P 标识/源指纹全部匹配)后,
 * `cleanup-part` 才删除**这一个 P** 的源视频。
 *
 * 硬边界(与 core/rolling.ts 的纯判定对齐):
 *   - 只碰**已封口**分段(封口判定 = core.sealedSegmentIndices;正在写的文件永不动)。
 *   - 源视频只在该 P 自己得到 observed 证明后才删;失败/不确定/unknown → **保留源、转人工**,绝不自动重放。
 *   - `.xml` / `.ass` 绝不随分段删(弹幕源不可再生)。
 *   - 入队是唯一出口;队列/表不可用 → 保留源并告警,**不回落**录制端直传。
 *   - 磁盘低于水位 → 拒绝**新开录**;不靠删未确认源腾空间(判定在 core.shouldRefuseNewRecording,由调用方用)。
 *
 * 幂等/重入:段号、场键与 seq 基线持久化在 `{sessionBase}.rolling.json`(节点本地 sidecar),
 * 进程重启后不会重复入队。`accepted` 不阻塞后续 P;`unknown` 提交只保留证据,不自动重放。
 *
 * ⚠️ 会话隔离 + 同场续播(#148):每个会话各有 sidecar/段号;但相邻会话间隔 <= `SAME_BROADCAST_GAP_MS`
 * 视为同一场断流重连,后会话从磁盘上的前序 sidecar 继承 `queueOrderKey` 与段号,不再另起稿件;
 * 前序证据不完整/不确定 → 两个会话都保留、转人工。间隔更大 = 新场次,照常建场键。
 */
import {
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path, { join } from "node:path";
import { canDeleteRollingSource, isSameBroadcast, isSameBroadcastGap, resolveSubmissionTitle, processTimeZone, zonedStamp, DEFAULT_TITLE_TEMPLATE, formatPartTitle, sanitizeStem, headOfLineFilter, planRollingUploads, resolveOutputStem, rollingSidecarPathOf, sealedSegmentIndices, segmentSessionBase, stripVideoExt, withFileLockSync, UploadGate, noteRecorderProgress, recorderIsFinalizing, isSlotBusy, SLOT_BUSY_MARKER, isValidPartSizeMiB, type UploadSlot, type RollingSegment, type RollingOrderStatus, type UploadOwner, type TitleContext } from "@drec/core";
import { addArchiveToSeasonIfConfigured, resolveSeasonSectionId, seasonCheckpointState } from "@drec/bilibili-api";
import { type UploadPartObservation, type UploadTarget } from "@drec/core";
import { type BiliupHooks } from "./upload/biliup.js";
import { readTcpAckedAsync, type AckSample } from "@drec/bilibili-upload";
import { rootBiliupCookies } from "./paths.js";
import { openNodeUploadSlot } from "./node-upload-gate.js";

/** One node-wide upload slot per process; null when the node store cannot be opened (no coordination). */
let sharedSlot: UploadSlot | null | undefined;
export function sharedNodeUploadSlot(log?: (m: string) => void): UploadSlot | null {
  if (sharedSlot === undefined) sharedSlot = openNodeUploadSlot(log ? { log } : {});
  return sharedSlot;
}
import { getHubRule, hubKey } from "./hub-store.js";
import { rootHubConfig, rootHubDir } from "./paths.js";
import { effectiveHubConfig } from "./disk-gate.js";
import { sanitizePathSegment } from "@drec/record-engine";
import type { RollingUploadHook } from "@drec/manager";
// Plan 046 PR6 queue adapters (方案 A). No cycle: rolling-queue imports store/paths/node-enqueue only.
import {
  enqueueRollingUploadPart, enqueueRollingSkipPart, importRollingConfirmedPart, queueOrderHasRows,
  rollingQueueMaxSeq, sealRollingQueue, rollingQueueStatus, type EnqueuePartResult,
} from "./rolling-queue.js";

/** 一个会话的持久化确认状态(防重启后重复投稿)。 */
interface RollingState {
  /** sidecar schema 版本;老文件(0.0.82 之前)无此字段 = v1,读时兼容。 */
  schemaVersion?: number;
  streamKey: string;
  sessionBase: string;
  /**
   * 段号 → 段文件路径(段号按 onSegment 触发顺序)。**必须持久化**:进程重启后新段要从
   * `max(已知段号)+1` 续号,否则新段会被分到「已确认」的段号 → 被跳过 = **漏传**(丢分 P)。
   */
  segments: Array<{ index: number; path: string }>;
  /** 已确认上传(拿到 BV/ack)的**段号**集合。 */
  confirmed: number[];
  /** Positive per-part observations from a target with a qualified native member key. */
  observed?: Array<{
    index: number;
    attemptId: string;
    bv: string;
    nativePartKey: string;
    sourceFingerprint: SegmentFingerprint;
    observedAt: number;
  }>;
  /** 已建稿的 BV(首个封口段建稿成功后落库;空 = 尚未建稿)。 */
  bv?: string;
  accepted?: Array<{ index: number; attemptId: string; bv: string; sourceFingerprint: SegmentFingerprint }>;
  /** 结果不确定的段号(append 失败但可能已提交)—— 转人工,绝不自动重传。 */
  ambiguous?: number[];
  /** plan 046 PR7: sealed parts whose upload is owned by the hub; source is retained for master. */
  hubSkipped?: number[];
  /** Plan 046 PR6: same-broadcast queue order key (all sessions of one broadcast share it). */
  queueOrderKey?: string;
  queueProtocolVersion?: 1;
  /**
   * Plan 046 PR6: same-broadcast key for a MASTER-owned session's skip rows. Local only: the master's
   * hold keys off queueOrderKey, which a hub-owned session must never write.
   */
  hubOrderKey?: string;
  /** Plan 046 PR6: first queue seq for this session (continues across same-broadcast sessions). */
  queueSeqBase?: number;
  /**
   * Persisted request intent before create or append dispatch. Interrupted requests stay held:
   * archive counts cannot identify their result or authorize settlement, replay, or cleanup.
   */
  uploading?: {
    index: number;
    kind: "create" | "append";
    attemptId?: string;
    sourceFingerprint?: SegmentFingerprint;
    accepted?: boolean;
  };
  /**
   * 会话第一段写入时刻(epoch ms)。**必须持久化**:建稿标题里的 `{HH}-{mm}-{ss}` 用它渲染,
   * 若重启后按「本进程首个上报的段」现算(崩溃恢复常见:重启时只见尾段)→ 标题时间漂到收尾时刻,
   * 与文件名/实际开播时间不一致。老文件无此字段 → 回落现算(行为不变)。
   */
  startMs?: number;
  /** Room this session belongs to; lets a successor session recognise same-room sidecars in a shared directory. */
  room?: { platform: string; roomSlug: string };
  /**
   * Issue #148: parts already in `bv` that were contributed by predecessor session(s) of the same broadcast
   * (this session continued their submission instead of creating its own). Persisted order metadata
   * does not grant interrupted-request settlement authority.
   */
  inheritedParts?: number;
  /** Predecessor session base this session continued (diagnostics only). */
  inheritedFrom?: string;
  /**
   * Issue #46: pid of the process that last wrote this sidecar (the recorder, or a successor that took the session
   * over) and when it did so. A successor only takes over leftover segments when this pid is gone; sidecars written
   * before this field existed have neither (legacy → judged by file activity instead).
   */
  ownerPid?: number;
  heartbeatAt?: number;
  /**
   * Issue #309: set once the owner finished this session (session-end flush returned, or a successor finished
   * taking it over). Absent while the owner may still upload it, so the master can tell "owner still working
   * on it" (wait) from "owner gone mid-upload" (manual). Sidecars written before this field existed never have it.
   */
  closedAt?: number;
  /**
   * Season association state (issue #364). Persisted together with the BV so a crash between create and
   * association is recoverable: "pending" = BV saved, add not confirmed; "done"/"failed" = terminal.
   */
  seasonState?: "pending" | "done" | "failed";
  updatedAt: number;
}

/** Outcome of looking for a predecessor session whose submission this session should continue. */
type PredecessorLink =
  | { kind: "none" }
  | { kind: "wait"; reason: string }
  | { kind: "inherit"; bv: string; parts: number; from: string; seasonState?: "pending" | "done" | "failed" }
  | { kind: "uncertain"; reason: string };

type UploadIntent = NonNullable<RollingState["uploading"]>;
type OwnedUploadIntent = { intent: UploadIntent; handoff: string };
type SegmentFingerprint = { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string };

interface SidecarWriteOptions {
  lockHeld?: boolean;
  requireExisting?: boolean;
  beginIntent?: UploadIntent;
  settledIntent?: UploadIntent & { bv: string };
  intentHandoff?: string;
  seasonBv?: string;
}

/** sidecar schema 版本(WAL 字段演进;老文件无此字段 = v1,读时兼容)。 */
const ROLLING_STATE_SCHEMA_VERSION = 2;
/** 碎片段阈值:预计时长低于该秒数的封口段不上传(默认 2s,源保留)。 */
const DEFAULT_MIN_SEGMENT_SEC = 2;

/** Legacy sidecars carry no owner pid: treat the owner as possibly alive while any of its files changed this recently. */
const LEGACY_OWNER_QUIET_MS = 10 * 60_000;
/** Longest a successor waits for a predecessor's (identity-checked) live owner before failing closed. */
const DEFAULT_OWNER_WAIT_MS = 30 * 60_000;
/** The predecessor's last segment must keep the same size across this pause before it counts as sealed. */
const DEFAULT_STABLE_CHECK_MS = 2_000;

/** Does this argv look like this program's `record` subcommand (the process that owns rolling sidecars)? */
export function looksLikeRecordProcess(args: readonly string[]): boolean {
  const hasProgram = args.some((a) => /douyin-rec(\.mjs)?$/.test(a));
  return hasProgram && args.includes("record");
}

/**
 * Read `/proc/<pid>/cmdline` as argv. `null` = no such process; `undefined` = /proc unusable on this platform
 * (caller falls back to a bare kill(pid, 0) probe).
 */
function readProcCmdline(pid: number): string[] | null | undefined {
  if (!existsSync("/proc/self/cmdline")) return undefined;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0").filter((x) => x.length > 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? null : undefined;
  }
}

/**
 * Is `pid` still the recorder that owned a sidecar? kill(pid, 0) alone is fooled by pid reuse (container restarts
 * hand small pids to unrelated processes), so on Linux the command line must also look like our `record`
 * subcommand. A reused pid held by another recorder of this program still counts as alive: the room is not
 * checked (the `--room` argument may be a short link that does not carry the slug), the bounded wait covers it.
 */
function isPidAlive(pid: number, cmdlineOf: (pid: number) => string[] | null | undefined = readProcCmdline): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM = exists but not ours; anything but ESRCH is treated as alive (fail closed).
    if ((e as NodeJS.ErrnoException)?.code === "ESRCH") return false;
  }
  const args = cmdlineOf(pid);
  if (args === undefined) return true; // /proc unavailable: the bare probe is all we have
  if (args === null || args.length === 0) return false; // gone or zombie
  return looksLikeRecordProcess(args);
}

function hasQueueDeliveryFacts(state: RollingState): boolean {
  return !!state.bv || (state.confirmed?.length ?? 0) > 0 || !!state.uploading || (state.inheritedParts ?? 0) > 0
    || (state.accepted?.length ?? 0) > 0 || (state.observed?.length ?? 0) > 0;
}

function hasLegacyQueueHistory(state: RollingState): boolean {
  return hasQueueDeliveryFacts(state) || (state.queueProtocolVersion !== 1 && !!state.queueOrderKey) || !!state.inheritedFrom || (state.ambiguous?.length ?? 0) > 0;
}

function externalQueueHistory(state: RollingState, disk: RollingState, pid: number): boolean {
  if (!hasLegacyQueueHistory(disk)) return false;
  return hasQueueDeliveryFacts(disk) || !!disk.inheritedFrom || (disk.ambiguous?.length ?? 0) > 0
    || disk.queueOrderKey !== state.queueOrderKey || disk.ownerPid !== pid;
}

function queueDeliveryPatch(state: RollingState, disk: RollingState, held: boolean, settledIntent?: UploadIntent): Partial<RollingState> {
  for (const key of ["streamKey", "sessionBase", "bv", "uploading", "inheritedParts"] as const) {
    if (state[key] !== undefined && disk[key] !== undefined && JSON.stringify(state[key]) !== JSON.stringify(disk[key])) {
      throw new Error("Conflicting queue delivery fact: " + key);
    }
  }
  return {
    ...(disk.uploading && !sameUploadIntent(disk.uploading, settledIntent) ? { uploading: disk.uploading } : {}),
    ...(disk.inheritedParts !== undefined ? { inheritedParts: disk.inheritedParts } : {}),
    ambiguous: [...new Set([...(state.ambiguous ?? []), ...(disk.ambiguous ?? [])])].sort((left, right) => left - right),
    ...(held ? {
      queueOrderKey: disk.queueOrderKey ?? state.queueOrderKey, queueSeqBase: disk.queueSeqBase ?? state.queueSeqBase,
      inheritedFrom: disk.inheritedFrom ?? state.inheritedFrom, seasonState: disk.seasonState ?? state.seasonState,
      ownerPid: disk.ownerPid, heartbeatAt: disk.heartbeatAt, closedAt: disk.closedAt,
    } : {}),
  };
}

function sameUploadIntent(left: UploadIntent | undefined, right: UploadIntent | undefined): boolean {
  return !!left && !!right && left.index === right.index && left.kind === right.kind && left.attemptId === right.attemptId
    && JSON.stringify(left.sourceFingerprint) === JSON.stringify(right.sourceFingerprint);
}

function uploadHandoff(state: RollingState, index: number, sourceFingerprint?: SegmentFingerprint): string {
  return JSON.stringify([
    state.streamKey, state.sessionBase, state.startMs, state.room?.platform, state.room?.roomSlug,
    state.queueOrderKey, state.hubOrderKey, state.queueSeqBase, state.inheritedFrom, state.inheritedParts,
    state.segments.find((segment) => segment.index === index)?.path,
    sourceFingerprint ?? (state.uploading?.index === index ? state.uploading.sourceFingerprint : undefined),
  ]);
}

function segmentFingerprint(filePath: string): SegmentFingerprint {
  const stat = statSync(filePath, { bigint: true });
  if (!stat.isFile()) throw new Error("Upload source is not a regular file");
  return {
    dev: stat.dev.toString(), ino: stat.ino.toString(), size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(), ctimeNs: stat.ctimeNs.toString(),
  };
}

function sameSegmentFingerprint(left: SegmentFingerprint | undefined, right: SegmentFingerprint | undefined): boolean {
  return !!left && !!right && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function hasUnobservedAccepted(state: RollingState): boolean {
  return (state.accepted ?? []).some((accepted) => !(state.observed ?? []).some((observed) =>
    observed.index === accepted.index && observed.attemptId === accepted.attemptId && observed.bv === accepted.bv
    && !!observed.nativePartKey && sameSegmentFingerprint(observed.sourceFingerprint, accepted.sourceFingerprint)));
}

function mergeSegmentInventory(state: RollingState, disk: RollingState): RollingState["segments"] {
  const byIndex = new Map<number, RollingState["segments"][number]>();
  const byPath = new Map<string, number>();
  const diskSegments = disk.segments ?? [];
  const diskMaxIndex = diskSegments.reduce((max, segment) => Math.max(max, segment.index), -1);
  for (const segment of state.segments ?? []) {
    const sameIndex = diskSegments.find((existing) => existing.index === segment.index);
    const samePath = diskSegments.find((existing) => existing.path === segment.path);
    if ((sameIndex && sameIndex.path !== segment.path) || (samePath && samePath.index !== segment.index)) {
      throw new Error("Conflicting durable segment identity");
    }
    if (!sameIndex && !samePath && segment.index <= diskMaxIndex) {
      throw new Error("Conflicting durable segment order");
    }
  }
  for (const segment of [...diskSegments, ...(state.segments ?? [])]) {
    const indexed = byIndex.get(segment.index);
    const pathed = byPath.get(segment.path);
    if ((indexed && indexed.path !== segment.path) || (pathed !== undefined && pathed !== segment.index)) {
      throw new Error("Conflicting durable segment identity");
    }
    byIndex.set(segment.index, segment);
    byPath.set(segment.path, segment.index);
  }
  return [...byIndex.values()].sort((left, right) => left.index - right.index);
}

function statePathFor(dir: string, sessionBase: string): string {
  // sidecar 必须与分段文件同目录(下一个会话/重启能读到);base 不含目录,需拼上 dirname。
  return join(dir, `${sessionBase}.rolling.json`);
}

function readState(dir: string, sessionBase: string): RollingState | null {
  try {
    return JSON.parse(readFileSync(statePathFor(dir, sessionBase), "utf-8")) as RollingState;
  } catch {
    return null;
  }
}

/**
 * Atomic sidecar write (tmp → fsync → rename), stamped with the writer's pid + heartbeat. Throws on failure.
 * Runs under the shared sidecar lock so the queue processor's merge cannot land between our read and rename;
 * `merge` receives the current disk state and returns the body to write (the merged state is returned).
 */
function writeStateFile(
  dir: string, state: RollingState, pid: number, nowMs: number,
  merge?: (disk: RollingState | null) => RollingState,
  lock?: { timeoutMs?: number; staleMs?: number },
  preserveOwner?: (state: RollingState) => boolean,
  lockHeld = false,
): RollingState {
  const target = statePathFor(dir, state.sessionBase);
  const write = () => {
    const merged = merge ? merge(readState(dir, state.sessionBase)) : state;
    const ownership = preserveOwner?.(merged) ? {} : { ownerPid: pid, heartbeatAt: nowMs };
    const body = { ...merged, ...ownership, schemaVersion: ROLLING_STATE_SCHEMA_VERSION };
    const tmp = `${target}.tmp.${process.pid}.${Date.now().toString(36)}`;
    try {
      const fd = openSync(tmp, "w", 0o644);
      try {
        writeFileSync(fd, JSON.stringify(body), "utf-8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, target);
      return body;
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* best-effort 清理临时文件 */ }
      throw e;
    }
  };
  return lockHeld ? write() : withFileLockSync(target, write, lock);
}

/** True when `s` still has an unconfirmed, non-empty segment file on disk. */
function hasUnsentContent(s: RollingState): boolean {
  const confirmed = new Set(s.confirmed);
  return (s.segments ?? []).some((x) => {
    if (confirmed.has(x.index)) return false;
    try { return statSync(x.path).size > 0; } catch { return false; }
  });
}

/** Canonical path when the file still exists; deleted sources keep their recorded path. */
function canonicalSourcePath(file: string): string {
  try { return realpathSync(file); } catch { return file; }
}

/** Platform live id the recorder wrote into `{base}.session.json` (issue #320); null when missing or unreadable. */
function readSessionLiveId(dir: string, base: string): string | null {
  try {
    const d = JSON.parse(readFileSync(join(dir, `${base}.session.json`), "utf-8")) as { liveSessionId?: unknown };
    return typeof d.liveSessionId === "string" && d.liveSessionId ? d.liveSessionId : null;
  } catch {
    return null;
  }
}

/** A same-room sidecar found next to this session that started earlier. */
interface PredecessorCand { base: string; s: RollingState; start: number; last: number; lastMedia: number }

export interface RollingUploaderOpts {
  /** 房间身份(删源证据用)。 */
  room: { platform: string; roomSlug: string };
  /**
   * 由会话 base 推 streamKey(默认 `{platform}:{roomSlug}:{YYYY-MM-DD}`,日期取会话 base 里的
   * 时间戳 —— 与 master 的 streamKey 口径一致)。仅用于 sidecar 记录,不参与删源判定。
   */
  streamKeyOf?: (sessionBase: string) => string;
  /** 建稿/上传用的标题与 metadata(来自 hub 规则 upload / hub.config uploadDefaults)。 */
  uploadMeta: {
    tag: string;
    tid: number;
    desc?: string;
    titleTemplate?: string;
    submissionTitleTemplate?: string;
    partTitleTemplate?: string;
    seasonSectionId?: number;
  };
  timeZone?: string;
  /** 缺省 true(仅自己可见);false = 公开。 */
  uploadPrivate?: boolean;
  /** biliup cookies 路径;缺省 env/数据根默认。 */
  cookies?: string;
  /** 封口段「预计时长」低于该秒数 → 不上传(碎片段;源保留,不阻塞后续段)。默认 2。 */
  minSegmentSec?: number;
  /** 分 P 数查询接缝(append 幂等核对 / 崩溃恢复);缺省 {@link countVideoParts}。 */
  countPartsRaw?: (bv: string, cookies: string) => Promise<number | null>;
  /** 限流闸门;缺省按节点本地库装配(与节点侧上传同一账号键)。 */
  gate?: UploadGate;
  /**
   * Node-wide upload slot (plan 038 PR4). **Default = no slot**: the slot is opened by the CLI wiring
   * (one per node, shared with the queue path), because a caller that does not know the node's data root
   * must not silently lock against a real on-disk slot.
   */
  slot?: UploadSlot | null;
  /** 槽等待上限;超过则本段本轮放弃(保留源,下轮重试)。默认 30 分钟。 */
  slotWaitMs?: number;
  log?: (msg: string) => void;
  /** 上传目标(阶段 1b-3)。缺省 → biliup target;测试可注入假 target。 */
  upload?: UploadTarget;
  /** Per-socket TCP acked reader for the biliup child (test seam); default async `ss`. */
  readAcked?: (pid: number) => AckSample | Promise<AckSample>;
  /** Whether sampling is worth doing now (test seam); default: the recorder is in the finalizing phase. */
  shouldSample?: () => boolean;
  /** Progress report sink (test seam); default reports to the recorder state file. */
  noteProgress?: () => void;
  /** How often the live biliup child is sampled for progress; default 30s. */
  progressIntervalMs?: number;
  /** 删源接缝(测试注入);缺省 fs.rm。返回是否删除成功。 */
  removeFile?: (p: string) => boolean;
  /** 时间源(测试注入)。 */
  now?: () => number;
  /** Pid stamped into sidecars as the owner (test seam; default `process.pid`). */
  pid?: number;
  /** Liveness probe for a predecessor's owner pid (test seam; default `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean;
  /** /proc/<pid>/cmdline reader for the default owner-identity check (test seam; null = no process, undefined = no /proc). */
  procCmdline?: (pid: number) => string[] | null | undefined;
  /** How long to keep waiting for a live predecessor owner before failing closed (default 30 min). */
  ownerWaitMs?: number;
  /** Alert channel for rolling cases that need a human (same sink as the recorder's error notifications). */
  notify?: (message: string) => void;
  /** Pause between the two size checks of a predecessor's last segment (default 2s; tests pass 0). */
  stableCheckMs?: number;
  /** Plan 046 PR7: evaluated at each seal; master = write skipped(hub-owned) instead of uploading. */
  uploadOwner?: () => UploadOwner;
  /** Test/production seam for the queue skip write; omitted = no queue write (tests/back-compat). */
  enqueueHubSkipped?: (input: {
    file: string; index: number; seq?: number; streamKey: string; title?: string; expectedDurationSec?: number; confirmedAt?: number;
  }) => boolean | void;
  /** The recorder only enqueues upload-part rows; the node runner uploads and cleanup-part deletes. */
  /** Test seam for the enqueue adapter; production resolves it lazily (module cycle avoidance). */
  enqueueQueuePart?: (input: {
    file: string; index: number; seq?: number; orderKey: string; bv?: string; expectedDurationSec?: number; taskId?: number;
    recordRoot?: string;
    meta: { cookies: string; title: string; tid: number; tag: string; desc?: string; public: boolean; seasonSectionId?: number; partTitleTemplate?: string; titleCtx?: TitleContext };
  }) => EnqueuePartResult;
  sealQueue?: (orderKey: string, files: readonly string[], broadcastEnded: boolean) => void;
  /** Test seam for the skipped placeholder (empty/fragment parts). */
  enqueueQueueSkip?: (input: {
    file: string; index: number; seq?: number; orderKey: string; expectedDurationSec?: number; taskId?: number;
    recordRoot?: string;
    meta: { cookies: string; title: string; tid: number; tag: string; desc?: string; public: boolean; seasonSectionId?: number; partTitleTemplate?: string; titleCtx?: TitleContext };
  }) => EnqueuePartResult;
  /** Compatibility seam; legacy confirmation is not qualified per-part observation. */
  importQueueConfirmed?: (input: {
    file: string; index: number; seq?: number; orderKey: string; bv: string; expectedDurationSec?: number; taskId?: number;
    recordRoot?: string;
    withCleanup?: boolean;
    meta: { cookies: string; title: string; tid: number; tag: string; desc?: string; public: boolean; seasonSectionId?: number; partTitleTemplate?: string; titleCtx?: TitleContext };
  }) => EnqueuePartResult;
  /** Highest seq already present for one order key (restart/same-broadcast continuation). */
  queueMaxSeq?: (orderKey: string) => number;
  /**
   * Plan 046 PR6 rollback guard: does the node queue still own parts of this order (open rows only)?
   * Production wires the proc-queue lookup; missing = no guard (legacy callers unchanged).
   */
  queueOrderHasRows?: (orderKey: string) => boolean;
  /** Durable order snapshot; used to seal a crashed predecessor before continuing it. */
  queueStatus?: (orderKey: string) => RollingOrderStatus | null;
  /** Delay before retrying a failed queue enqueue (tests pass 0). */
  queueRetryMs?: number;
  /** Compatibility option; queue admission no longer queries archive counts. */
  queueProofRetryMs?: number;
  /** Compatibility option; count retries cannot authorize legacy queue delivery. */
  queueProofMaxAttempts?: number;
  /**
   * Sidecar lock budget (two writers: the recorder and the queue processor). The default (5s) already
   * outlives any realistic holder, but a loaded host can be configured higher instead of letting a
   * single slow writer poison the whole session (rework addendum 13).
   */
  sidecarLock?: { timeoutMs?: number; staleMs?: number };
  /** Task id stamped onto queue rows (owner routing for alerts). */
  taskId?: number;
  /** Trusted local recording root when it sits outside the data root (`record --out`). */
  recordRoot?: string;
}

/**
 * 边录边传执行器(一个会话一个实例)。调用方:
 *   - `onSegment(path)` → {@link noteSegment} 记录段序 + 触发一次 {@link flush}(fire-and-forget);
 *   - 会话收尾 → `await flush({ recordingActive:false })` 处理最后一段并等上传完成;
 *   - 建稿 BV 经 {@link bv} 暴露,供调用方回传 master(可选)。
 */
export class RollingUploader {
  private readonly o: RollingUploaderOpts;
  private readonly log: (m: string) => void;
  private readonly now: () => number;
  private readonly minSegmentSec: number;
  private readonly pid: number;
  private readonly pidAlive: (pid: number) => boolean;
  /** 段文件所在目录(首个段确定;sidecar 写在这里)。 */
  private segDir = "";
  private state: RollingState;
  /** 段路径 → 段号(按首次上报顺序)。 */
  private readonly indexByPath = new Map<string, number>();
  /** 串行链:同一会话的上传/删除严格串行(防并发 append 撞稿 + 防重入)。 */
  private chain: Promise<unknown> = Promise.resolve();
  /** 会话第一段写入时刻(epoch ms)—— 标题 `{HH}-{mm}-{ss}` 用它,避免用上传时刻漂移。 */
  private firstSegMtimeMs = 0;
  /** sidecar 原子写失败 → true:停止上传/删源(保留源,状态不可信,转人工)。 */
  private stateUntrusted = false;
  /** 已记过「碎片段跳过」日志的段号(避免每轮 flush 刷屏)。 */
  private readonly loggedSkipped = new Set<number>();
  /** Plan 046 PR6: indices already enqueued (or placeholder-queued) in queue mode; in-memory only. */
  private readonly queuedIndices = new Set<number>();
  /** Pending queue-enqueue retry timer (PR6 MEDIUM 7: session-end flush is one-shot). */
  private queueRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** recordingActive of the latest failed queue flush (retry must not force false). */
  private queueRetryActive = false;
  /** Session head-of-line holds cannot be bypassed by later flushes. */
  private readonly queueBlocked = new Set<number>();
  /** Alerts already sent for this session (one per reason/index, not per flush). */
  private readonly queueNotified = new Set<string>();
  private sidecarEstablished = false;
  private queueHeldDelivery = false;
  private closing: { broadcastEnded: boolean } | null = null;

  constructor(o: RollingUploaderOpts) {
    this.o = o;
    this.log = o.log ?? ((m: string): void => console.error(m));
    this.now = o.now ?? Date.now;
    this.minSegmentSec = Math.max(0, o.minSegmentSec ?? DEFAULT_MIN_SEGMENT_SEC);
    this.pid = o.pid ?? process.pid;
    this.pidAlive = o.isPidAlive ?? ((pid: number): boolean => isPidAlive(pid, o.procCmdline));
    this.segDir = "";
    // 初始 state 占位;真正的 sessionBase 由首个段确定(见 noteSegment)。
    this.state = { streamKey: "", sessionBase: "", segments: [], confirmed: [], updatedAt: this.now() };
  }

  /**
   * 记录一个分段(按 `onSegment` 触发顺序分配段号)。**首个段确定会话 base**,
   * 并从磁盘回读该会话的 sidecar(进程重启幂等)。
   */
  noteSegment(filePath: string): number {
    // 会话 base + sidecar 必须先加载(重建 indexByPath),再查「本路径是否已分过号」——
    // 顺序颠倒会让重启后同一路径被当新段,分到已确认段号之外的号 → 重复上传该段(丢幂等)。
    if (!this.state.sessionBase) {
      const dir = path.dirname(filePath);
      this.loadSession(dir, segmentSessionBase(path.basename(filePath)) ?? stripVideoExt(path.basename(filePath)));
    }
    const existing = this.indexByPath.get(filePath);
    if (existing != null) return existing;
    if (this.firstSegMtimeMs === 0) {
      try { this.firstSegMtimeMs = statSync(filePath).mtimeMs; } catch { this.firstSegMtimeMs = this.now(); }
    }
    // 段号单调递增(不能复用已确认段号):取当前最大值 +1。
    const idx = this.indexByPath.size === 0 ? 0 : Math.max(...this.indexByPath.values()) + 1;
    this.indexByPath.set(filePath, idx);
    const preserveHandoff = !!this.state.uploading || (this.state.ambiguous?.length ?? 0) > 0 || this.queueHeldDelivery;
    const inferredStartMs = Number.isFinite(this.firstSegMtimeMs) && this.firstSegMtimeMs > 0 ? this.firstSegMtimeMs : this.now();
    this.state = {
      ...this.state,
      segments: [...(this.state.segments ?? []), { index: idx, path: filePath }],
      // 首段时刻一旦确定就落盘(此后不覆盖):崩溃恢复的建稿标题必须用原始开播时刻。
      startMs: this.state.startMs ?? (preserveHandoff ? undefined : inferredStartMs),
      updatedAt: this.now(),
    };
    this.persist();
    return idx;
  }

  /** Load (or initialise) the sidecar of session `base` in `dir`; rebuilds the path → index map. */
  private loadSession(dir: string, base: string): void {
    const loaded = readState(dir, base);
    this.sidecarEstablished = loaded !== null || existsSync(statePathFor(dir, base));
    this.queueHeldDelivery = loaded !== null && hasLegacyQueueHistory(loaded);
    this.state = loaded ?? {
      streamKey: this.o.streamKeyOf?.(base) ?? `${this.o.room.platform}:${this.o.room.roomSlug}:${base}`,
      sessionBase: base,
      room: { platform: this.o.room.platform, roomSlug: this.o.room.roomSlug },
      segments: [],
      confirmed: [],
      queueProtocolVersion: 1,
      updatedAt: this.now(),
    };
    // 重启读回建稿时刻:标题时间锚定**会话首段**,不受「重启后先看到哪个段」影响。
    if (Number.isFinite(this.state.startMs) && (this.state.startMs ?? 0) > 0) {
      this.firstSegMtimeMs = this.state.startMs as number;
    }
    // 重启/换进程读到「已确认」段 → 需要补删「确认了但没删成」的源(崩溃窗口:确认后、删前被杀)。

    // 从持久化状态重建「路径 → 段号」映射(重启后段号续号,不漏传、不重复建稿)。
    for (const s of this.state.segments ?? []) {
      if (s && typeof s.path === "string" && typeof s.index === "number") this.indexByPath.set(s.path, s.index);
    }
    this.segDir = dir;
    // Owner flip (node -> master) or a sidecar left by an older build (addendum 10/11).

  }

  /** 当前 BV(建稿后;诊断/回传用)。 */
  get bv(): string | undefined { return this.state.bv; }
  /** 已确认段号(诊断/测试)。 */
  get confirmedIndices(): number[] { return [...this.state.confirmed]; }
  /** 结果不确定段号(转人工;诊断/测试)。 */
  get ambiguousIndices(): number[] { return [...(this.state.ambiguous ?? [])]; }

  /**
   * 原子写 sidecar(WAL 语义):先写临时文件 → fsync → rename 原子替换。失败**不静默**:
   * 置 `stateUntrusted`(保留源、停止自动上传/删源,转人工)并打日志。
   */
  private persist(options: SidecarWriteOptions = {}): boolean {
    if (this.stateUntrusted) return false;
    // 防御:还没上报过任何分段就没有 sessionBase → 没有可写的 sidecar 路径(拼出来会落到进程 cwd
    // 的 `.rolling.json`)。此时无事可持久化,直接跳过,绝不写脏文件。
    if (!this.state.sessionBase || !this.segDir) return true;
    const target = statePathFor(this.segDir, this.state.sessionBase);
    try {
      // The queue runner may have written bv/confirmed into the sidecar. Merge on disk under the
      // shared lock before writing so the recorder's in-memory state cannot erase them (two writers,
      // one file); the lock is what makes the merge race-free, not just best-effort.
      this.writeSidecar({}, options);
      return true;
    } catch (e) {
      this.stateUntrusted = true;
      this.log(
        `[rolling] ⚠️ sidecar 原子写失败(${target}),会话幂等状态不可信 → 停止自动上传并保留源(转人工): ` +
        String((e as Error)?.message ?? e).slice(0, 200),
      );
      // Queue mode: losing the sidecar silently stops every enqueue, which must reach a human
      // (rework addendum 10). Same dedupe key as the flush-time alert.
      this.notifyOnce("untrusted", "[rolling-queue] Sidecar persistence failed; stop admission and preserve source and history for manual review");
      return false;
    }
  }

  /**
   * Write the sidecar under the shared lock, merging runner-written fields from disk first.
   * Returns the merged state (also installed as this.state).
   */
  private writeSidecar(patch: Partial<RollingState> = {}, options: SidecarWriteOptions = {}): RollingState {
    const base = { ...this.state, ...patch };
    const merged = writeStateFile(this.segDir, base, this.pid, this.now(),
      (disk) => {
        if (!disk && (options.requireExisting || this.sidecarEstablished || existsSync(statePathFor(this.segDir, base.sessionBase)))) {
          throw new Error("Established sidecar is unavailable; preserve predecessor ownership and source");
        }
        return this.mergeSidecarState(base, disk, options);
      }, this.o.sidecarLock,
      (state) => this.queueHeldDelivery
        || (!options.beginIntent && (!!state.uploading || (state.ambiguous?.length ?? 0) > 0)), options.lockHeld);
    this.state = merged;
    this.sidecarEstablished = true;
    return merged;
  }

  private assertSidecarIntent(state: RollingState, disk: RollingState, options: SidecarWriteOptions): void {
    const diskIntent = disk.uploading;
    if (options.seasonBv && (state.bv !== options.seasonBv || disk.bv !== options.seasonBv
      || state.sessionBase !== disk.sessionBase || state.streamKey !== disk.streamKey
      || state.room?.platform !== disk.room?.platform || state.room?.roomSlug !== disk.room?.roomSlug
      || ((diskIntent || (disk.ambiguous?.length ?? 0) > 0)
        && (disk.ownerPid !== this.pid || !sameUploadIntent(state.uploading, diskIntent))))) {
      throw new Error("Season checkpoint does not match the owned durable archive");
    }
    const guardedIntent = options.beginIntent ?? options.settledIntent;
    if (guardedIntent && (options.intentHandoff !== uploadHandoff(disk, guardedIntent.index, guardedIntent.sourceFingerprint)
      || options.intentHandoff !== uploadHandoff(state, guardedIntent.index, guardedIntent.sourceFingerprint))) {
      throw new Error("Upload handoff changed during the owned attempt");
    }
    if (options.beginIntent) {
      if (diskIntent || !sameUploadIntent(state.uploading, options.beginIntent)
        || (disk.ownerPid !== undefined && disk.ownerPid !== this.pid)
        || disk.bv !== state.bv || disk.inheritedParts !== state.inheritedParts
        || (disk.ambiguous?.length ?? 0) > 0 || (state.ambiguous?.length ?? 0) > 0
        || (disk.confirmed ?? []).some((index) => !(state.confirmed ?? []).includes(index))
        || (state.confirmed ?? []).some((index) => !(disk.confirmed ?? []).includes(index))) {
        throw new Error("A different or unresolved upload intent already owns this sidecar");
      }
    } else if (options.settledIntent) {
      const settled = options.settledIntent;
      if (!sameUploadIntent(diskIntent, settled) || state.uploading || disk.ownerPid !== this.pid
        || (disk.ambiguous?.length ?? 0) > 0 || (state.ambiguous?.length ?? 0) > 0
        || (!(state.confirmed ?? []).includes(settled.index)
          && !(state.accepted ?? []).some((entry) => entry.index === settled.index && entry.attemptId === settled.attemptId
            && entry.bv === settled.bv && sameSegmentFingerprint(entry.sourceFingerprint, settled.sourceFingerprint)))
        || state.bv !== settled.bv
        || disk.inheritedParts !== state.inheritedParts || (disk.confirmed ?? []).includes(settled.index)
        || (disk.confirmed ?? []).some((index) => !(state.confirmed ?? []).includes(index))
        || (state.confirmed ?? []).some((index) => index !== settled.index && !(disk.confirmed ?? []).includes(index))
        || (settled.kind === "create" ? disk.bv !== undefined : disk.bv !== settled.bv)) {
        throw new Error("Upload settlement does not match the owned intent and confirmed result");
      }
    } else {
      const pendingIntent = state.uploading;
      const inventory = pendingIntent ? { ...disk, segments: mergeSegmentInventory(state, disk) } : disk;
      if (pendingIntent && uploadHandoff(state, pendingIntent.index) !== uploadHandoff(inventory, pendingIntent.index)) {
        throw new Error("Durable upload handoff changed while the intent remains unresolved");
      }
      if (state.uploading && !sameUploadIntent(state.uploading, diskIntent)) {
        throw new Error("In-memory upload intent is missing or differs from the durable sidecar");
      }
    }
    if (state.bv && disk.bv && state.bv !== disk.bv) {
      throw new Error("Conflicting durable archive identity");
    }
  }

  /** Merge durable bv/confirmed/queueOrderKey written by the queue runner into this in-memory state. */
  private mergeSidecarState(state: RollingState, disk: RollingState | null, options: SidecarWriteOptions = {}): RollingState {
    if (!disk) return state;
    this.assertSidecarIntent(state, disk, options);
    const diskIntent = disk.uploading;
    if (externalQueueHistory(state, disk, this.pid)) this.queueHeldDelivery = true;
    const confirmed = [...new Set([...(state.confirmed ?? []), ...(disk.confirmed ?? [])])].sort((a, b) => a - b);
    const observedByPart = new Map<string, NonNullable<RollingState["observed"]>[number]>();
    const acceptedByPart = new Map<number, NonNullable<RollingState["accepted"]>[number]>();
    for (const entry of [...(disk.accepted ?? []), ...(state.accepted ?? [])]) {
      const previous = acceptedByPart.get(entry.index);
      if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) throw new Error("Conflicting accepted upload receipt");
      acceptedByPart.set(entry.index, entry);
    }
    for (const entry of [...(disk.observed ?? []), ...(state.observed ?? [])]) {
      const key = entry.bv + "\0" + entry.index;
      const previous = observedByPart.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) {
        throw new Error("Conflicting native upload observation");
      }
      observedByPart.set(key, entry);
    }
    const protectedIntent = !options.settledIntent && (!!diskIntent || (disk.ambiguous?.length ?? 0) > 0);
    const preservePending = protectedIntent;
    const merged: RollingState = {
      ...(preservePending ? disk : state),
      ...(preservePending && sameUploadIntent(state.uploading, diskIntent) && state.uploading?.accepted
        ? { uploading: state.uploading } : {}),
      ...(state.bv ? { bv: state.bv } : disk.bv ? { bv: disk.bv } : {}),
      segments: mergeSegmentInventory(state, disk),
      ...queueDeliveryPatch(state, disk, this.queueHeldDelivery, options.settledIntent),
      ...(preservePending ? {
        ...(options.seasonBv ? { seasonState: state.seasonState } : {}),
      } : {}),
      ambiguous: [...new Set([...(state.ambiguous ?? []), ...(disk.ambiguous ?? [])])].sort((a, b) => a - b),
      ...(observedByPart.size > 0 ? { observed: [...observedByPart.values()].sort((a, b) => a.index - b.index) } : {}),
      ...(acceptedByPart.size > 0 ? { accepted: [...acceptedByPart.values()].sort((a, b) => a.index - b.index) } : {}),
      ...(state.bv ? {} : disk.bv ? { bv: disk.bv } : {}),
      ...(state.queueOrderKey ? {} : disk.queueOrderKey ? { queueOrderKey: disk.queueOrderKey } : {}),
      ...(state.hubOrderKey ? {} : disk.hubOrderKey ? { hubOrderKey: disk.hubOrderKey } : {}),
      confirmed: preservePending ? disk.confirmed : confirmed,
      updatedAt: this.queueHeldDelivery ? disk.updatedAt : state.updatedAt,
    };
    return merged;
  }

  private isEmptySegment(seg: RollingSegment): boolean {
    // Read the real size: a 0-byte segment (ffmpeg reports `Opening` before any write) uploads as
    // duration=0 and Bilibili rejects the whole submission (state -16, irreversible). Independent of
    // the previous segment's mtime, which is gone once that source was uploaded and deleted.
    // An unreadable file counts as empty: nothing safe to upload, source kept.
    try { return statSync(seg.path).size <= 0; } catch { return true; }
  }

  /**
   * 判断封口段是否为「碎片段」(时长小于 {@link minSegmentSec})。
   * 时长用「本段 mtime − 上一段 mtime」近似(上一段关闭 ≈ 本段开始)。段 0 无前驱 → 恒非碎片
   * (P1 必传)。碎片段不上传、不删、不阻塞后续段(内容缺口极小,交给人工)。
   * 前驱 mtime 不可用(前驱源已上传并删除)时本判定放行,由 {@link isEmptySegment} 的真实大小检查兜底。
   */
  private isFragment(seg: RollingSegment, rolling: readonly RollingSegment[]): boolean {
    if (this.minSegmentSec <= 0 || seg.index === 0) return false;
    const prev = rolling.find((s) => s.index === seg.index - 1);
    if (!prev || prev.mtimeMs <= 0 || seg.mtimeMs <= prev.mtimeMs) return false;
    return seg.mtimeMs - prev.mtimeMs < this.minSegmentSec * 1000;
  }

  /**
   * 处理当前已知分段:算封口段 → 上传未确认者 → 确认后删该段源视频。
   * 同一会话的调用严格串行(chain),可并发安全触发(如 onSegment 与收尾同时)。
   */
  flush(input: { recordingActive: boolean }): Promise<{ uploaded: number[]; deleted: string[]; ambiguous: number[] }> {
    const run = this.chain.then(
      () => this._flush(input.recordingActive),
      () => this._flush(input.recordingActive),
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async _flush(recordingActive: boolean): Promise<{ uploaded: number[]; deleted: string[]; ambiguous: number[] }> {
    return this._flushQueue(recordingActive);
  }

  /**
   * Plan 046 PR6 queue-mode flush: enqueue one upload-part per sealed, non-skipped segment.
   * Nothing is uploaded or deleted here: no biliup spawn, no slot, no gate, no unlink.
   */
  private async _flushQueue(recordingActive: boolean): Promise<{ uploaded: number[]; deleted: string[]; ambiguous: number[] }> {
    if (!this.state.sessionBase || !this.segDir) return { uploaded: [], deleted: [], ambiguous: [] };
    if (this.stopQueueUntrusted()) return { uploaded: [], deleted: [], ambiguous: this.ambiguousIndices };
    if (this.holdQueueDelivery()) return { uploaded: [], deleted: [], ambiguous: this.ambiguousIndices };
    if (this.queueBlocked.size > 0) return { uploaded: [], deleted: [], ambiguous: [...new Set([...this.ambiguousIndices, ...this.queueBlocked])] };
    const confirmed = new Set(this.state.confirmed);
    const ambiguous = new Set(this.state.ambiguous ?? []);
    const plan = this.planPendingFrom(recordingActive, this.now(), confirmed, ambiguous);
    const rolling = plan.rolling;
    const sealed = plan.sealed;

    const orderKey = this.queueOrderKey();
    if (orderKey === null || this.holdQueueDelivery()) return { uploaded: [], deleted: [], ambiguous: [...ambiguous] };
    let seqBase: number;
    try { seqBase = this.queueSeqBase(orderKey); } catch (error) {
      this.queueFailed(0, String((error as Error).message), recordingActive);
      return { uploaded: [], deleted: [], ambiguous: [...ambiguous] };
    }
    if (this.stopQueueUntrusted() || this.holdQueueDelivery()) return { uploaded: [], deleted: [], ambiguous: this.ambiguousIndices };
    if (ambiguous.size > 0) {
      // Ambiguous legacy segments are never retried automatically (duplicate append risk).
      this.notifyOnce("ambiguous", "边录边传队列模式:存在结果不确定的段,该段及之后不入队,保留源待人工");
    }
    const queued: number[] = [];
    for (const seg of rolling) {
      if (this.queueBlocked.has(seg.index)) break;
      if (this.queuedIndices.has(seg.index)) continue;
      if (!sealed.has(seg.index)) continue;
      if (this.state.hubSkipped?.includes(seg.index)) continue;
      // Ambiguous head-of-line: this segment and everything after it stays out of the queue (risk 7).
      if (ambiguous.size > 0 && [...ambiguous].some((a) => a <= seg.index)) break;
      const seq = seqBase + seg.index + 1;
      let meta: ReturnType<RollingUploader["queueMetaFor"]>;
      try {
        meta = this.queueMetaFor(seg);
      } catch (e) {
        this.queueFailed(seg.index, "元数据渲染失败: " + String((e as Error)?.message ?? e).slice(0, 160), recordingActive);
        break;
      }
      const skip = this.isEmptySegment(seg) || this.isFragment(seg, rolling);
      const local = { file: seg.path, index: seg.index, seq, orderKey,
        ...(this.o.taskId !== undefined ? { taskId: this.o.taskId } : {}),
        ...(this.o.recordRoot ? { recordRoot: this.o.recordRoot } : {}), meta };
      const r = skip ? this.o.enqueueQueueSkip?.(local) : this.o.enqueueQueuePart?.(local);
      if (r === "blocked") {
        this.queueBlocked.add(seg.index);
        ambiguous.add(seg.index);
        this.notifyOnce("blocked:" + seg.index, "[rolling-queue] Part requires qualified observation; preserve source and hold successors for manual review");
        break;
      }
      if (r === "terminal") {
        // Already failed/cancelled: keep the source, stop retrying (notify once), let a human decide.
        this.notifyOnce("terminal:" + seg.index, "边录边传队列模式:段 " + seg.index + " 已有失败/取消记录,保留源待人工");
        this.queueBlocked.add(seg.index);
        break;
      }
      if (r === "failed") {
        this.queueFailed(seg.index, skip ? "空/碎片段占位失败" : "入队失败", recordingActive);
        break; // head-of-line: later parts wait so seq stays gapless
      }
      if (r !== undefined) {
        this.queuedIndices.add(seg.index);
        queued.push(seg.index);
      }
    }
    if (queued.length > 0) {
      this.log("[rolling-queue] queued parts " + queued.join(",") + " (runner uploads, cleanup-part deletes after confirmation)");
      noteRecorderProgress();
    }
    if (this.closing) this.stampClosed(this.closing.broadcastEnded);
    return { uploaded: queued, deleted: [], ambiguous: [...new Set([...ambiguous, ...this.queueBlocked])] };
  }

  /**
   * Same-broadcast order key. Queue-mode predecessors have no bv, so this deliberately uses
   * locatePredecessor (gap/live-id rule) instead of findPredecessor (which demands a bv). Null = fail closed.
   */
  private queueOrderKey(): string | null {
    const existing = this.state.queueOrderKey;
    if (existing) return existing;
    const found = this.locatePredecessor();
    // `streamKey` already carries the session base (`platform:room:base`); appending it again would
    // split one broadcast into two order keys (enqueue and seal would disagree).
    let key = this.state.streamKey
      || `${this.o.room.platform}:${this.o.room.roomSlug}:${this.state.sessionBase}`;
    if (found.kind === "uncertain") {
      this.notifyOnce("predecessor", "边录边传队列模式:无法确认同场前序会话,本会话暂不入队,保留源: " + found.reason);
      return null;
    }
    if (found.kind === "found") {
      const prev = found.prev;
      // Keep the legacy uncertainty gate: an interrupted upload in the predecessor is not a safe
      // continuation base (missing part / duplicate append would go unnoticed).
      if (prev.s.uploading) {
        this.notifyOnce("pred-intent", "边录边传队列模式:前序会话有未结算的上传意图,本会话暂不入队,保留源");
        return null;
      }
      if ((prev.s.ambiguous?.length ?? 0) > 0) {
        this.notifyOnce("pred-ambiguous", "边录边传队列模式:前序会话有结果不确定的段,本会话暂不入队,保留源");
        return null;
      }
      if (this.ownerMayBeAlive(prev.s, prev.last)) {
        this.notifyOnce("pred-owner", "边录边传队列模式:前序会话的录制进程可能仍存活,本会话暂不入队,保留源");
        return null;
      }
      const startMs = this.state.startMs ?? (this.firstSegMtimeMs || this.now());
      const prevLiveId = readSessionLiveId(this.segDir, prev.base);
      const ownLiveId = readSessionLiveId(this.segDir, this.state.sessionBase);
      const same = prev.s.bv
        ? isSameBroadcast({ aLiveId: prevLiveId, bLiveId: ownLiveId, gapMs: startMs - prev.last })
        : (() => {
          if (prevLiveId && ownLiveId && prevLiveId !== ownLiveId) return false;
          const ref = prev.lastMedia > 0 ? prev.lastMedia : prev.last;
          return isSameBroadcastGap(startMs - ref);
        })();
      if (same) {
        if (hasLegacyQueueHistory(prev.s)) {
          this.notifyOnce("legacy-queue-predecessor", "[rolling-queue] Legacy predecessor lacks qualified observation; preserve source and queue ownership for manual review");
          return null;
        }
        if (prev.s.queueOrderKey) {
          // A crash before markClosed leaves the predecessor session unsealed; the store rejects every
          // later session until it is sealed. Seal it only when its whole inventory was admitted.
          if (!this.sealPredecessorSession(prev.s.queueOrderKey, prev.s.segments.map(segment => canonicalSourcePath(segment.path)))) return null;
          key = prev.s.queueOrderKey;
        } else if (prev.s.segments.length > 0) {
          this.notifyOnce("predecessor-unadmitted", "[rolling-queue] Predecessor has unadmitted sources; preserve both sessions for manual review");
          return null;
        }
      }
    }
    this.state = { ...this.state, queueOrderKey: key, queueProtocolVersion: 1, updatedAt: this.now() };
    if (!this.persist()) {
      this.stateUntrusted = true;
      this.notifyOnce("persist-key", "边录边传队列模式:场键落盘失败,停止入队并保留源");
      return null;
    }
    return key;
  }

  /** Seal a crashed predecessor's admitted session so the successor can continue the same order. */
  private sealPredecessorSession(orderKey: string, rawFiles: readonly string[]): boolean {
    const files = rawFiles.map(canonicalSourcePath);
    if (files.length === 0) return true;
    const session = rollingSidecarPathOf(files[0]!);
    const status = this.o.queueStatus?.(orderKey) ?? null;
    if (!status) return true;
    const manifest = status.manifest;
    // `closed` is irreversible: a later same-broadcast session must not retry into it.
    if (manifest.closed) {
      this.notifyOnce("predecessor-closed", "边录边传:前序队列已收口,同场后会话需人工核对(保留源)");
      return false;
    }
    if (manifest.sealedSessions.includes(session)) return true;
    const admitted = manifest.sources.filter(source => source.session === session);
    // Skips are admitted without a jobId; completeness is the sidecar inventory, not upload ownership.
    const sameInventory = admitted.length === files.length
      && files.every(file => admitted.some(source => source.file === file))
      && admitted.every(source => files.includes(source.file));
    if (!sameInventory) {
      this.notifyOnce("predecessor-unadmitted", "边录边传:前序会话存在未入队尾段,本会话不入队(保留两个会话,转人工)");
      return false;
    }
    try {
      (this.o.sealQueue ?? sealRollingQueue)(orderKey, files, false);
      return true;
    } catch (error) {
      this.notifyOnce("predecessor-seal", "边录边传:前序会话封口失败,本会话不入队(保留源): " + String((error as Error).message).slice(0, 160));
      return false;
    }
  }

  /**
   * First queue seq for this session: continues after queue rows and inherited predecessor parts.
   * `persist=false` (master-owned rooms) recomputes from the store each flush instead of writing the
   * baseline into the sidecar.
   */
  private queueSeqBase(orderKey: string): number {
    const queueMax = Math.max(0, this.o.queueMaxSeq?.(orderKey) ?? 0);
    const inherited = Math.max(0, this.state.inheritedParts ?? 0);
    const base = Math.max(queueMax, inherited);
    if (typeof this.state.queueSeqBase === "number") return this.state.queueSeqBase;
    this.state = { ...this.state, queueSeqBase: base, updatedAt: this.now() };
    if (!this.persist()) {
      this.stateUntrusted = true;
      this.notifyOnce("persist-base", "边录边传队列模式:seq 基线落盘失败,停止入队并保留源");
    }
    return base;
  }
  /** Fully resolved biliup metadata for one part (same values the legacy path sends). */
  private queueMetaFor(seg: RollingSegment): {
    cookies: string; title: string; tid: number; tag: string; desc?: string; public: boolean; seasonSectionId?: number; partTitleTemplate?: string; titleCtx?: TitleContext;
  } {
    const cookies = this.o.cookies ?? process.env.BILIUP_COOKIE ?? rootBiliupCookies();
    const base = segmentSessionBase(path.basename(seg.path)) ?? this.state.sessionBase;
    const startMs = this.firstSegMtimeMs || this.state.startMs || this.now();
    const timeZone = this.o.timeZone ?? processTimeZone();
    const titleCtx: TitleContext = { sessionBase: base, startMs, timeZone };
    const stem = resolveOutputStem({
      template: this.o.uploadMeta.titleTemplate, sessionBase: base, startMs,
      timeZone,
    });
    const title = resolveSubmissionTitle({
      submissionTemplate: this.o.uploadMeta.submissionTitleTemplate,
      template: this.o.uploadMeta.titleTemplate, stem,
      ctx: titleCtx,
    });
    return {
      cookies, title, tid: this.o.uploadMeta.tid, tag: this.o.uploadMeta.tag,
      ...(this.o.uploadMeta.desc ? { desc: this.o.uploadMeta.desc } : {}),
      public: this.o.uploadPrivate === false,
      ...(this.o.uploadMeta.partTitleTemplate ? { partTitleTemplate: this.o.uploadMeta.partTitleTemplate, titleCtx } : {}),
      ...(this.o.uploadMeta.seasonSectionId ? { seasonSectionId: this.o.uploadMeta.seasonSectionId } : {}),
    };
  }

  /** Enqueue failure must be visible and retried: session-end flush is one-shot (TODO(?): no orphan scan yet). */
  private queueFailed(index: number, what: string, recordingActive: boolean, terminal = false): void {
    this.notifyOnce("fail:" + index, "边录边传队列模式:段 " + index + " " + what + ",保留源" + (terminal ? "待人工" : "并稍后重试"));
    if (terminal) return;
    // A later failure may know that recording has finished; the retry must use the LATEST state, never
    // the first failure's: an active failure followed by a session-end failure must retry with
    // recordingActive=false, otherwise the tail segment is never sealed and never enqueued.
    this.scheduleQueueRetry(recordingActive);
  }

  /** Schedule (at most one) delayed queue flush; the timer reads the LATEST recording state. */
  private scheduleQueueRetry(recordingActive: boolean): void {
    this.queueRetryActive = recordingActive;
    if (this.queueRetryTimer) return;
    const timer = setTimeout(() => {
      this.queueRetryTimer = null;
      // Never force recordingActive=false: that would seal the still-growing newest segment.
      void this.flush({ recordingActive: this.queueRetryActive }).catch(() => undefined);
    }, this.o.queueRetryMs ?? 60_000);
    timer.unref?.();
    this.queueRetryTimer = timer;
  }

  private holdQueueDelivery(): boolean {
    let blocked = hasQueueDeliveryFacts(this.state);
    try {
      const disk = withFileLockSync(statePathFor(this.segDir, this.state.sessionBase), () => readState(this.segDir, this.state.sessionBase), this.o.sidecarLock);
      if (!disk) throw new Error("Queue sidecar is unavailable");
      blocked ||= hasQueueDeliveryFacts(disk);
      this.state = this.mergeSidecarState(this.state, disk);
    } catch {
      this.stateUntrusted = true;
      this.notifyOnce("queue-delivery-read", "[rolling-queue] Cannot refresh delivery state; preserve source and history for manual review");
      return true;
    }
    if (!blocked && !this.queueHeldDelivery) return false;
    this.notifyOnce("queue-delivery-hold", "[rolling-queue] Legacy delivery lacks qualified per-part observation; preserve source, intent and ownership for manual review");
    return true;
  }

  /**
   * Queue mode: a failed sidecar write stops every enqueue, which must never be only a log line
   * (rework addendum 9). Returns true when this flush must stop.
   */
  private stopQueueUntrusted(): boolean {
    if (!this.stateUntrusted) return false;
    this.notifyOnce("untrusted", "[rolling-queue] Sidecar state is untrusted; stop admission and preserve source and history for manual review");
    return true;
  }

  /** One alert per reason for this session (flush runs on every seal). */
  private notifyOnce(key: string, msg: string): void {
    if (this.queueNotified.has(key)) return;
    this.queueNotified.add(key);
    this.log("[rolling-queue] " + msg);
    try { this.o.notify?.(msg); } catch { /* alert is best-effort */ }
  }

  private planPendingFrom(
    recordingActive: boolean,
    nowMs: number,
    confirmed: ReadonlySet<number>,
    ambiguous: ReadonlySet<number>,
  ): { rolling: RollingSegment[]; sealed: Set<number>; pending: RollingSegment[]; hubOwned: RollingSegment[] } {
    const rolling: RollingSegment[] = [...this.indexByPath.entries()].map(([p, index]) => {
      let mtimeMs = 0;
      try { mtimeMs = statSync(p).mtimeMs; } catch { mtimeMs = 0; }
      return { path: p, index, mtimeMs };
    });
    // 封口判定(唯一真理 = core.sealedSegmentIndices),grace 恒为 0:
    //   - 录制中:最新段**恒不封口**(只有「出现后继段」才封口),grace 根本不参与判定;
    //   - 收尾(recordingActive=false):调用方契约是**录制进程已退出** —— manager 在
    //     `await recorder.stop()`(SIGINT + 8s SIGKILL 兜底)之后才调 `onSessionEnd`,最后一段不会再增长。
    //   ⚠️ 这里曾经沿用 `DEFAULT_SEAL_GRACE_MS`(3s):而「刚写完就收尾」的末段 mtime 距今 < 3s
    //   → 判不出封口 → **末段永不上传、源永残留**(master 见「有 rolling.bv 但仍有 ts」→ 整场转人工)。
    //   收尾是**一次性**调用(不重试),所以这个宽限没有任何补救机会,只有害处。见 rolling-upload.test.ts
    //   「默认收尾 flush 上传末段」回归用例。
    // "Recording stopped" is authoritative: the last segment cannot grow, so seal it even when its
    // mtime is equal to (or ahead of) our clock. Same convention as node-remux (`nowMs: Infinity`).
    const sealOpts = { recordingActive, nowMs: recordingActive ? nowMs : Number.POSITIVE_INFINITY, sealGraceMs: 0 };
    const sealed = sealedSegmentIndices(rolling, sealOpts);
    const submitted = new Set([...confirmed, ...(this.state.accepted ?? []).map((entry) => entry.index)]);
    const planned = planRollingUploads(rolling, sealOpts, submitted);
    const hubOwned: RollingSegment[] = [];
    const hubOwnedIndices = new Set(hubOwned.map((s) => s.index));
    // 头阻塞:ambiguous 段及其后的段一律不外发(B 站 append 只能追加末尾,缺口不可逆)。
    const headBlocked = headOfLineFilter(planned.filter((s) => !hubOwnedIndices.has(s.index)), ambiguous);
    const hubSkipped = new Set(this.state.hubSkipped ?? []);
    const pending: RollingSegment[] = [];
    for (const s of headBlocked) {
      if (hubSkipped.has(s.index)) continue;
      if (this.isEmptySegment(s)) {
        if (this.loggedSkipped.has(s.index)) continue;
        this.loggedSkipped.add(s.index);
        this.log(`[rolling] 段 ${s.index} 为 0 字节,不上传、保留源(转人工处理)`);
        continue;
      }
      if (this.isFragment(s, rolling)) {
        if (this.loggedSkipped.has(s.index)) continue;
        this.loggedSkipped.add(s.index);
        this.log(`[rolling] 段 ${s.index} 时长过短(< ${this.minSegmentSec}s),不上传、保留源(转人工处理)`);
        continue;
      }
      pending.push(s);
    }
    return { rolling, sealed, pending, hubOwned };
  }

  /**
   * Issue #148: find the predecessor session (same room, sidecar in the same directory) whose submission this
   * session must continue. Derived from on-disk state, never process memory, so a restart re-derives the same link.
   * Fail closed: anything we cannot judge (unreadable sidecar near this session, pending create/append intent,
   * ambiguous segments, a submission-less session with create intent) returns `uncertain` — the caller then neither
   * creates nor appends. A gap above SAME_BROADCAST_GAP_MS means a new broadcast → `none` (new submission).
   */
  private locatePredecessor():
    | { kind: "none" }
    | { kind: "uncertain"; reason: string }
    | { kind: "found"; prev: PredecessorCand } {
    const own = this.state.sessionBase;
    const startMs = this.state.startMs ?? (this.firstSegMtimeMs || this.now());
    let names: string[];
    try {
      names = readdirSync(this.segDir).filter((f) => f.endsWith(".rolling.json"));
    } catch (e) {
      return { kind: "uncertain", reason: `读不到会话目录: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
    }
    const cands: PredecessorCand[] = [];
    for (const f of names) {
      const base = f.slice(0, -".rolling.json".length);
      if (base === own) continue;
      let s: RollingState;
      try {
        s = JSON.parse(readFileSync(join(this.segDir, f), "utf-8")) as RollingState;
        if (!s || typeof s !== "object" || !Array.isArray(s.confirmed)) throw new Error("bad shape");
      } catch {
        // Unreadable sidecar: its room/BV are unknown. Only matters when it was written near this session.
        let m = 0;
        try { m = statSync(join(this.segDir, f)).mtimeMs; } catch { /* treat as unknown time */ }
        if (m === 0 || isSameBroadcastGap(startMs - m)) return { kind: "uncertain", reason: `前序 sidecar 不可读(${f})` };
        continue;
      }
      const sameRoom = s.room
        ? s.room.platform === this.o.room.platform && s.room.roomSlug === this.o.room.roomSlug
        : typeof s.streamKey === "string" && s.streamKey.startsWith(`${this.o.room.platform}:${this.o.room.roomSlug}:`);
      if (!sameRoom) continue;
      const num = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);
      let lastMedia = 0;
      for (const seg of s.segments ?? []) {
        try { lastMedia = Math.max(lastMedia, statSync(seg.path).mtimeMs); } catch { /* segment already deleted */ }
      }
      const last = Math.max(num(s.updatedAt), lastMedia);
      const start = num(s.startMs) || num(s.updatedAt);
      if (start >= startMs) continue; // not a predecessor
      cands.push({ base, s, start, last, lastMedia });
    }
    // Sessions that never created or intended a submission have nothing to continue, unless they still hold
    // non-empty unconfirmed segments: a slot-starved session that never got to create (issue #309 review). Its
    // content would have to lead the submission; this session fails closed instead of creating one without it.
    // A queue-mode predecessor is meaningful even with no bv/intent/unsent content: its parts may already
    // be uploaded and their sources deleted (cleanup-part is the only deleter), and its bv never reached
    // the sidecar. Without this the successor takes a fresh key and creates a SECOND draft.
    // A predecessor's queue key is meaningful even after its confirmed sources were cleaned.
    const meaningful = cands.filter((c) => c.s.bv || c.s.uploading || (c.s.ambiguous?.length ?? 0) > 0
      || hasUnsentContent(c.s) || !!c.s.queueOrderKey);
    if (meaningful.length === 0) return { kind: "none" };
    const prev = meaningful.reduce((a, b) => (b.start > a.start ? b : a));
    const prevLiveId = readSessionLiveId(this.segDir, prev.base);
    const ownLiveId = readSessionLiveId(this.segDir, own);
    if (!prev.s.bv) {
      // A BV-less predecessor is an ordinary upload candidate for the master, which joins only by its time window
      // (measured from the video end) and lets the live id only split. Use the same rule here, from the same clock
      // (segment mtimes, not sidecar writes: `closedAt` can land a slot wait later), so the master never uploads it
      // while this session also takes it over (#317 / #321 review).
      if (prevLiveId && ownLiveId && prevLiveId !== ownLiveId) return { kind: "none" };
      const ref = prev.lastMedia > 0 ? prev.lastMedia : prev.last;
      if (!isSameBroadcastGap(startMs - ref)) return { kind: "none" };
      return { kind: "found", prev };
    }
    // Issue #320: with a BV the master closes the session out without uploading, so the live id decides (also
    // across a long recorder gap); without ids on both sides the 60-minute gap rule applies.
    if (!isSameBroadcast({ aLiveId: prevLiveId, bLiveId: ownLiveId, gapMs: startMs - prev.last })) return { kind: "none" };
    return { kind: "found", prev };
  }

  /** Is the process that owned predecessor sidecar `s` possibly still running? Unknown owner → judged by file activity. */
  private ownerMayBeAlive(s: RollingState, lastActivityMs: number): boolean {
    const pid = s.ownerPid;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      // Same process: the earlier session ended (its onSessionEnd was awaited before this one started).
      return pid === this.pid ? false : this.pidAlive(pid);
    }
    const hb = typeof s.heartbeatAt === "number" && Number.isFinite(s.heartbeatAt) ? s.heartbeatAt : 0;
    return this.now() - Math.max(hb, lastActivityMs) < LEGACY_OWNER_QUIET_MS;
  }

  /**
   * Stamp the session as finished by its owner (issue #309). Queued on the serial chain so it lands after the
   * session-end flush; an intent or leftover segment may remain (they are reported as-is, not resolved here).
   */
  markClosed(broadcastEnded = false): Promise<void> {
    this.closing = { broadcastEnded: this.closing?.broadcastEnded === true || broadcastEnded };
    const run = this.chain.then(() => this.stampClosed(this.closing?.broadcastEnded ?? broadcastEnded), () => this.stampClosed(this.closing?.broadcastEnded ?? broadcastEnded));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private stampClosed(broadcastEnded: boolean): void {
    if (!this.state.sessionBase) return;
    if (this.state.uploading) return;
    if (this.stopQueueUntrusted() || this.holdQueueDelivery()) return;
    if (this.queueBlocked.size > 0) return;
    if (this.state.segments.some(segment => !this.queuedIndices.has(segment.index))) {
      this.scheduleQueueRetry(false);
      return;
    }
    if (this.state.queueOrderKey) {
      try {
        (this.o.sealQueue ?? sealRollingQueue)(this.state.queueOrderKey, this.state.segments.map(segment => canonicalSourcePath(segment.path)), broadcastEnded);
      } catch (error) {
        this.queueFailed(-1, String((error as Error).message), false);
        return;
      }
    }
    const previous = this.state;
    this.state = { ...this.state, closedAt: this.now(), updatedAt: this.now() };
    if (!this.persist({ requireExisting: true })) { this.state = previous; return; }
    this.closing = null;
  }
}

/** 规则/hub.config 上传 metadata 的读取(两个公开解析器的共同实现)。 */
function resolveRollingUploadMetaInner(
  platform: string,
  roomSlug: string,
): { meta: RollingUploaderOpts["uploadMeta"]; private: boolean; partSizeMiB?: number } {
  // hub 规则(现读不缓存;无规则/坏 JSON → null)。A disabled rule or a stage-only rule
  // must not leak upload metadata: a manually started stream-upload task could otherwise
  // inherit a stale `private:false` and publish irreversibly.
  const rule = getHubRule(rootHubDir(), hubKey(platform, roomSlug));
  const mode = rule?.pipeline?.upload?.mode;
  const ruleActive = rule?.enabled !== false && (mode === "upload" || mode === "rolling");
  let uploadDefaults: {
    tag?: string; tid?: number; desc?: string; titleTemplate?: string;
    submissionTitleTemplate?: string; partTitleTemplate?: string; seasonSectionId?: number;
  } = {};
  try {
    // `serve` may be running with --hub-config, settings, or inline JSON. The child record
    // process receives the effective source through DOUYIN_REC_HUB_CONFIG(_JSON); reading
    // only rootHubConfig() would silently ignore the configuration the user is running.
    const eff = effectiveHubConfig();
    const text = eff.json !== undefined
      ? eff.json
      : readFileSync(eff.path || rootHubConfig(), "utf-8");
    const raw = JSON.parse(text) as {
      uploadDefaults?: typeof uploadDefaults;
      uploadMeta?: typeof uploadDefaults;
    };
    // `uploadMeta` is the documented legacy alias; keep both paths on one resolver.
    uploadDefaults = raw.uploadDefaults ?? raw.uploadMeta ?? {};
  } catch {
    /* 无 hub.config → 用规则/内置默认 */
  }
  const up = ruleActive ? rule?.pipeline?.upload : undefined;
  const seasonSectionId = resolveSeasonSectionId(up?.seasonSectionId, uploadDefaults.seasonSectionId);
  return {
    meta: {
      tag: up?.tag || uploadDefaults.tag || "直播,录像",
      tid: up?.tid ?? uploadDefaults.tid ?? 21,
      desc: up?.desc ?? uploadDefaults.desc,
      titleTemplate: (up?.titleTemplate ?? "").trim() || uploadDefaults.titleTemplate,
      submissionTitleTemplate: (up?.submissionTitleTemplate ?? "").trim() || uploadDefaults.submissionTitleTemplate,
      partTitleTemplate: (up?.partTitleTemplate ?? "").trim() || uploadDefaults.partTitleTemplate,
      ...(seasonSectionId ? { seasonSectionId } : {}),
    },
    // 可见性:规则 upload.private 缺省 true(= 仅自己可见)。**保守默认 true**(公开是不可逆的曝光)。
    private: up?.private !== false,
    ...(isValidPartSizeMiB(up?.partSizeMiB) ? { partSizeMiB: up.partSizeMiB } : {}),
  };
}

/**
 * 上传 metadata 的**唯一解析处**(规则 upload > hub.config uploadDefaults > 内置默认)。
 *
 * 边录边传(rolling)与 0 落盘流式直传共用它:两条路都建稿,用户在 hub 规则里配的分区/标签/标题/
 * 可见性必须同样生效。此前它是私有函数,0 落盘路径只能退回 CLI 默认值 —— 规则里配的标题模板会
 * 静默失效,这种「看起来配了其实没生效」正是要避免的。
 */
export function resolveRollingUploadMeta(
  platform: string,
  roomSlug: string,
): { meta: RollingUploaderOpts["uploadMeta"]; private: boolean; partSizeMiB?: number } {
  return resolveRollingUploadMetaInner(platform, roomSlug);
}

/**
 * 0 落盘流式直传(plans/039)建稿用的 metadata。
 *
 * `tid` / `tag` / `private` 与边录边传**同一处解析**(规则 upload > hub.config uploadDefaults >
 * 内置默认)。为什么这三项必须接进来:它们在 hub 规则里配了却对 0 落盘路径静默失效,会导致
 * 稿件投到错误分区/标签,或该房间要求公开时变成私稿 —— 都是不可逆的投稿事故。
 * 标题见 {@link resolveStreamUploadTitle};显式 `--stream-upload-*` 参数继续优先。
 */
export function resolveStreamUploadMeta(
  platform: string,
  roomSlug: string,
): { tid: number; tag: string; desc?: string; partTitleTemplate?: string; seasonSectionId?: number; partSizeMiB?: number; private: boolean } {
  const { meta, private: isPrivate, partSizeMiB } = resolveRollingUploadMetaInner(platform, roomSlug);
  return {
    tid: meta.tid,
    tag: meta.tag,
    ...(meta.desc ? { desc: meta.desc } : {}),
    ...(meta.partTitleTemplate ? { partTitleTemplate: meta.partTitleTemplate } : {}),
    ...(meta.seasonSectionId ? { seasonSectionId: meta.seasonSectionId } : {}),
    ...(partSizeMiB ? { partSizeMiB } : {}),
    private: isPrivate,
  };
}

/**
 * 0 落盘的稿件标题:显式参数优先,否则按 hub 规则/submission 模板渲染,回落 `{name}_{date}`。
 *
 * 0 落盘没有录像文件名可继承(标题此前只能来自 CLI `--name`,规则里配的模板对它无效),
 * 所以渲染口径与边录边传的建稿渲染保持同一套(core 的 `resolveSubmissionTitle`)。
 */
export function resolveStreamUploadTitle(o: {
  platform: string;
  roomSlug: string;
  /** Explicit CLI title override (manual debug runs); wins over hub templates. */
  explicit?: string;
  /** Anchor name for `{name}`; falls back to the room slug. */
  anchorName: string;
  /** Session start time (epoch ms) for `{date}`/`{HH}-{mm}-{ss}`; reuse it across restarts. */
  startMs: number;
  timeZone?: string;
  /** Live stream title for `{title}`; absent until the first stream acquisition. */
  liveTitle?: string;
  /**
   * Master-delivered metadata (hub-managed side node, issue #331). When given it is the ONLY source:
   * the node's own rule directory is empty and must not be consulted.
   */
  meta?: RollingUploaderOpts["uploadMeta"];
}): string {
  const explicit = (o.explicit ?? "").trim();
  if (explicit) return explicit.slice(0, 80);
  const meta = o.meta ?? resolveRollingUploadMetaInner(o.platform, o.roomSlug).meta;
  const timeZone = o.timeZone ?? processTimeZone();
  // A bare anchor name has no `YYYY-MM-DD_HH-mm-ss` suffix, so `{name}` is not derivable from
  // `sessionBase` alone. Prefix the start stamp, then the shared renderer sees the same shape
  // rolling upload gets from a recorded segment's filename.
  const z = zonedStamp(o.startMs, timeZone);
  const sessionBase = `${o.anchorName.trim() || o.roomSlug}_${z.date}_${z.hh}-${z.mm}-${z.ss}`;
  const ctx = { sessionBase, startMs: o.startMs, timeZone, ...(o.liveTitle ? { liveTitle: o.liveTitle } : {}) };
  // The built-in default is date-only, which cannot distinguish two broadcasts on the same
  // day. Zero-disk has no filename to inherit the start time from, so only the *default*
  // gains the start stamp; an explicit template is honored verbatim.
  const explicitTemplate = (meta.titleTemplate ?? "").trim();
  const timedTemplate = explicitTemplate || `${DEFAULT_TITLE_TEMPLATE}_{HH}-{mm}-{ss}`;
  let stem: string;
  try {
    stem = resolveOutputStem({ template: timedTemplate, sessionBase, startMs: o.startMs, timeZone, ...(o.liveTitle ? { liveTitle: o.liveTitle } : {}) });
  } catch {
    // Zero-disk has no filename, so a strict stem failure must not abort recording. Keep a
    // safe, truncated fallback for `resolveSubmissionTitle`; the submission title itself is
    // rendered loosely and capped at 80 chars.
    stem = (sanitizeStem(`${o.anchorName.trim() || o.roomSlug}_${z.date}`) || o.roomSlug).slice(0, 80);
  }
  return resolveSubmissionTitle({
    submissionTemplate: meta.submissionTitleTemplate,
    template: timedTemplate,
    stem,
    ctx,
  });
}

/** Rolling's default part title: the recorded segment stem (`sanitizePathSegment(name)_stamp_NNN`), capped at 80. */
function rollingStyleStem(
  name: string,
  z: { date: string; hh: string; mm: string; ss: string },
  partIndex: number,
): string {
  const idx = String(Math.max(partIndex - 1, 0)).padStart(3, "0");
  const tail = `_${z.date}_${z.hh}-${z.mm}-${z.ss}_${idx}`;
  const head = (sanitizePathSegment(name) || "live").slice(0, 80 - tail.length);
  return `${head}${tail}`;
}

/**
 * Render a zero-disk part title from the hub `partTitleTemplate`. Without a template, fall back to
 * what rolling upload shows (the recorded segment stem `{name}_{date}_{HH-mm-ss}_{NNN}`), never the
 * internal spool file name.
 */
export function resolveStreamPartTitle(o: {
  platform: string;
  roomSlug: string;
  anchorName: string;
  startMs: number;
  timeZone?: string;
  liveTitle?: string;
  partIndex: number;
  partTotal?: number;
  /** Master-delivered metadata (issue #331); the only source when given. */
  meta?: RollingUploaderOpts["uploadMeta"];
}): string {
  const meta = o.meta ?? resolveRollingUploadMetaInner(o.platform, o.roomSlug).meta;
  const timeZone = o.timeZone ?? processTimeZone();
  const z = zonedStamp(o.startMs, timeZone);
  const sessionBase = `${o.anchorName.trim() || o.roomSlug}_${z.date}_${z.hh}-${z.mm}-${z.ss}`;
  return formatPartTitle(meta.partTitleTemplate, {
    sessionBase,
    startMs: o.startMs,
    timeZone,
    ...(o.liveTitle ? { liveTitle: o.liveTitle } : {}),
    partIndex: o.partIndex,
    partTotal: o.partTotal,
  }, "plain") ?? rollingStyleStem(o.anchorName || o.roomSlug, z, o.partIndex);
}

/**
 * **装配边录边传钩子工厂**(供 `record` 子命令 / serve 注入 session)。
 *
 * 语义:`enabled=true`(= 任务的**派生字段 `rollingEffective`**)时返回一个工厂,每次 `_startInner`
 * 造一个**本会话专属**的 {@link RollingUploader} 钩子;否则返回 undefined(**完全不启用**,行为不变)。
 *
 * 为什么在 app 而非 cli:metadata 来自 hub 规则 + hub.config(文件),app 已有 hub-store/paths,
 * 且 manager(录制端)只认 `makeRolling` 接口 —— 上传/删源实现全在 app,manager 零依赖。
 *
 * ⚠️ **判定不在这里**(issue #40):是否边录边传、以及「多节点重复投稿闸门」(边录边传是**录制节点
 * 自己**建稿,多节点同录一个房间会各建一稿,B 站不可逆)全部由 master 用 core `resolveRollingPolicy`
 * 一次算定,写进任务派生字段 `rollingEffective` 下发(见 cli 的 `desiredFor` 与 app 的
 * `refreshLocalRollingEffective`)。本工厂**只信 `o.enabled`**,不读 hub 规则做判定。
 * 没有新旧路径开关:开 = 每个封口段入节点持久队列,关 = 该场走 Hub 管线。
 * (上传 metadata 仍在 `resolveRollingUploadMeta` 读规则 —— 下发 metadata 属 S9,本 PR 未做。)
 */
export function makeRollingUploadHookFactory(o: {
  enabled: boolean;
  platform: string;
  roomSlug: string;
  /** Task id stamped onto queue rows (alerts route to it). */
  taskId?: number;
  /** Trusted local recording root outside the data root (`record --out`). */
  recordRoot?: string;
  /** Test seams for the queue adapters; production resolves them lazily inside the hook. */
  enqueueQueuePart?: RollingUploaderOpts["enqueueQueuePart"];
  enqueueQueueSkip?: RollingUploaderOpts["enqueueQueueSkip"];
  sealQueue?: RollingUploaderOpts["sealQueue"];
  importQueueConfirmed?: RollingUploaderOpts["importQueueConfirmed"];
  /** Test seam for the highest seq already present in one order. */
  queueMaxSeq?: RollingUploaderOpts["queueMaxSeq"];
  /** Production rollback guard: are there upload-part rows for this order key? */
  queueOrderHasRows?: RollingUploaderOpts["queueOrderHasRows"];
  queueStatus?: RollingUploaderOpts["queueStatus"];
  timeZone?: string;
  uploadPrivate?: boolean;
  cookies?: string;
  minSegmentSec?: number;
  log?: (msg: string) => void;
  /** Alert sink for cases needing a human (wired to the recorder's notifier in the CLI). */
  notify?: (message: string) => void;
  upload?: UploadTarget;
  countPartsRaw?: (bv: string, cookies: string) => Promise<number | null>;
  removeFile?: (p: string) => boolean;
  now?: () => number;
  gate?: UploadGate;
  /** Node-wide upload slot (plan 038 PR4); undefined = open the node's own slot, null = do not use one. */
  slot?: UploadSlot | null;
  /** plan 046 PR7: evaluated per seal; master skips node upload and writes the queue placeholder. */
  uploadOwner?: () => UploadOwner;
  enqueueHubSkipped?: RollingUploaderOpts["enqueueHubSkipped"];
}): (() => RollingUploadHook) | undefined {
  // TODO(?): plan 046 PR6 will move the seal hook into the queue path; until then this hub-owned
  // branch only covers sessions where rolling upload is enabled. Non-rolling hub rooms get their
  // skip rows when PR6 wires the shared seal hook.
  if (!o.enabled) return undefined;
  return () => {
    const { meta, private: isPrivate } = resolveRollingUploadMeta(o.platform, o.roomSlug);
    const uploader = new RollingUploader({
      room: { platform: o.platform, roomSlug: o.roomSlug },
      uploadMeta: meta,
      timeZone: o.timeZone,
      uploadPrivate: o.uploadPrivate ?? isPrivate,
      cookies: o.cookies,
      minSegmentSec: o.minSegmentSec,
      log: o.log,
      notify: o.notify,
      upload: o.upload,
      countPartsRaw: o.countPartsRaw,
      removeFile: o.removeFile,
      now: o.now,
      gate: o.gate,
      uploadOwner: o.uploadOwner,
      enqueueHubSkipped: o.enqueueHubSkipped,
      ...(o.taskId !== undefined ? { taskId: o.taskId } : {}),
      ...(o.recordRoot ? { recordRoot: o.recordRoot } : {}),
      enqueueQueuePart: o.enqueueQueuePart ?? enqueueRollingUploadPart,
      enqueueQueueSkip: o.enqueueQueueSkip ?? enqueueRollingSkipPart,
      sealQueue: o.sealQueue ?? sealRollingQueue,
      importQueueConfirmed: o.importQueueConfirmed ?? importRollingConfirmedPart,
      queueMaxSeq: o.queueMaxSeq ?? rollingQueueMaxSeq,
      queueOrderHasRows: o.queueOrderHasRows ?? queueOrderHasRows,
      queueStatus: o.queueStatus ?? rollingQueueStatus,
      // One slot per node process, shared with the queue's biliup processor (plan 038 PR4).
      // Queue mode must never take the upload slot (the runner owns the only uploader).

    });
    // Issue #322: the manager may hand us the predecessor's tail as a gate. Registering a segment must still
    // happen immediately (the sidecar is the crash-recovery source), but the upload starts only after the gate.
    let uploadGate: Promise<void> | null = null;
    let gateSettled = false;
    let uploadPending = false;
    const flushActive = (): void => {
      if (uploadGate && !gateSettled) { uploadPending = true; return; }
      uploadPending = false;
      void uploader.flush({ recordingActive: true }).catch(() => undefined);
    };
    const releaseGate = (): void => {
      gateSettled = true;
      if (uploadPending) flushActive();
    };
    return {
      setUploadGate: (gate: Promise<void>): void => {
        uploadGate = gate;
        gateSettled = false;
        // finishRolling never rejects its barrier; the rejection branch is defensive for future implementations.
        void gate.then(releaseGate, releaseGate);
      },
      onSegment: (p: string): void => {
        uploader.noteSegment(p);
        // 每产生新段 → 尝试处理:新段存在即意味着**旧段已封口**(滚动即封口)。fire-and-forget,
        // 不阻塞录制;串行链保证同一会话不并发上传。失败/不确定在 uploader 内部转人工(保留源)。
        flushActive();
      },
      onSessionEnd: async (info): Promise<void> => {
        if (uploadGate) { try { await uploadGate; } catch { /* defensive: flush below */ } }
        gateSettled = true;
        uploadPending = false;
        try {
          await uploader.flush({ recordingActive: false });
        } finally { await uploader.markClosed(info?.broadcastEnded === true); }
      },
    };
  };
}
