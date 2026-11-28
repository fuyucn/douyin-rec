import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LivePumpReporter, PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpObservationWake } from "./live-pump-observation-wake.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import type { LivePumpSession } from "./live-pump-session.js";
import { LivePumpSource, type StreamAcquirer } from "./live-pump-source.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

const roots: string[] = [];
const workers: LivePumpObservationWake[] = [];
const archive = { bvid: "retirement-archive", aid: 7 };
const stream = { living: true, url: "https://capture.invalid/live" };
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
function part(root: string, name: string) {
  const spoolPath = join(root, name + ".ts");
  writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const stat = lstatSync(spoolPath);
  return {
    input: { index: 0, spoolPath, stem: name, title: name, bytes: 4, durationSec: 1 },
    sourceFp: { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino },
  };
}
function fixture(wall: number) {
  const root = mkdtempSync(join(tmpdir(), "live-observation-retirement-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [
    { name: "SESSDATA", value: "test" }, { name: "bili_jct", value: "test" },
  ] } }));
  const previous = part(root, "previous-native");
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "retirement-room", title: "retirement-title",
    tid: 21, tag: "test", private: true, createdAt: wall, updatedAt: wall, ...archive, seasonState: "pending",
    parts: [{ ...previous.input, filename: basename(previous.input.spoolPath), sourceFp: previous.sourceFp,
      confirmed: false, sealed: true, validated: true, proof: "accepted", nativeKey: previous.input.stem, acceptedAt: wall }],
    pending: { kind: "create", submissionState: "accepted", partIndex: 0, stem: previous.input.stem,
      title: previous.input.title, bytes: 4, durationSec: 1, spoolPath: previous.input.spoolPath,
      sourceFp: previous.sourceFp, acceptedAt: wall, acceptedBvid: archive.bvid, acceptedAid: archive.aid },
  };
  const statePath = livePumpStatePath(root, state.room); writeLivePumpState(statePath, state);
  const entered = gate(); const release = gate(); const seasonPosts = vi.fn();
  const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (url.includes("/season/section/episodes/add")) {
      seasonPosts(init?.method, JSON.parse(String(init?.body)));
      const response = Response.json({ code: 0, data: null });
      vi.spyOn(response, "json").mockImplementation(async () => {
        entered.release(); await release.promise;
        return { code: 0, data: null };
      });
      return response;
    }
    if (url.includes("/x2/creative/web/seasons")) return Response.json({ code: 0, data: {
      seasons: [{ season: { id: 9 }, sections: { sections: [{ id: 19 }] } }], total: 1,
    } });
    if (url.includes("/season/section?id=")) return Response.json({ code: 0, data: { episodes: [] } });
    if (url.includes("/archive/view")) return Response.json({ code: 0, data: {
      archive: { ...archive, title: state.title, tid: 21 }, videos: [{ filename: previous.input.stem, cid: 10 }],
    } });
    throw new Error("unexpected request: " + url);
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: "next-archive" }, reused: false, partProof: "accepted",
    }), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const reporter = { event: vi.fn<LivePumpReporter["event"]>(), progress: vi.fn<LivePumpReporter["progress"]>() };
  const log = vi.fn();
  const options: RunLivePumpOptions = { cookiesPath, room: state.room, spoolDir: root, title: state.title,
    tid: 21, tag: "test", quality: "test", sizeCap: 1024, seasonSectionId: 9, waitForBroadcast: true,
    observationPolicy: { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] }, observationNow: () => 1000,
    fetch: vi.fn(async () => stream), fetchImpl: fetchMock, submitter, reporter, log, sleep: vi.fn(async () => {}) };
  const events = new LivePumpObserver(options); const source = new LivePumpSource(options, events.log);
  const sessions: LivePumpSession[] = []; const localWorkers: LivePumpObservationWake[] = [];
  const startup = new LivePumpStartup(options, events, source, session => {
    sessions.push(session);
    const worker = new LivePumpObservationWake(session, { now: () => 1000 });
    localWorkers.push(worker); workers.push(worker); worker.start();
    return () => worker.stop();
  });
  return { root, statePath, previous, source, startup, sessions, localWorkers, entered, release,
    seasonPosts, submitter, reporter, log };
}

describe("live-pump retired observation executor", () => {
  it("preserves the new broadcast WAL when the old create's real season response body completes late", async () => {
    const wall = Date.now(); const date = vi.spyOn(Date, "now").mockReturnValue(wall);
    const test = fixture(wall); const waiting = gate(); const broadcast = gate<StreamAcquirer | null>();
    vi.spyOn(test.source, "waitForBroadcast").mockImplementation(() => { waiting.release(); return broadcast.promise; });
    const preparing = test.startup.prepare(); let original: LivePumpSession | undefined;
    try {
      await waiting.promise; original = test.sessions[0]!;
      await test.localWorkers[0]!.tick(); await test.entered.promise;
      expect(original.hasUnconfirmed).toBe(false);
      expect(original.snapshot()).toMatchObject({ seasonState: "pending", parts: [{ proof: "observed" }] });
      expect(test.seasonPosts).toHaveBeenCalledTimes(1);
      expect(test.seasonPosts).toHaveBeenCalledWith("POST", {
        sectionId: 19, episodes: [{ aid: archive.aid, cid: 10, title: "retirement-title", charging_pay: 0 }], csrf: "test",
      });
      expect(test.reporter.event.mock.calls.filter(([event]) => event.kind === "season_done")).toHaveLength(0);
      date.mockReturnValue(wall + 31 * 60_000);
      broadcast.release(stream);
      expect(await preparing).toBeUndefined();
      expect(original.observationActive).toBe(false);
      const opened = await test.startup.open();
      if (!("session" in opened)) throw new Error("expected next broadcast session");
      expect(opened.session).not.toBe(original);
      expect(opened.session.sessionInfo.createdAt).toBe(wall + 31 * 60_000);
      const next = part(test.root, "next-native");
      expect(opened.session.noteUnconfirmedPart({ ...next.input, sealed: true, validated: true })).toEqual({ ok: true });
      expect(await opened.session.submitPart(next.input)).toMatchObject({ ok: false, disposition: "accepted-pending" });
      expect(readLivePumpState(test.statePath)).toMatchObject({ createdAt: wall + 31 * 60_000, bvid: "next-archive",
        seasonState: "pending", pending: { kind: "create", submissionState: "accepted", stem: next.input.stem,
          spoolPath: next.input.spoolPath, sourceFp: next.sourceFp, acceptedBvid: "next-archive" },
        parts: [{ proof: "accepted", confirmed: false, nativeKey: next.input.stem }], observation: { attempts: 0 } });
      const durableBefore = readFileSync(test.statePath, "utf8");
      const ownerBefore = opened.session.snapshot();
      const archivedName = readdirSync(test.root).find(name => name.startsWith(basename(test.statePath) + ".archived-"));
      expect(archivedName).toBeDefined();
      const archivedPath = join(test.root, archivedName!); const archivedBefore = readFileSync(archivedPath, "utf8");
      expect(readLivePumpState(archivedPath)?.parts[0]?.proof).toBe("observed");
      test.release.release(); await original.drainSeason();
      expect(original.snapshot().seasonState).toBe("done");
      expect(test.reporter.event.mock.calls.filter(([event]) => event.kind === "season_done")).toHaveLength(1);
      expect(test.log.mock.calls.flat().join("\n")).toContain("checkpoint retired");
      expect(readFileSync(test.statePath, "utf8")).toBe(durableBefore);
      expect(readLivePumpState(test.statePath)).toEqual(JSON.parse(durableBefore));
      expect(opened.session.snapshot()).toEqual(ownerBefore);
      expect(readFileSync(archivedPath, "utf8")).toBe(archivedBefore);
      const checkpoint = (original as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
      expect(checkpoint.isDurableStateCurrent(original.snapshot())).toBe(false);
      expect(() => checkpoint.persist()).toThrow(/retired/);
      expect(() => checkpoint.persist({ seasonOnly: true })).toThrow(/retired/);
      expect(readFileSync(test.statePath, "utf8")).toBe(durableBefore);
      for (const path of [next.input.spoolPath, next.input.spoolPath + ".alias"]) {
        expect(readFileSync(path, "utf8")).toBe("data"); expect(lstatSync(path).ino).toBe(next.sourceFp.ino);
      }
      expect(readFileSync(test.previous.input.spoolPath + ".alias", "utf8")).toBe("data");
      expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
      expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
      expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({
        ref: { targetId: "bilibili-upos", id: archive.bvid }, name: test.previous.input.stem,
      });
      expect(test.submitter.observeStreamedPart.mock.calls.every(([input]) => input.name === test.previous.input.stem)).toBe(true);
      expect(test.seasonPosts).toHaveBeenCalledTimes(1);
    } finally {
      test.release.release(); broadcast.release(null); await preparing; await original?.drainSeason();
    }
  });
});
