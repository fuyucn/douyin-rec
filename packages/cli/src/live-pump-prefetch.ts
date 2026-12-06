/**
 * 预取触发比例（issue #808）：分段已写比例达到该值就开始为下一段建上传会话。
 * 实测会话就绪要几十秒，0.8 常落在切段之后；运维可用环境变量提前，默认保持旧行为。
 */
export const DEFAULT_PREFETCH_RATIO = 0.8;
export const MIN_PREFETCH_RATIO = 0.1;
export const MAX_PREFETCH_RATIO = 0.95;

export function resolvePrefetchRatio(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PREFETCH_RATIO;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_PREFETCH_RATIO;
  return Math.min(MAX_PREFETCH_RATIO, Math.max(MIN_PREFETCH_RATIO, n));
}

export function envPrefetchRatio(env: NodeJS.ProcessEnv = process.env): number {
  return resolvePrefetchRatio(env.DREC_LIVE_PREFETCH_RATIO);
}
