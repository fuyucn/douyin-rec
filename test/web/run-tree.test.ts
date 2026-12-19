import { describe, expect, it } from "vitest";
import { liveBroadcast, liveNode, partSteps, pipelineTree, presentSet, rollingNode, rootStateOf, treeEdges } from "../../packages/web/src/lib/run-tree.js";
import type { HubJobDTO, RollingDeliveryDTO } from "../../packages/web/src/api/client.js";
import type { LiveUploadSnapshot } from "../../packages/core/src/live-upload.js";

const MiB = 1024 * 1024;

function job(patch: Partial<HubJobDTO> = {}): HubJobDTO {
  return {
    streamKey: "douyin:1:2026-10-29", state: "merging", winnerWorker: "a", candidates: [], bv: null, error: null, fails: 0,
    updatedAt: 1, startedAt: 1, events: [], steps: [], nodeStates: [], currentStepSec: null, etaSec: null,
    videoDurationSec: null, hasLog: false, ...patch,
  };
}

function snap(patch: Partial<LiveUploadSnapshot> = {}): LiveUploadSnapshot {
  return { schemaVersion: 1, mode: "live", platform: "douyin", roomSlug: "1", state: "streaming", startedAt: 1, updatedAt: 1, parts: [], events: [], ...patch } as LiveUploadSnapshot;
}

describe("partSteps", () => {
  it("walks stream -> seal -> submit -> confirm by phase", () => {
    expect(partSteps("streaming").map((s) => s.state)).toEqual(["running", "waiting", "waiting", "waiting"]);
    expect(partSteps("submitting").map((s) => s.state)).toEqual(["done", "done", "running", "waiting"]);
    expect(partSteps("confirmed").every((s) => s.state === "done")).toBe(true);
    expect(partSteps("unconfirmed")[3].state).toBe("unknown");
    // A failed part keeps no step claim: the snapshot does not say which step failed.
    expect(partSteps("failed").every((s) => s.state === "unknown")).toBe(true);
  });
});

describe("liveNode", () => {
  it("folds confirmed parts and keeps the current part open with its byte progress | keeps a failed part open and red", async () => {
  await (() => {
    const n = liveNode(snap({
      parts: [{ index: 0, phase: "confirmed", uploadedBytes: 10, bytes: 10, chunks: 1 }, { index: 1, phase: "confirmed", uploadedBytes: 10, bytes: 10, chunks: 1 }],
      currentPart: { index: 2, phase: "streaming", uploadedBytes: 150 * MiB, bytes: 1540 * MiB, chunks: 3 },
    }), "a", "A", "winner");
    expect(n.parts.map((p) => [p.index, p.collapsed])).toEqual([[0, true], [1, true], [2, false]]);
    expect(n.confirmed).toBe(2);
    expect(n.parts[2]).toMatchObject({ state: "running", bytes: 150 * MiB, capBytes: 1540 * MiB });
  })();
  await (() => {
    const n = liveNode(snap({ parts: [{ index: 0, phase: "failed", uploadedBytes: 1, chunks: 1 }] }), "a", "A", "winner");
    expect(n.parts[0]).toMatchObject({ state: "failed", collapsed: false });
    expect(n.parts[0].steps.some((s) => s.state === "done")).toBe(false);
  })();
}, 10000);
});

describe("rollingNode", () => {
  it("has counts only: the uploading segment is the single open row, the rest are counts", () => {
    const rows = [{ workerId: "a", workerName: "A", platform: "douyin", roomSlug: "1", anchorName: null, sessionBase: "s", bv: null, confirmed: 2, total: 5, ambiguous: 1, uploading: { index: 2, kind: "append" }, recording: true, checkedAt: 1 }] as RollingDeliveryDTO[];
    const n = rollingNode(rows, "a", "A", "winner");
    expect(n.confirmed).toBe(2);
    expect(n.pending).toBe(1);
    expect(n.ambiguous).toBe(1);
    expect(n.parts).toHaveLength(1);
    expect(n.parts[0].steps[2].state).toBe("running");
  });
});

describe("pipelineTree", () => {
  const name = (id: string): string => `n-${id}`;

  it("reads step states from node states first, then from step events | does not invent state: a finished old run without records shows unknown, a running one waiting", async () => {
  await (() => {
    const t = pipelineTree(job({
      steps: [{ step: "pull", phase: "done", at: 1 }, { step: "merge", phase: "start", at: 2 }],
      nodeStates: [{ node: "burn_danmu", state: "failed", error: "x", attempts: 1, updatedAt: 1 }],
    }), { steps: {}, upload: { mode: "stage" } }, name);
    const by = Object.fromEntries(t.steps.map((s) => [s.key, s.state]));
    expect(by.pull).toBe("done");
    expect(by.merge).toBe("running");
    expect(by.burn_danmu).toBe("failed");
  })();
  await (() => {
    const done = pipelineTree(job({ state: "done" }), undefined, name);
    expect(done.steps.every((s) => s.state === "unknown")).toBe(true);
    const running = pipelineTree(job({ state: "pending" }), undefined, name);
    expect(running.steps.every((s) => s.state === "waiting")).toBe(true);
  })();
}, 10000);

  it("keeps node failure details and single-step retry eligibility in the tree | upload retry nodes remain separately gated", () => {
    const failed = job({
      state: "failed",
      candidates: [{ worker: "a", coverage: 1, durationSec: 60, complete: true, isWinner: true, danmuCount: 12 }],
      nodeStates: [
        { node: "merge", state: "done", error: null, attempts: 1, updatedAt: 1 },
        { node: "upload_plain", state: "blocked", error: "previous upload failed", attempts: 2, updatedAt: 2 },
        { node: "append_danmu", state: "failed", error: "append rejected", attempts: 1, updatedAt: 3 },
      ],
    });
    const tree = pipelineTree(failed, { upload: { mode: "upload" } }, (id) => `friendly-${id}`);
    expect(tree.steps.find((step) => step.key === "upload_plain")).toMatchObject({ state: "blocked", detail: "previous upload failed", retryable: true });
    expect(tree.steps.find((step) => step.key === "append_danmu")).toMatchObject({ state: "failed", detail: "append rejected", retryable: true });
    expect(tree.candidates[0]).toMatchObject({ danmuCount: 12 });
    expect(tree.winnerWorker).toBe("friendly-a");

    const segmented = pipelineTree(failed, { steps: { mergeSegments: false }, upload: { mode: "upload" } }, name);
    expect(segmented.steps.find((step) => step.key === "append_danmu")?.retryable).toBeUndefined();
    const running = pipelineTree(job({ nodeStates: failed.nodeStates }), { upload: { mode: "upload" } }, name);
    expect(running.steps.some((step) => step.retryable)).toBe(false);
  });

  it("shows the configured pipeline nodes before the ledger records their first events | preserves node-upload alternatives and cleanup states", () => {
    const jobState = job({ state: "merging" });
    expect([...presentSet(jobState, { steps: { burnDanmu: false }, upload: { mode: "upload" }, cleanup: { sourceAfterDone: true } })])
      .toEqual(["select", "pull", "merge", "burn_livechat", "clean_verify", "upload_plain", "append_livechat", "clean_source"]);
    const nodeUpload = job({ steps: [{ step: "select", phase: "done", at: 1 }, { step: "node_upload", phase: "start", at: 2 }] });
    expect([...presentSet(nodeUpload, { upload: { mode: "upload" } })]).toContain("node_upload");
    expect([...presentSet(nodeUpload, { upload: { mode: "upload" } })]).not.toContain("pull");
  });

  it("maps candidates with friendly names and marks the winner", async () => {
  await (() => {
    const t = pipelineTree(job({ candidates: [
      { worker: "a", coverage: 1, durationSec: 3600, complete: true, isWinner: true },
      { worker: "b", coverage: 0.9, durationSec: 3500, complete: false, isWinner: false },
    ] }), undefined, name);
    expect(t.candidates.map((c) => [c.name, c.winner])).toEqual([["n-a", true], ["n-b", false]]);
    expect(t.selectState).toBe("done");
  })();
}, 10000);
});

describe("rootStateOf", () => {
  it("does not paint a normal archive close-out or a user stop as a failure", () => {
    expect(rootStateOf({ state: "needs_manual", error: "已存档待人工上传(stage 模式正常收口)" })).toBe("done");
    expect(rootStateOf({ state: "needs_manual", error: "用户停止" })).toBe("skipped");
    expect(rootStateOf({ state: "needs_manual", error: "上传失败" })).toBe("failed");
    expect(rootStateOf({ state: "needs_manual", error: null })).toBe("failed");
    expect(rootStateOf({ state: "failed", error: "x" })).toBe("failed");
    expect(rootStateOf({ state: "done", error: null })).toBe("done");
    expect(rootStateOf({ state: "merging", error: null })).toBe("running");
  });
});

describe("liveBroadcast (issue #408)", () => {
  const by = (state: string): { state: string } => ({ state });

  it("derives the root state from the snapshots instead of a hard-coded running | drops waiting snapshots: a pump waiting for the broadcast is not on air", async () => {
  await (() => {
    const root = (...states: string[]): unknown => liveBroadcast(states.map(by), (s) => s.state).state;
    expect(root("streaming")).toBe("running");
    expect(root("waiting", "submitting")).toBe("running");
    expect(root("failed")).toBe("failed");
    expect(root("stopped")).toBe("skipped");
    expect(root("finished")).toBe("done");
    expect(root("waiting")).toBe("waiting");
    expect(root()).toBe("waiting");
  })();
  await (() => {
    const mixed = liveBroadcast([by("waiting"), by("streaming")], (s) => s.state);
    expect(mixed.onAir).toEqual([by("streaming")]);
    expect(mixed.state).toBe("running");
    const idle = liveBroadcast([by("waiting")], (s) => s.state);
    expect(idle.onAir).toHaveLength(0);
    expect(idle.state).toBe("waiting");
  })();
}, 10000);

  it("works on the component's {e, s} pairs", () => {
    const pairs = [{ s: snap({ state: "waiting" }) }, { s: snap({ state: "stopped" }) }];
    const b = liveBroadcast(pairs, ({ s }) => s.state);
    expect(b.onAir).toHaveLength(1);
    expect(b.state).toBe("skipped");
  });
});

describe("treeEdges", () => {
  it("connects the root to every first-level child, including a single one | connects the root to each candidate and draws only non-winners dashed into select", async () => {
  await (() => {
    const one = liveNode(snap({ currentPart: { index: 0, phase: "streaming", uploadedBytes: 1, chunks: 1 } }), "a", "A", "winner");
    expect(treeEdges({ kind: "parts", nodes: [one] })).toEqual([["root", "n:a"], ["n:a", "p:a:0"]]);
    const noCands = pipelineTree(job(), undefined, (id) => id);
    expect(treeEdges(noCands)[0]).toEqual(["root", "sel"]);
  })();
  await (() => {
    const t = pipelineTree(job({ candidates: [
      { worker: "a", coverage: 1, durationSec: 60, complete: true, isWinner: true },
      { worker: "b", coverage: 1, durationSec: 60, complete: true, isWinner: false },
    ] }), undefined, (id) => id);
    const e = treeEdges(t);
    expect(e.filter(([f]) => f === "root").map(([, to]) => to)).toEqual(["c:a", "c:b"]);
    expect(e.filter(([, to]) => to === "sel")).toEqual([["c:a", "sel", false], ["c:b", "sel", true]]);
    expect(e.filter(([f]) => f === "sel")).toEqual([["sel", "h:pull"]]);
  })();
}, 10000);

  it("links the hub steps left to right, one edge per neighbour pair (issue #407) | puts the source cleanup state on every candidate, losers included (issue #407)", async () => {
  await (() => {
    const t = pipelineTree(job({ steps: [{ step: "pull", phase: "done", at: 1 }, { step: "merge", phase: "start", at: 2 }] }), undefined, (id) => id);
    expect(treeEdges(t)).toEqual([["root", "sel"], ["sel", "h:pull"], ["h:pull", "h:merge"]]);
  })();
  await (() => {
    const cands = [
      { worker: "a", coverage: 1, durationSec: 60, complete: true, isWinner: true },
      { worker: "b", coverage: 1, durationSec: 60, complete: true, isWinner: false },
    ];
    const withClean = pipelineTree(job({ candidates: cands, steps: [{ step: "clean_source", phase: "done", at: 1 }] }), undefined, (id) => id);
    expect(withClean.candidates.map((c) => c.cleanState)).toEqual(["done", "done"]);
    const without = pipelineTree(job({ candidates: cands }), undefined, (id) => id);
    expect(without.candidates.map((c) => c.cleanState)).toEqual([undefined, undefined]);
  })();
}, 10000);

  it("links a node to its folded summary only when there is something folded", () => {
    const n = liveNode(snap({ parts: [{ index: 0, phase: "confirmed", uploadedBytes: 1, bytes: 1, chunks: 1 }] }), "a", "A", "winner");
    expect(treeEdges({ kind: "parts", nodes: [n] }).some(([, to]) => to === "s:a")).toBe(true);
    const empty = liveNode(snap(), "b", "B", "standby");
    expect(treeEdges({ kind: "parts", nodes: [empty] }).some(([, to]) => to === "s:b")).toBe(false);
  });
});
