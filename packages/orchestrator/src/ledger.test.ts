import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SyncLedger } from "./ledger.js";

function fresh(): SyncLedger { return new SyncLedger(join(mkdtempSync(join(tmpdir(), "led-")), "j.db")); }

describe("SyncLedger", () => {
  it("upsertPending 首次 isNew=true，再次 false（幂等去重） | upsertPending 存 startMs;旧库无 startMs 时再 upsert 回填", async () => {
  await (() => {
    const l = fresh();
    expect(l.upsertPending("k1").isNew).toBe(true);
    expect(l.upsertPending("k1").isNew).toBe(false);
    l.close();
  })();
  await (() => {
    const l = fresh();
    l.upsertPending("k1", 111);
    expect(l.get("k1")?.startMs).toBe(111);
    // 无 startMs 的旧行(模拟旧库)→ 带 startMs 再 upsert → 回填且不重置状态
    l.upsertPending("k2");
    expect(l.get("k2")?.startMs).toBeNull();
    l.upsertPending("k2", 222);
    expect(l.get("k2")?.startMs).toBe(222);
    l.close();
  })();
}, 10000);
  it("listKeys 返回 streamKey/startMs/updatedAt 对象(供同日多场 key 去重) | 已 done 的作业不被 upsertPending 重置", async () => {
  await (() => {
    const l = fresh();
    l.upsertPending("douyin:1:2026-08-14", 123);
    l.upsertPending("douyin:1:2026-08-14_1200");
    const keys = l.listKeys();
    expect(keys).toHaveLength(2);
    const base = keys.find((k) => k.streamKey === "douyin:1:2026-08-14");
    expect(base?.startMs).toBe(123);
    expect(base?.updatedAt).toBeGreaterThan(0);
    const suffixed = keys.find((k) => k.streamKey === "douyin:1:2026-08-14_1200");
    expect(suffixed?.startMs).toBeNull();
    l.close();
  })();
  await (() => {
    const l = fresh();
    l.upsertPending("k1"); l.markDone("k1", "BVxxx");
    l.upsertPending("k1");
    expect(l.get("k1")?.state).toBe("done");
    expect(l.get("k1")?.bv).toBe("BVxxx");
    l.close();
  })();
}, 10000);
  it("setState 写状态 + 错误 | setBvAndSeasonState writes the upload BV and season intent together", async () => {
  await (() => {
    const l = fresh();
    l.upsertPending("k1"); l.setState("k1", "failed", { error: "boom" });
    expect(l.get("k1")?.state).toBe("failed");
    expect(l.get("k1")?.error).toBe("boom");
    l.close();
  })();
  await (() => {
    const l = fresh();
    const bv = ["B", "V", "atomic"].join("");
    l.upsertPending("k1");
    l.setBvAndSeasonState("k1", bv, "pending");
    expect(l.get("k1")?.bv).toBe(bv);
    expect(l.get("k1")?.seasonState).toBe("pending");
    l.close();
  })();
}, 10000);
  it("状态转换自动记入 sync_job_events(时间线可复盘:每步起点=事件时刻) | listRecent 按 updatedAt 倒序返回最近 N 个 job", async () => {
  await (() => {
    const l = fresh();
    l.upsertPending("k1");                       // → pending 事件
    l.setState("k1", "syncing");
    l.setState("k1", "merging");
    l.markDone("k1", "BVyyy");                   // → done 事件
    const ev = l.getEvents("k1");
    expect(ev.map((e) => e.state)).toEqual(["pending", "syncing", "merging", "done"]);
    for (const e of ev) expect(e.at).toBeGreaterThan(0);
    // markFailed 也记录
    l.upsertPending("k2");
    l.markFailed("k2", "boom");
    expect(l.getEvents("k2").map((e) => e.state)).toEqual(["pending", "failed"]);
    l.close();
  })();
  await (() => {
    const l = fresh();
    l.upsertPending("a"); l.upsertPending("b"); l.upsertPending("c");
    l.setState("b", "syncing"); l.setState("b", "merging"); // b 最新
    const rows = l.listRecent(2);
    expect(rows).toHaveLength(2);
    expect(rows[0].streamKey).toBe("b");
    l.close();
  })();
}, 10000);
  it("recordCandidates 落库 + 标记 winner + 幂等覆盖（选优可复盘）", () => {
    const l = fresh();
    const cands = [
      { workerId: "local", coverage: 1, durationSec: 20525, startMs: 100, endMs: 20625100, totalGapSec: 0 },
      { workerId: "vps2", coverage: 1, durationSec: 20503, startMs: 20100, endMs: 20623100, totalGapSec: 0 },
    ];
    l.recordCandidates("douyin:767:2026-06-28", cands, "local");
    const rows = l.getCandidates("douyin:767:2026-06-28");
    expect(rows).toHaveLength(2);
    expect(rows[0].isWinner).toBe(1);          // winner 排最前
    expect(rows[0].workerId).toBe("local");
    expect(rows[0].durationSec).toBe(20525);
    expect(rows[1].isWinner).toBe(0);
    // 再次写 → 覆盖不重复（PRIMARY KEY streamKey+workerId）
    l.recordCandidates("douyin:767:2026-06-28", cands, "vps2");
    const again = l.getCandidates("douyin:767:2026-06-28");
    expect(again).toHaveLength(2);
    expect(again.find((r) => r.workerId === "vps2")?.isWinner).toBe(1);
    l.close();
  });
});

describe("logStep detail", () => {
  it("stores and reads back a step detail", () => {
    const l = fresh();
    l.upsertPending("k1");
    l.logStep("k1", "pull", "start");
    l.logStep("k1", "pull", "done", "2 文件 · 1.9GB ← vps");
    const steps = l.getSteps("k1");
    const done = steps.find((s) => s.step === "pull" && s.phase === "done");
    expect(done?.detail).toBe("2 文件 · 1.9GB ← vps");
    const start = steps.find((s) => s.step === "pull" && s.phase === "start");
    expect(start?.detail ?? null).toBeNull();
    l.close();
  });
});

describe("ledger 列迁移 tenant→worker(幂等 RENAME COLUMN)", () => {
  it("打开旧 schema(winnerTenant/tenantId)库 → 自动改名列 + 旧值保留 | setOutputStem 只落一次,不改 state、已有值不覆盖", async () => {
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-mig-"));
    const p = join(dir, "old.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerTenant TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_candidates(streamKey TEXT NOT NULL, tenantId TEXT NOT NULL,
      coverage REAL NOT NULL, durationSec REAL NOT NULL, startMs INTEGER NOT NULL, endMs INTEGER NOT NULL,
      totalGapSec REAL NOT NULL, isWinner INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      PRIMARY KEY(streamKey, tenantId))`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,winnerTenant,updatedAt) VALUES(?,?,?,?)")
      .run("douyin:1:2026-06-28", "done", "local", 1);
    raw.prepare(`INSERT INTO sync_candidates(streamKey,tenantId,coverage,durationSec,startMs,endMs,totalGapSec,isWinner,updatedAt)
      VALUES(?,?,1,10,0,10,0,1,1)`).run("douyin:1:2026-06-28", "vps2");
    raw.close();

    const l = new SyncLedger(p); // 构造函数应就地迁移
    expect(l.get("douyin:1:2026-06-28")?.winnerWorker).toBe("local");   // 旧值保留 + 新列名
    expect(l.getCandidates("douyin:1:2026-06-28")[0].workerId).toBe("vps2");
    l.close();

    // 幂等:同一(已迁移)库再次打开不抛。
    const l2 = new SyncLedger(p);
    expect(l2.get("douyin:1:2026-06-28")?.winnerWorker).toBe("local");
    l2.close();
  })();
  await (() => {
    const l = fresh();
    l.upsertPending("k1");
    const before = l.getEvents("k1").length;
    l.setOutputStem("k1", "主播_2026-09-12_143005");
    expect(l.get("k1")?.outputStem).toBe("主播_2026-09-12_143005");
    expect(l.get("k1")?.state).toBe("pending");
    l.setOutputStem("k1", "别的");
    expect(l.get("k1")?.outputStem).toBe("主播_2026-09-12_143005");
    expect(l.getEvents("k1").length).toBe(before);
    l.close();
  })();
}, 10000);

  it("setBv 只落 bv 列,不改 state、不产生新事件 | isStepDone:最新事件为 done → true;只有 start → false;无该 step → false", async () => {
  await (() => {
    const l = fresh();
    l.upsertPending("k1");                 // pending
    l.setState("k1", "syncing"); l.setState("k1", "merging"); l.setState("k1", "uploading"); // uploading
    const before = l.getEvents("k1").length;
    l.setBv("k1", "BVabc");
    expect(l.get("k1")?.bv).toBe("BVabc");
    expect(l.get("k1")?.state).toBe("uploading"); // state 不变
    expect(l.getEvents("k1").length).toBe(before); // 不新增事件
    l.close();
  })();
  await (() => {
    const l = fresh();
    l.upsertPending("k1");
    l.logStep("k1", "append_danmu", "start");
    expect(l.isStepDone("k1", "append_danmu")).toBe(false); // 只 start
    l.logStep("k1", "append_danmu", "done");
    expect(l.isStepDone("k1", "append_danmu")).toBe(true);  // 最新 done
    expect(l.isStepDone("k1", "append_livechat")).toBe(false); // 无该 step
    l.close();
  })();
}, 10000);

  it("isStepDone:同 step 再次 start(续跑重入)→ 最新为 start → false", () => {
    const l = fresh();
    l.upsertPending("k1");
    l.logStep("k1", "append_danmu", "start");
    l.logStep("k1", "append_danmu", "done");
    l.logStep("k1", "append_danmu", "start"); // 重入又开始
    expect(l.isStepDone("k1", "append_danmu")).toBe(false);
    l.close();
  });
});

describe("sweepStale 崩溃恢复", () => {
  it("running 节点过期 → 标 failed,并同步 job 级状态(防 merging 僵尸 job 卡死) | 本进程正在跑的场(长 burn 超 staleMs)不被误杀", async () => {
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-"));
    const p = join(dir, "j.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
    raw.exec(`CREATE TABLE sync_node_states(streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, node))`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,updatedAt) VALUES(?,?,?)").run("douyin:1:2026-08-11", "merging", 1);
    raw.prepare("INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)")
      .run("douyin:1:2026-08-11", "merge", "running", null, 1, 1);
    raw.close();

    const l = new SyncLedger(p);
    l.sweepStale(1000);
    expect(l.getNodeState("douyin:1:2026-08-11", "merge")?.state).toBe("failed");
    expect(l.getNodeState("douyin:1:2026-08-11", "merge")?.error).toBe("进程重启中断");
    // job 级必须同步为 failed,否则 reconciler 只认 pending/failed,僵尸 merging 永不重入。
    expect(l.get("douyin:1:2026-08-11")?.state).toBe("failed");
    l.close();
  })();
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-live-"));
    const p = join(dir, "j.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
    raw.exec(`CREATE TABLE sync_node_states(streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, node))`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,updatedAt) VALUES(?,?,?)").run("douyin:2:2026-08-11", "merging", 1);
    raw.prepare("INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)")
      .run("douyin:2:2026-08-11", "burn_livechat", "running", null, 1, 1);
    raw.close();

    const l = new SyncLedger(p);
    l.sweepStale(1000, (k) => k === "douyin:2:2026-08-11");
    expect(l.getNodeState("douyin:2:2026-08-11", "burn_livechat")?.state).toBe("running");
    expect(l.get("douyin:2:2026-08-11")?.state).toBe("merging");
    l.close();
  })();
}, 10000);

  it("节点已 failed 但 job 仍是 merging(无 running 节点)→ 整场标 failed,reconciler 可重入 | 僵尸 job 但该场正在本进程手动重跑 → 不标 failed(避免打断 retryNode)", async () => {
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-zombie-"));
    const p = join(dir, "j.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
    raw.exec(`CREATE TABLE sync_node_states(streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, node))`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,updatedAt) VALUES(?,?,?)").run("douyin:3:2026-08-11", "merging", 1);
    raw.prepare("INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)")
      .run("douyin:3:2026-08-11", "merge", "failed", "进程重启中断", 1, 1);
    raw.close();

    const l = new SyncLedger(p);
    l.sweepStale(1000);
    expect(l.getNodeState("douyin:3:2026-08-11", "merge")?.state).toBe("failed");
    expect(l.get("douyin:3:2026-08-11")?.state).toBe("failed");
    l.close();
  })();
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-zombie-live-"));
    const p = join(dir, "j.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
    raw.exec(`CREATE TABLE sync_node_states(streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, node))`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,updatedAt) VALUES(?,?,?)").run("douyin:4:2026-08-11", "merging", 1);
    raw.prepare("INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)")
      .run("douyin:4:2026-08-11", "merge", "failed", "进程重启中断", 1, 1);
    raw.close();

    const l = new SyncLedger(p);
    l.sweepStale(1000, (k) => k === "douyin:4:2026-08-11");
    expect(l.get("douyin:4:2026-08-11")?.state).toBe("merging");
    l.close();
  })();
}, 10000);

  it("needs_manual 的 running 节点不被 sweep 改写 | resetActiveNodes 把 blocked/running 拨回 pending 并清 error", async () => {
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-stop-"));
    const p = join(dir, "j.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerWorker TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT)`);
    raw.exec(`CREATE TABLE sync_node_states(streamKey TEXT NOT NULL, node TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, attempts INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL, PRIMARY KEY(streamKey, node))`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,error,updatedAt) VALUES(?,?,?,?)")
      .run("douyin:5:2026-08-11", "needs_manual", "用户停止", 1);
    raw.prepare("INSERT INTO sync_node_states(streamKey,node,state,error,attempts,updatedAt) VALUES(?,?,?,?,?,?)")
      .run("douyin:5:2026-08-11", "merge", "running", null, 1, 1);
    raw.close();

    const l = new SyncLedger(p);
    l.sweepStale(1000);
    expect(l.get("douyin:5:2026-08-11")?.state).toBe("needs_manual");
    expect(l.get("douyin:5:2026-08-11")?.error).toBe("用户停止");
    expect(l.getNodeState("douyin:5:2026-08-11", "merge")?.state).toBe("running");
    l.close();
  })();
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-reset-"));
    const l = new SyncLedger(join(dir, "j.db"));
    l.upsertPending("douyin:6:2026-08-11");
    l.syncNodeState("douyin:6:2026-08-11", "merge", "blocked", { error: "用户停止" });
    l.syncNodeState("douyin:6:2026-08-11", "burn_danmu", "running");
    l.syncNodeState("douyin:6:2026-08-11", "upload_plain", "done");
    l.resetActiveNodes("douyin:6:2026-08-11");
    expect(l.getNodeState("douyin:6:2026-08-11", "merge")?.state).toBe("pending");
    expect(l.getNodeState("douyin:6:2026-08-11", "merge")?.error).toBeNull();
    expect(l.getNodeState("douyin:6:2026-08-11", "burn_danmu")?.state).toBe("pending");
    expect(l.getNodeState("douyin:6:2026-08-11", "upload_plain")?.state).toBe("done");
    l.close();
  })();
}, 10000);
});

describe("backfillNodeStates", () => {
  it("a skipped step carries no node verdict; an unfinished start still backfills as failed (issue #176)", () => {
    const l = fresh();
    l.upsertPending("k1");
    l.logStep("k1", "merge", "start");
    l.logStep("k1", "merge", "done");
    l.logStep("k1", "burn_danmu", "skipped");
    l.logStep("k1", "burn_livechat", "start");
    l.backfillNodeStates("k1");
    const states = new Map(l.getNodeStates("k1").map((n) => [n.node, n.state]));
    expect(states.get("merge")).toBe("done");
    expect(states.has("burn_danmu")).toBe(false);
    expect(states.get("burn_livechat")).toBe("failed");
    l.close();
  });
});

describe("migration validates every expected column (issue #478)", () => {
  /** PRAGMA column names of a table (or view) in an already-open raw connection. */
  const colsOf = (raw: DatabaseSync, table: string): string[] =>
    (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name).sort();

  /** Expected schema = exactly what SyncLedger.initSchema must leave behind. Kept here on purpose: the test
   *  is the independent copy that fails when the production list and the migration drift apart. */
  const EXPECTED: Record<string, string[]> = {
    sync_jobs: ["streamKey", "state", "winnerWorker", "bv", "error", "fails", "startMs", "outputStem",
      "followups", "uploadPlan", "uploadStatus", "ackedAt", "ackNote", "seasonState", "failureClass", "nextAttemptAt", "retryDeferredAt", "uploadJournal", "updatedAt"].sort(),
    sync_candidates: ["streamKey", "workerId", "coverage", "durationSec", "startMs", "endMs",
      "totalGapSec", "isWinner", "danmuCount", "updatedAt"].sort(),
    sync_job_events: ["streamKey", "state", "at"].sort(),
    sync_job_steps: ["streamKey", "step", "phase", "at", "detail"].sort(),
    sync_node_states: ["streamKey", "node", "state", "error", "attempts", "updatedAt"].sort(),
    sync_parts: ["streamKey", "groupName", "partIndex", "updatedAt"].sort(),
  };

  it("old schema: migrates in place and every expected table/column is present | fresh db: opens (twice) and has the full schema", async () => {
  await (() => {
    const p = join(mkdtempSync(join(tmpdir(), "led-478-old-")), "old.db");
    const raw = new DatabaseSync(p);
    raw.exec(`CREATE TABLE sync_jobs(streamKey TEXT PRIMARY KEY, state TEXT NOT NULL,
      winnerTenant TEXT, bv TEXT, error TEXT, fails INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_candidates(streamKey TEXT NOT NULL, tenantId TEXT NOT NULL,
      coverage REAL NOT NULL, durationSec REAL NOT NULL, startMs INTEGER NOT NULL, endMs INTEGER NOT NULL,
      totalGapSec REAL NOT NULL, isWinner INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      PRIMARY KEY(streamKey, tenantId))`);
    raw.exec(`CREATE TABLE sync_job_events(streamKey TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.exec(`CREATE TABLE sync_job_steps(streamKey TEXT NOT NULL, step TEXT NOT NULL, phase TEXT NOT NULL, at INTEGER NOT NULL)`);
    raw.prepare("INSERT INTO sync_jobs(streamKey,state,winnerTenant,updatedAt) VALUES(?,?,?,?)")
      .run("douyin:1:2026-06-28", "done", "local", 1);
    raw.close();

    const l = new SyncLedger(p); // old schema must still open (and migrate)
    l.close();

    const check = new DatabaseSync(p);
    for (const [table, expected] of Object.entries(EXPECTED)) {
      expect(colsOf(check, table), table).toEqual(expected);
    }
    check.close();

    // Idempotent: an up-to-date DB opens again without throwing, and keeps the migrated values.
    const again = new SyncLedger(p);
    expect(again.get("douyin:1:2026-06-28")?.winnerWorker).toBe("local");
    again.close();
  })();
  await (() => {
    const p = join(mkdtempSync(join(tmpdir(), "led-478-fresh-")), "j.db");
    const l = new SyncLedger(p);
    expect(l.upsertPending("k1").isNew).toBe(true);
    l.close();
    const l2 = new SyncLedger(p); // reopen = "already migrated"
    expect(l2.get("k1")?.state).toBe("pending");
    l2.close();

    const check = new DatabaseSync(p);
    for (const [table, expected] of Object.entries(EXPECTED)) {
      expect(colsOf(check, table), table).toEqual(expected);
    }
    check.close();
  })();
}, 10000);

  it("simulated ALTER failure (danmuCount cannot be added) → open throws, naming the table and column", () => {
    const p = join(mkdtempSync(join(tmpdir(), "led-478-broken-")), "j.db");
    const raw = new DatabaseSync(p);
    // A view occupies the table name: CREATE TABLE IF NOT EXISTS is ignored and ALTER ... ADD COLUMN fails
    // ("cannot add a column to a view") — the same silent-failure shape as a real lock/IO error on the ALTER.
    raw.exec(`CREATE VIEW sync_candidates AS SELECT
       0 AS streamKey, 0 AS workerId, 0 AS coverage, 0 AS durationSec, 0 AS startMs, 0 AS endMs,
      0 AS totalGapSec, 0 AS isWinner, 0 AS updatedAt`);
    raw.close();

    let err: Error | undefined;
    try { new SyncLedger(p); } catch (e) { err = e as Error; }
    expect(err).toBeDefined();
    expect(err!.message).toContain("ledger migration failed");
    expect(err!.message).toContain("sync_candidates");
    expect(err!.message).toContain("danmuCount");
  });
});
