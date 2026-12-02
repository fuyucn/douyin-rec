import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { jobIdOf, migrateNodeDatabase, nodeDbPath, PART_KINDS, partLogicalKey, type ProcessJob } from "@drec/core";
import { ProcQueueStore, procQueueDbPath } from "@drec/proc-queue";
import { openDb } from "../../packages/app/src/db.js";
import { migrateSchema, SCHEMA_VERSION } from "../../packages/proc-queue/src/schema.js";

let directory: string;
let destination: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "drec-unified-"));
  destination = join(directory, "drec.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function legacy(name: string, sql: string): void {
  const db = new DatabaseSync(join(directory, name));
  try { db.exec(sql); } finally { db.close(); }
}

describe("one local drec.db", () => {
  it("uses the same canonical filename for the node and processing queue", () => {
    expect(nodeDbPath("/data")).toBe("/data/db/drec.db");
    expect(procQueueDbPath("/data")).toBe(nodeDbPath("/data"));
  });

  it.each(["control-first", "queue-first"])("shares real runtime tables: %s", (order) => {
    if (order === "control-first") openDb(destination).close();
    new ProcQueueStore(destination).close();
    const db = openDb(destination);
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["tasks", "settings", "proc_jobs", "proc_runner_lease"]));
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    } finally { db.close(); }
    expect(existsSync(join(directory, "proc-queue.db"))).toBe(false);
    expect(existsSync(join(directory, "drec-control.db"))).toBe(false);
  });

  it("copies control facts, queued work, cursor, schema version and sequence without deleting old databases", () => {
    legacy("drec-control.db", "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES ('timezone','UTC'); CREATE TABLE receipts(id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT); INSERT INTO receipts VALUES (90,'accepted'); DELETE FROM receipts;");
    const queuePath = join(directory, "proc-queue.db");
    const queue = new DatabaseSync(queuePath);
    migrateSchema(queue);
    queue.exec("INSERT INTO proc_order_cursor VALUES ('order',3,100); INSERT INTO proc_jobs(jobId,kind,logicalKey,generation,state,inputs,params,replaceInputs,createdAt,updatedAt,bv,targetState) VALUES ('job','upload-part','logical',3,'uncertain','[]','{}',0,1,1,'accepted-ref','{\"archiveId\":\"accepted-ref\"}');");
    queue.close();
    migrateNodeDatabase(destination);
    const db = new DatabaseSync(destination);
    try {
      expect(db.prepare("SELECT value FROM settings WHERE key='timezone'").get()).toEqual({ value: "UTC" });
      expect(db.prepare("SELECT state,bv,targetState FROM proc_jobs").get()).toEqual({ state: "uncertain", bv: "accepted-ref", targetState: '{"archiveId":"accepted-ref"}' });
      expect(db.prepare("SELECT * FROM proc_order_cursor").get()).toEqual({ orderKey: "order", generation: 3, lastClaimedAt: 100 });
      expect(db.prepare("INSERT INTO receipts(ref) VALUES ('next') RETURNING id").get()).toEqual({ id: 91 });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    } finally { db.close(); }
    expect(existsSync(queuePath)).toBe(true);
    expect(existsSync(join(directory, "drec-control.db"))).toBe(true);
    legacy("drec-control.db", "UPDATE settings SET value='stale' WHERE key='timezone'");
    migrateNodeDatabase(destination);
    const reopened = new DatabaseSync(destination);
    try { expect(reopened.prepare("SELECT value FROM settings WHERE key='timezone'").get()).toEqual({ value: "UTC" }); } finally { reopened.close(); }
  });

  it("imports an isolated historical sync database on the canonical startup path", () => {
    legacy("douyin-rec-sync.db", "CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT); INSERT INTO sync_jobs VALUES ('session','done');");
    const db = openDb(destination);
    try {
      expect(db.prepare("SELECT streamKey,state FROM sync_jobs").get()).toEqual({ streamKey: "session", state: "done" });
    } finally { db.close(); }
  });

  it.each(["drec.db", "custom.db", "drec-control.db"])("carries compact upload identity fences, indexes and triggers into %s", name => {
    destination = join(directory, name);
    const file = join(directory, "source.ts"), orderKey = "retired-order", logicalKey = partLogicalKey(orderKey, 1);
    writeFileSync(file, "source");
    const job: ProcessJob = {
      kind: PART_KINDS.upload, jobId: jobIdOf(PART_KINDS.upload, logicalKey, 3), logicalKey, generation: 3,
      inputs: [file], params: { ctx: { v: 1, orderKey, index: 1, file, fp: { size: 6, mtimeMs: 1 } } },
      replaceInputs: false, owner: { streamKey: orderKey }, createdAt: 1, orderKey, seq: 1,
    };
    const source = new DatabaseSync(join(directory, "proc-queue.db"));
    try {
      migrateSchema(source);
      source.prepare("INSERT INTO proc_upload_tombstones(jobId,logicalKey,generation,orderKey,seq,retiredState,retiredAt) VALUES(?,?,?,?,?,'failed',?)")
        .run(job.jobId, job.logicalKey, job.generation, job.orderKey!, job.seq!, 10);
    } finally { source.close(); }
    migrateNodeDatabase(destination);
    const migrated = new DatabaseSync(destination);
    try {
      expect(migrated.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(migrated.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(migrated.prepare("SELECT jobId,retiredState FROM proc_upload_tombstones").all()).toEqual([{ jobId: job.jobId, retiredState: "failed" }]);
      expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name))
        .toEqual(expect.arrayContaining(["idx_proc_upload_retired_logical", "idx_proc_upload_retired_order"]));
      expect(() => migrated.prepare("INSERT INTO proc_jobs(jobId,kind,logicalKey,generation,state,inputs,params,replaceInputs,createdAt,updatedAt) VALUES(?,?,?,?,'pending','[]','{}',0,0,0)")
        .run(job.jobId, job.kind, job.logicalKey, job.generation)).toThrow(/Retired upload identity/);
    } finally { migrated.close(); }
    const store = new ProcQueueStore(destination);
    try {
      expect(store.get(job.jobId)).toBeNull();
      expect(store.enqueue(job, { allowedRoots: [directory] }).state).toBe("rejected");
      expect(store.enqueueSkipped(job, { allowedRoots: [directory] }).state).toBe("rejected");
      expect(store.nextGeneration(PART_KINDS.upload, logicalKey)).toBe(4);
      expect(store.countOpenOrderRows(orderKey)).toBe(1);
    } finally { store.close(); }
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(directory, "proc-queue.db"))).toBe(true);
    expect(existsSync(join(directory, "notify-outbox.db"))).toBe(false);
  });

  it("reads committed WAL data, not just the old main file", () => {
    const source = new DatabaseSync(join(directory, "drec-control.db"));
    try {
      source.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('wal-receipt');");
      migrateNodeDatabase(destination);
      const db = new DatabaseSync(destination);
      try { expect(db.prepare("SELECT ref FROM facts").get()).toEqual({ ref: "wal-receipt" }); } finally { db.close(); }
    } finally { source.close(); }
  });

  it("rolls back all copied tables on conflicts and allows a clean retry", () => {
    legacy("drec-control.db", "CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('control');");
    legacy("proc-queue.db", "CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('queue');");
    expect(() => migrateNodeDatabase(destination)).toThrow();
    const db = new DatabaseSync(destination);
    try { expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]); } finally { db.close(); }
    legacy("proc-queue.db", "ALTER TABLE facts RENAME TO queued_facts;");
    expect(() => migrateNodeDatabase(destination)).not.toThrow();
  });

  it("refuses active old consumers and retries after their lease expires", () => {
    legacy("proc-queue.db", `CREATE TABLE proc_runner_lease(expiresAt INTEGER); INSERT INTO proc_runner_lease VALUES (${Date.now() + 60_000});`);
    expect(() => migrateNodeDatabase(destination)).toThrow(/lease is active/);
    legacy("proc-queue.db", "UPDATE proc_runner_lease SET expiresAt=0");
    expect(() => migrateNodeDatabase(destination)).not.toThrow();
  });

  it("does not silently overwrite an unmarked populated destination", () => {
    legacy("drec.db", "CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('new');");
    legacy("drec-control.db", "CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('old');");
    expect(() => migrateNodeDatabase(destination)).toThrow(/refusing to overwrite/);
  });

  it.each(["custom.db", "drec-control.db"])("migrates siblings into %s while retaining existing control tables", (name) => {
    destination = join(directory, name);
    legacy(name, "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES ('timezone','UTC'); CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO tasks VALUES (80); DELETE FROM tasks;");
    legacy("proc-queue.db", "CREATE TABLE proc_jobs(ref TEXT); INSERT INTO proc_jobs VALUES ('accepted'); PRAGMA user_version=6;");
    migrateNodeDatabase(destination);
    const db = new DatabaseSync(destination);
    try {
      expect(db.prepare("SELECT value FROM settings WHERE key='timezone'").get()).toEqual({ value: "UTC" });
      expect(db.prepare("SELECT ref FROM proc_jobs").get()).toEqual({ ref: "accepted" });
      expect(db.prepare("INSERT INTO tasks DEFAULT VALUES RETURNING id").get()).toEqual({ id: 81 });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    } finally { db.close(); }
  });

  it("does not attach a legacy-named hard link to its own destination", () => {
    legacy("drec.db", "CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('retained');");
    linkSync(destination, join(directory, "drec-control.db"));
    expect(() => migrateNodeDatabase(destination)).not.toThrow();
    const db = new DatabaseSync(destination);
    try { expect(db.prepare("SELECT ref FROM facts").get()).toEqual({ ref: "retained" }); } finally { db.close(); }
  });

  it.each(["proc_runner_lease", "proc_upload_slot"])("checks %s on custom destinations and legacy sources", (table) => {
    destination = join(directory, "custom.db");
    legacy("proc-queue.db", "CREATE TABLE " + table + "(expiresAt INTEGER); INSERT INTO " + table + " VALUES (" + (Date.now() + 60_000) + ");");
    expect(() => migrateNodeDatabase(destination)).toThrow(/lease is active/);
    legacy("proc-queue.db", "UPDATE " + table + " SET expiresAt=0");
    expect(() => migrateNodeDatabase(destination)).not.toThrow();
  });

  it("checks active leases in a legacy-named destination itself", () => {
    destination = join(directory, "proc-queue.db");
    legacy("proc-queue.db", "CREATE TABLE proc_runner_lease(expiresAt INTEGER); INSERT INTO proc_runner_lease VALUES (" + (Date.now() + 60_000) + ");");
    expect(() => migrateNodeDatabase(destination)).toThrow(/lease is active/);
  });

  it("rolls back sibling copies while preserving existing destination tables on a collision", () => {
    legacy("drec.db", "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES ('timezone','UTC'); CREATE TABLE facts(ref TEXT); INSERT INTO facts VALUES ('current');");
    legacy("proc-queue.db", "CREATE TABLE first_copy(ref TEXT); CREATE TABLE facts(ref TEXT);");
    expect(() => migrateNodeDatabase(destination)).toThrow(/collision/);
    const db = new DatabaseSync(destination);
    try {
      expect(db.prepare("SELECT ref FROM facts").get()).toEqual({ ref: "current" });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='first_copy'").get()).toBeUndefined();
      expect(db.prepare("SELECT value FROM settings WHERE key='drec_unified_database_v1'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it("reopens initialized custom databases without acquiring a write lock", () => {
    destination = join(directory, "custom.db");
    migrateNodeDatabase(destination);
    const writer = new DatabaseSync(destination);
    try {
      writer.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
      expect(() => migrateNodeDatabase(destination)).not.toThrow();
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });

  it("fails closed on a duplicate named index even when its SQL uses IF NOT EXISTS", () => {
    legacy("drec.db", "CREATE TABLE current_facts(ref TEXT); CREATE INDEX shared_index ON current_facts(ref);");
    legacy("proc-queue.db", "CREATE TABLE old_facts(ref TEXT); CREATE INDEX IF NOT EXISTS shared_index ON old_facts(ref);");
    expect(() => migrateNodeDatabase(destination)).toThrow(/schema collision/);
    const db = new DatabaseSync(destination);
    try { expect(db.prepare("SELECT name FROM sqlite_master WHERE name='old_facts'").get()).toBeUndefined(); } finally { db.close(); }
  });

  it("leaves in-memory databases alone", () => {
    expect(() => migrateNodeDatabase(":memory:")).not.toThrow();
  });

  it("does not reopen corrupt historical backups after migration is committed", () => {
    legacy("drec-control.db", "CREATE TABLE facts(ref TEXT)");
    migrateNodeDatabase(destination);
    writeFileSync(join(directory, "drec-control.db"), "not sqlite");
    expect(() => migrateNodeDatabase(destination)).not.toThrow();
  });
});
