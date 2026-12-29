import { existsSync, statSync } from "node:fs";
import { ffprobeDuration } from "@drec/post-process";
import { LivePumpSession } from "./live-pump-session.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import { LivePumpSource, type StreamAcquirer } from "./live-pump-source.js";
import { hasUnobservedLivePumpWork, livePumpStatePath, readLivePumpState, requiresLivePumpProof, type LivePumpState } from "./live-pump-state.js";
import { livePumpHasUnconfirmed } from "./live-pump-confirmations.js";
import { rolloverStaleState } from "./live-pump-spool-policy.js";
import { defaultScanDtsGap, heldGapPath } from "./live-pump-spool-recovery.js";
import { MiB } from "./live-pump-policy.js";
import type { RunLivePumpOptions, RunLivePumpResult } from "./live-pump-run-options.js";
type OpenSession = {
  session: LivePumpSession;
  spoolOnlyRun: boolean;
} | {
  fail: RunLivePumpResult;
} | {
  pending: RunLivePumpResult;
};
export class LivePumpStartup {
  private broadcastIdentity: string | undefined;
  private opened: OpenSession | undefined;
  private opening: Promise<OpenSession> | undefined;
  private stopObservation: (() => void) | undefined;
  constructor(private readonly o: RunLivePumpOptions, private readonly events: LivePumpObserver, private readonly source: LivePumpSource, private readonly onSession?: (session: LivePumpSession) => void | (() => void)) {
  }
  private result(session: LivePumpSession, values: Partial<RunLivePumpResult>): RunLivePumpResult {
    return { ok: false, title: session.archiveTitle, segments: [], spoolDir: this.o.spoolDir, statePath: livePumpStatePath(this.o.spoolDir, this.o.room), ...values };
  }
  async open(): Promise<OpenSession> {
    return this.opened ??= await (this.opening ??= this.openSession());
  }
  private async openSession(): Promise<OpenSession> {
    const session = this.create();
    let spoolOnlyRun = this.o.submitMode === "spool";
    if (this.o.submit !== false) {
      const queued = this.queueOwnership(session);
      if (typeof queued === "object")
        return queued;
      spoolOnlyRun ||= queued === "protected-hold";
      if (queued !== "protected-hold") this.stopObservation = this.onSession?.(session) || undefined;
      if (queued !== "protected-hold" && spoolOnlyRun)
        await this.recoverSpool(session);
      else if (queued !== "protected-hold") {
        const failed = await this.recoverDirect(session);
        if (failed)
          return failed;
      }
    }
    if (spoolOnlyRun)
      this.handoff(session);
    return { session, spoolOnlyRun };
  }
  private queueOwnership(session: LivePumpSession): "protected-hold" | {
    fail: RunLivePumpResult;
  } | undefined {
    const path = livePumpStatePath(this.o.spoolDir, this.o.room);
    const queued = readLivePumpState(path);
    if (!queued || !hasUnobservedLivePumpWork(queued))
      return;
    if (requiresLivePumpProof(queued) && !(queued.queueManaged || queued.deliveryDeferred))
      return;
    const error = requiresLivePumpProof(queued)
      ? "Protected delivery observation paused; legacy queue markers do not transfer its UPOS ownership"
      : "Legacy delivery has no native per-part observation; queue ownership is unqualified and source is retained for manual review";
    this.events.phase("finalizing");
    this.events.log("[live-pump] " + error);
    if (this.o.spoolMode === "none")
      return { fail: this.result(session, { error, bvid: queued.bvid, aid: queued.aid }) };
    return "protected-hold";
  }
  private async recoverDirect(session: LivePumpSession): Promise<Exclude<OpenSession, {
    session: LivePumpSession;
  }> | undefined> {
    this.events.phase("finalizing");
    try {
      if (session.resumeObservation()) return;
      const recovered = await session.recover(this.o.signal);
      if (!recovered.ok) {
        this.events.log(recovered.archiveExists ? "[直播直传] 稿件已存在但状态不确定,禁止新建稿件: " + recovered.reason : "[直播直传] 恢复失败,停止以避免重复建稿: " + recovered.reason);
        return { fail: this.result(session, {
            error: recovered.reason,
            archiveExists: !!recovered.archiveExists,
          }) };
      }
      session.dropUnrecoverableUnsealed();
      if (session.bvid || session.aid)
        await session.reconcileSeason(this.o.fetchImpl);
      return await this.recoverUnconfirmed(session);
    }
    finally {
      this.events.phase(this.idlePhase(session));
    }
  }
  private async recoverUnconfirmed(session: LivePumpSession): Promise<Exclude<OpenSession, {
    session: LivePumpSession;
  }> | undefined> {
    if (!session.hasUnconfirmed)
      return;
    const pending = session.parts.filter(part => !part.confirmed);
    if (pending.length < 1 || !pending.every(part => existsSync(part.spoolPath) || existsSync(heldGapPath(part.spoolPath)))) {
      this.events.log("[直播直传] 有 " + pending.length + " 个未确认分 P;为避免重复/空洞,拒绝继续录制上传");
      return { fail: this.result(session, { error: "unconfirmed parts: " + pending.map(p => p.index).join(","), bvid: session.bvid, aid: session.aid }) };
    }
    this.events.log("[直播直传] 有 " + pending.length + " 个未确认分 P(索引 " + pending.map(p => p.index).join(",") + "),按整文件重传补齐");
    const fixed = await session.resubmitAllUnconfirmed(this.o.signal);
    if (fixed.disposition) return;
    if (fixed.observationHeld)
      return { pending: this.result(session, { uploadPending: true, observationPaused: true, error: fixed.error }) };
    if (fixed.held?.length)
      this.events.log("[直播直传] ⚠️ 恢复时有 " + fixed.held.length + " 个分 P 因时间戳跳变被扣留(索引 " + fixed.held.join(",") + "),稿件缺这几 P,需人工处理");
    if (fixed.ok)
      return;
    if (!fixed.retryable)
      return { fail: this.result(session, {
          error: fixed.error,
          bvid: session.bvid,
          aid: session.aid,
        }) };
    const message = "直播直传上传待补: " + (fixed.error ?? "upload pending") + "；spool 已保留,稍后自动重试";
    this.events.log("[直播直传] ⚠️ " + message);
    this.events.alert(message);
    return { pending: this.result(session, {
        uploadPending: true,
        error: fixed.error,
        bvid: session.bvid,
        aid: session.aid,
      }) };
  }
  private idlePhase(session: LivePumpSession): "polling" | "finalizing" {
    return session.hasUnconfirmed ? "finalizing" : "polling";
  }
  private create(): LivePumpSession {
    const session = new LivePumpSession({
      cookiesPath: this.o.cookiesPath,
      room: this.o.room,
      ...(this.broadcastIdentity ? { liveSessionId: this.broadcastIdentity } : {}),
      spoolDir: this.o.spoolDir,
      title: this.o.title,
      tid: this.o.tid,
      tag: this.o.tag,
      ...(this.o.desc ? { desc: this.o.desc } : {}),
      ...(this.o.seasonSectionId ? { seasonSectionId: this.o.seasonSectionId } : {}),
      private: this.o.private !== false,
      log: this.events.log,
      ...(this.o.onAlert ? { onAlert: this.o.onAlert } : {}),
      ...(this.o.submitGate ? { submitGate: this.o.submitGate } : {}),
      ...(this.o.submitter ? { submitter: this.o.submitter } : {}),
      ...(this.o.submitterTargetId ? { submitterTargetId: this.o.submitterTargetId } : {}),
      dailyTargets: this.o.dailyTargets,
      requireAccountBinding: this.o.requireAccountBinding,
      qualifiedDelivery: this.o.qualifiedDelivery,
      fetchImpl: this.o.fetchImpl,
      ...(this.o.reporter ? { reporter: this.o.reporter } : {}),
      ...(this.o.probeDuration ? { probeDuration: this.o.probeDuration } : {}),
      ...(this.o.scanDtsGap ? { scanDtsGap: this.o.scanDtsGap } : {}),
      ...(this.o.sleep ? { sleep: this.o.sleep } : {}),
      ...(this.o.observationPolicy ? { observationPolicy: this.o.observationPolicy } : {}),
      ...(this.o.observationNow ? { observationNow: this.o.observationNow } : {}),
    });
    const info = session.sessionInfo;
    this.events.emit({
      at: Date.now(),
      kind: info.resumed ? "run_resume" : "run_start",
      session: info,
    });
    return session;
  }
  private async recoverSpool(session: LivePumpSession): Promise<boolean> {
    let pendingNeedsManual = false;
    if (session.hasUnconfirmed) {
      try {
        if (session.resumeObservation()) return false;
        const recovered = await session.recover(this.o.signal);
        if (!recovered.ok) {
          this.events.log(`[直播直传] ⚠️ 待决提交意图无法消歧(继续录制,该分 P 暂不入队): ${recovered.reason}`);
          pendingNeedsManual = recovered.needsManual === true;
        }
      }
      catch (e) {
        this.events.log(`[直播直传] ⚠️ 待决提交意图消歧失败(继续录制): ${String((e as Error)?.message ?? e)}`);
      }
    }
    session.dropUnrecoverableUnsealed();
    for (const row of session.parts.filter(x => !x.validated && !x.confirmed))
      await this.revalidate(session, row);
    return pendingNeedsManual;
  }
  private async revalidate(session: LivePumpSession, row: LivePumpState["parts"][number]): Promise<void> {
    let bytes = 0;
    try {
      bytes = statSync(row.spoolPath).size;
    }
    catch {
    }
    if (!(bytes > 0))
      return;
    const title = row.title || this.o.partTitle?.(row.index + 1) || `P${row.index + 1}`;
    if (row.spoolIncomplete) {
      session.noteUnconfirmedPart({ index: row.index, spoolPath: row.spoolPath, title, bytes, durationSec: row.durationSec, ...(row.stem ? { stem: row.stem } : {}), spoolIncomplete: true });
      return;
    }
    const probe = this.o.probeDuration ?? ffprobeDuration;
    let dur = 0;
    try {
      dur = await probe(row.spoolPath);
    }
    catch {
      dur = 0;
    }
    if (dur > 0) {
      try {
        const gap = await (this.o.scanDtsGap ?? defaultScanDtsGap)(row.spoolPath);
        if (gap !== null)
          dur = 0;
      }
      catch {
        dur = 0;
      }
    }
    if (dur > 0) {
      const note = session.noteUnconfirmedPart({
        index: row.index,
        spoolPath: row.spoolPath,
        title,
        bytes,
        durationSec: dur,
        ...(row.stem ? { stem: row.stem } : {}),
        validated: true,
      });
      if (note.ok)
        this.events.log(`[直播直传] 分 P ${row.index} 未过校验的存量分 P,本地校验通过(${(bytes / MiB).toFixed(1)}MiB),已转可交付,收播后由队列补传`);
      else
        this.events.log(`[直播直传] ⚠️ 分 P ${row.index} 未过校验转可交付失败: ${note.error ?? "?"}`);
    }
    else {
      session.noteUnconfirmedPart({ index: row.index, spoolPath: row.spoolPath, title, bytes, durationSec: 0, spoolIncomplete: true });
      const msg = `分 P ${row.index} 未过校验且本地校验未过,spool 保留需人工处理`;
      this.events.log(`[直播直传] ⚠️ ${msg}`);
      try {
        this.o.onAlert?.(msg);
      }
      catch {
      }
    }
  }
  private handoff(session: LivePumpSession): void {
    if (!this.o.onHandoff || !hasUnobservedLivePumpWork(session.snapshot()))
      return;
    const detail = requiresLivePumpProof(session.snapshot())
      ? "Protected UPOS delivery cannot transfer to an unqualified queue executor"
      : "Legacy live delivery has no native per-part observation";
    const message = "Live delivery handoff blocked; manual review required: " + detail;
    this.events.log("[live-pump] " + message);
    try {
      this.o.onAlert?.(message);
    }
    catch {
    }
  }
  /** Identity-aware rollover once the room is confirmed live. Existing work is archived as-is;
   * a pre-wait session becomes retired so the next open() starts a fresh submission. */
  private recheckBroadcast(incoming: StreamAcquirer): RunLivePumpResult | undefined {
    if (this.o.qualifiedDelivery) return;
    const path = livePumpStatePath(this.o.spoolDir, this.o.room);
    const state = readLivePumpState(path);
    if (!state) return;
    const incomingId = incoming.liveSessionId?.trim();
    const identityChanged = incomingId !== undefined && state.liveSessionId !== incomingId;
    // Same known broadcast resumes in place. Legacy states without an identity keep the age
    // rule, and only when no observation is still running (the old session owns its GET).
    if (!identityChanged && (incomingId !== undefined || hasUnobservedLivePumpWork(state))) return;
    this.stopObservation?.();
    this.stopObservation = undefined;
    let alert: string | undefined;
    try {
      alert = rolloverStaleState(path, this.o.room, Date.now(), this.events.log, incomingId);
    } catch (e) {
      const error = `Broadcast state rollover failed; original state and sources retained for manual review: ${String((e as Error)?.message ?? e)}`;
      this.events.log("[live-pump] " + error);
      this.events.alert(error);
      return { ok: false, error, title: state.title, segments: [], spoolDir: this.o.spoolDir, statePath: path,
        ...(state.bvid ? { bvid: state.bvid } : {}), ...(state.aid ? { aid: state.aid } : {}) };
    }
    if (identityChanged && existsSync(path)) {
      const error = "Broadcast state rollover did not finish; original state and sources retained for manual review";
      this.events.log("[live-pump] " + error);
      this.events.alert(error);
      return { ok: false, error, title: state.title, segments: [], spoolDir: this.o.spoolDir, statePath: path,
        ...(state.bvid ? { bvid: state.bvid } : {}), ...(state.aid ? { aid: state.aid } : {}) };
    }
    if (!existsSync(path)) {
      if (this.opened && "session" in this.opened) this.opened.session.retire();
      this.opened = undefined;
      this.opening = undefined;
    }
    else if (this.opened && "session" in this.opened)
      this.stopObservation = this.onSession?.(this.opened.session) || undefined;
    if (alert) this.o.onAlert?.(alert);
  }
  async prepare(): Promise<RunLivePumpResult | undefined> {
    const statePath = livePumpStatePath(this.o.spoolDir, this.o.room);
    const idle: RunLivePumpResult = {
      ok: true, outcome: "idle", title: this.o.title, segments: [],
      spoolDir: this.o.spoolDir, statePath,
    };
    let preRecoveryAttempted = false;
    let preRecoveryFailure: RunLivePumpResult | undefined;
    let preRecoverySpoolOnlyRun = false;
    if (this.o.waitForBroadcast) {
      const st = existsSync(statePath) ? readLivePumpState(statePath) : undefined;
      if (!st && existsSync(statePath))
        throw new Error("Live upload state is unreadable; refusing recovery and capture");
      if (this.o.submit !== false && st !== undefined && (!st || st.room !== this.o.room || hasUnobservedLivePumpWork(st))) {
        this.events.log("[直播直传] 上次运行留有未确认分 P,等待开播前先恢复");
        const pre = await this.open();
        if ("pending" in pre)
          return pre.pending;
        preRecoveryAttempted = true;
        if ("fail" in pre)
          preRecoveryFailure = pre.fail;
        else
          preRecoverySpoolOnlyRun = pre.spoolOnlyRun === true;
      }
      if (preRecoveryAttempted)
        this.events.emit({ at: Date.now(), kind: "waiting" });
      const first = await this.source.waitForBroadcast();
      if (!first) {
        if (preRecoveryFailure)
          return preRecoveryFailure;
        if (preRecoveryAttempted && (preRecoverySpoolOnlyRun || (this.opened && "session" in this.opened && this.opened.session.observationManaged)) && livePumpHasUnconfirmed(statePath)) {
          const idleState = readLivePumpState(statePath);
          return {
            ok: false,
            ...(this.opened && "session" in this.opened && this.opened.session.observationManaged
              ? { uploadPending: true, observationPaused: true } : {}),
            error: "Live delivery observation paused; source and queue history require manual review",
            ...(idleState?.bvid ? { bvid: idleState.bvid } : {}),
            ...(idleState?.aid ? { aid: idleState.aid } : {}),
            title: this.o.title,
            segments: [],
            spoolDir: this.o.spoolDir,
            statePath: livePumpStatePath(this.o.spoolDir, this.o.room),
          };
        }
        return idle;
      }
      this.validateIdentity(first);
      this.broadcastIdentity = first.liveSessionId?.trim();
      const state = readLivePumpState(statePath);
      if (!state && existsSync(statePath))
        throw new Error("Live upload state is unreadable; refusing recovery and capture");
      const incomingId = first.liveSessionId?.trim();
      if (state?.liveSessionId && !incomingId) {
        const error = "Broadcast identity cannot be safely reconciled; original state and sources retained for manual review";
        this.events.log("[live-pump] " + error);
        this.events.alert(error);
        return { ok: false, error, title: state.title, segments: [], spoolDir: this.o.spoolDir, statePath,
          ...(state.bvid ? { bvid: state.bvid } : {}), ...(state.aid ? { aid: state.aid } : {}) };
      }
      if (preRecoveryAttempted) {
        const failed = this.recheckBroadcast(first);
        if (failed) return failed;
      }
      return;
    }
  }
  private validateIdentity(stream: StreamAcquirer): void {
    if (stream.liveSessionId !== undefined && (typeof stream.liveSessionId !== "string" || !stream.liveSessionId.trim()))
      throw new Error("Playable stream has an invalid broadcast identity; refusing recovery and capture");
  }
}
