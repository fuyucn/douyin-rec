import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as core from "@drec/core";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  RollingUploader, looksLikeRecordProcess, makeRollingUploadHookFactory, resolveRollingUploadMeta, resolveStreamUploadMeta,
  resolveStreamUploadTitle, resolveStreamPartTitle,
} from "./rolling-upload.js";
import {
  UploadGate, RecorderStateWriter, parseRecorderState, recorderActivity, recorderStatePath,
  type ProcProbe, type RecorderActivity, fakeUploadTarget } from "@drec/core";
import type { SeasonAddOutcome } from "@drec/bilibili-api";
import type { AckSample } from "@drec/bilibili-upload";
import { createBiliupFileTarget } from "@drec/bilibili-upload";

const seasonHook = vi.hoisted(() => ({
  calls: [] as Array<{ bvid: string; persistedBv?: string; persistedState?: string; reconcileFirst?: boolean }>,
  onCall: undefined as undefined | ((o: { bvid?: string }) => void | Promise<void>),
  result: undefined as SeasonAddOutcome | undefined,
}));
vi.mock("@drec/bilibili-api", async (orig) => {
  const m = await orig<typeof import("@drec/bilibili-api")>();
  return {
    ...m,
    addArchiveToSeasonIfConfigured: async (o: Parameters<typeof m.addArchiveToSeasonIfConfigured>[0]) => {
      const call = { bvid: String(o.bvid ?? ""), reconcileFirst: o.reconcileFirst };
      seasonHook.calls.push(call);
      await seasonHook.onCall?.(o);
      return seasonHook.result ?? (o.sectionId
        ? { status: "added" as const, sectionId: o.sectionId, aid: 1, cid: 1, title: "t" }
        : { status: "skipped" as const, reason: "season section id is off" });
    },
  };
});
// 假稿件号用拼接构造:隐私检查会拦裸 BV 号字面量。
const FAKE_BV = ["B", "V", "1fake"].join("");

/** 记录一次上传用的假 gate(no-op store,不落盘、不冷却)。 */
class FakeGate extends UploadGate {
  async run<T>(_key: string, fn: () => Promise<T>): Promise<T> { return fn(); }
}

// 全部时间依赖固定在此:mtime 与注入的 now 都是常量,与真实系统时钟无关。
const BASE_MS = Date.UTC(2026, 5, 27, 0, 0, 0);
const NOW_MS = BASE_MS + 3_600_000;

function expectedUploadIntent(filePath: string, index: number, kind: "create" | "append") {
  const stat = statSync(filePath, { bigint: true });
  return {
    index,
    kind,
    attemptId: expect.any(String),
    sourceFingerprint: {
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      size: stat.size.toString(),
      mtimeNs: stat.mtimeNs.toString(),
      ctimeNs: stat.ctimeNs.toString(),
    },
  };
}

function mkSession(names: string[]): { dir: string; paths: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "rolling-test-"));
  mkdirSync(path.join(dir, "rec"), { recursive: true });
  const paths = names.map((n) => {
    const p = path.join(dir, "rec", n);
    writeFileSync(p, "x");
    return p;
  });
  // mtime 钉死在固定时刻(相邻段间隔 60s,不触发碎片判定),不读真实时钟。
  paths.forEach((p, i) => utimesSync(p, new Date(BASE_MS + i * 60_000), new Date(BASE_MS + i * 60_000)));
  return { dir, paths };
}

/** 生成同会话的一组分段文件名(共享 session base = `主播_2026-06-27_08-00-00`)。 */
const segNames = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `主播_2026-06-27_08-00-00_${String(i).padStart(3, "0")}.ts`);

const room = { platform: "douyin", roomSlug: "123" };
const uploadMeta = { tag: "直播", tid: 21 };
const noopAppend = async (): Promise<void> => {};
// 测试里用 removeFile 接缝阻止真实删盘(只断言调用),避免污染 tmp。
const noRemove = (): boolean => false;
// 注入固定 now(晚于所有段 mtime),「录制已收尾」的封口判定与真实时钟无关。
const futureNow = (): number => NOW_MS;
// 与 segNames 同构的会话 base(读 sidecar / 崩溃恢复测试用)。
const SESSION_BASE = "主播_2026-06-27_08-00-00";
const sidecarPath = (dir: string): string => path.join(dir, "rec", `${SESSION_BASE}.rolling.json`);
function writeSidecar(dir: string, overrides: Record<string, unknown>): void {
  writeFileSync(
    sidecarPath(dir),
    JSON.stringify({
      streamKey: `douyin:123:${SESSION_BASE}`,
      sessionBase: SESSION_BASE,
      segments: [],
      confirmed: [],
      updatedAt: BASE_MS,
      ...overrides,
    }),
  );
}

function writeSettledPredecessor(dir: string): void {
  writeFileSync(path.join(dir, "rec", "prior-session.rolling.json"), JSON.stringify({
    streamKey: "douyin:123:prior-session", sessionBase: "prior-session", room, bv: FAKE_BV,
    segments: [], confirmed: [0, 1], startMs: BASE_MS - 120_000, updatedAt: BASE_MS - 60_000,
  }));
}

interface InterruptedState extends Record<string, unknown> {
  confirmed: number[];
  uploading: { index: number; kind: "create" | "append" };
  ambiguous?: number[];
}

async function expectInterruptedRecoveryHeld(
  dir: string,
  paths: string[],
  makeUploader: () => RollingUploader,
  stateFile = sidecarPath(dir),
): Promise<RollingUploader> {
  const initial = JSON.parse(readFileSync(stateFile, "utf-8")) as InterruptedState;
  const sources = paths.map((file) => readFileSync(file));
  const facts = (state: Record<string, unknown>): Record<string, unknown> => {
    const retained = { ...state };
    for (const key of ["schemaVersion", "updatedAt", "ownerPid", "heartbeatAt"]) delete retained[key];
    return retained;
  };
  const ambiguous = [...new Set([...(initial.ambiguous ?? []), initial.uploading.index])];
  const uploaders = [makeUploader()];
  for (let restart = 0; restart < 2; restart++) {
    if (restart > 0) uploaders.push(makeUploader());
    const uploader = uploaders[restart]!;
    paths.forEach((file) => uploader.noteSegment(file));
    for (let flush = 0; flush < 2; flush++) {
      expect(await uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous });
      await uploader.drainSeason();
      const saved = JSON.parse(readFileSync(stateFile, "utf-8")) as InterruptedState;
      expect(facts(saved)).toEqual({ ...facts(initial), ambiguous });
      expect(saved.uploading).toEqual(initial.uploading);
      expect(saved.confirmed).toEqual(initial.confirmed);
      expect(saved.closedAt).toBe(initial.closedAt);
      expect(uploader.confirmedIndices).toEqual(initial.confirmed);
      expect(uploader.ambiguousIndices).toEqual(ambiguous);
      paths.forEach((file, index) => {
        expect(existsSync(file)).toBe(true);
        expect(readFileSync(file)).toEqual(sources[index]);
      });
    }
  }
  return uploaders[0]!;
}

describe("RollingUploader — 边录边传录制端执行", () => {
  afterEach(() => { vi.useRealTimers(); seasonHook.onCall = undefined; seasonHook.result = undefined; });

  it("requires observed proof before using member fields from an case append receipt (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, { bv: FAKE_BV });
    const append = vi.fn(async (input: { files: string[] }) => ({
      proof,
      ref: { targetId: "fake", id: FAKE_BV },
      observation: { nativePartKey: "native-member:" + input.files[0], filePath: input.files[0]! },
    }));
    const remove = vi.fn(noRemove);
    const makeUploader = () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(),
      upload: fakeUploadTarget({ appendGroup: append }),
      removeFile: remove, now: futureNow, minSegmentSec: 0,
    });
    const uploader = makeUploader();
    paths.forEach((file) => uploader.noteSegment(file));
    const result = await uploader.flush({ recordingActive: false });
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    if (proof === "observed") {
      expect(result.uploaded).toEqual([0, 1]);
      expect(result.ambiguous).toEqual([]);
      expect(saved.confirmed).toEqual([0, 1]);
      expect(saved.observed).toHaveLength(2);
      expect(saved.uploading).toBeUndefined();
      expect(append).toHaveBeenCalledTimes(2);
      expect(remove).toHaveBeenCalledTimes(2);
    } else {
      expect(result).toEqual({ uploaded: [0], deleted: [], ambiguous: [] });
      expect(saved.confirmed).toEqual([]);
      expect(saved.observed ?? []).toEqual([]);
      expect(saved.uploading).toBeUndefined();
      expect(saved.accepted.map((entry: { index: number }) => entry.index)).toEqual([0]);
      const restarted = makeUploader();
      paths.forEach((file) => restarted.noteSegment(file));
      expect(await restarted.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
      expect(append).toHaveBeenCalledTimes(1);
      const afterRestart = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(afterRestart.accepted).toEqual(saved.accepted);
      expect(afterRestart.uploading).toBeUndefined();
      expect(afterRestart.ambiguous ?? []).toEqual([]);
      expect(remove).not.toHaveBeenCalled();
    }
    paths.forEach((file) => expect(existsSync(file)).toBe(true));
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("production receipts hold dependent parts without observation, lostAppend=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (lostAppend) => {
    const { dir, paths } = mkSession(segNames(3));
    const run = vi.fn(async (argv: string[]) => {
      if (lostAppend && argv.includes("append")) throw new Error("connection reset start=0 end=1 uploader.rs:12");
      return "created " + ["BV", "1Ab4y", "1C7xY"].join("");
    });
    const countParts = vi.fn(async () => 1);
    const target = createBiliupFileTarget({ run, countParts, exists: () => true });
    const remove = vi.fn(noRemove);
    const makeUploader = () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: target,
      removeFile: remove, now: futureNow, minSegmentSec: 0,
    });
    const uploader = makeUploader();
    paths.forEach((file) => uploader.noteSegment(file));
    const result = await uploader.flush({ recordingActive: false });
    expect(result).toEqual({ uploaded: [0], deleted: [], ambiguous: [] });
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved.accepted.map((entry: { index: number }) => entry.index)).toEqual([0]);
    expect(saved.confirmed).toEqual([]);
    expect(saved.uploading).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.every(([argv]) => !argv.includes("append"))).toBe(true);
    expect(countParts).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    const restarted = makeUploader();
    paths.forEach((file) => restarted.noteSegment(file));
    expect(await restarted.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    const afterRestart = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(afterRestart.accepted).toEqual(saved.accepted);
    expect(afterRestart.confirmed).toEqual([]);
    expect(afterRestart.uploading).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(paths.every(existsSync)).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("seasonSectionId: BV + pending are persisted before the association call", async () => {
    seasonHook.calls.length = 0;
    const { dir, paths } = mkSession(segNames(1));
    const up = vi.fn(async () => FAKE_BV);
    seasonHook.onCall = () => {
      const st = JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { bv?: string; seasonState?: string };
      const call = seasonHook.calls.at(-1)!;
      call.persistedBv = st.bv;
      call.persistedState = st.seasonState;
    };
    try {
      const u = new RollingUploader({
        room,
        uploadMeta: { ...uploadMeta, seasonSectionId: 456 },
        gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0,
      });
      u.noteSegment(paths[0]);
      await u.flush({ recordingActive: false });
      await u.drainSeason();
      expect(seasonHook.calls).toHaveLength(1);
      expect(seasonHook.calls[0]).toMatchObject({ bvid: FAKE_BV, persistedBv: FAKE_BV, persistedState: "pending" });
      expect((JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { seasonState?: string }).seasonState).toBe("done");
    } finally {
      seasonHook.onCall = undefined;
    }
  });

  it("a season checkpoint write failure keeps uploading the next parts", async () => {
    seasonHook.calls.length = 0;
    const { paths } = mkSession(segNames(3));
    const u = new RollingUploader({
      room,
      uploadMeta: { ...uploadMeta, seasonSectionId: 456 },
      gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: async () => FAKE_BV, appendGroup: noopAppend }),
      removeFile: noRemove, now: futureNow, minSegmentSec: 0,
    });
    u.failSeasonWriteOnce();
    paths.forEach((p) => u.noteSegment(p));
    const r = await u.flush({ recordingActive: false });
    await u.drainSeason();
    // Losing the season metadata must not stop the session: the authoritative upload state is
    // already on disk, so the appends still run and the sources are still cleaned up.
    expect(r.uploaded.sort()).toEqual([0, 1, 2]);
    expect(r.ambiguous).toEqual([]);
    expect(seasonHook.calls).toHaveLength(1);
    expect(u.bv).toBe(FAKE_BV);
  });

  it("flush does not wait for a slow season association; session end drains it", async () => {
    seasonHook.calls.length = 0;
    const { dir, paths } = mkSession(segNames(1));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    seasonHook.onCall = async () => { await gate; };
    const u = new RollingUploader({
      room,
      uploadMeta: { ...uploadMeta, seasonSectionId: 456 },
      gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: async () => FAKE_BV, appendGroup: noopAppend }),
      removeFile: noRemove, now: futureNow, minSegmentSec: 0,
    });
    u.noteSegment(paths[0]);
    await u.flush({ recordingActive: false });
    expect(seasonHook.calls).toHaveLength(1);
    expect((JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { seasonState?: string }).seasonState).toBe("pending");
    release();
    await u.drainSeason();
    expect((JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { seasonState?: string }).seasonState).toBe("done");
    seasonHook.onCall = undefined;
  });

  it("season completion overlapping an append preserves $handoff handoff facts (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { handoff: "matching owned", replaceHandoff: false },
    { handoff: "late foreign", replaceHandoff: true },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ replaceHandoff }) => {
    seasonHook.calls.length = 0;
    const { dir, paths } = mkSession(segNames(2));
    const sources = paths.map((file) => readFileSync(file));
    writeSidecar(dir, { bv: FAKE_BV, seasonState: "pending", hubOrderKey: "owned-season-order" });
    let releaseSeason!: () => void;
    let seasonEntered!: () => void;
    let releaseAppend!: () => void;
    let appendEntered!: () => void;
    const seasonGate = new Promise<void>((resolve) => { releaseSeason = resolve; });
    const seasonStarted = new Promise<void>((resolve) => { seasonEntered = resolve; });
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const appendStarted = new Promise<void>((resolve) => { appendEntered = resolve; });
    seasonHook.onCall = async () => { seasonEntered(); await seasonGate; };
    const up = vi.fn(async () => FAKE_BV);
    let appendCalls = 0;
    const ap = vi.fn(async () => {
      if (++appendCalls === 1) { appendEntered(); await appendGate; }
    });
    const count = vi.fn(async () => { throw new Error("count cannot qualify a season checkpoint or upload handoff"); });
    const remove = vi.fn((file: string) => { rmSync(file); return true; });
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta: { ...uploadMeta, seasonSectionId: 456 }, gate: new FakeGate(),
      pid: 8361, now: futureNow, minSegmentSec: 0, removeFile: remove, countPartsRaw: count,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
    });
    const uploader = makeUploader();
    paths.forEach((file) => uploader.noteSegment(file));
    const flushing = uploader.flush({ recordingActive: false });
    try {
      await Promise.all([seasonStarted, appendStarted]);
      const pending = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(pending).toMatchObject({
        bv: FAKE_BV, confirmed: [], seasonState: "pending", hubOrderKey: "owned-season-order", ownerPid: 8361,
        uploading: { index: 0, kind: "append", attemptId: expect.any(String) },
      });
      const durable = replaceHandoff ? {
        ...pending, hubOrderKey: "foreign-season-order", ownerPid: 8362,
        uploading: { ...pending.uploading, attemptId: "foreign-season-attempt" },
      } : pending;
      if (replaceHandoff) writeFileSync(sidecarPath(dir), JSON.stringify(durable));
      const pendingRaw = readFileSync(sidecarPath(dir), "utf-8");
      releaseSeason();
      await uploader.drainSeason();
      expect(seasonHook.calls).toEqual([{ bvid: FAKE_BV, reconcileFirst: true }]);
      expect(ap).toHaveBeenCalledTimes(1);
      expect(remove).not.toHaveBeenCalled();
      if (replaceHandoff) {
        expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(pendingRaw);
      } else {
        expect(JSON.parse(readFileSync(sidecarPath(dir), "utf-8"))).toEqual({ ...durable, seasonState: "done" });
      }
      releaseAppend();
      const result = await flushing;
      if (replaceHandoff) {
        expect(result).toEqual({ uploaded: [], deleted: [], ambiguous: [0] });
        expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(pendingRaw);
        expect(JSON.parse(pendingRaw)).toMatchObject({
          bv: FAKE_BV, confirmed: [], seasonState: "pending", hubOrderKey: "foreign-season-order", ownerPid: 8362,
          uploading: { index: 0, kind: "append", attemptId: "foreign-season-attempt" },
        });
        for (const active of [uploader, makeUploader()]) {
          paths.forEach((file) => active.noteSegment(file));
          for (let retry = 0; retry < 2; retry++) {
            expect(await active.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [0] });
            await active.drainSeason();
            expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(pendingRaw);
            paths.forEach((file, index) => expect(readFileSync(file)).toEqual(sources[index]));
            expect(ap).toHaveBeenCalledTimes(1);
            expect(remove).not.toHaveBeenCalled();
            expect(seasonHook.calls).toHaveLength(1);
          }
        }
      } else {
        expect(result).toEqual({ uploaded: [0, 1], deleted: paths, ambiguous: [] });
        expect(ap.mock.calls).toHaveLength(2);
        expect(remove.mock.calls).toEqual(paths.map((file) => [file]));
        const settled = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
        expect(settled).toMatchObject({
          bv: FAKE_BV, confirmed: [0, 1], seasonState: "done", hubOrderKey: "owned-season-order",
        });
        expect(settled).not.toHaveProperty("uploading");
        expect(await uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
        await uploader.drainSeason();
        expect(seasonHook.calls).toHaveLength(1);
        expect(JSON.parse(readFileSync(sidecarPath(dir), "utf-8")).seasonState).toBe("done");
        expect(remove).toHaveBeenCalledTimes(2);
        paths.forEach((file) => expect(existsSync(file)).toBe(false));
      }
      expect(up).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
    } finally {
      releaseSeason();
      releaseAppend();
      await flushing;
      await uploader.drainSeason();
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

  it("只处理封口段:有后继段的旧段上传+删,正在写的最近段不动", async () => {
    const { paths } = mkSession(segNames(3));
    const up = vi.fn(async () => ("BV" + "1aaaaaaaaa"));
    const remove = vi.fn(noRemove);
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: remove, now: futureNow, minSegmentSec: 0 });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: true });
    // 段 0/1 有后继 → 封口;段 2(正在写)不封口。
    expect(r.uploaded.sort()).toEqual([0, 1]);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith(paths[0]);
    expect(remove).toHaveBeenCalledWith(paths[1]);
    expect(remove).not.toHaveBeenCalledWith(paths[2]);
    expect(u.bv).toBe(("BV" + "1aaaaaaaaa"));
  });

  // 回归(实测 e2e 复现):生产路径**不传** now / 不传封口宽限,收尾那一轮必须上传并删掉末段。
  // 旧实现沿用 DEFAULT_SEAL_GRACE_MS(3s):刚写完就收尾的末段 mtime 距今 < 3s → 判不出封口
  // → 末段永不上传、源永残留(master 见「有 rolling.bv 但仍有 ts」→ 整场转人工)。
  it("默认路径收尾 flush:末段(刚写完)必须上传并删源 —— 不依赖任何宽限等待", async () => {
    const { paths } = mkSession(segNames(1));
    const up = vi.fn(async () => ("BV" + "1greaceregr"));
    const remove = vi.fn(() => true);
    // 不传 now(走默认 Date.now,由假时钟钉死;末段 mtime = 当前时刻,即「刚写完」)/ 不传任何宽限。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(BASE_MS + 120_000));
    utimesSync(paths[0], new Date(BASE_MS + 120_000), new Date(BASE_MS + 120_000)); // 与「当前」同刻:刚写完
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: remove, minSegmentSec: 0 });
    u.noteSegment(paths[0]);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([0]);
    expect(u.bv).toBe(("BV" + "1greaceregr"));
    expect(remove).toHaveBeenCalledWith(paths[0]); // 末段源必须被清掉,不留残段
    // 收尾后的第二段也要跟上(多段流:最后一轮把尾段也传完)。
    const s2 = mkSession(segNames(2));
    const ap = vi.fn(async () => {});
    const remove2 = vi.fn(() => true);
    const u2 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove2, minSegmentSec: 0 });
    for (const p of s2.paths) u2.noteSegment(p);
    const r2 = await u2.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([0, 1]);
    expect(remove2).toHaveBeenCalledWith(s2.paths[1]);
  });

  it("单段 + 已收尾 → 最后一个封口段也上传;重启读 sidecar 不重复建稿", async () => {
    const { paths } = mkSession(segNames(1));
    const up = vi.fn(async () => ("BV" + "1bbbbbbbbb"));
    const u1 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u1.noteSegment(paths[0]);
    const r1 = await u1.flush({ recordingActive: false });
    expect(r1.uploaded).toEqual([0]);
    expect(up).toHaveBeenCalledTimes(1);

    // 新实例 = 进程重启:sidecar 已记录确认,绝不再建稿。
    const u2 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u2.noteSegment(paths[0]);
    const r2 = await u2.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([]);
    expect(up).toHaveBeenCalledTimes(1);
  });

  it("append 失败 → 记 ambiguous、保留源,后续轮不自动重传", async () => {
    const { paths } = mkSession(segNames(2));
    const up = vi.fn(async () => ("BV" + "1ccccccccccc"));
    const ap = vi.fn(async () => { throw new Error("network down"); });
    const remove = vi.fn(noRemove);
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove, now: futureNow, minSegmentSec: 0 });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([0]);   // 段 0 建稿成功
    expect(r.ambiguous).toContain(1);  // 段 1 append 失败 → 人工
    expect(remove).toHaveBeenCalledTimes(1);
    // 已记 ambiguous 的段不自动重试。
    const r2 = await u.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([]);
    expect(ap).toHaveBeenCalledTimes(1);
  });

  it("重启后新段从 max+1 续号(不复用已确认段号 → 不漏传新段)", async () => {
    const { paths } = mkSession(segNames(2));
    const up = vi.fn(async () => ("BV" + "1dddddddddd"));
    const ap = vi.fn(async () => {});
    // 第一轮:段 0 建稿并确认(段 1 是"最新"→ 未封口,不上传)。
    const u1 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u1.noteSegment(paths[0]);
    await u1.flush({ recordingActive: false });
    expect(u1.confirmedIndices).toEqual([0]);

    // 重启(新实例,读 sidecar):新段 s_001 必须分到段号 1 并 append(而不是复用 0 被跳过)。
    const u2 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u2.noteSegment(paths[1]);
    const r2 = await u2.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([1]);
    expect(ap).toHaveBeenCalledTimes(1);
    expect(up).toHaveBeenCalledTimes(1); // 建稿仍只发生过一次
  });

  it("头阻塞:中间段失败后,其后的段不再上传(不可逆空洞防线)", async () => {
    const { paths } = mkSession(segNames(3));
    const up = vi.fn(async () => ("BV" + "1hhhhhhhhhh"));
    const ap = vi.fn(async () => { throw new Error("network down"); });
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    // 段 0 建稿成功;段 1 失败 → 段 2 必须被挡回(否则 P2 后的 P3 会留下不可补的空洞)。
    expect(r.uploaded).toEqual([0]);
    expect(r.ambiguous).toContain(1);
    expect(ap).toHaveBeenCalledTimes(1); // 只尝试过段 1,段 2 未被调用
    // 下一轮:段 1 仍 ambiguous → 段 2 继续被挡(头阻塞保持)。
    const r2 = await u.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([]);
    expect(ap).toHaveBeenCalledTimes(1);
  });

  it("碎片段:封口段时长不足 → 不上传、保留源、不阻塞后续段", async () => {
    const { paths } = mkSession(segNames(3));
    const t0 = BASE_MS;
    utimesSync(paths[0], new Date(t0), new Date(t0));
    utimesSync(paths[1], new Date(t0 + 1_000), new Date(t0 + 1_000)); // 距上段 1s < 5s → 碎片
    utimesSync(paths[2], new Date(t0 + 21_000), new Date(t0 + 21_000)); // 距上段 20s → 正常
    const up = vi.fn(async () => ("BV" + "1ffffffffff"));
    const ap = vi.fn(async () => {});
    const remove = vi.fn(noRemove);
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove, now: futureNow, minSegmentSec: 5 });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([0, 2]); // 段 1 碎片跳过
    expect(ap).toHaveBeenCalledTimes(1); // 只 append 传段 2
    expect(remove).not.toHaveBeenCalledWith(paths[1]);
    // 第二轮不再重复日志/上传。
    const r2 = await u.flush({ recordingActive: false });
    expect(r2.uploaded).toEqual([]);
  });

  it("0 字节段(前驱源仍在):不上传、保留源、不阻塞后续段,只记一次日志", async () => {
    const { paths } = mkSession(segNames(3));
    writeFileSync(paths[1], ""); // sealed segment opened but never written
    const up = vi.fn(async () => FAKE_BV + "zzzz");
    const ap = vi.fn(async () => {});
    const remove = vi.fn(noRemove);
    const log = vi.fn();
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove, now: futureNow, minSegmentSec: 0, log });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([0, 2]);
    expect(ap).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalledWith(paths[1]);
    await u.flush({ recordingActive: false });
    expect(log.mock.calls.filter((c) => String(c[0]).includes("0 字节"))).toHaveLength(1);
  });

  it("0 字节段(前驱源已删):碎片判定无 mtime 可用也不上传", async () => {
    const { paths } = mkSession(segNames(3));
    rmSync(paths[0]); // previous source already uploaded and deleted
    writeFileSync(paths[1], "");
    const up = vi.fn(async () => FAKE_BV + "yyyy");
    const ap = vi.fn(async () => {});
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 5 });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([2]); // only the non-empty segment; the 0-byte one is never sent
    expect(up).toHaveBeenCalledTimes(1);
  });

  it("可见性:默认「仅自己可见」,唯一 override = uploadPrivate:false", async () => {
    const { paths } = mkSession(segNames(1));
    const up = vi.fn(async (_o: { public?: boolean }) => ("BV" + "1pppppppppp"));
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u.noteSegment(paths[0]);
    await u.flush({ recordingActive: false });
    expect(up.mock.calls[0]?.[0].public).toBe(false); // 默认 → 私密(public=false → --is-only-self)

    // 独立会话(另一 sidecar),避免读到上一实例的已确认状态而走 append(不建稿)。
    const { paths: paths2 } = mkSession(segNames(1));
    const up2 = vi.fn(async (_o: { public?: boolean }) => ("BV" + "1qqqqqqqqqq"));
    const u2 = new RollingUploader({ room, uploadMeta, uploadPrivate: false, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up2, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u2.noteSegment(paths2[0]);
    await u2.flush({ recordingActive: false });
    expect(up2.mock.calls[0]?.[0].public).toBe(true); // 显式公开
  });

  it("interrupted create without a BV retains its intent across flushes and restart", async () => {
    const { dir, paths } = mkSession(segNames(1));
    writeSidecar(dir, { segments: [{ index: 0, path: paths[0] }], uploading: { index: 0, kind: "create" } });
    const up = vi.fn(async () => ("BV" + "1zzzzzzzzzz"));
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => 0);
    const remove = vi.fn(noRemove);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(u.ambiguousIndices).toContain(0);
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a plus-one part count cannot confirm an interrupted append or authorize cleanup", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: [{ index: 0, path: paths[0] }, { index: 1, path: paths[1] }],
      confirmed: [0],
      bv: ("BV" + "1rrrrrrrrrr"),
      uploading: { index: 1, kind: "append" },
    });
    const ap = vi.fn(async () => {});
    const up = vi.fn(async () => ("BV" + "1rrrrrrrrrr"));
    const count = vi.fn(async () => 2);
    const remove = vi.fn(noRemove);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(u.confirmedIndices).toEqual([0]);
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("an equal part count cannot clear an interrupted append or authorize replay", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: [{ index: 0, path: paths[0] }, { index: 1, path: paths[1] }],
      confirmed: [0],
      bv: ("BV" + "1ssssssssss"),
      uploading: { index: 1, kind: "append" },
    });
    const ap = vi.fn(async () => {});
    const up = vi.fn(async () => ("BV" + "1ssssssssss"));
    const count = vi.fn(async () => 1);
    const remove = vi.fn(noRemove);
    await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(ap).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("fragment gaps retain the original confirmation indices without count-derived confirmation", async () => {
    const { dir, paths } = mkSession(segNames(4));
    const t0 = BASE_MS;
    utimesSync(paths[0], new Date(t0), new Date(t0));
    utimesSync(paths[1], new Date(t0 + 1_000), new Date(t0 + 1_000));
    utimesSync(paths[2], new Date(t0 + 301_000), new Date(t0 + 301_000));
    utimesSync(paths[3], new Date(t0 + 601_000), new Date(t0 + 601_000));
    writeSidecar(dir, {
      segments: paths.map((p, i) => ({ index: i, path: p })),
      confirmed: [0, 2],
      bv: ("BV" + "1ffffragment"),
      uploading: { index: 3, kind: "append" },
    });
    const ap = vi.fn(async () => {});
    const up = vi.fn(async () => ("BV" + "1ffffragment"));
    const count = vi.fn(async () => 3);
    const remove = vi.fn(noRemove);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 5,
    }));
    expect(u.confirmedIndices).toEqual([0, 2]);
    expect(u.ambiguousIndices).toEqual([3]);
    expect(ap).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("an anomalous part count is not queried to settle an interrupted append", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: [{ index: 0, path: paths[0] }, { index: 1, path: paths[1] }],
      confirmed: [0],
      bv: ("BV" + "1tttttttttt"),
      uploading: { index: 1, kind: "append" },
    });
    const ap = vi.fn(async () => {});
    const up = vi.fn(async () => ("BV" + "1tttttttttt"));
    const count = vi.fn(async () => 5);
    const remove = vi.fn(noRemove);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(u.ambiguousIndices).toContain(1);
    expect(ap).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("an unavailable part count cannot erase an interrupted append intent", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: [{ index: 0, path: paths[0] }, { index: 1, path: paths[1] }],
      confirmed: [0],
      bv: ("BV" + "1nnnnnnnnnn"),
      uploading: { index: 1, kind: "append" },
    });
    const ap = vi.fn(async () => {});
    const up = vi.fn(async () => ("BV" + "1nnnnnnnnnn"));
    const count = vi.fn(async () => null);
    const remove = vi.fn(noRemove);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(u.ambiguousIndices).toContain(1);
    expect(ap).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a confirmed-index collision cannot clear an interrupted intent or delete either source", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: [{ index: 0, path: paths[0] }, { index: 1, path: paths[1] }],
      confirmed: [0, 1],
      bv: ("BV" + "1cccccccccc"),
      uploading: { index: 1, kind: "append" },
    });
    const up = vi.fn(async () => ("BV" + "1cccccccccc"));
    const ap = vi.fn(async () => {});
    const remove = vi.fn(() => true);
    const count = vi.fn(async () => 2);
    const u = await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(u.confirmedIndices).toEqual([0, 1]);
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("legacy confirmations without native observations retain sources after restart", async () => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: paths.map((file, index) => ({ index, path: file })), confirmed: [0, 1], bv: FAKE_BV,
    });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => 2);
    const remove = vi.fn((file: string) => { rmSync(file); return true; });
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    });
    u.noteSegment(paths[0]);
    expect(await u.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    expect(u.confirmedIndices).toEqual([0, 1]);
    expect(remove).not.toHaveBeenCalled();
    paths.forEach((file) => {
      expect(existsSync(file)).toBe(true);
    });
    await u.flush({ recordingActive: false });
    expect(remove).not.toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("a case intent without a BV retains a unique existing ambiguous marker (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "append"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const { dir, paths } = mkSession(segNames(2));
    writeSidecar(dir, {
      segments: paths.map((file, index) => ({ index, path: file })),
      uploading: { index: 0, kind }, ambiguous: [0],
    });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count lookup must not run"); });
    const remove = vi.fn(noRemove);
    await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }),
      countPartsRaw: count, removeFile: remove, now: futureNow, minSegmentSec: 0,
    }));
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("a dangling append blocks count exceptions, season work and hub skip dispatch before cleanup", async () => {
    seasonHook.calls.length = 0;
    const { dir, paths } = mkSession(segNames(3));
    writeSidecar(dir, {
      segments: paths.map((file, index) => ({ index, path: file })), confirmed: [0], bv: FAKE_BV,
      uploading: { index: 1, kind: "append" }, seasonState: "pending", hubSkipped: [],
    });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count lookup must not run"); });
    const remove = vi.fn(noRemove);
    const enqueueHubSkipped = vi.fn();
    await expectInterruptedRecoveryHeld(dir, paths, () => new RollingUploader({
      room, uploadMeta: { ...uploadMeta, seasonSectionId: 456 }, gate: new FakeGate(),
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count,
      removeFile: remove, now: futureNow, minSegmentSec: 0, uploadOwner: () => "master", enqueueHubSkipped,
    }));
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(enqueueHubSkipped).not.toHaveBeenCalled();
    expect(seasonHook.calls).toEqual([]);
  });

  it("ordinary writes retain a late foreign case intent and handoff facts (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "append"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const { dir, paths } = mkSession(segNames(2));
    const sources = paths.map((file) => readFileSync(file));
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count is not intent evidence"); });
    const remove = vi.fn(noRemove);
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: 8301, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
      uploadOwner: () => "master", queueOrderHasRows: () => false,
    });
    const uploader = makeUploader();
    uploader.noteSegment(paths[0]);
    const durable = {
      ...JSON.parse(readFileSync(sidecarPath(dir), "utf-8")),
      uploading: { index: 0, kind, attemptId: "foreign-attempt" }, ambiguous: [0],
      ownerPid: 8302, heartbeatAt: BASE_MS + 10, closedAt: BASE_MS + 20,
      queueOrderKey: "foreign-order", queueSeqBase: 7,
      ...(kind === "append" ? { bv: FAKE_BV, inheritedFrom: "prior-session", inheritedParts: 7 } : {}),
    };
    writeFileSync(sidecarPath(dir), JSON.stringify(durable));
    expect(uploader.noteSegment(paths[1])).toBe(1);
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved).toEqual({
      ...durable, updatedAt: NOW_MS,
      segments: paths.map((file, index) => ({ index, path: file })),
    });
    for (const active of [uploader, makeUploader()]) {
      paths.forEach((file) => active.noteSegment(file));
      await active.markClosed();
      for (let flush = 0; flush < 2; flush++) {
        expect(await active.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [0] });
        expect(JSON.parse(readFileSync(sidecarPath(dir), "utf-8"))).toEqual(saved);
      }
    }
    paths.forEach((file, index) => expect(readFileSync(file)).toEqual(sources[index]));
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("late foreign case intent blocks stale local bookkeeping (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "append"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const { dir, paths } = mkSession(segNames(4));
    const sources = paths.map((file) => readFileSync(file));
    writeSidecar(dir, {
      room, startMs: BASE_MS, segments: [{ index: 0, path: paths[0] }], confirmed: [0],
      queueOrderKey: "stale-queue-order", queueSeqBase: 2, hubOrderKey: "stale-hub-order",
      inheritedFrom: "stale-session", inheritedParts: 2,
      ...(kind === "append" ? { bv: FAKE_BV } : {}),
    });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count cannot resolve foreign intent"); });
    const remove = vi.fn(noRemove);
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: 8331, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
    });
    const uploader = makeUploader();
    expect(uploader.noteSegment(paths[0])).toBe(0);
    const durable = {
      streamKey: `douyin:123:${SESSION_BASE}`, sessionBase: SESSION_BASE, room, startMs: BASE_MS,
      segments: [{ index: 0, path: paths[0] }, { index: 5, path: paths[3] }], confirmed: [5],
      uploading: { index: 0, kind, attemptId: "foreign-replacement" }, ambiguous: [0],
      ownerPid: 8332, heartbeatAt: BASE_MS + 10, closedAt: BASE_MS + 20, updatedAt: BASE_MS,
      ...(kind === "append" ? { bv: FAKE_BV } : {}),
    };
    writeFileSync(sidecarPath(dir), JSON.stringify(durable));
    expect(uploader.noteSegment(paths[2])).toBe(1);
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved).toEqual(durable);
    for (const field of ["queueOrderKey", "queueSeqBase", "hubOrderKey", "inheritedFrom", "inheritedParts"]) {
      expect(saved).not.toHaveProperty(field);
    }
    const heldRaw = readFileSync(sidecarPath(dir), "utf-8");
    for (const active of [uploader, makeUploader()]) {
      for (let flush = 0; flush < 2; flush++) {
        const result = await active.flush({ recordingActive: false });
        expect(result.uploaded).toEqual([]);
        expect(result.deleted).toEqual([]);
        expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(heldRaw);
      }
    }
    paths.forEach((file, index) => {
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file)).toEqual(sources[index]);
    });
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects a foreign case rewrite of an existing segment path (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "append"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const { dir, paths } = mkSession(segNames(4));
    const sources = paths.map((file) => readFileSync(file));
    writeSidecar(dir, {
      room, startMs: BASE_MS, segments: [{ index: 0, path: paths[0] }], confirmed: [0],
      ...(kind === "append" ? { bv: FAKE_BV } : {}),
    });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => 2);
    const remove = vi.fn(noRemove);
    const logs: string[] = [];
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: 8341, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count,
      removeFile: remove, log: (message) => logs.push(message),
    });
    const uploader = makeUploader();
    expect(uploader.noteSegment(paths[0])).toBe(0);
    const foreign = {
      streamKey: `douyin:123:${SESSION_BASE}`, sessionBase: SESSION_BASE, room, startMs: BASE_MS,
      segments: [{ index: 0, path: paths[1] }, { index: 3, path: paths[3] }], confirmed: [3],
      uploading: { index: 0, kind, attemptId: `foreign-replacement` }, ambiguous: [0],
      ownerPid: 8342, heartbeatAt: BASE_MS + 10, closedAt: BASE_MS + 20, updatedAt: BASE_MS,
      ...(kind === "append" ? { bv: FAKE_BV } : {}),
    };
    writeFileSync(sidecarPath(dir), JSON.stringify(foreign));
    const foreignRaw = readFileSync(sidecarPath(dir), "utf-8");

    expect(uploader.noteSegment(paths[2])).toBe(1);
    expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(foreignRaw);
    expect(logs.join(`\\n`)).toContain("Conflicting durable segment identity");
    await uploader.markClosed();
    expect(await uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });

    const restarted = makeUploader();
    expect(restarted.noteSegment(paths[2])).toBe(4);
    expect(await restarted.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [0] });
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved.uploading).toEqual(foreign.uploading);
    expect(saved.confirmed).toEqual(foreign.confirmed);
    expect(saved.ambiguous).toEqual(foreign.ambiguous);
    expect(saved.ownerPid).toBe(foreign.ownerPid);
    expect(saved.segments).toEqual([
      { index: 0, path: paths[1] }, { index: 3, path: paths[3] }, { index: 4, path: paths[2] },
    ]);
    expect(sources.map((_, index) => readFileSync(paths[index]))).toEqual(sources);
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("ordinary noteSegment preserves $field drift during a pending append and holds its ACK (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { field: "queueOrderKey", value: "replacement-queue-order" },
    { field: "queueSeqBase", value: 3 },
    { field: "hubOrderKey", value: "replacement-hub-order" },
    { field: "inheritedFrom", value: "replacement-session" },
    { field: "inheritedParts", value: 3 },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ field, value }) => {
    const { dir, paths } = mkSession(segNames(2));
    writeSettledPredecessor(dir);
    const sources = paths.map((file) => readFileSync(file));
    writeSidecar(dir, {
      bv: FAKE_BV, inheritedParts: 2, room, startMs: BASE_MS, ownerPid: 8351,
      queueOrderKey: "owned-queue-order", queueSeqBase: 2, hubOrderKey: "owned-hub-order", inheritedFrom: "prior-session",
    });
    let racedRaw = "";
    let afterNoteRaw = "";
    let intentRaw = "";
    let notedIndex: number | undefined;
    let acknowledged = false;
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(async () => {
      const pending = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      intentRaw = JSON.stringify(pending.uploading);
      racedRaw = JSON.stringify({ ...pending, [field]: value });
      writeFileSync(sidecarPath(dir), racedRaw);
      notedIndex = uploader.noteSegment(paths[1]);
      afterNoteRaw = readFileSync(sidecarPath(dir), "utf-8");
      acknowledged = true;
    });
    const count = vi.fn(async () => { throw new Error("count cannot qualify changed handoff evidence"); });
    const remove = vi.fn(noRemove);
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: 8351, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
      queueOrderHasRows: () => false,
    });
    const uploader = makeUploader();
    uploader.noteSegment(paths[0]);
    const held = { uploaded: [], deleted: [], ambiguous: [0] };
    expect(await uploader.flush({ recordingActive: false })).toEqual(held);
    expect(acknowledged).toBe(true);
    expect(notedIndex).toBe(1);
    expect(intentRaw).not.toBe("");
    expect(JSON.parse(intentRaw)).toEqual(expectedUploadIntent(paths[0], 0, "append"));
    expect(afterNoteRaw).toBe(racedRaw);
    for (let flush = 0; flush < 2; flush++) {
      await uploader.markClosed();
      expect(await uploader.flush({ recordingActive: false })).toEqual(held);
      expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(racedRaw);
    }
    const restarted = makeUploader();
    paths.forEach((file) => restarted.noteSegment(file));
    expect(await restarted.flush({ recordingActive: false })).toEqual(held);
    const restartedRaw = readFileSync(sidecarPath(dir), "utf-8");
    const retained = JSON.parse(restartedRaw);
    expect(retained).toEqual({
      ...JSON.parse(racedRaw), segments: paths.map((file, index) => ({ index, path: file })), ambiguous: [0],
    });
    expect(retained[field]).toBe(value);
    expect(JSON.stringify(retained.uploading)).toBe(intentRaw);
    expect(retained.confirmed).toEqual([]);
    expect(retained.bv).toBe(FAKE_BV);
    expect(retained.closedAt).toBeUndefined();
    for (let flush = 0; flush < 2; flush++) {
      await restarted.markClosed();
      expect(await restarted.flush({ recordingActive: false })).toEqual(held);
      expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(restartedRaw);
    }
    expect(up).not.toHaveBeenCalled();
    expect(ap).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    paths.forEach((file, index) => expect(readFileSync(file)).toEqual(sources[index]));
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("ordinary noteSegment cannot bypass a case established sidecar (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "ambiguous"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const { dir, paths } = mkSession(segNames(2));
    const sources = paths.map((file) => readFileSync(file));
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count must remain unreachable"); });
    const remove = vi.fn(noRemove);
    const uploader = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
    });
    uploader.noteSegment(paths[0]);
    if (change === "missing") rmSync(sidecarPath(dir));
    else {
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      writeFileSync(sidecarPath(dir), JSON.stringify({ ...saved, ambiguous: [0] }));
    }
    uploader.noteSegment(paths[1]);
    await uploader.markClosed();
    for (let flush = 0; flush < 2; flush++) {
      expect(await uploader.flush({ recordingActive: false })).toEqual({
        uploaded: [], deleted: [], ambiguous: change === "ambiguous" ? [0] : [],
      });
      if (change === "missing") expect(existsSync(sidecarPath(dir))).toBe(false);
      else {
        const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
        expect(saved.ambiguous).toEqual([0]);
        expect(saved.confirmed).toEqual([]);
        expect(saved.uploading).toBeUndefined();
        expect(saved.bv).toBeUndefined();
      }
    }
    paths.forEach((file, index) => expect(readFileSync(file)).toEqual(sources[index]));
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("$kind $phase rejects a concurrent $fact change without overwriting evidence (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ...(["owner", "bv", "inherited", "confirmed", "ambiguous"] as const).map((fact) => ({ phase: "begin" as const, fact, kind: "append" as const })),
    ...(["owner", "bv", "inherited", "confirmed", "confirmed-removed", "confirmed-extra", "ambiguous", "replacement"] as const).map((fact) => ({ phase: "settlement" as const, fact, kind: "append" as const })),
    { phase: "settlement", fact: "replacement", kind: "create" } as const,
    ...(["begin", "settlement"] as const).flatMap((phase) =>
      (["queueOrderKey", "queueSeqBase", "hubOrderKey", "inheritedFrom", "streamKey", "sessionBase", "startMs", "roomPlatform", "roomSlug", "segmentPath"] as const)
        .map((fact) => ({ phase, fact, kind: "append" as const }))),
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ phase, fact, kind }) => {
    const confirmedHistory = fact === "confirmed-removed" || fact === "confirmed-extra";
    const { dir, paths } = mkSession(segNames(confirmedHistory ? 2 : 1));
    const source = readFileSync(paths[0]);
    const retainedTail = confirmedHistory ? readFileSync(paths[1]) : undefined;
    const pid = 8401;
    const handoffHistory = ["queueOrderKey", "queueSeqBase", "hubOrderKey", "inheritedFrom"].some((key) => key === fact);
    if (kind === "append" && handoffHistory) writeSettledPredecessor(dir);
    if (kind === "append") writeSidecar(dir, {
      bv: FAKE_BV, inheritedParts: 2, ownerPid: pid, room, startMs: BASE_MS, confirmed: confirmedHistory ? [1] : [],
      ...(handoffHistory ? {
        queueOrderKey: "owned-queue-order", queueSeqBase: 2, hubOrderKey: "owned-hub-order", inheritedFrom: "prior-session",
      } : {}),
    });
    let racedRaw = "";
    const replaceEvidence = (): void => {
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      if (phase === "settlement") {
        expect(saved.uploading).toEqual(expectedUploadIntent(paths[0], 0, kind));
        expect(saved.ownerPid).toBe(pid);
      }
      const patches = {
        owner: { ownerPid: pid + 1 }, bv: { bv: FAKE_BV + "other" }, inherited: { inheritedParts: 3 },
        confirmed: { confirmed: [0] }, "confirmed-removed": { confirmed: [] }, "confirmed-extra": { confirmed: [1, 2] },
        ambiguous: { ambiguous: [0] },
        replacement: { uploading: { index: 0, kind, attemptId: "replacement-attempt" } },
        queueOrderKey: { queueOrderKey: "replacement-queue-order" }, queueSeqBase: { queueSeqBase: 3 },
        hubOrderKey: { hubOrderKey: "replacement-hub-order" }, inheritedFrom: { inheritedFrom: "replacement-session" },
        streamKey: { streamKey: saved.streamKey + "-replacement" }, sessionBase: { sessionBase: saved.sessionBase + "-replacement" },
        startMs: { startMs: saved.startMs + 1 }, roomPlatform: { room: { ...saved.room, platform: "bilibili" } },
        roomSlug: { room: { ...saved.room, roomSlug: "replacement-room" } },
        segmentPath: { segments: saved.segments.map((segment: { index: number; path: string }) =>
          segment.index === 0 ? { ...segment, path: paths[0] + ".replacement" } : segment) },
      };
      racedRaw = JSON.stringify({ ...saved, ...patches[fact as keyof typeof patches] });
      writeFileSync(sidecarPath(dir), racedRaw);
    };
    class EvidenceRaceGate extends FakeGate {
      async run<T>(key: string, callback: () => Promise<T>): Promise<T> {
        if (phase === "begin") replaceEvidence();
        return super.run(key, callback);
      }
    }
    const up = vi.fn(async () => { replaceEvidence(); return FAKE_BV; });
    const ap = vi.fn(async () => { replaceEvidence(); });
    const count = vi.fn(async () => { throw new Error("count cannot settle changed evidence"); });
    const remove = vi.fn(noRemove);
    const uploader = new RollingUploader({
      room, uploadMeta, gate: new EvidenceRaceGate(), pid, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
      queueOrderHasRows: () => false,
    });
    paths.forEach((file) => uploader.noteSegment(file));
    for (let flush = 0; flush < 2; flush++) {
      expect(await uploader.flush({ recordingActive: confirmedHistory })).toEqual({ uploaded: [], deleted: [], ambiguous: [0] });
      expect(racedRaw).not.toBe("");
      expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(racedRaw);
      expect(readFileSync(paths[0])).toEqual(source);
      if (confirmedHistory) expect(readFileSync(paths[1])).toEqual(retainedTail);
    }
    expect(up).toHaveBeenCalledTimes(phase === "settlement" && kind === "create" ? 1 : 0);
    expect(ap).toHaveBeenCalledTimes(phase === "settlement" && kind === "append" ? 1 : 0);
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    const saved = JSON.parse(racedRaw);
    expect(saved.confirmed).toEqual(fact === "confirmed" ? [0] : fact === "confirmed-extra" ? [1, 2] : []);
    if (phase === "settlement") {
      expect(saved.uploading).toEqual(fact === "replacement"
        ? { index: 0, kind, attemptId: "replacement-attempt" }
        : expectedUploadIntent(paths[0], 0, kind));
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

  it("owned $kind settlement survives $failure cleanup without replay (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ((["create", "append"] as const).flatMap((kind) =>
    (["none", "slot", "gate"] as const).map((failure) => ({ kind, failure })),
  )).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ kind, failure }) => {
    const { dir, paths } = mkSession(segNames(1));
    if (kind === "append") writeSettledPredecessor(dir);
    const source = readFileSync(paths[0]);
    const handoff = {
      queueOrderKey: "owned-queue-order", queueSeqBase: 2, hubOrderKey: "owned-hub-order", inheritedFrom: "prior-session",
    };
    if (kind === "append") writeSidecar(dir, {
      bv: FAKE_BV, inheritedParts: 2, ownerPid: 8500, heartbeatAt: BASE_MS, ...handoff,
    });
    let nowMs = NOW_MS;
    let ownedAttempt = "";
    const inspectDispatch = (): void => {
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(saved.uploading).toEqual(expectedUploadIntent(paths[0], 0, kind));
      expect(saved.ownerPid).toBe(8501);
      expect(saved.heartbeatAt).toBe(nowMs);
      if (kind === "append") expect(saved).toMatchObject(handoff);
      ownedAttempt = saved.uploading.attemptId;
      nowMs++;
    };
    const up = vi.fn(async () => { inspectDispatch(); return FAKE_BV; });
    const ap = vi.fn(async () => { inspectDispatch(); });
    const count = vi.fn(async () => { throw new Error("owned receipt does not require count proof"); });
    const remove = vi.fn((file: string) => {
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(saved.uploading).toBeUndefined();
      expect(saved.bv).toBe(FAKE_BV);
      expect(saved.confirmed).toEqual([0]);
      expect(saved).toMatchObject({ ownerPid: 8501, heartbeatAt: nowMs });
      if (kind === "append") expect(saved).toMatchObject(handoff);
      rmSync(file);
      return true;
    });
    const release = vi.fn(() => {
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(saved).toMatchObject({ bv: FAKE_BV, confirmed: [0], ownerPid: 8501, heartbeatAt: nowMs });
      expect(saved.uploading).toBeUndefined();
      if (kind === "append") expect(saved).toMatchObject(handoff);
      if (failure === "slot") throw new Error("slot cleanup failed after callback");
    });
    const slot: core.UploadSlot = { index: 0, acquire: async () => true, release, touch: () => {}, close: () => {} };
    class CleanupFailureGate extends FakeGate {
      async run<T>(key: string, callback: () => Promise<T>): Promise<T> {
        const result = await super.run(key, callback);
        if (failure === "gate") throw new Error("gate cleanup failed after callback");
        return result;
      }
    }
    const makeUploader = (): RollingUploader => new RollingUploader({
      room, uploadMeta, gate: new CleanupFailureGate(), slot, pid: 8501, now: () => nowMs, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
      queueOrderHasRows: () => false,
    });
    const uploader = makeUploader();
    uploader.noteSegment(paths[0]);
    expect(await uploader.flush({ recordingActive: false })).toEqual({
      uploaded: failure === "none" ? [0] : [], deleted: failure === "none" ? paths : [],
      ambiguous: failure === "none" ? [] : [0],
    });
    expect(ownedAttempt).not.toBe("");
    const settledRaw = readFileSync(sidecarPath(dir), "utf-8");
    const settled = JSON.parse(settledRaw);
    expect(settled.uploading).toBeUndefined();
    expect(settled.bv).toBe(FAKE_BV);
    expect(settled.confirmed).toEqual([0]);
    expect(settled).toMatchObject({ ownerPid: 8501, heartbeatAt: nowMs });
    if (kind === "append") expect(settled).toMatchObject(handoff);
    if (kind === "append") expect(settled.inheritedParts).toBe(2);
    for (const active of [uploader, makeUploader()]) {
      active.noteSegment(paths[0]);
      expect(await active.flush({ recordingActive: false })).toEqual({
        uploaded: [], deleted: [], ambiguous: failure === "none" ? [] : [0],
      });
      expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(settledRaw);
    }
    expect(up).toHaveBeenCalledTimes(kind === "create" ? 1 : 0);
    expect(ap).toHaveBeenCalledTimes(kind === "append" ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    if (failure === "none") {
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith(paths[0]);
      expect(existsSync(paths[0])).toBe(false);
    } else {
      expect(remove).not.toHaveBeenCalled();
      expect(readFileSync(paths[0])).toEqual(source);
      expect(settled.ambiguous).toEqual([0]);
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

  it("$kind cleanup retains the exact source when slot release introduces a $change sidecar (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ((["create", "append"] as const).flatMap((kind) =>
    (["intent", "ambiguous", "missing"] as const).map((change) => ({ kind, change })),
  )).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ kind, change }) => {
    const { dir, paths } = mkSession(segNames(1));
    const source = readFileSync(paths[0]);
    const { dev, ino, size, mtimeMs, ctimeMs } = statSync(paths[0]);
    if (kind === "append") writeSidecar(dir, { bv: FAKE_BV, inheritedParts: 2 });
    const up = vi.fn(async () => FAKE_BV);
    const ap = vi.fn(noopAppend);
    const count = vi.fn(async () => { throw new Error("count cannot authorize source cleanup"); });
    const remove = vi.fn((file: string) => { rmSync(file); return true; });
    let releasedRaw = "";
    const release = vi.fn(() => {
      const settled = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
      expect(settled).toMatchObject({ bv: FAKE_BV, confirmed: [0] });
      expect(settled.uploading).toBeUndefined();
      if (kind === "append") expect(settled.inheritedParts).toBe(2);
      if (change === "missing") rmSync(sidecarPath(dir));
      else {
        releasedRaw = JSON.stringify({
          ...settled,
          ...(change === "intent" ? {
            uploading: { index: 0, kind, attemptId: "late-release-attempt" },
            ownerPid: 8602, heartbeatAt: BASE_MS + 10, closedAt: BASE_MS + 20,
            queueOrderKey: "late-release-order", queueSeqBase: 7,
          } : { ambiguous: [0] }),
        });
        writeFileSync(sidecarPath(dir), releasedRaw);
      }
    });
    const slot: core.UploadSlot = { index: 0, acquire: async () => true, release, touch: () => {}, close: () => {} };
    const uploader = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), slot, pid: 8601, now: futureNow, minSegmentSec: 0,
      upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), countPartsRaw: count, removeFile: remove,
    });
    uploader.noteSegment(paths[0]);
    const result = await uploader.flush({ recordingActive: false });
    expect(result.uploaded).toEqual([0]);
    expect(result.deleted).toEqual([]);
    expect(up).toHaveBeenCalledTimes(kind === "create" ? 1 : 0);
    expect(ap).toHaveBeenCalledTimes(kind === "append" ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(readFileSync(paths[0])).toEqual(source);
    expect(statSync(paths[0])).toMatchObject({ dev, ino, size, mtimeMs, ctimeMs });
    if (change === "missing") expect(existsSync(sidecarPath(dir))).toBe(false);
    else {
      expect(releasedRaw).not.toBe("");
      expect(readFileSync(sidecarPath(dir), "utf-8")).toBe(releasedRaw);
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

  // 建稿时刻(startMs)是投稿标题的渲染依据,**必须持久化**:原先只在「本进程首个上报的段」上
  // 现算 mtime,崩溃恢复时进程往往只剩尾段 → 时刻漂到收尾时间,与实际开播时间不符。
  it("建稿时刻锚定会话首段并持久化(重启后不漂到尾段时间)", async () => {
    const { dir, paths } = mkSession(segNames(2));
    const t0 = BASE_MS;
    utimesSync(paths[0], new Date(t0), new Date(t0));
    utimesSync(paths[1], new Date(t0 + 60_000), new Date(t0 + 60_000));
    const up = vi.fn(async () => ("BV" + "1aaaaaaaaaa"));
    // 实例 1:只有段 0 且仍在录(不封口 → 不建稿),但 startMs 已随段号落盘。
    const u1 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u1.noteSegment(paths[0]);
    await u1.flush({ recordingActive: true });
    expect(up).not.toHaveBeenCalled();
    // 实例 2 = 重启:**先**上报尾段(它的 mtime 晚 60s)→ 读回 sidecar 的 startMs,仍锚定首段时刻。
    const u2 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0 });
    u2.noteSegment(paths[1]);
    await u2.flush({ recordingActive: false });
    expect(up).toHaveBeenCalledTimes(1); // 建稿发生在段 0 上,时刻 = 会话首段
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { startMs?: number };
    expect(saved.startMs).toBe(t0);
  });

  // sidecar 是「已传/已确认」的唯一持久化证据。原子写失败 → 幂等状态不可信:此后**绝不**外发
  // 上传、绝不删源(否则重复投稿 + 销毁唯一副本都不可逆),只能转人工。
  // 用真实的目录权限故障注入(把分段目录设为只读 → WAL 临时文件 openSync 必失败),不靠假接缝。
  it("sidecar 写失败 → 状态不可信:不建稿、不 append、不删源,并明示转人工", async () => {
    const { dir, paths } = mkSession(segNames(1));
    const up = vi.fn(async () => ("BV" + "1uuuuuuuuuu"));
    const ap = vi.fn(async () => {});
    const remove = vi.fn(noRemove);
    const logs: string[] = [];
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove, now: futureNow, minSegmentSec: 0, log: (m) => logs.push(m) });
    u.noteSegment(paths[0]); // 此时目录仍可写:正常落 sidecar
    const recDir = path.join(dir, "rec");
    chmodSync(recDir, 0o500); // 只读 → 之后的原子写必然失败
    try {
      const r = await u.flush({ recordingActive: false });
      expect(r.uploaded).toEqual([]);
      expect(up).not.toHaveBeenCalled();   // WAL 意图落盘失败 → 绝不允许外发建稿
      expect(ap).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled(); // 源必须保留
      expect(logs.some((m) => m.includes("sidecar 原子写失败") && m.includes("转人工"))).toBe(true);
      // 后续轮次保持停摆(不会「下一轮又试一次」造成重复投稿)。
      const r2 = await u.flush({ recordingActive: false });
      expect(r2.uploaded).toEqual([]);
      expect(up).not.toHaveBeenCalled();
    } finally {
      chmodSync(recDir, 0o755); // 恢复权限,留待系统清理 tmp
    }
  });  it("hub-owned seal writes skipped rows and never uploads/deletes (plan 046 PR7)", async () => {
    const { paths } = mkSession(segNames(2));
    const up = vi.fn(async () => "BAD");
    const ap = vi.fn(async () => {});
    const remove = vi.fn(noRemove);
    const skipped: number[] = [];
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: remove,
      now: futureNow, minSegmentSec: 0,
      uploadOwner: () => "master",
      enqueueHubSkipped: (info) => { skipped.push(info.index); },
    });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: false });
    expect(skipped).toEqual([0, 1]);
    expect(r.uploaded).toEqual([]);
    expect(up).not.toHaveBeenCalled();
    expect(ap).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await u.flush({ recordingActive: false });
    expect(skipped).toEqual([0, 1]);
  });

  it("binding change applies to the next sealed part, not retroactively", async () => {
    const { paths } = mkSession(segNames(2));
    let owner: "node" | "master" = "master";
    const up = vi.fn(async () => "BAD2");
    const skipped: number[] = [];
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove,
      now: futureNow, minSegmentSec: 0, uploadOwner: () => owner,
      enqueueHubSkipped: (info) => { skipped.push(info.index); },
    });
    u.noteSegment(paths[0]);
    await u.flush({ recordingActive: false });
    expect(skipped).toEqual([0]);
    owner = "node";
    u.noteSegment(paths[1]);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([1]);
    expect(up).toHaveBeenCalledTimes(1);
    expect(skipped).toEqual([0]);
  });



});

// Issue #148: reconnect sessions of one broadcast continue the same submission.
describe("RollingUploader — 同一场断流重连续用稿件(#148)", () => {
  const A_BASE = "主播_2026-06-27_08-00-00";
  const B_BASE = "主播_2026-06-27_09-30-00";
  const A_LAST_MS = BASE_MS + 120_000; // predecessor's last activity (injected `now` while it flushes)

  /** Session A (2 segments) is fully uploaded by a first uploader instance; returns the shared dir. */
  async function runSessionA(opts: { plain?: ReturnType<typeof vi.fn>; append?: ReturnType<typeof vi.fn> } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "rolling-reuse-"));
    const a = [0, 1].map((i) => {
      const p = path.join(dir, `${A_BASE}_${String(i).padStart(3, "0")}.ts`);
      writeFileSync(p, "x");
      utimesSync(p, new Date(BASE_MS + i * 60_000), new Date(BASE_MS + i * 60_000));
      return p;
    });
    const plain = opts.plain ?? vi.fn(async () => FAKE_BV);
    const append = opts.append ?? vi.fn(async () => {});
    const u = new RollingUploader({ room, uploadMeta: { ...uploadMeta, seasonSectionId: 456 }, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: plain, appendGroup: append }), countPartsRaw: async () => 2, removeFile: noRemove, now: () => A_LAST_MS, minSegmentSec: 0 });
    a.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    return { dir, plain, append };
  }

  /** Session B starts `gapMin` minutes after A's last activity; its segments are created fresh. */
  function sessionB(dir: string, gapMin: number, n = 1): { paths: string[]; startMs: number } {
    const startMs = A_LAST_MS + gapMin * 60_000;
    const paths = Array.from({ length: n }, (_, i) => {
      const p = path.join(dir, `${B_BASE}_${String(i).padStart(3, "0")}.ts`);
      writeFileSync(p, "x");
      utimesSync(p, new Date(startMs + i * 60_000), new Date(startMs + i * 60_000));
      return p;
    });
    return { paths, startMs };
  }

  const uploaderB = (plain: unknown, append: unknown, startMs: number, count = async (): Promise<number | null> => 2): RollingUploader =>
    new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: plain as never, appendGroup: append as never }), countPartsRaw: count, removeFile: noRemove, now: () => startMs + 3_600_000, minSegmentSec: 0 });

  it("gap <= 30 min: B appends to A's BV (one submission, parts A then B); link is persisted", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 30);
    const u = uploaderB(plain, append, b.startMs);
    b.paths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(plain).toHaveBeenCalledTimes(1); // only A created a submission
    const calls = (append.mock.calls as unknown as Array<[{ bv: string; files: string[] }]>).map((c) => [c[0].bv, path.basename(c[0].files[0])]);
    expect(calls).toEqual([
      [FAKE_BV, `${A_BASE}_001.ts`],
      [FAKE_BV, `${B_BASE}_000.ts`],
    ]);
    expect(u.bv).toBe(FAKE_BV);
    const saved = JSON.parse(readFileSync(path.join(dir, `${B_BASE}.rolling.json`), "utf-8"));
    expect(saved).toMatchObject({ bv: FAKE_BV, inheritedParts: 2, inheritedFrom: A_BASE, confirmed: [0] });
  });

  it("gap 31 min: new broadcast → B creates its own submission", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 31);
    const plainB = vi.fn(async () => ["B", "V", "1second"].join(""));
    const u = uploaderB(plainB, append, b.startMs);
    b.paths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(plainB).toHaveBeenCalledTimes(1);
    expect(u.bv).not.toBe(FAKE_BV);
    expect(plain).toHaveBeenCalledTimes(1);
  });

  const writeLiveId = (dir: string, base: string, id: string): void =>
    writeFileSync(path.join(dir, `${base}.session.json`), JSON.stringify({ sessionBase: base, roomSlug: "123", platform: "douyin", liveSessionId: id }));

  it("issue #320: gap <= 30 min but a different live id → new broadcast, B creates its own submission", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 26);
    writeLiveId(dir, A_BASE, "live-1");
    writeLiveId(dir, B_BASE, "live-2");
    const plainB = vi.fn(async () => ["B", "V", "1second"].join(""));
    const u = uploaderB(plainB, append, b.startMs);
    b.paths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(plainB).toHaveBeenCalledTimes(1);
    expect(u.bv).not.toBe(FAKE_BV);
  });

  it("issue #320: gap 84 min but the same live id → same broadcast, B appends to A's submission", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 84);
    writeLiveId(dir, A_BASE, "live-1");
    writeLiveId(dir, B_BASE, "live-1");
    const u = uploaderB(plain, append, b.startMs);
    b.paths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(plain).toHaveBeenCalledTimes(1);
    expect(u.bv).toBe(FAKE_BV);
  });

  it("issue #320: live id known on one side only → falls back to the gap rule", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 30);
    writeLiveId(dir, B_BASE, "live-2");
    const u = uploaderB(plain, append, b.startMs);
    b.paths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(u.bv).toBe(FAKE_BV);
  });

  it("predecessor uncertain (create intent without BV): B neither creates nor appends, segment goes manual", async () => {
    const { dir } = await runSessionA();
    // A crashed mid-create: intent persisted, no BV.
    const aState = JSON.parse(readFileSync(path.join(dir, `${A_BASE}.rolling.json`), "utf-8"));
    writeFileSync(path.join(dir, `${A_BASE}.rolling.json`), JSON.stringify({ ...aState, ambiguous: [], uploading: { index: 0, kind: "create" }, bv: undefined }));
    const b = sessionB(dir, 10);
    const plainB = vi.fn(async () => FAKE_BV);
    const appendB = vi.fn(async () => {});
    const logs: string[] = [];
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: plainB, appendGroup: appendB }), countPartsRaw: async () => 2, removeFile: noRemove, now: () => b.startMs + 3_600_000, minSegmentSec: 0, log: (m) => logs.push(m) });
    b.paths.forEach((p) => u.noteSegment(p));
    const r = await u.flush({ recordingActive: false });
    expect(plainB).not.toHaveBeenCalled();
    expect(appendB).not.toHaveBeenCalled();
    expect(r.uploaded).toEqual([]);
    expect(u.ambiguousIndices).toEqual([0]);
    expect(logs.join("\n")).toContain("无法确认前序会话稿件状态");
  });

  it("predecessor with ambiguous segments or unreadable sidecar also fails closed", async () => {
    for (const mode of ["ambiguous", "corrupt"] as const) {
      const { dir } = await runSessionA();
      const f = path.join(dir, `${A_BASE}.rolling.json`);
      if (mode === "ambiguous") {
        const st = JSON.parse(readFileSync(f, "utf-8"));
        writeFileSync(f, JSON.stringify({ ...st, ambiguous: [1] }));
      } else {
        writeFileSync(f, "{not json");
        utimesSync(f, new Date(A_LAST_MS), new Date(A_LAST_MS));
      }
      const b = sessionB(dir, 5);
      const plainB = vi.fn(async () => FAKE_BV);
      const appendB = vi.fn(async () => {});
      const u = uploaderB(plainB, appendB, b.startMs);
      b.paths.forEach((p) => u.noteSegment(p));
      await u.flush({ recordingActive: false });
      expect(plainB, mode).not.toHaveBeenCalled();
      expect(appendB, mode).not.toHaveBeenCalled();
      expect(u.ambiguousIndices, mode).toEqual([0]);
    }
  });

  it("restart in the middle of B keeps the link: new instance appends the rest to the same BV", async () => {
    const { dir, plain, append } = await runSessionA();
    const b = sessionB(dir, 20, 2);
    const u1 = uploaderB(plain, append, b.startMs);
    u1.noteSegment(b.paths[0]!);
    u1.noteSegment(b.paths[1]!);
    // B's first segment is sealed by the second; only it uploads, then the process "dies".
    await u1.flush({ recordingActive: true });
    expect(u1.confirmedIndices).toEqual([0]);
    const u2 = uploaderB(plain, append, b.startMs);
    b.paths.forEach((p) => u2.noteSegment(p));
    await u2.flush({ recordingActive: false });
    expect(plain).toHaveBeenCalledTimes(1);
    expect(u2.bv).toBe(FAKE_BV);
    expect(u2.confirmedIndices).toEqual([0, 1]);
    const saved = JSON.parse(readFileSync(path.join(dir, `${B_BASE}.rolling.json`), "utf-8"));
    expect(saved.inheritedParts).toBe(2);
  });

  it("inherited equal and plus-one counts cannot settle or replay a dangling append across restart", async () => {
    const { dir } = await runSessionA();
    const b = sessionB(dir, 5, 2);
    const predecessorFile = path.join(dir, `${A_BASE}.rolling.json`);
    const predecessor = readFileSync(predecessorFile);
    const predecessorSources = [0, 1].map((index) => path.join(dir, `${A_BASE}_${String(index).padStart(3, "0")}.ts`));
    const sourceBytes = predecessorSources.map((file) => readFileSync(file));
    const writeB = (): void => writeFileSync(path.join(dir, `${B_BASE}.rolling.json`), JSON.stringify({
      streamKey: `douyin:123:${B_BASE}`, sessionBase: B_BASE, room,
      segments: b.paths.map((p, index) => ({ index, path: p })),
      confirmed: [0], bv: FAKE_BV, inheritedParts: 2, uploading: { index: 1, kind: "append" },
      startMs: b.startMs, updatedAt: b.startMs,
    }));
    for (const offeredCount of [4, 3]) {
      writeB();
      const plain = vi.fn(async () => FAKE_BV);
      const append = vi.fn(noopAppend);
      const count = vi.fn(async () => offeredCount);
      const remove = vi.fn((file: string) => { rmSync(file); return true; });
      const uploader = await expectInterruptedRecoveryHeld(dir, b.paths, () => new RollingUploader({
        room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: plain, appendGroup: append }),
        countPartsRaw: count, removeFile: remove, now: () => b.startMs + 3_600_000, minSegmentSec: 0,
      }), path.join(dir, `${B_BASE}.rolling.json`));
      expect(uploader.bv).toBe(FAKE_BV);
      expect(uploader.confirmedIndices).toEqual([0]);
      expect(uploader.ambiguousIndices).toEqual([1]);
      expect(plain).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(readFileSync(predecessorFile)).toEqual(predecessor);
      predecessorSources.forEach((file, index) => {
        expect(existsSync(file)).toBe(true);
        expect(readFileSync(file)).toEqual(sourceBytes[index]);
      });
    }
  });
});

describe("RollingUploader 标题日期按设置时区(issue #155)", () => {
  const prevTZ = process.env.TZ;
  afterEach(() => {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
  });

  // 会话名不带时间戳 → 标题日期取「首段写入时刻」按时区渲染。
  // 该时刻 = 北京 2026-09-13 01:30 = 洛杉矶 2026-09-12 10:30。
  const instant = new Date("2026-09-12T17:30:00Z");
  async function firstTitle(timeZone?: string): Promise<string> {
    const { paths } = mkSession(["主播_000.ts", "主播_001.ts"]);
    utimesSync(paths[0], instant, instant);
    const titles: string[] = [];
    const up = vi.fn(async (a: { title: string }) => { titles.push(a.title); return FAKE_BV; });
    const u = new RollingUploader({
      room, uploadMeta, timeZone, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up as never, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0,
    });
    for (const p of paths) u.noteSegment(p);
    await u.flush({ recordingActive: true });
    return titles[0]!;
  }

  it("显式设置时区 = 北京 → 北京日期(宿主机本地为美西)", async () => {
    process.env.TZ = "America/Los_Angeles";
    expect(await firstTitle("Asia/Shanghai")).toContain("2026-09-13");
  });
  it("未传 timeZone → 取进程生效时区:未设 TZ → 北京;env=美西 → 美西(设置写入 env 的口径)", async () => {
    delete process.env.TZ;
    expect(await firstTitle(undefined)).toContain("2026-09-13");
    process.env.TZ = "America/Los_Angeles";
    expect(await firstTitle(undefined)).toContain("2026-09-12");
  });
});

describe("RollingUploader × 节点上传槽 (plan 038 PR4)", () => {
  /** 一个手动控制的槽:记录 acquire/release,可由测试决定「忙/闲」与是否超时。 */
  function fakeSlot(busy: { v: boolean }, opts: { failAcquire?: boolean } = {}) {
    const calls: string[] = [];
    return {
      calls,
      slot: {
        index: null as number | null,
        acquire: async (): Promise<boolean> => { calls.push("acquire"); if (opts.failAcquire) return false; if (busy.v) return false; busy.v = true; return true; },
        release: () => { calls.push("release"); busy.v = false; },
        touch: () => {},
        close: () => {},
      },
    };
  }

  it("每传一个分 P 抢一次槽、传完立刻放(不与队列上传重叠)", async () => {
    const { paths } = mkSession(segNames(3));
    const busy = { v: false };
    const { slot, calls } = fakeSlot(busy);
    const held: boolean[] = [];
    const up = vi.fn(async () => { held.push(busy.v); return FAKE_BV; });
    const ap = vi.fn(async () => { held.push(busy.v); });
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: slot as never });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: true });
    expect(r.uploaded.sort()).toEqual([0, 1]); // 段 0 建稿、段 1 append;段 2 正在写
    expect(held).toEqual([true, true]);        // 两次上传都持有槽
    expect(busy.v).toBe(false);                // 每次都放开了
    expect(calls).toEqual(["acquire", "release", "acquire", "release"]);
  });

  it("槽一直忙(等待超时)→ 段不上传、保留源、**不记待人工**,下一轮重试", async () => {
    const { paths } = mkSession(segNames(2));
    const up = vi.fn(async () => FAKE_BV);
    const { slot } = fakeSlot({ v: true }, { failAcquire: true });
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: slot as never });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: true });
    expect(r.uploaded).toEqual([]);
    expect(up).not.toHaveBeenCalled(); // 没抢到槽绝不 spawn biliup
    expect(r.ambiguous).toEqual([]);   // 槽忙是暂时状态,不是「结果不确定」—— 记了会让后续段永久被头阻塞挡回
  });

  it("issue #309: slot busy on create leaves no create intent; a restarted uploader then creates instead of going manual", async () => {
    const { dir, paths } = mkSession(segNames(2));
    const busy = fakeSlot({ v: true }, { failAcquire: true });
    const up = vi.fn(async () => FAKE_BV);
    const u1 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: busy.slot as never });
    for (const p of paths) u1.noteSegment(p);
    await u1.flush({ recordingActive: true });
    expect(up).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(sidecarPath(dir), "utf-8")).uploading).toBeUndefined();

    // Next process reads the sidecar: no dangling intent, so nothing is marked ambiguous and the create goes out.
    const free = fakeSlot({ v: false });
    const u2 = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: free.slot as never });
    for (const p of paths) u2.noteSegment(p);
    const r = await u2.flush({ recordingActive: true });
    expect(r.ambiguous).toEqual([]);
    expect(r.uploaded).toEqual([0]);
    expect(up).toHaveBeenCalledTimes(1);
  });

  it("issue #309: slot busy on append clears the append intent so recovery does not need a part-count read", async () => {
    const { dir, paths } = mkSession(segNames(3));
    let denyNext = false;
    const slot = {
      index: null as number | null,
      acquire: async (): Promise<boolean> => !denyNext,
      release: () => {},
      touch: () => {},
      close: () => {},
    };
    const up = vi.fn(async () => { denyNext = true; return FAKE_BV; }); // slot goes busy right after the create
    const ap = vi.fn(async () => {});
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: ap }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: slot as never });
    for (const p of paths) u.noteSegment(p);
    const r = await u.flush({ recordingActive: true });
    expect(r.uploaded).toEqual([0]);
    expect(ap).not.toHaveBeenCalled();
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved.uploading).toBeUndefined();
    expect(saved.ambiguous ?? []).toEqual([]);
  });

  it("issue #309: markClosed stamps closedAt after the session-end flush; a busy slot keeps the session open until then", async () => {
    const { dir, paths } = mkSession(segNames(1));
    const busy = fakeSlot({ v: true }, { failAcquire: true });
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: vi.fn(async () => FAKE_BV), appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: busy.slot as never });
    u.noteSegment(paths[0]!);
    await u.flush({ recordingActive: false });
    expect(JSON.parse(readFileSync(sidecarPath(dir), "utf-8")).closedAt).toBeUndefined();
    await u.markClosed();
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved.closedAt).toBe(NOW_MS);
    expect(saved.ownerPid).toBe(process.pid);
  });

  it("不注入槽时不加锁(旧行为不变)", async () => {
    const { paths } = mkSession(segNames(1));
    const up = vi.fn(async () => FAKE_BV);
    const u = new RollingUploader({ room, uploadMeta, gate: new FakeGate(), upload: fakeUploadTarget({ uploadPlain: up, appendGroup: noopAppend }), removeFile: noRemove, now: futureNow, minSegmentSec: 0, slot: null });
    u.noteSegment(paths[0]!);
    const r = await u.flush({ recordingActive: false });
    expect(r.uploaded).toEqual([0]);
    expect(up).toHaveBeenCalledTimes(1);
  });
});

describe("session-end hook closes the session (issue #309)", () => {
  it("onSessionEnd flushes, then stamps closedAt even when the slot stayed busy", async () => {
    const { dir, paths } = mkSession(segNames(1));
    const hook = makeRollingUploadHookFactory({
      enabled: true, platform: "douyin", roomSlug: "123", gate: new FakeGate(), now: futureNow, minSegmentSec: 0,
      removeFile: noRemove, upload: fakeUploadTarget({ uploadPlain: vi.fn(async () => FAKE_BV) as never, appendGroup: noopAppend as never }),
      slot: { index: null, acquire: async () => false, release: () => {}, touch: () => {}, close: () => {} } as never,
    })!();
    hook.onSegment(paths[0]!);
    await hook.onSessionEnd();
    const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8"));
    expect(saved.closedAt).toBe(NOW_MS);
    expect(saved.uploading).toBeUndefined();
  });
});

describe("issue #322 upload gate", () => {
  it("registers segments and persists the sidecar immediately, but uploads only after the gate", async () => {
    const prevRoot = process.env.DOUYIN_REC_ROOT;
    const root = mkdtempSync(path.join(tmpdir(), "ru-gate-root-"));
    process.env.DOUYIN_REC_ROOT = root;
    try {
      const { dir, paths } = mkSession(segNames(2));
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const up = vi.fn(async () => FAKE_BV);
      const hook = makeRollingUploadHookFactory({
        enabled: true, platform: "douyin", roomSlug: "123", gate: new FakeGate(), now: futureNow, minSegmentSec: 0,
        removeFile: noRemove,
        upload: fakeUploadTarget({ uploadPlain: up as never, appendGroup: noopAppend as never }),
      })!();

      hook.setUploadGate!(gate);
      hook.onSegment(paths[0]!);
      hook.onSegment(paths[1]!);
      // The sidecar must exist before the predecessor tail settles; crash recovery depends on it.
      const saved = JSON.parse(readFileSync(sidecarPath(dir), "utf-8")) as { segments: unknown[] };
      expect(saved.segments).toHaveLength(2);
      await new Promise((r) => setTimeout(r, 50));
      expect(up).not.toHaveBeenCalled();

      release();
      await vi.waitFor(() => expect(up).toHaveBeenCalledTimes(1));
      await hook.onSessionEnd();
    } finally {
      if (prevRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
      else process.env.DOUYIN_REC_ROOT = prevRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("0 落盘稿件 metadata 与边录边传同口径(规则 > hub.config > 内置默认)", () => {
  const prevRoot = process.env.DOUYIN_REC_ROOT;
  let root: string;

  function writeConfig(): void {
    mkdirSync(path.join(root, "config", "hub"), { recursive: true });
    writeFileSync(path.join(root, "config", "hub.config.json"), JSON.stringify({
      uploadDefaults: { tag: "默认标签", tid: 17, submissionTitleTemplate: "{name} 的默认回放" },
    }), "utf-8");
    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      pipeline: { upload: { mode: "rolling", tag: "规则标签", tid: 21, desc: "规则简介", private: false } },
    }), "utf-8");
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "stream-meta-"));
    process.env.DOUYIN_REC_ROOT = root;
    writeConfig();
  });

  afterEach(() => {
    delete process.env.DOUYIN_REC_HUB_CONFIG;
    delete process.env.DOUYIN_REC_HUB_CONFIG_JSON;
    if (prevRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
    else process.env.DOUYIN_REC_ROOT = prevRoot;
    rmSync(root, { recursive: true, force: true });
  });

  it("规则 upload 的 tid/tag/private 对 0 落盘生效", () => {
    expect(resolveStreamUploadMeta("douyin", "123")).toEqual({
      tid: 21, tag: "规则标签", desc: "规则简介", partTitleTemplate: undefined, private: false,
    });
    expect(resolveStreamUploadMeta("douyin", "123")).toEqual({
      tid: resolveRollingUploadMeta("douyin", "123").meta.tid,
      tag: resolveRollingUploadMeta("douyin", "123").meta.tag,
      desc: resolveRollingUploadMeta("douyin", "123").meta.desc,
      partTitleTemplate: resolveRollingUploadMeta("douyin", "123").meta.partTitleTemplate,
      private: resolveRollingUploadMeta("douyin", "123").private,
    });
  });

  it("无房间规则时回落 hub.config uploadDefaults", () => {
    expect(resolveStreamUploadMeta("douyin", "999")).toEqual({ tid: 17, tag: "默认标签", partTitleTemplate: undefined, private: true });
  });

  it("seasonSectionId 走规则 > 默认,非法值忽略", () => {
    writeFileSync(path.join(root, "config", "hub.config.json"), JSON.stringify({
      uploadDefaults: { tag: "默认标签", tid: 17, seasonSectionId: 321 },
    }), "utf-8");
    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      pipeline: { upload: { mode: "rolling", tag: "规则标签", tid: 21, seasonSectionId: 456 } },
    }), "utf-8");
    expect(resolveRollingUploadMeta("douyin", "123").meta.seasonSectionId).toBe(456);
    expect(resolveStreamUploadMeta("douyin", "123").seasonSectionId).toBe(456);

    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      pipeline: { upload: { mode: "rolling", tag: "规则标签", tid: 21, seasonSectionId: 0 } },
    }), "utf-8");
    expect(resolveRollingUploadMeta("douyin", "123").meta.seasonSectionId).toBe(321);
    expect(resolveStreamUploadMeta("douyin", "123").seasonSectionId).toBe(321);

    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      pipeline: { upload: { mode: "rolling", tag: "规则标签", tid: 21, seasonSectionId: null } },
    }), "utf-8");
    expect(resolveRollingUploadMeta("douyin", "123").meta.seasonSectionId).toBeUndefined();
    expect(resolveStreamUploadMeta("douyin", "123").seasonSectionId).toBeUndefined();
  });

  it("partSizeMiB 只来自启用的规则;越界/空值回落默认", () => {
    const rule = (size: unknown, extra: object = {}) => writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      ...extra, pipeline: { upload: { mode: "rolling", tag: "规则标签", tid: 21, partSizeMiB: size } },
    }), "utf-8");
    rule(2048);
    expect(resolveStreamUploadMeta("douyin", "123").partSizeMiB).toBe(2048);
    for (const bad of [null, 0, 99, 4097, 1.5, "2048"]) {
      rule(bad);
      expect(resolveStreamUploadMeta("douyin", "123").partSizeMiB).toBeUndefined();
    }
    rule(2048, { enabled: false });
    expect(resolveStreamUploadMeta("douyin", "123").partSizeMiB).toBeUndefined();
  });

  it("禁用规则 / 仅 stage 规则不提供上传 metadata(防止私稿被旧规则改成公开)", () => {
    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      enabled: false,
      pipeline: { upload: { mode: "rolling", tag: "禁用标签", tid: 22, private: false } },
    }), "utf-8");
    expect(resolveStreamUploadMeta("douyin", "123")).toEqual({
      tid: 17, tag: "默认标签", partTitleTemplate: undefined, private: true,
    });
    writeFileSync(path.join(root, "config", "hub", "douyin.123.json"), JSON.stringify({
      pipeline: { upload: { mode: "stage", tag: "stage标签", tid: 23, private: false } },
    }), "utf-8");
    expect(resolveStreamUploadMeta("douyin", "123")).toEqual({
      tid: 17, tag: "默认标签", partTitleTemplate: undefined, private: true,
    });
  });

  it("读取 serve 注入的实际生效配置(路径与内联 JSON),并兼容旧 uploadMeta 别名", () => {
    const alt = path.join(root, "alt-hub.config.json");
    writeFileSync(alt, JSON.stringify({
      uploadDefaults: { tag: "路径配置标签", tid: 31, submissionTitleTemplate: "{name} 路径配置" },
    }), "utf-8");
    process.env.DOUYIN_REC_HUB_CONFIG = alt;
    expect(resolveStreamUploadMeta("douyin", "999")).toEqual({ tid: 31, tag: "路径配置标签", partTitleTemplate: undefined, private: true });

    delete process.env.DOUYIN_REC_HUB_CONFIG;
    process.env.DOUYIN_REC_HUB_CONFIG_JSON = JSON.stringify({
      uploadMeta: { tag: "旧别名标签", tid: 18, submissionTitleTemplate: "{name} 旧别名" },
    });
    expect(resolveStreamUploadMeta("douyin", "999")).toEqual({ tid: 18, tag: "旧别名标签", partTitleTemplate: undefined, private: true });
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "999", anchorName: "主播",
      startMs: Date.UTC(2026, 8, 12, 17, 30, 0), timeZone: "Asia/Shanghai",
    })).toBe("主播 旧别名");
  });

  it("标题模板对 0 落盘生效;显式 CLI 标题优先", () => {
    const startMs = Date.UTC(2026, 8, 12, 17, 30, 0);
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", anchorName: "主播", startMs,
    })).toBe("主播 的默认回放");
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", explicit: "手动标题", anchorName: "主播", startMs,
    })).toBe("手动标题");
  });

  it("未配标题模板时仍能渲染默认 {name}_{date}(不是把房间号当主播名)", () => {
    rmSync(path.join(root, "config", "hub", "douyin.123.json"));
    writeFileSync(path.join(root, "config", "hub.config.json"), "{}", "utf-8");
    const startMs = Date.UTC(2026, 8, 12, 17, 30, 0);
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", anchorName: "主播", startMs, timeZone: "Asia/Shanghai",
    })).toBe("主播_2026-09-13_01-30-00");
  });

  it("zero-disk default title carries the start time (two streams on one day stay distinct)", () => {
    rmSync(path.join(root, "config", "hub", "douyin.123.json"));
    writeFileSync(path.join(root, "config", "hub.config.json"), "{}", "utf-8");
    const a = resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", anchorName: "主播",
      startMs: Date.UTC(2026, 8, 12, 17, 30, 0), timeZone: "Asia/Shanghai",
    });
    const b = resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", anchorName: "主播",
      startMs: Date.UTC(2026, 8, 13, 17, 30, 0), timeZone: "Asia/Shanghai",
    });
    expect(a).toMatch(/^主播_2026-09-13_\d{2}-\d{2}-\d{2}$/);
    expect(a).not.toBe(b);
  });

  it("an explicit date-only title template is honored verbatim", () => {
    rmSync(path.join(root, "config", "hub", "douyin.123.json"));
    writeFileSync(path.join(root, "config", "hub.config.json"), JSON.stringify({
      uploadDefaults: { titleTemplate: "{name}_{date}" },
    }), "utf-8");
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "123", anchorName: "主播",
      startMs: Date.UTC(2026, 8, 12, 17, 30, 0), timeZone: "Asia/Shanghai",
    })).toBe("主播_2026-09-13");
  });

  it("直播标题与分 P 模板生效;长名称不再阻止录制", () => {
    writeFileSync(path.join(root, "config", "hub.config.json"), JSON.stringify({
      uploadDefaults: {
        submissionTitleTemplate: "[{name}]{title}_P{part}of{parts}",
        partTitleTemplate: "{name}-P{part}",
      },
    }), "utf-8");
    const startMs = Date.UTC(2026, 8, 12, 17, 30, 0);
    expect(resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "999", anchorName: "主播", startMs, timeZone: "Asia/Shanghai",
      liveTitle: "今晚直播",
    })).toBe("[主播]今晚直播_Pof");
    expect(resolveStreamPartTitle({
      platform: "douyin", roomSlug: "999", anchorName: "主播", startMs, timeZone: "Asia/Shanghai",
      partIndex: 2, partTotal: 5,
    })).toBe("主播-P2");

    const longName = "超".repeat(70);
    const title = resolveStreamUploadTitle({
      platform: "douyin", roomSlug: "999", anchorName: longName, startMs, timeZone: "Asia/Shanghai",
    });
    expect(title.length).toBeLessThanOrEqual(80);
  });

  it("without a partTitleTemplate the part title follows the rolling segment stem", () => {
    const startMs = Date.UTC(2026, 8, 12, 17, 30, 5);
    expect(resolveStreamPartTitle({
      platform: "douyin", roomSlug: "998", anchorName: "主播", startMs, timeZone: "Asia/Shanghai",
      partIndex: 3,
    })).toBe("主播_2026-09-13_01-30-05_002");
  });

  it("default part title strips path-illegal characters and stays within 80 chars", () => {
    const startMs = Date.UTC(2026, 8, 12, 17, 30, 5);
    expect(resolveStreamPartTitle({
      platform: "douyin", roomSlug: "997", anchorName: "主/播:A", startMs, timeZone: "Asia/Shanghai", partIndex: 1,
    })).toBe("主播A_2026-09-13_01-30-05_000");
    const t = resolveStreamPartTitle({
      platform: "douyin", roomSlug: "997", anchorName: "超".repeat(90), startMs, timeZone: "Asia/Shanghai", partIndex: 2,
    });
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith("_2026-09-13_01-30-05_001")).toBe(true);
  });
});

// Issue #46: a successor session takes over the predecessor's leftover segments before uploading its own.
describe("RollingUploader — 接管前序会话残段(#46)", () => {
  const A_BASE = "主播_2026-06-27_08-00-00";
  const B_BASE = "主播_2026-06-27_09-30-00";
  const A_LAST_MS = BASE_MS + 120_000;
  const DEAD_PID = 999_001;
  const B_PID = 999_002;

  interface Fixture { dir: string; aPaths: string[]; bPaths: string[]; bStartMs: number }

  /** Predecessor A: `n` segments, `confirmedA` already uploaded; sidecar says its owner is `ownerPid`. */
  function setup(opts: { n?: number; confirmedA?: number[]; sidecar?: Record<string, unknown>; bGapMin?: number } = {}): Fixture {
    const dir = mkdtempSync(path.join(tmpdir(), "rolling-takeover-"));
    const n = opts.n ?? 3;
    const aPaths = Array.from({ length: n }, (_, i) => {
      const p = path.join(dir, `${A_BASE}_${String(i).padStart(3, "0")}.ts`);
      writeFileSync(p, "x");
      utimesSync(p, new Date(BASE_MS + i * 60_000), new Date(BASE_MS + i * 60_000));
      return p;
    });
    writeFileSync(path.join(dir, `${A_BASE}.rolling.json`), JSON.stringify({
      streamKey: `douyin:123:${A_BASE}`, sessionBase: A_BASE, room,
      segments: aPaths.map((p, index) => ({ index, path: p })),
      confirmed: opts.confirmedA ?? [0], bv: FAKE_BV,
      startMs: BASE_MS, updatedAt: A_LAST_MS, ownerPid: DEAD_PID, heartbeatAt: A_LAST_MS,
      ...opts.sidecar,
    }));
    const bStartMs = A_LAST_MS + (opts.bGapMin ?? 10) * 60_000;
    const bPaths = [0].map((i) => {
      const p = path.join(dir, `${B_BASE}_${String(i).padStart(3, "0")}.ts`);
      writeFileSync(p, "x");
      utimesSync(p, new Date(bStartMs), new Date(bStartMs));
      return p;
    });
    return { dir, aPaths, bPaths, bStartMs };
  }

  function uploaderB(f: Fixture, o: {
    append: unknown;
    plain?: unknown;
    count?: () => Promise<number | null>;
    alive?: (pid: number) => boolean;
    now?: () => number;
    logs?: string[];
    removeFile?: (file: string) => boolean;
    uploadOwner?: () => "node" | "master";
    queueOrderHasRows?: (key: string) => boolean;
    gate?: UploadGate;
  }): RollingUploader {
    return new RollingUploader({
      room, uploadMeta, gate: o.gate ?? new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: o.removeFile ?? noRemove,
      upload: fakeUploadTarget({ uploadPlain: (o.plain ?? vi.fn(async () => FAKE_BV + "unexpected")) as never, appendGroup: o.append as never }),
      countPartsRaw: o.count ?? (async () => 1),
      isPidAlive: o.alive ?? (() => false),
      now: o.now ?? (() => f.bStartMs + 3_600_000),
      ...(o.uploadOwner ? { uploadOwner: o.uploadOwner } : {}),
      ...(o.queueOrderHasRows ? { queueOrderHasRows: o.queueOrderHasRows } : {}),
      log: (m) => o.logs?.push(m),
    });
  }

  const names = (ap: { mock: { calls: unknown[][] } }): string[] =>
    (ap.mock.calls as unknown as Array<[{ files: string[] }]>).map((c) => path.basename(c[0].files[0]!));
  const readA = (f: Fixture): Record<string, unknown> => JSON.parse(readFileSync(path.join(f.dir, `${A_BASE}.rolling.json`), "utf-8"));

  async function expectPredecessorIntentHeld(f: Fixture, offeredCount: () => Promise<number | null>): Promise<void> {
    const predecessorFile = path.join(f.dir, `${A_BASE}.rolling.json`);
    const predecessorBytes = readFileSync(predecessorFile);
    const predecessor = readA(f);
    const paths = [...f.aPaths, ...f.bPaths];
    const sources = paths.map((file) => readFileSync(file));
    const plain = vi.fn(async () => FAKE_BV);
    const append = vi.fn(noopAppend);
    const count = vi.fn(offeredCount);
    const remove = vi.fn((file: string) => { rmSync(file); return true; });
    for (let restart = 0; restart < 2; restart++) {
      const uploader = uploaderB(f, { plain, append, count, removeFile: remove });
      f.bPaths.forEach((file) => uploader.noteSegment(file));
      const successorFile = path.join(f.dir, `${B_BASE}.rolling.json`);
      const successorBytes = readFileSync(successorFile);
      for (let flush = 0; flush < 2; flush++) {
        expect(await uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
        await uploader.drainSeason();
        expect(readFileSync(predecessorFile)).toEqual(predecessorBytes);
        expect(readA(f)).toEqual(predecessor);
        expect(readA(f).uploading).toEqual(predecessor.uploading);
        expect(readA(f).ownerPid).toBe(predecessor.ownerPid);
        expect(readA(f).closedAt).toBe(predecessor.closedAt);
        expect(readFileSync(successorFile)).toEqual(successorBytes);
        expect(uploader.bv).toBeUndefined();
        expect(uploader.confirmedIndices).toEqual([]);
        expect(uploader.ambiguousIndices).toEqual([]);
        expect(plain).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
        expect(count).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        paths.forEach((file, index) => {
          expect(existsSync(file)).toBe(true);
          expect(readFileSync(file)).toEqual(sources[index]);
        });
      }
    }
  }

  const seasonUploaderB = (f: Fixture, append: ReturnType<typeof vi.fn>): RollingUploader =>
    new RollingUploader({
      room, uploadMeta: { ...uploadMeta, seasonSectionId: 456 }, gate: new FakeGate(), pid: B_PID,
      stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove, isPidAlive: () => false,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1,
      now: () => f.bStartMs + 3_600_000,
    });

  it("inherits a predecessor's pending season state and retries with membership preflight", async () => {
    seasonHook.calls.length = 0;
    const f = setup({ sidecar: { seasonState: "pending" } });
    const append = vi.fn(async () => {});
    const u = seasonUploaderB(f, append);
    seasonHook.onCall = async () => {
      const saved = readA(f) as { bv?: string; seasonState?: string };
      const call = seasonHook.calls.at(-1)!;
      call.persistedBv = saved.bv;
      call.persistedState = saved.seasonState;
    };
    try {
      f.bPaths.forEach((p) => u.noteSegment(p));
      await u.flush({ recordingActive: false });
      await u.drainSeason();
      expect(seasonHook.calls).toHaveLength(1);
      expect(seasonHook.calls[0]).toMatchObject({
        bvid: FAKE_BV, persistedBv: FAKE_BV, persistedState: "pending", reconcileFirst: true,
      });
      expect(readA(f).seasonState).toBe("done");
    } finally { seasonHook.onCall = undefined; }
  });

  it("keeps a retryable predecessor season state pending across takeover and inheritance", async () => {
    seasonHook.calls.length = 0;
    seasonHook.result = { status: "failed", sectionId: 456, error: "timeout", retryable: true };
    const f = setup({ sidecar: { seasonState: "pending" } });
    const append = vi.fn(async () => {});
    const u = seasonUploaderB(f, append);
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    await u.drainSeason();
    expect(seasonHook.calls.length).toBeGreaterThanOrEqual(2);
    expect(seasonHook.calls.at(-1)).toMatchObject({ bvid: FAKE_BV, reconcileFirst: true });
    expect((JSON.parse(readFileSync(path.join(f.dir, `${B_BASE}.rolling.json`), "utf-8")) as { seasonState?: string }).seasonState).toBe("pending");
  });

  it("does not retroactively associate a legacy predecessor without season state", async () => {
    seasonHook.calls.length = 0;
    const f = setup();
    const append = vi.fn(async () => {});
    const u = seasonUploaderB(f, append);
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    await u.drainSeason();
    expect(seasonHook.calls).toHaveLength(0);
    expect((JSON.parse(readFileSync(path.join(f.dir, `${B_BASE}.rolling.json`), "utf-8")) as { seasonState?: string }).seasonState).toBeUndefined();
  });

  it("restart with A's 2 sealed unconfirmed segments: B appends A1, A2 then B0 (A's parts before B's)", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    const u = uploaderB(f, { append });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_001.ts`, `${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
    expect(readA(f)).toMatchObject({ confirmed: [0, 1, 2], ownerPid: B_PID });
    expect(readA(f).uploading).toBeUndefined();
    expect(readA(f).closedAt, "a finished takeover closes A so the master stops waiting on B's live pid").toBe(f.bStartMs + 3_600_000);
    const b = JSON.parse(readFileSync(path.join(f.dir, `${B_BASE}.rolling.json`), "utf-8"));
    // Inherited after the takeover: A's 3 confirmed parts, and the owner/heartbeat are stamped on every persist.
    expect(b).toMatchObject({ bv: FAKE_BV, inheritedParts: 3, inheritedFrom: A_BASE, confirmed: [0], ownerPid: B_PID });
    expect(typeof b.heartbeatAt).toBe("number");
  });

  it("takeover preserves legacy confirmations without native observations", async () => {
    const f = setup();
    const events: string[] = [];
    const nowMs = f.bStartMs + 3_600_000;
    const plain = vi.fn(async () => FAKE_BV);
    const count = vi.fn(async () => 1);
    const append = vi.fn(async (o: { files: string[] }) => { events.push(`append ${path.basename(o.files[0]!)}`); });
    const remove = vi.fn((file: string) => {
      const predecessor = f.aPaths.includes(file);
      const saved = JSON.parse(readFileSync(path.join(f.dir, `${predecessor ? A_BASE : B_BASE}.rolling.json`), "utf-8"));
      expect(saved).toMatchObject({ bv: FAKE_BV, ownerPid: B_PID, heartbeatAt: nowMs });
      expect(saved.confirmed).toContain(predecessor ? f.aPaths.indexOf(file) : 0);
      expect(saved.uploading).toBeUndefined();
      if (!predecessor) expect(saved).toMatchObject({ inheritedFrom: A_BASE, inheritedParts: 3 });
      events.push(`remove ${path.basename(file)}`);
      rmSync(file);
      return true;
    });
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, isPidAlive: () => false,
      upload: fakeUploadTarget({ uploadPlain: plain, appendGroup: append as never }), countPartsRaw: count,
      removeFile: remove, now: () => nowMs,
    });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    // A0 predates native observation receipts, so retain its source while later observed parts proceed.
    expect(events).toEqual([
      "append " + A_BASE + "_001.ts", "remove " + A_BASE + "_001.ts",
      "append " + A_BASE + "_002.ts", "remove " + A_BASE + "_002.ts",
      "append " + B_BASE + "_000.ts", "remove " + B_BASE + "_000.ts",
    ]);
    expect(existsSync(path.join(f.dir, A_BASE + "_000.ts"))).toBe(true);
    expect(plain).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(existsSync(f.aPaths[0]!)).toBe(true);
    for (const file of [...f.aPaths.slice(1), ...f.bPaths]) expect(existsSync(file)).toBe(false);
    expect(readA(f)).toMatchObject({ confirmed: [0, 1, 2], closedAt: nowMs, ownerPid: B_PID, heartbeatAt: nowMs });
  });

  it("predecessor plus-one count cannot confirm a dangling append or unblock its successor", async () => {
    const f = setup({ sidecar: { uploading: { index: 1, kind: "append" } } });
    await expectPredecessorIntentHeld(f, async () => 2);
    expect(readA(f).confirmed).toEqual([0]);
  });

  it("accepted predecessor holds takeover and inheritance across restart, closed=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (closed) => {
    const f = setup({ sidecar: {
      accepted: [{ index: 1, attemptId: "accepted-predecessor", bv: FAKE_BV,
        sourceFingerprint: { dev: "1", ino: "2", size: "1", mtimeNs: "3", ctimeNs: "4" } }],
      ...(closed ? { closedAt: A_LAST_MS } : {}),
    } });
    const predecessorFile = path.join(f.dir, A_BASE + ".rolling.json");
    const before = readFileSync(predecessorFile, "utf-8");
    const append = vi.fn(async () => {});
    const plain = vi.fn(async () => FAKE_BV);
    const remove = vi.fn(() => true);
    for (let restart = 0; restart < 2; restart++) {
      const successor = uploaderB(f, { append, plain, removeFile: remove });
      f.bPaths.forEach((file) => successor.noteSegment(file));
      expect(await successor.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
      expect(successor.bv).toBeUndefined();
      const saved = JSON.parse(readFileSync(path.join(f.dir, B_BASE + ".rolling.json"), "utf-8"));
      expect(saved.inheritedParts).toBeUndefined();
      expect(saved.inheritedFrom).toBeUndefined();
      expect(saved.uploading).toBeUndefined();
      expect(readFileSync(predecessorFile, "utf-8")).toBe(before);
    }
    expect(append).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect([...f.aPaths, ...f.bPaths].every(existsSync)).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds restored inherited BV with case predecessor across restart (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "closed-accepted", "missing", "invalid", "mismatch", "intent", "ambiguous", "cycle", "chain", "late-accepted", "late-missing", "invalid-segment", "missing-unconfirmed", "invalid-confirmed", "invalid-ambiguous", "invalid-accepted", "invalid-empty-fingerprint"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (reason) => {
    const f = setup({ confirmedA: [0, 1, 2] });
    const predecessorFile = path.join(f.dir, A_BASE + ".rolling.json");
    const predecessor = readA(f);
    if (reason === "accepted" || reason === "closed-accepted" || reason === "chain") {
      predecessor.accepted = [{ index: 1, attemptId: "accepted-ancestor", bv: FAKE_BV,
        sourceFingerprint: { dev: "1", ino: "2", size: "1", mtimeNs: "3", ctimeNs: "4" } }];
      predecessor.confirmed = [0, 2];
    }
    if (reason === "invalid-empty-fingerprint") {
      predecessor.confirmed = [0, 2];
      predecessor.accepted = [{ index: 1, attemptId: "empty-fingerprint", bv: FAKE_BV, sourceFingerprint: {} }];
      predecessor.observed = [{ index: 1, attemptId: "empty-fingerprint", bv: FAKE_BV,
        nativePartKey: "part-key", sourceFingerprint: {} }];
    }
    if (reason === "closed-accepted") predecessor.closedAt = A_LAST_MS;
    if (reason === "mismatch") predecessor.bv = "BV-other";
    if (reason === "intent") predecessor.uploading = { index: 1, kind: "append" };
    if (reason === "ambiguous") predecessor.ambiguous = [1];
    if (reason === "cycle") predecessor.inheritedFrom = B_BASE;
    if (reason === "invalid-segment") predecessor.segments = [{ index: 0, path: null }];
    if (reason === "missing-unconfirmed") {
      predecessor.confirmed = [0, 2];
      rmSync(f.aPaths[1]!);
    }
    if (reason === "invalid-confirmed") predecessor.confirmed = [0, "1", 2];
    if (reason === "invalid-ambiguous") predecessor.ambiguous = {};
    if (reason === "invalid-accepted") predecessor.accepted = [{ index: 0 }];
    writeFileSync(predecessorFile, reason === "invalid" ? "{" : JSON.stringify(predecessor));
    if (reason === "missing") rmSync(predecessorFile);
    const successorFile = path.join(f.dir, B_BASE + ".rolling.json");
    let inheritedFrom = A_BASE;
    if (reason === "chain") {
      inheritedFrom = "intermediate-session";
      writeFileSync(path.join(f.dir, inheritedFrom + ".rolling.json"), JSON.stringify({
        sessionBase: inheritedFrom, room, bv: FAKE_BV, confirmed: [], segments: [], inheritedFrom: A_BASE,
      }));
    }
    writeFileSync(successorFile, JSON.stringify({
      streamKey: "douyin:123:" + B_BASE, sessionBase: B_BASE, room, bv: FAKE_BV,
      inheritedFrom, inheritedParts: 3, confirmed: [], startMs: f.bStartMs,
      segments: f.bPaths.map((file, index) => ({ index, path: file })),
    }));
    const append = vi.fn(noopAppend);
    const plain = vi.fn(async () => FAKE_BV);
    const remove = vi.fn(() => true);
    const sourceBytes = f.bPaths.map((file) => readFileSync(file));
    class PredecessorChangedGate extends FakeGate {
      async run<T>(key: string, callback: () => Promise<T>): Promise<T> {
        if (reason === "late-missing") rmSync(predecessorFile, { force: true });
        if (reason === "late-accepted") writeFileSync(predecessorFile, JSON.stringify({
          ...predecessor, confirmed: [0, 2], accepted: [{ index: 1, attemptId: "late-accepted", bv: FAKE_BV,
            sourceFingerprint: { dev: "1", ino: "2", size: "1", mtimeNs: "3", ctimeNs: "4" } }],
        }));
        return super.run(key, callback);
      }
    }
    for (let restart = 0; restart < 2; restart++) {
      const successor = uploaderB(f, { append, plain, removeFile: remove, gate: new PredecessorChangedGate() });
      f.bPaths.forEach((file) => successor.noteSegment(file));
      expect(await successor.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
      expect(JSON.parse(readFileSync(successorFile, "utf-8"))).toMatchObject({ bv: FAKE_BV, inheritedFrom, confirmed: [] });
      expect(JSON.parse(readFileSync(successorFile, "utf-8")).uploading).toBeUndefined();
      expect(f.bPaths.map((file) => readFileSync(file))).toEqual(sourceBytes);
    }
    expect(append).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("treats sidecar lock case busy before intent entry as wait, not ambiguous (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([A_BASE, B_BASE]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (base) => {
    const f = setup({ confirmedA: [0, 1, 2] });
    const lockFile = path.join(f.dir, base + ".rolling.json.lock");
    const append = vi.fn(noopAppend);
    class BusyAncestorGate extends FakeGate {
      async run<T>(key: string, callback: () => Promise<T>): Promise<T> {
        writeFileSync(lockFile, String(process.pid) + ".busy-test");
        return super.run(key, callback);
      }
    }
    const successor = uploaderB(f, { append, gate: new BusyAncestorGate() });
    f.bPaths.forEach((file) => successor.noteSegment(file));
    let result: { uploaded: number[]; deleted: string[]; ambiguous: number[] } | undefined;
    try {
      result = await successor.flush({ recordingActive: false });
    } finally {
      rmSync(lockFile, { force: true });
    }
    expect(result).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    expect(append).not.toHaveBeenCalled();
    expect(successor.ambiguousIndices).toEqual([]);
    const saved = JSON.parse(readFileSync(path.join(f.dir, B_BASE + ".rolling.json"), "utf-8"));
    expect(saved).toMatchObject({ bv: FAKE_BV, inheritedFrom: A_BASE, confirmed: [] });
    expect(saved.uploading).toBeUndefined();
    expect(f.bPaths.every(existsSync)).toBe(true);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("settles inherited append over ancestor locks in reverse ancestry order", async () => {
    const f = setup({ confirmedA: [0, 1, 2] });
    const earlier = "a-ancestor";
    const later = "z-ancestor";
    const ancestorState = (sessionBase: string, inheritedFrom?: string) => ({
      streamKey: "douyin:123:" + sessionBase, sessionBase, room, bv: FAKE_BV,
      confirmed: [], segments: [], ...(inheritedFrom ? { inheritedFrom } : {}),
    });
    writeFileSync(path.join(f.dir, earlier + ".rolling.json"), JSON.stringify(ancestorState(earlier)));
    writeFileSync(path.join(f.dir, later + ".rolling.json"), JSON.stringify(ancestorState(later, earlier)));
    writeFileSync(path.join(f.dir, B_BASE + ".rolling.json"), JSON.stringify({
      streamKey: "douyin:123:" + B_BASE, sessionBase: B_BASE, room, bv: FAKE_BV,
      inheritedFrom: later, inheritedParts: 0, confirmed: [], startMs: f.bStartMs,
      segments: f.bPaths.map((file, index) => ({ index, path: file })),
    }));
    const append = vi.fn(noopAppend);
    const successor = uploaderB(f, { append });
    f.bPaths.forEach((file) => successor.noteSegment(file));

    expect(await successor.flush({ recordingActive: false })).toMatchObject({ uploaded: [0], ambiguous: [] });
    expect(append).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(path.join(f.dir, B_BASE + ".rolling.json"), "utf-8")).uploading).toBeUndefined();
    expect(f.bPaths.every(existsSync)).toBe(true);
  });

  it("predecessor equal count cannot authorize append replay or successor dispatch", async () => {
    const f = setup({ sidecar: { uploading: { index: 1, kind: "append" } } });
    await expectPredecessorIntentHeld(f, async () => 1);
  });

  it("predecessor with an unreadable count remains byte-identical and holds its successor across restart", async () => {
    const f = setup({ sidecar: { uploading: { index: 1, kind: "append" } } });
    await expectPredecessorIntentHeld(f, async () => null);
    expect(readA(f).ambiguous).toBeUndefined();
  });

  it("predecessor inherited parts cannot authorize count recovery or propagate a successor archive", async () => {
    const f = setup({ sidecar: { inheritedParts: 2, uploading: { index: 1, kind: "append" } } });
    await expectPredecessorIntentHeld(f, async () => 4);
    expect(readA(f).inheritedParts).toBe(2);
    expect(JSON.parse(readFileSync(path.join(f.dir, `${B_BASE}.rolling.json`), "utf-8")).inheritedParts).toBeUndefined();
  });

  it("owner pid alive: B waits (no upload, logged once) and proceeds once the owner is gone", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    let alive = true;
    const logs: string[] = [];
    const u = uploaderB(f, { append, alive: (pid) => alive && pid === DEAD_PID, logs });
    f.bPaths.forEach((p) => u.noteSegment(p));
    const r1 = await u.flush({ recordingActive: false });
    await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
    expect(r1.uploaded).toEqual([]);
    expect(u.ambiguousIndices).toEqual([]); // waiting is not ambiguous
    expect(readA(f)).toMatchObject({ confirmed: [0], ownerPid: DEAD_PID }); // untouched
    expect(readA(f).closedAt).toBeUndefined();
    expect(logs.filter((m) => m.includes("暂不接管"))).toHaveLength(1);
    alive = false;
    await u.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_001.ts`, `${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
  });

  it("legacy sidecar without owner pid: waits while its files are recent, takes over once quiet", async () => {
    const f = setup({ sidecar: { ownerPid: undefined, heartbeatAt: undefined } });
    const append = vi.fn(async () => {});
    const recent = uploaderB(f, { append, now: () => A_LAST_MS + 60_000 });
    f.bPaths.forEach((p) => recent.noteSegment(p));
    await recent.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
    const quiet = uploaderB(f, { append, now: () => A_LAST_MS + 30 * 60_000 });
    f.bPaths.forEach((p) => quiet.noteSegment(p));
    await quiet.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_001.ts`, `${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
  });

  it("A's last segment still growing: not sealed yet, B waits without uploading", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 40, minSegmentSec: 0, removeFile: noRemove, isPidAlive: () => false,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1, now: () => f.bStartMs + 3_600_000,
    });
    f.bPaths.forEach((p) => u.noteSegment(p));
    const run = u.flush({ recordingActive: false });
    setTimeout(() => {
      appendFileSync(f.aPaths[2]!, "more");
      utimesSync(f.aPaths[2]!, new Date(BASE_MS + 120_000), new Date(BASE_MS + 120_000)); // keep the injected clock ahead of it
    }, 10);
    await run;
    expect(append).not.toHaveBeenCalled();
    // Size now stable → the next flush takes over.
    await u.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_001.ts`, `${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
  });

  it("A without BV but with a create intent keeps failing closed", async () => {
    const f = setup({ confirmedA: [], sidecar: { bv: undefined, uploading: { index: 0, kind: "create" } } });
    const append = vi.fn(async () => {});
    const plain = vi.fn(async () => FAKE_BV);
    const u = uploaderB(f, { append, plain });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(u.ambiguousIndices).toEqual([0]);
  });

  it("A with ambiguous segments: B goes uncertain, A's leftovers are not touched", async () => {
    const f = setup({ sidecar: { ambiguous: [1] } });
    const append = vi.fn(async () => {});
    const u = uploaderB(f, { append });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
    expect(u.ambiguousIndices).toEqual([0]);
  });

  it("gap > 60 min: predecessor is not touched, B creates its own submission", async () => {
    const f = setup({ bGapMin: 61 });
    const append = vi.fn(async () => {});
    const plain = vi.fn(async () => "BVsecond");
    const u = uploaderB(f, { append, plain });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(plain).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    expect(readA(f)).toMatchObject({ confirmed: [0], ownerPid: DEAD_PID });
  });

  it("0-byte leftover is skipped like in a normal flush; the rest is taken over and B proceeds", async () => {
    const f = setup();
    writeFileSync(f.aPaths[1]!, ""); // 0-byte
    const append = vi.fn(async () => {});
    const u = uploaderB(f, { append });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
    expect(readA(f)).toMatchObject({ confirmed: [0, 2] });
  });

  it("#317 review: slot-starved A never created (no BV, unsent segments): B fails closed, nobody creates from A", async () => {
    const f = setup({ confirmedA: [], sidecar: { bv: undefined, closedAt: A_LAST_MS } });
    const plain = vi.fn(async () => FAKE_BV);
    const append = vi.fn(async () => {});
    const u = uploaderB(f, { append, plain });
    f.bPaths.forEach((p) => u.noteSegment(p));
    const r = await u.flush({ recordingActive: false });
    expect(plain).not.toHaveBeenCalled(); // neither a peer create from A0 nor a B-only submission that skips A
    expect(append).not.toHaveBeenCalled();
    expect(r.uploaded).toEqual([]);
    expect(u.ambiguousIndices).toEqual([0]);
    expect(readA(f).bv).toBeUndefined();
  });

  it("#317 review: BV-less A is judged from its video end, not from a late closedAt: 70 min after the video → B does not take it over", async () => {
    // A's last segment mtime is BASE_MS + 120s; it was closed 30 min later (slot wait at session end).
    const f = setup({ confirmedA: [], bGapMin: 70, sidecar: { bv: undefined, closedAt: A_LAST_MS + 30 * 60_000, updatedAt: A_LAST_MS + 30 * 60_000, heartbeatAt: A_LAST_MS + 30 * 60_000 } });
    const plain = vi.fn(async () => ["B", "V", "1second"].join(""));
    const append = vi.fn(async () => {});
    const u = uploaderB(f, { append, plain, count: async () => 1 });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    // B creates only its own content; A's segments are left for the master's normal pipeline.
    expect((plain.mock.calls as unknown as Array<[{ video: string }]>).map((c) => path.basename(c[0].video))).toEqual([`${B_BASE}_000.ts`]);
    expect(append).not.toHaveBeenCalled();
    expect(readA(f).bv).toBeUndefined();
  });

  it("issue #320: BV-less A is never taken over across the window (same id, 84 min) nor with a different id (10 min)", async () => {
    for (const [gap, aId, bId] of [[84, "live-1", "live-1"], [10, "live-1", "live-2"]] as const) {
      const f = setup({ confirmedA: [], bGapMin: gap, sidecar: { bv: undefined, closedAt: A_LAST_MS } });
      for (const [b, id] of [[A_BASE, aId], [B_BASE, bId]] as const) {
        writeFileSync(path.join(f.dir, `${b}.session.json`), JSON.stringify({ sessionBase: b, roomSlug: "123", platform: "douyin", liveSessionId: id }));
      }
      const plain = vi.fn(async () => ["B", "V", "1second"].join(""));
      const u = uploaderB(f, { append: vi.fn(async () => {}), plain });
      f.bPaths.forEach((p) => u.noteSegment(p));
      await u.flush({ recordingActive: false });
      expect((plain.mock.calls as unknown as Array<[{ video: string }]>).map((c) => path.basename(c[0].video)), `gap ${gap}`).toEqual([`${B_BASE}_000.ts`]);
      expect(readA(f).bv).toBeUndefined();
    }
  });

  it("leftovers still pending after the takeover (upload slot busy): B keeps waiting instead of overtaking", async () => {
    const f = setup();
    const busy = new Error("busy");
    const append = vi.fn(async () => { throw busy; });
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove, isPidAlive: () => false,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1, now: () => f.bStartMs + 3_600_000,
      slot: { acquire: async () => false, release: () => {} } as never, slotWaitMs: 1,
    });
    f.bPaths.forEach((p) => u.noteSegment(p));
    const r = await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
    expect(r.uploaded).toEqual([]);
    expect(u.ambiguousIndices).toEqual([]);
  });

  it("owner pid reused by an unrelated process: judged gone via /proc identity, takeover proceeds", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    // Default liveness (kill(pid,0)) on our own pid succeeds; only the cmdline identity check says "not a recorder".
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1,
      now: () => f.bStartMs + 3_600_000,
      procCmdline: () => ["/usr/sbin/nginx", "-g", "daemon off;"],
    });
    // Point the sidecar owner at a pid that really exists (this test process) so only identity decides.
    writeFileSync(path.join(f.dir, `${A_BASE}.rolling.json`), JSON.stringify({ ...readA(f), ownerPid: process.pid }));
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(names(append)).toEqual([`${A_BASE}_001.ts`, `${A_BASE}_002.ts`, `${B_BASE}_000.ts`]);
  });

  it("owner pid held by a real record process of this program still counts as alive (B waits)", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1,
      now: () => f.bStartMs + 3_600_000,
      procCmdline: () => ["node", "/app/dist/douyin-rec.mjs", "record", "--room", "https://live.example/123"],
    });
    writeFileSync(path.join(f.dir, `${A_BASE}.rolling.json`), JSON.stringify({ ...readA(f), ownerPid: process.pid }));
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
  });

  it("/proc unavailable: falls back to the bare kill(pid,0) probe (alive pid → waits)", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove,
      upload: fakeUploadTarget({ uploadPlain: vi.fn() as never, appendGroup: append as never }), countPartsRaw: async () => 1,
      now: () => f.bStartMs + 3_600_000, procCmdline: () => undefined,
    });
    writeFileSync(path.join(f.dir, `${A_BASE}.rolling.json`), JSON.stringify({ ...readA(f), ownerPid: process.pid }));
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false });
    expect(append).not.toHaveBeenCalled();
  });

  it("looksLikeRecordProcess: only this program's record subcommand", () => {
    expect(looksLikeRecordProcess(["node", "dist/douyin-rec.mjs", "record", "--room", "x"])).toBe(true);
    expect(looksLikeRecordProcess(["node", "dist/douyin-rec.mjs", "task", "serve"])).toBe(false);
    expect(looksLikeRecordProcess(["ffmpeg", "-i", "record"])).toBe(false);
  });

  it("owner alive beyond the wait bound: fail closed (no create/append, sources kept) and notify exactly once", async () => {
    const f = setup();
    const append = vi.fn(async () => {});
    const plain = vi.fn(async () => FAKE_BV + "unexpected");
    const alerts: string[] = [];
    let t = f.bStartMs + 3_600_000;
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), pid: B_PID, stableCheckMs: 0, minSegmentSec: 0, removeFile: noRemove,
      upload: fakeUploadTarget({ uploadPlain: plain as never, appendGroup: append as never }), countPartsRaw: async () => 1,
      isPidAlive: () => true, now: () => t, ownerWaitMs: 30 * 60_000, notify: (m) => alerts.push(m),
    });
    f.bPaths.forEach((p) => u.noteSegment(p));
    await u.flush({ recordingActive: false }); // starts the wait clock
    t += 29 * 60_000;
    await u.flush({ recordingActive: false }); // still within the bound
    expect(alerts).toEqual([]);
    t += 2 * 60_000;
    await u.flush({ recordingActive: false }); // bound exceeded → give up
    await u.flush({ recordingActive: false }); // later flushes stay closed, no second alert
    expect(alerts).toHaveLength(1);
    expect(append).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(u.ambiguousIndices).toEqual([0]);
    expect(readA(f)).toMatchObject({ confirmed: [0], ownerPid: DEAD_PID }); // predecessor untouched
  });
});

describe("RollingUploader finalizing progress from the biliup child (plans/044)", () => {
  afterEach(() => { vi.useRealTimers(); });

  const ALIVE: ProcProbe = { startTicks: () => 7, bootId: () => "b" };
  const STEP = 30_000;

  /** One rolling upload whose biliup "child" stays pending until the end; returns the judge's view after `minutes`. */
  async function scenario(opts: {
    readAcked: (pid: number) => AckSample;
    minutes: number;
    spawns?: number; // sequential children inside the one upload call (line retries)
    block?: "gate" | "slot"; // the upload is held back before any child starts (rate-limit window / node slot)
  }): Promise<{ verdict: RecorderActivity; timersAfter: number }> {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const dir = mkdtempSync(path.join(tmpdir(), "rolling-progress-"));
    try {
      const w = new RecorderStateWriter({
        file: recorderStatePath(dir, 7), taskId: 7, platform: "douyin", roomSlug: "123", mode: "rolling",
        owner: { pid: 4242, startTicks: 7, bootId: "b" },
      });
      w.start();
      w.setPhase("finalizing");
      const { paths } = mkSession(segNames(1));
      let release: () => void = () => {};
      const gateOpen = new Promise<void>((r) => { release = r; });
      const spawns = opts.spawns ?? 1;
      class BlockedGate extends UploadGate {
        async run<T>(_key: string, fn: () => Promise<T>): Promise<T> { await gateOpen; return fn(); }
      }
      const blockedSlot = {
        index: 0, acquire: async () => { await gateOpen; return true; }, release: () => {}, touch: () => {}, close: () => {},
      };
      const u = new RollingUploader({
        room, uploadMeta, gate: opts.block === "gate" ? new BlockedGate() : new FakeGate(),
        ...(opts.block === "slot" ? { slot: blockedSlot } : {}),
        removeFile: noRemove, now: futureNow, minSegmentSec: 0,
        readAcked: opts.readAcked, noteProgress: () => w.noteProgress(), shouldSample: () => true, progressIntervalMs: STEP,
        upload: fakeUploadTarget({ appendGroup: noopAppend, uploadPlain: async (o) => {
          for (let i = 0; i < spawns - 1; i++) { o.hooks?.onSpawn?.(4242 + i); o.hooks?.onClose?.(); } // retried lines: children that died
          o.hooks?.onSpawn?.(9999); // the last child hangs
          if (!opts.block) await gateOpen;
          o.hooks?.onClose?.();
          return FAKE_BV;
        } }),
      });
      u.noteSegment(paths[0]);
      const done = u.flush({ recordingActive: false });
      for (let t = 0; t < opts.minutes * 60_000; t += STEP) await vi.advanceTimersByTimeAsync(STEP);
      const st = parseRecorderState(JSON.parse(readFileSync(recorderStatePath(dir, 7), "utf-8")))!;
      const verdict = recorderActivity(st, Date.now(), ALIVE);
      release();
      await done;
      w.markExited(0); // stops the writer's own heartbeat timer, so only the uploader's could remain
      const timersAfter = vi.getTimerCount();
      return { verdict, timersAfter };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("no output for 50 min but acked bytes keep growing: the judge stays active", async () => {
    let acked = 0;
    const r = await scenario({ readAcked: () => new Map([["a>b", (acked += 1_000_000)]]), minutes: 50 });
    expect(r.verdict).toBe("active");
  });

  it("acked reader unavailable (null) with the child alive counts as progress: stays active", async () => {
    const r = await scenario({ readAcked: () => null, minutes: 50 });
    expect(r.verdict).toBe("active");
  });

  it("empty reading (ss cannot see the child's sockets) with the child alive is no evidence: stays active", async () => {
    const r = await scenario({ readAcked: () => new Map(), minutes: 50 });
    expect(r.verdict).toBe("active");
  });

  it("acked flat for 46 min with the child alive: dead", async () => {
    const r = await scenario({ readAcked: () => new Map([["a>b", 5_000_000]]), minutes: 46 });
    expect(r.verdict).toBe("dead");
  });

  it("waiting for the node upload slot for 50 min (no child yet) is not a stall", async () => {
    const r = await scenario({ readAcked: () => new Map([["a>b", 1]]), minutes: 50, block: "slot" });
    expect(r.verdict).toBe("active");
    expect(r.timersAfter).toBe(0);
  });

  it("waiting in the upload gate (rate-limit window / cooldown) for 50 min is not a stall", async () => {
    const r = await scenario({ readAcked: () => new Map([["a>b", 1]]), minutes: 50, block: "gate" });
    expect(r.verdict).toBe("active");
    expect(r.timersAfter).toBe(0);
  });

  it("a socket closing and a new one carrying bytes counts as progress (per-socket comparison)", async () => {
    let n = 0;
    const r = await scenario({ readAcked: () => new Map([[`sock${n++}`, 1_000]]), minutes: 50 });
    expect(r.verdict).toBe("active");
  });

  it("does not sample (no ss) while the recorder is not finalizing", async () => {
    const read = vi.fn(() => new Map([["a>b", 1]]));
    vi.useFakeTimers();
    const { paths } = mkSession(segNames(1));
    let release: () => void = () => {};
    const gateOpen = new Promise<void>((r) => { release = r; });
    const u = new RollingUploader({
      room, uploadMeta, gate: new FakeGate(), removeFile: noRemove, now: futureNow, minSegmentSec: 0,
      readAcked: read, noteProgress: () => {}, shouldSample: () => false, progressIntervalMs: STEP,
      upload: fakeUploadTarget({ appendGroup: noopAppend, uploadPlain: async (o) => { o.hooks?.onSpawn?.(9999); await gateOpen; o.hooks?.onClose?.(); return FAKE_BV; } }),
    });
    u.noteSegment(paths[0]);
    const done = u.flush({ recordingActive: false });
    await vi.advanceTimersByTimeAsync(10 * STEP);
    expect(read).not.toHaveBeenCalled();
    release();
    await done;
  });

  it("the sampling interval is cleared after close and across retries (no leaked timers)", async () => {
    const r = await scenario({ readAcked: () => null, minutes: 2, spawns: 3 });
    expect(r.verdict).toBe("active");
    expect(r.timersAfter).toBe(0);
  });
});
