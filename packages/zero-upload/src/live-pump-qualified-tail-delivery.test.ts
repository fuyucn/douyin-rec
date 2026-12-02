import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpDelivery } from "./live-pump-delivery.js";
import type { LivePumpPartContext } from "./live-pump-finalization.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import { PartSink } from "./live-pump-part-sink.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSession } from "./live-pump-session.js";
import { fingerprintLivePumpSource, livePumpStatePath } from "./live-pump-state.js";
import type { SealedPart } from "./live-pump-types.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inventory(root: string): unknown {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size,
      mtimeMs: stat.mtimeMs, nlink: stat.nlink,
      ...(stat.isSymbolicLink() ? { target: readlinkSync(path) }
        : stat.isDirectory() ? { entries: inventory(path) } : { bytes: readFileSync(path) }) };
  });
}

function fixture(qualifiedDelivery = true, priorDelivered = false) {
  const root = mkdtempSync(join(tmpdir(), "qualified-tail-delivery-"));
  roots.push(root);
  const spoolDir = join(root, "spool"), cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookies: [{ name: "DedeUserID", value: "tail-account" }] }));
  const account = readLivePumpAccountIdentity(cookiesPath, "bilibili-upos");
  const submitter = { accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>() } satisfies PartSubmitter;
  const log = vi.fn<(message: string) => void>(), controller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("unexpected network request"); });
  const options: RunLivePumpOptions = { room: "qualified-tail", spoolDir, cookiesPath, title: "test", tid: 21, tag: "test",
    qualifiedDelivery, requireAccountBinding: qualifiedDelivery, submitter, fetchImpl, signal: controller.signal,
    submit: true, spoolMode: "full", submitMode: "direct", sizeCap: 1024, quality: "test",
    observationPolicy: { maxAttempts: 4, maxActiveMs: 1000, delaysMs: [10] },
    fetch: vi.fn(async () => ({ living: false })), log };
  let session = new LivePumpSession(options);
  const statePath = livePumpStatePath(spoolDir, options.room), priorSource = join(spoolDir, "prior.ts");
  if (priorDelivered) {
    writeFileSync(priorSource, "prior observed payload");
    const state = session.snapshot();
    Object.assign(state, { bvid: "prior-delivery-archive", aid: 7 });
    state.parts.push({ submissionAccount: account, index: 0, spoolPath: priorSource, filename: basename(priorSource),
      stem: "prior-native", nativeKey: "prior-native", title: "prior", bytes: statSync(priorSource).size,
      durationSec: 1, confirmed: true, proof: "observed", observedAt: Date.now(),
      sourceFp: fingerprintLivePumpSource(priorSource), sealed: true, validated: true });
    writeFileSync(statePath, JSON.stringify(state));
    session = new LivePumpSession(options);
  }
  const events = new LivePumpObserver(options), delivery = new LivePumpDelivery(options, session, events, false);
  if (priorDelivered) delivery.pushSegment({ seg: 0, chunks: 1, bytes: statSync(priorSource).size,
    spooled: statSync(priorSource).size, ms: 1, stem: "prior-native" });
  const source = join(spoolDir, "tail.ts"), index = session.nextPartIndex;
  expect(session.noteUnconfirmedPart({ index, spoolPath: source, title: "tail", bytes: 0, durationSec: 0, sealed: false })).toEqual({ ok: true });
  const sink = new PartSink({ qualifiedDelivery, sizeCap: 1024, spoolPath: source });
  sink.write(Buffer.from("one-frame-tail"));
  const alias = join(root, "tail.alias");
  linkSync(source, alias);
  sink.seal();
  const context: LivePumpPartContext = { index, seg: index, fileName: basename(source), spoolPath: source,
    openedAt: Date.now(), onChunk: vi.fn(), ac: new AbortController(), sealed: false, submitting: false };
  delivery.finalization.register(sink, context, delivery.finalization.connect());
  const part: SealedPart = { sink, sealedBy: "eof", final: true, bytes: sink.spooledBytes,
    timing: { firstPts: 1, lastPts: 1, durationSec: 0 }, tsDiscontinuities: 0, sealedMs: 1 };
  delivery.finalization.seal(part);
  delivery.noteSealed(context, part);
  return { root, spoolDir, statePath, source, alias, sink, part, context, session, delivery,
    controller, submitter, fetchImpl, log, priorSource, original: join(root, "tail-original.ts") };
}
type Fixture = ReturnType<typeof fixture>;

function replaceSource(test: Fixture, replacement: string): void {
  if (replacement === "postseal-mutation") {
    const before = statSync(test.source);
    writeFileSync(test.source, "changed--tail!");
    utimesSync(test.source, before.atime, new Date(before.mtimeMs + 2000));
    expect(statSync(test.source).ino).toBe(before.ino);
    return;
  }
  renameSync(test.source, test.original);
  if (replacement === "regular") writeFileSync(test.source, "foreign replacement");
  else {
    const target = join(test.root, "foreign-target.ts");
    writeFileSync(target, "foreign target");
    symlinkSync(target, test.source);
  }
}

function assertHeld(test: Fixture, before: unknown, durable: Buffer, nextIndex: number): void {
  const failure = test.delivery.finalization.failure;
  expect(failure).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
  expect(failure!.error).toMatch(/tail cleanup held/i);
  expect(failure!.unknownParts).toBeUndefined();
  expect(test.delivery.stopUnknown).toEqual([]);
  expect(test.delivery.stopLost).toEqual([]);
  expect(test.session.nextPartIndex).toBe(nextIndex);
  expect(test.session.parts.some(part => part.index === test.context.index)).toBe(true);
  expect(readFileSync(test.statePath)).toEqual(durable);
  expect(inventory(test.root)).toEqual(before);
  expect(test.fetchImpl).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.verify).not.toHaveBeenCalled();
}

describe("actual ordered delivery of negligible qualified tails", () => {
  it("holds case before cleanup, WAL drop or index reuse (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["regular", "symlink", "postseal-mutation"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async replacement => {
    const test = fixture();
    replaceSource(test, replacement);
    const before = inventory(test.root), durable = readFileSync(test.statePath), nextIndex = test.session.nextPartIndex;
    const drop = vi.spyOn(test.session, "dropPart");
    expect(await test.delivery.finalization.enqueue(test.part, { code: 0, signal: null, stderrTail: "" })).toEqual({ kind: "ended" });
    await test.delivery.finalization.settle();
    assertHeld(test, before, durable, nextIndex);
    expect(drop).not.toHaveBeenCalled();
    expect(test.session.parts[test.context.index]!.confirmed).toBe(false);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("abort preserve retains a case tail despite an earlier observed delivery (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["regular", "symlink", "postseal-mutation"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async replacement => {
    const test = fixture(true, true);
    replaceSource(test, replacement);
    const before = inventory(test.root), durable = readFileSync(test.statePath), nextIndex = test.session.nextPartIndex;
    const drop = vi.spyOn(test.session, "dropPart");
    test.controller.abort();
    await test.delivery.keepOrLose(test.context, test.part, "aborted before tail finalization", false);
    assertHeld(test, before, durable, nextIndex);
    expect(drop).not.toHaveBeenCalled();
    expect(test.delivery.finalization.failure!.segments).toEqual(test.delivery.segments);
    expect(test.delivery.finalization.failure!.segments[0]!.stem).toBe("prior-native");
    expect(test.session.parts[0]).toMatchObject({ confirmed: true, proof: "observed", nativeKey: "prior-native" });
    expect(readFileSync(test.priorSource, "utf8")).toBe("prior observed payload");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps ordered finalization pending with exactly one throwing best-effort hold log", async () => {
    const test = fixture(true, true);
    replaceSource(test, "regular");
    const before = inventory(test.root), durable = readFileSync(test.statePath), nextIndex = test.session.nextPartIndex;
    const drop = vi.spyOn(test.session, "dropPart");
    let failureAtLog: unknown;
    test.log.mockClear();
    test.log.mockImplementation(message => {
      if (message.includes("Qualified tail cleanup held")) {
        failureAtLog = test.delivery.finalization.failure;
        throw new Error("hold logger failed");
      }
    });
    test.controller.abort();
    expect(await test.delivery.finalization.enqueue(test.part, { code: 0, signal: null, stderrTail: "" })).toEqual({ kind: "ended" });
    await test.delivery.finalization.settle();
    expect(test.log).toHaveBeenCalledTimes(1);
    expect(test.log).toHaveBeenCalledWith(expect.stringContaining("Qualified tail cleanup held"));
    expect(failureAtLog).toBe(test.delivery.finalization.failure);
    assertHeld(test, before, durable, nextIndex);
    expect(drop).not.toHaveBeenCalled();
    expect(test.delivery.finalization.failure!.segments[0]!.stem).toBe("prior-native");
  });

  it("latches direct abort-preserve failure before a throwing hold logger can swallow it", async () => {
    const test = fixture(true, true);
    replaceSource(test, "regular");
    const before = inventory(test.root), durable = readFileSync(test.statePath), nextIndex = test.session.nextPartIndex;
    const drop = vi.spyOn(test.session, "dropPart");
    let failureAtLog: unknown;
    test.log.mockClear();
    test.log.mockImplementation(message => {
      if (message.includes("Qualified tail cleanup held")) {
        failureAtLog = test.delivery.finalization.failure;
        throw new Error("hold logger failed");
      }
    });
    test.controller.abort();
    await test.delivery.keepOrLose(test.context, test.part, "aborted before finalization", false);
    expect(test.log).toHaveBeenCalledTimes(1);
    expect(test.log).toHaveBeenCalledWith(expect.stringContaining("Qualified tail cleanup held"));
    expect(failureAtLog).toBe(test.delivery.finalization.failure);
    assertHeld(test, before, durable, nextIndex);
    expect(drop).not.toHaveBeenCalled();
    expect(test.delivery.finalization.failure!.segments[0]!.stem).toBe("prior-native");
  });

  it("cleans a matching tiny tail with qualifiedDelivery=case without deleting its alias (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async qualifiedDelivery => {
    const test = fixture(qualifiedDelivery), aliasBefore = readFileSync(test.alias), nextIndex = test.session.nextPartIndex;
    const drop = vi.spyOn(test.session, "dropPart");
    expect(await test.delivery.finalization.enqueue(test.part, { code: 0, signal: null, stderrTail: "" })).toEqual({ kind: "ended" });
    await test.delivery.finalization.settle();
    expect(test.delivery.finalization.failure).toBeUndefined();
    expect(drop).toHaveBeenCalledTimes(1);
    expect(drop).toHaveBeenCalledWith(test.context.index);
    expect(existsSync(test.source)).toBe(false);
    expect(readFileSync(test.alias)).toEqual(aliasBefore);
    expect(test.session.parts.some(part => part.index === test.context.index)).toBe(false);
    expect(test.session.nextPartIndex).toBe(nextIndex - 1);
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains established legacy replacement cleanup without granting qualified authority", async () => {
    const test = fixture(false);
    replaceSource(test, "regular");
    expect(await test.delivery.finalization.enqueue(test.part)).toEqual({ kind: "ended" });
    await test.delivery.finalization.settle();
    expect(test.delivery.finalization.failure).toBeUndefined();
    expect(existsSync(test.source)).toBe(false);
    expect(readFileSync(test.original, "utf8")).toBe("one-frame-tail");
    expect(readFileSync(test.alias, "utf8")).toBe("one-frame-tail");
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not turn matching abort preservation into filesystem cleanup authority", async () => {
    const test = fixture(), source = readFileSync(test.source), alias = readFileSync(test.alias);
    test.controller.abort();
    await test.delivery.keepOrLose(test.context, test.part, "aborted before finalization", false);
    expect(test.delivery.finalization.failure).toBeUndefined();
    expect(readFileSync(test.source)).toEqual(source);
    expect(readFileSync(test.alias)).toEqual(alias);
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });
});
