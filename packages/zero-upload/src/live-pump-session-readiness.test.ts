import { describe, expect, it } from "vitest";
import { formatSessionReadiness } from "./live-pump-session-readiness.js";

const req = 1_000_000;

describe("会话就绪耗时描述", () => {
  it("迟到后又就绪：两个事实都保留", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionLateMs: req + 4_000, sessionReadyMs: req + 12_500 }))
      .toBe("会话迟到 4.0s(就绪 12.5s)");
  });

  it("按时就绪：只报就绪耗时", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionReadyMs: req + 3_250 })).toBe("会话就绪 3.3s");
  });

  it("只迟到未就绪：报迟到耗时", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req, sessionLateMs: req + 6_000 })).toBe("会话迟到 6.0s");
  });

  it("都没发生：报当前未就绪时长", () => {
    expect(formatSessionReadiness({ sessionRequestedMs: req }, req + 2_000)).toBe("会话未就绪(2.0s)");
  });

  it("没有发起时刻：不输出", () => {
    expect(formatSessionReadiness({}, req)).toBeUndefined();
  });
});
