import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import { rollingSidecarPathOf } from "./rolling.js";
import { decodePartReceipt, qualifyObservedPart, type PartReceipt, type PartSubject } from "./part-receipt.js";

export interface RollingSource {
  file: string;
  session: string;
  index: number;
  jobId?: string;
  seq?: number;
  subject?: PartSubject;
}

export interface RollingOrderManifest {
  v: 1;
  orderKey: string;
  generation: number;
  revision: number;
  sources: RollingSource[];
  sealedSessions: string[];
  closed: boolean;
}

export interface RollingOrderStatus {
  manifest: RollingOrderManifest;
  parts: Array<{ jobId: string; state: string; receipt?: PartReceipt }>;
}

export function validRollingManifest(value: unknown): value is RollingOrderManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as RollingOrderManifest;
  const valid = manifest.v === 1 && typeof manifest.orderKey === "string" && manifest.orderKey.length > 0
    && Number.isSafeInteger(manifest.generation) && manifest.generation > 0
    && Number.isSafeInteger(manifest.revision) && manifest.revision >= 0
    && typeof manifest.closed === "boolean" && Array.isArray(manifest.sources)
    && Array.isArray(manifest.sealedSessions) && manifest.sealedSessions.every(session => typeof session === "string" && isAbsolute(session))
    && new Set(manifest.sealedSessions).size === manifest.sealedSessions.length
    && manifest.sources.every(source => source && typeof source.file === "string" && isAbsolute(source.file)
      && typeof source.session === "string" && source.session === rollingSidecarPathOf(source.file)
      && Number.isSafeInteger(source.index) && source.index >= 0
      && (source.jobId === undefined ? source.seq === undefined && source.subject === undefined
        : typeof source.jobId === "string" && source.jobId.length > 0 && Number.isSafeInteger(source.seq) && source.seq! > 0))
    && new Set(manifest.sources.map(source => source.file)).size === manifest.sources.length
    && new Set(manifest.sources.map(source => source.session + "\0" + source.index)).size === manifest.sources.length;
  if (!valid) return false;
  const sessions = new Map<string, number>();
  const jobs = new Set<string>();
  let previousSession: string | undefined;
  let seq = 0;
  for (const source of manifest.sources) {
    if (source.index !== (sessions.get(source.session) ?? 0)
      || (sessions.has(source.session) && previousSession !== source.session)) return false;
    sessions.set(source.session, source.index + 1);
    previousSession = source.session;
    if (source.jobId) {
      if (jobs.has(source.jobId) || source.seq !== ++seq) return false;
      jobs.add(source.jobId);
    }
  }
  return manifest.sealedSessions.every(session => sessions.has(session));
}

export function observedRollingOrder(status: RollingOrderStatus): { bv: string } | null {
  if (!status || !validRollingManifest(status.manifest) || !Array.isArray(status.parts)
    || status.parts.some(part => !part || typeof part.jobId !== "string" || typeof part.state !== "string")) return null;
  const manifest = status.manifest;
  if (manifest.v !== 1 || !manifest.closed || manifest.sources.length === 0
    || new Set(manifest.sources.map(source => source.file)).size !== manifest.sources.length
    || manifest.sources.some(source => !manifest.sealedSessions.includes(source.session))) return null;
  const sources = manifest.sources.filter(source => source.jobId !== undefined);
  if (sources.length === 0 || sources.length !== status.parts.length) return null;
  let bv: string | undefined;
  let account: PartSubject["account"] | undefined;
  let archive: Extract<PartReceipt, { stage: "submitted" }>["intent"]["archive"] = null;
  const prefix: string[] = [];
  for (const [offset, source] of sources.entries()) {
    const parts = status.parts.filter(part => part.jobId === source.jobId);
    const decoded = decodePartReceipt(parts[0]?.receipt);
    if (source.seq !== offset + 1 || parts.length !== 1 || parts[0]!.state !== "done" || decoded.kind !== "qualified") return null;
    if (!source.subject) return null;
    const proof = qualifyObservedPart(decoded.receipt, source.subject);
    if (!proof || proof.subject.origin.kind !== "local" || proof.subject.origin.orderKey !== manifest.orderKey
      || proof.subject.origin.generation !== manifest.generation || proof.subject.index !== source.seq
      || proof.subject.jobId !== source.jobId || proof.subject.source.path !== source.file) return null;
    const current = proof.observation.ref.id;
    if ((bv && bv !== current) || (account && !isDeepStrictEqual(account, proof.subject.account))
      || (archive && !isDeepStrictEqual(archive, proof.observation.ref))
      || !isDeepStrictEqual(proof.intent.requiredPredecessors, prefix)
      || prefix.includes(proof.nativePartKey) || (offset === 0 ? proof.intent.archive !== null : !isDeepStrictEqual(proof.intent.archive, archive))) return null;
    bv = current;
    account = proof.subject.account;
    archive = proof.observation.ref;
    prefix.push(proof.nativePartKey);
  }
  return bv ? { bv } : null;
}
