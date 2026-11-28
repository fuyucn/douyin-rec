import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SubmissionAccountIdentity } from "@drec/core";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { matchesLivePumpSource, type LivePumpSourceFingerprint } from "./live-pump-state.js";

export interface LivePumpTransferProof {
  readonly spoolPath: string;
  readonly bytes: number;
  readonly stem: string;
  readonly sourceFp: Readonly<LivePumpSourceFingerprint>;
}

export interface LivePumpTransferAuthority { readonly index: number }
const authorities = new WeakMap<LivePumpTransferAuthority, { root: string; account: SubmissionAccountIdentity }>();
const completed = new WeakMap<LivePumpTransferProof, LivePumpTransferAuthority>();
const consumed = new WeakSet<LivePumpTransferProof>();

export function createLivePumpTransferAuthority(root: string, index: number, account: SubmissionAccountIdentity): LivePumpTransferAuthority {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("invalid qualified part index; source retained");
  const authority = Object.freeze({ index });
  authorities.set(authority, { root: resolve(root), account: Object.freeze({ ...account }) });
  return authority;
}

export function bindCompletedLivePumpTransfer(spoolPath: string, bytes: number, stem: string | undefined, sourceFp?: LivePumpSourceFingerprint, authority?: LivePumpTransferAuthority, cookiesPath?: string): LivePumpTransferProof | undefined {
  const scope = authority && authorities.get(authority);
  if (!scope || !isAbsolute(spoolPath) || dirname(spoolPath) !== scope.root
    || !sourceFp || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes !== sourceFp.size
    || typeof stem !== "string" || !stem.trim() || !matchesLivePumpSource(spoolPath, sourceFp)) return undefined;
  try {
    if (!cookiesPath || !isDeepStrictEqual(scope.account, readLivePumpAccountIdentity(cookiesPath, scope.account.targetId))) return undefined;
  } catch { return undefined; }
  const proof = Object.freeze({ spoolPath, bytes, stem, sourceFp: Object.freeze({ ...sourceFp }) });
  completed.set(proof, authority!);
  return proof;
}

type TransferInput = { index: number; spoolPath: string; bytes: number; stem: string; transferProof?: LivePumpTransferProof };

export function qualifiedLivePumpTransfer(input: TransferInput, authority?: LivePumpTransferAuthority, allowConsumed = false): LivePumpSourceFingerprint | undefined {
  const proof = input.transferProof;
  if (!proof || !authority || completed.get(proof) !== authority || !authorities.has(authority)
    || input.index !== authority.index || (!allowConsumed && consumed.has(proof))
    || input.spoolPath !== proof.spoolPath || input.bytes !== proof.bytes
    || input.stem !== proof.stem || !matchesLivePumpSource(input.spoolPath, proof.sourceFp)) return undefined;
  return { ...proof.sourceFp };
}

export function consumeQualifiedLivePumpTransfer(input: TransferInput, authority?: LivePumpTransferAuthority): boolean {
  if (!qualifiedLivePumpTransfer(input, authority)) return false;
  consumed.add(input.transferProof!);
  return true;
}

export function matchesSealedLivePumpTransfer(input: TransferInput, expected?: LivePumpSourceFingerprint, authority?: LivePumpTransferAuthority): boolean {
  return !!expected && isDeepStrictEqual(qualifiedLivePumpTransfer(input, authority, true), expected);
}
