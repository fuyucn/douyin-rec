/**
 * cookie-resolution.test.ts — the per-task `useCookie` gate.
 *
 * resolveTaskCookies is the SINGLE source of truth used by BOTH recording
 * paths (task run via buildSessionForTask → opts.cookies, and the subprocess
 * path via TaskManager.spawnFor → effective.cookies → buildRecordArgs). We
 * test that shared helper directly, then assert buildRecordArgs reflects it on
 * the effective task (mirroring spawnFor) — without dragging in the real
 * recorder/Spawner/subprocess world.
 *
 * Rule:
 *   useCookie=false → null (anonymous danmu — comments only).
 *   useCookie=true  → task.cookies override, else global defaultCookies, else null.
 */
import { describe, it, expect } from "vitest";
import { TaskStore, resolveTaskCookies, type Task } from "../../packages/app/src/store.js";
import { buildRecordArgs } from "../../packages/app/src/process/record-args.js";
import { resolveTaskStreamCookies } from "../../packages/app/src/stream-cookies.js";

const GLOBAL = "sessionid=GLOBAL";

describe("resolveTaskCookies", () => {
  it("useCookie=false → null even when global cookie set | useCookie=true + global set → global cookie", async () => {
  await (() => {
    expect(resolveTaskCookies({ useCookie: false, cookies: null }, GLOBAL)).toBeNull();
  })();
  await (() => {
    expect(resolveTaskCookies({ useCookie: true, cookies: null }, GLOBAL)).toBe(GLOBAL);
  })();
}, 10000);

  it("useCookie=true + task.cookies override → override (not global) | useCookie=true + nothing set → null (anonymous)", async () => {
  await (() => {
    expect(
      resolveTaskCookies({ useCookie: true, cookies: "sessionid=OVERRIDE" }, GLOBAL),
    ).toBe("sessionid=OVERRIDE");
  })();
  await (() => {
    expect(resolveTaskCookies({ useCookie: true, cookies: null }, null)).toBeNull();
  })();
}, 10000);
});

describe("platform cookie storage", () => {
  it("stores platforms independently and keeps Douyin defaultCookies compatibility", () => {
    const store = new TaskStore(":memory:");
    store.setPlatformCookies("douyin", "sessionid=DY");
    store.setPlatformCookies("bilibili", "SESSDATA=BI");
    expect(store.getDefaultCookies()).toBe("sessionid=DY");
    expect(store.getPlatformCookies("douyin")).toBe("sessionid=DY");
    expect(store.getPlatformCookies("bilibili")).toBe("SESSDATA=BI");
    store.setPlatformCookies("bilibili", "");
    expect(store.getPlatformCookies("douyin")).toBe("sessionid=DY");
    expect(store.getPlatformCookies("bilibili")).toBeNull();
    store.close();
  });
});

/** Resolve effective cookies exactly as TaskManager.spawnFor does. */
function effective(task: Task, store: TaskStore): Task {
  return { ...task, cookies: resolveTaskStreamCookies(task, store) };
}

describe("subprocess path — effective task + buildRecordArgs", () => {
  it("useCookie=false → no --cookies even with global set | useCookie=true + global set → effective.cookies = global", async () => {
  await (() => {
    const store = new TaskStore(":memory:");
    store.setSetting("defaultCookies", GLOBAL);
    const t = store.addTask({ room: "111", useCookie: false });
    // useCookie=false → 解析为 null → spawner 不生成凭证文件;argv 也无任何凭证 flag。
    const eff = effective(t, store);
    expect(eff.cookies).toBeNull();
    expect(buildRecordArgs(eff)).not.toContain("--cookies-file");
    store.close();
  })();
  await (() => {
    const store = new TaskStore(":memory:");
    store.setSetting("defaultCookies", GLOBAL);
    const t = store.addTask({ room: "111", useCookie: true });
    expect(effective(t, store).cookies).toBe(GLOBAL);
    store.close();
  })();
}, 10000);

  it("useCookie=true + task.cookies override → effective.cookies = override | bilibili 使用 bilibiliCookies，而不是抖音 defaultCookies", async () => {
  await (() => {
    const store = new TaskStore(":memory:");
    store.setSetting("defaultCookies", GLOBAL);
    const t = store.addTask({ room: "111", useCookie: true, cookies: "sessionid=OVERRIDE" });
    expect(effective(t, store).cookies).toBe("sessionid=OVERRIDE");
    store.close();
  })();
  await (() => {
    const store = new TaskStore(":memory:");
    store.setSetting("defaultCookies", GLOBAL);
    store.setPlatformCookies("bilibili", "SESSDATA=BI");
    const t = store.addTask({ room: "https://live.bilibili.com/6", useCookie: true });
    expect(resolveTaskStreamCookies(t, store)).toBe("SESSDATA=BI");
    store.close();
  })();
}, 10000);

  it("bilibili task.cookies override 优先于 bilibiliCookies | bilibili 未配置平台 Cookie → 匿名，不复用 biliup 上传 Cookie", async () => {
  await (() => {
    const store = new TaskStore(":memory:");
    store.setPlatformCookies("bilibili", "SESSDATA=BI");
    const t = store.addTask({ room: "https://live.bilibili.com/6", useCookie: true, cookies: "SESSDATA=OVERRIDE" });
    expect(resolveTaskStreamCookies(t, store)).toBe("SESSDATA=OVERRIDE");
    store.close();
  })();
  await (() => {
    const store = new TaskStore(":memory:");
    const t = store.addTask({ room: "https://live.bilibili.com/6", useCookie: true });
    expect(resolveTaskStreamCookies(t, store)).toBeNull();
    store.close();
  })();
}, 10000);
});
