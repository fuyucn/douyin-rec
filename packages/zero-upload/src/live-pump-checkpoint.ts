import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hasUnobservedLivePumpWork, isEmptyLivePumpState, isLivePumpPartObserved, livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";
import { confirmedJournalPath } from "./live-pump-confirmations.js";
import { markActivity, rolloverStaleState } from "./live-pump-spool-policy.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";
import { LivePumpObservation } from "./live-pump-observation.js";
import { LivePumpAccountBinding } from "./live-pump-account.js";
import { assertQualifiedLivePumpSession, qualifiedLivePumpStateFields } from "./live-pump-qualification.js";

type PendingRecoveryOwner = Pick<LivePumpState,
  "schemaVersion" | "submissionProofVersion" | "submissionAccount" | "deliveryQualification" | "room" | "liveSessionId" | "createdAt" | "broadcastStartMs" | "dailyTargetRebindReason" | "bvid" | "aid" | "pending" | "queueManaged"
> & { title?: string; partRows: LivePumpState["parts"] };

function pendingRecoveryOwner(state: LivePumpState): PendingRecoveryOwner {
  return JSON.parse(JSON.stringify({
    schemaVersion: state.schemaVersion, submissionProofVersion: state.submissionProofVersion,
    submissionAccount: state.submissionAccount,
    deliveryQualification: state.deliveryQualification,
    room: state.room, liveSessionId: state.liveSessionId, createdAt: state.createdAt, bvid: state.bvid, aid: state.aid,
    broadcastStartMs: state.broadcastStartMs, dailyTargetRebindReason: state.dailyTargetRebindReason,
    pending: state.pending, queueManaged: state.queueManaged,
    title: !state.bvid && !state.aid ? state.title : undefined,
    partRows: state.parts.filter(part => part.index === state.pending?.partIndex),
  })) as PendingRecoveryOwner;
}

/** Sole local writer: staged publication changes persist before any irreversible request. */
export class LivePumpCheckpoint {
  readonly statePath: string;
  readonly observation: LivePumpObservation;
  readonly account: LivePumpAccountBinding;
  state: LivePumpState;
  private readonly log: (msg: string) => void;
  stateUntrusted = false;
  private recoveryWriteHeld = false;
  private retired = false;
  private readonly resumed: boolean;
  private lastActivityMarkMs = 0;
  constructor(private readonly o: LivePumpSessionOpts) {
    assertQualifiedLivePumpSession(o);
    mkdirSync(o.spoolDir, { recursive: true });
    this.log = o.log ?? (m => process.stderr.write(`${m}\n`));
    this.statePath = livePumpStatePath(o.spoolDir, o.room);
    const previous = readLivePumpState(this.statePath);
    if (previous && previous.room !== o.room)
      throw new Error("live-pump state room mismatch; source and queue history require manual review");
    if (o.liveSessionId !== undefined && (typeof o.liveSessionId !== "string" || !o.liveSessionId.trim()))
      throw new Error("Invalid broadcast identity; refusing state rollover");
    const liveSessionId = o.liveSessionId?.trim();
    const held = previous && (hasUnobservedLivePumpWork(previous)
      || !new LivePumpAccountBinding(o, previous, false).current(previous));
    const identityBound = liveSessionId || previous?.liveSessionId;
    const rolloverAlert = o.qualifiedDelivery || (held && !identityBound)
      ? undefined : rolloverStaleState(this.statePath, o.room, Date.now(), this.log, liveSessionId);
    if (rolloverAlert)
      o.onAlert?.(rolloverAlert);
    const loaded = readLivePumpState(this.statePath);
    // A state archived as "state first" can leave stale sidecars at the live path if the process
    // died before renaming them. No state means no session can own them; clear before creating one.
    if (!loaded && !existsSync(this.statePath)) {
      for (const stale of [confirmedJournalPath(this.statePath), this.statePath + ".activity"]) {
        try { unlinkSync(stale); } catch { /* absent is normal */ }
      }
    }
    this.resumed = !!loaded;
    if (loaded && loaded.room !== o.room) {
      throw new Error(`live-pump state room mismatch: ${loaded.room} != ${o.room}`);
    }
    this.state = loaded ?? {
      schemaVersion: 1,
      submissionProofVersion: 1,
      ...qualifiedLivePumpStateFields(o),
      room: o.room,
      ...(liveSessionId ? { liveSessionId } : {}),
      createdAt: Date.now(),
      title: o.title,
      tid: o.tid,
      tag: o.tag,
      ...(o.desc ? { desc: o.desc } : {}),
      private: o.private !== false,
      parts: [],
      updatedAt: Date.now(),
    };
    if (loaded) {
      this.log(`[直播直传] resumed state ${this.statePath} (${loaded.parts.length} parts, title=${loaded.title})`);
    }
    this.account = new LivePumpAccountBinding(o, this.state, !loaded);
    this.observation = new LivePumpObservation(this, o.observationPolicy, o.observationNow);
    if (liveSessionId && !this.state.liveSessionId && isEmptyLivePumpState(this.state)
      && !existsSync(confirmedJournalPath(this.statePath)) && !existsSync(this.statePath + ".activity")
      && this.account.current(this.state)) {
      this.state = { ...this.state, liveSessionId };
      this.persist();
    } else if (!loaded && liveSessionId) {
      this.persist();
    }
  }
  get bvid(): string | undefined {
    return this.state.bvid;
  }
  get sessionInfo(): {
    sessionId: string;
    createdAt: number;
    resumed: boolean;
  } {
    return { sessionId: `${this.state.room}:${this.state.createdAt}`, createdAt: this.state.createdAt, resumed: this.resumed };
  }
  get aid(): number | undefined {
    return this.state.aid;
  }
  get parts(): LivePumpState["parts"] {
    return [...this.state.parts];
  }
  get hasUnconfirmed(): boolean {
    return hasUnobservedLivePumpWork(this.state) || !this.accountCurrent();
  }
  get roomKey(): string {
    return this.state.room;
  }
  get archiveTitle(): string {
    return this.state.title;
  }
  get nextPartIndex(): number {
    const reserved = this.state.pending ? this.state.pending.partIndex + 1 : 0;
    const observing = this.state.observation?.partIndex;
    const first = Number.isSafeInteger(observing) && observing! >= 0 ? Math.max(reserved, observing! + 1) : reserved;
    return this.state.parts.reduce((highest, part) => Math.max(highest, part.index + 1), first);
  }
  get hasArchiveIdentity(): boolean {
    return !!this.state.bvid || !!this.state.aid || this.state.parts.length > 0 || !!this.state.pending;
  }
  setTitleIfFresh(title: string): boolean {
    if (this.hasArchiveIdentity || !title.trim())
      return false;
    this.state = { ...this.state, title };
    return true;
  }
  snapshot(): LivePumpState {
    return JSON.parse(JSON.stringify(this.state)) as LivePumpState;
  }
  capturePendingOwner(): PendingRecoveryOwner {
    return pendingRecoveryOwner(this.state);
  }
  isDurableStateCurrent(durable = readLivePumpState(this.statePath)): boolean {
    if (this.retired) return false;
    if (this.stateUntrusted)
      return false;
    const current = !!durable
      && isDeepStrictEqual(
        { ...durable, updatedAt: 0, seasonState: undefined },
        { ...this.snapshot(), updatedAt: 0, seasonState: undefined },
      );
    if (!current) {
      this.stateUntrusted = true;
      this.recoveryWriteHeld = true;
    }
    return current;
  }
  canCommitPendingRecovery(expected: PendingRecoveryOwner): boolean {
    try {
      const durable = readLivePumpState(this.statePath);
      if (!this.isDurableStateCurrent(durable) || !expected.pending)
        return false;
      if (!this.account.current(this.state)) return false;
      return isDeepStrictEqual(pendingRecoveryOwner(this.state), expected)
        && isDeepStrictEqual(pendingRecoveryOwner(durable!), expected);
    } catch {
      return false;
    }
  }
  lowestUnconfirmed(): LivePumpState["parts"][number] | undefined {
    let best: LivePumpState["parts"][number] | undefined;
    for (const p of this.state.parts)
      if (!isLivePumpPartObserved(p) && (!best || p.index < best.index))
        best = p;
    return best;
  }
  accountCurrent(): boolean {
    const current = this.account.current(this.state);
    if (!current) this.isDurableStateCurrent();
    return current;
  }
  dropPart(index: number): void {
    if (!this.state.parts.some(p => p.index === index))
      return;
    this.state = { ...this.state, parts: this.state.parts.filter(p => p.index !== index) };
    try {
      this.persist();
    }
    catch {
    }
  }
  /** Rebuilding a row clears stale validation; only a proven local gate may set it again. */
  noteUnconfirmedPart(input: {
    index: number;
    spoolPath: string;
    title: string;
    bytes: number;
    durationSec: number;
    stem?: string;
    spoolIncomplete?: boolean;
    sealed?: boolean;
    validated?: boolean;
    needsValidation?: boolean;
  }): {
    ok: boolean;
    error?: string;
  } {
    if (this.stateUntrusted)
      return { ok: false, error: "state sidecar is untrusted" };
    if (this.state.pending && this.state.pending.partIndex === input.index)
      return { ok: false, error: "another submit is pending" };
    const existing = this.state.parts.find(p => p.index === input.index);
    if (existing?.proof === "accepted")
      return { ok: false, error: "accepted part must be observed by its original owner" };
    if (existing?.confirmed)
      return { ok: true };
    const part = {
      ...this.account.fields(),
      index: input.index,
      spoolPath: input.spoolPath,
      filename: basename(input.spoolPath),
      stem: input.stem ?? "",
      title: input.title,
      bytes: input.bytes,
      durationSec: input.durationSec,
      confirmed: false,
      ...(input.spoolIncomplete ? { spoolIncomplete: true } : {}),
      ...(input.validated ? { validated: true } : {}),
      ...(input.needsValidation ? { needsValidation: true } : {}),
      ...(input.sealed !== undefined ? { sealed: input.sealed } : {}),
    };
    this.state = {
      ...this.state,
      parts: existing ? this.state.parts.map(p => p.index === input.index ? part : p) : [...this.state.parts, part],
    };
    try {
      this.persist();
    }
    catch (e) {
      return { ok: false, error: `cannot persist unconfirmed part: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    return { ok: true };
  }
  markSpoolIncomplete(index: number): void {
    if (this.stateUntrusted)
      return;
    const row = this.state.parts.find(p => p.index === index);
    if (!row || row.confirmed || row.spoolIncomplete)
      return;
    this.state = { ...this.state, parts: this.state.parts.map(p => p.index === index ? { ...p, spoolIncomplete: true } : p) };
    try {
      this.persist();
    }
    catch {
    }
  }
  markValidated(index: number): {
    ok: boolean;
    error?: string;
  } {
    if (this.stateUntrusted)
      return { ok: false, error: "state sidecar is untrusted" };
    const row = this.state.parts.find(p => p.index === index);
    if (!row)
      return { ok: false, error: `cannot mark part validated: no WAL row for index ${index}` };
    if (row.confirmed || row.validated)
      return { ok: true };
    this.state = { ...this.state, parts: this.state.parts.map(p => p.index === index ? { ...p, validated: true, needsValidation: undefined } : p) };
    try {
      this.persist();
    }
    catch (e) {
      return { ok: false, error: `cannot mark part validated: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    return { ok: true };
  }
  dropUnrecoverableUnsealed(): number[] {
    if (this.stateUntrusted)
      return [];
    const doomed: number[] = [];
    for (const p of this.state.parts) {
      if (p.sealed !== false || p.confirmed || p.spoolIncomplete)
        continue;
      let bytes = -1;
      try {
        bytes = statSync(p.spoolPath).size;
      }
      catch {
      }
      if (bytes > 0)
        continue;
      doomed.push(p.index);
    }
    if (doomed.length === 0)
      return [];
    const set = new Set(doomed);
    this.state = { ...this.state, parts: this.state.parts.filter(p => !set.has(p.index)) };
    try {
      this.persist();
    }
    catch {
    }
    return doomed;
  }
  retire(): void {
    this.retired = true;
  }
  persist(opts?: {
    seasonOnly?: boolean;
  }): void {
    if (this.retired)
      throw new Error("session checkpoint retired after rollover; refusing stale writes");
    if (!this.account.canWrite(this.state))
      throw new Error("submission account binding is missing or changed; source retained");
    if (this.recoveryWriteHeld)
      throw new Error("recovery lost durable state ownership; restart required before checkpoint writes");
    try {
      writeLivePumpState(this.statePath, this.state);
      this.account.persisted();
    }
    catch (e) {
      if (!opts?.seasonOnly)
        this.stateUntrusted = true;
      throw e;
    }
  }
  noteActivity(now = Date.now()): void {
    if (now - this.lastActivityMarkMs < 60000)
      return;
    this.lastActivityMarkMs = now;
    markActivity(this.statePath, now);
  }
  markDeliveryDeferred(): void {
    if (this.state.deliveryDeferred)
      return;
    this.state = { ...this.state, deliveryDeferred: true };
    try {
      this.persist();
    }
    catch (e) {
      this.log(`[直播直传] ⚠️ 无法持久化落盘续录意图(下次切换时重试): ${String((e as Error)?.message ?? e)}`);
    }
  }
  adoptQueueManaged(): void {
    if (this.stateUntrusted || this.state.queueManaged)
      return;
    const onDisk = readLivePumpState(this.statePath);
    if (!onDisk?.queueManaged || onDisk.createdAt !== this.state.createdAt)
      return;
    this.state = { ...this.state, queueManaged: true };
  }
  reconcileConfirmedJournal(): {
    changed: boolean;
    unconfirmedRemain: boolean;
  } {
    return { changed: false, unconfirmedRemain: this.hasUnconfirmed };
  }
}
