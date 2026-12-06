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

describe("降级可见性(#461):当场上报 + 原因保留", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-degrade-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("块 PUT 失败:onDegrade 当场触发,带块号与 HTTP 状态,uploadError 一致", async () => {
    const total = CHUNK * 4;
    installFakeFfmpeg(Buffer.alloc(total, 3));
    const { fake } = makeFetch({ failPutAt: 2 });
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "c.mkv"), session: session(),
      fetchImpl: fake, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([expect.stringMatching(/分块 1 上传失败.*HTTP 500/)]);
    expect(r.degradedReason).toBe(degraded[0]);
    expect(r.uploadError).toMatch(/HTTP 500/);
  }, 20000);

  it("背压:onDegrade 当场触发(不等段结束),原因与 backpressured 一致", async () => {
    const total = CHUNK * 6;
    installFakeFfmpeg(Buffer.alloc(total, 5));
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "bp.mkv"), session: session(),
      fetchImpl: fake, queueCapacity: 1, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([expect.stringMatching(/上传跟不上录制,队列已满/)]);
    expect(r.degradedReason).toBe(degraded[0]);
    expect(r.backpressured).toBe(true);
  });

  it("会话迟到且等待缓冲满:当场降级记录,整文件回退语义不变", async () => {
    const { fake } = makeFetch();
    const degraded: string[] = [];
    let resolveSession!: (s: PreuploadResult) => void;
    const late = new Promise<PreuploadResult>((resolve) => { resolveSession = resolve; });
    const requestedAt = Date.now() - 5;
    const sink = new PartSink({
      sizeCap: CHUNK_UNIT * 2, spoolPath: join(dir, "late.mkv"), session: late, fetchImpl: fake,
      queueCapacity: 1, onDegrade: (reason) => degraded.push(reason), sessionRequestedMs: requestedAt,
    });
    sink.write(Buffer.alloc(CHUNK_UNIT + 1, 1)); // 等待缓冲(1×10MiB)装不下 → 当场降级
    expect(degraded).toEqual([expect.stringMatching(/上传会话未及时就绪.*缓冲已满/)]);
    resolveSession(session());
    sink.seal();
    const res = await sink.finished;
    expect(res.uploadError).toContain("上传会话未及时就绪");
    expect(res.degradedReason).toBe(degraded[0]);
    expect(res.backpressured).toBe(false); // 整文件回退路径,不是队列背压
    // issue #808:每个分 P 都要能给出「会话就绪/迟到」的耗时观测。
    expect(res.sessionRequestedMs).toBe(requestedAt);
    expect(res.sessionLateMs).toBeGreaterThanOrEqual(requestedAt);
    // 旧断言假设「ready 一定晚于 late」；ready 现在表示 promise 兑现，可能早于首次 attach/迟到。
    expect(res.sessionReadyMs).toBeGreaterThanOrEqual(requestedAt);
  });

  it("会话先就绪、首块后到：ready 不被 attach 覆盖", async () => {
    const { fake } = makeFetch();
    let resolveSession!: (s: PreuploadResult) => void;
    const pending = new Promise<PreuploadResult>((resolve) => { resolveSession = resolve; });
    const requestedAt = Date.now();
    const sink = new PartSink({
      sizeCap: CHUNK_UNIT, spoolPath: join(dir, "ready-first.mkv"), session: pending, fetchImpl: fake,
      sessionRequestedMs: requestedAt,
    });
    resolveSession(session());
    await new Promise((r) => setTimeout(r, 10));
    sink.write(Buffer.alloc(CHUNK_UNIT, 1)); // 会话早已兑现，块后才 attach
    sink.seal();
    const res = await sink.finished;
    expect(res.sessionReadyMs).toBeGreaterThanOrEqual(requestedAt);
    expect(res.sessionAttachedMs).toBeGreaterThanOrEqual(res.sessionReadyMs!);
  });

  it("停止 abort 不算降级:onDegrade 不触发(停止路径自有上报),uploadError 照记", async () => {
    const controller = new AbortController();
    controller.abort(); // 预先中止:等价于停止信号打断在传的分 P
    installFakeFfmpeg(Buffer.alloc(CHUNK * 4, 1));
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: CHUNK * 4, spoolPath: join(dir, "abort.mkv"), session: session(),
      fetchImpl: fake, signal: controller.signal, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([]);
    expect(r.uploadError).toBeTruthy();
  });

  it("停止信号带自定义 reason(非 AbortError):signal 一半也压制,不告警", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped by user")); // throwIfAborted 抛的是它,name 不是 AbortError
    installFakeFfmpeg(Buffer.alloc(CHUNK * 4, 1));
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: CHUNK * 4, spoolPath: join(dir, "abort-reason.mkv"), session: session(),
      fetchImpl: fake, signal: controller.signal, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([]);
    expect(r.uploadError).toContain("stopped by user");
  });

  it("PUT 抛 AbortError 但信号未中止:name 一半压制,不告警", async () => {
    const total = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(total, 6));
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : (input as Request).url);
      if ((init?.method ?? "GET").toUpperCase() === "POST" && u.searchParams.has("uploads")) {
        return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
      }
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        const e = new Error("The operation was aborted");
        e.name = "AbortError";
        throw e;
      }
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "abort-put.mkv"), session: session(),
      fetchImpl: fake, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([]);
    expect(r.uploadError).toContain("The operation was aborted");
  });

  it("discard() 主动丢弃尾巴:不触发降级告警", async () => {
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const sink = new PartSink({
      sizeCap: CHUNK * 2, spoolPath: join(dir, "discard.mkv"), session: session(), fetchImpl: fake,
      onDegrade: (reason) => degraded.push(reason),
    });
    sink.write(Buffer.alloc(376, 1));
    sink.discard();
    const res = await sink.finished;
    expect(degraded).toEqual([]);
    expect(res.uploadError).toBe("discarded");
  });

  it("fail()(非上传原因,如 stdout 读错):不触发降级告警", async () => {
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const sink = new PartSink({
      sizeCap: CHUNK * 2, spoolPath: join(dir, "readerr.mkv"), session: session(), fetchImpl: fake,
      onDegrade: (reason) => degraded.push(reason),
    });
    sink.write(Buffer.alloc(376, 1));
    sink.fail("stdout read error: stream destroyed");
    sink.seal();
    const res = await sink.finished;
    expect(degraded).toEqual([]);
    expect(res.uploadError).toContain("stdout read error");
  });

  it("preupload 失败:当场降级记录,原因随 uploadError", async () => {
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const sink = new PartSink({
      sizeCap: CHUNK * 2, spoolPath: join(dir, "preup-fail.mkv"),
      session: Promise.reject(new Error("preupload exploded")),
      fetchImpl: fake, onDegrade: (reason) => degraded.push(reason),
    });
    sink.seal();
    const res = await sink.finished;
    expect(degraded).toEqual([expect.stringMatching(/preupload 失败.*preupload exploded/)]);
    expect(res.uploadError).toContain("preupload 失败");
  });

  it("complete 失败不是流式降级:不触发 onDegrade,失败随 uploadError 显式落地", async () => {
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 7));
    const { fake } = makeUploadFetch({ completeReject: true });
    const degraded: string[] = [];
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "cf.ts", sizeCap: cap, spoolDir: dir, line: "txa",
      fetchImpl: fake, probeDuration: async () => 60, signal: new AbortController().signal,
      onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([]);
    expect(r.uploadError).toMatch(/complete 失败/);
  }, 30000);

  it("零落盘背压:原因带该分 P 丢失", async () => {
    const total = CHUNK * 6;
    installFakeFfmpeg(Buffer.alloc(total, 5));
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "none-bp.mkv"), spoolMode: "none",
      session: session(), fetchImpl: fake, queueCapacity: 1, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([expect.stringMatching(/上传跟不上录制,队列已满.*该分 P 丢失/)]);
    expect(r.degradedReason).toBe(degraded[0]);
    expect(r.backpressured).toBe(true);
  });

  it("零落盘块失败:原因带该分 P 丢失", async () => {
    const total = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(total, 2));
    const { fake } = makeFetch({ failPutAt: 1 });
    const degraded: string[] = [];
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "none-fail.mkv"), spoolMode: "none",
      session: session(), fetchImpl: fake, onDegrade: (reason) => degraded.push(reason),
    });
    expect(degraded).toEqual([expect.stringMatching(/分块 0 上传失败.*该分 P 丢失/)]);
    expect(r.degradedReason).toBe(degraded[0]);
  }, 20000);

  it("零落盘会话迟到到缓冲满:原因是会话迟到+该分 P 丢失,不误报队列已满", async () => {
    const { fake } = makeFetch();
    const degraded: string[] = [];
    let resolveSession!: (s: PreuploadResult) => void;
    const late = new Promise<PreuploadResult>((resolve) => { resolveSession = resolve; });
    const sink = new PartSink({
      sizeCap: CHUNK_UNIT * 2, spoolPath: join(dir, "late-none.mkv"), session: late, fetchImpl: fake,
      spoolMode: "none", queueCapacity: 1, onDegrade: (reason) => degraded.push(reason),
    });
    sink.write(Buffer.alloc(CHUNK_UNIT + 1, 1));
    expect(degraded).toEqual([expect.stringMatching(/会话未及时就绪.*该分 P 丢失/)]);
    expect(degraded[0]).not.toMatch(/队列已满/);
    resolveSession(session());
    sink.seal();
    const res = await sink.finished;
    expect(res.degradedReason).toBe(degraded[0]);
    // 零落盘等待缓冲满走 waitAbandoned,backpressured 仍为 true(泵级会升级为该分 P 硬失败)。
    expect(res.backpressured).toBe(true);
  });

  it("空分 P(seal 无写入):不触发降级告警(case) (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["full", "none"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (spoolMode) => {
    // ffmpeg 退出/停滞空段会以空封口:上传器照旧报「流比声明短」(main 既有行为,静默),
    // 但不得把它当成降级告警(重连循环里会每次尝试都告警)。
    const { fake } = makeFetch();
    const degraded: string[] = [];
    const sink = new PartSink({
      sizeCap: CHUNK * 4, spoolPath: join(dir, `empty-${spoolMode}.mkv`), session: session(), fetchImpl: fake,
      spoolMode, onDegrade: (reason) => degraded.push(reason),
    });
    sink.seal();
    const res = await sink.finished;
    expect(degraded).toEqual([]);
    expect(res.uploadError).toMatch(/没有数据/);
    expect(res.spooledBytes).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});
