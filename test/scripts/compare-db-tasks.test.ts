import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "..", "..", "scripts", "compare-db-tasks.mjs");

const COLUMNS = [
  "streamUpload",
  "streamUploadSpool",
  "rollingUpload",
  "zeroDiskDelivery",
  "outputFormat",
  "danmu",
  "useCookie",
  "enabled",
  "segmentSec",
  "scheduleStart",
  "scheduleEnd",
];

type Row = Record<string, unknown>;

/** 只建 tasks 表（含比对列），不依赖生产 schema。 */
function makeDb(path: string, rows: Row[], columns: string[] = COLUMNS): void {
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE tasks (id INTEGER PRIMARY KEY, ${columns
      .map((c) => `${c} ${c === "streamUpload" || c === "danmu" ? "INTEGER" : "TEXT"}`)
      .join(", ")})`,
  );
  for (const row of rows) {
    db.prepare(
      `INSERT INTO tasks (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`,
    ).run(row.id as number, ...columns.map((c) => row[c] ?? null));
  }
  db.close();
}

function baseRow(id: number): Row {
  return {
    id,
    streamUpload: 1,
    streamUploadSpool: 1,
    rollingUpload: 0,
    zeroDiskDelivery: null,
    outputFormat: "original",
    danmu: 1,
    useCookie: 1,
    enabled: 1,
    segmentSec: 3600,
    scheduleStart: null,
    scheduleEnd: null,
  };
}

function run(oldPath: string, newPath: string, extra: string[] = []) {
  return spawnSync(process.execPath, [script, "--old", oldPath, "--new", newPath, ...extra], {
    encoding: "utf8",
  });
}

let dir: string;
let oldPath: string;
let newPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "drec-compare-"));
  oldPath = join(dir, "old.db");
  newPath = join(dir, "new.db");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("scripts/compare-db-tasks.mjs", () => {
  it("两库一致时退出 0", () => {
    makeDb(oldPath, [baseRow(61), baseRow(71)]);
    makeDb(newPath, [baseRow(61), baseRow(71)]);
    const out = run(oldPath, newPath);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("任务表一致");
  });

  it("上传模式列被清零时退出 1，并指出 task id 与列名（默认不打印值）", () => {
    makeDb(oldPath, [baseRow(61)]);
    makeDb(newPath, [{ ...baseRow(61), streamUpload: 0 }]);
    const out = run(oldPath, newPath);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("task 61 streamUpload");
    expect(out.stdout).not.toContain("1 -> 0");
    expect(out.stdout).toContain("禁止继续");
  });

  it("--show-values 才打印列值", () => {
    makeDb(oldPath, [baseRow(61)]);
    makeDb(newPath, [{ ...baseRow(61), streamUpload: 0 }]);
    const out = run(oldPath, newPath, ["--show-values"]);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("1 -> 0");
  });

  it("新库整行丢失时退出 1", () => {
    makeDb(oldPath, [baseRow(61), baseRow(71)]);
    makeDb(newPath, [baseRow(61)]);
    const out = run(oldPath, newPath);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("新库缺少任务: 71");
  });

  it("新库多出任务时退出 1", () => {
    makeDb(oldPath, [baseRow(61)]);
    makeDb(newPath, [baseRow(61), baseRow(99)]);
    const out = run(oldPath, newPath);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("新库多出任务: 99");
  });

  it("比对列在一侧缺失时退出 2，不假装通过", () => {
    const narrow = COLUMNS.filter((c) => c !== "streamUpload");
    makeDb(oldPath, [{ ...baseRow(61) }], narrow);
    makeDb(newPath, [baseRow(61)]);
    const out = run(oldPath, newPath);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("streamUpload");
  });

  it("只比对指定列时忽略其它列差异", () => {
    makeDb(oldPath, [baseRow(61)]);
    makeDb(newPath, [{ ...baseRow(61), streamUpload: 0, danmu: 0 }]);
    const out = run(oldPath, newPath, ["--columns", "danmu"]);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("task 61 danmu");
    expect(out.stdout).not.toContain("streamUpload");
  });

  it("参数缺失或文件不存在时退出 2", () => {
    const out = spawnSync(process.execPath, [script, "--old", oldPath], { encoding: "utf8" });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("用法");

    const missing = run(join(dir, "nope.db"), newPath);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("无法打开");
  });
});
