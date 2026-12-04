import { describe, expect, it } from "vitest";
import { dailyTargetRefusal } from "./live-pump-daily-target.js";

describe("dailyTargetRefusal", () => {
  it("maps only explicit platform refusals to a replacement reason", () => {
    expect(dailyTargetRefusal({ message: "稿件不存在" })).toBe("archive-deleted");
    expect(dailyTargetRefusal({ message: "稿件分P数量已达上限" })).toBe("archive-full");
    expect(dailyTargetRefusal({ reason: "archive-deleted" })).toBe("archive-deleted");
    expect(dailyTargetRefusal({ reason: "archive-full" })).toBe("archive-full");
  });

  it("never treats generic errors as permission to create a second manuscript", () => {
    expect(dailyTargetRefusal(undefined)).toBeUndefined();
    expect(dailyTargetRefusal(null)).toBeUndefined();
    expect(dailyTargetRefusal({ message: "网络错误" })).toBeUndefined();
    expect(dailyTargetRefusal({ message: "稿件不存在 (重试后仍失败)" })).toBeUndefined();
    expect(dailyTargetRefusal({ reason: "unknown" })).toBeUndefined();
  });
});
