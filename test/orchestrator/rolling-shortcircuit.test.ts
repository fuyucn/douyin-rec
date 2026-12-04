import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { tryRollingShortCircuit } from "../../packages/orchestrator/src/pipeline.js";
import type { Broadcast } from "../../packages/orchestrator/src/identity.js";
import type { NodeRecording } from "../../packages/orchestrator/src/transport.js";

const KEY = "douyin:test-room:2026-12-03";
const BV = "BV" + "legacy";
let dir: string;
let ledger: SyncLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rolling-sc-"));
  ledger = new SyncLedger(join(dir, "drec.db"));
  ledger.upsertPending(KEY);
  for (const state of ["syncing", "merging", "uploading"] as const) ledger.setState(KEY, state);
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

type Rolling = NonNullable<NodeRecording["rolling"]>;
function member(rolling?: Rolling, tsFiles: string[] = []): Broadcast["members"][number] {
  return {
    workerId: "node-1",
    rec: {
      roomSlug: "test-room", platform: "douyin", sessionBase: "session-1", tsFiles,
      startMs: 1_000, endMs: 2_000, durationSec: 1, totalGapSec: 0, rolling,
    },
  };
}

function run(members: Broadcast["members"], steps?: { burnDanmu?: boolean; burnLivechat?: boolean }) {
  const notify = vi.fn();
  const jlog = vi.fn();
  const result = tryRollingShortCircuit({
    streamKey: KEY, cfg: { steps }, members, ledger, transports: new Map(), notify, jlog,
  });
  return { result, notify, jlog };
}

function expectManual(result: ReturnType<typeof run>): void {
  expect(result.result).toMatchObject({ state: "needs_manual" });
  expect(ledger.get(KEY)?.state).toBe("needs_manual");
  expect(result.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
  expect(ledger.doneParts(KEY, "plain")).toEqual(new Set());
}

describe("legacy rolling short circuit is hold-only", () => {
  it.each([
    { burnDanmu: true, burnLivechat: false },
    { burnDanmu: false, burnLivechat: true },
    { burnDanmu: false, burnLivechat: false },
    undefined,
  ])("never certifies sidecar confirmations after a burn configuration change: %j", steps => {
    const result = run([member({ bv: BV, confirmed: [0], ambiguous: [] })], steps);
    expectManual(result);
    expect(result.jlog).toHaveBeenCalled();
    expect(result.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
    expect(ledger.get(KEY)?.bv ?? null).toBeNull();
  });

  it("preserves the ambiguous-part hold even when another part has a BV", () => {
    expectManual(run([member({ bv: BV, confirmed: [0], ambiguous: [1] })]));
  });

  it("does not ignore retained unconfirmed source segments", () => {
    expectManual(run([member({ bv: BV, confirmed: [0] }, ["/recordings/session-1_001.ts"])]));
  });

  it("does not turn session timestamps into a completed broadcast span", () => {
    const first = member({ bv: BV, confirmed: [0], ambiguous: [] });
    const second = member({ bv: BV, confirmed: [0], ambiguous: [] });
    second.rec.sessionBase = "session-2";
    second.rec.startMs = 500;
    second.rec.endMs = 1_500;
    expectManual(run([first, second]));
    expect(ledger.getCandidates(KEY)).toEqual([]);
  });
});

describe("historical queue hints cannot select a second upload path", () => {
  it("holds a legacy queue before its first BV rather than leaving it retryable", () => {
    expectManual(run([member({ queueOrderKey: "legacy-order", confirmed: [], ambiguous: [] },
      ["/recordings/session-1_000.ts"])]));
  });

  it("does not close a held legacy order when the sidecar later gains a BV and loses its files", () => {
    expectManual(run([member({ queueOrderKey: "legacy-order" }, ["/recordings/session-1_000.ts"])]));
    const held = ledger.get(KEY);
    const events = ledger.getEvents(KEY);
    const again = run([member({ queueOrderKey: "legacy-order", bv: BV, confirmed: [0], ambiguous: [] })]);
    expectManual(again);
    expect(ledger.get(KEY)).toEqual(held);
    expect(ledger.getEvents(KEY)).toEqual(events);
  });

  it.each([0, 1, 9_999_999_999_999])("does not let sidecar freshness authorize legacy progress: %s", updatedAt => {
    expectManual(run([member({ queueOrderKey: "legacy-order", bv: BV, confirmed: [0], updatedAt },
      ["/recordings/session-1_001.ts"])]));
  });

  it("keeps an interrupted create manual even when a legacy queue key exists", () => {
    expectManual(run([member({ queueOrderKey: "legacy-order", uploading: { index: 0, kind: "create" } },
      ["/recordings/session-1_000.ts"])]));
  });

  it("does not let a historical Hub ownership hint opt into the Hub uploader", () => {
    const historical: Rolling & { hubOrderKey: string } = {
      confirmed: [], ambiguous: [], hubOrderKey: "legacy-hub-order",
    };
    expectManual(run([member(historical, ["/recordings/session-1_000.ts"])]));
  });

  it.each(["needs_manual", "done"] as const)("preserves an existing %s verdict, BV and review mark", state => {
    ledger.setBv(KEY, BV);
    ledger.setState(KEY, state, { error: "Keep the human decision" });
    if (state === "needs_manual") ledger.ackManual(KEY, "Reviewed; do not replay");
    const before = ledger.get(KEY);
    const events = ledger.getEvents(KEY);
    const result = run([member({ queueOrderKey: "legacy-order", confirmed: [0] })]);
    expect(result.result).toMatchObject({ state, bv: BV });
    expect(ledger.get(KEY)).toEqual(before);
    expect(ledger.getEvents(KEY)).toEqual(events);
    expect(result.notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "uploadDone" }));
  });

  it("does not append repeated state events for the same manual hold", () => {
    const members = [member({ queueOrderKey: "legacy-order" })];
    expectManual(run(members));
    const events = ledger.getEvents(KEY);
    expectManual(run(members));
    expect(ledger.getEvents(KEY)).toEqual(events);
  });

  it("leaves native protocol members to asynchronous qualified reconciliation", () => {
    expect(run([member({ queueProtocolVersion: 1, queueOrderKey: "native-order", confirmed: [0] })]).result).toBeNull();
    expect(ledger.get(KEY)?.state).toBe("uploading");
  });

  it("does not claim an ordinary recording without rolling evidence", () => {
    expect(run([member(undefined, ["/recordings/session-1_000.ts"])]).result).toBeNull();
    expect(ledger.get(KEY)?.state).toBe("uploading");
  });
});
