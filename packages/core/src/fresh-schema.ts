import type { DatabaseSync } from "node:sqlite";

/** The first and only schema generation. Older databases are refused, not migrated. */
export const FRESH_DB_VERSION = 1;

type Row = Record<string, unknown>;

function versionOf(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as Row | undefined)?.user_version ?? 0);
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>)
    .map((row) => String(row.name ?? ""));
}

export function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
}

/**
 * Refuse anything that is not a fresh database. Version 0 is allowed only while the
 * current schema is being created; callers must validate table shapes before writing.
 */
export function assertFreshDbVersion(db: DatabaseSync, path: string): void {
  const version = versionOf(db);
  if (version === FRESH_DB_VERSION) return;
  if (version === 0) {
    const hasUserTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
    ).get() !== undefined;
    if (!hasUserTable) return;
    throw new Error(
      `[db] incompatible database at ${path}: user_version=0 but tables already exist. ` +
        "This release only creates a fresh database; it will not adopt or relabel an unversioned old one. " +
        "Back up and move the old DB aside, start a fresh instance, then import selected rows with the documented agent procedure.",
    );
  }
  throw new Error(
    `[db] incompatible database at ${path}: user_version=${version}, expected ${FRESH_DB_VERSION}. ` +
      "This release does not migrate old databases. Back up and move the old DB aside, start a fresh instance, " +
      "then import selected rows with the documented agent procedure.",
  );
}

/** Mark the schema as the first generation after all current tables for this module exist. */
export function markFreshDbVersion(db: DatabaseSync): void {
  db.exec(`PRAGMA user_version=${FRESH_DB_VERSION}`);
}

/**
 * Serialize fresh-schema creation: version check, module DDL and version marker run under one
 * `BEGIN IMMEDIATE`, so two first opens cannot race a version-0 empty read into a false rejection.
 * `init` must only create/validate tables; it runs inside the transaction.
 */
export function initFreshDb(db: DatabaseSync, path: string, init: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    assertFreshDbVersion(db, path);
    init();
    markFreshDbVersion(db);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
}

/** Refuse an existing table whose primary key order differs from the current schema. */
export function assertTablePrimaryKey(db: DatabaseSync, table: string, expected: readonly string[]): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown; pk?: unknown }>;
  if (rows.length === 0) throw new Error(`[db] incompatible database: table ${table} is missing`);
  const actual = rows
    .filter((row) => Number(row.pk ?? 0) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => String(row.name ?? ""));
  if (actual.join(",") !== expected.join(",")) {
    throw new Error(
      `[db] incompatible database: table ${table} primary key is (${actual.join(", ")}), expected (${expected.join(", ")}). ` +
        "This release requires a fresh database; it will not rebuild tables.",
    );
  }
}

/** Fail closed when an existing table has an older shape. Missing names are all reported. */
export function assertTableColumns(db: DatabaseSync, table: string, required: readonly string[]): void {
  const columns = tableColumns(db, table);
  if (columns.length === 0) throw new Error(`[db] incompatible database: table ${table} is missing`);
  const missing = required.filter((column) => !columns.includes(column));
  if (missing.length > 0) {
    throw new Error(
      `[db] incompatible database: table ${table} is missing ${missing.join(", ")}. ` +
        "This release requires a fresh database; it will not add or rename columns.",
    );
  }
}
