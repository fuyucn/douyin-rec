import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DailyDraftStore, DailyDraftWaitingError } from "./daily-draft-ledger.js";
import type { DailyDraftRegistration } from "./daily-draft-ledger.js";
import { SyncLedger } from "./ledger.js";

const START = Date.parse("2026-12-01T01:00:00Z");
const IDENTITY = JSON.stringify({ account: "test-account", policy: "test-policy", generation: 1 });
const BV = ["B", "V", "daily"].join("");
let directory: string;
let path: string;
let first: SyncLedger;
let second: SyncLedger;
const connections = new Set<{ close(): void }>();

function openLedger(): SyncLedger {
  const ledger = new SyncLedger(path);
  connections.add(ledger);
  return ledger;
}

function openDatabase(): DatabaseSync {
  const db = new DatabaseSync(path);
  connections.add(db);
  return db;
}

function close(connection: { close(): void }): void {
  connection.close();
  connections.delete(connection);
}

function session(streamKey: string, startMs = START, overrides: Partial<DailyDraftRegistration> = {}): DailyDraftRegistration {
  return { streamKey, platform: "douyin", roomSlug: "test-room", startMs, endMs: startMs + 600_000, timeZone: "Asia/Shanghai", ...overrides };
}

function register(ledger: SyncLedger, streamKey: string, startMs = START): void {
  ledger.upsertPending(streamKey, startMs);
  ledger.dailyDrafts.register(session(streamKey, startMs));
}

function submit(ledger: SyncLedger, streamKey: string, bv = BV, group = "plain"): void {
  ledger.saveUploadJournal(streamKey, ledger.get(streamKey)?.uploadJournal ?? null, JSON.stringify({ bv, group }), {
    bv, group, indices: [0, 1], seasonPending: true,
  });
}

function dailyRows(): unknown {
  const db = openDatabase();
  try {
    return {
      targets: db.prepare("SELECT * FROM sync_daily_drafts ORDER BY dayKey").all(),
      members: db.prepare("SELECT * FROM sync_daily_draft_members ORDER BY streamKey").all(),
    };
  } finally {
    close(db);
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "daily-draft-ledger-"));
  path = join(directory, "drec.db");
  first = openLedger();
  second = openLedger();
});

afterEach(() => {
  for (const connection of connections) connection.close();
  connections.clear();
  rmSync(directory, { recursive: true, force: true });
});

describe("DailyDraftStore", () => {
  it("registers an unowned target using the configured start date, not the end date", () => {
    const startMs = Date.parse("2026-12-01T16:30:00Z");
    const snapshot = first.dailyDrafts.register(session("session", startMs, { endMs: startMs + 86_400_000 }));
    expect(snapshot).toEqual({
      dayKey: JSON.stringify(["douyin", "test-room", "2026-12-02"]), date: "2026-12-02", timeZone: "Asia/Shanghai",
      startMs, endMs: startMs + 86_400_000, state: "pending", bv: null, ownerStreamKey: null, activeStreamKey: null, error: null,
    });
    expect(second.dailyDrafts.get("session")).toEqual(snapshot);
    expect(second.dailyDrafts.get("missing")).toBeUndefined();
  });

  it("pins registration across connections while allowing the known end time to grow", () => {
    const input = session("session");
    expect(second.dailyDrafts.register(input)).toEqual(first.dailyDrafts.register(input));
    const extended = second.dailyDrafts.register({ ...input, endMs: input.endMs + 60_000 });
    expect(first.dailyDrafts.register(input)).toEqual(extended);
    expect(extended.endMs).toBe(input.endMs + 60_000);
  });

  it.each([
    { platform: "bilibili" }, { roomSlug: "other-room" }, { timeZone: "UTC" },
    { startMs: START + 1 }, { startMs: START + 86_400_000, endMs: START + 87_000_000 },
  ])("refuses binding reassignment: %j", (change) => {
    first.dailyDrafts.register(session("session"));
    const before = dailyRows();
    expect(() => second.dailyDrafts.register(session("session", START, change))).toThrow(/binding cannot change/);
    expect(dailyRows()).toEqual(before);
  });

  it("rejects invalid times and time zones without creating targets", () => {
    for (const change of [{ startMs: NaN }, { startMs: START + 0.5 }, { endMs: START - 1 }, { timeZone: "invalid/time-zone" }]) {
      expect(() => first.dailyDrafts.register(session("session", START, change))).toThrow();
    }
    expect(dailyRows()).toEqual({ targets: [], members: [] });
  });

  it("refuses a different configured time zone for an already pinned day", () => {
    first.dailyDrafts.register(session("first"));
    const before = dailyRows();
    expect(() => second.dailyDrafts.register(session("second", START + 60_000, { timeZone: "UTC" }))).toThrow(/time zone changed/);
    expect(second.dailyDrafts.get("second")).toBeUndefined();
    expect(dailyRows()).toEqual(before);
  });

  it("claims by session start, with no side effects on foreign or out-of-order attempts", () => {
    register(first, "later", START + 60_000);
    register(second, "earlier");
    const before = dailyRows();
    expect(() => first.dailyDrafts.claim("later", IDENTITY)).toThrow(DailyDraftWaitingError);
    expect(dailyRows()).toEqual(before);
    const claimed = second.dailyDrafts.claim("earlier", IDENTITY);
    expect(claimed).toMatchObject({ ownerStreamKey: "earlier", activeStreamKey: "earlier", bv: null });
    expect(first.dailyDrafts.claim("earlier", IDENTITY)).toEqual(claimed);
    const active = dailyRows();
    expect(() => first.dailyDrafts.claim("later", IDENTITY + "different")).toThrow(DailyDraftWaitingError);
    expect(dailyRows()).toEqual(active);
    const waiting = new DailyDraftWaitingError("waiting for active member");
    expect(waiting.reason).toBe(waiting.message);
    expect(waiting.name).toBe("DailyDraftWaitingError");
  });

  it("uses stream key as a deterministic tie breaker", () => {
    register(first, "second-key");
    register(second, "first-key");
    expect(() => first.dailyDrafts.claim("second-key", IDENTITY)).toThrow(DailyDraftWaitingError);
    expect(second.dailyDrafts.claim("first-key", IDENTITY).activeStreamKey).toBe("first-key");
  });

  it("checkpoints the shared BV with each journal, job BV, season and part receipt", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    submit(first, "first");
    expect(second.get("first")).toMatchObject({ bv: BV, seasonState: "pending", uploadJournal: JSON.stringify({ bv: BV, group: "plain" }) });
    expect(second.doneParts("first", "plain")).toEqual(new Set([0, 1]));
    expect(second.dailyDrafts.get("second")).toMatchObject({ bv: BV, ownerStreamKey: "first", activeStreamKey: "first" });
    const completed = first.dailyDrafts.complete("first");
    expect(completed).toMatchObject({ state: "submitted", activeStreamKey: null, ownerStreamKey: "first", bv: BV });
    expect(first.get("first")?.state).toBe("pending");
    second.dailyDrafts.claim("second", IDENTITY);
    const active = dailyRows();
    first.dailyDrafts.complete("first");
    expect(dailyRows()).toEqual(active);
    submit(second, "second", BV, "danmu");
    expect(second.dailyDrafts.complete("second")).toMatchObject({ state: "submitted", bv: BV, ownerStreamKey: "first" });
  });

  it("rolls back every success field on a cross-member BV conflict", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    submit(first, "first");
    first.dailyDrafts.complete("first");
    second.dailyDrafts.claim("second", IDENTITY);
    const before = dailyRows();
    expect(() => submit(second, "second", BV + "other")).toThrow(/daily draft archive identity conflict/);
    expect(first.get("second")).toMatchObject({ bv: null, uploadJournal: null, seasonState: null });
    expect(first.doneParts("second", "plain").size).toBe(0);
    expect(dailyRows()).toEqual(before);
    expect(() => second.dailyDrafts.complete("second")).toThrow(/checkpoint evidence/);
    submit(second, "second");
    expect(second.dailyDrafts.complete("second").state).toBe("submitted");
  });

  it("does not pin a BV on journal CAS failure or without the active claim", () => {
    register(first, "session");
    expect(() => submit(second, "session")).toThrow(/no matching active member/);
    expect(first.get("session")).toMatchObject({ bv: null, uploadJournal: null, seasonState: null });
    first.dailyDrafts.claim("session", IDENTITY);
    expect(() => second.saveUploadJournal("session", "stale", "next", { bv: BV, group: "plain", indices: [0] })).toThrow(/evidence changed/);
    expect(first.dailyDrafts.get("session")?.bv).toBeNull();
    expect(first.doneParts("session", "plain").size).toBe(0);
  });

  it("requires the caller transaction and lets its rollback undo the daily checkpoint", () => {
    register(first, "session");
    first.dailyDrafts.claim("session", IDENTITY);
    expect(() => first.dailyDrafts.checkpoint("session", BV)).toThrow(/requires the upload journal transaction/);
    const db = openDatabase();
    const store = new DailyDraftStore(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      store.checkpoint("session", BV);
      expect(store.get("session")?.bv).toBe(BV);
      expect(second.dailyDrafts.get("session")?.bv).toBeNull();
    } finally {
      db.exec("ROLLBACK");
    }
    expect(first.dailyDrafts.get("session")?.bv).toBeNull();
    expect(() => first.dailyDrafts.complete("session")).toThrow(/checkpoint evidence/);
  });

  it("releases an empty head without reserving an owner or releasing the next member on replay", () => {
    register(first, "empty");
    register(second, "next", START + 60_000);
    first.dailyDrafts.claim("empty", IDENTITY);
    expect(first.dailyDrafts.complete("empty", true)).toMatchObject({ state: "empty", bv: null, ownerStreamKey: null, activeStreamKey: null });
    expect(second.dailyDrafts.claim("next", IDENTITY)).toMatchObject({ bv: null, ownerStreamKey: "next", activeStreamKey: "next" });
    const before = dailyRows();
    first.dailyDrafts.complete("empty", true);
    expect(dailyRows()).toEqual(before);
    submit(second, "next");
    expect(second.dailyDrafts.complete("next").bv).toBe(BV);
  });

  it("allows an empty later session without discarding the earlier archive", () => {
    register(first, "first");
    register(second, "empty", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    submit(first, "first");
    first.dailyDrafts.complete("first");
    second.dailyDrafts.claim("empty", IDENTITY);
    expect(second.dailyDrafts.complete("empty", true)).toMatchObject({ state: "empty", bv: BV, ownerStreamKey: "first", activeStreamKey: null });
  });

  it("never releases an unknown, foreign, unclaimed or contradictory member", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    expect(() => first.dailyDrafts.complete("unknown", true)).toThrow(/not enrolled/);
    expect(() => first.dailyDrafts.complete("first", true)).toThrow(/no matching active member/);
    first.dailyDrafts.claim("first", IDENTITY);
    expect(() => second.dailyDrafts.complete("second", true)).toThrow(/no matching active member/);
    expect(() => first.dailyDrafts.complete("first")).toThrow(/checkpoint evidence/);
    submit(first, "first");
    expect(() => first.dailyDrafts.complete("first", true)).toThrow(/checkpoint evidence/);
    expect(first.dailyDrafts.get("first")?.activeStreamKey).toBe("first");
  });

  it("keeps the active owner through restart even before receiving a BV", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    close(first);
    close(second);
    first = openLedger();
    second = openLedger();
    expect(() => second.dailyDrafts.claim("second", IDENTITY)).toThrow(DailyDraftWaitingError);
    expect(first.dailyDrafts.claim("first", IDENTITY)).toMatchObject({ bv: null, ownerStreamKey: "first", activeStreamKey: "first" });
    expect(() => first.dailyDrafts.complete("first")).toThrow(/checkpoint evidence/);
  });

  it("persists manual holds and never releases ambiguous submission evidence", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    first.dailyDrafts.hold("first", "submission receipt is unknown");
    close(first);
    first = openLedger();
    expect(first.dailyDrafts.get("first")).toMatchObject({ state: "needs_manual", error: "submission receipt is unknown", activeStreamKey: "first", bv: null });
    expect(second.dailyDrafts.register(session("first")).state).toBe("needs_manual");
    expect(() => second.dailyDrafts.claim("second", IDENTITY)).toThrow(DailyDraftWaitingError);
    expect(() => first.dailyDrafts.claim("first", IDENTITY)).toThrow(/receipt is unknown/);
    expect(() => first.dailyDrafts.complete("first", true)).toThrow(/receipt is unknown/);
    const before = dailyRows();
    expect(() => second.dailyDrafts.hold("second", "must not steal")).toThrow(/no matching active member/);
    expect(dailyRows()).toEqual(before);
  });

  it("pins the exact identity string and persists drift as a sticky manual hold", () => {
    register(first, "first");
    register(second, "second", START + 60_000);
    first.dailyDrafts.claim("first", IDENTITY);
    submit(first, "first");
    first.dailyDrafts.complete("first");
    expect(() => second.dailyDrafts.claim("second", IDENTITY + " ")).toThrow(/needs_manual: upload identity changed/);
    expect(first.dailyDrafts.get("second")).toMatchObject({ state: "needs_manual", ownerStreamKey: "first", activeStreamKey: "second", bv: BV });
    expect(() => first.dailyDrafts.claim("second", IDENTITY)).toThrow(/identity changed/);
    const db = openDatabase();
    expect(db.prepare("SELECT identity FROM sync_daily_drafts").get()).toMatchObject({ identity: IDENTITY });
  });

  it.each([false, true])("holds a late earlier session after a later member started (submitted=%s)", (submitted) => {
    register(first, "later", START + 60_000);
    first.dailyDrafts.claim("later", IDENTITY);
    if (submitted) {
      submit(first, "later");
      first.dailyDrafts.complete("later");
    }
    register(second, "earlier");
    expect(second.dailyDrafts.get("earlier")).toMatchObject({ state: "needs_manual", ownerStreamKey: "later", error: expect.stringContaining("late earlier session") });
    if (!submitted) {
      expect(first.dailyDrafts.claim("later", IDENTITY).activeStreamKey).toBe("later");
      submit(first, "later");
      first.dailyDrafts.complete("later");
    }
    expect(() => second.dailyDrafts.claim("earlier", IDENTITY)).toThrow(/late earlier session/);
    register(first, "last", START + 120_000);
    expect(() => first.dailyDrafts.claim("last", IDENTITY)).toThrow(DailyDraftWaitingError);
  });

  it("isolates platform, room and start date without a shared execution queue", () => {
    const inputs = [
      session("base"), session("platform", START, { platform: "bilibili" }),
      session("room", START, { roomSlug: "other-room" }), session("date", START + 86_400_000),
    ];
    for (const [index, input] of inputs.entries()) {
      first.upsertPending(input.streamKey, input.startMs);
      first.dailyDrafts.register(input);
      const claimed = second.dailyDrafts.claim(input.streamKey, IDENTITY + index);
      expect(claimed.activeStreamKey).toBe(input.streamKey);
      submit(second, input.streamKey, BV + index);
    }
    expect(new Set(inputs.map((input) => first.dailyDrafts.get(input.streamKey)?.dayKey)).size).toBe(4);
    for (const [index, input] of inputs.entries()) expect(first.dailyDrafts.get(input.streamKey)?.bv).toBe(BV + index);
  });

  it("does not enroll ordinary or historical jobs or infer their archive target", () => {
    first.upsertPending("historical", START);
    first.markDone("historical", BV + "historical");
    first.upsertPending("ordinary", START);
    submit(second, "ordinary", BV + "ordinary");
    expect(first.dailyDrafts.get("historical")).toBeUndefined();
    expect(first.dailyDrafts.get("ordinary")).toBeUndefined();
    expect(dailyRows()).toEqual({ targets: [], members: [] });
    register(second, "opt-in", START + 60_000);
    expect(first.dailyDrafts.get("opt-in")?.bv).toBeNull();
  });

  it.each([false, true])("retains the daily target when job history is removed (submitted=%s)", (submitted) => {
    register(first, "owner");
    first.dailyDrafts.claim("owner", IDENTITY);
    submit(first, "owner");
    if (submitted) first.dailyDrafts.complete("owner");
    const db = openDatabase();
    for (const table of ["sync_parts", "sync_node_states", "sync_job_steps", "sync_job_events", "sync_candidates", "sync_jobs"]) {
      db.prepare(`DELETE FROM ${table} WHERE streamKey=?`).run("owner");
    }
    close(db);
    close(first);
    close(second);
    first = openLedger();
    second = openLedger();
    expect(first.get("owner")).toBeNull();
    expect(first.dailyDrafts.get("owner")).toMatchObject({ bv: BV, ownerStreamKey: "owner" });
    register(second, "next", START + 60_000);
    if (submitted) {
      expect(second.dailyDrafts.claim("next", IDENTITY)).toMatchObject({ bv: BV, ownerStreamKey: "owner", activeStreamKey: "next" });
    } else {
      expect(() => second.dailyDrafts.claim("next", IDENTITY)).toThrow(DailyDraftWaitingError);
    }
  });

  it("adds only the new tables to an existing current-generation database", () => {
    first.upsertPending("historical", START);
    close(first);
    close(second);
    const db = openDatabase();
    db.exec("DROP TABLE sync_daily_draft_members; DROP TABLE sync_daily_drafts");
    close(db);
    first = openLedger();
    second = openLedger();
    expect(first.get("historical")?.startMs).toBe(START);
    expect(second.dailyDrafts.get("historical")).toBeUndefined();
    expect(dailyRows()).toEqual({ targets: [], members: [] });
  });

  it("refuses an incompatible daily table before altering the existing schema", () => {
    close(first);
    close(second);
    const db = openDatabase();
    db.exec("DROP TABLE sync_daily_draft_members; DROP TABLE sync_daily_drafts; CREATE TABLE sync_daily_drafts(dayKey TEXT PRIMARY KEY)");
    expect(() => new SyncLedger(path)).toThrow(/sync_daily_drafts: missing platform/);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sync_daily_draft_members'").get()).toBeUndefined();
    expect(db.prepare("PRAGMA table_info(sync_daily_drafts)").all()).toHaveLength(1);
  });
});
