/** 队列页的降级判定:队列读失败时问服务端台账是否可读,不可读才改列磁盘文件日志。 */
import type { HubSessionLogsDTO } from "@drec/contracts";

export type QueueLoad<T> =
  | { ok: true; data: T; fallback: null }
  /** fallback: 清单 = 进入降级;null = 台账可读,退出降级;undefined = 问不到,保持现状。 */
  | { ok: false; error: unknown; fallback: HubSessionLogsDTO | null | undefined };

export async function loadQueue<T>(
  getQueue: () => Promise<T>,
  getSessionLogs: () => Promise<HubSessionLogsDTO>,
): Promise<QueueLoad<T>> {
  try {
    return { ok: true, data: await getQueue(), fallback: null };
  } catch (error) {
    try {
      const listing = await getSessionLogs();
      return { ok: false, error, fallback: listing.ledgerAvailable ? null : listing };
    } catch {
      return { ok: false, error, fallback: undefined };
    }
  }
}
