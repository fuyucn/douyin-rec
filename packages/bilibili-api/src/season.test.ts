import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addArchiveToSeason, normalizeSeasonSectionId, resolveSeasonSectionId, seasonCheckpointState } from "./season.js";

function loginFile(csrf = "csrf-token"): string {
  const dir = mkdtempSync(join(tmpdir(), "season-test-"));
  const p = join(dir, "login.json");
  writeFileSync(p, JSON.stringify({
    cookie_info: { cookies: [{ name: "SESSDATA", value: "s" }, { name: "bili_jct", value: csrf }] },
  }));
  return p;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("normalizeSeasonSectionId", () => {
  it("accepts only positive safe integers", () => {
    expect(normalizeSeasonSectionId(123)).toBe(123);
    expect(normalizeSeasonSectionId("123")).toBe(123);
    for (const bad of [0, -1, 1.5, "abc", "", null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      expect(normalizeSeasonSectionId(bad)).toBeUndefined();
    }
  });
});

describe("resolveSeasonSectionId", () => {
  it("null is an explicit off; undefined inherits the default; invalid values fall back", () => {
    expect(resolveSeasonSectionId(null, 321)).toBeUndefined();
    expect(resolveSeasonSectionId(undefined, 321)).toBe(321);
    expect(resolveSeasonSectionId(0, 321)).toBe(321);
    expect(resolveSeasonSectionId(456, 321)).toBe(456);
  });
});

describe("addArchiveToSeason", () => {
  it("resolves cid through the creator-center view and submits the section payload | treats a rejected add as already-in-season when the section lists the archive", async () => {
  await (async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) return json({ code: 0, data: null });
      return json({ code: -1, message: "unexpected" }, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, bvid: "BVtest", fetchImpl });
    expect(r).toMatchObject({ status: "added", sectionId: 123, aid: 456, cid: 789, title: "replay" });

    const post = calls.find((c) => c.url.includes("/season/section/episodes/add"));
    expect(post?.url).toContain("csrf=csrf-token");
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      sectionId: 123,
      episodes: [{ aid: 456, cid: 789, title: "replay", charging_pay: 0 }],
      csrf: "csrf-token",
    });
  })();
  await (async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) return json({ code: 1, message: "exists" });
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [{ aid: 456 }] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "already", sectionId: 123, aid: 456 });
  })();
}, 10000);

  it("treats a lost add response as success when the section already lists the archive | reports a definite API rejection without retrying", async () => {
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) {
        posts++;
        throw new Error("socket closed after send");
      }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [{ aid: 456 }] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "already", sectionId: 123, aid: 456 });
    expect(posts).toBe(1);
  })();
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) { posts++; return json({ code: 7, message: "denied" }); }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "failed", retryable: false });
    expect(posts).toBe(1);
  })();
}, 10000);

  it("does not retry a definite rejection returned with HTTP 4xx | does not retry a non-JSON HTTP 4xx rejection", async () => {
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) { posts++; return json({ code: 7, message: "denied" }, 400); }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "failed", retryable: false });
    expect(posts).toBe(1);
  })();
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) {
        posts++;
        return new Response("bad request", { status: 400, headers: { "Content-Type": "text/html" } });
      }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "failed", retryable: false });
    expect(posts).toBe(1);
  })();
}, 10000);

  it("keeps HTTP 429 throttling retryable so a later run can add the archive | keeps a 403 login answer retryable", async () => {
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) {
        posts++;
        return new Response(JSON.stringify({ code: -500, message: "too many requests" }), { status: 429 });
      }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl, sleep: async () => {} });
    expect(r).toMatchObject({ status: "failed", retryable: true });
    expect(posts).toBe(2);
  })();
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) {
        posts++;
        return new Response("forbidden", { status: 403, headers: { "Content-Type": "text/html" } });
      }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [] } });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl, sleep: async () => {} });
    expect(r).toMatchObject({ status: "failed", retryable: true });
    expect(posts).toBe(2);
  })();
}, 10000);

  it("does not re-POST when a lost response cannot be reconciled against the section | resume checks membership before POSTing and skips an already-applied add", async () => {
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section/episodes/add")) { posts++; throw new Error("socket closed after send"); }
      if (u.includes("/season/section?id=123")) return json({ code: 7, message: "unknown" });
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl });
    expect(r).toMatchObject({ status: "failed", error: expect.stringContaining("未重复提交"), retryable: true });
    expect(posts).toBe(1);
  })();
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section?id=123")) return json({ code: 0, data: { episodes: [{ aid: 456 }] } });
      if (u.includes("/season/section/episodes/add")) { posts++; return json({ code: 0, data: null }); }
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl, reconcileFirst: true });
    expect(r).toMatchObject({ status: "already", sectionId: 123, aid: 456 });
    expect(posts).toBe(0);
  })();
}, 10000);

  it("resume does not POST when the preflight membership check is unavailable | skips when the section id is off, and fails safely without a complete login", async () => {
  await (async () => {
    let posts = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/x/vupre/web/archive/view")) {
        return json({ code: 0, data: { archive: { aid: 456, title: "replay" }, videos: [{ cid: 789 }] } });
      }
      if (u.includes("/season/section?id=123")) return json({ code: 7, message: "unknown" });
      if (u.includes("/season/section/episodes/add")) { posts++; return json({ code: 0, data: null }); }
      return json({}, 404);
    }) as unknown as typeof fetch;

    const r = await addArchiveToSeason({ cookiesPath: loginFile(), sectionId: 123, aid: 456, fetchImpl, reconcileFirst: true });
    expect(r).toMatchObject({ status: "failed", error: expect.stringContaining("未重复提交"), retryable: true });
    expect(posts).toBe(0);
  })();
  await (async () => {
    expect(await addArchiveToSeason({ cookiesPath: "/nope", sectionId: 0 })).toEqual({ status: "skipped", reason: "合集小节 ID 未配置" });
    const dir = mkdtempSync(join(tmpdir(), "season-test-"));
    const p = join(dir, "login.json");
    writeFileSync(p, JSON.stringify({ cookie_info: { cookies: [{ name: "SESSDATA", value: "s" }] } }));
    const r = await addArchiveToSeason({ cookiesPath: p, sectionId: 123 });
    expect(r).toMatchObject({ status: "failed", retryable: true });
  })();
}, 10000);

  it("keeps retryable failures pending and terminal rejections failed", () => {
    expect(seasonCheckpointState({ status: "added", sectionId: 1, aid: 1, cid: 2, title: "t" })).toBe("done");
    expect(seasonCheckpointState({ status: "already", sectionId: 1, aid: 1 })).toBe("done");
    expect(seasonCheckpointState({ status: "failed", sectionId: 1, error: "timeout", retryable: true })).toBe("pending");
    expect(seasonCheckpointState({ status: "failed", sectionId: 1, error: "denied", retryable: false })).toBe("failed");
  });
});
