// plan 046 PR1: atomic upload done -> cleanup pending; rollback, idempotency, lease and CAS.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { linkSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { PART_KINDS, jobIdOf, type PartCtx, type ProcessJob } from "@drec/core";
import { ProcQueueStore, type CompleteAndChainResult } from "@drec/proc-queue";
import { makeEnv, type Env } from "./helpers.js";

let env: Env;
beforeEach(() => { env = makeEnv(); });
afterEach(() => env.cleanup());

const roots = () => ({ allowedRoots: [env.root] });
const ctxFor = (file: string, over: Partial<PartCtx> = {}): PartCtx => ({
  v: 1, orderKey: "same-broadcast", index: 1, file,
  fp: { size: 1, mtimeMs: 1 }, ...over,
});
const uploadJob = (file: string): ProcessJob => {
  const logicalKey = "same-broadcast:part-1";
  return {
    jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey,
    generation: 1, inputs: [file], params: { ctx: ctxFor(file) }, replaceInputs: false,
    owner: { taskId: 1 }, createdAt: env.clock.t, orderKey: "same-broadcast", seq: 1,
  };
};
const chain = (file: string, over: Partial<PartCtx> = {}) => ({
  logicalKey: "same-broadcast:part-1", generation: 1,
  ctx: { ...ctxFor(file), bv: "DRAFT", ...over }, owner: { taskId: 1 },
});
const runningUpload = (): { store: ProcQueueStore; jobId: string; file: string } => {
  const store = env.open();
  const job = uploadJob(env.file("a_000.ts"));
  const jobId = store.enqueue(job, roots()).jobId;
  expect(store.acquireLease(PART_KINDS.upload, "A", { pid: process.pid }).acquired).toBe(true);
  expect(store.claim({ kinds: [PART_KINDS.upload], owner: "A" })?.jobId).toBe(jobId);
  expect(store.setBv(jobId, "DRAFT")).toBe(true);
  return { store, jobId, file: job.inputs[0] };
};
const legacyDoneWithSuccessor = () => {
  const fixture = runningUpload();
  const { store, jobId, file } = fixture;
  expect(store.finish(jobId, "A", { state: "done", outputs: [file], note: "historical upload completion" })).toBe(true);
  const next = chain(file);
  const successor: ProcessJob = {
    jobId: jobIdOf(PART_KINDS.cleanup, next.logicalKey, next.generation),
    kind: PART_KINDS.cleanup, logicalKey: next.logicalKey, generation: next.generation,
    inputs: [file], params: { ctx: next.ctx }, replaceInputs: false,
    owner: next.owner, createdAt: env.clock.t,
  };
  expect(store.enqueue(successor, roots())).toMatchObject({ state: "pending", jobId: successor.jobId });
  const alias = file + ".upload";
  linkSync(file, alias);
  return { ...fixture, alias, nextJobId: successor.jobId };
};
const historySnapshot = (file: string, alias: string) => {
  const raw = new DatabaseSync(env.dbPath, { readOnly: true });
  try {
    return {
      jobs: raw.prepare("SELECT * FROM proc_jobs ORDER BY jobId").all(),
      cursors: raw.prepare("SELECT * FROM proc_order_cursor ORDER BY orderKey, generation").all(),
      leases: raw.prepare("SELECT * FROM proc_runner_lease ORDER BY kind").all(),
      files: [file, alias].map(path => {
        const stat = statSync(path);
        return { path, bytes: readFileSync(path), ino: stat.ino, dev: stat.dev, nlink: stat.nlink, mtimeMs: stat.mtimeMs };
      }),
    };
  } finally { raw.close(); }
};
/** toMatchObject 对 regex 值不做子串校验(实测),错误片段必须显式 toContain 钉死。 */
const expectChainError = (r: CompleteAndChainResult, fragment: string): void => {
  if (r.ok) throw new Error("expected failure, got ok: " + r.nextJobId);
  expect(r.error).toContain(fragment);
};

describe("completeAndChain", () => {
  it("a running ACK cannot finish or chain without qualified observation, including after reopen", () => {
    const { store, jobId, file } = runningUpload();
    const alias = file + ".upload";
    linkSync(file, alias);
    const before = historySnapshot(file, alias);
    const beforeInsert = vi.fn();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, {
        ...chain(file), beforeInsert,
      }, roots()), "qualified per-part observation");
      expect(historySnapshot(file, alias)).toEqual(before);
    }
    store.close();
    const reopened = env.open();
    expectChainError(reopened.completeAndChain(jobId, "A", { state: "done", outputs: [] }, {
      ...chain(file), beforeInsert,
    }, roots()), "qualified per-part observation");
    expect(historySnapshot(file, alias)).toEqual(before);
    expect(beforeInsert).not.toHaveBeenCalled();
    expect(reopened.get(jobId)?.state).toBe("running");
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("refuses before the insert hook and preserves the running row across reopen", () => {
    const { store, jobId, file } = runningUpload();
    const injected = new Error("crash between done and insert");
    const beforeInsert = vi.fn(() => { throw injected; });
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, {
      ...chain(file), beforeInsert,
    }, roots()), "qualified per-part observation");
    expect(beforeInsert).not.toHaveBeenCalled();
    expect(store.get(jobId)?.state).toBe("running");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    store.close();
    const reopened = env.open();
    expect(reopened.get(jobId)?.state).toBe("running");
    expect(reopened.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("repeated old done receipts refuse without observation and preserve both rows, source and alias", () => {
    const { store, jobId, file, alias } = legacyDoneWithSuccessor();
    const before = historySnapshot(file, alias);
    const beforeInsert = vi.fn();
    for (const request of [{ owner: "A" }, { owner: "B" }, { owner: "A", attempts: 99 }, { owner: "A" }]) {
      env.clock.t += 1_000;
      expectChainError(store.completeAndChain(jobId, request.owner, { state: "done", outputs: [] }, {
        ...chain(file), beforeInsert,
      }, { ...roots(), attempts: request.attempts }), "qualified per-part observation");
      expect(historySnapshot(file, alias)).toEqual(before);
      expect(beforeInsert).not.toHaveBeenCalled();
    }
  });

  it("reopening old done history with an expired lease never grants a completion receipt or changes history", () => {
    const { store, jobId, file, alias } = legacyDoneWithSuccessor();
    const before = historySnapshot(file, alias);
    const beforeInsert = vi.fn();
    store.close();
    env.clock.t += 31_000;
    const reopened = env.open();
    expect(historySnapshot(file, alias)).toEqual(before);
    for (const owner of ["A", "B", "A"]) {
      expectChainError(reopened.completeAndChain(jobId, owner, { state: "done", outputs: [] }, {
        ...chain(file), beforeInsert,
      }, { ...roots(), attempts: 99 }), "qualified per-part observation");
      expect(historySnapshot(file, alias)).toEqual(before);
      expect(beforeInsert).not.toHaveBeenCalled();
    }
  });

  it.each(["missing context", "different part", "different archive"])(
    "an old done row with a successor containing %s cannot authorize completion or repair", (mismatch) => {
      const { store, jobId, file, alias, nextJobId } = legacyDoneWithSuccessor();
      const params = mismatch === "missing context" ? {} : {
        ctx: { ...chain(file).ctx, ...(mismatch === "different part" ? { index: 2 } : { bv: "OTHER-DRAFT" }) },
      };
      const raw = new DatabaseSync(env.dbPath);
      try {
        raw.prepare("UPDATE proc_jobs SET params=?, note='preserve historical successor' WHERE jobId=?")
          .run(JSON.stringify(params), nextJobId);
      } finally { raw.close(); }
      const before = historySnapshot(file, alias);
      const beforeInsert = vi.fn();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, {
          ...chain(file), beforeInsert,
        }, roots()), "qualified per-part observation");
        expect(historySnapshot(file, alias)).toEqual(before);
        expect(beforeInsert).not.toHaveBeenCalled();
      }
    },
  );

  it("rejects re-entry when the row is done but no successor exists (a chain step must not be lost silently)", () => {
    const { store, jobId, file } = runningUpload();
    expect(store.finish(jobId, "A", { state: "done", outputs: [] })).toBe(true);
    env.clock.t += 31_000;
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file), roots()), "done without successor");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("rejects chaining from a predecessor that is not an upload-part", () => {
    const store = env.open();
    const job = env.job("a.ts"); // kind = fake,非 upload-part
    const jobId = store.enqueue(job, roots()).jobId;
    expect(store.acquireLease("fake", "A", { pid: process.pid }).acquired).toBe(true);
    expect(store.claim({ kinds: ["fake"], owner: "A" })?.jobId).toBe(jobId);
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(job.inputs[0]), roots()), "predecessor is not an upload-part");
    expect(store.get(jobId)?.state).toBe("running");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("a caller-supplied successor archive cannot authorize a chain or replace the original", () => {
    const { store, jobId, file } = runningUpload();
    const r = store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file, { bv: "DIFFERENT" }), roots());
    expectChainError(r, "qualified per-part observation");
    expect(store.get(jobId)).toMatchObject({ state: "running", bv: "DRAFT" });
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("a smuggled caller timestamp cannot authorize insertion or change the running row", () => {
    const { store, jobId, file } = runningUpload();
    const before = store.get(jobId);
    env.clock.t += 7_000;
    const smuggled = { ...chain(file), createdAt: 123_456 } as Parameters<ProcQueueStore["completeAndChain"]>[3];
    const r = store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, smuggled, roots());
    expectChainError(r, "qualified per-part observation");
    expect(store.get(jobId)).toEqual(before);
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("rejects a stale attempts CAS, a lost owner and an expired lease without changing either row", () => {
    const { store, jobId, file } = runningUpload();
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file), { ...roots(), attempts: 99 }), "generation CAS mismatch");
    expectChainError(store.completeAndChain(jobId, "B", { state: "done", outputs: [] }, chain(file), roots()), "lease owner mismatch");
    env.clock.t += 31_000;
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file), roots()), "lease invalid or expired");
    expect(store.get(jobId)?.state).toBe("running");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("rejects a mismatched successor ctx and an unconfirmed upload; neither row changes", () => {
    const { store, jobId, file } = runningUpload();
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file, { index: 2 }), roots()), "successor ctx does not match the confirmed upload");
    expect(store.get(jobId)?.state).toBe("running");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("rejects a finished upload without a draft identifier", () => {
    const { store, jobId, file } = runningUpload();
    expect(store.setBv(jobId, "")).toBe(true);
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file), roots()), "confirmed upload has no draft identifier");
    expect(store.get(jobId)?.state).toBe("running");
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
  });

  it("rejects a pre-existing successor while its predecessor is still running", () => {
    const { store, jobId, file } = runningUpload();
    const cleanup = {
      ...uploadJob(file), kind: PART_KINDS.cleanup,
      jobId: jobIdOf(PART_KINDS.cleanup, "same-broadcast:part-1", 1),
      params: {}, orderKey: undefined, seq: undefined,
    };
    expect(store.enqueue(cleanup, roots()).state).toBe("pending");
    expectChainError(store.completeAndChain(jobId, "A", { state: "done", outputs: [] }, chain(file), roots()), "successor exists while predecessor is still running");
    expect(store.get(jobId)?.state).toBe("running");
  });
});
