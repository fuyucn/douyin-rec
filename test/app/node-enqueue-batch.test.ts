import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleEnqueue, handleProcCancel, handleProcStatus, remoteEnqueueKinds } from "../../packages/app/src/node-enqueue.js";
import { ProcQueueStore, procQueueDbPath } from "@drec/proc-queue";
import { jobIdOf, registerProcessor, _resetProcessors, type Processor } from "@drec/core";

function env() {
  const root = mkdtempSync(join(tmpdir(), "enq-"));
  mkdirSync(join(root, "stage"), { recursive: true });
  mkdirSync(join(root, "recordings"), { recursive: true });
  return root;
}
const proc = (kind: string): Processor => ({
  kind, resource: "cpu", lane: "copy", retryable: true, interruptible: true,
  validate: () => null, estimateDiskBytes: () => 0, run: async () => ({ outputs: [] }),
});
const job = (root: string, kind: string, name: string, gen = 1) => {
  const f = join(root, "stage", name);
  writeFileSync(f, "x");
  return {
    jobId: jobIdOf(kind, `k:${name}`, gen), kind, logicalKey: `k:${name}`, generation: gen,
    inputs: [f], params: {}, replaceInputs: false, owner: {}, createdAt: 1,
  };
};

describe("remote enqueue capabilities and batch", () => {
  it("only rolling upload-part is accepted remotely; legacy upload-prep/biliup are rejected", async () => {
  await (() => {
    expect(remoteEnqueueKinds([])).toEqual([]);
    expect(remoteEnqueueKinds(["upload-prep", "biliup"])).toEqual([]);
    expect(remoteEnqueueKinds(["upload-part"])).toContain("upload-part");
  })();
  await (() => {
    const root = env();
    const a = job(root, "biliup", "a.mp4");
    const r = handleEnqueue(root, { v: 1, jobs: [a] }, { batch: true, capabilities: ["biliup"], getProcessor: () => proc("biliup") });
    expect(r.results.map((x) => x.state)).toEqual(["rejected"]);
  })();
}, 10000);

  it("rejects a whole-order upload-part submitted by an old master", () => {
    const root = env();
    const legacy = { ...job(root, "upload-part", "legacy.ts"), params: { partWorkflow: "whole-order" } };
    const r = handleEnqueue(root, { v: 1, jobs: [legacy] }, { capabilities: ["upload-part"], getProcessor: () => proc("upload-part") });
    expect(r.results.map((x) => x.state)).toEqual(["rejected"]);
  });

  it("batch: all valid upload-part rows → pending | one invalid → all rejected", async () => {
  await (() => {
    _resetProcessors();
    registerProcessor(proc("fixture"));
    const root = env();
    const a = job(root, "fixture", "a.mp4");
    const b = job(root, "fixture", "b.mp4", 1);
    const res = handleEnqueue(root, { v: 1, jobs: [a, b] }, { batch: true, remoteKinds: ["fixture"], getProcessor: () => proc("fixture") });
    expect(res.results.map((r) => r.state)).toEqual(["pending", "pending"]);
  })();
  await (() => {
    _resetProcessors();
    registerProcessor(proc("fixture"));
    const root = env();
    const good = job(root, "fixture", "a.mp4");
    const bad = { ...job(root, "fixture", "b.mp4"), inputs: [join(root, "recordings", "missing.mp4")] };
    const r = handleEnqueue(root, { v: 1, jobs: [good, bad] }, { batch: true, remoteKinds: ["fixture"], getProcessor: () => proc("fixture") });
    expect(r.results.map((x) => x.state)).toEqual(["rejected", "rejected"]);
  })();
}, 10000);

  it("status exposes outputs only for done rows", () => {
    const root = env();
    const a = job(root, "fixture", "seg.ts");
    handleEnqueue(root, { v: 1, jobs: [a] }, { remoteKinds: ["fixture"], getProcessor: () => proc("fixture") });
    expect(handleProcStatus(root, [a.jobId]).receipts[0]).not.toHaveProperty("outputs");
    const store = new ProcQueueStore(procQueueDbPath(root));
    try {
      store.acquireLease("fixture", "A", { pid: process.pid });
      const c = store.claim({ kinds: ["fixture"], owner: "A" })!;
      store.finish(c.jobId, "A", { state: "done", outputs: [join(root, "stage", "p0.mp4")] });
    } finally { store.close(); }
    expect(handleProcStatus(root, [a.jobId]).receipts[0]?.outputs).toEqual([join(root, "stage", "p0.mp4")]);
  });
});
