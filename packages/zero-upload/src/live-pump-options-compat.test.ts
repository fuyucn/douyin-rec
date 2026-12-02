import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { fingerprintLivePumpSource, livePumpStatePath, readLivePumpState } from "./live-pump-state.js";

const roots: string[] = [];
const targetId = "bilibili-upos";
const archive = { bvid: "mutable-options-archive", aid: 7 };
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
function fixture(bound: boolean, visible = true) {
  const root = mkdtempSync(join(tmpdir(), "live-options-compat-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json"); writeLogin(cookiesPath);
  const account = readLivePumpAccountIdentity(cookiesPath, targetId);
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const sourceFp = fingerprintLivePumpSource(spoolPath);
  const input = { index: 0, spoolPath, stem: "mutable-options-native", title: "P1", bytes: 4, durationSec: 1 };
  const response = (observed = true) => Response.json({ code: 0, data: {
    archive: { ...archive, title: "mutable-options-title", tid: 21 },
    videos: [{ cid: 10, filename: observed ? input.stem : "another-native" }],
  } });
  const fetchMock = vi.fn<typeof fetch>(async () => response(visible));
  const makeSubmitter = () => ({
    accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted",
    }),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter);
  const submitter = makeSubmitter();
  const options: LivePumpSessionOpts = { cookiesPath, room: "mutable-options-room", spoolDir: root,
    title: "mutable-options-title", tid: 21, tag: "test", fetchImpl: fetchMock, submitter,
    requireAccountBinding: bound, cleanupConfirmedSpool: false, log: vi.fn(), sleep: vi.fn(async () => {}) };
  return { cookiesPath, account, input, sourceFp, response, fetchMock, makeSubmitter, submitter, options,
    statePath: livePumpStatePath(root, options.room) };
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture) {
  for (const path of [test.input.spoolPath, test.input.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(fingerprintLivePumpSource(path)).toEqual(test.sourceFp);
  }
}

describe("live session mutable options compatibility", () => {
  it("uses late submitter and cleanup options for an observed repeat, bound=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async bound => {
    const test = fixture(bound); const session = new LivePumpSession(test.options);
    expect(await session.submitPart(test.input)).toMatchObject({ ok: true, ...archive });
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).toHaveBeenCalledTimes(1); retained(test);
    const before = readFileSync(test.statePath, "utf8");
    expect(readLivePumpState(test.statePath)?.parts[0]).toMatchObject({ proof: "observed", sourceFp: test.sourceFp });
    test.submitter.ensureStreamedArchive.mockClear(); test.submitter.observeStreamedPart.mockClear(); test.fetchMock.mockClear();
    const replacement = test.makeSubmitter();
    replacement.observeStreamedPart.mockImplementation(() => retained(test));
    test.options.submitter = replacement; test.options.cleanupConfirmedSpool = true;
    expect(await session.submitPart(test.input)).toMatchObject({ ok: true, ...archive });
    const expectedObservation = {
      ...(bound ? { account: test.account } : {}), ref: { targetId, id: archive.bvid }, name: test.input.stem,
    };
    expect(replacement.observeStreamedPart).toHaveBeenCalledTimes(2);
    expect(replacement.observeStreamedPart).toHaveBeenCalledWith(expectedObservation);
    expect(replacement.observeStreamedPart).toHaveBeenNthCalledWith(1, expectedObservation);
    expect(replacement.observeStreamedPart).toHaveBeenNthCalledWith(2, expectedObservation);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(replacement.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(replacement.appendStreamedPart).not.toHaveBeenCalled(); expect(replacement.verify).not.toHaveBeenCalled();
    expect(test.fetchMock).not.toHaveBeenCalled(); expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
    expect(fingerprintLivePumpSource(test.input.spoolPath + ".alias")).toEqual(test.sourceFp);
    expect(readFileSync(test.statePath, "utf8")).toBe(before);
    expect(readLivePumpState(test.statePath)?.submissionAccount).toEqual(bound ? test.account : undefined);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("uses a replacement recovery fetch while retaining account checks and permitting a later valid recovery", async () => {
    const test = fixture(true, false); const session = new LivePumpSession(test.options);
    expect(await session.submitPart(test.input)).toMatchObject({ ok: false });
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    const accepted = readLivePumpState(test.statePath)!;
    expect(accepted).toMatchObject({ submissionAccount: test.account,
      pending: { submissionState: "accepted", submissionAccount: test.account },
      parts: [{ confirmed: false, proof: "accepted", sourceFp: test.sourceFp }] });
    const before = readFileSync(test.statePath, "utf8");
    test.submitter.ensureStreamedArchive.mockClear(); test.submitter.observeStreamedPart.mockClear(); test.fetchMock.mockClear();
    const entered = deferred<void>(); const release = deferred<void>();
    const replacement = vi.fn<typeof fetch>(async (_request, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      expect(new Headers(init?.headers).get("cookie")).toContain(["DedeUserID", "account-primary"].join("="));
      entered.resolve(); await release.promise; return test.response();
    });
    test.options.fetchImpl = replacement;
    const recovering = session.recover();
    await Promise.race([entered.promise, recovering.then(() => { throw new Error("replacement fetch was not dispatched"); })]);
    writeLogin(test.cookiesPath, "account-secondary");
    test.submitter.accountIdentity.mockReturnValue(readLivePumpAccountIdentity(test.cookiesPath, targetId));
    release.resolve(); expect(await recovering).toMatchObject({ ok: false });
    expect(replacement).toHaveBeenCalledTimes(1); expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(before); retained(test);
    writeLogin(test.cookiesPath); test.submitter.accountIdentity.mockReturnValue({ ...test.account });
    test.submitter.observeStreamedPart.mockImplementation(() => retained(test));
    test.options.cleanupConfirmedSpool = true;
    expect(await session.recover()).toEqual({ ok: true });
    expect(replacement).toHaveBeenCalledTimes(2); expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.submitter.verify).not.toHaveBeenCalled();
    const expectedObservation = { account: test.account, ref: { targetId, id: archive.bvid }, name: test.input.stem };
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(2);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith(expectedObservation);
    expect(test.submitter.observeStreamedPart).toHaveBeenNthCalledWith(1, expectedObservation);
    expect(test.submitter.observeStreamedPart).toHaveBeenNthCalledWith(2, expectedObservation);
    const observed = readLivePumpState(test.statePath)!;
    expect(observed.submissionAccount).toEqual(test.account); expect(observed.pending).toBeUndefined();
    expect(observed.parts[0]).toMatchObject({ proof: "observed", confirmed: true,
      submissionAccount: test.account, nativeKey: test.input.stem, sourceFp: test.sourceFp });
    expect(existsSync(test.input.spoolPath)).toBe(false);
    expect(readFileSync(test.input.spoolPath + ".alias", "utf8")).toBe("data");
    expect(fingerprintLivePumpSource(test.input.spoolPath + ".alias")).toEqual(test.sourceFp);
  });
});
