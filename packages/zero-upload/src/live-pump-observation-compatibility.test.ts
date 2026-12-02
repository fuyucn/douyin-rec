import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LivePumpReporter, PartSubmitter } from "@drec/core";
import { LivePumpObservationWake } from "./live-pump-observation-wake.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSeason } from "./live-pump-season.js";
import { LivePumpSession } from "./live-pump-session.js";
import { LivePumpSource } from "./live-pump-source.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

const roots: string[] = [];
const workers: LivePumpObservationWake[] = [];
const archive = { bvid: "compatibility-archive", aid: 7 };
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const worker of workers.splice(0)) worker.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(mode: "managed" | "manual" | "standalone") {
  const root = mkdtempSync(join(tmpdir(), "live-observation-compatibility-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const stat = lstatSync(spoolPath);
  const sourceFp = { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
  const input = { index: 0, spoolPath, stem: "compatibility-native", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "compatibility-room", title: "compatibility-title",
    tid: 21, tag: "test", private: true, createdAt: Date.now(), updatedAt: Date.now(),
    ...(mode === "standalone" ? {} : archive), ...(mode === "manual" ? { queueManaged: true } : {}),
    parts: [{ ...input, filename: basename(spoolPath), sourceFp, confirmed: false, sealed: true, validated: true,
      ...(mode === "standalone" ? {} : { proof: "accepted" as const, nativeKey: input.stem, acceptedAt: 1000 }) }],
    ...(mode === "standalone" ? {} : { pending: { kind: "append" as const, submissionState: "accepted" as const,
      partIndex: 0, stem: input.stem, title: input.title, bytes: 4, durationSec: 1, spoolPath, sourceFp,
      acceptedAt: 1000, acceptedBvid: archive.bvid, acceptedAid: archive.aid } }),
  };
  const statePath = livePumpStatePath(root, state.room); writeLivePumpState(statePath, state);
  const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") throw new Error("unexpected publication");
    return Response.json({ code: 0, data: { archive: { ...archive, title: state.title, tid: 21 },
      videos: [{ filename: input.stem, cid: 10 }] } });
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: archive.bvid }, reused: false, partProof: "accepted",
    }), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const reporter = { event: vi.fn<LivePumpReporter["event"]>(), progress: vi.fn<LivePumpReporter["progress"]>() };
  const options: RunLivePumpOptions = { cookiesPath, room: state.room, spoolDir: root, title: state.title,
    tid: 21, tag: "test", sizeCap: 1024, quality: "test", spoolMode: "full", waitForBroadcast: true,
    observationPolicy: { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] }, observationNow: () => 1000,
    fetch: vi.fn(async () => ({ living: false })), fetchImpl: fetchMock, submitter, reporter,
    log: vi.fn(), sleep: vi.fn(async () => {}), onHandoff: vi.fn(() => ({ status: "owned" as const })) };
  return { root, input, sourceFp, state, statePath, options, fetchMock, submitter, reporter };
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data");
    const stat = lstatSync(path);
    expect({ size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino }).toEqual(test.sourceFp);
  }
}

describe("live-pump observation compatibility boundaries", () => {
  it("keeps case idle-stop delivery classification distinct (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["managed", "manual"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async mode => {
    const test = fixture(mode); const before = readFileSync(test.statePath, "utf8");
    const events = new LivePumpObserver(test.options); const source = new LivePumpSource(test.options, events.log);
    const wait = vi.spyOn(source, "waitForBroadcast").mockResolvedValue(null);
    const attached = vi.fn((session: LivePumpSession) => {
      const worker = new LivePumpObservationWake(session, { now: () => 1000 });
      workers.push(worker); worker.start();
      return () => worker.stop();
    });
    const startup = new LivePumpStartup(test.options, events, source, attached);
    const result = await startup.prepare();
    if (!result) throw new Error("expected unresolved delivery to stop before capture");
    expect(result.ok).toBe(false); expect(result.outcome).not.toBe("idle");
    expect(result.error).toContain("manual review"); expect(wait).toHaveBeenCalledTimes(1);
    const opened = await startup.open();
    if (!("session" in opened)) throw new Error("expected retained original session");
    expect(opened.session.observationManaged).toBe(mode === "managed");
    if (mode === "managed") {
      expect(result.uploadPending).toBe(true); expect(result.observationPaused).toBe(true);
      expect(attached).toHaveBeenCalledTimes(1);
      expect(readLivePumpState(test.statePath)?.observation).toMatchObject({ attempts: 0, partIndex: 0 });
    } else {
      expect(result.uploadPending).toBeUndefined(); expect(result.observationPaused).toBeUndefined();
      expect(attached).not.toHaveBeenCalled(); expect(opened.spoolOnlyRun).toBe(true);
      expect(readFileSync(test.statePath, "utf8")).toBe(before);
    }
    expect(readLivePumpState(test.statePath)?.pending).toEqual(test.state.pending);
    expect(readLivePumpState(test.statePath)?.parts).toEqual(test.state.parts);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.options.onHandoff).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("leaves standalone season unstarted when its confirmation reporter triggers case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["caller", "drain"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture("standalone");
    const session = new LivePumpSession({ ...test.options, seasonSectionId: 9 });
    const caller = new AbortController(); let draining: Promise<void> | undefined;
    let before: LivePumpState | undefined;
    const queue = vi.spyOn(LivePumpSeason.prototype, "queue").mockImplementation(() => {});
    test.reporter.event.mockImplementation(event => {
      if (event.kind !== "season_pending") return;
      before = session.snapshot();
      if (kind === "caller") caller.abort();
      else draining = session.drainSeason();
    });
    expect(session.observationActive).toBe(false);
    expect(await session.submitPart(test.input, caller.signal)).toMatchObject({ ok: false });
    await draining;
    expect(before).toBeDefined(); expect(before?.seasonState).toBeUndefined();
    const durable = readLivePumpState(test.statePath)!;
    expect(durable.seasonState).toBeUndefined(); expect(session.snapshot().seasonState).toBeUndefined();
    expect(durable.pending).toEqual(before!.pending); expect(durable.parts).toEqual(before!.parts);
    expect(session.snapshot().pending).toEqual(before!.pending); expect(session.parts).toEqual(before!.parts);
    expect(durable.pending).toMatchObject({ kind: "create", submissionState: "accepted", stem: test.input.stem,
      spoolPath: test.input.spoolPath, sourceFp: test.sourceFp, acceptedBvid: archive.bvid });
    expect(durable.parts[0]).toMatchObject({ proof: "accepted", confirmed: false, nativeKey: test.input.stem,
      sourceFp: test.sourceFp });
    expect(durable.parts[0]?.observedAt).toBeUndefined(); expect(durable.observation?.attempts).toBe(1);
    expect(test.reporter.event.mock.calls.filter(([event]) => event.kind === "season_pending")).toHaveLength(1);
    expect(test.reporter.event.mock.calls.filter(([event]) => event.kind === "season_done")).toHaveLength(0);
    expect(test.fetchMock).toHaveBeenCalledTimes(1); expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); expect(queue).not.toHaveBeenCalled();
    expect(caller.signal.aborted).toBe(kind === "caller"); expect(session.observationActive).toBe(false); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("observes a new part inline after the previous part's persisted-only policy has settled", async () => {
    const test = fixture("managed");
    const previous = new LivePumpSession(test.options);
    expect(previous.prepareObservation()).toMatchObject({ attempts: 0, policy: test.options.observationPolicy });
    previous.pauseObservation();
    const session = new LivePumpSession({ ...test.options, observationPolicy: undefined });
    const worker = new LivePumpObservationWake(session, { now: () => 1000 });
    workers.push(worker); worker.start(); await worker.tick();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(session.observationActive).toBe(true); expect(session.observationManaged).toBe(true);
    expect(readLivePumpState(test.statePath)).toMatchObject({ parts: [{ proof: "observed", confirmed: true,
      observation: { attempts: 1, policy: test.options.observationPolicy } }] });
    expect(readLivePumpState(test.statePath)?.pending).toBeUndefined();
    expect(readLivePumpState(test.statePath)?.observation).toBeUndefined();
    const spoolPath = join(test.root, "next.ts"); writeFileSync(spoolPath, "next"); linkSync(spoolPath, spoolPath + ".alias");
    const stat = lstatSync(spoolPath);
    const sourceFp = { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
    const next = { index: 1, spoolPath, stem: "compatibility-next", title: "P2", bytes: 4, durationSec: 1 };
    expect(session.noteUnconfirmedPart({ ...next, sealed: true, validated: true })).toEqual({ ok: true });
    test.submitter.appendStreamedPart.mockResolvedValue({ confirmed: [], accepted: [1] });
    let atRead: { state: LivePumpState | null; source: string; alias: string } | undefined;
    test.fetchMock.mockImplementationOnce(async (request, init) => {
      const method = init?.method ?? (request instanceof Request ? request.method : "GET");
      if (method !== "GET") throw new Error("unexpected publication");
      atRead = { state: readLivePumpState(test.statePath), source: readFileSync(spoolPath, "utf8"),
        alias: readFileSync(spoolPath + ".alias", "utf8") };
      return Response.json({ code: 0, data: { archive: { ...archive, title: test.state.title, tid: 21 },
        videos: [{ filename: test.input.stem, cid: 10 }, { filename: next.stem, cid: 11 }] } });
    });
    const result = await session.submitPart(next);
    expect(result).toMatchObject({ ok: true, ...archive }); expect(result.disposition).toBeUndefined();
    expect(test.fetchMock).toHaveBeenCalledTimes(2);
    expect(atRead).toMatchObject({ source: "next", alias: "next", state: {
      pending: { partIndex: 1, submissionState: "accepted", stem: next.stem, spoolPath, sourceFp },
      parts: [{ proof: "observed" }, { proof: "accepted", confirmed: false, sourceFp }],
    } });
    expect(atRead?.state?.observation).toBeUndefined();
    const durable = readLivePumpState(test.statePath)!;
    expect(durable.pending).toBeUndefined(); expect(durable.observation).toBeUndefined();
    expect(durable.parts[1]).toMatchObject({ index: 1, proof: "observed", confirmed: true, nativeKey: next.stem, sourceFp });
    expect(durable.parts[1]?.observedAt).toEqual(expect.any(Number));
    expect(durable.parts[1]?.observation).toBeUndefined();
    expect(existsSync(spoolPath)).toBe(false);
    expect(readFileSync(spoolPath + ".alias", "utf8")).toBe("next"); expect(lstatSync(spoolPath + ".alias").ino).toBe(sourceFp.ino);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ ref: { targetId: "bilibili-upos", id: archive.bvid }, name: next.stem });
    expect(session.observationManaged).toBe(true);
  });
});
