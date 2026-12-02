import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import * as recovery from "./live-pump-recovery.js";
import type { RecoveryOptions, RecoveryOutcome, RecoveryResult } from "./live-pump-recovery.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

type Phase = "fetch" | "body" | "cooperative";
type Setup = { legacy?: boolean; mode?: "pending" | "submit" | "create"; phase?: Phase };
const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const archive = { bvid: "abort-archive", aid: 7 };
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
function fixture({ legacy = false, mode = "pending", phase = "fetch" }: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), "live-observation-abort-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts");
  writeFileSync(spoolPath, "data");
  linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprint(spoolPath);
  const input = { index: 0, spoolPath, stem: "abort-native", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "abort-room", title: "abort-title", tid: 21, tag: "test",
    private: true, createdAt: Date.now(), updatedAt: Date.now(), ...(mode === "create" ? {} : archive),
    parts: mode === "submit" ? [] : [{ ...input, filename: basename(spoolPath), sourceFp, confirmed: false,
      sealed: true, validated: true, ...(mode === "create" ? {} : { proof: "accepted" as const, nativeKey: input.stem, acceptedAt: 1000 }) }],
    ...(mode === "submit" ? {} : { pending: {
      kind: mode === "create" ? "create" as const : "append" as const, partIndex: 0, stem: input.stem,
      title: input.title, bytes: input.bytes, durationSec: 1, spoolPath, sourceFp,
      ...(mode === "create" ? {} : { submissionState: "accepted" as const, acceptedBvid: archive.bvid, acceptedAid: archive.aid, acceptedAt: 1000 }),
    } }),
  };
  const statePath = livePumpStatePath(root, state.room);
  writeLivePumpState(statePath, state);
  const clock = { value: 1000 };
  const release = gate();
  const fetchEntered = [gate(), gate()];
  const bodyEntered = [gate(), gate()];
  const transport = { blocking: true, blockAll: false, rejectLate: false };
  const reads: Array<{ signal: AbortSignal | null; path: string; attempts: number | undefined }> = [];
  const posts = vi.fn();
  const fetchMock = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.href : request.url);
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") { posts(method, url.pathname); throw new Error("unexpected publication"); }
    const signal = init?.signal ?? (request instanceof Request ? request.signal : null);
    const index = reads.length;
    reads.push({ signal, path: url.pathname, attempts: readLivePumpState(statePath)?.observation?.attempts });
    const blocking = transport.blocking && (index === 0 || transport.blockAll);
    if (blocking && phase === "cooperative") {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new DOMException("cancelled", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        void release.promise.then(() => { signal?.removeEventListener("abort", abort); resolve(); });
        if (signal?.aborted) abort();
        fetchEntered[index]?.release();
      });
    } else {
      fetchEntered[index]?.release();
      if (blocking && phase === "fetch") await release.promise;
    }
    if (blocking && transport.rejectLate) throw new Error("late transport failure");
    const payload = { code: 0, data: url.pathname === "/x/web/archives"
      ? { archives: [{ ...archive, title: state.title }] }
      : { archive: { ...archive, title: state.title, tid: 21 }, videos: [{ filename: input.stem, cid: 10 }] } };
    const response = Response.json(payload);
    if (blocking && phase === "body") vi.spyOn(response, "json").mockImplementation(async () => {
      bodyEntered[index]?.release();
      await release.promise;
      return payload;
    });
    return response;
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>().mockResolvedValue({ confirmed: [], accepted: [0] }),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = {
    cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test", submitter,
    fetchImpl: fetchMock as typeof fetch, ...(legacy ? {} : { observationPolicy: policy }), observationNow: () => clock.value,
    sleep: vi.fn(async () => {}), log: () => {},
  };
  const session = new LivePumpSession(options);
  const checkpoint = (session as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
  return { legacy, mode, phase, input, sourceFp, statePath, clock, reads, posts, fetchMock, transport, submitter, options,
    session, checkpoint, release: release.release, entered: (index = 0) => (phase === "body" ? bodyEntered : fetchEntered)[index]!.promise };
}
type Fixture = ReturnType<typeof fixture>;
function durable(test: Fixture) { return readLivePumpState(test.statePath)!; }
function evidence(state: LivePumpState) { return { pending: state.pending, parts: state.parts, bvid: state.bvid, aid: state.aid }; }
function actualSignal(test: Fixture, index = 0) {
  const signal = test.reads[index]?.signal;
  expect(signal).toBeInstanceOf(AbortSignal);
  return signal!;
}
function direct(test: Fixture, signal?: AbortSignal) {
  const state = test.checkpoint.snapshot();
  const options: RecoveryOptions = { pending: state.pending!, archive: state, cookiesPath: test.options.cookiesPath,
    fetchImpl: test.options.fetchImpl, ...(signal ? { signal } : {}) };
  return test.checkpoint.observation.resolve(options);
}
function start(test: Fixture, signal?: AbortSignal) {
  return test.mode === "submit" ? test.session.submitPart(test.input, signal) : test.session.recover(signal);
}
function sourcesRetained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data");
    expect(fingerprint(path)).toEqual(test.sourceFp);
  }
}
async function held(test: Fixture, running: Promise<RecoveryOutcome | RecoveryResult>, before: ReturnType<typeof evidence>) {
  const result = await running;
  if ("kind" in result) expect(result).toMatchObject({ kind: "blocked", result: { ok: false } });
  else expect(result).toMatchObject({ ok: false });
  expect(evidence(durable(test))).toEqual(before);
  expect(evidence(test.session.snapshot())).toEqual(before);
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).toHaveBeenCalledTimes(test.mode === "submit" ? 1 : 0);
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
  expect(test.posts).not.toHaveBeenCalled();
  expect(test.options.sleep).not.toHaveBeenCalled();
  sourcesRetained(test);
}
async function cancel(test: Fixture, controller: AbortController, kind: "caller" | "pause") {
  test.clock.value = 1005;
  if (kind === "caller") controller.abort();
  else await test.session.drainSeason();
}

describe("live-pump observation cancellation", () => {
  it("holds pre-aborted $entry / legacy=$legacy without GETs or attempts (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { legacy: false, entry: "direct" }, { legacy: false, entry: "session" },
    { legacy: true, entry: "direct" }, { legacy: true, entry: "session" },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ legacy, entry }) => {
    const test = fixture({ legacy });
    const before = evidence(durable(test));
    const controller = new AbortController();
    controller.abort();
    await held(test, entry === "direct" ? direct(test, controller.signal) : start(test, controller.signal), before);
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(durable(test).observation?.attempts ?? 0).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("cancels the actual $mode GET via $kind at $phase and rejects late success (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { mode: "pending", kind: "caller", phase: "cooperative" }, { mode: "pending", kind: "pause", phase: "cooperative" },
    { mode: "pending", kind: "caller", phase: "fetch" }, { mode: "pending", kind: "pause", phase: "fetch" },
    { mode: "pending", kind: "caller", phase: "body" }, { mode: "pending", kind: "pause", phase: "body" },
    { mode: "submit", kind: "caller", phase: "fetch" }, { mode: "submit", kind: "pause", phase: "body" },
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ mode, kind, phase }) => {
    const test = fixture({ mode, phase });
    const controller = new AbortController();
    const running = start(test, controller.signal);
    try {
      await test.entered();
      const before = evidence(durable(test));
      expect(test.reads[0]?.attempts).toBe(1);
      expect(actualSignal(test).aborted).toBe(false);
      await cancel(test, controller, kind);
      expect(actualSignal(test).aborted).toBe(true);
      test.release();
      await held(test, running, before);
      expect(test.reads).toHaveLength(1);
      expect(durable(test).observation).toMatchObject({ attempts: 1, nextAt: 1010, exhausted: false });
    } finally { test.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps legacy reads cancellable via $kind at $phase without inventing a budget (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([{ kind: "caller", phase: "fetch" }, { kind: "pause", phase: "body" }] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ kind, phase }) => {
      const test = fixture({ legacy: true, phase });
      const controller = new AbortController();
      const before = evidence(durable(test));
      const running = start(test, controller.signal);
      try {
        await test.entered();
        await cancel(test, controller, kind);
        expect(actualSignal(test).aborted).toBe(true);
        test.release();
        await held(test, running, before);
        expect(test.reads).toHaveLength(1);
        expect(durable(test).observation).toBeUndefined();
      } finally { test.release(); await running; }
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not issue a fallback GET after case and a late network error (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["caller", "pause"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture();
    test.transport.rejectLate = true;
    const controller = new AbortController();
    const before = evidence(durable(test));
    const running = start(test, controller.signal);
    try {
      await test.entered();
      await cancel(test, controller, kind);
      test.release();
      await held(test, running, before);
      expect(actualSignal(test).aborted).toBe(true);
      expect(test.reads).toHaveLength(1);
      expect(durable(test).observation?.attempts).toBe(1);
    } finally { test.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("still cancels the GET and drains when persisting pause accounting fails", async () => {
    const test = fixture({ phase: "body" });
    const before = evidence(durable(test));
    const running = test.session.recover();
    try {
      await test.entered();
      const persist = vi.spyOn(test.checkpoint, "persist").mockImplementationOnce(() => { throw new Error("pause WAL unavailable"); });
      await expect(test.session.drainSeason()).resolves.toBeUndefined();
      expect(persist).toHaveBeenCalledTimes(1);
      expect(actualSignal(test).aborted).toBe(true);
      test.release();
      await held(test, running, before);
      expect(test.reads).toHaveLength(1);
      expect(durable(test).observation?.attempts).toBe(1);
    } finally { test.release(); await running; }
  });

  it("retains paused due work and active consumption, then resumes persisted policy without charging downtime", async () => {
    const test = fixture();
    const before = evidence(durable(test));
    const running = direct(test);
    try {
      await test.entered();
      test.clock.value = 1007;
      test.checkpoint.observation.pause();
      expect(actualSignal(test).aborted).toBe(true);
      test.release();
      await held(test, running, before);
    } finally { test.release(); await running; }
    expect(durable(test).observation).toMatchObject({ attempts: 1, consumedActiveMs: 7, nextAt: 1010, policy });
    test.clock.value = 1009;
    await held(test, direct(test), before);
    expect(test.reads).toHaveLength(1);
    test.clock.value = 1000000;
    delete test.options.observationPolicy;
    test.transport.blocking = false;
    const restarted = new LivePumpSession(test.options);
    expect(await restarted.recover()).toMatchObject({ ok: true });
    expect(durable(test).observation).toBeUndefined();
    expect(durable(test).parts[0]?.observation).toMatchObject({ attempts: 2, consumedActiveMs: 7, policy });
    expect(test.reads).toHaveLength(2);
    expect(test.posts).not.toHaveBeenCalled();
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  });

  it("keeps budgeted single-flight after case and permits a fresh valid round (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["caller", "pause"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture();
    const controller = new AbortController();
    const before = evidence(durable(test));
    const running = direct(test, controller.signal);
    try {
      await test.entered();
      await cancel(test, controller, kind);
      await held(test, direct(test), before);
      expect(test.reads).toHaveLength(1);
      test.release();
      await held(test, running, before);
    } finally { test.release(); await running; }
    test.clock.value = 1010;
    test.transport.blocking = false;
    expect(await test.session.recover(new AbortController().signal)).toMatchObject({ ok: true });
    expect(test.reads).toHaveLength(2);
    expect(actualSignal(test, 0).aborted).toBe(true);
    expect(actualSignal(test, 1).aborted).toBe(false);
    expect(actualSignal(test, 1)).not.toBe(actualSignal(test, 0));
    expect(durable(test).parts[0]?.observation?.attempts).toBe(2);
    expect(test.posts).not.toHaveBeenCalled();
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("composes an existing case signal with the owned round signal (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["request", "init"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture();
    const supplied = new AbortController();
    vi.spyOn(recovery, "resolveInterruptedPublication").mockImplementationOnce(async (options) => {
      const url = "https://member.bilibili.com/x/vupre/web/archive/view";
      const request = kind === "request" ? new Request(url, { signal: supplied.signal }) : url;
      const response = await options.fetchImpl!(request, kind === "init" ? { signal: supplied.signal } : undefined);
      await response.json();
      return { kind: "existing", ...archive };
    });
    const before = evidence(durable(test));
    const running = direct(test);
    try {
      await test.entered();
      supplied.abort();
      expect(actualSignal(test).aborted).toBe(true);
      test.release();
      await held(test, running, before);
      expect(test.reads).toHaveLength(1);
    } finally { test.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("allows a second legacy recovery to complete while the original read is still pending", async () => {
    const test = fixture({ legacy: true });
    const first = test.session.recover();
    try {
      await test.entered();
      expect(await test.session.recover()).toMatchObject({ ok: true });
      expect(test.reads).toHaveLength(2);
      const settled = readFileSync(test.statePath, "utf8");
      const observedCalls = test.submitter.observeStreamedPart.mock.calls.length;
      test.release();
      expect(await first).toMatchObject({ ok: false });
      expect(readFileSync(test.statePath, "utf8")).toBe(settled);
      expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(observedCalls);
      expect(test.posts).not.toHaveBeenCalled();
      expect(existsSync(test.input.spoolPath)).toBe(false);
      expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
    } finally { test.release(); await first; }
  });

  it("pauses every concurrent legacy round including noncooperative response bodies", async () => {
    const test = fixture({ legacy: true, phase: "body" });
    test.transport.blockAll = true;
    const before = evidence(durable(test));
    const first = test.session.recover();
    const second = test.session.recover();
    try {
      await Promise.all([test.entered(0), test.entered(1)]);
      expect(actualSignal(test, 0)).not.toBe(actualSignal(test, 1));
      await test.session.drainSeason();
      expect(actualSignal(test, 0).aborted).toBe(true);
      expect(actualSignal(test, 1).aborted).toBe(true);
      test.release();
      await held(test, first, before);
      await held(test, second, before);
      expect(test.reads).toHaveLength(2);
      expect(durable(test).observation).toBeUndefined();
    } finally { test.release(); await Promise.all([first, second]); }
  });

  it("rejects a resolved positive before the $mode consumer commits after $kind (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([{ mode: "pending", kind: "caller" }, { mode: "submit", kind: "pause" }] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ mode, kind }) => {
      const test = fixture({ mode });
      test.transport.blocking = false;
      const controller = new AbortController();
      let before = evidence(durable(test));
      const resolve = test.checkpoint.observation.resolve.bind(test.checkpoint.observation);
      vi.spyOn(test.checkpoint.observation, "resolve").mockImplementationOnce(async (options) => {
        const result = await resolve(options);
        expect(result.kind).toBe("existing");
        before = evidence(durable(test));
        const guard = test.checkpoint.observation.captureCommitGuard(controller.signal);
        expect(guard()).toBe(true);
        await cancel(test, controller, kind);
        expect(guard()).toBe(false);
        return result;
      });
      const running = start(test, controller.signal);
      await running;
      await held(test, running, before);
      expect(test.reads).toHaveLength(1);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("stops title discovery after case during the first listing body (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["caller", "pause"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture({ mode: "create", phase: "body" });
    const controller = new AbortController();
    const before = evidence(durable(test));
    const running = start(test, controller.signal);
    try {
      await test.entered();
      expect(test.reads[0]?.path).toBe("/x/web/archives");
      await cancel(test, controller, kind);
      expect(actualSignal(test).aborted).toBe(true);
      test.release();
      await held(test, running, before);
      expect(test.reads).toHaveLength(1);
      expect(durable(test).observation?.attempts).toBe(1);
    } finally { test.release(); await running; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("preserves uncancelled positive cleanup compatibility, legacy=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (legacy) => {
    const test = fixture({ legacy });
    test.transport.blocking = false;
    test.submitter.observeStreamedPart.mockImplementation(() => {
      expect(durable(test).pending).toBeUndefined();
      expect(durable(test).observation).toBeUndefined();
      expect(durable(test).parts[0]).toMatchObject({ proof: "observed", nativeKey: test.input.stem });
      expect(existsSync(test.input.spoolPath)).toBe(true);
    });
    expect(await test.session.recover(new AbortController().signal)).toMatchObject({ ok: true });
    expect(test.reads).toHaveLength(1);
    expect(test.reads[0]?.attempts).toBe(legacy ? undefined : 1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.posts).not.toHaveBeenCalled();
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(fingerprint(test.input.spoolPath + ".alias")).toEqual(test.sourceFp);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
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
