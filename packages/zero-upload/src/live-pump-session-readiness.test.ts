import { describe, expect, it } from "vitest";
import { formatSessionReadiness } from "./live-pump-session-readiness.js";

const req = 1_000_000;

describe("会话时序描述", () => {
  it("建好与用上分开报：建好 0.3s、预取提前 37.9s", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionReadyMs: req + 300, sessionAttachedMs: req + 37_900 }))
      .toBe("会话建好 0.3s(预取提前 37.9s)");
  });

  it("只建好未 attach：报建好耗时", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionReadyMs: req + 486 })).toBe("会话建好 0.5s");
  });

  it("已 attach 但缺建好时刻：明确写耗时未知", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionAttachedMs: req + 2_000 }))
      .toBe("预取提前 2.0s(建会话耗时未知)");
  });

  it("都未发生：报预取已等多久", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req }, req + 4_000)).toBe("预取已 4.0s,会话未建好");
  });

  it("没有发起时刻：不输出", () => {
    expect(formatSessionReadiness({}, req)).toBeUndefined();
  });
});
