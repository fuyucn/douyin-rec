import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableWalMode } from "../../packages/core/src/sqlite-wal.js";
import { holdWriteLock } from "../sqlite-lock-holder.js";

describe("enableWalMode", () => {
  it("retries transient busy/locked instead of leaving a fresh DB in DELETE mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-wal-"));
    const dbPath = join(dir, "drec.db");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE t(id INTEGER PRIMARY KEY)");
    seed.close();
    const lock = holdWriteLock(dbPath, 200);
    const db = new DatabaseSync(dbPath);
    try {
      await lock.locked;
      enableWalMode(db);
      expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    } finally {
      db.close();
      await lock.released;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
