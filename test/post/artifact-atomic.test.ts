/**
 * issue #140:产物落盘原子化(`.part` → rename)。
 *
 * 用 PATH 上的**假 ffmpeg** 验证真落盘行为(不依赖系统 ffmpeg,也不需要真编码):
 *  · 成功 → 最终名出现、临时名消失;
 *  · 失败/被杀 → **最终名绝不出现**(这是 incident 的根:半成品以最终名存在就会被当成品复用/投稿)。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atomicPartPath, burn, isCompleteMedia, mergeSession, remuxSegment, runFfmpegAtomic, unreadableParts, withAtomicOutput,
} from "@drec/post-process";

describe("产物原子落盘(issue #140)", () => {
  let binDir = "";
  let oldPath = "";
  const newDir = (): string => mkdtempSync(join(tmpdir(), "atomic-"));

  beforeAll(() => {
    binDir = newDir();
    // 假 ffmpeg:把 "OK" 写到**最后一个参数**(= 输出路径);FAKE_FFMPEG_FAIL=1 时先写一半再非零退出。
    const script = join(binDir, "ffmpeg");
    writeFileSync(script, [
      "#!/bin/sh",
      "out=\"\"",
      "for a in \"$@\"; do out=\"$a\"; done",
      "if [ -n \"${FAKE_FFMPEG_ARGV:-}\" ]; then for a in \"$@\"; do printf '%s\\n' \"$a\" >> \"$FAKE_FFMPEG_ARGV\"; done; fi",
      "fail=${FAKE_FFMPEG_FAIL:-0}",
      "if [ -n \"${FAKE_FFMPEG_FAIL_ON:-}\" ]; then case \"$out\" in *\"$FAKE_FFMPEG_FAIL_ON\"*) fail=1 ;; esac; fi",
      "printf 'OK' > \"$out\"",
      "if [ -n \"${FAKE_FFMPEG_STDERR_FILE:-}\" ]; then cat \"$FAKE_FFMPEG_STDERR_FILE\" >&2; fi",
      // exec:不留持有 stdio 管道的子进程。
      "if [ \"${FAKE_FFMPEG_HANG:-0}\" = \"1\" ]; then exec sleep 30; fi",
      // 把临时文件换成目录 → 非递归删除必然失败(root 下同样成立)。
      "if [ \"${FAKE_FFMPEG_UNDELETABLE:-0}\" = \"1\" ]; then rm -f \"$out\"; mkdir \"$out\"; fi",
      "if [ \"$fail\" = \"1\" ]; then printf 'HALF' >> \"$out\"; exit 1; fi",
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(script, 0o755);
    oldPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}:${oldPath}`;
  });

  afterAll(() => { process.env.PATH = oldPath; });
  afterEach(() => {
    delete process.env.FAKE_FFMPEG_FAIL;
    delete process.env.FAKE_FFMPEG_FAIL_ON;
    delete process.env.FAKE_FFMPEG_ARGV;
    delete process.env.FAKE_FFMPEG_STDERR_FILE;
    delete process.env.FAKE_FFMPEG_HANG;
    delete process.env.FAKE_FFMPEG_UNDELETABLE;
  });

  const partsIn = (dir: string): string[] => readdirSync(dir).filter((f) => f.includes(".part"));
  const fakeStderr = (dir: string, text: string): void => {
    const file = join(dir, "stderr.txt");
    writeFileSync(file, text);
    process.env.FAKE_FFMPEG_STDERR_FILE = file;
  };
  const failureOf = async (p: Promise<unknown>): Promise<Error> =>
    p.then(() => { throw new Error("expected rejection"); }, (e: Error) => e);
  // 复现编码器收尾统计:远超尾部窗口,且不含任何错误字样。
  const STATS = Array.from({ length: 80 }, (_, i) => `[libx264 @ 0x1] mb I  I16..4: 12.3% 45.6% ${i}%\n`).join("");

  it("临时名:同目录、保留扩展名、`.` 前缀", () => {
    expect(atomicPartPath("/s/主播_000.mp4")).toBe("/s/.主播_000.part.mp4");
    expect(atomicPartPath("/s/主播_000.mkv")).toBe("/s/.主播_000.part.mkv");
  });

  it("withAtomicOutput 只换最后一个参数(输出路径),其余逐字不动", () => {
    expect(withAtomicOutput(["-y", "-i", "/in.ts", "-c", "copy", "/out/000.mp4"], "/out/000.mp4"))
      .toEqual(["-y", "-i", "/in.ts", "-c", "copy", "/out/.000.part.mp4"]);
  });

  it("rc=0 → 最终名出现、临时名消失", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    await runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out);
    expect(readFileSync(out, "utf-8")).toBe("OK");
    expect(readdirSync(dir).filter((f) => f.includes(".part"))).toEqual([]);
  });

  it("ffmpeg 失败 → **最终名不出现**,本次的 .part 也删掉", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    process.env.FAKE_FFMPEG_FAIL = "1";
    await expect(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out)).rejects.toThrow(/rc=1/);
    expect(existsSync(out)).toBe(false);
    expect(partsIn(dir)).toEqual([]);
  });

  it("ffmpeg 失败 → 已有成品文件原样保留", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    writeFileSync(out, "PREVIOUS");
    process.env.FAKE_FFMPEG_FAIL = "1";
    await expect(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out)).rejects.toThrow(/rc=1/);
    expect(readFileSync(out, "utf-8")).toBe("PREVIOUS");
    expect(partsIn(dir)).toEqual([]);
  });

  it("卡死被看门狗结束 → .part 删掉", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    process.env.FAKE_FFMPEG_HANG = "1";
    await expect(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out, { stallMs: 300, watchIntervalMs: 50 }))
      .rejects.toThrow(/卡死/);
    expect(partsIn(dir)).toEqual([]);
    expect(existsSync(out)).toBe(false);
  }, 20_000);

  it("取消(abort)→ .part 删掉,已有成品保留", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    writeFileSync(out, "PREVIOUS");
    process.env.FAKE_FFMPEG_HANG = "1";
    const ac = new AbortController();
    const run = failureOf(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out, { signal: ac.signal }));
    await vi.waitFor(() => expect(existsSync(atomicPartPath(out))).toBe(true), { timeout: 10_000 });
    ac.abort();
    expect((await run).message).toMatch(/已取消/);
    expect(partsIn(dir)).toEqual([]);
    expect(readFileSync(out, "utf-8")).toBe("PREVIOUS");
  }, 20_000);

  it("临时文件删不掉 → 对外仍是原始 ffmpeg 错误,删除失败只记日志", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    fakeStderr(dir, "av_interleaved_write_frame(): No space left on device\n");
    process.env.FAKE_FFMPEG_UNDELETABLE = "1";
    process.env.FAKE_FFMPEG_FAIL_ON = ".a.part";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const err = await failureOf(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out));
      expect(err.message).toMatch(/^ffmpeg 失败 \(rc=\d+\): .*No space left on device/);
      expect(existsSync(atomicPartPath(out))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(atomicPartPath(out)));
    } finally {
      warn.mockRestore();
    }
  });

  it("真实原因在长编码统计之前 → 仍可见,且排在错误信息开头", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    fakeStderr(dir, `av_interleaved_write_frame(): No space left on device\n${STATS}Conversion failed!\n`);
    process.env.FAKE_FFMPEG_FAIL = "1";
    const err = await failureOf(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out));
    // 下游有按开头 200 字截断的消费点。
    expect(err.message.slice(0, 200)).toContain("No space left on device");
    expect(err.message).toContain("Conversion failed!");
  });

  it("卡死错误同样保留长统计之前的原因", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    fakeStderr(dir, `Error writing trailer: No space left on device\n${STATS}`);
    process.env.FAKE_FFMPEG_HANG = "1";
    const err = await failureOf(runFfmpegAtomic(
      ["-y", "-i", join(dir, "in.ts"), out], out, { stallMs: 500, watchIntervalMs: 50 }));
    expect(err.message).toMatch(/卡死/);
    expect(err.message).toContain("No space left on device");
  }, 20_000);

  it("错误信息有长度上限:海量报错行 + 超长行 + \\r 统计,仍保住系统级原因", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    const decodeErrors = Array.from({ length: 5000 }, (_, i) => `[h264 @ 0x1] error while decoding MB ${i}\n`).join("");
    fakeStderr(dir, [
      "Error while opening decoder: first generic failure\n",
      `Error writing trailer of /${"d".repeat(20_000)}/a.mp4: No space left on device\n`,
      decodeErrors,
      "frame= 1 fps=0 size=1kB\r".repeat(500),
      "x".repeat(50_000),
    ].join(""));
    process.env.FAKE_FFMPEG_FAIL = "1";
    const err = await failureOf(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out));
    expect(err.message.length).toBeLessThan(2000);
    expect(err.message).toContain("No space left on device");
    expect(err.message).toContain("first generic failure");
    expect(err.message).toContain("error while decoding MB 4999");
  });

  it("末行无换行的原因也保留", async () => {
    const dir = newDir();
    const out = join(dir, "a.mp4");
    fakeStderr(dir, `${STATS}av_write_trailer: Disk quota exceeded`);
    process.env.FAKE_FFMPEG_FAIL = "1";
    const err = await failureOf(runFfmpegAtomic(["-y", "-i", join(dir, "in.ts"), out], out));
    expect(err.message.slice(0, 200)).toContain("Disk quota exceeded");
  });

  it("remuxSegment 走同一条原子路径(成功有最终名 / 失败没有)", async () => {
    const dir = newDir();
    const src = join(dir, "src.ts");
    writeFileSync(src, "SRC");
    const out = join(dir, "b.mp4");
    await remuxSegment(src, out);
    expect(readFileSync(out, "utf-8")).toBe("OK");

    const out2 = join(dir, "c.mp4");
    process.env.FAKE_FFMPEG_FAIL = "1";
    await expect(remuxSegment(src, out2)).rejects.toThrow(/rc=1/);
    expect(existsSync(out2)).toBe(false);
    expect(partsIn(dir)).toEqual([]);
  });

  it("remuxSegment 默认(atomic 未指定)仍然原子:ffmpeg 写的是 `.part`,不是最终名", async () => {
    const dir = newDir();
    const src = join(dir, "src3.ts");
    writeFileSync(src, "SRC");
    const out = join(dir, "final3.mp4");
    const argvFile = join(dir, "argv3.txt");
    process.env.FAKE_FFMPEG_ARGV = argvFile;
    await remuxSegment(src, out);
    expect(readFileSync(argvFile, "utf-8").trim().split("\n").pop()).toBe(atomicPartPath(out));
    expect(readFileSync(out, "utf-8")).toBe("OK");
  });

  it("mergeSession 也走原子收尾:规范化成功但 concat 失败 → 最终名不出现", async () => {
    const dir = newDir();
    const s1 = join(dir, "s1.ts");
    writeFileSync(s1, "S1");
    const ok = join(dir, "merged.mp4");
    await mergeSession([s1], ok);
    expect(readFileSync(ok, "utf-8")).toBe("OK");

    // 只让 concat 那一步失败(规范化写的是 segNNN.ts,不匹配)→ 证明最终产物没落地。
    process.env.FAKE_FFMPEG_FAIL_ON = "merged2";
    const bad = join(dir, "merged2.mp4");
    await expect(mergeSession([s1], bad)).rejects.toThrow(/rc=1/);
    expect(existsSync(bad)).toBe(false);
    expect(partsIn(dir)).toEqual([]);
  });

  it("burn 也走原子收尾(失败不留最终名)", async () => {
    const dir = newDir();
    const video = join(dir, "v.mp4");
    writeFileSync(video, "V");
    const ok = join(dir, "v_danmu.mp4");
    await burn({ inputMp4: video, assText: "[Script Info]\n", outMp4: ok, fontsDir: dir });
    expect(readFileSync(ok, "utf-8")).toBe("OK");

    process.env.FAKE_FFMPEG_FAIL_ON = "v2_danmu";
    const bad = join(dir, "v2_danmu.mp4");
    await expect(burn({ inputMp4: video, assText: "[Script Info]\n", outMp4: bad, fontsDir: dir })).rejects.toThrow(/rc=1/);
    expect(existsSync(bad)).toBe(false);
    expect(partsIn(dir)).toEqual([]);
  });

  it("相对输出路径也走同一套临时名/rename(burn 以输出目录为 cwd,进程 cwd 是另一处)", async () => {
    const dir = newDir();
    const video = join(dir, "v3.mp4");
    writeFileSync(video, "V");
    mkdirSync(join(dir, "sub"));
    const cwd0 = process.cwd();
    process.chdir(dir); // 真·相对路径:进程 cwd = dir,burn 的 cwd = dir/sub
    try {
      await burn({ inputMp4: video, assText: "[Script Info]\n", outMp4: join("sub", "rel_danmu.mp4"), fontsDir: dir });
      const abs = join(dir, "sub", "rel_danmu.mp4");
      expect(readFileSync(abs, "utf-8")).toBe("OK");
      expect(existsSync(atomicPartPath(abs))).toBe(false);
      // 不 resolve 的话 ffmpeg 会写到 dir/sub/sub/... 或把临时名留在 dir 下 —— 两者都算错位。
      expect(existsSync(join(dir, "sub", "sub"))).toBe(false);
      expect(existsSync(join(dir, ".rel_danmu.part.mp4"))).toBe(false);
    } finally {
      process.chdir(cwd0);
    }
  });
});

describe("产物可读性自检(issue #140)", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  const good = join(dir, "good.mp4");
  const bad = join(dir, "bad.mp4");
  writeFileSync(good, "x");
  writeFileSync(bad, "x");

  it("unreadableParts:只收「探测 ≤0 / 抛错」的文件", async () => {
    const probe = async (f: string): Promise<number> => {
      if (f === bad) return 0;
      if (f.endsWith("boom.mp4")) throw new Error("ffprobe 挂了");
      return 60;
    };
    expect(await unreadableParts([good, bad, join(dir, "boom.mp4")], probe)).toEqual([bad, join(dir, "boom.mp4")]);
    expect(await unreadableParts([good], probe)).toEqual([]);
    expect(await unreadableParts([], probe)).toEqual([]);
  });

  it("isCompleteMedia:不存在 / 读不出 → false;可读 → true", async () => {
    const probe = async (f: string): Promise<number> => (f === bad ? 0 : 60);
    expect(await isCompleteMedia(good, probe)).toBe(true);
    expect(await isCompleteMedia(bad, probe)).toBe(false);
    expect(await isCompleteMedia(join(dir, "nope.mp4"), probe)).toBe(false);
  });
});
