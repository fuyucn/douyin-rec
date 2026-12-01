/**
 * 0 落盘上传结果回写 hub 台账(plans/039)。
 *
 * 为什么需要:0 落盘不产录像文件,正常管线(扫描→选优→合并→上传)无对象可跑,
 * 房间会永远停在台账里没有结果。这里直接把「上传结果」写成终态。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zeroDiskStreamKey } from "@drec/core";
import { recordStreamUpload, recordZeroDiskReceipt } from "./stream-upload-ledger.js";
import { SyncLedger } from "./ledger.js";

const KEY = "douyin:12345:2026-10-18";
let dir: string;
let db: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "su-ledger-")); db = join(dir, "x-sync.db"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("recordStreamUpload", () => {
  it("新 job:建 pending 后直接落到 done 并带上 BV", () => {
    const r = recordStreamUpload({ syncDbPath: db, streamKey: KEY, bvid: "BILIfake1", parts: 3 });
    expect(r.ok).toBe(true);
    expect(r.bvid).toBe("BILIfake1");
    expect(r.alreadyTerminal).toBe(false);
    const l = new SyncLedger(db);
    const job = l.get(KEY);
    expect(job?.state).toBe("done");
    expect(job?.bv).toBe("BILIfake1");
    l.close();
  });

  it("重复写入幂等:不重复建 job、不覆盖已有终态", () => {
    recordStreamUpload({ syncDbPath: db, streamKey: KEY, bvid: "BILIfake1", parts: 3 });
    const r2 = recordStreamUpload({ syncDbPath: db, streamKey: KEY, bvid: "BILIfake1", parts: 5 });
    expect(r2.ok).toBe(true);
    expect(r2.alreadyTerminal).toBe(true);      // 已知是终态
    const l = new SyncLedger(db);
    // 第一个 BV 不被第二次写入覆盖(B 站无删稿,覆盖会指向一个不存在的稿件)。
    expect(l.get(KEY)?.bv).toBe("BILIfake1");
    expect(l.get(KEY)?.state).toBe("done");
    l.close();
  });

  it("returns failure without throwing when the database parent is a regular file", () => {
    writeFileSync(join(dir, "nope"), "not a directory");
    const r = recordStreamUpload({ syncDbPath: join(dir, "nope", "x-sync.db"), streamKey: KEY, bvid: "BILIfake1", parts: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
});

describe("zeroDiskStreamKey (issue #324)", () => {
  it("uses the stream start in the given zone and a suffix clustering never produces", () => {
    const start = Date.UTC(2026, 9, 18, 23, 47); // 07:47 next day in Shanghai
    expect(zeroDiskStreamKey("douyin", "12345", start, "Asia/Shanghai")).toBe("douyin:12345:2026-10-19_0747-zd");
    expect(zeroDiskStreamKey("douyin", "12345", start, "UTC")).toBe("douyin:12345:2026-10-18_2347-zd");
  });

  it("stores the start time on the job so later clustering compares real starts", () => {
    const key = zeroDiskStreamKey("douyin", "12345", 1_000_000);
    recordStreamUpload({ syncDbPath: db, streamKey: key, bvid: "BILIfake1", parts: 1, startMs: 1_000_000 });
    const l = new SyncLedger(db);
    expect(l.get(key)?.startMs).toBe(1_000_000);
    l.close();
  });
});

describe("recordZeroDiskReceipt (issue #324)", () => {
  const legacy = { v: 1 as const, id: "douyin:12345:9", platform: "douyin", roomSlug: "12345", streamKey: KEY, bvid: "BILIfake1", parts: 2, atMs: Date.UTC(2026, 9, 18, 12, 0) };
  it("legacy receipt already recorded under its bare key is not recorded a second time", () => {
    recordStreamUpload({ syncDbPath: db, streamKey: KEY, bvid: "BILIfake1", parts: 2 });
    const r = recordZeroDiskReceipt(db, legacy);
    expect(r).toMatchObject({ ok: true, alreadyTerminal: true });
    const l = new SyncLedger(db);
    expect(l.get(zeroDiskStreamKey("douyin", "12345", legacy.atMs))).toBeNull();
    l.close();
  });
  it("legacy receipt not yet recorded lands under the -zd key with the completion time as start", () => {
    expect(recordZeroDiskReceipt(db, legacy).ok).toBe(true);
    const l = new SyncLedger(db);
    expect(l.get(KEY)).toBeNull();
    const job = l.get(zeroDiskStreamKey("douyin", "12345", legacy.atMs));
    expect(job).toMatchObject({ state: "done", bv: "BILIfake1" });
    l.close();
  });
  it("a current receipt keeps its own key and start time", () => {
    const key = zeroDiskStreamKey("douyin", "12345", 5_000_000);
    expect(recordZeroDiskReceipt(db, { ...legacy, streamKey: key, startMs: 5_000_000 }).ok).toBe(true);
    const l = new SyncLedger(db);
    expect(l.get(key)).toMatchObject({ state: "done", bv: "BILIfake1" });
    l.close();
  });
});
