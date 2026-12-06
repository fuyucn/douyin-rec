/**
 * 会话时序的日志描述（issue #808）。
 *
 * 三个时刻：`requested` = 预取发起；`ready` = 预上传 promise 兑现（会话建好）；
 * `attached` = 首次有块可用（开始用这个会话）。「建好」与「用上」不是一回事：
 * 预取提前发起时，会话可能几秒就建好，但要等本段开始才 attach，所以不能把
 * attach−requested 报成「会话就绪耗时」。
 */
export interface SessionReadinessTimes {
  sessionRequestedMs?: number;
  sessionReadyMs?: number;
  sessionAttachedMs?: number;
}

export function formatSessionReadiness(r: SessionReadinessTimes, now = Date.now()): string | undefined {
  const { sessionRequestedMs: req, sessionReadyMs: ready, sessionAttachedMs: attached } = r;
  if (req === undefined) return undefined;
  const sec = (ms: number): string => ((ms - req) / 1000).toFixed(1);
  if (ready !== undefined && attached !== undefined)
    return `会话建好 ${sec(ready)}s(预取提前 ${sec(attached)}s)`;
  if (ready !== undefined) return `会话建好 ${sec(ready)}s`;
  if (attached !== undefined) return `预取提前 ${sec(attached)}s(建会话耗时未知)`;
  return `预取已 ${sec(now)}s,会话未建好`;
}
