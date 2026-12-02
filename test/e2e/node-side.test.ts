import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalTransport, Transport } from "@drec/orchestrator";
import { FULL_CLEANUP, Scenario } from "./harness/scenario.js";
import { pastStartMs } from "./harness/fake-recordings.js";
import { expectLegalTrail, expectSourceSidecarsKept } from "./harness/invariants.js";

let scenario: Scenario | undefined;

afterEach(() => {
  scenario?.dispose();
  scenario = undefined;
});

describe("e2e: node-side upload finalization guard", () => {
  it("holds before dispatch and retains source media without native member identity", async () => {
    const nodePipeline = vi.fn(async () => ({ ok: true, bv: "BV1TEST" }));
    scenario = await Scenario.create({
      cfg: { steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false }, cleanup: FULL_CLEANUP },
      wrapTransport: (base: LocalTransport): Transport => {
        const transport = base as unknown as Transport & Record<string, unknown>;
        transport.nodeCapabilities = async () => ({ biliup: true, cookies: true, diskFreeGB: 500, cjkFonts: false });
        transport.nodePipeline = nodePipeline;
        return transport;
      },
    });
    scenario.record({ sessions: [{ startMs: pastStartMs(0, 10, 0), segments: 3, segSec: 600 }] });

    await scenario.reconcile();

    const key = scenario.onlyKey();
    expect(scenario.stateTrail(key)).toEqual(["pending", "syncing", "needs_manual"]);
    expect(scenario.ledger.get(key)?.error).toContain("native member identity qualification");
    expectLegalTrail(scenario, key);
    expect(nodePipeline).not.toHaveBeenCalled();
    expect(scenario.fake.calls).toEqual([]);
    expect(scenario.fake.draftCount).toBe(0);
    expect(scenario.recordingFiles().filter((file) => file.endsWith(".ts"))).toHaveLength(3);
    expectSourceSidecarsKept(scenario);
  });
});
