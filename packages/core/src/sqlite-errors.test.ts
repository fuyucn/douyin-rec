/**
 * sqlite-errors.test.ts — 错误归类的形状钉死用例。
 *
 * 背景（issue #742）：主控在 bind mount 上的 WAL 库遇到 `SQLITE_IOERR` 后无法自愈，
 * 值班需要一眼分清「库拿不到（503）」与「库坏了（500 损坏）」「被锁（500 锁定）」。
 * 这里把 Node 24 `node:sqlite` 实测的错误形状（`code/errcode/errstr`）钉死，
 * 防止以后换 Node 版本或改判定时把 IO 故障误判成别的东西、或反过来把约束错误误判成 IO。
 */
import { describe, it, expect } from "vitest";
import { classifySqliteError, dbPathMissing, isSqliteIoError, sqliteBaseCode, sqliteErrorTag, sqliteErrorText } from "./sqlite-errors.js";

/** Node 24 `node:sqlite` 抛出的真实形状：code + errcode + errstr（message 同名）。 */
function sqliteError(errcode: number, errstr: string): Error {
  const e = new Error(errstr) as Error & { code: string; errcode: number; errstr: string };
  e.code = "ERR_SQLITE_ERROR";
  e.errcode = errcode;
  e.errstr = errstr;
  return e;
}

describe("sqliteBaseCode", () => {
  it("取主码（扩展码取低 8 位） | 没有 errcode 时返回 undefined（不瞎猜）", async () => {
  await (() => {
    expect(sqliteBaseCode(sqliteError(10, "disk I/O error"))).toBe(10);
    // SQLITE_IOERR_READ = 10 | (1<<8) = 266；SQLITE_IOERR_FSYNC = 1034
    expect(sqliteBaseCode(sqliteError(266, "disk I/O error"))).toBe(10);
    expect(sqliteBaseCode(sqliteError(1034, "disk I/O error"))).toBe(10);
  })();
  await (() => {
    expect(sqliteBaseCode(new Error("disk I/O error"))).toBeUndefined();
    expect(sqliteBaseCode({ errcode: "10" })).toBeUndefined();
    expect(sqliteBaseCode(null)).toBeUndefined();
  })();
}, 10000);
});

describe("sqliteErrorText", () => {
  it("errstr 优先，其次 message", () => {
    expect(sqliteErrorText(sqliteError(10, "disk I/O error"))).toBe("disk I/O error");
    expect(sqliteErrorText({ message: "disk I/O error" })).toBe("disk I/O error");
    expect(sqliteErrorText({ errstr: "server died", message: "boom" })).toBe("server died");
    expect(sqliteErrorText(new Error("x"))).toBe("x");
    expect(sqliteErrorText(undefined)).toBe("");
  });
});

describe("classifySqliteError", () => {
  it("IO 类：IOERR（含扩展码）/ CANTOPEN / READONLY | 锁类 / 损坏类分开（都不该回 503-IO）", async () => {
  await (() => {
    expect(classifySqliteError(sqliteError(10, "disk I/O error"))).toBe("io");
    expect(classifySqliteError(sqliteError(266, "disk I/O error"))).toBe("io");
    expect(classifySqliteError(sqliteError(14, "unable to open database file"))).toBe("io");
    expect(classifySqliteError(sqliteError(8, "attempt to write a readonly database"))).toBe("io");
  })();
  await (() => {
    expect(classifySqliteError(sqliteError(5, "database is locked"))).toBe("locked");
    expect(classifySqliteError(sqliteError(6, "database table is locked"))).toBe("locked");
    expect(classifySqliteError(sqliteError(11, "database disk image is malformed"))).toBe("corrupt");
    expect(classifySqliteError(sqliteError(26, "file is not a database"))).toBe("corrupt");
  })();
}, 10000);

  it("其它 SQLite 错误（约束/语法等）不算 IO | 只有文案时按原文归类（某些路径没有 errcode）", async () => {
  await (() => {
    expect(classifySqliteError(sqliteError(19, "constraint failed"))).toBe("other");
    expect(classifySqliteError(sqliteError(1, "SQL logic error"))).toBe("other");
    expect(classifySqliteError(new TypeError("x is not a function"))).toBe("other");
    expect(classifySqliteError(undefined)).toBe("other");
  })();
  await (() => {
    expect(classifySqliteError(new Error("disk I/O error"))).toBe("io");
    expect(classifySqliteError(new Error("unable to open database file"))).toBe("io");
    expect(classifySqliteError(new Error("database is locked"))).toBe("locked");
    expect(classifySqliteError(new Error("database disk image is malformed"))).toBe("corrupt");
    expect(classifySqliteError(new Error("别的问题"))).toBe("other");
  })();
}, 10000);

  it("isSqliteIoError 只认 IO（corrupt/locked 必须是 false）", () => {
    expect(isSqliteIoError(sqliteError(10, "disk I/O error"))).toBe(true);
    expect(isSqliteIoError(sqliteError(14, "unable to open database file"))).toBe(true);
    expect(isSqliteIoError(sqliteError(11, "database disk image is malformed"))).toBe(false);
    expect(isSqliteIoError(sqliteError(5, "database is locked"))).toBe(false);
    expect(isSqliteIoError(new Error("普通错误"))).toBe(false);
  });
});

describe("sqliteErrorTag", () => {
  it("有 code/errcode → 带码标签；缺任何一项都不产出假标签", () => {
    expect(sqliteErrorTag(sqliteError(10, "disk I/O error"))).toBe("[ERR_SQLITE_ERROR/errcode=10]");
    expect(sqliteErrorTag(sqliteError(266, "disk I/O error"))).toBe("[ERR_SQLITE_ERROR/errcode=266]");
    // 只有文案（无 code/errcode）→ 空串，不能拼成 [ERR_SQLITE/errcode=undefined]
    expect(sqliteErrorTag(new Error("disk I/O error"))).toBe("");
    expect(sqliteErrorTag({ code: "ERR_SQLITE_ERROR" })).toBe("[ERR_SQLITE_ERROR]");
    expect(sqliteErrorTag(undefined)).toBe("");
  });
});

describe("文件系统层错误与存在性判定", () => {
  it("权限 / 只读挂载 / 磁盘故障也归 io（否则只会回 500 且没有挂载提示） | readonly 文案只认 SQLite 原话（不把任何含 readonly 的字串判成 IO）", async () => {
  await (() => {
    for (const code of ["EACCES", "EPERM", "EROFS", "EIO", "ENOSPC", "EDQUOT", "ESTALE"]) {
      expect(classifySqliteError({ code })).toBe("io");
    }
    // 无关的 fs 码不算 io
    expect(classifySqliteError({ code: "ENOENT" })).toBe("other");
  })();
  await (() => {
    expect(classifySqliteError(new Error("attempt to write a readonly database"))).toBe("io");
    expect(classifySqliteError(new Error("config is readonly, ignored"))).toBe("other");
  })();
}, 10000);

  it("dbPathMissing：ENOENT/ENOTDIR = 不存在；存在 = false；其它 stat 失败上抛", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const os = require("node:os") as typeof import("node:os");
    const path = require("node:path") as typeof import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbpath-"));
    const file = path.join(dir, "a.db");
    fs.writeFileSync(file, "");
    expect(dbPathMissing(path.join(dir, "missing.db"))).toBe(true);
    expect(dbPathMissing(path.join(file, "child.db"))).toBe(true);   // ENOTDIR
    expect(dbPathMissing(file)).toBe(false);
  });
});

