import type { DatabaseSync } from "node:sqlite";
import {
  assertTableColumns, assertTablePrimaryKey, initFreshDb, zonedStamp,
  type ArchiveRef, type SubmissionAccountIdentity,
} from "@drec/core";

/**
 * Node-side resolution of one day's manuscript (T-261 live-direct / rolling extension).
 *
 * Only the day binding lives here: which manuscript a broadcast appends to. Native per-part
 * observation stays in the executor's own checkpoint (live pump state / rolling job rows).
 * The master keeps `live_daily_draft_store` for post-broadcast uploads.
 */
export interface DailyTargetBinding {
  platform: string;
  roomSlug: string;
  account: SubmissionAccountIdentity;
  /** Execution owner; a room must keep one uploader per day. */
  owner: string;
  /** Stable broadcast session identity (live session id, never the process pid). */
  sessionId: string;
  /** Broadcast start, frozen before the first publication. */
  startMs: number;
  timeZone: string;
}

export interface DailyTargetSnapshot {
  dayKey: string;
  date: string;
  revision: number;
  ref?: ArchiveRef;
  binding: DailyTargetBinding;
}

export type DailyTargetRebindReason = "archive-deleted" | "archive-full";

interface SessionRow {
  sessionId: string;
  dayKey: string;
  binding: string;
}

interface TargetRow {
  dayKey: string;
  date: string;
  revision: number;
  ref: string | null;
}

function required(value: string | undefined, name: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error("daily target requires " + name);
}

function bindingValue(input: DailyTargetBinding): DailyTargetBinding {
  required(input.platform, "platform");
  required(input.roomSlug, "canonical room");
  required(input.owner, "execution owner");
  required(input.sessionId, "broadcast session identity");
  required(input.account?.targetId, "target identity");
  required(input.account?.accountHash, "account identity");
  required(input.timeZone, "time zone");
  if (!Number.isSafeInteger(input.startMs) || input.startMs < 0) throw new Error("invalid broadcast start time");
  const timeZone = new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone }).resolvedOptions().timeZone;
  return {
    platform: input.platform, roomSlug: input.roomSlug,
    account: { targetId: input.account.targetId, accountHash: input.account.accountHash },
    owner: input.owner, sessionId: input.sessionId, startMs: input.startMs, timeZone,
  };
}

function refValue(input: ArchiveRef): ArchiveRef {
  required(input?.targetId, "accepted target");
  required(input?.id, "accepted manuscript");
  return { targetId: input.targetId, id: input.id };
}

export function dailyTargetKey(binding: DailyTargetBinding, date: string): string {
  return JSON.stringify([
    binding.platform, binding.roomSlug, binding.account.targetId, binding.account.accountHash, date,
  ]);
}

export class DailyTargetStore {
  constructor(private readonly db: DatabaseSync) {
    initFreshDb(db, "daily target tables", () => {
      db.exec(`CREATE TABLE IF NOT EXISTS daily_targets (
          dayKey TEXT PRIMARY KEY, date TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, ref TEXT
        );
        CREATE TABLE IF NOT EXISTS daily_target_sessions (
          sessionId TEXT PRIMARY KEY, dayKey TEXT NOT NULL, binding TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS daily_target_rebinds (
          dayKey TEXT NOT NULL, previous TEXT NOT NULL, next TEXT NOT NULL,
          reason TEXT NOT NULL, atMs INTEGER NOT NULL,
          PRIMARY KEY(dayKey, previous, next)
        );`);
      assertTableColumns(db, "daily_targets", ["dayKey", "date", "revision", "ref"]);
      assertTableColumns(db, "daily_target_sessions", ["sessionId", "dayKey", "binding"]);
      assertTableColumns(db, "daily_target_rebinds", ["dayKey", "previous", "next", "reason", "atMs"]);
      assertTablePrimaryKey(db, "daily_targets", ["dayKey"]);
      assertTablePrimaryKey(db, "daily_target_sessions", ["sessionId"]);
      assertTablePrimaryKey(db, "daily_target_rebinds", ["dayKey", "previous", "next"]);
    });
  }

  /** Called when a broadcast starts (P0): resolves the day target and freezes this session's binding. */
  bind(input: DailyTargetBinding): DailyTargetSnapshot {
    const binding = bindingValue(input);
    const date = zonedStamp(binding.startMs, binding.timeZone).date;
    const dayKey = dailyTargetKey(binding, date);
    return this.transaction(() => {
      const existing = this.session(binding.sessionId);
      if (existing) {
        if (existing.binding !== JSON.stringify(binding) || existing.dayKey !== dayKey)
          throw new Error("daily target binding cannot change after a broadcast starts; source retained");
        return this.snapshot(binding.sessionId);
      }
      this.db.prepare("INSERT OR IGNORE INTO daily_targets(dayKey,date) VALUES(?,?)").run(dayKey, date);
      const target = this.target(dayKey)!;
      if (target.date !== date) throw new Error("daily target date conflicts with its binding");
      this.db.prepare("INSERT INTO daily_target_sessions(sessionId,dayKey,binding) VALUES(?,?,?)")
        .run(binding.sessionId, dayKey, JSON.stringify(binding));
      return this.snapshot(binding.sessionId);
    });
  }

  get(sessionId: string): DailyTargetSnapshot | undefined {
    return this.session(sessionId) ? this.snapshot(sessionId) : undefined;
  }

  /** Records the manuscript created for this day. Later broadcasts on the same day append to it. */
  adopt(sessionId: string, input: ArchiveRef): DailyTargetSnapshot {
    const ref = refValue(input);
    return this.transaction(() => {
      const current = this.snapshot(sessionId);
      if (current.ref) {
        if (JSON.stringify(current.ref) !== JSON.stringify(ref))
          throw new Error("daily target already holds a different manuscript; source retained");
        return current;
      }
      if (ref.targetId !== current.binding.account.targetId)
        throw new Error("daily target manuscript belongs to another upload target");
      this.db.prepare("UPDATE daily_targets SET ref=?,revision=revision+1 WHERE dayKey=? AND ref IS NULL")
        .run(JSON.stringify(ref), current.dayKey);
      return this.snapshot(sessionId);
    });
  }

  /**
   * The bound manuscript disappeared or is full: create a new one and record why. Never silently
   * drops the previous manuscript; callers keep the source files for manual review.
   */
  rebind(sessionId: string, input: ArchiveRef, reason: DailyTargetRebindReason, atMs = Date.now()): DailyTargetSnapshot {
    const ref = refValue(input);
    if (reason !== "archive-deleted" && reason !== "archive-full") throw new Error("invalid daily target rebind reason");
    if (!Number.isSafeInteger(atMs) || atMs < 0) throw new Error("invalid daily target rebind time");
    return this.transaction(() => {
      const current = this.snapshot(sessionId);
      if (ref.targetId !== current.binding.account.targetId)
        throw new Error("daily target manuscript belongs to another upload target");
      if (!current.ref) throw new Error("daily target has no manuscript to replace");
      if (JSON.stringify(current.ref) === JSON.stringify(ref))
        throw new Error("daily target rebind requires a new manuscript");
      this.db.prepare("INSERT OR IGNORE INTO daily_target_rebinds(dayKey,previous,next,reason,atMs) VALUES(?,?,?,?,?)")
        .run(current.dayKey, JSON.stringify(current.ref), JSON.stringify(ref), reason, atMs);
      const updated = this.db.prepare("UPDATE daily_targets SET ref=?,revision=revision+1 WHERE dayKey=? AND ref=?")
        .run(JSON.stringify(ref), current.dayKey, JSON.stringify(current.ref));
      if (updated.changes !== 1) throw new Error("daily target manuscript changed concurrently");
      return this.snapshot(sessionId);
    });
  }

  private session(sessionId: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM daily_target_sessions WHERE sessionId=?").get(sessionId) as SessionRow | undefined;
  }

  private target(dayKey: string): TargetRow | undefined {
    return this.db.prepare("SELECT * FROM daily_targets WHERE dayKey=?").get(dayKey) as TargetRow | undefined;
  }

  private snapshot(sessionId: string): DailyTargetSnapshot {
    const session = this.session(sessionId);
    if (!session) throw new Error("daily target session is not bound");
    const target = this.target(session.dayKey);
    if (!target) throw new Error("daily target is missing; source retained");
    const binding = JSON.parse(session.binding) as DailyTargetBinding;
    if (target.date !== zonedStamp(binding.startMs, binding.timeZone).date
      || session.dayKey !== dailyTargetKey(binding, target.date))
      throw new Error("daily target binding does not match its stored day; source retained");
    return {
      dayKey: target.dayKey, date: target.date, revision: target.revision,
      ...(target.ref ? { ref: JSON.parse(target.ref) as ArchiveRef } : {}), binding,
    };
  }

  private transaction<T>(body: () => T): T {
    if (this.db.isTransaction) throw new Error("daily target updates require their own short transaction");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
