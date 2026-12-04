import type { DailyDraftSnapshot } from "./daily-draft-ledger.js";
import { DailyDraftWaitingError } from "./daily-draft-ledger.js";
import type { PipelineDeps } from "./pipeline.js";

export { DailyDraftWaitingError } from "./daily-draft-ledger.js";

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (!field || typeof field !== "object" || Array.isArray(field)) return field;
    return Object.fromEntries(Object.entries(field).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function identityFor(deps: PipelineDeps, daily: DailyDraftSnapshot): string {
  const { cfg, upload } = deps;
  return stableJson({
    version: 1,
    dayKey: daily.dayKey,
    date: daily.date,
    timeZone: daily.timeZone,
    targetId: upload.id,
    accountKey: upload.accountKey({ targetId: upload.id, locator: cfg.cookies }),
    visibility: cfg.uploadPrivate === false ? "public" : "private",
    hardPolicy: upload.hardPolicy(),
    uploadMeta: cfg.uploadMeta,
    steps: cfg.steps ?? null,
    outputFormat: cfg.outputFormat ?? "original",
    minSegmentSec: cfg.minSegmentSec ?? 2,
    segmentGroupSec: cfg.segmentGroupSec ?? 0,
    uploadBatchSize: Math.max(1, cfg.uploadBatchSize ?? 1),
  });
}

function hold(deps: PipelineDeps, key: string, reason: string): never {
  const message = "[daily-draft] " + reason;
  try {
    const daily = deps.ledger.dailyDrafts.get(key);
    if (daily?.activeStreamKey === key && daily.state === "pending") deps.ledger.dailyDrafts.hold(key, message);
  } catch (error) {
    console.error("[daily-draft] failed to persist hold for " + key, error);
  }
  const job = deps.ledger.get(key);
  if (job && job.state !== "done") deps.ledger.setState(key, "needs_manual", { error: message });
  throw new Error(message);
}

/**
 * The master ledger may be empty even though the account already published this day's manuscript
 * (the room switched from live-direct, or the node created it). Use the platform's archive list as
 * the authority: exactly one title match is adopted; ambiguity or an unreadable list holds.
 */
export async function adoptDailyDraftFromPlatform(
  deps: PipelineDeps, key: string, title: string,
): Promise<void> {
  const daily = deps.ledger.dailyDrafts.get(key);
  if (!daily || daily.bv !== null || daily.state !== "pending") return;
  const lookup = deps.cfg.findArchiveByTitle;
  // Tests and older compositions may not expose the platform lookup; without it the ledger stays
  // authoritative and the behaviour is unchanged.
  if (!lookup) return;
  let found;
  try {
    found = await lookup({ cookiesPath: deps.cfg.cookies, title });
  } catch (error) {
    hold(deps, key, "cannot read the account's archive list: " + String((error as Error)?.message ?? error).slice(0, 200));
  }
  if (!found.searched) hold(deps, key, "the account's archive list is unavailable; source retained");
  if (found.matches > 1) hold(deps, key, "several archives match this day's title; source retained");
  if (found.matches === 1 && !found.ok) hold(deps, key, "the matching archive could not be verified; source retained");
  const bv = found.archive?.bvid?.trim();
  if (!found.ok) return; // zero matches: a real new manuscript.
  if (!bv) hold(deps, key, "the matching archive has no BVID; source retained");
  try { deps.ledger.dailyDrafts.adopt(key, bv); }
  catch (error) { hold(deps, key, "cannot adopt the existing archive: " + String((error as Error)?.message ?? error).slice(0, 200)); }
}

export function holdDailyDraft(deps: PipelineDeps, key: string, reason: string): void {
  try {
    const daily = deps.ledger.dailyDrafts.get(key);
    if (daily?.activeStreamKey === key && daily.state === "pending") deps.ledger.dailyDrafts.hold(key, "[daily-draft] " + reason);
  } catch (error) {
    console.error("[daily-draft] failed to persist hold for " + key, error);
  }
}

export function claimDailyDraft(deps: PipelineDeps, key: string): DailyDraftSnapshot | undefined {
  const daily = deps.ledger.dailyDrafts.get(key);
  if (!daily) return undefined;
  if (daily.state === "submitted" || daily.state === "empty") return daily;
  if (daily.state !== "pending") hold(deps, key, daily.error ?? "daily draft requires manual review");
  if (!deps.ledger.dailyDrafts.canStart(key)) {
    throw new DailyDraftWaitingError("daily draft is waiting for an earlier member");
  }

  let identity: string;
  try { identity = identityFor(deps, daily); }
  catch { return hold(deps, key, "upload identity could not be read"); }

  if (deps.cfg.uploadMode !== "upload") hold(deps, key, "enrolled daily draft requires upload mode");
  if (deps.cfg.timeZone !== undefined && deps.cfg.timeZone !== daily.timeZone) {
    hold(deps, key, "frozen time zone changed");
  }

  let claimed: DailyDraftSnapshot;
  try { claimed = deps.ledger.dailyDrafts.claim(key, identity); }
  catch (error) {
    if (error instanceof DailyDraftWaitingError) throw error;
    return hold(deps, key, String((error as Error)?.message ?? error));
  }
  return claimed;
}

export function assertDailyDraftSubmission(
  deps: PipelineDeps, key: string, create = false,
): DailyDraftSnapshot | undefined {
  const daily = deps.ledger.dailyDrafts.get(key);
  if (!daily) return undefined;
  if (daily.state === "submitted" || daily.state === "empty") return daily;
  const claimed = claimDailyDraft(deps, key)!;
  if (claimed.activeStreamKey !== key || claimed.state !== "pending") {
    throw new Error("[daily-draft] submission requires the active member");
  }
  if (create && claimed.bv !== null) throw new Error("[daily-draft] existing archive must be appended");
  return claimed;
}
