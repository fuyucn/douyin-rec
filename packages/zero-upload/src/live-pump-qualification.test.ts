import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpCapture } from "./live-pump-capture.js";
import { assertQualifiedLivePumpRun, assertQualifiedLivePumpSession, qualifiedLivePumpStateFields } from "./live-pump-qualification.js";
import { runLivePump } from "./live-pump-run.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSession } from "./live-pump-session.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { fingerprintLivePumpSource, livePumpStatePath, readLivePumpState } from "./live-pump-state.js";
import { bindCompletedLivePumpTransfer } from "./live-pump-transfer-proof.js";

const roots: string[] = [];
const targetId = "bilibili-upos";
const archive = { bvid: "qualified-runtime-archive", aid: 7 };
const policy = { maxAttempts: 4, maxActiveMs: 1000, delaysMs: [10, 25] };
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function snapshot(root: string): unknown {
  const entries: unknown[] = [];
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    entries.push({ path, dev: stat.dev, ino: stat.ino, mode: stat.mode,
      ...(stat.isFile() ? { bytes: readFileSync(path), mtimeMs: stat.mtimeMs } : {}),
      ...(stat.isSymbolicLink() ? { link: readlinkSync(path) } : {}) });
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root); return entries;
}
function writeLogin(path: string, value = "qualified-runtime-account") {
  writeFileSync(path, JSON.stringify({ cookies: [{ name: "DedeUserID", value }, { name: "bili_jct", value: "test" }] }));
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-qualified-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json"); writeLogin(cookiesPath);
  const spoolDir = join(root, "spool"), source = join(spoolDir, "part.ts"), alias = join(root, "part.alias");
  const account = readLivePumpAccountIdentity(cookiesPath, targetId);
  const input = { index: 0, spoolPath: source, stem: "qualified-native-part", title: "P1", bytes: 4, durationSec: 1 };
  const submitter = {
    accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(async () => ({
      ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted",
    })),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(),
    verify: vi.fn<PartSubmitter["verify"]>(),
  } satisfies PartSubmitter;
  const reporter = { event: vi.fn(), progress: vi.fn() };
  const options: RunLivePumpOptions = { room: "qualified-room", cookiesPath, spoolDir, title: "qualified-title",
    tid: 21, tag: "test", quality: "test", sizeCap: 1024, submitter, qualifiedDelivery: true,
    requireAccountBinding: true, submit: true, submitMode: "direct", spoolMode: "full",
    observationPolicy: { ...policy, delaysMs: [...policy.delaysMs] }, observationNow: () => 1000,
    fetch: vi.fn(async () => ({ living: true, url: "https://capture.invalid/live" })),
    fetchImpl: vi.fn<typeof fetch>(async () => { throw new Error("unexpected metadata request"); }),
    log: vi.fn(), onPhase: vi.fn(), onAlert: vi.fn(), reporter, sleep: vi.fn(async () => {}),
    probeDuration: vi.fn(async () => 1), scanDtsGap: vi.fn(async () => null), autoRetryUpload: false };
  return { root, source, alias, cookiesPath, account, input, submitter, reporter, options,
    statePath: livePumpStatePath(spoolDir, options.room) };
}
type Fixture = ReturnType<typeof fixture>;
function materialize(test: Fixture) {
  mkdirSync(test.options.spoolDir, { recursive: true });
  writeFileSync(test.source, "data"); linkSync(test.source, test.alias);
  return fingerprintLivePumpSource(test.source)!;
}
function retained(test: Fixture) {
  expect(readFileSync(test.source, "utf8")).toBe("data");
  expect(readFileSync(test.alias, "utf8")).toBe("data");
  expect(fingerprintLivePumpSource(test.source)).toEqual(fingerprintLivePumpSource(test.alias));
}
function seed(test: Fixture, bound = true) {
  const session = new LivePumpSession({ ...test.options, qualifiedDelivery: false, requireAccountBinding: bound });
  const sourceFp = materialize(test);
  expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
  const state = session.snapshot();
  Object.assign(state, archive, qualifiedLivePumpStateFields(test.options));
  Object.assign(state.parts[0]!, { proof: "accepted", nativeKey: test.input.stem, acceptedAt: 1000, sourceFp });
  state.pending = { ...test.input, kind: "create", submissionState: "accepted", partIndex: 0,
    sourceFp, acceptedAt: 1000, acceptedBvid: archive.bvid, acceptedAid: archive.aid,
    ...(bound ? { submissionAccount: test.account } : {}) };
  writeFileSync(test.statePath, JSON.stringify(state)); vi.clearAllMocks();
  return state;
}
async function refusedRun(test: Fixture) {
  const before = snapshot(test.root);
  const capture = vi.spyOn(LivePumpCapture.prototype, "connect");
  const recovery = vi.spyOn(LivePumpSession.prototype, "recover");
  await expect(runLivePump(test.options)).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled(); expect(recovery).not.toHaveBeenCalled();
  expect(test.options.fetch).not.toHaveBeenCalled(); expect(test.options.fetchImpl).not.toHaveBeenCalled();
  expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
  expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); expect(test.submitter.verify).not.toHaveBeenCalled();
  expect(test.reporter.event).not.toHaveBeenCalled(); expect(test.reporter.progress).not.toHaveBeenCalled();
  expect(test.options.onPhase).not.toHaveBeenCalled(); expect(test.options.log).not.toHaveBeenCalled();
  expect(snapshot(test.root)).toEqual(before); expect(vi.getTimerCount()).toBe(0);
}

describe("qualified delivery preflight and durable owner admission", () => {
  it("rejects case at the actual run seam before events, reads or directory creation (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing-policy", "zero-attempts", "unsafe-active-budget", "empty-delays", "fractional-delay",
    "no-submit", "spool-none", "queue-mode", "handoff", "submit-gate", "missing-submitter",
    "missing-capability", "binding-disabled", "custom-target", "cookie-mismatch", "relative-spool"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture();
    if (kind === "missing-policy") test.options.observationPolicy = undefined;
    if (kind === "zero-attempts") test.options.observationPolicy = { ...policy, maxAttempts: 0 };
    if (kind === "unsafe-active-budget") test.options.observationPolicy = { ...policy, maxActiveMs: Number.MAX_SAFE_INTEGER + 1 };
    if (kind === "empty-delays") test.options.observationPolicy = { ...policy, delaysMs: [] };
    if (kind === "fractional-delay") test.options.observationPolicy = { ...policy, delaysMs: [1.5] };
    if (kind === "no-submit") test.options.submit = false;
    if (kind === "spool-none") test.options.spoolMode = "none";
    if (kind === "queue-mode") test.options.submitMode = "spool";
    if (kind === "handoff") test.options.onHandoff = vi.fn(async () => ({ status: "owned" as const }));
    if (kind === "submit-gate") test.options.submitGate = { noteSubmit: vi.fn(), noteRateLimited: vi.fn() };
    if (kind === "missing-submitter") test.options.submitter = undefined;
    if (kind === "missing-capability") test.options.submitter = { ...test.submitter, accountIdentity: undefined };
    if (kind === "binding-disabled") test.options.requireAccountBinding = false;
    if (kind === "custom-target") test.options.submitterTargetId = "unqualified-target";
    if (kind === "cookie-mismatch") writeLogin(test.cookiesPath, "different-runtime-account");
    if (kind === "relative-spool") test.options.spoolDir = "relative-qualified-spool";
    await refusedRun(test);
    expect(existsSync(join(test.root, "spool"))).toBe(false);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("accepts a valid case spool without preflight mkdir or mutation (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "empty"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((kind => {
    const test = fixture();
    if (kind === "empty") mkdirSync(test.options.spoolDir);
    const before = snapshot(test.root);
    expect(() => assertQualifiedLivePumpRun(test.options)).not.toThrow();
    expect(() => assertQualifiedLivePumpSession(test.options)).not.toThrow();
    expect(existsSync(test.options.spoolDir)).toBe(kind === "empty"); expect(snapshot(test.root)).toEqual(before);
    expect(test.options.fetch).not.toHaveBeenCalled(); expect(test.options.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("repeats account preflight in the checkpoint before creating the spool", () => {
    const test = fixture(); assertQualifiedLivePumpRun(test.options);
    const before = snapshot(test.root); test.options.submitter = undefined;
    expect(() => new LivePumpSession(test.options)).toThrow(/qualified/i);
    expect(existsSync(test.options.spoolDir)).toBe(false); expect(snapshot(test.root)).toEqual(before);
  });

  it("refuses case inventory without pretending it is a fresh spool (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["unknown-file", "archived-history", "dangling-root"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture();
    if (kind === "dangling-root") symlinkSync(join(test.root, "missing-mount"), test.options.spoolDir, "dir");
    else {
      mkdirSync(test.options.spoolDir);
      writeFileSync(join(test.options.spoolDir, kind === "unknown-file" ? "unknown.json" : "live-pump-old.state.json"), "{}");
    }
    expect(() => assertQualifiedLivePumpRun(test.options)).toThrow(/qualified/i);
    await refusedRun(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds case state with exact original source, aliases and durable bytes (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["legacy-unbound", "legacy-bound", "missing-top-account", "missing-row-account",
    "pending-account", "policy-conflict", "unknown-version", "queue-managed", "deferred",
    "duplicate-index", "corrupt-state", "future-schema"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(); const state = seed(test, kind !== "legacy-unbound");
    if (kind.startsWith("legacy-")) delete state.deliveryQualification;
    if (kind === "missing-top-account") delete state.submissionAccount;
    if (kind === "missing-row-account") delete state.parts[0]!.submissionAccount;
    if (kind === "pending-account") state.pending!.submissionAccount = { ...test.account, accountHash: "b".repeat(64) };
    if (kind === "policy-conflict") state.deliveryQualification!.policy.maxAttempts += 1;
    if (kind === "queue-managed") state.queueManaged = true;
    if (kind === "deferred") state.deliveryDeferred = true;
    if (kind === "duplicate-index") state.parts.push({ ...state.parts[0]! });
    const serialized = kind === "corrupt-state" ? "{" : JSON.stringify({ ...state,
      ...(kind === "future-schema" ? { schemaVersion: 2 } : {}),
      ...(kind === "unknown-version" ? { deliveryQualification: { version: 2, policy } } : {}) });
    writeFileSync(test.statePath, serialized);
    await refusedRun(test); retained(test); expect(readFileSync(test.statePath, "utf8")).toBe(serialized);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("admits an exact qualified accepted restart without cleanup, rebinding or state rewrite", () => {
    const test = fixture(), state = seed(test), before = snapshot(test.root);
    expect(() => assertQualifiedLivePumpRun(test.options)).not.toThrow();
    const session = new LivePumpSession(test.options);
    expect(session.sessionInfo.resumed).toBe(true); expect(session.snapshot()).toEqual(state);
    expect(session.snapshot().deliveryQualification).toEqual({ version: 1, policy });
    expect(snapshot(test.root)).toEqual(before); retained(test);
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("distinguishes historical inode reuse from case inventory (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing-observed", "present-hardlinks"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((kind => {
    const test = fixture(), state = seed(test), previous = state.parts[0]!, next = join(test.options.spoolDir, "next.ts");
    Object.assign(previous, { proof: "observed", confirmed: true, observedAt: 1000 });
    if (kind === "missing-observed") { unlinkSync(test.source); writeFileSync(next, "next"); }
    else linkSync(test.source, next);
    const sourceFp = fingerprintLivePumpSource(next)!;
    if (kind === "missing-observed") previous.sourceFp = { ...previous.sourceFp!, dev: sourceFp.dev, ino: sourceFp.ino };
    else expect(fingerprintLivePumpSource(test.source)).toEqual(sourceFp);
    state.parts.push({ ...previous, index: 1, filename: "next.ts", spoolPath: next, stem: "next-native", nativeKey: "next-native",
      confirmed: false, proof: "accepted", observedAt: undefined, acceptedAt: 1000, sourceFp });
    state.pending = { ...state.pending!, partIndex: 1, spoolPath: next, stem: "next-native", sourceFp };
    const serialized = JSON.stringify(state); writeFileSync(test.statePath, serialized);
    const before = snapshot(test.root);
    if (kind === "missing-observed") {
      expect(previous.sourceFp!.ino).toBe(state.pending.sourceFp!.ino);
      expect(() => assertQualifiedLivePumpRun(test.options)).not.toThrow();
      expect(new LivePumpSession(test.options).snapshot()).toEqual(state);
      expect(existsSync(test.source)).toBe(false); expect(readFileSync(next, "utf8")).toBe("next");
    } else expect(() => assertQualifiedLivePumpRun(test.options)).toThrow(/qualified/i);
    expect(snapshot(test.root)).toEqual(before); expect(readFileSync(test.statePath, "utf8")).toBe(serialized);
    expect(readFileSync(test.alias, "utf8")).toBe("data"); expect(test.options.fetchImpl).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("refuses inconsistent case inventory before recovery or mutation (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["created-zero", "created-unsafe", "updated-zero", "updated-fractional", "duplicate-native", "duplicate-source",
    "accepted-confirmed", "accepted-zero-time", "observed-unconfirmed", "observed-missing-time",
    "pending-unknown-kind", "pending-missing-state", "pending-empty-stem", "pending-wrong-bytes", "pending-other-index-alias"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(), state = seed(test), part = state.parts[0]!;
    if (kind === "created-zero") state.createdAt = 0;
    if (kind === "created-unsafe") state.createdAt = Number.MAX_SAFE_INTEGER + 1;
    if (kind === "updated-zero") state.updatedAt = 0;
    if (kind === "updated-fractional") state.updatedAt = 1.5;
    if (kind === "duplicate-native") {
      const other = join(test.options.spoolDir, "other.ts"); writeFileSync(other, "data");
      state.parts.push({ ...part, index: 1, spoolPath: other, sourceFp: fingerprintLivePumpSource(other) });
    }
    if (kind === "duplicate-source") state.parts.push({ ...part, index: 1, stem: "other-native", nativeKey: "other-native" });
    if (kind === "accepted-confirmed") part.confirmed = true;
    if (kind === "accepted-zero-time") part.acceptedAt = 0;
    if (kind === "observed-unconfirmed") Object.assign(part, { proof: "observed", observedAt: 1000, confirmed: false });
    if (kind === "observed-missing-time") Object.assign(part, { proof: "observed", observedAt: undefined, confirmed: true });
    if (kind === "pending-unknown-kind") Object.assign(state.pending!, { kind: "unknown" });
    if (kind === "pending-missing-state") state.pending!.submissionState = undefined;
    if (kind === "pending-empty-stem") state.pending!.stem = "";
    if (kind === "pending-wrong-bytes") state.pending!.bytes += 1;
    if (kind === "pending-other-index-alias") state.pending!.partIndex = 1;
    const serialized = JSON.stringify(state); writeFileSync(test.statePath, serialized);
    await refusedRun(test); retained(test); expect(readFileSync(test.statePath, "utf8")).toBe(serialized);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not downgrade qualified inventory through qualifiedDelivery=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async selected => {
    const test = fixture(); seed(test); test.options.qualifiedDelivery = selected;
    await refusedRun(test); retained(test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("defensively clones qualification policy and never invents one for legacy options", () => {
    const test = fixture(), selected = { ...policy, delaysMs: [...policy.delaysMs] };
    test.options.observationPolicy = selected;
    const fields = qualifiedLivePumpStateFields(test.options);
    selected.maxAttempts += 1; selected.delaysMs[0] = 999;
    expect(fields).toEqual({ deliveryQualification: { version: 1, policy } });
    expect(qualifiedLivePumpStateFields({ ...test.options, qualifiedDelivery: false, observationPolicy: undefined })).toEqual({});
  });

  it("selects immutable qualification before an account capability callback can mutate original run options", async () => {
    const test = fixture(), sessions: LivePumpSession[] = [], original = LivePumpStartup.prototype.open;
    test.options.fetch = vi.fn(async () => ({ living: false }));
    test.submitter.accountIdentity.mockImplementation(() => {
      test.options.qualifiedDelivery = false; test.options.requireAccountBinding = false;
      test.options.observationPolicy!.maxAttempts = 99; return { ...test.account };
    });
    vi.spyOn(LivePumpStartup.prototype, "open").mockImplementation(async function (this: LivePumpStartup) {
      const opened = await original.call(this);
      if ("session" in opened && !sessions.includes(opened.session)) sessions.push(opened.session);
      return opened;
    });
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect");
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, outcome: "no-stream" });
    expect(sessions).toHaveLength(1); expect(sessions[0]!.snapshot()).toMatchObject({ submissionAccount: test.account,
      deliveryQualification: { version: 1, policy } });
    expect(capture).not.toHaveBeenCalled(); expect(test.options.fetchImpl).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });

  it("persists qualification, per-row account and due accounting through real run/startup/session", async () => {
    const test = fixture(), sessions: LivePumpSession[] = [];
    const originalOpen = LivePumpStartup.prototype.open;
    vi.spyOn(LivePumpStartup.prototype, "open").mockImplementation(async function (this: LivePumpStartup) {
      const opened = await originalOpen.call(this);
      if ("session" in opened && !sessions.includes(opened.session)) sessions.push(opened.session);
      return opened;
    });
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect").mockImplementation(async () => {
      expect(sessions).toHaveLength(1); const session = sessions[0]!;
      const sourceFp = materialize(test);
      expect(session.noteUnconfirmedPart({ ...test.input, sealed: true, validated: true })).toEqual({ ok: true });
      const transferProof = bindCompletedLivePumpTransfer(test.source, 4, test.input.stem, sourceFp,
        session.transferAuthority(test.input.index), test.cookiesPath);
      expect(transferProof).toBeDefined();
      expect(await session.submitPart({ ...test.input, transferProof })).toMatchObject({ ok: false, disposition: "accepted-pending" });
      return { ended: true };
    });
    test.submitter.ensureStreamedArchive.mockImplementation(async request => {
      const durable = readLivePumpState(test.statePath);
      expect(request.account).toEqual(test.account);
      expect(durable?.deliveryQualification).toEqual({ version: 1, policy });
      expect(durable?.pending).toMatchObject({ submissionState: "intent", submissionAccount: test.account });
      retained(test); return { ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted" };
    });
    expect(await runLivePump(test.options)).toMatchObject({ ok: false, uploadPending: true, observationPaused: true });
    expect(capture).toHaveBeenCalledTimes(1); expect(test.options.fetch).toHaveBeenCalledTimes(1);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    const durable = readLivePumpState(test.statePath);
    expect(durable?.deliveryQualification).toEqual({ version: 1, policy });
    expect(durable?.submissionAccount).toEqual(test.account);
    expect(durable?.parts[0]).toMatchObject({ proof: "accepted", confirmed: false, submissionAccount: test.account });
    expect(durable?.observation).toMatchObject({ policy, attempts: 0, nextAt: 1000 });
    expect(durable?.pending).toMatchObject({ acceptedBvid: archive.bvid, submissionState: "accepted" });
    expect(test.options.fetchImpl).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); retained(test);
    expect(vi.getTimerCount()).toBe(0);
  });
});
