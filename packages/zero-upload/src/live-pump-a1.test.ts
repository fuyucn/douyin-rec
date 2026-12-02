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

  it.each(["none", "full"] as const)("[%s] one connection yields many parts: 1 spawn, bytes conserved, strictly ordered submit, no state flip", async (spoolMode) => {
    const input = tsStream({ gops: 24 });
    const ff = installFakeFfmpeg(input, { chunkEvery: 1500 });
    const u = fakeUpos();
    const logs: string[] = [];
    const r = await runLivePump(baseOpts(u, { spoolMode, log: (m) => logs.push(m) }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(ff.spawns).toBe(1);
    const n = r.segments.length;
    expect(n).toBeGreaterThanOrEqual(3);
    // The archive holds the parts in cut order.
    expect(u.archive).toEqual(Array.from({ length: n }, (_, i) => `p${i + 1}`));
    // Byte conservation: parts minus the PAT/PMT head prepended after each cut == ffmpeg stdout.
    const parts = Array.from({ length: n }, (_, i) => u.uploaded(i + 1));
    const rebuilt = Buffer.concat(parts.map((p, i) => (i === 0 ? p : p.subarray(HEAD))));
    expect(rebuilt.equals(input)).toBe(true);
    // Every later part starts with PAT/PMT and then a video keyframe (decodable on its own).
    for (let i = 1; i < n; i++) {
      expect(parts[i]!.readUInt8(1) & 0x1f).toBe(0); // PAT pid 0
      expect(keyframeAt(parts[i]!, HEAD)).toBe(true);
    }
    // Recording state never flips between parts.
    expect(logs.filter((l) => l === "[状态] 录制中")).toHaveLength(1);
    expect(logs.filter((l) => l === "[状态] 等待开播")).toHaveLength(1);
    expect(logs.filter((l) => l === "[状态] 分P已确认")).toHaveLength(n);
    // Part duration comes from PTS: every full part spans about the 400ms threshold.
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.every((p) => p.confirmed)).toBe(true);
    expect(st.parts[0]!.durationSec).toBeGreaterThanOrEqual(0.4);
    if (spoolMode === "none") expect(readdirSync(dir).filter((f) => f.endsWith(".ts"))).toEqual([]);
  }, 30_000);

  it("part indexes are allocated at the cut and submit strictly in index order when completes finish out of order", async () => {
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 1500 });
    let releaseFirst!: () => void;
    const firstComplete = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const u = fakeUpos({ beforeComplete: (n) => n === 1 ? firstComplete : Promise.resolve() });
    const sealed: number[] = [];
    const running = runLivePump(baseOpts(u, {
      spoolMode: "full",
      reporter: {
        event: (e) => { if (e.kind === "part_sealed" && e.part !== undefined) sealed.push(e.part); },
        progress: () => {},
      },
    }));
    try {
      await vi.waitFor(() => expect(sealed).toContain(1));
      // Capture and durable sealing continue while the first delivery remains blocked.
      const pending = readLivePumpState(livePumpStatePath(dir, "sm"))!.parts;
      expect(pending.map((p) => p.index)).toEqual(pending.map((_, i) => i));
      expect(pending.slice(0, 2).every((p) => p.sealed !== false && p.bytes > 0)).toBe(true);
      expect(pending.every((p) => !p.confirmed)).toBe(true);
      expect(u.events.filter((e) => e.startsWith("submit ") || e.startsWith("complete-start ") && e !== "complete-start 1")).toEqual([]);
    } finally {
      releaseFirst();
      await running;
    }
    const r = await running;
    expect(r.ok, r.error ?? "").toBe(true);
    const submits = u.events.filter((e) => e.startsWith("submit "));
    expect(submits).toHaveLength(r.segments.length);
    submits.forEach((e, i) => expect(e).toBe(`submit ${Array.from({ length: i + 1 }, (_, k) => `p${k + 1}`).join(",")}`));
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.map((p) => p.index)).toEqual(st.parts.map((_, i) => i));
  }, 30_000);

  it("the next part's preupload is prefetched before the cut (no wait at the switch)", async () => {
    // One frame (4 packets) per read, paced: the cut at ~500ms is preceded by the 80% prefetch.
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(u.events.indexOf("preupload 2")).toBeGreaterThan(-1);
    expect(u.events.indexOf("preupload 2")).toBeLessThan(u.events.indexOf("complete 1"));
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] a failing background complete stops ffmpeg and returns the error (never swallowed)", async (spoolMode) => {
    const ff = installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos({ failComplete: (n) => n >= 2 });
    const logs: string[] = [];
    const r = await runLivePump(baseOpts(u, { spoolMode, log: (m) => logs.push(m), autoRetryUpload: false }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("complete");
    expect(r.segments.some((x) => x.stem === "p1")).toBe(true);
    expect(ff.kills).toContain("SIGKILL");
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    if (spoolMode === "full") {
      // Same shape as before: the part's spool is the recoverable copy, recorded as unconfirmed.
      const bad = st.parts.find((p) => !p.confirmed);
      expect(bad, JSON.stringify(st.parts)).toBeTruthy();
      expect(existsSync(bad!.spoolPath)).toBe(true);
    } else {
      expect(st.parts.every((p) => p.confirmed)).toBe(true);
    }
  }, 30_000);

  it("zero-disk: upload falling behind is a hard error (part lost), not a silent degrade", async () => {
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 1500 });
    const u = fakeUpos({ putDelayMs: () => 30 });
    const r = await runLivePump(baseOpts(u, { queueCapacity: 1 }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe(ZERO_DISK_PART_LOST);
  }, 30_000);

  it("full spool: backpressure degrades one part to a whole-file re-upload and the run continues", async () => {
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 1500 });
    const u = fakeUpos({ putDelayMs: () => 5 });
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", queueCapacity: 1 }));
    expect(r.ok, r.error ?? "").toBe(true);
    // issue #574: 回退的原因不再是「readChunk 恰好抛错」这种偶然,而是背压截断本身被
    // overflowNow() 判为不可 complete(整文件回退);且该 UPOS 会话半截泄漏的事实保留。
    const degraded = r.segments.filter((x) => x.usedFileFallback);
    expect(degraded.length).toBeGreaterThan(0);
    expect(degraded.every((x) => (x.degradedReason ?? "").includes("队列已满"))).toBe(true);
    expect(degraded.some((x) => x.backpressured && x.sessionLeaked)).toBe(true);
    // S5: 每一段的两个字节口径一致(没有少传却被确认的分 P)。
    expect(r.segments.every((x) => x.bytes === x.spooled)).toBe(true);
    expect(u.archive.length).toBe(r.segments.length);
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] drain stops ffmpeg at the next cut; the part in flight finishes and is submitted", async (spoolMode) => {
    const ff = installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos();
    const drain = new AbortController();
    const logs: string[] = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode, drainSignal: drain.signal, log: (m) => logs.push(m),
      onPartConfirmed: ({ count }) => { if (count === 1) drain.abort(); },
    }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(ff.spawns).toBe(1);
    expect(ff.kills).toContain("SIGKILL");
    expect(r.segments.length).toBeGreaterThanOrEqual(2);
    expect(r.segments.length).toBeLessThan(10); // stopped long before the 40-GOP stream ended
    expect(u.archive).toEqual(r.segments.map((_, i) => `p${i + 1}`));
    expect(logs.some((m) => m.includes("已排空"))).toBe(true);
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] stop (abort) after parts landed ends ok with those parts in the archive", async (spoolMode) => {
    const ff = installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const u = fakeUpos();
    const ac = new AbortController();
    const r = await runLivePump(baseOpts(u, {
      spoolMode, signal: ac.signal,
      onPartConfirmed: ({ count }) => { if (count === 1) ac.abort(); },
    }));
    expect(ff.spawns).toBe(1);
    expect(ff.kills).toContain("SIGKILL");
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.segments.some((x) => x.stem)).toBe(true);
    expect(u.archive[0]).toBe("p1");
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] stall seals the current part and recovers on a new connection (new ffmpeg)", async (spoolMode) => {
    const ff = installFakeFfmpeg(tsStream({ gops: 10 }), { chunkEvery: 1500, holdOpen: (i) => i === 0 });
    const u = fakeUpos();
    const logs: string[] = [];
    const events: Array<{ kind: string; part?: number }> = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode, stallTimeoutMs: 40, recoverWindowMs: 3_000, idlePollMs: 10, maxSegments: 0,
      log: (m) => logs.push(m),
      reporter: { event: (e) => events.push({ kind: e.kind, ...(e.part !== undefined ? { part: e.part } : {}) }), progress: () => {} },
    }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(ff.spawns).toBeGreaterThanOrEqual(2);
    expect(logs).toContain("[状态] 录制停滞");
    expect(logs.filter((l) => l === "[状态] 录制中").length).toBe(ff.spawns); // once per connection
    expect(u.archive.length).toBe(r.segments.length);
    expect(r.segments.length).toBeGreaterThanOrEqual(2);
    // After a part is confirmed the pump polls for a broadcast before the next connection. The
    // timeline must say "waiting", not the last part's `submitting`, or the console reads as
    // "still submitting" for the whole stall-recovery window (issue: room page kept showing live).
    const confirmed = events.findIndex((e) => e.kind === "part_confirmed");
    const waitingAfter = events.findIndex((e, i) => i > confirmed && e.kind === "waiting");
    expect(confirmed).toBeGreaterThanOrEqual(0);
    expect(waitingAfter, "a waiting event must follow part_confirmed before the next connection").toBeGreaterThan(confirmed);
    // The next connection's `live` event follows that waiting.
    const liveAfter = events.findIndex((e, i) => i > waitingAfter && e.kind === "live");
    expect(liveAfter).toBeGreaterThan(waitingAfter);
  }, 30_000);

  it("maxSegments counts parts, not connections", async () => {
    const ff = installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 2 });
    const u = fakeUpos();
    const r = await runLivePump(baseOpts(u, { maxSegments: 2 }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.segments).toHaveLength(2);
    expect(ff.spawns).toBe(1);
  }, 30_000);

  // ── review fixes (#452 follow-up) ───────────────────────────────────────────────────────────────
  it.each(["none", "full"] as const)("[%s] SIGTERM while an earlier part is finalizing does not kill it: it completes and is submitted", async (spoolMode) => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const ac = new AbortController();
    const u = fakeUpos({ putDelayMs: (n) => n === 1 ? 30 : 0, completeDelayMs: () => 100 });
    // Stop after sealing, while byte transfer still owns its cancellation listener.
    let sealedBeforeComplete = false;
    const logs: string[] = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode, signal: ac.signal, log: (m) => logs.push(m), finalizeBudgetMs: 5_000,
      reporter: {
        event: (e) => {
          if (e.kind !== "part_sealed" || e.part !== 0) return;
          sealedBeforeComplete = !u.events.includes("complete-start 1");
          ac.abort();
        },
        progress: () => {},
      },
    }));
    expect(sealedBeforeComplete).toBe(true);
    expect(ac.signal.aborted).toBe(true);
    expect(u.events).toContain("complete 1");
    expect(u.archive[0]).toBe("p1");
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.segments.some((x) => x.stem === "p1")).toBe(true);
  }, 30_000);

  it.each(["none", "full"] as const)("[%s] after a stop, unfinished sealed parts are cut off within the finalize budget (full: recoverable, none: reported lost)", async (spoolMode) => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const ac = new AbortController();
    // Part 1's complete would take far longer than the budget.
    const u = fakeUpos({ completeDelayMs: (n) => (n === 1 ? 20_000 : 0) });
    const t = setInterval(() => { if (u.events.includes("complete-start 1")) { ac.abort(); clearInterval(t); } }, 5);
    const logs: string[] = [];
    const t0 = Date.now();
    let r;
    try {
      r = await runLivePump(baseOpts(u, { spoolMode, signal: ac.signal, log: (m) => logs.push(m), finalizeBudgetMs: 300, autoRetryUpload: false }));
    } finally { clearInterval(t); }
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(logs.join("\n")).toContain("仍有");
    const st = readLivePumpState(livePumpStatePath(dir, "sm"));
    if (spoolMode === "full") {
      const unconfirmed = st!.parts.filter((p) => !p.confirmed);
      expect(unconfirmed.length).toBeGreaterThanOrEqual(1);
      for (const p of unconfirmed) expect(existsSync(p.spoolPath)).toBe(true);
      expect(r.ok, r.error ?? "").toBe(true);
    } else {
      expect(logs.join("\n")).toMatch(/无本地副本/);
      // Video was lost to the stop: this must not read as a clean stop.
      expect(r.ok).toBe(false);
    }
  }, 30_000);


  it("the finalize budget runs from the stop signal: a slow ffmpeg teardown counts against it", async () => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3, closeDelayMs: 700 });
    const ac = new AbortController();
    const u = fakeUpos({ completeDelayMs: (n) => (n === 1 ? 20_000 : 0) });
    let abortedAt = 0;
    const t = setInterval(() => { if (u.events.includes("complete-start 1")) { abortedAt = Date.now(); ac.abort(); clearInterval(t); } }, 5);
    try {
      await runLivePump(baseOpts(u, { spoolMode: "full", signal: ac.signal, finalizeBudgetMs: 900, autoRetryUpload: false }));
    } finally { clearInterval(t); }
    // Teardown (700ms) + a budget that only started after it (900ms) would be >= 1600ms.
    expect(Date.now() - abortedAt).toBeLessThan(1_300);
  }, 30_000);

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

  it.each(["none"] as const)("[%s] a run that delivered parts stays ok with its bvid when a stop loses the part being recorded (lostParts + alert)", async (spoolMode) => {
    // Part 1 (16 frames), then 8 frames of part 2 and the stream stalls: the stop finds a real part recording.
    installFakeFfmpeg(tsStream({ gops: 6 }), { chunkEvery: 752, holdOpen: true });
    const ac = new AbortController();
    const u = fakeUpos();
    const alerts: string[] = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode, signal: ac.signal, onAlert: (m) => alerts.push(m),
      onPartConfirmed: ({ count }) => { if (count === 1) ac.abort(); },
    }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.bvid).toBe("BILIfake1");
    expect(r.outcome).toBe("uploaded");
    expect(r.lostParts).toBeGreaterThanOrEqual(1);
    expect(alerts.join("\n")).toContain("丢失");
  }, 30_000);



  it("a gap spool that cannot be renamed keeps its recovery row on the normal finalize path and alerts", async () => {
    installFakeFfmpeg(tsStream({ gops: 24 }), { chunkEvery: 752, delayMs: 3 });
    const sub = join(dir, "sub");
    const u = fakeUpos();
    const alerts: string[] = [];
    let r;
    try {
      r = await runLivePump(baseOpts(u, {
        spoolMode: "full", maxSegments: 1, onAlert: (m) => alerts.push(m), autoRetryUpload: false,
        spoolName: (seg: number) => `sub/g${seg}.live.ts`,
        // The rename happens right after this scan: make the directory read-only first.
        scanDtsGap: async (path: string) => { chmodSync(dirname(path), 0o555); return { streamIndex: 0, fromSec: 1, toSec: 9000 }; },
      }));
    } finally { chmodSync(sub, 0o755); }
    expect(r.ok).toBe(false);
    expect(alerts.join("\n")).toMatch(/无法改名/);
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.map((p) => p.index)).toEqual([0]);
    expect(existsSync(st.parts[0]!.spoolPath)).toBe(true);
  }, 30_000);

  it("a recovery row whose spool is gone but whose .held-gap sibling exists is treated as held, not as a blocker", async () => {
    const [good] = seedRecovered(["h1.live.ts"]) as [string];
    // Part 0 was renamed to .held-gap, but the crash happened before its row was dropped.
    const gone = join(dir, "h0.live.ts");
    writeFileSync(join(dir, "h0.live.held-gap.ts"), tsStream({ gops: 2 }));
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    writeLivePumpState(livePumpStatePath(dir, "sm"), { ...st, parts: [{ ...st.parts[0]!, index: 0, spoolPath: gone, filename: "h0.live.ts", stem: "" }, { ...st.parts[0]!, index: 1, spoolPath: good }] });
    const u = fakeUpos();
    const alerts: string[] = [];
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }), onAlert: (m) => alerts.push(m) }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(alerts.join("\n")).toMatch(/扣留/);
    expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts.map((p) => p.index)).toEqual([1]);
    expect(u.archive).toHaveLength(1);
  }, 30_000);

  it("a held spool that cannot be renamed keeps its row (the only copy stays referenced) and alerts", async () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const spool = join(sub, "r0.live.ts");
    writeFileSync(spool, tsStream({ gops: 6 }));
    const laterSpool = join(dir, "r1.live.ts");
    writeFileSync(laterSpool, tsStream({ gops: 8 }));
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true, bvid: "BILIfake1", aid: 7,
      parts: [
        { index: 0, spoolPath: spool, filename: "r0.live.ts", stem: "", title: "P1", bytes: statSync(spool).size, durationSec: 1, confirmed: false },
      ],
      updatedAt: Date.now(),
    });
    const u = fakeUpos();
    const alerts: string[] = [];
    let scanning = false;
    let releaseScan = () => {};
    const scan = new Promise<void>((resolve) => { releaseScan = resolve; });
    const session = new LivePumpSession(baseOpts(u, {
      onAlert: (m) => alerts.push(m),
      scanDtsGap: async () => {
        scanning = true;
        await scan;
        return { streamIndex: 0, fromSec: 1, toSec: 9000 };
      },
    }));
    chmodSync(sub, 0o555); // Rename inside it fails.
    const recovery = session.resubmitUnconfirmedPart();
    try {
      await vi.waitFor(() => expect(scanning).toBe(true), { timeout: 1000, interval: 5 });
      expect(session.noteUnconfirmedPart({
        index: 1, spoolPath: laterSpool, title: "P2", bytes: statSync(laterSpool).size,
        durationSec: 2, stem: "later", sealed: true, validated: true,
      }).ok).toBe(true);
      const originalRows = readLivePumpState(livePumpStatePath(dir, "sm"))!.parts;
      releaseScan();
      const r = await recovery;
      expect(r.ok).toBe(false);
      expect(alerts.join("\n")).toMatch(/无法改名/);
      expect(existsSync(spool)).toBe(true);
      expect(readLivePumpState(livePumpStatePath(dir, "sm"))!.parts).toEqual(originalRows);
      expect(session.parts).toEqual(originalRows);
      expect(existsSync(laterSpool)).toBe(true);
      expect(u.preuploadCalls).toBe(0);
    } finally {
      releaseScan();
      try { await recovery; } finally { chmodSync(sub, 0o755); }
    }
  }, 30_000);

  it("recovering a pending append keeps the pending stem on the existing row", async () => {
    const [sp] = seedRecovered(["m0.live.ts"]) as [string];
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      ...st,
      pending: { kind: "append", partIndex: 0, stem: "p9", title: "P1", bytes: statSync(sp).size, durationSec: 1, spoolPath: sp },
    });
    const u = fakeUpos({ initialArchive: ["p9"] });
    const r = await runLivePump(baseOpts(u, { spoolMode: "full", fetch: async () => ({ living: false }) }));
    expect(r.ok, r.error ?? "").toBe(true);
    const row = readLivePumpState(livePumpStatePath(dir, "sm"))!.parts[0]!;
    expect(row.confirmed).toBe(true);
    expect(row.stem).toBe("p9");
  }, 30_000);

  it("recovered spools go through the same gate as a fresh part: a dts-gap spool is held (alert, not submitted), the clean ones are resubmitted in order", async () => {
    const [s0, s1, s2] = seedRecovered(["s0.live.ts", "s1.live.ts", "s2.live.ts"]) as [string, string, string];
    const u = fakeUpos();
    const alerts: string[] = [];
    const r = await runLivePump(baseOpts(u, {
      spoolMode: "full", fetch: async () => ({ living: false }), onAlert: (m) => alerts.push(m),
      scanDtsGap: async (path: string) => (path.includes("s0.live") ? { streamIndex: 0, fromSec: 1, toSec: 9000 } : null),
    }));
    expect(r.ok, r.error ?? "").toBe(true);
    expect(existsSync(s0)).toBe(false);
    expect(existsSync(join(dir, "s0.held-gap.ts")) || existsSync(join(dir, "s0.live.held-gap.ts"))).toBe(true);
    expect(alerts.join("\n")).toMatch(/时间戳跳变/);
    expect(u.archive).toHaveLength(2);
    const st = readLivePumpState(livePumpStatePath(dir, "sm"))!;
    expect(st.parts.map((p) => p.index)).toEqual([1, 2]);
    expect(st.parts.every((p) => p.confirmed)).toBe(true);
    void s1; void s2;
  }, 30_000);












  // ── issue #581: 当前正在录制的分 P 在 open 时就要进 WAL ─────────────────────────────
  // A SIGKILL / OOM / power loss bypasses every JS handler, so the current part is never sealed
  // and noteSealed never runs. Pre-fix: no row in the state, the spool is an unreferenced orphan
  // (swept after the grace period), restart recovery does not adopt it, and the archive is
  // permanently missing that part. plans/039 B14 measured exactly this on a real child process.
  // The fix (review F12) writes a confirmed:false row at openPart, so the existing keep-set /
  // liveGate / nextPartIndex / resubmitAllUnconfirmed all take effect without a schema change.
  // This test asserts the FIXED behaviour and therefore FAILS if the fix is removed.










it("a run that delivered part 1 and lost part 2 to the finalize cut-off is still ok with its bvid", async () => {
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const ac = new AbortController();
    const u = fakeUpos({ completeDelayMs: (n) => (n === 2 ? 2_500 : 0), completeIgnoresAbort: (n) => n === 2 });
    const t = setInterval(() => { if (u.events.includes("complete-start 2")) { ac.abort(); clearInterval(t); } }, 5);
    const alerts: string[] = [];
    let r;
    try {
      r = await runLivePump(baseOpts(u, { spoolMode: "none", signal: ac.signal, onAlert: (m) => alerts.push(m), finalizeBudgetMs: 200 }));
    } finally { clearInterval(t); }
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.bvid).toBe("BILIfake1");
    expect(r.lostParts).toBeGreaterThanOrEqual(1);
    expect(r.segments.some((x) => x.stem === "p1")).toBe(true);
    expect(alerts.join("\n")).toContain("丢失");
    await new Promise((res) => setTimeout(res, 2_800));
  }, 30_000);

it("a resumed run that delivered nothing itself and loses its only part is not ok (inherited confirmed rows do not count as delivered)", async () => {
    writeLivePumpState(livePumpStatePath(dir, "sm"), {
      schemaVersion: 1, room: "sm", createdAt: Date.now(), title: "t", tid: 21, tag: "x", private: true, bvid: "BILIfake1", aid: 7,
      parts: [{ index: 0, spoolPath: join(dir, "old.live.ts"), filename: "old.live.ts", stem: "old", title: "P1", bytes: 1, durationSec: 1, confirmed: true, proof: "observed", nativeKey: "old", observedAt: Date.now() }],
      updatedAt: Date.now(),
    });
    installFakeFfmpeg(tsStream({ gops: 40 }), { chunkEvery: 752, delayMs: 3 });
    const ac = new AbortController();
    const u = fakeUpos({ initialArchive: ["old"], completeDelayMs: (n) => (n === 1 ? 2_500 : 0), completeIgnoresAbort: (n) => n === 1 });
    const t = setInterval(() => { if (u.events.includes("complete-start 1")) { ac.abort(); clearInterval(t); } }, 5);
    let r;
    try {
      r = await runLivePump(baseOpts(u, { spoolMode: "none", signal: ac.signal, finalizeBudgetMs: 200 }));
    } finally { clearInterval(t); }
    expect(r.ok).toBe(false);
    expect(r.lostParts).toBeGreaterThanOrEqual(1);
    expect(r.outcome).toBeUndefined();
    await new Promise((res) => setTimeout(res, 2_800));
  }, 30_000);
});
