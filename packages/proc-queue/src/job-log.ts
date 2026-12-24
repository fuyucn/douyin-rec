/**
 * proc-queue/job-log.ts — 每个处理任务一份过程日志 `<logs>/proc/<任务 ID>.log`,只追加,不轮转不清理。
 */
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactProcLog } from "@drec/core";

/** 多数文件系统单个文件名上限 255 字节,留出后缀余量。 */
const MAX_NAME_BYTES = 200;

/**
 * 任务 ID → 文件名。路径分隔符与各系统禁用字符按 `%XX` 转义,所以结果永远是目录内的单个文件名;
 * 过长时截断并附完整 ID 的摘要。
 */
export function procLogFileName(jobId: string): string {
  const safe = jobId.replace(/[%<>:"/\\|?*]|\p{Cc}/gu,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  if (Buffer.byteLength(safe) <= MAX_NAME_BYTES) return `${safe}.log`;
  let head = "";
  for (const ch of safe) {
    if (Buffer.byteLength(head + ch) > MAX_NAME_BYTES - 17) break;
    head += ch;
  }
  return `${head}~${createHash("sha256").update(jobId).digest("hex").slice(0, 16)}.log`;
}

/** 追加一条(脱敏后)。返回日志路径;写不进去时抛错,由调用方决定忽略。 */
export function appendProcLog(dir: string, jobId: string, attempt: number, message: string, at = new Date()): string {
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) throw Object.assign(new Error("proc log directory is a symlink"), { code: "ELOOP" });
  const path = join(dir, procLogFileName(jobId));
  // NOFOLLOW:不写穿软链;NONBLOCK:撞上 FIFO 时不挂住任务。
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
    | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    writeFileSync(fd, `${at.toISOString()} [尝试 ${attempt}] ${redactProcLog(message)}\n`);
  } finally {
    closeSync(fd);
  }
  return path;
}
