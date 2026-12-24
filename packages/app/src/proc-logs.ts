/**
 * proc-logs.ts — 按任务 ID 只读处理任务过程日志(`<logs>/proc/`)的尾部。
 */
import { closeSync, constants, fstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseJobId } from "@drec/core";
import { procLogFileName } from "@drec/proc-queue";
import { readOpenLogTail } from "./hub-job-reads.js";
import { rootLogsDir } from "./paths.js";

export type ProcLogRead = { kind: "ok"; log: string } | { kind: "invalid" } | { kind: "missing" };

/** 合法任务 ID:`<kind>:<key>#g<N>`,且不含 NUL 或 `..` 路径段。 */
function isJobId(id: string): boolean {
  return parseJobId(id) !== null && !id.includes("\0") && !id.split(/[\\/:#]/).includes("..");
}

/**
 * 文件名由 ID 转义得到,不接受调用方给的路径。`proc` 目录和日志文件是软链、文件是硬链接时拒读;
 * 校验与读取用同一个 fd。
 */
export function readProcLog(jobId: string, logsDir = rootLogsDir(), tailBytes = 65536): ProcLogRead {
  if (!isJobId(jobId)) return { kind: "invalid" };
  let fd: number | undefined;
  try {
    const path = join(realpathSync(logsDir), "proc", procLogFileName(jobId));
    if (realpathSync(path) !== path) return { kind: "invalid" };
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return { kind: "invalid" };
    return { kind: "ok", log: readOpenLogTail(fd, tailBytes) };
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return { kind: "missing" };
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
