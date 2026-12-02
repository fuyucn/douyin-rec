import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubmissionAccountIdentity } from "@drec/core";
import { bindLivePumpAccountFetch, readLivePumpAccountIdentity } from "./live-pump-account.js";

const roots: string[] = [];
const targetId = "bilibili-upos";
const primary = "account-primary";
const secondary = "account-secondary";
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function credentials(account = primary) {
  return [{ name: "DedeUserID", value: account }, { name: "SESSDATA", value: "synthetic-session" },
    { name: "bili_jct", value: "synthetic-csrf" }];
}
function identity(account = primary): SubmissionAccountIdentity {
  return { targetId, accountHash: createHash("sha256").update("bilibili:" + account).digest("hex") };
}
function cookie(account = primary) {
  return credentials(account).map(pair => pair.name + "=" + pair.value).join("; ");
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "live-account-helper-")); roots.push(root);
  const cookiesPath = join(root, "cookies.json");
  writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: credentials() } }));
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ code: 0 }));
  return { root, cookiesPath, fetchMock };
}
function memberRequest(header: string | undefined): RequestInit {
  return { method: "POST", headers: header === undefined ? {} : { Cookie: header }, body: "synthetic-body" };
}
async function expectPrivateRejection(action: () => Promise<unknown>, test: ReturnType<typeof fixture>) {
  const failure = await action().then(() => undefined, error => error);
  expect(failure).toBeInstanceOf(Error);
  for (const value of [primary, secondary, "synthetic-session", "synthetic-csrf", identity().accountHash, test.cookiesPath])
    expect(String(failure)).not.toContain(value);
  expect(test.fetchMock).not.toHaveBeenCalled();
}

describe("live-pump account credential binding", () => {
  it("hashes the known account key from a case login snapshot (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["wrapped", "bare"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((shape => {
    const test = fixture();
    writeFileSync(test.cookiesPath, JSON.stringify(shape === "wrapped" ? { cookie_info: { cookies: credentials() } } : { cookies: credentials() }));
    expect(readLivePumpAccountIdentity(test.cookiesPath, targetId)).toEqual(identity());
    expect(identity().accountHash).toHaveLength(64);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains identity when the same login moves to a different path", async () => {
    const test = fixture(); const expected = readLivePumpAccountIdentity(test.cookiesPath, targetId)!;
    const moved = join(test.root, "moved.json"); renameSync(test.cookiesPath, moved);
    expect(readLivePumpAccountIdentity(moved, targetId)).toEqual(expected);
    const bound = bindLivePumpAccountFetch(moved, expected, test.fetchMock);
    await bound("https://member.bilibili.com/x/vu/web/add/v3", memberRequest(cookie()));
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not qualify a changed account by its unchanged credential path", () => {
    const test = fixture(); const before = readLivePumpAccountIdentity(test.cookiesPath, targetId);
    writeFileSync(test.cookiesPath, JSON.stringify({ cookie_info: { cookies: credentials(secondary) } }));
    expect(readLivePumpAccountIdentity(test.cookiesPath, targetId)).toEqual(identity(secondary));
    expect(readLivePumpAccountIdentity(test.cookiesPath, targetId)).not.toEqual(before);
  });

  it("does not turn case credentials into an account certificate (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "malformed", "empty", "without-account", "blank-account"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((shape => {
    const test = fixture();
    if (shape === "missing") rmSync(test.cookiesPath);
    else writeFileSync(test.cookiesPath, shape === "malformed" ? "not-json" : JSON.stringify(
      shape === "empty" ? {} : { cookies: shape === "without-account" ? credentials().slice(1) : credentials(" ") }));
    expect(() => readLivePumpAccountIdentity(test.cookiesPath, targetId)).toThrow();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("checks the actual Cookie from case before member dispatch (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["record", "headers", "request"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async shape => {
    const test = fixture(); const bound = bindLivePumpAccountFetch(test.cookiesPath, identity(), test.fetchMock);
    const url = "https://member.bilibili.com/x/vu/web/add/v3";
    if (shape === "request") await bound(new Request(url, memberRequest(cookie())));
    else await bound(url, { method: "POST", headers: shape === "headers" ? new Headers({ cookie: cookie() }) : { Cookie: cookie() } });
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects an actual case Cookie account despite an unchanged login file (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["different", "missing", "unknown"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async shape => {
    const test = fixture(); const bound = bindLivePumpAccountFetch(test.cookiesPath, identity(), test.fetchMock);
    const header = shape === "different" ? cookie(secondary) : shape === "unknown" ? ["SESSDATA", "synthetic-session"].join("=") : undefined;
    await expectPrivateRejection(() => bound("https://member.bilibili.com/x/vu/web/add/v3", memberRequest(header)), test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("uses init headers over an existing Request Cookie", async () => {
    const test = fixture(); const bound = bindLivePumpAccountFetch(test.cookiesPath, identity(), test.fetchMock);
    const request = new Request("https://member.bilibili.com/x/vu/web/add/v3", memberRequest(cookie()));
    await expectPrivateRejection(() => bound(request, { headers: { Cookie: cookie(secondary) } }), test);
  });

  it("rechecks the current login immediately before dispatch even if the request retains the original Cookie", async () => {
    const test = fixture(); const bound = bindLivePumpAccountFetch(test.cookiesPath, identity(), test.fetchMock);
    writeFileSync(test.cookiesPath, JSON.stringify({ cookies: credentials(secondary) }));
    await expectPrivateRejection(() => bound("https://member.bilibili.com/x/vupre/web/archive/view?aid=7", { headers: { Cookie: cookie() } }), test);
  });

  it("does not charge a credential-path hash as a qualified account", async () => {
    const test = fixture();
    const expected = { targetId, accountHash: createHash("sha256").update(test.cookiesPath).digest("hex") };
    const bound = bindLivePumpAccountFetch(test.cookiesPath, expected, test.fetchMock);
    await expectPrivateRejection(() => bound("https://member.bilibili.com/x/vu/web/add/v3", memberRequest(cookie())), test);
    expect(JSON.parse(readFileSync(test.cookiesPath, "utf8"))).toMatchObject({ cookie_info: { cookies: credentials() } });
  });

  it("rejects case duplicate account fields in the actual request Cookie (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["equal", "different"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async kind => {
    const test = fixture(); const bound = bindLivePumpAccountFetch(test.cookiesPath, identity(), test.fetchMock);
    const duplicate = cookie() + "; DedeUserID=" + (kind === "equal" ? primary : secondary);
    await expectPrivateRejection(() => bound("https://member.bilibili.com/x/vu/web/add/v3", memberRequest(duplicate)), test);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not qualify case duplicate account fields in the login file (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["equal", "different"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((kind => {
    const test = fixture();
    writeFileSync(test.cookiesPath, JSON.stringify({ cookies: [...credentials(),
      { name: "DedeUserID", value: kind === "equal" ? primary : secondary }] }));
    expect(() => readLivePumpAccountIdentity(test.cookiesPath, targetId)).toThrow();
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
