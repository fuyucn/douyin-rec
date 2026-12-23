/**
 * room-alert.ts — what one `/rooms` alert row shows beyond the room name and reason. Pure, tested.
 */
import type { RoomDTO, Task } from "../api/client";
import { runNeedsAttention, type RoomStatus } from "./room-status";
import { fmtDateTimeInTz } from "./tz";
import { zeroDiskNeedsAttention } from "./zero-disk-status";

/**
 * When the alert happened, from recorded facts only; null = unknown, so the row shows no time.
 * Probe times (`checkedAt`) and last-write times (`updatedAt`) are not occurrence times, and recording
 * faults (node offline / task error) have none recorded.
 */
export function alertOccurredAt(task: Task | undefined, s: RoomStatus): number | null {
  if (s.kind !== "attention") return null;
  if (s.phase?.kind === "offline" || s.phase?.kind === "error") return null;
  // A faulty run is what the row's reason text names.
  if (s.run && runNeedsAttention(s.run)) return s.run.stateSince ?? null;
  // Otherwise the alert comes from a zero-disk side node.
  const times = (task?.zeroDisk ?? []).filter(zeroDiskNeedsAttention).flatMap((z) => z.occurredAt ?? []);
  return times.length ? Math.max(...times) : null;
}

export function alertTimeText(at: number | null, tz: string): string | null {
  return at === null ? null : fmtDateTimeInTz(new Date(at), tz);
}

export function alertHref(room: Pick<RoomDTO, "key">): string {
  return `/rooms/${encodeURIComponent(room.key)}`;
}
