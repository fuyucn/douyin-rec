import { describe, expect, it } from "vitest";
import { homeTarget, navSections } from "../../packages/web/src/lib/nav.js";

describe("navSections", () => {
  it("shows rooms and queue for workers, with nodes added for the master", async () => {
  await (() => {
    const nav = navSections(false);
    expect(nav.primary.map((i) => i.to)).toEqual(["/rooms", "/queue"]);
    expect(nav.primary.find((i) => i.to === "/queue")?.end).toBe(true);
    expect(nav.advanced).toEqual([]);
  })();
  await (() => {
    const nav = navSections(true);
    expect(nav.primary.map((i) => i.to)).toEqual(["/rooms", "/nodes", "/queue"]);
    expect(nav.primary.find((i) => i.to === "/queue")?.end).toBe(true);
    expect(nav.advanced).toEqual([]);
  })();
}, 10000);
  it("rooms also stays active on /rooms/:key", () => {
    const nav = navSections(true);
    expect(nav.primary.find((i) => i.to === "/rooms")?.end).toBeFalsy();
    expect(navSections(false).primary.find((i) => i.to === "/rooms")?.end).toBeFalsy();
  });
});

describe("homeTarget", () => {
  it("等 hub 探测完成,然后所有节点都回 Rooms", () => {
    expect(homeTarget(null)).toBeNull();
    expect(homeTarget(true)).toBe("/rooms");
    expect(homeTarget(false)).toBe("/rooms");
  });
});
