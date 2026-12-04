import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  _resetProcessors, PART_KINDS, registerProcessor,
  type PartReceiptPort, type ProcessContext, type ProcessJob, type Processor, type SubmittedPartReceipt,
} from "@drec/core";
import { ProcRunner, type ProcQueueStore } from "@drec/proc-queue";
import { fakeProcessor, gate, makeEnv, type Env } from "./helpers.js";
import { archive, checkpoint, enroll, receiptOf, submit } from "./part-receipt-fixture.js";

let env: Env;
const runners: ProcRunner[] = [];
beforeEach(() => { env = makeEnv(); _resetProcessors(); });
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.stop();
  _resetProcessors();
  env.cleanup();
});

function runner(store: ProcQueueStore, owner = "A"): ProcRunner {
  const result = new ProcRunner({ store, owner, now: env.now, timers: false, diskMinGB: () => 0,
    alert: vi.fn(), shutdownWaitMs: 1, abortWaitMs: 1 });
  runners.push(result);
  result.start();
  result.tick();
  return result;
}

function processor(options: Partial<Processor> = {}): Processor {
  return fakeProcessor({ kind: PART_KINDS.upload, resource: "upload", lane: "biliup", interruptible: false, retryable: false,
    run: async (_job: ProcessJob, context: ProcessContext) => {
      const port = context.partDelivery!;
      let receipt = port.current();
      if (receipt.stage === "queued") receipt = port.commit(receipt.revision, { kind: "prepared",
        nativePartKey: "native-" + receipt.subject.index, transferredBytes: receipt.subject.source.fp.size,
        transferSha256: "b".repeat(64),
        member: { title: "Part " + receipt.subject.index, description: "frozen" } });
      const fence = context.partWriteFence!;
      receipt = port.commit(receipt.revision, { kind: "intent", intent: {
        archive: fence.ref, startedAt: env.now(), requiredPredecessors: fence.requiredPredecessors, prefixHash: fence.prefixHash,
      } });
      receipt = port.commit(receipt.revision, { kind: "accepted", ref: archive, at: env.now() });
      return { outputs: [], partDelivery: { kind: "awaiting-observation", receipt: receipt as SubmittedPartReceipt } };
    }, ...options });
}

describe("qualified part runner ownership", () => {
  it("releases the serial execution slot while independent GET-only observation is pending", async () => {
    const store = env.open();
    const policy = { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] };
    const first = enroll(env, store, 1, { policy }), next = enroll(env, store, 2, { policy });
    const observation = gate<void>();
    const observe = vi.fn(async (_job: ProcessJob, context: ProcessContext) => {
      const receipt = context.partDelivery!.current();
      context.partDelivery!.commit(receipt.revision, { kind: "reserve-observation-request", now: env.now() });
      await observation.promise;
      return { outputs: [] };
    });
    const target = processor({ observePart: observe });
    const run = vi.fn(target.run);
    registerProcessor({ ...target, run });
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(run).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(store.get(first.jobId)?.state).toBe("reconciling");
      expect(store.get(next.jobId)?.state).toBe("reconciling");
    });
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
    expect(existsSync(first.inputs[0]!)).toBe(true);
    await active.stop();
    observation.resolve();
  });

  it("does not call an observer or mark accepted work done without a selected policy", async () => {
    const store = env.open(), first = enroll(env, store, 1, { policy: null }), next = enroll(env, store, 2, { policy: null });
    const observe = vi.fn(async () => ({ outputs: [] }));
    registerProcessor(processor({ observePart: observe }));
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(store.get(next.jobId)?.state).toBe("reconciling");
    });
    for (let count = 0; count < 3; count += 1) active.tick();
    expect(observe).not.toHaveBeenCalled();
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    expect(receiptOf(store, first.jobId)).toMatchObject({ policy: null, observation: { state: "held" } });
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
  });

  it("defers a transient failure while a qualified part is still unsubmitted", async () => {
    const store = env.open(), job = enroll(env, store, 1, { policy: { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] } });
    registerProcessor(processor({ run: async (_job: ProcessJob, context: ProcessContext) => {
      let receipt = context.partDelivery!.current();
      if (receipt.stage === "queued") receipt = context.partDelivery!.commit(receipt.revision, { kind: "prepared",
        nativePartKey: "native-retry", transferredBytes: receipt.subject.source.fp.size,
        transferSha256: "b".repeat(64), member: { title: "Part 1", description: "" } });
      throw new Error("temporary network");
    } }));
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(store.get(job.jobId)?.state).toBe("pending");
    });
    const row = store.get(job.jobId)!;
    expect(row.notBefore).toBeGreaterThan(env.now());
    expect(receiptOf(store, job.jobId).stage).toBe("prepared");
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
  });

  it("recovers an ambiguous submitted row with GET only and fences a late callback after stop", async () => {
    const store = env.open(), first = enroll(env, store, 1, { policy: { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] } });
    store.acquireLease(PART_KINDS.upload, "old", { pid: process.pid });
    store.claim({ kinds: [PART_KINDS.upload], owner: "old" });
    submit(store, first.jobId, "old", env.now(), false);
    store.releaseLease(PART_KINDS.upload, "old");
    const blocked = gate<void>();
    let captured: PartReceiptPort | undefined;
    let reserved: SubmittedPartReceipt | undefined;
    const run = vi.fn(async () => ({ outputs: [] })), recover = vi.fn(async () => "rerun" as const);
    const observe = vi.fn(async (_job: ProcessJob, context: ProcessContext) => {
      captured = context.partDelivery!;
      const current = captured.current();
      reserved = captured.commit(current.revision, { kind: "reserve-observation-request", now: env.now() }) as SubmittedPartReceipt;
      await blocked.promise;
      return { outputs: [] };
    });
    registerProcessor(processor({ run, recover, observePart: observe }));
    const active = runner(store, "new");
    await vi.waitFor(() => {
      active.tick();
      expect(observe).toHaveBeenCalledTimes(1);
    });
    expect(run).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    await active.stop();
    const persisted = receiptOf(store, first.jobId);
    expect(() => captured!.commit(reserved!.revision, { kind: "observed", ref: archive,
      account: reserved!.subject.account, nativePartKey: reserved!.nativePartKey, at: env.now(), activeMs: 1 })).toThrow();
    expect(receiptOf(store, first.jobId)).toEqual(persisted);
    expect(existsSync(first.inputs[0]!)).toBe(true);
    blocked.resolve();
  });

  it("completes only after a separately reserved exact native observation", async () => {
    const store = env.open(), first = enroll(env, store);
    const observe = vi.fn(async (_job: ProcessJob, context: ProcessContext) => {
      const port = context.partDelivery!;
      const receipt = port.current();
      const reserved = port.commit(receipt.revision, { kind: "reserve-observation-request", now: env.now() }) as SubmittedPartReceipt;
      const observed = port.commit(reserved.revision, { kind: "observed", ref: archive,
        account: reserved.subject.account, nativePartKey: reserved.nativePartKey, at: env.now(), activeMs: 1 });
      return { outputs: [], partDelivery: { kind: "observed" as const,
        receipt: observed as import("@drec/core").ObservedPartReceipt } };
    });
    registerProcessor(processor({ observePart: observe }));
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(store.get(first.jobId)?.state).toBe("done");
    });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(existsSync(first.inputs[0]!)).toBe(true);
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
  });

  it.each(["tick", "reopen"] as const)("%s retries only local settlement after a real SQLite failure following durable observation", async recovery => {
    const store = env.open(), first = enroll(env, store, 1, { policy: { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] } });
    const database = new DatabaseSync(env.dbPath);
    try {
      database.exec("CREATE TRIGGER fail_observed_settlement BEFORE UPDATE OF state ON proc_jobs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT, 'Injected local settlement failure'); END");
      const observe = vi.fn(async (_job: ProcessJob, context: ProcessContext) => {
        const port = context.partDelivery!;
        const current = port.current();
        const reserved = port.commit(current.revision, { kind: "reserve-observation-request", now: env.now() }) as SubmittedPartReceipt;
        port.commit(reserved.revision, { kind: "observed", ref: archive,
          account: reserved.subject.account, nativePartKey: reserved.nativePartKey, at: env.now(), activeMs: 1 });
        return { outputs: [] };
      });
      const base = processor({ observePart: observe });
      const run = vi.fn(base.run), recover = vi.fn(async () => "rerun" as const);
      registerProcessor({ ...base, run, recover });
      const settlement = vi.spyOn(store, "completeObservedAndChain");
      let active = runner(store);
      await vi.waitFor(() => {
        active.tick();
        expect(observe).toHaveBeenCalledTimes(1);
        expect(receiptOf(store, first.jobId)).toMatchObject({ observation: { state: "observed" } });
        expect(settlement).toHaveBeenCalled();
        expect(store.get(first.jobId)?.state).toBe("reconciling");
      });
      const persisted = receiptOf(store, first.jobId);
      const attempts = store.get(first.jobId)!.attempts;
      let finalStore = store;
      if (recovery === "reopen") {
        await active.stop();
        finalStore = env.open();
        _resetProcessors();
        registerProcessor({ ...base, run, recover, observePart: undefined });
      }
      const finalSettlement = recovery === "reopen" ? vi.spyOn(finalStore, "completeObservedAndChain") : settlement;
      const priorLocalCalls = finalSettlement.mock.calls.length;
      database.exec("DROP TRIGGER fail_observed_settlement");
      if (recovery === "reopen") active = runner(finalStore, "B");
      await vi.waitFor(() => {
        active.tick();
        expect(finalStore.get(first.jobId)?.state).toBe("done");
      });
      const finishedAt = finalStore.get(first.jobId)!.finishedAt;
      expect(finalSettlement).toHaveBeenCalledTimes(priorLocalCalls + 1);
      env.clock.t += 1;
      for (let iteration = 0; iteration < 3; iteration += 1) active.tick();
      expect(finalSettlement).toHaveBeenCalledTimes(priorLocalCalls + 1);
      expect(finalStore.get(first.jobId)).toMatchObject({ state: "done", attempts, finishedAt });
      expect(receiptOf(finalStore, first.jobId)).toEqual(persisted);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(recover).not.toHaveBeenCalled();
      expect(finalStore.list({ kind: PART_KINDS.cleanup })).toEqual([]);
      expect(existsSync(first.inputs[0]!)).toBe(true);
    } finally { database.close(); }
  });

  it("invalidates a submit callback as soon as its execution returns, even with the same live lease", async () => {
    const store = env.open(), first = enroll(env, store, 1, { policy: null });
    let captured: PartReceiptPort | undefined;
    const base = processor();
    registerProcessor({ ...base, run: async (job, context) => {
      captured = context.partDelivery!;
      return base.run(job, context);
    } });
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(store.get(first.jobId)?.state).toBe("reconciling");
    });
    expect(store.leaseValid(PART_KINDS.upload, "A")).toBe(true);
    expect(() => captured!.current()).toThrow(/lifecycle/);
  });
});

describe("observation stability bounds", () => {
  it("backs off a pre-reservation observation failure and does not starve the next part", async () => {
    const store = env.open();
    const policy = { maxAttempts: 5, maxActiveMs: 60_000, delaysMs: [0] };
    const first = enroll(env, store, 1, { policy }), second = enroll(env, store, 2, { policy });
    const observe = vi.fn(async () => { throw new Error("source digest failed before reservation"); });
    registerProcessor(processor({ observePart: observe }));
    const active = runner(store);
    await vi.waitFor(() => {
      active.tick();
      expect(observe).toHaveBeenCalledTimes(1);
    });
    active.tick();
    await vi.waitFor(() => { expect(observe).toHaveBeenCalledTimes(2); });
    active.tick();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(observe).toHaveBeenCalledTimes(2);
    env.clock.t += 31_000;
    active.heartbeat();
    active.tick();
    await new Promise(resolve => setTimeout(resolve, 100));
    await vi.waitFor(() => { expect(observe).toHaveBeenCalledTimes(3); });
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    expect(store.get(second.jobId)?.state).toBe("reconciling");
    expect(receiptOf(store, first.jobId)).toMatchObject({ observation: { state: "pending", accounting: { activeDeadlineAt: null } } });
  });

  it("retries an interrupted-observation repair after a transient write failure without another lease", async () => {
    const store = env.open(), first = enroll(env, store, 1);
    store.acquireLease(PART_KINDS.upload, "old", { pid: process.pid });
    store.claim({ kinds: [PART_KINDS.upload], owner: "old" });
    submit(store, first.jobId, "old", env.now());
    expect(store.settleOrphan(first.jobId, "old", "rerun", { allowSelf: true })).toBe(true);
    expect(store.get(first.jobId)?.state).toBe("reconciling");
    const row = store.get(first.jobId)!;
    const reserved = checkpoint(store, first.jobId, "old", { kind: "reserve-observation-request", now: env.now() });
    expect(reserved.stage).toBe("submitted");
    expect(receiptOf(store, first.jobId)).toMatchObject({ observation: { accounting: { activeDeadlineAt: expect.any(Number) } } });
    expect(row.attempts).toBeGreaterThan(0);
    store.releaseLease(PART_KINDS.upload, "old");

    const real = store.resumePartObservations.bind(store);
    let repairs = 0;
    vi.spyOn(store, "resumePartObservations").mockImplementation((owner: string) => {
      repairs += 1;
      if (repairs === 1) throw new Error("temporary disk-full during recovery");
      real(owner);
    });
    registerProcessor(processor({ observePart: vi.fn(async () => ({ outputs: [] })) }));
    const active = runner(store, "new");
    expect(repairs).toBe(1);
    expect(receiptOf(store, first.jobId)).toMatchObject({ observation: { accounting: { activeDeadlineAt: expect.any(Number) } } });
    active.tick();
    expect(repairs).toBe(1);
    env.clock.t += 31_000;
    active.heartbeat();
    active.tick();
    expect(repairs).toBe(2);
    expect(receiptOf(store, first.jobId)).toMatchObject({ observation: { accounting: { activeDeadlineAt: null } } });
  });
});
