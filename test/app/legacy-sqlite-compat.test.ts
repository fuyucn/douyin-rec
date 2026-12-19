import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../../packages/app/src/store.js";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { listHubJobs } from "../../packages/app/src/hub-job-reads.js";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("legacy SQLite compatibility", () => {
  it("opens existing task and ledger fields, then reads and updates them", () => {
    root = mkdtempSync(join(tmpdir(), "legacy-task-db-"));
    const dbPath = join(root, "db/drec.db");
    const store = new TaskStore(dbPath);
    expect(() => store.addTask({ room: "invalid-format", outputFormat: "mkv" } as never))
      .toThrow(/outputFormat.*original/);
    const task = store.addTask({ room: "123" });
    const ledger = new SyncLedger(dbPath);
    ledger.upsertPending("douyin:123:2026-01-01");
    ledger.close();
    store.db.prepare("UPDATE tasks SET outputFormat='original' WHERE id=?").run(task.id);
    store.db.prepare("UPDATE sync_jobs SET followups=? WHERE streamKey=?")
      .run('{"v":1,"open":false,"items":[]}', "douyin:123:2026-01-01");
    store.close();

    const reopened = new TaskStore(dbPath);
    expect(reopened.getTask(task.id)?.outputFormat).toBe("original");
    expect(() => reopened.updateTask(task.id, { outputFormat: "mkv" } as never))
      .toThrow(/outputFormat.*original/);
    expect(reopened.updateTask(task.id, { name: "Updated" })).toMatchObject({ name: "Updated", outputFormat: "original" });
    expect(reopened.db.prepare("SELECT outputFormat FROM tasks WHERE id=?").get(task.id)).toEqual({ outputFormat: "original" });
    expect(reopened.db.prepare("SELECT followups FROM sync_jobs WHERE streamKey=?").get("douyin:123:2026-01-01"))
      .toEqual({ followups: '{"v":1,"open":false,"items":[]}' });
    reopened.close();

    const reopenedLedger = new SyncLedger(dbPath);
    reopenedLedger.close();
    expect(listHubJobs(dbPath).jobs).toHaveLength(1);
  });
});
