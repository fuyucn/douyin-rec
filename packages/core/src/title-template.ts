/**
 * hub 投稿标题 / stage 产物 stem 共用模板。
 * 渲染结果必须同时是合法文件名和 B 站标题,所以只允许字、数字、_-【】（）()。
 */
export const DEFAULT_TITLE_TEMPLATE = "{name}_{date}";
export const MAX_TITLE_LEN = 80;
export const TITLE_TOKENS = [
  "name", "user", "owner", "title",
  "part", "parts",
  "date", "time", "datetime",
  "yyyy", "YYYY", "year",
  "MM", "month",
  "dd", "day",
  "HH", "hh", "hour",
  "mm", "min",
  "ss", "sec",
  "HHmm", "HHmmss",
] as const;
export const DEFAULT_TITLE_TIMEZONE = "Asia/Shanghai";

/** 校验是不是 Intl 认得的 IANA 时区名。 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 设置值 → 生效时区:空 / 非法 → 缺省北京时间。所有「按设置时区算日期」的入口共用,别各写一份。 */
export function resolveTimeZone(raw?: string | null): string {
  const tz = (raw ?? "").trim();
  return tz && isValidTimeZone(tz) ? tz : DEFAULT_TITLE_TIMEZONE;
}

/**
 * 当前进程生效的时区:`serve` 与独立 CLI 入口启动时都会把 `settings.timezone` 写进 `process.env.TZ`
 * (见 app `applyTimezone` / `applyTimezoneFromDb`)。env 未设或非法 → 缺省北京时间,
 * **不**回落宿主机本地时区(那正是 #155 的根因)。
 */
export function processTimeZone(): string {
  return resolveTimeZone(process.env.TZ);
}

const TOKEN_RE = /\{([A-Za-z]+)\}/g;
const STAMP_FULL = /^(.+)_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})$/;
const STAMP_NO_SEC = /^(.+)_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})$/;
const STAMP_DATE = /^(.+)_(\d{4}-\d{2}-\d{2})$/;
const SAFE_STEM = /^[\p{L}\p{N}_\-【】（）()]+$/u;

export interface TitleParts {
  name: string;
  date: string;
  hh: string;
  mm: string;
  ss: string;
  /** 本场直播标题(已按用途清洗);缺省 = 空串。`{title}` 取不到时渲染成空。 */
  liveTitle?: string;
  /** 分P序号(从 1 起)字符串;`{part}` 用。 */
  part?: string;
  /** 分P总数字符串;`{parts}` 用。 */
  parts?: string;
}

export interface TitleContext {
  sessionBase?: string;
  startMs?: number | null;
  timeZone?: string;
  /** 本场直播标题(平台 `PlatformStream.title`);从 `{base}.session.json` 读出。 */
  liveTitle?: string | null;
  /** 分P序号(从 1 起);`{part}` 用。无分P概念时省略 → 渲染成空。 */
  partIndex?: number | null;
  /** 分P总数;`{parts}` 用。 */
  partTotal?: number | null;
}

export function isSafeStem(s: string): boolean {
  return s.length > 0 && s.length <= MAX_TITLE_LEN && SAFE_STEM.test(s);
}

export function parseSessionStamp(sessionBase: string): (TitleParts & { hasTime: boolean }) | null {
  const full = STAMP_FULL.exec(sessionBase);
  if (full) return { name: full[1]!, date: full[2]!, hh: full[3]!, mm: full[4]!, ss: full[5]!, hasTime: true };
  const noSec = STAMP_NO_SEC.exec(sessionBase);
  if (noSec) return { name: noSec[1]!, date: noSec[2]!, hh: noSec[3]!, mm: noSec[4]!, ss: "00", hasTime: true };
  const dateOnly = STAMP_DATE.exec(sessionBase);
  if (dateOnly) return { name: dateOnly[1]!, date: dateOnly[2]!, hh: "00", mm: "00", ss: "00", hasTime: false };
  return null;
}

/** 按时区缓存 Intl.DateTimeFormat(zonedStamp 每切一个整点都会被调一次,new 一个 formatter 很贵)。 */
const formatterCache = new Map<string, Intl.DateTimeFormat>();
function formatterFor(tz: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(tz);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatterCache.set(tz, fmt);
  return fmt;
}

export function zonedStamp(ms: number, timeZone?: string): Omit<TitleParts, "name"> {
  const tz = resolveTimeZone(timeZone);
  const bag: Record<string, string> = {};
  for (const part of formatterFor(tz).formatToParts(new Date(ms))) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  return {
    date: `${bag.year}-${bag.month}-${bag.day}`,
    hh: bag.hour ?? "00",
    mm: bag.minute ?? "00",
    ss: bag.second ?? "00",
  };
}

/**
 * `zonedStamp` 的逆运算:把 tz 下的墙钟时间(月 1-12)换成 epoch ms。
 * 用于把会话名里的 `YYYY-MM-DD_HH-mm-ss`(设置时区墙钟)还原成时刻,不看宿主机本地时区。
 * 夏令时空洞/重叠的墙钟取靠后的合法解(与 `Date` 本地构造的常见行为同向,足够兜底用)。
 */
export function epochFromZonedParts(
  y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone?: string,
): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = asUtc;
  for (let i = 0; i < 3; i++) {
    const z = zonedStamp(guess, timeZone);
    const [zy, zmo, zd] = z.date.split("-").map(Number) as [number, number, number];
    const shown = Date.UTC(zy, zmo - 1, zd, Number(z.hh), Number(z.mm), Number(z.ss));
    const delta = asUtc - shown;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

export function resolveTitleParts(ctx: TitleContext): TitleParts {
  const parsed = ctx.sessionBase ? parseSessionStamp(ctx.sessionBase) : null;
  const zoned = ctx.startMs != null && ctx.startMs > 0 ? zonedStamp(ctx.startMs, ctx.timeZone) : null;
  if (parsed?.hasTime) {
    const { hasTime: _hasTime, ...parts } = parsed;
    return parts;
  }
  if (parsed && zoned) return { name: parsed.name, ...zoned };
  if (parsed) {
    const { hasTime: _hasTime, ...parts } = parsed;
    return parts;
  }
  if (zoned && ctx.sessionBase?.trim()) return { name: ctx.sessionBase.trim(), ...zoned };
  throw new Error("无法从会话名或开播时间渲染标题");
}

/** 渲染 `TitleContext` → `TitleParts`,并带上清洗后的直播标题(供 `{title}`)。 */
export function resolveTitlePartsWithLiveTitle(ctx: TitleContext): TitleParts {
  const part = ctx.partIndex != null && ctx.partIndex > 0 ? String(ctx.partIndex) : "";
  const parts = ctx.partTotal != null && ctx.partTotal > 0 ? String(ctx.partTotal) : "";
  return {
    ...resolveTitleParts(ctx),
    liveTitle: sanitizeLiveTitle(ctx.liveTitle),
    part,
    parts,
  };
}

export function applyTitleTemplate(template: string | null | undefined, parts: TitleParts): string {
  const t = (template ?? "").trim() || DEFAULT_TITLE_TEMPLATE;
  const [yyyy, month, day] = parts.date.split("-");
  const time = `${parts.hh}-${parts.mm}-${parts.ss}`;
  const map: Record<string, string> = {
    name: parts.name,
    user: parts.name,
    owner: parts.name,
    title: parts.liveTitle ?? "",
    part: parts.part ?? "",
    parts: parts.parts ?? "",
    date: parts.date,
    time,
    datetime: `${parts.date}_${time}`,
    yyyy: yyyy ?? "",
    YYYY: yyyy ?? "",
    year: yyyy ?? "",
    MM: month ?? "",
    month: month ?? "",
    dd: day ?? "",
    day: day ?? "",
    HH: parts.hh,
    hh: parts.hh,
    hour: parts.hh,
    mm: parts.mm,
    min: parts.mm,
    ss: parts.ss,
    sec: parts.ss,
    HHmm: `${parts.hh}${parts.mm}`,
    HHmmss: `${parts.hh}${parts.mm}${parts.ss}`,
  };
  return t.replace(TOKEN_RE, (raw, key: string) => map[key] ?? raw);
}

/**
 * 直播标题 → 可用作文件名的一段文字。
 * 直播标题是主播自由输入,常含空格/标点/表情/斜杠,直接进文件名字面会非法或难读。
 * 这里做保守清洗:只保留文字/数字/少量符号,其余(空白、标点、emoji)换成 `-`,再折叠去重。
 * 清洗后为空 → 返回空串(调用方回落到默认命名,不产出 `_` 开头的空标题)。
 */
export function sanitizeLiveTitle(raw: string | null | undefined, maxLen = 40): string {
  const s = (raw ?? "").normalize("NFC").trim();
  if (!s) return "";
  const kept = s
    // 允许:中日韩文字、字母数字、下划线连字符、少量括注
    .replace(/[^\p{L}\p{N}_\-【】（）()]/gu, "-")
    // 折叠连续分隔符,去掉首尾
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .trim();
  return kept.length > maxLen ? kept.slice(0, maxLen).replace(/-+$/, "") : kept;
}

/** 保存时校验模板(空 = 用默认)。返回错误文案,通过则 null。 */
export function validateTitleTemplate(template: string): string | null {
  const t = template.trim();
  if (!t) return null;
  const unknown: string[] = [];
  const stripped = t.replace(TOKEN_RE, (_, key: string) => {
    if (!(TITLE_TOKENS as readonly string[]).includes(key)) unknown.push(key);
    return "x";
  });
  if (unknown.length) {
    return `未知占位符: ${[...new Set(unknown)].map((k) => `{${k}}`).join(", ")}`;
  }
  if (/[{}]/.test(stripped)) return "标题模板含未闭合的大括号";
  if (!SAFE_STEM.test(stripped)) {
    return "标题模板含非法字符(仅允许字、数字、_-【】（）())";
  }
  return null;
}

/**
 * 宽松模板(稿件名 / 分P名)的校验:只查占位符是否已知,不限制字符集
 * (B 站标题允许空格/标点/emoji)。用于在保存时尽早暴露 `{kind}` 这类已移除的占位符,
 * 而不是等到渲染时被当成字面量 `kind` 悄悄写进标题。
 */
export function validateLooseTitleTemplate(template: string): string | null {
  const t = template.trim();
  if (!t) return null;
  const unknown: string[] = [];
  t.replace(TOKEN_RE, (_, key: string) => {
    if (!(TITLE_TOKENS as readonly string[]).includes(key)) unknown.push(key);
    return "x";
  });
  if (unknown.length) {
    return `未知占位符: ${[...new Set(unknown)].map((k) => `{${k}}`).join(", ")}`;
  }
  if (/[{}]/.test(t.replace(TOKEN_RE, ""))) return "标题模板含未闭合的大括号";
  return null;
}

// Emoji are dropped instead of replaced: an anchor name like `小明🌟` should produce `小明`,
// not a stray `-`. Variation selectors, ZWJ, keycap marks and skin tones are removed with them.
// 组合符/肤色修饰必须放在字符类之外(并在独立类里保留肤色区间):同一码点集,但不再被
// no-misleading-character-class 判为「看起来在匹配组合序列」。
const EMOJI_RE =
  /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u200D|\uFE0F|\u20E3|[\u{1F3FB}-\u{1F3FF}])/gu;

/**
 * Turn a rendered name into a legal file stem. Identity for names that already pass
 * `isSafeStem`, so stems produced before this existed stay byte-identical (rerun-stable).
 * Otherwise emoji are ignored, every other disallowed char (dots, full-width punctuation,
 * spaces) becomes `-`, runs collapse, and edge dashes are trimmed. Returns "" when nothing
 * legal is left.
 */
export function sanitizeStem(rendered: string): string {
  // Checked before NFC so already-legal names are never rewritten (NFC can change some ideographs).
  if (SAFE_STEM.test(rendered)) return rendered;
  return rendered
    .normalize("NFC")
    .replace(EMOJI_RE, "")
    .replace(/[^\p{L}\p{N}_\-【】（）()]/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/-+_|_-+/g, "_")
    .replace(/^[-_]+|-+$/g, "");
}

/**
 * Render the stage file stem. Anchor names may contain chars that are illegal in a stem
 * (emoji, `.`, full-width symbols); those are sanitized instead of failing the job (#171).
 * The submission title keeps the original chars — see `resolveSubmissionTitle`.
 */
export function formatUploadTitle(template: string | null | undefined, ctx: TitleContext): string {
  const rendered = applyTitleTemplate(template, resolveTitlePartsWithLiveTitle(ctx));
  if (!rendered) throw new Error("标题渲染结果为空");
  const stem = sanitizeStem(rendered);
  if (!stem) throw new Error(`标题清洗后为空: ${rendered}`);
  // Length is checked on the sanitized stem: emoji count as 2 UTF-16 units but become one `-`.
  if (stem.length > MAX_TITLE_LEN) {
    throw new Error(`标题超过 ${MAX_TITLE_LEN} 字: ${stem} (${stem.length})`);
  }
  return stem;
}

/**
 * 渲染 **B 站投稿标题**(与 stage 文件名分开)。
 *
 * 为什么要分两套:stage 文件名要跨 ffmpeg/rsync/文件系统,只能用严格字符集;而 B 站标题
 * 允许空格、标点、emoji,直接限制成同一套会让主播改的直播标题用不上。
 * 这里对 B 站侧放宽:只做长度截断(B 站上限 80),并把清洗后的直播标题填回去。
 */
export function formatBiliTitle(template: string | null | undefined, ctx: TitleContext): string {
  const parts = resolveTitlePartsWithLiveTitle(ctx);
  const rendered = applyTitleTemplate(template, parts);
  if (!rendered.trim()) throw new Error("标题渲染结果为空");
  if (rendered.length > MAX_TITLE_LEN) return rendered.slice(0, MAX_TITLE_LEN);
  return rendered;
}

/**
 * 渲染**分 P 的视频标题**(与稿件标题分开)。
 *
 * 背景:biliup 的 `upload` 里,稿件标题为空时取**第一个文件的 stem**,而每个分 P 的标题
 * 也来自**各自文件名的 stem** —— 文件名同时承担了两个职责。要让「稿件名」和「分 P 名」
 * 不同,就必须在调用 biliup 之前把文件重命名成想要的分 P 名(见 orchestrator 侧)。
 *
 * 这里只负责渲染出那个名字:宽松(B 站标题允许空格/标点),截断到 80 字。
 * **类型后缀由本函数自动追加**(plain 无、danmu → `_danmu`、livechat → `_livechat`),
 * 与不配模板时 stage 产物的默认命名(`{stem}` / `{stem}_danmu` / `{stem}_livechat`)完全一致,
 * 所以模板里不再需要(也没有)`{kind}` 占位符。
 * 未配置 `partTitleTemplate` 时返回 null → 调用方回落到原文件名(行为不变)。
 */
export type PartKind = "plain" | "danmu" | "livechat";

/** 分 P 类型 → 自动追加的标题后缀(plain 无后缀)。 */
export function partKindSuffix(kind: PartKind): string {
  return kind === "danmu" ? "_danmu" : kind === "livechat" ? "_livechat" : "";
}

export function formatPartTitle(
  template: string | null | undefined,
  ctx: TitleContext,
  kind: PartKind = "plain",
): string | null {
  const t = (template ?? "").trim();
  if (!t) return null;
  const rendered = applyTitleTemplate(t, resolveTitlePartsWithLiveTitle(ctx));
  if (!rendered.trim()) return null;
  const suffix = partKindSuffix(kind);
  // 幂等:模板里若已手写了后缀(迁移自旧 `{kind}` 用法),不重复追加。
  if (suffix && rendered.endsWith(suffix)) return rendered.slice(0, MAX_TITLE_LEN);
  // 先给后缀留位再截断基础名,避免 `_livechat` 被切掉。
  const base = rendered.length > MAX_TITLE_LEN - suffix.length
    ? rendered.slice(0, MAX_TITLE_LEN - suffix.length)
    : rendered;
  return `${base}${suffix}`;
}

/**
 * 把分 P 标题安全地转成**文件名片段**(用于把 stage 产物改名后再交给 biliup)。
 *
 * 为什么需要:分 P 标题来自文件名 stem,所以想让分 P 显示成任意文本,就得先把文件
 * 改成那个名字。文件名不能含 `/` `\` `:` 等,故做与 `sanitizeLiveTitle` 同口径的清洗;
 * 清洗后为空 → 返回 null(调用方保持原文件名)。
 */
export function partTitleToFilename(title: string | null | undefined, maxLen = 60): string | null {
  const s = (title ?? "").normalize("NFC").trim();
  if (!s) return null;
  const kept = s
    .replace(/[^\p{L}\p{N}_\-【】（）()]/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .trim();
  if (!kept) return null;
  if (kept.length <= maxLen) return kept;
  // 截断时为类型后缀留位,避免把 `_danmu` / `_livechat` 切掉。
  const suffix = kept.endsWith("_livechat") ? "_livechat" : kept.endsWith("_danmu") ? "_danmu" : "";
  return `${kept.slice(0, maxLen - suffix.length).replace(/-+$/, "")}${suffix}`;
}

/** Deduplicated upload-alias stem derived from a rendered part title. */
export interface PartAliasStem {
  /** Sanitized filename stem to use for the upload alias. */
  stem: string;
  /** Sanitized base before collision handling. */
  base: string;
  /** True when `stem` got the `-P{index}` suffix because the base was already used. */
  renamed: boolean;
}

/**
 * Compute one part's upload-alias stem and reserve it in `used`.
 *
 * The key invariant is dedupe **after** sanitization: `a/b` and `a:b` both become `a-b`, so
 * deduping the raw titles would hand two parts the same alias file and silently upload the
 * same content twice. Both master and node pipelines must use this helper so the two
 * executions cannot drift apart again.
 *
 * Returns null when the title is empty or sanitizes to nothing (caller keeps the original name).
 */
export function resolvePartAliasStem(
  title: string | null | undefined,
  index: number,
  used: Set<string>,
  maxLen = 60,
): PartAliasStem | null {
  const base = partTitleToFilename(title);
  if (!base) return null;
  let stem = base;
  // Reserve room for the collision suffix inside maxLen: appending `-P{index}` to a
  // already-truncated 60-char stem would let the next sanitize pass strip it again.
  for (let n = 0; used.has(stem); n++) {
    const suffix = `-P${index}${n > 0 ? `-${n}` : ""}`;
    const shorter = partTitleToFilename(title, Math.max(1, maxLen - suffix.length)) ?? base;
    stem = `${shorter}${suffix}`;
  }
  used.add(stem);
  return { stem, base, renamed: stem !== base };
}

/** 一场 job 的 stem:已落盘的优先,否则按模板渲染。 */
export function resolveOutputStem(opts: TitleContext & {
  template?: string | null;
  existingStem?: string | null;
}): string {
  const existing = opts.existingStem?.trim();
  if (existing) return existing;
  return formatUploadTitle(opts.template, opts);
}

/**
 * Submission (稿件) title — single source for master pipeline, node pipeline, node-upload
 * dispatch and rolling upload.
 *
 * 1. `submissionTemplate` set → loose render (B 站 allows spaces/punctuation/emoji).
 * 2. Otherwise fall back to the file-name template, rendered loosely so original chars
 *    survive (#171), but only while it still maps to `stem`; if the template changed after
 *    the stem was locked, keep the locked stem so reruns stay stable.
 */
export function resolveSubmissionTitle(opts: {
  submissionTemplate?: string | null;
  template?: string | null;
  stem: string;
  ctx: TitleContext;
}): string {
  const sub = (opts.submissionTemplate ?? "").trim();
  if (sub) return formatBiliTitle(sub, opts.ctx);
  const loose = applyTitleTemplate(opts.template, resolveTitlePartsWithLiveTitle(opts.ctx)).trim();
  return loose && loose.length <= MAX_TITLE_LEN && sanitizeStem(loose) === opts.stem ? loose : opts.stem;
}
