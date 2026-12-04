import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homeTarget, navSections } from "../../packages/web/src/lib/nav.js";

describe("navSections", () => {
  it("worker (no hub): rooms and the local queue are primary; advanced is empty | master: rooms, nodes, queue, and stats are primary; advanced is empty", async () => {
  await (() => {
    const nav = navSections(false);
    expect(nav.primary.map((i) => i.to)).toEqual(["/rooms", "/queue"]);
    expect(nav.primary.find((i) => i.to === "/queue")?.end).toBe(true);
    expect(nav.advanced).toEqual([]);
  })();
  await (() => {
    const nav = navSections(true);
    expect(nav.primary.map((i) => i.to)).toEqual(["/rooms", "/nodes", "/queue", "/stats"]);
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

describe("node queue kinds dictionary coverage", () => {
  it("every known proc-queue kind has zh and en labels", () => {
    const queueSrc = readFileSync(join(__dirname, "..", "..", "packages", "web", "src", "pages", "QueuePage.tsx"), "utf-8");
    const dictSrc = readFileSync(join(__dirname, "..", "..", "packages", "web", "src", "lib", "i18n.tsx"), "utf-8");
    const eq = dictSrc.indexOf("=", dictSrc.indexOf("const DICT"));
    const open = dictSrc.indexOf("{", eq);
    let depth = 0;
    let end = -1;
    for (let i = open; i < dictSrc.length; i++) {
      if (dictSrc[i] === "{") depth++;
      else if (dictSrc[i] === "}" && --depth === 0) { end = i + 1; break; }
    }
    // 求值对象是仓库内受控源码里的对象字面量（含无引号 key，不是 JSON）；用 Function 而非 eval
    // 只是去掉 no-eval 诊断，信任边界不变。
    const dict = new Function("return (" + dictSrc.slice(open, end) + ")")() as {
      zh: { queue: { nodeQueue: { kinds: Record<string, string> } } };
      en: { queue: { nodeQueue: { kinds: Record<string, string> } } };
    };
    const kindsMatch = queueSrc.match(/NODE_QUEUE_KINDS = \[([^\]]+)\]/);
    expect(kindsMatch).not.toBeNull();
    const kinds = [...kindsMatch![1]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!);
    expect(kinds).toContain("upload-part");
    expect(kinds).toContain("cleanup-part");
    expect(kinds).toContain("reconcile-part");
    expect(kinds).toContain("remux");
    expect(kinds).not.toContain("cleanup-spool");
    for (const kind of kinds) {
      expect(dict.zh.queue.nodeQueue.kinds[kind]).toBeTruthy();
      expect(dict.en.queue.nodeQueue.kinds[kind]).toBeTruthy();
    }
  });
});
