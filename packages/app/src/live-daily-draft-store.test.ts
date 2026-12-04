import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchiveRef, LiveDailyDraftBinding, LiveDailyDraftOperation } from "@drec/core";
import { LiveDailyDraftStore } from "./live-daily-draft-store.js";

const START = Date.parse("2026-12-03T15:50:00Z");
const REF: ArchiveRef = { targetId: "test-target", id: "test-manuscript" };
let directory: string;
let database: DatabaseSync;
let store: LiveDailyDraftStore;
const connections = new Set<DatabaseSync>();

function open(): { db: DatabaseSync; ledger: LiveDailyDraftStore } {
  const db = new DatabaseSync(join(directory, "drec.db"));
  db.exec("PRAGMA busy_timeout=1000");
  connections.add(db);
  return { db, ledger: new LiveDailyDraftStore(db) };
}

function binding(sessionId = "first", overrides: Partial<LiveDailyDraftBinding> = {}): LiveDailyDraftBinding {
  return {
    sessionId, platform: "douyin", roomSlug: "test-room", owner: "test-node",
    account: { targetId: "test-target", accountHash: "test-account" },
    timeZone: "Asia/Shanghai", startMs: START, ...overrides,
  };
}

function operation(opId = "first-op", overrides: Partial<LiveDailyDraftOperation> = {}): LiveDailyDraftOperation {
  return {
    opId, sessionId: "first", expectedRevision: 0,
    part: { localPartId: 1, nativeKey: "native-first", title: "First part", desc: "First description" },
    ...overrides,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "drec-live-daily-"));
  const opened = open();
  database = opened.db;
  store = opened.ledger;
});

afterEach(() => {
  for (const connection of connections) connection.close();
  connections.clear();
  rmSync(directory, { recursive: true, force: true });
});

describe("node-local live daily manuscript store", () => {
  it("recovers the exact day intent before any session checkpoint exists", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.bind(binding("second", { startMs: START + 5 * 60_000 }));
    store = open().ledger;
    const saved = store.getOperation("second", store.get("second")!.activeOpId!);
    expect(saved).toEqual(operation());
    saved!.part.title = "Mutated caller copy";
    expect(store.getOperation("first", "first-op")).toEqual(operation());
    expect(store.beginPublication(store.getOperation("first", "first-op")!).action).toBe("recover");
    store.bind(binding("tomorrow", { startMs: START + 86_400_000 }));
    expect(() => store.getOperation("tomorrow", "first-op")).toThrow("different day");
    expect(store.getOperation("first", "missing")).toBeUndefined();
  });

  it("binds later same-day broadcasts to the original accepted manuscript and complete prefix", () => {
    const first = store.bind(binding());
    expect(first.date).toBe("2026-12-03");
    expect(first.ref).toBeUndefined();
    expect(store.beginPublication(operation()).action).toBe("publish");
    store.commitAccepted(operation(), REF);
    const second = store.bind(binding("second", { startMs: START + 5 * 60_000 }));
    expect(second.dayKey).toBe(first.dayKey);
    expect(second.ref).toEqual(REF);
    expect(second.prefix).toEqual([{ ...operation(), ref: REF, proof: "accepted" }]);
    expect(second.binding.sessionId).toBe("second");
    expect(second.revision).toBe(1);
  });

  it("uses the configured start date rather than current wall clock or UTC", () => {
    expect(store.bind(binding("before", { startMs: START })).date).toBe("2026-12-03");
    expect(store.bind(binding("after", { startMs: START + 20 * 60_000 })).date).toBe("2026-12-04");
    expect(store.bind(binding("west", { roomSlug: "west-room", timeZone: "America/Los_Angeles" })).date).toBe("2026-12-03");
    expect(store.bind(binding("backfill", { startMs: START - 86_400_000 })).date).toBe("2026-12-02");
    expect(store.get("before")?.date).toBe("2026-12-03");
  });

  it("does not carry yesterday's manuscript into a newly started next-day broadcast", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    const tomorrow = store.bind(binding("tomorrow", { startMs: START + 86_400_000 }));
    expect(tomorrow.ref).toBeUndefined();
    expect(tomorrow.prefix).toEqual([]);
    expect(tomorrow.revision).toBe(0);
  });

  it.each([
    { platform: "bilibili" }, { roomSlug: "other-room" },
    { account: { targetId: "other-target", accountHash: "test-account" } },
    { account: { targetId: "test-target", accountHash: "other-account" } },
  ])("isolates a different platform, room, target or account: %j", (changes) => {
    const first = store.bind(binding());
    const separate = store.bind(binding("other", changes));
    expect(separate.dayKey).not.toBe(first.dayKey);
  });

  it.each([
    { platform: "bilibili" }, { roomSlug: "other-room" }, { owner: "other-node" },
    { startMs: START + 1 }, { timeZone: "UTC" },
    { account: { targetId: "test-target", accountHash: "other-account" } },
  ])("rejects a changed persisted broadcast binding: %j", (changes) => {
    store.bind(binding());
    expect(() => store.bind(binding("first", changes))).toThrow("binding cannot change");
    expect(store.get("first")?.binding).toEqual(binding());
  });

  it("normalizes equivalent timezone aliases without allowing a new day target for a changed zone", () => {
    store.bind(binding("first", { timeZone: "Asia/Chongqing" }));
    expect(store.bind(binding()).binding.timeZone).toBe("Asia/Shanghai");
    expect(() => store.bind(binding("second", { timeZone: "UTC" }))).toThrow("time zone changed");
    expect(store.get("second")).toBeUndefined();
  });

  it("freezes owner outside the daily key, including a new day and a new session", () => {
    store.bind(binding());
    expect(() => store.bind(binding("second", { owner: "other-node" }))).toThrow("owner");
    expect(() => store.bind(binding("tomorrow", { owner: "other-node", startMs: START + 86_400_000 }))).toThrow("owner");
    expect(database.prepare("SELECT COUNT(*) AS count FROM live_daily_targets").get()).toEqual({ count: 1 });
  });

  it("retains an unknown intent after restart and never grants a second publish action", () => {
    store.bind(binding());
    expect(store.beginPublication(operation()).action).toBe("publish");
    database.close();
    connections.delete(database);
    store = open().ledger;
    expect(store.beginPublication(operation()).action).toBe("recover");
    store.bind(binding("second"));
    expect(() => store.beginPublication(operation("second-op", { sessionId: "second" }))).toThrow("unresolved");
    expect(store.get("first")?.activeOpId).toBe("first-op");
    expect(store.get("first")?.ref).toBeUndefined();
  });

  it("serializes two connections without letting a second session create", () => {
    store.bind(binding());
    store.bind(binding("second"));
    const other = open().ledger;
    store.beginPublication(operation());
    expect(() => other.beginPublication(operation("second-op", { sessionId: "second" }))).toThrow("unresolved");
    store.commitAccepted(operation(), REF);
    expect(() => other.beginPublication(operation("second-op", { sessionId: "second" }))).toThrow("stale");
    const claim = other.beginPublication(operation("second-op", {
      sessionId: "second", expectedRevision: 1,
      part: { localPartId: 1, nativeKey: "native-second", title: "Second" },
    }));
    expect(claim.action).toBe("publish");
    expect(claim.snapshot.ref).toEqual(REF);
  });

  it("allows later publication before earlier observation and preserves both full accepted members", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    const second = operation("second-op", {
      expectedRevision: 1, part: { localPartId: 2, nativeKey: "native-second", title: "Second", desc: "Second description" },
    });
    expect(store.beginPublication(second).action).toBe("publish");
    const accepted = store.commitAccepted(second, REF);
    expect(accepted.prefix.map((receipt) => receipt.part)).toEqual([operation().part, second.part]);
    expect(accepted.prefix.map((receipt) => receipt.proof)).toEqual(["accepted", "accepted"]);
    expect(accepted.activeOpId).toBeUndefined();
  });

  it("late accepted replay and observation cannot release the next operation", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    const second = operation("second-op", {
      expectedRevision: 1, part: { localPartId: 2, nativeKey: "native-second", title: "Second" },
    });
    store.beginPublication(second);
    expect(store.commitAccepted(operation(), REF).activeOpId).toBe("second-op");
    expect(store.beginPublication(operation()).action).toBe("accepted");
    expect(store.recordObserved(operation(), REF).activeOpId).toBe("second-op");
    expect(store.recordObserved(operation(), REF).revision).toBe(1);
    expect(store.get("first")?.prefix[0]?.proof).toBe("observed");
  });

  it.each([
    { sessionId: "second" }, { expectedRevision: 1 },
    { part: { localPartId: 1, nativeKey: "different", title: "First part", desc: "First description" } },
    { part: { ...operation().part, title: "Changed" } },
    { part: { ...operation().part, desc: "Changed" } },
  ])("rejects the same operation identity with a different candidate: %j", (changes) => {
    store.bind(binding());
    store.bind(binding("second"));
    store.beginPublication(operation());
    expect(() => store.beginPublication(operation("first-op", changes))).toThrow("conflicts");
    expect(() => store.commitAccepted(operation("first-op", changes), REF)).toThrow("matching publication");
    expect(store.get("first")?.activeOpId).toBe("first-op");
  });

  it("does not append the same local part or native key under another operation", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    expect(() => store.beginPublication(operation("duplicate", { expectedRevision: 1 }))).toThrow();
    expect(store.get("first")?.activeOpId).toBeUndefined();
    expect(store.get("first")?.revision).toBe(1);
  });

  it("rejects a different accepted target or manuscript without releasing ownership", () => {
    store.bind(binding());
    store.beginPublication(operation());
    expect(() => store.commitAccepted(operation(), { ...REF, targetId: "different" })).toThrow("target changed");
    store.commitAccepted(operation(), REF);
    expect(() => store.commitAccepted(operation(), { ...REF, id: "different" })).toThrow("conflicts");
    const second = operation("second-op", { expectedRevision: 1, part: { localPartId: 2, nativeKey: "second", title: "Second" } });
    store.beginPublication(second);
    expect(() => store.commitAccepted(second, { ...REF, id: "different" })).toThrow("manuscript cannot change");
    expect(store.get("first")?.activeOpId).toBe("second-op");
  });

  it("requires an exact accepted receipt before recording any observation", () => {
    store.bind(binding());
    expect(() => store.commitAccepted(operation(), REF)).toThrow("matching publication");
    store.beginPublication(operation());
    expect(() => store.recordObserved(operation(), REF)).toThrow("matching accepted");
    store.commitAccepted(operation(), REF);
    expect(() => store.recordObserved(operation(), { ...REF, id: "different" })).toThrow("matching accepted");
    expect(store.get("first")?.prefix[0]?.proof).toBe("accepted");
  });

  it("rolls back receipt, prefix and ownership together if target persistence fails", () => {
    store.bind(binding());
    store.beginPublication(operation());
    database.exec("CREATE TRIGGER reject_accept BEFORE UPDATE OF revision ON live_daily_targets BEGIN SELECT RAISE(ABORT,'injected write failure'); END");
    expect(() => store.commitAccepted(operation(), REF)).toThrow("injected write failure");
    expect(store.get("first")).toMatchObject({ revision: 0, activeOpId: "first-op", prefix: [] });
    expect(store.beginPublication(operation()).action).toBe("recover");
    database.exec("DROP TRIGGER reject_accept");
    expect(store.commitAccepted(operation(), REF).revision).toBe(1);
  });

  it("restores accepted identity and full prefix from SQLite after process connection loss", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    database.close();
    connections.delete(database);
    store = open().ledger;
    expect(store.bind(binding("later")).prefix).toEqual([{ ...operation(), ref: REF, proof: "accepted" }]);
    expect(store.beginPublication(operation()).action).toBe("accepted");
  });

  it("fails closed on a missing accepted-prefix member instead of treating it as a new target", () => {
    store.bind(binding());
    store.beginPublication(operation());
    store.commitAccepted(operation(), REF);
    database.prepare("DELETE FROM live_daily_operations WHERE opId=?").run("first-op");
    expect(() => store.get("first")).toThrow("prefix is inconsistent");
    expect(() => store.bind(binding("later"))).toThrow("prefix is inconsistent");
    expect(store.get("unknown")).toBeUndefined();
  });

  it.each(["live_daily_sources", "live_daily_targets"])(
    "does not recreate missing ownership history in %s", table => {
      store.bind(binding());
      store.beginPublication(operation());
      store.commitAccepted(operation(), REF);
      database.exec("DELETE FROM " + table);
      expect(() => store.get("first")).toThrow("missing");
      expect(() => store.bind(binding())).toThrow("missing");
      expect(() => store.bind(binding("later"))).toThrow("missing");
      expect(database.prepare("SELECT COUNT(*) AS count FROM " + table).get()).toEqual({ count: 0 });
    });

  it("does not accidentally run inside another owner's long transaction", () => {
    database.exec("BEGIN IMMEDIATE");
    expect(() => store.bind(binding())).toThrow("own short transaction");
    expect(database.isTransaction).toBe(true);
    database.exec("ROLLBACK");
    expect(store.get("first")).toBeUndefined();
  });

  it.each([
    { timeZone: "not-a-zone" }, { startMs: Number.NaN }, { sessionId: "" },
    { owner: "" }, { roomSlug: "" }, { account: { targetId: "test-target", accountHash: "" } },
  ])("rejects invalid bindings without persisting partial targets: %j", (changes) => {
    expect(() => store.bind(binding("first", changes))).toThrow();
    expect(store.get("first")).toBeUndefined();
    expect(database.prepare("SELECT COUNT(*) AS count FROM live_daily_targets").get()).toEqual({ count: 0 });
  });
});
