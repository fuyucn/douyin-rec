/**
 * app/db.ts — open the single local SQLite database and create the first schema.
 *
 * The next release is the first schema generation: old databases are refused, never altered.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertFreshDbVersion, assertTableColumns, markFreshDbVersion, tableExists } from "@drec/core";
import { rootDbPath } from "./paths.js";

/** Resolve the db path: explicit arg > env DOUYIN_REC_DB > <root>/db/drec.db. */
export function resolveDbPath(path?: string): string {
  return path ?? process.env.DOUYIN_REC_DB ?? rootDbPath();
}

/** Resolve the serve database once as an absolute path for parent and child-process consumers. */
export function resolveServeDbPath(path?: string): string {
  const dbPath = resolveDbPath(path);
  return dbPath === ":memory:" ? dbPath : resolve(dbPath);
}

const TASK_COLUMNS = [
  "id", "room", "platform", "name", "quality", "engine", "danmu", "segmentSec", "cookies", "outDir",
  "scheduleStart", "scheduleEnd", "status", "useCookie", "enabled", "drainRequested", "createdAt",
  "webhook", "managedBy", "anchorName", "rollingUpload", "rollingEffective", "streamUpload",
  "streamUploadSpool", "zeroDiskDelivery", "outputFormat",
] as const;

/** Create the first-generation control schema; refuse an older tasks table instead of ALTERing it. */
export function ensureSchema(db: DatabaseSync, path = ":memory:"): void {
  assertFreshDbVersion(db, path);
  if (tableExists(db, "tasks")) assertTableColumns(db, "tasks", TASK_COLUMNS);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      room            TEXT NOT NULL,
      platform        TEXT NOT NULL DEFAULT 'douyin',
      name            TEXT,
      quality         TEXT DEFAULT 'origin',
      engine          TEXT NOT NULL DEFAULT 'ffmpeg',
      danmu           INTEGER DEFAULT 1,
      segmentSec      INTEGER DEFAULT 1800,
      cookies         TEXT,
      outDir          TEXT,
      scheduleStart   TEXT,
      scheduleEnd     TEXT,
      status          TEXT DEFAULT 'stopped',
      useCookie       INTEGER NOT NULL DEFAULT 1,
      enabled         INTEGER NOT NULL DEFAULT 0,
      drainRequested  INTEGER NOT NULL DEFAULT 0,
      createdAt       TEXT,
      webhook         TEXT,
      managedBy       TEXT,
      anchorName      TEXT,
      rollingUpload   INTEGER NOT NULL DEFAULT 0,
      rollingEffective INTEGER,
      streamUpload    INTEGER NOT NULL DEFAULT 0,
      streamUploadSpool INTEGER NOT NULL DEFAULT 1,
      zeroDiskDelivery TEXT,
      outputFormat    TEXT NOT NULL DEFAULT 'original'
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS merge_jobs (
      id        TEXT PRIMARY KEY,
      taskId    INTEGER NOT NULL,
      state     TEXT NOT NULL DEFAULT 'running',
      sessions  TEXT,
      mp4       TEXT,
      xml       TEXT,
      error     TEXT,
      createdAt TEXT
    );
  `);
  assertTableColumns(db, "tasks", TASK_COLUMNS);
  markFreshDbVersion(db);
}

/** Open the database at `path` and create the first schema. */
export function openDb(path?: string): DatabaseSync {
  const p = resolveDbPath(path);
  if (p !== ":memory:") {
    const dir = dirname(p);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(p);
  db.exec("PRAGMA busy_timeout = 5000");
  ensureSchema(db, p);
  if (p !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    } catch { /* read-only media / memory DB: leave the current mode */ }
  }
  return db;
}
