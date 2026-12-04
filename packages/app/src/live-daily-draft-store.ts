import type { DatabaseSync } from "node:sqlite";
import {
  assertTableColumns, assertTablePrimaryKey, initFreshDb, zonedStamp,
  type ArchiveRef, type LiveDailyDraftBinding, type LiveDailyDraftClaim,
  type LiveDailyDraftLedger, type LiveDailyDraftOperation, type LiveDailyDraftReceipt,
  type LiveDailyDraftSnapshot,
} from "@drec/core";

interface SessionRow {
  sessionId: string;
  sourceKey: string;
  dayKey: string;
  binding: string;
}

interface TargetRow {
  dayKey: string;
  date: string;
  revision: number;
  ref: string | null;
  activeOpId: string | null;
}

interface OperationRow {
  opId: string;
  dayKey: string;
  candidate: string;
  revision: number;
  ref: string | null;
  proof: "intent" | "accepted" | "observed";
}

function required(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error("live daily draft requires " + name);
}

function bindingValue(input: LiveDailyDraftBinding): LiveDailyDraftBinding {
  required(input.platform, "platform");
  required(input.roomSlug, "canonical room");
  required(input.owner, "execution owner");
  required(input.sessionId, "session identity");
  required(input.account?.targetId, "target identity");
  required(input.account?.accountHash, "account identity");
  required(input.timeZone, "time zone");
  if (!Number.isSafeInteger(input.startMs) || input.startMs < 0) throw new Error("invalid broadcast start time");
  const timeZone = new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone }).resolvedOptions().timeZone;
  return {
    platform: input.platform, roomSlug: input.roomSlug,
    account: { targetId: input.account.targetId, accountHash: input.account.accountHash },
    owner: input.owner, timeZone, sessionId: input.sessionId, startMs: input.startMs,
  };
}

function candidateValue(input: LiveDailyDraftOperation): LiveDailyDraftOperation {
  required(input.opId, "operation identity");
  required(input.sessionId, "session identity");
  required(input.part?.nativeKey, "native part identity");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
    || !Number.isSafeInteger(input.part.localPartId) || input.part.localPartId < 0
    || input.part.nativeKey !== input.part.nativeKey.trim()
    || typeof input.part.title !== "string" || !input.part.title.trim()
    || (input.part.desc !== undefined && typeof input.part.desc !== "string")) {
    throw new Error("invalid live daily publication candidate");
  }
  return {
    opId: input.opId, sessionId: input.sessionId, expectedRevision: input.expectedRevision,
    part: {
      localPartId: input.part.localPartId, nativeKey: input.part.nativeKey, title: input.part.title,
      ...(input.part.desc !== undefined ? { desc: input.part.desc } : {}),
    },
  };
}

function refValue(input: ArchiveRef): ArchiveRef {
  required(input?.targetId, "accepted target");
  required(input?.id, "accepted manuscript");
  return { targetId: input.targetId, id: input.id };
}

export class LiveDailyDraftStore implements LiveDailyDraftLedger {
  constructor(private readonly db: DatabaseSync) {
    initFreshDb(db, "live daily draft tables", () => {
      db.exec(`CREATE TABLE IF NOT EXISTS live_daily_sources (
          sourceKey TEXT PRIMARY KEY, owner TEXT NOT NULL, timeZone TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS live_daily_targets (
          dayKey TEXT PRIMARY KEY, date TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
          ref TEXT, activeOpId TEXT
        );
        CREATE TABLE IF NOT EXISTS live_daily_sessions (
          sessionId TEXT PRIMARY KEY, sourceKey TEXT NOT NULL, dayKey TEXT NOT NULL, binding TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS live_daily_operations (
          opId TEXT PRIMARY KEY, dayKey TEXT NOT NULL, sessionId TEXT NOT NULL,
          localPartId INTEGER NOT NULL, nativeKey TEXT NOT NULL, candidate TEXT NOT NULL,
          revision INTEGER NOT NULL, ref TEXT, proof TEXT NOT NULL,
          UNIQUE(sessionId, localPartId), UNIQUE(dayKey, nativeKey)
        );`);
      assertTableColumns(db, "live_daily_sources", ["sourceKey", "owner", "timeZone"]);
      assertTableColumns(db, "live_daily_targets", ["dayKey", "date", "revision", "ref", "activeOpId"]);
      assertTableColumns(db, "live_daily_sessions", ["sessionId", "sourceKey", "dayKey", "binding"]);
      assertTableColumns(db, "live_daily_operations", [
        "opId", "dayKey", "sessionId", "localPartId", "nativeKey", "candidate", "revision", "ref", "proof",
      ]);
      assertTablePrimaryKey(db, "live_daily_sources", ["sourceKey"]);
      assertTablePrimaryKey(db, "live_daily_targets", ["dayKey"]);
      assertTablePrimaryKey(db, "live_daily_sessions", ["sessionId"]);
      assertTablePrimaryKey(db, "live_daily_operations", ["opId"]);
    });
  }

  bind(input: LiveDailyDraftBinding): LiveDailyDraftSnapshot {
    const binding = bindingValue(input);
    const sourceKey = JSON.stringify([binding.platform, binding.roomSlug, binding.account.targetId, binding.account.accountHash]);
    const date = zonedStamp(binding.startMs, binding.timeZone).date;
    const dayKey = JSON.stringify([sourceKey, date]);
    return this.transaction(() => {
      const existing = this.session(binding.sessionId);
      if (existing && existing.binding !== JSON.stringify(binding)) throw new Error("live daily broadcast binding cannot change");
      if (existing) this.requireSnapshot(existing.sessionId);
      const source = this.db.prepare("SELECT owner,timeZone FROM live_daily_sources WHERE sourceKey=?")
        .get(sourceKey) as { owner: string; timeZone: string } | undefined;
      if (!source && this.db.prepare("SELECT 1 FROM live_daily_sessions WHERE sourceKey=? LIMIT 1").get(sourceKey))
        throw new Error("live daily source is missing; source retained");
      if (!this.db.prepare("SELECT 1 FROM live_daily_targets WHERE dayKey=?").get(dayKey)
        && (this.db.prepare("SELECT 1 FROM live_daily_sessions WHERE dayKey=? LIMIT 1").get(dayKey)
          || this.db.prepare("SELECT 1 FROM live_daily_operations WHERE dayKey=? LIMIT 1").get(dayKey)))
        throw new Error("live daily target is missing; source retained");
      if (source && (source.owner !== binding.owner || source.timeZone !== binding.timeZone))
        throw new Error("live daily execution owner or time zone changed; source retained");
      this.db.prepare("INSERT OR IGNORE INTO live_daily_sources(sourceKey,owner,timeZone) VALUES(?,?,?)")
        .run(sourceKey, binding.owner, binding.timeZone);
      this.db.prepare("INSERT OR IGNORE INTO live_daily_targets(dayKey,date) VALUES(?,?)").run(dayKey, date);
      this.db.prepare("INSERT OR IGNORE INTO live_daily_sessions(sessionId,sourceKey,dayKey,binding) VALUES(?,?,?,?)")
        .run(binding.sessionId, sourceKey, dayKey, JSON.stringify(binding));
      return this.requireSnapshot(binding.sessionId);
    });
  }

  get(sessionId: string): LiveDailyDraftSnapshot | undefined {
    return this.transaction(() => this.session(sessionId) ? this.requireSnapshot(sessionId) : undefined);
  }

  getOperation(sessionId: string, opId: string): LiveDailyDraftOperation | undefined {
    return this.transaction(() => {
      const snapshot = this.requireSnapshot(sessionId);
      const stored = this.operation(opId);
      if (!stored) {
        if (snapshot.activeOpId === opId) throw new Error("live daily active operation is missing; source retained");
        return undefined;
      }
      if (stored.dayKey !== snapshot.dayKey) throw new Error("live daily operation belongs to a different day");
      const operation = candidateValue(JSON.parse(stored.candidate) as LiveDailyDraftOperation);
      if (operation.opId !== opId || operation.expectedRevision !== stored.revision
        || this.session(operation.sessionId)?.dayKey !== stored.dayKey
        || (stored.proof === "intent" && (snapshot.activeOpId !== opId || snapshot.revision !== stored.revision)))
        throw new Error("live daily operation is inconsistent; source retained");
      return operation;
    });
  }

  beginPublication(input: LiveDailyDraftOperation): LiveDailyDraftClaim {
    const operation = candidateValue(input);
    const candidate = JSON.stringify(operation);
    return this.transaction(() => {
      const snapshot = this.requireSnapshot(operation.sessionId);
      const existing = this.operation(operation.opId);
      if (existing) {
        if (existing.dayKey !== snapshot.dayKey || existing.candidate !== candidate)
          throw new Error("live daily operation identity conflicts with its original candidate");
        return { action: existing.proof === "intent" ? "recover" : "accepted", snapshot };
      }
      if (snapshot.activeOpId) throw new Error("live daily publication outcome is unresolved; source retained");
      if (snapshot.revision !== operation.expectedRevision) throw new Error("stale live daily publication revision");
      this.db.prepare(
        "INSERT INTO live_daily_operations(opId,dayKey,sessionId,localPartId,nativeKey,candidate,revision,proof) VALUES(?,?,?,?,?,?,?,'intent')",
      ).run(operation.opId, snapshot.dayKey, operation.sessionId, operation.part.localPartId,
        operation.part.nativeKey, candidate, operation.expectedRevision);
      const updated = this.db.prepare("UPDATE live_daily_targets SET activeOpId=? WHERE dayKey=? AND revision=? AND activeOpId IS NULL")
        .run(operation.opId, snapshot.dayKey, operation.expectedRevision);
      if (updated.changes !== 1) throw new Error("live daily publication ownership changed");
      return { action: "publish", snapshot: this.requireSnapshot(operation.sessionId) };
    });
  }

  commitAccepted(input: LiveDailyDraftOperation, inputRef: ArchiveRef): LiveDailyDraftSnapshot {
    const operation = candidateValue(input);
    const ref = refValue(inputRef);
    return this.transaction(() => {
      const snapshot = this.requireSnapshot(operation.sessionId);
      const stored = this.requireOperation(operation, snapshot);
      const encodedRef = JSON.stringify(ref);
      if (ref.targetId !== snapshot.binding.account.targetId) throw new Error("live daily accepted target changed");
      if (stored.proof !== "intent") {
        if (stored.ref !== encodedRef) throw new Error("live daily accepted receipt conflicts with its original manuscript");
        return snapshot;
      }
      if (snapshot.ref && JSON.stringify(snapshot.ref) !== encodedRef) throw new Error("live daily manuscript cannot change");
      if (snapshot.activeOpId !== operation.opId || snapshot.revision !== operation.expectedRevision)
        throw new Error("live daily accepted receipt no longer owns publication");
      this.db.prepare("UPDATE live_daily_operations SET proof='accepted',ref=? WHERE opId=? AND proof='intent'")
        .run(encodedRef, operation.opId);
      const updated = this.db.prepare("UPDATE live_daily_targets SET ref=?,revision=revision+1,activeOpId=NULL WHERE dayKey=? AND revision=? AND activeOpId=?")
        .run(encodedRef, snapshot.dayKey, operation.expectedRevision, operation.opId);
      if (updated.changes !== 1) throw new Error("live daily accepted receipt lost publication ownership");
      return this.requireSnapshot(operation.sessionId);
    });
  }

  recordObserved(input: LiveDailyDraftOperation, inputRef: ArchiveRef): LiveDailyDraftSnapshot {
    const operation = candidateValue(input);
    const ref = refValue(inputRef);
    return this.transaction(() => {
      const snapshot = this.requireSnapshot(operation.sessionId);
      const stored = this.requireOperation(operation, snapshot);
      if (stored.proof === "intent" || stored.ref !== JSON.stringify(ref))
        throw new Error("live daily observation has no matching accepted receipt");
      this.db.prepare("UPDATE live_daily_operations SET proof='observed' WHERE opId=? AND proof='accepted'").run(operation.opId);
      return this.requireSnapshot(operation.sessionId);
    });
  }

  private requireOperation(operation: LiveDailyDraftOperation, snapshot: LiveDailyDraftSnapshot): OperationRow {
    const stored = this.operation(operation.opId);
    if (!stored || stored.dayKey !== snapshot.dayKey || stored.candidate !== JSON.stringify(operation))
      throw new Error("live daily receipt has no matching publication candidate");
    return stored;
  }

  private session(sessionId: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM live_daily_sessions WHERE sessionId=?").get(sessionId) as SessionRow | undefined;
  }

  private operation(opId: string): OperationRow | undefined {
    return this.db.prepare("SELECT * FROM live_daily_operations WHERE opId=?").get(opId) as OperationRow | undefined;
  }

  private requireSnapshot(sessionId: string): LiveDailyDraftSnapshot {
    const session = this.session(sessionId);
    if (!session) throw new Error("live daily broadcast is not bound");
    if (!this.db.prepare("SELECT 1 FROM live_daily_sources WHERE sourceKey=?").get(session.sourceKey))
      throw new Error("live daily source is missing; source retained");
    const target = this.db.prepare("SELECT * FROM live_daily_targets WHERE dayKey=?").get(session.dayKey) as TargetRow | undefined;
    if (!target) throw new Error("live daily target is missing; source retained");
    const operations = this.db.prepare("SELECT * FROM live_daily_operations WHERE dayKey=? AND proof IN ('accepted','observed') ORDER BY revision")
      .all(session.dayKey) as unknown as OperationRow[];
    const prefix = operations.map((operation): LiveDailyDraftReceipt => ({
      ...JSON.parse(operation.candidate) as LiveDailyDraftOperation,
      ref: JSON.parse(operation.ref!) as ArchiveRef,
      proof: operation.proof as "accepted" | "observed",
    }));
    if (prefix.length !== target.revision || ((prefix.length === 0) !== (target.ref === null))
      || prefix.some((part, index) => part.expectedRevision !== index || JSON.stringify(part.ref) !== target.ref))
      throw new Error("live daily accepted prefix is inconsistent; source retained");
    return {
      dayKey: target.dayKey, date: target.date, binding: JSON.parse(session.binding) as LiveDailyDraftBinding,
      revision: target.revision, ...(target.ref ? { ref: JSON.parse(target.ref) as ArchiveRef } : {}),
      ...(target.activeOpId ? { activeOpId: target.activeOpId } : {}), prefix,
    };
  }

  private transaction<T>(body: () => T): T {
    if (this.db.isTransaction) throw new Error("live daily publication requires its own short transaction");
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
