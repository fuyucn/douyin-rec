// plans/049 §6 stage 3: proc-queue stores an opaque target checkpoint and keeps the
// bv / seasonState columns in sync for the current schema.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { ProcQueueStore } from "@drec/proc-queue";
import { SCHEMA_VERSION } from "../../packages/proc-queue/src/schema.js";
import { makeEnv, type Env } from "./helpers.js";

let env: Env;
beforeEach(() => { env = makeEnv(); });
afterEach(() => env.cleanup());

const roots = (): { allowedRoots: string[] } => ({ allowedRoots: [env.root] });

const rawRow = (path: string, sql: string, ...args: Array<string | number>): Record<string, unknown> => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).get(...args) as Record<string, unknown>;
  } finally {
    db.close();
  }
};

describe("fresh schema targetState column", () => {
  it("fresh DB is at SCHEMA_VERSION and exposes the column", () => {
    const s = env.open();
    const r = s.enqueue(env.job("a.ts"), roots());
    expect(r.state).toBe("pending");
    const version = rawRow(env.dbPath, "PRAGMA user_version").user_version;
    expect(Number(version)).toBe(SCHEMA_VERSION);
    const cols = (() => {
      const db = new DatabaseSync(env.dbPath, { readOnly: true });
      try { return (db.prepare("PRAGMA table_info(proc_jobs)").all() as Array<{ name: string }>).map((c) => c.name); } finally { db.close(); }
    })();
    expect(cols).toContain("targetState");
  });

  it("setBv dual-writes: checkpoint and plain column agree", () => {
    const s = env.open();
    const { jobId } = s.enqueue(env.job("b.ts"), roots());
    expect(s.setBv(jobId, "BV1dual")).toBe(true);
    expect(s.get(jobId)).toMatchObject({
      bv: "BV1dual",
      targetState: { targetId: "bilibili", archiveId: "BV1dual" },
    });
    // The plain bv column stays the source for current readers.
    expect(rawRow(env.dbPath, "SELECT bv FROM proc_jobs WHERE jobId=?", jobId).bv).toBe("BV1dual");
  });

  it("setTargetState keeps parts across a later season update", () => {
    const s = env.open();
    const { jobId } = s.enqueue(env.job("c.ts"), roots());
    expect(s.setTargetState(jobId, { targetId: "bilibili", archiveId: "BV1p", parts: 2, season: "pending" })).toBe(true);
    expect(s.setSeasonState(jobId, "done")).toBe(true);
    expect(s.get(jobId)).toMatchObject({
      bv: "BV1p",
      seasonState: "done",
      targetState: { targetId: "bilibili", archiveId: "BV1p", parts: 2, season: "done" },
    });
  });

  it("season without an archive stays on the bv column", () => {
    const s = env.open();
    const { jobId } = s.enqueue(env.job("d.ts"), roots());
    expect(s.setSeasonState(jobId, "pending")).toBe(true);
    expect(s.get(jobId)).toMatchObject({ seasonState: "pending", targetState: null });
  });

  it("a malformed checkpoint never throws and falls back to the plain columns", () => {
    const s = env.open();
    const { jobId } = s.enqueue(env.job("e.ts"), roots());
    s.setBvAndSeasonState(jobId, "BV1bad", "pending");
    const db = new DatabaseSync(env.dbPath);
    db.prepare("UPDATE proc_jobs SET targetState=? WHERE jobId=?").run("{not json", jobId);
    db.close();
    expect(s.get(jobId)).toMatchObject({ bv: "BV1bad", seasonState: "pending", targetState: null });

    const db2 = new DatabaseSync(env.dbPath);
    db2.prepare("UPDATE proc_jobs SET targetState=? WHERE jobId=?").run(JSON.stringify({ targetId: "", archiveId: "X" }), jobId);
    db2.close();
    expect(s.get(jobId)?.targetState).toBeNull();
    expect(s.get(jobId)?.bv).toBe("BV1bad");
  });
});
