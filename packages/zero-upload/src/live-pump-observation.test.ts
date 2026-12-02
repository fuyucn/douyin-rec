import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpObservation, type LivePumpObservationPolicy } from "./live-pump-observation.js";
import type { RecoveryOptions } from "./live-pump-recovery.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

type Accounting = NonNullable<LivePumpState["observation"]>;
const policy: LivePumpObservationPolicy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const archive = { bvid: "observation-archive", aid: 7 };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
function fixture(selected = policy, mode: "pending" | "create" | "submit" = "pending") {
  const root = mkdtempSync(join(tmpdir(), "live-observation-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts");
  writeFileSync(spoolPath, "data");
  linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprint(spoolPath);
  const input = { index: 0, spoolPath, stem: "native-p1", title: "P1", bytes: 4, durationSec: 1 };
  const state: LivePumpState = {
    schemaVersion: 1, submissionProofVersion: 1, room: "observation-room", createdAt: Date.now(),
    title: "observation-title", tid: 21, tag: "test", private: true, updatedAt: Date.now(),
    ...(mode === "create" ? {} : archive),
    parts: mode === "submit" ? [] : [{ ...input, filename: basename(spoolPath), sourceFp, confirmed: false, sealed: true, validated: true }],
    ...(mode === "submit" ? {} : { pending: {
      kind: mode === "create" ? "create" as const : "append" as const, partIndex: input.index, ...input, sourceFp,
      ...(mode === "create" ? {} : { submissionState: "accepted" as const, acceptedBvid: archive.bvid, acceptedAid: archive.aid }),
    } }),
  };
  const statePath = livePumpStatePath(root, state.room);
  writeLivePumpState(statePath, state);
  const clock = { value: 1000 };
  const transport = { visible: false, failPrimary: false, failAll: false, beforeRead: undefined as (() => void | Promise<void>) | undefined };
  const reads: Array<{ path: string; record: Accounting | undefined; at: number }> = [];
  const posts = vi.fn();
  const fetchMock = vi.fn(async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.href : request.url);
    if ((init?.method ?? (request instanceof Request ? request.method : "GET")) !== "GET") {
      posts(url.pathname);
      return Response.json({ code: -1 }, { status: 500 });
    }
    reads.push({ path: url.pathname, record: readLivePumpState(statePath)?.observation, at: clock.value });
    await transport.beforeRead?.();
    if (transport.failAll) throw new Error("read unavailable");
    if (transport.failPrimary && url.pathname.includes("/vupre/")) return Response.json({ code: -1 }, { status: 503 });
    if (url.pathname === "/x/web/archives") return Response.json({ code: 0, data: { archives: [{ ...archive, title: state.title }] } });
    if (url.pathname.endsWith("/archive/view")) return Response.json({ code: 0, data: {
      archive: { ...archive, title: state.title, tid: 21 }, videos: transport.visible ? [{ filename: input.stem, cid: 10 }] : [],
    } });
    throw new Error("unexpected request: " + url.pathname);
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>().mockResolvedValue({ confirmed: [], accepted: [0] }),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = {
    cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test", submitter,
    fetchImpl: fetchMock as typeof fetch, observationPolicy: selected, observationNow: () => clock.value,
    sleep: vi.fn(async () => {}), log: () => {},
  };
  return { input, sourceFp, statePath, clock, transport, reads, posts, fetchMock, submitter, options, checkpoint: new LivePumpCheckpoint(options) };
}
type Fixture = ReturnType<typeof fixture>;
function durable(test: Fixture) { return readLivePumpState(test.statePath)!; }
function accounting(test: Fixture) { return durable(test).observation!; }
function raw(test: Fixture) { return readFileSync(test.statePath, "utf8"); }
function resolve(test: Fixture, observer = test.checkpoint.observation, checkpoint = test.checkpoint) {
  const state = checkpoint.snapshot();
  const options: RecoveryOptions = { pending: state.pending!, archive: state, cookiesPath: test.options.cookiesPath, fetchImpl: test.options.fetchImpl };
  return observer.resolve(options);
}
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data");
    expect(fingerprint(path)).toEqual(test.sourceFp);
  }
  expect(test.posts).not.toHaveBeenCalled();
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
  expect(test.options.sleep).not.toHaveBeenCalled();
}
function replace(test: Fixture, change: (state: LivePumpState) => void) {
  const state = test.checkpoint.snapshot();
  change(state);
  test.checkpoint.state = state;
  writeLivePumpState(test.statePath, state);
}

describe("live-pump durable observation accounting", () => {
  it("prepares due work without reading and persists the debit before the first GET", async () => {
    const test = fixture();
    const owner = test.checkpoint.capturePendingOwner();
    expect(test.checkpoint.observation.prepare()).toMatchObject({ attempts: 0, nextAt: 1000, consumedActiveMs: 0, policy });
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(await resolve(test)).toMatchObject({ kind: "blocked" });
    expect(test.reads[0]?.record).toMatchObject({ version: 1, ownerKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      partIndex: 0, stem: test.input.stem, policy, attempts: 1, nextAt: 1010, consumedActiveMs: 0, activeDeadlineAt: 1100, exhausted: false });
    expect(test.checkpoint.capturePendingOwner()).toEqual(owner);
    retained(test);
  });

  it("does not issue a GET when accounting write case fails (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([1, 2]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (failure) => {
    const test = fixture();
    const persist = test.checkpoint.persist.bind(test.checkpoint);
    let writes = 0;
    vi.spyOn(test.checkpoint, "persist").mockImplementation(() => { if (++writes >= failure) throw new Error("WAL unavailable"); persist(); });
    expect(await resolve(test)).toMatchObject({ kind: "blocked", result: { ok: false, needsManual: true } });
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(durable(test).observation?.attempts ?? 0).toBe(0);
    expect(durable(test).pending).toEqual(test.checkpoint.state.pending);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("gates rounds at the due boundary without sleeping and caps the delay index", async () => {
    const test = fixture();
    await resolve(test);
    test.clock.value = 1009;
    await resolve(test);
    expect(test.reads).toHaveLength(1);
    expect(accounting(test)).toMatchObject({ attempts: 1, consumedActiveMs: 9, nextAt: 1010 });
    for (const at of [1010, 1030]) { test.clock.value = at; await resolve(test); }
    expect(test.reads.map(read => read.record?.attempts)).toEqual([1, 2, 3]);
    expect(test.reads.map(read => read.record?.nextAt)).toEqual([1010, 1030, 1050]);
    expect(accounting(test).consumedActiveMs).toBe(30);
    retained(test);
  });

  it("keeps case exhaustion and all evidence across restart (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["attempts", "active"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (limit) => {
    const test = fixture({ ...policy, maxAttempts: limit === "attempts" ? 1 : 4 });
    const before = test.checkpoint.snapshot();
    await resolve(test);
    test.clock.value = 1100;
    await resolve(test);
    expect(accounting(test)).toMatchObject({ attempts: 1, exhausted: true });
    const consumed = limit === "attempts" ? 0 : 100;
    expect(accounting(test).consumedActiveMs).toBe(consumed);
    test.clock.value = 1200;
    test.checkpoint.observation.pause();
    expect(accounting(test)).toMatchObject({ consumedActiveMs: consumed, exhausted: true });
    delete test.options.observationPolicy;
    test.clock.value = 1000000;
    const restarted = new LivePumpCheckpoint(test.options);
    expect(await resolve(test, restarted.observation, restarted)).toMatchObject({ kind: "blocked" });
    expect(test.reads).toHaveLength(1);
    expect(accounting(test)).toMatchObject({ attempts: 1, consumedActiveMs: consumed, exhausted: true });
    expect(durable(test).pending).toEqual(before.pending);
    expect(durable(test).parts).toEqual(before.parts);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("allows an exact positive on the last permitted actual request", async () => {
    const test = fixture({ ...policy, maxAttempts: 1 });
    test.transport.visible = true;
    expect(await resolve(test)).toMatchObject({ kind: "existing", ...archive });
    expect(accounting(test)).toMatchObject({ attempts: 1, exhausted: true });
    expect(test.reads).toHaveLength(1);
    retained(test);
  });

  it("counts both title listings and view individually with a case request limit (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([2, 3]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (maxAttempts) => {
    const test = fixture({ ...policy, maxAttempts }, "create");
    test.transport.visible = true;
    expect(await resolve(test)).toMatchObject({ kind: maxAttempts === 3 ? "created" : "blocked" });
    expect(test.reads).toHaveLength(maxAttempts);
    expect(test.reads.map(read => read.record?.attempts)).toEqual(Array.from({ length: maxAttempts }, (_, index) => index + 1));
    expect(test.reads.slice(0, 2).map(read => read.path)).toEqual(["/x/web/archives", "/x/web/archives"]);
    expect(accounting(test)).toMatchObject({ attempts: maxAttempts, exhausted: true });
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("counts view fallback against a case request limit without cadence starvation (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([1, 2]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (maxAttempts) => {
    const test = fixture({ ...policy, maxAttempts });
    test.transport.visible = true;
    test.transport.failPrimary = true;
    expect(await resolve(test)).toMatchObject({ kind: maxAttempts === 2 ? "existing" : "blocked" });
    expect(test.reads).toHaveLength(maxAttempts);
    expect(test.reads.map(read => read.record?.attempts)).toEqual(maxAttempts === 2 ? [1, 2] : [1]);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("pauses active time durably and resumes without charging the offline interval", async () => {
    const test = fixture();
    await resolve(test);
    test.clock.value = 1007;
    test.checkpoint.observation.pause();
    expect(accounting(test)).toMatchObject({ consumedActiveMs: 7, attempts: 1, nextAt: 1010 });
    test.clock.value = 1000000;
    await resolve(test);
    expect(accounting(test)).toMatchObject({ consumedActiveMs: 7, attempts: 2, exhausted: false });
    retained(test);
  });

  it("resumes persisted policy without options and never charges crash downtime or old intent age", async () => {
    const test = fixture();
    replace(test, state => { state.createdAt = 1; });
    test.transport.beforeRead = () => { test.clock.value += 7; };
    await resolve(test);
    expect(accounting(test).consumedActiveMs).toBe(7);
    test.transport.beforeRead = undefined;
    delete test.options.observationPolicy;
    test.clock.value = 1000000;
    const restarted = new LivePumpCheckpoint(test.options);
    await resolve(test, restarted.observation, restarted);
    expect(accounting(test)).toMatchObject({ policy, attempts: 2, consumedActiveMs: 7, exhausted: false });
    retained(test);
  });

  it("uses an active high-water mark and never moves nextAt backward on clock rollback", async () => {
    const test = fixture();
    await resolve(test);
    test.clock.value = 1008;
    test.checkpoint.observation.prepare();
    test.clock.value = 1003;
    test.checkpoint.observation.prepare();
    expect(accounting(test)).toMatchObject({ consumedActiveMs: 8, nextAt: 1010 });
    test.clock.value = 1010;
    await resolve(test);
    expect(accounting(test)).toMatchObject({ attempts: 2, consumedActiveMs: 10, nextAt: 1030 });
    retained(test);
  });

  it("holds a supplied policy conflicting with the persisted selection: case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { ...policy, maxAttempts: 5 }, { ...policy, maxActiveMs: 101 }, { ...policy, delaysMs: [11] },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (conflict) => {
    const test = fixture();
    await resolve(test);
    const before = raw(test);
    expect(await resolve(test, new LivePumpObservation(test.checkpoint, conflict, () => test.clock.value))).toMatchObject({ kind: "blocked" });
    expect(raw(test)).toBe(before);
    expect(test.reads).toHaveLength(1);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds case accounting without a read or rewrite (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["null", () => null], ["owner mismatch", (record: Accounting) => ({ ...record, ownerKey: "0".repeat(64) })],
    ["invalid attempts", (record: Accounting) => ({ ...record, attempts: -1 })], ["invalid policy", (record: Accounting) => ({ ...record, policy: { ...policy, delaysMs: [] } })],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (_name: string, change: (record: Accounting) => unknown) => {
    const test = fixture();
    await resolve(test);
    replace(test, state => { state.observation = change(state.observation!) as Accounting; });
    const before = raw(test);
    const observer = new LivePumpObservation(test.checkpoint, undefined, () => test.clock.value);
    expect(await resolve(test, observer)).toMatchObject({ kind: "blocked" });
    expect(raw(test)).toBe(before);
    expect(test.reads).toHaveLength(1);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects within-instance case accounting rollback (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "attempts", "budget", "exhaustion"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const test = fixture({ ...policy, maxAttempts: change === "budget" ? 4 : 1 });
    await resolve(test);
    test.clock.value = 1005;
    test.checkpoint.observation.prepare();
    if (change === "budget") expect(accounting(test).consumedActiveMs).toBe(5);
    replace(test, state => {
      if (change === "missing") delete state.observation;
      else if (change === "attempts") state.observation!.attempts = 0;
      else if (change === "budget") state.observation!.consumedActiveMs = 0;
      else state.observation!.exhausted = false;
    });
    const before = raw(test);
    expect(await resolve(test)).toMatchObject({ kind: "blocked" });
    expect(raw(test)).toBe(before);
    expect(test.reads).toHaveLength(1);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("contains in-flight case without extra reads or source cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["duplicate", "pause", "owner"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const test = fixture();
    const entered = gate();
    const released = gate();
    test.transport.visible = true;
    test.transport.beforeRead = async () => { entered.release(); await released.promise; };
    const running = resolve(test);
    try {
      await entered.promise;
      if (change === "duplicate") expect(await resolve(test)).toMatchObject({ kind: "blocked" });
      else if (change === "pause") { test.clock.value = 1004; test.checkpoint.observation.pause(); }
      else replace(test, state => { state.pending!.stem = "replacement-native"; });
    } finally { released.release(); }
    const outcome = await running;
    expect(outcome.kind).toBe(change === "duplicate" ? "existing" : "blocked");
    expect(test.reads).toHaveLength(1);
    if (change === "pause") expect(accounting(test).consumedActiveMs).toBe(4);
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains accepted intent and aliases after case reads (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["empty", "network"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (result) => {
    const test = fixture();
    const before = test.checkpoint.snapshot();
    test.transport.failAll = result === "network";
    expect(await resolve(test)).toMatchObject({ kind: "blocked" });
    expect(accounting(test).attempts).toBe(test.reads.length);
    expect(test.reads.length).toBe(result === "network" ? 2 : 1);
    expect(durable(test).pending).toEqual(before.pending);
    expect(durable(test).parts).toEqual(before.parts);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("atomically archives accounting before case callbacks and cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["recovery", "accepted"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const test = fixture({ ...policy, maxAttempts: mode === "accepted" ? 1 : 2 }, mode === "accepted" ? "submit" : "pending");
    let session = new LivePumpSession(test.options);
    if (mode === "recovery") {
      expect(await session.recover()).toMatchObject({ ok: false });
      retained(test);
      test.clock.value = accounting(test).nextAt;
      delete test.options.observationPolicy;
      session = new LivePumpSession(test.options);
    }
    test.transport.visible = true;
    test.submitter.observeStreamedPart.mockImplementation(() => {
      const state = durable(test);
      expect(state.pending).toBeUndefined();
      expect(state.observation).toBeUndefined();
      expect(state.parts[0]).toMatchObject({ confirmed: true, proof: "observed", nativeKey: test.input.stem,
        observation: { attempts: mode === "accepted" ? 1 : 2, exhausted: true, policy: test.options.observationPolicy ?? { ...policy, maxAttempts: 2 } } });
      expect(existsSync(test.input.spoolPath)).toBe(true);
    });
    expect(await (mode === "accepted" ? session.submitPart(test.input) : session.recover())).toMatchObject({ ok: true });
    expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).toHaveBeenCalledTimes(mode === "accepted" ? 1 : 0);
    expect(test.posts).not.toHaveBeenCalled();
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
    expect(fingerprint(test.input.spoolPath + ".alias")).toEqual(test.sourceFp);
    expect(session.snapshot()).toMatchObject({ parts: [{ observation: { attempts: mode === "accepted" ? 1 : 2 } }] });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds orphan accounting without accepted rows, reserves its index and preserves raw WAL", async () => {
    const test = fixture();
    await resolve(test);
    replace(test, state => { delete state.pending; state.parts = []; });
    const before = raw(test);
    const session = new LivePumpSession(test.options);
    expect(session.nextPartIndex).toBe(1);
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(raw(test)).toBe(before);
    expect(test.reads).toHaveLength(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    retained(test);
  });

  it("prepares durable observation even when the actual accepted first send aborts", async () => {
    const test = fixture(policy, "submit");
    const controller = new AbortController();
    test.submitter.appendStreamedPart.mockImplementation(async () => { controller.abort(); return { confirmed: [], accepted: [0] }; });
    const session = new LivePumpSession(test.options);
    expect(await session.submitPart(test.input, controller.signal)).toMatchObject({ ok: false, needsManual: true });
    expect(test.submitter.appendStreamedPart).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(accounting(test)).toMatchObject({ attempts: 0, consumedActiveMs: 0, nextAt: 1000, policy });
    expect(durable(test).pending).toMatchObject({ submissionState: "accepted", acceptedBvid: archive.bvid, acceptedAid: archive.aid });
    retained(test);
  });

  it("keeps no-policy no-record legacy reads without selecting a default or creating accounting", async () => {
    const test = fixture();
    test.transport.visible = true;
    const before = raw(test);
    expect(await resolve(test, new LivePumpObservation(test.checkpoint, undefined, () => test.clock.value))).toMatchObject({ kind: "existing" });
    expect(raw(test)).toBe(before);
    expect(durable(test).observation).toBeUndefined();
    expect(test.reads).toHaveLength(1);
    retained(test);
  });
});
