import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import {
  appendConfirmedJournal, confirmLivePumpPart, isLivePumpPartObserved,
  livePumpHasUnconfirmed, livePumpStatePath, LivePumpSession, readLivePumpState,
  requiresLivePumpProof, writeLivePumpState, type LivePumpSessionOpts, type LivePumpState,
} from "./live-pump.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function sourceFingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-proof-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const spoolPath = join(root, "part.ts");
  writeFileSync(spoolPath, "data");
  const input = { index: 0, spoolPath, stem: "native-part", title: "P1", bytes: 4, durationSec: 1 };
  const statePath = livePumpStatePath(root, "test-room");
  let visible = false;
  let archiveId = "test-archive";
  const writes = vi.fn();
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    if (init?.method === "POST") {
      writes(path, readLivePumpState(statePath));
      return Response.json({ code: 0, data: { aid: 7, bvid: "test-archive" } });
    }
    return Response.json({ code: 0, data: {
      archive: { aid: 7, bvid: archiveId, title: "test", tid: 21 },
      videos: [{ filename: visible ? input.stem : "another-part" }],
    } });
  }) as unknown as typeof fetch;
  const options = { room: "test-room", spoolDir: root, cookiesPath, title: "test", tid: 21, tag: "test", fetchImpl, log: () => {} };
  return { root, statePath, spoolPath, input, options, writes,
    show: (id = "test-archive") => { visible = true; archiveId = id; } };
}

async function observedFixture() {
  const test = fixture();
  const timestamp = new Date(1_700_000_000_000);
  utimesSync(test.spoolPath, timestamp, timestamp);
  test.show();
  const options: LivePumpSessionOpts = { ...test.options, cleanupConfirmedSpool: false };
  const session = new LivePumpSession(options);
  expect(await session.submitPart(test.input)).toMatchObject({ ok: true, bvid: "test-archive", aid: 7 });
  expect(test.writes).toHaveBeenCalledTimes(1);
  const originalState = readLivePumpState(test.statePath)!;
  expect(originalState.parts).toHaveLength(1);
  expect(isLivePumpPartObserved(originalState.parts[0]!)).toBe(true);
  expect(originalState.parts[0]?.sourceFp).toEqual(sourceFingerprint(test.spoolPath));
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: "test-archive" }, reused: false, partProof: "observed",
    }),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>().mockResolvedValue({ confirmed: [1], accepted: [] }),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>().mockResolvedValue({ ok: true, observedParts: 1 }),
  } satisfies PartSubmitter;
  options.submitter = submitter;
  options.cleanupConfirmedSpool = true;
  test.writes.mockClear();
  return { ...test, options, session, submitter, originalState };
}

function expectNoPublication(test: Awaited<ReturnType<typeof observedFixture>>) {
  expect(test.writes).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
}

function snapshotSources(...paths: string[]) {
  return [...new Set(paths)].map(path => ({ path, content: readFileSync(path, "utf8"), sourceFp: sourceFingerprint(path) }));
}

function expectSourcesUnchanged(sources: ReturnType<typeof snapshotSources>) {
  for (const source of sources) {
    expect(readFileSync(source.path, "utf8")).toBe(source.content);
    expect(sourceFingerprint(source.path)).toEqual(source.sourceFp);
  }
}

describe("live publication proof", () => {
  it("preserves case state and refuses to initialize a fresh archive (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["corrupt", "future-proof-version"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((kind) => {
    const test = fixture();
    const state = new LivePumpSession(test.options).snapshot();
    const original = kind === "corrupt" ? "{unfinished upload state" : JSON.stringify({ ...state, submissionProofVersion: 2 });
    writeFileSync(test.statePath, original);
    expect(readLivePumpState(test.statePath)).toBeNull();
    expect(() => new LivePumpSession(test.options)).toThrow(/unreadable|incompatible/);
    expect(readFileSync(test.statePath, "utf8")).toBe(original);
    expect(readdirSync(test.root).filter((name) => name.includes(".archived"))).toEqual([]);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("data");
    expect(test.writes).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains observed sources without an archive identity and refuses another POST", async () => {
    const test = fixture();
    test.show();
    expect((await new LivePumpSession({ ...test.options, cleanupConfirmedSpool: false }).submitPart(test.input)).ok).toBe(true);
    const state = readLivePumpState(test.statePath)!;
    expect(isLivePumpPartObserved(state.parts[0]!)).toBe(true);
    expect(state.parts[0]?.sourceFp).toEqual(sourceFingerprint(test.spoolPath));
    delete state.bvid;
    delete state.aid;
    writeLivePumpState(test.statePath, state);
    const original = readFileSync(test.statePath, "utf8");
    test.writes.mockClear();
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.recover()).ok).toBe(true);
    await expect(resumed.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true, error: expect.stringContaining("archive identity is missing") });
    expect(test.writes).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(original);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("data");
  });

  it("refuses to bind an observed native key to a different local part and retains both sources", async () => {
    const test = fixture();
    test.show();
    expect((await new LivePumpSession({ ...test.options, cleanupConfirmedSpool: false }).submitPart(test.input)).ok).toBe(true);
    const successorPath = join(test.root, "successor.ts");
    writeFileSync(successorPath, "next");
    const original = readFileSync(test.statePath, "utf8");
    test.writes.mockClear();
    const resumed = new LivePumpSession(test.options);
    await expect(resumed.submitPart({ ...test.input, index: 1, spoolPath: successorPath })).resolves.toMatchObject({
      ok: false, needsManual: true, error: expect.stringContaining("already bound to another local part"),
    });
    expect(test.writes).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(original);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("data");
    expect(readFileSync(successorPath, "utf8")).toBe("next");
  });

  it("holds malformed observed rows without replaying or spinning recovery forever", async () => {
    const test = fixture();
    await new LivePumpSession(test.options).submitPart(test.input);
    const state = readLivePumpState(test.statePath)!;
    delete state.pending;
    Object.assign(state.parts[0]!, { confirmed: true, proof: "observed", nativeKey: "wrong-key", observedAt: 1 });
    writeLivePumpState(test.statePath, state);
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.resubmitAllUnconfirmed()).ok).toBe(false);
    expect((await resumed.submitPart(test.input)).ok).toBe(false);
    expect(existsSync(test.spoolPath)).toBe(true);
    expect(test.writes).toHaveBeenCalledTimes(1);
  });
  it("rejects a different archive even when the exact native key is present", async () => {
    const test = fixture();
    const session = new LivePumpSession(test.options);
    await session.submitPart(test.input);
    test.show("different-archive");
    expect(await session.recover()).toMatchObject({ ok: false, needsManual: true });
    expect(readLivePumpState(test.statePath)!.pending).toBeDefined();
    expect(existsSync(test.spoolPath)).toBe(true);
    expect(test.writes).toHaveBeenCalledTimes(1);
  });
  it("persists the source fingerprint before POST and retains it across accepted restart", async () => {
    const test = fixture();
    const sourceFp = sourceFingerprint(test.spoolPath);
    const session = new LivePumpSession(test.options);
    expect((await session.submitPart(test.input)).ok).toBe(false);
    expect(test.writes).toHaveBeenCalledWith("/x/vu/web/add/v3", expect.objectContaining({
      pending: expect.objectContaining({ submissionState: "intent", stem: test.input.stem, sourceFp }),
    }));
    const accepted = readLivePumpState(test.statePath)!;
    expect(accepted.pending).toMatchObject({ submissionState: "accepted", stem: test.input.stem, sourceFp });
    expect(accepted.parts[0]).toMatchObject({ confirmed: false, proof: "accepted", sourceFp });
    expect((await session.submitPart(test.input)).ok).toBe(false);
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.recover()).ok).toBe(false);
    expect(readLivePumpState(test.statePath)!.pending?.sourceFp).toEqual(sourceFp);
    expect(readLivePumpState(test.statePath)!.parts[0]?.sourceFp).toEqual(sourceFp);
    expect(test.writes).toHaveBeenCalledTimes(1);
    expect(existsSync(test.spoolPath)).toBe(true);
    test.show();
    expect((await resumed.recover()).ok).toBe(true);
    expect(isLivePumpPartObserved(readLivePumpState(test.statePath)!.parts[0]!)).toBe(true);
    expect(readLivePumpState(test.statePath)!.parts[0]?.sourceFp).toEqual(sourceFp);
    expect(existsSync(test.spoolPath)).toBe(false);
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("restores observation, not upload, for an accepted row whose pending projection is absent", async () => {
    const test = fixture();
    const sourceFp = sourceFingerprint(test.spoolPath);
    expect((await new LivePumpSession(test.options).submitPart(test.input)).ok).toBe(false);
    const state = readLivePumpState(test.statePath)!;
    expect(state.parts[0]?.sourceFp).toEqual(sourceFp);
    delete state.pending;
    writeLivePumpState(test.statePath, state);
    writeFileSync(test.spoolPath, "changed source");
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.resubmitUnconfirmedPart()).ok).toBe(false);
    expect(readLivePumpState(test.statePath)!.pending).toMatchObject({ submissionState: "accepted", sourceFp });
    test.show();
    expect((await resumed.recover()).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toEqual(sourceFp);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("changed source");
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("retains a same-path replacement with equal size and mtime but a different inode", async () => {
    const test = fixture();
    const timestamp = new Date(1_700_000_000_000);
    utimesSync(test.spoolPath, timestamp, timestamp);
    const sourceFp = sourceFingerprint(test.spoolPath);
    expect((await new LivePumpSession(test.options).submitPart(test.input)).ok).toBe(false);
    const replacementPath = join(test.root, "replacement.ts");
    writeFileSync(replacementPath, "swap");
    utimesSync(replacementPath, timestamp, timestamp);
    renameSync(replacementPath, test.spoolPath);
    const replacementFp = sourceFingerprint(test.spoolPath);
    expect(replacementFp).toMatchObject({ size: sourceFp.size, mtimeMs: sourceFp.mtimeMs, dev: sourceFp.dev });
    expect(replacementFp.ino).not.toBe(sourceFp.ino);
    test.show();
    expect((await new LivePumpSession(test.options).recover()).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toEqual(sourceFp);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("swap");
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("retains the source when its case changes after submission (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["content", "mtime"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const test = fixture();
    const sourceFp = sourceFingerprint(test.spoolPath);
    expect((await new LivePumpSession(test.options).submitPart(test.input)).ok).toBe(false);
    if (change === "content") writeFileSync(test.spoolPath, "edit");
    const changedTime = new Date(sourceFp.mtimeMs + 10_000);
    utimesSync(test.spoolPath, changedTime, changedTime);
    const changedFp = sourceFingerprint(test.spoolPath);
    expect(changedFp).toMatchObject({ size: sourceFp.size, dev: sourceFp.dev, ino: sourceFp.ino });
    expect(changedFp.mtimeMs).not.toBe(sourceFp.mtimeMs);
    test.show();
    expect((await new LivePumpSession(test.options).recover()).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toEqual(sourceFp);
    expect(readFileSync(test.spoolPath, "utf8")).toBe(change === "content" ? "edit" : "data");
    expect(test.writes).toHaveBeenCalledTimes(1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("never invents a missing historical source fingerprint for an observed row", async () => {
    const test = fixture();
    test.show();
    expect((await new LivePumpSession({ ...test.options, cleanupConfirmedSpool: false }).submitPart(test.input)).ok).toBe(true);
    const state = readLivePumpState(test.statePath)!;
    delete state.submissionProofVersion;
    delete state.parts[0]!.sourceFp;
    writeLivePumpState(test.statePath, state);
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.recover()).ok).toBe(true);
    expect((await resumed.submitPart(test.input)).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toBeUndefined();
    expect(resumed.snapshot().parts[0]?.sourceFp).toBeUndefined();
    expect(readFileSync(test.spoolPath, "utf8")).toBe("data");
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("does not recapture a missing fingerprint when reconstructing historical accepted intent", async () => {
    const test = fixture();
    expect((await new LivePumpSession(test.options).submitPart(test.input)).ok).toBe(false);
    const state = readLivePumpState(test.statePath)!;
    delete state.pending;
    delete state.parts[0]!.sourceFp;
    writeLivePumpState(test.statePath, state);
    const resumed = new LivePumpSession(test.options);
    expect((await resumed.recover()).ok).toBe(false);
    expect(readLivePumpState(test.statePath)!.pending?.submissionState).toBe("accepted");
    expect(readLivePumpState(test.statePath)!.pending?.sourceFp).toBeUndefined();
    test.show();
    expect((await resumed.recover()).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toBeUndefined();
    expect(readFileSync(test.spoolPath, "utf8")).toBe("data");
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("retains a substituted spool symlink and leaves its target intact", async () => {
    const test = fixture();
    const sourceFp = sourceFingerprint(test.spoolPath);
    expect((await new LivePumpSession(test.options).submitPart(test.input)).ok).toBe(false);
    const originalPath = join(test.root, "original.ts");
    const targetPath = join(test.root, "target.ts");
    renameSync(test.spoolPath, originalPath);
    writeFileSync(targetPath, "next");
    symlinkSync(targetPath, test.spoolPath);
    test.show();
    expect((await new LivePumpSession(test.options).recover()).ok).toBe(true);
    const observed = readLivePumpState(test.statePath)!.parts[0]!;
    expect(isLivePumpPartObserved(observed)).toBe(true);
    expect(observed.sourceFp).toEqual(sourceFp);
    expect(lstatSync(test.spoolPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetPath, "utf8")).toBe("next");
    expect(readFileSync(originalPath, "utf8")).toBe("data");
    expect(test.writes).toHaveBeenCalledTimes(1);
  });

  it("never lets a legacy journal clear protected intent or authorize queue confirmation", async () => {
    const test = fixture();
    await new LivePumpSession(test.options).submitPart(test.input);
    const state = readLivePumpState(test.statePath)!;
    appendConfirmedJournal(test.statePath, { index: 0, bv: "test-archive", at: Date.now(), createdAt: state.createdAt });
    const resumed = new LivePumpSession(test.options);
    expect(livePumpHasUnconfirmed(test.statePath)).toBe(true);
    expect(resumed.snapshot().pending).toBeDefined();
    expect(confirmLivePumpPart(test.statePath, 0, "test-archive", { size: 4, mtimeMs: 1 }).ok).toBe(false);
    expect(existsSync(test.spoolPath)).toBe(true);
  });

  it("does not age protected unresolved work into a new archive", async () => {
    const test = fixture();
    await new LivePumpSession(test.options).submitPart(test.input);
    const state = readLivePumpState(test.statePath)!;
    state.updatedAt = 1;
    writeLivePumpState(test.statePath, state);
    const resumed = new LivePumpSession(test.options);
    expect(resumed.snapshot().createdAt).toBe(state.createdAt);
    expect(resumed.snapshot().pending?.stem).toBe(test.input.stem);
  });

  it("requires exact native identity and a positive observation timestamp", () => {
    const part: LivePumpState["parts"][number] = {
      index: 0, spoolPath: "unused", filename: "unused", stem: "one", title: "P1",
      bytes: 4, durationSec: 1, confirmed: true, proof: "observed", nativeKey: "two", observedAt: 1,
    };
    expect(isLivePumpPartObserved(part)).toBe(false);
    part.nativeKey = "one";
    part.observedAt = NaN;
    expect(isLivePumpPartObserved(part)).toBe(false);
    part.observedAt = 1;
    expect(isLivePumpPartObserved(part)).toBe(true);
    expect(requiresLivePumpProof({ parts: [part] } as LivePumpState)).toBe(true);
  });

  it("does not delete from in-memory confirmation when the durable state is unreadable", async () => {
    const test = fixture();
    test.show();
    const options = { ...test.options, cleanupConfirmedSpool: false };
    const session = new LivePumpSession(options);
    expect((await session.submitPart(test.input)).ok).toBe(true);
    options.cleanupConfirmedSpool = true;
    writeFileSync(test.spoolPath, "data");
    const persisted = readFileSync(test.statePath, "utf8");
    expect(persisted).toContain("observed");
    rmSync(test.statePath);
    mkdirSync(test.statePath);
    expect((await session.recover()).ok).toBe(true);
    expect(existsSync(test.spoolPath)).toBe(true);
  });
});

describe("observed local source binding", () => {
  it("holds a same-index repeat with different case across restart (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    "native stem", "source path", "hard-link alias", "bytes",
    "source size", "source mtime", "source inode",
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const test = await observedFixture();
    const aliasPath = join(test.root, "alias.ts");
    linkSync(test.spoolPath, aliasPath);
    const input = { ...test.input };
    const originalFp = test.originalState.parts[0]!.sourceFp!;
    if (change === "native stem") input.stem = "another-native-part";
    if (change === "source path") {
      input.spoolPath = join(test.root, "another.ts");
      writeFileSync(input.spoolPath, "data");
    }
    if (change === "hard-link alias") {
      input.spoolPath = aliasPath;
      expect(sourceFingerprint(aliasPath)).toEqual(originalFp);
    }
    if (change === "bytes") input.bytes += 1;
    if (change === "source size") writeFileSync(test.spoolPath, "longer");
    if (change === "source mtime") {
      writeFileSync(test.spoolPath, "edit");
      const changedTime = new Date(originalFp.mtimeMs + 10_000);
      utimesSync(test.spoolPath, changedTime, changedTime);
      expect(sourceFingerprint(test.spoolPath)).toMatchObject({ size: originalFp.size, dev: originalFp.dev, ino: originalFp.ino });
      expect(sourceFingerprint(test.spoolPath).mtimeMs).not.toBe(originalFp.mtimeMs);
    }
    if (change === "source inode") {
      const replacementPath = join(test.root, "replacement.ts");
      writeFileSync(replacementPath, "swap");
      const timestamp = new Date(originalFp.mtimeMs);
      utimesSync(replacementPath, timestamp, timestamp);
      renameSync(replacementPath, test.spoolPath);
      expect(sourceFingerprint(test.spoolPath)).toMatchObject({ size: originalFp.size, mtimeMs: originalFp.mtimeMs, dev: originalFp.dev });
      expect(sourceFingerprint(test.spoolPath).ino).not.toBe(originalFp.ino);
    }
    const sources = snapshotSources(test.spoolPath, aliasPath, input.spoolPath);
    const durable = readFileSync(test.statePath, "utf8");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = attempt === 0 ? test.session : new LivePumpSession(test.options);
      const owned = session.snapshot();
      await expect(session.submitPart(input)).resolves.toMatchObject({ ok: false, needsManual: true });
      expect(session.snapshot()).toEqual(owned);
    }
    expectNoPublication(test);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expectSourcesUnchanged(sources);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds case duplicate observed indexes before any success (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["identical", "different source and native key"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (change) => {
    const test = await observedFixture();
    const aliasPath = join(test.root, "alias.ts");
    linkSync(test.spoolPath, aliasPath);
    const state = readLivePumpState(test.statePath)!;
    const duplicate = { ...state.parts[0]! };
    if (change === "different source and native key")
      Object.assign(duplicate, { spoolPath: aliasPath, stem: "duplicate-native-part", nativeKey: "duplicate-native-part" });
    state.parts.push(duplicate);
    expect(state.parts.every(isLivePumpPartObserved)).toBe(true);
    writeLivePumpState(test.statePath, state);
    const durable = readFileSync(test.statePath, "utf8");
    const sources = snapshotSources(test.spoolPath, aliasPath);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resumed = new LivePumpSession(test.options);
      await expect(resumed.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
      expect(resumed.snapshot().parts).toEqual(state.parts);
    }
    expectNoPublication(test);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expectSourcesUnchanged(sources);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps an exact observed repeat idempotent with its source case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["present", "already deleted"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (source) => {
    const test = await observedFixture();
    const durable = readFileSync(test.statePath, "utf8");
    if (source === "already deleted") rmSync(test.spoolPath);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = attempt === 0 ? test.session : new LivePumpSession(test.options);
      const owned = session.snapshot();
      await expect(session.submitPart(test.input)).resolves.toMatchObject({ ok: true, bvid: "test-archive", aid: 7 });
      expect(existsSync(test.spoolPath)).toBe(false);
      expect(session.snapshot()).toEqual(owned);
    }
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(source === "present" ? 3 : 2);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledWith({
      ref: { targetId: "bilibili-upos", id: "test-archive" }, name: test.input.stem,
    });
    expectNoPublication(test);
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("allows an exact case repeat missing both fingerprints without cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["historical", "current"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (version) => {
    const test = await observedFixture();
    const aliasPath = join(test.root, "alias.ts");
    linkSync(test.spoolPath, aliasPath);
    const state = readLivePumpState(test.statePath)!;
    delete state.parts[0]!.sourceFp;
    if (version === "historical") delete state.submissionProofVersion;
    writeLivePumpState(test.statePath, state);
    const durable = readFileSync(test.statePath, "utf8");
    const sources = snapshotSources(test.spoolPath, aliasPath);
    const resumed = new LivePumpSession(test.options);
    await expect(resumed.submitPart(test.input)).resolves.toMatchObject({ ok: true, bvid: "test-archive", aid: 7 });
    expect((await resumed.recover()).ok).toBe(true);
    expect(resumed.snapshot().parts[0]?.sourceFp).toBeUndefined();
    expect(readLivePumpState(test.statePath)!.parts[0]?.sourceFp).toBeUndefined();
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(2);
    expectNoPublication(test);
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expectSourcesUnchanged(sources);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds preexisting durable $conflict before observing with cleanup $cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    "native key", "source path", "hard-link path", "bytes", "observation time",
    "fingerprint", "missing fingerprint", "duplicate index", "missing row",
    "pending other index", "extra accepted row", "extra observed row", "queue-managed hold", "delivery-deferred hold",
    "room", "creation time", "archive id", "archive aid", "proof version",
    "missing state", "unreadable state",
  ].flatMap(conflict => [false, true].map(cleanup => ({ conflict, cleanup })))).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ conflict, cleanup }) => {
      const test = await observedFixture();
      test.options.cleanupConfirmedSpool = cleanup;
      const aliasPath = join(test.root, "alias.ts");
      const otherPath = join(test.root, "another.ts");
      linkSync(test.spoolPath, aliasPath);
      writeFileSync(otherPath, "next");
      const state = readLivePumpState(test.statePath)!;
      const part = state.parts[0]!;
      if (conflict === "native key") Object.assign(part, { stem: "changed-native-part", nativeKey: "changed-native-part" });
      if (conflict === "source path" || conflict === "hard-link path") {
        part.spoolPath = conflict === "source path" ? otherPath : aliasPath;
        part.sourceFp = sourceFingerprint(part.spoolPath);
      }
      if (conflict === "bytes") part.bytes += 1;
      if (conflict === "observation time") part.observedAt! += 1;
      if (conflict === "fingerprint") part.sourceFp!.mtimeMs += 1;
      if (conflict === "missing fingerprint") delete part.sourceFp;
      if (conflict === "duplicate index") state.parts.push({ ...part });
      if (conflict === "missing row") state.parts = [];
      if (conflict === "pending other index") state.pending = {
        kind: "append", submissionState: "accepted", partIndex: 1, stem: "later-native-part",
        title: "P2", bytes: 4, durationSec: 1, spoolPath: otherPath, sourceFp: sourceFingerprint(otherPath),
      };
      if (conflict === "extra accepted row" || conflict === "extra observed row") state.parts.push({
        ...part, index: 1, spoolPath: otherPath, stem: "later-native-part", nativeKey: "later-native-part",
        confirmed: conflict === "extra observed row", proof: conflict === "extra observed row" ? "observed" : "accepted",
        sourceFp: sourceFingerprint(otherPath),
      });
      if (conflict === "queue-managed hold") state.queueManaged = true;
      if (conflict === "delivery-deferred hold") state.deliveryDeferred = true;
      if (conflict === "room") state.room = "another-room";
      if (conflict === "creation time") state.createdAt += 1;
      if (conflict === "archive id") state.bvid = "another-archive";
      if (conflict === "archive aid") state.aid! += 1;
      if (conflict === "proof version") delete state.submissionProofVersion;
      if (conflict === "missing state") rmSync(test.statePath);
      else if (conflict === "unreadable state") writeFileSync(test.statePath, "{unfinished state");
      else writeLivePumpState(test.statePath, state);
      const durable = existsSync(test.statePath) ? readFileSync(test.statePath, "utf8") : undefined;
      const sources = snapshotSources(test.spoolPath, aliasPath, otherPath);
      const owned = test.session.snapshot();
      await expect(test.session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      expectNoPublication(test);
      expect(test.session.snapshot()).toEqual(owned);
      expect(existsSync(test.statePath)).toBe(durable !== undefined);
      if (durable !== undefined) expect(readFileSync(test.statePath, "utf8")).toBe(durable);
      expectSourcesUnchanged(sources);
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

describe("observed cleanup owner binding", () => {
  it("retains all sources when the $side row has conflicting $conflict (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["owner", "durable"].flatMap(side => [
    "native key", "source path", "hard-link path", "bytes", "observation time",
    "fingerprint size", "fingerprint mtimeMs", "fingerprint dev", "fingerprint ino",
    "duplicate index", "unsealed", "incomplete",
  ].map(conflict => ({ side, conflict })))).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ side, conflict }) => {
      const test = await observedFixture();
      const aliasPath = join(test.root, "alias.ts");
      const otherPath = join(test.root, "another.ts");
      linkSync(test.spoolPath, aliasPath);
      writeFileSync(otherPath, "next");
      const original = readLivePumpState(test.statePath)!;
      const divergent = readLivePumpState(test.statePath)!;
      const part = divergent.parts[0]!;
      if (conflict === "native key") Object.assign(part, { stem: "changed-native-part", nativeKey: "changed-native-part" });
      if (conflict === "source path" || conflict === "hard-link path") {
        part.spoolPath = conflict === "source path" ? otherPath : aliasPath;
        part.sourceFp = sourceFingerprint(part.spoolPath);
      }
      if (conflict === "bytes") part.bytes += 1;
      if (conflict === "observation time") part.observedAt! += 1;
      for (const field of ["size", "mtimeMs", "dev", "ino"] as const) {
        if (conflict === `fingerprint ${field}`) part.sourceFp![field] += 1;
      }
      if (conflict === "duplicate index") divergent.parts.push({ ...part });
      if (conflict === "unsealed") part.sealed = false;
      if (conflict === "incomplete") part.spoolIncomplete = true;
      expect(divergent.parts.every(isLivePumpPartObserved)).toBe(true);
      writeLivePumpState(test.statePath, divergent);
      const session = side === "owner" ? new LivePumpSession(test.options) : test.session;
      if (side === "owner") writeLivePumpState(test.statePath, original);
      const owned = session.snapshot();
      const durable = readFileSync(test.statePath, "utf8");
      const sources = snapshotSources(test.spoolPath, aliasPath, otherPath);
      await session.recover();
      expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(side === "owner" && conflict === "duplicate index" ? 2 : 1);
      expectNoPublication(test);
      expect(session.snapshot()).toEqual(owned);
      expect(readFileSync(test.statePath, "utf8")).toBe(durable);
      expectSourcesUnchanged(sources);
      if (conflict !== "unsealed" && conflict !== "incomplete") {
        test.submitter.observeStreamedPart.mockClear();
        await expect(session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
        expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
        expectNoPublication(test);
        expect(session.snapshot()).toEqual(owned);
        expect(readFileSync(test.statePath, "utf8")).toBe(durable);
        expectSourcesUnchanged(sources);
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

  it("holds $phase callback durable $conflict with cleanup $cleanup without overwriting evidence (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { phase: "restoration", cleanup: false, calls: 1 },
    { phase: "restoration", cleanup: true, calls: 1 },
    { phase: "cleanup", cleanup: true, calls: 2 },
  ].flatMap(stage => [
    "native key", "source path", "fingerprint", "duplicate index", "missing state",
    "pending other index", "extra accepted row", "extra observed row",
  ].map(conflict => ({ ...stage, conflict })))).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ conflict, cleanup, calls }) => {
      const test = await observedFixture();
      test.options.cleanupConfirmedSpool = cleanup;
      const aliasPath = join(test.root, "alias.ts");
      const otherPath = join(test.root, "another.ts");
      linkSync(test.spoolPath, aliasPath);
      writeFileSync(otherPath, "next");
      const sources = snapshotSources(test.spoolPath, aliasPath, otherPath);
      const owned = test.session.snapshot();
      let tampered: string | undefined;
      const tamper = vi.fn(() => {
        expect(existsSync(test.spoolPath)).toBe(true);
        const state = readLivePumpState(test.statePath)!;
        const part = state.parts[0]!;
        expect(part).toEqual(test.originalState.parts[0]);
        if (conflict === "native key") Object.assign(part, { stem: "changed-native-part", nativeKey: "changed-native-part" });
        if (conflict === "source path") part.spoolPath = aliasPath;
        if (conflict === "fingerprint") part.sourceFp!.mtimeMs += 1;
        if (conflict === "duplicate index") state.parts.push({ ...part });
        if (conflict === "pending other index") state.pending = {
          kind: "append", submissionState: "accepted", partIndex: 1, stem: "later-native-part",
          title: "P2", bytes: 4, durationSec: 1, spoolPath: otherPath, sourceFp: sourceFingerprint(otherPath),
        };
        if (conflict === "extra accepted row" || conflict === "extra observed row") state.parts.push({
          ...part, index: 1, spoolPath: otherPath, stem: "later-native-part", nativeKey: "later-native-part",
          confirmed: conflict === "extra observed row", proof: conflict === "extra observed row" ? "observed" : "accepted",
          sourceFp: sourceFingerprint(otherPath),
        });
        if (conflict === "missing state") rmSync(test.statePath);
        else {
          writeLivePumpState(test.statePath, state);
          tampered = readFileSync(test.statePath, "utf8");
        }
      });
      if (calls === 2) test.submitter.observeStreamedPart.mockImplementationOnce(() => {});
      test.submitter.observeStreamedPart.mockImplementationOnce(tamper);
      await expect(test.session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
      expect(tamper).toHaveBeenCalledTimes(1);
      expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(calls);
      expect(test.submitter.observeStreamedPart).toHaveBeenNthCalledWith(calls, {
        ref: { targetId: "bilibili-upos", id: "test-archive" }, name: test.input.stem,
      });
      expectNoPublication(test);
      expect(test.session.snapshot()).toEqual(owned);
      expect(existsSync(test.statePath)).toBe(conflict !== "missing state");
      if (conflict !== "missing state") {
        expect(tampered).toBeDefined();
        expect(readFileSync(test.statePath, "utf8")).toBe(tampered);
      }
      expectSourcesUnchanged(sources);
      test.submitter.observeStreamedPart.mockClear();
      await expect(test.session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      expectNoPublication(test);
      expect(existsSync(test.statePath)).toBe(conflict !== "missing state");
      if (tampered !== undefined) expect(readFileSync(test.statePath, "utf8")).toBe(tampered);
      expectSourcesUnchanged(sources);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rechecks a same-size source mutation after the cleanup observer before unlink", async () => {
    const test = await observedFixture();
    const aliasPath = join(test.root, "alias.ts");
    linkSync(test.spoolPath, aliasPath);
    const durable = readFileSync(test.statePath, "utf8");
    const owned = test.session.snapshot();
    const originalFp = test.originalState.parts[0]!.sourceFp!;
    const tamper = vi.fn(() => {
      expect(sourceFingerprint(test.spoolPath)).toEqual(originalFp);
      writeFileSync(test.spoolPath, "edit");
      const changedTime = new Date(originalFp.mtimeMs + 10_000);
      utimesSync(test.spoolPath, changedTime, changedTime);
    });
    test.submitter.observeStreamedPart.mockImplementationOnce(() => {}).mockImplementationOnce(tamper);
    await expect(test.session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
    expect(tamper).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(2);
    expectNoPublication(test);
    const changedFp = sourceFingerprint(test.spoolPath);
    expect(changedFp).toMatchObject({ size: originalFp.size, dev: originalFp.dev, ino: originalFp.ino });
    expect(changedFp.mtimeMs).not.toBe(originalFp.mtimeMs);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("edit");
    expect(readFileSync(aliasPath, "utf8")).toBe("edit");
    expect(test.session.snapshot()).toEqual(owned);
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    test.submitter.observeStreamedPart.mockClear();
    const resumed = new LivePumpSession(test.options);
    await expect(resumed.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expectNoPublication(test);
    expect(readFileSync(test.spoolPath, "utf8")).toBe("edit");
    expect(readFileSync(aliasPath, "utf8")).toBe("edit");
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
  });

  it("holds a dangling source symlink $phase with cleanup $cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { phase: "before observation", cleanup: true, calls: 0 },
    { phase: "restoration callback", cleanup: false, calls: 1 },
    { phase: "restoration callback", cleanup: true, calls: 1 },
    { phase: "cleanup callback", cleanup: true, calls: 2 },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ cleanup, calls }) => {
    const test = await observedFixture();
    test.options.cleanupConfirmedSpool = cleanup;
    const aliasPath = join(test.root, "alias.ts");
    const originalPath = join(test.root, "original.ts");
    const missingPath = join(test.root, "missing.ts");
    linkSync(test.spoolPath, aliasPath);
    const durable = readFileSync(test.statePath, "utf8");
    const owned = test.session.snapshot();
    const tamper = vi.fn(() => {
      expect(sourceFingerprint(test.spoolPath)).toEqual(test.originalState.parts[0]!.sourceFp);
      renameSync(test.spoolPath, originalPath);
      symlinkSync(missingPath, test.spoolPath);
      expect(existsSync(test.spoolPath)).toBe(false);
      expect(lstatSync(test.spoolPath).isSymbolicLink()).toBe(true);
    });
    if (calls === 0) tamper();
    else {
      if (calls === 2) test.submitter.observeStreamedPart.mockImplementationOnce(() => {});
      test.submitter.observeStreamedPart.mockImplementationOnce(tamper);
    }
    await expect(test.session.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
    expect(tamper).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).toHaveBeenCalledTimes(calls);
    expectNoPublication(test);
    expect(test.session.snapshot()).toEqual(owned);
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expect(lstatSync(test.spoolPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(test.spoolPath)).toBe(missingPath);
    expect(readFileSync(originalPath, "utf8")).toBe("data");
    expect(readFileSync(aliasPath, "utf8")).toBe("data");
    test.submitter.observeStreamedPart.mockClear();
    const resumed = new LivePumpSession(test.options);
    await expect(resumed.submitPart(test.input)).resolves.toMatchObject({ ok: false, needsManual: true });
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expectNoPublication(test);
    expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expect(lstatSync(test.spoolPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(test.spoolPath)).toBe(missingPath);
    expect(readFileSync(originalPath, "utf8")).toBe("data");
    expect(readFileSync(aliasPath, "utf8")).toBe("data");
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
