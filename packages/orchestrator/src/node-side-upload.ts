/**
 * node-side-upload.ts — 节点侧上传(**experimental**,见 plans/027)的 master 侧全部逻辑。
 *
 * ⚠️ 要快速开关/回退:
 *   - **全局停用**:把 `packages/core/src/node-side-upload-policy.ts` 里的
 *     `NODE_SIDE_UPLOAD_ENABLED` 改成 `false`(本文件只从 core re-export,开关已不在此)→
 *     即使规则里开了 `pipeline.steps.nodeSideUpload` 也一律回落现状(不改任何规则文件)。
 *   - **彻底移除**:删本文件 + `@drec/core` 的 `node-side-upload-policy.ts` + `@drec/app` 的
 *     `node-pipeline.ts` + cli 的 `node-pipeline-commands.ts`,并删掉 `@drec/app` `node-remux.ts`
 *     里的调用点,再删 pipeline.ts 里的调用点(见 `maybeRunNodeSideUpload`)。
 *
 * 背景(为什么做):实测 pull(rsync 回传录像)是后处理主要耗时(165s~4198s),而 9/16 房间
 * 不烧录、其 merge 只是 `-c copy` 纯 I/O —— 这类房间可让 winner 节点本地 remux + 上传,
 * 省掉整场录像回传。
 *
 * 边界(硬性):
 *   - **仅 upload 模式**:stage 模式的产物必须落 master 的 stage 目录(用户要拿这些文件),
 *     省回传会让该模式失去意义;且 stage 不上传,节点侧执行无任何收益。
 *   - **仅不烧录**:burn 是全量重编码,需 11 核 + 中文字体;弱节点(2 vCPU,~77% steal)
 *     实测仅 0.38x 实时,烧不动。
 *   - 节点缺能力(biliup / B站 cookie / 旧 bundle)→ 回落现状,**记明原因,绝不静默**。
 */
import { QUALIFIED_PART_RECEIPT_CAPABILITY, resolveDiskMinGB } from "@drec/core";
import type { JobState, SyncLedger } from "./ledger.js";
import type { PipelineCfg, PipelineDeps } from "./pipeline.js";
import { blockUploadFinalization, hasUploadFinalizationHistory, ownedNodeUploadState } from "./upload-finalization.js";
import { tryQueueUpload } from "./node-upload-dispatch.js";
import { freshNodeUploadJournalGeneration } from "./master-upload.js";
import type { Transport } from "./transport.js";
import type { NotifyEvent } from "@drec/core";

/**
 * The kill switch and the pure precondition check now live in core (issue #471): the app's node
 * output-format lock has to reach the same verdict, and app cannot import the orchestrator.
 * Re-exported here so `@drec/orchestrator`'s public surface is unchanged.
 */
export { NODE_SIDE_UPLOAD_ENABLED, shouldUseNodeSideUpload } from "@drec/core";

/**
 * **磁盘水位闸门**(issue #8,纯函数:executor 与将来的消费点共用同一份实现,避免口径漂移)。
 *
 * 为什么需要:节点侧上传在选路时只看 biliup / cookie,不看剩余磁盘 ⇒ 节点盘写满时仍走节点侧
 * → 节点本地 remux 写盘 `ENOSPC` → 节点进程非 0 退出 → ssh rc≠0 → 保守转人工(线上实测一整簇)。
 *
 * 阈值口径与 reconciler 的**磁盘看门狗同源**:同一个配置键(hub.config `resources.diskMinGB`,
 * 经 `PipelineCfg.diskMinGB` 传下来),同一个默认值 10、同一条「`<=0` = 关闭」语义 ——
 * 这里不新增第二套阈值。
 *
 * 边界(想清楚了才写的):
 *   - 阈值 `undefined` / `<=0` → **闸门关闭**(不拦):与 reconciler
 *     `diskMinGB <= 0 → return`(关闭看门狗)一致,也是向后兼容路径(旧调用方不传阈值)。
 *     非数字(字符串/NaN)→ 不静默绕过,经 core `resolveDiskMinGB` 回落默认 10GB(issue #38)。
 *   - `freeGB` **完全没有**(`null`/`undefined`/非有限数,旧或自定义 transport 不给该字段)
 *     → **不因磁盘拦**:拿不到读数不等于盘满,拦下等于把「探测异常」当「盘满」白放弃省回传;
 *     与 serve.ts 里 `freeBytes()` 取不到返回 `null`(不拦)同一口径,靠 reconciler 看门狗告警兜底。
 *   - `freeGB` **读数为 0/接近 0** → **拦下**。注意 SSH 路径上「探测失败」会被
 *     transport-ssh 归一成 `0`(既有口径),与「盘真满」不可区分;两者都该回落 pull 回 master
 *     (那是节点侧上传出现前的原有路径,不丢任何东西)。线上实测的 `磁盘=0.0GB` 正是此列。
 *   - 两者都有效且 `freeGB < 阈值` → 拦住,返回原因字符串(**调用方必须记进日志,绝不静默**)。
 */
export function diskWatermarkGate(
  freeGB: number | null | undefined,
  minGB: number | null | undefined,
): { ok: true } | { ok: false; reason: string } {
  // 未注入(旧调用方/测试)= 关闭;注入了但非数字(字符串/NaN)→ 不得静默绕过,按 core 统一口径回落 10GB。
  if (minGB == null) return { ok: true };
  const { gb: min } = resolveDiskMinGB(minGB);
  if (min <= 0) return { ok: true };
  if (freeGB == null || !Number.isFinite(freeGB)) return { ok: true };
  if (freeGB < min) {
    return {
      ok: false,
      reason: `剩余磁盘 ${freeGB.toFixed(1)}GB < 阈值 ${min}GB(盘满会让本地 remux 写盘 ENOSPC)`,
    };
  }
  return { ok: true };
}

export interface NodeSideUploadArgs {
  streamKey: string;
  cfg: PipelineCfg;
  winner: { workerId: string; rec: { tsFiles: string[]; xmlPath?: string; totalBytes?: number } };
  winnerMembers: readonly { workerId: string; rec: { tsFiles: string[]; xmlPath?: string; totalBytes?: number; durationSec?: number } }[];
  /**
   * 本场**全部**在场成员(含落败节点)。收尾删源要按它来 —— 与 master 常规路径的
   * `candidates.members` 同口径:落败节点的源同样是冗余副本,不删就永远占着磁盘。
   * 缺省回落 `winnerMembers`(旧调用方/单测兼容)。
   */
  members?: readonly { workerId: string; rec: { tsFiles: string[]; xmlPath?: string } }[];
  transport: Transport;
  ledger: SyncLedger;
  jlog: (m: string) => void;
  notify: (e: NotifyEvent) => void;
  deps: PipelineDeps;
  /**
   * 本场最早会话(开播时刻 + 直播标题 + 会话 base 的来源)。
   * 与 master 常规路径的 `earliest` 同一取值口径,保证节点侧渲染与 master **逐字一致**
   * (否则 `{title}` 空 → 稿件标题不一致、`{HH}-{mm}-{ss}` 渲染成上传时刻)。
   */
  earliest?: { rec: { sessionBase?: string; startMs?: number; title?: string } };
  /** 本场开播时刻兜底(broadcast.startMs);earliest 缺失时用。 */
  broadcastStartMs?: number;
}

export function errBrief(msg: string, max = 240): string {
  const clean = msg
    .replace(/Warning: Permanently added[^\n]*(\n|$)/g, "")
    .replace(/\r/g, "")
    .replace(/\s*\n\s*/g, " | ")
    .trim();
  return clean.length <= max ? clean : `…${clean.slice(-max)}`;
}

export const NODE_UPLOAD_MIN_TIMEOUT_MS = 30 * 60_000;
/** 上限:再大的场次也不无限等(6 小时),防执行体挂死占住对账轮。 */
export const NODE_UPLOAD_MAX_TIMEOUT_MS = 6 * 3_600_000;
/**
 * 保守上传吞吐(字节/秒)。线上空闲时约 1.7–5MB/s,但同节点并发上传时实测只有 0.1–0.2MB/s
 * (issue #202),按 1MB/s 估会把这类场次误杀。取实测下界 0.1MB/s:预算偏长只是让一个兜底上限更宽,
 * 不影响正常场次的实际耗时;真正按「字节进度停滞」判死留给 plan 038 的队列路径。
 */
const NODE_UPLOAD_CONSERVATIVE_BPS = 100_000;
/** remux + 逐个建稿 / 追加接口耗时的固定余量。 */
const NODE_UPLOAD_OVERHEAD_MS = 20 * 60_000;

/**
 * 本场实际上传的总字节数 = 胜出方**全部会话**的字节之和(上传文件取自 `winnerMembers`)。
 * 落败节点的字节不计(它们不上传)。个别会话字节未知时只累加已知部分(下界,仍优于只看第一会话);
 * 全部未知 → undefined(调用方回落下限)。
 */
export function sumUploadBytes(members: readonly { rec: { totalBytes?: number } }[]): number | undefined {
  let sum = 0;
  let known = false;
  for (const m of members) {
    const b = m.rec.totalBytes;
    if (typeof b === "number" && Number.isFinite(b) && b > 0) { sum += b; known = true; }
  }
  return known ? sum : undefined;
}

/**
 * 节点侧上传的 ssh 超时(issue #25 ①):按场次字节数估算,而不是固定 30 分钟。
 * `max(30min, 字节 / 保守带宽 + 余量)`,封顶 6 小时;字节数未知(旧 bundle 清单 / 统计失败)→ 回落下限。
 * 多分 P 的整场约 2.4GB 就要 ~60 分钟,固定 30 分钟必然在上传中途被杀 → 转人工、源不删、磁盘只涨不降。
 */
export function estimateNodeUploadTimeoutMs(totalBytes?: number): number {
  if (!(typeof totalBytes === "number" && totalBytes > 0 && Number.isFinite(totalBytes))) return NODE_UPLOAD_MIN_TIMEOUT_MS;
  const est = Math.ceil(totalBytes / NODE_UPLOAD_CONSERVATIVE_BPS) * 1000 + NODE_UPLOAD_OVERHEAD_MS;
  return Math.min(NODE_UPLOAD_MAX_TIMEOUT_MS, Math.max(NODE_UPLOAD_MIN_TIMEOUT_MS, est));
}

/**
 * Return null only for an unchanged capability fallback. Legacy node execution
 * remains held until native member identity can qualify finalization.
 */
export async function tryNodeSideUpload(o: NodeSideUploadArgs): Promise<{ state: JobState; bv?: string } | null> {
  const { streamKey, cfg, winner, transport, ledger, jlog } = o;
  const owned = ownedNodeUploadState(ledger, streamKey);
  if (owned) return owned;
  const snapshot = ledger.captureFinalizationSnapshot(streamKey);
  const nativeQueueRequested = o.deps.nodeUpload?.mode === "queue" && o.deps.nodeUpload.partChain;
  const fallback = (): { state: JobState; bv?: string } | null => {
    try {
      if (ledger.captureFinalizationSnapshot(streamKey).image === snapshot.image) return null;
    } catch {}
    blockUploadFinalization(ledger, streamKey, jlog, snapshot, o.notify);
    return { state: "needs_manual", bv: ledger.get(streamKey)?.bv };
  };
  const freshQueueJournal = nativeQueueRequested
    && freshNodeUploadJournalGeneration(ledger, streamKey) !== null;
  if (hasUploadFinalizationHistory(ledger, streamKey) && !freshQueueJournal) {
    blockUploadFinalization(ledger, streamKey, jlog, undefined, o.notify);
    return { state: "needs_manual", bv: ledger.get(streamKey)?.bv };
  }

  // A persisted queue plan owns this upload (plan 038 T15b): never start a blocking upload beside it.
  if (ledger.getUploadPlan(streamKey) != null) {
    jlog(`节点侧上传由队列负责(已有 uploadPlan),本轮不再派发`);
    return { state: ledger.get(streamKey)?.state ?? "syncing" };
  }

  // 能力探测:旧 bundle 无 _node-capabilities / 节点缺 biliup / 无 cookie → 回落现状。
  if (!transport.nodeCapabilities || (!nativeQueueRequested && !transport.nodePipeline)) {
    jlog(`节点侧上传不可用:节点 ${winner.workerId} 的 bundle 不支持(_node-pipeline 缺失) → 回落 pull 回 master`);
    return fallback();
  }
  let caps;
  try {
    caps = await transport.nodeCapabilities();
  } catch (e) {
    jlog(`节点侧上传能力探测失败(${(e as Error)?.message ?? e}) → 回落 pull 回 master`);
    return fallback();
  }
  if (!transport.nodePipeline && !(nativeQueueRequested && caps.processors?.includes(QUALIFIED_PART_RECEIPT_CAPABILITY))) return fallback();
  // 调用方保证 upload 模式(见 shouldUseNodeSideUpload),这里直接按 upload 校验能力。
  if (!caps.biliup) {
    jlog(`节点侧上传不可用:节点 ${winner.workerId} 无 biliup → 回落 pull 回 master`);
    return fallback();
  }
  if (!caps.cookies && !cfg.cookies) {
    jlog(`节点侧上传不可用:节点 ${winner.workerId} 无 B站 cookie 且 master 未下发 → 回落 pull 回 master`);
    return fallback();
  }
  // 磁盘水位闸门(issue #8):阈值与 reconciler 的磁盘看门狗同源(cfg.diskMinGB ← hub.config
  // resources.diskMinGB)。低于阈值 → 不选节点侧,回落 pull 回 master 并**记明原因**(绝不静默)。
  // 探测失败(caps.diskFreeGB 缺失/非有限数)→ 不拦(见 diskWatermarkGate 注释:靠看门狗告警兜底)。
  const diskGate = diskWatermarkGate(caps.diskFreeGB, cfg.diskMinGB);
  if (!diskGate.ok) {
    jlog(`节点侧上传不可用:节点 ${winner.workerId} ${diskGate.reason} → 回落 pull 回 master`);
    return fallback();
  }
  if (nativeQueueRequested
    && caps.processors?.includes(QUALIFIED_PART_RECEIPT_CAPABILITY)) {
    const queued = await tryQueueUpload(o, caps.processors);
    if (queued) return queued;
  }
  blockUploadFinalization(ledger, streamKey, jlog, snapshot, o.notify);
  return { state: "needs_manual", bv: ledger.get(streamKey)?.bv };
}
