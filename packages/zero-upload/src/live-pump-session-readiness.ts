/**
 * 会话就绪耗时的日志描述（issue #808）。
 * 迟到后最终就绪时两个事实都保留：只写「就绪」会让运维以为从未触发等待缓冲。
 */
export interface SessionReadinessTimes {
  sessionRequestedMs?: number;
  sessionReadyMs?: number;
  sessionLateMs?: number;
}

export function formatSessionReadiness(r: SessionReadinessTimes, now = Date.now()): string | undefined {
  const { sessionRequestedMs: req, sessionReadyMs: ready, sessionLateMs: late } = r;
  if (req === undefined) return undefined;
  const sec = (ms: number): string => ((ms - req) / 1000).toFixed(1);
  if (ready !== undefined && late !== undefined) return `会话迟到 ${sec(late)}s(就绪 ${sec(ready)}s)`;
  if (ready !== undefined) return `会话就绪 ${sec(ready)}s`;
  if (late !== undefined) return `会话迟到 ${sec(late)}s`;
  return `会话未就绪(${sec(now)}s)`;
}
