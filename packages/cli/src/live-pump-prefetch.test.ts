import { describe, expect, it } from "vitest";
import { DEFAULT_PREFETCH_RATIO, envPrefetchRatio, resolvePrefetchRatio } from "./live-pump-prefetch.js";

describe("直播直传预取比例", () => {
  it("缺省/空值用默认 0.8", () => {
    expect(resolvePrefetchRatio(undefined)).toBe(DEFAULT_PREFETCH_RATIO);
    expect(resolvePrefetchRatio("  ")).toBe(DEFAULT_PREFETCH_RATIO);
  });

  it("接受 0.1–0.95 内的值", () => {
    expect(resolvePrefetchRatio("0.3")).toBe(0.3);
    expect(resolvePrefetchRatio("0.1")).toBe(0.1);
    expect(resolvePrefetchRatio("0.95")).toBe(0.95);
  });

  it("越界钳制，非数字回落默认", () => {
    expect(resolvePrefetchRatio("0")).toBe(0.1);
    expect(resolvePrefetchRatio("1")).toBe(0.95);
    expect(resolvePrefetchRatio("abc")).toBe(DEFAULT_PREFETCH_RATIO);
  });

  it("从环境变量读取", () => {
    expect(envPrefetchRatio({ DREC_LIVE_PREFETCH_RATIO: "0.4" } as NodeJS.ProcessEnv)).toBe(0.4);
    expect(envPrefetchRatio({} as NodeJS.ProcessEnv)).toBe(DEFAULT_PREFETCH_RATIO);
  });
});
