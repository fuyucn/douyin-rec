// ts/test/post/concat.test.ts
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupSessions, groupSessionsInDir, sortSegments } from "./concat.js";

describe("会话分组 / 分段排序", () => {
  it("sortSegments 按段号数字排序（非字典序） | groupSessions 按会话基名聚合 .ts 与 .xml", async () => {
  await (() => {
    const files = ["a_PART010.ts", "a_PART002.ts", "a_PART000.ts"];
    expect(sortSegments(files)).toEqual(["a_PART000.ts", "a_PART002.ts", "a_PART010.ts"]);
  })();
  await (() => {
    const g = groupSessions([
      "野原_2026-06-10_00-23-33-PART000.ts",
      "野原_2026-06-10_00-23-33-PART001.ts",
      "野原_2026-06-10_00-23-33.xml",
      "别人_2026-06-10_01-00-00.ts",
    ]);
    expect(g["野原_2026-06-10_00-23-33"].ts).toHaveLength(2);
    expect(g["野原_2026-06-10_00-23-33"].xml).toBe("野原_2026-06-10_00-23-33.xml");
    expect(g["野原_2026-06-10_00-23-33"].segmentXmls).toEqual([]);
    expect(g["别人_2026-06-10_01-00-00"].ts).toHaveLength(1);
  })();
}, 10000);

  it("groupSessions 收集 DLR per-segment xml，与 ts 按段号对齐 | groupSessions 认 .flv 分段（mesio 引擎,低配无 ffmpeg 路径）", async () => {
  await (() => {
    const g = groupSessions([
      "主播_2026-06-11_15-01-27_002.ts",
      "主播_2026-06-11_15-01-27_000.ts",
      "主播_2026-06-11_15-01-27_001.ts",
      "主播_2026-06-11_15-01-27_002.xml",
      "主播_2026-06-11_15-01-27_000.xml",
      "主播_2026-06-11_15-01-27_001.xml",
    ]);
    const s = g["主播_2026-06-11_15-01-27"];
    expect(s.ts).toEqual([
      "主播_2026-06-11_15-01-27_000.ts",
      "主播_2026-06-11_15-01-27_001.ts",
      "主播_2026-06-11_15-01-27_002.ts",
    ]);
    expect(s.segmentXmls).toEqual([
      "主播_2026-06-11_15-01-27_000.xml",
      "主播_2026-06-11_15-01-27_001.xml",
      "主播_2026-06-11_15-01-27_002.xml",
    ]);
    expect(s.xml).toBeNull(); // 无会话级 {base}.xml
  })();
  await (() => {
    const g = groupSessions([
      "mesio测试_2026-06-15_21-09-37_001.flv",
      "mesio测试_2026-06-15_21-09-37_000.flv",
      "mesio测试_2026-06-15_21-09-37_002.flv",
    ]);
    const s = g["mesio测试_2026-06-15_21-09-37"];
    expect(s.ts).toEqual([
      "mesio测试_2026-06-15_21-09-37_000.flv",
      "mesio测试_2026-06-15_21-09-37_001.flv",
      "mesio测试_2026-06-15_21-09-37_002.flv",
    ]);
  })();
}, 10000);

  it("sortSegments 对 .flv 同样按段号排序 | groupSessions 同时存在会话级 xml 与 per-segment xml（向后兼容）", async () => {
  await (() => {
    const files = ["a_010.flv", "a_002.flv", "a_000.flv"];
    expect(sortSegments(files)).toEqual(["a_000.flv", "a_002.flv", "a_010.flv"]);
  })();
  await (() => {
    const g = groupSessions([
      "主播_2026-06-11_15-01-27_000.ts",
      "主播_2026-06-11_15-01-27_000.xml",
      "主播_2026-06-11_15-01-27.xml",          // 合并产物会话级 xml
    ]);
    const s = g["主播_2026-06-11_15-01-27"];
    expect(s.xml).toBe("主播_2026-06-11_15-01-27.xml");
    expect(s.segmentXmls).toEqual(["主播_2026-06-11_15-01-27_000.xml"]);
  })();
}, 10000);

  it("后缀大小写混写(-part / _Part)与 PART 归同一会话并按段号数字排序", () => {
    const g = groupSessions([
      "主播_2026-06-10_00-23-33-part010.ts",
      "主播_2026-06-10_00-23-33-PART002.ts",
      "主播_2026-06-10_00-23-33_Part000.ts",
      "主播_2026-06-10_00-23-33.xml",
    ]);
    expect(Object.keys(g)).toEqual(["主播_2026-06-10_00-23-33"]);
    expect(g["主播_2026-06-10_00-23-33"].ts).toEqual([
      "主播_2026-06-10_00-23-33_Part000.ts",
      "主播_2026-06-10_00-23-33-PART002.ts",
      "主播_2026-06-10_00-23-33-part010.ts",
    ]);
    expect(g["主播_2026-06-10_00-23-33"].xml).toBe("主播_2026-06-10_00-23-33.xml");
  });
});

describe("groupSessionsInDir(issue #143:目录上分组读边车声明)", () => {
  const A = "主播_2026-06-27_08-00-00";
  const B = "主播_2026-06-27_09-00-00";
  const mk = (sidecarA: object | null, extension = ".mp4"): string => {
    const dir = mkdtempSync(join(tmpdir(), "gsd-"));
    writeFileSync(join(dir, `${A}${extension}`), "x");
    writeFileSync(join(dir, `${B}.ts`), "x");
    if (sidecarA) writeFileSync(join(dir, `${A}.session.json`), JSON.stringify(sidecarA));
    return dir;
  };

  it("does not treat an unmarked archive MP4 as a recording source", () => {
    const g = groupSessionsInDir(mk(null));
    expect(g[A]).toBeUndefined();
    expect(g[B]?.ts).toEqual([`${B}.ts`]);
  });

  it("continues reading legacy sidecar-marked MKV recordings", () => {
    const g = groupSessionsInDir(mk({ nodeFormat: "mkv" }, ".mkv"));
    expect(g[A]?.ts).toEqual([`${A}.mkv`]);
    expect(g[B]?.ts).toEqual([`${B}.ts`]);
  });
});
