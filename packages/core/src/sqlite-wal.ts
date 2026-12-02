import type { DatabaseSync } from "node:sqlite";

function sleepSync(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { /* no-op: retry immediately if Atomics is unavailable */ }
}

/**
 * Switch to WAL with bounded retries. `journal_mode=WAL` needs an exclusive lock and ignores the
 * connection's busy_timeout, so a concurrent fresh initializer can fail it transiently. Non-lock
 * errors (for example read-only media) are returned to the caller unless bestEffort is set.
 */
export function enableWalMode(
  db: DatabaseSync,
  opts: { retries?: number; bestEffort?: boolean; synchronous?: boolean; onRetry?: (attempt: number) => void } = {},
): void {
  const retries = opts.retries ?? 200;
  for (let i = 0; ; i++) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      if (opts.synchronous) db.exec("PRAGMA synchronous=NORMAL");
      return;
    } catch (error) {
      const locked = /locked|busy/i.test(String((error as Error)?.message ?? error));
      if (!locked) {
        if (opts.bestEffort) return;
        throw error;
      }
      if (i >= retries) throw error;
      opts.onRetry?.(i);
      sleepSync(5 + Math.random() * 25);
    }
  }
}
