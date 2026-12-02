import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LivePumpReporter, PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpSeason } from "./live-pump-season.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

type Mode = "submit" | "append" | "create";
const archive = { bvid: "boundary-archive", aid: 7 };
const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function sourceFile(root: string, name: string) {
  const spoolPath = join(root, name);
  writeFileSync(spoolPath, "data");
  linkSync(spoolPath, spoolPath + ".alias");
  return { spoolPath, sourceFp: fingerprint(spoolPath) };
}
function fixture(mode: Mode) {
  const root = mkdtempSync(join(tmpdir(), "live-observation-boundary-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const source = sourceFile(root, "part.ts");
  const input = { index: 0, spoolPath: source.spoolPath, stem: "boundary-native", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "boundary-room", title: "boundary-title", tid: 21, tag: "test",
    private: true, createdAt: Date.now(), updatedAt: Date.now(), ...(mode === "append" ? archive : {}),
    parts: [{ ...input, filename: basename(input.spoolPath), sourceFp: source.sourceFp, confirmed: false,
      sealed: true, validated: true, ...(mode === "append" ? { proof: "accepted" as const, nativeKey: input.stem, acceptedAt: 1000 } : {}) }],
    ...(mode === "submit" ? {} : { pending: {
      kind: mode === "append" ? "append" as const : "create" as const, partIndex: 0, stem: input.stem,
      title: input.title, bytes: 4, durationSec: 1, spoolPath: input.spoolPath, sourceFp: source.sourceFp,
      ...(mode === "append" ? { submissionState: "accepted" as const, acceptedBvid: archive.bvid, acceptedAid: archive.aid, acceptedAt: 1000 } : {}),
    } }),
  };
  const statePath = livePumpStatePath(root, state.room);
  writeLivePumpState(statePath, state);
  const payload = (path: string) => ({ code: 0, data: path === "/x/web/archives"
    ? { archives: [{ ...archive, title: state.title }] }
    : { archive: { ...archive, title: state.title, tid: 21 }, videos: [{ filename: input.stem, cid: 10 }] } });
  const reads: Array<{ path: string; signal: AbortSignal | null; attempts: number | undefined }> = [];
  const posts = vi.fn();
  const reply = async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.href : request.url);
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") { posts(method, url.pathname); throw new Error("unexpected publication"); }
    reads.push({ path: url.pathname, signal: init?.signal ?? (request instanceof Request ? request.signal : null),
      attempts: readLivePumpState(statePath)?.observation?.attempts });
    return Response.json(payload(url.pathname));
  };
  const fetchMock = vi.fn(reply);
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: archive.bvid }, reused: false, partProof: "accepted",
    }),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const reporter = { event: vi.fn<LivePumpReporter["event"]>(), progress: vi.fn<LivePumpReporter["progress"]>() };
  const options: LivePumpSessionOpts = {
    cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test", submitter, reporter,
    fetchImpl: fetchMock as typeof fetch, observationPolicy: policy, observationNow: () => 1000,
    sleep: vi.fn(async () => {}), log: vi.fn(), ...(mode === "submit" ? { seasonSectionId: 123 } : {}),
  };
  const session = new LivePumpSession(options);
  const checkpoint = (session as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
  return { root, source, input, statePath, payload, reply, reads, posts, fetchMock, submitter, reporter, options,
    session, checkpoint, caller: new AbortController() };
}
type Fixture = ReturnType<typeof fixture>;
function durable(test: Fixture) { return readLivePumpState(test.statePath)!; }
function evidence(state: LivePumpState) { return { pending: state.pending, parts: state.parts, bvid: state.bvid, aid: state.aid }; }
function retained(source: ReturnType<typeof sourceFile>) {
  for (const path of [source.spoolPath, source.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data");
    expect(fingerprint(path)).toEqual(source.sourceFp);
  }
}
function accepted(test: Fixture, state: LivePumpState) {
  expect(state.pending).toMatchObject({ submissionState: "accepted", partIndex: 0, stem: test.input.stem,
    spoolPath: test.input.spoolPath, sourceFp: test.source.sourceFp, acceptedBvid: archive.bvid });
  expect(state.parts[0]).toMatchObject({ confirmed: false, proof: "accepted", nativeKey: test.input.stem, sourceFp: test.source.sourceFp });
  expect(state.parts[0]?.observedAt).toBeUndefined();
  expect(state.observation).toMatchObject({ attempts: 1, stem: test.input.stem, partIndex: 0 });
}

describe("live-pump observation synchronous reporter boundaries", () => {
  it("retains accepted create when season_pending reporter triggers case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["caller", "drain"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture("submit");
    const queue = vi.spyOn(LivePumpSeason.prototype, "queue").mockImplementation(() => {});
    let before: { memory: LivePumpState; disk: LivePumpState } | undefined;
    let draining: Promise<void> | undefined;
    test.reporter.event.mockImplementation((event) => {
      if (event.kind !== "season_pending") return;
      before = { memory: test.session.snapshot(), disk: durable(test) };
      if (kind === "caller") test.caller.abort();
      else draining = test.session.drainSeason();
    });
    expect(await test.session.submitPart(test.input, test.caller.signal)).toMatchObject({ ok: false });
    await draining;
    expect(before).toBeDefined();
    accepted(test, before!.memory);
    accepted(test, before!.disk);
    expect(evidence(test.session.snapshot())).toEqual(evidence(before!.memory));
    expect(evidence(durable(test))).toEqual(evidence(before!.disk));
    accepted(test, durable(test));
    expect(durable(test).seasonState).toBeUndefined();
    expect(test.reporter.event.mock.calls.filter(([event]) => event.kind === "season_pending")).toHaveLength(1);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.verify).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(test.posts).not.toHaveBeenCalled();
    expect(test.reads).toHaveLength(1);
    expect(test.reads[0]?.attempts).toBe(1);
    expect(test.caller.signal.aborted).toBe(kind === "caller");
    retained(test.source);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("preserves synchronous reporter P2 capture/deferred through confirmation, writeFailure=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (writeFailure) => {
    const test = fixture("submit");
    const queue = vi.spyOn(LivePumpSeason.prototype, "queue").mockImplementation(() => {});
    const nextSource = sourceFile(test.root, "next.ts");
    const nextInput = { index: 1, spoolPath: nextSource.spoolPath, title: "P2", stem: "boundary-next", bytes: 4,
      durationSec: 1, sealed: true, validated: true };
    const failConfirmation = vi.fn<LivePumpCheckpoint["persist"]>(() => { throw new Error("injected confirmation write failure"); });
    let noted: ReturnType<LivePumpSession["noteUnconfirmedPart"]> | undefined;
    let callbackState: LivePumpState | undefined;
    let callbackBytes: string | undefined;
    test.reporter.event.mockImplementation((event) => {
      if (event.kind !== "season_pending") return;
      noted = test.session.noteUnconfirmedPart(nextInput);
      test.session.markDeliveryDeferred();
      callbackState = test.session.snapshot();
      callbackBytes = readFileSync(test.statePath, "utf8");
      if (writeFailure) vi.spyOn(test.checkpoint, "persist").mockImplementationOnce(failConfirmation);
    });
    const result = await test.session.submitPart(test.input, test.caller.signal);
    expect(noted).toEqual({ ok: true });
    expect(callbackState).toBeDefined();
    accepted(test, callbackState!);
    expect(callbackState!.parts).toHaveLength(2);
    for (const state of [test.session.snapshot(), durable(test)]) {
      expect(state.deliveryDeferred).toBe(true);
      expect(state.parts).toHaveLength(2);
      expect(state.parts[1]).toEqual(callbackState!.parts[1]);
      expect(state.parts[1]).toMatchObject({ index: 1, stem: nextInput.stem, spoolPath: nextSource.spoolPath, confirmed: false });
    }
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.verify).not.toHaveBeenCalled();
    expect(test.posts).not.toHaveBeenCalled();
    expect(test.reads).toHaveLength(1);
    retained(nextSource);
    if (writeFailure) {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("cannot persist confirmation") });
      expect(failConfirmation).toHaveBeenCalledTimes(1);
      expect(test.session.snapshot()).toEqual(callbackState);
      expect(readFileSync(test.statePath, "utf8")).toBe(callbackBytes);
      accepted(test, durable(test));
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      retained(test.source);
    } else {
      expect(result).toMatchObject({ ok: true, ...archive });
      expect(failConfirmation).not.toHaveBeenCalled();
      for (const state of [test.session.snapshot(), durable(test)]) {
        expect(state.pending).toBeUndefined();
        expect(state.observation).toBeUndefined();
        expect(state.parts[0]).toMatchObject({ confirmed: true, proof: "observed", observation: { attempts: 1 } });
      }
      expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
      expect(queue).toHaveBeenCalledTimes(1);
      expect(existsSync(test.source.spoolPath)).toBe(false);
      expect(readFileSync(test.source.spoolPath + ".alias", "utf8")).toBe("data");
      expect(fingerprint(test.source.spoolPath + ".alias")).toEqual(test.source.sourceFp);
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
});

describe("live-pump observation effective transport timeout", () => {
  it("discards expired $mode body with fallbackPositive=$fallbackPositive (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { mode: "append", fallbackPositive: false, attempts: 2 },
    { mode: "append", fallbackPositive: true, attempts: 2 },
    { mode: "create", fallbackPositive: false, attempts: 2 },
    { mode: "create", fallbackPositive: true, attempts: 3 },
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ mode, fallbackPositive, attempts }) => {
    const test = fixture(mode);
    const timeouts: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      timeouts.push(controller);
      return controller.signal;
    });
    const entered = gate();
    const release = gate();
    test.fetchMock.mockImplementation(async (request, init) => {
      const response = await test.reply(request, init);
      if (test.reads.length === 1) {
        const positive = test.payload(test.reads[0]!.path);
        vi.spyOn(response, "json").mockImplementation(async () => {
          entered.release();
          await release.promise;
          return positive;
        });
        return response;
      }
      if (!fallbackPositive) return mode === "append"
        ? Response.json({ code: -503 }, { status: 503 })
        : Response.json({ code: 0, data: { archives: [] } });
      return response;
    });
    const before = evidence(durable(test));
    const running = test.session.recover(test.caller.signal);
    try {
      await entered.promise;
      expect(test.reads).toHaveLength(1);
      expect(test.reads[0]?.attempts).toBe(1);
      expect(timeouts).toHaveLength(1);
      expect(test.reads[0]?.signal?.aborted).toBe(false);
      timeouts[0]!.abort(new DOMException("request expired", "TimeoutError"));
      expect(test.reads[0]?.signal?.aborted).toBe(true);
      expect(test.caller.signal.aborted).toBe(false);
      release.release();
      const result = await running;
      expect(result).toMatchObject({ ok: fallbackPositive });
      expect(test.reads).toHaveLength(attempts);
      expect(test.reads.map(read => read.attempts)).toEqual(Array.from({ length: attempts }, (_, index) => index + 1));
      expect(test.reads.map(read => read.path)).toEqual(mode === "append"
        ? ["/x/vupre/web/archive/view", "/x/client/archive/view"]
        : ["/x/web/archives", "/x/web/archives", ...(fallbackPositive ? ["/x/vupre/web/archive/view"] : [])]);
      expect(timeouts).toHaveLength(attempts);
      expect(test.reads.slice(1).every(read => read.signal?.aborted === false)).toBe(true);
      expect(test.caller.signal.aborted).toBe(false);
      expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
      expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
      expect(test.submitter.verify).not.toHaveBeenCalled();
      expect(test.posts).not.toHaveBeenCalled();
      expect(test.options.sleep).not.toHaveBeenCalled();
      if (fallbackPositive) {
        for (const state of [test.session.snapshot(), durable(test)]) {
          expect(state.pending).toBeUndefined();
          expect(state.observation).toBeUndefined();
          expect(state.parts[0]).toMatchObject({ confirmed: true, proof: "observed", nativeKey: test.input.stem,
            observation: { attempts, exhausted: false } });
        }
        expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
        expect(existsSync(test.source.spoolPath)).toBe(false);
        expect(readFileSync(test.source.spoolPath + ".alias", "utf8")).toBe("data");
        expect(fingerprint(test.source.spoolPath + ".alias")).toEqual(test.source.sourceFp);
      } else {
        expect(evidence(test.session.snapshot())).toEqual(before);
        expect(evidence(durable(test))).toEqual(before);
        expect(durable(test).observation).toMatchObject({ attempts, exhausted: false });
        expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
        retained(test.source);
      }
    } finally { release.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});
