import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendArchiveReceipt, createArchiveReceipt,
  type AppendPartsInput, type AppendPartsResult, type CreateArchiveInput, type CreateArchiveResult,
} from "@drec/core";
import { createUposTarget, UPOS_TARGET_ID } from "@drec/bilibili-upload";

const REF = { targetId: UPOS_TARGET_ID, id: ["BV", "1JointReceipt"].join("") };
const POLICY = { visibility: "private", watermark: false, copyright: "self" } as const;
const ARCHIVE = { title: "Joint receipt fixture", tid: 21, tags: ["fixture"], policy: POLICY };
let root: string;
let cookies: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "upos-joint-contract-"));
  cookies = join(root, "cookies.json");
  writeFileSync(cookies, JSON.stringify({ cookie_info: { cookies: [
    { name: "SESSDATA", value: "fixture-session" },
    { name: "bili_jct", value: "fixture-csrf" },
    { name: "DedeUserID", value: "42" },
  ] } }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(editReplyId = REF.id) {
  const requests: Array<{ url: URL; method: string; body?: Record<string, unknown>; cookie: string | null }> = [];
  const members = [{ filename: "previous-native", title: "P1" }];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = method === "POST" && typeof init?.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, method, body, cookie: new Headers(init?.headers).get("Cookie") });
    if (url.pathname === "/preupload") return json({
      OK: 1, chunk_size: 4, auth: "fixture-auth", endpoint: "//upos.example", biz_id: 7,
      upos_uri: "upos://bucket/declared.ts",
    });
    if (method === "POST" && url.searchParams.has("uploads")) return json({ upload_id: "fixture-upload" });
    if (method === "PUT") return new Response("ok", { status: 200 });
    if (url.searchParams.has("biz_id") && url.searchParams.get("output") === "json") {
      return json({ OK: 1, key: "bucket/completed-native.ts" });
    }
    if (url.pathname === "/x/vu/web/add/v3") return json({ code: 0, data: { aid: 7, bvid: REF.id } });
    if (url.pathname === "/x/vu/web/edit") return json({ code: 0, data: { aid: 7, bvid: editReplyId } });
    if (url.pathname === "/x/vupre/web/archive/view") return json({ code: 0, data: {
      archive: { aid: 7, bvid: REF.id, title: ARCHIVE.title, tid: 21, is_only_self: 1 }, videos: members,
    } });
    throw new Error("Unexpected fixture request: " + method + " " + url.href);
  });
  const statSize = vi.fn(() => 4);
  const readSlice = vi.fn((_path: string, _start: number, size: number) => new Uint8Array(size));
  const target = createUposTarget({ fetchImpl, statSize, readSlice });
  return { target, fetchImpl, statSize, readSlice, requests, members };
}

describe("UPOS and typed joint receipt boundaries", () => {
  it("forwards proof-only creation and preserves case verbatim (table cases) | preserves case and its exact append ref independently of deferred verification (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["created", "found-existing", "unknown"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
    const receipt: CreateArchiveResult = { proof, ref: proof === "unknown" ? null : REF };
    const create = vi.fn(async (_input: CreateArchiveInput) => receipt);
    const target = { ...createUposTarget(), create };
    const hooks = { onLine: vi.fn() };
    const result: CreateArchiveResult = await createArchiveReceipt(target, {
      video: "ignored.mp4", videos: ["first.mp4", "second.mp4"], cookies, title: ARCHIVE.title,
      tag: "alpha, beta", tid: 21, desc: "fixture description", public: false, proofOnly: true,
    }, hooks);
    expect(result).toBe(receipt);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      proofOnly: true, cred: { targetId: UPOS_TARGET_ID, locator: cookies }, title: ARCHIVE.title,
      files: [{ path: "first.mp4" }, { path: "second.mp4" }], policy: POLICY,
      tags: ["alpha, beta"], tid: 21, desc: "fixture description", hooks,
    });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["accepted", "observed", "unknown", "confirmed-not-submitted"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
      for (const deferred of [false, true]) {
        const receipt: AppendPartsResult = { proof, ref: REF };
        const append = vi.fn(async (_input: AppendPartsInput) => receipt);
        const target = { ...createUposTarget(), append };
        const hooks = { onClose: vi.fn() };
        const countParts = vi.fn(async () => 2);
        const result: AppendPartsResult = await appendArchiveReceipt(target, {
          bv: REF.id, cookies, files: ["part.mp4"], public: false, countParts,
          proofOnly: true, deferVerificationUntilCleanup: deferred,
        }, hooks);
        expect(result).toBe(receipt);
        expect(result.ref).toBe(REF);
        expect(append).toHaveBeenCalledTimes(1);
        expect(append).toHaveBeenCalledWith({
          proofOnly: true, cred: { targetId: UPOS_TARGET_ID, locator: cookies }, ref: REF,
          files: [{ path: "part.mp4" }], policy: POLICY, countParts, hooks,
          ...(deferred ? { deferVerificationUntilCleanup: true } : {}),
        });
        expect(countParts).not.toHaveBeenCalled();
      }
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
}, 60000);

  it("holds proof-only creation before HTTP, source metadata, or byte reads | holds proof-only append before count, HTTP, or byte reads: deferred=case (table cases)", async () => {
  await (async () => {
    const test = fixture();
    await expect(createArchiveReceipt(test.target, {
      cookies: join(root, "missing-cookies.json"), video: "missing.mp4", title: ARCHIVE.title,
      tag: "fixture", tid: 21, public: false, proofOnly: true,
    })).resolves.toEqual({ proof: "unknown", ref: null });
    expect(test.fetchImpl).not.toHaveBeenCalled();
    expect(test.statSize).not.toHaveBeenCalled();
    expect(test.readSlice).not.toHaveBeenCalled();
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const test = fixture();
    const countParts = vi.fn(async () => 2);
    await expect(appendArchiveReceipt(test.target, {
      cookies: join(root, "missing-cookies.json"), bv: REF.id, files: ["missing.mp4"], public: false,
      proofOnly: true, countParts, deferVerificationUntilCleanup: deferred,
    })).resolves.toEqual({ proof: "unknown", ref: REF });
    expect(countParts).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
    expect(test.statSize).not.toHaveBeenCalled();
    expect(test.readSlice).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
}, 60000);

  it("retains ordinary file creation through the typed receipt API without inventing observed proof | keeps standalone streamed creation metadata-only and distinct from part observation", async () => {
  await (async () => {
    const test = fixture();
    const receipt = await createArchiveReceipt(test.target, {
      cookies, video: "part.mp4", title: ARCHIVE.title, tag: "fixture", tid: 21, public: false,
    });
    expect(receipt).toEqual({ proof: "created", ref: REF });
    expect(test.readSlice).toHaveBeenCalledTimes(1);
    expect(test.readSlice).toHaveBeenCalledWith("part.mp4", 0, 4);
    expect(test.requests.filter(request => request.method === "PUT")).toHaveLength(1);
    const submissions = test.requests.filter(request => request.url.pathname === "/x/vu/web/add/v3");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]!.body).toMatchObject({
      videos: [{ filename: "completed-native" }], copyright: 1, watermark: { state: 0 }, is_only_self: 1,
    });
    expect(submissions[0]!.cookie).toContain("DedeUserID=42");
    expect(test.requests.some(request => request.url.pathname.includes("archive/view"))).toBe(false);
  })();
  await (async () => {
    const test = fixture();
    await expect(test.target.publishStreamed!({
      cred: { targetId: UPOS_TARGET_ID, locator: cookies }, ref: null,
      name: "streamed-native", title: "P1", archive: ARCHIVE,
    })).resolves.toEqual({ proof: "created", ref: REF });
    expect(test.requests.map(request => request.url.pathname)).toEqual(["/x/vu/web/add/v3"]);
    expect(test.requests[0]!.body).toMatchObject({ videos: [{ filename: "streamed-native", title: "P1" }] });
    expect(test.readSlice).not.toHaveBeenCalled();
    expect(test.statSize).not.toHaveBeenCalled();
  })();
}, 10000);

  it("binds accepted streamed append to its request and waits for exact native observation: ACK=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([REF.id, "different-acknowledgement-archive"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (replyId) => {
      const test = fixture(replyId);
      const input = {
        cred: { targetId: UPOS_TARGET_ID, locator: cookies }, ref: REF,
        name: "next-native", title: "P2", mustContain: ["previous-native"],
      };
      const accepted = await test.target.publishStreamed!(input);
      expect(accepted).toEqual({ proof: "accepted", ref: REF });
      expect(accepted.ref).toBe(REF);
      expect(test.members.map(member => member.filename)).toEqual(["previous-native"]);
      const edits = test.requests.filter(request => request.url.pathname === "/x/vu/web/edit");
      expect(edits).toHaveLength(1);
      expect(edits[0]!.body).toMatchObject({ aid: 7, videos: [
        { filename: "previous-native", title: "P1" }, { filename: "next-native", title: "P2" },
      ] });
      expect(test.requests[0]!.url.searchParams.get("bvid")).toBe(REF.id);
      test.members.push({ filename: "next-native", title: "P2" });
      await expect(test.target.publishStreamed!(input)).resolves.toEqual({ proof: "confirmed", ref: REF });
      expect(test.requests.map(request => request.url.pathname)).toEqual([
        "/x/vupre/web/archive/view", "/x/vu/web/edit", "/x/vupre/web/archive/view",
      ]);
      expect(test.readSlice).not.toHaveBeenCalled();
      expect(test.statSize).not.toHaveBeenCalled();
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
