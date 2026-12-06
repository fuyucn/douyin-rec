import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamUploadDiskMinGB } from "./stream-upload-setup.js";

const originalEnv = { ...process.env };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drec-watermark-"));
  // Point the effective hub config at a path under our control; inline JSON must not win.
  delete process.env.DOUYIN_REC_HUB_CONFIG_JSON;
  process.env.DOUYIN_REC_HUB_CONFIG = join(dir, "hub.json");
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("直播直传的磁盘水位解析", () => {
  it("节点没有全局 hub 配置：不告警，走默认水位", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const gb = streamUploadDiskMinGB();
    expect(gb).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("磁盘水位未配置");
  });

  it("配置存在但 JSON 损坏：保留告警并回落默认", () => {
    writeFileSync(process.env.DOUYIN_REC_HUB_CONFIG!, "{ not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gb = streamUploadDiskMinGB();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("解析失败");
    expect(gb).toBe(10);
  });

  it("配置合法：返回配置值并写出实际生效水位", () => {
    writeFileSync(process.env.DOUYIN_REC_HUB_CONFIG!, JSON.stringify({ resources: { diskMinGB: 25 } }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const gb = streamUploadDiskMinGB();
    expect(gb).toBe(25);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("25GB");
  });

  it("diskMinGB 不是有效数字：告警且行为与既有默认一致", () => {
    writeFileSync(process.env.DOUYIN_REC_HUB_CONFIG!, JSON.stringify({ resources: { diskMinGB: "abc" } }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gb = streamUploadDiskMinGB();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("不是有效数字");
    expect(gb).toBe(10);
  });
});
