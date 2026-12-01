import { existsSync, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bindLivePumpAccountFetch, matchesLivePumpAccountState, readLivePumpAccountIdentity } from "./live-pump-account.js";
import { isLivePumpObservationPolicy } from "./live-pump-observation.js";
import { isLivePumpPartObserved, livePumpStatePath, matchesLivePumpSource, readLivePumpState, type LivePumpSourceFingerprint, type LivePumpState } from "./live-pump-state.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";

function hold(reason: string): never {
  throw new Error("qualified delivery held: " + reason + "; source retained");
}

export function selectQualifiedLivePumpOptions<T extends LivePumpSessionOpts>(options: T): T {
  if (!options.qualifiedDelivery) return options;
  const identity = readLivePumpAccountIdentity(options.cookiesPath, options.submitterTargetId ?? "bilibili-upos");
  const policy = options.observationPolicy && { ...options.observationPolicy, delaysMs: [...options.observationPolicy.delaysMs] };
  if (policy) { Object.freeze(policy.delaysMs); Object.freeze(policy); }
  return Object.freeze({ ...options, qualifiedDelivery: true, observationPolicy: policy,
    fetchImpl: bindLivePumpAccountFetch(options.cookiesPath, identity, options.fetchImpl ?? fetch) }) as T;
}

function validFingerprint(fingerprint?: LivePumpSourceFingerprint): fingerprint is LivePumpSourceFingerprint {
  return !!fingerprint && Number.isSafeInteger(fingerprint.size) && fingerprint.size > 0
    && Number.isFinite(fingerprint.mtimeMs) && Number.isSafeInteger(fingerprint.dev) && Number.isSafeInteger(fingerprint.ino);
}

export function qualifiedLivePumpStateFields(options: LivePumpSessionOpts): Pick<LivePumpState, "deliveryQualification"> {
  if (!options.qualifiedDelivery) return {};
  if (!isLivePumpObservationPolicy(options.observationPolicy)) hold("explicit bounded observation policy required");
  if (![options.observationPolicy.maxActiveMs, ...options.observationPolicy.delaysMs].every(value => Number.isSafeInteger(Date.now() + value)))
    hold("observation deadline exceeds safe clock range");
  return { deliveryQualification: { version: 1, policy: { ...options.observationPolicy, delaysMs: [...options.observationPolicy.delaysMs] } } };
}

function qualifyAccount(options: LivePumpSessionOpts): void {
  if (options.requireAccountBinding !== true || !options.submitter || options.submitGate
    || [options.submitter.accountIdentity, options.submitter.ensureStreamedArchive, options.submitter.appendStreamedPart,
      options.submitter.observeStreamedPart, options.submitter.verify].some(method => typeof method !== "function"))
    hold("account-bound direct submitter required");
  const target = options.submitterTargetId ?? "bilibili-upos";
  if (target !== "bilibili-upos" || !isDeepStrictEqual(options.submitter.accountIdentity!(), readLivePumpAccountIdentity(options.cookiesPath, target)))
    hold("current submission account capability differs");
}

function qualifyState(options: LivePumpSessionOpts, state: LivePumpState): void {
  if (state.room !== options.room || state.submissionProofVersion !== 1 || state.queueManaged || state.deliveryDeferred
    || !Number.isSafeInteger(state.createdAt) || state.createdAt <= 0
    || !Number.isSafeInteger(state.updatedAt) || state.updatedAt <= 0
    || !isDeepStrictEqual(state.deliveryQualification, qualifiedLivePumpStateFields(options).deliveryQualification)
    || !matchesLivePumpAccountState(state, readLivePumpAccountIdentity(options.cookiesPath, "bilibili-upos")))
    hold("historical, mixed or conflicting owner/policy inventory");
  const indices = new Set<number>();
  const sources = new Set<string>();
  const nativeKeys = new Set<string>();
  const sourceIds = new Set<string>();
  for (const part of state.parts) {
    if (!Number.isSafeInteger(part.index) || part.index < 0 || indices.has(part.index)
      || !Number.isSafeInteger(part.bytes) || part.bytes < 0) hold("part identity is unqualified");
    if (sources.has(part.spoolPath) || (part.nativeKey && nativeKeys.has(part.nativeKey))) hold("duplicate source or native identity");
    if (state.pending?.spoolPath === part.spoolPath && state.pending.partIndex !== part.index)
      hold("pending source belongs to another part");
    if (state.pending?.stem === part.nativeKey && state.pending?.partIndex !== part.index)
      hold("pending native identity belongs to another part");
    indices.add(part.index);
    sources.add(part.spoolPath);
    if (part.nativeKey) nativeKeys.add(part.nativeKey);
    const predecessor = state.pending?.submissionState === "accepted" && state.pending.partIndex < part.index;
    if (predecessor && !part.confirmed && part.proof === undefined && !part.nativeKey && !part.sourceFp && !part.stem) continue;
    if (part.sealed === false || part.spoolIncomplete) hold("part sealing is unqualified");
    const pending = state.pending?.partIndex === part.index ? state.pending : undefined;
    if (pending && (pending.spoolPath !== part.spoolPath || pending.bytes !== part.bytes)) hold("pending source differs");
    if (pending && ((part.nativeKey && part.nativeKey !== pending.stem) || (part.stem && part.stem !== pending.stem)
      || (part.sourceFp && !isDeepStrictEqual(part.sourceFp, pending.sourceFp)))) hold("pending native identity differs");
    const fingerprint = pending?.sourceFp ?? part.sourceFp;
    const present = existsSync(part.spoolPath);
    if (!validFingerprint(fingerprint) || fingerprint.size !== part.bytes
      || ((!isLivePumpPartObserved(part) || present) && !matchesLivePumpSource(part.spoolPath, fingerprint)))
      hold("sealed source identity is missing or changed");
    const sourceId = fingerprint.dev + ":" + fingerprint.ino;
    if (present && (sourceIds.has(sourceId) || (state.pending?.partIndex !== part.index && state.pending?.sourceFp
      && sourceId === state.pending.sourceFp.dev + ":" + state.pending.sourceFp.ino))) hold("source identity belongs to another part");
    if (present) sourceIds.add(sourceId);
    if ((part.proof === "observed" && !isLivePumpPartObserved(part))
      || (part.proof === "accepted" && (part.confirmed || !Number.isFinite(part.acceptedAt) || part.acceptedAt! <= 0))) hold("part proof is inconsistent");
    if (!pending && (!part.nativeKey || part.nativeKey !== part.stem || !["accepted", "observed"].includes(part.proof ?? "")))
      hold("native part evidence is unqualified");
  }
  if (state.pending && (!Number.isSafeInteger(state.pending.partIndex) || state.pending.partIndex < 0
    || !["create", "append"].includes(state.pending.kind) || !["intent", "accepted"].includes(state.pending.submissionState ?? "")
    || typeof state.pending.stem !== "string" || !state.pending.stem.trim() || state.pending.bytes <= 0
    || !validFingerprint(state.pending.sourceFp)
    || !matchesLivePumpSource(state.pending.spoolPath, state.pending.sourceFp)
    || state.pending.sourceFp?.size !== state.pending.bytes)) hold("pending source identity is unqualified");
  if (state.observation && !isDeepStrictEqual(state.observation.policy, options.observationPolicy)) hold("durable budget policy differs");
}

function qualifyInventory(options: LivePumpSessionOpts, path: string, state: LivePumpState | null): void {
  try { lstatSync(options.spoolDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!lstatSync(options.spoolDir).isDirectory() || lstatSync(options.spoolDir).isSymbolicLink()) hold("spool root is not a direct directory");
  const allowed = new Set<string>(state ? [basename(path), basename(path) + ".activity"] : []);
  for (const source of state ? [...state.parts.map(part => part.spoolPath), ...(state.pending ? [state.pending.spoolPath] : [])] : []) {
    if (!isAbsolute(source) || dirname(source) !== resolve(options.spoolDir)) hold("source escapes isolated spool root");
    allowed.add(basename(source));
  }
  for (const name of readdirSync(options.spoolDir)) {
    const stat = lstatSync(join(options.spoolDir, name));
    if (!allowed.has(name) || !stat.isFile() || stat.isSymbolicLink() || (name === basename(path) && stat.nlink !== 1))
      hold("unknown, historical or aliased inventory");
  }
}

export function assertQualifiedLivePumpSession(options: LivePumpSessionOpts): void {
  const path = livePumpStatePath(options.spoolDir, options.room);
  const state = readLivePumpState(path);
  if (!options.qualifiedDelivery) {
    if (state?.deliveryQualification) hold("qualified owner cannot use the legacy entry");
    return;
  }
  if (!isAbsolute(options.spoolDir) || !options.room || /[^0-9A-Za-z_-]/.test(options.room)) hold("explicit isolated spool and stable room required");
  qualifiedLivePumpStateFields(options);
  qualifyAccount(options);
  if (existsSync(path) && !state) hold("unreadable state inventory");
  if (state) qualifyState(options, state);
  qualifyInventory(options, path, state);
}

export function assertQualifiedLivePumpRun(options: RunLivePumpOptions): void {
  if (options.qualifiedDelivery && (options.submit !== true || (options.submitMode ?? "direct") !== "direct"
    || (options.spoolMode ?? "full") !== "full" || options.onHandoff || options.submitGate)) hold("direct full-spool submission without handoff required");
  assertQualifiedLivePumpSession(options);
}
