/**
 * core/platform.ts — 直播平台一等抽象 + 注册表。
 *
 * 把「某平台专属」的能力(URL 互转 / 房间 slug 提取 / 短链解析 / 主播名解析 / 默认 provider
 * 与画质)收进一个 `Platform` 实现。新增平台 = 写一个 `<平台>-core` 实现 + 注册一行,
 * 通用层(cli/app/manager)按平台派发,不再硬编码 "live.douyin.com" 等字面量。
 *
 * 本模块只依赖类型,无重依赖;平台实现(douyin)放各自 `<平台>-core`,注册放 CLI 入口
 * (providers-register,副作用)。
 */

import type { DanmuSource, RecordOpts } from "./types.js";

/** connectDanmu 入参:够弹幕子类解析本场连接 id(roomUrl/channelId) + cookie 白名单过滤(opts.cookies)。 */
export interface DanmuConnectOpts {
  /** 规范直播 URL(子类用它解析本场 liveId)。 */
  roomUrl: string;
  /** 房间 slug(= platform.extractRoomSlug(roomUrl);备用)。 */
  channelId: string;
  /** 录制选项(cookie 等;弹幕 WS 白名单过滤用)。 */
  opts: RecordOpts;
}

/**
 * Per-call options for a platform probe. Only the fields a platform actually consumes are read; every
 * other platform ignores them, so adding an option here never changes another platform's behaviour.
 */
export interface PlatformProbeOpts {
  /**
   * Issue #479: the Douyin API mode for THIS call, overriding the process env default
   * (`DOUYIN_REC_API_MODE`). Callers that already know the setting (the serve-side live gate) pass it
   * explicitly instead of mutating `process.env`, which was only correct as long as the platform read
   * the mode synchronously before its first await. Omitted -> the platform reads the env as before.
   */
  apiMode?: string;
}

/** 取流探测结果(平台无关):是否在播 + 当前可录制流 URL + 主播/标题 + 平台专属原始数据。 */
export interface PlatformStream {
  living: boolean;
  /** 当前可录制流 URL(living 且取到才有)。 */
  url?: string;
  owner?: string;
  title?: string;
  /** 拉流所需 HTTP 头(平台专属,如 bilibili CDN 要 Referer/UA,缺则 403);录制器(ffmpeg/mesio)透传。 */
  headers?: Record<string, string>;
  /** 平台专属原始结果(子类按需用,如 douyin 的 logStreamMeta);平台无关层不碰。 */
  raw?: unknown;
  /**
   * Platform-issued id of the current broadcast (Douyin liveId, Bilibili liveTime). The live
   * upload uses it to keep one broadcast's state across reconnects and to archive a finished
   * broadcast before a new one starts. Also logged on recorder spawn. Absent when the platform
   * does not expose one; live upload then falls back to the time-gap rule.
   */
  liveSessionId?: string;
  /**
   * 风控/限流信号:平台取流页可达但被风控(如快手「请求过快,请稍后重试」)时给出可读原因。
   * 录制器据此进入降频轮询 + 显式日志(否则「等待开播」会把风控伪装成「主播没开播」,掩盖漏录)。
   */
  throttledReason?: string;
  /**
   * Issue #476: the platform confirms the broadcaster is live but this probe produced no playable
   * URL (CDN not ready / risk control withholding the stream). Unlike `throttledReason` this is NOT
   * a backoff signal: the recorder keeps its normal poll cadence, raises one alert per broadcast, and
   * starts recording as soon as a URL shows up. Absent on probes that are offline or have a URL.
   */
  unplayableReason?: string;
  /**
   * `unplayableReason` and `throttledReason` are mutually exclusive: a confirmed-live probe without a URL
   * uses unplayable (normal cadence); a risk-control/rate-limit probe uses throttled (backoff). When both
   * are present the unplayable branch wins (see record-engine/stream acquisition).
   */
}

/** 一个直播平台的能力契约。 */
export interface Platform {
  /** 平台 id,如 "douyin"。 */
  id: string;
  /** 是否识别此 URL 属于本平台(用于按 URL 反查平台)。 */
  matchUrl(url: string): boolean;
  /** matchUrl 的**可序列化**正则源(供前端按 URL 客户端判平台用;应与 matchUrl 同源)。 */
  urlPattern?: string;
  /** urlPattern 的 RegExp flags(如 i);省略等同空字符串。 */
  urlPatternFlags?: string;
  /** 房间号或 URL → 本平台规范直播 URL。 */
  roomToUrl(room: string): string;
  /** URL / 房间号 → 平台内部房间 id(slug);短链需先 resolveShortUrl。 */
  extractRoomSlug(url: string): string;
  /** 短链 → 房间 id(本平台无短链则省略)。 */
  resolveShortUrl?(url: string): Promise<string | null>;
  /** 匿名解析主播名(失败返 null)。 */
  fetchAnchorName(room: string): Promise<string | null>;
  /**
   * 取流:living + 当前流 URL + 主播/标题 + headers。录制器轮询开播用。
   *
   * `cookies` 是**所有平台统一的可选入参**(通用层从任务 cookie 透传过来),由各平台**自行决定用不用**——
   * 不是平台轴的契约,而是每个平台的实现选择:
   *   - 抖音:**故意忽略**(保持匿名取流;传会话 cookie 其 enter API 会异地登录踢手机主号);
   *   - bilibili:**可用**(带 Cookie 头取大会员/高画质流;不带则匿名取基础画质)。
   * 未来某平台需要登录态才能取流时,无需改接口——直接在自己的 getStream 里读 cookies 即可。
   */
  getStream(channelId: string, quality: string, cookies?: string): Promise<PlatformStream>;
  /**
   * 轻量权威判活(drain 收播判定 / 重连 / API 可达性);失败应抛错(由调用方按场景兜底)。
   * `opts` 是可选 per-call 覆盖(issue #479);省略时行为与以前完全一致(平台自己读 env)。
   */
  getLiving(channelId: string, opts?: PlatformProbeOpts): Promise<boolean>;
  /**
   * 连接本平台弹幕,返回一个**未 start** 的 DanmuSource(manager 负责 start/stop)。
   * 返回 null = 本平台无弹幕能力(如 bilibili 尚未实现)。弹幕的「按名查 provider」注册表
   * 已废弃 —— 弹幕实现归各平台 core(抖音见 @drec/douyin-live 的 connectDanmu)。
   */
  connectDanmu?(o: DanmuConnectOpts): DanmuSource | null;
  /**
   * 录制前探测房间流信息(可选;CLI `probe` 命令经此走接口,不再硬编码某平台)。返回平台专属
   * 形状(抖音=各档画质分辨率/码率/编码 + 横竖屏 + 设备);无能力则省略。
   */
  probe?(channelId: string): Promise<unknown>;
  /** 默认画质档(平台自解释字符串)。 */
  defaultQuality: string;
  /** 默认下载引擎 id(ffmpeg / mesio)。 */
  defaultEngine: string;
  /** 本平台可用的画质档(校验、列举用)。 */
  qualities: readonly string[];
  /** 本平台可用的下载引擎 id(校验、列举用;= core/engine 注册表里的 id)。 */
  engines: readonly string[];
  /**
   * 平台建议的开播轮询间隔(ms);缺省走录制器默认(30s)。
   * 快手直播间页接口限流很紧(约 40 次请求即触发「请求过快」),设 5 分钟换取可持续的匿名轮询;
   * 代价是开播检测延迟变大。
   */
  pollIntervalMs?: number;
}

const platforms = new Map<string, Platform>();
let defaultId: string | undefined;
let hasExplicitDefault = false;

/** 注册平台;首个注册的(或唯一显式 default)成为默认平台。 */
export function registerPlatform(p: Platform, opts?: { default?: boolean }): void {
  if (!p.id.trim()) throw new Error("[platform] id 不能为空");
  if (platforms.has(p.id)) throw new Error(`[platform] 重复注册: ${p.id}`);
  if (opts?.default && hasExplicitDefault) throw new Error(`[platform] 默认平台重复指定: ${p.id}`);

  platforms.set(p.id, p);
  if (opts?.default) {
    defaultId = p.id;
    hasExplicitDefault = true;
  } else if (defaultId === undefined) {
    defaultId = p.id;
  }
}

export function getPlatform(id: string): Platform | undefined {
  return platforms.get(id);
}

export function listPlatforms(): Platform[] {
  const registered = [...platforms.values()];
  const defaultIndex = registered.findIndex((p) => p.id === defaultId);
  if (defaultIndex > 0) registered.unshift(...registered.splice(defaultIndex, 1));
  return registered;
}

/** 按 URL 反查平台(无命中返 undefined;多重命中视为注册配置错误)。 */
export function matchPlatform(url: string): Platform | undefined {
  const matches = [...platforms.values()].filter((p) => p.matchUrl(url));
  if (matches.length > 1) {
    throw new Error(`[platform] URL 同时匹配多个平台: ${matches.map((p) => p.id).join(", ")}`);
  }
  return matches[0];
}

/** 默认平台(未注册任何平台时抛错)。 */
export function defaultPlatform(): Platform {
  const p = defaultId ? platforms.get(defaultId) : undefined;
  if (!p) throw new Error("[platform] 未注册任何平台(应在入口 registerPlatform)");
  return p;
}

/** 解析房间输入(URL 或裸房间号)→ 命中平台;URL 无命中或裸房间号回落默认平台。 */
export function platformForRoom(room: string): Platform {
  if (/^https?:\/\//.test(room)) return matchPlatform(room) ?? defaultPlatform();
  return defaultPlatform(); // 裸房间号无从判别平台 → 默认平台
}

/** 仅供测试:清空注册表。 */
export function _resetPlatforms(): void {
  platforms.clear();
  defaultId = undefined;
  hasExplicitDefault = false;
}
