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

describe("T-221 spool-mode continuation", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-t221-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  interface FakeOpts {
    /** `complete` answers OK:0 for this 1-based session number. */
    failComplete?: (n: number) => boolean;
    /** The studio create/edit answers code 406 (the production rate-limit failure, T-219). */
    rateLimitedSubmit?: boolean;
    initialArchive?: string[];
  }
  /** Minimal UPOS + studio fake (session numbers come from the upos path). */
  function makeFake(opts: FakeOpts = {}) {
    let preuploadCalls = 0;
    const events: string[] = [];
    const submitAttempts: string[][] = [];
    const sessions = new Map<number, Array<{ partNumber: number; body: Buffer }>>();
    let archive: string[] = [...(opts.initialArchive ?? [])];
    const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
    const sessionOf = (u: URL): number => Number(/p(\d+)\.ts/.exec(u.pathname)?.[1] ?? 0);
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const m = (init?.method ?? "GET").toUpperCase();
      if (u.pathname === "/preupload") {
        preuploadCalls++;
        const n = sessionOf(u) || preuploadCalls;
        return json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${n}.ts` });
      }
      if (m === "POST" && u.searchParams.has("uploads")) return json({ upload_id: `uid-${sessionOf(u)}` });
      if (m === "PUT") {
        const n = sessionOf(u);
        const list = sessions.get(n) ?? [];
        list.push({ partNumber: Number(u.searchParams.get("partNumber")), body: Buffer.from(init!.body as ArrayBuffer) });
        sessions.set(n, list);
        return new Response("", { status: 200 });
      }
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) {
        const n = sessionOf(u);
        if (opts.failComplete?.(n)) { events.push(`complete-fail ${n}`); return json({ OK: 0, message: "complete boom" }); }
        events.push(`complete ${n}`);
        return json({ OK: 1, key: `b/p${n}.ts` });
      }
      if (u.pathname === "/x/vu/web/add/v3" || u.pathname === "/x/vu/web/edit") {
        const body = JSON.parse(String(init!.body)) as { videos: Array<{ filename: string }> };
        submitAttempts.push(body.videos.map((v) => v.filename));
        if (opts.rateLimitedSubmit) { events.push("submit-406"); return json({ code: 406, message: "too fast" }); }
        archive = body.videos.map((v) => v.filename);
        events.push(`submit ${archive.join(",")}`);
        return json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } });
      }
      if (u.pathname === "/x/vupre/web/archive/view") {
        return json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: archive.map((f, i) => ({ cid: i + 1, filename: f })) } });
      }
      if (u.pathname === "/x/web/archives") return json({ code: 0, data: { arc_audits: [] } });
      return json({ code: 0, data: {} });
    }) as unknown as typeof fetch;
    return { fake, events, submitAttempts, get preuploadCalls() { return preuploadCalls; }, archive };
  }

  const seedState = (parts: Array<{ index: number; spoolPath: string; confirmed?: boolean; sealed?: boolean; validated?: boolean }>, extra: Partial<Record<string, unknown>> = {}): string => {
    const statePath = livePumpStatePath(dir, "t221");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "t221", createdAt: 1, title: "t", tid: 21, tag: "x", private: true, updatedAt: Date.now(),
      parts: parts.map((p) => ({
        index: p.index, spoolPath: p.spoolPath, filename: p.spoolPath.split("/").pop()!,
        stem: `stem${p.index}`, title: "P" + (p.index + 1), bytes: 3, durationSec: 2, confirmed: p.confirmed ?? false,
        // T-221 (sol P1-2): the positive gate marker is REQUIRED for a deliverable row. An
        // open-time placeholder (sealed:false) never has one — that is exactly the crash window.
        ...(p.sealed === false || p.validated === false ? {} : { validated: true }),
        ...(p.sealed === false ? { sealed: false as const } : {}),
      })),
      ...extra,
    } as never);
    return statePath;
  };

  const spoolPathOf = (index: number): string => join(dir, `${String.fromCharCode(97 + index)}_000.live.ts`);

  it("submit failure mid-run retains protected intent and keeps later parts spooled without queue ownership", async () => {
    // Session 1's studio submit hits the real production failure (406 rate limit): the run must
    // keep recording without submitting successors. The pending owner and both spools survive;
    // an upload-pending result is not permission for a different queue to repost them.
    const f = makeFake({ rateLimitedSubmit: true });
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const alerts: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 2, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null,
      onAlert: (m) => alerts.push(m), log: () => {},
    });
    expect(r.segments[1]?.uploadError).toBeUndefined();
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    // Bilibili contact stops after failure: part 1's session plus its already-fired prefetch
    // for part 2 — no further preuploads, and no successful studio submit afterwards.
    expect(f.preuploadCalls).toBe(2);
    expect(f.events.filter((e) => e.startsWith("submit-406")).length).toBeGreaterThan(0);
    expect(f.events.some((e) => e.startsWith("submit "))).toBe(false);
    const statePath = livePumpStatePath(dir, "t221");
    const st = readLivePumpState(statePath);
    expect(st?.parts).toHaveLength(2);
    expect(st?.parts[0]?.confirmed).toBe(false);
    expect(st?.parts[0]?.sealed).not.toBe(false);
    expect(st?.parts[1]?.sealed).not.toBe(false);
    expect(st?.submissionProofVersion).toBe(1);
    expect(st?.pending).toMatchObject({
      kind: "create", partIndex: 0, submissionState: "intent",
      stem: "p1", spoolPath: st?.parts[0]?.spoolPath,
    });
    expect(f.submitAttempts.length).toBeGreaterThan(0);
    for (const videos of f.submitAttempts) expect(videos).toEqual([st?.pending?.stem]);
    expect(st?.queueManaged).toBeUndefined();
    expect(st?.parts.every((p) => !p.confirmed)).toBe(true);
    expect(st?.parts.every((p) => p.proof === undefined)).toBe(true);
    expect(r.segments[0]?.uploadError).toBeTruthy();
    expect(readConfirmedJournal(statePath).size).toBe(0);
    // Both spools remain with the original owner until the pending native identity is observed.
    expect(st?.parts.every((p) => existsSync(p.spoolPath))).toBe(true);
    expect(spoolPathsToKeep(st)).toContain(st?.pending?.spoolPath);
    expect(alerts.some((m) => m.includes("改为落盘"))).toBe(true);
  }, 30_000);

  it("spool submit mode records sealed parts without any Bilibili contact", async () => {
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const stop = new AbortController();
    let scans = 0;
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 2, submit: true, spoolMode: "full", quality: "origin",
      submitMode: "spool", signal: stop.signal, finalizeBudgetMs: 0,
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60,
      scanDtsGap: async () => {
        if (++scans === 2) {
          stop.abort();
          // The active tail may still pass validation during the bounded stop grace.
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return null;
      }, log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.uploadPending, JSON.stringify(r)).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    expect(f.preuploadCalls).toBe(0);
    const statePath = livePumpStatePath(dir, "t221");
    const st = readLivePumpState(statePath);
    expect(st?.parts).toHaveLength(2);
    expect(st?.parts.every((p) => p.sealed !== false && !p.confirmed)).toBe(true);
    expect(stop.signal.aborted).toBe(true);
    expect(st?.parts.every((p) => p.validated === true)).toBe(true);
    expect(readConfirmedJournal(statePath).size).toBe(0);
    expect(st?.parts.every((p) => existsSync(p.spoolPath))).toBe(true);
  }, 30_000);

  it("the disk watermark hard-stops a spool-only run before the first part opens", async () => {
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK * 5, 0x5a));
    // Below the watermark from the very start: nothing may be recorded (a part that cannot be
    // delivered must not be started), the run is a plain failure, and the alert carries the reason.
    const lowStat = { bsize: 512, frsize: 512, blocks: 100n, bfree: 1n, bavail: 1n, files: 100n, ffree: 1n } as unknown as ReturnType<typeof import("node:fs").statfsSync>;
    const alerts: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 5, submit: true, spoolMode: "full", quality: "origin",
      submitMode: "spool", statfsImpl: (() => lowStat) as unknown as typeof import("node:fs").statfsSync,
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null,
      onAlert: (m) => alerts.push(m), log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.error ?? "").toContain("低于水位");
    expect(r.uploadPending).toBeUndefined();
    const st = readLivePumpState(livePumpStatePath(dir, "t221"));
    expect(st?.parts ?? []).toHaveLength(0);
    expect(alerts.some((m) => m.includes("低于水位"))).toBe(true);
  }, 30_000);

  it("historical journal ACKs remain unmerged while capture continues at the next reserved index", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    writeFileSync(spoolPathOf(1), "bbb");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }, { index: 1, spoolPath: spoolPathOf(1) }], { queueManaged: true });
    appendConfirmedJournal(statePath, { index: 0, bv: "BV1", at: 1, createdAt: 1 });
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      log: () => {},
    });
    expect(r.uploadPending, JSON.stringify(r)).toBe(true);
    expect(f.preuploadCalls).toBe(0);
    const st = readLivePumpState(statePath);
    expect(st?.parts[0]?.confirmed).toBe(false);
    expect(st?.parts[1]?.confirmed).toBe(false);
    expect(st?.parts).toHaveLength(3);
    expect(st?.parts[2]?.index).toBe(2);
    expect(st?.parts[2] ? existsSync(st.parts[2].spoolPath) : false).toBe(true);
    expect(st?.bvid).toBeUndefined();
    expect(st?.queueManaged).toBe(true);
    expect(readConfirmedJournal(statePath).size).toBe(1);
  }, 30_000);

  it("sol P1-1: journal separator decision is fail-closed when the tail cannot be inspected", () => {
    // The reader skips empty lines, so an extra separator is harmless while a MISSING one glues
    // the next valid record onto a torn tail and loses it. Only a PROVEN trailing newline on a
    // non-empty journal lets us skip it; anything unknown must write one.
    expect(needsConfirmedJournalSeparator(undefined)).toBe(true); // fstat/open/read failed
    expect(needsConfirmedJournalSeparator({ size: 5, lastByte: undefined })).toBe(true); // short read
    expect(needsConfirmedJournalSeparator({ size: 5, lastByte: 0x31 })).toBe(true); // torn tail
    expect(needsConfirmedJournalSeparator({ size: 5, lastByte: 0x0a })).toBe(false); // proven newline
    expect(needsConfirmedJournalSeparator({ size: 0, lastByte: undefined })).toBe(false); // empty file
  });

  it("sol P1-2: a torn unterminated journal tail cannot swallow the next confirmation", async () => {
    // A short write followed by a failed write (or a crash between writes) leaves an incomplete
    // JSON line with NO trailing newline. Appending straight after it glues the next valid JSON
    // onto the same line: the reader skips both, yet append/fsync returns ok and the chained
    // cleanup deletes the spool — the state would show this part unconfirmed forever. The single
    // writer must terminate that tail first so the NEW record is readable.
    const statePath = livePumpStatePath(dir, "t221");
    seedState([], { createdAt: 1 });
    const journal = `${statePath}.confirmed`;
    const good = { index: 0, bv: "BV1", at: 1, createdAt: 1 };
    const torn = JSON.stringify({ index: 1, bv: "BV2", at: 2, createdAt: 1 }).slice(0, 18);
    writeFileSync(journal, JSON.stringify(good) + "\n" + torn);
    expect(readConfirmedJournal(statePath, 1).has(0)).toBe(true);
    expect(readConfirmedJournal(statePath, 1).has(2)).toBe(false);

    appendConfirmedJournal(statePath, { index: 2, bv: "BV3", at: 3, createdAt: 1 });

    const after = readConfirmedJournal(statePath, 1);
    expect(after.get(0)?.bv).toBe("BV1"); // the earlier complete record survives
    expect(after.get(2)?.bv).toBe("BV3"); // the NEW confirmation is readable
    expect(readFileSync(journal, "utf-8").endsWith("\n")).toBe(true);

    // A complete record that merely lacked its newline must also survive (no gratuitous split).
    writeFileSync(journal, JSON.stringify(good));
    appendConfirmedJournal(statePath, { index: 3, bv: "BV4", at: 4, createdAt: 1 });
    const after2 = readConfirmedJournal(statePath, 1);
    expect(after2.get(0)?.bv).toBe("BV1");
    expect(after2.get(3)?.bv).toBe("BV4");
  });

  it("journal entries from another session never confirm this session's parts", async () => {
    // Same path, same indexes, previous broadcast: the journal must be session-scoped
    // (createdAt), or a rolled-over session's confirmations would skip the new parts' enqueue
    // and delete their spools (review P1).
    writeFileSync(spoolPathOf(0), "aaa");
    writeFileSync(spoolPathOf(1), "bbb");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }, { index: 1, spoolPath: spoolPathOf(1) }], { queueManaged: true });
    appendConfirmedJournal(statePath, { index: 0, bv: "BVold", at: 1, createdAt: 999 });
    appendConfirmedJournal(statePath, { index: 1, bv: "BVold", at: 1, createdAt: 999 });
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    // The stale journal did NOT settle this session: spool mode stays on, parts stay unconfirmed,
    // the state never adopts the old bv.
    expect(r.uploadPending).toBe(true);
    expect(f.preuploadCalls).toBe(0);
    const st = readLivePumpState(statePath);
    expect(st?.parts.every((p) => !p.confirmed)).toBe(true);
    expect(st?.bvid).toBeUndefined();
  }, 30_000);

  it("the watermark firing mid-run ends via the pending path (sealed parts enqueue), not a bare failure", async () => {
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const lowStat = { bsize: 512, frsize: 512, blocks: 100n, bfree: 1n, bavail: 1n, files: 100n, ffree: 1n } as unknown as ReturnType<typeof import("node:fs").statfsSync>;
    const okStat = { bsize: 4096, frsize: 4096, blocks: 10_000_000n, bfree: 9_000_000n, bavail: 9_000_000n, files: 1000n, ffree: 900n } as unknown as ReturnType<typeof import("node:fs").statfsSync>;
    let statfsCalls = 0;
    // Call 1: the pre-first-part gate (plenty of room). From call 2 on (the first cut) the disk
    // is "full": the run must latch the stop, end via run-end, and exit 75 with the sealed part.
    const statfsImpl = (): ReturnType<typeof import("node:fs").statfsSync> => (++statfsCalls === 1 ? okStat : lowStat) as ReturnType<typeof import("node:fs").statfsSync>;
    const alerts: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 5, submit: true, spoolMode: "full", quality: "origin",
      submitMode: "spool", statfsImpl: statfsImpl as unknown as typeof import("node:fs").statfsSync,
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null,
      onAlert: (m) => alerts.push(m), log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.uploadPending, JSON.stringify(r)).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    const st = readLivePumpState(livePumpStatePath(dir, "t221"));
    expect(st?.parts).toHaveLength(1);
    expect(st?.parts[0]?.sealed).not.toBe(false);
    expect(alerts.some((m) => m.includes("低于水位"))).toBe(true);
  }, 30_000);

  it("submitMode spool with zero-disk is refused (nothing to defer)", async () => {
    await expect(runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, submit: true, spoolMode: "none", quality: "origin", submitMode: "spool",
      fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
    })).rejects.toThrow(/spoolMode/);
  });

  it("a legacy SIGKILL-mid-part row is held without startup promotion while new capture continues", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    writeFileSync(spoolPathOf(1), "bbb");
    const statePath = seedState([
      { index: 0, spoolPath: spoolPathOf(0), sealed: false },
      { index: 1, spoolPath: spoolPathOf(1) },
    ], { queueManaged: true });
    {
      const st0 = readLivePumpState(statePath)!;
      writeLivePumpState(statePath, { ...st0, parts: st0.parts.map((p) => p.index === 1 ? { ...p, validated: undefined } : p) });
    }
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(r.uploadPending).toBe(true);
    const st = readLivePumpState(statePath);
    expect(st?.parts[0]?.sealed).toBe(false);
    expect(st?.parts[0]?.bytes).toBe(3);
    expect(st?.parts[0]?.durationSec).toBe(2);
    expect(st?.parts[0]?.validated).toBeUndefined();
    expect(st?.parts[1]?.validated).toBeUndefined();
    expect(st?.parts[1]?.sealed).not.toBe(false);
    expect(st?.parts).toHaveLength(3);
    expect(st?.parts[2]?.index).toBe(2);
    expect(f.preuploadCalls).toBe(0);
    expect(readFileSync(spoolPathOf(0), "utf-8")).toBe("aaa");
    expect(readFileSync(spoolPathOf(1), "utf-8")).toBe("bbb");
  }, 30_000);

  it("sol P1-1: local gate verdict is explicit, independent of a simultaneous transport error", async () => {
    // The old code sniffed `uploadError` strings. A chunk PUT failure AND a failed local probe
    // on the same part made the string look transport-only, cleared the finding and returned a
    // zero duration — a corrupt file could then be enqueued and its spool cleaned up. The
    // explicit flag and a positive duration gate close that intersection.
    const spool = join(dir, "v.ts");
    writeFileSync(spool, "intact-bytes");
    const opts = {
      session: undefined, line: "txa",
      fileName: "v.ts", spoolPath: spool, spoolMode: "full" as const, cookiesPath: COOKIES,
      scanDtsGap: async () => null, keepSpool: true, submit: false as const,
    };
    // finalizeRecordedPart mutates `rec` in place, so every case needs a FRESH object.
    const transport = () => ({
      sealedBy: "cut", spooledBytes: 12, chunksUploaded: 2, streamedBytes: 12, exit: { code: 0 },
      uploadError: "chunk 3 PUT failed: boom",
    } as unknown as Parameters<typeof finalizeRecordedPart>[0]["rec"]);
    const r1 = await finalizeRecordedPart({ ...opts, rec: transport(), probeDuration: async () => 30 });
    expect(r1.uploadError).toBeUndefined();
    expect(r1.spoolDurationSec).toBe(30);
    expect(r1.localValidationFailed).toBeUndefined();

    // Local finding alone (probe unreadable) still survives.
    const r2 = await finalizeRecordedPart({
      ...opts,
      rec: { ...transport(), uploadError: undefined } as Parameters<typeof finalizeRecordedPart>[0]["rec"],
      probeDuration: async () => { throw new Error("no ts"); },
    });
    expect(r2.uploadError ?? "").toContain("产物自检失败");
    expect(r2.localValidationFailed).toBe(true);
    expect(r2.spoolDurationSec).toBe(0);

    // THE INTERSECTION: transport error ALREADY present + probe returns 0. The transport string
    // must not hide the local finding, and no caller may treat this as a deliverable part.
    const r3 = await finalizeRecordedPart({ ...opts, rec: transport(), probeDuration: async () => 0 });
    expect(r3.localValidationFailed).toBe(true);
    expect(r3.spoolDurationSec).toBe(0);
    expect(r3.uploadError ?? "").toContain("chunk 3 PUT failed");
    expect(r3.uploadError ?? "").toContain("产物自检失败");

    // ... and the same intersection with a THROWN probe.
    const r4 = await finalizeRecordedPart({
      ...opts, rec: transport(),
      probeDuration: async () => { throw new Error("ffprobe exploded"); },
    });
    expect(r4.localValidationFailed).toBe(true);
    expect(r4.spoolDurationSec).toBe(0);
    expect(r4.uploadError ?? "").toContain("产物自检失败");

    // The declared-size overflow is an explicit flag too: a transport error plus an oversized
    // spool must still be refused (the sink's old `??=` could not record this reason at all).
    const r5 = await finalizeRecordedPart({
      ...opts,
      rec: { ...transport(), sizeOverflow: true } as Parameters<typeof finalizeRecordedPart>[0]["rec"],
      probeDuration: async () => 30,
    });
    expect(r5.localValidationFailed).toBe(true);
    expect(r5.uploadError ?? "").toContain("chunk 3 PUT failed");

    // A truncated spool with a valid probe is still a local failure.
    const r6 = await finalizeRecordedPart({
      ...opts,
      rec: { ...transport(), spoolIncomplete: true } as Parameters<typeof finalizeRecordedPart>[0]["rec"],
      probeDuration: async () => 30,
    });
    expect(r6.localValidationFailed).toBe(true);
  }, 30_000);

  it("sol P1-1: a REAL oversized sink sets sizeOverflow and segmentResultOf propagates it", async () => {
    // The earlier test injected `sizeOverflow: true` into `rec`, so reverting either the sink's
    // assignment OR segmentResultOf's propagation would still leave it green. Drive the real
    // write path: a spool larger than the UPOS-declared cap must surface both flags.
    const spool = join(dir, "overflow.ts");
    const sink = new PartSink({
      sizeCap: 4, spoolPath: spool, spoolMode: "full", queueCapacity: 64,
      fetchImpl: makeFetch().fake,
    });
    sink.write(Buffer.from("abcdefghij"));
    sink.seal();
    const sr = await sink.finished;
    expect(sr.sizeOverflow).toBe(true);
    expect(sr.uploadError ?? "").toContain("超出声明大小");
    const seg = segmentResultOf(
      { tsDiscontinuities: 0 } as unknown as Parameters<typeof segmentResultOf>[0],
      sr,
      { code: 0 } as unknown as Parameters<typeof segmentResultOf>[2],
    );
    expect(seg.sizeOverflow).toBe(true);
    expect(seg.uploadError ?? "").toContain("超出声明大小");
  }, 30_000);

  it("sol P1-1: a DTS scan that throws is a failed local gate in spool mode", async () => {
    const spool = join(dir, "v.ts");
    writeFileSync(spool, "intact-bytes");
    const opts = {
      session: undefined, line: "txa", fileName: "v.ts", spoolPath: spool,
      spoolMode: "full" as const, cookiesPath: COOKIES, keepSpool: true, submit: false as const,
      probeDuration: async () => 30,
      scanDtsGap: async () => { throw new Error("ffprobe dts exploded"); },
    };
    const rec = () => ({
      sealedBy: "cut", spooledBytes: 12, chunksUploaded: 2, streamedBytes: 12, exit: { code: 0 },
      uploadError: "chunk 3 PUT failed: boom",
    } as unknown as Parameters<typeof finalizeRecordedPart>[0]["rec"]);
    const r = await finalizeRecordedPart({ ...opts, rec: rec() });
    expect(r.localValidationFailed).toBe(true);
    expect(r.uploadError ?? "").toContain("chunk 3 PUT failed");
  }, 30_000);

  it("sol P1-1: an unjudgeable DTS scan (undefined) is a failed local gate, not a pass", async () => {
    // Production `ffprobeDtsGap()` returns null for clean, a gap object for a real jump, and
    // undefined when it COULD NOT judge (timeout / non-zero exit / no scannable packets). A
    // successful duration probe plus an indeterminate scan must never be marked validated,
    // especially when a transport error is also present (the old string sniff could hide it).
    const spool = join(dir, "v.ts");
    writeFileSync(spool, "intact-bytes");
    const base = {
      session: undefined, line: "txa", fileName: "v.ts", spoolPath: spool,
      spoolMode: "full" as const, cookiesPath: COOKIES, keepSpool: true, submit: false as const,
      probeDuration: async () => 30,
      scanDtsGap: async () => undefined as null | undefined,
    };
    const rec = () => ({
      sealedBy: "cut", spooledBytes: 12, chunksUploaded: 2, streamedBytes: 12, exit: { code: 0 },
      uploadError: "chunk 3 PUT failed: boom",
    } as unknown as Parameters<typeof finalizeRecordedPart>[0]["rec"]);
    const r = await finalizeRecordedPart({ ...base, rec: rec() });
    expect(r.localValidationFailed).toBe(true);
    expect(r.spoolDurationSec).toBe(30); // the probe DID succeed; the DTS verdict is what fails
    // The transport string is preserved (it is real), but the AUTHORITATIVE verdict is the
    // explicit flag — no string sniffing, no clearing the local finding.
    expect(r.uploadError ?? "").toContain("chunk 3 PUT failed");
    expect(r.localValidationFailed).toBe(true);

    // Only `null` is a pass: the same file with a clean scan is deliverable.
    const clean = await finalizeRecordedPart({
      ...base, scanDtsGap: async () => null,
      rec: { ...rec(), uploadError: undefined } as Parameters<typeof finalizeRecordedPart>[0]["rec"],
    });
    expect(clean.localValidationFailed).toBeUndefined();
    expect(clean.spoolDurationSec).toBe(30);
    expect(clean.uploadError).toBeUndefined();
  }, 30_000);

  it("legacy quarantine does not invent a validation verdict from an unjudgeable DTS scan", async () => {
    writeFileSync(spoolPathOf(0), "sealed-but-never-probed");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0), validated: false }], { queueManaged: true, bvid: "BV1" });
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => undefined, log: () => {},
    });
    const st = readLivePumpState(statePath);
    expect(st?.parts[0]?.validated).toBeUndefined();
    expect(st?.parts[0]?.spoolIncomplete).toBeUndefined();
    expect(st?.parts[0]?.confirmed).toBe(false);
    expect(existsSync(spoolPathOf(0))).toBe(true);
  }, 30_000);

  it("a truncated crash row stays needs-manual even when a probe reads a duration", async () => {
    // Review F1: sealed:false + spoolIncomplete must never be promoted — a truncated TS can
    // still carry a positive duration, and promoting it would enqueue garbage.
    writeFileSync(spoolPathOf(0), "truncated-but-probeable");
    const statePath = seedState([
      { index: 0, spoolPath: spoolPathOf(0), sealed: false },
    ], { queueManaged: true });
    {
      const st0 = readLivePumpState(statePath)!;
      writeLivePumpState(statePath, { ...st0, parts: st0.parts.map((p) => p.index === 0 ? { ...p, spoolIncomplete: true } : p) });
    }
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    const st = readLivePumpState(statePath);
    expect(st?.parts[0]?.spoolIncomplete).toBe(true);
    expect(st?.parts[0]?.durationSec).toBe(2); // the seed's declared duration: NOT the probe's 60
  }, 30_000);

  it("deliveryDeferred alone (no queue rows yet) keeps the next run in spool mode", async () => {
    // Review F5: a mid-run handoff whose enqueue produced zero rows must not lose the intent —
    // the next run keeps recording (spool mode) instead of direct recovery.
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { deliveryDeferred: true });
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(r.uploadPending).toBe(true);
    expect(f.preuploadCalls).toBe(0);
    const st = readLivePumpState(statePath);
    expect(st?.deliveryDeferred).toBe(true);
    expect(st?.parts).toHaveLength(2);
  }, 30_000);

  it("a startup low watermark with undelivered parts hands them off instead of bare-failing", async () => {
    // Review F6: below-watermark at startup + undelivered spools → the pending shape (the CLI
    // enqueues), never a bare failure that would strand the only copies.
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true });
    const lowStat = { bsize: 512, frsize: 512, blocks: 100n, bfree: 1n, bavail: 1n, files: 100n, ffree: 1n } as unknown as ReturnType<typeof import("node:fs").statfsSync>;
    const alerts: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      submitMode: "spool", statfsImpl: (() => lowStat) as unknown as typeof import("node:fs").statfsSync,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null,
      onAlert: (m) => alerts.push(m), log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBe(true);
    expect(r.error).toBe("queued uploads pending");
    expect(alerts.some((m) => m.includes("低于水位"))).toBe(true);
    expect(existsSync(spoolPathOf(0))).toBe(true);
  }, 30_000);

  it("a fully journal-settled legacy session cannot authorize a new native append", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true });
    appendConfirmedJournal(statePath, { index: 0, bv: "BILIfake1", at: 1, createdAt: 1 });
    const f = makeFake({ initialArchive: ["stem0"] });
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("queued uploads pending");
    expect(r.uploadPending).toBe(true);
    expect(f.preuploadCalls).toBe(0);
    expect(f.submitAttempts).toEqual([]);
    const st = readLivePumpState(statePath);
    expect(st?.bvid).toBeUndefined();
    expect(st?.parts.map((p) => p.confirmed)).toEqual([false, false]);
    expect(st?.queueManaged).toBe(true);
    expect(existsSync(spoolPathOf(0))).toBe(true);
    expect(st?.parts[0]?.proof).toBeUndefined();
    expect(st?.parts[1]?.proof).toBeUndefined();
    expect(st?.parts[1]?.observedAt).toBeUndefined();
    expect(st?.pending).toBeUndefined();
    expect(readConfirmedJournal(statePath).size).toBe(1);
    expect(st?.parts).toHaveLength(2);
    expect(st?.parts.every((part) => existsSync(part.spoolPath))).toBe(true);
  }, 30_000);

  it("crash after sealing and timed-out validation preserve the recovery boundary", async () => {
    // A timed-out finalizer must leave the same recovery boundary as a crash, even if it
    // eventually returns a readable duration or a DTS gap. Cover both delivery owners.
    for (const delayed of ["spool-probe", "spool-scan", "direct-scan"] as const) {
      const spoolDir = join(dir, delayed);
      mkdirSync(spoolDir);
      installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
      const stop = new AbortController();
      const f = makeFake();
      let release!: () => void;
      let entered!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const logs: string[] = [];
      const alerts: string[] = [];
      const reports: unknown[] = [];
      let scans = 0;
      const running = runLivePump({
        cookiesPath: COOKIES, room: "t221", spoolDir, title: "t", tid: 21, tag: "x", private: true,
        sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
        ...(delayed === "direct-scan" ? {} : { submitMode: "spool" as const }),
        signal: stop.signal, finalizeBudgetMs: 0, autoRetryUpload: false,
        fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
        probeDuration: async () => {
          if (delayed === "spool-probe") { entered(); await held; }
          return 60;
        },
        scanDtsGap: async () => {
          scans++;
          if (delayed === "spool-probe") return null;
          entered();
          await held;
          return { streamIndex: 0, fromSec: 1, toSec: 100, gapSec: 99 };
        },
        log: (message) => logs.push(message), onAlert: (message) => alerts.push(message),
        reporter: { event: (event) => reports.push(event), progress: (progress) => reports.push(progress) },
      });
      try {
        await started;
        const stoppedAt = Date.now();
        stop.abort();
        const result = await running;
        expect(Date.now() - stoppedAt).toBeLessThan(4_000);
        expect(logs.join("\n")).toContain("停止后收尾超时");
        const statePath = livePumpStatePath(spoolDir, "t221");
        const state = readLivePumpState(statePath);
        expect(state?.parts).toHaveLength(1);
        expect(state?.parts[0]?.validated).toBeUndefined();
        expect(existsSync(state!.parts[0]!.spoolPath)).toBe(true);
        const files = (): Array<[string, Buffer]> => readdirSync(spoolDir).sort()
          .map((name) => [name, readFileSync(join(spoolDir, name))]);
        const filesAtReturn = files();
        const effects = () => JSON.stringify({ result, logs, alerts, reports, requests: f.events });
        const effectsAtReturn = effects();
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(files(), delayed).toEqual(filesAtReturn);
        expect(effects(), delayed).toBe(effectsAtReturn);
        if (delayed === "spool-probe") expect(scans).toBe(0);
      } finally {
        release();
        stop.abort();
        await running;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    writeFileSync(spoolPathOf(0), "sealed-but-never-probed");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0), validated: false }], { queueManaged: true, bvid: "BV1" });
    const f = makeFake();
    installFakeFfmpeg(Buffer.alloc(CHUNK, 0x5a));
    await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxMs: 100, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      fetchImpl: f.fake, fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      probeDuration: async () => 0, scanDtsGap: async () => null, log: () => {},
    });
    const st = readLivePumpState(statePath);
    expect(st?.parts[0]?.validated).toBeUndefined();
    expect(st?.parts[0]?.spoolIncomplete).toBeUndefined();
    expect(st?.parts[0]?.confirmed).toBe(false);
    expect(existsSync(spoolPathOf(0))).toBe(true);
  }, 30_000);

  it("an offline legacy backlog stays manual without revalidation or invoking a stale owned callback", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    writeFileSync(spoolPathOf(1), "bbb");
    const statePath = seedState([
      { index: 0, spoolPath: spoolPathOf(0) },
      { index: 1, spoolPath: spoolPathOf(1), validated: false }, // crash-time new part
    ], { queueManaged: true, bvid: "BV1" });
    const handoffs: string[] = [];
    let polls = 0;
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      waitForBroadcast: true, idlePollMs: 1,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: false }), sleep: async () => {},
      shouldStop: () => ++polls >= 3,
      onHandoff: (p) => { handoffs.push(p); return { status: "owned" as const }; },
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(handoffs).toEqual([]);
    expect(readLivePumpState(statePath)?.parts[1]?.validated).toBeUndefined();
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBeUndefined();
    expect(r.outcome).not.toBe("idle");
    expect(r.error).toContain("manual review");
  }, 30_000);

  it("a SIGUSR2 drain preserves a manual legacy hold without waiting for a prohibited callback", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true, bvid: "BV1" });
    const drain = new AbortController();
    const handoffs: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      waitForBroadcast: true, idlePollMs: 1, drainSignal: drain.signal,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: false }),
      sleep: async () => { drain.abort(); },
      onHandoff: (p) => { handoffs.push(p); return { status: "owned" as const }; },
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(handoffs).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBeUndefined();
    expect(r.outcome).not.toBe("idle");
    expect(r.error).toContain("manual review");
    expect(readLivePumpState(statePath)?.queueManaged).toBe(true);
  }, 30_000);

  it("a legacy hold never invokes a retryable adapter or disguises the hold as queue ownership", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true, bvid: "BV1" });
    const alerts: string[] = [];
    let polls = 0;
    let handoffs = 0;
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      waitForBroadcast: true, idlePollMs: 1,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: false }),
      sleep: async () => { polls++; }, shouldStop: () => polls >= 3,
      onHandoff: () => { handoffs++; return { status: "retryable" as const, detail: "sqlite is locked" }; },
      onAlert: (m) => alerts.push(m),
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(handoffs).toBe(0);
    expect(polls).toBeGreaterThan(0);
    expect(r.ok).toBe(false);
    expect(r.uploadPending).toBeUndefined();
    expect(r.outcome).not.toBe("idle");
    expect(r.error).toContain("manual review");
    expect(r.statePath).toBe(statePath);
    expect(existsSync(spoolPathOf(0))).toBe(true); // spool + intent preserved
    expect(alerts.some((m) => m.includes("sqlite is locked"))).toBe(false);
    expect(alerts.some((m) => m.includes("Live delivery handoff blocked; manual review required"))).toBe(true);
  }, 30_000);

  it("a legacy hold never calls a throwing adapter or reports its error as retryable", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true, bvid: "BV1" });
    const onHandoff = vi.fn(async () => { throw new Error("cookies unreadable"); });
    let polls = 0;
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      waitForBroadcast: true, idlePollMs: 1,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: false }),
      sleep: async () => { polls++; }, shouldStop: () => polls >= 3,
      onHandoff,
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(onHandoff).not.toHaveBeenCalled();
    expect(polls).toBeGreaterThan(0);
    expect(r.uploadPending).toBeUndefined();
    expect(r.error).toContain("manual review");
  }, 30_000);

  it("sol P1-4: a human-blocked handoff keeps recording wait but never claims delivery", async () => {
    writeFileSync(spoolPathOf(0), "aaa");
    const statePath = seedState([{ index: 0, spoolPath: spoolPathOf(0) }], { queueManaged: true, bvid: "BV1" });
    const alerts: string[] = [];
    let polls = 0;
    let handoffs = 0;
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "t221", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: CHUNK, maxSegments: 1, submit: true, spoolMode: "full", quality: "origin",
      waitForBroadcast: true, idlePollMs: 1,
      fetchImpl: makeFake().fake, fetch: async () => ({ living: false }),
      sleep: async () => { polls++; }, shouldStop: () => polls >= 3,
      onHandoff: () => { handoffs++; return { status: "blocked" as const, detail: "needs-manual row" }; },
      onAlert: (m) => alerts.push(m),
      probeDuration: async () => 60, scanDtsGap: async () => null, log: () => {},
    });
    expect(handoffs).toBe(0);
    expect(polls).toBeGreaterThan(0); // the T-221 recording wait still runs
    expect(r.uploadPending).toBeUndefined();
    expect(r.error).toContain("manual review");
    expect(r.outcome).not.toBe("idle");
    expect(existsSync(spoolPathOf(0))).toBe(true);
    expect(alerts.some((m) => m.includes("Live delivery handoff blocked; manual review required"))).toBe(true);
    expect(readLivePumpState(statePath)?.parts[0]?.confirmed).toBe(false);
  }, 30_000);
});

describe("buildPipeFfmpegArgs", () => {
  it("stdout mpegts + 无 -fs(分 P 由 TsCutter 在关键帧切)+ 不滚动分段", () => {
    const args = buildPipeFfmpegArgs({ url: "https://live.douyin.com/x.flv", headers: { Referer: "https://live.douyin.com/" } });
    expect(args.at(-1)).toBe("-");
    // 容器是 mpegts:管道(非 seekable)上可写音轨,且 -fs 强杀后仍读得出时长
    // (matroska 两个都不行,实测 62002)。于是不需要 remux,可以边录边传。
    expect(args).toContain("mpegts");
    // 一个连接一个 ffmpeg:分 P 大小由我们在 TS 关键帧处切,ffmpeg 不能再按 -fs 到点退出。
    expect(args).not.toContain("-fs");
    // 没有 segment muxer —— 切分在我们这一侧,不靠 -segment_time 滚动。
    expect(args).not.toContain("segment");
    expect(args).not.toContain("-segment_time");
  });

  it("-reconnect* 必须排在 -i 之前(input 选项;late 会被当成 output 选项)", () => {
    const args = buildPipeFfmpegArgs({ url: "https://x/live.flv" });
    // ffmpeg 对这些参数按出现位置解析:放 -i 之后报 `Option reconnect not found`
    // 并 exit 1。真实直播里被忽略过,所以必须用测试钉住顺序。
    const iAt = args.indexOf("-i");
    let lastReconnect = -1;
    args.forEach((a, i) => { if (a.startsWith("-reconnect")) lastReconnect = i; });
    expect(lastReconnect).toBeGreaterThanOrEqual(0);
    expect(lastReconnect).toBeLessThan(iAt);
  });

  it("本地文件源不加 -reconnect(它们只属于 http protocol)", () => {
    const args = buildPipeFfmpegArgs({ url: "/tmp/recordings/x.ts" });
    expect(args.some((a) => a.startsWith("-reconnect"))).toBe(false);
    expect(args).toContain("-i");
  });

  it("保留全流(含音轨):换 mpegts 后管道上不再需要丢音轨", () => {
    // matroska 在非 seekable 输出上写不了 AAC
    // ("Error parsing AAC extradata...",exit 1),所以才曾被迫 `-map 0:v`。
    // mpegts 没这个限制,音轨保留。
    const args = buildPipeFfmpegArgs({ url: "https://x/live.flv" });
    expect(hasPair(args, "-map", "0")).toBe(true);
    expect(hasPair(args, "-map", "0:v")).toBe(false);
  });

  it("FLV URL 加 live_flv(排在 -i 之前);HLS 与本地文件不加", () => {
    const flv = buildPipeFfmpegArgs({ url: "https://x/live.flv?k=1" });
    expect(hasPair(flv, "-f", "live_flv")).toBe(true);
    expect(flv.indexOf("live_flv")).toBeLessThan(flv.indexOf("-i"));
    // 输出封装 `-f mpegts` 仍在 -i 之后,不能被输入侧选项顶掉。
    expect(hasPair(flv, "-f", "mpegts")).toBe(true);
    const hls = buildPipeFfmpegArgs({ url: "https://x/live.m3u8" });
    expect(hls).not.toContain("live_flv");
    const local = buildPipeFfmpegArgs({ url: "/tmp/x.flv" });
    expect(local).not.toContain("live_flv");
  });

  it("日志级别为 warning,时间戳不连续警告才会到达计数器", () => {
    const args = buildPipeFfmpegArgs({ url: "https://x/live.flv" });
    expect(hasPair(args, "-loglevel", "warning")).toBe(true);
  });

  it("HTTP 头只去 HTTP 流,且 UA/Referer 用专属 flag", () => {
    const args = buildPipeFfmpegArgs({ url: "https://x/live.flv", headers: { "User-Agent": "UA", Referer: "R", Cookie: "c=1" } });
    expect(hasPair(args, "-user_agent", "UA")).toBe(true);
    expect(hasPair(args, "-referer", "R")).toBe(true);
    expect(hasPair(args, "-headers", "Cookie: c=1\r\n")).toBe(true);
  });
});

describe("alignFileSize", () => {
  it("向上对齐 10 MiB,0 原样返回", () => {
    expect(alignFileSize(1)).toBe(10 * 1024 * 1024);
    expect(alignFileSize(10 * 1024 * 1024)).toBe(10 * 1024 * 1024);
    expect(alignFileSize(10 * 1024 * 1024 + 1)).toBe(20 * 1024 * 1024);
  });

  it("测试档 100MiB 与生产默认 1.5GiB 都是 10MiB 对齐值", () => {
    expect(alignFileSize(100 * 1024 * 1024)).toBe(100 * 1024 * 1024);
    expect(DEFAULT_SEGMENT_CAP % (10 * 1024 * 1024)).toBe(0);
    expect(alignFileSize(0)).toBe(0);
    // ⚠️ 钉住这个回归:1.5 GiB = 153.6 × 10MiB,**不是**对齐值;
    // 若有人把默认值改回裸 1.5*1024**3,UPOS 尾块会是碎块 → 整段回退文件上传。
    expect(Math.floor(1.5 * 1024 * 1024 * 1024 / (10 * 1024 * 1024)) * 10 * 1024 * 1024)
      .not.toBe(1.5 * 1024 * 1024 * 1024);
    expect(DEFAULT_SEGMENT_CAP).toBe(alignFileSize(1.5 * 1024 * 1024 * 1024));
    expect(DEFAULT_SEGMENT_CAP).toBe(1540 * 1024 * 1024);
  });
});

describe("恢复窗口只属于当前停滞", () => {
  it("normal progress clears the previous deadline; another stall starts a fresh one", () => {
    expect(recoveryDeadlineAfterPart("cap", 1000, 500)).toBeUndefined();
    expect(recoveryDeadlineAfterPart("stalled", 1000, 500)).toBe(1500);
  });
});

describe("双阈值结算:字节兜底 与 时长,谁先到算一 P", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-seal-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  // Duration is now measured on the stream's video PTS (the cutter cuts on a keyframe), not on the
  // wall clock, so these cases feed a synthetic TS: 20 GOPs × 4 frames × 33.3ms ≈ 2.7s of media.
  const media = (gops = 20): Buffer => tsStream({ gops });

  it("时长先到 → 只用已入队的满块收尾(少传合法,不补零)", async () => {
    const data = media();
    const cap = CHUNK * 1000; // 远大于数据量:字节兜底不会先到
    installFakeFfmpeg(data, { chunkEvery: 4096 });
    const { fake, puts } = makeFetch();
    const r = await runSegment({
      args: ["-fake"], sizeCap: cap, spoolPath: join(dir, "dur.mkv"), session: session(), fetchImpl: fake, queueCapacity: 64,
      seal: { maxBytes: cap, maxMs: 400 },
    });
    // 已入队的块全部传出;没有补零凑够声明的块数
    expect(r.chunksUploaded).toBeGreaterThan(0);
    expect(r.chunksUploaded).toBeLessThan(Math.ceil(data.length / CHUNK));
    expect(puts.length).toBe(r.chunksUploaded);
    expect(r.streamedBytes).toBe(puts.reduce((a, p) => a + p.bytes, 0));
    // 时长结算是**正常收尾**:sealedBy 告诉调用方「到点了」,不是「流断了」。
    expect(r.sealedBy).toBe("duration");
    // 切点在关键帧:本 P 的 PTS 时长 ≥ 阈值,且不超过阈值太多(最多再多一个 GOP)。
    expect(r.ptsDurationSec).toBeGreaterThanOrEqual(0.4);
    expect(r.ptsDurationSec).toBeLessThan(0.4 + 0.14);
  });

  it("时长按视频 PTS,不按墙钟:墙钟早已超过阈值、PTS 未到 → 不结算", async () => {
    // 总媒体时长 ≈ 2.7s,阈值 5s;数据按 20ms 一块慢速吐出,墙钟远超旧的 30ms 阈值。
    installFakeFfmpeg(media(), { chunkEvery: 4096, delayMs: 20 });
    const { fake } = makeFetch();
    const cap = CHUNK * 1000;
    const r = await runSegment({
      args: ["-fake"], sizeCap: cap, spoolPath: join(dir, "wall.mkv"), session: session(), fetchImpl: fake, queueCapacity: 64,
      seal: { maxBytes: cap, maxMs: 5_000 },
    });
    expect(r.sealedBy).toBe("eof");
    expect(r.uploadError).toBeUndefined();
  });

  it("字节兜底先到 → 走原来的完整收尾路径", async () => {
    const total = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(total, 5));
    const { fake } = makeFetch();
    const r = await runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "cap.mkv"), session: session(), fetchImpl: fake,
      seal: { maxBytes: total, maxMs: 60_000 }, // 时长远未到
    });
    expect(r.chunksUploaded).toBe(3);
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
    expect(r.sealedBy).toBe("cap");
  });

  it("时长结算 + 尾块不满一块 → 尾块照发,不误判泄漏", async () => {
    // 真实直播踩过:时长到点时已入队 2 个满块、残余 4.9MB。旧逻辑要求尾块长度
    // **正好等于**声明尾块,于是把它丢掉 → 2 个块已 PUT 却没 complete → sessionLeaked，
    // 整段判失败(实测 `尾块长度不符` 后 `没有可提交的分 P`)。少传本就合法。
    const cap = CHUNK * 1000;
    installFakeFfmpeg(tsStream({ gops: 20 }), { chunkEvery: 4096 });
    const { fake, puts } = makeFetch();
    const r = await runSegment({
      args: ["-fake"], sizeCap: cap, spoolPath: join(dir, "dur-tail.mkv"), session: session(), fetchImpl: fake, queueCapacity: 64,
      seal: { maxBytes: cap, maxMs: 400 },
    });
    expect(r.sealedBy).toBe("duration");
    expect(r.chunksUploaded).toBeGreaterThan(0);
    // 每块长度 = 满块,最后一个 = 残余真实长度
    const sizes = puts.map((p) => p.bytes);
    expect(sizes.slice(0, -1).every((n) => n === CHUNK)).toBe(true);
    expect(sizes.at(-1)!).toBeGreaterThan(0);
    expect(sizes.at(-1)!).toBeLessThanOrEqual(CHUNK);
    expect(r.streamedBytes).toBe(sizes.reduce((a, b) => a + b, 0));
    // 关键:不是故障,也没有半截会话
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
  });

  it("时长结算 + 余数不足一块:尾块必须传出,否则每段丢几秒视频", async () => {
    // 真实直播踩过(cap=300MiB、maxMs=60s、~400KB/s):时长到点时入队 2 个满块,
    // 还剩 ~5.5MB。旧实现 maxChunks 用 queuedChunks(=2,尾块尚未入队) → 尾块被静默
    // 丢弃 → 每段尾部约 3 秒视频没了。spool 26.5MB vs 上传 20MB,只看块数毫无异常。
    const cap = CHUNK * 1000;
    installFakeFfmpeg(tsStream({ gops: 20 }), { chunkEvery: 1200 });
    const { fake, puts } = makeFetch();
    const r = await runSegment({
      args: ["-fake"], sizeCap: cap, spoolPath: join(dir, "dur-remainder.mkv"), session: session(), fetchImpl: fake, queueCapacity: 64,
      seal: { maxBytes: cap, maxMs: 400 },
    });
    expect(r.sealedBy).toBe("duration");
    expect(r.chunksUploaded).toBeGreaterThan(2);
    const sizes = puts.map((p) => p.bytes);
    // 除最后一块外都是满块;最后一块是真实余数(>0 且 <= chunkSize)
    expect(sizes.slice(0, -1).every((n) => n === CHUNK)).toBe(true);
    expect(sizes.at(-1)).toBeGreaterThan(0);
    expect(sizes.at(-1)).toBeLessThanOrEqual(CHUNK);
    // 上传总量必须等于 spool 实际字节,不允许"盘上比传出去的多"
    expect(r.streamedBytes).toBe(r.spooledBytes);
    expect(r.uploadError).toBeUndefined();
    expect(r.sessionLeaked).toBe(false);
  });

  it("不传 seal 时行为不变(只用字节兜底)", async () => {
    const total = CHUNK * 2;
    installFakeFfmpeg(Buffer.alloc(total, 6));
    const { fake } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "noseal.mkv"), session: session(), fetchImpl: fake });
    expect(r.chunksUploaded).toBe(2);
    expect(r.uploadError).toBeUndefined();
    expect(r.sealedBy).toBe("cap");
  });
});

describe("runLivePump must actually use the injected submitter (issue #688)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-submitter-seam-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("routes every part through the submitter instead of the legacy in-process path", async () => {
    // A driver-backed submitter must reach runLivePump; otherwise real recordings fall back to
    // the legacy in-process submission path.
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const calls: string[] = [];
    const submittedNames: string[] = [];
    const observedNames: string[] = [];
    const submitter = {
      ensureStreamedArchive: async (req: { name: string; skipFindRecent?: boolean }) => {
        calls.push("ensure:" + req.name + (req.skipFindRecent ? ":skip" : ":search"));
        submittedNames.push(req.name);
        return { ref: { targetId: "bilibili-upos", id: "BILIfake1" }, reused: false };
      },
      appendStreamedPart: async (req: { name: string }) => {
        calls.push("append:" + req.name);
        submittedNames.push(req.name);
        return { confirmed: [1], accepted: [] };
      },
      observeStreamedPart: (req: { name: string }) => { observedNames.push(req.name); },
      verify: async () => ({ ok: true, observedParts: null }),
    };
    // The bytes still travel over UPOS; only the submit endpoints prove the legacy path was used.
    const submitHits: string[] = [];
    const fake = ((input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
      if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
      if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: "b/p.ts" }));
      if (u.pathname === "/x/vu/web/add/v3" || u.pathname === "/x/vu/web/edit") {
        submitHits.push(u.pathname);
        return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      }
      if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: submittedNames.map((filename, index) => ({ cid: index + 1, filename })) } }));
      if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
      return Promise.resolve(json({ code: 0, data: {} }));
    }) as unknown as typeof fetch;
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const r = await runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "seam", spoolDir: dir, title: "seam",
      tid: 21, tag: "x", private: true, sizeCap: CHUNK, maxMs: 300, maxSegments: 1,
      quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake, submitter,
      fetch: async () => ({ living: true, url: "http://x/y.ts" }),
      sleep: async () => {},
    });
    expect(r.ok, r.error ?? "").toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]).toContain("ensure:");
    expect(calls[0]).toContain(":skip");
    // The submitter owned every submission: no studio create/edit reached the wire.
    expect(submitHits).toEqual([]);
    expect(observedNames).toEqual(submittedNames);
  }, 20_000);
});

describe("archive description survives state and reaches the create request", () => {
  it("passes desc from runLivePump options to the first studio create", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-desc-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let createBody: Record<string, unknown> | undefined;
      const fake = withSubmittedArchive(((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: "b/p.ts" }));
        if (u.pathname === "/x/vu/web/add/v3") {
          createBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
        }
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);

      installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "fi", spoolDir: dir, title: "fi",
        tid: 21, tag: "x", desc: "hub rule description", private: true,
        sizeCap: CHUNK, maxMs: 300, maxSegments: 1, quality: "origin", submit: true,
        spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: true, url: "http://x/y.ts" }),
        sleep: async () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(createBody?.desc).toBe("hub rule description");
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("已入稿的分 P 不因末段被取消而作废", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-cancel-ok-")); });
  afterEach(() => {
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it("取消的末段报 sealedBy=abort,running 层据此判定「已入稿即成功」", async () => {
    // Real run 2026-10-18: SIGTERM cut the last segment; 4 parts were already in the archive,
    // yet runLivePump reported ok:false — which made the ledger writeback and the exit code
    // throw away real uploaded parts. runLivePump reads exactly this flag.
    const ac = new AbortController();
    ac.abort();
    setSpawnForTest((() => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const events: Record<string, Array<(...a: unknown[]) => void>> = {};
      return {
        stdout, stderr,
        on: (ev: string, cb: (...a: unknown[]) => void) => { (events[ev] ??= []).push(cb); },
        kill: (sig?: string) => {
          stdout.end();
          (events.close ?? []).forEach((f) => f(null, sig ?? "SIGKILL"));
        },
      } as unknown as ChildProcessLike;
    }) as SpawnFn);
    const r = await runSegment({
      args: ["-fake"], sizeCap: 4096, spoolPath: join(dir, "c.ts"), spoolMode: "none",
      session: session(), fetchImpl: (async () => new Response("", { status: 200 })) as unknown as typeof fetch,
      signal: ac.signal,
    });
    expect(r.sealedBy).toBe("abort");
    expect(r.chunksUploaded).toBe(0);   // nothing uploaded from the cut segment
    expect(r.spooledBytes).toBe(0);
  });
});

describe("录制相位标记(TaskManager 靠它区分「等待开播」与「录制中」)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-phase-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("未开播 → 只打「等待开播」,不打「录制中」", async () => {
    const logs: string[] = [];
    await runLivePump({
      cookiesPath: join(dir, "c.json"), room: "ph1", spoolDir: dir, title: "t", tid: 21, tag: "x",
      private: true, sizeCap: 1024, maxSegments: 1, quality: "origin", submit: false,
      fetch: async () => ({ living: false }), sleep: async () => {},
      log: (m) => logs.push(m),
    });
    expect(logs).toContain("[状态] 等待开播");
    expect(logs).not.toContain("[状态] 录制中");
  });

  it("开播 → 拿到流后打「录制中」", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const logs: string[] = [];
    installFakeFfmpeg(Buffer.alloc(2048, 0x5a));
    const upos = ((input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
      if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: 1024, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
      if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      return Promise.resolve(new Response("", { status: 200 }));
    }) as unknown as typeof fetch;
    await runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "ph2", spoolDir: dir, title: "t", tid: 21, tag: "x",
      private: true, sizeCap: 1024, maxMs: 200, maxSegments: 1, quality: "origin", submit: false,
      fetchImpl: upos,
      fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
      log: (m) => logs.push(m),
    });
    expect(logs).toContain("[状态] 等待开播");
    expect(logs).toContain("[状态] 录制中");
  }, 20_000);
});

describe("outcome:区分「一场都没录到」与「分 P 都已进稿」", () => {
  /**
   * Review #280 P1. `ok:true` used to cover two very different endings: every part uploaded,
   * and nothing ever recorded (stream never acquired). The caller could not tell them apart
   * and exited 0 for both, so TaskManager read a silent no-recording as a clean stop.
   */
  const base = () => ({
    room: "oc", spoolDir: mkdtempSync(join(tmpdir(), "oc-")), cookiesPath: COOKIES,
    title: "t", tid: 21, tag: "x", private: true,
    sizeCap: 4096, maxMs: 0, maxSegments: 1, quality: "origin", submit: true, spoolMode: "none" as const,
    sleep: async () => {},
  });

  it("取不到流(未开 waitForBroadcast) → ok:true 但 outcome=no-stream", async () => {
    const r = await runLivePump({
      ...base(),
      fetch: async () => ({ living: false }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.ok).toBe(true);
    expect(r.segments).toHaveLength(0);
    expect(r.outcome).toBe("no-stream");
  });

  it("取不到流 → 留在进程内按 30s 探测,绝不自行退出(issue #308 回归)", async () => {
    // Before the fix the pump gave up after 6 failed attempts and the CLI exited 1, so the
    // scheduler restarted the task every few minutes. It must keep polling until told to stop.
    const drain = new AbortController();
    const sleeps: number[] = [];
    let calls = 0;
    const r = await runLivePump({
      ...base(),
      waitForBroadcast: true,
      drainSignal: drain.signal,
      sleep: async (ms) => { sleeps.push(ms); },
      fetch: async () => {
        calls++;
        if (calls === 12) drain.abort(); // well past the old 6-attempt give-up point
        return { living: false };
      },
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(calls).toBe(12);
    expect(r.ok).toBe(true);
    expect(r.segments).toHaveLength(0);
    expect(r.outcome).toBe("idle");
    // One probe per poll interval, never a faster backoff cadence: the pump must not raise
    // risk-control pressure above the file recorder's 30s.
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.every((ms) => ms >= 30_000)).toBe(true);
  });

  it("等待开播时收到停止信号 → 立即返回 idle(不等满轮询间隔)", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const p = runLivePump({
      ...base(),
      waitForBroadcast: true,
      signal: abort.signal,
      sleep: undefined, // real timers: only the abort can end the 30s wait
      fetch: async () => ({ living: false }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    setTimeout(() => abort.abort(), 50);
    const r = await p;
    expect(r.outcome).toBe("idle");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("#496: live without a playable URL alerts once per broadcast and re-arms after offline", async () => {
    const alerts: string[] = [];
    const drain = new AbortController();
    let calls = 0;
    const r = await runLivePump({
      ...base(), submit: false, waitForBroadcast: true, drainSignal: drain.signal,
      idlePollMs: 1, sleep: async () => {},
      fetch: async () => {
        calls++;
        if (calls <= 2) return { living: true, unplayableReason: "CDN 未就绪" };
        if (calls === 3) return { living: false, probeFailed: true }; // failed probe must NOT re-arm
        if (calls === 4) return { living: true, unplayableReason: "仍无地址" };
        if (calls === 5) return { living: false }; // confirmed offline re-arms the alert
        if (calls === 6) return { living: true, unplayableReason: "再次无地址" };
        drain.abort(); // stop arrives while the probe is in flight; no new alert may be sent
        return { living: true, unplayableReason: "不应告警" };
      },
      onAlert: (m) => alerts.push(m), log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.outcome).toBe("idle");
    expect(alerts).toHaveLength(2); // no-URL alert, failed-probe (no re-arm), offline reset, second alert, stop
    expect(alerts[0]).toContain("取不到可播放地址");
    expect(alerts[0]).toContain("CDN 未就绪");
    expect(alerts[1]).toContain("再次无地址");
  });

  it("#496: stop during an in-flight no-URL probe suppresses the alert", async () => {
    const alerts: string[] = [];
    const drain = new AbortController();
    let calls = 0;
    const r = await runLivePump({
      ...base(), submit: false, waitForBroadcast: true, drainSignal: drain.signal,
      idlePollMs: 1, sleep: async () => {},
      fetch: async () => {
        calls++;
        if (calls === 1) return { living: true, unplayableReason: "CDN 未就绪" };
        if (calls === 2) return { living: false }; // re-arm before the cancelled probe
        drain.abort();
        return { living: true, unplayableReason: "停后不应告警" };
      },
      onAlert: (m) => alerts.push(m), log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.outcome).toBe("idle");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("CDN 未就绪");
  });

  it("刚探测到开播随即断流 → 走正常退避后以 idle 收尾,不再带着已打开的稿件会话继续等(#308)", async () => {
    let calls = 0;
    const r = await runLivePump({
      ...base(),
      waitForBroadcast: true,
      fetch: async () => (++calls === 1 ? { living: true, url: "u" } : { living: false }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r).toMatchObject({ ok: true, outcome: "idle" });
    expect(calls).toBe(7); // 1 live probe + initial fetch + 5 backoff retries, then exit
  });

  it("shouldStop 在等待中生效 → idle", async () => {
    let n = 0;
    const r = await runLivePump({
      ...base(),
      waitForBroadcast: true,
      shouldStop: () => ++n > 3,
      fetch: async () => ({ living: false }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.outcome).toBe("idle");
  });

  it("ok:false 时 outcome 缺席(别让调用方把「传了几个才失败」当成「一个都没传」)", async () => {
    // Review P3: the failure message used to read "no parts uploaded" for every non-clean run,
    // including runs that had already delivered parts. `outcome` must therefore stay absent on
    // the error path so the caller can tell the two apart.
    const dir = mkdtempSync(join(tmpdir(), "oc-fail-"));
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    // 让 complete 失败 → submitPart 失败 → ok:false
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input.toString());
      const m = (init?.method ?? "GET").toUpperCase();
      if (u.pathname === "/preupload") return Promise.resolve(new Response(JSON.stringify({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }), { status: 200 }));
      if (m === "POST" && u.searchParams.has("uploads")) return Promise.resolve(new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 }));
      if (m === "PUT") return Promise.resolve(new Response("", { status: 200 }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(new Response(JSON.stringify({ OK: 1, key: "b/p.ts" }), { status: 200 }));
      // 建稿被服务端拒绝 → submitPart 返回 ok:false(整场 ok:false,但字节已传完)
      if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(new Response(JSON.stringify({ code: 21015, message: "stem rejected" }), { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }));
    }) as unknown as typeof fetch;
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const r = await runLivePump({
      room: "oc3", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      cookiesPath: join(dir, "cookies.json"),
      sizeCap: CHUNK * 2, maxMs: 300, maxSegments: 1, quality: "origin", submit: true, spoolMode: "none",
      fetchImpl, sleep: async () => {},
      fetch: async () => ({ living: true, url: "http://x/y.ts" }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.ok).toBe(false);
    expect(r.outcome).toBeUndefined(); // 关键:失败路径不冒充「一个都没传」
    expect(r.error).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("有分 P 进稿 → outcome=uploaded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-up-"));
    const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
    const fetchImpl = withSubmittedArchive(((input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input.toString());
      if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p.ts" }));
      if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
      if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: "b/p.ts" }));
      if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }));
      if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21 }, videos: [] } }));
      return Promise.resolve(json({ code: 0, data: {} }));
    }) as unknown as typeof fetch);
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a));
    const r = await runLivePump({
      room: "oc2", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      cookiesPath: COOKIES,
      sizeCap: CHUNK * 2, maxMs: 300, maxSegments: 1, quality: "origin", submit: true, spoolMode: "none",
      fetchImpl, sleep: async () => {},
      fetch: async () => ({ living: true, url: "http://x/y.ts" }),
      log: () => {},
    } as Parameters<typeof runLivePump>[0]);
    expect(r.outcome).toBe("uploaded");
    expect(r.segments.some((x) => x.stem)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  }, 20_000);
});

describe("封口信号来自进程退出而非后继段(设计约束回归)", () => {
  it("声明值被刚好填满时尾块立即入队,不需要第二段", async () => {
    // rolling 的 sealedSegmentIndices 要求 `index < maxIndex`(必须出现后继段才封口)。
    // 本模块的封口信号是「stdout EOF + 进程退出」,所以哪怕没有后继段,尾块也合法。
    const total = CHUNK * 2 + 512;
    const data = Buffer.alloc(total, 9);
    const dir = mkdtempSync(join(tmpdir(), "live-pump-tail-"));
    installFakeFfmpeg(data);
    const { fake, puts } = makeFetch();
    const r = await runSegment({ args: ["-fake"], sizeCap: total, spoolPath: join(dir, "t.mkv"), session: session(), fetchImpl: fake });
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
    expect(puts.map((p) => p.bytes)).toEqual([CHUNK, CHUNK, 512]);
    expect(r.chunksUploaded).toBe(3);
    expect(r.streamedBytes).toBe(total);
  });
});

describe("issue #579: spool 写失败/短写绝不被当完整分 P", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-579-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("F2 短写:返回值被丢弃 → 记账大于真实文件;修复后续写/判失败,记账=文件", async () => {
    const data = tsStream({ gops: 8 });
    installFakeFfmpeg(data, { delayMs: 1 });   // 逐块送:避免 stdout 一次读到全部(写入粒度太粗)
    const { fake } = makeFetch();
    // 每次「syscall」只落一半字节(ENOSPC 短写),不再推进(≤1B)时抛错:模拟写满的盘。
    const r = await runSegment({
      args: ["-fake"], sizeCap: CHUNK * 1000, spoolPath: join(dir, "short.mkv"),
      session: session(), fetchImpl: fake,
      writeSpool: (fd, buf) => {
        const n = Math.floor(buf.length / 2);
        if (n <= 0) throw new Error("ENOSPC: no space left on device");
        writeSync(fd, buf.subarray(0, n));
        return n;
      },
    });
    const onDisk = statSync(join(dir, "short.mkv")).size;
    expect(r.uploadError).toContain("spool 写失败");
    expect(r.spoolIncomplete).toBe(true);
    expect(r.spooledBytes).toBe(onDisk);          // 记账 === 真实文件,不多记
    expect(onDisk).toBeLessThan(data.length);     // 确实被截断
  });

  it("F3 抛错:不得整文件回退成「成功」,截断段带原因且 spool 保留(S3 同验)", async () => {
    const data = tsStream({ gops: 8 });
    installFakeFfmpeg(data, { delayMs: 1 });
    let written = 0;
    const { fake } = makeUploadFetch();
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "eio.ts", sizeCap: CHUNK * 1000,
      spoolDir: dir, line: "txa", fetchImpl: fake,
      probeDuration: async () => 60, scanDtsGap: async () => null,
      writeSpool: (fd, buf) => {
        if (written >= 2048) throw new Error("EIO: i/o error");   // 写了 ~2KiB 后盘坏
        writeSync(fd, buf);
        written += buf.length;
        return buf.length;
      },
    });
    // 截断段:不 complete、不整文件回退、保留 spool、原因明确
    expect(r.usedFileFallback).toBeFalsy();
    expect(r.stemOfCompleted).toBeUndefined();
    expect(r.uploadError).toContain("spool 写失败");
    expect(r.spoolIncomplete).toBe(true);
    const onDisk = statSync(join(dir, "eio.ts")).size;
    expect(r.spooledBytes).toBe(onDisk);
    // S3: 失败点之后流里的字节也丢了(apply 抛错、flush 不补回),不得伪装完整
    expect(onDisk).toBeLessThan(data.length);
  });

  it("S2: 写失败发生在 childClosed 之后(catch 条件为假、flush 无尾包)→ 完全静默,截断段照常可提交", async () => {
    const total = CHUNK * 1000;
    const data = tsStream({ gops: 40 });
    const half = Math.floor(data.length / TS_PACKET_BYTES / 2) * TS_PACKET_BYTES;
    let childClosed = false;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const events = {} as Record<string, Array<(...a: unknown[]) => void>>;
    const close = (code: number | null, signal: string | null): void => {
      for (const fn of events.close ?? []) fn(code, signal);
    };
    const proc: ChildProcessLike = {
      stdout, stderr,
      on(ev, fn) { (events[ev] ??= []).push(fn); },
      kill(sig) { stdout.end(); close(null, sig ?? "SIGKILL"); },
    };
    setSpawnForTest(() => proc);
    const { fake } = makeFetch();
    const p = runSegment({
      args: ["-fake"], sizeCap: total, spoolPath: join(dir, "s2.ts"),
      session: session(), fetchImpl: fake, queueCapacity: 64,
      writeSpool: (fd, buf) => {
        if (childClosed) throw new Error("ENOSPC: no space left on device"); // close 后仍到达的字节
        writeSync(fd, buf);
        return buf.length;
      },
    });
    stdout.write(data.subarray(0, half));                   // 正常写入
    await new Promise((r2) => setTimeout(r2, 5));
    childClosed = true;
    close(0, null);                                         // 子进程先 close(stdout 仍开着)
    stdout.write(data.subarray(half));                      // 之后的字节写失败(整包对齐,flush 无尾包)
    stdout.end();
    const r = await p;
    // 修复前:主循环 catch 条件为假、flush 不写 → readError/uploadError 全空,截断段零错误字段
    expect(r.uploadError).toContain("spool 写失败");
    expect(r.spoolIncomplete).toBe(true);
    expect(r.spooledBytes).toBe(statSync(join(dir, "s2.ts")).size);
  });

  it("P2-2: 已有降级首因(背压)时,spool 写失败原因仍追加进 uploadError 并直接告警", async () => {
    const alerts: string[] = [];
    const degraded: string[] = [];
    const { fake, puts } = makeFetch();
    let calls = 0;
    const spoolPath = join(dir, "p22.ts");
    const sink = new PartSink({
      sizeCap: CHUNK * 8, spoolPath, session: session(),
      fetchImpl: fake, queueCapacity: 1,
      onSpoolWriteFailed: (r) => alerts.push(r),
      onDegrade: (reason) => degraded.push(reason),
      writeSpool: (fd, buf) => {
        calls++;
        if (calls === 3) return writeSync(fd, buf.subarray(0, 17));
        if (calls > 3) throw new Error("EIO: i/o error");
        return writeSync(fd, buf);
      },
    });
    sink.write(Buffer.alloc(CHUNK, 1));
    sink.write(Buffer.alloc(CHUNK, 2));
    // The third write partially lands, then fails after backpressure already degraded the part.
    expect(() => sink.write(Buffer.alloc(CHUNK, 3))).toThrow(/spool 写失败/);
    expect(sink.incomplete).toBe(true);
    expect(calls).toBe(4);
    expect(() => sink.write(Buffer.alloc(CHUNK, 4))).not.toThrow();
    expect(calls).toBe(4);
    sink.seal();
    const res = await sink.finished;
    expect(res.uploadError).toContain("队列已满");
    expect(res.uploadError).toContain("spool 写失败");
    expect(res.spoolIncomplete).toBe(true);
    expect(alerts).toEqual([expect.stringContaining("spool 写失败")]);
    expect(res.degradedReason).toContain("队列已满");
    expect(degraded).toEqual([res.degradedReason]);
    expect(res.spooledBytes).toBe(CHUNK * 2 + 17);
    expect(readFileSync(spoolPath)).toEqual(Buffer.concat([
      Buffer.alloc(CHUNK, 1), Buffer.alloc(CHUNK, 2), Buffer.alloc(17, 3),
    ]));
    expect(res.spooledBytes).toBe(statSync(spoolPath).size);
    expect(puts).toEqual([{ partNumber: "1", bytes: CHUNK }]);
    expect(res.streamedBytes).toBe(CHUNK);
  });

  it("恢复路径:spoolIncomplete 的未确认分 P 拒绝自动整文件重传,需人工处理", async () => {
    const spool = join(dir, "trunc.ts");
    writeFileSync(spool, "x");
    const { fake } = makeFetch();
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "tr", spoolDir: dir,
      title: "t", tid: 21, tag: "x", private: true, fetchImpl: fake,
    });
    const note = session.noteUnconfirmedPart({ index: 0, spoolPath: spool, title: "p1", bytes: 100, durationSec: 5, spoolIncomplete: true });
    expect(note.ok).toBe(true);
    const r = await session.resubmitUnconfirmedPart();
    expect(r.ok).toBe(false);
    expect(r.error).toContain("spool 写失败被截断");
    // state 仍引用该 spool:清扫器不会删唯一副本,人工处理后手动
    const state = readLivePumpState(livePumpStatePath(dir, "tr"));
    expect(state?.parts[0]?.spoolIncomplete).toBe(true);
  });
});

describe("upload starts before ffmpeg exits", () => {
  it("first PUT happens while stdout is still open", async () => {
    const timeline: string[] = [];
    // 假上游:每个 PUT 慢 30ms 且记录时刻。
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && u.searchParams.has("uploads")) {
        timeline.push(`uploadId@${Date.now() % 100000}`);
        return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
      }
      if (method === "PUT") {
        timeline.push(`PUT${u.searchParams.get("partNumber")}@${Date.now() % 100000}`);
        await new Promise((r) => setTimeout(r, 30));
        return new Response("", { status: 200 });
      }
      return new Response("nf", { status: 404 });
    }) as unknown as typeof fetch;

    // 假 ffmpeg:每 40ms 吐 2KB,总共 ~120ms 才吐完;close 发生在其后。
    const spawn: SpawnFn = (() => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const events = {} as Record<string, Array<(...a: unknown[]) => void>>;
      const proc: ChildProcessLike = {
        stdout, stderr,
        on(ev, fn) { (events[ev] ??= []).push(fn); },
        kill() { timeline.push(`killed@${Date.now() % 100000}`); for (const f of events.close ?? []) f(null, "SIGKILL"); },
      };
      (async () => {
        // 每 5ms 吐 2KB(快于每个 PUT 的 30ms):模拟「录制比上传快」的真实情形,
        // 这样 ffmpeg 结束前至少已发出了若干块,才能观察边录边传。
        for (let i = 0; i < TOTAL; i += 2048) {
          stdout.write(Buffer.alloc(Math.min(2048, TOTAL - i), 1));
          await new Promise((r) => setTimeout(r, 40));
        }
        stdout.end();
        timeline.push(`stdout-eof@${Date.now() % 100000}`);
        await new Promise((r) => setTimeout(r, 400));
        timeline.push(`close@${Date.now() % 100000}`);
        for (const f of events.close ?? []) f(0, null);
      })();
      return proc;
    }) as SpawnFn;
    setSpawnForTest(spawn);

    const dir = mkdtempSync(join(tmpdir(), "order-"));
    const r = await runSegment({
      args: ["-fake"], sizeCap: TOTAL, spoolPath: join(dir, "o.mkv"),
      session: {
        bucket: { chunkSize: CHUNK, auth: "a", endpoint: "//h", bizId: "1", uposUri: "upos://b/o.mkv" },
        url: "https://h/b/o.mkv", fileName: "o.mkv",
      },
      fetchImpl,
    });
    rmSync(dir, { recursive: true, force: true });

    // 关键断言:第一个 PUT **开始于** stdout EOF 之前(边录边传),
    // 且最后一个 PUT 也**开始于** close 之前(ffmpeg 退出前上传就已启动)。
    // 不断言「close 在最后一个 PUT 完成之后」——上传比 ffmpeg 慢时允许 close 先到,
    // 但上传必须已经动起来(否则就退化成 rolling 的「等下一段」)。
    const firstPut = timeline.findIndex((t) => t.startsWith("PUT1@"));
    const eof = timeline.findIndex((t) => t.startsWith("stdout-eof@"));
    const close = timeline.findIndex((t) => t.startsWith("close@"));
    const lastPut = timeline.map((t) => t.slice(0, 4)).lastIndexOf("PUT6");
    expect(firstPut).toBeGreaterThanOrEqual(0);
    expect(firstPut).toBeLessThan(eof);
    expect(lastPut).toBeLessThan(close);
    expect(r.chunksUploaded).toBe(6);
    expect(r.streamedBytes).toBe(TOTAL);
  }, 20000);
});

describe("LivePumpSession: one durable archive, append as parts finish", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-session-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("quarantines legacy case before rollover without journal merge or marker clearing (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["confirmed", "journal-only", "stale unconfirmed", "empty queue marker", "empty deferred marker", "archive-only"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((history) => {
      const file = join(dir, "old.ts");
      writeFileSync(file, "old");
      utimesSync(file, new Date(1_000), new Date(1_000));
      const statePath = livePumpStatePath(dir, "r");
      const empty = history === "empty queue marker" || history === "empty deferred marker" || history === "archive-only";
      const state: LivePumpState = {
        schemaVersion: 1, room: "r", createdAt: 1, updatedAt: 1, title: "t", tid: 21, tag: "x", private: true,
        ...(history === "archive-only" ? { bvid: "BV-old", aid: 7 } : {}),
        ...(history === "empty queue marker" ? { queueManaged: true } : {}),
        ...(history === "empty deferred marker" ? { deliveryDeferred: true } : {}),
        parts: empty ? [] : [{ index: 0, spoolPath: file, filename: "old.ts", stem: "old-key", title: "P1",
          bytes: 3, durationSec: 2, confirmed: history === "confirmed" }],
      };
      writeFileSync(statePath, JSON.stringify(state));
      appendConfirmedJournal(statePath, { index: 0, bv: "BV-old", at: 2, createdAt: 1 });
      const before = readFileSync(statePath, "utf-8");
      const journal = readFileSync(statePath + ".confirmed", "utf-8");

      const checkpoint = new LivePumpCheckpoint({ cookiesPath: COOKIES, room: "r", spoolDir: dir,
        title: "new", tid: 21, tag: "x", private: true, log: () => {} });

      expect(checkpoint.hasUnconfirmed).toBe(true);
      expect(livePumpHasUnconfirmed(statePath)).toBe(true);
      expect(checkpoint.lowestUnconfirmed()?.index).toBe(empty ? undefined : 0);
      expect(checkpoint.reconcileConfirmedJournal()).toEqual({ changed: false, unconfirmedRemain: true });
      expect(checkpoint.snapshot()).toEqual(JSON.parse(before));
      expect(readFileSync(statePath, "utf-8")).toBe(before);
      expect(readFileSync(statePath + ".confirmed", "utf-8")).toBe(journal);
      expect(readFileSync(file, "utf-8")).toBe("old");
      expect(readdirSync(dir).filter(name => name.includes(".archived-"))).toEqual([]);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("refuses a wrong-room legacy state before rollover and preserves its source and journal", () => {
    const file = join(dir, "wrong-room.ts");
    writeFileSync(file, "old");
    const statePath = livePumpStatePath(dir, "r");
    const state: LivePumpState = { schemaVersion: 1, room: "other", createdAt: 1, updatedAt: 1,
      title: "old", tid: 21, tag: "x", private: true, parts: [], queueManaged: true };
    writeFileSync(statePath, JSON.stringify(state));
    appendConfirmedJournal(statePath, { index: 0, bv: "BV-old", at: 2, createdAt: 1 });
    const before = readFileSync(statePath, "utf-8");
    const journal = readFileSync(statePath + ".confirmed", "utf-8");
    expect(() => new LivePumpSession({ cookiesPath: COOKIES, room: "r", spoolDir: dir,
      title: "new", tid: 21, tag: "x", private: true, log: () => {} })).toThrow(/room mismatch/);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    expect(readFileSync(statePath + ".confirmed", "utf-8")).toBe(journal);
    expect(readFileSync(file, "utf-8")).toBe("old");
    expect(readdirSync(dir).filter(name => name.includes(".archived-"))).toEqual([]);
  });

  it("does not advance past a legacy confirmed prefix to submit a successor", async () => {
    const file = join(dir, "first.ts");
    const later = join(dir, "later.ts");
    writeFileSync(file, "old");
    writeFileSync(later, "new");
    const statePath = livePumpStatePath(dir, "r");
    writeLivePumpState(statePath, { schemaVersion: 1, room: "r", createdAt: 1, updatedAt: 1,
      title: "t", tid: 21, tag: "x", private: true, bvid: "BV-old", aid: 7,
      parts: [{ index: 0, spoolPath: file, filename: "first.ts", stem: "first", title: "P1",
        bytes: 3, durationSec: 2, confirmed: true }] });
    appendConfirmedJournal(statePath, { index: 0, bv: "BV-old", at: 2, createdAt: 1 });
    const before = readFileSync(statePath, "utf-8");
    const fetchImpl = vi.fn(async () => new Response("unexpected request"));
    const session = new LivePumpSession({ cookiesPath: COOKIES, room: "r", spoolDir: dir,
      title: "t", tid: 21, tag: "x", private: true, fetchImpl, log: () => {} });

    const result = await session.submitPart({ index: 1, spoolPath: later, stem: "later", title: "P2", bytes: 3, durationSec: 2 });

    expect(result).toMatchObject({ ok: false, error: "part 0 is not confirmed; refusing to submit part 1" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(session.hasUnconfirmed).toBe(true);
    expect(session.parts.map(part => part.index)).toEqual([0]);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    expect(readFileSync(file, "utf-8")).toBe("old");
    expect(readFileSync(later, "utf-8")).toBe("new");
  });

  it("T-221 (sol P1-3): adoptQueueManaged survives the pump's next state write", () => {
    const statePath = livePumpStatePath(dir, "r2");
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "part-0");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r2", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      updatedAt: Date.now(),
      parts: [{ index: 0, spoolPath: spool, filename: "p0.ts", stem: "s0", title: "P1", bytes: 6, durationSec: 10, confirmed: false }],
    } as never);
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r2", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, fetchImpl: makeSessionFetch().impl, cleanupConfirmedSpool: false,
    });
    // The CLI's early handoff writes `queueManaged` to the state file WHILE this pump is alive.
    const onDisk = readLivePumpState(statePath)!;
    writeLivePumpState(statePath, { ...onDisk, queueManaged: true });
    session.adoptQueueManaged();
    // A later pump persist must not erase the queue's ownership, and markValidated must patch
    // the row in place rather than rebuild it (stem/title are archive identity).
    expect(session.markValidated(0).ok).toBe(true);
    const after = readLivePumpState(statePath);
    expect(after?.queueManaged).toBe(true);
    expect(after?.parts[0]?.validated).toBe(true);
    expect(after?.parts[0]?.stem).toBe("s0");
    expect(after?.parts[0]?.title).toBe("P1");
    expect(session.markValidated(99).ok).toBe(false); // missing WAL row is a hard failure
  });

  it("T-221 (sol P1-2): a seal-time WAL row carries NO positive validated marker", () => {
    // noteSealed / keepOrLose call noteUnconfirmedPart WITHOUT `validated`. A SIGKILL between
    // sealing and finalize must leave a row the queue default-denies; only markValidated() may
    // add the marker. This pins the WRITE path, not just a hand-seeded test fixture.
    const statePath = livePumpStatePath(dir, "r3");
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "part-0");
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r3", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, fetchImpl: makeSessionFetch().impl, cleanupConfirmedSpool: false,
    });
    const note = session.noteUnconfirmedPart({
      index: 0, spoolPath: spool, title: "P1", bytes: 6, durationSec: 10,
    });
    expect(note.ok).toBe(true);
    expect(readLivePumpState(statePath)?.parts[0]?.validated).toBeUndefined();
    expect(session.markValidated(0).ok).toBe(true);
    expect(readLivePumpState(statePath)?.parts[0]?.validated).toBe(true);
  });

  const makeSessionFetch = () => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const archive = {
      aid: 7, bvid: "BILIfake1", title: "测试-1", tid: 21, tag: "x",
      desc: "", is_only_self: 1,
    };
    let videos: Array<{ cid: number; filename: string; title: string }> = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.includes("/x/web/archives")) {
        return new Response(JSON.stringify({
          code: 0,
          data: { archives: videos.length ? [{ ...archive, tag: "" }] : [], arc_audits: [] },
        }), { status: 200 });
      }
      if (method === "GET" && url.includes("/archive/view")) {
        return new Response(JSON.stringify({ code: 0, data: { archive, videos } }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      posts.push({ path: url, body });
      const sent = (body.videos ?? []) as Array<{ filename: string; title?: string }>;
      videos = sent.map((v, i) => ({ cid: 10 + i, filename: v.filename, title: v.title ?? "" }));
      return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, posts, videos: () => videos };
  };

  it("P1 creates immediately, P2/P3 append to the same archive with the full list", async () => {
    const { impl, posts, videos } = makeSessionFetch();
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
    });
    for (let i = 0; i < 3; i++) {
      const spool = join(dir, `p${i}.ts`);
      writeFileSync(spool, `part-${i}`);
      const r = await session.submitPart({
        index: i, spoolPath: spool, stem: `stem${i}`, title: `P${i + 1}`,
        bytes: 6, durationSec: 10,
      });
      expect(r.ok, JSON.stringify({ error: r.error, posts, videos: videos(), state: session.snapshot() })).toBe(true);
      expect(session.bvid).toBe("BILIfake1");
    }
    expect(posts.map((p) => p.path.includes("/add/v3") ? "create" : "edit")).toEqual(["create", "edit", "edit"]);
    expect((posts[1]!.body.videos as Array<{ filename: string }>).map((v) => v.filename)).toEqual(["stem0", "stem1"]);
    expect((posts[2]!.body.videos as Array<{ filename: string }>).map((v) => v.filename)).toEqual(["stem0", "stem1", "stem2"]);
    expect(session.parts.map((p) => p.confirmed)).toEqual([true, true, true]);
  });

  it("deletes the spool only after the archive confirms the part", async () => {
    const { impl } = makeSessionFetch();
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "x");
    await session.submitPart({ index: 0, spoolPath: spool, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    expect(existsSync(spool)).toBe(false);
  });

  it("keeps the spool when submission fails (no data loss)", async () => {
    const impl = (async () => new Response(JSON.stringify({ code: -1, message: "no" }), { status: 200 })) as unknown as typeof fetch;
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "x");
    const r = await session.submitPart({ index: 0, spoolPath: spool, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    expect(r.ok).toBe(false);
    expect(existsSync(spool)).toBe(true);
  });

  it("head-of-line blocking: a failed P1 cannot be followed by P2 on a fresh archive", async () => {
    let posts = 0;
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ code: -1 }), { status: 200 });
      }
      posts++;
      return new Response(JSON.stringify({ code: -1, message: "submit failed" }), { status: 200 });
    }) as unknown as typeof fetch;
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    const p0 = join(dir, "p0.ts");
    writeFileSync(p0, "0");
    const first = await session.submitPart({ index: 0, spoolPath: p0, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    expect(first.ok).toBe(false);
    const p1 = join(dir, "p1.ts");
    writeFileSync(p1, "1");
    const second = await session.submitPart({ index: 1, spoolPath: p1, stem: "stem1", title: "P2", bytes: 1, durationSec: 1 });
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/pending|not confirmed/);
    expect(posts).toBe(1); // only the failed P1 request; no P2 request
  });

  it("state write failure before upload blocks the irreversible request", async () => {
    const impl = (async () => {
      throw new Error("must not be called");
    }) as unknown as typeof fetch;
    // Obstruct the actual state directory, independent of checkpoint implementation details.
    const blocked = join(dir, "blocked");
    const s = new LivePumpSession({
      cookiesPath: COOKIES, room: "blocked", spoolDir: blocked, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    rmSync(blocked, { recursive: true });
    writeFileSync(blocked, "not a directory");
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "0");
    const r = await s.submitPart({ index: 0, spoolPath: spool, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/persist upload intent/);
    expect(existsSync(spool)).toBe(true);
  });

  it("recovery refuses to claim success when the archive list is unreachable", async () => {
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "0");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "测试-1", tid: 21, tag: "x", private: true,
      parts: [], pending: {
        kind: "create", partIndex: 0, stem: "stem0", title: "P1",
        bytes: 1, durationSec: 1, spoolPath: join(dir, "p0.ts"),
      }, updatedAt: 1,
    });
    let rateLimited = false;
    const impl = vi.fn<typeof fetch>(async () => {
      if (!rateLimited) throw new Error("network down");
      return Response.json({ code: 21540, message: "rate limited" });
    });
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    const before = readFileSync(statePath, "utf8");
    for (const limited of [false, true]) {
      rateLimited = limited;
      const r = await session.recover();
      expect(r).toMatchObject({ ok: false, needsManual: true });
      expect(r.archiveExists).toBeUndefined();
      expect(readFileSync(statePath, "utf8")).toBe(before);
      expect(session.parts).toEqual([]);
      expect(readFileSync(spool, "utf8")).toBe("0");
      const callsBeforeSubmit = impl.mock.calls.length;
      await expect(session.submitPart({
        index: 1, spoolPath: join(dir, "p1.ts"), stem: "stem1", title: "P2", bytes: 1, durationSec: 1,
      })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("pending") });
      expect(impl.mock.calls).toHaveLength(callsBeforeSubmit);
      expect(readFileSync(statePath, "utf8")).toBe(before);
      expect(existsSync(spool)).toBe(true);
    }
  });

  it("keeps create intent when a readable title search returns no match", async () => {
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p0.ts");
    writeFileSync(spool, "0");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "测试-1", tid: 21, tag: "x", private: true,
      parts: [], pending: {
        kind: "create", partIndex: 0, stem: "stem0", title: "P1",
        bytes: 1, durationSec: 1, spoolPath: join(dir, "p0.ts"),
      }, updatedAt: 1,
    });
    const impl = (async () => new Response(JSON.stringify({
      code: 0, data: { archives: [], arc_audits: [] },
    }), { status: 200 })) as unknown as typeof fetch;
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
    });
    const r = await session.recover();
    expect(r).toMatchObject({ ok: false, needsManual: true });
    expect(readLivePumpState(statePath)?.pending).toMatchObject({ kind: "create", stem: "stem0" });
    expect(session.bvid).toBeUndefined();
    expect(existsSync(spool)).toBe(true);
    await expect(session.submitPart({
      index: 1, spoolPath: join(dir, "p1.ts"), stem: "stem1", title: "P2", bytes: 1, durationSec: 1,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("pending") });
  });

  it("keeps append intent when the archive view omits its pending stem", async () => {
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p1.ts");
    writeFileSync(spool, "1");
    const { impl, posts } = makeSessionFetch();
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "测试-1", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7, parts: [], pending: {
        kind: "append", partIndex: 1, stem: "stem1", title: "P2",
        bytes: 1, durationSec: 1, spoolPath: spool,
      }, updatedAt: 1,
    });
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl,
    });
    const r = await session.recover();
    expect(r).toMatchObject({ ok: false, needsManual: true });
    expect(readLivePumpState(statePath)?.pending).toMatchObject({ kind: "append", stem: "stem1" });
    expect(existsSync(spool)).toBe(true);
    await expect(session.submitPart({
      index: 2, spoolPath: join(dir, "p2.ts"), stem: "stem2", title: "P3", bytes: 1, durationSec: 1,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("pending") });
    expect(posts).toHaveLength(0);
  });

  it("resumed runs must not reuse an already-confirmed part index", async () => {
    const { impl, posts } = makeSessionFetch();
    const s1 = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
    });
    const p0 = join(dir, "p0.ts");
    writeFileSync(p0, "0");
    await s1.submitPart({ index: 0, spoolPath: p0, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    // A resumed process restarts its local segment counter at 0. Submitting index 0 again
    // would overwrite the confirmed P1 record (real run: new part vanished, spool leaked).
    const maxIndex = s1.parts.reduce((m, p) => Math.max(m, p.index + 1), 0);
    expect(maxIndex).toBe(1);
    const p1 = join(dir, "p1.ts");
    writeFileSync(p1, "1");
    const r = await s1.submitPart({ index: maxIndex, spoolPath: p1, stem: "stem1", title: "P2", bytes: 1, durationSec: 1 });
    expect(r.ok).toBe(true);
    expect(s1.parts.map((p) => p.index)).toEqual([0, 1]);
    expect(posts).toHaveLength(2);
  });

  it("retries a 21540 rate-limited append with cooldown instead of failing the part", async () => {
    // Real run 2026-10-18: consecutive edit calls hit code 21540 and the whole part was
    // treated as a permanent failure, head-of-line blocking every later part of the broadcast.
    let edits = 0;
    let alwaysLimited = false;
    const videos: Array<{ cid: number; filename: string; title: string }> = [{ cid: 10, filename: "stem0", title: "P1" }];
    const sleeps: number[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21, tag: "", is_only_self: 1 },
            videos,
          },
        }), { status: 200 });
      }
      edits++;
      expect(readLivePumpState(livePumpStatePath(dir, "r"))?.pending).toBeDefined();
      if (edits === 1 || alwaysLimited) {
        // Numeric JSON codes must remain sufficient when the remote message changes.
        return new Response(JSON.stringify({ code: 21540, ttl: 1 }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { videos?: Array<{ filename: string; title?: string }> };
      videos.length = 0;
      for (const [i, v] of (body.videos ?? []).entries()) videos.push({ cid: 10 + i, filename: v.filename, title: v.title ?? "" });
      return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
      rateLimitBaseMs: 100_000,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    // P1 must exist first: this session appends onto it (a first part would be a create).
    const p0 = join(dir, "p0.ts");
    writeFileSync(p0, "0");
    await session.submitPart({ index: 0, spoolPath: p0, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    edits = 0;
    sleeps.length = 0;
    const spool = join(dir, "p1.ts");
    writeFileSync(spool, "1");
    const r = await session.submitPart({ index: 1, spoolPath: spool, stem: "stem1", title: "P2", bytes: 1, durationSec: 1 });
    expect(r.ok).toBe(true);
    expect(edits).toBe(2);
    expect(sleeps).toEqual([100_000]);
    expect(videos.map((v) => v.filename)).toEqual(["stem0", "stem1"]);

    alwaysLimited = true;
    edits = 0;
    sleeps.length = 0;
    const pendingSpool = join(dir, "p2.ts");
    writeFileSync(pendingSpool, "2");
    const exhausted = await session.submitPart({ index: 2, spoolPath: pendingSpool, stem: "stem2", title: "P3", bytes: 1, durationSec: 1 });
    expect(exhausted).toMatchObject({ ok: false, retryable: true });
    expect(edits).toBe(5);
    // Preserve the legacy final-attempt cooldown as well as its five-minute cap.
    expect(sleeps).toEqual([100_000, 200_000, 300_000, 300_000, 300_000]);
    expect(videos.map((v) => v.filename)).toEqual(["stem0", "stem1"]);
    const checkpoint = readLivePumpState(livePumpStatePath(dir, "r"))!;
    expect(checkpoint.pending).toMatchObject({ kind: "append", partIndex: 2, stem: "stem2", spoolPath: pendingSpool });
    expect(checkpoint.parts.map((p) => [p.index, p.confirmed])).toEqual([[0, true], [1, true]]);
    expect(existsSync(pendingSpool)).toBe(true);
  });

  it("reports each submit attempt and each rate-limit answer to the shared account gate; a throwing gate never blocks a submit (issue #331)", async () => {
    let posts = 0;
    let limited = 0;
    let holdCooldown = false;
    let waiting = false;
    let releaseCooldown = () => {};
    const cooldown = new Promise<void>((resolve) => { releaseCooldown = resolve; });
    const videos: Array<{ cid: number; filename: string; title: string }> = [];
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({
          code: 0, data: { archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21, tag: "", is_only_self: 1 }, videos },
        }), { status: 200 });
      }
      posts++;
      if (posts === 1 || holdCooldown) { limited++; return new Response(JSON.stringify({ code: 21540, message: "请求过于频繁，请稍后再试", ttl: 1 }), { status: 200 }); }
      const body = JSON.parse(String(init?.body ?? "{}")) as { videos?: Array<{ filename: string; title?: string }> };
      videos.length = 0;
      for (const [i, v] of (body.videos ?? []).entries()) videos.push({ cid: 10 + i, filename: v.filename, title: v.title ?? "" });
      return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const notes = { submit: 0, limited: 0 };
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      fetchImpl: impl, cleanupConfirmedSpool: false, rateLimitBaseMs: 1,
      sleep: async () => { if (holdCooldown) { waiting = true; await cooldown; } },
      submitGate: {
        noteSubmit: () => { notes.submit++; throw new Error("gate db down"); },
        noteRateLimited: () => { notes.limited++; throw new Error("gate db down"); },
      },
    });
    const p0 = join(dir, "g0.ts");
    writeFileSync(p0, "0");
    const r = await session.submitPart({ index: 0, spoolPath: p0, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    expect(r.ok).toBe(true);
    expect(notes.submit).toBe(posts); // one note per attempt, including the retried one
    expect(notes.limited).toBe(limited);
    expect(notes.limited).toBe(1);

    holdCooldown = true;
    const spool = join(dir, "g1.ts");
    writeFileSync(spool, "1");
    const stop = new AbortController();
    let settled = false;
    const pending = session.submitPart({ index: 1, spoolPath: spool, stem: "stem1", title: "P2", bytes: 1, durationSec: 1 }, stop.signal)
      .finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 1000, interval: 5 });
      stop.abort();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500, interval: 5 });
      expect(await pending).toEqual({ ok: false, error: "submit aborted" });
      expect(posts).toBe(3);
      expect(notes).toEqual({ submit: 3, limited: 2 });
      const checkpoint = readLivePumpState(livePumpStatePath(dir, "r"))!;
      expect(checkpoint.pending).toMatchObject({ kind: "append", partIndex: 1, stem: "stem1", spoolPath: spool });
      expect(checkpoint.parts.map((p) => [p.index, p.confirmed])).toEqual([[0, true]]);
      expect(existsSync(spool)).toBe(true);
      expect(videos.map((v) => v.filename)).toEqual(["stem0"]);
    } finally {
      stop.abort();
      releaseCooldown();
      await pending;
    }
  });

  it("resubmits a single unconfirmed part from its spool instead of stopping the run", async () => {
    // Real run 2026-10-18: a part hit 21540 after `complete()`, so the stem exists on the server
    // but not on the archive. Recovery stopped the whole broadcast; the spool can finish the job.
    let completes = 0;
    const impl = withSubmittedArchive((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const u = new URL(url);
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "a", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: `upos://bucket/re${completes}.ts`, OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) {
        return new Response(JSON.stringify({ upload_id: `uid-${completes}` }), { status: 200 });
      }
      if (method === "PUT") return new Response("", { status: 200 });
      if (method === "POST" && u.hostname.includes("bilivideo")) {
        completes++;
        return new Response(JSON.stringify({ OK: 1, key: `bucket/resub${completes}.ts` }), { status: 200 });
      }
      if (method === "POST") return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21, tag: "", is_only_self: 1 },
          videos: [{ cid: 10, filename: "stem0", title: "P1" }],
        },
      }), { status: 200 });
    }) as unknown as typeof fetch);
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p1.ts");
    writeFileSync(spool, "recovered-part-bytes");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [
        { index: 0, spoolPath: join(dir, "gone.ts"), filename: "gone.ts", stem: "stem0", title: "P1", bytes: 1, durationSec: 1, confirmed: true, proof: "observed", nativeKey: "stem0", observedAt: Date.now() },
        { index: 1, spoolPath: spool, filename: "p1.ts", stem: "stem1", title: "P2", bytes: 19, durationSec: 10, confirmed: false },
      ],
      updatedAt: 1,
    });
    let probing = false;
    let releaseProbe = () => {};
    const probe = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true,
      probeDuration: async () => { probing = true; await probe; return 60; },
      scanDtsGap: async () => null, fetchImpl: impl,
    });
    const recovery = session.resubmitUnconfirmedPart();
    try {
      await vi.waitFor(() => expect(probing).toBe(true), { timeout: 1000, interval: 5 });
      const laterSpool = join(dir, "p2.ts");
      writeFileSync(laterSpool, "later-part-bytes");
      expect(session.noteUnconfirmedPart({
        index: 2, spoolPath: laterSpool, title: "P3", bytes: 16, durationSec: 20,
        stem: "stem2", sealed: true, validated: true,
      }).ok).toBe(true);
      const laterRow = session.parts.find((p) => p.index === 2)!;
      releaseProbe();
      const r = await recovery;
      expect(r.ok).toBe(true);
      expect(completes).toBe(1);
      const checkpoint = readLivePumpState(statePath)!;
      expect(checkpoint.parts.map((p) => [p.index, p.confirmed])).toEqual([[0, true], [1, true], [2, false]]);
      expect(checkpoint.parts[2]).toEqual(laterRow);
      expect(session.parts).toEqual(checkpoint.parts);
      expect(existsSync(spool)).toBe(false);
      expect(existsSync(laterSpool)).toBe(true);
    } finally {
      releaseProbe();
      await recovery;
    }
  });

  it("preupload 406 is reported retryable, not as a permanent recording failure", async () => {
    // Production 2026-11-14: a 406 during whole-file resubmit was classified as a generic
    // upload failure, the pump exited non-zero, and TaskManager burned its restart budget.
    // The spool must survive and the result must advertise an upload-only pending state.
    const impl = (async () => new Response(
      JSON.stringify({ code: 406, message: "您上传视频过快，请稍后重试" }),
      { status: 406, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
    const statePath = livePumpStatePath(dir, "r406");
    const spool = join(dir, "p406.ts");
    writeFileSync(spool, "retryable-part-bytes");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r406", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake406", aid: 7,
      parts: [{
        index: 0, spoolPath: spool, filename: "p406.ts", stem: "stem406", title: "P1",
        bytes: 19, durationSec: 10, confirmed: false,
      }],
      updatedAt: 1,
    });
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r406", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, probeDuration: async () => 60, scanDtsGap: async () => null, fetchImpl: impl,
      sleep: async () => {},
    });
    const r = await session.resubmitUnconfirmedPart();
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
    expect(existsSync(spool)).toBe(true);
    expect(readLivePumpState(statePath)?.parts[0]?.confirmed).toBe(false);
  });

  it("can recover the first unconfirmed part without an archive identity by creating it", async () => {
    const impl = withSubmittedArchive((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "a", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: "upos://bucket/first.ts", OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) {
        return new Response(JSON.stringify({ upload_id: "uid-first" }), { status: 200 });
      }
      if (method === "PUT") return new Response("", { status: 200 });
      if (method === "POST" && u.hostname.includes("bilivideo")) {
        return new Response(JSON.stringify({ OK: 1, key: "bucket/first.ts" }), { status: 200 });
      }
      if (u.pathname === "/x/vu/web/add/v3") {
        return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIcreated" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 1, message: "unexpected request" }), { status: 500 });
    }) as unknown as typeof fetch);
    const statePath = join(dir, "live-pump-first.state.json");
    const spool = join(dir, "first.ts");
    writeFileSync(spool, "first-part-bytes");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "first", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      parts: [{
        index: 0, spoolPath: spool, filename: "first.ts", stem: "", title: "P1",
        bytes: 15, durationSec: 10, confirmed: false,
      }],
      updatedAt: 1,
    });
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "first", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, probeDuration: async () => 60, scanDtsGap: async () => null, fetchImpl: impl,
    });
    const r = await session.resubmitUnconfirmedPart();
    expect(r.ok, r.error ?? "").toBe(true);
    expect(r.bvid).toBe("BILIcreated");
    expect(readLivePumpState(statePath)?.parts[0]?.confirmed).toBe(true);
    expect(existsSync(spool)).toBe(false);
  });

  it("waitForBroadcast: a recoverable unconfirmed part is settled before waiting, not after (#308 review)", async () => {
    // Last part's submit failed as the show ended; the restart finds the room offline. Recovery
    // must not be deferred to the next broadcast, where the gap rule would archive it for a human.
    let completes = 0;
    const impl = withSubmittedArchive((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const u = new URL(url);
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "a", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: `upos://bucket/re${completes}.ts`, OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) {
        return new Response(JSON.stringify({ upload_id: `uid-${completes}` }), { status: 200 });
      }
      if (method === "PUT") return new Response("", { status: 200 });
      if (method === "POST" && u.hostname.includes("bilivideo")) {
        completes++;
        return new Response(JSON.stringify({ OK: 1, key: `bucket/resub${completes}.ts` }), { status: 200 });
      }
      if (method === "POST") return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21, tag: "", is_only_self: 1 },
          videos: [{ cid: 10, filename: "stem0", title: "P1" }],
        },
      }), { status: 200 });
    }) as unknown as typeof fetch);
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p1.ts");
    writeFileSync(spool, "recovered-part-bytes");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [
        { index: 0, spoolPath: join(dir, "gone.ts"), filename: "gone.ts", stem: "stem0", title: "P1", bytes: 1, durationSec: 1, confirmed: true, proof: "observed", nativeKey: "stem0", observedAt: Date.now() },
        { index: 1, spoolPath: spool, filename: "p1.ts", stem: "stem1", title: "P2", bytes: 19, durationSec: 10, confirmed: false },
      ],
      updatedAt: Date.now(),
    });
    const drain = new AbortController();
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: 1024, quality: "origin", submit: true, spoolMode: "none", waitForBroadcast: true,
      fetchImpl: impl, probeDuration: async () => 60, scanDtsGap: async () => null, sleep: async () => {}, drainSignal: drain.signal, log: () => {},
      fetch: async () => { drain.abort(); return { living: false }; },
    });
    expect(r).toMatchObject({ ok: true, outcome: "idle" });
    expect(completes).toBeGreaterThan(0);
    expect(readLivePumpState(statePath)?.parts.every((p) => p.confirmed)).toBe(true);
    expect(existsSync(spool)).toBe(false);
  });

  it("plans/044: the whole startup re-upload of unconfirmed parts reports finalizing (never polling), then returns to polling", async () => {
    let cur = "none";
    const phases: string[] = [];
    const netPhases: string[] = [];
    const impl = withSubmittedArchive((async (input: string | URL | Request, init?: RequestInit) => {
      netPhases.push(cur);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const u = new URL(url);
      if (u.pathname.endsWith("/preupload")) {
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "a", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: "upos://bucket/re.ts", OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
      if (method === "PUT") return new Response("", { status: 200 });
      if (method === "POST" && u.hostname.includes("bilivideo")) return new Response(JSON.stringify({ OK: 1, key: "bucket/resub.ts" }), { status: 200 });
      if (method === "POST") return new Response(JSON.stringify({ code: 0, data: { aid: 7, bvid: "BILIfake1" } }), { status: 200 });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          archive: { aid: 7, bvid: "BILIfake1", title: "t", tid: 21, tag: "", is_only_self: 1 },
          videos: [{ cid: 10, filename: "stem0", title: "P1" }],
        },
      }), { status: 200 });
    }) as unknown as typeof fetch);
    const statePath = join(dir, "live-pump-r.state.json");
    const spool = join(dir, "p1.ts");
    writeFileSync(spool, "recovered-part-bytes");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      bvid: "BILIfake1", aid: 7,
      parts: [
        { index: 0, spoolPath: join(dir, "gone.ts"), filename: "gone.ts", stem: "stem0", title: "P1", bytes: 1, durationSec: 1, confirmed: true, proof: "observed", nativeKey: "stem0", observedAt: Date.now() },
        { index: 1, spoolPath: spool, filename: "p1.ts", stem: "stem1", title: "P2", bytes: 19, durationSec: 10, confirmed: false },
      ],
      updatedAt: Date.now(),
    });
    const drain = new AbortController();
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: 1024, quality: "origin", submit: true, spoolMode: "none", waitForBroadcast: true,
      fetchImpl: impl, probeDuration: async () => 60, scanDtsGap: async () => null, sleep: async () => {}, drainSignal: drain.signal, log: () => {},
      onPhase: (p) => { cur = p; phases.push(p); },
      fetch: async () => { drain.abort(); return { living: false }; },
    });
    expect(r).toMatchObject({ ok: true, outcome: "idle" });
    expect(netPhases.length).toBeGreaterThan(0);
    expect(netPhases.every((p) => p === "finalizing")).toBe(true);
    expect(phases).toEqual(["polling", "finalizing", "polling"]);
  });

  it("plans/044: a startup recovery that gives up with unconfirmed parts left stays finalizing (never restored to polling)", async () => {
    const statePath = join(dir, "live-pump-r.state.json");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
      parts: [
        // Spool and held-gap sibling are both gone: a real gap, so recovery refuses and the part stays unconfirmed.
        { index: 0, spoolPath: join(dir, "missing.ts"), filename: "missing.ts", stem: "stem0", title: "P1", bytes: 1, durationSec: 1, confirmed: false },
      ],
      updatedAt: Date.now(),
    });
    const phases: string[] = [];
    const r = await runLivePump({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "t", tid: 21, tag: "x", private: true,
      sizeCap: 1024, quality: "origin", submit: true, spoolMode: "none", waitForBroadcast: true,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      probeDuration: async () => 60, scanDtsGap: async () => null, sleep: async () => {}, log: () => {},
      onPhase: (p) => phases.push(p),
      fetch: async () => ({ living: false }),
    });
    expect(r.ok).toBe(false);
    expect(phases.at(-1)).toBe("finalizing");
  });

  it("recovers create intent by exact title and does not create a second archive", async () => {
    const { impl, posts, videos } = makeSessionFetch();
    videos().push({ cid: 10, filename: "stem0", title: "P1" });
    const spool = join(dir, "p0.ts");
    const laterSpool = join(dir, "p1.ts");
    writeFileSync(spool, "0");
    writeFileSync(laterSpool, "later");
    const source = statSync(spool);
    const sourceFp = { size: source.size, mtimeMs: source.mtimeMs, dev: source.dev, ino: source.ino };
    const statePath = join(dir, "live-pump-r.state.json");
    writeLivePumpState(statePath, {
      schemaVersion: 1, room: "r", createdAt: 1, title: "测试-1", tid: 21, tag: "x", private: true,
      parts: [], pending: {
        kind: "create", partIndex: 0, stem: "stem0", title: "P1",
        bytes: 1, durationSec: 1, spoolPath: join(dir, "p0.ts"), sourceFp,
      }, updatedAt: 1,
    });
    let readingView = false;
    let releaseView = () => {};
    const view = new Promise<void>((resolve) => { releaseView = resolve; });
    // Resolve the original title without posting, then pause its archive lookup.
    const seeded = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if ((init?.method ?? "GET") === "GET" && url.includes("/x/web/archives")) {
        return new Response(JSON.stringify({
          code: 0,
          data: { archives: [], arc_audits: [{ Archive: { aid: 7, bvid: "BILIfake1", title: "测试-1" } }] },
        }), { status: 200 });
      }
      if ((init?.method ?? "GET") === "GET" && url.includes("/archive/view")) {
        readingView = true;
        await view;
      }
      return impl(input, init);
    }) as unknown as typeof fetch;
    const session = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: seeded,
    });
    const recovery = session.recover();
    try {
      await vi.waitFor(() => expect(readingView).toBe(true), { timeout: 1000, interval: 5 });
      expect(session.noteUnconfirmedPart({
        index: 1, spoolPath: laterSpool, title: "P2", stem: "stem1", bytes: 5, durationSec: 2,
        sealed: true, validated: true,
      }).ok).toBe(true);
      session.markDeliveryDeferred();
      const laterRow = session.parts.find((part) => part.index === 1)!;
      releaseView();
      const r = await recovery;
      expect(r.ok).toBe(true);
      expect(session.bvid).toBe("BILIfake1");
      expect(posts).toHaveLength(0);
      const checkpoint = readLivePumpState(statePath)!;
      expect(checkpoint.pending).toBeUndefined();
      expect(checkpoint.deliveryDeferred).toBe(true);
      expect(checkpoint.parts.find((part) => part.index === 0)).toMatchObject({
        confirmed: true, stem: "stem0", spoolPath: spool, title: "P1", bytes: 1, durationSec: 1, sourceFp,
      });
      expect(checkpoint.parts.filter((part) => part.index !== 0)).toEqual([laterRow]);
      expect(session.parts).toEqual(checkpoint.parts);
      expect(existsSync(spool)).toBe(false);
      expect(readFileSync(laterSpool, "utf8")).toBe("later");
    } finally {
      releaseView();
      await recovery;
    }
  });

  it("append recovery recognizes an already-submitted stem and does not resubmit", async () => {
    const { impl, posts, videos } = makeSessionFetch();
    // Establish one confirmed part first.
    const s1 = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
    });
    const p0 = join(dir, "p0.ts");
    writeFileSync(p0, "0");
    await s1.submitPart({ index: 0, spoolPath: p0, stem: "stem0", title: "P1", bytes: 1, durationSec: 1 });
    videos().push({ cid: 11, filename: "stem1", title: "P2" });
    // Simulate a crash after the edit request was sent but before confirmation was persisted.
    const statePath = join(dir, "live-pump-r.state.json");
    const state = readLivePumpState(statePath)!;
    writeLivePumpState(statePath, {
      ...state,
      parts: [...state.parts, { index: 1, spoolPath: join(dir, "p1.ts"), filename: "p1.ts", stem: "stem1", title: "P2", bytes: 1, durationSec: 1, confirmed: true }],
      pending: { kind: "append", partIndex: 1, stem: "stem1", title: "P2", bytes: 1, durationSec: 1, spoolPath: join(dir, "p1.ts") },
    });
    const s2 = new LivePumpSession({
      cookiesPath: COOKIES, room: "r", spoolDir: dir, title: "测试-1",
      tid: 21, tag: "x", private: true, fetchImpl: impl, cleanupConfirmedSpool: false,
    });
    const before = posts.length;
    const r = await s2.recover();
    expect(r.ok).toBe(true);
    expect(posts.length).toBe(before);
    expect(readLivePumpState(statePath)?.parts.find((p) => p.index === 1)?.confirmed).toBe(true);
  });
});

describe("part progress hook (issue #331)", () => {
  it("onPartConfirmed fires after each part is confirmed into the archive with the running count and BV", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-progress-"));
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
      const seen: Array<{ count: number; bvid?: string }> = [];
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "fi", spoolDir: dir, title: "fi",
        tid: 21, tag: "x", private: true, sizeCap: CHUNK, maxMs: 300, maxSegments: 1,
        quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: true, url: "http://x/y.ts" }),
        sleep: async () => {},
        onPartConfirmed: (info) => { seen.push(info); throw new Error("a throwing observer must not fail the upload"); },
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(seen).toEqual([{ count: 1, bvid: "BILIfake1" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("runStream: cutting and stopping", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-stream-")); });
  afterEach(() => {
    setSpawnForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  const sinkFor = (name: string): PartSink => new PartSink({
    sizeCap: CHUNK * 1000, spoolPath: join(dir, name), session: session(), queueCapacity: 64,
    fetchImpl: makeFetch().fake,
  });

  it("every byte lands in exactly one part, in order (spool files concatenate back to the input)", async () => {
    const input = tsStream({ gops: 16 });
    installFakeFfmpeg(input, { chunkEvery: 1000 });
    const sinks = [sinkFor("a.ts")];
    const sealed: SealedPart[] = [];
    const res = await runStream({
      args: ["-fake"], sizeCap: CHUNK * 1000, maxMs: 300,
      firstSink: sinks[0]!,
      openNext: () => { const s = sinkFor(`p${sinks.length}.ts`); sinks.push(s); return s; },
      onPartSealed: (p) => sealed.push(p),
    });
    expect(res.endedBy).toBe("eof");
    const all = [...sealed.map((p) => p.sink), res.finalPart!.sink];
    expect(all.length).toBeGreaterThan(2);
    const files = all.map((s) => readFileSync(s.spoolPath));
    expect(Buffer.concat(files.map((f, i) => (i === 0 ? f : f.subarray(TS_PACKET_BYTES * 2)))).equals(input)).toBe(true);
    for (const p of sealed) expect(p.final).toBe(false);
    expect(res.finalPart!.final).toBe(true);
  });

  it("stopAtCut seals at the cut, kills ffmpeg and drops what follows", async () => {
    const input = tsStream({ gops: 16 });
    const ff = installFakeFfmpeg(input, { chunkEvery: 1000 });
    const first = sinkFor("only.ts");
    const res = await runStream({
      args: ["-fake"], sizeCap: CHUNK * 1000, maxMs: 300, firstSink: first,
      openNext: () => { throw new Error("must not open a part after a stop"); },
      stopAtCut: () => true,
      onPartSealed: () => { throw new Error("the part sealed by the stop is the final one"); },
    });
    expect(res.endedBy).toBe("stopped");
    expect(res.finalPart!.sink).toBe(first);
    expect(res.finalPart!.sealedBy).toBe("duration");
    expect(ff.kills).toContain("SIGKILL");
    expect(readFileSync(first.spoolPath).length).toBeLessThan(input.length);
    // The kept bytes are an exact prefix of the stream, cut right before a keyframe.
    const kept = readFileSync(first.spoolPath);
    expect(input.subarray(0, kept.length).equals(kept)).toBe(true);
    expect(keyframeAtOffset(input, kept.length)).toBe(true);
  });

  // One GOP of 8 frames fills a part exactly (PAT+PMT+6016 bytes); the next packet is a repeated PAT,
  // which forces a cut with no keyframe. What follows decides whether the new part is a part at all.
  const exactFill = (): Buffer => tsStream({ gops: 1, framesPerGop: 8 });
  const runTail = async (tail: Buffer) => {
    const input = Buffer.concat([exactFill(), pat(), pmt([[0x1b, VIDEO], [0x0f, AUDIO]]), tail]);
    installFakeFfmpeg(input, { chunkEvery: 1000 });
    const sinks = [sinkFor("a.ts")];
    const sealed: SealedPart[] = [];
    const res = await runStream({
      args: ["-fake"], sizeCap: exactFill().length, firstSink: sinks[0]!,
      openNext: () => { const s = sinkFor(`b${sinks.length}.ts`); sinks.push(s); return s; },
      onPartSealed: (p) => sealed.push(p),
    });
    return { res, sealed, sinks, input };
  };

  it("a tail that holds only repeated PAT/PMT after the last cut is dropped, not uploaded as a part", async () => {
    const { res, sealed, sinks } = await runTail(Buffer.alloc(0));
    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.sink).toBe(sinks[0]);
    expect(res.discardedTail).toBe(true);
    expect(res.finalPart).toBeUndefined();
    expect(res.discardedSink).toBe(sinks[1]);
  });

  it("a tail that carries real bytes from ffmpeg is never discarded, even if it is not a whole packet", async () => {
    const { res, sealed, sinks, input } = await runTail(Buffer.alloc(100, 0xaa));
    expect(res.discardedTail).toBe(false);
    expect(res.finalPart?.sink).toBe(sinks[1]);
    const kept = Buffer.concat([...sealed.map((p) => readFileSync(p.sink.spoolPath)), readFileSync(res.finalPart!.sink.spoolPath)]);
    // Every ffmpeg byte is in some part (the second part's own head is the only addition).
    expect(kept.length).toBe(input.length + TS_PACKET_BYTES * 2);
    expect(readFileSync(res.finalPart!.sink.spoolPath).subarray(-100).equals(Buffer.alloc(100, 0xaa))).toBe(true);
  });

  it("[case] a session that never arrives: full keeps the spool for a whole-file upload, none overflows loudly (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["full", "none"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (spoolMode) => {
    const late: Array<{ lossy: boolean }> = [];
    let abandoned = 0;
    const sink = new PartSink({
      sizeCap: 64 * 1024 * 1024, spoolPath: join(dir, "late.ts"), spoolMode, queueCapacity: 1,
      session: new Promise<PreuploadResult>(() => {}),
      onSessionLate: (i) => late.push(i),
      onSessionAbandoned: () => { abandoned++; },
    });
    const block = Buffer.alloc(1024 * 1024, 7);
    for (let i = 0; i < 12; i++) sink.write(block); // past the 10 MiB wait buffer
    sink.seal();
    const res = await sink.finished;
    expect(late).toEqual([{ lossy: spoolMode === "none", bufferLimitBytes: 10 * 1024 * 1024 }]);
    if (spoolMode === "full") {
      expect(res.backpressured).toBe(false); // not a loss: the spool is complete
      expect(res.uploadError).toBeTruthy(); // so the caller falls back to a whole-file upload
      expect(res.spooledBytes).toBe(12 * 1024 * 1024);
      expect(statSync(join(dir, "late.ts")).size).toBe(12 * 1024 * 1024);
      expect(abandoned).toBe(1);
    } else {
      expect(res.backpressured).toBe(true);
    }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("a PTS jump inside a part does not cut it early", async () => {
    // 24 GOPs of ~133ms; a +10h timestamp reset in the middle.
    const input = tsStream({ gops: 24, jump: { atGop: 9, ticks: 10 * 3600 * 90_000 } });
    installFakeFfmpeg(input, { chunkEvery: 1000 });
    const sinks = [sinkFor("a.ts")];
    const sealed: SealedPart[] = [];
    const warns: string[] = [];
    const res = await runStream({
      args: ["-fake"], sizeCap: CHUNK * 1000, maxMs: 400, firstSink: sinks[0]!,
      openNext: () => { const s = sinkFor(`p${sinks.length}.ts`); sinks.push(s); return s; },
      onPartSealed: (p) => sealed.push(p),
      onWarn: (m) => warns.push(m),
    });
    expect(warns.length).toBeGreaterThanOrEqual(1);
    // Every part that ended by the duration rule really spans about the threshold: a jump counted
    // as media time would have cut right after it, leaving a ~1 GOP part.
    for (const p of sealed) {
      expect(p.timing!.durationSec).toBeGreaterThanOrEqual(0.39);
      expect(p.timing!.durationSec).toBeLessThan(1);
    }
    expect(res.finalPart).toBeTruthy();
  });

  it("a stream with no video PTS still ends parts by wall clock", async () => {
    const input = tsStream({ gops: 40, noPts: true });
    installFakeFfmpeg(input, { chunkEvery: 752, delayMs: 4 });
    const sinks = [sinkFor("a.ts")];
    const sealed: SealedPart[] = [];
    const res = await runStream({
      args: ["-fake"], sizeCap: CHUNK * 1000, maxMs: 120, firstSink: sinks[0]!,
      openNext: () => { const s = sinkFor(`p${sinks.length}.ts`); sinks.push(s); return s; },
      onPartSealed: (p) => sealed.push(p),
    });
    expect(res.endedBy).toBe("eof");
    expect(sealed.length).toBeGreaterThanOrEqual(2);
    for (const p of sealed) expect(p.timing).toBeNull();
  });
});

describe("issue #464: stall watchdog (user-decided 120s default) and per-part media accounting", () => {
  afterEach(() => {
    vi.useRealTimers();
    setSpawnForTest(undefined);
  });

  it("defaults the no-write watchdog to 120s (user decision, issue #464)", () => {
    expect(DEFAULT_STALL_TIMEOUT_MS).toBe(120_000);
  });

  it("does not seal 90s of silence by default, then seals on the default watchdog and reports the stall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-stall120-"));
    try {
      installFakeFfmpeg(Buffer.alloc(0), { holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runStream({ args: ["-fake"], sizeCap: CHUNK * 100, firstSink: new PartSink({ sizeCap: CHUNK * 100, spoolPath: join(dir, "s.ts"), session: session(), spoolMode: "none", fetchImpl: makeFetch().fake }), openNext: () => { throw new Error("no second part"); }, onPartSealed: () => {} });
        // 90s of total silence is still inside the default 120s window: no seal yet.
        let sealed = false;
        void p.then(() => { sealed = true; });
        await vi.advanceTimersByTimeAsync(90_000);
        expect(sealed).toBe(false);
        await vi.advanceTimersByTimeAsync(40_000);
        const r = await p;
        expect(r.endedBy).toBe("stalled");
        expect(r.stalledMs).toBeGreaterThanOrEqual(120_000);
        expect(r.stalledMs).toBeLessThan(126_000);
        expect(r.finalPart?.sealedBy).toBe("stalled");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still honours an explicit 60s override (CLI minimum stays 60)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-stall60-"));
    try {
      installFakeFfmpeg(Buffer.alloc(0), { holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runStream({ args: ["-fake"], stallTimeoutMs: 60_000, sizeCap: CHUNK * 100, firstSink: new PartSink({ sizeCap: CHUNK * 100, spoolPath: join(dir, "s.ts"), session: session(), spoolMode: "none", fetchImpl: makeFetch().fake }), openNext: () => { throw new Error("no second part"); }, onPartSealed: () => {} });
        await vi.advanceTimersByTimeAsync(65_000);
        const r = await p;
        expect(r.endedBy).toBe("stalled");
        expect(r.stalledMs).toBeGreaterThanOrEqual(60_000);
        expect(r.stalledMs).toBeLessThan(66_000);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never seals slow-but-flowing data: chunks every 30s keep the watchdog fed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-slow-"));
    try {
      // Custom spawn: a chunk of TS every 30s (worse than any healthy CDN), then EOF.
      const data = tsStream({ gops: 20 });
      const stdout = new PassThrough();
      const events = {} as Record<string, Array<(...a: unknown[]) => void>>;
      setSpawnForTest((() => {
        const proc: ChildProcessLike = {
          stdout,
          stderr: new PassThrough(),
          on(ev, fn) { (events[ev] ??= []).push(fn); },
          kill() { stdout.end(); },
        };
        void (async (): Promise<void> => {
          for (let off = 0; off < data.length; off += 4096) {
            await new Promise((r) => setTimeout(r, 30_000));
            stdout.write(data.subarray(off, off + 4096));
          }
          stdout.end();
          await new Promise((r) => setTimeout(r, 5));
          for (const fn of events.close ?? []) fn(0, null);
        })();
        return proc;
      }) as SpawnFn);
      vi.useFakeTimers();
      try {
        const p = runStream({ args: ["-fake"], sizeCap: CHUNK * 100_000, firstSink: new PartSink({ sizeCap: CHUNK * 100_000, spoolPath: join(dir, "s.ts"), session: session(), spoolMode: "none", fetchImpl: makeFetch().fake }), openNext: () => { throw new Error("no second part"); }, onPartSealed: () => {} });
        await vi.advanceTimersByTimeAsync(20 * 30_000 + 10_000);
        const r = await p;
        expect(r.endedBy).toBe("eof");
        expect(r.finalPart?.sealedBy).toBe("eof");
        expect(r.stalledMs).toBeUndefined();
      } finally {
        vi.useRealTimers();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accounts per-part PTS holes: a 45s jump is excluded from media time but reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-jump-"));
    try {
      // 6 GOPs x 4 frames x 3000 ticks of media, starting 300s into the PTS clock; a 45s
      // forward jump must neither inflate the duration nor leak raw ticks into the report.
      const data = tsStream({ gops: 6, startPts: 300 * 90_000, jump: { atGop: 3, ticks: 45 * 90_000 } });
      installFakeFfmpeg(data);
      const { fake } = makeFetch();
      const r = await runSegment({ args: ["-fake"], sizeCap: CHUNK * 100_000, spoolPath: join(dir, "j.ts"), session: session(), fetchImpl: fake });
      expect(r.ptsJumpCount).toBe(1);
      expect(r.ptsJumpSec).toBeGreaterThan(44);
      expect(r.ptsJumpSec).toBeLessThan(46);
      expect(r.ptsDurationSec).toBeGreaterThan(0.6);
      expect(r.ptsDurationSec).toBeLessThan(1.2);
      // Seconds, not raw 90 kHz ticks (300s = 27,000,000 ticks would be the bug).
      expect(r.ptsStartSec).toBe(300);
      expect(r.ptsEndSec).toBeCloseTo(300 + (23 * 3000 + 45 * 90_000) / 90_000, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT alert for a stall seal whose deficit is exactly the no-write wait (issue #504)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-ratio-"));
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
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLratio1" } }));
        if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLratio1" } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      const logs: string[] = [];
      let confirmed = 0;
      // ~93s of media written in real time (so sealedMs matches the media span), then silence until
      // the 100s watchdog seals the part at the last byte. stalledMs ≈ the silent wait. Counting that
      // wait as wall time used to turn this into "missing content" (measured deficits matched it).
      installFakeFfmpeg(tsStream({ gops: 700 }), { chunkEvery: 4096, delayMs: 181, holdOpen: true });
      let acquisitions = 0;
      vi.useFakeTimers();
      try {
        const p = runLivePump({
          cookiesPath: join(dir, "cookies.json"), room: "ratio", spoolDir: dir, title: "ratio",
          tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024,
          queueCapacity: 4096,
          stallTimeoutMs: 100_000, mediaWallAlertRatio: DEFAULT_MEDIA_WALL_ALERT_RATIO,
          quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
          fetch: async () => { acquisitions += 1; return { living: true, url: "http://x/y.ts" }; },
          sleep: async () => {},
          // The run ends after the first confirmed part (there is no alert to wait for any more).
          shouldStop: async () => confirmed >= 1,
          onPartConfirmed: (info: { count: number }) => { confirmed = info.count; },
          onAlert: (m) => alerts.push(m),
          log: (m) => logs.push(m),
        });
        await vi.advanceTimersByTimeAsync(260_000);
        const r = await p;
        expect(r.ok, r.error ?? "").toBe(true);
        expect(acquisitions).toBeGreaterThanOrEqual(1);
        // Media ≈ 93s, data window ≈ 93s, plus ~100s of silence after the last byte: the ratio is
        // ~1.0, so the guard must stay quiet and must not count the silent wait as wall time.
        expect(alerts).toHaveLength(0);
        expect(logs.some((m) => m.includes("无写入等待") && m.includes("不计入墙钟"))).toBe(true);
      } finally {
        vi.useRealTimers();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("still alerts for a real gap inside the data window, and the message does not blame the stall wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-ratio-gap-"));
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
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLratio3" } }));
        if (u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLratio3" } }));
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLratio3", title: "t", tid: 21 }, videos: [] } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      const logs: string[] = [];
      let confirmed = 0;
      // ~53s of media dribbled over ~146s of data-writing time (a real gap: the source is alive but
      // delivering far less content than the clock), then silence until the watchdog seals it. The
      // gap is inside the data window, so the alert must fire even though a stall wait follows.
      installFakeFfmpeg(tsStream({ gops: 400 }), { chunkEvery: 4096, delayMs: 500, holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runLivePump({
          cookiesPath: join(dir, "cookies.json"), room: "ratio-gap", spoolDir: dir, title: "ratio-gap",
          tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024,
          queueCapacity: 4096,
          stallTimeoutMs: 100_000, mediaWallAlertRatio: DEFAULT_MEDIA_WALL_ALERT_RATIO,
          quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
          fetch: async () => ({ living: true, url: "http://x/y.ts" }),
          sleep: async () => {},
          shouldStop: async () => alerts.length > 0,
          onPartConfirmed: (info: { count: number }) => { confirmed = info.count; },
          onAlert: (m) => alerts.push(m),
          log: (m) => logs.push(m),
        });
        await vi.advanceTimersByTimeAsync(400_000);
        const r = await p;
        expect(r.ok, r.error ?? "").toBe(true);
        expect(confirmed).toBeGreaterThanOrEqual(1);
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain("媒体");
        expect(alerts[0]).toContain("墙钟");
        expect(alerts[0]).toContain("疑似缺失");
        // Issue #504: the deficit is inside the data window — the silent wait must be named as
        // excluded, never as the cause.
        expect(alerts[0]).toContain("无写入等待");
        expect(alerts[0]).toContain("不计入比例");
      } finally {
        vi.useRealTimers();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("does not alert when the part is confirmed with no stall and PTS present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-ratio-ok-"));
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
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLratio2" } }));
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLratio2", title: "t", tid: 21 }, videos: [] } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      let acquisitions = 0;
      // Healthy connection: the stream ends on its own (EOF), so wall time tracks media time
      // and the ratio guards keep the alert quiet.
      installFakeFfmpeg(tsStream({ gops: 4000 }));
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "ratio-ok", spoolDir: dir, title: "ratio-ok",
        tid: 21, tag: "x", private: true, sizeCap: 64 * 1024 * 1024, queueCapacity: 16384,
        quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
        fetch: async () => { acquisitions += 1; return { living: acquisitions === 1, url: "http://x/y.ts" }; },
        sleep: async () => {},
        onAlert: (m) => alerts.push(m),
        log: () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(alerts).toHaveLength(0);
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("cools the ratio alert down: a second starved part in the same run is suppressed and counted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-cool-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let preuploads = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${++preuploads}.ts` }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3" || u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcool1" } }));
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLcool1", title: "t", tid: 21 }, videos: [] } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      const logs: string[] = [];
      let confirmed = 0;
      // Every connection dribbles ~53s of media over ~146s of data-writing time (a real gap: media
      // far below the data window), then goes silent until the watchdog seals it. Two such parts
      // land well inside one cooldown window, so only the first may page (issue #504: the silent
      // wait itself is never counted as wall time).
      installFakeFfmpeg(tsStream({ gops: 400 }), { chunkEvery: 4096, delayMs: 500, holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runLivePump({
          cookiesPath: join(dir, "cookies.json"), room: "cool", spoolDir: dir, title: "cool",
          tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024,
          queueCapacity: 4096, stallTimeoutMs: 100_000,
          quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
          fetch: async () => ({ living: true, url: "http://x/y.ts" }),
          sleep: async () => {},
          shouldStop: async () => confirmed >= 2,
          onPartConfirmed: (info: { count: number }) => { confirmed = info.count; },
          onAlert: (m) => alerts.push(m),
          log: (m) => logs.push(m),
        });
        await vi.advanceTimersByTimeAsync(800_000);
        const r = await p;
        expect(r.ok, r.error ?? "").toBe(true);
        expect(confirmed).toBeGreaterThanOrEqual(2);
        expect(alerts).toHaveLength(1);
        expect(logs.some((m) => m.includes("抑制"))).toBe(true);
        // The end-of-run summary line (contains 共抑制, unlike the alert note 已抑制) must
        // appear exactly once on a normal exit: this pins the suppressedLogged guard — without
        // it the post-loop call and the finally both print the same line.
        expect(logs.filter((m) => m.includes("共抑制"))).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("alerts once when the archive reaches the parts-per-archive warning line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-cap-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let preuploads = 0;
      let edits = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p" + (++preuploads) + ".ts" }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcap01" } }));
        if (u.pathname === "/x/vu/web/edit") {
          edits++;
          return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcap01" } }));
        }
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLcap01", title: "t", tid: 21 }, videos: parts.map((part, index) => ({ cid: index + 1, filename: part.stem, title: part.title })) } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      let acquisitions = 0;
      // Resume an archive that already holds the warning line minus one confirmed part; the
      // next confirmed part crosses it and must fire the alert exactly once.
      const parts = Array.from({ length: ARCHIVE_PARTS_WARN_AT - 1 }, (_, i) => ({
        index: i, spoolPath: join(dir, `gone_${i}.ts`), filename: `gone_${i}.ts`,
        stem: `n260000cap${String(i).padStart(4, "0")}`, title: `P${i + 1}`,
        bytes: CHUNK, durationSec: 1, confirmed: true,
        proof: "observed", nativeKey: "n260000cap" + String(i).padStart(4, "0"), observedAt: Date.now(),
      }));
      writeFileSync(livePumpStatePath(dir, "cap"), JSON.stringify({
        schemaVersion: 1, room: "cap", createdAt: Date.now(), title: "cap", tid: 21, tag: "x",
        private: true, bvid: "BVLcap01", aid: 7, parts, updatedAt: Date.now(),
      }));
      installFakeFfmpeg(tsStream({ gops: 400 }));
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "cap", spoolDir: dir, title: "cap",
        tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024, queueCapacity: 4096,
        quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: ++acquisitions === 1, url: "http://x/y.ts" }),
        sleep: async () => {},
        onAlert: (m) => alerts.push(m),
        log: () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(edits).toBe(1);
      expect(readLivePumpState(livePumpStatePath(dir, "cap"))?.parts.every((part) => part.proof === "observed" && part.nativeKey === part.stem)).toBe(true);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain(`已达 ${ARCHIVE_PARTS_WARN_AT} 个`);
      expect(alerts[0]).toContain("据信");
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("does not alert again for a part confirmed after the warning line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-cap2-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let preuploads = 0;
      let edits = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p" + (++preuploads) + ".ts" }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcap02" } }));
        if (u.pathname === "/x/vu/web/edit") {
          edits++;
          return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcap02" } }));
        }
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLcap02", title: "t", tid: 21 }, videos: parts.map((part, index) => ({ cid: index + 1, filename: part.stem, title: part.title })) } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      let acquisitions = 0;
      // One part crosses the line (80 confirmed), the next one confirms at 81: still exactly
      // one warning for the whole run.
      const parts = Array.from({ length: ARCHIVE_PARTS_WARN_AT - 1 }, (_, i) => ({
        index: i, spoolPath: join(dir, `gone_${i}.ts`), filename: `gone_${i}.ts`,
        stem: `n260000cb2${String(i).padStart(4, "0")}`, title: `P${i + 1}`,
        bytes: CHUNK, durationSec: 1, confirmed: true,
        proof: "observed", nativeKey: "n260000cb2" + String(i).padStart(4, "0"), observedAt: Date.now(),
      }));
      writeFileSync(livePumpStatePath(dir, "cap2"), JSON.stringify({
        schemaVersion: 1, room: "cap2", createdAt: Date.now(), title: "cap2", tid: 21, tag: "x",
        private: true, bvid: "BVLcap02", aid: 7, parts, updatedAt: Date.now(),
      }));
      installFakeFfmpeg(tsStream({ gops: 400 }));
      const r = await runLivePump({
        cookiesPath: join(dir, "cookies.json"), room: "cap2", spoolDir: dir, title: "cap2",
        tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024, queueCapacity: 4096,
        quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
        fetch: async () => ({ living: ++acquisitions <= 2, url: "http://x/y.ts" }),
        sleep: async () => {},
        onAlert: (m) => alerts.push(m),
        log: () => {},
      });
      expect(r.ok, r.error ?? "").toBe(true);
      expect(edits).toBe(2);
      expect(readLivePumpState(livePumpStatePath(dir, "cap2"))!.parts.length).toBe(ARCHIVE_PARTS_WARN_AT + 1);
      expect(readLivePumpState(livePumpStatePath(dir, "cap2"))?.parts.every((part) => part.proof === "observed" && part.nativeKey === part.stem)).toBe(true);
      expect(alerts.filter((m) => m.includes(`已达 ${ARCHIVE_PARTS_WARN_AT} 个`))).toHaveLength(1);
      expect(alerts).toHaveLength(1);
    } finally {
      setSpawnForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("carries the suppressed count in the next alert once the cooldown expires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-coolx-"));
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let preuploads = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: `upos://b/p${++preuploads}.ts` }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3" || u.pathname === "/x/vu/web/edit") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLcool2" } }));
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLcool2", title: "t", tid: 21 }, videos: [] } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ code: 0, data: {} }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      let confirmed = 0;
      // Each part dribbles ~53s of media over ~146s of data time (real gap) and then stalls for
      // 100s, so a part takes ~246s of fake time: the 30min cooldown expires after ~7 parts and the
      // next one pages again carrying the suppressed count (issue #504: only the data window counts).
      installFakeFfmpeg(tsStream({ gops: 400 }), { chunkEvery: 4096, delayMs: 500, holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runLivePump({
          cookiesPath: join(dir, "cookies.json"), room: "coolx", spoolDir: dir, title: "coolx",
          tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024,
          queueCapacity: 4096, stallTimeoutMs: 100_000,
          quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
          fetch: async () => ({ living: true, url: "http://x/y.ts" }),
          shouldStop: async () => alerts.length >= 2,
          onPartConfirmed: (info: { count: number }) => { confirmed = info.count; },
          onAlert: (m) => alerts.push(m),
          log: () => {},
        });
        await vi.advanceTimersByTimeAsync(3_000_000);
        const r = await p;
        expect(r.ok, r.error ?? "").toBe(true);
        expect(alerts).toHaveLength(2);
        // Every part between the two alerts was suppressed and counted: parts confirmed so far
        // minus the two that paged.
        const suppressed = Number(/已抑制 (\d+) 条/.exec(alerts[1])?.[1] ?? 0);
        expect(suppressed).toBeGreaterThan(0);
        expect(suppressed).toBe(confirmed - 2);
      } finally {
        vi.useRealTimers();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);


  it("logs the suppressed count on the fatal early-exit path, exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-pump-fatalf-"));
    const stop = new AbortController();
    onTestFinished(() => {
      vi.useRealTimers();
      stop.abort();
      setSpawnForTest(undefined);
    });
    try {
      writeFileSync(join(dir, "cookies.json"), JSON.stringify({
        cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
      }));
      let failEdit = false;
      let preuploads = 0;
      let failedEdits = 0;
      const fake = withSubmittedArchive(((input: string | URL | Request) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
        if (u.pathname === "/preupload") return Promise.resolve(json({ OK: 1, chunk_size: CHUNK, auth: "a", biz_id: "1", endpoint: "//upos.test", upos_uri: "upos://b/p" + (++preuploads) + ".ts" }));
        if (u.searchParams.has("uploads")) return Promise.resolve(json({ upload_id: "uid" }));
        if (u.searchParams.has("uploadId") && u.searchParams.has("profile")) return Promise.resolve(json({ OK: 1, key: u.pathname.replace(/^\//, "") }));
        if (u.pathname === "/x/vu/web/add/v3") return Promise.resolve(json({ code: 0, data: { aid: 7, bvid: "BVLfatal1" } }));
        if (u.pathname === "/x/vu/web/edit") {
          if (failEdit) failedEdits++;
          return Promise.resolve(json(failEdit ? { code: 1, message: "edit boom" } : { code: 0, data: { aid: 7, bvid: "BVLfatal1" } }));
        }
        if (u.pathname === "/x/vupre/web/archive/view") return Promise.resolve(json({ code: 0, data: { archive: { aid: 7, bvid: "BVLfatal1", title: "t", tid: 21 }, videos: [] } }));
        if (u.pathname === "/x/web/archives") return Promise.resolve(json({ code: 0, data: { arc_audits: [] } }));
        return Promise.resolve(json({ OK: 1, key: "bucket/fb.ts" }));
      }) as unknown as typeof fetch);
      const alerts: string[] = [];
      const logs: string[] = [];
      let confirmed = 0;
      // Two starved parts (alert + suppressed; each dribbles media over ~146s of data time so the
      // gap is real, issue #504), then part 3 fails its archive append: the run exits through the
      // in-loop fatal return, and the finally must still report the count.
      installFakeFfmpeg(tsStream({ gops: 400 }), { chunkEvery: 4096, delayMs: 500, holdOpen: true });
      vi.useFakeTimers();
      try {
        const p = runLivePump({
          cookiesPath: join(dir, "cookies.json"), room: "fatalf", spoolDir: dir, title: "fatalf",
          tid: 21, tag: "x", private: true, sizeCap: 8 * 1024 * 1024,
          queueCapacity: 4096, stallTimeoutMs: 100_000,
          quality: "origin", submit: true, spoolMode: "none", fetchImpl: fake,
          signal: stop.signal,
          fetch: async () => ({ living: true, url: "http://x/y.ts" }),
          sleep: async () => {},
          onPartConfirmed: (info: { count: number }) => {
            confirmed = info.count;
            if (confirmed >= 2) failEdit = true;
          },
          onAlert: (m) => alerts.push(m),
          log: (m) => logs.push(m),
        });
        await vi.advanceTimersByTimeAsync(800_000);
        const r = await p;
        expect(r.ok, r.error ?? "").toBe(false);
        expect(confirmed).toBe(2);
        expect(failedEdits).toBe(1);
        expect(readLivePumpState(livePumpStatePath(dir, "fatalf"))?.pending).toMatchObject({
          kind: "append", partIndex: 2, submissionState: "intent",
        });
        expect(alerts).toHaveLength(1);
        const lines = logs.filter((m) => m.includes("抑制"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("共抑制 1 条");
      } finally {
        vi.useRealTimers();
        stop.abort();
        setSpawnForTest(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
