/**
 * web/api/proc.ts — 处理任务表端点(plans/036 T3)。
 *
 *   GET  /api/proc/active → 本节点任务表快照 `ProcActiveDTO`(running/pending/leaseAlive 按 kind)
 *   POST /api/proc/purge  → 人工清理 failed 行(`{purgeFailed:true}`;uncertain 须先 ack,永不在此删)
 *   GET  /api/proc/logs?id=<任务 ID> → 该任务过程日志尾部(只读;直接读盘,runner 未起也可用)
 *
 * 与 maintenance 同形:直接构造 handler(不进 `makeApi`),依赖由 serve 注入;未注入(runner 起不来 /
 * 测试)→ 503 显式不可用,而非空 200。
 */
import type { ProcActiveDTO } from "@drec/core";
import { readProcLog } from "../../proc-logs.js";
import type { ApiResult } from "./types.js";

export interface ProcApiDeps {
  active?: () => ProcActiveDTO;
  purge?: (o: { purgeFailed: boolean }) => { deleted: number };
  /** 任务表里有没有这个任务;只用来区分「任务不存在」和「任务还没有日志」。 */
  jobExists?: (jobId: string) => boolean;
  /** 日志根目录;省略 = `<root>/logs`。 */
  logsDir?: string;
}

export function buildProc(deps: ProcApiDeps): {
  procActive(): ApiResult;
  procPurge(input: { purgeFailed?: boolean }): ApiResult;
  procLog(jobId: string): ApiResult;
} {
  const unavailable = (): ApiResult => ({ status: 503, body: { error: "处理任务表不可用(proc-queue 未启动)" } });
  const err = (status: number, error: string): ApiResult => ({ status, body: { error } });
  return {
    procLog(jobId): ApiResult {
      try {
        const r = readProcLog(jobId, deps.logsDir);
        if (r.kind === "ok") return { status: 200, body: { id: jobId, log: r.log } };
        if (r.kind === "invalid") return err(400, "任务 ID 无效:只能读取处理任务日志目录内的对应日志");
        if (!deps.jobExists) return err(404, "没有该任务的日志(处理任务表不可用,无法确认任务是否存在)");
        return err(404, deps.jobExists(jobId) ? "该任务暂无日志" : "任务不存在,也没有日志");
      } catch (e) {
        return err(500, `读任务日志失败 (${(e as NodeJS.ErrnoException).code ?? "UNKNOWN"})`); // 原文带数据根路径
      }
    },
    procActive(): ApiResult {
      return deps.active ? { status: 200, body: deps.active() } : unavailable();
    },
    procPurge(input): ApiResult {
      if (!deps.purge) return unavailable();
      return { status: 200, body: deps.purge({ purgeFailed: input.purgeFailed === true }) };
    },
  };
}
