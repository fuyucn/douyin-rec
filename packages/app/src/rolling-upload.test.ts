import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  RollingUploader, looksLikeRecordProcess, makeRollingUploadHookFactory, resolveRollingUploadMeta,
  resolveStreamUploadMeta, resolveStreamUploadTitle, resolveStreamPartTitle, type RollingUploaderOpts,
} from "./rolling-upload.js";

const BASE_MS = Date.UTC(2026, 5, 27, 0, 0, 0);
const NOW_MS = BASE_MS + 3_600_000;
const SESSION_BASE = "Recorder_2026-06-27_00-00-00";
const PREVIOUS_BASE = "Recorder_2026-06-26_23-55-00";
const FAKE_BV = ["B", "V", "legacy", "0001"].join("");
const room = { platform: "douyin", roomSlug: "123" };
const uploadMeta = { tag: "recording", tid: 21 };

type SavedState = Record<string, unknown>;

function fakeQueue(options: Partial<RollingUploaderOpts> = {}) {
  const enqueue = vi.fn<NonNullable<RollingUploaderOpts["enqueueQueuePart"]>>(() => "queued");
  const skip = vi.fn<NonNullable<RollingUploaderOpts["enqueueQueueSkip"]>>(() => "queued");
  const seal = vi.fn<NonNullable<RollingUploaderOpts["sealQueue"]>>();
  const notify = vi.fn();
  const uploader = new RollingUploader({
    room, uploadMeta, timeZone: "UTC", minSegmentSec: 0, now: () => NOW_MS,
    enqueueQueuePart: enqueue, enqueueQueueSkip: skip, sealQueue: seal,
    queueMaxSeq: () => 0, queueOrderHasRows: () => false,
    isPidAlive: () => false, notify, ...options,
  });
  return { uploader, enqueue, skip, seal, notify };
}

describe("rolling source collector", () => {
  let root: string;
  let recordings: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "rolling-collector-"));
    recordings = path.join(root, "recordings");
    mkdirSync(recordings, { recursive: true });
    vi.stubEnv("DOUYIN_REC_ROOT", root);
    vi.stubEnv("BILIUP_COOKIE", undefined);
    vi.stubEnv("DOUYIN_REC_HUB_CONFIG", undefined);
    vi.stubEnv("DOUYIN_REC_HUB_CONFIG_JSON", undefined);
  });

  afterEach(() => {
    if (vi.isFakeTimers()) vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function segments(count: number, base = SESSION_BASE, start = BASE_MS): string[] {
    return Array.from({ length: count }, (_, index) => {
      const file = path.join(recordings, base + "_" + String(index).padStart(3, "0") + ".ts");
      writeFileSync(file, "source-" + index);
      utimesSync(file, new Date(start + index * 60_000), new Date(start + index * 60_000));
      return file;
    });
  }

  function sidecar(base = SESSION_BASE): string {
    return path.join(recordings, base + ".rolling.json");
  }

  function readState(base = SESSION_BASE): SavedState {
    return JSON.parse(readFileSync(sidecar(base), "utf-8")) as SavedState;
  }

  function writeState(files: string[], facts: SavedState = {}, base = SESSION_BASE): SavedState {
    const saved = JSON.parse(JSON.stringify({
      schemaVersion: 1, streamKey: "douyin:123:" + base, sessionBase: base,
      segments: files.map((file, index) => ({ index, path: file })), confirmed: [],
      startMs: base === PREVIOUS_BASE ? BASE_MS - 300_000 : BASE_MS,
      updatedAt: BASE_MS - 60_000, ownerPid: 987_654, heartbeatAt: BASE_MS - 60_000,
      ...facts,
    })) as SavedState;
    writeFileSync(sidecar(base), JSON.stringify(saved));
    return saved;
  }

  function fingerprint(file: string) {
    const source = statSync(file, { bigint: true });
    return { dev: String(source.dev), ino: String(source.ino), size: String(source.size),
      mtimeNs: String(source.mtimeNs), ctimeNs: String(source.ctimeNs) };
  }

  function canonical(files: readonly string[]): string[] { return files.map(file => realpathSync(file)); }

function expectNoAdmission(queue: ReturnType<typeof fakeQueue>): void {
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(queue.skip).not.toHaveBeenCalled();
    expect(queue.seal).not.toHaveBeenCalled();
  }

  it("does nothing before a source is recorded", async () => {
    const queue = fakeQueue();
    expect(await queue.uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    await queue.uploader.markClosed(true);
    expectNoAdmission(queue);
    expect(existsSync(sidecar())).toBe(false);
  });

  it("admits sealed parts in order and keeps the active tail out", async () => {
    const files = segments(3);
    const queue = fakeQueue();
    files.forEach(file => queue.uploader.noteSegment(file));
    const result = await queue.uploader.flush({ recordingActive: true });
    expect(result.uploaded).toEqual([0, 1]);
    expect(result.deleted).toEqual([]);
    expect(queue.enqueue.mock.calls.map(([input]) => input.file)).toEqual(files.slice(0, 2));
    expect(queue.enqueue.mock.calls.map(([input]) => input.index)).toEqual([0, 1]);
    expect(queue.enqueue.mock.calls[0]![0]).toMatchObject({ orderKey: "douyin:123:" + SESSION_BASE });
    expect(queue.skip).not.toHaveBeenCalled();
    expect(queue.seal).not.toHaveBeenCalled();
    expect(readState()).toMatchObject({ confirmed: [], queueProtocolVersion: 1 });
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("admits the recent tail at recording end without a grace delay or local confirmation", async () => {
    const files = segments(2, SESSION_BASE, NOW_MS);
    const queue = fakeQueue();
    files.forEach(file => queue.uploader.noteSegment(file));
    const result = await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.flush({ recordingActive: false });
    expect(result.uploaded).toEqual([0, 1]);
    expect(result.deleted).toEqual([]);
    expect(queue.enqueue.mock.calls.map(([input]) => input.file)).toEqual(files);
    expect(queue.uploader.confirmedIndices).toEqual([]);
    expect(queue.uploader.bv).toBeUndefined();
    expect(readState()).not.toHaveProperty("accepted");
  });

  it("serializes concurrent flushes without duplicate admissions", async () => {
    const files = segments(3);
    const queue = fakeQueue();
    files.forEach(file => queue.uploader.noteSegment(file));
    await Promise.all([
      queue.uploader.flush({ recordingActive: true }),
      queue.uploader.flush({ recordingActive: false }),
      queue.uploader.flush({ recordingActive: false }),
    ]);
    expect(queue.enqueue.mock.calls.map(([input]) => input.index)).toEqual([0, 1, 2]);
  });

  it("restores the inventory, allocates max index plus one and keeps repeated paths idempotent", async () => {
    const files = segments(3);
    const first = fakeQueue();
    expect(first.uploader.noteSegment(files[0]!)).toBe(0);
    expect(first.uploader.noteSegment(files[1]!)).toBe(1);
    const restarted = fakeQueue();
    expect(restarted.uploader.noteSegment(files[1]!)).toBe(1);
    expect(restarted.uploader.noteSegment(files[2]!)).toBe(2);
    expect(readState().segments).toEqual(files.map((file, index) => ({ index, path: file })));
    await restarted.uploader.flush({ recordingActive: false });
    expect(restarted.enqueue.mock.calls.map(([input]) => input.index)).toEqual([0, 1, 2]);
  });

  it("retains video, hard links, XML and ASS while admitting empty or short sources as skips", async () => {
    const files = segments(4);
    writeFileSync(files[1]!, "");
    utimesSync(files[1]!, new Date(BASE_MS + 60_000), new Date(BASE_MS + 60_000));
    utimesSync(files[2]!, new Date(BASE_MS + 60_500), new Date(BASE_MS + 60_500));
    const alias = path.join(recordings, "source-hardlink.ts");
    const xml = path.join(recordings, SESSION_BASE + ".xml");
    const ass = path.join(recordings, SESSION_BASE + ".ass");
    linkSync(files[0]!, alias);
    writeFileSync(xml, "danmaku-source");
    writeFileSync(ass, "subtitle-source");
    const original = [...files, alias, xml, ass].map(file => [file, readFileSync(file)] as const);
    const queue = fakeQueue({ minSegmentSec: 2 });
    files.forEach(file => queue.uploader.noteSegment(file));
    const result = await queue.uploader.flush({ recordingActive: false });
    expect(queue.skip.mock.calls.map(([input]) => input.index)).toEqual([1, 2]);
    expect(queue.enqueue.mock.calls.map(([input]) => input.index)).toEqual([0, 3]);
    expect(result.deleted).toEqual([]);
    original.forEach(([file, bytes]) => expect(readFileSync(file)).toEqual(bytes));
    expect(statSync(files[0]!).ino).toBe(statSync(alias).ino);
  });

  it.each([undefined, true, false])("passes resolved metadata with uploadPrivate=%s without season execution", async uploadPrivate => {
    const files = segments(1);
    const cookies = path.join(root, "synthetic-cookies.json");
    const queue = fakeQueue({ uploadPrivate, cookies, taskId: 42, uploadMeta: {
      ...uploadMeta, desc: "description", submissionTitleTemplate: "Replay {name} {date}",
      partTitleTemplate: "Part {part}", seasonSectionId: 123,
    } });
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    expect(queue.enqueue.mock.calls[0]![0]).toMatchObject({
      file: files[0], index: 0, taskId: 42, meta: {
        cookies, tid: 21, tag: "recording", desc: "description", public: uploadPrivate === false,
        seasonSectionId: 123, partTitleTemplate: "Part {part}",
      },
    });
    expect(readState()).not.toHaveProperty("seasonState");
  });

  it("pins submission time to the first source across later flushes and restart", async () => {
    const files = segments(3);
    const options = { uploadMeta: { ...uploadMeta, submissionTitleTemplate: "Replay {name} {date}_{hh}-{mm}-{ss}" } };
    const first = fakeQueue(options);
    first.uploader.noteSegment(files[0]!);
    first.uploader.noteSegment(files[1]!);
    await first.uploader.flush({ recordingActive: true });
    const title = first.enqueue.mock.calls[0]![0].meta.title;
    const restarted = fakeQueue({ ...options, now: () => NOW_MS + 86_400_000 });
    restarted.uploader.noteSegment(files[2]!);
    await restarted.uploader.flush({ recordingActive: false });
    expect(readState().startMs).toBe(BASE_MS);
    expect(restarted.enqueue.mock.calls.map(([input]) => input.meta.title)).toEqual([title, title, title]);
  });

  const legacyCases: Array<{ name: string; facts: (file: string) => SavedState }> = [
    { name: "BV without per-part proof", facts: () => ({ bv: FAKE_BV }) },
    { name: "count-only confirmed index", facts: () => ({ confirmed: [0] }) },
    { name: "accepted request without a top-level BV", facts: file => ({ accepted: [
      { index: 0, attemptId: "legacy-accepted", bv: FAKE_BV, sourceFingerprint: fingerprint(file) },
    ] }) },
    { name: "interrupted create", facts: file => ({ uploading: {
      index: 0, kind: "create", attemptId: "legacy-create", sourceFingerprint: fingerprint(file),
    } }) },
    { name: "interrupted append", facts: file => ({ bv: FAKE_BV, uploading: {
      index: 1, kind: "append", attemptId: "legacy-append", sourceFingerprint: fingerprint(file),
    } }) },
    { name: "ambiguous result", facts: () => ({ ambiguous: [0] }) },
    { name: "inherited BV owner", facts: () => ({ inheritedFrom: PREVIOUS_BASE }) },
    { name: "inherited part count", facts: () => ({ inheritedParts: 2 }) },
    { name: "old queue key without protocol proof", facts: () => ({ queueOrderKey: "legacy-order", queueSeqBase: 7, queueProtocolVersion: undefined }) },
  ];

  it.each(legacyCases)("holds $name without import, re-admission, ownership transfer or deletion", async ({ facts }) => {
    const files = segments(2);
    const saved = writeState(files, { ...facts(files[0]!), closedAt: BASE_MS - 30_000 });
    const original = files.map(file => readFileSync(file));
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: true });
    const result = await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expectNoAdmission(queue);
    expect(result.deleted).toEqual([]);
    expect(queue.notify).toHaveBeenCalled();
    expect(readState()).toMatchObject(saved);
    files.forEach((file, index) => expect(readFileSync(file)).toEqual(original[index]));
  });

  it("keeps legacy confirmation indices reserved when a later segment arrives after restart", async () => {
    const files = segments(3);
    writeState(files.slice(0, 2), { bv: FAKE_BV, confirmed: [0, 1] });
    const queue = fakeQueue();
    expect(queue.uploader.noteSegment(files[2]!)).toBe(2);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(readState()).toMatchObject({ confirmed: [0, 1], segments: files.map((file, index) => ({ index, path: file })) });
  });

  it.each(legacyCases)("holds $name discovered after the local inventory was loaded", async ({ facts }) => {
    const files = segments(2);
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    const foreign = JSON.parse(JSON.stringify({
      ...readState(), ...facts(files[0]!), ownerPid: 987_654, heartbeatAt: BASE_MS, closedAt: BASE_MS + 1,
    })) as SavedState;
    writeFileSync(sidecar(), JSON.stringify(foreign));
    queue.uploader.noteSegment(files[1]!);
    await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expectNoAdmission(queue);
    expect(readState()).toMatchObject({ ...foreign, segments: files.map((file, index) => ({ index, path: file })) });
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("holds an established directory sidecar without recreating it or dispatching", async () => {
    const files = segments(1);
    mkdirSync(sidecar());
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    const result = await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expectNoAdmission(queue);
    expect(result).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    expect(statSync(sidecar()).isDirectory()).toBe(true);
    expect(existsSync(files[0]!)).toBe(true);
  });

  it("rechecks a foreign intent published during sequence lookup before admitting anything", async () => {
    const files = segments(2);
    const foreignIntent = { index: 0, kind: "create", attemptId: "foreign-intent", sourceFingerprint: fingerprint(files[0]!) };
    const queue = fakeQueue({ queueMaxSeq: () => {
      writeFileSync(sidecar(), JSON.stringify({ ...readState(), uploading: foreignIntent, ownerPid: 987_654, heartbeatAt: BASE_MS }));
      return 5;
    } });
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(readState()).toMatchObject({ uploading: foreignIntent, ownerPid: 987_654, heartbeatAt: BASE_MS });
  });

  it.each(["same index with another path", "same path with another index"])("holds conflicting inventory: %s", async conflict => {
    const files = segments(2);
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    const foreign = { ...readState(), segments: conflict === "same index with another path"
      ? [{ index: 0, path: files[1] }]
      : [{ index: 1, path: files[0] }] };
    const bytes = JSON.stringify(foreign);
    writeFileSync(sidecar(), bytes);
    queue.uploader.noteSegment(files[1]!);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(readFileSync(sidecar(), "utf-8")).toBe(bytes);
    expect(queue.notify).toHaveBeenCalled();
  });

  it.each(["corrupt", "missing"])("holds an established %s sidecar instead of reconstructing delivery authority", async state => {
    const files = segments(2);
    const queue = fakeQueue();
    files.forEach(file => queue.uploader.noteSegment(file));
    if (state === "corrupt") writeFileSync(sidecar(), "{broken");
    else rmSync(sidecar());
    await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expectNoAdmission(queue);
    expect(queue.notify).toHaveBeenCalled();
    if (state === "corrupt") expect(readFileSync(sidecar(), "utf-8")).toBe("{broken");
    else expect(existsSync(sidecar())).toBe(false);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("holds an initially corrupt sidecar without replacing it", async () => {
    const files = segments(1);
    writeFileSync(sidecar(), "not-json");
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(readFileSync(sidecar(), "utf-8")).toBe("not-json");
  });

  it("fails closed when inventory persistence cannot acquire the sidecar lock", async () => {
    const files = segments(2);
    const lock = sidecar() + ".lock";
    writeFileSync(lock, String(process.pid) + ".abcdef012345");
    const queue = fakeQueue({ sidecarLock: { timeoutMs: 0 } });
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    rmSync(lock);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(queue.notify).toHaveBeenCalled();
    expect(existsSync(sidecar())).toBe(false);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it.each(["blocked", "terminal"] as const)("stops on %s admission and never retries or advances successors", async status => {
    vi.useFakeTimers();
    const files = segments(3);
    const queue = fakeQueue({ queueRetryMs: 50 });
    queue.enqueue.mockReturnValue(status);
    files.forEach(file => queue.uploader.noteSegment(file));
    const first = await queue.uploader.flush({ recordingActive: false });
    await vi.advanceTimersByTimeAsync(5_000);
    await queue.uploader.flush({ recordingActive: false });
    expect(queue.enqueue.mock.calls.map(([input]) => input.index)).toEqual([0]);
    expect(queue.skip).not.toHaveBeenCalled();
    expect(first.deleted).toEqual([]);
    expect(queue.notify).toHaveBeenCalledOnce();
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it.each([true, false])("retries a transient admission using the latest recordingActive=%s", async latestActive => {
    vi.useFakeTimers();
    const files = segments(2);
    const queue = fakeQueue({ queueRetryMs: 50 });
    queue.enqueue.mockReturnValue("failed");
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: !latestActive });
    await queue.uploader.flush({ recordingActive: latestActive });
    queue.enqueue.mockReturnValue("queued");
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.enqueue.mock.calls.map(([part]) => part.index)).toEqual(latestActive ? [0, 0, 0] : [0, 0, 0, 1]);
    if (latestActive) {
      await queue.uploader.flush({ recordingActive: false });
      expect(queue.enqueue.mock.calls.at(-1)![0].index).toBe(1);
    }
  });

  it("retries a failed skip before admitting a later source", async () => {
    vi.useFakeTimers();
    const files = segments(2);
    writeFileSync(files[0]!, "");
    const queue = fakeQueue();
    queue.skip.mockReturnValueOnce("failed");
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    expect(queue.enqueue).not.toHaveBeenCalled();
    await queue.uploader.flush({ recordingActive: false });
    expect(queue.skip).toHaveBeenCalledTimes(2);
    expect(queue.enqueue.mock.calls.map(([input]) => input.index)).toEqual([1]);
    expect(existsSync(files[0]!)).toBe(true);
  });

  it("shares a qualified dead predecessor order without taking over or deleting its source", async () => {
    const previousFiles = segments(1, PREVIOUS_BASE, BASE_MS - 60_000);
    const previous = writeState(previousFiles, { queueProtocolVersion: 1, queueOrderKey: "qualified-order" }, PREVIOUS_BASE);
    const files = segments(2);
    const queue = fakeQueue();
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    expect(queue.enqueue.mock.calls.map(([input]) => input.file)).toEqual(files);
    expect(queue.enqueue.mock.calls.every(([input]) => input.orderKey === "qualified-order")).toBe(true);
    expect(readState(PREVIOUS_BASE)).toEqual(previous);
    expect(existsSync(previousFiles[0]!)).toBe(true);
  });

  it.each(["live owner", "unknown legacy owner", "legacy BV", "interrupted append", "ambiguous"])("holds a same-broadcast predecessor with %s", async reason => {
    const previousFiles = segments(1, PREVIOUS_BASE, BASE_MS - 60_000);
    const facts: SavedState = { queueProtocolVersion: 1, queueOrderKey: "previous-order" };
    if (reason === "unknown legacy owner") {
      facts.ownerPid = undefined;
      facts.updatedAt = NOW_MS - 1_000;
    }
    if (reason === "legacy BV") facts.bv = FAKE_BV;
    if (reason === "interrupted append") facts.uploading = { index: 0, kind: "append" };
    if (reason === "ambiguous") facts.ambiguous = [0];
    writeState(previousFiles, facts, PREVIOUS_BASE);
    const previousBytes = readFileSync(sidecar(PREVIOUS_BASE));
    const files = segments(2);
    const queue = fakeQueue({ isPidAlive: () => reason === "live owner" });
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(queue.notify).toHaveBeenCalled();
    expect(readFileSync(sidecar(PREVIOUS_BASE))).toEqual(previousBytes);
    [...previousFiles, ...files].forEach(file => expect(existsSync(file)).toBe(true));
  });

  it.each(["same live id beyond gap", "different live id within gap"])("does not replay legacy predecessor facts: %s", async scenario => {
    const start = scenario === "same live id beyond gap" ? BASE_MS - 7_200_000 : BASE_MS - 60_000;
    const previousFiles = segments(1, PREVIOUS_BASE, start);
    writeState(previousFiles, { bv: FAKE_BV, confirmed: [0], updatedAt: start }, PREVIOUS_BASE);
    writeFileSync(path.join(recordings, PREVIOUS_BASE + ".session.json"), JSON.stringify({ liveSessionId: "live-a" }));
    writeFileSync(path.join(recordings, SESSION_BASE + ".session.json"), JSON.stringify({ liveSessionId: scenario === "same live id beyond gap" ? "live-a" : "live-b" }));
    const files = segments(1);
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    if (scenario === "same live id beyond gap") expectNoAdmission(queue);
    else expect(queue.enqueue.mock.calls[0]![0].orderKey).toBe("douyin:123:" + SESSION_BASE);
    expect(existsSync(previousFiles[0]!)).toBe(true);
    expect(readState(PREVIOUS_BASE)).toMatchObject({ bv: FAKE_BV, confirmed: [0] });
  });

  it("holds a recent unreadable predecessor sidecar", async () => {
    const files = segments(1);
    writeFileSync(sidecar(PREVIOUS_BASE), "{unreadable");
    utimesSync(sidecar(PREVIOUS_BASE), new Date(BASE_MS - 60_000), new Date(BASE_MS - 60_000));
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(queue.notify).toHaveBeenCalled();
  });

  it("seals admitted inventory before stamping the session closed", async () => {
    const files = segments(2);
    const queue = fakeQueue();
    queue.seal.mockImplementation(() => expect(readState()).not.toHaveProperty("closedAt"));
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expect(queue.seal).toHaveBeenCalledTimes(1);
    expect(queue.seal).toHaveBeenCalledWith("douyin:123:" + SESSION_BASE, canonical(files), true);
    expect(readState().closedAt).toBe(NOW_MS);
  });

  it("retries sealing without marking closed early or re-admitting a handled part", async () => {
    vi.useFakeTimers();
    const files = segments(1);
    const queue = fakeQueue({ queueRetryMs: 50 });
    queue.seal.mockImplementationOnce(() => { throw new Error("fixture seal persistence failure"); });
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expect(readState()).not.toHaveProperty("closedAt");
    expect(queue.notify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(queue.seal).toHaveBeenCalledTimes(2);
    expect(queue.seal).toHaveBeenLastCalledWith("douyin:123:" + SESSION_BASE, canonical(files), true);
    expect(readState().closedAt).toBe(NOW_MS);
    expect(existsSync(files[0]!)).toBe(true);
  });

  it("retries a failed tail admission and seals only after every source is handled", async () => {
    vi.useFakeTimers();
    const files = segments(2);
    const queue = fakeQueue({ queueRetryMs: 50 });
    queue.enqueue.mockImplementation(part => part.index === 1 ? "failed" : "queued");
    files.forEach(file => queue.uploader.noteSegment(file));
    await queue.uploader.flush({ recordingActive: false });
    await queue.uploader.markClosed(true);
    expect(queue.seal).not.toHaveBeenCalled();
    expect(readState()).not.toHaveProperty("closedAt");
    queue.enqueue.mockReturnValue("queued");
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.enqueue.mock.calls.map(([part]) => part.index)).toEqual([0, 1, 1]);
    expect(queue.seal).toHaveBeenCalledTimes(1);
    expect(queue.seal).toHaveBeenCalledWith("douyin:123:" + SESSION_BASE, canonical(files), true);
    expect(readState().closedAt).toBe(NOW_MS);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("persists inventory while the predecessor barrier is pending, then admits and seals the tail", async () => {
    const files = segments(2);
    const queue = fakeQueue();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const hook = makeRollingUploadHookFactory({
      enabled: true, platform: room.platform, roomSlug: room.roomSlug, timeZone: "UTC", minSegmentSec: 0,
      now: () => NOW_MS, enqueueQueuePart: queue.enqueue, enqueueQueueSkip: queue.skip,
      queueMaxSeq: () => 0, queueOrderHasRows: () => false, sealQueue: queue.seal,
    })!();
    hook.setUploadGate!(barrier);
    files.forEach(file => hook.onSegment(file));
    expect(readState().segments).toHaveLength(2);
    let ended = false;
    const finishing = hook.onSessionEnd({ broadcastEnded: true }).then(() => { ended = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(ended).toBe(false);
    expectNoAdmission(queue);
    release();
    await finishing;
    expect(queue.enqueue.mock.calls.map(([input]) => input.file)).toEqual(files);
    expect(queue.seal).toHaveBeenCalledTimes(1);
    expect(queue.seal).toHaveBeenCalledWith("douyin:123:" + SESSION_BASE, canonical(files), true);
    expect(readState().closedAt).toBe(NOW_MS);
  });

  it("waits out a briefly held sidecar lock instead of abandoning the inventory", async () => {
    const files = segments(1);
    const queue = fakeQueue({ sidecarLock: { timeoutMs: 5_000 } });
    const lock = sidecar() + ".lock";
    writeFileSync(lock, String(process.pid) + ".abcdef012345");
    const peer = spawn(process.execPath, ["-e",
      "setTimeout(() => { try { require('fs').unlinkSync(process.argv[1]); } catch {} }, 150)", lock,
    ], { stdio: "ignore" });
    try {
      queue.uploader.noteSegment(files[0]!);
      await queue.uploader.flush({ recordingActive: false });
    } finally {
      await new Promise<void>(resolve => peer.once("exit", () => resolve()));
    }
    expect(queue.notify).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(existsSync(lock)).toBe(false);
  });

  it("holds legacy predecessor ownership even after its confirmed source is missing", async () => {
    const previousFiles = segments(1, PREVIOUS_BASE, BASE_MS - 60_000);
    writeState(previousFiles, { confirmed: [0], queueOrderKey: "legacy-owned-order" }, PREVIOUS_BASE);
    rmSync(previousFiles[0]!);
    const previousBytes = readFileSync(sidecar(PREVIOUS_BASE));
    const files = segments(1);
    const queue = fakeQueue();
    queue.uploader.noteSegment(files[0]!);
    await queue.uploader.flush({ recordingActive: false });
    expectNoAdmission(queue);
    expect(readFileSync(sidecar(PREVIOUS_BASE))).toEqual(previousBytes);
    expect(readState()).not.toHaveProperty("queueOrderKey");
  });

  it("returns no hook when rolling is disabled", () => {
    expect(makeRollingUploadHookFactory({ enabled: false, platform: "douyin", roomSlug: "123" })).toBeUndefined();
  });
});

describe("recorder owner identity", () => {
  it.each([
    { args: ["node", "/app/douyin-rec.mjs", "record", "url"], expected: true },
    { args: ["douyin-rec", "record", "url"], expected: true },
    { args: ["node", "/app/douyin-rec.mjs", "task", "serve"], expected: false },
    { args: ["node", "/app/other-tool.mjs", "record"], expected: false },
    { args: ["ffmpeg", "-i", "record"], expected: false },
    { args: [] as string[], expected: false },
  ])("identifies $args without trusting a reused PID", ({ args, expected }) => {
    expect(looksLikeRecordProcess(args)).toBe(expected);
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
