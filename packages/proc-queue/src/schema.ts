import type { DatabaseSync } from "node:sqlite";
import { assertFreshDbVersion, assertTableColumns, markFreshDbVersion, tableExists } from "@drec/core";

/** First and only queue schema generation. Old databases are refused, not migrated. */
export const SCHEMA_VERSION = 1;

export const PROC_JOB_COLUMNS = [
  "jobId", "kind", "logicalKey", "generation", "state", "inputs", "outputs", "params", "replaceInputs",
  "ownerTaskId", "ownerStreamKey", "attempts", "claimedBy", "everClaimed", "cancelRequested",
  "resultOutputs", "note", "error", "createdAt", "updatedAt", "startedAt", "finishedAt", "notBefore",
  "orderKey", "seq", "step", "bv", "seasonState", "childPid", "childPidStartedAt", "prepJobId",
  "progress", "targetState", "partReceipt",
] as const;

const DDL = `
CREATE TABLE IF NOT EXISTS proc_jobs(
  jobId TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  logicalKey TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,
  inputs TEXT NOT NULL,
  outputs TEXT,
  params TEXT NOT NULL,
  replaceInputs INTEGER NOT NULL,
  ownerTaskId INTEGER,
  ownerStreamKey TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimedBy TEXT,
  everClaimed INTEGER NOT NULL DEFAULT 0,
  cancelRequested INTEGER NOT NULL DEFAULT 0,
  resultOutputs TEXT,
  note TEXT,
  error TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  startedAt INTEGER,
  finishedAt INTEGER,
  notBefore INTEGER,
  orderKey TEXT,
  seq INTEGER,
  step TEXT,
  bv TEXT,
  seasonState TEXT,
  childPid INTEGER,
  childPidStartedAt TEXT,
  prepJobId TEXT,
  progress TEXT,
  targetState TEXT,
  partReceipt TEXT);
CREATE INDEX IF NOT EXISTS idx_proc_jobs_kind_state ON proc_jobs(kind, state, createdAt);
CREATE INDEX IF NOT EXISTS idx_proc_jobs_logical ON proc_jobs(kind, logicalKey);
CREATE INDEX IF NOT EXISTS idx_proc_jobs_order ON proc_jobs(orderKey, generation, seq);
CREATE TABLE IF NOT EXISTS proc_runner_lease(
  kind TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  heartbeatAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  handoverRequested INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS proc_order_cursor(
  orderKey TEXT NOT NULL,
  generation INTEGER NOT NULL,
  lastClaimedAt INTEGER NOT NULL,
  PRIMARY KEY(orderKey, generation));
CREATE TABLE IF NOT EXISTS proc_lease_reservation(
  kind TEXT PRIMARY KEY,
  reservedAt INTEGER NOT NULL,
  until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS proc_upload_tombstones(
  jobId TEXT PRIMARY KEY, logicalKey TEXT NOT NULL, generation INTEGER NOT NULL,
  orderKey TEXT, seq INTEGER, retiredState TEXT NOT NULL CHECK(retiredState IN ('done','cancelled','skipped','failed')),
  retiredAt INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_proc_upload_retired_logical ON proc_upload_tombstones(logicalKey,generation);
CREATE INDEX IF NOT EXISTS idx_proc_upload_retired_order ON proc_upload_tombstones(orderKey,generation,seq);
CREATE TRIGGER IF NOT EXISTS proc_upload_retired_insert BEFORE INSERT ON proc_jobs
WHEN NEW.kind='upload-part' AND EXISTS(SELECT 1 FROM proc_upload_tombstones t
WHERE t.jobId=NEW.jobId OR t.logicalKey=NEW.logicalKey OR (t.orderKey=NEW.orderKey AND t.seq=NEW.seq))
BEGIN SELECT RAISE(ABORT,'Retired upload identity cannot be re-enqueued'); END;
`;

/** Create the current queue schema. Never adds/renames columns on an existing table. */
export function migrateSchema(db: DatabaseSync, path = "drec.db"): void {
  assertFreshDbVersion(db, path);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (tableExists(db, "proc_jobs")) assertTableColumns(db, "proc_jobs", PROC_JOB_COLUMNS);
    db.exec(DDL);
    assertTableColumns(db, "proc_jobs", PROC_JOB_COLUMNS);
    markFreshDbVersion(db);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}
