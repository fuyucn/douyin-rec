import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter, SubmissionAccountIdentity } from "@drec/core";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState } from "./live-pump-state.js";

const roots: string[] = [];
const targetId = "bilibili-upos";
const archive = { bvid: "account-binding-archive", aid: 7 };
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(complete => { resolve = complete; });
  return { promise, resolve };
}
function writeLogin(path: string, account = "account-primary") {
  writeFileSync(path, JSON.stringify({ cookie_info: { cookies: [
    { name: "DedeUserID", value: account }, { name: "SESSDATA", value: "synthetic-session" },
    { name: "bili_jct", value: "synthetic-csrf" },
  ] } }));
}
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-account-session-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json"); writeLogin(cookiesPath);
  const account = readLivePumpAccountIdentity(cookiesPath, targetId);
  let current: SubmissionAccountIdentity = { ...account };
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprint(spoolPath);
  const input = { index: 0, spoolPath, stem: "account-native", title: "P1", bytes: 4, durationSec: 1 };
  const response = () => Response.json({ code: 0, data: {
    archive: { ...archive, title: "account-title", tid: 21 }, videos: [{ filename: input.stem, cid: 10 }],
  } });
  const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
    if ((init?.method ?? (request instanceof Request ? request.method : "GET")) !== "GET") throw new Error("unexpected publication");
    return response();
  });
  const submitter = {
    accountIdentity: vi.fn(() => ({ ...current })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted",
    }),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>().mockResolvedValue({ confirmed: [], accepted: [1] }),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = { cookiesPath, room: "account-room", spoolDir: root,
    title: "account-title", tid: 21, tag: "test", fetchImpl: fetchMock, submitter,
    requireAccountBinding: true, log: vi.fn(), sleep: vi.fn(async () => {}) };
  const statePath = livePumpStatePath(root, options.room);
  const changeAccount = () => {
    writeLogin(cookiesPath, "account-secondary"); current = readLivePumpAccountIdentity(cookiesPath, targetId);
  };
  return { root, cookiesPath, account, input, sourceFp, response, fetchMock, submitter, options, statePath, changeAccount };
}
type Fixture = ReturnType<typeof fixture>;
async function seed(test: Fixture, proof: "accepted" | "observed") {
  const session = new LivePumpSession({ ...test.options, cleanupConfirmedSpool: false });
  expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
  if (proof === "accepted") test.fetchMock.mockResolvedValueOnce(Response.json({ code: 0, data: {
    archive: { ...archive, title: "account-title", tid: 21 }, videos: [{ filename: "different-native" }],
  } }));
  expect(await session.submitPart(test.input)).toMatchObject({ ok: proof === "observed" });
  const state = readLivePumpState(test.statePath)!;
  expect(state).toMatchObject({ submissionAccount: test.account,
    parts: [{ proof, submissionAccount: test.account, sourceFp: test.sourceFp }] });
  if (proof === "accepted") expect(state.pending?.submissionAccount).toEqual(test.account);
  test.fetchMock.mockClear(); test.submitter.ensureStreamedArchive.mockClear();
  test.submitter.appendStreamedPart.mockClear(); test.submitter.observeStreamedPart.mockClear(); test.submitter.verify.mockClear();
  return state;
}
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(fingerprint(path)).toEqual(test.sourceFp);
  }
}
function noPublication(test: Fixture) {
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
}

describe("live-pump opt-in account binding", () => {
  it("persists the fresh binding before publication and carries it into observed callbacks", async () => {
    const test = fixture(); const session = new LivePumpSession(test.options);
    expect(session.snapshot().submissionAccount).toEqual(test.account);
    test.submitter.ensureStreamedArchive.mockImplementationOnce(async request => {
      expect(request.account).toEqual(test.account);
      expect(readLivePumpState(test.statePath)).toMatchObject({ submissionAccount: test.account,
        pending: { submissionState: "intent", stem: test.input.stem } });
      retained(test);
      return { ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted" };
    });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: true, ...archive });
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(readLivePumpState(test.statePath)).toMatchObject({ submissionAccount: test.account,
      parts: [{ proof: "observed", nativeKey: test.input.stem, sourceFp: test.sourceFp }] });
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ account: test.account,
      ref: { targetId, id: archive.bvid }, name: test.input.stem });
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  });

  it("rejects a wrong-target create response even when it claims observed proof", async () => {
    const test = fixture(); const session = new LivePumpSession(test.options);
    expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
    let intent = "";
    test.submitter.ensureStreamedArchive.mockImplementationOnce(async request => {
      expect(request.account).toEqual(test.account); intent = readFileSync(test.statePath, "utf8");
      expect(readLivePumpState(test.statePath)?.pending).toMatchObject({ submissionState: "intent",
        submissionAccount: test.account, stem: test.input.stem, sourceFp: test.sourceFp });
      return { ref: { targetId: "different-target", id: archive.bvid }, reused: false, partProof: "observed" };
    });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(intent).not.toBe(""); expect(readFileSync(test.statePath, "utf8")).toBe(intent);
    const durable = readLivePumpState(test.statePath)!;
    expect(durable.submissionAccount).toEqual(test.account);
    expect(durable.pending).toMatchObject({ submissionState: "intent", submissionAccount: test.account });
    expect(durable.bvid).toBeUndefined(); expect(durable.aid).toBeUndefined();
    expect(durable.parts[0]?.confirmed).toBe(false); expect(durable.parts[0]?.proof).toBeUndefined();
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.submitter.verify).not.toHaveBeenCalled();
    retained(test);
  });

  it("resumes the original binding at a moved credential path without another publication", async () => {
    const test = fixture(); await seed(test, "accepted");
    const moved = join(test.root, "moved.json"); renameSync(test.cookiesPath, moved);
    const session = new LivePumpSession({ ...test.options, cookiesPath: moved });
    expect(session.snapshot().submissionAccount).toEqual(test.account);
    expect(await session.recover()).toEqual({ ok: true });
    expect(test.fetchMock).toHaveBeenCalledTimes(1); noPublication(test);
    expect(readLivePumpState(test.statePath)?.submissionAccount).toEqual(test.account);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({ account: test.account,
      ref: { targetId, id: archive.bvid }, name: test.input.stem });
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
  });

  it("never upgrades historical case state from the current login (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["empty", "captured", "accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(); const state = await seed(test, kind === "observed" ? "observed" : "accepted");
    delete state.submissionAccount;
    if (kind === "empty" || kind === "captured") {
      delete state.pending; delete state.bvid; delete state.aid;
      state.parts = kind === "empty" ? [] : [{ ...test.input, filename: "part.ts", sourceFp: test.sourceFp,
        confirmed: false, sealed: true, validated: true }];
    }
    writeLivePumpState(test.statePath, state); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(session.snapshot().submissionAccount).toBeUndefined();
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds an unsupported case identity capability (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "unknown", "malformed", "target", "throws"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture();
    const accountIdentity = kind === "missing" ? undefined : vi.fn(() => {
      if (kind === "throws") throw new Error("synthetic unavailable identity");
      return kind === "target" ? { ...test.account, targetId: "different-target" }
        : { ...test.account, accountHash: kind === "malformed" ? "not-a-hash" : "0".repeat(64) };
    });
    const session = new LivePumpSession({ ...test.options, submitter: { ...test.submitter, accountIdentity } });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps unqualified no-opt-in compatibility without fabricating an account certificate", async () => {
    const test = fixture();
    const session = new LivePumpSession({ ...test.options, requireAccountBinding: false,
      cleanupConfirmedSpool: false, submitter: { ...test.submitter, accountIdentity: undefined } });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: true });
    expect(readLivePumpState(test.statePath)?.submissionAccount).toBeUndefined();
    expect(test.submitter.ensureStreamedArchive.mock.calls[0]?.[0].account).toBeUndefined();
    expect(test.submitter.observeStreamedPart.mock.calls[0]?.[0].account).toBeUndefined();
    expect(test.fetchMock).toHaveBeenCalledTimes(1); retained(test);
  });

  it("retains the original accepted intent when the account changes during publication", async () => {
    const test = fixture(); const entered = deferred<void>();
    const publication = deferred<Awaited<ReturnType<PartSubmitter["ensureStreamedArchive"]>>>();
    test.submitter.ensureStreamedArchive.mockImplementationOnce(async () => { entered.resolve(); return publication.promise; });
    const session = new LivePumpSession(test.options); const result = session.submitPart(test.input);
    await entered.promise; test.changeAccount();
    publication.resolve({ ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted" });
    expect(await result).toMatchObject({ ok: false });
    expect(readLivePumpState(test.statePath)).toMatchObject({ submissionAccount: test.account,
      bvid: archive.bvid, pending: { stem: test.input.stem, submissionState: "accepted" },
      parts: [{ proof: "accepted", confirmed: false, sourceFp: test.sourceFp }] });
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); retained(test);
  });

  it("rejects account drift during the recovery case await (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["response", "body"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async phase => {
    const test = fixture(); await seed(test, "accepted"); const before = readFileSync(test.statePath, "utf8");
    const entered = deferred<void>(); const release = deferred<void>();
    test.fetchMock.mockImplementationOnce(async () => {
      if (phase === "response") { entered.resolve(); await release.promise; return test.response(); }
      return { json: async () => { entered.resolve(); await release.promise; return test.response().json(); } } as Response;
    });
    const session = new LivePumpSession(test.options); const result = session.recover();
    await entered.promise; test.changeAccount(); release.resolve();
    expect(await result).toMatchObject({ ok: false });
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("latches newer durable inventory despite account drift during the case await (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["response", "body"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async phase => {
    const test = fixture(); const state = await seed(test, "accepted"); state.seasonState = "pending";
    writeLivePumpState(test.statePath, state);
    const entered = deferred<void>(); const release = deferred<void>();
    test.fetchMock.mockImplementationOnce(async () => {
      if (phase === "response") { entered.resolve(); await release.promise; return test.response(); }
      return { json: async () => { entered.resolve(); await release.promise; return test.response().json(); } } as Response;
    });
    const session = new LivePumpSession({ ...test.options, seasonSectionId: 9 }); const result = session.recover();
    await entered.promise; test.changeAccount();
    const nextPath = join(test.root, "next.ts"); writeFileSync(nextPath, "next"); linkSync(nextPath, nextPath + ".alias");
    const nextFp = fingerprint(nextPath);
    const nextPart = { submissionAccount: test.account, index: 1, spoolPath: nextPath, filename: "next.ts",
      stem: "account-next-native", title: "P2", bytes: 4, durationSec: 1, confirmed: false,
      sealed: true, validated: true, sourceFp: nextFp };
    writeLivePumpState(test.statePath, { ...state, parts: [...state.parts, nextPart] });
    const newer = readFileSync(test.statePath, "utf8"); release.resolve();
    expect(await result).toMatchObject({ ok: false }); expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(test.statePath, "utf8")).toBe(newer);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(session.snapshot().parts).toHaveLength(1);
    expect(session.snapshot().pending).toEqual(state.pending);
    writeLogin(test.cookiesPath); test.submitter.accountIdentity.mockReturnValue({ ...test.account });
    const persist = vi.spyOn(LivePumpCheckpoint.prototype, "persist");
    const log = vi.mocked(test.options.log!); log.mockClear();
    expect(() => session.markDeliveryDeferred()).not.toThrow();
    expect(session.snapshot().deliveryDeferred).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("⚠️"));
    expect(readFileSync(test.statePath, "utf8")).toBe(newer);
    test.fetchMock.mockImplementation(async (request, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (url.pathname.includes("/x2/creative/web/seasons")) return Response.json({ code: 0, data: {
        seasons: [{ season: { id: 9 }, sections: { sections: [{ id: 19 }] } }], total: 1,
      } });
      if (url.pathname.includes("/season/section")) return Response.json({ code: 0, data: { episodes: [{ aid: archive.aid }] } });
      if (url.pathname.endsWith("/archive/view")) return test.response();
      throw new Error("unexpected season request");
    });
    await expect(session.reconcileSeason(test.fetchMock)).resolves.toBeUndefined();
    expect(persist).toHaveBeenCalledWith({ seasonOnly: true });
    expect(session.snapshot().seasonState).toBe("done");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("season 状态落盘失败"));
    expect(readFileSync(test.statePath, "utf8")).toBe(newer);
    expect(readLivePumpState(test.statePath)).toMatchObject({ submissionAccount: test.account,
      pending: state.pending, seasonState: "pending", parts: [state.parts[0], nextPart] });
    for (const path of [nextPath, nextPath + ".alias"]) {
      expect(readFileSync(path, "utf8")).toBe("next"); expect(fingerprint(path)).toEqual(nextFp);
    }
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects a repeated observed success under another account before callbacks or cleanup", async () => {
    const test = fixture(); await seed(test, "observed"); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options); test.changeAccount();
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(before); noPublication(test); retained(test);
  });

  it("rechecks the account after an observed-repeat callback and preserves every source link", async () => {
    const test = fixture(); await seed(test, "observed"); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    test.submitter.observeStreamedPart.mockImplementationOnce(() => test.changeAccount());
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false });
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(1);
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.fetchMock).not.toHaveBeenCalled(); noPublication(test); retained(test);
  });

  it("does not overwrite conflicting durable account evidence changed case a repeat (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["before", "callback"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async phase => {
    const test = fixture(); const state = await seed(test, "observed"); const session = new LivePumpSession(test.options);
    let changed = "";
    const tamper = () => {
      writeLivePumpState(test.statePath, { ...state, submissionAccount: { ...test.account, accountHash: "0".repeat(64) } });
      changed = readFileSync(test.statePath, "utf8");
    };
    if (phase === "before") tamper(); else test.submitter.observeStreamedPart.mockImplementationOnce(tamper);
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false });
    expect(readFileSync(test.statePath, "utf8")).toBe(changed);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(test.fetchMock).not.toHaveBeenCalled(); noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not clean a newly observed source after its callback changes the account", async () => {
    const test = fixture(); const session = new LivePumpSession(test.options);
    test.submitter.observeStreamedPart.mockImplementationOnce(() => test.changeAccount());
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false });
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(readLivePumpState(test.statePath)?.submissionAccount).toEqual(test.account);
    retained(test);
  });

  it("independently rejects a changed case before observed replay (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["capability", "login"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(); await seed(test, "observed"); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    if (kind === "login") writeLogin(test.cookiesPath, "account-secondary");
    else {
      const other = join(test.root, "other.json"); writeLogin(other, "account-secondary");
      test.submitter.accountIdentity.mockReturnValue(readLivePumpAccountIdentity(other, targetId));
    }
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not reinitialize or overwrite case durable binding after the first persist (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["removed", "substituted", "malformed", "target", "room", "created-at", "missing-wal", "corrupt-wal"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
      const test = fixture(); const session = new LivePumpSession(test.options);
      expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
      const state = readLivePumpState(test.statePath)!;
      if (kind === "removed") delete state.submissionAccount;
      if (kind === "substituted") state.submissionAccount = { ...test.account, accountHash: "0".repeat(64) };
      if (kind === "malformed") state.submissionAccount = { ...test.account, accountHash: "malformed" };
      if (kind === "target") state.submissionAccount = { ...test.account, targetId: "different-target" };
      if (kind === "room") state.room = "different-room";
      if (kind === "created-at") state.createdAt += 1;
      writeLivePumpState(test.statePath, state);
      if (kind === "missing-wal") rmSync(test.statePath);
      if (kind === "corrupt-wal") writeFileSync(test.statePath, "not-json");
      const bytes = () => existsSync(test.statePath) ? readFileSync(test.statePath, "utf8") : undefined;
      const before = bytes();
      expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
      const log = vi.mocked(test.options.log!); log.mockClear();
      expect(() => session.markDeliveryDeferred()).not.toThrow();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("⚠️"));
      expect(session.snapshot().deliveryDeferred).toBe(true);
      expect(bytes()).toBe(before); expect(session.snapshot().submissionAccount).toEqual(test.account);
      expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      noPublication(test); retained(test);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects top-level-only account substitution across restart for case rows (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async proof => {
    const test = fixture(); const state = await seed(test, proof);
    test.changeAccount();
    state.submissionAccount = readLivePumpAccountIdentity(test.cookiesPath, targetId);
    writeLivePumpState(test.statePath, state); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(readLivePumpState(test.statePath)?.parts[0]?.submissionAccount).toEqual(test.account);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds a missing $row account marker on an actual $proof publication (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { proof: "accepted", row: "pending" }, { proof: "accepted", row: "part" }, { proof: "observed", row: "part" },
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ proof, row }) => {
    const test = fixture(); const state = await seed(test, proof);
    if (row === "pending") delete state.pending!.submissionAccount;
    else delete state.parts[0]!.submissionAccount;
    writeLivePumpState(test.statePath, state); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects account drift on a persisted case part while top-level binding remains intact (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async proof => {
    const test = fixture(); const state = await seed(test, proof);
    state.parts[0]!.submissionAccount = { ...test.account, accountHash: "0".repeat(64) };
    writeLivePumpState(test.statePath, state); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession(test.options);
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not downgrade persisted part binding when top-level binding and the opt-in are removed", async () => {
    const test = fixture(); const state = await seed(test, "observed"); delete state.submissionAccount;
    writeLivePumpState(test.statePath, state); const before = readFileSync(test.statePath, "utf8");
    const session = new LivePumpSession({ ...test.options, requireAccountBinding: false });
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false, needsManual: true });
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(readLivePumpState(test.statePath)?.parts[0]?.submissionAccount).toEqual(test.account);
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    noPublication(test); retained(test);
  });
});
