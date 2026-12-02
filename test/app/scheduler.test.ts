import { describe, it, expect } from "vitest";
import { inWindow, nowMinutesLocal } from "../../packages/app/src/scheduler.js";

const at = (h: number, m = 0): number => h * 60 + m;

describe("inWindow — null/empty → always eligible", () => {
  it("null start | null end", async () => {
  await (() => expect(inWindow(at(3), null, "09:00")).toBe(true))();
  await (() => expect(inWindow(at(3), "06:00", null)).toBe(true))();
}, 10000);
  it("both null | empty string", async () => {
  await (() => expect(inWindow(at(3), null, null)).toBe(true))();
  await (() => expect(inWindow(at(3), "", "")).toBe(true))();
}, 10000);
});

describe("inWindow — same-day window 06:00-09:00", () => {
  const s = "06:00";
  const e = "09:00";
  it("inside at 07:00 | outside before at 05:00", async () => {
  await (() => expect(inWindow(at(7), s, e)).toBe(true))();
  await (() => expect(inWindow(at(5), s, e)).toBe(false))();
}, 10000);
  it("outside after at 10:00 | boundary start 06:00 inclusive", async () => {
  await (() => expect(inWindow(at(10), s, e)).toBe(false))();
  await (() => expect(inWindow(at(6), s, e)).toBe(true))();
}, 10000);
  it("boundary end 09:00 inclusive | just before start 05:59", async () => {
  await (() => expect(inWindow(at(9), s, e)).toBe(true))();
  await (() => expect(inWindow(at(5, 59), s, e)).toBe(false))();
}, 10000);
  it("just after end 09:01", () => expect(inWindow(at(9, 1), s, e)).toBe(false));
});

describe("inWindow — overnight window 22:30-01:00", () => {
  const s = "22:30";
  const e = "01:00";
  it("inside late at 23:00 | inside early at 00:30", async () => {
  await (() => expect(inWindow(at(23), s, e)).toBe(true))();
  await (() => expect(inWindow(at(0, 30), s, e)).toBe(true))();
}, 10000);
  it("outside at 02:00 | outside at 22:00", async () => {
  await (() => expect(inWindow(at(2), s, e)).toBe(false))();
  await (() => expect(inWindow(at(22), s, e)).toBe(false))();
}, 10000);
  it("boundary start 22:30 inclusive | boundary end 01:00 inclusive", async () => {
  await (() => expect(inWindow(at(22, 30), s, e)).toBe(true))();
  await (() => expect(inWindow(at(1), s, e)).toBe(true))();
}, 10000);
  it("just before start 22:29 | just after end 01:01", async () => {
  await (() => expect(inWindow(at(22, 29), s, e)).toBe(false))();
  await (() => expect(inWindow(at(1, 1), s, e)).toBe(false))();
}, 10000);
  it("midnight 00:00 inside", () => expect(inWindow(at(0), s, e)).toBe(true));
});

describe("inWindow — degenerate equal start==end", () => {
  it("single-minute window, exact match | single-minute window, miss", async () => {
  await (() => expect(inWindow(at(8), "08:00", "08:00")).toBe(true))();
  await (() => expect(inWindow(at(8, 1), "08:00", "08:00")).toBe(false))();
}, 10000);
});

describe("nowMinutesLocal", () => {
  it("computes local minutes since midnight | midnight = 0", async () => {
  await (() => {
    const d = new Date(2026, 5, 12, 7, 30, 0); // local 07:30
    expect(nowMinutesLocal(d)).toBe(at(7, 30));
  })();
  await (() => {
    const d = new Date(2026, 5, 12, 0, 0, 0);
    expect(nowMinutesLocal(d)).toBe(0);
  })();
}, 10000);
  it("23:59 = 1439", () => {
    const d = new Date(2026, 5, 12, 23, 59, 0);
    expect(nowMinutesLocal(d)).toBe(1439);
  });
});
