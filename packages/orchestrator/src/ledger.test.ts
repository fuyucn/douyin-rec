import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SyncLedger } from "./ledger.js";

function fresh(): SyncLedger { return new SyncLedger(join(mkdtempSync(join(tmpdir(), "led-")), "j.db")); }

describe("SyncLedger", () => {
  it("fresh ledger starts at schema version 1 and refuses an older version", () => {
    const p = join(mkdtempSync(join(tmpdir(), "led-version-")), "j.db");
    const l = new SyncLedger(p);
    const db = new DatabaseSync(p);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    db.close();
    l.close();
    const old = new DatabaseSync(p);
    old.exec("PRAGMA user_version=8");
    old.close();
    expect(() => new SyncLedger(p)).toThrow(/user_version=8, expected 1/);
  });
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

describe("outputStem and step completion", () => {
  it("setOutputStem only lands once and never changes state or events", () => {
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
  });

  it("isStepDone: a re-entered start makes the step incomplete again", () => {
    const l = fresh();
    l.upsertPending("k1");
    l.logStep("k1", "append_danmu", "start");
    l.logStep("k1", "append_danmu", "done");
    l.logStep("k1", "append_danmu", "start");
    expect(l.isStepDone("k1", "append_danmu")).toBe(false);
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


describe("sweepStale 崩溃恢复", () => {
  it("running 节点过期 → 标 failed,并同步 job 级状态(防 merging 僵尸 job 卡死) | 本进程正在跑的场(长 burn 超 staleMs)不被误杀", async () => {
  await (() => {
    const dir = mkdtempSync(join(tmpdir(), "led-sweep-"));
    const p = join(dir, "j.db");
    new SyncLedger(p).close();
    const raw = new DatabaseSync(p);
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
    new SyncLedger(p).close();
    const raw = new DatabaseSync(p);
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
    new SyncLedger(p).close();
    const raw = new DatabaseSync(p);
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
    new SyncLedger(p).close();
    const raw = new DatabaseSync(p);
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
    new SyncLedger(p).close();
    const raw = new DatabaseSync(p);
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

  it("setState with an identical state and error is a no-op: no event row and no updatedAt churn", async () => {
    await (() => {
      const l = fresh();
      l.upsertPending("k1");
      l.setState("k1", "needs_manual", { error: "[daily-draft enrollment blocked] boom" });
      const events = l.getEvents("k1");
      const updatedAt = l.get("k1")!.updatedAt;
      // The reconciler re-attempts a blocked enrollment on every tick with an identical transition.
      for (let i = 0; i < 20; i++) {
        expect(l.setState("k1", "needs_manual", { error: "[daily-draft enrollment blocked] boom" })).toBe(true);
      }
      expect(l.getEvents("k1")).toEqual(events);
      expect(l.get("k1")!.updatedAt).toBe(updatedAt);
      // A changed reason is still a distinct case and records a new event.
      l.setState("k1", "needs_manual", { error: "a different reason" });
      expect(l.getEvents("k1")).toHaveLength(events.length + 1);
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
