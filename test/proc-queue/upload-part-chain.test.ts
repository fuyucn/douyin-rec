// plan 046 PR5 prelude: runner chains cleanup-part only from a confirmed upload-part success.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, linkSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  PART_KINDS, jobIdOf, registerProcessor, _resetProcessors, type PartCtx, type Processor,
} from "@drec/core";
import { ProcRunner, type ProcRunnerOpts } from "@drec/proc-queue";
import { makeEnv, fakeProcessor, gate, type Env } from "./helpers.js";

let env: Env;
let alerts: string[];
const runners: ProcRunner[] = [];
const retryTasks: Array<{ at: number; run: () => void }> = [];
beforeEach(() => { env = makeEnv(); alerts = []; retryTasks.length = 0; _resetProcessors(); });
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop().catch(() => {});
  _resetProcessors();
  env.cleanup();
});
const allowed = () => ({ allowedRoots: [env.root] });
function mkRunner(over: Partial<ProcRunnerOpts> = {}): ProcRunner {
  const { store: overrideStore, ...opts } = over;
  const r = new ProcRunner({
    store: overrideStore ?? env.open(), owner: "A", diskMinGB: () => 0,
    alert: (_t, m) => alerts.push(m), timers: false, now: () => env.clock.t,
    chainAllowedRoots: [env.root],
    scheduleRetry: (run, delayMs) => {
      const task = { at: env.clock.t + delayMs, run };
      retryTasks.push(task);
      return () => { const i = retryTasks.indexOf(task); if (i >= 0) retryTasks.splice(i, 1); };
    },
    ...opts,
  });
  runners.push(r);
  r.start();
  return r;
}
async function advanceRetryClock(ms: number): Promise<void> {
  for (const r of runners) r.heartbeat();
  env.clock.t += ms;
  for (const r of runners) r.heartbeat();
  for (let pass = 0; pass < 20; pass += 1) {
    const due = [...retryTasks.filter((t) => t.at <= env.clock.t)];
    for (const t of due) { retryTasks.splice(retryTasks.indexOf(t), 1); t.run(); }
    for (const r of runners) r.tick();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    if (due.length === 0) break;
  }
}
const ctxOf = (file: string, bv?: string, index = 1): PartCtx => {
  const s = statSync(file);
  return { v: 1, orderKey: "same-broadcast", index, file, fp: { size: s.size, mtimeMs: s.mtimeMs }, ...(bv ? { bv } : {}) };
};
const partJob = (file: string, mode?: string, logicalKey = "same-broadcast:part-1", orderKey = "same-broadcast", seq = 1) => ({
  jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey, generation: 1,
  inputs: [file], params: {
    ctx: ctxOf(file, undefined, seq), partWorkflow: mode, cookies: "c", title: "t", tid: 21, tag: "tag",
  }, replaceInputs: false, owner: { taskId: 1 }, createdAt: env.clock.t,
  orderKey, seq,
});
const confirmed = (bv: string) => ({ outputs: [], bv, confirmed: { size: 1, mtimeMs: 1, ackedBytes: 10 } });
const proc = (over: Partial<Processor> = {}): Processor => ({
  ...fakeProcessor({ kind: PART_KINDS.upload, resource: "upload", lane: "biliup", retryable: false, interruptible: false }),
  ...over,
});

describe("upload-part runner chain", () => {
  it("rolling ACK holds the original archive and sources without chaining, replay or successor execution", async () => {
    const file = env.file("a_000.ts");
    const alias = file + ".upload";
    linkSync(file, alias);
    const before = [file, alias].map(path => ({ bytes: readFileSync(path), stat: statSync(path) }));
    const c = ctxOf(file);
    const run = vi.fn(async () => ({ ...confirmed("CONFIRMED"), confirmed: { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size } }));
    registerProcessor(proc({ run }));
    const r = mkRunner();
    const s = env.open();
    const job = partJob(file, "rolling");
    const id = s.enqueue(job, allowed()).jobId;
    const later = partJob(env.file("a_001.ts"), "rolling", "same-broadcast:part-2", "same-broadcast", 2);
    const laterId = s.enqueue(later, allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("uncertain"));
    expect(s.get(id)?.bv).toBe("CONFIRMED");
    expect(s.get(id)?.error).toContain("qualified per-part observation");
    expect(s.get(laterId)?.state).toBe("cancelled");
    expect(s.get(laterId)?.error).toContain("order-blocked");
    const cleanupId = jobIdOf(PART_KINDS.cleanup, job.logicalKey, 1);
    expect(s.get(cleanupId)).toBeNull();
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(alerts.some(message => message.includes("qualified per-part observation"))).toBe(true);
    r.tick();
    await r.stop();
    const reopened = env.open();
    const restarted = mkRunner({ store: reopened });
    restarted.tick();
    await Promise.resolve();
    expect(reopened.get(id)).toMatchObject({ state: "uncertain", bv: "CONFIRMED" });
    expect(reopened.get(laterId)?.state).toBe("cancelled");
    expect(reopened.get(laterId)?.error).toContain("order-blocked");
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(1);
    for (const [index, path] of [file, alias].entries()) {
      expect(readFileSync(path)).toEqual(before[index]!.bytes);
      const stat = statSync(path);
      expect([stat.ino, stat.dev, stat.nlink, stat.mtimeMs]).toEqual([
        before[index]!.stat.ino, before[index]!.stat.dev, before[index]!.stat.nlink, before[index]!.stat.mtimeMs,
      ]);
    }
  });

  it.each(["live-pump", "whole-order", undefined])("workflow %s cannot treat an ordinary ACK as completion", async (mode) => {
    const file = env.file("a_000.ts");
    const c = ctxOf(file);
    const run = vi.fn(async () => ({ ...confirmed("CONFIRMED"), confirmed: { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size } }));
    registerProcessor(proc({ run }));
    const r = mkRunner();
    const s = env.open();
    const id = s.enqueue(partJob(file, mode), allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("uncertain"));
    expect(s.get(id)?.bv).toBe("CONFIRMED");
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(true);
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("a processor ACK cannot reach the chain transaction", async () => {
    const file = env.file("a_000.ts");
    const c = ctxOf(file);
    const injected = new Error("injected chain insert failure");
    const store = env.open();
    const completeAndChain = vi.spyOn(store, "completeAndChain").mockImplementation(() => { throw injected; });
    registerProcessor(proc({ run: async () => ({ ...confirmed("CONFIRMED"), confirmed: { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size } }) }));
    const r = mkRunner({ store });
    const job = partJob(file, "rolling");
    const id = store.enqueue(job, allowed()).jobId;
    store.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(alerts.some((m) => m.includes("qualified per-part observation"))).toBe(true));
    expect(store.get(id)).toMatchObject({ state: "uncertain", bv: "CONFIRMED" });
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(completeAndChain).not.toHaveBeenCalled();
  });

  it("no confirmation evidence means no chain (the source cannot be deleted by an unconfirmed upload)", async () => {
    const file = env.file("a_000.ts");
    registerProcessor(proc({ run: async () => ({ outputs: [], bv: "CONFIRMED" }) }));
    const r = mkRunner();
    const s = env.open();
    const job = partJob(file, "rolling");
    const id = s.enqueue(job, allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("uncertain"));
    expect(existsSync(file)).toBe(true);
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("unsampled byte progress cannot authorize completion or cleanup", async () => {
    const file = env.file("a_000.ts");
    const c = ctxOf(file);
    registerProcessor(proc({ run: async () => ({ outputs: [], bv: "CONFIRMED", confirmed: { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: null } }) }));
    const r = mkRunner();
    const s = env.open();
    const job = partJob(file, "rolling");
    const id = s.enqueue(job, allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("uncertain"));
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(existsSync(file)).toBe(true);
  });

  it("local byte evidence without an archive cannot manufacture completion", async () => {
    const file = env.file("a_000.ts");
    const source = statSync(file);
    const run = vi.fn(async () => ({ outputs: [], confirmed: { size: source.size, mtimeMs: source.mtimeMs, ackedBytes: source.size } }));
    registerProcessor(proc({ run }));
    const runner = mkRunner();
    const store = env.open();
    const id = store.enqueue(partJob(file, "rolling"), allowed()).jobId;
    store.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    runner.tick();
    await vi.waitFor(() => expect(store.get(id)?.state).toBe("uncertain"));
    expect(store.get(id)?.bv).toBeFalsy();
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(true);
  });

  it("stale fp or too few acked bytes means no chain (even if the row has a bv)", async () => {
    const file = env.file("a_000.ts");
    const c = ctxOf(file);
    const bad = [
      { size: c.fp.size + 1, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size },
      { size: c.fp.size, mtimeMs: c.fp.mtimeMs + 1, ackedBytes: c.fp.size },
      { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size - 1 },
    ];
    for (const [i, evidence] of bad.entries()) {
      _resetProcessors();
      registerProcessor(proc({ run: async () => ({ outputs: [], bv: "CONFIRMED", confirmed: evidence }) }));
      const r = mkRunner();
      const s = env.open();
      const key = "same-broadcast:bad-" + String(i);
      const id = s.enqueue(partJob(file, "rolling", key, "order-bad-" + String(i), 1), allowed()).jobId;
      s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
      r.tick();
      await vi.waitFor(() => expect(alerts.some((m) => m.includes("qualified per-part observation"))).toBe(true));
      expect(s.get(id)?.state).toBe("uncertain");
      expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
      alerts.length = 0;
      await r.stop();
    }
  });

  it("a changed attempts counter cannot upgrade an ACK to cleanup authority", async () => {
    const file = env.file("a_000.ts");
    const c = ctxOf(file);
    const s = env.open();
    const bump = vi.fn(() => {
      const raw = new DatabaseSync(env.dbPath);
      raw.prepare("UPDATE proc_jobs SET attempts=attempts+1 WHERE state='running'").run();
      raw.close();
    });
    registerProcessor(proc({ run: async () => {
      bump();
      return { ...confirmed("CONFIRMED"), confirmed: { size: c.fp.size, mtimeMs: c.fp.mtimeMs, ackedBytes: c.fp.size } };
    } }));
    const r = mkRunner({ store: s });
    const id = s.enqueue(partJob(file, "rolling"), allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("uncertain"));
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it("rate-limit re-entry never chains cleanup and does not double-submit the same claim", async () => {
    let phase: "rate" | "ok" = "rate";
    const upFile = env.file("a_000.ts");
    const c0 = ctxOf(upFile);
    const run = vi.fn(async () => {
      if (phase === "rate") throw new Error("code: 21566 投稿过于频繁");
      return { ...confirmed("CONFIRMED"), confirmed: { size: c0.fp.size, mtimeMs: c0.fp.mtimeMs, ackedBytes: c0.fp.size } };
    });
    registerProcessor(proc({ run }));
    env.clock.t = 1_000_000;
    const r = mkRunner();
    const s = env.open();
    const id = s.enqueue(partJob(upFile, "rolling"), allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id)?.state).toBe("pending"));
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(1);
    phase = "ok";
    for (const rr of runners) rr.heartbeat();
    await advanceRetryClock(5 * 60_000);
    await vi.waitFor(() => { r.tick(); expect(run).toHaveBeenCalledTimes(2); expect(s.get(id)?.state).toBe("uncertain"); });
    expect(s.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(existsSync(upFile)).toBe(true);
  });

  it("HIGH 5: a skipped placeholder predecessor does not block the next part (create is allowed)", async () => {
    const file1 = env.file("a_000.ts");
    const file2 = env.file("a_001.ts");
    const s = env.open();
    const j1 = partJob(file1, "rolling", "same-broadcast:part:1", "same-broadcast", 1);
    const skipped = { ...j1, params: { ...j1.params, partWorkflow: "rolling" } };
    expect(s.enqueueSourceGone(skipped, { allowedRoots: [env.root] }).state).toBe("skipped");
    const j2 = partJob(file2, "rolling", "same-broadcast:part:2", "same-broadcast", 2);
    const id2 = s.enqueue({ ...j2, jobId: jobIdOf(PART_KINDS.upload, "same-broadcast:part:2", 1) }, allowed()).jobId;
    const seenBv: Array<string | undefined> = [];
    const c2 = ctxOf(file2);
    registerProcessor(proc({ run: async (j) => {
      seenBv.push((j.params.ctx as PartCtx).bv);
      return { outputs: [], bv: "NEWDRAFT01", confirmed: { size: c2.fp.size, mtimeMs: c2.fp.mtimeMs, ackedBytes: c2.fp.size } };
    } }));
    const r = mkRunner();
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id2)?.state).toBe("uncertain"));
    expect(seenBv).toEqual([undefined]); // no confirmed predecessor => create, not a thrown failure
    expect(s.get(id2)?.bv).toBe("NEWDRAFT01");
  });


  it("GC gap: a missing lower-seq row fails closed (no second draft)", async () => {
    const file1 = env.file("a_000.ts");
    const file2 = env.file("a_001.ts");
    const s = env.open();
    const j1 = partJob(file1, "rolling", "same-broadcast:part:1", "same-broadcast", 1);
    const id1 = s.enqueue({ ...j1, jobId: jobIdOf(PART_KINDS.upload, "same-broadcast:part:1", 1) }, allowed()).jobId;
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    s.claim({ kinds: [PART_KINDS.upload], owner: "A", accept: (j) => j.jobId === id1 });
    s.finish(id1, "A", { state: "done", outputs: [] });
    // Simulate GC removing the done row.
    const raw = new DatabaseSync(env.dbPath);
    raw.prepare("DELETE FROM proc_jobs WHERE jobId=?").run(id1);
    raw.close();
    const j2 = partJob(file2, "rolling", "same-broadcast:part:2", "same-broadcast", 2);
    const id2 = s.enqueue({ ...j2, jobId: jobIdOf(PART_KINDS.upload, "same-broadcast:part:2", 1) }, allowed()).jobId;
    const run = vi.fn(async () => ({ outputs: [] }));
    registerProcessor(proc({ run }));
    const r = mkRunner();
    r.tick();
    await vi.waitFor(() => expect(s.get(id2)?.state).toBe("failed"));
    expect(run).not.toHaveBeenCalled();
    expect(s.get(id2)?.error).toMatch(/inherit/i);
  });


  it("A3-9: an old-key hub skip row at a lower seq is skipped, not treated as missing", async () => {
    const file1 = env.file("a_000.ts");
    const file2 = env.file("a_001.ts");
    const s = env.open();
    const oldKey = "same-broadcast:part-1@";
    const skip = {
      jobId: jobIdOf(PART_KINDS.upload, oldKey, 1), kind: PART_KINDS.upload, logicalKey: oldKey, generation: 1,
      inputs: [file1], params: { ctx: ctxOf(file1, undefined, 1), partWorkflow: "rolling" },
      replaceInputs: false, owner: { taskId: 1 }, createdAt: 1, orderKey: "same-broadcast", seq: 1,
    };
    expect(s.enqueueSourceGone(skip as never, { allowedRoots: [env.root] }).state).toBe("skipped");
    const j2 = partJob(file2, "rolling", "same-broadcast:part:2", "same-broadcast", 2);
    const id2 = s.enqueue({ ...j2, jobId: jobIdOf(PART_KINDS.upload, "same-broadcast:part:2", 1) }, allowed()).jobId;
    const c2 = ctxOf(file2, undefined, 2);
    registerProcessor(proc({ run: async () => ({ outputs: [], bv: "NEWDRAFT02", confirmed: { size: c2.fp.size, mtimeMs: c2.fp.mtimeMs, ackedBytes: c2.fp.size } }) }));
    const r = mkRunner();
    s.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    r.tick();
    await vi.waitFor(() => expect(s.get(id2)?.state).toBe("uncertain"));
    expect(s.get(id2)?.bv).toBe("NEWDRAFT02");
  });

});
