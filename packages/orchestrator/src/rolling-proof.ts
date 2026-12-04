import { isDeepStrictEqual } from "node:util";
import { decodePartReceipt, observedRollingOrder, validRollingManifest, type RollingOrderStatus } from "@drec/core";

export interface RollingProjection {
  v: 1;
  kind: "rolling";
  workerId: string;
  orderKey: string;
  status: RollingOrderStatus | null;
}

const sameIntentSemantics = (a: { archive: unknown; prefixHash: string; requiredPredecessors: readonly string[] }, b: typeof a): boolean =>
  isDeepStrictEqual(a.archive, b.archive) && a.prefixHash === b.prefixHash
  && isDeepStrictEqual(a.requiredPredecessors, b.requiredPredecessors);

export function validRollingStatus(status: RollingOrderStatus): boolean {
  if (!status || !validRollingManifest(status.manifest) || !Array.isArray(status.parts)) return false;
  const sources = status.manifest.sources.filter(source => source.jobId);
  if (sources.length !== status.parts.length || status.parts.some(part => !part || typeof part.jobId !== "string"
    || !["pending", "running", "reconciling", "done", "failed", "uncertain", "cancelled"].includes(part.state))) return false;
  return sources.every((source, offset) => {
    const parts = status.parts.filter(part => part.jobId === source.jobId);
    if (parts.length !== 1 || source.seq !== offset + 1) return false;
    const receipt = decodePartReceipt(parts[0]!.receipt);
    if (receipt.kind !== "qualified") return false;
    const subject = receipt.receipt.subject;
    return isDeepStrictEqual(subject, source.subject) && subject.origin.kind === "local"
      && subject.origin.orderKey === status.manifest.orderKey && subject.origin.generation === status.manifest.generation
      && subject.jobId === source.jobId && subject.index === source.seq && subject.source.path === source.file;
  });
}

export function readRollingProjection(raw: string | null | undefined): RollingProjection | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as RollingProjection;
    return value?.v === 1 && value.kind === "rolling" && typeof value.workerId === "string" && value.workerId.length > 0
      && typeof value.orderKey === "string" && value.orderKey.length > 0
      && (value.status === null || (validRollingStatus(value.status) && value.status.manifest.orderKey === value.orderKey)) ? value : null;
  } catch { return null; }
}

export function advancesRollingProjection(previous: RollingProjection | null, next: RollingProjection): boolean {
  if (!readRollingProjection(JSON.stringify(next))) return false;
  if (!previous) return true;
  if (previous.workerId !== next.workerId || previous.orderKey !== next.orderKey) return false;
  const old = previous.status;
  if (!old) return true;
  const current = next.status;
  if (!current || old.manifest.generation !== current.manifest.generation || old.manifest.revision > current.manifest.revision
    || (old.manifest.closed && !isDeepStrictEqual(old.manifest, current.manifest))
    || (old.manifest.revision === current.manifest.revision && !isDeepStrictEqual(old.manifest, current.manifest))
    || !isDeepStrictEqual(old.manifest.sources, current.manifest.sources.slice(0, old.manifest.sources.length))
    || old.manifest.sealedSessions.some(session => !current.manifest.sealedSessions.includes(session))) return false;
  return old.parts.every(part => {
    const after = current.parts.find(candidate => candidate.jobId === part.jobId);
    if (!after || (part.state === "done" && after.state !== "done")) return false;
    const beforeRead = decodePartReceipt(part.receipt);
    const afterRead = decodePartReceipt(after?.receipt);
    if (beforeRead.kind !== "qualified" || afterRead.kind !== "qualified") return false;
    const before = beforeRead.receipt;
    const receipt = afterRead.receipt;
    if (receipt.revision < before.revision || !isDeepStrictEqual(before.subject, receipt.subject)
      || !isDeepStrictEqual(before.policy, receipt.policy)) return false;
    if (receipt.revision === before.revision) return isDeepStrictEqual(before, receipt);
    if (before.stage === "queued") return true;
    if (receipt.stage === "queued" || before.nativePartKey !== receipt.nativePartKey
      || before.transferSha256 !== receipt.transferSha256 || before.transferredBytes !== receipt.transferredBytes
      || !isDeepStrictEqual(before.member, receipt.member)) return false;
    if (before.stage === "prepared") return true;
    // A pre-submit rate-limit refusal may roll an intent back to prepared. The node never
    // accepted a submission, so this is a retry checkpoint, not a regression of proof.
    if (receipt.stage === "prepared")
      return before.stage === "submitted" && before.submission.state === "intent";
    if (before.stage === "rejected")
      return receipt.stage === "rejected" && isDeepStrictEqual(before.intent, receipt.intent)
        && isDeepStrictEqual(before.rejection, receipt.rejection);
    if (receipt.stage !== "submitted") return false;
    // Only a retry after a still-unconfirmed intent may move its start timestamp. Once the node
    // recorded accepted or unknown, the complete intent must stay byte-identical.
    if (before.submission.state === "intent"
      ? !sameIntentSemantics(before.intent, receipt.intent)
      : !isDeepStrictEqual(before.intent, receipt.intent)) return false;
    return (before.submission.state !== "accepted" || isDeepStrictEqual(before.submission, receipt.submission))
      && (before.observation.state !== "observed" || isDeepStrictEqual(before.observation, receipt.observation));
  });
}

export function observedProjection(projection: RollingProjection): { bv: string } | null {
  return projection.status && validRollingStatus(projection.status) ? observedRollingOrder(projection.status) : null;
}
