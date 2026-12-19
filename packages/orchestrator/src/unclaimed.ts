// packages/orchestrator/src/unclaimed.ts
// Detection of MP4 segments that groupSessions does not claim. Pure helpers only;
// the filesystem pass lives in scan.ts.
import { isAtomicTempName, LEGACY_NODE_FORMAT_EXTS, segmentIndexOf, STAGE_EXTS, stampedSessionBaseOf } from "@drec/core";
import { isSplitPartName } from "@drec/post-process";

export type SidecarShape = "missing" | "unparsable" | "minimal" | "full";

export interface UnclaimedSegment {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  sessionBase: string;
  segmentIndex: number;
  /** Recording start epoch ms; null when neither the sidecar nor the filename yields one. */
  stampMs: number | null;
  stampSource: "sidecar" | "filename" | null;
  sidecar: SidecarShape;
  platform: string | null;
  roomSlug: string | null;
  /** Configured segment length of the anchor's task; null when unknown. */
  segmentSec: number | null;
}

/** Max orphan segments reported per scan; the rest are counted in `unclaimedTruncated`. */
export const UNCLAIMED_CAP = 200;

/**
 * Stamped + indexed MP4 file names that are not in `claimed`. Native containers, atomic temps,
 * runner/suspect intermediates, split parts and unstamped/unindexed products never match.
 */
export function classifyUnclaimedFiles(
  files: readonly string[],
  claimed: ReadonlySet<string>,
): Array<{ file: string; sessionBase: string; segmentIndex: number }> {
  const out: Array<{ file: string; sessionBase: string; segmentIndex: number }> = [];
  for (const file of files) {
    if (isAtomicTempName(file)) continue;
    if (![...STAGE_EXTS, ...LEGACY_NODE_FORMAT_EXTS].some((ext) => file.toLowerCase().endsWith(ext))) continue;
    if (isSplitPartName(file) || claimed.has(file)) continue;
    const sessionBase = stampedSessionBaseOf(file);
    const segmentIndex = segmentIndexOf(file);
    if (sessionBase === undefined || segmentIndex < 0) continue;
    out.push({ file, sessionBase, segmentIndex });
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The room shared by every sibling sidecar; null when there are none or they disagree. */
export function inferRoomFromSiblings(
  siblings: ReadonlyArray<{ platform?: string; roomSlug?: string }>,
): { platform: string; roomSlug: string } | null {
  const first = siblings[0];
  if (!first?.platform || !first.roomSlug) return null;
  const { platform, roomSlug } = first;
  return siblings.every((s) => s.platform === platform && s.roomSlug === roomSlug) ? { platform, roomSlug } : null;
}

const SIDECAR_SHAPES: ReadonlySet<unknown> = new Set<SidecarShape>(["missing", "unparsable", "minimal", "full"]);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrOrNull = (v: unknown): boolean => v === null || isStr(v);
const isNumOrNull = (v: unknown): boolean => v === null || isNum(v);

function isUnclaimedSegment(v: unknown): v is UnclaimedSegment {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  return (
    isStr(s.path) && isStr(s.sessionBase) &&
    isNum(s.sizeBytes) && isNum(s.mtimeMs) && isNum(s.segmentIndex) &&
    isNumOrNull(s.stampMs) &&
    (s.stampSource === null || s.stampSource === "sidecar" || s.stampSource === "filename") &&
    SIDECAR_SHAPES.has(s.sidecar) &&
    isStrOrNull(s.platform) && isStrOrNull(s.roomSlug) &&
    isNumOrNull(s.segmentSec)
  );
}

/**
 * Validate the orphan fields of a worker's `_inventory` payload. Any malformed part yields
 * undefined (= unknown), the same as an old worker that does not report them.
 */
export function parseUnclaimedPayload(raw: { unclaimedSegments?: unknown; unclaimedTruncated?: unknown }):
  { unclaimedSegments: UnclaimedSegment[]; unclaimedTruncated: number } | undefined {
  const { unclaimedSegments, unclaimedTruncated } = raw;
  if (!Array.isArray(unclaimedSegments)) return undefined;
  if (!Number.isInteger(unclaimedTruncated) || (unclaimedTruncated as number) < 0) return undefined;
  if (!unclaimedSegments.every(isUnclaimedSegment)) return undefined;
  return { unclaimedSegments, unclaimedTruncated: unclaimedTruncated as number };
}

/** Map task name / anchorName -> segmentSec for tasks with a usable (finite, > 0) segment length. */
export function segmentSecByAnchorOf(
  tasks: Iterable<{ name?: string | null; anchorName?: string | null; segmentSec?: number | null }>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const task of tasks) {
    const sec = task.segmentSec;
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) continue;
    if (task.name) out[task.name] = sec;
    if (task.anchorName) out[task.anchorName] = sec;
  }
  return out;
}
