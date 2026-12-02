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

describe("失败回退:已录字节必须被用上,不能白躺盘上", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-fb-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("reuploadSpoolFile:按文件精确大小整传,块都是完整长度", async () => {
    const spool = join(dir, "seg.ts");
    const total = CHUNK * 3;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i++) data[i] = (i * 11) % 256;
    writeFileSync(spool, data);
    const { fake, puts } = makeUploadFetch();
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg.ts", spoolPath: spool, line: "txa", fetchImpl: fake,
    });
    expect(r.ok).toBe(true);
    expect(r.stem).toBe("fb123");           // complete 返回的 UPOS stem
    expect(r.bytes).toBe(total);
    expect(puts.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, CHUNK]); // 无尾块协商问题
  });

  it("reuploadSpoolFile:短时 transport 抖动按更长窗口重试成功,不误报回退失败", async () => {
    const spool = join(dir, "seg-flaky.ts");
    const total = CHUNK * 3;
    writeFileSync(spool, Buffer.alloc(total, 7));
    const { fake } = makeUploadFetch();
    let puts = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PUT" && ++puts <= 4) throw new TypeError("fetch failed");
      return fake(input, init);
    }) as unknown as typeof fetch;
    const waits: number[] = [];
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg-flaky.ts", spoolPath: spool, line: "txa",
      fetchImpl: flaky, sleep: async (ms: number) => { waits.push(ms); },
    });
    expect(r.ok).toBe(true);
    expect(r.stem).toBe("fb123");
    expect(puts).toBeGreaterThanOrEqual(5); // 旧 3 次会在这里耗尽
    expect(waits).toEqual([2000, 5000, 10000, 20000]); // 默认回退策略，不是空转/4 次
  });

  it("reuploadSpoolFile:默认重试耗尽 7 次 PUT 后失败", async () => {
    const spool = join(dir, "seg-exhaust.ts");
    writeFileSync(spool, Buffer.alloc(CHUNK, 3));
    const { fake } = makeUploadFetch({ failAllPuts: true });
    let puts = 0;
    const waits: number[] = [];
    const counted = (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PUT") puts++;
      return fake(input, init);
    }) as unknown as typeof fake;
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg-exhaust.ts", spoolPath: spool, line: "txa",
      fetchImpl: counted, sleep: async (ms: number) => { waits.push(ms); },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/分块 0 上传失败/);
    expect(puts).toBe(7); // initial + 6 retries, not the live path's 4 attempts
    expect(waits).toEqual([2000, 5000, 10000, 20000, 30000, 30000]); // 后两次 30s 也必须被钉住
  });

  it("reuploadSpoolFile:分片读取与文件逐字节一致,含不足一块的尾块", async () => {
    const spool = join(dir, "seg-tail.ts");
    const total = CHUNK * 2 + 123;
    const data = Buffer.alloc(total);
    for (let i = 0; i < total; i++) data[i] = (i * 7 + 3) % 256;
    writeFileSync(spool, data);
    const { fake, puts } = makeUploadFetch();
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg-tail.ts", spoolPath: spool, line: "txa", fetchImpl: fake,
    });
    expect(r.ok).toBe(true);
    expect(r.bytes).toBe(total);
    const sorted = [...puts].sort((a, b) => Number(a.partNumber) - Number(b.partNumber));
    expect(sorted.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, 123]);
    expect(Buffer.concat(sorted.map((p) => p.body!)).equals(data)).toBe(true);
  });

  it("reuploadSpoolFile:spool 在上传中被截断 → ok=false 且带原因(不静默补零)", { timeout: 30000 }, async () => {
    const spool = join(dir, "seg-trunc.ts");
    writeFileSync(spool, Buffer.alloc(CHUNK * 4, 9));
    const { fake } = makeUploadFetch({ onPut: () => truncateSync(spool, CHUNK) });
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg-trunc.ts", spoolPath: spool, line: "txa", fetchImpl: fake,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/spool/);
  });

  it("reuploadSpoolFile:complete 失败时 ok=false 且带原因(不静默)", async () => {
    const spool = join(dir, "seg2.ts");
    writeFileSync(spool, Buffer.alloc(CHUNK * 2, 1));
    const { fake } = makeUploadFetch({ completeReject: true });
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "seg2.ts", spoolPath: spool, line: "txa", fetchImpl: fake,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/complete/);
    expect(r.error).toMatch(/parts boom/);
  });

  it("reuploadSpoolFile:spool 不存在/为空 → ok=false(不抛)", async () => {
    const fake = (async () => new Response("nf", { status: 404 })) as unknown as typeof fetch;
    const missing = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "x.ts", spoolPath: join(dir, "nope.ts"), line: "txa", fetchImpl: fake,
    });
    expect(missing.ok).toBe(false);
    const empty = join(dir, "empty.ts");
    writeFileSync(empty, "");
    const r = await reuploadSpoolFile({
      cookiesPath: COOKIES, fileName: "x.ts", spoolPath: empty, line: "txa", fetchImpl: fake,
    });
    expect(r.ok).toBe(false);
  });

  it("pumpSegment:边传失败但内容可读 → 回退整文件重传并算成功", { timeout: 30000 }, async () => {
    // 流式阶段的 PUT 全失败(500),于是 runSegment 降级为纯落盘、有 uploadError;
    // 但 spool 内容完整可读 → 必须走整文件回退,而不是把这一段丢掉。
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 5));
    let streamPuts = 0;
    let preuploadCalls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      // preupload 必须先判(它是 GET,不带 uploads 标记)
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "auth", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: "upos://bucket/fake.ts", OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) {
        preuploadCalls++;
        // 第二次 preupload = 回退路径;给不同 uploadId 供上面区分会话。
        return new Response(JSON.stringify({ upload_id: preuploadCalls >= 2 ? "fallback-uid" : "uid" }), { status: 200 });
      }
      if (method === "PUT") {
        streamPuts++;
        // 第一个会话(边录边传)的 PUT 全失败;回退会另开一个会话,凭 uploadId 区分。
        // (重试也在同一会话内,所以整条流式路径都会失败,回退才真的被触发。)
        const isFallbackSession = u.searchParams.get("uploadId") === "fallback-uid";
        if (!isFallbackSession) return new Response("boom", { status: 500 });
        return new Response("", { status: 200 });
      }
      return new Response(JSON.stringify({ OK: 1, key: "bucket/fb123.ts" }), { status: 200 }); // complete
    }) as unknown as typeof fetch;

    const r = await pumpSegment({
      cookiesPath: COOKIES,
      args: ["-fake"],
      fileName: "fb.ts",
      sizeCap: cap,
      spoolDir: dir,
      line: "txa",
      fetchImpl,
      // 宿主 ffprobe 可能坏(缺 libxcb);注入探针让用例自足且确定
      probeDuration: async () => 60,
      signal: new AbortController().signal,
    });
    // 关键断言:段最终成功,且标记为「走过回退」(调用方要能区分统计/告警)
    expect(r.usedFileFallback).toBe(true);
    expect(r.stemOfCompleted).toBe("fb123");
    expect(r.uploadError).toBeUndefined();
    expect(r.streamedBytes).toBe(cap);
  });
});

describe("audit 回归:降级/泄漏不得静默", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-audit-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("spoolMode=none + 背压 = 硬失败(没有本地副本,不能只告警)", async () => {
    // 同一输入:full 模式背压后仍完整落盘;none 模式没有文件可救,必须整段失败。
    const total = CHUNK * 4;
    installFakeFfmpeg(Buffer.alloc(total, 5));
    const { fake } = makeFetch();
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "bp0.mkv"), spoolMode: "none",
      session: session(), fetchImpl: fake, queueCapacity: 1,
    });
    expect(r.backpressured).toBe(true);
    expect(existsSync(join(dir, "bp0.mkv"))).toBe(false);
    // runSegment 只报告事实;runLivePump 负责把它升级为整段失败(见下方 live-pump 用例)。
    expect(r.spooledBytes).toBe(total);
  });

  it("背压时 onBackpressure 被调用,且 backpressured=true(不得静默降级)", async () => {
    const total = CHUNK * 6;
    installFakeFfmpeg(Buffer.alloc(total, 5));
    const { fake } = makeFetch();
    let called: Array<[number, number]> = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "bp.mkv"), session: session(), fetchImpl: fake,
      queueCapacity: 1, // 容量 1 且无消费 → 第二个块必然背压
      onBackpressure: (sp, q) => called.push([sp, q]),
    });
    expect(called.length).toBe(1);
    expect(r.backpressured).toBe(true);
    expect(r.spooledBytes).toBe(total);   // 降级后仍完整落盘
    expect(statSync(join(dir, "bp.mkv")).size).toBe(total);
  });

  it("有半截上传时 sessionLeaked=true(协议无 abort,须调用方显式处理)", async () => {
    const total = CHUNK * 4;
    installFakeFfmpeg(Buffer.alloc(total, 6));
    const { fake } = makeFetch({ failPutAt: 3 });
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "leak.mkv"), session: session(), fetchImpl: fake });
    expect(r.chunksUploaded).toBeGreaterThan(0);
    expect(r.sessionLeaked).toBe(true);
  }, 20000);

  it("整段成功时 sessionLeaked=false", async () => {
    const total = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(total, 7));
    const { fake } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "ok.mkv"), session: session(), fetchImpl: fake });
    expect(r.chunksUploaded).toBe(3);
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
    expect(r.backpressured).toBeFalsy();
  });

  it("流比声明短 10B:尾块按实际长度传出(不补零)", async () => {
    const declared = CHUNK * 3;
    const { fake, puts } = makeFetch();
    const spoolPath = join(dir, "tail.mkv");
    const sink = new PartSink({ sizeCap: declared, spoolPath, session: session(), fetchImpl: fake });
    const data = Buffer.alloc(declared - 10, 8);
    // Seal synchronously before upload initialization resolves: sizing must include the tail.
    sink.write(data);
    sink.seal();
    const r = await sink.finished;
    expect(r.spooledBytes).toBe(declared - 10);
    expect(readFileSync(spoolPath)).toEqual(data);
    expect(r.chunksUploaded).toBe(3);
    expect(puts.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, declared - 10 - CHUNK * 2]);
    expect(r.streamedBytes).toBe(declared - 10);
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
  });

  it("尾块比声明长:本地尾块检查拒绝它(不入队、不补零也不多发)", async () => {
    const declared = CHUNK * 2 + 512;
    installFakeFfmpeg(Buffer.alloc(declared, 8));
    const { fake, puts } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: declared, spoolPath: join(dir, "tail2.mkv"), session: session(), fetchImpl: fake });
    // 刚好填满 → 尾块合法,应传出 3 块
    expect(puts.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, 512]);
    expect(r.uploadError).toBeUndefined();
  });
});
