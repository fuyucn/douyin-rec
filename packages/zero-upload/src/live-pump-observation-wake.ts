import { isLivePumpPartObserved, type LivePumpObservationState } from "./live-pump-state.js";
import type { LivePumpSession } from "./live-pump-session.js";

type WakeOptions = {
  now?: () => number;
  signal?: AbortSignal;
  onError?: (message: string) => void;
  onObserved?: (partIndex: number) => void;
};

export class LivePumpObservationWake {
  private readonly controller = new AbortController();
  private readonly onAbort = () => this.stop();
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private detach: (() => void) | undefined;
  private running = false;
  private stopped = false;
  constructor(private readonly session: LivePumpSession, private readonly options: WakeOptions = {}) {
    this.now = options.now ?? Date.now;
  }
  start(): void {
    if (this.stopped || this.detach) return;
    this.detach = this.session.attachObservationWake(() => this.wake());
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.options.signal?.aborted) this.stop();
    else this.wake();
  }
  wake(): void {
    if (!this.stopped && !this.running) this.arm(0);
  }
  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
  private arm(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, Math.min(2 ** 31 - 1, Math.max(0, delay)));
    this.timer.unref();
  }
  private report(message: string): void {
    try { this.options.onError?.(message); } catch {}
  }
  private scheduleNext(before: LivePumpObservationState): void {
    if (this.stopped) return;
    const after = this.session.prepareObservation();
    if (!after) return;
    if (after.exhausted) { this.report("observation budget exhausted; source retained for manual review"); return; }
    if (after.ownerKey === before.ownerKey && after.attempts <= before.attempts && after.nextAt <= this.now()) {
      this.report("observation made no durable read progress; source retained for manual review");
      return;
    }
    this.arm(Math.min(after.nextAt, after.activeDeadlineAt) - this.now());
  }
  async tick(): Promise<void> {
    if (this.stopped || !this.detach || this.running) return;
    this.clearTimer();
    try {
      const before = this.session.prepareObservation();
      if (!before) return;
      if (before.exhausted) { this.report("observation budget exhausted; source retained for manual review"); return; }
      const delay = Math.min(before.nextAt, before.activeDeadlineAt) - this.now();
      if (delay > 0) { this.arm(delay); return; }
      this.running = true;
      const recovered = await this.session.recover(this.controller.signal);
      if (this.stopped) return;
      if (recovered.ok && this.session.parts.some(part => part.index === before.partIndex && isLivePumpPartObserved(part)))
        this.options.onObserved?.(before.partIndex);
      this.scheduleNext(before);
    } catch (error) {
      if (!this.stopped) this.report("observation paused; source retained: " + String(error).slice(0, 200));
    } finally { this.running = false; }
  }
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    this.detach?.();
    this.detach = undefined;
    this.options.signal?.removeEventListener("abort", this.onAbort);
    this.controller.abort();
    try { this.session.pauseObservation(); }
    catch (error) { this.report("cannot persist observation pause; source retained: " + String(error).slice(0, 200)); }
  }
}
