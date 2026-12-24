import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  advancePartReceipt, decodePartReceipt, isUploadRateLimited,
  type DeliverPartInput, type DeliverPartResult, type PartReceipt, type ReceiptTransition,
  type PreparedPartReceipt, type SubmittedPartReceipt, type UploadFile,
} from "@drec/core";
import {
  bindLivePumpAccountFetch, lookupArchive, readLivePumpAccountIdentity, submitStudio, UposRateLimited,
  type StudioArchive, type StudioInput,
} from "@drec/zero-upload";
import { DEFAULT_TID } from "./biliup-target.js";

interface NativeDeliveryDeps {
  now: () => number;
  fetchImpl: typeof fetch;
  transfer(file: UploadFile, control: {
    signal: AbortSignal; assertCurrent: () => void; fetchImpl: typeof fetch;
  }): Promise<{ video: StudioInput["videos"][number]; transferSha256: string; transferredBytes: number }>;
}

const TARGET = "bilibili-upos";
const same = isDeepStrictEqual;
const reasonOf = (error: unknown): string => error instanceof Error ? error.message : "Native delivery failed; source retained";

export async function deliverNativePart(input: DeliverPartInput, deps: NativeDeliveryDeps): Promise<DeliverPartResult> {
  const decoded = decodePartReceipt(input.receipt);
  if (decoded.kind !== "qualified") throw new Error("Qualified native receipt required; source retained");
  let receipt = decoded.receipt;
  const credential = { ...input.cred };
  const assertCheckpoint = () => {
    input.signal.throwIfAborted();
    input.assertOwner();
    input.checkpoint.assertCurrent(receipt.revision);
    if (!same(input.checkpoint.current(), receipt)) throw new Error("Native receipt changed; source retained");
  };
  assertCheckpoint();
  const commit = (transition: ReceiptTransition): PartReceipt => {
    assertCheckpoint();
    const expected = advancePartReceipt(receipt, transition);
    const saved = input.checkpoint.commit(receipt.revision, transition);
    if (!same(saved, expected) || !same(input.checkpoint.current(), expected))
      throw new Error("Native receipt checkpoint was not durably acknowledged; source retained");
    receipt = expected;
    return receipt;
  };
  const submitted = (): SubmittedPartReceipt => {
    if (receipt.stage !== "submitted") throw new Error("Protected submission checkpoint required");
    return receipt;
  };
  const hold = (reason: string): DeliverPartResult => ({ kind: "hold", receipt, reason });
  const assertAccount = () => {
    if (credential.targetId !== TARGET || receipt.subject.account.targetId !== TARGET
      || !same(readLivePumpAccountIdentity(credential.locator, TARGET), receipt.subject.account))
      throw new Error("Native submission account changed; source retained");
  };
  const assertSource = () => {
    const source = receipt.subject.source;
    const root = statSync(source.root);
    const file = lstatSync(source.path);
    if (!root.isDirectory() || realpathSync(source.root) !== source.root
      || root.dev !== source.rootDev || root.ino !== source.rootIno
      || !file.isFile() || file.isSymbolicLink() || realpathSync(source.path) !== source.path
      || file.dev !== source.fp.dev || file.ino !== source.fp.ino
      || file.size !== source.fp.size || file.mtimeMs !== source.fp.mtimeMs
      || file.ctimeMs !== source.ctimeMs)
      throw new Error("Enrolled native source changed; source retained");
  };
  const assertCurrent = () => { assertCheckpoint(); assertAccount(); assertSource(); };
  const digestSource = async (): Promise<string> => {
    assertCurrent();
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(receipt.subject.source.path, { highWaterMark: 1024 * 1024, signal: input.signal })) {
      assertCurrent();
      size += chunk.length;
      hash.update(chunk);
    }
    assertCurrent();
    if (size !== receipt.subject.source.fp.size) throw new Error("Sealed source digest coverage changed; source retained");
    return hash.digest("hex");
  };
  const accountFetch = bindLivePumpAccountFetch(credential.locator, receipt.subject.account, deps.fetchImpl, assertCurrent);
  const guardedFetch: typeof fetch = (request, init) => {
    assertCurrent();
    const requestSignal = init?.signal ?? (request instanceof Request ? request.signal : undefined);
    return accountFetch(request, { ...init, signal: requestSignal
      ? AbortSignal.any([input.signal, requestSignal]) : input.signal });
  };
  const archiveAccountMatches = (raw: Record<string, unknown>): boolean => {
    const data = raw.data as { archive?: { mid?: unknown } } | undefined;
    const mid = data?.archive?.mid;
    return mid === undefined || (/^[1-9][0-9]*$/.test(String(mid))
      && createHash("sha256").update("bilibili:" + String(mid)).digest("hex") === receipt.subject.account.accountHash);
  };

  if (input.mode === "observe") {
    if (receipt.stage !== "submitted") return hold("Only a protected submission may be observed; source retained");
    if (receipt.observation.state === "observed") return { kind: "observed", receipt: receipt as import("@drec/core").ObservedPartReceipt };
    if (receipt.policy === null || receipt.observation.state === "held") return { kind: "awaiting-observation", receipt };
    const ref = receipt.submission.state === "accepted" ? receipt.submission.ref : receipt.intent.archive;
    if (!ref) {
      commit({ kind: "observation-hold", now: deps.now(), reason: "Create response lost without an exact archive reference; manual review required; source retained" });
      return hold("No exact archive reference; GET discovery and POST replay are forbidden; source retained");
    }
    const startedAt = deps.now();
    const monotonicStart = performance.now();
    const remaining = receipt.policy.maxActiveMs - receipt.observation.accounting.consumedActiveMs;
    const activeMs = () => deps.now() < startedAt ? remaining
      : Math.min(remaining, Math.max(0, deps.now() - startedAt, performance.now() - monotonicStart));
    let reserved = false;
    let invalidResponse = false;
    const observerFetch: typeof fetch = async (request, init) => {
      assertCurrent();
      if ((init?.method ?? "GET").toUpperCase() !== "GET") throw new Error("Observation must be GET-only");
      if (receipt.stage !== "submitted" || deps.now() < startedAt || activeMs() >= remaining)
        throw new Error("Selected observation active budget exhausted; source retained");
      commit({ kind: "reserve-observation-request", now: deps.now() });
      reserved = true;
      if (receipt.stage !== "submitted") throw new Error("Observation receipt changed");
      const deadline = receipt.observation.accounting.activeDeadlineAt;
      if (deadline === null || deadline <= deps.now()) throw new Error("Selected observation deadline expired; source retained");
      const requestSignal = init?.signal ?? (request instanceof Request ? request.signal : undefined);
      const signal = AbortSignal.any([input.signal, ...(requestSignal ? [requestSignal] : []),
        AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(deadline - deps.now(), remaining - activeMs(), 2_147_483_647))))]);
      const response = await accountFetch(request, { ...init, signal });
      signal.throwIfAborted();
      return response;
    };
    let archive: StudioArchive | undefined;
    try {
      assertCurrent();
      if (await digestSource() !== receipt.transferSha256) throw new Error("Observed source digest differs from transferred bytes; source retained");
      const found = await lookupArchive({ cookiesPath: credential.locator, bvid: ref.id, strict: true, signal: input.signal, fetchImpl: observerFetch });
      assertCurrent();
      if (deps.now() < startedAt || activeMs() >= remaining) throw new Error("Late observation response; selected active budget exhausted; source retained");
      archive = found.archive;
      invalidResponse = found.raw.nativeProofInvalid === true || !archiveAccountMatches(found.raw);
    } catch (error) {
      input.log?.("archive observation failed: " + String(error));
      assertCheckpoint();
      if (!reserved) {
        commit({ kind: "observation-hold", now: deps.now(), reason: reasonOf(error) });
        return hold(reasonOf(error));
      }
    }
    if (receipt.stage !== "submitted") throw new Error("Observation checkpoint changed");
    const current = submitted();
    const own = archive?.videos.find(video => video.filename === current.nativePartKey);
    if (archive && (archive.bvid !== ref.id || (own && (own.title !== receipt.member.title
      || (own.desc ?? "") !== receipt.member.description)))) invalidResponse = true;
    if (invalidResponse) {
      if (reserved) commit({ kind: "observation-unresolved", now: deps.now(), activeMs: activeMs() });
      commit({ kind: "observation-hold", now: deps.now(), reason: "Authenticated archive or own native member conflicts with receipt; source retained" });
      return hold("Authenticated archive or own native member conflicts with receipt; source retained");
    }
    if (archive && own) {
      commit({ kind: "observed", ref, account: receipt.subject.account, nativePartKey: receipt.nativePartKey, at: deps.now(), activeMs: activeMs() });
      return { kind: "observed", receipt: receipt as import("@drec/core").ObservedPartReceipt };
    }
    if (reserved) commit({ kind: "observation-unresolved", now: deps.now(), activeMs: activeMs() });
    return { kind: "awaiting-observation", receipt: submitted() };
  }

  if (receipt.stage !== "queued" && receipt.stage !== "prepared") return hold("Protected submission cannot be replayed; source retained");
  const fence = structuredClone(input.fence);
  const file = { ...input.file };
  const archiveMeta = structuredClone(input.archive);
  const keys = fence.members.map(member => member.nativePartKey);
  if (file.path !== receipt.subject.source.path || file.source !== undefined
    || (file.size !== undefined && file.size !== receipt.subject.source.fp.size)
    || !/^[a-f0-9]{64}$/.test(fence.prefixHash) || keys.length !== receipt.subject.index - 1
    || !same(keys, fence.requiredPredecessors) || new Set(keys).size !== keys.length
    || fence.predecessorRevisions.length !== keys.length
    || (keys.length === 0 ? fence.ref !== null : fence.ref?.targetId !== TARGET || !fence.ref.id)
    || fence.members.some(member => !member.nativePartKey || typeof member.title !== "string" || typeof member.description !== "string"))
    return hold("Incomplete or conflicting contiguous archive prefix; source retained");
  const member = { title: file.title ?? basename(file.path), description: "" };
  try { assertCurrent(); } catch (error) { return hold(reasonOf(error)); }
  let justPrepared = false;
  if (receipt.stage === "queued") {
    const transferred = await deps.transfer({ ...file, size: receipt.subject.source.fp.size }, {
      signal: input.signal, assertCurrent, fetchImpl: guardedFetch,
    });
    assertCurrent();
    if (transferred.transferredBytes !== receipt.subject.source.fp.size
      || transferred.transferSha256 !== await digestSource()
      || !transferred.video.filename || transferred.video.filename !== transferred.video.filename.trim())
      return hold("Native transfer proof does not cover the sealed source; source retained");
    commit({ kind: "prepared", nativePartKey: transferred.video.filename, transferredBytes: transferred.transferredBytes,
      transferSha256: transferred.transferSha256, member });
    justPrepared = true;
  }
  if (receipt.stage !== "prepared") throw new Error("Prepared checkpoint required");
  const prepared: PreparedPartReceipt = receipt;
  try {
    if (!same(prepared.member, member) || keys.includes(prepared.nativePartKey)
      || (!justPrepared && await digestSource() !== prepared.transferSha256)) return hold("Prepared member or source conflicts with sealed transfer; source retained");
  } catch (error) { return hold(reasonOf(error)); }
  let existing: StudioArchive | undefined;
  if (fence.ref) {
    const found = await lookupArchive({ cookiesPath: credential.locator, bvid: fence.ref.id, strict: true, signal: input.signal, fetchImpl: guardedFetch });
    assertCurrent();
    existing = found.archive;
    if (!found.ok || !existing || existing.bvid !== fence.ref.id || !archiveAccountMatches(found.raw))
      return hold("Exact authenticated archive unavailable or account conflicts before edit; source retained");
    let lastIndex = -1;
    for (const video of existing.videos) {
      const index = keys.indexOf(video.filename);
      const pinned = fence.members[index];
      if (!pinned || index <= lastIndex || video.title !== pinned.title || (video.desc ?? "") !== pinned.description)
        return hold("Unexpected or conflicting archive member; exclusive writer boundary violated; source retained");
      lastIndex = index;
    }
  }
  assertCurrent();
  commit({ kind: "intent", intent: { archive: fence.ref, startedAt: deps.now(), requiredPredecessors: keys, prefixHash: fence.prefixHash } });
  let metadataHttpOk = false;
  const submitFetch: typeof fetch = async (request, init) => {
    assertCurrent();
    if (receipt.stage !== "submitted" || receipt.submission.state !== "intent"
      || receipt.intent.prefixHash !== fence.prefixHash) throw new Error("Durable metadata intent required before POST");
    const response = await guardedFetch(request, init);
    metadataHttpOk = response.ok;
    return response;
  };
  let result: Awaited<ReturnType<typeof submitStudio>>;
  try {
    result = await submitStudio({
      cookiesPath: credential.locator,
      title: existing?.title ?? archiveMeta.title,
      tid: existing?.tid ?? archiveMeta.tid ?? DEFAULT_TID,
      tag: existing?.tag ?? (archiveMeta.tags ?? []).join(","),
      desc: existing ? existing.desc ?? "" : archiveMeta.desc ?? "",
      private: existing?.private ?? archiveMeta.policy?.visibility !== "public",
      videos: [...fence.members.map(part => ({ filename: part.nativePartKey, title: part.title, desc: part.description })),
        { filename: prepared.nativePartKey, title: prepared.member.title, desc: prepared.member.description }],
      ...(existing ? { aid: existing.aid } : {}), fetchImpl: submitFetch,
    });
  } catch (error) {
    input.log?.("metadata request failed: " + String(error));
    // A rate-limited metadata POST was explicitly refused; retry is safe after cooldown. Roll the
    // intent back to prepared so upload-part can defer instead of pinning the part as unknown.
    if (isUploadRateLimited(error)) {
      commit({ kind: "rate-limited-before-submit" });
      throw new UposRateLimited({ stage: "metadata", raw: String(error) });
    }
    commit({ kind: "unknown", reason: "Metadata request outcome is uncertain; source retained; never replay POST" });
    return { kind: "awaiting-observation", receipt: submitted() };
  }
  if (!metadataHttpOk || !result.ok || (fence.ref ? (result.bvid !== undefined && result.bvid !== fence.ref.id)
    || (result.aid !== undefined && result.aid !== existing!.aid) : !result.bvid)) {
    if (isUploadRateLimited(JSON.stringify(result.raw))) {
      commit({ kind: "rate-limited-before-submit" });
      throw new UposRateLimited(result.raw);
    }
    input.log?.("metadata response rejected: " + JSON.stringify(result.raw));
    commit({ kind: "unknown", reason: "Metadata response cannot prove exact archive acceptance; source retained; never replay POST" });
  } else {
    const ref = fence.ref ?? { targetId: TARGET, id: result.bvid! };
    commit({ kind: "accepted", ref, at: deps.now() });
  }
  return { kind: "awaiting-observation", receipt: submitted() };
}
