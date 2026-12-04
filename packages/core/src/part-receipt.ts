import { isDeepStrictEqual } from "node:util";
import { isAbsolute, relative } from "node:path";
import type { ArchiveRef } from "./upload-target.js";
import type { SubmissionAccountIdentity } from "./upload-submitter.js";

export const QUALIFIED_PART_RECEIPT_CAPABILITY = "upload-part-receipt-v1" as const;

export interface LivePumpSourceFingerprint { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; }

export interface SealedSource {
  readonly path: string;
  readonly root: string;
  readonly rootDev: number;
  readonly rootIno: number;
  readonly ctimeMs: number;

  readonly fp: Readonly<LivePumpSourceFingerprint>;
}

export type PartOrigin =
  | {
    readonly kind: "hub";
    readonly nodeId: string;
    readonly orderKey: string;
    readonly planGeneration: number;
    readonly journalGeneration: string;
  }
  | {
    readonly kind: "local";
    readonly orderKey: string;
    readonly generation: number;
  };

export interface PartSubject {
  readonly jobId: string;
  readonly index: number;
  readonly origin: PartOrigin;
  readonly account: Readonly<SubmissionAccountIdentity>;
  readonly source: SealedSource;
}

export interface ObservationPolicy {
  readonly maxAttempts: number;
  readonly maxActiveMs: number;
  readonly delaysMs: readonly number[];
}

export interface ObservationAccounting {
  readonly attempts: number;
  readonly consumedActiveMs: number;
  readonly nextAt: number;
  readonly activeDeadlineAt: number | null;
  readonly exhausted: boolean;
}

interface ReceiptBase {
  readonly version: 1;

  readonly revision: number;
  readonly subject: PartSubject;
  readonly policy: ObservationPolicy | null;
}

export interface PartMemberMetadata {
  readonly title: string;
  readonly description: string;
}

export interface QueuedPartReceipt extends ReceiptBase {
  readonly stage: "queued";
}

export interface PreparedPartReceipt extends ReceiptBase {
  readonly stage: "prepared";
  readonly nativePartKey: string;
  readonly transferredBytes: number;
  readonly transferSha256: string;
  readonly member: PartMemberMetadata;
}

export interface MetadataIntent {

  readonly archive: ArchiveRef | null;
  readonly startedAt: number;
  readonly requiredPredecessors: readonly string[];
  readonly prefixHash: string;
}

export type SubmissionFact =
  | { readonly state: "intent" }
  | { readonly state: "accepted"; readonly ref: ArchiveRef; readonly acceptedAt: number }
  | { readonly state: "unknown"; readonly reason: string };

export type ObservationFact =
  | { readonly state: "pending"; readonly accounting: ObservationAccounting }
  | { readonly state: "held"; readonly reason: string; readonly accounting: ObservationAccounting }
  | {
    readonly state: "observed";
    readonly ref: ArchiveRef;
    readonly nativePartKey: string;
    readonly account: SubmissionAccountIdentity;
    readonly observedAt: number;
    readonly basis: "authenticated-member-view";
    readonly accounting: ObservationAccounting;
  };

export interface SubmittedPartReceipt extends ReceiptBase {
  readonly stage: "submitted";
  readonly nativePartKey: string;
  readonly transferredBytes: number;
  readonly transferSha256: string;
  readonly member: PartMemberMetadata;
  readonly intent: MetadataIntent;
  readonly submission: SubmissionFact;
  readonly observation: ObservationFact;
}

export interface RejectedPartReceipt extends ReceiptBase {
  readonly stage: "rejected";
  readonly nativePartKey: string;
  readonly transferredBytes: number;
  readonly transferSha256: string;
  readonly member: PartMemberMetadata;
  readonly intent: MetadataIntent;
  readonly rejection: { readonly kind: "confirmed-not-submitted"; readonly evidence: string };
}

export type PartReceipt =
  | QueuedPartReceipt
  | PreparedPartReceipt
  | SubmittedPartReceipt
  | RejectedPartReceipt;

export type ObservedPartReceipt = SubmittedPartReceipt & {
  readonly observation: Extract<ObservationFact, { state: "observed" }>;
};

export type PartReceiptRead =
  | { readonly kind: "qualified"; readonly receipt: PartReceipt }
  | { readonly kind: "legacy-or-missing" }
  | { readonly kind: "invalid"; readonly reason: string };

export type ReceiptTransition =
  | { readonly kind: "prepared"; readonly nativePartKey: string; readonly transferredBytes: number;
    readonly transferSha256: string; readonly member: PartMemberMetadata }
  | { readonly kind: "intent"; readonly intent: MetadataIntent }
  | { readonly kind: "accepted"; readonly ref: ArchiveRef; readonly at: number }
  | { readonly kind: "unknown"; readonly reason: string }
  | { readonly kind: "explicit-rejection"; readonly evidence: string }
  | { readonly kind: "rate-limited-before-submit" }
  | { readonly kind: "reserve-observation-request"; readonly now: number }
  | { readonly kind: "observation-unresolved"; readonly now: number; readonly activeMs: number }
  | {
    readonly kind: "observed";
    readonly ref: ArchiveRef;
    readonly account: SubmissionAccountIdentity;
    readonly nativePartKey: string;
    readonly at: number;
    readonly activeMs: number;
  }
  | { readonly kind: "observation-hold"; readonly reason: string; readonly now: number };

export interface PartReceiptPort {
  current(): PartReceipt;
  assertCurrent(expectedRevision: number): void;

  commit(expectedRevision: number, transition: ReceiptTransition): PartReceipt;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value === value.trim();
const whole = (value: unknown, minimum = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every(key => keys.includes(key));
const account = (value: unknown): value is SubmissionAccountIdentity => record(value)
  && onlyKeys(value, ["targetId", "accountHash"]) && text(value.targetId)
  && typeof value.accountHash === "string" && /^[a-f0-9]{64}$/.test(value.accountHash);
const ref = (value: unknown, target: string): value is ArchiveRef => record(value)
  && onlyKeys(value, ["targetId", "id"]) && value.targetId === target && text(value.id);
const sameRef = (left: ArchiveRef, right: ArchiveRef): boolean => left.targetId === right.targetId && left.id === right.id;
const accountMatches = (left: SubmissionAccountIdentity, right: SubmissionAccountIdentity): boolean => left.targetId === right.targetId && left.accountHash === right.accountHash;

export function validObservationPolicy(value: unknown): value is ObservationPolicy {
  return record(value) && onlyKeys(value, ["maxAttempts", "maxActiveMs", "delaysMs"]) && whole(value.maxAttempts, 1) && whole(value.maxActiveMs, 1)
    && Array.isArray(value.delaysMs) && value.delaysMs.length > 0 && value.delaysMs.every(delay => whole(delay));
}

function validSubject(value: unknown): value is PartSubject {
  if (!record(value) || !onlyKeys(value, ["jobId", "index", "origin", "account", "source"])
    || !text(value.jobId) || !whole(value.index, 1) || !record(value.origin) || !account(value.account)
    || !record(value.source) || !text(value.source.path) || !text(value.source.root)
    || !isAbsolute(value.source.path) || !isAbsolute(value.source.root)
    || !onlyKeys(value.source, ["path", "root", "rootDev", "rootIno", "ctimeMs", "fp"])
    || !whole(value.source.rootDev) || !whole(value.source.rootIno) || !time(value.source.ctimeMs) || !record(value.source.fp)) return false;
  const fingerprint = value.source.fp;
  const suffix = relative(value.source.root, value.source.path);
  if (suffix === ".." || suffix.startsWith("../") || suffix.startsWith("..\\") || isAbsolute(suffix)) return false;
  if (!onlyKeys(fingerprint, ["dev", "ino", "size", "mtimeMs"]) || !whole(fingerprint.dev)
    || !whole(fingerprint.ino) || !whole(fingerprint.size, 1) || !time(fingerprint.mtimeMs)) return false;
  const origin = value.origin;
  return text(origin.orderKey) && (origin.kind === "local" ? onlyKeys(origin, ["kind", "orderKey", "generation"]) && whole(origin.generation, 1)
    : origin.kind === "hub" && onlyKeys(origin, ["kind", "nodeId", "orderKey", "planGeneration", "journalGeneration"])
      && text(origin.nodeId) && whole(origin.planGeneration, 1) && text(origin.journalGeneration));
}

function validAccounting(value: unknown, policy: ObservationPolicy | null): value is ObservationAccounting {
  if (policy === null) return record(value)
    && onlyKeys(value, ["attempts", "consumedActiveMs", "nextAt", "activeDeadlineAt", "exhausted"])
    && value.attempts === 0 && value.consumedActiveMs === 0 && value.nextAt === 0
    && value.activeDeadlineAt === null && value.exhausted === false;
  return record(value) && onlyKeys(value, ["attempts", "consumedActiveMs", "nextAt", "activeDeadlineAt", "exhausted"])
    && whole(value.attempts) && value.attempts <= policy.maxAttempts
    && time(value.consumedActiveMs) && value.consumedActiveMs <= policy.maxActiveMs
    && time(value.nextAt) && (value.activeDeadlineAt === null || time(value.activeDeadlineAt))
    && typeof value.exhausted === "boolean";
}

function validReceipt(value: unknown): value is PartReceipt {
  if (!record(value) || value.version !== 1 || !whole(value.revision, 1)
    || !validSubject(value.subject) || (value.policy !== null && !validObservationPolicy(value.policy))) return false;
  const baseKeys = ["version", "revision", "stage", "subject", "policy"];
  if (value.stage === "queued") return onlyKeys(value, baseKeys);
  if (!text(value.nativePartKey) || value.transferredBytes !== value.subject.source.fp.size
    || typeof value.transferSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.transferSha256)
    || !record(value.member) || !onlyKeys(value.member, ["title", "description"])
    || !text(value.member.title) || typeof value.member.description !== "string") return false;
  const preparedKeys = [...baseKeys, "nativePartKey", "transferredBytes", "transferSha256", "member"];
  if (value.stage === "prepared") return onlyKeys(value, preparedKeys);
  const target = value.subject.account.targetId;
  if (!record(value.intent) || !onlyKeys(value.intent, ["archive", "startedAt", "requiredPredecessors", "prefixHash"])
    || typeof value.intent.prefixHash !== "string" || !/^[a-f0-9]{64}$/.test(value.intent.prefixHash)
    || !(value.intent.archive === null || ref(value.intent.archive, target))
    || !time(value.intent.startedAt) || !Array.isArray(value.intent.requiredPredecessors)
    || value.intent.requiredPredecessors.length !== value.subject.index - 1
    || (value.intent.archive === null ? value.subject.index !== 1 : value.subject.index === 1)
    || !value.intent.requiredPredecessors.every(text)
    || new Set(value.intent.requiredPredecessors).size !== value.intent.requiredPredecessors.length
    || value.intent.requiredPredecessors.includes(value.nativePartKey)) return false;
  if (value.stage === "rejected") return onlyKeys(value, [...preparedKeys, "intent", "rejection"]) && record(value.rejection)
    && onlyKeys(value.rejection, ["kind", "evidence"])
    && value.rejection.kind === "confirmed-not-submitted" && text(value.rejection.evidence);
  if (value.stage !== "submitted" || !onlyKeys(value, [...preparedKeys, "intent", "submission", "observation"])
    || !record(value.submission) || !record(value.observation)
    || !validAccounting(value.observation.accounting, value.policy)) return false;
  const submission = value.submission;
  if (submission.state === "accepted") {
    if (!onlyKeys(submission, ["state", "ref", "acceptedAt"]) || !ref(submission.ref, target) || !time(submission.acceptedAt)
      || (value.intent.archive && !sameRef(value.intent.archive, submission.ref))) return false;
  } else if (submission.state === "unknown") {
    if (!onlyKeys(submission, ["state", "reason"]) || !text(submission.reason)) return false;
  } else if (submission.state !== "intent" || !onlyKeys(submission, ["state"])) return false;
  const observation = value.observation;
  const accounting = observation.accounting as ObservationAccounting;
  if (observation.state === "pending") return value.policy !== null && onlyKeys(observation, ["state", "accounting"]);
  if (observation.state === "held") return onlyKeys(observation, ["state", "reason", "accounting"])
    && text(observation.reason) && accounting.activeDeadlineAt === null;
  return value.policy !== null && observation.state === "observed" && ref(observation.ref, target)
    && onlyKeys(observation, ["state", "ref", "nativePartKey", "account", "observedAt", "basis", "accounting"])
    && accounting.activeDeadlineAt === null && accounting.attempts > 0
    && observation.nativePartKey === value.nativePartKey && time(observation.observedAt)
    && observation.basis === "authenticated-member-view" && account(observation.account)
    && accountMatches(observation.account, value.subject.account)
    && (!value.intent.archive || sameRef(value.intent.archive, observation.ref))
    && (submission.state !== "accepted" || sameRef(submission.ref as ArchiveRef, observation.ref));
}

function freezeReceipt<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeReceipt(child);
    Object.freeze(value);
  }
  return value;
}

export function decodePartReceipt(value: unknown): PartReceiptRead {
  if (value === null || value === undefined) return { kind: "legacy-or-missing" };
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : structuredClone(value);
    return validReceipt(parsed) ? { kind: "qualified", receipt: freezeReceipt(parsed) }
      : { kind: "invalid", reason: "Malformed qualified part receipt; preserve source and intent" };
  } catch {
    return { kind: "invalid", reason: "Unreadable qualified part receipt; preserve source and intent" };
  }
}

function requireReceipt(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error("part receipt: " + reason);
}

function accountingAfter(receipt: SubmittedPartReceipt, now: number, activeMs: number): ObservationAccounting {
  requireReceipt(receipt.policy !== null, "no automatic observation policy selected");
  requireReceipt(time(now) && time(activeMs), "invalid observation accounting");
  const previous = receipt.observation.accounting;
  const consumedActiveMs = Math.min(receipt.policy.maxActiveMs, previous.consumedActiveMs + activeMs);
  return {
    attempts: previous.attempts, consumedActiveMs,
    nextAt: now + receipt.policy.delaysMs[Math.min(previous.attempts, receipt.policy.delaysMs.length - 1)]!,
    activeDeadlineAt: null,
    exhausted: previous.attempts >= receipt.policy.maxAttempts || consumedActiveMs >= receipt.policy.maxActiveMs,
  };
}

export function interruptedObservationActiveMs(receipt: SubmittedPartReceipt, now: number): number {
  const accounting = receipt.observation.accounting;
  if (accounting.activeDeadlineAt === null || receipt.policy === null) return 0;
  const remaining = receipt.policy.maxActiveMs - accounting.consumedActiveMs;
  const startedAt = accounting.activeDeadlineAt - remaining;
  return !time(now) || now < startedAt ? remaining : Math.min(remaining, now - startedAt);
}

export function advancePartReceipt(previous: PartReceipt, change: ReceiptTransition): PartReceipt {
  requireReceipt(validReceipt(previous), "invalid previous receipt");
  const base = { version: 1 as const, revision: previous.revision + 1, subject: previous.subject, policy: previous.policy };
  let next: PartReceipt;
  if (change.kind === "prepared") {
    requireReceipt(previous.stage === "queued", "transfer already prepared or dispatched");
    next = { ...base, stage: "prepared", nativePartKey: change.nativePartKey, transferredBytes: change.transferredBytes,
      transferSha256: change.transferSha256, member: structuredClone(change.member) };
  } else if (change.kind === "intent") {
    requireReceipt(previous.stage === "prepared", "metadata intent already exists");
    next = { ...base, stage: "submitted", nativePartKey: previous.nativePartKey, transferredBytes: previous.transferredBytes, member: previous.member,
      transferSha256: previous.transferSha256,
      intent: structuredClone(change.intent), submission: { state: "intent" },
      observation: previous.policy === null
        ? { state: "held", reason: "No automatic observation policy selected; source retained",
          accounting: { attempts: 0, consumedActiveMs: 0, nextAt: 0, activeDeadlineAt: null, exhausted: false } }
        : { state: "pending", accounting: { attempts: 0, consumedActiveMs: 0,
          nextAt: change.intent.startedAt + previous.policy.delaysMs[0]!, activeDeadlineAt: null, exhausted: false } } };
  } else {
    requireReceipt(previous.stage === "submitted", "no protected metadata intent");
    requireReceipt(previous.observation.state !== "observed", "observation is immutable");
    switch (change.kind) {
      case "accepted":
        requireReceipt(previous.submission.state !== "accepted", "acceptance is immutable");
        next = { ...previous, ...base, submission: { state: "accepted", ref: change.ref, acceptedAt: change.at } };
        break;
      case "unknown":
        requireReceipt(previous.submission.state !== "accepted", "cannot demote acceptance");
        next = { ...previous, ...base, submission: { state: "unknown", reason: change.reason } };
        break;
      case "explicit-rejection":
        requireReceipt(previous.submission.state === "intent", "cannot reject an accepted or ambiguous submission");
        next = { ...base, stage: "rejected", nativePartKey: previous.nativePartKey,
          transferredBytes: previous.transferredBytes, transferSha256: previous.transferSha256, member: previous.member, intent: previous.intent,
          rejection: { kind: "confirmed-not-submitted", evidence: change.evidence } };
        break;
      case "rate-limited-before-submit":
        // B站按提交次数限流（601/21566/21540/21186）是明确的"本次未提交"，可以在冷却后
        // 重新提交。把 receipt 从 intent 退回 prepared，既保留已传输的 native 文件，也避免
        // 把可重试的拒绝写成"结果未知"而永久挡住整场。
        requireReceipt(previous.submission.state === "intent", "only an unaccepted metadata intent may return to prepared");
        next = { ...base, stage: "prepared", nativePartKey: previous.nativePartKey,
          transferredBytes: previous.transferredBytes, transferSha256: previous.transferSha256, member: previous.member };
        break;
      case "reserve-observation-request": {
        requireReceipt(previous.policy !== null, "no automatic observation policy selected");
        const accounting = previous.observation.accounting;
        requireReceipt(previous.observation.state === "pending" && !accounting.exhausted
          && time(change.now) && (accounting.activeDeadlineAt === null ? change.now >= accounting.nextAt : change.now < accounting.activeDeadlineAt)
          && accounting.attempts < previous.policy.maxAttempts && accounting.consumedActiveMs < previous.policy.maxActiveMs,
        "observation is not due or budget is exhausted");
        next = { ...previous, ...base, observation: { state: "pending", accounting: { ...accounting,
          attempts: accounting.attempts + 1,
          activeDeadlineAt: accounting.activeDeadlineAt ?? change.now + previous.policy.maxActiveMs - accounting.consumedActiveMs } } };
        break;
      }
      case "observation-unresolved": {
        requireReceipt(previous.observation.state === "pending" && previous.observation.accounting.activeDeadlineAt !== null,
          "no active observation reservation");
        const accounting = accountingAfter(previous, change.now, change.activeMs);
        next = { ...previous, ...base, observation: accounting.exhausted
          ? { state: "held", reason: "Selected observation budget exhausted; source retained", accounting }
          : { state: "pending", accounting } };
        break;
      }
      case "observation-hold":
        requireReceipt(text(change.reason) && time(change.now), "invalid hold");
        next = { ...previous, ...base, observation: { state: "held", reason: change.reason,
          accounting: { ...previous.observation.accounting, activeDeadlineAt: null } } };
        break;
      case "observed":
        requireReceipt(previous.observation.accounting.attempts > 0 && previous.observation.accounting.activeDeadlineAt !== null,
          "positive observation has no reserved request");
        next = { ...previous, ...base, observation: { state: "observed", ref: change.ref,
          account: change.account, nativePartKey: change.nativePartKey, observedAt: change.at,
          basis: "authenticated-member-view", accounting: accountingAfter(previous, change.at, change.activeMs) } };
        break;
    }
  }
  requireReceipt(validReceipt(next), "invalid transition payload or identity conflict");
  return freezeReceipt(next);
}

export function qualifyObservedPart(receipt: PartReceipt, expected: PartSubject): ObservedPartReceipt | null {
  const decoded = decodePartReceipt(receipt);
  if (decoded.kind !== "qualified" || decoded.receipt.stage !== "submitted"
    || decoded.receipt.observation.state !== "observed" || !isDeepStrictEqual(decoded.receipt.subject, expected)) return null;
  return decoded.receipt as ObservedPartReceipt;
}
