// packages/orchestrator/src/unclaimed.test.ts
import { describe, it, expect } from "vitest";
import { classifyUnclaimedFiles, inferRoomFromSiblings, segmentSecByAnchorOf } from "./unclaimed.js";

const BASE = "a_2026-06-20_01-02-03";

describe("classifyUnclaimedFiles", () => {
  it("returns stamped + indexed MP4 segments that are not claimed, sorted by name | ignores native containers, products without stamp/index, burn products and claimed files", async () => {
  await (() => {
    const hits = classifyUnclaimedFiles([`${BASE}_001.mp4`, `${BASE}_000.mp4`], new Set());
    expect(hits).toEqual([
      { file: `${BASE}_000.mp4`, sessionBase: BASE, segmentIndex: 0 },
      { file: `${BASE}_001.mp4`, sessionBase: BASE, segmentIndex: 1 },
    ]);
  })();
  await (() => {
    const files = [
      `${BASE}_000.ts`, `${BASE}_001.flv`,
      `${BASE}_part1.mp4`,
      "a_2026-06-20.mp4", "a_2026-06-20_000.mp4",
      `${BASE}.mp4`,
      "x_danmu.mp4",
      `${BASE}_002.mp4`,
    ];
    expect(classifyUnclaimedFiles(files, new Set([`${BASE}_002.mp4`]))).toEqual([]);
  })();
}, 10000);

  it("continues reporting legacy sidecar-marked MKV files when unclaimed", () => {
    expect(classifyUnclaimedFiles([`${BASE}_000.mkv`], new Set())).toEqual([
      { file: `${BASE}_000.mkv`, sessionBase: BASE, segmentIndex: 0 },
    ]);
  });

  it("claimed set is honoured: the same name is reported when not claimed | ignores suspect intermediates, sidecar temps and atomic temps", async () => {
  await (() => {
    expect(classifyUnclaimedFiles([`${BASE}_002.mp4`], new Set())).toHaveLength(1);
  })();
  await (() => {
    const files = [
      `${BASE}_000.mp4.drec-suspect`,
      `${BASE}.session.json.123.ab12cd34.tmp`,
      `${BASE}.session.json.tmp`,
      `.${BASE}_000.part.mp4`,
    ];
    expect(classifyUnclaimedFiles(files, new Set())).toEqual([]);
  })();
}, 10000);
});

describe("inferRoomFromSiblings", () => {
  it("returns the pair when every sibling agrees | returns null on disagreement, empty input or a sibling missing roomSlug", async () => {
  await (() => {
    const s = { platform: "douyin", roomSlug: "1" };
    expect(inferRoomFromSiblings([s, { ...s }])).toEqual(s);
  })();
  await (() => {
    expect(inferRoomFromSiblings([{ platform: "douyin", roomSlug: "1" }, { platform: "douyin", roomSlug: "2" }])).toBeNull();
    expect(inferRoomFromSiblings([])).toBeNull();
    expect(inferRoomFromSiblings([{ platform: "douyin", roomSlug: "1" }, { platform: "douyin" }])).toBeNull();
  })();
}, 10000);
});

describe("segmentSecByAnchorOf", () => {
  it("maps both name and anchorName to segmentSec | skips null/empty names and unusable segmentSec (missing, null, 0, negative, NaN, Infinity)", async () => {
  await (() => {
    expect(segmentSecByAnchorOf([{ name: "n", anchorName: "a", segmentSec: 600 }])).toEqual({ n: 600, a: 600 });
  })();
  await (() => {
    const tasks = [
      { name: null, anchorName: "", segmentSec: 900 },
      { name: "missing", anchorName: null },
      { name: "null", anchorName: null, segmentSec: null },
      { name: "zero", anchorName: null, segmentSec: 0 },
      { name: "neg", anchorName: null, segmentSec: -1 },
      { name: "nan", anchorName: null, segmentSec: Number.NaN },
      { name: "inf", anchorName: null, segmentSec: Number.POSITIVE_INFINITY },
    ];
    expect(segmentSecByAnchorOf(tasks)).toEqual({});
  })();
}, 10000);

  it("returns an empty map for no tasks", () => {
    expect(segmentSecByAnchorOf([])).toEqual({});
  });
});
