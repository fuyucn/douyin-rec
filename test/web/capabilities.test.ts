import { describe, expect, it } from "vitest";
import { nodeCaps, type NodeCaps } from "../../packages/web/src/lib/capabilities.js";

/** master 期望的全表(新增字段若没同步进这个表,`toEqual` 会立刻失败)。 */
const MASTER: NodeCaps = {
  rooms: true, createRoom: true, editRecording: true,
  editPipeline: true, hubRule: true, nodes: true, queue: true, mergePanel: true, runs: true,
};

/** worker(以及未探测完成):只保留录制半边。 */
const WORKER: NodeCaps = {
  rooms: true, createRoom: true, editRecording: true,
  editPipeline: false, hubRule: false, nodes: false, queue: false, mergePanel: false, runs: false,
};

/** 只有 master 才成立的能力(plans/047 §3.2)。 */
const MASTER_ONLY = ["editPipeline", "hubRule", "nodes", "queue", "mergePanel", "runs"] as const;

describe("nodeCaps", () => {
  it("master(hubEnabled=true): 全部能力可用 | worker(hubEnabled=false): 只保留录制半边,处理半边与 master 专有页全 false", async () => {
  await (() => {
    expect(nodeCaps(true)).toEqual(MASTER);
  })();
  await (() => {
    expect(nodeCaps(false)).toEqual(WORKER);
  })();
}, 10000);

  it("treats an unknown hub role as a worker and denies all six master-only capabilities", async () => {
  await (() => {
    expect(nodeCaps(null)).toEqual(nodeCaps(false));
  })();
  await (() => {
    for (const enabled of [false, null] as const) {
      const caps = nodeCaps(enabled);
      for (const key of MASTER_ONLY) expect(caps[key], `${String(enabled)} → ${key}`).toBe(false);
    }
  })();
}, 10000);

  it("keeps the shared room capabilities and exposes exactly nine fields", async () => {
  await (() => {
    for (const enabled of [true, false, null] as const) {
      const caps = nodeCaps(enabled);
      expect(caps.rooms).toBe(true);
      expect(caps.createRoom).toBe(true);
      expect(caps.editRecording).toBe(true);
    }
  })();
  await (() => {
    expect(Object.keys(nodeCaps(true)).sort()).toEqual(
      ["createRoom", "editPipeline", "editRecording", "hubRule", "mergePanel", "nodes", "queue", "rooms", "runs"].sort(),
    );
  })();
}, 10000);
});
