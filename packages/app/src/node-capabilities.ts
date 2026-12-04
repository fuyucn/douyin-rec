/**
 * Node capability probe used by zero-disk, drain and processor-enqueue checks.
 * Node-side whole-order upload was removed; this probe no longer advertises biliup/cookies/fonts.
 */
import { freeGBOf } from "@drec/core";

export async function probeNodeCapabilities(dataRoot: string): Promise<{
  diskFreeGB: number;
  zeroDisk: boolean;
  drain: boolean;
  dailyDraft: boolean;
}> {
  let diskFreeGB = 0;
  try {
    const { statfs } = await import("node:fs/promises");
    const st = await statfs(dataRoot);
    diskFreeGB = freeGBOf(st);
  } catch {
    /* directory missing */
  }
  return { diskFreeGB, zeroDisk: true, drain: true, dailyDraft: true };
}
