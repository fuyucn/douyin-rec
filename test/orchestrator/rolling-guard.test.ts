import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { tryRollingShortCircuit } from "../../packages/orchestrator/src/pipeline.js";
import type { Broadcast } from "../../packages/orchestrator/src/identity.js";
import type { NodeRecording, Transport } from "../../packages/orchestrator/src/transport.js";

const KEY = "douyin:test-room:2026-12-03";
const BV = "BV" + "legacy";
let dir: string;
let ledger: SyncLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rolling-guard-"));
  ledger = new SyncLedger(join(dir, "drec.db"));
  ledger.upsertPending(KEY);
  for (const state of ["syncing", "merging", "uploading"] as const) ledger.setState(KEY, state);
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

type Rolling = NonNullable<NodeRecording["rolling"]>;
function member(workerId: string, sessionBase: string, rolling?: Rolling, tsFiles: string[] = []): Broadcast["members"][number] {
  return {
    workerId,
    rec: {
      roomSlug: "test-room", platform: "douyin", sessionBase, tsFiles,
      startMs: 1_000, endMs: 2_000, durationSec: 1, totalGapSec: 0, rolling,
    },
  };
}

function run(members: Broadcast["members"], countParts?: (bv: string) => Promise<number | null>) {
  const notify = vi.fn();
  const jlog = vi.fn();
  const sleep = vi.fn(async () => {});
  const pull = vi.fn(async () => {});
  const cleanup = vi.fn(async () => {});
  const transports = new Map<string, Transport>(["node-1", "node-2"].map((id): [string, Transport] => [id, {
    id, listInventory: vi.fn(async () => ({ workerId: id, recordings: [] })),
    isDone: vi.fn(async () => true), pull, cleanup,
  }]));
  const result = tryRollingShortCircuit({
    streamKey: KEY, cfg: { steps: { burnDanmu: false, burnLivechat: false } },
    members, ledger, transports, notify, jlog, countParts, readback: { sleep },
  });
  return { result, notify, jlog, sleep, pull, cleanup };
}

function expectManual(result: ReturnType<typeof run>): void {
  expect(result.result).toMatchObject({ state: "needs_manual" });
  expect(ledger.get(KEY)?.state).toBe("needs_manual");
  expect(ledger.doneParts(KEY, "plain")).toEqual(new Set());
  expect(result.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
  expect(result.pull).not.toHaveBeenCalled();
  expect(result.cleanup).not.toHaveBeenCalled();
}

describe("legacy intent and ambiguity remain manual without a BV", () => {
  it.each(["create", "append"] as const)("holds an interrupted %s instead of starting the whole-order pipeline", kind => {
    const result = run([member("node-1", "session-1", { uploading: { index: 0, kind } }, ["/recordings/session-1_000.ts"])]);
    expectManual(result);
    expect(result.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
    expect(result.jlog).toHaveBeenCalled();
    expect(ledger.get(KEY)?.error).toBeTruthy();
  });

  it("holds an ambiguous part even if no archive identifier survived", () => {
    expectManual(run([member("node-1", "session-1", { confirmed: [], ambiguous: [0] }, ["/recordings/session-1_000.ts"])]));
  });

  it("does not hide an interrupted create behind another session's BV", () => {
    expectManual(run([
      member("node-1", "session-1", { bv: BV, confirmed: [0, 1] }),
      member("node-1", "session-2", { uploading: { index: 0, kind: "create" } }, ["/recordings/session-2_000.ts"]),
    ]));
    expect(ledger.get(KEY)?.bv ?? null).toBeNull();
  });

  it("does not certify older sidecars that have confirmations but no intent field", () => {
    expectManual(run([member("node-1", "session-1", { bv: BV, confirmed: [0], ambiguous: [] })]));
  });

  it("treats confirmations without a BV as historical evidence, not permission to upload", () => {
    expectManual(run([member("node-1", "session-1", { confirmed: [0], ambiguous: [] })]));
  });

  it("leaves a recording with no rolling sidecar untouched", () => {
    expect(run([member("node-1", "session-1", undefined, ["/recordings/session-1_000.ts"])]).result).toBeNull();
  });
});

describe("legacy multi-session and multi-node safety", () => {
  it("holds when a second session on the same node retains unconfirmed sources", () => {
    expectManual(run([
      member("node-1", "session-1", { bv: BV, confirmed: [0] }),
      member("node-1", "session-2", undefined, ["/recordings/session-2_000.ts", "/recordings/session-2_001.ts"]),
    ]));
  });

  it("does not use a redundant recording on another node to certify the legacy uploader", () => {
    expectManual(run([
      member("node-1", "session-1", { bv: BV, confirmed: [0] }),
      member("node-2", "session-1", undefined, ["/recordings/session-1_000.ts"]),
    ]));
  });

  it.each(["node-1", "node-2"])("holds conflicting archives even when the second writer is %s", secondWorker => {
    expectManual(run([
      member("node-1", "session-1", { bv: BV, confirmed: [0] }),
      member(secondWorker, "session-2", { bv: "BV" + "other", confirmed: [0] }),
    ]));
    expect(ledger.get(KEY)?.bv ?? null).toBeNull();
  });
});

describe("public part counts are not qualified rolling completion proof", () => {
  it.each([
    ["matching", async () => 2],
    ["short", async () => 1],
    ["higher", async () => 5],
    ["unreadable", async () => null],
    ["failed", async () => { throw new Error("Readback failed"); }],
  ] as const)("does not publish done or schedule delayed count reads for a %s result", async (_name, readCount) => {
    const countParts = vi.fn(readCount);
    const result = run([member("node-1", "session-1", { bv: BV, confirmed: [0, 1], ambiguous: [] })], countParts);
    expectManual(result);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(countParts).not.toHaveBeenCalled();
    expect(result.sleep).not.toHaveBeenCalled();
    expect(ledger.getNodeStates(KEY)).toEqual([]);
    expect(ledger.get(KEY)?.bv ?? null).toBeNull();
    expect(result.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
  });
});
