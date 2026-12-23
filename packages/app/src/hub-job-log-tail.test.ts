import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jobLogPath, readHubJobLog } from "./hub-jobs.js";
import { buildHubJobs } from "./web/api/hub-jobs.js";

/** 记录读盘字节数:整读(readFileSync)按返回长度计,定位读(readSync)按实际读到的字节计。 */
const io = vi.hoisted(() => ({ bytes: 0, removeBeforeOpen: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const out = fs.readFileSync(...args);
      io.bytes += out.length;
      return out;
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      if (io.removeBeforeOpen) fs.rmSync(args[0]);
      return fs.openSync(...args);
    },
    readSync: (...args: unknown[]) => {
      const n = (fs.readSync as (...a: unknown[]) => number)(...args);
      io.bytes += n;
      return n;
    },
  };
});

const KEY = "douyin:7:2026-09-09";
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "hublogtail-"));
  dirs.push(d);
  return d;
}

/** 写一份场次日志,返回按 `limit` 读它的函数。 */
function jobLog(content: string): (limit: number) => string | null {
  const stage = tmp();
  const logs = tmp();
  const p = jobLogPath(KEY, stage, logs);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return (limit) => readHubJobLog(KEY, limit, stage, logs);
}

describe("readHubJobLog tail", () => {
  it("reads only the returned window plus one boundary byte from a large log", () => {
    const read = jobLog("x".repeat(99) + "\n" + ("y".repeat(99) + "\n").repeat(40_000));
    io.bytes = 0;
    expect(read(1000)).toBe(("y".repeat(99) + "\n").repeat(10));
    expect(io.bytes).toBe(1001);
  });

  it("starts a truncated log at a complete line, keeping a line that begins exactly at the window", () => {
    const read = jobLog("line-0001\nline-0002\nline-0003\n");
    expect(read(25)).toBe("line-0002\nline-0003\n");
    expect(read(20)).toBe("line-0002\nline-0003\n");
    expect(read(19)).toBe("line-0003\n");
  });

  it("returns a log no longer than the limit unchanged", () => {
    const content = "\n第一行\r\nsecond\nno trailing newline";
    const read = jobLog(content);
    expect(read(Buffer.byteLength(content))).toBe(content);
    expect(read(65536)).toBe(content);
    expect(jobLog("")(65536)).toBe("");
  });

  it("returns the readable end of a single line longer than the limit, never splitting a character", () => {
    // 3 字节汉字:limit 落在字符中间的两种偏移 + 正好落在边界。
    const han = jobLog("中".repeat(100));
    expect(han(9)).toBe("中中中");
    expect(han(10)).toBe("中中中");
    expect(han(11)).toBe("中中中");
    // 4 字节字符。
    expect(jobLog("😀".repeat(100))(7)).toBe("😀");
    // 以换行结尾的长行:唯一的换行在末尾,不能因此返回空。
    expect(jobLog("head\n" + "中".repeat(100) + "\n")(9)).toBe("中中\n");
    // 长行之后只剩空行,同样不能只返回空行。
    expect(jobLog("中".repeat(100) + "\n\n")(8)).toBe("中中\n\n");
  });

  it("treats a log removed after the existence check as missing", () => {
    const read = jobLog("gone\n");
    io.removeBeforeOpen = true;
    try {
      expect(read(65536)).toBeNull();
    } finally {
      io.removeBeforeOpen = false;
    }
  });

  it("drops the cut long line when a complete line follows it", () => {
    expect(jobLog("中".repeat(100) + "\ndone\n")(12)).toBe("done\n");
  });
});

describe("getHubJobLog", () => {
  it("answers 404 when the session has no log", () => {
    vi.stubEnv("DOUYIN_REC_ROOT", tmp());
    const api = buildHubJobs({
      deps: {},
      err: (status: number, error: string) => ({ status, body: { error } }),
    } as unknown as Parameters<typeof buildHubJobs>[0]);
    expect(api.getHubJobLog("douyin:no-such:2026-01-01").status).toBe(404);
  });
});
