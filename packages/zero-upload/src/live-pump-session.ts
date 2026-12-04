import { LivePumpSessionRecovery } from "./live-pump-session-recovery.js";
import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { noteRecorderProgress } from "@drec/core";
import { lookupArchive, type StudioVideo } from "./upos-stream.js";
import { fingerprintLivePumpSource, isLivePumpPartObserved, matchesLivePumpSource, readLivePumpState, type LivePumpState, type LivePumpObservationState } from "./live-pump-state.js";
import { LivePumpSeason } from "./live-pump-season.js";
import { publishLivePumpPart } from "./live-pump-publication.js";
import { publishLegacyLivePumpPart } from "./live-pump-legacy-publication.js";
import type { RecoveryResult } from "./live-pump-recovery.js";
import type { LivePumpSessionOpts, PartSubmitInput, PartSubmitResult, SpoolResubmitResult } from "./live-pump-session-options.js";
import { LivePumpCheckpoint } from "./live-pump-checkpoint.js";
import { matchesObservedInput, sameObservedSource } from "./live-pump-observed-source.js";
import { qualifiedLivePumpTransfer, consumeQualifiedLivePumpTransfer, matchesSealedLivePumpTransfer, createLivePumpTransferAuthority, type LivePumpTransferAuthority } from "./live-pump-transfer-proof.js";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import type { DailyTargetRebindReason } from "./live-pump-daily-target.js";
import { selectQualifiedLivePumpOptions } from "./live-pump-qualification.js";

/** Stable session interface; remote publication and local checkpoint writes share one owner. */
export class LivePumpSession {
  private readonly recovery: LivePumpSessionRecovery;
  private readonly checkpoint: LivePumpCheckpoint;
  private readonly season: LivePumpSeason;
  private readonly log: (message: string) => void;
  private submitTail: Promise<void> = Promise.resolve();
  private observationWake: (() => void) | undefined;
  private observationOwned = false;
  private readonly transferAuthorities = new Map<number, LivePumpTransferAuthority>();
  constructor(private readonly o: LivePumpSessionOpts) {
    o = this.o = selectQualifiedLivePumpOptions(o);
    this.log = o.log ?? (message => process.stderr.write(message + "\n"));
    this.checkpoint = new LivePumpCheckpoint(o);
    this.recovery = new LivePumpSessionRecovery(this.o, this.checkpoint, (input, signal) => this.submitPart(input, signal), () => this.cleanupConfirmed(), () => this.resumeObservation(), () => {
      if (this.observationActive && this.state.seasonState === "pending") this.season.queue(this.fetchImpl ?? fetch, true);
    }, index => this.transferAuthority(index));
    this.season = new LivePumpSeason(this.o, {
      read: () => this.state,
      apply: seasonState => {
        this.state = { ...this.state, seasonState, updatedAt: Date.now() };
      },
      persist: () => this.persist({ seasonOnly: true }),
    }, this.log);
  }
  private get fetchImpl(): typeof fetch | undefined {
    return this.checkpoint.account.fetch(this.o.fetchImpl);
  }
  transferAuthority(index: number): LivePumpTransferAuthority | undefined {
    if (!this.o.qualifiedDelivery) return undefined;
    let authority = this.transferAuthorities.get(index);
    if (!authority) {
      authority = createLivePumpTransferAuthority(this.o.spoolDir, index, this.checkpoint.account.request().account!);
      this.transferAuthorities.set(index, authority);
    }
    return authority;
  }
  private get state(): LivePumpState {
    return this.checkpoint.state;
  }
  private set state(value: LivePumpState) {
    this.checkpoint.state = value;
  }
  private get stateUntrusted(): boolean {
    return this.checkpoint.stateUntrusted;
  }
  private persist(opts?: {
    seasonOnly?: boolean;
  }): void {
    this.checkpoint.persist(opts);
  }
  /** Called on first playable live stream; reconnects and restarts never move the day. */
  noteBroadcastStart(now = Date.now()): void {
    if (!this.o.dailyTargets || this.state.broadcastStartMs !== undefined) return;
    // Old/resumed states have no authoritative start timestamp: createdAt is an approximation (近似).
    this.state = { ...this.state, broadcastStartMs: this.sessionInfo.resumed ? this.state.createdAt : now };
    this.persist();
  }
  private get dailySessionId(): string {
    return JSON.stringify([this.o.dailyTargets!.platform, this.state.room, this.state.liveSessionId ?? this.state.createdAt]);
  }
  private async prepareDailyTarget(input: PartSubmitInput): Promise<void> {
    const daily = this.o.dailyTargets;
    if (!daily) return;
    this.noteBroadcastStart();
    const account = this.checkpoint.account.request().account
      ?? readLivePumpAccountIdentity(this.o.cookiesPath, this.o.submitterTargetId ?? "bilibili-upos");
    let bound = daily.store.get(this.dailySessionId);
    // P0 is the only point that may bind an existing day's archive to a fresh broadcast.
    if (input.index === 0 && !this.state.bvid && !this.state.aid && !this.state.dailyTargetRebindReason) {
      bound ??= daily.store.bind({
        platform: daily.platform, roomSlug: this.state.room, account, owner: daily.owner,
        sessionId: this.dailySessionId, startMs: this.state.broadcastStartMs!, timeZone: daily.timeZone,
      });
      if (bound.ref) {
        if (bound.ref.targetId !== account.targetId) throw new Error("daily target account target mismatch; source retained");
        this.state = { ...this.state, bvid: bound.ref.id };
        this.persist();
      }
    }
    if (!bound) throw new Error("daily target binding missing; source retained");
    if (!this.state.bvid && !this.state.aid && daily.findExisting) {
      // The local ledger may be empty on this executor even though the account already published
      // today's manuscript. Ask the platform; exactly one match is adopted, ambiguity holds.
      let found: { id: string } | "ambiguous" | undefined;
      try { found = await daily.findExisting(this.state.title); }
      catch (error) { throw new Error("cannot verify the day's manuscript on the platform; source retained: "
        + String((error as Error)?.message ?? error).slice(0, 200)); }
      if (found === "ambiguous") throw new Error("multiple archives match the day's title; source retained");
      if (found) {
        if (found.id !== this.state.bvid) {
          this.state = { ...this.state, bvid: found.id };
          this.persist();
          try { daily.store.adopt(this.dailySessionId, { targetId: account.targetId, id: found.id }); }
          catch { /* The ledger is a cache; append still targets the verified archive. */ }
        }
      }
    }
    this.adoptDailyTarget();
  }
  private dailyOpId(index: number): string {
    return this.dailySessionId + "|" + index;
  }
  private beginDailyIntent(index: number, kind: "create" | "append"): "create" | "append" {
    if (!this.o.dailyTargets) return kind;
    const snapshot = this.o.dailyTargets.store.beginIntent(this.dailySessionId, this.dailyOpId(index), kind);
    // A concurrent publisher may have created this day's manuscript after this session bound but
    // before it claimed publication. Adopt it now instead of creating a second one.
    if (snapshot.ref && !this.state.bvid && !this.state.aid) {
      this.state = { ...this.state, bvid: snapshot.ref.id };
      this.persist();
      return "append";
    }
    if (snapshot.ref && this.state.bvid && snapshot.ref.id !== this.state.bvid)
      throw new Error("daily target manuscript changed before publication");
    return kind;
  }
  private finishDailyIntent(index: number, bvid?: string): void {
    if (!this.o.dailyTargets || !bvid) return;
    this.o.dailyTargets.store.finishIntent(this.dailySessionId, this.dailyOpId(index),
      { targetId: this.o.submitterTargetId ?? "bilibili-upos", id: bvid }, this.state.dailyTargetRebindReason);
  }
  private releaseDailyIntent(index: number): void {
    if (!this.o.dailyTargets) return;
    try { this.o.dailyTargets.store.clearIntent(this.dailySessionId, this.dailyOpId(index)); }
    catch { /* Unknown ownership keeps the intent; source retention is the safe outcome. */ }
  }
  private adoptDailyTarget(bvid = this.state.bvid): void {
    const daily = this.o.dailyTargets;
    // Driver results without BVID cannot establish a daily target.
    if (!daily || !bvid) return;
    const ref = { targetId: this.o.submitterTargetId ?? "bilibili-upos", id: bvid };
    if (this.state.dailyTargetRebindReason && daily.store.get(this.dailySessionId)?.ref?.id === bvid) return;
    if (this.state.dailyTargetRebindReason)
      daily.store.rebind(this.dailySessionId, ref, this.state.dailyTargetRebindReason);
    else
      daily.store.adopt(this.dailySessionId, ref);
  }
  private replaceDailyTarget(reason: DailyTargetRebindReason | undefined, input: PartSubmitInput): boolean {
    if (!this.o.dailyTargets || !reason || input.index !== 0 || this.state.parts.some(isLivePumpPartObserved)) return false;
    const bound = this.o.dailyTargets.store.get(this.dailySessionId);
    if (!bound?.ref || bound.ref.id !== this.state.bvid) throw new Error("daily target changed before replacement; source retained");
    // Write replacement authorization and create intent together, before the next request.
    this.state = { ...this.state, bvid: undefined, aid: undefined, dailyTargetRebindReason: reason,
      pending: { ...this.state.pending!, kind: "create" } };
    this.persist();
    return true;
  }
  get bvid(): string | undefined {
    return this.checkpoint.bvid;
  }
  get sessionInfo(): {
    sessionId: string;
    createdAt: number;
    resumed: boolean;
  } {
    return this.checkpoint.sessionInfo;
  }
  get aid(): number | undefined {
    return this.checkpoint.aid;
  }
  get parts(): LivePumpState["parts"] {
    return this.checkpoint.parts;
  }
  get hasUnconfirmed(): boolean {
    return this.checkpoint.hasUnconfirmed;
  }
  get observationActive(): boolean {
    return this.observationOwned && this.observationWake !== undefined;
  }
  get observationManaged(): boolean {
    return this.observationOwned || this.state.observation !== undefined;
  }
  attachObservationWake(wake: () => void): () => void {
    if (this.observationWake) throw new Error("observation executor is already attached");
    this.observationWake = wake;
    return () => { if (this.observationWake === wake) this.observationWake = undefined; };
  }
  prepareObservation(): LivePumpObservationState | undefined {
    if (!this.state.pending && (this.o.observationPolicy !== undefined || this.state.observation !== undefined)) {
      const held = this.recovery.prepareAcceptedIntent();
      if (held) throw new Error(held.reason ?? "accepted intent restoration held");
    }
    if (!this.state.pending && this.state.observation === undefined) return undefined;
    const record = this.checkpoint.observation.prepare();
    if (record) this.observationOwned = true;
    return record;
  }
  resumeObservation(): boolean {
    if (!this.observationWake || !this.prepareObservation()) return false;
    this.observationWake();
    return true;
  }
  pauseObservation(): void {
    this.checkpoint.observation.pause();
  }
  retire(): void {
    this.checkpoint.retire();
  }
  get roomKey(): string {
    return this.checkpoint.roomKey;
  }
  get archiveTitle(): string {
    return this.checkpoint.archiveTitle;
  }
  get nextPartIndex(): number {
    return this.checkpoint.nextPartIndex;
  }
  get hasArchiveIdentity(): boolean {
    return this.checkpoint.hasArchiveIdentity;
  }
  setTitleIfFresh(title: string): boolean {
    return this.checkpoint.setTitleIfFresh(title);
  }
  snapshot(): LivePumpState {
    return this.checkpoint.snapshot();
  }
  dropPart(index: number): void {
    return this.checkpoint.dropPart(index);
  }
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
    return this.checkpoint.noteUnconfirmedPart(input);
  }
  markSpoolIncomplete(index: number): void {
    return this.checkpoint.markSpoolIncomplete(index);
  }
  markValidated(index: number): {
    ok: boolean;
    error?: string;
  } {
    return this.checkpoint.markValidated(index);
  }
  dropUnrecoverableUnsealed(): number[] {
    return this.checkpoint.dropUnrecoverableUnsealed();
  }
  markDeliveryDeferred(): void {
    return this.checkpoint.markDeliveryDeferred();
  }
  adoptQueueManaged(): void {
    return this.checkpoint.adoptQueueManaged();
  }
  reconcileConfirmedJournal(): {
    changed: boolean;
    unconfirmedRemain: boolean;
  } {
    return this.checkpoint.reconcileConfirmedJournal();
  }
  submitPart(input: PartSubmitInput, signal?: AbortSignal): Promise<PartSubmitResult> {
    // The pending check and the intent write are separated by awaits; concurrent callers could
    // otherwise both publish a fresh archive. Serialize submissions so the second caller observes
    // the first caller's pending or confirmed part.
    const run = this.submitTail.then(() => this.submitPartExclusive(input, signal));
    this.submitTail = run.then(() => undefined, () => undefined);
    return run;
  }
  private async submitPartExclusive(input: PartSubmitInput, signal?: AbortSignal): Promise<PartSubmitResult> {
    if (!this.checkpoint.accountCurrent())
      return { ok: false, needsManual: true, error: "submission account binding missing or changed; source retained" };
    if (this.stateUntrusted) {
      return { ok: false, error: "state sidecar is untrusted; refusing to submit (manual recovery required)" };
    }
    if (this.state.pending) {
      return { ok: false, ...(this.observationActive ? { disposition: "predecessor-held" as const } : {}), error: "previous part outcome is pending; run recover() before submitting more parts" };
    }
    if (this.state.observation !== undefined)
      return { ok: false, needsManual: true, error: "previous observation accounting is unresolved; source retained" };
    const unconfirmed = this.checkpoint.lowestUnconfirmed();
    if (unconfirmed && unconfirmed.index !== input.index) {
      if (this.o.qualifiedDelivery)
        return { ok: false, needsManual: true, error: "another part owns the unresolved source; source retained" };
      return { ok: false, ...(this.observationActive ? { disposition: "predecessor-held" as const } : {}), error: `part ${unconfirmed.index} is not confirmed; refusing to submit part ${input.index}` };
    }
    const matching = this.state.parts.filter(p => p.index === input.index);
    if (matching.length > 1)
      return { ok: false, needsManual: true, error: "duplicate local part index; source retained" };
    const existing = matching[0];
    if (this.state.parts.some(part => part.index !== input.index && part.stem === input.stem && (part.confirmed || part.proof !== undefined)))
      return { ok: false, needsManual: true, error: "native part key is already bound to another local part; source retained" };
    if (this.state.parts.some(isLivePumpPartObserved) && !this.state.bvid && !this.state.aid)
      return { ok: false, needsManual: true, error: "observed archive identity is missing; source retained" };
    if (existing?.proof === "accepted")
      return { ok: false, needsManual: true, error: "accepted part requires observation, never resubmission" };
    if (existing && (existing.confirmed || existing.proof === "observed") && !isLivePumpPartObserved(existing))
      return { ok: false, needsManual: true, error: "unqualified prior confirmation cannot authorize resubmission" };
    if (existing && isLivePumpPartObserved(existing)) {
      if (!matchesObservedInput(existing, input))
        return { ok: false, needsManual: true, error: "observed part source or native identity differs from the original submission; source retained" };
      if (!this.observedRepeatCandidate(readLivePumpState(this.checkpoint.statePath), input.index))
        return { ok: false, needsManual: true, error: "durable observed part conflicts with its original owner; source retained" };
      if (this.o.submitter && existing.nativeKey) {
        try {
          this.o.submitter.observeStreamedPart({
            ...this.checkpoint.account.request(),
            ref: { targetId: this.o.submitterTargetId ?? "bilibili-upos", id: this.state.bvid ?? String(this.state.aid) },
            name: existing.nativeKey,
          });
        } catch (e) {
          return { ok: false, error: "cannot restore observed upload checkpoint: " + String((e as Error)?.message ?? e).slice(0, 200) };
        }
      }
      this.cleanupConfirmed(input.index);
      if (!this.observedRepeatCandidate(readLivePumpState(this.checkpoint.statePath), input.index) || !matchesObservedInput(existing, input))
        return { ok: false, needsManual: true, error: "durable observed part changed during checkpoint restoration; source retained" };
      return { ok: true, bvid: this.state.bvid, aid: this.state.aid };
    }
    if (existing?.confirmed)
      return { ok: false, needsManual: true, error: "legacy confirmation has no per-part observation proof; source retained" };
    if (this.state.parts.some(part => (part.confirmed || part.proof !== undefined) && !isLivePumpPartObserved(part)))
      return { ok: false, needsManual: true, error: "archive prefix lacks native observation proof; source retained" };
    try { await this.prepareDailyTarget(input); }
    catch (error) { return { ok: false, needsManual: true, error: "daily target unavailable; source retained: " + String(error).slice(0, 200) }; }
    if (this.o.submitter)
      return this.submitPartViaSubmitter(input, existing, signal);
    return this.submitLegacy(input, existing, signal);
  }
  private async submitLegacy(input: PartSubmitInput, existing: LivePumpState["parts"][number] | undefined, signal?: AbortSignal): Promise<PartSubmitResult> {
    const doFetch = this.fetchImpl ?? fetch;
    const video: StudioVideo = { filename: input.stem, title: input.title.slice(0, 80) };
    let kind: "create" | "append" = this.state.bvid || this.state.aid ? "append" : "create";
    try { kind = this.beginDailyIntent(input.index, kind); }
    catch { return { ok: false, needsManual: true, error: "daily target publication is unresolved; source retained" }; }
    const pending: LivePumpState["pending"] = {
      ...this.checkpoint.account.fields(),
      kind,
      submissionState: "intent",
      partIndex: input.index,
      stem: input.stem,
      title: input.title,
      bytes: input.bytes,
      durationSec: input.durationSec,
      spoolPath: input.spoolPath,
      sourceFp: fingerprintLivePumpSource(input.spoolPath),
    };
    this.state = { ...this.state, pending };
    try {
      this.persist();
    }
    catch (e) {
      return { ok: false, error: `cannot persist upload intent: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
    }
    const result = await publishLegacyLivePumpPart({
      kind: pending.kind,
      video,
      mustContain: this.state.parts.filter(isLivePumpPartObserved).map(part => part.nativeKey!),
      cookiesPath: this.o.cookiesPath,
      fetchImpl: doFetch,
      readArchive: () => {
        const { title, tid, tag, desc, private: isPrivate, bvid, aid } = this.state;
        return { title, tid, tag, desc, private: isPrivate, bvid, aid };
      },
      log: this.log,
      submitGate: this.o.submitGate,
      sleep: this.o.sleep,
      rateLimitBaseMs: this.o.rateLimitBaseMs,
      rateLimitAttempts: this.o.rateLimitAttempts,
      signal,
    });
    if (!result.ok) {
      try {
        if (pending.kind === "append" && this.replaceDailyTarget(result.dailyTargetRefusal, input))
          return this.submitLegacy(input, existing, signal);
      } catch (error) { return { ok: false, needsManual: true, error: "daily target replacement blocked; source retained: " + String(error).slice(0, 200) }; }
      if (result.retryable) this.releaseDailyIntent(input.index);
      return { ok: false, ...(result.retryable ? { retryable: true } : {}), error: result.error };
    }
    if (result.proof === "accepted") {
      return this.recordAcceptedAndObserve(input, existing, pending.kind, result.bvid, result.aid, signal);
    }
    return this.recordConfirmed(input, existing, pending.kind, result.bvid, result.aid);
  }
  private recordConfirmed(input: PartSubmitInput, existing: LivePumpState["parts"][number] | undefined, kind: "create" | "append", bvid?: string, aid?: number, canCommit?: () => boolean): {
    ok: boolean;
    bvid?: string;
    aid?: number;
    error?: string;
  } {
    if (kind === "create" && this.o.seasonSectionId) {
      try {
        this.o.reporter?.event({ at: Date.now(), kind: "season_pending", part: input.index });
      }
      catch {
      }
    }
    if (!this.checkpoint.accountCurrent() || (canCommit && !canCommit()))
      return { ok: false, error: "observation cancelled or owner changed before confirmation; source retained" };
    try { this.finishDailyIntent(input.index, bvid); }
    catch (error) { return { ok: false, error: "cannot commit daily target; source retained: " + String(error).slice(0, 200) }; }
    const prior = this.state;
    this.state = {
      ...this.state,
      bvid: bvid ?? this.state.bvid,
      aid: aid ?? this.state.aid,
      ...(kind === "create" && this.o.seasonSectionId ? { seasonState: "pending" as const } : {}),
      parts: existing ? this.state.parts.map(p => p.index === input.index ? {
        ...p,
        spoolPath: input.spoolPath,
        filename: basename(input.spoolPath),
        stem: input.stem,
        title: input.title,
        bytes: input.bytes,
        durationSec: input.durationSec,
        confirmed: true,
        proof: "observed",
        nativeKey: input.stem,
        observedAt: Date.now(),
        sourceFp: this.state.pending?.sourceFp,
        ...(this.state.observation ? { observation: this.state.observation } : {}),
      } : p) : [...this.state.parts, {
          ...this.checkpoint.account.fields(),
          index: input.index,
          spoolPath: input.spoolPath,
          filename: basename(input.spoolPath),
          stem: input.stem,
          title: input.title,
          bytes: input.bytes,
          durationSec: input.durationSec,
          confirmed: true,
          proof: "observed",
          nativeKey: input.stem,
          observedAt: Date.now(),
          sourceFp: this.state.pending?.sourceFp,
          ...(this.state.observation ? { observation: this.state.observation } : {}),
        }],
      pending: undefined,
      observation: undefined,
      dailyTargetRebindReason: undefined,
    };
    try {
      this.persist();
    }
    catch (e) {
      this.state = prior;
      return { ok: false, error: "cannot persist confirmation: " + String((e as Error)?.message ?? e).slice(0, 200) };
    }
    if (this.o.submitter) {
      try {
        this.o.submitter.observeStreamedPart({
          ...this.checkpoint.account.request(),
          ref: { targetId: this.o.submitterTargetId ?? "bilibili-upos", id: this.state.bvid ?? String(this.state.aid) },
          name: input.stem,
        });
      } catch (e) {
        return { ok: false, error: "cannot persist observed upload checkpoint: " + String((e as Error)?.message ?? e).slice(0, 200) };
      }
    }
    noteRecorderProgress();
    this.cleanupConfirmed();
    if (kind === "create" && this.o.seasonSectionId) {
      this.season.queue(this.fetchImpl ?? fetch, false);
    }
    if (!this.checkpoint.accountCurrent())
      return { ok: false, error: "submission account changed after observation; source retained" };
    return { ok: true, bvid: this.state.bvid, aid: this.state.aid };
  }
  private async resolveSubmitterIdentity(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.state.bvid || this.state.aid === undefined)
      return;
    const aid = this.state.aid;
    if (!Number.isSafeInteger(aid) || aid <= 0)
      throw new Error("invalid legacy archive aid");
    const found = await lookupArchive({
      cookiesPath: this.o.cookiesPath,
      aid,
      fetchImpl: this.fetchImpl,
      signal,
    });
    signal?.throwIfAborted();
    const bvid = found.archive?.bvid?.trim();
    if (!found.ok || found.archive?.aid !== aid || !bvid) {
      throw new Error("cannot verify legacy archive identity; manual recovery required");
    }
    this.state = { ...this.state, bvid };
    this.persist();
  }
  private async submitPartViaSubmitter(input: PartSubmitInput, existing: LivePumpState["parts"][number] | undefined, signal?: AbortSignal): Promise<PartSubmitResult> {
    const submitter = this.o.submitter;
    if (!submitter)
      return { ok: false, error: "submitter missing" };
    const authority = this.transferAuthority(input.index);
    const sourceFp = this.o.qualifiedDelivery ? qualifiedLivePumpTransfer(input, authority) : fingerprintLivePumpSource(input.spoolPath);
    if (this.o.qualifiedDelivery && !sourceFp)
      return { ok: false, needsManual: true, error: "sealed source/native transport proof missing or changed; source retained" };
    try {
      await this.resolveSubmitterIdentity(signal);
      signal?.throwIfAborted();
    }
    catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e).slice(0, 300), ...(!signal?.aborted ? { needsManual: true } : {}) };
    }
    if (!this.checkpoint.accountCurrent())
      return { ok: false, needsManual: true, error: "submission account changed before publication; source retained" };
    if (this.o.qualifiedDelivery && !consumeQualifiedLivePumpTransfer(input, authority))
      return { ok: false, needsManual: true, error: "sealed source changed before upload intent; source retained" };
    let kind: "create" | "append" = this.state.bvid || this.state.aid ? "append" : "create";
    try { kind = this.beginDailyIntent(input.index, kind); }
    catch { return { ok: false, needsManual: true, error: "daily target publication is unresolved; source retained" }; }
    this.state = {
      ...this.state,
      pending: {
        ...this.checkpoint.account.fields(),
        kind,
        submissionState: "intent",
        partIndex: input.index,
        stem: input.stem,
        title: input.title,
        bytes: input.bytes,
        durationSec: input.durationSec,
        spoolPath: input.spoolPath,
        sourceFp,
      },
    };
    try {
      this.persist();
    }
    catch (e) {
      return { ok: false, error: "cannot persist upload intent: " + String((e as Error)?.message ?? e).slice(0, 200) };
    }
    if (this.o.qualifiedDelivery && !matchesSealedLivePumpTransfer(input, sourceFp, authority))
      return { ok: false, needsManual: true, error: "sealed source changed before metadata publication; source retained" };
    const result = await publishLivePumpPart({
      ...this.checkpoint.account.request(),
      submitter,
      targetId: this.o.submitterTargetId,
      kind,
      part: input,
      mustContain: this.state.parts.filter(isLivePumpPartObserved).map(part => part.nativeKey!),
      signal,
      archive: {
        bvid: this.state.bvid,
        aid: this.state.aid,
        title: this.state.title,
        tid: this.state.tid,
        tag: this.state.tag,
        desc: this.state.desc,
        private: this.state.private,
      },
    });
    if (!result.ok) {
      try {
        if (kind === "append" && this.replaceDailyTarget(result.dailyTargetRefusal, input))
          return this.submitPartViaSubmitter(input, existing, signal);
      } catch (error) { return { ok: false, needsManual: true, error: "daily target replacement blocked; source retained: " + String(error).slice(0, 200) }; }
      if (result.retryable) this.releaseDailyIntent(input.index);
      return result;
    }
    if (result.proof === "accepted") {
      return this.recordAcceptedAndObserve(input, existing, kind, result.bvid, result.aid, signal);
    }
    return this.recordConfirmed(input, existing, kind, result.bvid, result.aid);
  }
  private async recordAcceptedAndObserve(
    input: PartSubmitInput,
    existing: LivePumpState["parts"][number] | undefined,
    kind: "create" | "append",
    bvid?: string,
    aid?: number,
    signal?: AbortSignal,
  ): Promise<PartSubmitResult> {
    const pending = this.state.pending;
    if (!pending) return { ok: false, error: "accepted upload has no durable pending intent" };
    const detached = this.observationWake !== undefined && (this.o.observationPolicy !== undefined || this.state.observation !== undefined);
    this.state = {
      ...this.state,
      ...(detached && kind === "create" && this.o.seasonSectionId ? { seasonState: "pending" as const } : {}),
      ...(bvid ? { bvid } : {}),
      ...(aid !== undefined ? { aid } : {}),
      pending: {
        ...pending,
        submissionState: "accepted",
        acceptedAt: Date.now(),
        ...(bvid ? { acceptedBvid: bvid } : {}),
        ...(aid !== undefined ? { acceptedAid: aid } : {}),
      },
      parts: existing ? this.state.parts.map((part) => part.index === input.index
        ? { ...part, proof: "accepted", nativeKey: input.stem, acceptedAt: Date.now(), confirmed: false, sourceFp: pending.sourceFp }
        : part)
        : [...this.state.parts, {
          ...this.checkpoint.account.fields(),
          index: input.index,
          spoolPath: input.spoolPath,
          filename: basename(input.spoolPath),
          stem: input.stem,
          title: input.title,
          bytes: input.bytes,
          durationSec: input.durationSec,
          confirmed: false,
          proof: "accepted",
          nativeKey: input.stem,
          acceptedAt: Date.now(),
          sourceFp: pending.sourceFp,
        }],
    };
    try {
      this.persist();
    } catch (e) {
      return { ok: false, observationHeld: true, error: "cannot persist accepted upload: " + String((e as Error)?.message ?? e).slice(0, 200) };
    }
    try { this.finishDailyIntent(input.index, bvid); }
    catch (error) { return { ok: false, needsManual: true, observationHeld: true, error: "cannot commit daily target; source retained: " + String(error).slice(0, 200) }; }
    if (!this.checkpoint.accountCurrent())
      return { ok: false, needsManual: true, observationHeld: true, error: "accepted upload account changed; source retained" };
    let observation: LivePumpObservationState | undefined;
    try { observation = this.prepareObservation(); }
    catch (error) { return { ok: false, needsManual: true, observationHeld: true, error: "cannot schedule accepted observation: " + String(error).slice(0, 200) }; }
    if (observation && this.observationWake) {
      this.observationWake();
      return { ok: false, disposition: "accepted-pending", bvid: this.state.bvid, aid: this.state.aid };
    }
    if (signal?.aborted) return { ok: false, needsManual: true, error: "accepted upload awaits observation; source retained" };
    const owner = this.checkpoint.capturePendingOwner();
    const canCommitObservation = this.checkpoint.observation.captureCommitGuard(signal);
    const resolution = await this.checkpoint.observation.resolve({
      pending: this.state.pending!,
      cookiesPath: this.o.cookiesPath,
      fetchImpl: this.fetchImpl,
      signal,
      archive: { title: this.state.title, bvid: this.state.bvid, aid: this.state.aid },
    });
    if (!canCommitObservation())
      return { ok: false, needsManual: true, error: "accepted observation cancelled or paused; source retained" };
    if (!this.checkpoint.canCommitPendingRecovery(owner)) {
      return { ok: false, needsManual: true, error: "accepted observation owner or durable state changed; source retained" };
    }
    if (resolution.kind === "blocked") {
      return { ok: false, needsManual: true, error: resolution.result.reason ?? "accepted part is not yet positively observed; source retained" };
    }
    if (resolution.kind === "existing" && this.state.aid !== undefined && resolution.aid !== this.state.aid) {
      return { ok: false, needsManual: true, error: "archive identity mismatch after accepted upload; source retained" };
    }
    const acceptedPart = this.state.parts.find((part) => part.index === input.index);
    if (!acceptedPart) {
      return { ok: false, needsManual: true, error: "accepted upload checkpoint disappeared before observation; source retained" };
    }
    return this.recordConfirmed(
      input,
      acceptedPart,
      kind,
      resolution.bvid ?? bvid ?? this.state.bvid,
      resolution.aid ?? aid ?? this.state.aid,
      () => canCommitObservation() && this.checkpoint.canCommitPendingRecovery(owner),
    );
  }
  drainSeason(): Promise<void> {
    try { this.checkpoint.observation.pause(); }
    catch (error) {
      const message = "cannot persist observation pause; source retained: " + String(error).slice(0, 200);
      this.log(message);
      try { this.o.onAlert?.(message); } catch {}
    }
    return this.season.drain();
  }
  failSeasonWriteOnce(): void {
    this.season.failWriteOnce();
  }
  async reconcileSeason(fetchImpl?: typeof fetch): Promise<void> {
    if (!this.checkpoint.accountCurrent()) return;
    await this.season.reconcile(this.checkpoint.account.fetch(fetchImpl ?? this.o.fetchImpl));
  }
  private observedCandidate(durable: LivePumpState | null, index: number): LivePumpState["parts"][number] | undefined {
    if (!this.checkpoint.accountCurrent() || (durable && !this.checkpoint.account.matches(durable))) return undefined;
    if (this.stateUntrusted || !durable || durable.submissionProofVersion !== this.state.submissionProofVersion
      || (durable.observation !== undefined && !durable.pending)
      || (this.state.observation !== undefined && !this.state.pending)
      || durable.createdAt !== this.state.createdAt || durable.room !== this.state.room
      || durable.bvid !== this.state.bvid || durable.aid !== this.state.aid
      || (!durable.bvid && !(Number.isSafeInteger(durable.aid) && durable.aid! > 0))
      || durable.pending?.partIndex === index || this.state.pending?.partIndex === index)
      return undefined;
    const saved = durable.parts.filter(part => part.index === index);
    const owned = this.state.parts.filter(part => part.index === index);
    const part = saved[0];
    const current = owned[0];
    if (saved.length !== 1 || owned.length !== 1 || !part || !current || !sameObservedSource(part, current))
      return undefined;
    return part;
  }
  private observedRepeatCandidate(durable: LivePumpState | null, index: number): LivePumpState["parts"][number] | undefined {
    const part = this.observedCandidate(durable, index);
    if (!part || !durable || durable.pending || this.state.pending
      || durable.queueManaged || this.state.queueManaged || durable.deliveryDeferred || this.state.deliveryDeferred
      || durable.parts.length !== this.state.parts.length
      || durable.parts.some(row => !this.observedCandidate(durable, row.index)))
      return undefined;
    return part;
  }
  private cleanupCandidate(durable: LivePumpState | null, index: number): LivePumpState["parts"][number] | undefined {
    const part = this.observedCandidate(durable, index);
    const current = this.state.parts.find(row => row.index === index);
    if (!part || !current || !part.sourceFp
      || part.sealed === false || current.sealed === false || part.spoolIncomplete || current.spoolIncomplete)
      return undefined;
    return part;
  }
  private cleanupConfirmed(observedRepeatIndex?: number): void {
    if (this.o.cleanupConfirmedSpool === false || this.stateUntrusted)
      return;
    try { this.adoptDailyTarget(); }
    catch { return; } // A failed ledger write must never authorize source cleanup.
    const durable = readLivePumpState(this.checkpoint.statePath);
    if (!durable || (observedRepeatIndex !== undefined && !this.observedRepeatCandidate(durable, observedRepeatIndex)))
      return;
    for (const p of durable.parts) {
      if (!this.cleanupCandidate(durable, p.index))
        continue;
      if (!existsSync(p.spoolPath))
        continue;
      if (!matchesLivePumpSource(p.spoolPath, p.sourceFp)) {
        this.log("[live-pump] part " + p.index + " source fingerprint is missing or changed; spool retained");
        continue;
      }
      try {
        this.o.submitter?.observeStreamedPart({
          ...this.checkpoint.account.request(),
          ref: { targetId: this.o.submitterTargetId ?? "bilibili-upos", id: durable.bvid ?? String(durable.aid) },
          name: p.nativeKey!,
        });
        const latestState = readLivePumpState(this.checkpoint.statePath);
        if (observedRepeatIndex !== undefined && !this.observedRepeatCandidate(latestState, observedRepeatIndex))
          continue;
        const latest = this.cleanupCandidate(latestState, p.index);
        if (!latest || !sameObservedSource(latest, p) || !matchesLivePumpSource(p.spoolPath, p.sourceFp))
          continue;
        rmSync(p.spoolPath, { force: true });
        this.log(`[直播直传] confirmed part ${p.index}, removed spool ${p.spoolPath}`);
      }
      catch (e) {
        this.log(`[直播直传] confirmed part ${p.index}, spool cleanup failed: ${String((e as Error)?.message ?? e)}`);
      }
    }
  }
  resubmitAllUnconfirmed(signal?: AbortSignal): Promise<PartSubmitResult & { held?: number[] }> {
    return this.recovery.resubmitAllUnconfirmed(signal);
  }
  resubmitUnconfirmedPart(signal?: AbortSignal): Promise<SpoolResubmitResult> {
    return this.recovery.resubmitUnconfirmedPart(signal);
  }
  async recover(signal?: AbortSignal): Promise<RecoveryResult> {
    const result = await this.recovery.recover(signal);
    if (result.ok && this.o.dailyTargets && this.state.bvid) {
      try { this.adoptDailyTarget(); }
      catch (error) { return { ok: false, needsManual: true, reason: "cannot restore daily target; source retained: " + String(error).slice(0, 200) }; }
    }
    return result;
  }
}
