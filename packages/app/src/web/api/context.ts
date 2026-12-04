/**
 * web/api/context.ts — 各域 handler 共享的**上下文与辅助**(T-22 第 1 步)。
 *
 * 从原 web/api.ts 的 makeApi() 闭包里抽出:凡被 ≥2 个域用到的辅助都放这里,
 * 避免域文件之间互相 import(会造成循环)。各域统一签名 `buildXxx(ctx: ApiCtx)`。
 */
import {
  isUploadingMode, normalizeUploadMode, pipelineBurns, resolveRollingPolicy, rollingReasonText, listPlatforms, platformForRoom, validateTitleTemplate, validateLooseTitleTemplate,
  isValidPartSizeMiB, PART_SIZE_MIB_MIN, PART_SIZE_MIB_MAX,
  zeroDiskRuleError, redactTaskSecrets, recordingRoomDir, recordingRoomDirCandidates, liveUploadSummary,
  type WorkerDTO, type HubPipelineConfig, type HubRulePayload, type HubRuleDTO, type BiliupAuthStatus, type RecordingWorkerStatusDTO, type ZeroDiskNodeStatusDTO,
} from "@drec/core";
import * as hubStore from "../../hub-store.js";
import * as workerStore from "../../worker-store.js";
import { rootHubDir, rootHubConfig, resolveOutputDir, readOutputLayout } from "../../paths.js";
import { resolveTaskCookies, type Task } from "../../store.js";
import { readBiliupCookieHeader } from "../../upload/biliup.js";
import { listHubJobs } from "../../hub-jobs.js";
import { nodeOutputFormatLock } from "../../node-remux.js";
import { readManagedState } from "../../managed-state.js";
import { createLiveFileCache } from "../../zero-disk-node.js";
import { hasSessionCookie, parseCookieExpiry } from "../../cookie-utils.js";
import type { ApiDeps, ApiResult, CookieStatus, TaskView, TaskDetailView } from "./types.js";

type RecordingUploadModes = Partial<Pick<Task, "streamUpload" | "rollingUpload">>;

/** 各域 handler 拿到的共享上下文(依赖 + 解析好的路径 + 复用辅助)。 */
export interface ApiCtx {
  deps: ApiDeps;
  store: ApiDeps["store"];
  manager: ApiDeps["manager"];
  /** hub 任务配置目录(文件版,现读不缓存)。 */
  hubDir: string;
  /** hub.config.json 路径(worker 数组真理源)。 */
  hubConfigPath: string;
  // ── 共享辅助 ──
  err: (status: number, message: string) => ApiResult;
  isHubSourceTask: (id: number) => boolean;
  workerToDto: (w: workerStore.WorkerConfig) => WorkerDTO;
  resolveAnchorBg: (taskId: number, room: string, opts?: { throttleMs?: number }) => void;
  view: (t: Task) => TaskView;
  detailView: (t: Task) => TaskDetailView;
  validateWorkers: (input: HubRulePayload) => string | null;
  validatePipeline: (input: HubRulePayload, existing?: HubPipelineConfig, recording?: RecordingUploadModes) => string | null;
  hubRuleView: (r: hubStore.HubRule) => HubRuleDTO;
  recordingError: (
    sourceTaskId: number | null | undefined,
    roomSlug: string,
    /** An already-bound rule: a zero-disk task may keep its existing source binding. */
    boundRule?: { recording?: { sourceTaskId?: number | null } | null } | null,
  ) => string | null;
  zeroDiskErrorFor: (
    sourceTaskId: number | null | undefined,
    streamUpload: boolean | null | undefined,
    rule: { enabled?: boolean; mode?: unknown; workers?: readonly string[]; steps?: { burnDanmu?: boolean; burnLivechat?: boolean } | null } | null | undefined,
  ) => string | null;
  /** Validate a rule against every zero-disk task already sitting in the same room. */
  zeroDiskRoomError: (
    platform: string,
    roomSlug: string,
    rule: { enabled?: boolean; mode?: unknown; workers?: readonly string[]; steps?: { burnDanmu?: boolean; burnLivechat?: boolean } | null } | null | undefined,
    /** The task this request is writing; its post-write flag overrides the persisted one. */
    override?: { taskId: number | null; streamUpload: boolean },
  ) => string | null;
  settleLegacyRolling: (sourceTaskId: number | null | undefined, mode: unknown) => void;
  /** Every directory that may hold this task's recordings (current layout first, old layout after), existing or not. */
  recordingsDirs: (t: Task) => string[];
  recordingsDir: (t: Task) => string | null;
  platformCookie: (platform: string) => { value: string | null; source: CookieStatus["source"] };
  biliupStatus: () => BiliupAuthStatus;
  validCookiePlatform: (platform: string) => boolean;
  normWebhook: (v: string | null | undefined) => string | null;
  toUseCookie: (v: number | boolean | undefined) => boolean;
  cookieStatus: (platform: string, value: string | null, source?: CookieStatus["source"]) => CookieStatus;
}

/** 建上下文:解析路径 + 构造共享辅助(行为与拆分前 makeApi 闭包一致)。 */
export function buildCtx(deps: ApiDeps): ApiCtx {
  const { store, manager } = deps;
  const hubDir = deps.hubDir ?? rootHubDir();
  const hubConfigPath = deps.hubConfigPath ?? rootHubConfig();

  const err = (status: number, message: string): ApiResult => ({ status, body: { error: message } });

  // 该任务是否被任一 hub 规则绑定为 source task(只有这类任务变更后才需立即同步)。
  // 不按 rule.enabled 过滤(规则停用时 sourceTaskId 仍指向该任务;是否下发由 desiredFor 决定)。
  const isHubSourceTask = (id: number): boolean =>
    hubStore.listHubRules(hubDir).some((r) => r.recording?.sourceTaskId === id);

  const workerToDto = (w: workerStore.WorkerConfig): WorkerDTO => ({
    id: w.id, name: w.name ?? w.id, kind: w.kind, host: w.host, dataRoot: w.dataRoot, apiUrl: w.apiUrl,
    capabilities: w.capabilities,
  });

  // 后台抓主播名写回 store(创建/改房间号时)。去重/节流:同一任务抓取中跳过;throttleMs 窗口内不重抓。
  const anchorInFlight = new Set<number>();
  const anchorLastAttempt = new Map<number, number>();
  const resolveAnchorBg = (taskId: number, room: string, opts: { throttleMs?: number } = {}): void => {
    if (anchorInFlight.has(taskId)) return;
    if (opts.throttleMs && opts.throttleMs > 0) {
      const last = anchorLastAttempt.get(taskId) ?? 0;
      if (Date.now() - last < opts.throttleMs) return;
    }
    anchorInFlight.add(taskId);
    anchorLastAttempt.set(taskId, Date.now());
    void (async () => {
      let r = room;
      const platform = platformForRoom(r);
      const slug = platform.extractRoomSlug(r);
      if (deps.resolveShortUrl && platform.resolveShortUrl && !/^\d+$/.test(slug)) {
        const roomId = await deps.resolveShortUrl(r).catch(() => null);
        if (roomId) { r = platform.roomToUrl(roomId); store.updateTask(taskId, { room: r }); }
      }
      if (deps.resolveAnchor) {
        const t = store.getTask(taskId);
        // Issue #563:用得着的那份串 = 实际生效的平台串(与录制/看门狗同源),不是只读抖音兼容键。
        const cookies = t ? resolveTaskCookies(t, store.getPlatformCookies(t.platform)) : null;
        const name = await deps.resolveAnchor(r, cookies).catch(() => null);
        if (name) store.setAnchorName(taskId, name);
      }
    })().catch(() => {}).finally(() => anchorInFlight.delete(taskId));
  };

  // 节点侧归属标记(issue #73):读 master 下发快照 rooms.json(现读,1s 缓存摊薄列表 N 次读)。
  // 缺快照/损坏/旧 master 不带字段 → 空 map → 视为归属(旧行为,全显示)。
  let assignedCache: { at: number; map: Map<string, boolean> } | null = null;
  const readLiveCached = createLiveFileCache();
  const assignedMap = (): Map<string, boolean> => {
    const dir = deps.managedStateDir;
    if (!dir) return new Map();
    const now = Date.now();
    if (assignedCache && now - assignedCache.at < 1000) return assignedCache.map;
    const map = new Map<string, boolean>();
    for (const s of readManagedState(dir)?.desired ?? []) {
      if (typeof s.assigned === "boolean") map.set(`${s.platform}:${s.roomSlug}`, s.assigned);
    }
    assignedCache = { at: now, map };
    return map;
  };

  // 显示用主播名:运行时(录制中 [主播] 日志解析)优先,否则持久化的(创建时抓的)。
  const view = (t: Task): TaskView => {
    let workers: RecordingWorkerStatusDTO[] | undefined;
    let zeroDisk: ZeroDiskNodeStatusDTO[] | undefined;
    const stopping = manager.isStopping(t.id) || undefined;
    let hubRule: TaskView["hubRule"];
    const platform = platformForRoom(t.room);
    const roomSlug = platform.extractRoomSlug(t.room);
    if (t.streamUpload) {
      const managed = deps.zeroDiskStatus?.(platform.id, roomSlug) ?? [];
      zeroDisk = [...managed];
      if (t.managedBy !== "hub") {
        const snap = readLiveCached(platform.id, roomSlug)?.current ?? readLiveCached(platform.id, roomSlug)?.previous;
        if (snap) zeroDisk.push({
          workerId: "local", workerName: "本机", state: "ok",
          run: snap.state === "waiting" ? "running" : snap.state === "finished" ? "finished" : snap.state === "failed" ? "failed" : snap.state === "stopped" ? "stopped" : "running",
          live: liveUploadSummary(snap), checkedAt: Date.now(),
        });
      }
      if (!zeroDisk.length) zeroDisk = undefined;
    }
    if (deps.recordingWorkers || deps.hubEnabled) {
      if (deps.recordingWorkers) workers = deps.recordingWorkers(platform.id, roomSlug);
      if (deps.hubEnabled) {
        const rule = hubStore.getHubRule(hubDir, hubStore.hubKey(platform.id, roomSlug));
        if (rule) {
          const p = rule.pipeline ?? {};
          const steps = ["plain"];
          if (p.steps?.burnDanmu !== false) steps.push("danmu");
          if (p.steps?.burnLivechat !== false) steps.push("livechat");
          let lastRun: { state: string; bv: string | null } | null = null;
          if (deps.syncDbPath) {
            // Issue #481: ledger rows are keyed by the TASK's room (streamKey), not by the rule filename stem.
            // Using rule.key would lose last-run info for a divergent rule.
            const r = listHubJobs(deps.syncDbPath, { room: hubStore.hubKey(platform.id, roomSlug), limit: 1 }).jobs[0];
            if (r) lastRun = { state: r.state, bv: r.bv };
          }
          hubRule = {
            key: rule.key, enabled: rule.enabled, steps,
            uploadMode: isUploadingMode(p.upload?.mode) ? "upload" : "stage", lastRun,
          };
        }
      }
    }
    // 只对受管任务带 assigned;非受管任务(用户自建)永远归属本节点。
    const assigned = t.managedBy === "hub" && deps.managedStateDir
      ? (() => {
          const platform = platformForRoom(t.room);
          return assignedMap().get(`${platform.id}:${platform.extractRoomSlug(t.room)}`);
        })()
      : undefined;
    const rollingStatus = manager.rollingStatus?.(t.id) ?? null;
    // 与 spawn 前的唯一判定点同源(不看 deps.hubEnabled:后端实际是否替换就是这个口径)。
    const outputFormatLock = nodeOutputFormatLock(t, hubDir);
    return {
      ...redactTaskSecrets(t),
      ...(assigned !== undefined ? { assigned } : {}),
      running: manager.isRunning(t.id),
      ...(stopping ? { stopping } : {}),
      anchorName: manager.getAnchorName(t.id) ?? t.anchorName,
      recording: manager.isRecording(t.id),
      // Waiting behind the live gate: running but no recorder process is held (see TaskManager).
      ...(manager.isGated?.(t.id) ? { gated: true } : {}),
      ...(rollingStatus ? { rollingApplied: rollingStatus.applied, ...(rollingStatus.drift ? { rollingPending: true } : {}) } : {}),
      // 空数组不下发:前端 recordingWorkers?.length 判定依赖它。
      ...(workers && workers.length > 0 ? { recordingWorkers: workers } : {}),
      ...(zeroDisk && zeroDisk.length > 0 ? { zeroDisk } : {}),
      ...(hubRule ? { hubRule } : {}),
      ...(outputFormatLock ? { outputFormatLock } : {}),
    };
  };
  const detailView = (t: Task): TaskDetailView => ({ ...view(t), runtime: manager.getRuntime(t.id) });

  // workers 校验:present 时必须是非空 string[] 且每个 id 真实存在(幽灵 id 会静默漏录)。
  const validateWorkers = (input: HubRulePayload): string | null => {
    if (!("workers" in input) || input.workers === undefined) return null;
    const w = input.workers;
    if (!Array.isArray(w) || w.length === 0) return "workers 必须是非空 worker id 列表";
    if (!w.every((x) => typeof x === "string" && x.trim().length > 0)) return "workers 每项必须是非空字符串(worker id)";
    const known = new Set(workerStore.listWorkers(hubConfigPath).map((x) => x.id));
    const missing = w.map((x) => String(x).trim()).filter((x) => !known.has(x));
    if (missing.length > 0) return `workers 含未配置的 worker id: ${[...new Set(missing)].join(", ")}`;
    return null;
  };
  const validatePipeline = (input: HubRulePayload, existing?: HubPipelineConfig, recording?: RecordingUploadModes): string | null => {
    const singleDayDraft = input.pipeline?.singleDayDraft as unknown;
    if (singleDayDraft !== undefined && typeof singleDayDraft !== "boolean") {
      return "singleDayDraft must be a boolean";
    }
    const dailyPipeline = hubStore.mergePipeline(existing, input.pipeline);
    if (dailyPipeline.singleDayDraft === true && existing?.singleDayDraft === true
      && (!Number.isSafeInteger(existing.singleDayDraftSince) || existing.singleDayDraftSince! < 0)) {
      return "singleDayDraft is missing a valid server activation time; disable and save it before enabling it again";
    }
    // Single-day drafts cover every upload path (issue #774): post-broadcast, rolling and live-direct.
    // Only the archive/stage mode does not publish, so it has nothing to merge into a day manuscript.
    if (dailyPipeline.singleDayDraft === true && dailyPipeline.upload?.mode === "stage") {
      return "singleDayDraft requires an upload mode; archive only does not publish manuscripts";
    }
    // Rolling alone still creates one manuscript per session until the queue executor can seed the
    // day's archive (issue #788). Live-direct (a rolling sub-mode) is wired via the zero-disk delivery.
    if (dailyPipeline.singleDayDraft === true && dailyPipeline.upload?.mode === "rolling"
      && recording?.streamUpload !== true) {
      return "singleDayDraft for rolling upload is pending issue #788; enable it for post-broadcast or live-direct instead";
    }
    // upload.mode 只认 stage/upload/rolling(issue #40);未给 = 沿用,不校验。
    const mode = input.pipeline?.upload?.mode as unknown;
    if (mode != null && String(mode).trim() && !["stage", "upload", "rolling"].includes(String(mode))) {
      return `upload.mode 只能是 stage / upload / rolling,收到 ${JSON.stringify(mode)}`;
    }
    // 烧录互斥(issue #48):rolling 只传 plain,与烧录同开会静默丢弃弹幕版/互动版分P → 保存即拒。
    // 按**合并后**的结果判(PATCH 只改烧录开关、mode 沿用已存的 rolling 也要拦);
    // 本次没碰 mode / 烧录开关则不判,避免存量坏规则卡死无关的编辑(它在生效判定里已是 needs-burn)。
    const touched = input.pipeline?.upload?.mode !== undefined
      || input.pipeline?.steps === null // steps 置空 = 回到默认(烧录开),同样要过守卫
      || input.pipeline?.steps?.burnDanmu !== undefined || input.pipeline?.steps?.burnLivechat !== undefined;
    if (touched) {
      const merged = hubStore.mergePipeline(existing, input.pipeline);
      if (normalizeUploadMode(merged.upload?.mode) === "rolling" && pipelineBurns(merged.steps)) {
        return `边录边传(rolling)与烧录互斥:${rollingReasonText("needs-burn")}`;
      }
    }
    const tmpl = input.pipeline?.upload?.titleTemplate;
    if (tmpl != null && String(tmpl).trim()) {
      const e = validateTitleTemplate(String(tmpl));
      if (e) return e;
    }
    for (const loose of [input.pipeline?.upload?.submissionTitleTemplate, input.pipeline?.upload?.partTitleTemplate]) {
      if (loose == null || !String(loose).trim()) continue;
      const e = validateLooseTitleTemplate(String(loose));
      if (e) return e;
    }
    const season = input.pipeline?.upload?.seasonSectionId as unknown;
    if (season !== undefined && season !== null
        && !(typeof season === "number" && Number.isSafeInteger(season) && season > 0)) {
      return `upload.seasonSectionId 必须是正整数或 null,收到 ${JSON.stringify(season)}`;
    }
    const size = input.pipeline?.upload?.partSizeMiB as unknown;
    if (size !== undefined && size !== null && !isValidPartSizeMiB(size)) {
      return `upload.partSizeMiB 必须是 ${PART_SIZE_MIB_MIN}-${PART_SIZE_MIB_MAX} 的整数或 null,收到 ${JSON.stringify(size)}`;
    }
    return null;
  };

  // hub 规则 → DTO:补 anchorName(若有同 roomSlug 的录制任务,显示其主播名/任务名)。
  const hubRuleView = (r: hubStore.HubRule): HubRuleDTO => {
    // Issue #481: a bound rule belongs to its source task regardless of the filename stem; matching by id
    // keeps the anchor name / task name / rolling display for divergent rules (same identity as sync).
    const srcTask = r.recording?.sourceTaskId
      ? store.listTasks().find((task) => task.id === r.recording!.sourceTaskId) ?? null
      : null;
    const t = srcTask ?? store.listTasks().find(
      (task) => platformForRoom(task.room).extractRoomSlug(task.room) === r.roomSlug,
    );
    const anchorName = t ? manager.getAnchorName(t.id) ?? t.anchorName ?? null : null;
    const taskName = t?.name ?? null;
    return {
      key: r.key, roomSlug: r.roomSlug,
      room: r.room || srcTask?.room || "",
      platform: r.platform, enabled: r.enabled,
      // 读取时迁移(issue #40):规则已是 upload、而源任务还带旧边录边传开关 → 对外按 rolling 展示
      // (与 resolveRollingPolicy 的生效语义一致);保存时才写回规则文件。
      // 开着烧录时旧开关不再迁成 rolling(判定为 needs-burn),否则表单会带着被禁用的 rolling 值保存而被 400。
      pipeline: normalizeUploadMode(r.pipeline?.upload?.mode) === "upload" && srcTask?.rollingUpload && !pipelineBurns(r.pipeline?.steps)
        ? { ...r.pipeline, upload: { ...r.pipeline.upload, mode: "rolling" } }
        : r.pipeline,
      // 边录边传的判定结果 + 原因(与录制端同一唯一判定),界面据此说明「为什么没生效」。
      rollingPolicy: resolveRollingPolicy(
        { enabled: r.enabled, mode: r.pipeline?.upload?.mode, workers: r.workers, steps: r.pipeline?.steps },
        srcTask?.rollingUpload ?? false,
      ),
      workers: r.workers, requires: r.requires, recording: r.recording,
      sourceTask: srcTask
        ? { id: srcTask.id, room: srcTask.room, name: srcTask.name, anchorName: srcTask.anchorName, enabled: srcTask.enabled }
        : null,
      anchorName, taskName,
    };
  };

  /**
   * 规则 mode 被**显式保存**后收口旧 task 开关(issue #40):保存的是 stage/upload(非 rolling)→ 源任务旧开关
   * 清为 false,否则「规则选了 upload 却因旧开关仍边录边传」。保存 rolling 不动旧开关(便于回滚)。
   * 未给 mode(沿用)→ 不动。
   */
  const settleLegacyRolling = (sourceTaskId: number | null | undefined, mode: unknown): void => {
    if (!sourceTaskId || normalizeUploadMode(mode) === undefined || normalizeUploadMode(mode) === "rolling") return;
    const t = store.getTask(Number(sourceTaskId));
    if (t?.rollingUpload) store.updateTask(t.id, { rollingUpload: false });
  };

  const recordingError = (
    sourceTaskId: number | null | undefined,
    roomSlug: string,
    boundRule?: { recording?: { sourceTaskId?: number | null } | null } | null,
  ): string | null => {
    if (!sourceTaskId) return null;
    const t = store.getTask(Number(sourceTaskId));
    if (!t) return "recording.sourceTaskId 指向的任务不存在";
    if (platformForRoom(t.room).extractRoomSlug(t.room) !== roomSlug) return "recording.sourceTaskId 与规则房间不一致";
    // Zero-disk tasks have no files for the hub scanner. They may keep an existing rule
    // binding (zero-disk is its rolling sub-mode and reports its own ledger result), but
    // must never be newly bound as a rule source. `zeroDiskErrorFor` is authoritative for
    // the rolling/no-burn/local checks.
    if (t.streamUpload && boundRule?.recording?.sourceTaskId !== t.id && boundRule != null) {
      return "该任务开启了直播直传,不产生录像文件,不能绑定 hub 规则(请改用普通录制任务)";
    }
    return null;
  };

  /** Zero-disk is a rolling sub-mode: validate it against the rule being saved. */
  const zeroDiskErrorFor = (
    sourceTaskId: number | null | undefined,
    streamUpload: boolean | null | undefined,
    rule: { enabled?: boolean; mode?: unknown; workers?: readonly string[]; steps?: { burnDanmu?: boolean; burnLivechat?: boolean } | null } | null | undefined,
  ): string | null => {
    if (streamUpload !== true) return null;
    if (!sourceTaskId) return "直播直传必须绑定一个录制任务";
    return zeroDiskRuleError(true, rule);
  };

  /**
   * Rules are validated against the whole room, not just the bound source task. A second
   * zero-disk task in the same room still runs with `--stream-upload` even if the rule's source
   * task changed, so degrading the rule must be rejected while any such task exists.
   */
  const zeroDiskRoomError = (
    platform: string,
    roomSlug: string,
    rule: { enabled?: boolean; mode?: unknown; workers?: readonly string[]; steps?: { burnDanmu?: boolean; burnLivechat?: boolean } | null } | null | undefined,
    override?: { taskId: number | null; streamUpload: boolean },
  ): string | null => {
    const affected = store.listTasks().filter((t) => {
      // Read the post-write value for the task being saved: turning zero-disk off in the
      // same request that leaves rolling must not trip over its stale persisted `true`.
      const streamUpload = override && t.id === override.taskId ? override.streamUpload : t.streamUpload;
      if (!streamUpload) return false;
      try {
        const p = platformForRoom(t.room);
        return p.id === platform && p.extractRoomSlug(t.room) === roomSlug;
      } catch {
        return false;
      }
    });
    for (const t of affected) {
      const err = zeroDiskRuleError(true, rule);
      if (err) return `任务 #${t.id} ${err}`;
    }
    return null;
  };

  const roomOfTask = (t: Task): { platform: string; roomSlug: string } | undefined => {
    try {
      const p = platformForRoom(t.room);
      return { platform: p.id, roomSlug: p.extractRoomSlug(t.room) };
    } catch { return undefined; }
  };
  /** Recording dir where NEW sessions of this task go (the layout switch decides). */
  const recordingsDir = (t: Task): string | null => {
    const outDir = resolveOutputDir(t.outDir);
    const anchor = manager.getAnchorName(t.id) ?? t.anchorName ?? "";
    const room = roomOfTask(t);
    return recordingRoomDir(outDir, [t.name, anchor], room ? { ...room, anchorName: t.name || anchor } : undefined, { layout: readOutputLayout() });
  };
  /** Both layouts' directories: old sessions stay visible after the switch (they are read-only history, not migrated). */
  const recordingsDirs = (t: Task): string[] => {
    const outDir = resolveOutputDir(t.outDir);
    const anchor = manager.getAnchorName(t.id) ?? t.anchorName ?? "";
    const all = recordingRoomDirCandidates(outDir, [t.name, anchor], roomOfTask(t));
    const primary = recordingsDir(t);
    return primary ? [primary, ...all.filter((d) => d !== primary)] : all;
  };

  const platformCookie = (platform: string): { value: string | null; source: CookieStatus["source"] } => {
    const stored = store.getPlatformCookies(platform);
    if (stored) return { value: stored, source: "settings" };
    return { value: null, source: "none" };
  };
  const biliupStatus = (): BiliupAuthStatus => {
    const value = readBiliupCookieHeader(deps.biliupCookiesPath)?.trim() ?? "";
    return {
      set: value.length > 0,
      hasSession: value.length > 0 && hasSessionCookie(value, "bilibili"),
      length: value.length,
      source: value ? "biliup" : "none",
    };
  };
  const validCookiePlatform = (platform: string): boolean => listPlatforms().some((p) => p.id === platform);

  const normWebhook = (v: string | null | undefined): string | null => {
    const s = (v ?? "").trim();
    return s.length > 0 ? s : null;
  };
  const toUseCookie = (v: number | boolean | undefined): boolean => (v === undefined ? true : Boolean(v));

  const cookieStatus = (platform: string, value: string | null, source: CookieStatus["source"] = value ? "settings" : "none"): CookieStatus => {
    const v = (value ?? "").trim();
    return {
      platform,
      set: v.length > 0,
      hasSession: v.length > 0 && hasSessionCookie(v, platform),
      length: v.length,
      expiresAt: platform === "douyin" && v.length > 0 ? parseCookieExpiry(v) : null,
      source: v ? source : "none",
    };
  };

  return {
    deps, store, manager, hubDir, hubConfigPath,
    err, isHubSourceTask, workerToDto, resolveAnchorBg, view, detailView,
    validateWorkers, validatePipeline, hubRuleView, recordingError, zeroDiskErrorFor, zeroDiskRoomError, settleLegacyRolling, recordingsDir, recordingsDirs,
    platformCookie, biliupStatus, validCookiePlatform,
    normWebhook, toUseCookie, cookieStatus,
  };
}
