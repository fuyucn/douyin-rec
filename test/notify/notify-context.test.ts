// test/notify/notify-context.test.ts — issue #53 N1: notification context contract.
import { describe, it, expect } from "vitest";
import {
  contextForStream,
  decorateRecordEvent,
  formatNotifySource,
  sanitizeNotifyContext,
  parseStreamKey,
  resolveDisplayName,
  type NotifyContext,
  type NotifyEvent,
} from "../../packages/core/src/index.js";
import { formatMessage } from "../../packages/observability/src/notifier/index.js";
import { enrichHubEvent, parseStreamKey as obsParse } from "../../packages/observability/src/notifier/hub-label.js";

describe("parseStreamKey (core)", () => {
  it("parses date and the same-day time suffix; rejects other shapes | observability re-exports the same function (single implementation)", async () => {
  await (() => {
    expect(parseStreamKey("douyin:abc:2026-10-16")).toEqual({ platform: "douyin", roomSlug: "abc", date: "2026-10-16" });
    expect(parseStreamKey("bilibili:42:2026-10-16_2130")).toEqual({ platform: "bilibili", roomSlug: "42", date: "2026-10-16", time: "21:30" });
    expect(parseStreamKey("douyin:abc")).toBeNull();
    expect(parseStreamKey("douyin:abc:2026-10-16_21301")).toBeNull();
  })();
  await (() => {
    expect(obsParse).toBe(parseStreamKey);
  })();
}, 10000);
});

describe("resolveDisplayName — single priority chain", () => {
  const all = {
    taskName: "T", liveAnchor: "L", cachedAnchor: "C", ledgerAnchor: "G",
    sessionBase: "S_2026-10-16_21-30-00", platform: "douyin", roomSlug: "abc",
  };
  it("walks task → live → cached → ledger → session → fallback | blank values are skipped, not used", async () => {
  await (() => {
    expect(resolveDisplayName(all)).toEqual({ name: "T", source: "task" });
    expect(resolveDisplayName({ ...all, taskName: null })).toEqual({ name: "L", source: "live" });
    expect(resolveDisplayName({ ...all, taskName: "", liveAnchor: undefined })).toEqual({ name: "C", source: "cached" });
    expect(resolveDisplayName({ ...all, taskName: null, liveAnchor: null, cachedAnchor: null }))
      .toEqual({ name: "G", source: "ledger" });
    expect(resolveDisplayName({ sessionBase: "S_2026-10-16_21-30-00", platform: "douyin", roomSlug: "abc" }))
      .toEqual({ name: "S", source: "session" });
    expect(resolveDisplayName({ platform: "douyin", roomSlug: "abc" })).toEqual({ name: "douyin abc", source: "fallback" });
  })();
  await (() => {
    expect(resolveDisplayName({ taskName: "   ", liveAnchor: "\t", cachedAnchor: "C" })).toEqual({ name: "C", source: "cached" });
  })();
}, 10000);
  it("a session base without a date stamp is not a name; nothing known → placeholder", () => {
    expect(resolveDisplayName({ sessionBase: "no-stamp", roomSlug: "abc" })).toEqual({ name: "abc", source: "fallback" });
    expect(resolveDisplayName({})).toEqual({ name: "未知直播间", source: "fallback" });
  });
});

describe("contextForStream", () => {
  it("fills platform / room / date / time from the key and resolves the name | an unparseable key keeps the raw key but never uses it as the name", async () => {
  await (() => {
    expect(contextForStream("bilibili:42:2026-10-16_2130", { cachedAnchor: "C" })).toEqual({
      name: "C", nameSource: "cached", streamKey: "bilibili:42:2026-10-16_2130",
      platform: "bilibili", roomSlug: "42", date: "2026-10-16", time: "21:30",
    });
  })();
  await (() => {
    const ctx = contextForStream("garbage");
    expect(ctx).toEqual({ name: "未知直播间", nameSource: "fallback", streamKey: "garbage" });
  })();
}, 10000);
});

describe("old events render exactly as before (ctx is ignored until renderers opt in)", () => {
  const ctx: NotifyContext = { name: "N", platform: "douyin", roomSlug: "abc", date: "2026-10-16", step: "merge", result: "error", next: "retry" };
  const events: NotifyEvent[] = [
    { kind: "recordStart", anchor: "A", room: "123", quality: "origin" },
    { kind: "recordEnd", anchor: "A", room: "123", outDir: "/o", reason: "下播" },
    { kind: "recordReconnect", anchor: "A", room: "123", downSec: 5 },
    { kind: "mergeDone", file: "/o/x.mp4" },
    { kind: "burnDone", style: "danmu", file: "/o/x_danmu.mp4" },
    { kind: "uploadDone", bv: "BV1x", url: "https://b/BV1x", streamKey: "douyin:abc:2026-10-16" },
    { kind: "hubTaskStart", streamKey: "douyin:abc:2026-10-16", room: "abc", workers: ["w1"], mode: "upload" },
    { kind: "stageReady", streamKey: "douyin:abc:2026-10-16" },
    { kind: "error", stage: "burn", message: "boom" },
  ];
  for (const e of events) {
    it(`${e.kind}: same text with or without ctx`, () => {
      if (e.kind === "error") {
        expect(formatMessage({ ...e, ctx })).toContain("N · douyin/abc");
      } else {
        expect(formatMessage({ ...e, ctx })).toBe(formatMessage(e));
      }
    });
  }
  it("hub enrichment keeps an explicit ctx on the event | ctx merge: a caller source without a name is dropped; an explicit undefined does not erase", async () => {
  await (() => {
    const lookup = { anchorOf: () => "A", workerName: () => undefined };
    const out = enrichHubEvent({ kind: "stageReady", streamKey: "douyin:abc:2026-10-16", ctx }, lookup);
    // Explicit fields win; enrichment only adds what was missing (the key), without a mismatched name source.
    expect(out.ctx).toEqual({ ...ctx, streamKey: "douyin:abc:2026-10-16" });
  })();
  await (() => {
    const lookup = { anchorOf: () => "A", workerName: () => undefined };
    const out = enrichHubEvent(
      { kind: "stageReady", streamKey: "douyin:abc:2026-10-16", ctx: { nameSource: "task", date: undefined, step: "merge" } },
      lookup,
    );
    expect(out.ctx).toMatchObject({ name: "A", nameSource: "cached", date: "2026-10-16", step: "merge" });
  })();
}, 10000);
});

describe("decorateRecordEvent (#53 N4)", () => {
  const facts = { taskName: "T", liveAnchor: "L", platform: "douyin", roomSlug: "abc" };
  it("record events show the resolved name and carry ctx | other events get ctx but no anchor field", async () => {
  await (() => {
    const e = decorateRecordEvent({ kind: "recordStart", anchor: "L", room: "u", quality: "origin" } as NotifyEvent, facts);
    expect(e).toMatchObject({ anchor: "T", ctx: { name: "T", nameSource: "task", platform: "douyin", roomSlug: "abc" } });
  })();
  await (() => {
    const e = decorateRecordEvent({ kind: "error", stage: "弹幕", message: "m" } as NotifyEvent, facts);
    expect(e).not.toHaveProperty("anchor");
    expect(e.ctx).toMatchObject({ name: "T" });
  })();
}, 10000);
  it("no real name: keep the event's own anchor text; explicit ctx fields win", () => {
    const e = decorateRecordEvent(
      { kind: "recordEnd", anchor: "", room: "u", outDir: "/o", ctx: { step: "record" } } as NotifyEvent,
      { platform: "douyin", roomSlug: "abc" },
    );
    expect(e).toMatchObject({ anchor: "", ctx: { name: "douyin abc", nameSource: "fallback", step: "record" } });
  });
});

describe("formatNotifySource (#734)", () => {
  it("combines a resolved display name with its platform and room slug | does not duplicate the platform and room already present in a fallback name", async () => {
  await (() => {
    expect(formatNotifySource({ name: "房间甲", nameSource: "cached", platform: "douyin", roomSlug: "room-a" }))
      .toBe("房间甲 · douyin/room-a");
  })();
  await (() => {
    expect(formatNotifySource({ name: "douyin room-a", nameSource: "fallback", platform: "douyin", roomSlug: "room-a" }))
      .toBe("douyin room-a");
  })();
}, 10000);

  it("uses the platform and room even when an older event has only partial context", () => {
    expect(formatNotifySource({ platform: "douyin", roomSlug: "room-a" })).toBe("douyin room-a");
    expect(formatNotifySource()).toBe("");
  });
});

describe("#53 N4 review fixes", () => {
  it("decorateRecordEvent: an explicit undefined on the event ctx does not erase the derived value | sanitizeNotifyContext keeps only known non-empty string fields", async () => {
  await (() => {
    const e = decorateRecordEvent({ kind: "error", stage: "s", message: "m", ctx: { name: undefined, step: "x" } } as NotifyEvent,
      { taskName: "T", platform: "douyin", roomSlug: "abc" });
    expect(e.ctx).toMatchObject({ name: "T", nameSource: "task", step: "x" });
  })();
  await (() => {
    expect(sanitizeNotifyContext({ name: "T", platform: "douyin", extra: "x", roomSlug: 123, date: "" })).toEqual({ name: "T", platform: "douyin" });
    expect(sanitizeNotifyContext({ name: 1 })).toBeUndefined();
    expect(sanitizeNotifyContext("bogus")).toBeUndefined();
    expect(sanitizeNotifyContext(["x"])).toBeUndefined();
    expect(sanitizeNotifyContext(null)).toBeUndefined();
  })();
}, 10000);
});

describe("sanitizeNotifyContext enum fields (#53 N6 prerequisite)", () => {
  it("nameSource and result must hold an allowed value", () => {
    expect(sanitizeNotifyContext({ name: "T", nameSource: "task", result: "warn" })).toEqual({ name: "T", nameSource: "task", result: "warn" });
    expect(sanitizeNotifyContext({ name: "T", nameSource: "bogus", result: "maybe" })).toEqual({ name: "T" });
    expect(sanitizeNotifyContext({ name: "T", nameSource: "toString", result: "constructor" })).toEqual({ name: "T" }); // no prototype keys
  });
});
