import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LivePumpReporter, PartSubmitter } from "@drec/core";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { LivePumpDelivery } from "./live-pump-delivery.js";
import { DirectPartDelivery } from "./live-pump-direct-delivery.js";
import type { LivePumpPartContext } from "./live-pump-finalization.js";
import { LivePumpObservationWake } from "./live-pump-observation-wake.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import { PartSink, type PartSinkResult } from "./live-pump-part-sink.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSession } from "./live-pump-session.js";
import * as recovery from "./live-pump-spool-recovery.js";
import { livePumpStatePath, readLivePumpState } from "./live-pump-state.js";
import type { SealedPart, SegmentRunResult } from "./live-pump-types.js";
import * as validation from "./live-pump-validation.js";

const policy = { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10, 20] };
const roots: string[] = [];
const workers: LivePumpObservationWake[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  for (const worker of workers.splice(0)) worker.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-observation-retry-")); roots.push(root);
  const spoolPath = join(root, "part.ts"); writeFileSync(spoolPath, "data"); linkSync(spoolPath, spoolPath + ".alias");
  const original = lstatSync(spoolPath);
  const fetchMock = vi.fn<typeof fetch>(async () => { throw new Error("inline observation or upload is forbidden"); });
  const submitter = {
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>().mockResolvedValue({
      ref: { targetId: "bilibili-upos", id: "retry-archive" }, reused: false, partProof: "accepted",
    }), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const reporter = { event: vi.fn<LivePumpReporter["event"]>(), progress: vi.fn<LivePumpReporter["progress"]>() };
  const options: RunLivePumpOptions = { cookiesPath: join(root, "cookies.json"), room: "retry-room", spoolDir: root,
    title: "retry-title", tid: 21, tag: "test", quality: "test", sizeCap: 1024,
    fetch: vi.fn(async () => ({ living: false })), fetchImpl: fetchMock, submitter, reporter,
    observationPolicy: policy, observationNow: () => 1000, sleep: vi.fn(async () => {}), log: vi.fn(),
    onHandoff: vi.fn(() => ({ status: "owned" as const })), onPartConfirmed: vi.fn() };
  const session = new LivePumpSession(options);
  const checkpoint = (session as unknown as { checkpoint: LivePumpCheckpoint }).checkpoint;
  const wake = new LivePumpObservationWake(session, { now: () => 1000 }); workers.push(wake); wake.start();
  const input = { index: 0, spoolPath, stem: "retry-native", title: "P1", bytes: 4, durationSec: 1 };
  const delivery = new LivePumpDelivery(options, session, new LivePumpObserver(options), false);
  return { root, original, spoolPath, input, options, reporter, session, checkpoint, wake, fetchMock, submitter, delivery,
    statePath: livePumpStatePath(root, options.room) };
}
type Fixture = ReturnType<typeof fixture>;
function retained(test: Fixture) {
  for (const path of [test.spoolPath, test.spoolPath + ".alias"]) {
    expect(readFileSync(path, "utf8")).toBe("data"); expect(lstatSync(path).ino).toBe(test.original.ino);
  }
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.fetchMock).not.toHaveBeenCalled();
  expect(test.options.onHandoff).not.toHaveBeenCalled(); expect(test.options.sleep).not.toHaveBeenCalled();
  expect(test.options.onPartConfirmed).not.toHaveBeenCalled();
  expect(test.reporter.event.mock.calls.some(([event]) => event.kind === "part_confirmed")).toBe(false);
  expect(readLivePumpState(test.statePath)?.queueManaged).toBeUndefined();
  expect(readLivePumpState(test.statePath)?.deliveryDeferred).toBeUndefined();
}
async function direct(test: Fixture, stalled = false) {
  const sink = new PartSink({ spoolPath: join(test.root, "unused.ts"), sizeCap: 1024, spoolMode: "none" });
  sink.seal(); await sink.finished;
  const sealedBy = stalled ? "stalled" as const : "cap" as const;
  const part: SealedPart = { sink, sealedBy, bytes: 4, timing: null, tsDiscontinuities: 0, sealedMs: 1000, final: false };
  const exit = { code: 0, signal: null, stderrTail: "" };
  const result: SegmentRunResult = { exit, sealedBy, sealedMs: 1000, chunksUploaded: 1,
    streamedBytes: 4, spooledBytes: 4, spoolDurationSec: 1, stemOfCompleted: test.input.stem,
    ...(stalled ? { uploadError: "interrupted upload" } : {}) };
  vi.spyOn(validation, "finalizeRecordedPart").mockResolvedValue(result);
  const ctx: LivePumpPartContext = { index: 0, seg: 0, spoolPath: test.spoolPath, fileName: "part.ts", openedAt: Date.now(),
    onChunk: vi.fn(), ac: new AbortController(), sealed: true, submitting: false };
  const sinkResult: PartSinkResult = { chunksUploaded: 1, streamedBytes: 4, spooledBytes: 4,
    spoolIncomplete: false, sessionLeaked: false, backpressured: false };
  return new DirectPartDelivery(test.delivery, ctx, part, exit, sinkResult).run();
}

describe("live-pump observation results across retry consumers", () => {
  it("schedules an unknown submission outcome before inline recovery, retry, or queue handoff", async () => {
    const test = fixture(); const recover = vi.spyOn(test.session, "recover");
    test.submitter.ensureStreamedArchive.mockRejectedValue(new Error("metadata response lost"));
    expect(await direct(test)).toEqual({ kind: "continue" });
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1); expect(recover).not.toHaveBeenCalled();
    expect(readLivePumpState(test.statePath)).toMatchObject({ pending: { submissionState: "intent", stem: test.input.stem },
      observation: { attempts: 0, nextAt: 1000, policy } });
    expect(test.session.observationActive).toBe(true); expect(test.delivery.finalization.failure).toBeUndefined();
    retained(test);
  });

  it("preserves publication result fields through resubmit all=$all, checkpointHeld=$held (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { all: false, held: false }, { all: true, held: false },
    { all: false, held: true }, { all: true, held: true },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ all, held }) => {
    const test = fixture();
    expect(test.session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
    const prepared = vi.spyOn(recovery, "prepareRecoveredSpool").mockResolvedValue({ kind: "ready", stem: test.input.stem,
      bytes: 4, durationSec: 1 });
    if (held) {
      const persist = test.checkpoint.persist.bind(test.checkpoint);
      vi.spyOn(test.checkpoint, "persist").mockImplementation((options) => {
        if (test.checkpoint.state.observation) throw new Error("observation WAL unavailable");
        persist(options);
      });
    }
    const result = all ? await test.session.resubmitAllUnconfirmed() : await test.session.resubmitUnconfirmedPart();
    expect(result).toMatchObject(held ? { ok: false, observationHeld: true } : { ok: false, disposition: "accepted-pending" });
    expect(prepared).toHaveBeenCalledTimes(1); expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(readLivePumpState(test.statePath)).toMatchObject({ pending: { submissionState: "accepted", stem: test.input.stem },
      parts: [{ proof: "accepted", confirmed: false }] });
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

  it("ends the retry round on case without sleeping or falsely confirming (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["accepted-pending", "predecessor-held", "observation-held"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const test = fixture();
    const recover = vi.spyOn(test.session, "recover").mockResolvedValue({ ok: true });
    const result = kind === "observation-held"
      ? { ok: false, observationHeld: true as const, retryable: true, error: "observation WAL unavailable" }
      : { ok: false, disposition: kind, retryable: true };
    const resubmit = vi.spyOn(test.session, "resubmitUnconfirmedPart").mockResolvedValue(result);
    const disposition = await direct(test, true);
    expect(recover).toHaveBeenCalledTimes(1); expect(resubmit).toHaveBeenCalledTimes(1);
    expect(disposition).toEqual({ kind: kind === "observation-held" ? "ended" : "continue" });
    if (kind === "observation-held")
      expect(test.delivery.finalization.failure).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
    else expect(test.delivery.finalization.failure).toBeUndefined();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); retained(test);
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
