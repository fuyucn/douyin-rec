import type { DatabaseSync } from "node:sqlite";
import { zonedStamp } from "@drec/core";

export const DAILY_DRAFT_INVENTORY_HOLD = "[daily-draft inventory blocked] ";
export const DAILY_DRAFT_ENROLLMENT_HOLD = "[daily-draft enrollment blocked] ";

export function isDailyDraftRecoveryHold(error: string | null | undefined): boolean {
  return error?.startsWith(DAILY_DRAFT_INVENTORY_HOLD) === true
    || error?.startsWith(DAILY_DRAFT_ENROLLMENT_HOLD) === true;
}

export type DailyDraftState = "pending" | "submitted" | "empty" | "needs_manual";

export interface DailyDraftRegistration {
  streamKey: string;
  platform: string;
  roomSlug: string;
  startMs: number;
  endMs: number;
  timeZone: string;
}

export interface DailyDraftSnapshot {
  dayKey: string;
  date: string;
  timeZone: string;
  startMs: number;
  endMs: number;
  state: DailyDraftState;
  bv: string | null;
  ownerStreamKey: string | null;
  activeStreamKey: string | null;
  error: string | null;
}

interface MemberRow extends DailyDraftSnapshot {
  identity: string | null;
  checkpointed: number;
}

export class DailyDraftWaitingError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "DailyDraftWaitingError";
  }
}

export class DailyDraftStore {
  constructor(private readonly db: DatabaseSync) {}

  register(input: DailyDraftRegistration): DailyDraftSnapshot {
    if (!input.streamKey || !input.platform || !input.roomSlug || !input.timeZone.trim()) {
      throw new Error("daily draft registration requires a stream, platform, room and time zone");
    }
    if (!Number.isSafeInteger(input.startMs) || !Number.isSafeInteger(input.endMs) || input.endMs < input.startMs) {
      throw new Error("daily draft registration has invalid session times");
    }
    new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone });
    const date = zonedStamp(input.startMs, input.timeZone).date;
    const dayKey = JSON.stringify([input.platform, input.roomSlug, date]);
    return this.transaction(() => {
      const current = this.read(input.streamKey);
      if (current) {
        if (current.dayKey !== dayKey || current.timeZone !== input.timeZone || current.startMs !== input.startMs) {
          throw new Error("daily draft binding cannot change platform, room, date, time zone or start time");
        }
        this.db.prepare("UPDATE sync_daily_draft_members SET endMs=MAX(endMs,?) WHERE streamKey=?")
          .run(input.endMs, input.streamKey);
        return this.get(input.streamKey)!;
      }
      this.db.prepare(
        `INSERT INTO sync_daily_drafts(dayKey,platform,roomSlug,date,timeZone) VALUES(?,?,?,?,?)
         ON CONFLICT(dayKey) DO NOTHING`,
      ).run(dayKey, input.platform, input.roomSlug, date, input.timeZone);
      const target = this.db.prepare("SELECT timeZone FROM sync_daily_drafts WHERE dayKey=?").get(dayKey) as { timeZone: string };
      if (target.timeZone !== input.timeZone) throw new Error("daily draft time zone changed");
      const late = this.db.prepare(
        `SELECT 1 FROM sync_daily_draft_members WHERE dayKey=? AND claimed=1
         AND (startMs>? OR (startMs=? AND streamKey>?)) LIMIT 1`,
      ).get(dayKey, input.startMs, input.startMs, input.streamKey);
      this.db.prepare(
        `INSERT INTO sync_daily_draft_members(streamKey,dayKey,startMs,endMs,state,error) VALUES(?,?,?,?,?,?)`,
      ).run(input.streamKey, dayKey, input.startMs, input.endMs, late ? "needs_manual" : "pending",
        late ? "late earlier session cannot precede an already started daily member" : null);
      return this.get(input.streamKey)!;
    });
  }

  get(streamKey: string): DailyDraftSnapshot | undefined {
    const row = this.read(streamKey);
    if (!row) return undefined;
    return {
      dayKey: row.dayKey, date: row.date, timeZone: row.timeZone, startMs: row.startMs, endMs: row.endMs,
      state: row.state, bv: row.bv, ownerStreamKey: row.ownerStreamKey, activeStreamKey: row.activeStreamKey, error: row.error,
    };
  }

  claim(streamKey: string, identity: string): DailyDraftSnapshot {
    if (!identity.trim()) throw new Error("daily draft upload identity is required");
    const result = this.transaction(() => {
      const member = this.requireMember(streamKey);
      this.assertTurn(streamKey, member);
      if (member.state !== "pending") {
        throw new Error(member.error ?? `daily draft member is ${member.state}`);
      }
      if (member.identity !== null && member.identity !== identity) {
        const error = "daily draft needs_manual: upload identity changed";
        this.db.prepare("UPDATE sync_daily_draft_members SET state='needs_manual', error=? WHERE streamKey=?")
          .run(error, streamKey);
        this.db.prepare("UPDATE sync_daily_drafts SET activeStreamKey=? WHERE dayKey=?").run(streamKey, member.dayKey);
        return new Error(error);
      }
      this.db.prepare(
        `UPDATE sync_daily_drafts SET activeStreamKey=?, ownerStreamKey=COALESCE(ownerStreamKey,?),
         identity=COALESCE(identity,?) WHERE dayKey=?`,
      ).run(streamKey, streamKey, identity, member.dayKey);
      this.db.prepare("UPDATE sync_daily_draft_members SET claimed=1 WHERE streamKey=?").run(streamKey);
      return this.get(streamKey)!;
    });
    if (result instanceof Error) throw result;
    return result;
  }

  checkpoint(streamKey: string, bv: string): void {
    if (!this.db.isTransaction) throw new Error("daily draft checkpoint requires the upload journal transaction");
    const member = this.requireMember(streamKey);
    this.assertActive(streamKey, member);
    if (!bv.trim()) throw new Error("daily draft checkpoint requires an archive identity");
    if (member.bv !== null && member.bv !== bv) throw new Error("daily draft archive identity conflict");
    this.db.prepare("UPDATE sync_daily_drafts SET bv=COALESCE(bv,?) WHERE dayKey=?").run(bv, member.dayKey);
    this.db.prepare("UPDATE sync_daily_draft_members SET checkpointed=1 WHERE streamKey=?").run(streamKey);
  }

  /** Adopt a manuscript that already exists on the platform for this day (cross-executor check). */
  adopt(streamKey: string, bv: string): DailyDraftSnapshot {
    if (!bv.trim()) throw new Error("daily draft adoption requires an archive identity");
    return this.transaction(() => {
      const member = this.requireMember(streamKey);
      this.assertActive(streamKey, member);
      if (member.state !== "pending") throw new Error(member.error ?? `daily draft member is ${member.state}`);
      if (member.bv !== null && member.bv !== bv) throw new Error("daily draft archive identity conflict");
      this.db.prepare("UPDATE sync_daily_drafts SET bv=COALESCE(bv,?) WHERE dayKey=?").run(bv, member.dayKey);
      this.db.prepare("UPDATE sync_daily_draft_members SET checkpointed=1 WHERE streamKey=?").run(streamKey);
      return this.get(streamKey)!;
    });
  }

  canStart(streamKey: string): boolean {
    const member = this.read(streamKey);
    if (!member) return true;
    if (member.state !== "pending") return member.state === "submitted";
    try {
      this.assertTurn(streamKey, member);
      return true;
    } catch (error) {
      if (error instanceof DailyDraftWaitingError) return false;
      throw error;
    }
  }

  complete(streamKey: string, empty = false): DailyDraftSnapshot {
    return this.transaction(() => {
      const member = this.requireMember(streamKey);
      const state = empty ? "empty" : "submitted";
      if (member.state === state) return this.get(streamKey)!;
      this.assertActive(streamKey, member);
      if (member.state !== "pending") throw new Error(member.error ?? `daily draft member is ${member.state}`);
      if (empty ? member.checkpointed !== 0 : member.checkpointed !== 1 || member.bv === null) {
        throw new Error("daily draft completion conflicts with upload checkpoint evidence");
      }
      this.db.prepare("UPDATE sync_daily_draft_members SET state=?, error=NULL WHERE streamKey=?").run(state, streamKey);
      this.db.prepare(
        `UPDATE sync_daily_drafts SET activeStreamKey=NULL,
         ownerStreamKey=CASE WHEN bv IS NULL AND ownerStreamKey=? THEN NULL ELSE ownerStreamKey END WHERE dayKey=?`,
      ).run(streamKey, member.dayKey);
      return this.get(streamKey)!;
    });
  }

  hold(streamKey: string, error: string): DailyDraftSnapshot {
    return this.transaction(() => {
      const member = this.requireMember(streamKey);
      this.assertActive(streamKey, member);
      this.db.prepare("UPDATE sync_daily_draft_members SET state='needs_manual', error=? WHERE streamKey=?").run(error, streamKey);
      return this.get(streamKey)!;
    });
  }

  private read(streamKey: string): MemberRow | undefined {
    return this.db.prepare(
      `SELECT target.dayKey,target.date,target.timeZone,member.startMs,member.endMs,member.state,
       target.bv,target.ownerStreamKey,target.activeStreamKey,member.error,target.identity,member.checkpointed
       FROM sync_daily_draft_members member JOIN sync_daily_drafts target ON target.dayKey=member.dayKey
       WHERE member.streamKey=?`,
    ).get(streamKey) as unknown as MemberRow | undefined;
  }

  private requireMember(streamKey: string): MemberRow {
    const member = this.read(streamKey);
    if (!member) throw new Error("stream is not enrolled in a daily draft");
    return member;
  }

  private assertActive(streamKey: string, member: MemberRow): void {
    if (member.activeStreamKey !== streamKey) {
      throw new Error("daily draft has no matching active member");
    }
  }

  private assertTurn(streamKey: string, member: MemberRow): void {
    if (member.activeStreamKey !== null) {
      if (member.activeStreamKey !== streamKey) throw new DailyDraftWaitingError("daily draft has another active member");
      return;
    }
    const head = this.db.prepare(
      `SELECT streamKey FROM sync_daily_draft_members WHERE dayKey=? AND state IN ('pending','needs_manual')
       ORDER BY startMs,streamKey LIMIT 1`,
    ).get(member.dayKey) as { streamKey: string } | undefined;
    if (head?.streamKey !== streamKey) throw new DailyDraftWaitingError("daily draft is waiting for an earlier member");
  }

  private transaction<Result>(write: () => Result): Result {
    if (this.db.isTransaction) return write();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
