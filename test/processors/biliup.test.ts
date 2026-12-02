import { describe, it, expect, vi } from "vitest";
import { linkSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { aliasPartFiles, makeBiliupProcessor } from "../../packages/bilibili-upload/src/biliup.js";
import { isUncertainOutcome, type ProcessContext } from "@drec/core";

function job(files: string[], params: Record<string, unknown> = {}) {
  return {
    jobId: "biliup:k#g1", kind: "biliup", logicalKey: "k", generation: 1,
    inputs: files, params: { cookies: "c", title: "t", tid: 21, tag: "tag", public: false, ...params },
    replaceInputs: false, owner: { taskId: 1 }, createdAt: 1,
  } as never;
}
const ctx = () => ({ log() {}, alert() {}, markProgress() {}, assertLease() {}, signal: new AbortController().signal, setState: vi.fn<NonNullable<ProcessContext["setState"]>>() } as never);
function files(n = 2): string[] {
  const dir = mkdtempSync(join(tmpdir(), "bili-"));
  return Array.from({ length: n }, (_, i) => { const p = join(dir, `p${i}.mp4`); writeFileSync(p, "x"); return p; });
}

function retainSources(inputs: string[]) {
  const paths = inputs.flatMap(path => {
    const alias = path + ".alias";
    linkSync(path, alias);
    return [path, alias];
  });
  const snapshot = () => paths.map(path => {
    const stat = statSync(path);
    return { path, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, nlink: stat.nlink, bytes: readFileSync(path) };
  });
  const before = snapshot();
  return () => expect(snapshot()).toEqual(before);
}

describe("biliup processor (plan 038 T08)", () => {
  it("appends one by one after creating P1 and returns the bv | an existing BV skips draft creation and only appends", async () => {
  await (async () => {
    const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1aaaaaaaaa" : "ok"); // issue-guard: allow (fake BV fixture)
    const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } });
    const r = await p.run(job(files(2)), ctx());
    expect(r.bv).toBe("BV1aaaaaaaaa"); // issue-guard: allow (fake BV fixture)
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0]).toContain("append");
  })();
  await (async () => {
    const run = vi.fn(async (_argv: string[]) => "ok");
    const p = makeBiliupProcessor({ run });
    await p.run(job(files(1), { bv: "BV1bbbbbbbbb" }), ctx()); // issue-guard: allow (fake BV fixture)
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toContain("append");
  })();
}, 10000);

  it("seasonSectionId adds after create and resumes only a durable pending row | does not POST season when the pending checkpoint cannot be persisted", async () => {
  await (async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-season-"));
    const login = join(dir, "login.json");
    writeFileSync(login, JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const calls: string[] = [];
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.includes("/x/vupre/web/archive/view")) {
        return new Response(JSON.stringify({ code: 0, data: { archive: { aid: 7, title: "t" }, videos: [{ cid: 9 }] } }), { status: 200 });
      }
      if (u.includes("/season/section?id=123")) {
        return new Response(JSON.stringify({ code: 0, data: { episodes: [] } }), { status: 200 });
      }
      if (u.includes("/season/section/episodes/add")) {
        calls.push(u);
        return new Response(JSON.stringify({ code: 0, data: null }), { status: 200 });
      }
      // issue #460: the configured 123 is a legacy section id inside season 500.
      if (u.includes("/x2/creative/web/seasons")) {
        return new Response(JSON.stringify({
          code: 0,
          data: { seasons: [{ season: { id: 500 }, sections: { sections: [{ id: 123 }] } }], total: 1 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 404 });
    }) as unknown as typeof fetch);
    try {
      const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1aaaaaaaaa" : "ok"); // issue-guard: allow (fake BV fixture)
      const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } });
      const c1 = ctx();
      await p.run(job(files(1), { cookies: login, seasonSectionId: 123 }), c1);
      expect(calls).toHaveLength(1);
      const setState = (c1 as unknown as { setState: ReturnType<typeof vi.fn> }).setState;
      expect(setState).toHaveBeenCalledWith({ bv: "BV1aaaaaaaaa", seasonState: "pending", targetState: { targetId: "bilibili-biliup", archiveId: "BV1aaaaaaaaa", season: "pending" } }); // issue-guard: allow (fake BV fixture)
      expect(setState).toHaveBeenCalledWith({ seasonState: "done" });

      const resumed = vi.fn(async () => "ok");
      const p2 = makeBiliupProcessor({ run: resumed });
      const legacy = job(files(1), { cookies: login, bv: "BV1bbbbbbbbb", seasonSectionId: 123 }); // issue-guard: allow (fake BV fixture)
      await p2.run(legacy, ctx());
      expect(calls).toHaveLength(1); // a pre-feature BV must not gain a season retroactively

      const pending = job(files(1), { cookies: login, bv: "BV1bbbbbbbbb", seasonSectionId: 123 }) as Record<string, unknown>; // issue-guard: allow (fake BV fixture)
      pending.seasonState = "pending";
      await p2.run(pending as never, ctx());
      expect(calls).toHaveLength(2);
      expect(urls.filter((u) => u.includes("/season/section?id=123"))).toHaveLength(1);

      const done = job(files(1), { cookies: login, bv: "BV1bbbbbbbbb", seasonSectionId: 123 }) as Record<string, unknown>; // issue-guard: allow (fake BV fixture)
      done.seasonState = "done";
      await p2.run(done as never, ctx());
      expect(calls).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  })();
  await (async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-season-write-"));
    const login = join(dir, "login.json");
    writeFileSync(login, JSON.stringify({
      cookie_info: { cookies: [{ name: "SESSDATA", value: "x" }, { name: "bili_jct", value: "csrf" }] },
    }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    try {
      const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1aaaaaaaaa" : "ok"); // issue-guard: allow (fake BV fixture)
      const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } });
      const c = ctx() as unknown as { setState: ReturnType<typeof vi.fn> };
      c.setState = vi.fn((patch: { seasonState?: string }) => {
        if (patch.seasonState === "pending") throw new Error("EIO season write");
      });
      const r = await p.run(job(files(1), { cookies: login, seasonSectionId: 123 }), c as never);
      expect(r.bv).toBe("BV1aaaaaaaaa"); // issue-guard: allow (fake BV fixture)
      expect(fetchMock).not.toHaveBeenCalled();
      expect(c.setState).toHaveBeenCalledWith({ bv: "BV1aaaaaaaaa", seasonState: "pending", targetState: { targetId: "bilibili-biliup", archiveId: "BV1aaaaaaaaa", season: "pending" } }); // issue-guard: allow (fake BV fixture)
      expect(c.setState).not.toHaveBeenCalledWith({ seasonState: "done" });
    } finally {
      vi.unstubAllGlobals();
    }
  })();
}, 10000);

  it("does not POST season when the process has no checkpoint writer | no-draft proof yes -> refuse to create; unknown -> refuse (manual)", async () => {
  await (async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    try {
      const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1aaaaaaaaa" : "ok"); // issue-guard: allow (fake BV fixture)
      const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } });
      const c = ctx() as unknown as { setState?: unknown };
      c.setState = undefined;
      const r = await p.run(job(files(1), { seasonSectionId: 123 }), c as never);
      expect(r.bv).toBe("BV1aaaaaaaaa"); // issue-guard: allow (fake BV fixture)
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  })();
  await (async () => {
    const run = vi.fn(async () => "BV1ccccccccc"); // issue-guard: allow (fake BV fixture)
    const yes = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async (a: string[]) => a[0] === "show" ? JSON.stringify({ archive: { bvid: "BV1ccccccccc", title: "t", ctime: Math.floor(Date.now() / 1000), duration: 60 } }) : a.includes("--pubed") ? JSON.stringify([{ bvid: "BV1ccccccccc", title: "t", duration: 60 }]) : "[]" } }); // issue-guard: allow (fake BV fixture)
    await expect(yes.run(job(files(1)), ctx())).rejects.toThrow(/duplicate/);
    const unknown = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => { throw new Error("x"); } } });
    await expect(unknown.run(job(files(1)), ctx())).rejects.toThrow(/cannot confirm/);
  })();
}, 10000);

  it("default archive lookup does not trust absence, so create stays fail-closed | an uncertain append outcome is marked ambiguous and not retried", async () => {
  await (async () => {
    const run = vi.fn(async () => "BV1ccccccccc"); // issue-guard: allow (fake BV fixture)
    const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", log: () => {} } });
    await expect(p.run(job(files(1)), ctx())).rejects.toThrow(/cannot confirm/);
    expect(run).not.toHaveBeenCalled();
  })();
  await (async () => {
    const run = vi.fn(async (argv: string[]) => { if (argv[2] === "upload") return "BV1ddddddddd"; throw new Error("connection error start=1 end=2 uploader.rs:3"); }); // issue-guard: allow (fake BV fixture)
    const p = makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } });
    await expect(p.run(job(files(2)), ctx())).rejects.toThrow(/无法确认是否已提交|线路/);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(run.mock.calls.filter((c) => c[0].includes("append")).length).toBeGreaterThanOrEqual(1);
  })();
}, 10000);

  it("missing expected duration refuses creation (unknown is not no-draft)", async () => {
    const run = vi.fn(async () => "BV1eeeeeeeee"); // issue-guard: allow (fake BV fixture)
    await expect(makeBiliupProcessor({ run }).run(job(files(1)), ctx())).rejects.toThrow(/expected duration/);
    expect(run).not.toHaveBeenCalled();
  });

  const withRowBv = (n: number) => {
    const j = job(files(n)) as Record<string, unknown>;
    (j as { bv?: string }).bv = "BV1fffffffff"; // issue-guard: allow (fake BV fixture)
    return j;
  };

  it("a bv already in the table holds without trusting a confirmed part count as a resume cursor | a resumed job with an unknown part count fails closed and appends nothing", async () => {
  await (async () => {
    const run = vi.fn(async () => "ok");
    const j = withRowBv(4);
    const counts = [2, 2, 3, 3, 4];
    const countParts = vi.fn(async () => counts.shift() ?? 4);
    const p = makeBiliupProcessor({ run, countParts });
    const assertRetained = retainSources((j as { inputs: string[] }).inputs);
    const outcome = await p.run(j as never, ctx()).catch((error: unknown) => error);
    expect(isUncertainOutcome(outcome)).toBe(true);
    expect(String(outcome)).toContain(String(j.bv));
    expect(outcome).not.toHaveProperty("retry");
    expect(outcome).not.toHaveProperty("outputs");
    expect(run).not.toHaveBeenCalled();
    expect(countParts).not.toHaveBeenCalled();
    expect(counts).toEqual([2, 2, 3, 3, 4]);
    expect(j.bv).toBe(["BV1", "fffffffff"].join(""));
    assertRetained();
  })();
  await (async () => {
    const run = vi.fn(async () => "ok");
    for (const count of [null, 0, 99]) {
      const persisted = withRowBv(3), countParts = vi.fn(async () => count);
      const assertRetained = retainSources((persisted as { inputs: string[] }).inputs);
      const outcome = await makeBiliupProcessor({ run, countParts }).run(persisted as never, ctx()).catch((error: unknown) => error);
      expect(isUncertainOutcome(outcome)).toBe(true);
      expect(String(outcome)).toMatch(/cannot confirm how many parts/);
      expect(String(outcome)).toContain(String(persisted.bv));
      expect(outcome).not.toHaveProperty("retry");
      expect(countParts).not.toHaveBeenCalled();
      assertRetained();
    }
    // No counter available at all (injected run, no countParts) is also unknown.
    const persisted = withRowBv(3), assertRetained = retainSources((persisted as { inputs: string[] }).inputs);
    const outcome = await makeBiliupProcessor({ run }).run(persisted as never, ctx()).catch((error: unknown) => error);
    expect(isUncertainOutcome(outcome)).toBe(true);
    expect(String(outcome)).toMatch(/cannot confirm how many parts/);
    expect(String(outcome)).toContain(String(persisted.bv));
    expect(outcome).not.toHaveProperty("retry");
    expect(run).not.toHaveBeenCalled();
    assertRetained();
  })();
}, 10000);

  it("a resumed job whose count equals all inputs remains uncertain rather than claiming completion | params.bv still appends every input (all inputs are parts to append)", async () => {
  await (async () => {
    const run = vi.fn(async () => "ok");
    const persisted = withRowBv(3), countParts = vi.fn(async () => 3);
    const assertRetained = retainSources((persisted as { inputs: string[] }).inputs);
    const outcome = await makeBiliupProcessor({ run, countParts }).run(persisted as never, ctx()).catch((error: unknown) => error);
    expect(isUncertainOutcome(outcome)).toBe(true);
    expect(String(outcome)).toContain(String(persisted.bv));
    expect(persisted.bv).toBe(["BV1", "fffffffff"].join(""));
    expect(outcome).not.toHaveProperty("retry");
    expect(outcome).not.toHaveProperty("outputs");
    expect(run).not.toHaveBeenCalled();
    expect(countParts).not.toHaveBeenCalled();
    assertRetained();
  })();
  await (async () => {
    const run = vi.fn(async () => "ok");
    await makeBiliupProcessor({ run }).run(job(files(2), { bv: "BV1ggggggggg" }) as never, ctx()); // issue-guard: allow (fake BV fixture)
    expect(run).toHaveBeenCalledTimes(2);
  })();
}, 10000);

  it("a failed append is checked against the part count: grown count means it was accepted | validate rejects missing cookies/title/tid/file", async () => {
  await (async () => {
    let n = 1;
    const run = vi.fn(async (argv: string[]) => {
      if (argv.includes("append")) { n = 2; throw new Error("error sending request start=0 end=1 uploader.rs:1"); }
      return "BV1hhhhhhhhh"; // issue-guard: allow (fake BV fixture)
    });
    const countParts = vi.fn(async () => n);
    const lookup = { run: async () => "[]", trustNo: true };
    const r = await makeBiliupProcessor({ run, countParts, lookup, expectedDurationSec: 60 }).run(job(files(2)), ctx());
    expect(r.bv).toBe("BV1hhhhhhhhh"); // issue-guard: allow (fake BV fixture)
    // The append reached the server although the client saw an error: it must not be retried on another line.
    expect(run.mock.calls.filter((c) => (c[0] as string[]).includes("append"))).toHaveLength(1);
  })();
  await (() => {
    expect(makeBiliupProcessor().validate(job(files(1), { cookies: "" }))).toMatch(/cookies/);
    expect(makeBiliupProcessor().validate(job(files(1), { title: "" }))).toMatch(/title/);
    expect(makeBiliupProcessor().validate(job(files(1), { tid: 0 }))).toMatch(/tid/);
    expect(makeBiliupProcessor().validate(job(["/nope.mp4"]))).toMatch(/does not exist/);
  })();
}, 10000);
});

describe("biliup processor node wiring (plan 038 T15b)", () => {
  it("creating P1 uploads the first part file (regression: the create command had no file) | every create/append goes through the account gate with the local cookies' key", async () => {
  await (async () => {
    const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1iiiiiiiii" : "ok"); // issue-guard: allow (fake BV fixture)
    const fs = files(2);
    await makeBiliupProcessor({ run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true } }).run(job(fs), ctx());
    expect(run.mock.calls[0]![0]).toContain(fs[0]);
    expect(run.mock.calls[1]![0]).toContain(fs[1]);
  })();
  await (async () => {
    const run = vi.fn(async (argv: string[]) => argv[2] === "upload" ? "BV1jjjjjjjjj" : "ok"); // issue-guard: allow (fake BV fixture)
    const keys: string[] = [];
    const gate = { run: async <T>(k: string, fn: () => Promise<T>) => { keys.push(k); return fn(); } };
    const p = makeBiliupProcessor({
      run, expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true },
      gate: () => gate, accountKey: (c) => `acct:${c}`, localCookies: () => "/node/cookies.json",
    });
    await p.run(job(files(3), { cookies: "/master/cookies.json" }), ctx());
    expect(keys).toEqual(["acct:/node/cookies.json", "acct:/node/cookies.json", "acct:/node/cookies.json"]);
    expect(run.mock.calls.every((c) => (c[0] as string[]).includes("/node/cookies.json"))).toBe(true);
  })();
}, 10000);

  it("validate accepts a job whose master cookies path is empty when the node has its own | parts are hard-linked under their rendered titles, de-duplicated, originals kept", async () => {
  await (() => {
    const p = makeBiliupProcessor({ localCookies: () => "/node/cookies.json" });
    expect(p.validate(job(files(1), { cookies: "" }))).toBeNull();
  })();
  await (() => {
    const fs = files(2);
    const tc = { sessionBase: "a_2026-10-17_20-00-00", startMs: Date.UTC(2026, 9, 17, 12), timeZone: "UTC" };
    const out = aliasPartFiles(fs, "{part}-{parts}", tc);
    expect(out.map((f) => basename(f))).toEqual(["1-2.mp4", "2-2.mp4"]);
    expect(out.every((f) => basename(dirname(f)) === ".upload" && statSync(f).nlink >= 1)).toBe(true);
    expect(fs.every((f) => existsSync(f))).toBe(true);
    const same = aliasPartFiles(fs, "same", tc);
    expect(same.map((f) => basename(f))).toEqual(["same.mp4", "same-P2.mp4"]);
    expect(aliasPartFiles(fs, undefined, undefined)).toEqual(fs);
    expect(aliasPartFiles(fs, "{part}", { startMs: 0 })).toEqual(fs); // unrenderable → original names
  })();
}, 10000);
});

