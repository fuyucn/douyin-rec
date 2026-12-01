import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DREC_DB_NAME = "drec.db";
const MARKER = "drec_unified_database_v1";

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function nodeDbPath(dataRoot: string): string {
  return join(dataRoot, "db", DREC_DB_NAME);
}

export function migrateNodeDatabase(path: string): void {
  if (path === ":memory:") return;
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()
      && db.prepare("SELECT 1 FROM settings WHERE key=?").get(MARKER)) return;
    const target = statSync(path);
    const sources = ["drec-control.db", "proc-queue.db", "notify-outbox.db"]
      .map((name) => join(dirname(path), name))
      .filter((source) => {
        if (!existsSync(source)) return false;
        const candidate = statSync(source);
        return candidate.dev !== target.dev || candidate.ino !== target.ino;
      });
    const attached: string[] = [];
    for (const [index, source] of sources.entries()) {
      if (!statSync(source).isFile()) throw new Error("Legacy database is not a regular file");
      const alias = `legacy_${index}`;
      db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(resolve(source));
      attached.push(alias);
    }
    db.exec("BEGIN IMMEDIATE");
    const hasSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
    if (hasSettings && db.prepare("SELECT 1 FROM settings WHERE key=?").get(MARKER)) {
      db.exec("COMMIT");
      return;
    }
    for (const schema of ["main", ...attached]) {
      for (const name of ["proc_runner_lease", "proc_upload_slot"]) {
        if (db.prepare("SELECT 1 FROM " + schema + ".sqlite_master WHERE type='table' AND name=?").get(name)
          && db.prepare("SELECT 1 FROM " + schema + "." + quoted(name) + " WHERE expiresAt > ? LIMIT 1").get(Date.now())) {
          throw new Error("Legacy upload or queue lease is active; stop old consumers before migration");
        }
      }
    }
    let queueVersion = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    for (const alias of attached) {
      const tables = db.prepare(`SELECT name, sql FROM ${alias}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string; sql: string }>;
      for (const table of tables) {
        if (db.prepare("SELECT 1 FROM main.sqlite_master WHERE name=?").get(table.name)) {
          throw new Error("Unified database table collision; refusing to overwrite");
        }
        db.exec(table.sql);
        db.exec(`INSERT INTO main.${quoted(table.name)} SELECT * FROM ${alias}.${quoted(table.name)}`);
      }
      const objects = db.prepare(`SELECT name, sql FROM ${alias}.sqlite_master WHERE type IN ('index','trigger','view') AND sql IS NOT NULL`).all() as Array<{ name: string; sql: string }>;
      for (const object of objects) {
        if (db.prepare("SELECT 1 FROM main.sqlite_master WHERE name=?").get(object.name)) {
          throw new Error("Unified database schema collision; refusing to overwrite");
        }
        db.exec(object.sql);
      }
      if (db.prepare(`SELECT 1 FROM ${alias}.sqlite_master WHERE name='sqlite_sequence'`).get()) {
        const rows = db.prepare(`SELECT name, seq FROM ${alias}.sqlite_sequence`).all() as Array<{ name: string; seq: number }>;
        for (const row of rows) {
          if (!tables.some((table) => table.name === row.name)) continue;
          const current = db.prepare("SELECT seq FROM main.sqlite_sequence WHERE name=?").get(row.name) as { seq: number } | undefined;
          db.prepare("DELETE FROM main.sqlite_sequence WHERE name=?").run(row.name);
          db.prepare("INSERT INTO main.sqlite_sequence(name,seq) VALUES (?,?)").run(row.name, Math.max(current?.seq ?? 0, row.seq));
        }
      }
      if (tables.some((table) => table.name === "proc_jobs")) {
        queueVersion = Number((db.prepare(`PRAGMA ${alias}.user_version`).get() as { user_version: number }).user_version);
      }
    }
    db.exec(`PRAGMA user_version=${queueVersion}`);
    db.exec("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(MARKER, "1");
    const checks = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (checks.some((row) => row.integrity_check !== "ok")) throw new Error("Unified database integrity check failed");
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}
