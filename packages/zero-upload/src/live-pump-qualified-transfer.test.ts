import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { PartSink } from "./live-pump-part-sink.js";
import { LivePumpSession } from "./live-pump-session.js";
import type { LivePumpSessionOpts, PartSubmitInput } from "./live-pump-session-options.js";
import { reuploadSpoolFile } from "./live-pump-spool-recovery.js";
import { fingerprintLivePumpSource, livePumpStatePath, readLivePumpState } from "./live-pump-state.js";
import { matchesSealedLivePumpTransfer, qualifiedLivePumpTransfer } from "./live-pump-transfer-proof.js";
import type { SegmentRunResult } from "./live-pump-types.js";
import { finalizeRecordedPart } from "./live-pump-validation.js";
import type { PreuploadResult } from "./upos-stream.js";

const roots: string[] = [];
const targetId = "bilibili-upos", stem = "server-native-part";
const archive = { bvid: "qualified-transfer-archive", aid: 7 };
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function login(path: string, value = "qualified-transfer-account") {
  writeFileSync(path, JSON.stringify({ cookies: [{ name: "DedeUserID", value }, { name: "bili_jct", value: "test" }] }));
}
function fixture(maxAttempts = 4) {
  const root = mkdtempSync(join(tmpdir(), "qualified-transfer-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json"); login(cookiesPath);
  const spoolDir = join(root, "spool"), source = join(spoolDir, "part.ts"), alias = join(root, "part.alias");
  const account = readLivePumpAccountIdentity(cookiesPath, targetId);
  const requests: { method: string; url: string; body?: Buffer }[] = [];
  const controls = { positive: false, onComplete: undefined as (() => void) | undefined,
    onMetadata: undefined as (() => void) | undefined };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    requests.push({ method, url: url.toString(), ...(method === "PUT" ? { body: Buffer.from(init!.body as Uint8Array) } : {}) });
    if (method === "GET" && url.pathname === "/preupload") return Response.json({ OK: 1, chunk_size: 4,
      auth: "test", endpoint: "//upload.invalid", biz_id: 1, upos_uri: "upos://bucket/client.ts" });
    if (method === "GET" && url.hostname === "member.bilibili.com") {
      controls.onMetadata?.();
      return Response.json({ code: 0, data: { archive: { ...archive, title: "test", tid: 21 },
        videos: controls.positive ? [{ filename: stem, cid: 10 }] : [] } });
    }
    if (url.hostname === "upload.invalid" && method === "POST" && url.searchParams.has("uploads"))
      return Response.json({ upload_id: "test-upload" });
    if (url.hostname === "upload.invalid" && method === "PUT") return new Response("", { status: 200, headers: { ETag: "test" } });
    if (url.hostname === "upload.invalid" && method === "POST" && url.searchParams.has("uploadId")) {
      controls.onComplete?.(); return Response.json({ OK: 1, key: "/bucket/" + stem + ".ts" });
    }
    throw new Error("unexpected fake transport request");
  });
  const submitter = { accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(async () => ({
      ref: { targetId, id: archive.bvid }, reused: false, partProof: "accepted" })),
    appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>() } satisfies PartSubmitter;
  const options: LivePumpSessionOpts = { room: "qualified-transfer", spoolDir, cookiesPath, title: "test", tid: 21, tag: "test",
    submitter, fetchImpl, qualifiedDelivery: true, requireAccountBinding: true, cleanupConfirmedSpool: false,
    observationPolicy: { maxAttempts, maxActiveMs: 1000, delaysMs: [10] }, observationNow: () => 1000, log: vi.fn() };
  const session = new LivePumpSession(options);
  return { root, source, alias, cookiesPath, account, options, session, submitter, fetchImpl, requests, controls,
    statePath: livePumpStatePath(spoolDir, options.room) };
}
type Fixture = ReturnType<typeof fixture>;
function evidence(test: Fixture) {
  return { source: readFileSync(test.source), alias: readFileSync(test.alias),
    sourceFp: fingerprintLivePumpSource(test.source), aliasFp: fingerprintLivePumpSource(test.alias),
    durable: existsSync(test.statePath) ? readFileSync(test.statePath, "utf8") : undefined };
}
function inputFor(test: Fixture): PartSubmitInput {
  return { index: 0, spoolPath: test.source, bytes: 4, stem, title: "P1", durationSec: 1 };
}
function note(test: Fixture, input: PartSubmitInput) {
  expect(test.session.noteUnconfirmedPart({ ...input, sealed: true, validated: true })).toEqual({ ok: true });
}
async function seal(test: Fixture) {
  const upload: PreuploadResult = { bucket: { chunkSize: 4, auth: "test", endpoint: "//upload.invalid",
    bizId: "1", uposUri: "upos://bucket/client.ts" }, url: "https://upload.invalid/bucket/client.ts", fileName: "client.ts" };
  const sink = new PartSink({ qualifiedDelivery: true, sizeCap: 4, spoolPath: test.source, session: upload,
    chunkSize: 4, fetchImpl: test.fetchImpl, spoolMode: "full" });
  sink.write(Buffer.from("data")); linkSync(test.source, test.alias); sink.seal();
  const result = await sink.finished;
  expect(result).toMatchObject({ chunksUploaded: 1, streamedBytes: 4, spooledBytes: 4 });
  expect(result.sourceFp).toEqual(fingerprintLivePumpSource(test.source));
  const rec: SegmentRunResult = { ...result, exit: { code: 0, signal: null, stderrTail: "" }, sealedBy: "eof", sealedMs: 1000 };
  return { rec, upload, sourceFp: result.sourceFp };
}
async function completePart(test: Fixture) {
  const sealed = await seal(test);
  return finalizeRecordedPart({ qualifiedDelivery: true, transferAuthority: test.session.transferAuthority(0),
    sourceFp: sealed.sourceFp, rec: sealed.rec, session: sealed.upload, cookiesPath: test.cookiesPath,
    fileName: "client.ts", spoolPath: test.source, spoolMode: "full", line: "test", fetchImpl: test.fetchImpl,
    probeDuration: async () => 1, scanDtsGap: async () => null, keepSpool: true });
}
async function accepted(test: Fixture) {
  const done = await completePart(test), input = { ...inputFor(test), transferProof: done.transferProof };
  expect(done.stemOfCompleted).toBe(stem); expect(done.transferProof).toBeDefined(); note(test, input);
  test.session.attachObservationWake(vi.fn());
  expect(await test.session.submitPart(input)).toMatchObject({ ok: false, disposition: "accepted-pending" });
  return input;
}

describe("qualified sealed transfer authority and actual completion", () => {
  it("refuses case before opening a qualified spool without truncating source or alias (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["existing-file", "symlink"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((kind => {
    const test = fixture();
    if (kind === "existing-file") { writeFileSync(test.source, "data"); linkSync(test.source, test.alias); }
    else { writeFileSync(test.alias, "data"); symlinkSync(test.alias, test.source); }
    const before = evidence(test);
    expect(() => new PartSink({ qualifiedDelivery: true, sizeCap: 4, spoolPath: test.source,
      spoolMode: "full", fetchImpl: test.fetchImpl })).toThrow();
    expect(evidence(test)).toEqual(before); expect(test.fetchImpl).not.toHaveBeenCalled();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("binds actual PartSink bytes and server completion to the selected owner before accepted metadata", async () => {
    const test = fixture(), input = await accepted(test);
    expect(test.requests.filter(request => request.method === "PUT").map(request => request.body)).toEqual([Buffer.from("data")]);
    expect(test.requests.filter(request => request.method === "POST")).toHaveLength(2);
    expect(test.requests.filter(request => request.method === "GET")).toHaveLength(0);
    expect(Object.isFrozen(input.transferProof)).toBe(true); expect(Object.isFrozen(input.transferProof!.sourceFp)).toBe(true);
    expect(qualifiedLivePumpTransfer(input, test.session.transferAuthority(0))).toBeUndefined();
    expect(matchesSealedLivePumpTransfer(input, fingerprintLivePumpSource(test.source), test.session.transferAuthority(0))).toBe(true);
    expect(readLivePumpState(test.statePath)).toMatchObject({ submissionAccount: test.account,
      pending: { submissionState: "accepted", stem, submissionAccount: test.account },
      observation: { attempts: 0, policy: test.options.observationPolicy } });
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.source, "utf8")).toBe("data"); expect(readFileSync(test.alias, "utf8")).toBe("data");
  });

  it("rejects case receipt before intent or metadata without deleting evidence (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "spread", "json-clone", "wrong-index", "wrong-stem", "wrong-bytes", "alias-path", "replaced-source", "other-session"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(), shadow = kind === "other-session" ? new LivePumpSession(test.options) : undefined;
    const done = await completePart(test), input = { ...inputFor(test), transferProof: done.transferProof };
    expect(input.transferProof).toBeDefined(); note(test, input);
    if (kind === "missing") input.transferProof = undefined;
    if (kind === "spread") input.transferProof = { ...input.transferProof! };
    if (kind === "json-clone") input.transferProof = JSON.parse(JSON.stringify(input.transferProof));
    if (kind === "wrong-index") input.index = 1;
    if (kind === "wrong-stem") input.stem = "different-native";
    if (kind === "wrong-bytes") input.bytes += 1;
    if (kind === "alias-path") input.spoolPath = test.alias;
    if (kind === "replaced-source") { unlinkSync(test.source); writeFileSync(test.source, "evil"); }
    const owner = shadow ?? test.session, before = evidence(test);
    expect(qualifiedLivePumpTransfer(input, owner.transferAuthority(input.index))).toBeUndefined();
    test.fetchImpl.mockClear();
    expect(await owner.submitPart(input)).toMatchObject({ ok: false, needsManual: true });
    expect(evidence(test)).toEqual(before); expect(readLivePumpState(test.statePath)?.pending).toBeUndefined();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled(); expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("reuploads exact sealed bytes through real preupload, PUT and completion with the original authority", async () => {
    const test = fixture(); writeFileSync(test.source, "data"); linkSync(test.source, test.alias);
    const before = evidence(test), sourceFp = fingerprintLivePumpSource(test.source);
    const result = await reuploadSpoolFile({ qualifiedDelivery: true, transferAuthority: test.session.transferAuthority(0),
      sourceFp, cookiesPath: test.cookiesPath, fileName: "client.ts", spoolPath: test.source, line: "test", fetchImpl: test.fetchImpl });
    expect(result).toMatchObject({ ok: true, stem, chunks: 1, bytes: 4 }); expect(result.transferProof).toBeDefined();
    expect(qualifiedLivePumpTransfer({ ...inputFor(test), transferProof: result.transferProof }, test.session.transferAuthority(0))).toEqual(sourceFp);
    expect(test.requests.filter(request => request.method === "PUT").map(request => request.body)).toEqual([Buffer.from("data")]);
    expect(test.requests.filter(request => request.method === "GET")).toHaveLength(1);
    expect(test.requests.filter(request => request.method === "POST")).toHaveLength(2);
    expect(evidence(test)).toEqual(before); expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  });

  it("case checks the actual account at completion instead of mutable account authority (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["finalize", "reupload"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async mode => {
    const test = fixture(); test.controls.onComplete = () => login(test.cookiesPath, "different-account");
    let proof;
    if (mode === "finalize") proof = (await completePart(test)).transferProof;
    else {
      writeFileSync(test.source, "data"); linkSync(test.source, test.alias);
      const result = await reuploadSpoolFile({ qualifiedDelivery: true, transferAuthority: test.session.transferAuthority(0),
        sourceFp: fingerprintLivePumpSource(test.source), cookiesPath: test.cookiesPath, fileName: "client.ts",
        spoolPath: test.source, line: "test", fetchImpl: test.fetchImpl });
      expect(result.ok).toBe(false); proof = result.transferProof;
    }
    expect(proof).toBeUndefined(); expect(test.requests.some(request => request.method === "PUT")).toBe(true);
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.source, "utf8")).toBe("data"); expect(readFileSync(test.alias, "utf8")).toBe("data");
    expect(readLivePumpState(test.statePath)?.pending).toBeUndefined();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("case rejects a same-size changed source before another transport request (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["finalize", "reupload"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async mode => {
    const test = fixture(), sealed = await seal(test);
    writeFileSync(test.source, "evil"); utimesSync(test.source, 2, 2); test.fetchImpl.mockClear();
    const before = evidence(test);
    if (mode === "finalize") {
      const result = await finalizeRecordedPart({ qualifiedDelivery: true, transferAuthority: test.session.transferAuthority(0),
        sourceFp: sealed.sourceFp, rec: sealed.rec, session: sealed.upload, cookiesPath: test.cookiesPath,
        fileName: "client.ts", spoolPath: test.source, spoolMode: "full", line: "test", fetchImpl: test.fetchImpl,
        probeDuration: async () => 1, scanDtsGap: async () => null, keepSpool: true });
      expect(result.localValidationFailed).toBe(true); expect(result.transferProof).toBeUndefined();
    } else {
      const result = await reuploadSpoolFile({ qualifiedDelivery: true, transferAuthority: test.session.transferAuthority(0),
        sourceFp: sealed.sourceFp, cookiesPath: test.cookiesPath, fileName: "client.ts", spoolPath: test.source,
        line: "test", fetchImpl: test.fetchImpl });
      expect(result.ok).toBe(false); expect(result.transferProof).toBeUndefined();
    }
    expect(test.fetchImpl).not.toHaveBeenCalled(); expect(evidence(test)).toEqual(before);
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not let mutations to original options disable qualification or its selected policy", async () => {
    const test = fixture(), done = await completePart(test), input = inputFor(test); note(test, input);
    test.options.qualifiedDelivery = false; test.options.requireAccountBinding = false;
    test.options.observationPolicy!.maxAttempts += 1;
    const before = evidence(test);
    expect(await test.session.submitPart(input)).toMatchObject({ ok: false, needsManual: true });
    expect(evidence(test)).toEqual(before); expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(test.session.snapshot().deliveryQualification?.policy.maxAttempts).toBe(4);
    expect(qualifiedLivePumpTransfer({ ...input, transferProof: done.transferProof }, test.session.transferAuthority(0))).toBeDefined();
  });

  it("rechecks sealed source after an awaited archive identity read and before persisting intent", async () => {
    const test = fixture(), state = test.session.snapshot(); state.aid = archive.aid;
    writeFileSync(test.statePath, JSON.stringify(state)); test.session = new LivePumpSession(test.options);
    const done = await completePart(test), input = { ...inputFor(test), transferProof: done.transferProof }; note(test, input);
    test.controls.onMetadata = () => { writeFileSync(test.source, "evil"); utimesSync(test.source, 2, 2); };
    expect(await test.session.submitPart(input)).toMatchObject({ ok: false, needsManual: true });
    expect(test.requests.filter(request => request.method === "GET")).toHaveLength(1);
    expect(readLivePumpState(test.statePath)?.pending).toBeUndefined();
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(readFileSync(test.source, "utf8")).toBe("evil"); expect(readFileSync(test.alias, "utf8")).toBe("evil");
  });

  it("retains accepted ownership across case restart without metadata replay (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["positive", "cancelled", "exhausted"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async scenario => {
    const test = fixture(1); await accepted(test); test.session.pauseObservation();
    const acceptedState = readLivePumpState(test.statePath)!;
    test.fetchImpl.mockClear(); test.requests.length = 0;
    const restarted = new LivePumpSession(test.options), controller = new AbortController();
    test.controls.positive = scenario === "positive";
    if (scenario === "cancelled") controller.abort();
    const result = await restarted.recover(controller.signal);
    expect(result.ok).toBe(scenario === "positive");
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1); expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.requests.every(request => request.method === "GET")).toBe(true);
    const durable = readLivePumpState(test.statePath)!;
    if (scenario === "positive") {
      expect(durable.pending).toBeUndefined(); expect(durable.observation).toBeUndefined();
      expect(durable.parts[0]).toMatchObject({ proof: "observed", nativeKey: stem, confirmed: true,
        submissionAccount: test.account, observation: { attempts: 1 } });
      expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
    } else {
      expect(durable.pending).toEqual(acceptedState.pending);
      expect(durable.parts[0]).toEqual(acceptedState.parts[0]);
      expect(durable.observation).toMatchObject({ attempts: scenario === "cancelled" ? 0 : 1 });
      expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
      if (scenario === "exhausted") {
        expect(durable.observation?.exhausted).toBe(true); const before = evidence(test); test.fetchImpl.mockClear();
        expect((await new LivePumpSession(test.options).recover()).ok).toBe(false);
        expect(test.fetchImpl).not.toHaveBeenCalled(); expect(evidence(test)).toEqual(before);
      }
    }
    expect(readFileSync(test.source, "utf8")).toBe("data"); expect(readFileSync(test.alias, "utf8")).toBe("data");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("observes accepted P1 after restart while preserving an unauthorized case P2 placeholder (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["open", "sealed"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async phase => {
    const test = fixture(); await accepted(test);
    const next = join(test.options.spoolDir, "next.ts"), alias = join(test.root, "next.alias");
    writeFileSync(next, "next"); linkSync(next, alias);
    expect(test.session.noteUnconfirmedPart({ index: 1, spoolPath: next, title: "P2", bytes: phase === "open" ? 0 : 4,
      durationSec: 0, sealed: phase === "sealed", validated: phase === "sealed" })).toEqual({ ok: true });
    const placeholder = test.session.snapshot().parts.find(part => part.index === 1)!;
    expect(placeholder.proof).toBeUndefined(); expect(placeholder.nativeKey).toBeUndefined();
    expect(placeholder.stem).toBe(""); expect(placeholder.sourceFp).toBeUndefined();
    const sourceFp = fingerprintLivePumpSource(next);
    test.session.pauseObservation(); test.controls.positive = true; test.requests.length = 0;
    const restarted = new LivePumpSession(test.options);
    expect((await restarted.recover()).ok).toBe(true);
    expect(restarted.snapshot().pending).toBeUndefined();
    expect(readLivePumpState(test.statePath)?.pending).toBeUndefined();
    expect(readLivePumpState(test.statePath)?.parts.find(part => part.index === 0))
      .toMatchObject({ proof: "observed", confirmed: true, nativeKey: stem });
    expect(restarted.snapshot().parts.find(part => part.index === 1)).toEqual(placeholder);
    expect(readLivePumpState(test.statePath)?.parts.find(part => part.index === 1)).toEqual(placeholder);
    expect(test.requests.length).toBeGreaterThan(0); expect(test.requests.every(request => request.method === "GET")).toBe(true);
    expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1); expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart.mock.calls.every(([request]) => request.name === stem)).toBe(true);
    test.fetchImpl.mockClear();
    expect(await restarted.submitPart({ index: 1, spoolPath: next, title: "P2", bytes: 4, durationSec: 1, stem: "unqualified-P2" }))
      .toMatchObject({ ok: false, needsManual: true });
    expect(test.fetchImpl).not.toHaveBeenCalled(); expect(test.submitter.ensureStreamedArchive).toHaveBeenCalledTimes(1);
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(readFileSync(next, "utf8")).toBe("next");
    expect(readFileSync(alias, "utf8")).toBe("next"); expect(fingerprintLivePumpSource(next)).toEqual(sourceFp);
    expect(fingerprintLivePumpSource(alias)).toEqual(sourceFp); expect(readFileSync(test.source, "utf8")).toBe("data");
    expect(readFileSync(test.alias, "utf8")).toBe("data");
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
