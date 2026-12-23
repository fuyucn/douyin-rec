import { describe, it, expect, afterEach } from "vitest";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jobLogPath, readHubJobLog } from "./hub-jobs.js";

// 本文件刻意不 mock node:fs:验证生产读法本身。超过 2 GiB 的文件 Node 无法整读进内存
// (readFileSync 抛 ERR_FS_FILE_TOO_LARGE),能读出末尾即说明没有整读。文件是稀疏的,几乎不占盘。
const KEY = "douyin:7:2026-09-09";
const SIZE = 3 * 1024 ** 3;
let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("readHubJobLog on a log too large to load whole", () => {
  it("returns the tail of a 3 GiB log", () => {
    root = mkdtempSync(join(tmpdir(), "hubloglarge-"));
    const stage = join(root, "stage");
    const logs = join(root, "logs");
    const p = jobLogPath(KEY, stage, logs);
    mkdirSync(dirname(p), { recursive: true });
    const tail = Buffer.from("\nsecond to last\n最后一行\n");
    const fd = openSync(p, "w");
    try {
      writeSync(fd, tail, 0, tail.length, SIZE - tail.length);
    } finally {
      closeSync(fd);
    }
    expect(statSync(p).size).toBe(SIZE);

    expect(readHubJobLog(KEY, 64, stage, logs)).toBe("second to last\n最后一行\n");
    // 默认上限:窗口前部是稀疏空洞(NUL),首个换行之后即完整行。
    expect(readHubJobLog(KEY, undefined, stage, logs)).toBe("second to last\n最后一行\n");
  });
});
