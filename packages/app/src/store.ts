/**
 * app/store.ts — TaskStore: stateful wrapper over the node:sqlite db.
 *
 * Persists recording tasks + global settings. Mirrors (in skeleton form) the
 * Python project's RecordingTask + TaskManager / settings, but scoped down.
 * All operations are synchronous (node:sqlite is sync).
 */
import type { DatabaseSync } from "node:sqlite";
import { getPlatform, isSupportedLegacyOutputFormat, platformForRoom, resolveRollingPolicy } from "@drec/core";
import { openDb } from "./db.js";

export type TaskStatus = "stopped" | "running" | "error" | "pending" | "draining";
/** 下载引擎 id(由 Platform.engines 决定:ffmpeg / mesio;通用层用 string,不写死平台)。 */
export type EngineKind = string;
/** A persisted recording task. */
export interface Task {
  id: number;
  /** Room id or full URL. */
  room: string;
  /** 平台 id（@drec/core Platform.id，如 "douyin"）。 */
  platform: string;
  name: string | null;
  quality: string;
  /** 下载引擎 id(ffmpeg / mesio;由 Platform.engines 校验)。取代旧 `recorder` provider 字段。 */
  engine: EngineKind;
  /** 1 = capture danmu, 0 = off. 来源由命中平台的 connectDanmu 提供(不再有 provider 字段)。 */
  danmu: number;
  segmentSec: number;
  cookies: string | null;
  outDir: string | null;
  /** "HH:MM" or null. Scheduling is OUT OF SCOPE — stored only. */
  scheduleStart: string | null;
  scheduleEnd: string | null;
  status: TaskStatus;
  /**
   * Whether THIS task passes its platform cookie to the recorder. Douyin uses
   * it for gift/entry danmu; Bilibili uses it for higher-quality streams.
   * Per-task switch, default true.
   */
  useCookie: boolean;
  /**
   * User INTENT switch, orthogonal to runtime `status`. true → the scheduler
   * daemon manages this task (records within its schedule window, or 24/7 when
   * it has no window). false → the daemon never starts it, so a manual stop
   * sticks. Default false: a task must be explicitly 启动 before it runs.
   */
  enabled: boolean;
  /**
   * 「录完这场再停」意图(issue #569)。与 `enabled=false` 一起写:master 置停用,但远端/本机
   * 录制器必须让当前这场录到自然收播(不得硬停)。下一个 `start`/`stop` 清除;排空完成后
   * 标志可留到下次启动,仅作「这次停用是排空」的记录(UI 只在仍有人录时显示排空中)。
   */
  drainRequested: boolean;
  createdAt: string;
  /** 自动抓取的主播名（创建时 getInfo().owner / 录制时刷新）；未知为 null。显示用 name>anchorName>room。 */
  anchorName: string | null;
  /**
   * 该任务专属的 Discord webhook（开播/录完/合并完成/错误事件 → 推到这里）；null = 回落全局
   * settings.discordWebhook。见 resolveTaskWebhook。
   */
  webhook: string | null;
  /**
   * hub 受管标记：null = 手动任务；'hub' = 由 master hub 下发/管理的任务。受管任务的
   * 配置由 hub 同步维护，Web UI/API 禁止编辑、删除。普通录制/调度路径不关心该字段。
   */
  managedBy: string | null;
  /**
   * **旧**边录边传开关(T-33):issue #40 起配置入口迁到 hub 规则 `pipeline.upload.mode="rolling"`,
   * task 只保留录制参数。该列保留不删,仅作**迁移来源**(旧值 true 且规则未配置 ≡ rolling,
   * 见 core `resolveRollingPolicy`)与旧值只读展示;新建/编辑 Web 表单不再暴露。
   */
  rollingUpload: boolean;
  /**
   * 边录边传**生效值**(只读派生字段):master 用 `resolveRollingPolicy` 算出并写入;**录制端只读它**,
   * 不再自行读规则/判定。列为 NULL(尚未派生:旧库、无 hub 规则的单机任务)→ 读取时按旧开关迁移
   * (旧开关 true ≡ rolling)。见 plans/031 的不变量 —— 本字段只改配置归属,不改上传/删源行为。
   */
  rollingEffective: boolean;
  /**
   * 0 落盘边录边传(zero-disk streaming upload, plans/039):ffmpeg 管道 stdout → UPOS 直传,
   * 源录像不落盘;以「字节上限 或 时长上限」先到者结算一个分 P,后续分 P append 到同一稿件。
   * 与 `rollingEffective` **互斥**(两者都要写盘 vs 不写盘);不是派生字段,纯用户开关。
   */
  streamUpload: boolean;
  /**
   * 0 落盘是否保留本地 spool(固定 true)。历史 false 行仅作迁移输入,启动时按 true
   * 运行并告警一次;新写入不再接受 false。仅 streamUpload=true 时有意义。
   */
  streamUploadSpool: boolean;
  /**
   * Zero-disk upload metadata shipped by the master (issue #331), as RAW JSON text: only set on hub-managed
   * side-node tasks. The store does not validate; the use site (`zeroDiskNodePreflight`) parses it strictly
   * with core `parseZeroDiskDelivery`, and a bad value refuses to start.
   * null = not shipped (master-local task / legacy behavior unchanged).
   */
  zeroDiskDelivery: string | null;
  /** Legacy persisted field retained for database compatibility; it no longer selects a format. */
  outputFormat: "original";
}

/** Fields accepted when adding a task. Defaults applied for omitted values. */
export interface TaskInput {
  room: string;
  /** 平台 id；省略 → 按 room 判别(URL 命中 / 裸房间号回落默认平台)。 */
  platform?: string;
  name?: string | null;
  quality?: string;
  /** 下载引擎 id(ffmpeg / mesio);省略/非法 → 平台默认引擎。 */
  engine?: EngineKind;
  danmu?: number;
  segmentSec?: number;
  cookies?: string | null;
  outDir?: string | null;
  scheduleStart?: string | null;
  scheduleEnd?: string | null;
  status?: TaskStatus;
  /** Whether this task uses its platform cookie for the recorder. Default true. */
  useCookie?: boolean;
  /** User intent switch (daemon-managed). Default false. */
  enabled?: boolean;
  /** ISO string; defaults to new Date().toISOString(). */
  createdAt?: string;
  /** 任务专属 Discord webhook;null/省略 = 回落全局。 */
  webhook?: string | null;
  /** hub 受管标记;省略 = null(手动任务)。仅内部同步路径可写,Web 不暴露。 */
  managedBy?: string | null;
  /** 主播名(收编/下发时同步 master 侧);省略 = null。仅内部同步路径可写,Web 不暴露。 */
  anchorName?: string | null;
  /** **旧**边录边传开关(T-33,默认 false);见 Task.rollingUpload(新配置入口在 hub 规则)。 */
  rollingUpload?: boolean;
  /** 0 落盘边录边传(默认 false);与 rollingUpload/rollingEffective 互斥。 */
  streamUpload?: boolean;
  /** 0 落盘是否保留 spool(固定 true);false 仅由内部历史数据兼容路径读取。 */
  streamUploadSpool?: boolean;
  /** Raw zero-disk delivery JSON from the master (issue #331); written only by the internal sync path. */
  zeroDiskDelivery?: string | null;
  /** Legacy client field; only `original` is accepted and persisted. */
  outputFormat?: "original";
}

/** Raw row shape as returned by node:sqlite (danmu/segmentSec are bigint-or-number). */
interface TaskRow {
  id: number;
  room: string;
  platform: string | null;
  name: string | null;
  quality: string;
  engine: string | null;
  danmu: number;
  segmentSec: number;
  cookies: string | null;
  outDir: string | null;
  scheduleStart: string | null;
  scheduleEnd: string | null;
  status: string;
  useCookie: number;
  enabled: number;
  drainRequested: number;
  createdAt: string;
  anchorName: string | null;
  webhook: string | null;
  managedBy: string | null;
  rollingUpload: number;
  streamUpload: number;
  streamUploadSpool: number;
  zeroDiskDelivery?: string | null;
  rollingEffective: number | null;
  outputFormat: string | null;
}

/**
 * Resolve the effective cookie for a task, gated by its `useCookie` toggle.
 * SHARED by both recording paths (task run via buildSessionForTask, and the
 * subprocess path via TaskManager.spawnFor) so they stay in sync:
 *
 *   useCookie=false → null → anonymous danmu (comments only).
 *   useCookie=true  → task.cookies override, else the global defaultCookies.
 *
 * Returns null (never undefined) when no cookie applies; callers map to the
 * shape they need (RecordOpts.cookies is `string | undefined`).
 */
export function resolveTaskCookies(
  task: Pick<Task, "useCookie" | "cookies">,
  globalCookie: string | null,
): string | null {
  if (!task.useCookie) return null;
  return task.cookies ?? globalCookie ?? null;
}

/**
 * 房间地址归一化(存储前):无论输入什么格式,统一存成平台规范 URL(抖音=https://live.douyin.com/{web_rid})。
 *   - 裸房间号 767116735823            → https://live.douyin.com/767116735823
 *   - 带 query 的 URL …?activity_name=… → https://live.douyin.com/411477943168(剥 query)
 *   - 已规范的 URL                      → 原样
 *   - 抖音短链 v.douyin.com/XXX         → 原样(web_rid 需异步 resolveShortURL,入库前由上层解析)
 * (extractRoomSlug 取 web_rid,roomToUrl 拼回规范 URL;http 输入若非 live.douyin.com 则原样兜底)。
 */
export function normalizeRoom(room: string): string {
  const r = room.trim();
  const platform = platformForRoom(r);
  const slug = platform.extractRoomSlug(r); // URL→web_rid;裸输入→原样
  // 仅当 slug 是纯数字(真房间号:裸数字 或从 URL 提取的 web_rid)才拼规范 URL。
  // 非数字(短链 v.douyin.com/XXX 需异步解析、或未知串)原样返回,不硬拼成 URL。
  return /^\d+$/.test(slug) ? platform.roomToUrl(slug) : r;
}

function rowToTask(r: TaskRow): Task {
  return {
    id: Number(r.id),
    room: r.room,
    platform: r.platform ?? "douyin",
    name: r.name,
    quality: r.quality,
    engine: (r.engine as EngineKind) ?? "ffmpeg",
    danmu: Number(r.danmu),
    segmentSec: Number(r.segmentSec),
    cookies: r.cookies,
    outDir: r.outDir,
    scheduleStart: r.scheduleStart,
    scheduleEnd: r.scheduleEnd,
    status: (r.status as TaskStatus) ?? "stopped",
    useCookie: Number(r.useCookie) !== 0,
    enabled: Number(r.enabled) !== 0,
    drainRequested: Number(r.drainRequested ?? 0) !== 0,
    createdAt: r.createdAt,
    anchorName: r.anchorName ?? null,
    webhook: r.webhook ?? null,
    managedBy: r.managedBy ?? null,
    rollingUpload: Number(r.rollingUpload) !== 0,
    // 派生值缺失(NULL)→ 读取时迁移:无规则信息可用,等价「规则未配置」→ 旧开关 true ≡ rolling。
    streamUpload: Number(r.streamUpload) !== 0,
    streamUploadSpool: r.streamUploadSpool == null ? true : Number(r.streamUploadSpool) !== 0,
    zeroDiskDelivery: r.zeroDiskDelivery ?? null,
    rollingEffective: r.rollingEffective == null
      ? resolveRollingPolicy(null, Number(r.rollingUpload) !== 0).effective
      : Number(r.rollingEffective) !== 0,
    outputFormat: "original",
  };
}

/**
 * 解析任务生效的 webhook:任务自带 ?? 全局。空串视为未设。SHARED by 合成端点(api)
 * 与录制子进程(spawner)→ 两路对同一任务用同一个 webhook。
 */
export function resolveTaskWebhook(
  task: Pick<Task, "webhook">,
  globalWebhook: string | null,
): string | null {
  const v = (task.webhook ?? "").trim();
  if (v.length > 0) return v;
  const g = (globalWebhook ?? "").trim();
  return g.length > 0 ? g : null;
}

// hub 规则**已从 DB 迁出**到文件(<root>/config/hub/{roomSlug}.json,见 hub-store.ts)——
// 纯配置、低频、可手改/进 git,文件比 sqlite 行更合适。录制任务(运行态)仍留 DB。

export class TaskStore {
  readonly db: DatabaseSync;

  /** Pass an existing DatabaseSync, or a path/undefined to open one (first schema). */
  constructor(dbOrPath?: DatabaseSync | string) {
    this.db =
      typeof dbOrPath === "object" && dbOrPath !== null
        ? dbOrPath
        : openDb(dbOrPath);
  }

  addTask(input: TaskInput): Task {
    if (!isSupportedLegacyOutputFormat(input.outputFormat)) throw new Error("outputFormat 仅支持 original");
    const createdAt = input.createdAt ?? new Date().toISOString();
    // 平台:显式 input.platform(校验存在) > 按 room 判别。默认 provider/画质从平台取(去抖音硬编码)。
    const platform =
      (input.platform ? getPlatform(input.platform) : undefined) ?? platformForRoom(input.room);
    // 房间地址归一化:URL 剥跟踪 query 参数存规范 URL(裸房间号不动)。
    const room = normalizeRoom(input.room);
    // quality/engine/danmu 校验唯一真理 = platform(放宽成 string 后在此补回);非法/省略 → 平台默认。
    const quality =
      input.quality && platform.qualities.includes(input.quality) ? input.quality : platform.defaultQuality;
    const engine =
      input.engine && platform.engines.includes(input.engine)
        ? input.engine
        : platform.defaultEngine;
    const stmt = this.db.prepare(
      `INSERT INTO tasks
         (room, platform, name, quality, engine, danmu, segmentSec, cookies, outDir,
          scheduleStart, scheduleEnd, status, useCookie, enabled, createdAt, webhook, managedBy, anchorName,
          rollingUpload, streamUpload, streamUploadSpool, outputFormat, zeroDiskDelivery)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const info = stmt.run(
      room,
      platform.id,
      input.name ?? null,
      quality,
      engine,
      input.danmu ?? 1,
      input.segmentSec ?? 1800,
      input.cookies ?? null,
      input.outDir ?? null,
      input.scheduleStart ?? null,
      input.scheduleEnd ?? null,
      input.status ?? "stopped",
      (input.useCookie ?? true) ? 1 : 0,
      (input.enabled ?? false) ? 1 : 0,
      createdAt,
      input.webhook ?? null,
      input.managedBy ?? null,
      input.anchorName ?? null,
      (input.rollingUpload ?? false) ? 1 : 0,
      (input.streamUpload ?? false) ? 1 : 0,
      (input.streamUploadSpool ?? true) ? 1 : 0,
      "original",
      input.zeroDiskDelivery ?? null,
    );
    const id = Number(info.lastInsertRowid);
    const task = this.getTask(id);
    if (!task) throw new Error(`addTask: failed to read back task id=${id}`);
    return task;
  }

  /**
   * Update ONLY the provided fields of a task. id/createdAt/status are never
   * touched. Booleans (useCookie) are mapped to 0/1 like addTask. Returns the
   * refreshed Task, or null if the id does not exist.
   *
   * The SET clause is built dynamically from exactly the keys present in
   * `patch`, so an omitted field is left untouched at the SQL level (no
   * COALESCE / no read-modify-write).
   */
  updateTask(
    id: number,
    patch: Partial<
      Pick<
        TaskInput,
        | "room"
        | "name"
        | "quality"
        | "engine"
        | "danmu"
        | "segmentSec"
        | "cookies"
        | "outDir"
        | "scheduleStart"
        | "scheduleEnd"
        | "useCookie"
        | "enabled"
        | "webhook"
        | "rollingUpload"
        | "streamUpload"
        | "streamUploadSpool"
        | "outputFormat"
        | "zeroDiskDelivery"
      > & {
        /** 派生生效值(仅 master 同步/启动刷新可写);null = 清空,回落旧开关迁移。 */
        rollingEffective?: boolean | null;
        /** 自动抓取的主播名(收编时同步 master 侧名称;不在 TaskInput 上,仅 updateTask 可写)。 */
        anchorName?: string | null;
        /** 「录完这场再停」意图(issue #569;不在 TaskInput 上,仅启停/同步路径可写)。 */
        drainRequested?: boolean;
      }
    >,
  ): Task | null {
    const existing = this.getTask(id);
    if (!existing) return null;
    if ("outputFormat" in patch && !isSupportedLegacyOutputFormat(patch.outputFormat)) {
      throw new Error("outputFormat 仅支持 original");
    }
    let platform = getPlatform(existing.platform) ?? platformForRoom(existing.room);
    let platformChanged = false;

    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    const set = (col: string, val: string | number | null): void => {
      cols.push(`${col} = ?`);
      vals.push(val);
    };

    // 空 room 不落库(NOT NULL 列;web 层已挡,这里兜底跳过而非写 "")。
    // 改 room 时**按新地址重判平台**:换了平台 → 更新 platform 列 + 把 quality/recorder/danmu
    // 按新平台复校(下面 platformChanged 触发),避免「改成 B 站 URL 却还留着抖音录制器」。
    if ("room" in patch && patch.room && patch.room.trim()) {
      const room = normalizeRoom(patch.room);
      set("room", room);
      const np = platformForRoom(room);
      if (np.id !== platform.id) {
        platform = np;
        platformChanged = true;
        set("platform", np.id);
      }
    }
    if ("name" in patch) set("name", patch.name ?? null);
    // quality/engine/danmu:patch 显式给了、或平台变了 → 都要(重)校验到当前平台合法值;否则保留。
    if ("quality" in patch || platformChanged) {
      const q = "quality" in patch ? patch.quality : existing.quality;
      set("quality", q && platform.qualities.includes(q) ? q : platform.defaultQuality);
    }
    if ("engine" in patch || platformChanged) {
      const e = "engine" in patch ? patch.engine : existing.engine;
      set("engine", e && platform.engines.includes(e) ? e : platform.defaultEngine);
    }
    if ("danmu" in patch) set("danmu", patch.danmu ?? 1);
    if ("segmentSec" in patch) set("segmentSec", patch.segmentSec ?? 1800);
    if ("cookies" in patch) set("cookies", patch.cookies ?? null);
    if ("outDir" in patch) set("outDir", patch.outDir ?? null);
    if ("scheduleStart" in patch) set("scheduleStart", patch.scheduleStart ?? null);
    if ("scheduleEnd" in patch) set("scheduleEnd", patch.scheduleEnd ?? null);
    if ("useCookie" in patch) set("useCookie", patch.useCookie ? 1 : 0);
    if ("enabled" in patch) set("enabled", patch.enabled ? 1 : 0);
    if ("drainRequested" in patch) set("drainRequested", patch.drainRequested ? 1 : 0);
    if ("webhook" in patch) set("webhook", patch.webhook ?? null);
    if ("anchorName" in patch) set("anchorName", patch.anchorName ?? null);
    if (patch.outputFormat === "original") set("outputFormat", "original");
    if ("rollingUpload" in patch) set("rollingUpload", patch.rollingUpload ? 1 : 0);
    if ("streamUpload" in patch) set("streamUpload", patch.streamUpload ? 1 : 0);
    if ("streamUploadSpool" in patch) set("streamUploadSpool", patch.streamUploadSpool ? 1 : 0);
    if ("zeroDiskDelivery" in patch) set("zeroDiskDelivery", patch.zeroDiskDelivery ?? null);
    if ("rollingEffective" in patch) {
      set("rollingEffective", patch.rollingEffective == null ? null : patch.rollingEffective ? 1 : 0);
    } else if ("rollingUpload" in patch) {
      // 旧开关被改写而没带派生值 → 旧派生值已过时,清空回落旧开关迁移(hub 源任务下一轮同步会重算)。
      set("rollingEffective", null);
    }

    if (cols.length === 0) return this.getTask(id); // nothing to change

    vals.push(id);
    this.db
      .prepare(`UPDATE tasks SET ${cols.join(", ")} WHERE id = ?`)
      .run(...vals);
    return this.getTask(id);
  }

  listTasks(): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks ORDER BY id ASC`)
      .all() as unknown as TaskRow[];
    return rows.map(rowToTask);
  }

  getTask(id: number): Task | null {
    const row = this.db
      .prepare(`SELECT * FROM tasks WHERE id = ?`)
      .get(id) as unknown as TaskRow | undefined;
    return row ? rowToTask(row) : null;
  }

  removeTask(id: number): boolean {
    const info = this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
    return Number(info.changes) > 0;
  }

  setStatus(id: number, status: TaskStatus): boolean {
    const info = this.db
      .prepare(`UPDATE tasks SET status = ? WHERE id = ?`)
      .run(status, id);
    return Number(info.changes) > 0;
  }

  /** 写入自动抓取的主播名（创建时 getInfo / 录制时刷新）。空串视为清空(null)。 */
  setAnchorName(id: number, name: string | null): boolean {
    const v = name && name.trim() ? name.trim() : null;
    const info = this.db
      .prepare(`UPDATE tasks SET anchorName = ? WHERE id = ?`)
      .run(v, id);
    return Number(info.changes) > 0;
  }

  /** Flip the user-intent switch. true → daemon-managed; false → never started. */
  setEnabled(id: number, on: boolean): boolean {
    const info = this.db
      .prepare(`UPDATE tasks SET enabled = ? WHERE id = ?`)
      .run(on ? 1 : 0, id);
    return Number(info.changes) > 0;
  }

  /** 设置 hub 受管标记(null = 手动,'hub' = 受管)。仅内部同步路径调用。 */
  setManagedBy(id: number, v: string | null): boolean {
    const info = this.db
      .prepare(`UPDATE tasks SET managedBy = ? WHERE id = ?`)
      .run(v, id);
    return Number(info.changes) > 0;
  }

  /**
   * The GLOBAL Douyin account cookie shared by all tasks (settings key
   * `defaultCookies`, written by QR login / manual paste / `cookie set`).
   * An empty stored value is treated as unset → null.
   */
  getDefaultCookies(): string | null {
    const v = (this.getSetting("defaultCookies") ?? "").trim();
    return v.length > 0 ? v : null;
  }

  /** Per-platform cookie map (`settings.platformCookies`). Douyin falls back to defaultCookies. */
  getPlatformCookies(platformId: string): string | null {
    let map: Record<string, string> = {};
    try {
      const raw = this.getSetting("platformCookies");
      map = raw ? JSON.parse(raw) as Record<string, string> : {};
    } catch {
      map = {};
    }
    const value = map[platformId]?.trim();
    if (value) return value;
    return platformId === "douyin" ? this.getDefaultCookies() : null;
  }

  setPlatformCookies(platformId: string, value: string): void {
    let map: Record<string, string> = {};
    try {
      const raw = this.getSetting("platformCookies");
      map = raw ? JSON.parse(raw) as Record<string, string> : {};
    } catch {
      map = {};
    }
    const v = value.trim();
    if (v) map[platformId] = v;
    else delete map[platformId];
    this.setSetting("platformCookies", JSON.stringify(map));
    if (platformId === "douyin") this.setSetting("defaultCookies", v);
  }

  getSetting(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(key) as unknown as { value: string | null } | undefined;
    return row ? row.value : null;
  }

  /** Upsert a setting. */
  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  // hub 规则的 CRUD 已迁到 hub-store.ts(文件版)。

  close(): void {
    this.db.close();
  }
}
