import type { ArchiveRef, SubmissionAccountIdentity } from "@drec/core";

export type DailyTargetRebindReason = "archive-deleted" | "archive-full";

/** Structural node-owned port: zero-upload must not depend on the app/database layer. */
export interface LivePumpDailyTargets {
  store: {
    bind(input: {
      platform: string; roomSlug: string; account: SubmissionAccountIdentity; owner: string;
      sessionId: string; startMs: number; timeZone: string;
    }): { ref?: ArchiveRef };
    get(sessionId: string): { ref?: ArchiveRef } | undefined;
    adopt(sessionId: string, ref: ArchiveRef): unknown;
    rebind(sessionId: string, ref: ArchiveRef, reason: DailyTargetRebindReason): unknown;
    beginIntent(sessionId: string, opId: string, kind: "create" | "append"): { ref?: ArchiveRef };
    finishIntent(sessionId: string, opId: string, ref?: ArchiveRef, reason?: DailyTargetRebindReason): unknown;
    clearIntent(sessionId: string, opId: string): unknown;
  };
  /** Platform reconciliation: the account's own archive list is the cross-executor source of truth. */
  findExisting?(title: string): Promise<{ id: string } | "ambiguous" | undefined>;
  platform: string;
  owner: string;
  timeZone: string;
}

/** Only explicit platform refusals authorize replacing a manuscript. Never match generic errors. */
export function dailyTargetRefusal(raw: unknown): DailyTargetRebindReason | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { message?: unknown; reason?: unknown };
  if (value.reason === "archive-deleted" || value.reason === "archive-full") return value.reason;
  if (value.message === "稿件不存在") return "archive-deleted";
  if (value.message === "稿件分P数量已达上限") return "archive-full";
  return undefined;
}
