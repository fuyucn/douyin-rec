import { afterEach, describe, expect, it, vi } from "vitest";
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { livePumpStatePath, readLivePumpAccountIdentity, readLivePumpState, writeLivePumpState,
  type LivePumpState } from "@drec/zero-upload";
import { buildLivePumpSubmitter } from "./live-pump-submitter.js";

const roots: string[] = [];
const archive = { bvid: "bound-append-archive", aid: 7 };
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(complete => { resolve = complete; });
  return { promise, resolve };
}
function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bound-append-owner-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [
    { name: "DedeUserID", value: "account-primary" }, { name: "SESSDATA", value: "synthetic-session" },
    { name: "bili_jct", value: "synthetic-csrf" },
  ] } }));
  const account = readLivePumpAccountIdentity(cookiesPath, "bilibili-upos");
  function part(index: number): LivePumpState["parts"][number] {
    const spoolPath = join(root, "part-" + index + ".ts");
    writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
    return { submissionAccount: { ...account }, index, spoolPath, filename: "part-" + index + ".ts",
      stem: "bound-native-" + index, title: "P" + (index + 1), bytes: 4, durationSec: 1,
      confirmed: false, sealed: true, validated: true, sourceFp: fingerprint(spoolPath) };
  }
  const first = { ...part(0), confirmed: true, proof: "observed" as const,
    nativeKey: "bound-native-0", observedAt: 1_000 };
  const next = part(1);
  const state: LivePumpState = { schemaVersion: 1, submissionProofVersion: 1, submissionAccount: account,
    room: "bound-room", createdAt: 1_000, updatedAt: 1_000, title: "bound-title", tid: 21, tag: "test",
    private: true, ...archive, parts: [first, next], pending: {
      submissionAccount: { ...account }, kind: "append", submissionState: "intent", partIndex: next.index,
      stem: next.stem, spoolPath: next.spoolPath, title: next.title, bytes: next.bytes,
      durationSec: next.durationSec, sourceFp: next.sourceFp,
    } };
  const statePath = livePumpStatePath(root, state.room); writeLivePumpState(statePath, state);
  const entered = deferred<void>(); const release = deferred<void>();
  const posts: unknown[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    expect(new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined)).get("cookie"))
      .toContain("DedeUserID=account-primary");
    if (url.pathname === "/x/vupre/web/archive/view") {
      expect(init?.method ?? "GET").toBe("GET");
      entered.resolve(); await release.promise;
      return Response.json({ code: 0, data: {
        archive: { ...archive, title: state.title, tid: state.tid, is_only_self: 1 },
        videos: [{ cid: 1, filename: first.stem, title: first.title },
          ...(posts.length ? [{ cid: 2, filename: next.stem, title: next.title }] : [])],
      } });
    }
    if (url.pathname === "/x/vu/web/edit") {
      expect(init?.method).toBe("POST"); posts.push(JSON.parse(String(init?.body)));
      return Response.json({ code: 0, data: archive });
    }
    throw new Error("unexpected bound append request");
  });
  vi.stubGlobal("fetch", fetchMock);
  const sleep = vi.fn(async () => {});
  const submitter = buildLivePumpSubmitter({ cookiesPath, spoolDir: root, pumpRoom: state.room, sleep, log: vi.fn() });
  const append = () => submitter.appendStreamedPart({ account: { ...account },
    ref: { targetId: account.targetId, id: archive.bvid }, name: next.stem, title: next.title,
    size: next.bytes, mustContain: [first.stem] });
  return { cookiesPath, account, state, statePath, first, next, part, entered, release, posts, fetchMock, sleep, submitter, append };
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture) {
  for (const row of test.state.parts) for (const path of [row.spoolPath, row.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(fingerprint(path)).toEqual(row.sourceFp);
  }
}

describe("default bound live-pump append dispatch ownership", () => {
  it("does not dispatch edit POST after case changes during the archive GET (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["account", "missing-account", "room", "created-at"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
      const test = fixture(); const cookies = readFileSync(test.cookiesPath, "utf8");
      expect(test.submitter.accountIdentity?.()).toEqual(test.account);
      const result = test.append(); await test.entered.promise;
      const changed = readLivePumpState(test.statePath)!;
      if (kind === "account") changed.submissionAccount = { ...test.account, accountHash: "0".repeat(64) };
      if (kind === "missing-account") delete changed.submissionAccount;
      if (kind === "room") changed.room = "new-owner-room";
      if (kind === "created-at") changed.createdAt += 1;
      writeLivePumpState(test.statePath, changed); const newer = readFileSync(test.statePath, "utf8");
      const assertion = expect(result).rejects.toThrow(); test.release.resolve(); await assertion;
      expect(test.fetchMock).toHaveBeenCalledTimes(1);
      expect(test.posts).toEqual([]); expect(test.sleep).not.toHaveBeenCalled();
      expect(readFileSync(test.statePath, "utf8")).toBe(newer);
      expect(readLivePumpState(test.statePath)?.pending).toEqual(test.state.pending);
      expect(readLivePumpState(test.statePath)?.parts).toEqual(test.state.parts);
      expect(readFileSync(test.cookiesPath, "utf8")).toBe(cookies);
      expect(readLivePumpAccountIdentity(test.cookiesPath, test.account.targetId)).toEqual(test.account);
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

  it("permits a correctly bound concurrent capture row without freezing the whole inventory", async () => {
    const test = fixture(); const result = test.append(); await test.entered.promise;
    const extra = test.part(2);
    writeLivePumpState(test.statePath, { ...test.state, parts: [...test.state.parts, extra] });
    const newer = readFileSync(test.statePath, "utf8"); test.release.resolve();
    await expect(result).resolves.toEqual({ confirmed: [2], accepted: [] });
    expect(test.fetchMock).toHaveBeenCalledTimes(3); expect(test.posts).toHaveLength(1);
    expect(test.posts).toEqual([expect.objectContaining({ aid: archive.aid, videos: [
      expect.objectContaining({ filename: test.first.stem }), expect.objectContaining({ filename: test.next.stem }),
    ] })]);
    expect(test.sleep).not.toHaveBeenCalled(); expect(readFileSync(test.statePath, "utf8")).toBe(newer);
    expect(readLivePumpState(test.statePath)?.parts).toEqual([...test.state.parts, extra]);
    expect(readLivePumpState(test.statePath)?.pending).toEqual(test.state.pending);
    retained(test);
    for (const path of [extra.spoolPath, extra.spoolPath + ".alias"]) {
      expect(readFileSync(path, "utf8")).toBe("data"); expect(fingerprint(path)).toEqual(extra.sourceFp);
    }
  });
});
