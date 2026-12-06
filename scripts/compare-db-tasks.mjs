#!/usr/bin/env node
/**
 * 换库（plans/063 第一代 schema）后逐列比对任务表：只读，不改任何库。
 *
 * 背景（issue #804）：手工导入漏列时，任务的上传模式列会被静默清零——直播直传
 * (`streamUpload`) 全关却没有任何报错，线上只表现为「所有房间突然改回合并上传」。
 * 因此每次导入完成后必须跑本脚本：任何一列与旧库不同即退出 1。
 *
 * 用法：
 *   node scripts/compare-db-tasks.mjs --old <旧库> --new <新库>
 *   node scripts/compare-db-tasks.mjs --old <旧库> --new <新库> --columns streamUpload,danmu
 *   node scripts/compare-db-tasks.mjs --old <旧库> --new <新库> --show-values
 *
 * 退出码：0 相等 / 1 有差异 / 2 参数或库结构错误。
 * 输出只带任务 id 与列名，不带房间号、主播名或凭证；`--show-values` 才会打印列值
 * （上传模式类列是布尔/小整数，仍不含可识别信息）。
 */
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

/** 迁移必须保留的任务列：少一列就是行为漂移（上传模式、弹幕、Cookie、调度、分段、输出）。 */
export const DEFAULT_COLUMNS = [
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

/**
 * `--show-values` 只对这些列打印值：布尔/枚举/小整数/时间戳，不含房间、主播、凭证或投递元数据。
 * 其它列（尤其 `zeroDiskDelivery` 内嵌 accountKey/credentialPath/tag/desc）一律显示「值已隐藏」，
 * 避免把凭据或主播专属文案写进日志。
 */
const SHOWABLE_COLUMNS = new Set([
  "streamUpload",
  "streamUploadSpool",
  "rollingUpload",
  "danmu",
  "useCookie",
  "enabled",
  "segmentSec",
  "outputFormat",
  "scheduleStart",
  "scheduleEnd",
]);

const usage = `用法: node scripts/compare-db-tasks.mjs --old <旧库> --new <新库> [--columns a,b] [--show-values]`;

function parseArgs(argv) {
  const opts = { old: null, dbNew: null, columns: DEFAULT_COLUMNS, showValues: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--old" || arg === "--new" || arg === "--columns") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} 需要一个值`);
      i += 1;
      if (arg === "--old") opts.old = value;
      else if (arg === "--new") opts.dbNew = value;
      else opts.columns = value.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--show-values") {
      opts.showValues = true;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(usage);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.old || !opts.dbNew) throw new Error(usage);
  if (opts.columns.length === 0) throw new Error("--columns 不能为空");
  return opts;
}

function openReadOnly(path, label) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (err) {
    throw new Error(`无法打开${label}库: ${path}（${err instanceof Error ? err.message : String(err)}）`);
  }
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'")
    .get();
  if (!table) {
    db.close();
    throw new Error(`${label} 库没有 tasks 表: ${path}`);
  }
  const present = new Map(
    db.prepare("PRAGMA table_info(tasks)").all().map((c) => [String(c.name), true]),
  );
  return { db, present };
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return String(a) === String(b);
}

function formatValue(v) {
  return v === null || v === undefined ? "NULL" : String(v);
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  let oldDb;
  let newDb;
  try {
    oldDb = openReadOnly(opts.old, "旧");
    newDb = openReadOnly(opts.dbNew, "新");
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  try {
    if (!oldDb.present.has("id") || !newDb.present.has("id")) {
      console.error("tasks 表缺少 id 列，无法按任务比对");
      return 2;
    }
    const missingColumns = opts.columns.filter(
      (c) => !oldDb.present.has(c) || !newDb.present.has(c),
    );
    if (missingColumns.length > 0) {
      console.error(
        `列在两库中不都存在，无法比对: ${missingColumns.join(", ")}（旧库缺 [${missingColumns
          .filter((c) => !oldDb.present.has(c))
          .join(", ")}]，新库缺 [${missingColumns.filter((c) => !newDb.present.has(c)).join(", ")}]）`,
      );
      return 2;
    }

    const select = `id, ${opts.columns.join(", ")}`;
    const rowsOf = (handle) =>
      new Map(handle.db.prepare(`SELECT ${select} FROM tasks`).all().map((r) => [String(r.id), r]));
    const oldRows = rowsOf(oldDb);
    const newRows = rowsOf(newDb);

    const missing = [...oldRows.keys()].filter((id) => !newRows.has(id));
    const extra = [...newRows.keys()].filter((id) => !oldRows.has(id));
    const diffs = [];
    for (const [id, oldRow] of oldRows) {
      const newRow = newRows.get(id);
      if (!newRow) continue;
      for (const column of opts.columns) {
        if (valuesEqual(oldRow[column], newRow[column])) continue;
        diffs.push({ id, column, oldValue: oldRow[column], newValue: newRow[column] });
      }
    }

    const ids = (list) => list.sort((a, b) => Number(a) - Number(b)).join(", ");
    console.log(`旧库任务 ${oldRows.size} 个，新库任务 ${newRows.size} 个`);
    console.log(`比对列: ${opts.columns.join(", ")}`);
    if (missing.length > 0) console.log(`新库缺少任务: ${ids(missing)}`);
    if (extra.length > 0) console.log(`新库多出任务: ${ids(extra)}`);
    if (diffs.length > 0) {
      console.log(`列差异 ${diffs.length} 处:`);
      for (const d of diffs) {
        const values = !opts.showValues
          ? ""
          : SHOWABLE_COLUMNS.has(d.column)
            ? ` ${formatValue(d.oldValue)} -> ${formatValue(d.newValue)}`
            : " (值已隐藏)";
        console.log(`  task ${d.id} ${d.column}${values}`);
      }
    }

    if (missing.length > 0 || extra.length > 0 || diffs.length > 0) {
      console.log("结论: 新库与旧库不一致，禁止继续（迁移漏字段会让上传模式静默改变）");
      return 1;
    }
    console.log("结论: 任务表一致");
    return 0;
  } catch (err) {
    // 结构缺失、行扫描失败或库损坏都归“检查未完成”，不能混入“有差异”的 1。
    console.error(`扫描任务表失败: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  } finally {
    oldDb.db.close();
    newDb.db.close();
  }
}

/**
 * 仅在被直接调用时执行。`import.meta.url === file://${argv[1]}` 会在含空格/中文的路径、
 * 或经符号链接启动时判定失败 → 脚本静默不比对、退出 0，正是门禁最怕的假通过。
 */
function invokedDirectly() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main(process.argv.slice(2));
}
