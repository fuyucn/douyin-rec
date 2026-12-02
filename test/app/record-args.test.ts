import { describe, it, expect } from "vitest";
import { buildRecordArgs } from "../../packages/app/src/process/record-args.js";
import { rootOutputDir } from "../../packages/app/src/paths.js";
import type { Task } from "../../packages/app/src/store.js";

function mkTask(over: Partial<Task> = {}): Task {
  return {
    id: 1,
    room: "12345",
    name: "anchor",
    quality: "origin",
    engine: "ffmpeg",
    danmu: 1,
    segmentSec: 1800,
    cookies: null,
    outDir: null,
    scheduleStart: null,
    scheduleEnd: null,
    status: "stopped",
    useCookie: true,
    rollingUpload: false,
    rollingEffective: false,
    streamUpload: false,
    streamUploadSpool: true,
    createdAt: "2026-06-12T00:00:00.000Z",
    ...over,
  };
}

describe("buildRecordArgs", () => {
  it("passes --stream-upload for zero-disk streaming (plans/039) | zero-disk tasks fall back to the resolved anchor when no name is set (no room-number titles)", async () => {
  await (() => {
    expect(buildRecordArgs(mkTask({ streamUpload: true }))).toContain("--stream-upload");
  })();
  await (() => {
    const args = buildRecordArgs(mkTask({ streamUpload: true, name: null, anchorName: "主播" }));
    const i = args.indexOf("--name");
    expect(i).toBeGreaterThan(0);
    expect(args[i + 1]).toBe("主播");
    // No name and no anchor → no flag at all (the CLI keeps its room-slug fallback).
    expect(buildRecordArgs(mkTask({ streamUpload: true, name: null, anchorName: null }))).not.toContain("--name");
  })();
}, 10000);

  it("普通录制不吃 anchorName 回退(它自己从每场流解析 owner) | never passes --stream-upload-spool none, including a legacy false row", async () => {
  await (() => {
    expect(buildRecordArgs(mkTask({ streamUpload: false, name: null, anchorName: "缓存名字" }))).not.toContain("--name");
  })();
  await (() => {
    expect(buildRecordArgs(mkTask({ streamUpload: true, streamUploadSpool: true }))).not.toContain("--stream-upload-spool");
    expect(buildRecordArgs(mkTask({ streamUpload: true, streamUploadSpool: false }))).not.toContain("--stream-upload-spool");
  })();
}, 10000);

  it("never passes both --rolling-upload and --stream-upload (mutually exclusive) | maps all base fields with defaults (name present, no cookies, default outDir)", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ streamUpload: true, rollingEffective: true }));
    expect(args).not.toContain("--rolling-upload");
    expect(args).toContain("--stream-upload");
  })();
  await (() => {
    expect(buildRecordArgs(mkTask())).toEqual([
      "record",
      "--room",
      "12345",
      "--quality",
      "origin",
      "--engine",
      "ffmpeg",
      "--danmu",
      "1",
      "--out",
      // 无 DOUYIN_REC_ROOT 时的默认值(见 paths.ts DEFAULT_ROOT="./output-data")——用真实解析函数,
      // 不写死字符串,避免默认根改名/改路径时这个断言悄悄漂移。
      rootOutputDir(),
      "--segment",
      "1800",
      "--name",
      "anchor",
      "--task-id",
      "1",
    ]);
  })();
}, 10000);

  it("danmu 0 → --danmu 0 (开关,来源由平台 connectDanmu 决定) | danmu 1 → --danmu 1", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ danmu: 0 }));
    const i = args.indexOf("--danmu");
    expect(args[i + 1]).toBe("0");
  })();
  await (() => {
    const args = buildRecordArgs(mkTask({ danmu: 1 }));
    const i = args.indexOf("--danmu");
    expect(args[i + 1]).toBe("1");
  })();
}, 10000);

  it("appends --name when task.name is set | T-33/#40:rollingEffective=true → 追加 --rolling-upload 1(默认关 = 不带该 flag;旧开关 rollingUpload 不再参与)", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ name: "一勺小苏打" }));
    expect(args).toContain("--name");
    expect(args[args.indexOf("--name") + 1]).toBe("一勺小苏打");
  })();
  await (() => {
    expect(buildRecordArgs(mkTask())).not.toContain("--rolling-upload");
    expect(buildRecordArgs(mkTask({ rollingUpload: true, rollingEffective: false }))).not.toContain("--rolling-upload");
    const args = buildRecordArgs(mkTask({ rollingEffective: true }));
    const i = args.indexOf("--rolling-upload");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("1");
  })();
}, 10000);

  it("omits --name when task.name is null | 凭证永不进 argv:task.cookies 有值也不出现 --cookies / 原文", async () => {
  await (() => {
    expect(buildRecordArgs(mkTask({ name: null }))).not.toContain("--name");
  })();
  await (() => {
    const args = buildRecordArgs(mkTask({ cookies: "sessionid=abc" }));
    expect(args).not.toContain("--cookies");
    expect(args.join("\0")).not.toContain("sessionid=abc");
  })();
}, 10000);

  it("传入 cookiesFile → 追加 --cookies-file <path>,且不含凭证原文 | 未传 cookiesFile → 不带 --cookies-file", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ cookies: "sessionid=abc" }), "/root/run/record-1.cred");
    expect(args[args.indexOf("--cookies-file") + 1]).toBe("/root/run/record-1.cred");
    expect(args).not.toContain("--cookies");
    expect(args.join("\0")).not.toContain("sessionid=abc");
  })();
  await (() => {
    expect(buildRecordArgs(mkTask({ cookies: null }))).not.toContain("--cookies-file");
  })();
}, 10000);

  it("uses task.outDir when set | passes engine + quality + segment through", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ outDir: "/tmp/rec" }));
    expect(args[args.indexOf("--out") + 1]).toBe("/tmp/rec");
  })();
  await (() => {
    const args = buildRecordArgs(
      mkTask({ engine: "mesio", quality: "hd", segmentSec: 0 }),
    );
    expect(args[args.indexOf("--engine") + 1]).toBe("mesio");
    expect(args[args.indexOf("--quality") + 1]).toBe("hd");
    expect(args[args.indexOf("--segment") + 1]).toBe("0");
  })();
}, 10000);

  it("passes a full URL room through verbatim | always passes --task-id (the child's state file is keyed by it), with or without outputFormat", async () => {
  await (() => {
    const args = buildRecordArgs(mkTask({ room: "https://live.douyin.com/999" }));
    expect(args[args.indexOf("--room") + 1]).toBe("https://live.douyin.com/999");
  })();
  await (() => {
    for (const outputFormat of [undefined, "original", "mkv"] as const) {
      const args = buildRecordArgs(mkTask({ id: 42, ...(outputFormat ? { outputFormat } : {}) }));
      const i = args.indexOf("--task-id");
      expect(i, `outputFormat=${outputFormat}`).toBeGreaterThan(-1);
      expect(args[i + 1]).toBe("42");
    }
  })();
}, 10000);

  it("keeps --output-format last and only for a non-original format", () => {
    const mkv = buildRecordArgs(mkTask({ id: 42, outputFormat: "mkv" }));
    expect(mkv.slice(-2)).toEqual(["--output-format", "mkv"]);
    expect(buildRecordArgs(mkTask({ id: 42, outputFormat: "original" }))).not.toContain("--output-format");
  });
});
