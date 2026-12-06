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

describe("seamless parts: one ffmpeg per connection (plans/043)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-seamless-")); });
  afterEach(() => {
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const HEAD = TS_PACKET_BYTES * 2; // PAT + PMT prepended to every part after the first
  const cookies = (): string => {
    const path = join(dir, "cookies.json");
    writeFileSync(path, JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    return path;
  };

  /** Duration of a synthetic TS file from its video PTS (stands in for ffprobe). */
  const ptsProbe = async (path: string): Promise<number> => {
    const c = new TsCutter({ maxPartBytes: Number.MAX_SAFE_INTEGER });
    c.push(readFileSync(path));
    c.flush();
    const t = c.currentTiming();
    if (!t) throw new Error("no pts");
    return t.durationSec;
  };

  interface FakeUposOpts {
    /** Delay before a session's `complete` answers (ms), by 1-based session number. */
    completeDelayMs?: (n: number) => number;
    /** Hold completion until the test has observed the required capture state. */
    beforeComplete?: (n: number) => Promise<void>;
    /** Delay per chunk PUT (ms), by session number. */
    putDelayMs?: (n: number) => number;
    /** Answer `complete` with a failure for this session number. */
    failComplete?: (n: number) => boolean;
    /** Answer the Nth preupload request (1-based, counting every request) with a 601 rate limit. */
    rateLimit601?: (call: number) => boolean;
    /** PUT chunks of this session number always fail (4xx: fails fast, triggers the whole-file fallback). */
    failPut?: (n: number) => boolean;
    /** UPOS chunk size (default CHUNK). */
    chunk?: number;
    /** `complete` for this session ignores the abort signal (a request that cannot be cancelled). */
    completeIgnoresAbort?: (n: number) => boolean;
    /** Filenames already in the archive before the run. */
    initialArchive?: string[];
  }
  /** A UPOS + studio fake that remembers every session's bytes and the archive's part order. */
  function fakeUpos(opts: FakeUposOpts = {}) {
    let preuploads = 0;
    let preuploadCalls = 0;
    /** The `name` each successful preupload was opened with, in order. */
    const names: string[] = [];
    const events: string[] = [];
    const sessions = new Map<number, Array<{ partNumber: number; body: Buffer }>>();
    let archive: string[] = [...(opts.initialArchive ?? [])];
    const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
    const sessionOf = (u: URL): number => Number(/p(\d+)\.ts/.exec(u.pathname)?.[1] ?? 0);
    /** Wait `ms`, but reject like fetch does when the caller's signal aborts. */
    const delayOrAbort = (ms: number, signal?: AbortSignal | null): Promise<void> => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
      const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      const onAbort = (): void => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const m = (init?.method ?? "GET").toUpperCase();
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (u.pathname === "/preupload") {
        const call = ++preuploadCalls;
        if (opts.rateLimit601?.(call)) {
          events.push(`preupload-601 ${call}`);
          return new Response(JSON.stringify({ code: 601, message: "too fast" }), { status: 406 });
        }
        const n = ++preuploads;
        events.push(`preupload ${n}`);
        names.push(u.searchParams.get("name") ?? "");
        return json({ OK: 1, chunk_size: opts.chunk ?? CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${n}.ts` });
      }
      if (m === "POST" && u.searchParams.has("uploads")) return json({ upload_id: `uid-${sessionOf(u)}` });
      if (m === "PUT") {
        const n = sessionOf(u);
        if (opts.failPut?.(n)) return new Response("boom", { status: 400 });
        const delay = opts.putDelayMs?.(n) ?? 0;
        if (delay) await delayOrAbort(delay, init?.signal);
        const list = sessions.get(n) ?? [];
        list.push({ partNumber: Number(u.searchParams.get("partNumber")), body: Buffer.from(init!.body as ArrayBuffer) });
        sessions.set(n, list);
        return new Response("", { status: 200 });
      }
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) {
        const n = sessionOf(u);
        events.push(`complete-start ${n}`);
        if (opts.beforeComplete) await opts.beforeComplete(n);
        const delay = opts.completeDelayMs?.(n) ?? 0;
        if (delay) await (opts.completeIgnoresAbort?.(n) ? new Promise<void>((r) => setTimeout(r, delay)) : delayOrAbort(delay, init?.signal));
        if (opts.failComplete?.(n)) return json({ OK: 0, message: "complete boom" });
        events.push(`complete ${n}`);
        return json({ OK: 1, key: `b/p${n}.ts` });
      }
      if (u.pathname === "/x/vu/web/add/v3" || u.pathname === "/x/vu/web/edit") {
        const body = JSON.parse(String(init!.body)) as { videos: Array<{ filename: string }> };
        archive = body.videos.map((v) => v.filename);
        events.push(`submit ${archive.join(",")}`);
        return json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } });
      }
      if (u.pathname === "/x/vupre/web/archive/view") {
        return json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: archive.map((f, i) => ({ cid: i + 1, filename: f })) } });
      }
      return json({ code: 0, data: {} });
    }) as unknown as typeof fetch;
    /** The bytes uploaded to session n, in part order. */
    const uploaded = (n: number): Buffer => Buffer.concat((sessions.get(n) ?? []).sort((a, b) => a.partNumber - b.partNumber).map((x) => x.body));
    return { fake, events, uploaded, get preuploadCalls() { return preuploadCalls; }, names, get archive() { return archive; }, get preuploads() { return preuploads; } };
  }

  const baseOpts = (u: ReturnType<typeof fakeUpos>, o: Partial<Parameters<typeof runLivePump>[0]> = {}) => ({
    cookiesPath: cookies(), room: "sm", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
    sizeCap: CHUNK * 1000, maxMs: 400, maxSegments: 0, queueCapacity: 64,
    quality: "origin", submit: true, spoolMode: "none" as "full" | "none",
    fetch: async () => ({ living: true, url: "http://x/y.ts" }),
    sleep: async () => {}, fetchImpl: u.fake, scanDtsGap: async () => null,
    // ffprobe is the real duration source in full mode; the synthetic TS cannot be probed, so read
    // the same PTS span back from the spool file.
    probeDuration: ptsProbe,
    ...o,
  });
  const keyframeAt = (b: Buffer, o: number): boolean => ((b[o + 1] & 0x1f) << 8 | b[o + 2]) === 0x100 && (b[o + 1] & 0x40) !== 0 && (b[o + 5] & 0x40) !== 0;











  // ── review fixes (#452 follow-up) ───────────────────────────────────────────────────────────────




  const seedRecovered = (names: string[]): string[] => {
    const paths = names.map((n) => join(dir, n));
    paths.forEach((p) => writeFileSync(p, tsStream({ gops: 6 })));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, submissionProofVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: paths.map((p, i) => ({ index: i, spoolPath: p, filename: basename(p), stem: "", title: `P${i + 1}`, bytes: statSync(p).size, durationSec: 1, confirmed: false })),
      updatedAt: Date.now(),
    });
    return paths;
  };









  it("a recovered spool that ffprobe cannot read is not resubmitted, and the run stops loudly", async () => {
    seedRecovered(["u0.live.ts"]);
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, {
      spoolMode: "full", fetch: async () => ({ living: false }),
      probeDuration: async () => { throw new Error("moov atom not found"); },
    }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not readable/);
    expect(u.events.filter((e) => e.startsWith("preupload"))).toHaveLength(0);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts.every((p) => !p.confirmed)).toBe(true);
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] a 601 on the prefetched preupload is not fatal: the part is delivered", async (spoolMode) => {
    // Calls: 1 = first part, 2 and 3 = the next part's prefetch (rate limited twice), then fine.
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos({ rateLimit601: (c) => c === 2 || c === 3 });
    const logs: string[] = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode, log: (m) => logs.push(m),
      sleep: () => new Promise((res) => setTimeout(res, 120)),
    }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(u.events.filter((e) => e.startsWith("preupload-601"))).toHaveLength(2);
    expect(r.segments.length).toBeGreaterThanOrEqual(2);
    expect(u.archive.length).toBe(r.segments.length);
    expect(r.segments.every((x) => !x.backpressured)).toBe(true);
    const all = logs.join("\n");
    expect(all).toContain("命中限流");
    // The late session must be visible the moment it is late.
    expect(all).toContain("尚未 attach");
    if (spoolMode === "none") expect(all).toMatch(/零落盘仅能缓冲/);
  }, 30_000);

  it("#461: the degrade reason is logged the moment it happens and survives a successful fallback", async () => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    // Part 1's chunk PUTs fail (4xx fails fast, no retry sleep); the fallback session succeeds.
    const u = fakeUpos({ failPut: (n) => n === 1 });
    const logs: string[] = [];
    const alerts: string[] = [];
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", log: (m) => logs.push(m), onAlert: (m) => alerts.push(m) }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.segments[0]?.usedFileFallback).toBe(true);
    expect(r.segments[0]?.uploadError).toBeUndefined();
    expect(r.segments[0]?.degradedReason).toMatch(/分块 0 上传失败.*HTTP 400/);
    // 当场(不等段结束)就有降级日志与告警,一段只报一次。
    const degradeLogs = logs.filter((l) => l.includes("流式上传降级"));
    expect(degradeLogs).toHaveLength(1);
    expect(degradeLogs[0]).toMatch(/段1 流式上传降级: 分块 0 上传失败.*HTTP 400/);
    expect(alerts).toEqual([expect.stringMatching(/段1 流式上传降级/)]);
    // 段结束行保留原始原因(回退成功清掉 uploadError 也不丢)。
    const summary = logs.find((l) => l.includes("段1 结束"));
    expect(summary).toMatch(/降级: 分块 0 上传失败.*HTTP 400/);
    expect(summary).toMatch(/整文件回退成功/);
  }, 30_000);

  it("[full] part N fails with N+1 already cut: both stay recoverable and the next run submits them in index order", async () => {
    const input = Buffer.concat([
      tsStream({ gops: 24 }),
      tsStream({ gops: 1, framesPerGop: 1, startPts: 90_000 + 96 * 3_000 }).subarray(HEAD),
    ]);
    installFakeFfmpeg(input, { chunkEvery: 1500 });
    let failing = true;
    const ac = new AbortController();
    let releaseProbe!: () => void;
    const heldProbe = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let probeHeld = false;
    // Part 2 (session 2) fails slowly, so later parts are already cut when it fails.
    const u = fakeUpos({ completeDelayMs: (n) => (n === 2 ? 150 : 0), failComplete: (n) => failing && n >= 2 });
    const logs: string[] = [];
    const running = runLivePump(baseOpts(u, {
      spoolMode: "full", log: (m) => logs.push(m), autoRetryUpload: false,
      signal: ac.signal, finalizeBudgetMs: 100,
      spoolName: (seg) => "recovery-" + seg + ".live.ts",
      probeDuration: async (path) => {
        if (!probeHeld && path.endsWith("recovery-3.live.ts")) {
          probeHeld = true;
          ac.abort();
          await heldProbe;
        }
        return ptsProbe(path);
      },
    }));
    let r1;
    try {
      r1 = await running;
      expect(probeHeld).toBe(true);
      expect(logs.some((m) => m.includes("前序分 P 已失败"))).toBe(true);
      const stateAtReturn = readFileSync(livePumpStatePath(dir, "sm"));
      const spoolSnapshot = (): Array<[string, Buffer]> => readdirSync(dir).filter((n) => n.endsWith(".ts"))
        .sort().map((n) => [n, readFileSync(join(dir, n))]);
      const spoolsAtReturn = spoolSnapshot();
      const logCount = logs.length;
      releaseProbe();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readFileSync(livePumpStatePath(dir, "sm"))).toEqual(stateAtReturn);
      expect(spoolSnapshot()).toEqual(spoolsAtReturn);
      expect(logs).toHaveLength(logCount);
    } finally {
      releaseProbe();
      await running;
    }
    expect(r1.ok).toBe(false);
    const st1 = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    const unconfirmed = st1.parts.filter((p) => !p.confirmed).map((p) => p.index).sort((a, b) => a - b);
    expect(unconfirmed.length, JSON.stringify(st1.parts)).toBeGreaterThanOrEqual(2);
    expect(unconfirmed[0]).toBe(1);
    unconfirmed.forEach((idx, i) => expect(idx).toBe(1 + i));
    for (const p of st1.parts.filter((x) => !x.confirmed)) expect(existsSync(p.spoolPath)).toBe(true);

    // Next run: nothing live; recovery re-uploads and appends every unconfirmed part, in order.
    failing = false;
    const before = u.events.length;
    const r2 = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }), log: (m) => logs.push(m) }));
    expect(r2.ok, r2.error ?? "").toBe(true);
    const st2 = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st2.parts.every((p) => p.confirmed)).toBe(true);
    const sessionOrder = u.archive.map((f) => Number(/p(\d+)/.exec(f)![1]));
    expect(sessionOrder).toEqual([...sessionOrder].sort((a, b) => a - b));
    expect(u.archive).toHaveLength(1 + unconfirmed.length);
    expect(u.events.slice(before).filter((e) => e.startsWith("submit")).length).toBe(unconfirmed.length);
  }, 30_000);

  it("a part's file name is computed once: the prefetched session and the spool use the same name", async () => {
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos();
    // A name that differs on every call: recomputing it for the prefetch and for the open would disagree.
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", spoolName: (seg) => `s${seg}_${Math.random().toString(36).slice(2)}.live.ts` }));
    expect(r.ok, r.error ?? "").toBe(true);
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.length).toBeGreaterThanOrEqual(3);
    expect(u.names.slice(0, st.parts.length)).toEqual(st.parts.map((p) => p.filename));
  }, 30_000);

  it("issue #579 P2-1: 极小尾段(不足两帧) spool 写失败——不得删截断 spool、不得按 ok:true 收尾", async () => {
    // 单帧即收尾:tail part 的 PTS span 为 0 → negligibleTail;spool 首块短写后续写失败(ENOSPC)。
    // 修复前:finalizeOne 的 negligibleTail 早退删掉截断 spool 并按正常收播结束(ok:true),
    // 且 noteSealed 同条件跳过 → 恢复状态无行,清扫器可删唯一副本。
    const input = tsStream({ gops: 1 }).subarray(0, TS_PACKET_BYTES * 2 + 752);
    installFakeFfmpeg(input, { chunkEvery: 752, delayMs: 5 });
    const u = fakeUpos();
    const alerts: string[] = [];
    const logs: string[] = [];
    let calls = 0;
    const r = await runLivePump(baseOpts(u, {
      spoolMode: "full",
      log: (m) => logs.push(m),
      onAlert: (m) => alerts.push(m),
      writeSpool: (fd, buf) => {
        if (++calls === 1) {
          const half = Math.floor(buf.length / 2);
          writeSync(fd, buf.subarray(0, half));
          return half;                       // 短写:一半落盘,续写失败(盘满)
        }
        throw new Error("ENOSPC: no space left on device");
      },
    }));
    expect(r.ok, r.error ?? "").toBe(false);
    expect(r.error).toContain("spool 写失败");
    expect(alerts.some((a) => a.includes("spool 写失败")), JSON.stringify(alerts)).toBe(true);
    // 「不足两帧」的丢弃路径不得再触发
    expect(logs.some((m) => m.includes("只有不足两帧")), JSON.stringify(logs)).toBe(false);
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    const trunc = st.parts.find((p) => p.spoolIncomplete);
    expect(trunc, JSON.stringify(st.parts)).toBeTruthy();
    expect(existsSync(trunc!.spoolPath)).toBe(true);       // 截断 spool 保留供人工处理
    expect(trunc!.bytes).toBe(statSync(trunc!.spoolPath).size);
  }, 30_000);

  it("issue #579 P2-4: writeSpool 接缝透传到 runLivePump 主循环(上一条用例即走真接缝,非 runSegment 级)", async () => {
    // 对照用例:不传接缝时同一输入正常录完(证明上条的失败确实来自接缝注入,而非输入本身)
    installFakeFfmpeg(tsStream({ gops: 1 }).subarray(0, TS_PACKET_BYTES * 2 + 752), { chunkEvery: 752, delayMs: 5 });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full" }));
    expect(r.ok, r.error ?? "").toBe(true);
  }, 30_000);

  it("a one-frame tail cut by the failure stop is not kept as a recoverable part (it would block every later start)", async () => {
    // 16 frames = one part (cut at the 17th frame's keyframe), then exactly one frame, then the stream stalls.
    const input = tsStream({ gops: 5 }).subarray(0, TS_PACKET_BYTES * 2 + 752 * 17);
    installFakeFfmpeg(input, { chunkEvery: 752, holdOpen: true });
    let failing = true;
    const u = fakeUpos({ completeDelayMs: () => 100, failComplete: () => failing });
    const r1 = await runLivePump(baseOpts(u, { spoolMode: "full", autoRetryUpload: false }));
    expect(r1.ok).toBe(false);
    const st1 = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    // Only the real part is recoverable; the one-frame tail is not.
    expect(st1.parts.map((p) => p.index)).toEqual([0]);
    failing = false;
    const r2 = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r2.ok, r2.error ?? "").toBe(true);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts.every((p) => p.confirmed)).toBe(true);
  }, 30_000);

  it("a stream that ends one frame after a cut ends the run cleanly (the tail is not an unreadable failed part)", async () => {
    const input = tsStream({ gops: 5 }).subarray(0, TS_PACKET_BYTES * 2 + 752 * 17);
    installFakeFfmpeg(input, { chunkEvery: 752 });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full" }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(u.archive).toEqual(["p1"]);
    expect(readdirSync(dir).filter((f) => f.endsWith(".live.ts"))).toEqual([]);
  }, 30_000);

  it("a legacy state from before the ordered list loads but cannot authorize recovery", async () => {
    // Legacy shape: a single unconfirmed part with an empty stem, as the old WAL wrote it.
    const spool = join(dir, "old_001.live.ts");
    writeFileSync(spool, tsStream({ gops: 6 }));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [{ index: 0, spoolPath: spool, filename: "old_001.live.ts", stem: "", title: "p", bytes: statSync(spool).size, durationSec: 1, confirmed: false }],
      updatedAt: Date.now(),
    });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts[0]?.confirmed).toBe(false);
    expect(existsSync(spool)).toBe(true);
    expect(u.events).toEqual([]);
  }, 30_000);

  it.each([
    ["size cuts at keyframes", 30, 4],
    ["forced cuts (no keyframe inside the cap)", 4, 40],
  ] as const)("small sizeCap, chunk = PAT+PMT: %s go through PartSink and the uploader, parts end on a chunk boundary", async (_name, gops, framesPerGop) => {
    const chunk = TS_PACKET_BYTES * 2;
    const input = tsStream({ gops, framesPerGop });
    installFakeFfmpeg(input, { chunkEvery: 1000 });
    const u = fakeUpos({ chunk });
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", sizeCap: chunk * 40, maxMs: 0 }));
    expect(r.ok, r.error ?? "").toBe(true);
    const n = r.segments.length;
    expect(n).toBeGreaterThanOrEqual(3);
    expect(u.archive).toEqual(Array.from({ length: n }, (_, i) => `p${i + 1}`));
    // Every part went through the streaming path: a wrong tail length would show up as a failed part
    // that only the whole-file fallback rescues.
    expect(r.segments.every((x) => !x.usedFileFallback && !x.uploadError && !x.backpressured)).toBe(true);
    const parts = Array.from({ length: n }, (_, i) => u.uploaded(i + 1));
    // Byte conservation through the real PartSink + uploader.
    expect(Buffer.concat(parts.map((p, i) => (i === 0 ? p : p.subarray(HEAD)))).equals(input)).toBe(true);
    // No part exceeds the declared size.
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(chunk * 40);
    // At least one part is an exact multiple of the chunk size (no partial tail chunk).
    expect(parts.some((p) => p.length % chunk === 0)).toBe(true);
  }, 30_000);

  // ── issue #581: 当前正在录制的分 P 在 open 时就要进 WAL ─────────────────────────────
  // A SIGKILL / OOM / power loss bypasses every JS handler, so the current part is never sealed
  // and noteSealed never runs. Pre-fix: no row in the state, the spool is an unreferenced orphan
  // (swept after the grace period), restart recovery does not adopt it, and the archive is
  // permanently missing that part. plans/039 B14 measured exactly this on a real child process.
  // The fix (review F12) writes a confirmed:false row at openPart, so the existing keep-set /
  // liveGate / nextPartIndex / resubmitAllUnconfirmed all take effect without a schema change.
  // This test asserts the FIXED behaviour and therefore FAILS if the fix is removed.
  it("issue #581: SIGKILL mid-part is adopted on restart (current part is in the WAL at open)", async () => {
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const out = join(dir, "kill-child.mjs");
    await build({
      entryPoints: [join(repo, "packages/zero-upload/src/live-pump-kill-child.ts")],
      bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent",
      alias: {
        "@drec/core": join(repo, "packages/core/src/index.ts"),
        "@drec/post-process": join(repo, "packages/post-process/src/index.ts"),
      },
      banner: { js: "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" },
      external: ["node:*"],
    });
    // Real child, real SIGKILL: no JS teardown runs, so whatever is on disk is the crash state.
    let sawReady = false;
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, [out], {
        env: { ...process.env, PUMP_DIR: dir }, timeout: 15_000, maxBuffer: 1 << 20,
      }, () => { resolve(); });
      let buf = "";
      child.stdout?.on("data", (c: Buffer | string) => {
        buf += c.toString();
        if (!sawReady && buf.includes("READY")) { sawReady = true; child.kill("SIGKILL"); }
      });
      child.on("error", reject);
    });
    expect(sawReady, "child never reached a mid-part with bytes").toBe(true);

    const statePath = livePumpStatePath(dir, "sm");
    const st = readLivePumpState(statePath);
    // Pre-fix (撤修复): readLivePumpState is null — the killed part was never written anywhere.
    expect(st, "a killed-in-flight part must already have a WAL row").not.toBeNull();
    const row = st!.parts.find((p) => p.index === 0);
    expect(row, JSON.stringify(st!.parts)).toBeTruthy();
    expect(row!.confirmed).toBe(false);
    expect(row!.sealed).toBe(false); // open-time placeholder, not a sealed part
    expect(row!.bytes).toBe(0); // real bytes are re-read from statSync at recovery
    const spool = row!.spoolPath;
    expect(existsSync(spool)).toBe(true);
    expect(statSync(spool).size).toBeGreaterThan(0);
    // The two consumers the review called out as "already working": keep-set and live gate.
    expect(spoolPathsToKeep(st)).toContain(spool);
    expect(livePumpHasUnconfirmed(statePath)).toBe(true);

    // Restart: recovery must adopt the orphan (resubmit the whole spool) rather than orphan/sweep it.
    const u = fakeUpos();
    const r2 = await runLivePump(baseOpts(u, {
      spoolMode: "full",
      fetch: async () => ({ living: false }),
    }));
    expect(r2.ok, r2.error ?? "").toBe(true);
    const st2 = readLivePumpState(statePath)!;
    expect(st2.parts.every((p) => p.confirmed)).toBe(true);
    expect(st2.parts[0]!.sealed).toBe(true);
    expect(u.archive).toContain(st2.parts[0]!.stem);
    expect(existsSync(spool)).toBe(false); // confirmed spool cleaned up
  }, 30_000);

  it("issue #581: a 0-byte open orphan is dropped on restart instead of blocking it (F7)", async () => {
    const spool = join(dir, "zero_000.live.ts");
    writeFileSync(spool, Buffer.alloc(0));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, submissionProofVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [{ index: 0, spoolPath: spool, filename: "zero_000.live.ts", stem: "", title: "P1", bytes: 0, durationSec: 0, confirmed: false, sealed: false }],
      updatedAt: Date.now(),
    });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    // Pre-fix this was a head-of-line block ("unconfirmed parts: 0") that the live gate re-spawned forever.
    expect(r.ok, r.error ?? "").toBe(true);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts).toEqual([]);
    expect(u.archive).toEqual([]);
  }, 30_000);

  it("issue #581: a PAT/PMT-only open orphan is dropped at recovery (probe finds no duration)", async () => {
    const spool = join(dir, "head_000.live.ts");
    // Only the TS head, no video PES: bytes > 0 but no readable duration — the crash window right
    // after openPart. Must not become an unreadable "real gap" that needs a human.
    writeFileSync(spool, Buffer.concat([pat(), pmt([[0x1b, VIDEO], [0x0f, AUDIO]])]));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, submissionProofVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [{ index: 0, spoolPath: spool, filename: "head_000.live.ts", stem: "", title: "P1", bytes: statSync(spool).size, durationSec: 0, confirmed: false, sealed: false }],
      updatedAt: Date.now(),
    });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts).toEqual([]);
  }, 30_000);

  it("issue #581: a write failure marks the open-time WAL row before any seal (F8 / #579 red line)", async () => {
    // The row must carry spoolIncomplete WITHOUT waiting for noteSealed: a SIGKILL in the
    // write-fail→seal window would otherwise let recovery whole-file-resubmit a truncated file.
    const snapshots: Array<ReturnType<typeof readLivePumpState>> = [];
    installFakeFfmpeg(tsStream({ gops: 6 }), { chunkEvery: 512, delayMs: 1 });
    let calls = 0;
    const u = fakeUpos();
    await runLivePump(baseOpts(u, {
      spoolMode: "full", maxMs: 0, sizeCap: 1 << 30, stallTimeoutMs: 0,
      onAlert: (m) => {
        if (m.includes("spool 写失败")) snapshots.push(readLivePumpState(livePumpStatePath(dir, "sm")));
      },
      writeSpool: (fd, buf) => {
        if (++calls > 2) throw new Error("ENOSPC: no space left on device");
        return writeSync(fd, buf);
      },
    }));
    expect(snapshots.length).toBeGreaterThan(0);
    const row = snapshots[0]!.parts.find((p) => p.index === 0);
    expect(row, JSON.stringify(snapshots[0]!.parts)).toBeTruthy();
    expect(row!.sealed).toBe(false);
    expect(row!.spoolIncomplete).toBe(true);
  }, 30_000);

  it("issue #581: an open-time row marked spoolIncomplete refuses auto-resubmit on restart (needs a human)", async () => {
    const spool = join(dir, "trunc_000.live.ts");
    writeFileSync(spool, "truncated-but-readable");
    const s = new LivePumpSession({
      cookiesPath: COOKIES, room: "sm", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      fetchImpl: makeFetch().fake, probeDuration: async () => 60, scanDtsGap: async () => null,
    });
    expect(s.noteUnconfirmedPart({ index: 0, spoolPath: spool, title: "P1", bytes: 0, durationSec: 0, sealed: false }).ok).toBe(true);
    s.markSpoolIncomplete(0);
    const row = readLivePumpState(livePumpStatePath(dir, "sm"))!.parts[0]!;
    expect(row.sealed).toBe(false);
    expect(row.spoolIncomplete).toBe(true);
    // Even a 0-byte/missing-spool variant must NOT be swept by the startup cleanup: the #579
    // red line requires a human. dropUnrecoverableUnsealed skips spoolIncomplete rows.
    expect(s.dropUnrecoverableUnsealed()).toEqual([]);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts).toHaveLength(1);
    const r = await s.resubmitUnconfirmedPart();
    expect(r.ok).toBe(false);
    expect(r.error).toContain("spool 写失败被截断");
  });

  it("issue #581: a normal stop still seals and writes exactly one WAL row (no extra open placeholder)", async () => {
    const ac = new AbortController();
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 512, delayMs: 2 });
    setTimeout(() => ac.abort(), 60);
    const u = fakeUpos();
    await runLivePump(baseOpts(u, { spoolMode: "full", signal: ac.signal, maxMs: 0, sizeCap: 1 << 30 }));
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    // Exactly the one part that was opened; its open-time placeholder was replaced at the seal.
    expect(st.parts.map((p) => p.index)).toEqual([0]);
    expect(st.parts.every((p) => p.sealed !== false)).toBe(true);
  }, 30_000);

  it("issue #581: legacy confirmations hold an open-time orphan without changing part ownership or order", async () => {
    const spool = join(dir, "orphan_002.live.ts");
    writeFileSync(spool, tsStream({ gops: 4 }));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [
        { index: 0, spoolPath: join(dir, "gone0.ts"), filename: "gone0.ts", stem: "stem0", title: "P1", bytes: 1, durationSec: 1, confirmed: true },
        { index: 1, spoolPath: join(dir, "gone1.ts"), filename: "gone1.ts", stem: "stem1", title: "P2", bytes: 1, durationSec: 1, confirmed: true },
        { index: 2, spoolPath: spool, filename: "orphan_002.live.ts", stem: "", title: "P3", bytes: 0, durationSec: 0, confirmed: false, sealed: false },
      ],
      updatedAt: Date.now(),
    });
    const u = fakeUpos({ initialArchive: ["stem0", "stem1"] });
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.map((p) => p.index)).toEqual([0, 1, 2]);
    expect(st.parts.map((p) => p.confirmed)).toEqual([true, true, false]);
    expect(st.parts.every((p) => p.proof === undefined)).toBe(true);
    expect(st.parts[2]).toMatchObject({ spoolPath: spool, stem: "", sealed: false });
    expect(st.queueManaged).toBeUndefined();
    expect(readFileSync(spool)).toEqual(tsStream({ gops: 4 }));
    expect(u.events).toEqual([]);
    expect(u.archive).toEqual(["stem0", "stem1"]);
  }, 30_000);

  it("issue #581: legacy state without sealed remains readable but quarantined", async () => {
    const spool = join(dir, "old_000.live.ts");
    writeFileSync(spool, tsStream({ gops: 4 }));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [{ index: 0, spoolPath: spool, filename: "old_000.live.ts", stem: "", title: "P1", bytes: statSync(spool).size, durationSec: 1, confirmed: false }],
      updatedAt: Date.now(),
    }); // no `sealed` field
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts[0]?.confirmed).toBe(false);
    expect(existsSync(spool)).toBe(true);
    expect(u.events).toEqual([]);
  }, 30_000);

  it("issue #581: old state without `sealed` + a missing spool still blocks (never silently dropped)", async () => {
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true,
      parts: [{ index: 0, spoolPath: join(dir, "gone_000.live.ts"), filename: "gone_000.live.ts", stem: "", title: "P1", bytes: 1, durationSec: 1, confirmed: false }],
      updatedAt: Date.now(),
    }); // no `sealed`
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok).toBe(false);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts.length).toBe(1);
  }, 30_000);

  it("issue #581: the keep-set and live gate both see an open-time placeholder (spoolPathsToKeep / livePumpHasUnconfirmed)", () => {
    const spool = join(dir, "keep_000.live.ts");
    writeFileSync(spool, "bytes");
    const statePath = livePumpStatePath(dir, "sm");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "sm", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      parts: [{ index: 0, spoolPath: spool, filename: "keep_000.live.ts", stem: "", title: "P1", bytes: 0, durationSec: 0, confirmed: false, sealed: false }],
      updatedAt: 1,
    });
    const st = readLivePumpState(statePath)!;
    expect(spoolPathsToKeep(st)).toEqual([spool]);
    expect(livePumpHasUnconfirmed(statePath)).toBe(true);
  });

it.each(["none", "full"] as const)("[%s] a finalize that ignores abort: the run returns after budget+grace, reports it, and the result is never touched afterwards", async (spoolMode) => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const ac = new AbortController();
    // 对照值要离阈值足够远：实现正确时 ~200(budget)+1500(grace)=1700ms 就返回；
    // 若实现退化成「一直等完成」，这里会变成 5000ms。阈值取中间(3000)才对慢机有余量、又抓得住退化。
    const COMPLETE_DELAY_MS = 5_000;
    const u = fakeUpos({ completeDelayMs: (n) => (n === 1 ? COMPLETE_DELAY_MS : 0), completeIgnoresAbort: (n) => n === 1 });
    const t = setInterval(() => { if (u.events.includes("complete-start 1")) { ac.abort(); clearInterval(t); } }, 5);
    const logs: string[] = [];
    const alerts: string[] = [];
    const t0 = Date.now();
    let r;
    try {
      r = await runLivePump(baseOpts(u, { spoolMode, signal: ac.signal, log: (m) => logs.push(m), onAlert: (m) => alerts.push(m), finalizeBudgetMs: 200, autoRetryUpload: false }));
    } finally { clearInterval(t); }
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(logs.join("\n")).toContain("停止后收尾超时");
    const snap = JSON.stringify(r);
    const archiveAtReturn = [...u.archive];
    const snapshotFiles = (): Array<[string, Buffer]> => readdirSync(dir).filter((name) =>
      name.endsWith(".ts") || join(dir, name) === livePumpStatePath(dir, "sm"),
    ).sort().map((name) => [name, readFileSync(join(dir, name))]);
    const filesAtReturn = snapshotFiles();
    if (spoolMode === "full") {
      expect(filesAtReturn.some(([name]) => join(dir, name) === livePumpStatePath(dir, "sm"))).toBe(true);
    }
    await new Promise((res) => setTimeout(res, COMPLETE_DELAY_MS + 200)); // the uncancellable request now finishes
    expect(JSON.stringify(r)).toBe(snap);
    expect(u.archive).toEqual(archiveAtReturn); // nothing was submitted after the run returned
    expect(snapshotFiles()).toEqual(filesAtReturn);
    if (spoolMode === "none") {
      expect(r.ok).toBe(false);
      expect(r.lostParts).toBeGreaterThanOrEqual(1);
      expect(alerts.join("\n")).toContain("丢失");
    } else {
      const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
      const unconfirmed = st.parts.filter((p) => !p.confirmed);
      expect(unconfirmed.length).toBeGreaterThanOrEqual(1);
      for (const p of unconfirmed) expect(existsSync(p.spoolPath)).toBe(true);
    }
  }, 30_000);


});
