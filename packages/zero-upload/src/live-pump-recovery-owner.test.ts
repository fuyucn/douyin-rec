import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import type { PartSubmitInput } from "./live-pump-session-options.js";
import { isLivePumpPartObserved, livePumpStatePath, LivePumpSession, readLivePumpState, writeLivePumpState, type LivePumpSessionOpts, type LivePumpState } from "./live-pump.js";

type Mode = "pending" | "accepted" | "create" | "submit";
type Outcome = "positive" | "missing-stem" | "read-failure" | "fetch-error";
type Side = "memory" | "disk" | "both";
const archive = { bvid: "owner-archive", aid: 7 };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fingerprint(path: string) {
  const stat = lstatSync(path);
  return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}

function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function intent(input: PartSubmitInput): NonNullable<LivePumpState["pending"]> {
  return {
    kind: "append", partIndex: input.index, stem: input.stem, title: input.title,
    bytes: input.bytes, durationSec: input.durationSec, spoolPath: input.spoolPath,
    sourceFp: fingerprint(input.spoolPath),
  };
}

function fixture(mode: Mode = "pending", outcome: Outcome = "positive") {
  const root = mkdtempSync(join(tmpdir(), "live-recovery-owner-"));
  roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [{ name: "bili_jct", value: "test" }] } }));
  const inputs = ["data", "later"].map((content, index) => {
    const spoolPath = join(root, "part" + index + ".ts");
    writeFileSync(spoolPath, content);
    linkSync(spoolPath, spoolPath + ".alias");
    return { index, spoolPath, stem: "native-p" + (index + 1), title: "P" + (index + 1), bytes: content.length, durationSec: 1 };
  });
  const sources = inputs.flatMap((input) => [input.spoolPath, input.spoolPath + ".alias"].map((path) => ({
    path, index: input.index, content: readFileSync(path, "utf8"), fp: fingerprint(path),
  })));
  const rows = inputs.map((input) => ({
    ...input, filename: basename(input.spoolPath), confirmed: false, sealed: true, validated: true, sourceFp: fingerprint(input.spoolPath),
  }));
  const state: LivePumpState = {
    schemaVersion: 1, ...(mode === "create" ? {} : { submissionProofVersion: 1 as const, ...archive }),
    room: "owner-room", createdAt: Date.now(), title: "owner-title", tid: 21, tag: "test", private: true,
    parts: mode === "submit" || mode === "create" ? [] : [{ ...rows[0]!, ...(mode === "accepted"
      ? { proof: "accepted" as const, nativeKey: inputs[0]!.stem, acceptedAt: Date.now() } : {}) }],
    ...(mode === "pending" ? { pending: {
      ...intent(inputs[0]!), submissionState: "accepted" as const, acceptedBvid: archive.bvid, acceptedAid: archive.aid,
    } } : mode === "create" ? { pending: { ...intent(inputs[0]!), kind: "create" as const } } : {}),
    updatedAt: Date.now(),
  };
  const statePath = livePumpStatePath(root, state.room);
  writeLivePumpState(statePath, state);
  const entered = gate();
  const released = gate();
  const posts = vi.fn();
  const memberReads = vi.fn();
  const observedNames = [inputs[0]!.stem];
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
      memberReads();
      if (memberReads.mock.calls.length === 1) { entered.open(); await released.promise; }
      if (outcome === "fetch-error") throw new Error("archive read failed");
      if (outcome === "read-failure") return Response.json({ code: -400 }, { status: 500 });
      return Response.json({ code: 0, data: {
        archive: { ...archive, title: state.title, tid: 21 },
        videos: outcome === "missing-stem" ? [] : observedNames.map((filename) => ({ filename, cid: 10 })),
      } });
    }
    return Response.json({ code: 1 }, { status: 500 });
  });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>().mockResolvedValue({ confirmed: [], accepted: [0] }),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = {
    cookiesPath, room: state.room, spoolDir: root, title: state.title, tid: 21, tag: "test",
    fetchImpl: fetchMock as unknown as typeof fetch, submitter, log: () => {},
  };
  return {
    mode, inputs, rows, sources, statePath, options, posts, memberReads, fetchMock, observedNames, submitter,
    entered: entered.promise, release: released.open, session: new LivePumpSession(options),
  };
}

type Fixture = ReturnType<typeof fixture>;
type Change = { name: string; change: (state: LivePumpState, test: Fixture) => void };
function owner(test: Fixture): LivePumpCheckpoint {
  return (test.session as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
}
function durableText(test: Fixture) {
  return existsSync(test.statePath) ? readFileSync(test.statePath, "utf8") : null;
}
function evidence(test: Fixture) {
  return { memory: test.session.snapshot(), durable: durableText(test) };
}
function mutate(test: Fixture, side: Side, change: Change["change"]) {
  const state = side === "disk" ? readLivePumpState(test.statePath)! : test.session.snapshot();
  change(state, test);
  if (side !== "disk") owner(test).state = state;
  if (side !== "memory") writeLivePumpState(test.statePath, state);
}
function start(test: Fixture) {
  return test.mode === "submit" ? test.session.submitPart(test.inputs[0]!) : test.session.recover();
}
function expectSources(test: Fixture, cleaned: number[] = []) {
  for (const source of test.sources) {
    if (cleaned.includes(source.index) && source.path === test.inputs[source.index]!.spoolPath) {
      expect(existsSync(source.path)).toBe(false);
    } else {
      expect(readFileSync(source.path, "utf8")).toBe(source.content);
      expect(fingerprint(source.path)).toEqual(source.fp);
    }
  }
}
function expectPublication(test: Fixture, sent = test.mode === "submit" ? 1 : 0) {
  expect(test.posts).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).toHaveBeenCalledTimes(sent);
  expect(test.submitter.verify).not.toHaveBeenCalled();
}
async function expectHeld(test: Fixture, running: ReturnType<typeof start>, before = evidence(test)) {
  test.release();
  expect(await running).toMatchObject({ ok: false, needsManual: true });
  expect(test.session.snapshot()).toEqual(before.memory);
  expect(durableText(test)).toBe(before.durable);
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  expectPublication(test);
  expectSources(test);
}
function expectWritesHeld(test: Fixture) {
  const durable = durableText(test);
  test.session.markDeliveryDeferred();
  expect(durableText(test)).toBe(durable);
  expect(test.session.noteUnconfirmedPart({ ...test.inputs[1]!, sealed: true, validated: true }).ok).toBe(false);
  expect(durableText(test)).toBe(durable);
  expect(() => owner(test).persist()).toThrow();
  expect(() => owner(test).persist({ seasonOnly: true })).toThrow();
  expect(durableText(test)).toBe(durable);
  expectPublication(test);
  expectSources(test);
}
async function holdDuringObservation(test: Fixture, change: () => void, writesHeld = true) {
  const running = start(test);
  try {
    await test.entered;
    expect(test.memberReads).toHaveBeenCalledTimes(1);
    change();
    await expectHeld(test, running);
    if (writesHeld) expectWritesHeld(test);
  } finally { test.release(); await running; }
}

const drifts: Change[] = [
  { name: "pending replacement", change: (state, test) => { state.pending = intent(test.inputs[1]!); state.parts.push(test.rows[1]!); } },
  { name: "pending removal", change: (state) => { delete state.pending; } },
  { name: "accepted bvid", change: (state) => { state.pending!.acceptedBvid = "new-ack"; } },
  { name: "accepted aid", change: (state) => { state.pending!.acceptedAid = 8; } },
  { name: "source size", change: (state) => { state.pending!.sourceFp!.size += 1; } },
  { name: "source mtime", change: (state) => { state.pending!.sourceFp!.mtimeMs += 1; } },
  { name: "source device", change: (state) => { state.pending!.sourceFp!.dev += 1; } },
  { name: "source inode", change: (state) => { state.pending!.sourceFp!.ino += 1; } },
  { name: "pending source path", change: (state, test) => { state.pending!.spoolPath = test.inputs[0]!.spoolPath + ".alias"; } },
  { name: "native stem", change: (state) => { state.pending!.stem = "new-native"; } },
  { name: "pending bytes", change: (state) => { state.pending!.bytes += 1; } },
  { name: "archive bvid", change: (state) => { state.bvid = "new-archive"; } },
  { name: "archive aid", change: (state) => { state.aid = 8; } },
  { name: "session creation", change: (state) => { state.createdAt += 1; } },
  { name: "session room", change: (state) => { state.room = "new-room"; } },
];
const handoffs: Change[] = [
  { name: "pending-index part alteration", change: (state) => { state.parts[0]!.bytes += 1; } },
  { name: "queue ownership handoff", change: (state) => { state.queueManaged = true; } },
];

describe("live-pump pending recovery owner", () => {
  describe.each(["memory", "disk"] as const)("%s-only drift", (side) => {
    it("holds $name after a positive read without rewriting evidence (table cases)", async () => {
      for (const [__caseIndex, __caseRow] of (drifts).entries()) {
        try {
          const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
          await ((async ({ change }) => {
      const test = fixture();
      await holdDuringObservation(test, () => mutate(test, side, change));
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

  it("holds matching current memory/disk $name against the captured owner (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (handoffs).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ change }) => {
    const test = fixture();
    await holdDuringObservation(test, () => mutate(test, "both", change), false);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains a durable-only additional capture row and rejects later stale writes", async () => {
    const test = fixture();
    await holdDuringObservation(test, () => mutate(test, "disk", (state) => { state.parts.push(test.rows[1]!); }));
  });

  it("holds case WAL without recreating it (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "invalid JSON", "malformed parts"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture();
    await holdDuringObservation(test, () => {
      if (kind === "missing") rmSync(test.statePath);
      else writeFileSync(test.statePath, kind === "invalid JSON" ? "{" : JSON.stringify({ ...test.session.snapshot(), parts: [null] }));
    });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("contains the actual accepted submit path: $side / $drift.name (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { side: "memory" as const, drift: drifts[0]! },
    { side: "disk" as const, drift: drifts[2]! },
    { side: "disk" as const, drift: drifts[7]! },
    { side: "both" as const, drift: handoffs[1]! },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ side, drift }) => {
    const test = fixture("submit");
    await holdDuringObservation(test, () => {
      expect(test.session.snapshot().pending).toMatchObject({ submissionState: "accepted", acceptedBvid: archive.bvid, acceptedAid: archive.aid });
      expect(readLivePumpState(test.statePath)?.parts[0]?.proof).toBe("accepted");
      mutate(test, side, drift.change);
    }, side !== "both");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  describe.each(["pending", "submit"] as const)("%s observation failure", (mode) => {
    it("latches disk drift even after case (table cases)", async () => {
      for (const [__caseIndex, __caseRow] of (["missing-stem", "read-failure", "fetch-error"] as const).entries()) {
        try {
          const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
          await ((async (outcome) => {
      const test = fixture(mode, outcome);
      await holdDuringObservation(test, () => mutate(test, "disk", (state) => { state.parts.push(test.rows[1]!); }));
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

  it("rejects disk-only case drift before accepted intent reconstruction (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["archive", "extra row"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture("accepted");
    mutate(test, "disk", (state) => {
      if (kind === "archive") state.bvid = "new-archive";
      else state.parts.push(test.rows[1]!);
    });
    const before = evidence(test);
    test.release();
    await expectHeld(test, start(test), before);
    expect(test.fetchMock).not.toHaveBeenCalled();
    expectWritesHeld(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not let stale R1 clear P2 after R2 succeeds, or poison the current owner's writes", async () => {
    const test = fixture();
    test.options.cleanupConfirmedSpool = false;
    const running = start(test);
    try {
      await test.entered;
      expect(await test.session.recover()).toMatchObject({ ok: true });
      expect(test.memberReads).toHaveBeenCalledTimes(2);
      expect(test.session.snapshot().pending).toBeUndefined();
      expect(isLivePumpPartObserved(test.session.parts[0]!)).toBe(true);
      expect(test.session.noteUnconfirmedPart({ ...test.inputs[1]!, sealed: true, validated: true }).ok).toBe(true);
      owner(test).state.pending = intent(test.inputs[1]!);
      owner(test).persist();
      const pending = test.session.snapshot().pending;
      test.options.cleanupConfirmedSpool = true;
      test.submitter.observeStreamedPart.mockClear();
      await expectHeld(test, running);
      expect(owner(test).stateUntrusted).toBe(false);
      test.session.markDeliveryDeferred();
      expect(() => owner(test).persist({ seasonOnly: true })).not.toThrow();
      expect(readLivePumpState(test.statePath)).toMatchObject({ pending, deliveryDeferred: true });
      expect(readLivePumpState(test.statePath)?.parts).toEqual(test.session.parts);
    } finally { test.release(); await running; }
  });

  it("merges concurrent capture and delivery deferral for case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["pending", "accepted", "create", "submit"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const test = fixture(mode);
    const running = start(test);
    try {
      await test.entered;
      expect(test.session.noteUnconfirmedPart({ ...test.inputs[1]!, sealed: true, validated: true }).ok).toBe(true);
      test.session.markDeliveryDeferred();
      const laterRow = test.session.snapshot().parts.find((part) => part.index === 1);
      test.release();
      expect(await running).toMatchObject({ ok: true });
      const durable = readLivePumpState(test.statePath)!;
      expect(durable.pending).toBeUndefined();
      expect(durable.deliveryDeferred).toBe(true);
      expect(isLivePumpPartObserved(durable.parts.find((part) => part.index === 0)!)).toBe(true);
      expect(durable.parts.filter((part) => part.index !== 0)).toEqual([laterRow]);
      expect(test.session.parts).toEqual(durable.parts);
      if (mode === "create") expect(durable.submissionProofVersion).toBeUndefined();
      expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
      expectPublication(test);
      expectSources(test, [0]);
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

  it("tolerates a metadata-only season write failure during lookup and allows the next part", async () => {
    const test = fixture();
    test.options.seasonSectionId = 123;
    owner(test).state.seasonState = "pending";
    owner(test).persist();
    const metadataFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method ?? "GET").toBe("GET");
      return Response.json({ code: 0, data: {
        seasons: [{ season: { id: 123 }, sections: { sections: [{ id: 321 }] } }],
        archive: { ...archive, title: "owner-title" }, videos: [{ cid: 10 }], episodes: [{ aid: archive.aid }],
      } });
    });
    const running = start(test);
    try {
      await test.entered;
      test.session.failSeasonWriteOnce();
      await test.session.reconcileSeason(metadataFetch as unknown as typeof fetch);
      expect(metadataFetch).toHaveBeenCalled();
      expect(test.session.snapshot().seasonState).toBe("done");
      expect(readLivePumpState(test.statePath)?.seasonState).toBe("pending");
      test.release();
      expect(await running).toMatchObject({ ok: true });
      expect(owner(test).stateUntrusted).toBe(false);
      test.observedNames.push(test.inputs[1]!.stem);
      expect(await test.session.submitPart(test.inputs[1]!)).toMatchObject({ ok: true });
      const durable = readLivePumpState(test.statePath)!;
      expect(durable.pending).toBeUndefined();
      expect(durable.parts).toHaveLength(2);
      expect(durable.parts.every(isLivePumpPartObserved)).toBe(true);
      expectPublication(test, 1);
      expectSources(test, [0, 1]);
    } finally { test.release(); await running; }
  });
});
