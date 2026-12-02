import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpCapture } from "./live-pump-capture.js";
import { runLivePump } from "./live-pump-run.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { PartSubmitResult } from "./live-pump-session-options.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { livePumpStatePath, readLivePumpState } from "./live-pump-state.js";

const targetId = "bilibili-upos";
const archive = { bvid: "runtime-account-archive", aid: 7 };
const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const roots: string[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeLogin(path: string, account = "runtime-account-primary"): void {
  writeFileSync(path, JSON.stringify({ cookie_info: { cookies: [
    { name: "DedeUserID", value: account }, { name: "bili_jct", value: "test" },
  ] } }));
}
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-account-runtime-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json"); writeLogin(cookiesPath);
  const account = readLivePumpAccountIdentity(cookiesPath, targetId);
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprint(spoolPath);
  const input = { index: 0, spoolPath, stem: "runtime-account-native", title: "P1", bytes: 4, durationSec: 1 };
  const transport = { positive: true };
  const clock = { value: 1000 };
  const posts = vi.fn();
  const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    if (method !== "GET") { posts(method); throw new Error("unexpected publication request"); }
    retained(test);
    return Response.json({ code: 0, data: { archive: { ...archive, title: "runtime-title", tid: 21 },
      videos: transport.positive ? [{ filename: input.stem, cid: 10 }] : [] } });
  });
  const submitter = {
    accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: RunLivePumpOptions = { cookiesPath, room: "runtime-room", spoolDir: root,
    title: "runtime-title", tid: 21, tag: "test", quality: "test", sizeCap: 1024,
    fetch: vi.fn(async () => ({ living: true, url: "https://capture.invalid/live" })),
    fetchImpl: fetchMock, submitter, requireAccountBinding: true, submit: true, spoolMode: "full",
    probeDuration: vi.fn(async () => 1), scanDtsGap: vi.fn(async () => null),
    log: vi.fn(), sleep: vi.fn(async () => {}), autoRetryUpload: false };
  const statePath = livePumpStatePath(root, options.room);
  const test = { root, cookiesPath, account, input, sourceFp, transport, clock, posts, fetchMock, submitter, options, statePath };
  submitter.ensureStreamedArchive.mockImplementation(async request => {
    const expected = options.requireAccountBinding ? account : undefined;
    expect(request.account).toEqual(expected);
    const durable = readLivePumpState(statePath);
    expect(durable?.submissionAccount).toEqual(expected);
    expect(durable?.pending).toMatchObject({ submissionState: "intent", partIndex: 0, stem: input.stem, sourceFp });
    expect(durable?.pending?.submissionAccount).toEqual(expected);
    expect(durable?.parts[0]?.submissionAccount).toEqual(expected);
    retained(test);
    return { ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted" };
  });
  submitter.observeStreamedPart.mockImplementation(request => {
    expect(request).toEqual({ ...(options.requireAccountBinding ? { account } : {}),
      ref: { targetId, id: archive.bvid }, name: input.stem });
    retained(test);
  });
  return test;
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture): void {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data");
    expect(fingerprint(path)).toEqual(test.sourceFp);
  }
}
function noPublication(test: Fixture): void {
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
  expect(test.posts).not.toHaveBeenCalled();
}
function observed(test: Fixture, bound: boolean): void {
  const state = readLivePumpState(test.statePath);
  expect(state).toMatchObject({ schemaVersion: 1, submissionProofVersion: 1, ...archive,
    parts: [{ index: 0, proof: "observed", confirmed: true, nativeKey: test.input.stem, sourceFp: test.sourceFp }] });
  expect(state?.parts).toHaveLength(1);
  expect(state?.submissionAccount).toEqual(bound ? test.account : undefined);
  expect(state?.parts[0]?.submissionAccount).toEqual(bound ? test.account : undefined);
  expect(state?.pending).toBeUndefined();
  expect(state?.observation).toBeUndefined();
  expect(existsSync(test.input.spoolPath)).toBe(false);
  expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  expect(fingerprint(test.input.spoolPath + ".alias")).toEqual(test.sourceFp);
  expect(test.posts).not.toHaveBeenCalled();
}
function runtime(test: Fixture) {
  const execution = { sessions: [] as LivePumpSession[], submissions: [] as PartSubmitResult[], submit: true,
    afterSubmit: undefined as ((session: LivePumpSession, result: PartSubmitResult) => Promise<void>) | undefined };
  const originalOpen = LivePumpStartup.prototype.open;
  vi.spyOn(LivePumpStartup.prototype, "open").mockImplementation(async function (this: LivePumpStartup) {
    const opened = await originalOpen.call(this);
    if ("session" in opened && !execution.sessions.includes(opened.session)) execution.sessions.push(opened.session);
    return opened;
  });
  const capture = vi.spyOn(LivePumpCapture.prototype, "connect").mockImplementation(async () => {
    const session = execution.sessions.at(-1);
    if (!session) throw new Error("real startup did not return its session");
    if (execution.submit) {
      expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
      const result = await session.submitPart(test.input);
      execution.submissions.push(result);
      await execution.afterSubmit?.(session, result);
    }
    return { ended: true };
  });
  return Object.assign(execution, { capture });
}
async function seed(test: Fixture, proof: "accepted" | "observed") {
  test.transport.positive = proof === "observed";
  const session = new LivePumpSession({ ...test.options, cleanupConfirmedSpool: false });
  expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
  expect(await session.submitPart(test.input)).toMatchObject({ ok: proof === "observed" });
  const state = readLivePumpState(test.statePath)!;
  expect(state.parts[0]?.proof).toBe(proof);
  expect(state.submissionAccount).toEqual(test.options.requireAccountBinding ? test.account : undefined);
  expect(state.parts[0]?.submissionAccount).toEqual(state.submissionAccount);
  if (proof === "accepted") expect(state.pending?.submissionAccount).toEqual(state.submissionAccount);
  retained(test);
  test.fetchMock.mockClear(); test.posts.mockClear();
  test.submitter.ensureStreamedArchive.mockClear(); test.submitter.appendStreamedPart.mockClear();
  test.submitter.observeStreamedPart.mockClear(); test.submitter.verify.mockClear();
  return state;
}

describe("live-pump runtime account-binding passthrough", () => {
  it("binds a fresh opted-in real run with target case before publication (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, targetId]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async target => {
    const test = fixture(); test.options.submitterTargetId = target;
    const execution = runtime(test);
    expect(test.account.accountHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, ...archive });
    expect(execution.capture).toHaveBeenCalledTimes(1);
    expect(execution.sessions).toHaveLength(1);
    expect(execution.submissions).toEqual([expect.objectContaining({ ok: true, ...archive })]);
    expect(test.options.fetch).toHaveBeenCalledTimes(1);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ account: test.account,
      ref: { targetId, id: archive.bvid }, name: test.input.stem });
    observed(test, true);
    expect(readLivePumpState(test.statePath)?.parts[0]?.observation).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds case before stream or metadata reads (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing-capability", "account-mismatch"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture();
    if (kind === "missing-capability") test.options.submitter = { ...test.submitter, accountIdentity: undefined };
    else {
      const other = join(test.root, "other-cookies.json"); writeLogin(other, "runtime-account-secondary");
      test.submitter.accountIdentity.mockReturnValue(readLivePumpAccountIdentity(other, targetId));
    }
    const execution = runtime(test);
    expect(await runLivePump(test.options)).toMatchObject({ ok: false, error: expect.stringMatching(/account.*binding/i) });
    expect(execution.capture).not.toHaveBeenCalled();
    expect(test.options.fetch).not.toHaveBeenCalled();
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(existsSync(test.statePath)).toBe(false);
    retained(test); noPublication(test);
    expect(vi.getTimerCount()).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("never upgrades historical unbound case inventory when run opts in (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async proof => {
    const test = fixture(); test.options.requireAccountBinding = false;
    await seed(test, proof);
    const original = readFileSync(test.statePath);
    test.options.requireAccountBinding = true; test.transport.positive = true;
    const execution = runtime(test);
    expect(await runLivePump(test.options)).toMatchObject({ ok: false, error: expect.stringMatching(/account.*binding/i) });
    expect(execution.capture).not.toHaveBeenCalled();
    expect(test.options.fetch).not.toHaveBeenCalled();
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath)).toEqual(original);
    retained(test); noPublication(test);
    expect(vi.getTimerCount()).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps case opt-in compatible with an unbound successful run (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["absent", "false"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async mode => {
    const test = fixture();
    if (mode === "absent") delete test.options.requireAccountBinding;
    else test.options.requireAccountBinding = false;
    test.options.submitter = { ...test.submitter, accountIdentity: undefined };
    const execution = runtime(test);
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, ...archive });
    expect(execution.capture).toHaveBeenCalledTimes(1);
    expect(execution.submissions).toEqual([expect.objectContaining({ ok: true })]);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ ref: { targetId, id: archive.bvid }, name: test.input.stem });
    expect(test.submitter.accountIdentity).not.toHaveBeenCalled();
    observed(test, false);
    expect(readLivePumpState(test.statePath)?.parts[0]?.observation).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("recovers real accepted bound state through run/startup without rebinding or replay", async () => {
    const test = fixture(); const prior = await seed(test, "accepted");
    expect(prior.pending).toMatchObject({ submissionState: "accepted", acceptedBvid: archive.bvid,
      submissionAccount: test.account, stem: test.input.stem, sourceFp: test.sourceFp });
    test.transport.positive = true;
    const execution = runtime(test); execution.submit = false;
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, ...archive });
    expect(execution.sessions).toHaveLength(1);
    expect(execution.sessions[0]?.sessionInfo.resumed).toBe(true);
    expect(execution.capture).toHaveBeenCalledTimes(1);
    expect(execution.submissions).toEqual([]);
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ account: test.account,
      ref: { targetId, id: archive.bvid }, name: test.input.stem });
    const current = readLivePumpState(test.statePath);
    expect(current?.createdAt).toBe(prior.createdAt);
    expect(current?.submissionAccount).toEqual(prior.submissionAccount);
    observed(test, true); noPublication(test);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards the explicit observation policy and clock alongside binding without early reads", async () => {
    const test = fixture(); test.transport.positive = false;
    test.options.observationPolicy = policy; test.options.observationNow = () => test.clock.value;
    const execution = runtime(test);
    execution.afterSubmit = async (session, result) => {
      expect(result).toMatchObject({ ok: false, disposition: "accepted-pending", bvid: archive.bvid });
      const scheduled = readLivePumpState(test.statePath);
      expect(scheduled?.pending?.submissionAccount).toEqual(test.account);
      expect(scheduled?.observation).toMatchObject({ version: 1, partIndex: 0, stem: test.input.stem,
        policy, attempts: 0, nextAt: 1000, consumedActiveMs: 0 });
      expect(test.fetchMock).not.toHaveBeenCalled();
      retained(test);
      await vi.advanceTimersByTimeAsync(0);
      expect(test.fetchMock).toHaveBeenCalledTimes(1);
      expect(readLivePumpState(test.statePath)?.observation).toMatchObject({ policy, attempts: 1, nextAt: 1010 });
      retained(test);
      test.clock.value = 1009; await vi.advanceTimersByTimeAsync(9);
      expect(test.fetchMock).toHaveBeenCalledTimes(1);
      expect(readLivePumpState(test.statePath)?.pending?.submissionAccount).toEqual(test.account);
      test.transport.positive = true; test.clock.value = 1010; await vi.advanceTimersByTimeAsync(1);
      expect(test.fetchMock).toHaveBeenCalledTimes(2);
      expect(session.snapshot().parts[0]?.observation).toMatchObject({ policy, attempts: 2 });
      observed(test, true);
    };
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, ...archive });
    expect(execution.capture).toHaveBeenCalledTimes(1);
    expect(execution.submissions).toEqual([expect.objectContaining({ ok: false, disposition: "accepted-pending" })]);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(readLivePumpState(test.statePath)?.parts[0]?.observation).toMatchObject({ policy, attempts: 2 });
    observed(test, true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
