import { lstatSync, statfsSync } from "node:fs";
import { basename } from "node:path";
import { freeGBOf, resolveDiskMinGB } from "@drec/core";
import { PartSink } from "./live-pump-part-sink.js";
import { buildPipeFfmpegArgs } from "./live-pump-process.js";
import { runStream } from "./live-pump-stream.js";
import { preuploadWithBackoff } from "./live-pump-spool-recovery.js";
import { livePumpStatePath, readLivePumpState } from "./live-pump-state.js";
import { livePumpHasUnconfirmed } from "./live-pump-confirmations.js";
import { MiB } from "./live-pump-policy.js";
import type { LivePumpDelivery } from "./live-pump-delivery.js";
import type { LivePumpObserver } from "./live-pump-observer.js";
import type { LivePumpPartContext as PartCtx, PartDisposition as Disposition } from "./live-pump-finalization.js";
import type { PreuploadResult } from "./upos-stream.js";
import type { StreamRunResult } from "./live-pump-types.js";
import type { StreamAcquirer } from "./live-pump-source.js";
import type { RunLivePumpOptions, RunLivePumpResult } from "./live-pump-run-options.js";
/** Owns connection resources and index allocation; sealed parts keep independent cancellation. */
export class LivePumpCapture {
  partSeq = 0;
  partsOpened = 0;
  spoolDiskStopReason: string | undefined;
  private nextIndex: number;
  private readonly maxSegments: number;
  private readonly spoolDirClean: string;
  private readonly fileNames = new Map<number, string>();
  private connSignal!: AbortSignal;
  private prefetch: {
    promise: Promise<PreuploadResult>;
    abort: AbortController;
    /** 时钟时间：preupload 实际发起时刻，用于算会话就绪耗时。 */
    requestedAt: number;
  } | undefined;
  constructor(private readonly o: RunLivePumpOptions, private readonly delivery: LivePumpDelivery, private readonly events: LivePumpObserver) {
    this.nextIndex = delivery.session.nextPartIndex;
    this.maxSegments = Math.max(0, o.maxSegments ?? 0);
    this.spoolDirClean = o.spoolDir.replace(/\/$/, "");
  }
  defaultFileName(seg: number): string {
    return `${Date.now()}_${String(seg).padStart(3, "0")}.live.ts`;
  }
  private assertCaptureSource(name: string, seg: number): void {
    if (!this.o.qualifiedDelivery) return;
    const reserved = basename(livePumpStatePath(this.o.spoolDir, this.o.room));
    const path = this.spoolDirClean + "/" + name;
    const state = this.delivery.session.snapshot();
    if (!name || name === "." || name === ".." || basename(name) !== name || name === reserved || name === reserved + ".activity"
      || [...this.fileNames].some(([index, value]) => index !== seg && value === name)
      || state.parts.some(part => part.spoolPath === path) || state.pending?.spoolPath === path)
      throw new Error("qualified capture source name is reserved or already owned; source retained");
    try { lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    throw new Error("qualified capture refuses an existing source; source retained");
  }
  fileNameFor(seg: number): string {
    let n = this.fileNames.get(seg);
    if (n === undefined) {
      n = this.o.spoolName ? this.o.spoolName(seg) : this.defaultFileName(seg);
      this.assertCaptureSource(n, seg);
      this.fileNames.set(seg, n);
    }
    return n;
  }
  startPreupload(fileName: string, signal: AbortSignal, requestedAt = Date.now()): Promise<PreuploadResult> {
    const startedAt = requestedAt;
    const p = preuploadWithBackoff({
      cookiesPath: this.o.cookiesPath,
      fileName,
      sizeCap: this.o.sizeCap,
      line: this.o.line ?? "txa",
      fetchImpl: this.o.fetchImpl,
      signal,
      log: this.events.log,
      sleep: this.o.sleep,
    });
    // 配对追踪（issue #808）：日志必须能回答「哪一次 preupload 服务了哪个分 P」。
    const logged = p.then(
      (v) => {
        this.events.log(`[直播直传] preupload 就绪(file=${fileName}, 自发起 ${Date.now() - startedAt}ms)`);
        return v;
      },
      (e: unknown) => {
        this.events.log(`[直播直传] preupload 失败(file=${fileName}, 自发起 ${Date.now() - startedAt}ms): ${String((e as Error)?.message ?? e)}`);
        throw e;
      },
    );
    logged.catch(() => {
    });
    return logged;
  }
  private noteOpen(index: number, seg: number, fileName: string, spoolPath: string): void {
    if (this.delivery.spoolMode === "full" && this.o.submit !== false) {
      const note = this.delivery.session.noteUnconfirmedPart({
        index,
        spoolPath,
        title: this.o.partTitle?.(index + 1, this.delivery.liveTitle) ?? fileName.replace(/\.live(?=\.[^.]+$)/, "").replace(/\.[^.]+$/, ""),
        bytes: 0,
        durationSec: 0,
        sealed: false,
      });
      if (!note.ok) {
        this.events.log(`[直播直传] ⚠️ 段${seg + 1} 无法在 open 时写 WAL: ${note.error}`);
        if (this.delivery.spoolOnlyRun)
          this.delivery.spoolWalBroken = note.error;
      }
    }
  }
  openPart(preupload: PreuploadResult | Promise<PreuploadResult> | undefined, fileName: string, sessionAbort?: AbortController, sessionRequestedMs?: number): PartSink {
    this.assertCaptureSource(fileName, this.partSeq);
    const seg = this.partSeq++;
    const index = this.nextIndex++;
    this.partsOpened++;
    const spoolPath = `${this.spoolDirClean}/${fileName}`;
    this.noteOpen(index, seg, fileName, spoolPath);
    this.events.emit({ at: Date.now(), kind: "part_streaming", part: index });
    const onChunk = (b: number, n: number): void => {
      this.events.log(`[直播直传] 段${seg + 1} 第 ${n} 块完成,累计 ${(b / MiB).toFixed(1)}MiB`);
      this.events.progress({ part: index, uploadedBytes: b, chunks: n });
    };
    const ac = new AbortController();
    const sink = new PartSink({
      qualifiedDelivery: this.o.qualifiedDelivery,
      sizeCap: this.o.sizeCap,
      spoolPath,
      session: preupload,
      spoolMode: this.delivery.spoolMode,
      ...(this.o.fetchImpl ? { fetchImpl: this.o.fetchImpl } : {}),
      ...(this.o.queueCapacity !== undefined ? { queueCapacity: this.o.queueCapacity } : {}),
      signal: ac.signal,
      ...(sessionRequestedMs !== undefined ? { sessionRequestedMs } : {}),
      onChunk,
      onSessionLate: ({ lossy, bufferLimitBytes }) => {
        this.events.log(lossy
          ? `[直播直传] ⚠️ 段${seg + 1} 预取会话在首块到达时尚未 attach(或 preupload 被限流/超时);零落盘仅能缓冲 ${(bufferLimitBytes / MiB).toFixed(0)}MiB,超出该分 P 将丢失`
          : `[直播直传] 段${seg + 1} 首块到达时预取会话尚未 attach,先写 spool;attach 后补传,否则整文件回退`);
      },
      onSessionAbandoned: () => {
        ctx.sessionAbort?.abort();
      },
      onDegrade: reason => {
        this.events.log(`[直播直传] ⚠️ 段${seg + 1} 流式上传降级: ${reason}`);
        try {
          this.o.onAlert?.(`段${seg + 1} 流式上传降级: ${reason}`);
        }
        catch {
        }
      },
      onSpoolWriteFailed: reason => {
        this.delivery.session.markSpoolIncomplete(index);
        this.events.log(`[直播直传] ⚠️ 段${seg + 1} ${reason}`);
        try {
          this.o.onAlert?.(`段${seg + 1} ${reason}`);
        }
        catch {
        }
      },
      ...(this.o.writeSpool ? { writeSpool: this.o.writeSpool } : {}),
    });
    const ctx: PartCtx = { index, seg, fileName, spoolPath, openedAt: Date.now(), onChunk, ac, sealed: false, submitting: false, ...(sessionAbort ? { sessionAbort } : {}) };
    this.delivery.finalization.register(sink, ctx, this.connSignal);
    return sink;
  }
  openNext(): PartSink {
    const fileName = this.fileNameFor(this.partSeq);
    if (this.delivery.spoolOnlyRun)
      return this.openPart(undefined, fileName);
    const pre = this.prefetch;
    this.prefetch = undefined;
    if (pre) {
      this.events.log(`[直播直传] part ${this.nextIndex} 复用预取会话(file=${fileName}, 预取已 ${
        (Date.now() - pre.requestedAt) / 1000}s)`);
      return this.openPart(pre.promise, fileName, pre.abort, pre.requestedAt);
    }
    const requestedAt = Date.now();
    this.events.log(`[直播直传] part ${this.nextIndex} 现场发起 preupload(file=${fileName})`);
    const own = new AbortController();
    return this.openPart(this.startPreupload(fileName, AbortSignal.any([this.connSignal, own.signal]), requestedAt), fileName, own, requestedAt);
  }
  onPrefetch(): void {
    if (this.prefetch || this.delivery.finalization.failed || this.delivery.spoolOnlyRun)
      return;
    if (this.o.drainSignal?.aborted || (this.maxSegments > 0 && this.partsOpened >= this.maxSegments))
      return;
    const ac = new AbortController();
    // 先取发起时刻再启动请求：反过来的话测得的就绪耗时会短于真实值（issue #808 复盘）。
    const requestedAt = Date.now();
    this.prefetch = {
      promise: this.startPreupload(this.fileNameFor(this.partSeq), AbortSignal.any([this.connSignal, ac.signal]), requestedAt),
      abort: ac,
      requestedAt,
    };
  }
  spoolDiskGate(): boolean {
    if (this.spoolDiskStopReason)
      return true;
    if (!this.delivery.spoolOnlyRun)
      return false;
    const minGB = resolveDiskMinGB(this.o.diskMinGB).gb;
    if (minGB <= 0)
      return false;
    try {
      const free = freeGBOf((this.o.statfsImpl ?? statfsSync)(this.o.spoolDir));
      if (free >= minGB)
        return false;
      this.spoolDiskStopReason = `spool 盘剩余 ${free.toFixed(1)}GB,低于水位 ${minGB}GB`;
      this.events.log(`[直播直传] ⚠️ ${this.spoolDiskStopReason},停止开新分 P(已封口分 P 收播后仍入队)`);
      try {
        this.o.onAlert?.(this.spoolDiskStopReason);
      }
      catch {
      }
      return true;
    }
    catch {
    }
    return false;
  }
  async stopAtCut(): Promise<boolean> {
    return !!this.o.signal?.aborted || !!this.o.drainSignal?.aborted || (this.maxSegments > 0 && this.partsOpened >= this.maxSegments) || this.spoolDiskGate() || !!(await this.o.shouldStop?.());
  }
  private async first(): Promise<PartSink | RunLivePumpResult> {
    const firstName = this.fileNameFor(this.partSeq);
    if (this.delivery.spoolOnlyRun && this.spoolDiskGate()) {
      const pendingStatePath = livePumpStatePath(this.o.spoolDir, this.o.room);
      if (livePumpHasUnconfirmed(pendingStatePath)) {
        const qs = readLivePumpState(pendingStatePath);
        return {
          ok: false,
          uploadPending: true,
          error: "queued uploads pending",
          title: this.delivery.session.archiveTitle,
          segments: [...this.delivery.segments],
          spoolDir: this.o.spoolDir,
          statePath: pendingStatePath,
          ...(qs?.bvid ? { bvid: qs.bvid } : {}),
          ...(qs?.aid ? { aid: qs.aid } : {}),
        };
      }
      return {
        ok: false,
        error: this.spoolDiskStopReason,
        bvid: this.delivery.session.bvid,
        aid: this.delivery.session.aid,
        title: this.delivery.session.archiveTitle,
        segments: [...this.delivery.segments],
        spoolDir: this.o.spoolDir,
        statePath: livePumpStatePath(this.o.spoolDir, this.o.room),
      };
    }
    const requestedAt = Date.now();
    const firstSession = this.delivery.spoolOnlyRun ? undefined : await preuploadWithBackoff({
      cookiesPath: this.o.cookiesPath,
      fileName: firstName,
      sizeCap: this.o.sizeCap,
      line: this.o.line ?? "txa",
      fetchImpl: this.o.fetchImpl,
      signal: this.connSignal,
      log: this.events.log,
      sleep: this.o.sleep,
    });
    this.events.log(`[直播直传] part ${this.nextIndex} 首段 preupload(file=${firstName}, 自发起 ${
      (Date.now() - requestedAt) / 1000}s${firstSession ? "" : "(仅 spool)"})`);
    return this.openPart(firstSession, firstName, undefined, requestedAt);
  }
  private async record(s: StreamAcquirer, firstSink: PartSink): Promise<StreamRunResult> {
    let stream: StreamRunResult;
    try {
      stream = await runStream({
        args: buildPipeFfmpegArgs({ url: s.url!, headers: s.headers }),
        sizeCap: this.o.sizeCap,
        maxMs: this.o.maxMs,
        firstSink,
        openNext: () => this.openNext(),
        onPrefetch: () => this.onPrefetch(),
        ...(this.o.prefetchRatio !== undefined ? { prefetchRatio: this.o.prefetchRatio } : {}),
        stopAtCut: () => this.stopAtCut(),
        onPartSealed: part => {
          const c = this.delivery.finalization.seal(part);
          this.delivery.noteSealed(c, part);
          this.events.emit({ at: Date.now(), kind: "part_sealed", part: c.index, bytes: part.sink.spooledBytes });
          void this.delivery.finalization.enqueue(part);
        },
        onWarn: m => this.events.log(`[直播直传] ⚠️ ${m}`),
        signal: this.connSignal,
        stallTimeoutMs: this.o.stallTimeoutMs,
      });
    }
    finally {
      this.prefetch?.abort.abort();
      this.prefetch = undefined;
    }
    return stream;
  }
  private async finish(stream: StreamRunResult): Promise<{
    ended: boolean;
  } | RunLivePumpResult> {
    this.events.phase("finalizing");
    let finalDisposition: Disposition | undefined;
    let finalRun: Promise<Disposition> | undefined;
    if (stream.endedBy === "stalled") {
      const ctx = stream.finalPart ? this.delivery.finalization.context(stream.finalPart.sink) : undefined;
      const silentSec = Math.max(1, Math.ceil((stream.stalledMs ?? 0) / 1000));
      this.events.emit({
        at: Date.now(),
        kind: "stalled",
        ...(ctx ? { part: ctx.index, bytes: stream.finalPart!.sink.spooledBytes } : {}),
        message: `${silentSec}s no data`,
      });
      this.events.log("[状态] 录制停滞");
      this.events.log(`[直播直传] 段${(ctx?.seg ?? this.partSeq - 1) + 1} 源流已 ${silentSec}s 无写入,自动封口并尝试追到当前稿件`);
    }
    if (stream.finalPart) {
      const fp = stream.finalPart;
      const fc = this.delivery.finalization.seal(fp);
      this.delivery.noteSealed(fc, fp);
      this.events.emit({ at: Date.now(), kind: "part_sealed", part: fc.index, bytes: fp.sink.spooledBytes });
      finalRun = this.delivery.finalization.enqueue(fp, stream.exit);
    }
    else if (stream.discardedTail) {
      const droppedCtx = stream.discardedSink ? this.delivery.finalization.context(stream.discardedSink) : undefined;
      if (droppedCtx)
        this.delivery.session.dropPart(droppedCtx.index);
      this.partSeq--;
      this.nextIndex--;
      this.partsOpened--;
      this.fileNames.delete(this.partSeq);
      if (stream.discardedSink)
        this.delivery.finalization.discard(stream.discardedSink);
    }
    await this.delivery.finalization.settle();
    if (finalRun)
      finalDisposition = await Promise.race([finalRun, Promise.resolve<Disposition>({ kind: "ended" })]);
    const failure = this.delivery.finalization.failure;
    if (failure)
      return failure;
    if (stream.endedBy === "stalled" && (stream.discardedTail || finalDisposition?.kind === "stall-empty")) {
      this.delivery.recoveryDeadline ??= Date.now() + this.delivery.recoverWindowMs;
      return { ended: false };
    }
    return { ended: finalDisposition?.kind === "ended" };
  }
  async connect(stream: StreamAcquirer): Promise<{
    ended: boolean;
  } | RunLivePumpResult> {
    this.connSignal = this.delivery.finalization.connect();
    const first = await this.first();
    if (!(first instanceof PartSink))
      return first;
    return this.finish(await this.record(stream, first));
  }
}
