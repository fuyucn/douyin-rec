import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchiveRef, SubmissionAccountIdentity } from "@drec/core";
import { DailyTargetStore, type DailyTargetBinding } from "./daily-target-store.js";

const ACCOUNT: SubmissionAccountIdentity = { targetId: "bilibili-upos", accountHash: "account-a" };
const OTHER_ACCOUNT: SubmissionAccountIdentity = { targetId: "bilibili-upos", accountHash: "account-b" };
const MANUSCRIPT: ArchiveRef = { targetId: "bilibili-upos", id: "BV1first" };
const SECOND: ArchiveRef = { targetId: "bilibili-upos", id: "BV1second" };

let directory: string;
let db: DatabaseSync;
let store: DailyTargetStore;

function binding(overrides: Partial<DailyTargetBinding> = {}): DailyTargetBinding {
  return {
    platform: "douyin", roomSlug: "room-1", account: ACCOUNT, owner: "node-a",
    sessionId: "session-morning", startMs: Date.parse("2026-09-02T00:30:00Z"), timeZone: "Asia/Shanghai",
    ...overrides,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "daily-target-"));
  db = new DatabaseSync(join(directory, "drec.db"));
  db.exec("PRAGMA busy_timeout=1000");
  store = new DailyTargetStore(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("DailyTargetStore", () => {
  it("freezes the broadcast start date in the configured time zone, not the host zone", () => {
    const snapshot = store.bind(binding());
    expect(snapshot.date).toBe("2026-09-02");
    const oldTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      expect(store.get("session-morning")?.date).toBe("2026-09-02");
    } finally {
      if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz;
    }
  });

  it("keeps a broadcast that crosses midnight on its start date", () => {
    const snapshot = store.bind(binding({ startMs: Date.parse("2026-09-02T15:30:00Z"), sessionId: "night" }));
    expect(snapshot.date).toBe("2026-09-02");
  });

  it("treats a 00:30 broadcast as a new day and a new manuscript", () => {
    const morning = store.bind(binding());
    store.adopt(morning.binding.sessionId, MANUSCRIPT);
    const afterMidnight = store.bind(binding({ sessionId: "after-midnight", startMs: Date.parse("2026-09-02T16:30:00Z") }));
    expect(afterMidnight.date).toBe("2026-09-03");
    expect(afterMidnight.dayKey).not.toBe(morning.dayKey);
    expect(afterMidnight.ref).toBeUndefined();
  });

  const AFTERNOON = "broadcast-afternoon";
  it("lets the afternoon broadcast of the same day append to the morning manuscript", () => {
    store.adopt(store.bind(binding()).binding.sessionId, MANUSCRIPT);
    const afternoon = store.bind(binding({ sessionId: AFTERNOON, startMs: Date.parse("2026-09-02T05:00:00Z") }));
    expect(afternoon.ref).toEqual(MANUSCRIPT);
  });

  it("keeps accounts isolated even for the same room and day", () => {
    store.adopt(store.bind(binding()).binding.sessionId, MANUSCRIPT);
    const other = store.bind(binding({ sessionId: "other-account", account: OTHER_ACCOUNT }));
    expect(other.ref).toBeUndefined();
    expect(other.dayKey).not.toBe(store.get("session-morning")!.dayKey);
  });

  it("refuses to change a session binding after it started", () => {
    store.bind(binding());
    expect(() => store.bind(binding({ startMs: Date.parse("2026-09-02T01:00:00Z") })))
      .toThrow(/cannot change/);
  });

  it("refuses a second manuscript for the same day", () => {
    store.adopt(store.bind(binding()).binding.sessionId, MANUSCRIPT);
    expect(() => store.adopt("session-morning", SECOND)).toThrow(/different manuscript/);
  });

  it("adopts once and returns the same manuscript on repeated calls", () => {
    store.bind(binding());
    expect(store.adopt("session-morning", MANUSCRIPT).ref).toEqual(MANUSCRIPT);
    expect(store.adopt("session-morning", MANUSCRIPT).revision).toBe(1);
  });

  it("rebinds to a new manuscript when the bound one was deleted, keeping the reason", () => {
    store.bind(binding());
    store.adopt("session-morning", MANUSCRIPT);
    const rebound = store.rebind("session-morning", SECOND, "archive-deleted");
    expect(rebound.ref).toEqual(SECOND);
    const row = db.prepare("SELECT reason, atMs FROM daily_target_rebinds WHERE dayKey=?").get(rebound.dayKey) as
      { reason: string; atMs: number };
    expect(row.reason).toBe("archive-deleted");
  });

  it("requires a reason and a different manuscript to rebind", () => {
    store.bind(binding());
    store.adopt("session-morning", MANUSCRIPT);
    expect(() => store.rebind("session-morning", MANUSCRIPT, "archive-full")).toThrow(/new manuscript/);
    expect(() => store.rebind("session-morning", SECOND, "nonsense" as never)).toThrow(/reason/);
    expect(() => store.rebind("session-morning", SECOND, "archive-deleted")).not.toThrow();
  });

  it("rejects an invalid time zone or start time", () => {
    expect(() => store.bind(binding({ timeZone: "Mars/Olympus" }))).toThrow();
    expect(() => store.bind(binding({ startMs: -1 }))).toThrow(/start/);
  });

  it("survives reopening the database", () => {
    store.bind(binding());
    store.adopt("session-morning", MANUSCRIPT);
    const reopened = new DailyTargetStore(new DatabaseSync(join(directory, "drec.db")));
    expect(reopened.get("session-morning")?.ref).toEqual(MANUSCRIPT);
  });
});

describe("DailyTargetStore publication intents", () => {
  it("serializes publication for one day and blocks a second unresolved publisher", () => {
    store.bind(binding());
    store.beginIntent("session-morning", "op-1", "create");
    expect(() => store.beginIntent("session-morning", "op-2", "create")).toThrow(/unresolved/);
    const snapshot = store.finishIntent("session-morning", "op-1", MANUSCRIPT);
    expect(snapshot.ref).toEqual(MANUSCRIPT);
    expect(snapshot.activeOpId).toBeUndefined();
    expect(store.beginIntent("session-morning", "op-2", "append").activeOpId).toBe("op-2");
  });

  it("recovers the same operation instead of conflicting with itself", () => {
    store.bind(binding());
    store.beginIntent("session-morning", "op-1", "create");
    expect(store.beginIntent("session-morning", "op-1", "create").activeOpId).toBe("op-1");
  });

  it("keeps the intent while the outcome is unknown and clears only a safe retry", () => {
    store.bind(binding());
    store.beginIntent("session-morning", "op-1", "create");
    expect(store.get("session-morning")?.activeOpId).toBe("op-1");
    expect(() => store.beginIntent("session-morning", "op-1", "create")).not.toThrow();
    store.clearIntent("session-morning", "op-1");
    expect(store.get("session-morning")?.activeOpId).toBeUndefined();
  });

  it("requires the finishing operation to own the intent", () => {
    store.bind(binding());
    store.beginIntent("session-morning", "op-1", "create");
    expect(() => store.finishIntent("session-morning", "op-2", MANUSCRIPT)).toThrow(/no longer owns/);
    expect(() => store.clearIntent("session-morning", "op-2")).toThrow(/not owned/);
  });

  it("records a replacement inside the finishing operation", () => {
    store.bind(binding());
    store.beginIntent("session-morning", "op-1", "create");
    store.finishIntent("session-morning", "op-1", MANUSCRIPT);
    store.beginIntent("session-morning", "op-2", "append");
    const rebound = store.finishIntent("session-morning", "op-2", SECOND, "archive-deleted");
    expect(rebound.ref).toEqual(SECOND);
    expect(rebound.activeOpId).toBeUndefined();
  });

  it("refuses a second executor for the same day", () => {
    store.bind(binding());
    expect(() => store.bind(binding({ sessionId: AFTERNOON, owner: "node-b" })))
      .toThrow(/another upload owner/);
  });
});
