/**
 * session-logs.ts — 直接从磁盘列出 / 读取场次日志,不依赖台账库。
 *
 * 范围只有场次日志目录 `<logs>/hub/<平台>_<房间号>/<场次>.log`;旧版本写在 stage 里的 job.log 不在内。
 */
import { readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { join, sep } from "node:path";
import type { HubSessionLogDTO } from "@drec/core";
import { hubLogsDir, readLogTail } from "./hub-job-reads.js";

export const SESSION_LOG_LIMIT = 50;

const isMissing = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

function entriesOf(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true });
}

/** 最近修改的日志在前。目录不存在 = 没有日志;其它读失败上抛,不能装成「没有日志」。软链不列。 */
export function listSessionLogs(logsDir = hubLogsDir(), limit = SESSION_LOG_LIMIT): HubSessionLogDTO[] {
  const root = join(logsDir, "hub");
  let rooms: Dirent[];
  try {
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
          const st = statSync(join(root, room.name, file.name));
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
 * `id` 只能是 `<房间目录>/<文件>.log`;解析软链后的真实路径仍须落在场次日志目录内。
 */
export function readSessionLog(id: string, logsDir = hubLogsDir(), tailBytes = 65536): SessionLogRead {
  const parts = id.split("/");
  const badPart = (p: string): boolean => p === "" || p === "." || p === ".." || p.includes("\\") || p.includes("\0");
  if (parts.length !== 2 || parts.some(badPart) || !parts[1]!.endsWith(".log")) return { kind: "invalid" };
  try {
    const root = realpathSync(join(logsDir, "hub"));
    const path = realpathSync(join(root, parts[0]!, parts[1]!));
    if (!path.startsWith(root + sep)) return { kind: "invalid" };
    if (!statSync(path).isFile()) return { kind: "missing" };
    return { kind: "ok", log: readLogTail(path, tailBytes) };
  } catch (e) {
    if (isMissing(e)) return { kind: "missing" };
    throw e;
  }
}
