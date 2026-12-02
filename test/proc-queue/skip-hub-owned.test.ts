import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PART_KINDS, jobIdOf, type PartCtx, type ProcessJob } from "@drec/core";
import { ProcQueueStore } from "@drec/proc-queue";

let root: string;
let store: ProcQueueStore;
let clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "skip-hub-"));
  mkdirSync(join(root, "recordings"), { recursive: true });
  clock = 1000;
  store = new ProcQueueStore(join(root, "db", "drec.db"), { now: () => clock });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const file = (name: string): string => {
  const p = join(root, "recordings", name);
  writeFileSync(p, "x");
  return p;
};
const part = (path: string, seq: number, over: Partial<ProcessJob> = {}): ProcessJob => {
  const orderKey = "same-broadcast";
  const ctx: PartCtx = { v: 1, orderKey, index: seq, file: path, fp: { size: 1, mtimeMs: 1 } };
  return {
    jobId: jobIdOf(PART_KINDS.upload, orderKey + ":part-" + seq, 1), kind: PART_KINDS.upload,
    logicalKey: orderKey + ":part-" + seq, generation: 1, inputs: [path], params: { ctx },
    replaceInputs: false, owner: { taskId: 1, streamKey: orderKey }, createdAt: clock, orderKey, seq, ...over,
  };
};
const allowed = () => ({ allowedRoots: [join(root, "recordings")] });

describe("skipped(hub-owned) queue rows (plan 046 PR7)", () => {
  it("refuses to skip qualified native enrollment and preserves the missing-prefix HOLD across GC/reopen", () => {
    const first = file("legacy_000.ts");
    expect(store.enqueueSkipped(part(first, 1), allowed()).state).toBe("skipped");
    const second = realpathSync(file("native_001.ts")), source = statSync(second);
    const canonicalRoot = realpathSync(join(root, "recordings")), directory = statSync(canonicalRoot);
    const job = part(second, 2, { params: { partWorkflow: "whole-order",
      ctx: { v: 1, orderKey: "same-broadcast", index: 2, file: second, fp: { size: source.size, mtimeMs: source.mtimeMs } } } });
    const enrolled = store.enqueue(job, { allowedRoots: [canonicalRoot], partReceipt: { policy: null, subject: {
      jobId: job.jobId, index: 2, origin: { kind: "local", orderKey: "same-broadcast", generation: 1 },
      account: { targetId: "bilibili-upos", accountHash: "a".repeat(64) },
      source: { path: second, root: canonicalRoot, rootDev: directory.dev, rootIno: directory.ino, ctimeMs: source.ctimeMs,
        fp: { dev: source.dev, ino: source.ino, size: source.size, mtimeMs: source.mtimeMs } },
    } } });
    expect(enrolled.partReceipt).toBeDefined();
    expect(store.enqueueSkipped(job, { allowedRoots: [canonicalRoot] }).state).toBe("rejected");
    expect(store.writeFenceForPart(job.jobId)).toBeNull();
    clock += 10;
    expect(store.gc({ retainMs: 0 })).toBe(1);
    store.close(); store = new ProcQueueStore(join(root, "db", "drec.db"), { now: () => clock });
    expect(store.get(job.jobId)?.state).toBe("pending");
    expect(store.readPartReceipt(job.jobId)).toEqual({ kind: "qualified", receipt: enrolled.partReceipt });
    expect(store.writeFenceForPart(job.jobId)).toBeNull();
    expect(store.list({ kind: PART_KINDS.cleanup })).toEqual([]);
  });
  it("writes a terminal skipped row, never claims it, and creates no cleanup successor", () => {
    const p = file("a_000.ts");
    const r = store.enqueueSkipped(part(p, 1), allowed());
    expect(r.state).toBe("skipped");
    expect(store.get(r.jobId)).toMatchObject({ state: "skipped", orderKey: "same-broadcast", seq: 1 });
    expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    store.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    expect(store.claim({ kinds: [PART_KINDS.upload], owner: "A" })).toBeNull();
  });

  it("a legacy skipped seq permits legacy scheduling while GC compacts claimed history without replay across reopen", () => {
    const p1 = file("a_000.ts");
    const p2 = file("a_001.ts");
    expect(store.enqueueSkipped(part(p1, 1), allowed()).state).toBe("skipped");
    expect(store.enqueue(part(p2, 2), allowed()).state).toBe("pending");
    store.acquireLease(PART_KINDS.upload, "A", { pid: process.pid });
    const claimed = store.claim({ kinds: [PART_KINDS.upload], owner: "A" });
    expect(claimed?.seq).toBe(2);
    expect(store.finish(claimed!.jobId, "A", { state: "done", outputs: [] })).toBe(true);
    const p3 = file("a_002.ts");
    expect(store.enqueue(part(p3, 3), allowed()).state).toBe("pending");
    clock += 10;
    expect(store.gc({ retainMs: 0 })).toBe(2);
    expect(store.get(part(p1, 1).jobId)).toBeNull();
    expect(store.get(claimed!.jobId)).toBeNull();
    expect(store.countOrderRows("same-broadcast")).toBe(2);
    store.close();
    store = new ProcQueueStore(join(root, "db", "drec.db"), { now: () => clock });
    expect(store.get(claimed!.jobId)).toBeNull();
    expect(store.enqueue(part(p2, 2), allowed())).toMatchObject({ state: "rejected", error: expect.stringContaining("Retired upload identity") });
    expect(store.enqueueSkipped(part(p2, 2), allowed()).state).toBe("rejected");
    expect(store.maxPartSeq("same-broadcast")).toBe(3);
    expect(store.claim({ kinds: [PART_KINDS.upload], owner: "A" })?.seq).toBe(3);
  });

  it("repeated skip is idempotent; a real pending row is never converted", () => {
    const p = file("a_000.ts");
    const first = store.enqueueSkipped(part(p, 1), allowed());
    expect(store.enqueueSkipped(part(p, 1), allowed()).state).toBe("skipped");
    const p2 = file("a_001.ts");
    expect(store.enqueue(part(p2, 2), allowed()).state).toBe("pending");
    const blocked = store.enqueueSkipped(part(p2, 2), allowed());
    expect(blocked.state).toBe("rejected");
    expect(store.get(blocked.jobId)?.state).toBe("pending");
    expect(first.state).toBe("skipped");
  });
});
