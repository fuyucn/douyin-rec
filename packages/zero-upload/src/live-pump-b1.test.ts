/**
 * live-pump 测试:核心断言是「块在 ffmpeg 退出**之前**就上传了」——
 * 这是本模块存在的理由(rolling 用「出现后继段」当封口信号,上传因此永远落后一个分 P)。
 * 网络请求全部走假 fetch,不碰真实接口、不建稿件。
 */
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach, afterAll, onTestFinished, vi } from "vitest";
import { mkdtempSync, chmodSync, rmSync, readFileSync, statSync, writeFileSync, existsSync, writeSync, mkdirSync, readdirSync, utimesSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  acquireStreamWithBackoff,
  zeroDiskPartLost,
  ZERO_DISK_PART_LOST,
  recoveryDeadlineAfterPart,
  alignFileSize,
  CHUNK_UNIT,
  pumpSegment,
  reuploadSpoolFile,
  buildPipeFfmpegArgs,
  countTsDiscontinuities,
  resolvePumpDir,
  DEFAULT_SEGMENT_CAP,
  DEFAULT_STALL_TIMEOUT_MS,
  DEFAULT_MEDIA_WALL_ALERT_RATIO,
  ARCHIVE_PARTS_WARN_AT,
  RATIO_ALERT_COOLDOWN_MS,
  LivePumpSession,
  archivedSpoolPathsToKeep,
  spoolPathsToKeep,
  spoolSweepSafe,
  readLivePumpState,
  writeLivePumpState,
  livePumpStatePath,
  livePumpHasUnconfirmed,
  runSegment,
  runStream,
  PartSink,
  runLivePump,
  appendConfirmedJournal,
  readConfirmedJournal,
  needsConfirmedJournalSeparator,
  finalizeRecordedPart,
  segmentResultOf,
  setSpawnForTest,
  sleepUnlessAborted,
  type ChildProcessLike,
  type SealedPart,
  type SpawnFn,
  type LivePumpState,
} from "./live-pump.js";
import type { PreuploadResult } from "./upos-stream.js";
import { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { initRecorderState, parseRecorderState, recorderActivity, recorderStatePath, resetRecorderStateForTest, setRecorderPhase } from "@drec/core";
import { stream as tsStream, pat, pmt, VIDEO, AUDIO } from "./ts-fixture.js";
import { TS_PACKET as TS_PACKET_BYTES, TsCutter } from "./ts-cutter.js";

const CHUNK = 1024;

function withSubmittedArchive(fetchImpl: typeof fetch): typeof fetch {
  const archives = new Map<string, {
    archive: Record<string, unknown>;
    videos: Array<{ cid: number; filename: string; title: string }>;
  }>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const response = await fetchImpl(input, init);
    if (method === "POST" && ["/x/vu/web/add/v3", "/x/vu/web/edit"].includes(url.pathname) && response.ok) {
      const result = await response.clone().json() as { code?: number; data?: { aid?: number; bvid?: string } };
      if (result.code === 0) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> & {
          videos: Array<{ filename: string; title?: string }>;
        };
        const archive = { ...body, ...result.data };
        const key = String(archive.bvid ?? archive.aid);
        archives.set(key, {
          archive,
          videos: body.videos.map((video, index) => ({ cid: index + 1, filename: video.filename, title: video.title ?? "" })),
        });
      }
    }
    if (method === "GET" && url.pathname === "/x/vupre/web/archive/view") {
      const bvid = url.searchParams.get("bvid");
      const aid = url.searchParams.get("aid");
      const submitted = [...archives.values()].find(({ archive }) =>
        (bvid !== null || aid !== null)
        && (bvid === null || archive.bvid === bvid)
        && (aid === null || String(archive.aid) === aid));
      if (submitted) return new Response(JSON.stringify({ code: 0, data: submitted }), { status: 200 });
    }
    return response;
  }) as typeof fetch;
}

/** argv 是否含相邻的 [k, v](Rust 的 `windows(2)` 在 JS 无对应物)。 */
function hasPair(args: readonly string[], k: string, v: string): boolean {
  return args.some((a, i) => a === k && args[i + 1] === v);
}

const COOKIE_DIR = mkdtempSync(join(tmpdir(), "live-pump-cookies-"));
const COOKIES = join(COOKIE_DIR, "cookies.json");

beforeEach(() => {
  writeFileSync(COOKIES, JSON.stringify({
    cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
  }));
});
afterAll(() => { rmSync(COOKIE_DIR, { recursive: true, force: true }); });

function session(): PreuploadResult {
  return {
    bucket: {
      chunkSize: CHUNK, auth: "auth", endpoint: "//upos-cs.bilivideo.com",
      bizId: "1", uposUri: "upos://bucket/fake.mkv",
    },
    url: "https://upos-cs.bilivideo.com/bucket/fake.mkv",
    fileName: "seg.mkv",
  };
}

/**
 * 会回答 preupload 的假 fetch —— 整文件回退路径自己要先建会话。
 * `completeReject` = 让 complete 失败,验证失败不被静默。
 */
function makeUploadFetch(opts: { completeReject?: boolean; onPut?: () => void; failAllPuts?: boolean } = {}) {
  const puts: Array<{ partNumber: string; bytes: number; body?: Buffer }> = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const u = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (u.pathname.endsWith("/preupload")) {
      return new Response(JSON.stringify({
        chunk_size: CHUNK, auth: "auth", endpoint: "//upos-cs.bilivideo.com",
        biz_id: "1", upos_uri: "upos://bucket/fake.ts", OK: 1,
      }), { status: 200 });
    }
    if (method === "POST" && u.searchParams.has("uploads")) {
      return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
    }
    if (method === "PUT") {
      if (opts.failAllPuts) return new Response("boom", { status: 500 });
      const ab = init?.body as ArrayBuffer | undefined;
      puts.push({ partNumber: u.searchParams.get("partNumber") ?? "0", bytes: ab?.byteLength ?? 0, body: ab ? Buffer.from(ab) : undefined });
      opts.onPut?.();
      return new Response("", { status: 200 });
    }
    if (opts.completeReject) return new Response(JSON.stringify({ OK: 0, message: "parts boom" }), { status: 200 });
    return new Response(JSON.stringify({ OK: 1, key: "bucket/fb123.ts" }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fake, puts };
}

/** 假 fetch:记录 PUT 的分块参数,可按 partNumber 注入失败。 */
function makeFetch(opts: { failPutAt?: number; failAllPuts?: boolean } = {}) {
  const puts: Array<{ partNumber: string; bytes: number }> = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url);
    if ((init?.method ?? "GET").toUpperCase() === "POST" && u.searchParams.has("uploads")) {
      return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
    }
    if ((init?.method ?? "GET").toUpperCase() === "PUT") {
      const partNumber = u.searchParams.get("partNumber") ?? "0";
      if (opts.failAllPuts || opts.failPutAt === Number(partNumber)) return new Response("boom", { status: 500 });
      const body = init?.body;
      puts.push({ partNumber, bytes: body instanceof ArrayBuffer ? body.byteLength : 0 });
      return new Response("", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fake, puts };
}

/** 假 ffmpeg:把 data 按小块推给 stdout,推完后(等 delayMs)才触发 close。 */
function installFakeFfmpeg(
  data: Buffer,
  opts: {
    delayBeforeCloseMs?: number;
    chunkEvery?: number;
    delayMs?: number;
    holdOpen?: boolean | ((spawnIndex: number) => boolean);
    killEndsStdout?: boolean;
    /** How long after kill() the child reports `close` (slow teardown). */
    closeDelayMs?: number;
  } = {},
): { kills: NodeJS.Signals[]; readonly spawns: number } {
  const kills: NodeJS.Signals[] = [];
  let spawnIndex = 0;
  const spawn: SpawnFn = (() => {
    const currentSpawn = spawnIndex++;
    const holdOpen = typeof opts.holdOpen === "function" ? opts.holdOpen(currentSpawn) : opts.holdOpen;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const events = {} as Record<string, Array<(...a: unknown[]) => void>>;
    let closed = false;
    const close = (code: number | null, signal: string | null): void => {
      if (closed) return;
      closed = true;
      for (const fn of events.close ?? []) fn(code, signal);
    };
    const proc: ChildProcessLike = {
      stdout,
      stderr,
      on(ev, fn) { (events[ev] ??= []).push(fn); },
      kill(sig) {
        kills.push(sig ?? "SIGKILL");
        if (opts.killEndsStdout !== false) stdout.end();
        setTimeout(() => close(null, "SIGKILL"), opts.closeDelayMs ?? 1);
      },
    };
    (async (): Promise<void> => {
      const every = opts.chunkEvery ?? 256;
      const delay = opts.delayMs ?? 0;
      for (let i = 0; i < data.length; i += every) {
        stdout.write(data.subarray(i, i + every));
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      }
      if (holdOpen) return;
      stdout.end();
      await new Promise((r) => setTimeout(r, opts.delayBeforeCloseMs ?? 5));
      close(0, null);
    })();
    return proc;
  }) as SpawnFn;
  setSpawnForTest(spawn);
  return { kills, get spawns() { return spawnIndex; } };
}

afterEach(() => { setSpawnForTest(undefined); });

const TOTAL = CHUNK * 6;

function keyframeAtOffset(b: Buffer, o: number): boolean {
  return ((b[o + 1]! & 0x1f) << 8 | b[o + 2]!) === 0x100 && (b[o + 1]! & 0x40) !== 0 && (b[o + 5]! & 0x40) !== 0;
}

describe("runSegment", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-run-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("块在 ffmpeg 退出之前就上传(本模块存在的理由)", async () => {
    const total = CHUNK * 4;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i++) data[i] = i % 251;
    installFakeFfmpeg(data, { delayBeforeCloseMs: 5 });
    const { fake, puts } = makeFetch();
    const doneAt: number[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "seg.mkv"),
      session: session(), fetchImpl: fake,
      onChunk: (_b, n) => doneAt.push(n),
    });
    // 每个块都在 close 之前完成(close 被推迟 5ms,期间 4 块全部传完)
    expect(doneAt).toEqual([1, 2, 3, 4]);
    expect(r.chunksUploaded).toBe(4);
    expect(r.streamedBytes).toBe(total);
    expect(r.uploadError).toBeUndefined();
    expect(puts.map((p) => p.partNumber)).toEqual(["1", "2", "3", "4"]);
    expect(statSync(join(dir, "seg.mkv")).size).toBe(total);
  });

  it("spoolMode=none:真 0 落盘 —— 不创建任何文件,但字节照常全部上传", async () => {
    const total = CHUNK * 3;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i++) data[i] = (i * 13) % 256;
    installFakeFfmpeg(data);
    const { fake, puts } = makeFetch();
    const spool = join(dir, "zero.mkv");
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: spool, spoolMode: "none",
      session: session(), fetchImpl: fake,
    });
    expect(existsSync(spool)).toBe(false);      // 没有 spool,连 0 字节占位都没有
    // 目录里不应出现任何以该 spool 命名的文件(不存在 = 从未创建,而非先写后删)。
    expect(existsSync(join(dir, "zero.mkv"))).toBe(false);
    expect(existsSync(join(dir, "zero.mkv.drec-remux"))).toBe(false);
    expect(r.spooledBytes).toBe(total);          // 记账仍按实际流出字节
    expect(r.streamedBytes).toBe(total);
    expect(r.chunksUploaded).toBe(3);
    expect(r.uploadError).toBeUndefined();
    expect(puts).toHaveLength(3);
  });

  it("spoolMode=none:上传失败时没有本地回退源(必须显式报错,不得静默)", async () => {
    const total = CHUNK * 2;
    installFakeFfmpeg(Buffer.alloc(total));
    const { fake } = makeFetch({ failPutAt: 1 });
    const spool = join(dir, "zero-fail.mkv");
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: spool, spoolMode: "none",
      session: session(), fetchImpl: fake,
    });
    expect(existsSync(spool)).toBe(false);
    expect(r.uploadError).toBeTruthy();
  }, 20000);

  it("spool 内容逐字节一致(可安全回退文件上传)", async () => {
    const total = CHUNK * 3;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i++) data[i] = (i * 7) % 256;
    installFakeFfmpeg(data);
    const { fake } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "seg.mkv"), session: session(), fetchImpl: fake });
    expect(r.spooledBytes).toBe(total);
    expect(readFileSync(join(dir, "seg.mkv")).equals(data)).toBe(true);
  });

  it("流比声明短 → 尾块按实际长度传出,spool 保留实际长度(不补零)", async () => {
    const declared = CHUNK * 4;
    const actual = CHUNK * 2 + 100;
    installFakeFfmpeg(Buffer.alloc(actual, 7));
    const { fake, puts } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: declared, spoolPath: join(dir, "short.mkv"), session: session(), fetchImpl: fake });
    expect(r.spooledBytes).toBe(actual);
    // 少传合法(UPOS 只要求 parts 连续):2 个满块 + 1 个 100B 尾块,绝不补零
    expect(r.chunksUploaded).toBe(3);
    expect(puts.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, 100]);
    expect(r.streamedBytes).toBe(actual);
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
    expect(statSync(join(dir, "short.mkv")).size).toBe(actual);
  });

  it("PUT 失败 → 停止预传但 spool 仍完整(回退路径)", { timeout: 20000 }, async () => {
    const total = CHUNK * 4;
    installFakeFfmpeg(Buffer.alloc(total, 3));
    const { fake } = makeFetch({ failPutAt: 2 });
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "fail.mkv"), session: session(), fetchImpl: fake });
    expect(r.spooledBytes).toBe(total);
    expect(r.chunksUploaded).toBeLessThan(4);
    expect(r.uploadError).toBeTruthy();
    expect(statSync(join(dir, "fail.mkv")).size).toBe(total);
  });

  it("取消(abort)时 ffmpeg 被杀,已写字节留在 spool", async () => {
    const total = CHUNK * 8;
    const controller = new AbortController();
    installFakeFfmpeg(Buffer.alloc(total, 1));
    const { fake } = makeFetch();
    const p = runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "cancel.mkv"), session: session(), fetchImpl: fake, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 3));
    controller.abort();
    const r = await p;
    expect(statSync(join(dir, "cancel.mkv")).size).toBe(r.spooledBytes);
  });

  it("stdout 长时间无数据 → 看门狗杀 ffmpeg 并标记 stalled(仍有字节)", async () => {
    const total = CHUNK * 2;
    const { fake } = makeFetch();
    const ffmpeg = installFakeFfmpeg(Buffer.alloc(total, 9), { holdOpen: true });
    const r = await runSegment({
      args: ["-fake"], sizeCap: total * 2, spoolPath: join(dir, "stall.mkv"),
      session: session(), fetchImpl: fake, stallTimeoutMs: 20,
    });
    expect(r.sealedBy).toBe("stalled");
    expect(r.spooledBytes).toBe(total);
    expect(r.stalledMs).toBeGreaterThanOrEqual(20);
    expect(ffmpeg.kills).toContain("SIGKILL");
    expect(statSync(join(dir, "stall.mkv")).size).toBe(total);
  });

  it("stdout 长时间无数据且零字节 → 看门狗仍能结束本段", async () => {
    const { fake } = makeFetch();
    const ffmpeg = installFakeFfmpeg(Buffer.alloc(0), { holdOpen: true });
    const r = await runSegment({
      args: ["-fake"], sizeCap: CHUNK, spoolPath: join(dir, "empty-stall.mkv"),
      session: session(), fetchImpl: fake, stallTimeoutMs: 20,
    });
    expect(r.sealedBy).toBe("stalled");
    expect(r.spooledBytes).toBe(0);
    expect(ffmpeg.kills).toContain("SIGKILL");
  });

  it("kill 后 stdout 仍不关闭 → 兜底 destroy,进程关闭事件也不能无限等待", async () => {
    const { fake } = makeFetch();
    const ffmpeg = installFakeFfmpeg(Buffer.alloc(0), {
      holdOpen: true,
      killEndsStdout: false,
    });
    const r = await runSegment({
      args: ["-fake"], sizeCap: CHUNK, spoolPath: join(dir, "destroy-stall.mkv"),
      session: session(), fetchImpl: fake, stallTimeoutMs: 20,
      destroyGraceMs: 20, exitGraceMs: 50,
    });
    expect(r.sealedBy).toBe("stalled");
    expect(ffmpeg.kills).toContain("SIGKILL");
  });
});
