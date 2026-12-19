import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "@drec/core";

/** Write the session sidecar atomically. */
export function writeSessionSidecar(base: string, data: Record<string, unknown>): void {
  const file = `${base}.session.json`;
  let nodeFormat: unknown;
  try {
    nodeFormat = (JSON.parse(readFileSync(file, "utf8")) as { nodeFormat?: unknown }).nodeFormat;
  } catch {
    nodeFormat = undefined;
  }
  const output = nodeFormat === "mp4" || nodeFormat === "mkv" ? { ...data, nodeFormat } : data;
  writeFileAtomicSync(file, JSON.stringify(output));
}
