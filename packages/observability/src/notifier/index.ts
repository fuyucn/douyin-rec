// observability/src/notifier/index.ts
import type { Notifier, NotifyEvent } from "@drec/core";
import { formatNotifySource, notifKeyOf, type NotifWebhookToggles } from "@drec/core";
export type { Notifier, NotifyEvent, NotifKey, NotifWebhookToggles } from "@drec/core";

/** 子进程 webhook 类型开关的注入环境变量(serve → record)。JSON 串,缺省全关。 */
export const WEBHOOK_TOGGLES_ENV = "DREC_WEBHOOK_TOGGLES";

/** 设置面板里每类提醒的 webhook 默认值:全关(需显式开启;无 webhook 时 UI 也禁用)。 */
export const DEFAULT_WEBHOOK_TOGGLES: NotifWebhookToggles = {
  live: false,
  recordEnd: false,
  merge: false,
  hub: false,
  error: false,
};

/**
 * 解析用户配置的 webhook 开关(设置表 JSON 串 / 子进程环境变量)。
 * 非法 JSON/未知键一律回落默认全关,避免未显式开启的类别推送 webhook。
 */
export function resolveWebhookToggles(raw: string | null | undefined): NotifWebhookToggles {
  if (!raw) return { ...DEFAULT_WEBHOOK_TOGGLES };
  try {
    const parsed = JSON.parse(raw) as Partial<NotifWebhookToggles>;
    return {
      ...DEFAULT_WEBHOOK_TOGGLES,
      ...Object.fromEntries(
        Object.entries(parsed).filter(([k, v]) => k in DEFAULT_WEBHOOK_TOGGLES && typeof v === "boolean"),
      ),
    } as NotifWebhookToggles;
  } catch {
    return { ...DEFAULT_WEBHOOK_TOGGLES };
  }
}

/** 子进程环境变量里的开关(serve 注入;手工跑 CLI 无此 env = 全关)。 */
export function webhookTogglesFromEnv(): NotifWebhookToggles {
  return resolveWebhookToggles(process.env[WEBHOOK_TOGGLES_ENV]);
}

/** 该事件是否应推 webhook:按类型开关过滤。 */
export function shouldSendWebhook(toggles: NotifWebhookToggles, e: NotifyEvent): boolean {
  return toggles[notifKeyOf(e)];
}

/** 未配置 webhook 时使用，全程 no-op。 */
export class NullNotifier implements Notifier {
  async notify(): Promise<void> { /* no-op */ }
}

/**
 * 控制字符（C0 U+0000–U+001F 与 DEL U+007F）或尖括号会让 Discord 的链接边界失效。
 * 按码点判而不是写字符类正则：口径**恰好**是这两段加尖括号（C1 U+0080–U+009F 本来就不拦）。
 */
function hasBrokenLinkBoundary(value: string): boolean {
  for (const ch of value) {
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint < 0x20 || codePoint === 0x7f || ch === "<" || ch === ">") return true;
  }
  return false;
}

/**
 * Discord 链接边界（issue #588）：只有合法 http(s) URL 才包进 `<...>`，让客户端在 `>` 处结束链接，
 * 不再把后面的全角标点/中文并进链接。纯房号、空串、无 scheme 短链、控制字符/尖括号一律原样返回。
 */
export function formatRoomUrl(room: string): string {
  if (!/^https?:\/\//i.test(room)) return room;
  if (hasBrokenLinkBoundary(room)) return room;
  return `<${room}>`;
}

/** 事件 → 一行中文消息（带 emoji）。 */
export function formatMessage(e: NotifyEvent): string {
  switch (e.kind) {
    case "recordStart": {
      const room = formatRoomUrl(e.room);
      return `🔴 开播录制：${e.anchor || room}（房间 ${room}，画质 ${e.quality}）`;
    }
    case "recordEnd": {
      const room = formatRoomUrl(e.room);
      return `⏹️ 录制结束${e.reason ? `（${e.reason}）` : ""}：${e.anchor || room}（房间 ${room}）→ ${e.outDir}`;
    }
    case "recordReconnect": {
      const room = formatRoomUrl(e.room);
      return `⚠️ 直播中断 ${e.downSec}s 后已重连，恢复录制：${e.anchor || room}（房间 ${room}）`;
    }
    case "mergeDone":   return `🎬 合并完成：${e.file}`;
    case "burnDone":    return `🔥 烧录完成（${e.style}）：${e.file}`;
    case "uploadDone":  return `⬆️ 上传完成：${e.anchor ? `${e.anchor} · ${e.date ?? ""} ` : ""}${e.bv} ${e.url}`;
    case "hubTaskStart": {
      // 有主播名 → 「主播名 · 日期（房间号,N 个节点：节点名）」;老事件(无补全字段)退回只有房间号的旧文案。
      const nodes = `${e.workers.length} 个节点：${(e.workerNames ?? e.workers).join(", ")}`;
      const mode = e.mode === "upload" ? "上传" : "仅合成";
      const roomInfo = e.anchor ? `房间 ${e.room}，` : "";
      return `📋 Hub 任务开始：${e.anchor || e.room}${e.date ? ` · ${e.date}` : ""}（${roomInfo}${nodes}）· ${mode}`;
    }
    case "stageReady":   return `📦 合成完成待人工上传：${e.anchor ? `${e.anchor} · ${e.date ?? ""}` : e.streamKey}`;
    case "error": {
      const source = formatNotifySource(e.ctx);
      return "⚠️ 出错（" + e.stage + "）" + (source ? " · " + source : "") + "：" + e.message;
    }
  }
}

import { DiscordNotifier } from "./discord.js";
/** 有 webhook → DiscordNotifier；否则 NullNotifier。 */
export function makeNotifier(webhook?: string): Notifier {
  return webhook ? new DiscordNotifier(webhook) : new NullNotifier();
}
