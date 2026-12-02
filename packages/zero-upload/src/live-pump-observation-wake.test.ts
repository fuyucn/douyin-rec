import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpObservationWake } from "./live-pump-observation-wake.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const archive = { bvid: "wake-archive", aid: 7 };
const roots: string[] = [];
const workers: LivePumpObservationWake[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const worker of workers.splice(0)) worker.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function fixture({ fresh = false, selected = true, phase = "fetch" }: { fresh?: boolean; selected?: boolean; phase?: "fetch" | "body" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "live-observation-wake-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts");
  writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprint(spoolPath);
  const input = { index: 0, spoolPath, stem: "wake-native", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "wake-room", title: "wake-title", tid: 21, tag: "test",
    private: true, createdAt: Date.now(), updatedAt: Date.now(), ...(fresh ? {} : archive),
    parts: [{ ...input, filename: basename(spoolPath), sourceFp, confirmed: false, sealed: true, validated: true,
      ...(fresh ? {} : { proof: "accepted" as const, nativeKey: input.stem, acceptedAt: 1000 }) }],
    ...(fresh ? {} : { pending: { kind: "append" as const, submissionState: "accepted" as const, partIndex: 0,
      stem: input.stem, title: "P1", bytes: 4, durationSec: 1, spoolPath, sourceFp,
      acceptedAt: 1000, acceptedBvid: archive.bvid, acceptedAid: archive.aid } }),
  };
  const statePath = livePumpStatePath(root, state.room);
  writeLivePumpState(statePath, state);
  const entered = gate(); const release = gate();
  const transport = { block: false, positive: false };
  const clock = { value: 1000 };
  const reads: Array<{ signal: AbortSignal | null; attempts: number | undefined }> = [];
  const posts = vi.fn();
  const fetchMock = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") { posts(method); throw new Error("unexpected publication"); }
    reads.push({ signal: init?.signal ?? (request instanceof Request ? request.signal : null),
      attempts: readLivePumpState(statePath)?.observation?.attempts });
    if (phase === "fetch") { entered.release(); if (transport.block) await release.promise; }
    const payload = { code: 0, data: { archive: { ...archive, title: state.title, tid: 21 },
      videos: transport.positive ? [{ filename: input.stem, cid: 10 }] : [] } };
    const response = Response.json(payload);
    if (phase === "body") vi.spyOn(response, "json").mockImplementation(async () => {
      entered.release(); if (transport.block) await release.promise; return payload;
    });
    return response;
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: archive.bvid }, reused: false, partProof: "accepted",
    }), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = { cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test",
    submitter, fetchImpl: fetchMock as typeof fetch, ...(selected ? { observationPolicy: policy } : {}),
    observationNow: () => clock.value, sleep: vi.fn(async () => {}), log: vi.fn() };
  const session = new LivePumpSession(options);
  const checkpoint = (session as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
  return { root, input, sourceFp, statePath, entered, release, transport, clock, reads, posts, fetchMock, submitter, options, session, checkpoint };
}
type Fixture = ReturnType<typeof fixture>;
function durable(test: Fixture) { return readLivePumpState(test.statePath)!; }
function evidence(state: LivePumpState) { return { pending: state.pending, parts: state.parts, bvid: state.bvid, aid: state.aid }; }
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(fingerprint(path)).toEqual(test.sourceFp);
  }
}
function worker(test: Fixture, signal?: AbortSignal) {
  const onError = vi.fn(); const onObserved = vi.fn();
  const wake = new LivePumpObservationWake(test.session, { now: () => test.clock.value, signal, onError, onObserved });
  workers.push(wake); wake.start(); test.session.resumeObservation(); return { wake, onError, onObserved };
}
function noPublication(test: Fixture) {
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.posts).not.toHaveBeenCalled();
}

describe("live-pump original-executor observation wake", () => {
  it("does not select defaults merely by attaching a wake callback", () => {
    const test = fixture({ selected: false });
    const notify = vi.fn(); const detach = test.session.attachObservationWake(notify);
    expect(test.session.observationActive).toBe(false);
    expect(test.session.prepareObservation()).toBeUndefined();
    expect(test.session.resumeObservation()).toBe(false);
    expect(durable(test).observation).toBeUndefined();
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
    detach(); retained(test); noPublication(test);
  });

  it("retains standalone inline observation compatibility even with an explicit policy", async () => {
    const test = fixture({ fresh: true }); test.transport.positive = true;
    expect(await test.session.submitPart(test.input)).toMatchObject({ ok: true, ...archive });
    expect(test.reads).toHaveLength(1); expect(test.reads[0]?.attempts).toBe(1);
    expect(durable(test).parts[0]).toMatchObject({ proof: "observed", observation: { attempts: 1 } });
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  });

  it("persists accepted evidence and selected due work before notifying or returning", async () => {
    const test = fixture({ fresh: true });
    const notifications: LivePumpState[] = [];
    const detach = test.session.attachObservationWake(() => { notifications.push(durable(test)); });
    try {
      expect(await test.session.submitPart(test.input)).toMatchObject({ ok: false, disposition: "accepted-pending" });
      expect(notifications.length).toBeGreaterThan(0);
      for (const state of notifications) {
        expect(state.pending).toMatchObject({ submissionState: "accepted", stem: test.input.stem, sourceFp: test.sourceFp });
        expect(state.parts[0]).toMatchObject({ proof: "accepted", confirmed: false });
        expect(state.observation).toMatchObject({ attempts: 0, nextAt: 1000, consumedActiveMs: 0, policy });
      }
      expect(test.fetchMock).not.toHaveBeenCalled();
      expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
      expect(durable(test).deliveryDeferred).toBeUndefined(); expect(durable(test).queueManaged).toBeUndefined();
      retained(test);
    } finally { detach(); }
  });

  it("returns predecessor-held without publishing or claiming queue/deferred ownership", async () => {
    const test = fixture(); const { wake } = worker(test);
    const before = evidence(durable(test));
    const nextPath = join(test.root, "next.ts"); writeFileSync(nextPath, "next");
    const next = { ...test.input, index: 1, spoolPath: nextPath, stem: "wake-next", title: "P2" };
    expect(test.session.noteUnconfirmedPart({ ...next, sealed: true })).toEqual({ ok: true });
    expect(await test.session.submitPart(next)).toMatchObject({ ok: false, disposition: "predecessor-held" });
    expect(durable(test).pending).toEqual(before.pending);
    expect(durable(test).parts[0]).toEqual(before.parts[0]); expect(durable(test).parts).toHaveLength(2);
    expect(durable(test).deliveryDeferred).toBeUndefined(); expect(durable(test).queueManaged).toBeUndefined();
    expect(test.fetchMock).not.toHaveBeenCalled(); noPublication(test); retained(test); wake.stop();
  });

  it("lets accepted submission and P2 capture finish while an observation GET remains hung", async () => {
    const test = fixture({ fresh: true }); test.transport.block = true;
    const { wake } = worker(test);
    expect(await test.session.submitPart(test.input)).toMatchObject({ ok: false, disposition: "accepted-pending" });
    const running = wake.tick();
    try {
      await test.entered.promise;
      const nextPath = join(test.root, "next.ts"); writeFileSync(nextPath, "next");
      expect(test.session.noteUnconfirmedPart({ index: 1, spoolPath: nextPath, title: "P2", stem: "wake-next",
        bytes: 4, durationSec: 1, sealed: true })).toEqual({ ok: true });
      expect(durable(test).parts).toHaveLength(2);
      expect(durable(test).pending?.partIndex).toBe(0);
      expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); retained(test);
      wake.stop();
    } finally { test.release.release(); await running; }
  });

  it("observes due work without another seal and never reads before its durable due time", async () => {
    const test = fixture(); const { wake, onObserved } = worker(test);
    await wake.tick();
    expect(test.reads).toHaveLength(1); expect(durable(test).observation?.nextAt).toBe(1010);
    test.clock.value = 1009; await wake.tick(); expect(test.reads).toHaveLength(1);
    test.clock.value = 1010; test.transport.positive = true; await wake.tick();
    expect(test.reads.map(read => read.attempts)).toEqual([1, 2]);
    expect(onObserved).toHaveBeenCalledTimes(1);
    expect(onObserved).toHaveBeenCalledWith(0);
    expect(durable(test).observation).toBeUndefined(); expect(durable(test).pending).toBeUndefined();
    expect(durable(test).parts[0]).toMatchObject({ proof: "observed", observation: { attempts: 2 } });
    expect(existsSync(test.input.spoolPath)).toBe(false); noPublication(test);
  });

  it("coalesces wake notifications and re-arms only at the persisted due time", async () => {
    const test = fixture(); const { wake } = worker(test);
    wake.wake(); wake.wake(); wake.wake(); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0); expect(test.reads).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    test.clock.value = 1009; await vi.advanceTimersByTimeAsync(9); expect(test.reads).toHaveLength(1);
    test.clock.value = 1010; await vi.advanceTimersByTimeAsync(1); expect(test.reads).toHaveLength(2);
    expect(durable(test).observation?.attempts).toBe(2); noPublication(test);
  });

  it("keeps ticks single-flight while transport ignores cancellation", async () => {
    const test = fixture(); test.transport.block = true;
    const { wake } = worker(test); const running = wake.tick();
    try {
      await test.entered.promise;
      await wake.tick(); wake.wake(); wake.wake();
      expect(test.reads).toHaveLength(1); expect(durable(test).observation?.attempts).toBe(1);
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); retained(test);
      wake.stop();
    } finally { test.release.release(); await running; }
  });

  it("fences late positive $phase results after $stop stop (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { stop: "method", phase: "fetch" }, { stop: "method", phase: "body" },
    { stop: "signal", phase: "fetch" }, { stop: "signal", phase: "body" },
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ stop, phase }) => {
    const test = fixture({ phase }); test.transport.block = true; test.transport.positive = true;
    const controller = new AbortController(); const { wake, onObserved } = worker(test, controller.signal);
    const before = evidence(durable(test)); const running = wake.tick();
    try {
      await test.entered.promise; test.clock.value = 1005;
      if (stop === "signal") controller.abort(); else expect(wake.stop()).toBeUndefined();
      expect(test.reads[0]?.signal?.aborted).toBe(true);
      expect(test.session.observationActive).toBe(false); expect(vi.getTimerCount()).toBe(0);
      test.release.release(); await running;
      expect(evidence(durable(test))).toEqual(before); expect(evidence(test.session.snapshot())).toEqual(before);
      expect(durable(test).observation).toMatchObject({ attempts: 1, consumedActiveMs: 5 });
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); expect(onObserved).not.toHaveBeenCalled();
      await wake.tick(); expect(test.reads).toHaveLength(1); retained(test); noPublication(test);
    } finally { wake.stop(); test.release.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps exhausted work stopped without charging more active time or scheduling a busy loop", async () => {
    const test = fixture(); test.options.observationPolicy = { ...policy, maxAttempts: 1 };
    const session = new LivePumpSession(test.options); test.session = session;
    const { wake } = worker(test); await wake.tick();
    expect(durable(test).observation).toMatchObject({ attempts: 1, exhausted: true, consumedActiveMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    test.clock.value = 1000000; wake.wake(); await wake.tick(); await vi.advanceTimersByTimeAsync(0);
    expect(test.reads).toHaveLength(1); expect(vi.getTimerCount()).toBe(0);
    wake.stop(); expect(durable(test).observation?.consumedActiveMs).toBe(0); retained(test); noPublication(test);
  });

  it("prepares selected due work without a GET and resumes persisted policy after offline time", async () => {
    const test = fixture();
    expect(test.session.prepareObservation()).toMatchObject({ attempts: 0, nextAt: 1000, policy });
    expect(test.fetchMock).not.toHaveBeenCalled();
    const owner = test.session.sessionInfo; test.session.pauseObservation();
    test.clock.value = 1000000; delete test.options.observationPolicy;
    test.session = new LivePumpSession(test.options); test.transport.positive = true;
    const { wake } = worker(test); await wake.tick();
    expect(test.session.sessionInfo).toMatchObject({ sessionId: owner.sessionId, createdAt: owner.createdAt });
    expect(test.reads.map(read => read.attempts)).toEqual([1]);
    expect(durable(test).parts[0]).toMatchObject({ proof: "observed", observation: { consumedActiveMs: 0, policy } });
    noPublication(test);
  });

  it("does not read when persisting due accounting fails", async () => {
    const test = fixture(); const { wake } = worker(test);
    const before = readFileSync(test.statePath, "utf8");
    const fail = vi.spyOn(test.checkpoint, "persist").mockImplementationOnce(() => { throw new Error("due WAL unavailable"); });
    await wake.tick();
    expect(fail).toHaveBeenCalled(); expect(test.fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); retained(test); noPublication(test);
  });

  it("retains accepted evidence when the observed transition cannot persist", async () => {
    const test = fixture(); test.transport.positive = true; const { wake, onObserved } = worker(test);
    const before = evidence(durable(test)); const persist = test.checkpoint.persist.bind(test.checkpoint);
    const fail = vi.fn();
    vi.spyOn(test.checkpoint, "persist").mockImplementation((options) => {
      if (test.checkpoint.state.parts[0]?.proof === "observed") { fail(); throw new Error("observed WAL unavailable"); }
      persist(options);
    });
    await wake.tick();
    expect(fail).toHaveBeenCalledTimes(1); expect(test.reads).toHaveLength(1);
    expect(evidence(durable(test))).toEqual(before); expect(evidence(test.session.snapshot())).toEqual(before);
    expect(durable(test).observation?.attempts).toBe(1);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); expect(onObserved).not.toHaveBeenCalled();
    retained(test); noPublication(test);
  });

  it("reconstructs an older accepted row without publishing it again", async () => {
    const test = fixture(); const state = durable(test); delete state.pending;
    writeLivePumpState(test.statePath, state); test.session = new LivePumpSession(test.options);
    const { wake } = worker(test);
    expect(durable(test).pending).toMatchObject({ submissionState: "accepted", partIndex: 0,
      stem: test.input.stem, sourceFp: test.sourceFp });
    expect(durable(test).observation).toMatchObject({ attempts: 0, policy });
    expect(test.fetchMock).not.toHaveBeenCalled(); retained(test);
    test.transport.positive = true; await wake.tick();
    expect(durable(test).pending).toBeUndefined();
    expect(durable(test).parts[0]).toMatchObject({ proof: "observed", observation: { attempts: 1 } });
    expect(existsSync(test.input.spoolPath)).toBe(false); noPublication(test);
  });

  it("does not let the completed part signal cancel the original executor observer", async () => {
    const test = fixture({ fresh: true }); const controller = new AbortController();
    const { wake, onObserved } = worker(test);
    expect(await test.session.submitPart(test.input, controller.signal))
      .toMatchObject({ ok: false, disposition: "accepted-pending" });
    controller.abort(); test.transport.positive = true; await wake.tick();
    expect(test.reads).toHaveLength(1); expect(test.reads[0]?.signal?.aborted).toBe(false);
    expect(onObserved).toHaveBeenCalledTimes(1); expect(onObserved).toHaveBeenCalledWith(0);
    expect(durable(test).parts[0]?.proof).toBe("observed");
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.posts).not.toHaveBeenCalled();
  });

  it("still cancels and detaches synchronously when persisting pause fails", async () => {
    const test = fixture(); test.transport.block = true; test.transport.positive = true;
    const { wake, onError, onObserved } = worker(test); const running = wake.tick();
    try {
      await test.entered.promise;
      const before = readFileSync(test.statePath, "utf8"); test.clock.value = 1005;
      const fail = vi.spyOn(test.checkpoint, "persist").mockImplementation(() => { throw new Error("pause WAL unavailable"); });
      expect(wake.stop()).toBeUndefined();
      expect(fail).toHaveBeenCalled(); expect(test.reads[0]?.signal?.aborted).toBe(true);
      expect(test.session.observationActive).toBe(false); expect(test.session.observationManaged).toBe(true);
      expect(vi.getTimerCount()).toBe(0); expect(onError).toHaveBeenCalled();
      test.release.release(); await running;
      expect(readFileSync(test.statePath, "utf8")).toBe(before);
      expect(onObserved).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      retained(test); noPublication(test);
    } finally { wake.stop(); test.release.release(); await running; }
  });
});
