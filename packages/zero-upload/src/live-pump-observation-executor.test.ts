import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LivePumpReporter, PartSubmitter } from "@drec/core";
import { makeUploadSlot, type UploadSlotHolder, type UploadSlotStore } from "../../core/src/upload-slot.js";
import { LivePumpCapture } from "./live-pump-capture.js";
import { LivePumpDelivery } from "./live-pump-delivery.js";
import { LivePumpObservationWake } from "./live-pump-observation-wake.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import { runLivePump } from "./live-pump-run.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSeason } from "./live-pump-season.js";
import { LivePumpSession } from "./live-pump-session.js";
import { LivePumpSource, type StreamAcquirer } from "./live-pump-source.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

const archive = { bvid: "executor-archive", aid: 7 };
const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const stream = { living: true, url: "https://capture.invalid/live" };
const roots: string[] = [];
const workers: LivePumpObservationWake[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const worker of workers.splice(0)) worker.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function gate<Value = void>() {
  let release!: (value: Value) => void;
  const promise = new Promise<Value>((resolve) => { release = resolve; });
  return { promise, release };
}
function fixture(fresh = false) {
  const root = mkdtempSync(join(tmpdir(), "live-observation-executor-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const stat = lstatSync(spoolPath);
  const sourceFp = { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
  const input = { index: 0, spoolPath, stem: "executor-native", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "executor-room", title: "executor-title", tid: 21, tag: "test",
    private: true, createdAt: Date.now(), updatedAt: Date.now(), ...(fresh ? {} : archive),
    parts: fresh ? [] : [{ ...input, filename: basename(spoolPath), sourceFp, confirmed: false, sealed: true, validated: true,
      ...(fresh ? {} : { proof: "accepted" as const, nativeKey: input.stem, acceptedAt: 1000 }) }],
    ...(fresh ? {} : { pending: { kind: "append" as const, submissionState: "accepted" as const, partIndex: 0,
      stem: input.stem, title: input.title, bytes: 4, durationSec: 1, spoolPath, sourceFp,
      acceptedAt: 1000, acceptedBvid: archive.bvid, acceptedAid: archive.aid } }),
  };
  const statePath = livePumpStatePath(root, state.room); writeLivePumpState(statePath, state);
  const entered = gate(); const release = gate(); const finished = gate();
  const transport = { block: false, positive: false }; const clock = { value: 1000 };
  const signals: Array<AbortSignal | null> = []; const posts = vi.fn();
  const fetchMock = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") { posts(method); throw new Error("unexpected publication"); }
    signals.push(init?.signal ?? (request instanceof Request ? request.signal : null)); entered.release();
    if (transport.block) await release.promise;
    finished.release();
    return Response.json({ code: 0, data: { archive: { ...archive, title: state.title, tid: 21 },
      videos: transport.positive ? [{ filename: input.stem, cid: 10 }] : [] } });
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: archive.bvid }, reused: false, partProof: "accepted",
    }), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: RunLivePumpOptions = { cookiesPath, room: state.room, fetch: vi.fn(async () => stream), quality: "test",
    spoolDir: root, title: state.title, tid: 21, tag: "test", sizeCap: 1024, submitter,
    observationPolicy: policy, observationNow: () => clock.value, fetchImpl: fetchMock as typeof fetch,
    sleep: vi.fn(async () => {}), log: vi.fn() };
  const events = new LivePumpObserver(options); const source = new LivePumpSource(options, events.log);
  const sessions: LivePumpSession[] = [];
  const attached = vi.fn((session: LivePumpSession) => {
    sessions.push(session);
    const worker = new LivePumpObservationWake(session, { now: () => clock.value, signal: options.signal });
    workers.push(worker); worker.start();
    return () => worker.stop();
  });
  const startup = new LivePumpStartup(options, events, source, attached);
  return { root, input, sourceFp, state, statePath, options, events, source, startup, sessions, attached,
    entered, release, finished, transport, clock, signals, posts, fetchMock, submitter };
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(lstatSync(path).ino).toBe(test.sourceFp.ino);
  }
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
}
function noPublication(test: Fixture) {
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.posts).not.toHaveBeenCalled();
}

describe("live-pump managed observation executor integration", () => {
  it("does not attach observation before the case ownership gate (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["disabled", "queue", "deferred", "queue-zero-disk"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const test = fixture();
    if (mode === "disabled") test.options.submit = false;
    else {
      if (mode === "deferred") test.state.deliveryDeferred = true;
      else test.state.queueManaged = true;
      if (mode === "queue-zero-disk") test.options.spoolMode = "none";
      writeLivePumpState(test.statePath, test.state);
    }
    const before = readFileSync(test.statePath, "utf8");
    const opened = await test.startup.open(); await vi.advanceTimersByTimeAsync(0);
    expect(test.attached).not.toHaveBeenCalled(); expect(test.fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(before); expect(vi.getTimerCount()).toBe(0);
    if (mode === "queue-zero-disk") expect(opened).toHaveProperty("fail.ok", false);
    retained(test); noPublication(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not attach the direct executor to a queue-owned spool-only session", async () => {
    const test = fixture(); test.options.submitMode = "spool";
    test.state.queueManaged = true; writeLivePumpState(test.statePath, test.state);
    await test.startup.open(); await vi.advanceTimersByTimeAsync(0);
    expect(test.attached).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    expect(readLivePumpState(test.statePath)?.pending?.stem).toBe(test.input.stem);
    retained(test); noPublication(test);
  });

  it("reuses the original pre-broadcast session while its GET is hung", async () => {
    const test = fixture(); test.options.waitForBroadcast = true; test.transport.block = true;
    const waiting = gate(); const broadcast = gate<StreamAcquirer | null>();
    vi.spyOn(test.source, "waitForBroadcast").mockImplementation(() => { waiting.release(); return broadcast.promise; });
    const preparing = test.startup.prepare(); let running: Promise<void> | undefined;
    try {
      await waiting.promise;
      expect(test.attached).toHaveBeenCalledTimes(1); expect(test.sessions).toHaveLength(1);
      running = workers[0]!.tick(); await test.entered.promise;
      expect(readLivePumpState(test.statePath)?.observation?.attempts).toBe(1);
      broadcast.release(stream); expect(await preparing).toBeUndefined();
      const opened = await test.startup.open(); expect(opened).toHaveProperty("session", test.sessions[0]);
      expect(test.attached).toHaveBeenCalledTimes(1); expect(test.fetchMock).toHaveBeenCalledTimes(1);
      retained(test); noPublication(test);
    } finally { workers[0]?.stop(); broadcast.release(null); test.release.release(); await preparing; await running; }
  });

  it("rechecks broadcast rollover after pre-wait recovery has observed the previous archive", async () => {
    const wall = Date.now(); const date = vi.spyOn(Date, "now").mockReturnValue(wall);
    const test = fixture(); test.options.waitForBroadcast = true; test.transport.positive = true;
    const waiting = gate(); const broadcast = gate<StreamAcquirer | null>();
    vi.spyOn(test.source, "waitForBroadcast").mockImplementation(() => { waiting.release(); return broadcast.promise; });
    const preparing = test.startup.prepare();
    try {
      await waiting.promise; const original = test.sessions[0]!;
      await workers[0]!.tick(); expect(original.hasUnconfirmed).toBe(false);
      date.mockReturnValue(wall + 31 * 60_000);
      broadcast.release(stream); await preparing;
      expect(original.observationActive).toBe(false);
      const opened = await test.startup.open();
      expect("session" in opened).toBe(true);
      if (!("session" in opened)) throw new Error("expected fresh broadcast session");
      expect(opened.session).not.toBe(original); expect(opened.session.bvid).toBeUndefined();
      expect(opened.session.parts).toEqual([]); expect(opened.session.sessionInfo.createdAt).toBeGreaterThan(wall);
      const archived = readdirSync(test.root).find(name => name.startsWith(basename(test.statePath) + ".archived-"));
      expect(archived).toBeDefined();
      expect(readLivePumpState(join(test.root, archived!))?.parts[0]?.proof).toBe("observed");
      expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data"); noPublication(test);
    } finally { broadcast.release(null); await preparing; }
  });

  it("keeps finish pending after its observer has been stopped and detached", async () => {
    const test = fixture(); const opened = await test.startup.open();
    if (!("session" in opened)) throw new Error("expected direct session");
    const delivery = new LivePumpDelivery(test.options, opened.session, test.events, false);
    workers[0]!.stop();
    expect(opened.session.observationActive).toBe(false); expect(opened.session.observationManaged).toBe(true);
    expect(delivery.finish(false)).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
    expect(delivery.finish(false).outcome).not.toBe("uploaded");
    retained(test); noPublication(test);
  });

  it("allows only case capture while original observation is unresolved (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["full", "none"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const test = fixture(); test.options.spoolMode = mode;
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect").mockResolvedValue({ ended: true });
    const draining = vi.spyOn(LivePumpSession.prototype, "drainSeason").mockImplementation(async function (this: LivePumpSession) {
      expect(this.observationActive).toBe(false); expect(this.observationManaged).toBe(true);
    });
    const result = await runLivePump(test.options);
    expect(capture).toHaveBeenCalledTimes(mode === "full" ? 1 : 0);
    expect(test.options.fetch).toHaveBeenCalledTimes(mode === "full" ? 1 : 0);
    expect(draining).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
    expect(result.outcome).not.toBe("uploaded"); expect(vi.getTimerCount()).toBe(0);
    retained(test); noPublication(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("stops a hung observer before season drain without waiting for its late positive", async () => {
    const test = fixture(); test.transport.block = true; test.transport.positive = true;
    const captured = gate(); const finishCapture = gate(); const rounds: Promise<unknown>[] = [];
    const recover = LivePumpSession.prototype.recover;
    vi.spyOn(LivePumpSession.prototype, "recover").mockImplementation(function (this: LivePumpSession, signal) {
      const round = recover.call(this, signal); rounds.push(round); return round;
    });
    vi.spyOn(LivePumpCapture.prototype, "connect").mockImplementation(async () => {
      captured.release(); await finishCapture.promise; return { ended: true };
    });
    const drain = vi.spyOn(LivePumpSession.prototype, "drainSeason").mockImplementation(async function (this: LivePumpSession) {
      expect(this.observationActive).toBe(false); expect(test.signals[0]?.aborted).toBe(true);
    });
    const running = runLivePump(test.options);
    try {
      await captured.promise; await vi.advanceTimersByTimeAsync(0); await test.entered.promise;
      finishCapture.release(); expect(await running).toMatchObject({ ok: false, observationPaused: true });
      expect(drain).toHaveBeenCalledTimes(1); expect(test.fetchMock).toHaveBeenCalledTimes(1);
      test.release.release(); await Promise.all(rounds);
      expect(readLivePumpState(test.statePath)?.parts[0]?.proof).toBe("accepted");
      retained(test); noPublication(test);
    } finally { finishCapture.release(); test.release.release(); await running; await Promise.all(rounds); }
  });

  it("stops the observer on a pre-broadcast early return with unresolved work", async () => {
    const test = fixture(); test.options.waitForBroadcast = true;
    const stop = vi.spyOn(LivePumpObservationWake.prototype, "stop");
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect");
    vi.spyOn(LivePumpSource.prototype, "waitForBroadcast").mockResolvedValue(null);
    expect(await runLivePump(test.options)).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
    expect(stop).toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    retained(test); noPublication(test);
  });

  it("keeps detached create season work pending until observation and resumes association afterward", async () => {
    const test = fixture(true); test.options.seasonSectionId = 9;
    const reporter = { event: vi.fn<LivePumpReporter["event"]>(), progress: vi.fn<LivePumpReporter["progress"]>() };
    test.options.reporter = reporter;
    const queue = vi.spyOn(LivePumpSeason.prototype, "queue").mockImplementation(() => {});
    const opened = await test.startup.open();
    if (!("session" in opened)) throw new Error("expected direct session");
    expect(opened.session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
    expect(await opened.session.submitPart(test.input)).toMatchObject({ ok: false, disposition: "accepted-pending" });
    expect(readLivePumpState(test.statePath)).toMatchObject({ seasonState: "pending",
      pending: { kind: "create", submissionState: "accepted" } });
    expect(reporter.event.mock.calls.filter(([event]) => event.kind === "season_pending")).toHaveLength(0);
    expect(queue).not.toHaveBeenCalled(); expect(test.fetchMock).not.toHaveBeenCalled(); retained(test);
    test.transport.positive = true; await workers[0]!.tick(); await opened.session.drainSeason();
    expect(readLivePumpState(test.statePath)).toMatchObject({ seasonState: "pending" });
    expect(readLivePumpState(test.statePath)?.parts[0]?.proof).toBe("observed");
    expect(queue).toHaveBeenCalledTimes(1); expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledWith(test.options.fetchImpl, true);
    expect(reporter.event.mock.calls.filter(([event]) => event.kind === "season_pending")).toHaveLength(1);
  });

  it("leaves the real shared upload slot available to another archive while a GET hangs", async () => {
    const test = fixture(true); const holders = new Map<number, UploadSlotHolder>();
    const store: UploadSlotStore = { holders: () => new Map(holders),
      put: (index, holder) => { if (holder) holders.set(index, holder); else holders.delete(index); }, close: () => {} };
    const slotOptions = { concurrency: 1, now: () => test.clock.value,
      probe: (pid: number) => ({ pid, startedAt: "test", cmdline: "observation-test" }) };
    const first = makeUploadSlot(store, slotOptions); const next = makeUploadSlot(store, slotOptions);
    const receipt = { ref: { targetId: "bilibili-upos", id: archive.bvid }, reused: false, partProof: "accepted" as const };
    test.submitter.ensureStreamedArchive.mockImplementation(async () => {
      expect(await first.acquire("rolling", 0)).toBe(true);
      try { expect(holders.size).toBe(1); return receipt; } finally { first.release(); }
    });
    const session = new LivePumpSession(test.options); test.attached(session);
    expect(await session.submitPart(test.input)).toMatchObject({ disposition: "accepted-pending", ok: false });
    test.transport.block = true; const observing = workers[0]!.tick();
    try {
      await test.entered.promise; expect(holders.size).toBe(0);
      expect(await next.acquire("queue", 0)).toBe(true); expect(holders.size).toBe(1);
      expect(test.fetchMock).toHaveBeenCalledTimes(1); retained(test);
    } finally { next.release(); first.close(); next.close(); workers[0]!.stop(); test.release.release(); await observing; }
  });
});
