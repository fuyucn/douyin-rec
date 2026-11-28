import { findArchiveByTitle, lookupArchive } from "./upos-stream.js";
import type { LivePumpState } from "./live-pump-state.js";

export interface RecoveryResult {
  ok: boolean;
  reason?: string;
  archiveExists?: boolean;
  needsManual?: boolean;
}

type ArchiveIdentity = Readonly<Pick<LivePumpState, "title" | "bvid" | "aid">>;
type PendingPublication = Readonly<Pick<NonNullable<LivePumpState["pending"]>, "kind" | "stem" | "acceptedBvid" | "acceptedAid">>;
export type RecoveryOptions = {
  pending: PendingPublication;
  archive: ArchiveIdentity;
  cookiesPath: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

export type RecoveryOutcome =
  | { kind: "created"; bvid?: string; aid?: number }
  | { kind: "existing"; bvid?: string; aid: number }
  | { kind: "blocked"; result: RecoveryResult };

function matchesAcceptedArchive(pending: PendingPublication, archive: ArchiveIdentity): boolean {
  return (pending.acceptedBvid === undefined || (typeof pending.acceptedBvid === "string"
    && pending.acceptedBvid.trim().length > 0 && pending.acceptedBvid === archive.bvid))
    && (pending.acceptedAid === undefined || (Number.isSafeInteger(pending.acceptedAid)
      && pending.acceptedAid > 0 && pending.acceptedAid === archive.aid));
}

/** Query only: the caller retains every pending row, durable write and cleanup decision. */
export async function resolveInterruptedPublication(o: RecoveryOptions): Promise<RecoveryOutcome> {
  if (o.signal?.aborted)
    return { kind: "blocked", result: { ok: false, reason: "observation cancelled; source retained" } };
  const identity = o.archive;
  if (!matchesAcceptedArchive(o.pending, identity)) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "accepted archive binding mismatch during recovery; source retained" } };
  }
  if (o.pending.kind === "create" && !identity.bvid && !identity.aid) {
    return resolveCreatedPublication(o, identity.title);
  }
  if (!identity.bvid && !identity.aid) {
    return { kind: "blocked", result: { ok: false, reason: "pending append without archive identity" } };
  }
  let found;
  try {
    found = await lookupArchive({
      cookiesPath: o.cookiesPath,
      ...(identity.bvid ? { bvid: identity.bvid } : { aid: identity.aid }),
      fetchImpl: o.fetchImpl ?? fetch,
      signal: o.signal,
    });
    o.signal?.throwIfAborted();
  } catch (e) {
    return { kind: "blocked", result: { ok: false,
      reason: "cannot read archive during recovery: " + String((e as Error)?.message ?? e).slice(0, 200) } };
  }
  if (!found.ok || !found.archive) {
    return { kind: "blocked", result: { ok: false, reason: "cannot read archive during recovery" } };
  }
  if ((identity.bvid && found.archive.bvid !== identity.bvid)
    || (identity.aid !== undefined && found.archive.aid !== identity.aid)) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "archive identity mismatch during recovery; source retained" } };
  }
  if (!found.archive.videos.some((video) => video.filename === o.pending.stem)) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "pending part stem is absent from the archive view; submission outcome remains ambiguous" } };
  }
  return { kind: "existing", bvid: found.archive.bvid, aid: found.archive.aid };
}

/** A negative title search cannot prove that a create request had no side effect. */
async function resolveCreatedPublication(o: RecoveryOptions, title: string): Promise<RecoveryOutcome> {
  let found;
  try {
    found = await findArchiveByTitle({ cookiesPath: o.cookiesPath, title, fetchImpl: o.fetchImpl ?? fetch, signal: o.signal });
    o.signal?.throwIfAborted();
  } catch (e) {
    return { kind: "blocked", result: { ok: false,
      reason: "cannot search archive during recovery: " + String((e as Error)?.message ?? e).slice(0, 200) } };
  }
  if (found.searched === false) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "cannot search archive during recovery; needs manual verification" } };
  }
  if (found.searched === true && found.matches === 0) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "create outcome remains ambiguous after an empty title search; keep the pending intent" } };
  }
  if (!found.ok || !found.archive) {
    return { kind: "blocked", result: { ok: false, needsManual: true,
      reason: "create outcome ambiguous (matches=" + found.matches + "); needs manual verification" } };
  }
  if (!found.archive.videos.some((video) => video.filename === o.pending.stem)) {
    return { kind: "blocked", result: { ok: false, archiveExists: true, needsManual: true,
      reason: "archive found but first part is not present; needs manual verification" } };
  }
  if (!found.archive.bvid && !(found.archive.aid > 0)) {
    return { kind: "blocked", result: { ok: false, archiveExists: true, needsManual: true,
      reason: "archive found but has no bvid/aid; needs manual verification" } };
  }
  return { kind: "created",
    ...(found.archive.bvid ? { bvid: found.archive.bvid } : {}),
    ...(found.archive.aid > 0 ? { aid: found.archive.aid } : {}),
  };
}
