import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { PART_KINDS } from "@drec/core";
import { ProcQueueStore, ProcRunner } from "@drec/proc-queue";
import { resolveDbPath } from "./db.js";
import { currentDiskMinGB } from "./disk-gate.js";
import { procLogsDir } from "./paths.js";

export function startRollingQueueHost(o: {
  outDir: string; taskId?: number; dbPath?: string; log?: (message: string) => void;
  alert: (message: string) => void; settleMs?: number; pollMs?: number;
}): { close(): Promise<void> } {
  const store = new ProcQueueStore(o.dbPath ?? resolveDbPath(), { log: o.log });
  const owner = "record:" + process.pid + ":" + randomUUID();
  const runner = new ProcRunner({ store, owner, requestHandover: false,
    logDir: procLogsDir(),
    diskMinGB: () => currentDiskMinGB(o.log), alert: (_taskId, message) => o.alert(message), log: o.log });
  try { runner.start(); } catch (error) { store.close(); throw error; }
  const root = resolve(o.outDir);
  let closing: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    const deadline = Date.now() + (o.settleMs ?? 15 * 60_000);
    try {
      for (;;) {
        const open = store.list({ limit: Number.MAX_SAFE_INTEGER }).some(job => {
          const suffix = relative(root, job.inputs[0] ?? "");
          return (job.kind === PART_KINDS.upload || job.kind === PART_KINDS.cleanup)
            && (job.kind === PART_KINDS.cleanup || job.params.partWorkflow === "rolling")
            && (o.taskId === undefined || job.owner.taskId === o.taskId)
            && suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix)
            && ["pending", "running", "reconciling"].includes(job.state);
        });
        if (!open || (!store.leaseValid(PART_KINDS.upload, owner) && store.leaseAlive(PART_KINDS.upload))) break;
        if (Date.now() >= deadline) {
          o.alert("节点上传队列收尾等待到期；保留未决回执与源文件，重启后继续核验，不自动重发未知提交");
          break;
        }
        runner.tick();
        await new Promise<void>(done => setTimeout(done, o.pollMs ?? 250));
      }
    } finally { try { await runner.stop(); } finally { store.close(); } }
  };
  return { close: () => closing ??= close() };
}
