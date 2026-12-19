import { describe, expect, it } from "vitest";
import { legacyHubTarget } from "../../packages/web/src/lib/legacy-route.js";

describe("legacyHubTarget", () => {
  it("redirects legacy room links to the room route and other Hub links to the room list", () => {
    expect(legacyHubTarget()).toBe("/rooms");
    expect(legacyHubTarget("douyin.123/other")).toBe("/rooms/douyin.123%2Fother");
  });
});
