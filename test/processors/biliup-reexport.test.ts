import { describe, it, expect } from "vitest";
import * as app from "../../packages/app/src/upload/biliup.js";
import * as proc from "../../packages/bilibili-upload/src/run-biliup.js";

describe("biliup re-export surface (plan 038 T05)", () => {
  it("app and processors expose the same helpers | app readBiliupCookieHeader still has a default path argument", async () => {
  await (() => {
    for (const name of ["runBiliup", "buildUploadArgs", "buildAppendArgs", "parseBV", "countVideoParts", "appendGroup", "uploadPlain"] as const) {
      expect(typeof (app as Record<string, unknown>)[name]).toBe("function");
      expect((app as Record<string, unknown>)[name]).toBe((proc as Record<string, unknown>)[name]);
    }
  })();
  await (() => {
    expect(app.readBiliupCookieHeader.length).toBe(0);
    expect(proc.readBiliupCookieHeader.length).toBe(1);
  })();
}, 10000);
});

describe("Bilibili upload helper compatibility", () => {
  it("keeps the cookie header helper as a single implementation", async () => {
    const cred = await import("../../packages/bilibili-api/src/credential.js");
    const proc = await import("../../packages/bilibili-upload/src/run-biliup.js");
    expect(proc.biliupCookieHeader).toBe(cred.biliupCookieHeader);
    expect(cred.biliupCookieHeader({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }] },
    })).toBe("SESSDATA=x");
  });
});
