import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRESH_DB_VERSION, assertFreshDbVersion, assertTableColumns, assertTablePrimaryKey, markFreshDbVersion, tableExists } from "./fresh-schema.js";

const db = (): DatabaseSync => new DatabaseSync(join(mkdtempSync(join(tmpdir(), "fresh-schema-")), "drec.db"));

describe("fresh database contract", () => {
  it("accepts version 0 while creating, marks version 1, and accepts it afterwards", () => {
    const d = db();
    const path = join(mkdtempSync(join(tmpdir(), "fresh-schema-path-")), "drec.db");
    expect(() => assertFreshDbVersion(d, path)).not.toThrow();
    d.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY)");
    markFreshDbVersion(d);
    expect((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(FRESH_DB_VERSION);
    expect(() => assertFreshDbVersion(d, path)).not.toThrow();
    d.close();
  });

  it("does not adopt a populated database that has no version marker", () => {
    const d = db();
    d.exec("CREATE TABLE settings(key TEXT PRIMARY KEY)");
    expect(() => assertFreshDbVersion(d, "/data/drec.db"))
      .toThrow(/user_version=0 but tables already exist.*will not adopt or relabel/s);
    d.close();
  });

  it("refuses an older user_version instead of migrating it", () => {
    const d = db();
    d.exec("PRAGMA user_version=6");
    expect(() => assertFreshDbVersion(d, "/data/drec.db"))
      .toThrow(/user_version=6, expected 1.*does not migrate old databases/s);
    expect((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(6);
    d.close();
  });

  it("refuses an old table shape and reports every missing column", () => {
    const d = db();
    d.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY, room TEXT)");
    expect(() => assertTableColumns(d, "tasks", ["id", "room", "enabled"])).toThrow(/tasks is missing enabled/);
    expect(() => assertTableColumns(d, "missing_table", ["id"])).toThrow(/table missing_table is missing/);
    expect(tableExists(d, "tasks")).toBe(true);
    expect(tableExists(d, "missing_table")).toBe(false);
    expect(() => assertTablePrimaryKey(d, "tasks", ["id"])).not.toThrow();
    expect(() => assertTablePrimaryKey(d, "tasks", ["room"])).toThrow(/primary key is \(id\), expected \(room\)/);
    d.close();
  });
});
