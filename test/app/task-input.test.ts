import { describe, it, expect } from "vitest";
import { parseSchedule, toDanmuFlag, parseBoolFlag } from "../../packages/app/src/task-input.js";

describe("parseSchedule", () => {
  it("parses HH:MM-HH:MM with optional leading zero | trims surrounding whitespace", async () => {
  await (() => {
    expect(parseSchedule("08:00-12:00")).toEqual(["08:00", "12:00"]);
    expect(parseSchedule("8:00-9:30")).toEqual(["8:00", "9:30"]);
  })();
  await (() => {
    expect(parseSchedule("  20:15-23:45  ")).toEqual(["20:15", "23:45"]);
  })();
}, 10000);

  it("throws on empty or malformed input", () => {
    expect(() => parseSchedule("")).toThrow(/HH:MM-HH:MM/);
    expect(() => parseSchedule("8-12")).toThrow(/HH:MM-HH:MM/);
    expect(() => parseSchedule("08:00 12:00")).toThrow(/HH:MM-HH:MM/);
    expect(() => parseSchedule("08:00-12")).toThrow(/HH:MM-HH:MM/);
  });
});

describe("toDanmuFlag", () => {
  it("defaults to 1 when undefined | maps booleans and numbers", async () => {
  await (() => {
    expect(toDanmuFlag(undefined)).toBe(1);
  })();
  await (() => {
    expect(toDanmuFlag(true)).toBe(1);
    expect(toDanmuFlag(false)).toBe(0);
    expect(toDanmuFlag(1)).toBe(1);
    expect(toDanmuFlag(0)).toBe(0);
  })();
}, 10000);

  it("maps flag strings case/space-insensitively", () => {
    expect(toDanmuFlag("1")).toBe(1);
    expect(toDanmuFlag("on")).toBe(1);
    expect(toDanmuFlag("TRUE")).toBe(1);
    expect(toDanmuFlag(" 0 ")).toBe(0);
    expect(toDanmuFlag("off")).toBe(0);
    expect(toDanmuFlag("false")).toBe(0);
    expect(toDanmuFlag("no")).toBe(0);
    expect(toDanmuFlag("none")).toBe(0);
  });
});

describe("parseBoolFlag", () => {
  it("returns the default when undefined | treats 0/off/false/no/none as false and the rest as true", async () => {
  await (() => {
    expect(parseBoolFlag(undefined, true)).toBe(true);
    expect(parseBoolFlag(undefined, false)).toBe(false);
  })();
  await (() => {
    expect(parseBoolFlag("1", false)).toBe(true);
    expect(parseBoolFlag("yes", false)).toBe(true);
    expect(parseBoolFlag("0", true)).toBe(false);
    expect(parseBoolFlag(" OFF ", true)).toBe(false);
    expect(parseBoolFlag("False", true)).toBe(false);
    expect(parseBoolFlag("no", true)).toBe(false);
    expect(parseBoolFlag("none", true)).toBe(false);
  })();
}, 10000);

  it("blank keeps the call site's default; n/y are recognised (issue #472)", () => {
    // Was: "" fell through to true, so this is the one intentional change at this site.
    expect(parseBoolFlag("", false)).toBe(false);
    expect(parseBoolFlag("   ", true)).toBe(true);
    expect(parseBoolFlag("n", true)).toBe(false);   // was true (unknown)
    expect(parseBoolFlag("y", false)).toBe(true);   // unchanged (unknown was also true)
  });
});
