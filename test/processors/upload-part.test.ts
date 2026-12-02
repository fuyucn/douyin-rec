import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPEND_AMBIGUOUS_MARKER, PART_KINDS, jobIdOf, type ProcessContext, type ProcessJob, type PartCtx,
} from "@drec/core";
import { makeUploadPartProcessor, runOneBiliupPart, shouldChainCleanup, PART_WORKFLOW_PARAM, uploadPartProcessor, type UploadPartDeps, type Supervisor } from "@drec/bilibili-upload";
import { livePumpStatePath, readConfirmedJournal, readLivePumpState, writeLivePumpState, type LivePumpState } from "@drec/zero-upload";
import type { BiliupHooks } from "../../packages/bilibili-upload/src/run-biliup.js";
import { parseSsAcked } from "../../packages/bilibili-upload/src/biliup-progress.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(actual.existsSync), readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) };
});

afterEach(() => { vi.clearAllMocks(); });

let dir: string;
const setup = (): void => { dir = mkdtempSync(join(tmpdir(), "upload-part-")); };
const teardown = (): void => rmSync(dir, { recursive: true, force: true });
const put = (name = "a_000.ts", body = "abcdefghij"): string => { const p = join(dir, name); writeFileSync(p, body); return p; };
const fp = (p: string): { size: number; mtimeMs: number } => { const s = statSync(p); return { size: s.size, mtimeMs: s.mtimeMs }; };
const ctxOf = (file: string, bv?: string): PartCtx => ({
  v: 1, orderKey: "same-broadcast", index: 1, file, fp: fp(file), ...(bv ? { bv } : {}),
});
const job = (file: string, over: Partial<ProcessJob> = {}): ProcessJob => {
  const logicalKey = "same-broadcast:part-1";
  const params = { ctx: ctxOf(file), cookies: "c", title: "t", tid: 21, tag: "tag", public: false, ...(over.params ?? {}) };
  return {
    jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey, generation: 1,
    inputs: [file], replaceInputs: false, owner: { taskId: 1 }, createdAt: 1,
    ...over, params,
  };
};
const pc = (logs: string[] = [], alerts: string[] = []): ProcessContext => ({
  signal: new AbortController().signal, assertLease: () => {}, markProgress: () => {},
  log: (m: string) => { logs.push(m); }, alert: (m: string) => { alerts.push(m); }, setState: vi.fn(),
});
// Default run seam: a live child pid, the transfer-complete line while the child is still alive (the
// supervisor samples tcp bytes there; a dead child's sockets are gone), then the final output.
const BV = "BV1" + "a".repeat(9); // parseBV expects BV + 10 chars
const ackedRun = () => vi.fn(async (argv: string[], hooks?: BiliupHooks) => {
  hooks?.onSpawn?.(4242);
  hooks?.onLine?.("All files uploaded successfully");
  if (argv[2] === "upload") return "All files uploaded successfully\n" + BV;
  return "All files uploaded successfully\nok";
});

interface Seam {
  run: ReturnType<typeof ackedRun>;
  readAcked: (pid: number) => Map<string, number> | null;
  /** Every pid the watchdog sampled; the boundary read must use the live child pid, never 0. */
  pids?: number[];
}
const seams = (ackedBytes = 20): Seam => {
  const pids: number[] = [];
  return {
    run: ackedRun(),
    pids,
    readAcked: (pid: number) => { pids.push(pid); return new Map([["local>peer", ackedBytes]]); },
  };
};
const processor = (s: Seam, extra: Record<string, unknown> = {}) => makeUploadPartProcessor({
  run: s.run as never, readAcked: s.readAcked, tickMs: 1, now: () => 1_000_000,
  expectedDurationSec: 60, lookup: { run: async () => "[]", trustNo: true }, probe: () => null,
  ...extra,
});
const proofHold = /qualified per-part observation/;
const expectedHold = (workflow: unknown): RegExp =>
  workflow === "whole-order" ? /whole-order upload was removed/ : proofHold;

describe("upload-part processor", () => {
  it("holds workflow case at every execution entry without reading or changing legacy history (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["rolling", "whole-order", "live-pump", undefined, "invalid"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (workflow) => {
      setup();
      try {
        const file = put();
        const alias = join(dir, "part-alias.ts");
        linkSync(file, alias);
        const sidecar = join(dir, "a_000.rolling.json");
        const journal = join(dir, "live.state.json.confirmed");
        const history = JSON.stringify({ bv: BV, confirmed: [0], uploading: 1, queueMode: true, updatedAt: 1 });
        writeFileSync(sidecar, history);
        writeFileSync(journal, "0\n");
        const queued = job(file, { params: {
          ...(workflow === undefined ? {} : { partWorkflow: workflow }),
          ctx: ctxOf(file, BV), sidecarPath: sidecar, sidecarIndex: 0,
          liveStatePath: join(dir, "live.state.json"), seasonSectionId: 9,
        } });
        const before = structuredClone(queued);
        const inode = statSync(file).ino;
        const seam = seams();
        const effects = {
          run: seam.run, readAcked: vi.fn(seam.readAcked), localCookies: vi.fn(() => "unused"),
          stat: vi.fn(() => fp(file)), countParts: vi.fn(async () => 1),
          addSeason: vi.fn(async () => ({ status: "added" as const, sectionId: 9, aid: 1, cid: 2, title: "t" })),
          gate: vi.fn(() => ({ run: async <T,>(_key: string, perform: () => Promise<T>): Promise<T> => perform() })),
          accountKey: vi.fn(() => "unused"), probe: vi.fn(() => null), kill: vi.fn(),
          sizeOf: vi.fn(() => 10), now: vi.fn(() => 1_000), probeDuration: vi.fn(async () => 60),
        };
        const acquire = vi.fn(async () => true);
        const release = vi.fn();
        const touch = vi.fn();
        const close = vi.fn();
        const deps: UploadPartDeps = { ...effects, slot: { index: null, acquire, release, touch, close } };
        const supervisorAccess = vi.fn(() => { throw new Error("supervisor must not be accessed"); });
        const supervisor = new Proxy({} as Supervisor, { get: supervisorAccess });
        const context = { ...pc(), assertLease: vi.fn(), markProgress: vi.fn(), log: vi.fn(), alert: vi.fn() };
        const held = makeUploadPartProcessor(deps);
        vi.mocked(existsSync).mockClear();
        vi.mocked(readFileSync).mockClear();
        vi.mocked(statSync).mockClear();

        for (const entry of [held, uploadPartProcessor]) {
          expect(entry.validate(queued)).toMatch(expectedHold(workflow));
          await expect(entry.run(queued, context)).rejects.toThrow(expectedHold(workflow));
        }
        await expect(runOneBiliupPart(queued, context, deps, supervisor)).rejects.toThrow(expectedHold(workflow));

        expect(existsSync).not.toHaveBeenCalled();
        expect(readFileSync).not.toHaveBeenCalled();
        expect(statSync).not.toHaveBeenCalled();
        for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(touch).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(supervisorAccess).not.toHaveBeenCalled();
        expect(context.assertLease).not.toHaveBeenCalled();
        expect(context.markProgress).not.toHaveBeenCalled();
        expect(context.log).not.toHaveBeenCalled();
        expect(context.alert).not.toHaveBeenCalled();
        expect(context.setState).not.toHaveBeenCalled();
        expect(queued).toEqual(before);
        expect(readFileSync(file, "utf-8")).toBe("abcdefghij");
        expect(readFileSync(alias, "utf-8")).toBe("abcdefghij");
        expect(statSync(file).ino).toBe(inode);
        expect(statSync(alias).ino).toBe(inode);
        expect(readFileSync(sidecar, "utf-8")).toBe(history);
        expect(readFileSync(journal, "utf-8")).toBe("0\n");
      } finally { teardown(); }
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds before inspecting malformed jobs, dependencies, context or supervisor properties", async () => {
    const accessed = vi.fn(() => { throw new Error("held entry must not inspect arguments"); });
    const queued = new Proxy({} as ProcessJob, { get: accessed });
    const context = new Proxy({} as ProcessContext, { get: accessed });
    const deps = new Proxy({} as UploadPartDeps, { get: accessed });
    const supervisor = new Proxy({} as Supervisor, { get: accessed });
    for (const entry of [makeUploadPartProcessor(deps), uploadPartProcessor]) {
      expect(entry.validate(queued)).toMatch(proofHold);
      await expect(entry.run(queued, context)).rejects.toThrow(proofHold);
      await expect(entry.recover!(queued, context)).resolves.toBe("uncertain");
      await expect(entry.verifyStopped!(queued, context)).resolves.toBe("uncertain");
    }
    await expect(runOneBiliupPart(queued, context, deps, supervisor)).rejects.toThrow(proofHold);
    expect(accessed).not.toHaveBeenCalled();
  });

  it("rejects persisted case live-pump work before credentials, filesystem, slots or upload effects (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["protected", "legacy", "legacy confirmed", "missing state"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (history) => {
    setup();
    try {
      const file = put("part.ts");
      const liveStatePath = join(dir, "live-pump-test.state.json");
      if (history !== "missing state") writeFileSync(liveStatePath, JSON.stringify({
        schemaVersion: 1, room: "test", createdAt: 1, title: "t", tid: 21, tag: "x", private: true,
        ...(history === "protected" ? { submissionProofVersion: 1 } : {}), queueManaged: true,
        parts: [{ index: 0, spoolPath: file, filename: "part.ts", stem: "old", title: "P1",
          bytes: 10, durationSec: 2, confirmed: history === "legacy confirmed" }],
      }));
      const before = history === "missing state" ? undefined : readFileSync(liveStatePath, "utf-8");
      const seam = seams();
      const localCookies = vi.fn(() => "unused");
      const stat = vi.fn(() => fp(file));
      const acquire = vi.fn(async () => true);
      const addSeason = vi.fn();
      const gate = vi.fn();
      const proc = processor(seam, { localCookies, stat, slot: { acquire }, gate, addSeason });
      const persisted = job(file, { params: { partWorkflow: "live-pump", liveStatePath, liveStateIndex: 0, seasonSectionId: 3 } });
      const context = pc();
      vi.mocked(existsSync).mockClear();
      vi.mocked(readFileSync).mockClear();
      vi.mocked(statSync).mockClear();
      expect(proc.validate(persisted)).toMatch(proofHold);
      await expect(proc.run(persisted, context)).rejects.toThrow(proofHold);

      expect(existsSync).not.toHaveBeenCalled();
      expect(readFileSync).not.toHaveBeenCalled();
      expect(statSync).not.toHaveBeenCalled();
      expect(localCookies).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      expect(gate).not.toHaveBeenCalled();
      expect(addSeason).not.toHaveBeenCalled();
      expect(context.setState).not.toHaveBeenCalled();
      expect(seam.run).not.toHaveBeenCalled();
      expect(readFileSync(file, "utf-8")).toBe("abcdefghij");
      if (before !== undefined) expect(readFileSync(liveStatePath, "utf-8")).toBe(before);
      expect(existsSync(liveStatePath + ".confirmed")).toBe(false);
    } finally { teardown(); }
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
  it("contract table + workflow template decisions", () => {
    setup();
    expect(uploadPartProcessor).toMatchObject({ kind: PART_KINDS.upload, resource: "upload", lane: "biliup", retryable: false, interruptible: false });
    const f = put();
    expect(shouldChainCleanup(job(f))).toBe(false); // 缺省不链出
    expect(shouldChainCleanup(job(f, { params: { [PART_WORKFLOW_PARAM]: "rolling" } }))).toBe(true);
    expect(shouldChainCleanup(job(f, { params: { [PART_WORKFLOW_PARAM]: "live-pump" } }))).toBe(true);
    expect(shouldChainCleanup(job(f, { params: { [PART_WORKFLOW_PARAM]: "whole-order" } }))).toBe(false);
    expect(shouldChainCleanup(job(f, { params: { [PART_WORKFLOW_PARAM]: "nonsense" } }))).toBe(false);
    teardown();
  });

  it("neither fresh create nor inherited append can execute or return ACK confirmation", async () => {
    setup();
    try {
      const f = put();
      const s = seams();
      const p = processor(s);
      await expect(p.run(job(f), pc())).rejects.toThrow(proofHold);
      expect(s.pids).toEqual([]);
      expect(s.run).not.toHaveBeenCalled();
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
      teardown();

      setup();
      const f2 = put();
      const s2 = seams();
      await expect(processor(s2).run(job(f2, { params: { ctx: ctxOf(f2, "INHERITED") } }), pc())).rejects.toThrow(proofHold);
      expect(s2.run).not.toHaveBeenCalled();
      expect(readFileSync(f2, "utf-8")).toBe("abcdefghij");
    } finally { teardown(); }
  });

  it("holds valid and malformed payloads before shape, metadata, path or fingerprint inspection", () => {
    setup();
    try {
      const f = put();
      const p = processor(seams());
      expect(p.validate(job(f))).toMatch(proofHold);
      expect(p.validate(job(f, { inputs: [f, put("b.ts")] }))).toMatch(proofHold);
      expect(p.validate(job(f, { inputs: [put("a.xml")] }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { ctx: { ...ctxOf(f), file: "a_000.ts" } } }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { cookies: "" } }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { sidecarPath: join(dir, "a_000.rolling.json") } }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { sidecarPath: "/etc/passwd" } }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { sidecarPath: join(dir, "..", "x.rolling.json") } }))).toMatch(proofHold);
      expect(p.validate(job(f, { params: { ctx: { ...ctxOf(f), fp: { size: 0, mtimeMs: 0 } } } }))).toMatch(proofHold);
    } finally { teardown(); }
  });

  it("a missing transfer boundary cannot bypass the admission hold", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      const s = seams(200);
      const run = vi.fn(async () => BV);
      const p = processor(s, { run });
      await expect(p.run(job(f), pc())).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
    } finally { teardown(); }
  });

  it("a short byte sample is never consulted to authorize execution", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      const seam = seams(99);
      await expect(processor(seam).run(job(f), pc())).rejects.toThrow(proofHold);
      expect(seam.run).not.toHaveBeenCalled();
      expect(seam.pids).toEqual([]);
    } finally { teardown(); }
  });

  it("null, empty and zero byte samples cannot turn held work into confirmation", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      const listings: Array<[string, (pid: number) => Map<string, number> | null]> = [
        ["ss unavailable (null)", () => null],
        ["ss listed nothing for the pid", () => new Map()],
        ["all acked numbers are 0", () => new Map([["local>peer", 0]])],
      ];
      for (const [label, readAcked] of listings) {
        const logs: string[] = [];
        const run = ackedRun();
        const sample = vi.fn(readAcked);
        await expect(processor({ run, readAcked: sample }).run(job(f), pc(logs)), label).rejects.toThrow(proofHold);
        expect(run, label).not.toHaveBeenCalled();
        expect(sample, label).not.toHaveBeenCalled();
        expect(logs, label).toEqual([]);
      }
      expect(existsSync(f)).toBe(true);
    } finally { teardown(); }
  });

  it("a socket listing without bytes_acked remains unknown and cannot bypass admission", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      const fixture = [
        'ESTAB 0      0         local:53844 peer-a:443   users:(("biliup",pid=4242,fd=9))',
        "\t cubic bytes_sent:904 segs_out:3",
      ].join("\n");
      const logs: string[] = [];
      expect(parseSsAcked(fixture, 4242)).toEqual(new Map([["local:53844>peer-a:443", 0]]));
      const run = ackedRun();
      const readAcked = vi.fn(() => parseSsAcked(fixture, 4242));
      await expect(processor({ run, readAcked }).run(job(f), pc(logs))).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(readAcked).not.toHaveBeenCalled();
      expect(logs).toEqual([]);
    } finally { teardown(); }
  });

  it("closed-socket byte history is not sampled before the executor hold", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      let phase: "early" | "late" = "early";
      let reads = 0;
      const readAcked = (pid: number) => {
        reads += 1;
        return phase === "early" ? new Map([["a", 40], ["b", 60]]) : new Map([["a", 70]]);
      };
      const run = vi.fn(async (argv: string[], hooks?: BiliupHooks) => {
        hooks?.onSpawn?.(4242);
        await vi.waitFor(() => expect(reads).toBeGreaterThan(0));
        phase = "late";
        hooks?.onLine?.("All files uploaded successfully");
        return argv[2] === "upload" ? "All files uploaded successfully\n" + BV : "All files uploaded successfully\nok";
      });
      const logs: string[] = [];
      await expect(processor({ run, readAcked }).run(job(f), pc(logs))).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(reads).toBe(0);
      expect(logs).toEqual([]);
    } finally { teardown(); }
  });

  it("the held executor never spawns a child or samples its boundary pid", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      let resolved = false;
      const reads: Array<{ pid: number; alive: boolean }> = [];
      const readAcked = (pid: number) => {
        reads.push({ pid, alive: !resolved });
        return pid > 0 ? new Map([["local>peer", 200]]) : new Map();
      };
      const run = vi.fn(async (argv: string[], hooks?: BiliupHooks) => {
        hooks?.onSpawn?.(4242);
        hooks?.onLine?.("All files uploaded successfully");
        await new Promise((r) => setTimeout(r, 5));
        resolved = true;
        return argv[2] === "upload" ? "All files uploaded successfully\n" + BV : "All files uploaded successfully\nok";
      });
      await expect(processor({ run, readAcked }).run(job(f), pc())).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
      expect(resolved).toBe(false);
    } finally { teardown(); }
  });

  it("mid-transfer progress cannot authorize a held part or start a watchdog", async () => {
    setup();
    try {
      const f = put("a_000.ts", "x".repeat(100));
      let reads = 0;
      const readAcked = () => { reads += 1; return new Map([["local>peer", 40]]); };
      const run = vi.fn(async (argv: string[], hooks?: BiliupHooks) => {
        hooks?.onSpawn?.(4242);
        hooks?.onLine?.("uploading chunk 1/2");
        await vi.waitFor(() => expect(reads).toBeGreaterThan(0));
        return argv[2] === "upload" ? "All files uploaded successfully\n" + BV : "All files uploaded successfully\nok";
      });
      const logs: string[] = [];
      await expect(processor({ run, readAcked }).run(job(f), pc(logs))).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(reads).toBe(0);
      expect(logs).toEqual([]);
    } finally { teardown(); }
  });

  it("admission stops before a transfer callback can replace the source", async () => {
    setup();
    try {
      const f = put();
      const original = fp(f);
      const s = seams();
      const run = vi.fn(async (argv: string[]) => { writeFileSync(f, "replaced-after-seal"); return argv[2] === "upload" ? BV : "All files uploaded successfully\nok"; });
      const p = processor(s, { run });
      await expect(p.run(job(f), pc())).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(fp(f)).toEqual(original);
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
      expect(original.size).toBe(10);
    } finally { teardown(); }
  });

  it("an inherited BV cannot start an append or reach its ambiguous outcome", async () => {
    setup();
    try {
      const f = put();
      const s = seams();
      const run = vi.fn(async () => { throw new Error(APPEND_AMBIGUOUS_MARKER + " append not confirmed"); });
      const p = processor(s, { run });
      await expect(p.run(job(f, { params: { ctx: ctxOf(f, "INHERITED") } }), pc()))
        .rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
    } finally { teardown(); }
  });

  it("a BV-only callback cannot supply confirmation or bypass the hold", async () => {
    setup();
    try {
      const f = put();
      const s = seams();
      const run = vi.fn(async () => BV);
      const p = processor(s, { run });
      await expect(p.run(job(f), pc())).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
    } finally { teardown(); }
  });

  it("admission stops before a transfer callback can change source mtime", async () => {
    setup();
    try {
      const f = put();
      const s = seams();
      const before = fp(f);
      const run = vi.fn(async (argv: string[]) => { utimesSync(f, new Date(1_700_000_000), new Date(1_700_000_000)); return argv[2] === "upload" ? "All files uploaded successfully\n" + BV : "All files uploaded successfully\nok"; });
      const p = processor(s, { run });
      await expect(p.run(job(f), pc())).rejects.toThrow(proofHold);
      expect(run).not.toHaveBeenCalled();
      expect(fp(f)).toEqual(before);
    } finally { teardown(); }
  });

  it("P2: held create cannot associate a season or checkpoint archive state", async () => {
    setup();
    try {
      const f = put();
      const addSeason = vi.fn(async (_input: unknown) => ({ status: "added" as const, sectionId: 9, aid: 1, cid: 2, title: "t" }));
      const c = pc();
      const p = makeUploadPartProcessor({ run: seams().run as never, readAcked: seams().readAcked, addSeason: addSeason as never });
      await expect(p.run(job(f, { params: { seasonSectionId: 9 } }), c)).rejects.toThrow(proofHold);
      expect(addSeason).not.toHaveBeenCalled();
      const setState = (c as unknown as { setState: ReturnType<typeof vi.fn> }).setState;
      expect(setState).not.toHaveBeenCalled();
    } finally { teardown(); }
  });

  it("B3: held work leaves the canonical sidecar unchanged without ACK confirmation", async () => {
    setup();
    try {
      const f = put("主播_2026-06-27_08-00-00_000.ts");
      const sidecar = join(dir, "主播_2026-06-27_08-00-00.rolling.json");
      writeFileSync(sidecar, JSON.stringify({ streamKey: "k", sessionBase: "b", segments: [{ index: 0, path: f }], confirmed: [], updatedAt: 1 }));
      const before = readFileSync(sidecar, "utf-8");
      const p = makeUploadPartProcessor({ run: seams().run as never, readAcked: seams().readAcked });
      await expect(p.run(job(f, { params: { sidecarPath: sidecar, sidecarIndex: 0, queueOrderKey: "k" } }), pc())).rejects.toThrow(proofHold);
      const st = JSON.parse(readFileSync(sidecar, "utf-8")) as { bv?: string; confirmed?: number[]; queueOrderKey?: string };
      expect(st.bv).toBeUndefined();
      expect(st.confirmed).toEqual([]);
      expect(st.queueOrderKey).toBeUndefined();
      expect(readFileSync(sidecar, "utf-8")).toBe(before);
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
    } finally { teardown(); }
  });

  it("B3b: a sidecar path that is a symlink to an outside file is never followed", async () => {
    setup();
    const outside = dir + ".outside.json";
    try {
      const f = put();
      writeFileSync(outside, JSON.stringify({ keep: true }));
      const sidecar = join(dir, "a_000.rolling.json");
      symlinkSync(outside, sidecar);
      const p = makeUploadPartProcessor({ run: seams().run as never, readAcked: seams().readAcked });
      await expect(p.run(job(f, { params: { sidecarIndex: 0, queueOrderKey: "k" } }), pc())).rejects.toThrow(proofHold);
      expect(JSON.parse(readFileSync(outside, "utf-8"))).toEqual({ keep: true });
      expect(JSON.parse(readFileSync(sidecar, "utf-8"))).toEqual({ keep: true });
      expect(lstatSync(sidecar).isSymbolicLink()).toBe(true);
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
    } finally { rmSync(outside, { force: true }); teardown(); }
  });

  it("B3c: a missing rolling sidecar cannot cause upload, creation or misleading ACK alerts", async () => {
    setup();
    try {
      const f = put();
      const alerts: string[] = [];
      const c = { ...pc(), alert: (m: string) => { alerts.push(m); } };
      const seam = seams();
      const p = makeUploadPartProcessor({ run: seam.run as never, readAcked: seam.readAcked });
      await expect(p.run(job(f, { params: { sidecarIndex: 0, sidecarPath: join(dir, "a_000.rolling.json") } }), c)).rejects.toThrow(proofHold);
      expect(existsSync(join(dir, "a_000.rolling.json"))).toBe(false);
      expect(alerts).toEqual([]);
      expect(seam.run).not.toHaveBeenCalled();
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
    } finally { teardown(); }
  });


  it("live-pump: refuses legacy submission without a journal or rolling sidecar confirmation", async () => {
    setup();
    try {
      const f = put("a_000.live.ts");
      const statePath = livePumpStatePath(dir, "r");
      const st: LivePumpState = {
        schemaVersion: 1, room: "r", createdAt: 1, title: "t", tid: 21, tag: "x", private: true, updatedAt: 1,
        parts: [{ index: 0, spoolPath: f, filename: "a_000.live.ts", stem: "s", title: "P1", bytes: 10, durationSec: 2, confirmed: false }],
      };
      writeLivePumpState(statePath, st);
      const seam = seams();
      const p = processor(seam);
      const jobLive = job(f, { params: { [PART_WORKFLOW_PARAM]: "live-pump", liveStatePath: statePath } });
      const before = readFileSync(statePath, "utf-8");
      expect(p.validate(jobLive)).toContain("no qualified per-part observation");
      await expect(p.run(jobLive, pc())).rejects.toThrow("no qualified per-part observation");
      const after = readLivePumpState(statePath);
      expect(after?.parts[0]?.confirmed).toBe(false);
      expect(after?.bvid).toBeUndefined();
      expect(readConfirmedJournal(statePath).size).toBe(0);
      expect(readFileSync(statePath, "utf-8")).toBe(before);
      expect(seam.run).not.toHaveBeenCalled();
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
      expect(existsSync(join(dir, "a_000.rolling.json"))).toBe(false);
      expect(p.validate(job(f, { params: { [PART_WORKFLOW_PARAM]: "live-pump", liveStatePath: "/tmp/nope.json" } })))
        .toContain("no qualified per-part observation");
    } finally { teardown(); }
  });

  it("B3d: a bogus sidecarIndex remains held and cannot write legacy confirmation", async () => {
    setup();
    try {
      const f = put("主播_2026-06-27_08-00-00_000.ts");
      const sidecar = join(dir, "主播_2026-06-27_08-00-00.rolling.json");
      writeFileSync(sidecar, JSON.stringify({ streamKey: "k", sessionBase: "b", segments: [], confirmed: [], updatedAt: 1 }));
      const s = seams();
      const p = makeUploadPartProcessor({ run: s.run as never, readAcked: s.readAcked });
      const before = readFileSync(sidecar, "utf-8");
      expect(p.validate(job(f, { params: { sidecarPath: sidecar, sidecarIndex: -1 } }))).toMatch(proofHold);
      await expect(p.run(job(f, { params: { sidecarIndex: -1 } }), pc())).rejects.toThrow(proofHold);
      const st = JSON.parse(readFileSync(sidecar, "utf-8")) as { confirmed?: number[]; bv?: string };
      expect(st.confirmed).toEqual([]);
      expect(st.bv).toBeUndefined();
      expect(readFileSync(sidecar, "utf-8")).toBe(before);
      expect(s.run).not.toHaveBeenCalled();
      expect(readFileSync(f, "utf-8")).toBe("abcdefghij");
    } finally { teardown(); }
  });
});
