/**
 * session-logs.ts — 直接从磁盘列出 / 读取场次日志,不依赖台账库。
 *
 * 范围只有场次日志目录 `<logs>/hub/<平台>_<房间号>/<场次>.log`;旧版本写在 stage 里的 job.log 不在内。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, type Dirent, type Stats } from "node:fs";
import { join } from "node:path";
import type { HubSessionLogDTO } from "@drec/core";
import { hubLogsDir, readOpenLogTail } from "./hub-job-reads.js";

export const SESSION_LOG_LIMIT = 50;

const isMissing = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

/** 普通文件且只有一个名字:硬链接的内容可能属于目录外的文件,路径校验看不出来。 */
const isOwnLogFile = (st: Stats): boolean => st.isFile() && st.nlink === 1;

function entriesOf(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true });
}

/**
 * 最近修改的日志在前。目录不存在 = 没有日志;其它读失败上抛,不能装成「没有日志」。软链、硬链接不列。
 * 根目录 `hub` 本身是软链时报错:否则链接指向的目录外内容会被当成场次日志。它的上层目录可以是软链。
 */
export function listSessionLogs(logsDir = hubLogsDir(), limit = SESSION_LOG_LIMIT): HubSessionLogDTO[] {
  const root = join(logsDir, "hub");
  let rooms: Dirent[];
  try {
    if (lstatSync(root).isSymbolicLink()) throw Object.assign(new Error("场次日志目录是软链"), { code: "ELOOP" });
    rooms = entriesOf(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: HubSessionLogDTO[] = [];
  for (const room of rooms) {
    if (!room.isDirectory()) continue;
    try {
      for (const file of entriesOf(join(root, room.name))) {
        if (!file.isFile() || !file.name.endsWith(".log")) continue;
        try {
          const st = lstatSync(join(root, room.name, file.name));
          if (!isOwnLogFile(st)) continue;
          out.push({ id: `${room.name}/${file.name}`, room: room.name, name: file.name, mtime: Math.round(st.mtimeMs), size: st.size });
        } catch (e) {
          if (!isMissing(e)) throw e;
        }
      }
    } catch (e) {
      if (!isMissing(e)) throw e; // 列目录期间被清理:跳过
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime || (a.id < b.id ? 1 : -1)).slice(0, limit);
}

export type SessionLogRead = { kind: "ok"; log: string } | { kind: "invalid" } | { kind: "missing" };

/**
 * `id` 只能是 `<房间目录>/<文件>.log`,且根目录 `hub`、房间目录和文件都不是软链、文件不是硬链接。
 * 校验与读取用同一个 fd,中途换文件绕不过去。
 */
export function readSessionLog(id: string, logsDir = hubLogsDir(), tailBytes = 65536): SessionLogRead {
  const parts = id.split("/");
  const badPart = (p: string): boolean => p === "" || p === "." || p === ".." || p.includes("\\") || p.includes("\0");
  if (parts.length !== 2 || parts.some(badPart) || !parts[1]!.endsWith(".log")) return { kind: "invalid" };
  let fd: number | undefined;
  try {
    // 只解析 `hub` 的上层:`hub` 或它下面有软链时,realpath 与拼出来的路径对不上。
    const path = join(realpathSync(logsDir), "hub", parts[0]!, parts[1]!);
    if (realpathSync(path) !== path) return { kind: "invalid" };
    // NONBLOCK:撞上 FIFO 时不挂住请求。
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!isOwnLogFile(fstatSync(fd))) return { kind: "invalid" };
    return { kind: "ok", log: readOpenLogTail(fd, tailBytes) };
  } catch (e) {
    if (isMissing(e)) return { kind: "missing" };
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
