import { DailyTargetStore, TaskStore, effectiveTimezone, ensureNodeIdentity, hubStore, openDb, rootDbPath, rootHubDir } from "@drec/app";
import { findArchiveByTitle } from "@drec/zero-upload";
import type { LivePumpDailyTargets } from "@drec/zero-upload";
import type { PreparedStreamUpload } from "./stream-upload-setup.js";

/**
 * Live-direct single-day drafts (issue #774). Default off: only a room rule that enabled the
 * option on the node gets the day ledger. Without a readable ledger the caller must fail closed,
 * so an enabled room never silently falls back to one manuscript per broadcast.
 */
export function livePumpDailyTargets(ctx: PreparedStreamUpload): LivePumpDailyTargets | undefined {
  const rule = hubStore.getHubRule(rootHubDir(), hubStore.hubKey(ctx.platform.id, ctx.roomSlug));
  const enabled = ctx.delivery?.singleDayDraft === true
    || (rule?.enabled !== false && rule?.pipeline?.singleDayDraft === true);
  if (!enabled) return undefined;
  let settings: TaskStore | undefined;
  try {
    settings = new TaskStore(rootDbPath());
    const timeZone = effectiveTimezone(settings);
    return {
      store: new DailyTargetStore(openDb(rootDbPath())),
      platform: ctx.platform.id,
      owner: ensureNodeIdentity().nodeId,
      timeZone,
      findExisting: async (title: string) => {
        const found = await findArchiveByTitle({ cookiesPath: ctx.uploadCookies, title });
        if (found.ok) {
          const id = found.archive?.bvid?.trim();
          if (!id) throw new Error("matched archive has no BVID; source retained");
          return { id };
        }
        if (found.matches > 1) return "ambiguous";
        if (!found.searched) throw new Error("archive list unavailable; source retained");
        if (found.matches === 1) throw new Error("matched archive title differs; source retained");
        return undefined;
      },
    };
  } catch (error) {
    throw new Error("single-day draft ledger unavailable; refusing live-direct upload: "
      + String((error as Error)?.message ?? error).slice(0, 200));
  } finally {
    settings?.close();
  }
}
