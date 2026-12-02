import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { isLivePumpPartObserved, livePumpStatePath, LivePumpSession, readLivePumpState, writeLivePumpState, type LivePumpSessionOpts, type LivePumpState } from "./live-pump.js";

type Pending = NonNullable<LivePumpState["pending"]>;
type BindingCase = {
  name: string;
  archive: Pick<LivePumpState, "bvid" | "aid">;
  accepted: Pick<Pending, "acceptedBvid" | "acceptedAid">;
  kind?: Pending["kind"];
  submissionState?: Pending["submissionState"];
  legacy?: boolean;
};

const archive = { bvid: "binding-archive", aid: 7 };
const accepted = { acceptedBvid: archive.bvid, acceptedAid: archive.aid };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function sourceFingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}

function fixture(binding: BindingCase, withFingerprint = true) {
  const root = mkdtempSync(join(tmpdir(), "live-accepted-binding-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts");
  const aliasPath = join(root, "part-alias.ts");
  writeFileSync(spoolPath, "data");
  linkSync(spoolPath, aliasPath);
  const sourceFp = sourceFingerprint(spoolPath);
  const statePath = livePumpStatePath(root, "binding-room");
  const state: LivePumpState = {
    schemaVersion: 1, ...(binding.legacy ? {} : { submissionProofVersion: 1 as const }),
    room: "binding-room", createdAt: Date.now(), title: "binding-title", tid: 21, tag: "test", private: true,
    ...binding.archive,
    parts: [{
      index: 0, spoolPath, filename: "part.ts", stem: "native-binding", title: "P1", bytes: 4,
      durationSec: 1, confirmed: false, sealed: true, ...(withFingerprint ? { sourceFp } : {}),
    }],
    pending: {
      kind: binding.kind ?? "append", stem: "native-binding", partIndex: 0, title: "P1", bytes: 4,
      durationSec: 1, spoolPath, ...(withFingerprint ? { sourceFp } : {}), ...binding.accepted,
      submissionState: binding.submissionState ?? (binding.legacy ? undefined : "accepted"),
    },
    updatedAt: Date.now(),
  };
  writeLivePumpState(statePath, state);
  const posts = vi.fn();
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if ((init?.method ?? "GET") !== "GET") {
      posts(url.pathname);
      return Response.json({ code: 0, data: archive });
    }
    if (url.pathname === "/x/web/archives") {
      return Response.json({ code: 0, data: { archives: [{ ...archive, title: state.title }] } });
    }
    if (url.pathname.endsWith("/archive/view")) {
      return Response.json({ code: 0, data: {
        archive: { ...archive, ...binding.archive, title: state.title, tid: 21 }, videos: [{ filename: "native-binding" }],
      } });
    }
    return Response.json({ code: 1 }, { status: 500 });
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = {
    cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test",
    fetchImpl: fetchMock as unknown as typeof fetch, submitter, log: () => {},
  };
  return { statePath, spoolPath, aliasPath, sourceFp, posts, fetchMock, submitter, options, session: new LivePumpSession(options) };
}

function expectNoPublication(test: ReturnType<typeof fixture>) {
  expect(test.posts).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
}

const rejected: BindingCase[] = [
  { name: "conflicting accepted bvid with equal aid", archive: { ...archive, bvid: "other-archive" }, accepted },
  { name: "conflicting accepted aid with equal bvid", archive: { ...archive, aid: 8 }, accepted },
  { name: "missing current bvid despite current aid", archive: { aid: 7 }, accepted: { acceptedBvid: archive.bvid } },
  { name: "missing current aid despite current bvid", archive: { bvid: archive.bvid }, accepted: { acceptedAid: 7 } },
  { name: "missing current create binding", archive: {}, accepted, kind: "create" },
  { name: "intent retaining conflicting accepted bvid", archive: { ...archive, bvid: "other-archive" }, accepted, kind: "create", submissionState: "intent" },
  { name: "intent retaining conflicting accepted aid", archive: { ...archive, aid: 8 }, accepted, submissionState: "intent" },
  { name: "present empty accepted bvid", archive, accepted: { acceptedBvid: "" } },
  { name: "intent retaining whitespace accepted bvid", archive, accepted: { acceptedBvid: " " }, kind: "create", submissionState: "intent" },
  { name: "intent retaining zero accepted aid", archive, accepted: { acceptedAid: 0 }, submissionState: "intent" },
  { name: "present fractional accepted aid", archive, accepted: { acceptedAid: 7.5 }, kind: "create" },
  { name: "present non-string accepted bvid", archive, accepted: { acceptedBvid: 7 as unknown as string } },
  { name: "unsafe accepted aid even when current aid agrees", archive: { ...archive, aid: Number.MAX_SAFE_INTEGER + 1 }, accepted: { acceptedAid: Number.MAX_SAFE_INTEGER + 1 } },
];

const compatible: BindingCase[] = [
  { name: "equal bvid and aid", archive, accepted },
  { name: "legacy bvid-only binding", archive: { bvid: archive.bvid }, accepted: { acceptedBvid: archive.bvid }, kind: "create", legacy: true },
  { name: "legacy aid-only binding", archive: { aid: 7 }, accepted: { acceptedAid: 7 }, legacy: true },
  { name: "legacy append without accepted refs", archive, accepted: {}, legacy: true },
  { name: "legacy create discovery without accepted refs", archive: {}, accepted: {}, kind: "create", legacy: true },
  { name: "intent retaining equal accepted refs", archive, accepted, kind: "create", submissionState: "intent" },
];

describe("live-pump accepted archive binding", () => {
  it("holds $name without queries or rewriting intent, including restart (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (rejected).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (binding) => {
    const test = fixture(binding);
    const durable = readFileSync(test.statePath, "utf8");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = attempt === 0 ? test.session : new LivePumpSession(test.options);
      const owner = session.snapshot();
      expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
      expect(session.snapshot()).toEqual(owner);
      expect(readFileSync(test.statePath, "utf8")).toBe(durable);
      expect(test.fetchMock).not.toHaveBeenCalled();
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      expectNoPublication(test);
      for (const path of [test.spoolPath, test.aliasPath]) {
        expect(readFileSync(path, "utf8")).toBe("data");
        expect(sourceFingerprint(path)).toEqual(test.sourceFp);
      }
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

  it("recovers $name through a real member read and retains cleanup compatibility (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (compatible).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (binding) => {
    const test = fixture(binding);
    expect(await test.session.recover()).toEqual({ ok: true });
    const discovery = !binding.archive.bvid && binding.archive.aid === undefined;
    expect(test.fetchMock).toHaveBeenCalledTimes(discovery ? 3 : 1);
    expect(test.fetchMock.mock.calls.some(([input]) => String(input).includes("/archive/view?"))).toBe(true);
    const saved = readLivePumpState(test.statePath)!;
    expect(saved).toMatchObject({ ...archive, parts: [{ sourceFp: test.sourceFp, nativeKey: "native-binding" }] });
    expect(saved.pending).toBeUndefined();
    expect(isLivePumpPartObserved(saved.parts[0]!)).toBe(true);
    expect(saved.submissionProofVersion).toBe(binding.legacy ? undefined : 1);
    expect(test.session.snapshot().parts).toEqual(saved.parts);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(2);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({
      ref: { targetId: "bilibili-upos", id: archive.bvid }, name: "native-binding",
    });
    expectNoPublication(test);
    expect(existsSync(test.spoolPath)).toBe(false);
    expect(readFileSync(test.aliasPath, "utf8")).toBe("data");
    expect(sourceFingerprint(test.aliasPath)).toEqual(test.sourceFp);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("recovers matching legacy ACK refs without inventing a missing source fingerprint or deleting the source", async () => {
    const test = fixture({ name: "missing fingerprint", archive, accepted, legacy: true }, false);
    expect(await test.session.recover()).toEqual({ ok: true });
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    const saved = readLivePumpState(test.statePath)!;
    expect(saved.pending).toBeUndefined();
    expect(saved.submissionProofVersion).toBeUndefined();
    expect(isLivePumpPartObserved(saved.parts[0]!)).toBe(true);
    expect(saved.parts[0]?.sourceFp).toBeUndefined();
    expect(test.session.snapshot().parts[0]?.sourceFp).toBeUndefined();
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(1);
    expectNoPublication(test);
    for (const path of [test.spoolPath, test.aliasPath]) {
      expect(readFileSync(path, "utf8")).toBe("data");
      expect(sourceFingerprint(path)).toEqual(test.sourceFp);
    }
  });
});
