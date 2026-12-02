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

describe("窗口结束排空(SIGUSR2):不腰斩当前段", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-drain-")); });
  afterEach(() => {
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * 每段必须 > MIN_PART_BYTES(1MiB),否则 pump 判「已收播」提前 break,第二段根本不存在。
   * 大 buffer 的假 ffmpeg 又要靠 delayMs 压住写入速率,不然同步 resolve 的假 fetch 追不上
   * → 稳定判背压 → spoolMode:none 下硬失败(与排空无关的夹具局限,曾在此反复绕路)。
   */
  const MiB = 1024 * 1024;
  const PART = 12 * MiB;                 // 每段 12 MiB,稳稳越过 1 MiB 门槛
  const seg = (): void => {
    installFakeFfmpeg(Buffer.alloc(PART, 0x5a), { chunkEvery: 64 * 1024, delayMs: 1, delayBeforeCloseMs: 5 });
  };

  /** 完整可跑的假 UPOS(建稿/追加都通);参数沿用既有成功组合。 */
  function upos(chunkSize: number, opts: { seasonCalls?: string[]; failSeasonState?: () => void } = {}): typeof fetch {
    let created = false;
    let preuploads = 0;
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
    return withSubmittedArchive(((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const m = (init?.method ?? "GET").toUpperCase();
      if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: chunkSize, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${++preuploads}.ts` }));
      if (m === "POST" && u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      if (m === "PUT") return Promise.resolve(new Response("", { status: 200 }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
      if (u.pathname === "/x/vu/web/add/v3") {
        created = true;
        return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      }
      if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      if (u.pathname === "/x2/creative/web/season/section/episodes/add") {
        opts.seasonCalls?.push(u.pathname);
        opts.failSeasonState?.();
        return Promise.resolve(json({ code: 0, data: null }));
      }
      if (u.pathname === "/x2/creative/web/season/section") return Promise.resolve(json({ code: 0, data: { episodes: [] } }));
      // issue #460: the configured 123 is a legacy section id inside season 500.
      if (u.pathname === "/x2/creative/web/seasons") return Promise.resolve(json({ code: 0, data: { seasons: [{ season: { id: 500 }, sections: { sections: [{ id: 123 }] } }], total: 1 } }));
      // lookupArchive 读 `data.archive`(扁平形状会被当成空,append 因此失败)。
      if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: [{ cid: 9, filename: "existing" }] } }));
      return Promise.resolve(json({ code: 0, data: {} }));
    }) as unknown as typeof fetch);
  }

  /** 字节兜底先到期(maxMs 给得足够长),与排空无关地每段 12 MiB。 */
  const base = (o: { drainSignal?: AbortSignal; signal?: AbortSignal; maxSegments?: number } = {}) => ({
    room: "dr", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
    sizeCap: PART, maxMs: 10_000, maxSegments: o.maxSegments ?? 0, // 0 = 不限
    queueCapacity: 256,                  // 别让同步假 fetch 被判背压
    quality: "origin", submit: true, spoolMode: "none" as const,
    fetch: async () => ({ living: true, url: "http://x/y.ts" }),
    sleep: async () => {},
    ...(o.drainSignal ? { drainSignal: o.drainSignal } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  const run = (o: { drainSignal?: AbortSignal; signal?: AbortSignal; maxSegments?: number; log?: (m: string) => void } = {}): Promise<ReturnType<typeof runLivePump> extends Promise<infer R> ? R : never> =>
    runLivePump({ ...base(o), cookiesPath: join(dir, "cookies.json"), fetchImpl: upos(64 * 1024), ...(o.log ? { log: o.log } : {}) });

  it("源流无写入达到阈值 → 自动封口并继续追到同一稿件", async () => {
    const logs: string[] = [];
    const partBytes = 1_100_000;
    const ffmpeg = installFakeFfmpeg(Buffer.alloc(partBytes, 0x5a), {
      holdOpen: (spawnIndex) => spawnIndex === 0,
      chunkEvery: 64 * 1024,
    });
    const r = await runLivePump({
      ...base({ maxSegments: 2 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl: upos(64 * 1024),
      sizeCap: 2 * 1024 * 1024,
      maxMs: 10_000,
      stallTimeoutMs: 20,
      recoverWindowMs: 500,
      queueCapacity: 64,
      log: (m) => logs.push(m),
    });
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.segments).toHaveLength(2);
    expect(r.bvid).toBe("BILIfake1");
    expect(ffmpeg.kills.length).toBeGreaterThan(0);
    expect(logs).toContain("[状态] 录制停滞");
    expect(logs.some((m) => m.includes("自动封口并尝试追到当前稿件"))).toBe(true);
  }, 20_000);

  it("连续零字节停滞不会无限重置恢复窗口", async () => {
    installFakeFfmpeg(Buffer.alloc(0), { holdOpen: true });
    const r = await runLivePump({
      ...base({ maxSegments: 0 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl: upos(64 * 1024),
      sizeCap: CHUNK,
      maxMs: 10_000,
      stallTimeoutMs: 20,
      recoverWindowMs: 1000,
      idlePollMs: 20,
      log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("恢复窗口");
    expect(r.segments).toHaveLength(0);
  }, 10_000);

  it("非停滞的零字节上传错误直接失败，不进入恢复循环", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    installFakeFfmpeg(Buffer.alloc(0));
    const { fake } = makeUploadFetch({ failAllPuts: true });
    const r = await runLivePump({
      ...base({ maxSegments: 100 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl: fake,
      sizeCap: CHUNK,
      maxMs: 10_000,
      log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(r.error).not.toContain("恢复窗口");
    expect(r.segments[0]?.uploadError).toBeTruthy();
  }, 10_000);

  it("上传 complete 失败后在同一运行内自动重试并追稿", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    let preuploads = 0;
    let completes = 0;
    const logs: string[] = [];
    const fake = withSubmittedArchive((async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
      if (u.pathname.endsWith("/preupload")) {
        preuploads++;
        return json({
          OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1",
          endpoint: "//upos.test", upos_uri: `upos://b/p${preuploads}.ts`,
        });
      }
      if (method === "POST" && u.searchParams.has("uploads")) return json({ upload_id: `uid-${preuploads}` });
      if (method === "PUT") return new Response("", { status: 200 });
      if (method === "POST" && u.hostname.includes("upos.test")) {
        completes++;
        return completes <= 2 ? json({ OK: 0 }) : json({ OK: 1, key: "bucket/recovered.ts" });
      }
      if (u.pathname === "/x/vu/web/add/v3") return json({ code: 0, data: { aid: 7, bvid: "BILIretry" } });
      return new Response(JSON.stringify({ code: 1, message: "unexpected" }), { status: 500 });
    }) as unknown as typeof fetch);
    installFakeFfmpeg(Buffer.alloc(1100, 0x5a), { holdOpen: true });
    const r = await runLivePump({
      ...base({ maxSegments: 1 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl: fake,
      sizeCap: 4096,
      maxMs: 10_000,
      spoolMode: "full",
      stallTimeoutMs: 20,
      recoverWindowMs: 1000,
      probeDuration: async () => 60,
      scanDtsGap: async () => null,
      queueCapacity: 64,
      log: (m) => logs.push(m),
    });
    expect(r.ok, `${r.error ?? ""}\n${logs.join("\n")}`).toBe(true);
    expect(r.bvid).toBe("BILIretry");
    expect(completes).toBe(3);
    expect(r.segments[0]?.stem).toBe("recovered");
    expect(readLivePumpState(livePumpStatePath(dir, "dr"))?.parts[0]?.stem).toBe("recovered");
  }, 10_000);

  it("drainSignal 一直未置位 → 一路录到上限(对照组)", async () => {
    seg();
    const r = await run({ maxSegments: 2 });
    expect(r.segments).toHaveLength(2); // 没有排空 → 录满上限
    expect(r.ok, r.error ?? "").toBe(true);
  }, 30_000);

  it("seasonSectionId: season 状态落盘失败不影响后续分 P", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const directoryMode = statSync(dir).mode & 0o777;
    const spools = [0, 1, 2].map((index) => join(dir, `p${index}.ts`));
    for (const spool of spools) writeFileSync(spool, "x");
    const statePath = livePumpStatePath(dir, "dr");
    let releaseSeason!: () => void;
    const seasonResponse = new Promise<void>((resolve) => { releaseSeason = resolve; });
    let stateAtSeasonRequest: ReturnType<typeof readLivePumpState> | undefined;
    const fakeFetch = upos(64 * 1024, { seasonCalls: calls });
    const delayedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/x2/creative/web/season/section/episodes/add") {
        stateAtSeasonRequest = readLivePumpState(statePath);
        await seasonResponse;
      }
      return fakeFetch(input, init);
    };
    const session = new LivePumpSession({
      cookiesPath: join(dir, "cookies.json"),
      room: "dr", spoolDir: dir,
      title: "t", tid: 21, tag: "x", private: true,
      seasonSectionId: 123,
      cleanupConfirmedSpool: false,
      fetchImpl: delayedFetch,
      log: (message) => logs.push(message),
    });
    let firstFinished = false;
    let secondFinished = false;
    const first = session.submitPart({ index: 0, spoolPath: spools[0]!, stem: "p0", title: "p0", bytes: 1, durationSec: 10 })
      .then((result) => { firstFinished = true; return result; });
    let second: typeof first | undefined;
    try {
      await vi.waitFor(() => {
        expect(stateAtSeasonRequest).toMatchObject({ aid: 7, bvid: "BILIfake1", seasonState: "pending" });
        expect(stateAtSeasonRequest?.parts).toMatchObject([{ stem: "p0", confirmed: true }]);
        expect(firstFinished).toBe(true);
      }, { timeout: 2_000 });
      expect((await first).ok).toBe(true);
      // Slow season metadata must not block a later part's authoritative confirmation.
      second = session.submitPart({ index: 1, spoolPath: spools[1]!, stem: "p1", title: "p1", bytes: 1, durationSec: 10 })
        .then((result) => { secondFinished = true; return result; });
      await vi.waitFor(() => expect(secondFinished).toBe(true), { timeout: 2_000 });
      expect((await second).ok).toBe(true);
      // Fail the real metadata write, not a test hook before the persistence guard.
      chmodSync(dir, 0o555);
    } finally {
      releaseSeason();
      try {
        await Promise.allSettled([first, ...(second ? [second] : [])]);
        await session.drainSeason();
      } finally {
        chmodSync(dir, directoryMode);
      }
    }
    expect(calls).toHaveLength(1);
    expect(logs.some((message) => message.includes("EACCES"))).toBe(true);
    expect(readLivePumpState(statePath)?.seasonState).toBe("pending");
    expect(session.snapshot().seasonState).toBe("done");
    // The delayed callback must merge metadata into the latest state, not erase P2.
    for (const state of [session.snapshot(), readLivePumpState(statePath)]) {
      expect(state?.parts.map((part) => [part.stem, part.confirmed])).toEqual([["p0", true], ["p1", true]]);
    }
    // Metadata-only persistence failure must not latch the session's untrusted-state guard.
    const third = await session.submitPart({ index: 2, spoolPath: spools[2]!, stem: "p2", title: "p2", bytes: 1, durationSec: 10 });
    expect(third.ok, third.error ?? "").toBe(true);
    expect(readLivePumpState(statePath)?.parts.map((part) => [part.stem, part.confirmed]))
      .toEqual([["p0", true], ["p1", true], ["p2", true]]);
  }, 30_000);

  it("seasonSectionId: 首次建稿加入合集;重启只在 pending 时补一次", async () => {
    const calls: string[] = [];
    const fetchImpl = upos(64 * 1024, { seasonCalls: calls });
    seg();
    const first = await runLivePump({
      ...base({ maxSegments: 1 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl,
      seasonSectionId: 123,
    });
    expect(first.ok, first.error ?? "").toBe(true);
    expect(calls).toHaveLength(1);

    // Simulate a crash after the BV was persisted but before the season call completed.
    const statePath = livePumpStatePath(dir, "dr");
    const st = JSON.parse(readFileSync(statePath, "utf-8"));
    st.seasonState = "pending";
    writeLivePumpState(statePath, st);

    seg();
    const resumed = await runLivePump({
      ...base({ maxSegments: 1 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl,
      seasonSectionId: 123,
    });
    expect(resumed.ok, resumed.error ?? "").toBe(true);
    expect(calls).toHaveLength(2);

    // Once done, another restart must not associate again.
    seg();
    const again = await runLivePump({
      ...base({ maxSegments: 1 }),
      cookiesPath: join(dir, "cookies.json"),
      fetchImpl,
      seasonSectionId: 123,
    });
    expect(again.ok, again.error ?? "").toBe(true);
    expect(calls).toHaveLength(2);
  }, 30_000);

  it("drainSignal 在首段后置位 → 只录完当前段就停(不腰斩)", async () => {
    seg();
    const drain = new AbortController();
    // daemon 在录制中途发 SIGUSR2:第一段结束之后才置位。
    setTimeout(() => drain.abort(), 30);
    const r = await run({ drainSignal: drain.signal, maxSegments: 2 });
    expect(r.segments).toHaveLength(1); // 上限 2,却只录 1 段
    expect(r.segments.some((x) => x.stem)).toBe(true); // 在录段完整入稿,没被腰斩
    expect(r.ok, r.error ?? "").toBe(true);
  }, 30_000);

  it("排空发生在首段之前 → 空手收尾(等价「整窗口没开播」)", async () => {
    seg();
    const logs: string[] = [];
    const drain = new AbortController();
    drain.abort(); // 信号比 pump 起来更早
    const r = await run({ drainSignal: drain.signal, maxSegments: 2, log: (m) => logs.push(m) });
    expect(r.segments).toHaveLength(0);
    expect(r.ok, r.error ?? "").toBe(true); // 收尾不是失败
    // 排空必须留痕:排空后还要等当前分 P 传完(或 preupload 退避)可能几分钟,
    // 「没有新分 P 出现」与「卡死」在日志之外完全无法区分。
    expect(logs.some((m) => m.includes("已排空"))).toBe(true);
  });

  it("排空不是硬停:drainSignal 只停「开下一场」,signal 照旧腰斩在录段", async () => {
    // 两个信号职责必须分开。drain 与 abort 同时置位:若 drainSignal 被顺手写进 pumpSegment,
    // in-flight 段会完整跑完并被算成分 P —— 那正是「停止任务却还在上传」的形态。
    seg();
    const ac = new AbortController();
    const drain = new AbortController();
    ac.abort();
    drain.abort();
    const r = await run({ signal: ac.signal, drainSignal: drain.signal, maxSegments: 2 });
    // 在录段被 signal 腰斩 → 该段不入稿(没有任何分 P 被「排空补全」)。
    expect(r.segments.every((x) => !x.stem)).toBe(true);
    expect(r.segments).toHaveLength(0);
  }, 30_000);
});

describe("真子进程:不注册 SIGUSR2 handler 会当场死亡(P1 回归)", () => {
  /**
   * P1 的事故形状:0 落盘路径只注册 SIGINT/SIGTERM。daemon 窗口结束发 SIGUSR2 →
   * Node 默认动作杀掉进程(实测 exit 159)→ 在录的那一段被腰斩;且
   * `ChildRecorderProcess.stopGraceful` 在发信号**前**就置 `expected=true`,
   * 于是 task 日志打印「直播自然收播,排空完成,已停止」——一句与事实相反的话。
   *
   * 为什么必须真子进程:vitest 自带 signal handler 且持有句柄,Node 的默认动作在
   * 里面永远不触发,只有以子进程跑(等于 `record --stream-upload` 在 TaskManager
   * 下的形态)才复现。
   */
  async function runChild(mutate: (src: string) => string): Promise<{ code: number; stdout: string }> {
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "lp-drain-child-"));
    const entry = join(dir, "child.ts");
    const src = readFileSync(join(repo, "packages/zero-upload/src/live-pump-drain-child.ts"), "utf-8");
    writeFileSync(entry, mutate(src), "utf-8");
    const out = join(dir, "child.mjs");
    await build({
      entryPoints: [entry],
      bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent",
      banner: { js: "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" },
      external: ["node:*"],
    });
    let signalled = false;
    const res = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
      const child = execFile(process.execPath, [out], { timeout: 3000 }, (e, so) => {
        resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, stdout: so });
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
        if (!signalled && stderr.includes("READY\n")) {
          signalled = true;
          child.kill("SIGUSR2");
        }
      });
      child.on("error", reject);
    });
    rmSync(dir, { recursive: true, force: true });
    expect(signalled, "child never reported signal readiness").toBe(true);
    return res;
  }

  it("注册了 handler → 排空被识别,进程干净退出", async () => {
    const { code, stdout } = await runChild((src) => src);
    expect(stdout, stdout).toContain('"stoppedBy":"drain"');
    expect(code).toBe(0);
  }, 30_000);

  it("删掉 handler → Node 默认动作杀掉进程,什么结果都不剩(变异验证)", async () => {
    // 这条同时是「守护不是空转」的证明:把上面那行 `process.on("SIGUSR2", ...)`
    // 去掉,循环立刻被默认动作终止,stdout 为空、退出码非 0。
    const { code, stdout } = await runChild((src) =>
      src.replace('process.on("SIGUSR2", () => drain.abort()); // MUTATION TARGET: delete this line to see the bug', "// removed"));
    expect(stdout.trim()).toBe("");
    expect(code).not.toBe(0);
  }, 30_000);
});

describe("runLivePump 的 fetchImpl 必须贯通到稿件提交", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-fetchimpl-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("假传输下建稿/追加都走假 fetch,绝不回落真实网络", async () => {
    // 真 bug:runLivePump 只把 fetchImpl 给了分段上传,没给 LivePumpSession ——
    // 假 UPOS 跑通后建稿仍打真实 B 站,拿到 -400。
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const seen: string[] = [];
    const fake = withSubmittedArchive(((input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      seen.push(u.pathname);
      const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
      if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
      if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: "b/p.ts" }));
      if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: [] } }));
      if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
      return Promise.resolve(json({ code: 0, data: {} }));
    }) as unknown as typeof fetch);

    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const r = await runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "fi", spoolDir: dir, title: "fi",
      tid: 21, tag: "x", private: true, sizeCap: CHUNK, maxMs: 300, maxSegments: 1,
      quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
      fetch: async () => ({ living: true, url: "http://x/y.ts" }),
      sleep: async () => {},
    });
    expect(r.ok, r.error ?? "").toBe(true);
    expect(seen).toContain("/x/vu/web/add/v3");
    expect(seen).toContain("/x/vupre/web/archive/view");
    expect(r.bvid).toBe("BILIfake1");
  }, 20_000);
});

describe("T-220 queue-managed recovery", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-queue-managed-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("holds legacy queue markers without assuming ownership or whole-file resubmission", async () => {
    const spool = join(dir, "a_000.live.ts");
    writeFileSync(spool, "aaa");
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const statePath = livePumpStatePath(dir, "qm");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "qm", createdAt: 1, title: "t", tid: 21, tag: "x", private: true, updatedAt: Date.now(),
      queueManaged: true,
      parts: [{ index: 0, spoolPath: spool, filename: "a_000.live.ts", stem: "s", title: "P1", bytes: 3, durationSec: 1, confirmed: false }],
    });
    const fetches: string[] = [];
    const r = await runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "qm", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "none", quality: "origin",
      fetch: async (u) => { fetches.push(String(u)); return { living: true, url: "http://x/y.ts" }; },
      sleep: async () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBeUndefined();
    expect(r.error).toContain("manual review");
    expect(r.segments).toEqual([]);
    expect(fetches.length).toBe(0);
    expect(readLivePumpState(statePath)?.parts[0]?.confirmed).toBe(false);
  });
});

describe("titleForLive / partTitle reach the archive identity and part submissions", () => {
  it("setTitleIfFresh only changes a session before any archive identity exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-fresh-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      const fresh = new LivePumpSession({
        cookiesPath: join(dir, "cookies.json"), room: "fresh", spoolDir: dir,
        title: "initial", tid: 21, tag: "x", private: true,
      });
      expect(fresh.hasArchiveIdentity).toBe(false);
      expect(fresh.setTitleIfFresh("live title")).toBe(true);
      expect(fresh.archiveTitle).toBe("live title");
      writeLivePumpState(livePumpStatePath(dir, "fresh"), {
        ...fresh.snapshot(),
        bvid: "BILIfake1",
      });
      const resumed = new LivePumpSession({
        cookiesPath: join(dir, "cookies.json"), room: "fresh", spoolDir: dir,
        title: "new title", tid: 21, tag: "x", private: true,
      });
      expect(resumed.hasArchiveIdentity).toBe(true);
      expect(resumed.setTitleIfFresh("another title")).toBe(false);
      expect(resumed.archiveTitle).toBe("live title");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("platform without a live title still re-renders the title from the first acquisition", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-notitle-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: "b/p.ts" }));
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);

      installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "fi", spoolDir: dir,
        title: "initial", titleForLive: () => "re-rendered without live title",
        tid: 21, tag: "x", private: true,
        sizeCap: CHUNK, maxMs: 300, maxSegments: 1, quality: "origin", submit: true,
        spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: true, url: "http://x/y.ts" }), // no title/owner
        sleep: async () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      // Title was re-rendered even though the platform exposed no live title.
      expect(r.title).toBe("re-rendered without live title");
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("re-renders a fresh archive title with the live title and uses the part template", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-title-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let createBody: Record<string, unknown> | undefined;
      let preuploads = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${++preuploads}.ts` }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3") {
          createBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
        }
        if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
        if (u.pathname === "/x/vupre/web/archive/view") {
          return Promise.resolve(json({
            code: 0,
            data: {
              archive: { aid: 7, bvid: "BILIfake1", title: String(createBody?.title ?? "t"), tid: 21, tag: "x" },
              videos: [{ cid: 1, filename: "b/p.ts", title: "P1" }],
            },
          }));
        }
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);

      installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a), { chunkEvery: 1024, delayMs: 1 });
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "fi", spoolDir: dir,
        title: "initial", titleForLive: (liveTitle) => `【${liveTitle}】`,
        tid: 21, tag: "x", private: true,
        sizeCap: CHUNK, maxMs: 300, maxSegments: 2, quality: "origin", submit: true,
        spoolMode: "none", fetchImpl: fake,
        partTitle: (part) => `part-${part}`,
        fetch: async () => ({ living: true, url: "http://x/y.ts", title: "今晚直播" }),
        sleep: async () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(createBody?.title).toBe("【今晚直播】");
      const videos = createBody?.videos as Array<{ title?: string }> | undefined;
      expect(videos?.[0]?.title).toBe("part-1");
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("取消:abort 必须杀掉在录的 ffmpeg(停止任务不留孤儿进程)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-abort-")); });
  afterEach(() => {
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("abort 后 runSegment 以 signal 退出,且 spawn 的进程被 kill", async () => {
    const killed: Array<string | undefined> = [];
    const spawn: SpawnFn = (() => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const events: Record<string, Array<(...a: unknown[]) => void>> = {};
      return {
        stdout, stderr,
        on: (ev: string, cb: (...a: unknown[]) => void) => { (events[ev] ??= []).push(cb); },
        kill: (sig?: string) => {
          killed.push(sig);
          // Mirror a real kill: stdout ends, then the process reports close.
          stdout.end();
          (events.close ?? []).forEach((f) => f(null, sig ?? "SIGKILL"));
        },
      } as unknown as ChildProcessLike;
    }) as SpawnFn;
    setSpawnForTest(spawn);

    const ac = new AbortController();
    ac.abort();
    const r = await runSegment({
      args: ["-fake"], sizeCap: 4096, spoolPath: join(dir, "a.ts"),
      session: session(), fetchImpl: (async () => new Response("", { status: 200 })) as unknown as typeof fetch,
      signal: ac.signal,
    });
    // 关键断言:进程被 SIGKILL(不留孤儿)。sealedBy 取决于 kill 与 stdout EOF 的先后,
    // 两者都是合法收尾,这里只钉「一定被杀」。
    expect(killed).toContain("SIGKILL");
  });
});

describe("多房间并发:各自独立稿件与状态,互不串稿", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-conc-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("两个房间同时录:各建各的稿,state 分离,盘上零视频文件", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const bvByTitle = new Map<string, string>();
    let n = 0;
    let preuploads = 0;
    const fake = withSubmittedArchive(((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const m = (init?.method ?? "GET").toUpperCase();
      const p = u.pathname;
      const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
      if (p === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${++preuploads}.ts` }));
      if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
      if (p === "/x/vu/web/add/v3") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string };
        const bv = `BV1conc${String(++n).padStart(4, "0")}`;
        bvByTitle.set(body.title, bv);
        return Promise.resolve(json({ code: 0, data: { aid: 900 + n, bvid: bv } }));
      }
      if (p === "/x/vu/web/edit") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; aid: number };
        return Promise.resolve(json({ code: 0, data: { aid: body.aid, bvid: bvByTitle.get(body.title) } }));
      }
      if (p === "/x/vupre/web/archive/view") {
        const bv = u.searchParams.get("bvid") ?? "";
        const title = [...bvByTitle.entries()].find(([, v]) => v === bv)?.[0] ?? "";
        return Promise.resolve(json({ code: 0, data: { archive: { aid: 1, bvid: bv, title, tid: 21 }, videos: [] } }));
      }
      if (p === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
      return Promise.resolve(json({ code: 0, data: {} }));
    }) as unknown as typeof fetch);

    const rooms = ["111111", "222222"];
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const runs = await Promise.all(rooms.map((room) => {
      const out = join(dir, `out-${room}`);
      mkdirSync(out);
      return runLivePump({
        cookiesPath: join(dir, "cookies.json"), room, spoolDir: out, title: `room-${room}`,
        tid: 21, tag: "x", private: true, sizeCap: CHUNK, maxMs: 200, maxSegments: 2,
        quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: true, url: "http://x/y.ts" }),
        sleep: async () => {},
      });
    }));

    const bvs = runs.map((r) => r.bvid);
    expect(runs.map((r) => r.ok), runs.map((r) => r.error ?? "").join("|")).toEqual([true, true]);
    expect(new Set(bvs).size).toBe(2);            // 两个不同稿件,没有串稿
    for (const room of rooms) {
      const out = join(dir, `out-${room}`);
      // 零视频文件:spool 名是确定性的,逐个断言不存在(避免列目录:processors 有静态守护)。
      expect(existsSync(join(out, "live-pump-1.ts"))).toBe(false);
      expect(existsSync(join(out, "live-pump-2.ts"))).toBe(false);
      expect(existsSync(join(out, `live-pump-${room}.state.json`))).toBe(true);
    }
  }, 20_000);
});

describe("零落盘丢数据判定", () => {
  it("spoolMode=none + 背压 = 该分 P 丢失(必须硬失败)", () => {
    expect(zeroDiskPartLost("none", true)).toBe(true);
    expect(ZERO_DISK_PART_LOST).toContain("分 P 已丢失");
  });
  it("full 模式背压只是降级(有本地文件可回退),不算丢失", () => {
    expect(zeroDiskPartLost("full", true)).toBe(false);
    expect(zeroDiskPartLost(undefined, true)).toBe(false);
  });
});

describe("issue #574: 背压截断绝不 complete 少传分 P", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-574-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("F1/S5/S6: 第 1 块 PUT 在飞时封口(干净收尾、uploadError 曾为空)也绝不 complete 少传分 P,走整文件回退", async () => {
    // 确定性时序:把第 1 块 PUT 用 gate 卡住,期间写入余下字节并封口。上传器把队列里仅有的
    // 2 块传完后按 maxChunks 干净收尾(不抛「流比声明短」)→ 修复前 uploadError 恒空,
    // finalizeRecordedPart 会把这个只有 2 块的会话 complete 掉,少传的分 P 被确认(spool 随后删)。
    let releasePut1!: () => void;
    const put1Gate = new Promise<void>((r) => { releasePut1 = r; });
    let putCount = 0;
    let preuploadCount = 0;
    let uidCount = 0;
    const completes: Array<{ uploadId: string; parts: number }> = [];
    const putsByUid = new Map<string, number[]>();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const u = new URL(url);
      const m = (init?.method ?? "GET").toUpperCase();
      if (u.pathname.endsWith("/preupload")) {
        preuploadCount++;
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "auth", endpoint: "//upos.test",
          biz_id: "1", upos_uri: `upos://b/s${preuploadCount}.ts`, OK: 1,
        }), { status: 200 });
      }
      if (m === "POST" && u.searchParams.has("uploads")) {
        return new Response(JSON.stringify({ upload_id: `uid-${++uidCount}` }), { status: 200 });
      }
      if (m === "PUT") {
        const uid = u.searchParams.get("uploadId") ?? "?";
        if (++putCount === 1) await put1Gate; // 第 1 块 PUT 在飞
        const ab = init?.body as ArrayBuffer | undefined;
        putsByUid.set(uid, [...(putsByUid.get(uid) ?? []), ab?.byteLength ?? 0]);
        return new Response("", { status: 200 });
      }
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) {
        const body = JSON.parse(String(init!.body)) as { parts: unknown[] };
        completes.push({ uploadId: u.searchParams.get("uploadId") ?? "?", parts: body.parts.length });
        return new Response(JSON.stringify({ OK: 1, key: "b/stem.ts" }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as unknown as typeof fetch;

    // 每次推 6 个 TS 包(1128B),经 TsCutter 后刚好产生 1 个 1024B 满块 + 少量 carry。
    const piece = TS_PACKET_BYTES * 6;
    const data = tsStream({ gops: 40 });
    let pushToStdout: ((b: Buffer) => void) | undefined;
    let endStdout: (() => void) | undefined;
    const spawn: SpawnFn = (() => {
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
        stdout, stderr,
        on(ev, fn) { (events[ev] ??= []).push(fn); },
        kill(sig) { stdout.end(); setTimeout(() => close(null, sig ?? "SIGKILL"), 1); },
      };
      pushToStdout = (b: Buffer) => { stdout.write(b); };
      endStdout = () => { stdout.end(); setTimeout(() => close(0, null), 5); };
      return proc;
    }) as SpawnFn;
    setSpawnForTest(spawn);

    const pump = pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "bp.live.ts", sizeCap: CHUNK * 1000,
      spoolDir: dir, line: "txa", fetchImpl, queueCapacity: 1,
      probeDuration: async () => 60, scanDtsGap: async () => null,
      signal: new AbortController().signal, keepSpool: true,
    });

    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    for (let i = 0; i < 200 && !pushToStdout; i++) await sleep(5);
    expect(pushToStdout, "spawn 必须已发生").toBeTruthy();
    pushToStdout!(data.subarray(0, piece));                 // 第 1 个满块入队
    for (let i = 0; i < 200 && putCount < 1; i++) await sleep(5);
    expect(putCount, "第 1 块 PUT 必须在飞").toBe(1);
    pushToStdout!(data.subarray(piece, piece * 2));         // 队列已空 → 第 2 个满块入队
    pushToStdout!(data.subarray(piece * 2, piece * 3));    // 队列满 → 背压截断(overflow)
    await sleep(20);
    endStdout!();                                          // 在第 1 块 PUT 在飞时封口
    await sleep(30);                                       // 确保 seal 先于第 1 块 PUT 完成
    releasePut1!();
    const r = await pump;

    // 流式会话(第 1 个 uploadId)只收到 2 块、spool 却有 3 块多:它绝不能被 complete。
    const streamUid = "uid-1";
    expect(putsByUid.get(streamUid) ?? []).toEqual([CHUNK, CHUNK]);
    expect(r.spooledBytes).toBe(piece * 3);
    expect(completes.some((c) => c.uploadId === streamUid), JSON.stringify(completes)).toBe(false);
    // 必须走整文件回退:另一个会话上传完整 spool 并 complete。
    expect(r.usedFileFallback).toBe(true);
    expect(r.uploadError).toBeUndefined();
    const fallbackUid = [...putsByUid.keys()].find((k) => k !== streamUid);
    expect(fallbackUid, JSON.stringify([...putsByUid.keys()])).toBeTruthy();
    expect(putsByUid.get(fallbackUid!)!.reduce((a, b) => a + b, 0)).toBe(piece * 3);
    expect(completes.filter((c) => c.uploadId === fallbackUid)).toHaveLength(1);
    // S5: 两种字节口径一致(段报告与投稿都读实际上传字节)。
    expect(r.streamedBytes).toBe(r.spooledBytes);
    // S6: 有块 PUT 到未 complete 的会话,协议无 abort;回退成功也保留这个事实。
    expect(r.sessionLeaked).toBe(true);
    expect(r.backpressured).toBe(true);
  }, 30_000);

  it("S1: pushTail() 溢出(封口时队列满、尾块挤不进)与 feed() 同一判定", async () => {
    const { fake, puts } = makeFetch();
    const degraded: string[] = [];
    const backpressure: number[][] = [];
    const spoolPath = join(dir, "tail-overflow.mkv");
    const sink = new PartSink({
      sizeCap: CHUNK * 3, spoolPath, session: session(),
      fetchImpl: fake, queueCapacity: 1, onDegrade: (reason) => degraded.push(reason),
      onBackpressure: (bytes, chunks) => backpressure.push([bytes, chunks]),
    });
    // Seal before the uploader's microtask drains the sole queue slot: the tail cannot fit.
    const first = Buffer.alloc(CHUNK, 1);
    const tail = Buffer.alloc(CHUNK - 100, 2);
    sink.write(first);
    sink.write(tail);
    sink.seal();
    sink.seal();
    const res = await sink.finished;
    expect(degraded).toEqual([expect.stringMatching(/上传跟不上录制,队列已满/)]);
    expect(backpressure).toEqual([[first.length + tail.length, 1]]);
    expect(readFileSync(spoolPath)).toEqual(Buffer.concat([first, tail]));
    expect(res.spooledBytes).toBe(first.length + tail.length);
    expect(puts).toEqual([{ partNumber: "1", bytes: first.length }]);
    expect(res.streamedBytes).toBe(first.length);
    expect(res.chunksUploaded).toBe(1);
    expect(res.backpressured).toBe(true);
    // The truncated transfer must select fallback, never complete a short remote part.
    expect(res.uploadError).toMatch(/队列已满/);
    expect(res.streamedBytes).toBeLessThan(res.spooledBytes);
    expect(res.sessionLeaked).toBe(true);
    sink.seal();
    expect(await sink.finished).toBe(res);
    expect(backpressure).toHaveLength(1);
    expect(degraded).toHaveLength(1);
    expect(puts).toHaveLength(1);
  });
});

describe("countTsDiscontinuities", () => {
  it("只数时间戳不连续类警告行", () => {
    const text = [
      "[flv @ 0x1] Timestamp discontinuity detected on stream 0 (a=1 b=2)",
      "[mpegts @ 0x2] Non-monotonic DTS in output stream 0:1; previous: 5, current: 3; changing to 6.",
      "[vost#0:0/copy @ 0x4] Non-monotonous DTS in output stream 0:0; previous: 9, current: 7; changing to 10.",
      "[http @ 0x3] Stream ends prematurely",
      "",
    ].join("\n");
    expect(countTsDiscontinuities(text)).toBe(3);
    expect(countTsDiscontinuities("")).toBe(0);
  });
});

describe("取流退避:短暂抖动不得当成收播", () => {
  it("先失败两次再成功 → 返回可用流,且只睡 5s+10s", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const retries: Array<[number, number, number]> = [];
    const r = await acquireStreamWithBackoff({
      room: "r1", quality: "origin",
      fetch: async () => {
        calls++;
        return calls <= 2 ? { living: false } : { living: true, url: "https://x/live.flv" };
      },
      onRetry: (w, n, m) => retries.push([w, n, m]),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(r.living).toBe(true);
    expect(r.url).toBe("https://x/live.flv");
    expect(sleeps).toEqual([5000, 10000]);   // base × 2^(n-1)
    expect(retries).toEqual([[5000, 1, 5], [10000, 2, 5]]);
    expect(calls).toBe(3);
  });

  it("连续失败到上限 → 放弃并返回最后一次结果(当收播收尾)", async () => {
    let calls = 0;
    const gaveUp: number[] = [];
    const sleeps: number[] = [];
    const r = await acquireStreamWithBackoff({
      room: "r2", quality: "origin",
      maxRetries: 3,
      fetch: async () => { calls++; return { living: false }; },
      onGiveUp: (n) => gaveUp.push(n),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(r.living).toBe(false);
    expect(calls).toBe(4);          // initial attempt + 3 retries
    expect(sleeps).toEqual([5000, 10000, 20000]);
    expect(gaveUp).toEqual([4]);    // total failed attempts, reported once
  });

  it("fetch 永久挂起 → 按超时算一次失败,不冻结 pump(真实事故:第 1 段后静默停住)", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const r = await acquireStreamWithBackoff({
      room: "hang", quality: "origin",
      timeoutMs: 10,
      maxRetries: 2,
      fetch: () => { calls++; return new Promise(() => {}); },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(r.living).toBe(false);
    expect(calls).toBe(3); // initial + 2 retries, each cut by the timeout
    expect(sleeps).toEqual([5000, 10000]);
  });

  it("fetch 永不返回 → 真子进程也必须走完超时并退出(unref 会让事件循环空转)", async () => {
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "lp-hang-"));
    const out = join(dir, "child.mjs");
    await build({
      entryPoints: [join(repo, "packages/zero-upload/src/live-pump-hang-child.ts")],
      bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent",
      alias: {
        "@drec/core": join(repo, "packages/core/src/index.ts"),
        "@drec/post-process": join(repo, "packages/post-process/src/index.ts"),
      },
      banner: { js: "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" },
      external: ["node:*"],
    });
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve, reject) => {
      const child = execFile(process.execPath, [out], { timeout: 3000 }, (e, so) => {
        resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, stdout: so });
      });
      child.on("error", reject);
    });
    // 若定时器被 unref:Node 以 unsettled top-level await 退出(非 0),stdout 为空。
    expect(stdout).toContain('"living":false');
    expect(code).toBe(0);
  }, 30_000);

  it("fetch 抛错也按失败处理(不退化成未捕获 rejection)", async () => {
    let calls = 0;
    const r = await acquireStreamWithBackoff({
      room: "throw", quality: "origin", maxRetries: 0,
      fetch: async () => { calls++; throw new Error("dns"); },
      sleep: async () => {},
    });
    expect(r.living).toBe(false);
    expect(calls).toBe(1);
  });

  it("一次就成功 → 不睡不重试", async () => {
    const sleeps: number[] = [];
    const r = await acquireStreamWithBackoff({
      room: "r3", quality: "origin",
      fetch: async () => ({ living: true, url: "u", headers: { Referer: "x" } }),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(r.headers).toEqual({ Referer: "x" });
    expect(sleeps).toEqual([]);
  });

  it("取到流即清零:每段都能再经历一轮抖动(不在段间累积)", async () => {
    // Two independent jitter rounds should each get a full retry budget.
    const sleeps: number[] = [];
    const mk = (fails: number) => {
      let n = 0;
      return async () => { n++; return n <= fails ? { living: false } : { living: true, url: "u" }; };
    };
    const a = await acquireStreamWithBackoff({
      room: "r", quality: "q", fetch: mk(2), sleep: async (m) => { sleeps.push(m); },
    });
    const b = await acquireStreamWithBackoff({
      room: "r", quality: "q", fetch: mk(2), sleep: async (m) => { sleeps.push(m); },
    });
    expect(a.living).toBe(true);
    expect(b.living).toBe(true);
    expect(sleeps).toEqual([5000, 10000, 5000, 10000]);
  });
});

describe("same-broadcast rule on the room-keyed state (issue #293)", () => {
  let dir: string;
  const MIN = 60_000;
  const FAKE_BV = "BV" + "1fakeSame293";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-gap-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const open = (log: (m: string) => void = () => {}) => new LivePumpSession({
    cookiesPath: COOKIES, room: "gap", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true, log,
  });
  const statePath = () => livePumpStatePath(dir, "gap");
  const part = (confirmed: boolean) => ({
    index: 0, spoolPath: join(dir, "p0.ts"), filename: "f", stem: "s", title: "P1",
    bytes: 1, durationSec: 1, confirmed,
  });
  /** Writes a state whose last activity was `agoMin` minutes ago (updatedAt is stamped by hand). */
  function seed(agoMin: number, extra: Record<string, unknown> = {}): void {
    const base = {
      schemaVersion: 1, room: "gap", createdAt: 1, title: "old", tid: 21, tag: "x", private: true,
      bvid: FAKE_BV, parts: [part(true)], updatedAt: Date.now() - agoMin * MIN, ...extra,
    };
    writeFileSync(statePath(), JSON.stringify(base));
  }
  function seedObserved(agoMin: number, extra: Record<string, unknown> = {}): void {
    seed(agoMin, { submissionProofVersion: 1, aid: 7,
      parts: [{ ...part(true), proof: "observed", nativeKey: "s", observedAt: 1 }], ...extra });
  }
  const archives = () => readdirSync(dir).filter((f) => f.includes(".archived-"));

  it("31 min gap: starts a new submission and archives the old state", () => {
    seedObserved(31);
    const logs: string[] = [];
    const s = open((m) => logs.push(m));
    expect(s.hasArchiveIdentity).toBe(false);
    expect(s.bvid).toBeUndefined();
    const a = archives();
    expect(a.length).toBe(1);
    expect(readLivePumpState(join(dir, a[0]!))?.bvid).toBe(FAKE_BV);
    expect(existsSync(statePath())).toBe(false);
    expect(logs.join("\n")).toContain("archived old state");
  });

  it("29 and 30 min gaps continue the same submission", () => {
    for (const ago of [29, 30]) {
      seedObserved(ago - 0.01);
      const s = open();
      expect(s.bvid).toBe(FAKE_BV);
      expect(archives().length).toBe(0);
    }
  });

  const openWithAlerts = (alerts: string[]) => new LivePumpSession({
    cookiesPath: COOKIES, room: "gap", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
    log: () => {}, onAlert: (m) => alerts.push(m),
  });

  it("stale state with pending WAL retains its original owner and cannot start a new submission", () => {
    const pending = { kind: "append", partIndex: 1, stem: "s1", title: "P2", bytes: 1, durationSec: 1, spoolPath: join(dir, "p1.ts") };
    writeFileSync(pending.spoolPath, "pending-part");
    seed(120, { pending });
    const alerts: string[] = [];
    const s = openWithAlerts(alerts);
    expect(s.hasArchiveIdentity).toBe(true);
    expect(s.bvid).toBe(FAKE_BV);
    expect(s.hasUnconfirmed).toBe(true);
    expect(alerts).toEqual([]);
    expect(archives()).toEqual([]);
    const state = readLivePumpState(statePath());
    expect(state?.pending).toEqual(pending);
    expect(state?.queueManaged).toBeUndefined();
    expect(spoolPathsToKeep(state)).toContain(pending.spoolPath);
    expect(readFileSync(pending.spoolPath, "utf8")).toBe("pending-part");
  });

  it("stale legacy state with an unconfirmed part is held without rollover or source mutation", () => {
    seed(120, { parts: [part(false)] });
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "x");
    const old = new Date(Date.now() - 120 * MIN);
    utimesSync(spool, old, old);
    const before = readFileSync(statePath(), "utf-8");
    const alerts: string[] = [];
    const session = openWithAlerts(alerts);
    expect(session.hasArchiveIdentity).toBe(true);
    expect(session.hasUnconfirmed).toBe(true);
    expect(session.bvid).toBe(FAKE_BV);
    expect(alerts).toEqual([]);
    expect(archives()).toEqual([]);
    expect(readFileSync(statePath(), "utf-8")).toBe(before);
    expect(readFileSync(spool, "utf-8")).toBe("x");
    expect(spoolPathsToKeep(session.snapshot())).toContain(spool);
  });

  it("stale native-observed state is archived without an alert", () => {
    seedObserved(120);
    const alerts: string[] = [];
    expect(openWithAlerts(alerts).hasArchiveIdentity).toBe(false);
    expect(alerts.length).toBe(0);
    expect(archives().length).toBe(1);
  });

  it("within the gap and readable: continued, no alert, no archive", () => {
    seed(15, { parts: [part(false)] });
    const alerts: string[] = [];
    expect(openWithAlerts(alerts).bvid).toBe(FAKE_BV);
    expect(alerts.length).toBe(0);
    expect(archives().length).toBe(0);
  });

  it("issue #642: an unconfirmed part still being written keeps the same broadcast", () => {
    // A 2-hour part has one open-time state write; its spool is appended the whole time.
    seed(120, { parts: [part(false)] });
    writeFileSync(join(dir, "p0.ts"), "x");   // mtime = now = real recording activity
    const alerts: string[] = [];
    expect(openWithAlerts(alerts).bvid).toBe(FAKE_BV);
    expect(alerts.length).toBe(0);
    expect(archives().length).toBe(0);
  });

  it("issue #642: a recent progress marker keeps a native-observed archive in the same broadcast", () => {
    seedObserved(54);
    writeFileSync(`${statePath()}.activity`, "x");
    expect(open().bvid).toBe(FAKE_BV);
    expect(archives().length).toBe(0);
  });

  it("issue #642: a stale activity marker cannot age out unobserved legacy work", () => {
    seed(54);
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "x");
    const marker = `${statePath()}.activity`;
    writeFileSync(marker, "x");
    const old = new Date(Date.now() - 40 * MIN);
    utimesSync(marker, old, old);
    utimesSync(spool, old, old);
    const before = readFileSync(statePath(), "utf-8");
    const session = open();
    expect(session.bvid).toBe(FAKE_BV);
    expect(session.hasUnconfirmed).toBe(true);
    expect(archives()).toEqual([]);
    expect(readFileSync(statePath(), "utf-8")).toBe(before);
    expect(readFileSync(spool, "utf-8")).toBe("x");
    expect(readFileSync(marker, "utf-8")).toBe("x");
  });

  it("issue #642: an aborted startup recovery performs no submit and keeps the part unconfirmed", async () => {
    seed(5, { parts: [part(false)] });
    writeFileSync(join(dir, "p0.ts"), "x");
    const s = open();
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await s.resubmitAllUnconfirmed(ctrl.signal);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("resubmit aborted");
    expect(readLivePumpState(statePath())?.parts[0]?.confirmed).toBe(false);
    expect(archives().length).toBe(0);
  });

  it("issue #642: recovery chunk progress is logged and marks activity", async () => {
    const spool = join(dir, "rec.ts");
    writeFileSync(spool, Buffer.alloc(CHUNK * 3, 7));
    const { fake } = makeUploadFetch();
    const logs: string[] = [];
    const s = new LivePumpSession({
      cookiesPath: COOKIES, room: "rec", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      fetchImpl: fake, log: (m) => logs.push(m), probeDuration: async () => 5,
      scanDtsGap: async () => null,
    });
    s.noteUnconfirmedPart({ index: 0, spoolPath: spool, title: "P1", bytes: 0, durationSec: 0 });
    const submit = vi.spyOn(s, "submitPart").mockResolvedValue({ ok: true, bvid: FAKE_BV });
    const r = await s.resubmitUnconfirmedPart();
    expect(r.ok).toBe(true);
    expect(submit).toHaveBeenCalled();
    expect(logs.join("\n")).toContain("重传进度");
    expect(existsSync(`${livePumpStatePath(dir, "rec")}.activity`)).toBe(true);
  });

  it("corrupt state is preserved byte-for-byte and refuses a new session", () => {
    writeFileSync(statePath(), "{not json");
    const spool = join(dir, "corrupt-owned.ts");
    writeFileSync(spool, "original source");
    const alerts: string[] = [];
    expect(() => openWithAlerts(alerts)).toThrow(/unreadable|incompatible/);
    expect(readFileSync(statePath(), "utf-8")).toBe("{not json");
    expect(readFileSync(spool, "utf-8")).toBe("original source");
    expect(archives()).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });

  it("legacy unconfirmed state without a timestamp retains its archive identity and source for manual review", () => {
    seed(0, { updatedAt: undefined, parts: [part(false)] });
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "x");
    const before = readFileSync(statePath(), "utf-8");
    const alerts: string[] = [];
    const s = openWithAlerts(alerts);
    expect(s.bvid).toBe(FAKE_BV);
    expect(s.hasUnconfirmed).toBe(true);
    expect(alerts).toEqual([]);
    expect(archives()).toEqual([]);
    expect(readFileSync(statePath(), "utf-8")).toBe(before);
    expect(readFileSync(spool, "utf-8")).toBe("x");
  });

  it("two archives in the same millisecond never overwrite each other", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      seedObserved(31, { title: "first" });
      open();
      seedObserved(31, { title: "second" });
      open();
    } finally { now.mockRestore(); }
    expect(archives().length).toBe(2);
    expect(archives().map((name) => readLivePumpState(join(dir, name))?.title).sort()).toEqual(["first", "second"]);
  });

  it("spoolSweepSafe is false while any live or archived state is unreadable", () => {
    expect(spoolSweepSafe(dir, "gap")).toBe(true);
    seed(1);
    expect(spoolSweepSafe(dir, "gap")).toBe(true);
    writeFileSync(`${statePath()}.archived-1`, "{bad");
    expect(spoolSweepSafe(dir, "gap")).toBe(false);
    rmSync(`${statePath()}.archived-1`);
    writeFileSync(statePath(), "{bad");
    expect(spoolSweepSafe(dir, "gap")).toBe(false);
  });

  it("runLivePump refuses corrupt state without archiving it or starting a new submission", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const original = "{not json";
    writeFileSync(statePath(), original);
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "original source");
    const fake = vi.fn(async () => { throw new Error("corrupt state must prevent upload requests"); });
    const alerts: string[] = [];
    await expect(runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "gap", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, sizeCap: CHUNK, maxMs: 300, maxSegments: 1,
      quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
      fetch: async () => ({ living: true, url: "http://x/y.ts" }),
      sleep: async () => {}, log: () => {}, onAlert: (m) => alerts.push(m),
    })).rejects.toThrow(/unreadable|incompatible/);
    expect(fake).not.toHaveBeenCalled();
    expect(readFileSync(statePath(), "utf8")).toBe(original);
    expect(readFileSync(spool, "utf8")).toBe("original source");
    expect(alerts).toEqual([]);
    expect(archives()).toEqual([]);
  }, 20_000);

  it("native-observed state without a timestamp falls back to file mtime", () => {
    seedObserved(0, { updatedAt: undefined });
    const old = new Date(Date.now() - 90 * MIN);
    utimesSync(statePath(), old, old);
    expect(open().hasArchiveIdentity).toBe(false);
    expect(archives().length).toBe(1);
    seedObserved(0, { updatedAt: undefined });
    expect(open().bvid).toBe(FAKE_BV);
  });

  it("waitForBroadcast: same-broadcast is decided when the room goes live, not at process start (#308)", async () => {
    seedObserved(30);
    let calls = 0;
    const logs: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "gap", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: 1024, quality: "origin", submit: false, spoolMode: "none", waitForBroadcast: true,
      sleep: async () => {},
      // Stop right after the session is opened; no part is recorded.
      shouldStop: () => calls >= 3,
      fetch: async () => {
        calls++;
        // Still waiting: the old state must not even be opened yet.
        expect(logs.some((m) => m.includes("resumed state"))).toBe(false);
        if (calls < 3) return { living: false };
        seedObserved(120);
        return { living: true, url: "http://x/y.ts" };
      },
      log: (m) => logs.push(m),
    });
    expect(r.outcome).toBe("idle");
    expect(archives().length).toBe(1); // the next broadcast must not append to the old archive
    expect(logs.join("\n")).toContain("archived old state");
  });

  it("waitForBroadcast: stopped while still waiting -> old state untouched", async () => {
    seedObserved(120);
    const before = readFileSync(statePath(), "utf-8");
    const drain = new AbortController();
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "gap", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: 1024, quality: "origin", submit: true, spoolMode: "none", waitForBroadcast: true,
      sleep: async () => {}, drainSignal: drain.signal,
      fetch: async () => { drain.abort(); return { living: false }; },
      log: () => {},
    });
    expect(r).toMatchObject({ ok: true, outcome: "idle" });
    expect(r.bvid).toBeUndefined(); // no ledger writeback for a run that never went live
    expect(archives().length).toBe(0);
    expect(existsSync(statePath())).toBe(true);
    expect(readFileSync(statePath(), "utf-8")).toBe(before);
  });

  it("every state write refreshes last activity so the rule works after a restart", () => {
    seedObserved(500);
    const st = readLivePumpState(statePath())!;
    writeLivePumpState(statePath(), st);
    expect(open().bvid).toBe(FAKE_BV);
    expect(archives().length).toBe(0);
  });
});

describe("issue #360: zero-disk room files", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-360-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("spoolName option names each part after the anchor and the start stamp", async () => {
    const names: string[] = [];
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 7));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const u = new URL(url);
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "auth", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: "upos://bucket/x.ts", OK: 1,
        }), { status: 200 });
      }
      if ((init?.method ?? "GET").toUpperCase() === "PUT") return new Response("", { status: 200 });
      return new Response(JSON.stringify({ OK: 1, key: "bucket/x.ts", upload_id: "uid" }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await runLivePump({
      cookiesPath: COOKIES,
      room: "room-360",
      fetch: async () => ({ living: true, url: "https://x/live.flv" }),
      quality: "origin",
      spoolDir: dir,
      title: "t",
      tid: 21,
      tag: "x",
      private: true,
      sizeCap: CHUNK * 2,
      maxSegments: 1,
      submit: false,
      fetchImpl,
      spoolName: (seg) => { const n = `live-pump-主播_2026-10-24_10-00-00_${String(seg).padStart(3, "0")}.ts`; names.push(n); return n; },
      log: () => {},
    });
    // The fake ffmpeg bytes are not a real TS container, so the part fails its own self-check;
    // what matters here is that the pump asked for the room-layout name before spawning.
    expect(names).toEqual(["live-pump-主播_2026-10-24_10-00-00_000.ts"]);
  });

  it("resolvePumpDir keeps an unreadable legacy state and a missing timestamp at the root", () => {
    const room = "douyin:123:2026-10-24";
    const roomDir = join(dir, "主播_douyin_123");
    writeFileSync(livePumpStatePath(dir, room), "{truncated");
    expect(resolvePumpDir(roomDir, dir, room)).toBe(dir);
    rmSync(livePumpStatePath(dir, room));
    const legacy = {
      schemaVersion: 1 as const, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true, parts: [],
    };
    // Simulate a pre-updatedAt state file: the rollover falls back to mtime, so must we.
    writeFileSync(livePumpStatePath(dir, room), JSON.stringify(legacy));
    expect(resolvePumpDir(roomDir, dir, room)).toBe(dir);
  });

  it("resolvePumpDir keeps only an ACTIVE legacy broadcast at the root", () => {
    const room = "douyin:123:2026-10-24";
    const roomDir = join(dir, "主播_douyin_123");
    writeLivePumpState(livePumpStatePath(dir, room), {
      schemaVersion: 1, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true, parts: [], updatedAt: Date.now(),
    });
    expect(resolvePumpDir(roomDir, dir, room)).toBe(dir);
    // A finished broadcast (older than the same-broadcast window) moves to the room dir.
    writeLivePumpState(livePumpStatePath(dir, room), {
      schemaVersion: 1, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true, parts: [],
      updatedAt: Date.now() - 3 * 3_600_000,
    });
    // `writeLivePumpState` stamps updatedAt=now, so advance the clock instead of the state.
    expect(resolvePumpDir(roomDir, dir, room, Date.now() + 3 * 3_600_000)).toBe(roomDir);
    // An unconfirmed part keeps the WAL at the root regardless of age.
    writeLivePumpState(livePumpStatePath(dir, room), {
      schemaVersion: 1, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      parts: [{ index: 0, spoolPath: join(dir, "p.ts"), filename: "f", stem: "s", title: "P1", bytes: 1, durationSec: 1, confirmed: false }],
      updatedAt: Date.now() - 3 * 3_600_000,
    });
    expect(resolvePumpDir(roomDir, dir, room, Date.now() + 3 * 3_600_000)).toBe(dir);
  });

  it("resolvePumpDir keeps a broadcast with a legacy state at the root", () => {
    const room = "douyin:123:2026-10-24";
    const roomDir = join(dir, "主播_douyin_123");
    expect(resolvePumpDir(roomDir, dir, room)).toBe(roomDir);
    writeLivePumpState(livePumpStatePath(dir, room), {
      schemaVersion: 1, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true, parts: [], updatedAt: Date.now(),
    });
    expect(resolvePumpDir(roomDir, dir, room)).toBe(dir);
    // A room state alone (new broadcast) uses the room dir.
    rmSync(livePumpStatePath(dir, room));
    writeLivePumpState(livePumpStatePath(roomDir, room), {
      schemaVersion: 1, room, createdAt: 1, title: "t", tid: 21, tag: "x", private: true, parts: [], updatedAt: Date.now(),
    });
    expect(resolvePumpDir(roomDir, dir, room)).toBe(roomDir);
  });
});

describe("plans/044: bounded upload waits are progress for the finalizing judge", () => {
  const run = async (): Promise<string> => {
    const root = mkdtempSync(join(tmpdir(), "live-pump-wait-"));
    let t = 1_700_000_000_000;
    try {
      const w = initRecorderState({ root, taskId: 7, platform: "douyin", roomSlug: "r", mode: "live", now: () => t, owner: { pid: 1, startTicks: 5, bootId: "b" } });
      setRecorderPhase("finalizing");
      // 10 backoff sleeps of 5 min (601 preupload / submit backoff, upload retry pacing): 50 min without a chunk.
      for (let i = 0; i < 10; i++) {
        await sleepUnlessAborted(300_000, [], async () => { t += 300_000; });
      }
      const st = parseRecorderState(JSON.parse(readFileSync(recorderStatePath(root, 7), "utf-8")))!;
      const verdict = recorderActivity(st, t, { startTicks: () => 5, bootId: () => "b" });
      w.markExited(0);
      return verdict;
    } finally {
      resetRecorderStateForTest();
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("a 50 min chain of backoff sleeps keeps the finalizing child active", async () => {
    expect(await run()).toBe("active");
  });
});
