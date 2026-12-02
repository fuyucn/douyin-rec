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

describe("停滞上传失败:spool 必须先进入 WAL,再允许重启恢复", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-wal-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("上传和整文件回退都失败时,未确认分 P 仍在 state 中且清扫器会保留 spool", async () => {
    writeFileSync(join(dir, "cookies.json"), JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    installFakeFfmpeg(Buffer.alloc(CHUNK * 2, 0x5a), { holdOpen: true });
    const { fake } = makeUploadFetch({ failAllPuts: true });
    const r = await runLivePump({
      cookiesPath: join(dir, "cookies.json"), room: "wal", spoolDir: dir, title: "t",
      tid: 21, tag: "x", private: true, sizeCap: CHUNK * 4, maxMs: 10_000,
      maxSegments: 1, quality: "origin", submit: true, spoolMode: "full",
      fetchImpl: fake, probeDuration: async () => 60, scanDtsGap: async () => null,
      stallTimeoutMs: 20, autoRetryUpload: false,
      fetch: async () => ({ living: true, url: "http://x/y.ts" }), sleep: async () => {},
    });
    expect(r.ok).toBe(false);
    const state = readLivePumpState(livePumpStatePath(dir, "wal"));
    expect(state?.parts).toHaveLength(1);
    expect(state?.parts[0]?.confirmed).toBe(false);
    expect(existsSync(state!.parts[0]!.spoolPath)).toBe(true);
    expect(spoolPathsToKeep(state)).toContain(state!.parts[0]!.spoolPath);
  }, 20_000);
});

describe("pumpSegment 时间戳间隔闸门", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-pump-tsgap-")); });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const mkFetch = (counts: { preupload: number; complete: number }) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (u.pathname.endsWith("/preupload")) {
        counts.preupload++;
        return new Response(JSON.stringify({
          chunk_size: CHUNK, auth: "auth", endpoint: "//upos-cs.bilivideo.com",
          biz_id: "1", upos_uri: "upos://bucket/fake.ts", OK: 1,
        }), { status: 200 });
      }
      if (method === "POST" && u.searchParams.has("uploads")) return new Response(JSON.stringify({ upload_id: "uid" }), { status: 200 });
      if (method === "PUT") return new Response("", { status: 200 });
      counts.complete++;
      return new Response(JSON.stringify({ OK: 1, key: "bucket/ok123.ts" }), { status: 200 });
    }) as unknown as typeof fetch;

  it("扫到跳变 → 不 complete、不走整文件回退、spool 保留", { timeout: 30000 }, async () => {
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 5));
    const counts = { preupload: 0, complete: 0 };
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "gap.ts", sizeCap: cap, spoolDir: dir, line: "txa",
      fetchImpl: mkFetch(counts),
      probeDuration: async () => 60,
      scanDtsGap: async () => ({ streamIndex: 0, fromSec: 1249, toSec: 13750 }),
      signal: new AbortController().signal,
    });
    expect(r.tsGap).toEqual({ streamIndex: 0, fromSec: 1249, toSec: 13750 });
    expect(r.uploadError).toMatch(/时间戳跳变/);
    expect(r.stemOfCompleted).toBeUndefined();
    expect(r.usedFileFallback).toBe(false);
    expect(counts.complete).toBe(0);
    expect(counts.preupload).toBe(1); // 回退会再开一次会话;这里不允许
    expect(existsSync(join(dir, "gap.held-gap.ts"))).toBe(true);
  });

  it("块上传已失败时也要扫描:跳变不得经整文件回退传出,spool 改名保留", { timeout: 30000 }, async () => {
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 5));
    const counts = { preupload: 0, complete: 0 };
    const ok = mkFetch(counts);
    // Streaming PUTs fail so runSegment reports uploadError; the scan must still run.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PUT") return new Response("boom", { status: 500 });
      return ok(input, init);
    }) as unknown as typeof fetch;
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "gapfail.ts", sizeCap: cap, spoolDir: dir, line: "txa",
      fetchImpl,
      probeDuration: async () => 60,
      scanDtsGap: async () => ({ streamIndex: 1, fromSec: 10, toSec: 9000 }),
      signal: new AbortController().signal,
    });
    expect(r.tsGap).toBeDefined();
    expect(r.usedFileFallback).toBe(false);
    expect(counts.preupload).toBe(1);
    expect(counts.complete).toBe(0);
    // Held spool is renamed so the orphan sweep pattern (plain spool name) cannot match it.
    expect(existsSync(join(dir, "gapfail.ts"))).toBe(false);
    expect(existsSync(join(dir, "gapfail.held-gap.ts"))).toBe(true);
  });

  it("干净 → 照常 complete", { timeout: 30000 }, async () => {
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 5));
    const counts = { preupload: 0, complete: 0 };
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "ok.ts", sizeCap: cap, spoolDir: dir, line: "txa",
      fetchImpl: mkFetch(counts),
      probeDuration: async () => 60,
      scanDtsGap: async () => null,
      signal: new AbortController().signal,
    });
    expect(r.tsGap).toBeUndefined();
    expect(r.uploadError).toBeUndefined();
    expect(r.stemOfCompleted).toBe("ok123");
    expect(counts.complete).toBe(1);
  });

  it("扫描无法判定(undefined)→ 不拦截,按原流程 complete", { timeout: 30000 }, async () => {
    const cap = CHUNK * 3;
    installFakeFfmpeg(Buffer.alloc(cap, 5));
    const counts = { preupload: 0, complete: 0 };
    const r = await pumpSegment({
      cookiesPath: COOKIES, args: ["-fake"], fileName: "unk.ts", sizeCap: cap, spoolDir: dir, line: "txa",
      fetchImpl: mkFetch(counts),
      probeDuration: async () => 60,
      scanDtsGap: async () => undefined,
      signal: new AbortController().signal,
    });
    expect(r.tsGap).toBeUndefined();
    expect(r.stemOfCompleted).toBe("ok123");
  });
});
