import { chmodSync, copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { NotifyOutbox } from "../../packages/app/src/notify-outbox.js";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import {
  candidate, check, connection, emptyCandidate, expectReport, fixture, json, liveState, PRIVATE_MARKER,
  queueRow, scan, snapshot, writeAck, writeLive, writeRolling,
} from "./proof-compatibility-fixtures.js";

describe("proof compatibility readonly SQLite inventory", () => {
  it.each(["pending", "running", "done", "failed", "uncertain", "cancelled"])(
    "retains protected queue rows in %s, including historical terminal states", async (state) => {
      const f = fixture();
      const db = connection(f.queuePath);
      queueRow(db, f, state, state === "done" ? "cleanup-part" : "upload-part");
      expect((await scan(f, 1, { candidate: emptyCandidate() })).counts["proc-queue"]).toBe(1);
      await scan(f, 0);
      expect(db.prepare("SELECT state FROM proc_jobs").get()).toEqual({ state });
    });

  it("sees a committed WAL-only row while the writer remains open without checkpointing it", async () => {
    const f = fixture();
    const db = connection(f.queuePath);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
    const base = readFileSync(f.queuePath);
    const copy = join(f.sandbox, "checkpoint-copy.db");
    copyFileSync(f.queuePath, copy);
    const checkpoint = new DatabaseSync(copy, { readOnly: true });
    try { expect(checkpoint.prepare("SELECT COUNT(*) AS count FROM proc_jobs").get()).toEqual({ count: 0 }); }
    finally { checkpoint.close(); }
    queueRow(db, f);
    expect(readFileSync(f.queuePath)).toEqual(base);
    expect(statSync(f.queuePath + "-wal").size).toBeGreaterThan(32);
    const wal = readFileSync(f.queuePath + "-wal");
    expect((await scan(f, 1, { candidate: emptyCandidate() })).counts["proc-queue"]).toBe(1);
    await scan(f, 0);
    expect(readFileSync(f.queuePath)).toEqual(base);
    expect(readFileSync(f.queuePath + "-wal")).toEqual(wal);
    expect(db.prepare("SELECT state FROM proc_jobs").get()).toEqual({ state: "uncertain" });
  });

  it("never treats opaque targetState or a done row as qualified cleanup proof", async () => {
    const f = fixture();
    const db = connection(f.queuePath);
    queueRow(db, f, "done", "cleanup-part");
    db.prepare("UPDATE proc_jobs SET targetState=?").run(JSON.stringify({ confirmed: true, proof: "observed" }));
    expect((await scan(f, 1, { candidate: emptyCandidate() })).counts["proc-queue"]).toBe(1);
  });

  it.each(["control", "queue", "unknown-schema", "future-queue"])("holds %s database problems without repair or migration", async (kind) => {
    const f = fixture();
    if (kind === "control" || kind === "queue") writeFileSync(kind === "control" ? f.dbPath : f.queuePath, PRIVATE_MARKER);
    if (kind === "unknown-schema") connection(join(f.root, "db", "auxiliary.db")).exec("CREATE TABLE unrelated(value TEXT)");
    if (kind === "future-queue") connection(f.queuePath).exec("PRAGMA user_version=99");
    await scan(f, 2);
    if (kind === "future-queue") expect(connection(f.queuePath).prepare("PRAGMA user_version").get()).toEqual({ user_version: 99 });
  });

  it("holds a structurally unreadable database even when running as root", async () => {
    const f = fixture();
    const before = snapshot(f.sandbox);
    const mode = statSync(f.queuePath).mode & 0o777;
    chmodSync(f.queuePath, 0);
    try { expectReport(await check({ root: f.root, candidate: candidate() }), 2, [f.sandbox]); }
    finally { chmodSync(f.queuePath, mode); }
    expect(snapshot(f.sandbox)).toEqual(before);
  });

  it.each(["params", "inputs", "targetState"])("holds malformed queue JSON in %s", async (column) => {
    const f = fixture();
    const db = connection(f.queuePath);
    queueRow(db, f);
    db.prepare('UPDATE proc_jobs SET "' + column + '"=?').run("{");
    await scan(f, 2);
  });

  it.each([null, "", "{}"])("treats sync_jobs.uploadJournal=%j as unsupported unless NULL", async (journal) => {
    const f = fixture();
    const path = join(f.root, "db", "sync-history.db");
    const ledger = new SyncLedger(path);
    ledger.close();
    const db = connection(path);
    db.exec("ALTER TABLE sync_jobs ADD COLUMN uploadJournal TEXT");
    db.prepare("INSERT INTO sync_jobs(streamKey,state,updatedAt,uploadJournal) VALUES(?,?,?,?)")
      .run(PRIVATE_MARKER, "done", 1, journal);
    await scan(f, journal === null ? 0 : 2);
  });

  it.each(["auxiliary.db", "notify-outbox.db"])("recognizes actual notify_outbox schema independently of %s filename", async (name) => {
    const f = fixture();
    const path = join(f.root, "db", name);
    const outbox = new NotifyOutbox(path);
    outbox.close();
    connection(path).prepare("INSERT INTO notify_outbox(at,payload) VALUES(?,?)").run(1, JSON.stringify({ marker: PRIVATE_MARKER }));
    await scan(f, 0, { candidate: emptyCandidate() });
  });

  it("does not whitelist an unknown database merely because its filename is notify-outbox.db", async () => {
    const f = fixture();
    connection(join(f.root, "db", "notify-outbox.db")).exec("CREATE TABLE notify_outbox(id INTEGER)");
    await scan(f, 2);
  });
});

describe("proof compatibility referenced source inventory", () => {
  it.each(["part", "pending", "rolling", "inputs", "ctx.file", "sidecarPath"])(
    "follows the external parent declared by %s without requiring a deleted source to reappear", async (kind) => {
      const f = fixture();
      const external = join(f.sandbox, "external");
      writeAck(f, external);
      const file = join(external, "already-cleaned.ts");
      if (kind === "part") writeLive(f, { parts: [{ ...liveState(f).parts[0], spoolPath: file }] });
      if (kind === "pending") writeLive(f, { pending: { ...liveState(f).pending, spoolPath: file } });
      if (kind === "rolling") {
        const rolling = writeRolling(f);
        json(rolling, { ...JSON.parse(readFileSync(rolling, "utf8")), segments: [{ index: 0, path: file }] });
      }
      if (["inputs", "ctx.file", "sidecarPath"].includes(kind)) {
        const db = connection(f.queuePath);
        queueRow(db, f);
        const params = kind === "ctx.file" ? { ctx: { file } } : kind === "sidecarPath" ? { sidecarPath: file } : {};
        db.prepare("UPDATE proc_jobs SET inputs=?,params=?").run(JSON.stringify([kind === "inputs" ? file : f.source]), JSON.stringify(params));
      }
      const manifest = candidate();
      delete (manifest.proofCompatibility.families as Partial<typeof manifest.proofCompatibility.families>)["live-ack-history"];
      expect((await scan(f, 1, { candidate: manifest })).counts["live-ack-history"]).toBe(1);
    });

  it.each(["relative", "missing-parent"])("holds a %s source reference without changing accepted evidence", async (kind) => {
    const f = fixture();
    writeLive(f, { pending: { ...liveState(f).pending,
      spoolPath: kind === "relative" ? "relative-source.ts" : join(f.sandbox, "unmounted", "source.ts") } });
    await scan(f, 2);
  });
});
