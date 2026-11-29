import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _resetProcessors, PART_KINDS, registerProcessor, type ProcessContext, type ProcessJob } from "@drec/core";
import { LEASE_MS, ProcRunner, type ProcJobRecord, type ProcRunnerOpts } from "@drec/proc-queue";
import { fakeProcessor, makeEnv, type Env } from "./helpers.js";

let env: Env;
const runners: ProcRunner[] = [];
beforeEach(() => { env = makeEnv(); _resetProcessors(); });
afterEach(async () => {
  vi.useRealTimers();
  for (const runner of runners.splice(0)) await runner.stop();
  vi.restoreAllMocks();
  _resetProcessors();
  env.cleanup();
});

function sourceInventory(paths: string[]): unknown {
  return paths.map(path => {
    const stat = lstatSync(path);
    return { path, bytes: readFileSync(path), dev: stat.dev, ino: stat.ino, nlink: stat.nlink,
      size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  });
}

function facts(row: ProcJobRecord | null): unknown {
  expect(row).not.toBeNull();
  return row && { jobId: row.jobId, kind: row.kind, logicalKey: row.logicalKey, generation: row.generation,
    params: row.params, inputs: row.inputs, owner: row.owner, orderKey: row.orderKey, seq: row.seq,
    targetState: row.targetState, bv: row.bv, seasonState: row.seasonState, childPid: row.childPid,
    childPidStartedAt: row.childPidStartedAt, resultOutputs: row.resultOutputs };
}

function fixture(workflow?: string) {
  const store = env.open();
  const allowed = { allowedRoots: [env.root] };
  const paths: string[] = [];
  const jobs = [1, 2].map(index => {
    const name = "source-" + index + ".mp4";
    const file = env.file(name, "media-" + index);
    const alias = file + ".upload";
    linkSync(file, alias);
    const stat = lstatSync(file);
    const job = env.job(name, { kind: PART_KINDS.upload, logicalKey: "held-order:part:" + index,
      generation: 3, orderKey: "held-order", seq: index, params: {
        ...(workflow === undefined ? {} : { partWorkflow: workflow }),
        ctx: { v: 1, orderKey: "held-order", index, file, fp: { size: stat.size, mtimeMs: stat.mtimeMs } },
      } });
    expect(store.enqueue(job, allowed)).toEqual({ jobId: job.jobId, state: "pending" });
    paths.push(file, alias);
    return job;
  });
  const first = jobs[0]!, later = jobs[1]!;
  const sidecar = env.file("retained.rolling.json", JSON.stringify({ bv: "KNOWN-ARCHIVE", confirmed: [0], uploading: 1 }));
  paths.push(sidecar);
  expect(store.setTargetState(first.jobId, { targetId: "bilibili-upos", archiveId: "KNOWN-ARCHIVE",
    parts: 4, season: "pending" })).toBe(true);
  const originalFacts = facts(store.get(first.jobId)), laterFacts = facts(store.get(later.jobId));
  const originalSources = sourceInventory(paths);
  const marker = join(env.root, "extension-called");
  const callbacks = {
    estimateDiskBytes: vi.fn(() => 0),
    validate: vi.fn((_job: ProcessJob): string | null => null),
    run: vi.fn(async (_job: ProcessJob, _ctx: ProcessContext) => ({ outputs: [], bv: "UNREACHED-ACK" })),
    recover: vi.fn(async (): Promise<"done" | "rerun"> => "done"),
    verifyStopped: vi.fn(async (): Promise<"safe" | "uncertain"> => "safe"),
  };
  const alerts: string[] = [], logs: string[] = [];
  const scheduleRetry = vi.fn((_run: () => void, _delay: number) => () => {});
  function runner(owner: string, overrides: Partial<ProcRunnerOpts> = {}): ProcRunner {
    const current = new ProcRunner({ store, owner, timers: false, now: env.now, diskMinGB: () => 10,
      freeBytes: () => 0, alert: (_task, message) => alerts.push(message), log: message => logs.push(message),
      scheduleRetry, chainAllowedRoots: [env.root], shutdownWaitMs: 0, abortWaitMs: 0, ...overrides });
    runners.push(current);
    current.start();
    return current;
  }
  function register(interruptible = false): void {
    registerProcessor(fakeProcessor({ kind: PART_KINDS.upload, resource: "upload", lane: "biliup",
      retryable: true, interruptible, ...callbacks }));
  }
  function retained(currentStore = store, expectedFacts = originalFacts): void {
    expect(facts(currentStore.get(first.jobId))).toEqual(expectedFacts);
    expect(facts(currentStore.get(later.jobId))).toEqual(laterFacts);
    expect(sourceInventory(paths)).toEqual(originalSources);
    expect(currentStore.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    for (const callback of Object.values(callbacks)) expect(callback).not.toHaveBeenCalled();
    expect(scheduleRetry).not.toHaveBeenCalled();
  }
  return { store, first, later, callbacks, marker, alerts, logs, scheduleRetry, register, runner, retained };
}

const workflows = ["whole-order", "rolling", undefined] as const;
describe("plan 059 upload-part extensions are unreachable before qualification", () => {
  it.each(workflows.flatMap(workflow => ["throw", "side-effect"].map(estimate => ({ workflow, estimate }))))(
    "workflow=$workflow bypasses a low-disk $estimate estimate before holding", async ({ workflow, estimate }) => {
      const test = fixture(workflow);
      test.callbacks.estimateDiskBytes.mockImplementation(() => {
        writeFileSync(test.marker, "must never execute");
        if (estimate === "throw") throw new Error("extension estimate failed");
        return Number.MAX_SAFE_INTEGER;
      });
      test.register();
      const inheritance = vi.spyOn(test.store, "rowsForOrderSeq");
      const chaining = vi.spyOn(test.store, "completeAndChain");
      const runner = test.runner("current");
      runner.tick();
      await vi.waitFor(() => expect(test.store.get(test.first.jobId)?.state).toBe("uncertain"));
      expect(test.store.get(test.first.jobId)).toMatchObject({ attempts: 1,
        error: expect.stringMatching(/qualified per-part observation/) });
      expect(test.store.get(test.later.jobId)).toMatchObject({ state: "cancelled", attempts: 0,
        error: expect.stringContaining("order-blocked") });
      expect(inheritance).not.toHaveBeenCalled();
      expect(chaining).not.toHaveBeenCalled();
      expect(test.alerts.some(message => message.includes("manual review"))).toBe(true);
      env.clock.t += LEASE_MS + 1;
      runner.heartbeat();
      runner.tick();
      test.retained();
      expect(test.store.get(test.first.jobId)?.attempts).toBe(1);
    });

  it.each(workflows.flatMap(workflow => ["done", "rerun"].map(recovery => ({ workflow, recovery }))))(
    "SQLite restart workflow=$workflow ignores extension recovery=$recovery", async ({ workflow, recovery }) => {
      const test = fixture(workflow);
      expect(test.store.acquireLease(PART_KINDS.upload, "old", { pid: process.pid }).acquired).toBe(true);
      expect(test.store.claim({ kinds: [PART_KINDS.upload], owner: "old" })?.jobId).toBe(test.first.jobId);
      const before = test.store.get(test.first.jobId);
      test.store.close();
      env.clock.t += LEASE_MS + 1;
      const reopened = env.open();
      expect(reopened.get(test.first.jobId)).toEqual(before);
      test.callbacks.recover.mockResolvedValue(recovery as "done" | "rerun");
      test.register();
      const runner = test.runner("new", { store: reopened });
      runner.tick();
      await vi.waitFor(() => expect(reopened.get(test.first.jobId)?.state).toBe("uncertain"));
      expect(reopened.get(test.first.jobId)?.attempts).toBe(1);
      expect(reopened.get(test.later.jobId)?.state).toBe("cancelled");
      const held = reopened.get(test.first.jobId);
      await runner.stop();
      reopened.close();
      const again = env.open();
      test.runner("third", { store: again }).tick();
      await Promise.resolve();
      expect(again.get(test.first.jobId)).toEqual(held);
      test.retained(again);
    });

  it.each(workflows)("fenced workflow=%s is taken over without consulting any extension", async workflow => {
    const test = fixture(workflow);
    test.register();
    const write = vi.spyOn(test.store, "finish").mockReturnValue(false);
    const original = test.runner("original");
    original.tick();
    await vi.waitFor(() => expect(test.alerts.length).toBeGreaterThan(0));
    expect(test.store.get(test.first.jobId)?.state).toBe("running");
    write.mockRestore();
    env.clock.t += LEASE_MS + 1;
    expect(test.store.acquireLease(PART_KINDS.upload, "rival", { pid: process.pid }).acquired).toBe(true);
    original.heartbeat();
    expect(test.store.releaseLease(PART_KINDS.upload, "rival")).toBe(true);
    test.runner("takeover").tick();
    await vi.waitFor(() => expect(test.store.get(test.first.jobId)?.state).toBe("uncertain"));
    expect(test.store.getLease(PART_KINDS.upload)?.owner).toBe("takeover");
    expect(test.store.get(test.first.jobId)?.attempts).toBe(1);
    expect(test.store.get(test.later.jobId)?.state).toBe("cancelled");
    original.tick();
    test.retained();
  });

  it.each(["throw", "false"])("initial hold persistence=%s leaves the row unresolved without retry or cascade", async failure => {
    const test = fixture("whole-order");
    test.register();
    const cascade = vi.spyOn(test.store, "cascadeOrderBlocked");
    const finish = vi.spyOn(test.store, "finish").mockImplementation(() => {
      if (failure === "throw") throw new Error("hold write failed");
      return false;
    });
    const runner = test.runner("current");
    runner.tick();
    await vi.waitFor(() => expect(test.alerts.length).toBeGreaterThan(0));
    runner.tick();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(test.first.jobId, "current", expect.objectContaining({ state: "uncertain" }));
    expect(test.store.get(test.first.jobId)).toMatchObject({ state: "running", attempts: 1, claimedBy: "current" });
    expect(test.store.get(test.later.jobId)).toMatchObject({ state: "pending", attempts: 0 });
    expect(cascade).not.toHaveBeenCalled();
    test.retained();
  });

  it("a real row-owner CAS rejection cannot cancel a successor", async () => {
    const test = fixture("rolling");
    test.register();
    const finish = test.store.finish.bind(test.store);
    vi.spyOn(test.store, "finish").mockImplementationOnce((jobId, owner, outcome) => {
      const database = new DatabaseSync(env.dbPath);
      try { database.prepare("UPDATE proc_jobs SET claimedBy=? WHERE jobId=?").run("new-owner", jobId); }
      finally { database.close(); }
      return finish(jobId, owner, outcome);
    });
    const cascade = vi.spyOn(test.store, "cascadeOrderBlocked");
    test.runner("stale-owner").tick();
    await vi.waitFor(() => expect(test.alerts.length).toBeGreaterThan(0));
    expect(test.store.get(test.first.jobId)).toMatchObject({ state: "running", claimedBy: "new-owner", attempts: 1 });
    expect(test.store.get(test.later.jobId)?.state).toBe("pending");
    expect(cascade).not.toHaveBeenCalled();
    test.retained();
  });

  it.each(["throw", "false", "attempts", "lease"])("orphan settlement=%s never bypasses CAS or calls recover", async failure => {
    const test = fixture("rolling");
    expect(test.store.acquireLease(PART_KINDS.upload, "old", { pid: process.pid }).acquired).toBe(true);
    expect(test.store.claim({ kinds: [PART_KINDS.upload], owner: "old" })?.jobId).toBe(test.first.jobId);
    expect(test.store.releaseLease(PART_KINDS.upload, "old")).toBe(true);
    const settle = test.store.settleOrphan.bind(test.store);
    const settlement = vi.spyOn(test.store, "settleOrphan").mockImplementation((jobId, owner, outcome, info) => {
      if (failure === "throw") throw new Error("orphan hold write failed");
      if (failure === "false") return false;
      if (failure === "attempts") {
        const database = new DatabaseSync(env.dbPath);
        try { database.prepare("UPDATE proc_jobs SET attempts=attempts+1 WHERE jobId=?").run(jobId); }
        finally { database.close(); }
      } else {
        env.clock.t += LEASE_MS + 1;
        expect(test.store.acquireLease(PART_KINDS.upload, "rival", { pid: process.pid }).acquired).toBe(true);
      }
      return settle(jobId, owner, outcome, info);
    });
    const cascade = vi.spyOn(test.store, "cascadeOrderBlocked");
    test.register();
    test.runner("current").tick();
    await vi.waitFor(() => expect(settlement).toHaveBeenCalledTimes(1));
    expect(settlement).toHaveBeenCalledWith(test.first.jobId, "current", "uncertain",
      expect.objectContaining({ attempts: 1, allowSelf: false }));
    expect(test.store.get(test.first.jobId)).toMatchObject({ state: "running", attempts: failure === "attempts" ? 2 : 1 });
    expect(test.store.get(test.later.jobId)?.state).toBe("pending");
    expect(cascade).not.toHaveBeenCalled();
    test.retained();
  });

  it("zero-wait shutdown cannot call verifyStopped when a historical child has just exited", async () => {
    const test = fixture("whole-order");
    expect(test.store.setChildPid(test.first.jobId, 101, "historical-child")).toBe(true);
    const before = facts(test.store.get(test.first.jobId));
    test.register();
    const probe = vi.fn<NonNullable<ProcRunnerOpts["probeChild"]>>()
      .mockReturnValueOnce({ pid: 101, startedAt: "historical-child", cmdline: "synthetic-child" }).mockReturnValue(null);
    vi.useFakeTimers();
    const runner = test.runner("current", { probeChild: probe, childPollMs: 1 });
    runner.tick();
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(1);
    const stopping = runner.stop();
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    await vi.advanceTimersByTimeAsync(1);
    expect(test.store.get(test.first.jobId)?.state).toBe("uncertain");
    expect(test.callbacks.verifyStopped).not.toHaveBeenCalled();
    expect(test.store.get(test.first.jobId)).toMatchObject({ bv: "KNOWN-ARCHIVE", generation: 3, childPid: 101 });
    test.retained(test.store, before);
    vi.useRealTimers();
  });

  it.each([true, false].flatMap(interruptible => ["throw", "false"].flatMap(initial =>
    ["throw", "false"].map(shutdown => ({ interruptible, initial, shutdown })))))(
    "shutdown interruptible=$interruptible initial=$initial shutdown=$shutdown preserves unresolved live-child ownership",
    async ({ interruptible, initial, shutdown }) => {
      const test = fixture("rolling");
      expect(test.store.setChildPid(test.first.jobId, 101, "historical-child")).toBe(true);
      const before = facts(test.store.get(test.first.jobId));
      test.register(interruptible);
      const release = vi.spyOn(test.store, "releaseForShutdown");
      const cascade = vi.spyOn(test.store, "cascadeOrderBlocked");
      let writes = 0;
      const finish = vi.spyOn(test.store, "finish").mockImplementation((_jobId, _owner, outcome) => {
        expect(outcome.state).toBe("uncertain");
        const failure = writes++ === 0 ? initial : shutdown;
        if (failure === "throw") throw new Error("hold persistence unavailable");
        return false;
      });
      vi.useFakeTimers();
      const runner = test.runner("current", { childPollMs: 1,
        probeChild: () => ({ pid: 101, startedAt: "historical-child", cmdline: "synthetic-child" }) });
      runner.tick();
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
      expect(test.store.get(test.first.jobId)?.state).toBe("running");
      const stopping = runner.stop();
      await vi.advanceTimersByTimeAsync(0);
      await stopping;
      await vi.advanceTimersByTimeAsync(1);
      expect(finish).toHaveBeenCalledTimes(2);
      expect(test.store.get(test.first.jobId)).toMatchObject({ state: "running", attempts: 1, claimedBy: "current" });
      expect(facts(test.store.get(test.first.jobId))).toEqual(before);
      expect(test.store.get(test.later.jobId)).toMatchObject({ state: "pending", attempts: 0 });
      expect(release).not.toHaveBeenCalled();
      expect(cascade).not.toHaveBeenCalled();
      expect(test.alerts.length).toBeGreaterThan(0);
      for (const callback of Object.values(test.callbacks)) expect(callback).not.toHaveBeenCalled();
      expect(test.scheduleRetry).not.toHaveBeenCalled();
      test.retained(test.store, before);
      vi.useRealTimers();
    });
});
