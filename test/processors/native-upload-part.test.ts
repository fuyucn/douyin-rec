import { afterEach, describe, expect, it, vi } from "vitest";
import { basename } from "node:path";
import { existsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { _resetProcessors, openUploadLimitStore, PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY,
  registerProcessor, RETRY_BACKOFF_MS, UploadGate, type UploadGateStore, type UploadSlot } from "@drec/core";
import { ProcRunner } from "@drec/proc-queue";
import { createUposTarget, makeUploadPartProcessor } from "@drec/bilibili-upload";
import { nativeFixture, nativePolicy } from "../upload/native-part-fixture.js";

const fixtures: ReturnType<typeof nativeFixture>[] = [];
const runners: ProcRunner[] = [];
const limitStores: UploadGateStore[] = [];
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.stop();
  _resetProcessors();
  for (const store of limitStores.splice(0)) store.close();
  vi.restoreAllMocks(); vi.useRealTimers();
  for (const value of fixtures.splice(0)) value.cleanup();
});
const fixture = (policy: typeof nativePolicy | null = null) => {
  const value = nativeFixture(policy); fixtures.push(value); return value;
};
function dependencies(value: ReturnType<typeof nativeFixture>) {
  let held = false;
  const slot: UploadSlot = {
    get index() { return held ? 0 : null; },
    acquire: vi.fn(async () => { held = true; return true; }),
    release: vi.fn(() => { held = false; }), touch: vi.fn(), close: vi.fn(),
  };
  const gate = { async run<Result>(_key: string, fn: () => Promise<Result>): Promise<Result> {
    expect(held).toBe(true); return fn();
  } };
  vi.spyOn(gate, "run");
  const deps = { targetFor: () => value.target, slot, gate: () => gate,
    accountKey: () => "selected-existing-account-key", localCookies: () => value.cookies, now: value.now };
  return { deps, slot, gate };
}

describe("qualified upload-part execution wiring", () => {
  it("HOLDs a queued-and-reopened same-stat source rewrite in the real runner before any network work", async () => {
    _resetProcessors();
    const value = fixture(), job = value.enrolled(), original = value.receiptOf(job), before = statSync(job.inputs[0]!);
    writeFileSync(job.inputs[0]!, "0123456789");
    utimesSync(job.inputs[0]!, before.atimeMs / 1000, before.mtimeMs / 1000);
    const after = statSync(job.inputs[0]!);
    expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
    const { deps, slot } = dependencies(value);
    registerProcessor(makeUploadPartProcessor(deps));
    const reopened = value.open();
    const runner = new ProcRunner({ store: reopened, owner: value.owner, now: value.now,
      timers: false, diskMinGB: () => 0, alert: vi.fn() });
    runners.push(runner); runner.start(); runner.tick();
    await vi.waitFor(() => { runner.tick(); expect(reopened.get(job.jobId)?.state).toBe("uncertain"); });
    expect(value.net.calls).toEqual([]);
    expect(value.receiptOf(job, reopened)).toEqual(original);
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });
  it("defers explicit preupload case through the real runner/store and existing account cooldown (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([601, 406]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async code => {
    _resetProcessors();
    const value = fixture(), job = value.enrolled(), { deps, slot } = dependencies(value);
    const original = value.receiptOf(job), startedAt = value.now();
    const store = openUploadLimitStore(value.dbPath, { now: value.now }); limitStores.push(store);
    const gate = new UploadGate({ store, now: value.now, rateLimit: 0, cooldownMs: RETRY_BACKOFF_MS });
    value.net.preuploadOverride = () => new Response(JSON.stringify({ code }), { status: 200 });
    registerProcessor(makeUploadPartProcessor({ ...deps, gate: () => gate }));
    const runner = new ProcRunner({ store: value.store, owner: value.owner, now: value.now,
      timers: false, diskMinGB: () => 0, alert: vi.fn() });
    runners.push(runner); runner.start(); runner.tick();
    await vi.waitFor(() => {
      runner.tick();
      expect(value.store.get(job.jobId)).toMatchObject({ state: "pending", notBefore: startedAt + RETRY_BACKOFF_MS, attempts: 1 });
    });
    expect(value.receiptOf(job)).toEqual(original);
    expect(value.receiptOf(job, value.open())).toEqual(original);
    expect(gate.peek("selected-existing-account-key").blockedUntil).toBe(startedAt + RETRY_BACKOFF_MS);
    expect(value.net.calls.filter(call => call.method === "PUT" || call.url.includes("/x/vu/web/"))).toEqual([]);
    expect(slot.release).toHaveBeenCalledTimes(1);
    value.net.preuploadOverride = undefined;
    value.clock.now += RETRY_BACKOFF_MS;
    runner.heartbeat(); runner.tick();
    await vi.waitFor(() => { runner.tick(); expect(value.store.get(job.jobId)?.state).toBe("reconciling"); });
    expect(value.store.get(job.jobId)?.attempts).toBe(2);
    expect(value.receiptOf(job)).toMatchObject({ subject: original.subject, submission: { state: "accepted" }, policy: null });
    expect(value.net.calls.filter(call => call.url.includes("/x/vu/web/"))).toHaveLength(1);
    expect(slot.release).toHaveBeenCalledTimes(2);
    expect(existsSync(job.inputs[0]!)).toBe(true);
    expect(value.store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("never requeues or re-POSTs a metadata rate limit after durable intent in the real runner", async () => {
    _resetProcessors();
    const value = fixture(), job = value.enrolled(), next = value.enrolled(2), { deps, slot } = dependencies(value);
    const store = openUploadLimitStore(value.dbPath, { now: value.now }); limitStores.push(store);
    const gate = new UploadGate({ store, now: value.now, rateLimit: 0, cooldownMs: RETRY_BACKOFF_MS });
    value.net.metadataOverride = () => new Response(JSON.stringify({ code: 601 }), { status: 200 });
    registerProcessor(makeUploadPartProcessor({ ...deps, gate: () => gate }));
    const runner = new ProcRunner({ store: value.store, owner: value.owner, now: value.now,
      timers: false, diskMinGB: () => 0, alert: vi.fn() });
    runners.push(runner); runner.start(); runner.tick();
    await vi.waitFor(() => { runner.tick(); expect(value.store.get(job.jobId)?.state).toBe("reconciling"); });
    value.clock.now += RETRY_BACKOFF_MS;
    runner.heartbeat(); runner.tick();
    expect(value.store.get(job.jobId)).toMatchObject({ state: "reconciling", attempts: 1, notBefore: null });
    expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "unknown" } });
    expect(value.store.get(next.jobId)?.state).toBe("pending");
    expect(value.net.calls.filter(call => call.url.includes("/x/vu/web/"))).toHaveLength(1);
    expect(slot.release).toHaveBeenCalledTimes(1);
  });

  it("preserves the case deadline and queue cancellation=case, releasing the shared slot (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([["control", false], ["PUT", false], ["metadata", false], ["control", true], ["PUT", true]] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (stage, cancelQueue) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const { deps, slot } = dependencies(value), deadline = new AbortController(), queue = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let received: AbortSignal | null | undefined;
    const fetchImpl: typeof fetch = async (request, init) => {
      const url = String(request), method = init?.method ?? "GET";
      if ((stage === "control" && url.includes("/preupload")) || (stage === "PUT" && method === "PUT")
        || (stage === "metadata" && url.includes("/x/vu/web/"))) {
        received = init?.signal; entered();
        return new Promise<Response>((_resolve, reject) => {
          if (!received) return reject(new Error("Missing native request signal"));
          if (received.aborted) return reject(received.reason);
          received.addEventListener("abort", () => reject(received!.reason), { once: true });
        });
      }
      return value.fetchImpl(request, init);
    };
    const target = createUposTarget({ fetchImpl, now: value.now });
    const context = { ...value.context(job), signal: queue.signal };
    const pending = makeUploadPartProcessor({ ...deps, targetFor: () => target }).run(job, context)
      .then(result => ({ result, error: undefined }), error => ({ result: undefined, error }));
    try {
      await waiting;
      expect(received).not.toBe(queue.signal);
      if (cancelQueue) queue.abort(new DOMException("Queue cancelled", "AbortError"));
      else deadline.abort(new DOMException("Selected network deadline", "TimeoutError"));
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(received!.aborted).toBe(true); expect(queue.signal.aborted).toBe(cancelQueue);
      if (stage === "metadata") {
        expect(outcome.result?.partDelivery?.kind).toBe("awaiting-observation");
        expect(value.receiptOf(job)).toMatchObject({ stage: "submitted", submission: { state: "unknown" } });
      } else {
        expect(outcome.error).toBeDefined(); expect(value.receiptOf(job).stage).toBe("queued");
      }
      expect(slot.release).toHaveBeenCalledTimes(1);
      expect(existsSync(job.inputs[0]!)).toBe(true);
    } finally { queue.abort(); deadline.abort(); await pending; }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("advertises the native receipt capability only from the target-wired processor", () => {
    const value = fixture(), { deps } = dependencies(value);
    expect(makeUploadPartProcessor(deps).capabilities).toContain(QUALIFIED_PART_RECEIPT_CAPABILITY);
    expect(makeUploadPartProcessor().capabilities).not.toContain(QUALIFIED_PART_RECEIPT_CAPABILITY);
  });

  it("uses the existing shared slot and account gate and returns durable accepted proof without done/cleanup", async () => {
    const value = fixture(), first = value.enrolled(), next = value.enrolled(2);
    const { deps, slot, gate } = dependencies(value);
    const processor = makeUploadPartProcessor(deps);
    value.claim(first);
    expect(processor.validate(first)).toBe(null);
    const firstResult = await processor.run(first, value.context(first));
    expect(firstResult).toMatchObject({ outputs: [], partDelivery: { kind: "awaiting-observation", receipt: {
      submission: { state: "accepted" }, policy: null, observation: { state: "held" },
    } } });
    expect(firstResult.confirmed).toBeUndefined();
    expect(slot.acquire).toHaveBeenCalledWith("queue", 6 * 3600_000);
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(slot.touch).toHaveBeenCalled();
    expect(gate.run).toHaveBeenCalledWith("selected-existing-account-key", expect.any(Function));
    value.settle(first);
    value.claim(next);
    await processor.run(next, value.context(next));
    value.settle(next);
    expect(slot.release).toHaveBeenCalledTimes(2);
    expect(value.store.get(first.jobId)?.state).toBe("reconciling");
    expect(value.store.get(next.jobId)?.state).toBe("reconciling");
    expect(value.store.list({ kind: "cleanup-part" })).toEqual([]);
    expect(existsSync(first.inputs[0]!)).toBe(true);
    expect(existsSync(next.inputs[0]!)).toBe(true);
  });

  it("runs the selected GET-only observer outside the shared upload slot and account submit gate", async () => {
    const value = fixture(nativePolicy), job = value.enrolled(); value.claim(job);
    const { deps, slot, gate } = dependencies(value), processor = makeUploadPartProcessor(deps);
    await processor.run(job, value.context(job)); value.settle(job);
    value.net.visible = [{ filename: "native-1", title: basename(job.inputs[0]!) }];
    const before = value.net.calls.length;
    const result = await processor.observePart!(job, value.context(job));
    expect(result.partDelivery?.kind).toBe("observed");
    expect(value.net.calls.slice(before).map(call => call.method)).toEqual(["GET"]);
    expect(slot.acquire).toHaveBeenCalledTimes(1);
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(gate.run).toHaveBeenCalledTimes(1);
    expect(value.net.transfers).toBe(1);
  });

  it("keeps a pending GET observer out of the upload slot so a later accepted-prefix part can submit", async () => {
    const value = fixture(nativePolicy), first = value.enrolled(), next = value.enrolled(2);
    const { deps, slot } = dependencies(value), processor = makeUploadPartProcessor(deps);
    value.claim(first); await processor.run(first, value.context(first)); value.settle(first);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const actual = value.target.deliverPart!;
    const pendingTarget = { ...value.target, deliverPart: async (input: Parameters<typeof actual>[0]) => {
      if (input.mode === "observe") { entered(); await blocked; }
      return actual(input);
    } };
    const observer = makeUploadPartProcessor({ ...deps, targetFor: () => pendingTarget });
    const pending = observer.observePart!(first, value.context(first));
    await waiting;
    expect(slot.index).toBeNull();
    value.claim(next);
    await processor.run(next, value.context(next)); value.settle(next);
    expect(value.receiptOf(next)).toMatchObject({ submission: { state: "accepted" } });
    release(); await pending;
    expect(slot.acquire).toHaveBeenCalledTimes(2);
    expect(slot.release).toHaveBeenCalledTimes(2);
  });

  it("does not acquire the slot or gate for null-policy restart, and never repeats an accepted submission", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const { deps, slot, gate } = dependencies(value), processor = makeUploadPartProcessor(deps);
    await processor.run(job, value.context(job)); value.settle(job);
    const before = value.net.calls.length;
    const resumed = await processor.run(job, value.context(job, value.portFor(job, value.open())));
    expect(resumed.partDelivery?.kind).toBe("awaiting-observation");
    expect(value.net.calls).toHaveLength(before);
    expect(slot.acquire).toHaveBeenCalledTimes(1);
    expect(gate.run).toHaveBeenCalledTimes(1);
  });

  it("releases the existing slot when a mandatory checkpoint fails, with zero metadata POST", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const { deps, slot } = dependencies(value), processor = makeUploadPartProcessor(deps);
    const port = value.portFor(job, value.store, change => { if (change.kind === "intent") throw new Error("Injected intent persistence failure"); });
    await expect(processor.run(job, value.context(job, port))).rejects.toThrow("Injected intent persistence failure");
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(value.net.calls.some(call => call.url.includes("/x/vu/web/"))).toBe(false);
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("returns the existing slot-busy retry without transfer or an invented observer policy", async () => {
    const value = fixture(), job = value.enrolled(); value.claim(job);
    const { deps, slot, gate } = dependencies(value);
    vi.mocked(slot.acquire).mockResolvedValue(false);
    const result = await makeUploadPartProcessor(deps).run(job, value.context(job));
    expect(result).toMatchObject({ outputs: [], retry: { reason: "slot-busy" } });
    expect(value.receiptOf(job)).toMatchObject({ stage: "queued", policy: null });
    expect(value.net.calls).toEqual([]);
    expect(slot.release).not.toHaveBeenCalled();
    expect(gate.run).not.toHaveBeenCalled();
  });

  it("holds case jobs without creating a bypass around qualified receipt admission (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["legacy", "missing-policy", "missing-origin", "different-account", "wrong-target"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async fault => {
      const value = fixture(), job = value.enrolled(); value.claim(job);
      const { deps } = dependencies(value), processor = makeUploadPartProcessor(deps);
      if (fault === "legacy") delete job.params.partReceiptVersion;
      if (fault === "missing-policy") delete job.params.observationPolicy;
      if (fault === "missing-origin") delete job.params.partOrigin;
      if (fault === "different-account") value.setAccount("99");
      if (fault === "wrong-target") job.params.targetId = "biliup";
      if (fault === "different-account") {
        expect((await processor.run(job, value.context(job))).partDelivery?.kind).toBe("hold");
      } else {
        expect(processor.validate(job)).not.toBeNull();
        await expect(processor.run(job, value.context(job))).rejects.toThrow();
      }
      expect(value.net.calls).toEqual([]);
      expect(existsSync(job.inputs[0]!)).toBe(true);
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds a sealed receipt attached to a different original job and never calls the target", async () => {
    const value = fixture(), first = value.enrolled(), second = value.enrolled(1, "different-order"); value.claim(first);
    const { deps } = dependencies(value), targetFor = vi.fn(deps.targetFor);
    await expect(makeUploadPartProcessor({ ...deps, targetFor }).run(second, value.context(first))).rejects.toThrow(/original job/);
    expect(targetFor).not.toHaveBeenCalled();
    expect(value.net.calls).toEqual([]);
  });
});
