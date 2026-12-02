import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { resolveInterruptedPublication, type RecoveryOptions, type RecoveryOutcome } from "./live-pump-recovery.js";
import type { LivePumpObservationPolicy, LivePumpObservationState } from "./live-pump-state.js";

export type { LivePumpObservationPolicy } from "./live-pump-state.js";
type ObservationRound = {
  owner: ReturnType<LivePumpCheckpoint["capturePendingOwner"]>;
  pauseVersion: number;
  record: LivePumpObservationState;
};

export function isLivePumpObservationPolicy(policy: LivePumpObservationPolicy | undefined): policy is LivePumpObservationPolicy {
  return !!policy && Number.isSafeInteger(policy.maxAttempts) && policy.maxAttempts > 0
    && Number.isSafeInteger(policy.maxActiveMs) && policy.maxActiveMs > 0
    && Array.isArray(policy.delaysMs) && policy.delaysMs.length > 0
    && policy.delaysMs.every(delay => Number.isSafeInteger(delay) && delay > 0);
}

function validRecord(record: LivePumpObservationState): boolean {
  return record?.version === 1 && typeof record.ownerKey === "string"
    && /^[a-f0-9]{64}$/.test(record.ownerKey) && isLivePumpObservationPolicy(record.policy)
    && Number.isSafeInteger(record.partIndex) && record.partIndex >= 0
    && typeof record.stem === "string" && record.stem.trim().length > 0
    && Number.isSafeInteger(record.attempts) && record.attempts >= 0
    && record.attempts <= record.policy.maxAttempts
    && Number.isSafeInteger(record.consumedActiveMs) && record.consumedActiveMs >= 0
    && record.consumedActiveMs <= record.policy.maxActiveMs
    && Number.isSafeInteger(record.nextAt) && record.nextAt >= 0
    && Number.isSafeInteger(record.activeDeadlineAt) && record.activeDeadlineAt >= 0
    && typeof record.exhausted === "boolean";
}

function blocked(reason: string): RecoveryOutcome {
  return { kind: "blocked", result: { ok: false, needsManual: true, reason } };
}

function copy(record: LivePumpObservationState): LivePumpObservationState {
  return { ...record, policy: { ...record.policy, delaysMs: [...record.policy.delaysMs] } };
}

/** Accounting only: the existing executor must schedule due reads and pause on shutdown. */
export class LivePumpObservation {
  private activeAt: number | undefined;
  private activeOwner: string | undefined;
  private busy = false;
  private pauseVersion = 0;
  private chargedAt = 0;
  private lastRecord: LivePumpObservationState | undefined;
  private readonly inFlight = new Set<AbortController>();
  private readonly now: () => number;
  private readonly activeNow: () => number;
  constructor(
    private readonly checkpoint: LivePumpCheckpoint,
    private readonly policy?: LivePumpObservationPolicy,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
    this.activeNow = now ?? (() => Math.floor(performance.now()));
  }
  private ownerKey(): string {
    const serialized = JSON.stringify(this.checkpoint.capturePendingOwner(), (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
        : value);
    return createHash("sha256").update(serialized).digest("hex");
  }
  private time(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid observation clock");
    return now;
  }
  private charge(record: LivePumpObservationState): LivePumpObservationState {
    const now = this.time();
    const sample = this.activeNow();
    if (!Number.isSafeInteger(sample) || sample < 0) throw new Error("invalid active observation clock");
    this.chargedAt = Math.max(this.activeAt ?? 0, sample);
    const elapsed = this.activeAt === undefined || record.exhausted ? 0 : this.chargedAt - this.activeAt;
    const consumedActiveMs = Math.min(record.policy.maxActiveMs, record.consumedActiveMs + elapsed);
    return { ...record, consumedActiveMs, activeDeadlineAt: now + record.policy.maxActiveMs - consumedActiveMs,
      exhausted: record.exhausted || consumedActiveMs >= record.policy.maxActiveMs
        || record.attempts >= record.policy.maxAttempts };
  }
  private persist(record: LivePumpObservationState): LivePumpObservationState {
    if (!validRecord(record)) throw new Error("invalid durable observation accounting");
    const prior = this.checkpoint.state;
    this.checkpoint.state = { ...prior, observation: copy(record) };
    try { this.checkpoint.persist(); }
    catch (error) { this.checkpoint.state = prior; throw error; }
    this.activeAt = this.chargedAt;
    this.activeOwner = record.ownerKey;
    this.lastRecord = copy(record);
    return copy(record);
  }
  private initial(): LivePumpObservationState {
    const pending = this.checkpoint.state.pending;
    if (!pending || !isLivePumpObservationPolicy(this.policy)) throw new Error("explicit observation policy and pending intent required");
    const now = this.time();
    return { version: 1, ownerKey: this.ownerKey(), partIndex: pending.partIndex, stem: pending.stem,
      policy: { ...this.policy, delaysMs: [...this.policy.delaysMs] }, attempts: 0, consumedActiveMs: 0,
      nextAt: now, activeDeadlineAt: now + this.policy.maxActiveMs, exhausted: false };
  }
  async resolve(options: RecoveryOptions): Promise<RecoveryOutcome> {
    if (options.signal?.aborted) return blocked("observation cancelled; source retained");
    const budgeted = this.checkpoint.state.observation !== undefined || this.policy !== undefined
      || this.lastRecord?.ownerKey === this.ownerKey();
    if (budgeted && this.busy) return blocked("observation is already in flight; source retained");
    if (budgeted) this.busy = true;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    this.inFlight.add(controller);
    const owner = this.checkpoint.capturePendingOwner();
    try {
      if (!budgeted) return await this.readRound({ ...options, signal });
      if (!this.checkpoint.canCommitPendingRecovery(owner))
        return blocked("observation owner or durable state changed; source retained");
      const record = this.prepare()!;
      if (record.exhausted) return blocked("observation budget exhausted; source retained");
      if (this.time() < record.nextAt) return blocked("observation is not due; source retained");
      return await this.readRound({ ...options, signal }, { owner, record, pauseVersion: this.pauseVersion });
    } catch (error) {
      return blocked("observation held: " + String((error as Error)?.message ?? error).slice(0, 200));
    } finally {
      this.inFlight.delete(controller);
      if (budgeted) this.busy = false;
    }
  }
  captureCommitGuard(signal?: AbortSignal): () => boolean {
    const version = this.pauseVersion;
    return () => version === this.pauseVersion && !signal?.aborted;
  }
  prepare(): LivePumpObservationState | undefined {
    if (this.checkpoint.state.observation === undefined && this.policy === undefined
      && (!this.lastRecord || this.lastRecord.ownerKey !== this.ownerKey())) return undefined;
    if (!this.checkpoint.canCommitPendingRecovery(this.checkpoint.capturePendingOwner()))
      throw new Error("observation owner or durable state changed; source retained");
    const record = this.openRecord();
    if (record.exhausted) {
      this.lastRecord = copy(record);
      this.activeAt = undefined;
      this.activeOwner = undefined;
      return copy(record);
    }
    if (this.activeOwner !== record.ownerKey) this.activeAt = undefined;
    return this.persist(this.charge(record));
  }
  private openRecord(): LivePumpObservationState {
    const record = this.checkpoint.state.observation;
    const previous = this.lastRecord?.ownerKey === this.ownerKey() ? this.lastRecord : undefined;
    if (previous && (record === undefined || !validRecord(record)
      || !isDeepStrictEqual(previous.policy, record.policy) || record.attempts < previous.attempts
      || record.consumedActiveMs < previous.consumedActiveMs || record.nextAt < previous.nextAt
      || (previous.exhausted && !record.exhausted)))
      throw new Error("observation accounting disappeared or regressed; source retained");
    if (record === undefined) return this.initial();
    if (!validRecord(record) || record.ownerKey !== this.ownerKey()
      || record.partIndex !== this.checkpoint.state.pending?.partIndex
      || record.stem !== this.checkpoint.state.pending?.stem
      || (this.policy !== undefined && !isDeepStrictEqual(this.policy, record.policy)))
      throw new Error("observation policy or pending owner mismatch; source retained");
    return copy(record);
  }
  private assertRound(round: ObservationRound): void {
    if (round.pauseVersion !== this.pauseVersion || !this.checkpoint.canCommitPendingRecovery(round.owner)
      || !isDeepStrictEqual(this.checkpoint.state.observation, round.record))
      throw new Error("observation paused or durable owner changed; source retained");
  }
  private prepareRead(round: ObservationRound): void {
    this.assertRound(round);
    const charged = this.charge(round.record);
    if (charged.exhausted) {
      round.record = this.persist(charged);
      throw new Error("observation budget exhausted; source retained");
    }
    const attempts = charged.attempts + 1;
    const delay = charged.policy.delaysMs[Math.min(attempts - 1, charged.policy.delaysMs.length - 1)]!;
    round.record = this.persist({ ...charged, attempts, nextAt: Math.max(charged.nextAt, this.time() + delay) });
  }
  private async readRound(options: RecoveryOptions, round?: ObservationRound): Promise<RecoveryOutcome> {
    const fetchImpl: typeof fetch = async (input, init) => {
      if ((init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() !== "GET")
        throw new Error("observation permits read-only requests");
      const signals = [options.signal, init?.signal, input instanceof Request ? input.signal : undefined]
        .filter((signal): signal is AbortSignal => !!signal);
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      if (round) this.prepareRead(round);
      const response = await (options.fetchImpl ?? fetch)(input, { ...init, signal });
      signal.throwIfAborted();
      if (round) this.assertRound(round);
      return response;
    };
    const result = await resolveInterruptedPublication({ ...options, fetchImpl });
    options.signal?.throwIfAborted();
    if (round) {
      this.assertRound(round);
      round.record = this.persist(this.charge(round.record));
    }
    return result;
  }
  pause(): void {
    this.pauseVersion += 1;
    for (const controller of this.inFlight) controller.abort();
    try {
      if (this.activeOwner !== undefined && this.activeOwner === this.ownerKey()) {
        if (!this.checkpoint.isDurableStateCurrent())
          throw new Error("observation owner changed before pause; source retained");
        const record = this.openRecord();
        if (!record.exhausted) this.persist(this.charge(record));
      }
    } finally { this.activeAt = undefined; this.activeOwner = undefined; }
  }
}
