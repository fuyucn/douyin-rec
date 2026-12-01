/** issue #158:applyTimezoneFromDb 无库时保留继承 TZ;dbPathForDataRoot 指向 <dataRoot>/db。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyTimezoneFromDb, dbPathForDataRoot } from "../../packages/app/src/timezone.js";

const orig = process.env.TZ;
afterEach(() => vi.unstubAllEnvs());
afterEach(() => { if (orig === undefined) delete process.env.TZ; else process.env.TZ = orig; });

describe("applyTimezoneFromDb 无库(issue #158)", () => {
  it("库不存在 + 继承了有效 TZ → 保留,不覆盖成北京", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(applyTimezoneFromDb(join(mkdtempSync(join(tmpdir(), "tzdb-")), "none.db"))).toBe("America/Los_Angeles");
    expect(process.env.TZ).toBe("America/Los_Angeles");
  });
  it("库不存在 + 无继承 TZ → 缺省北京", () => {
    delete process.env.TZ;
    expect(applyTimezoneFromDb(join(mkdtempSync(join(tmpdir(), "tzdb-")), "none.db"))).toBe("Asia/Shanghai");
  });
  it("dbPathForDataRoot = <dataRoot>/db/drec.db", () => {
    vi.stubEnv("DOUYIN_REC_DB", undefined);
    expect(dbPathForDataRoot("/r")).toBe(join("/r", "db", "drec.db"));
  });
  it("uses the custom node database for hidden-command timezone reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "tz-custom-"));
    const path = join(dir, "custom.db");
    try {
      const db = new DatabaseSync(path);
      try { db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES ('timezone','UTC');"); } finally { db.close(); }
      vi.stubEnv("DOUYIN_REC_DB", path);
      expect(dbPathForDataRoot(dir)).toBe(path);
      expect(applyTimezoneFromDb(dbPathForDataRoot(dir))).toBe("UTC");
      expect(existsSync(join(dir, "db"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not migrate a missing destination while reading timezone", () => {
    const dir = mkdtempSync(join(tmpdir(), "tz-no-migrate-"));
    try {
      const db = new DatabaseSync(join(dir, "drec-control.db"));
      try { db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)"); } finally { db.close(); }
      applyTimezoneFromDb(join(dir, "drec.db"));
      expect(existsSync(join(dir, "drec.db"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
