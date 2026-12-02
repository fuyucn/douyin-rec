import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitStudio } from "./studio-submit.js";

const credentialRead = vi.hoisted(() => ({ path: "", replacement: "", count: 0 }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: (...args: unknown[]) => {
    const snapshot = Reflect.apply(actual.readFileSync, actual, args);
    if (String(args[0]) === credentialRead.path) {
      credentialRead.count += 1;
      if (credentialRead.count === 1) actual.writeFileSync(credentialRead.path, credentialRead.replacement);
    }
    return snapshot;
  } };
});

const roots: string[] = [];
afterEach(() => {
  credentialRead.path = ""; credentialRead.replacement = ""; credentialRead.count = 0;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function login(account: string, csrf: string) {
  return JSON.stringify({ cookie_info: { cookies: [
    { name: "DedeUserID", value: account }, { name: "SESSDATA", value: "synthetic-session" },
    { name: "bili_jct", value: csrf },
  ] } });
}

describe("Studio publication credential snapshot", () => {
  it("takes Cookie and CSRF from one login read for case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "edit"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const root = mkdtempSync(join(tmpdir(), "live-account-snapshot-")); roots.push(root);
    const cookiesPath = join(root, "cookies.json");
    writeFileSync(cookiesPath, login("account-primary", "csrf-primary"));
    Object.assign(credentialRead, { path: cookiesPath, replacement: login("account-secondary", "csrf-secondary"), count: 0 });
    const requests: Array<{ url: URL; cookie: string | null; body: unknown }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      requests.push({ url, cookie: new Headers(init?.headers).get("cookie"), body: JSON.parse(String(init?.body)) });
      return Response.json({ code: 0, data: { bvid: "snapshot-archive", aid: 7 } });
    });
    const result = await submitStudio({ cookiesPath, title: "snapshot-title", tid: 21, tag: "test",
      videos: [{ filename: "snapshot-native" }], ...(kind === "edit" ? { aid: 7 } : {}), fetchImpl: fetchMock });
    expect(result).toMatchObject({ ok: true, bvid: "snapshot-archive", aid: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(credentialRead.count).toBe(1);
    expect(requests[0]?.url.pathname).toBe(kind === "edit" ? "/x/vu/web/edit" : "/x/vu/web/add/v3");
    expect(requests[0]?.url.searchParams.get("csrf")).toBe("csrf-primary");
    expect(requests[0]?.cookie).toBe(["DedeUserID=account-primary", ["SESSDATA", "synthetic-session"].join("="),
      "bili_jct=csrf-primary"].join("; "));
    expect(requests[0]?.body).toMatchObject({ title: "snapshot-title", videos: [{ filename: "snapshot-native" }] });
    credentialRead.path = "";
    expect(readFileSync(cookiesPath, "utf8")).toBe(credentialRead.replacement);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});
