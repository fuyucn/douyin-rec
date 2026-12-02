/**
 * Node-local upload gates shared by rolling / zero-disk paths.
 *
 * This module used to live in node-pipeline.ts (the removed node-side whole-order uploader).
 * The node upload slot and rate-limit gate are still required by recording-time upload paths.
 */
import { readFileSync } from "node:fs";
import { UploadGate, openUploadLimitStore, openUploadSlot, type UploadGateStore, type UploadSlot } from "@drec/core";
import { biliAccountKey, biliAccountKeyFromCookiesJson } from "@drec/bilibili-api";
import { procQueueDbPath, rootBiliupCookies, rootDbPath } from "./paths.js";

export interface NodeUploadGateOpts {
  store?: UploadGateStore;
  accountKey?: string;
  rateLimit?: number;
  windowMs?: number;
  cooldownMs?: number;
  warn?: (msg: string) => void;
}

/** Parse the upload account key from local biliup cookies; unknown falls back to the shared bucket. */
export function resolveUploadAccountKey(cookiesPath?: string): string {
  const p = cookiesPath ?? process.env.BILIUP_COOKIE ?? rootBiliupCookies();
  try {
    return biliAccountKeyFromCookiesJson(readFileSync(p, "utf-8"));
  } catch {
    return biliAccountKey(null);
  }
}

export function openNodeUploadSlot(opts: { log?: (m: string) => void } = {}): UploadSlot | null {
  return openUploadSlot(procQueueDbPath(), { concurrency: 1, ...(opts.log ? { log: opts.log } : {}) });
}

export const NODE_UPLOAD_RATE_LIMIT = 5;
export const NODE_UPLOAD_WINDOW_MS = 600_000;
export const NODE_UPLOAD_COOLDOWN_MS = 1_800_000;

export function openNodeUploadGate(opts: NodeUploadGateOpts = {}): UploadGate {
  const warn = opts.warn ?? ((m: string) => console.error(m));
  return new UploadGate({
    store: opts.store ?? openUploadLimitStore(rootDbPath(), { log: warn }),
    rateLimit: opts.rateLimit ?? NODE_UPLOAD_RATE_LIMIT,
    windowMs: opts.windowMs ?? NODE_UPLOAD_WINDOW_MS,
    cooldownMs: opts.cooldownMs ?? NODE_UPLOAD_COOLDOWN_MS,
    warn,
  });
}
