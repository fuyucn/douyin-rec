import { afterEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBiliupFileTarget } from "@drec/bilibili-upload";
import { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { cleanupSourcesShared, finalizeAfterUpload, type PipelineDeps } from "../../packages/orchestrator/src/pipeline.js";
import { createMasterArchive, appendMasterParts, prepareMasterUpload } from "../../packages/orchestrator/src/master-upload.js";
import { buildWorkflow, ResourcePool, runWorkflowNodes } from "../../packages/orchestrator/src/workflow.js";
import { tryNodeSideUpload } from "../../packages/orchestrator/src/node-side-upload.js";
import { blockUploadFinalization, hasUploadFinalizationHistory, UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";

vi.mock("@drec/bilibili-api", async (original) => ({
  ...await original<typeof import("@drec/bilibili-api")>(),
  addArchiveToSeasonIfConfigured: vi.fn(async () => ({ status: "added" })),
}));

const KEY = "douyin:finalization-race:2026-06-22";
const ARCHIVE = ["BV", "1Ab4y", "1C7xY"].join("");
const tables = ["sync_parts", "sync_node_states", "sync_job_steps", "sync_job_events", "sync_jobs"];
const resources: Array<{ root: string; ledger: SyncLedger; database: DatabaseSync }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(addArchiveToSeasonIfConfigured).mockClear();
  for (const { root, ledger, database } of resources.splice(0)) {
    ledger.close(); database.close(); rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "finalization-race-"));
  const databasePath = join(root, "control.db");
  const ledger = new SyncLedger(databasePath);
  const database = new DatabaseSync(databasePath);
  resources.push({ root, ledger, database });
  ledger.upsertPending(KEY);
  const stage = join(root, "stage");
  mkdirSync(join(stage, ".upload"), { recursive: true });
  const source = join(root, "source.ts");
  writeFileSync(source, "retained original recording");
  const aliases = [join(root, "source.alias"), join(stage, ".upload", "plain.mp4")];
  for (const alias of aliases) linkSync(source, alias);
  const cookies = join(root, "cookies.json");
  writeFileSync(cookies, JSON.stringify({ cookie_info: { cookies: [{ name: "DedeUserID", value: "race-account" }] } }));
  const inventory = () => [source, ...aliases, cookies].map((path) => {
    const stat = statSync(path);
    return { path, bytes: readFileSync(path).toString("hex"), dev: stat.dev, ino: stat.ino,
      links: stat.nlink, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  });
  const original = inventory();
  const run = vi.fn(async (_argv: string[]) => "invocation complete " + ARCHIVE);
  const countParts = vi.fn(async (): Promise<number | null> => 1);
  const target = createBiliupFileTarget({ run, countParts });
  const cleanup = vi.fn(async (_paths: string[]) => {});
  const nextCleanup = vi.fn(async (_paths: string[]) => {});
  const nodePipeline = vi.fn(async () => { throw new Error("remote execution forbidden"); });
  const transport = { cleanup, nodePipeline, nodeCapabilities: vi.fn(async () => ({ biliup: true, cookies: true, diskFreeGB: 100 })) } as unknown as Transport;
  const rmStage = vi.fn(async (_paths: string[]) => {});
  const deps: PipelineDeps = { ledger, upload: target, transports: new Map<string, Transport>([
    ["first", transport], ["second", { cleanup: nextCleanup } as unknown as Transport],
  ]), sh: vi.fn(async () => {}), countParts, rmStage, notify: vi.fn(),
    cfg: { cleanMaxGapSec: 30, stageDir: stage, cookies, uploadMode: "upload",
      uploadMeta: { tag: "fixture", tid: 21, seasonSectionId: 1 },
      cleanup: { sourceAfterDone: true, stageSourceAfterMerge: true, stageAfterDone: true } } };
  const members = ["first", "second"].map((workerId) => ({ workerId, rec: { tsFiles: [source] } }));
  const raw = () => Object.fromEntries(tables.map((table) => [table, database.prepare(
    "SELECT * FROM " + table + " WHERE streamKey=? ORDER BY rowid").all(KEY)]));
  const replace = () => {
    for (const table of tables) database.prepare("DELETE FROM " + table + " WHERE streamKey=?").run(KEY);
    ledger.upsertPending(KEY);
    database.prepare("UPDATE sync_jobs SET outputStem=? WHERE streamKey=?").run("new-operation", KEY);
    return raw();
  };
  const retained = () => {
    expect(inventory()).toEqual(original);
    expect(countParts).not.toHaveBeenCalled();
    expect(nodePipeline).not.toHaveBeenCalled();
    expect(addArchiveToSeasonIfConfigured).not.toHaveBeenCalled();
  };
  return { root, ledger, database, stage, source, cookies, aliases, inventory, original, run, target,
    cleanup, nextCleanup, transport, rmStage, deps, members, raw, replace, retained };
}

describe("finalization negatives survive operation replacement and failed persistence", () => {
  it("alerts once for a durable hold across fresh snapshots and ledger instances", () => {
    const fixtureState = fixture();
    const notify = vi.fn();
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    expect(blockUploadFinalization(fixtureState.ledger, KEY, vi.fn(), snapshot, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
    const held = fixtureState.raw();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error", stage: "finalization",
      message: UPLOAD_FINALIZATION_HOLD, ctx: expect.objectContaining({ streamKey: KEY, result: "error" }) }));
    const reopened = new SyncLedger(join(fixtureState.root, "control.db"));
    try {
      expect(blockUploadFinalization(reopened, KEY, vi.fn(), undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(fixtureState.raw()).toEqual(held);
      expect(blockUploadFinalization(reopened, KEY, vi.fn(), snapshot, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls[1]![0].message).toContain("durable hold unconfirmed (changed)");
      expect(fixtureState.raw()).toEqual(held);
    } finally { reopened.close(); }
    fixtureState.retained();
  });

  it("notification case cannot escape into readback, commit or cleanup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["throws", "rejects", "reenters"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const fixtureState = fixture();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const cleanupSources = vi.fn(async () => ({ ok: true, failed: [] }));
    const commitDone = vi.fn();
    const log = vi.fn(() => { throw new Error("log unavailable"); });
    const notify = vi.fn((): void | Promise<void> => {
      if (mode === "throws") throw new Error("notifier unavailable");
      if (mode === "rejects") return Promise.reject(new Error("async notifier unavailable"));
      expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
    });
    const result = await finalizeAfterUpload({ streamKey: KEY, bv: ARCHIVE, deps: fixtureState.deps, log, notify,
      cleanupSources, commitDone, on: { plain: true, danmu: false, livechat: false } });
    await Promise.resolve();
    expect(result).toMatchObject({ ok: false, blocked: UPLOAD_FINALIZATION_HOLD });
    expect(fixtureState.ledger.get(KEY)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("logging failed"));
    if (mode !== "reenters") expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("notification failed"));
    expect(cleanupSources).not.toHaveBeenCalled();
    expect(commitDone).not.toHaveBeenCalled();
    expect(fixtureState.run).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds the notification latch through asynchronous case and then permits a fresh alert (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["resolves", "rejects"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const fixtureState = fixture();
    const original = fixtureState.raw();
    vi.spyOn(fixtureState.ledger, "holdUnqualifiedFinalization").mockReturnValue("unconfirmed");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let finish = (): void => {};
    const pending = new Promise<void>((resolve, reject) => {
      finish = () => mode === "resolves" ? resolve() : reject(new Error("async notifier unavailable"));
    });
    const log = vi.fn();
    const notify = vi.fn(async () => {
      if (notify.mock.calls.length > 1) return;
      await Promise.resolve();
      expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
      await pending;
    });
    try {
      expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
      await Promise.resolve();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await Promise.allSettled(notify.mock.results.map((result) => result.value));
    }
    await Promise.resolve();
    expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(notify).toHaveBeenCalledTimes(2);
    if (mode === "rejects") expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("notification failed"));
    expect(fixtureState.raw()).toEqual(original);
    fixtureState.retained();
    expect(fixtureState.cleanup).not.toHaveBeenCalled();
    expect(fixtureState.nextCleanup).not.toHaveBeenCalled();
    expect(fixtureState.rmStage).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("alerts honestly for case persistence and blocks notification reentry (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["changed", "missing", "unconfirmed", "throws"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((mode) => {
    const fixtureState = fixture();
    const original = fixtureState.raw();
    vi.spyOn(fixtureState.ledger, "holdUnqualifiedFinalization").mockImplementation(() => {
      if (mode === "throws") throw new Error("hold persistence failed");
      return mode;
    });
    const log = vi.fn();
    const notify = vi.fn(() => {
      expect(fixtureState.raw()).toEqual(original);
      expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
    });
    expect(blockUploadFinalization(fixtureState.ledger, KEY, log, undefined, notify)).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "error", stage: "finalization",
      message: expect.stringContaining("durable hold unconfirmed (" + (mode === "throws" ? "unconfirmed" : mode) + ")") }));
    expect(log).toHaveBeenCalledTimes(1);
    expect(fixtureState.raw()).toEqual(original);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.cleanup).not.toHaveBeenCalled();
    expect(fixtureState.nextCleanup).not.toHaveBeenCalled();
    expect(fixtureState.rmStage).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("pins the original operation across a capability await, usable=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (usable) => {
    const fixtureState = fixture();
    let concurrent: ReturnType<typeof fixtureState.raw> | undefined;
    fixtureState.transport.nodeCapabilities = vi.fn(async () => {
      await Promise.resolve();
      concurrent = fixtureState.replace();
      return { biliup: usable, cookies: true, diskFreeGB: 100 };
    });
    const result = await tryNodeSideUpload({ streamKey: KEY, cfg: fixtureState.deps.cfg,
      winner: fixtureState.members[0]!, winnerMembers: fixtureState.members, transport: fixtureState.transport,
      ledger: fixtureState.ledger, jlog: vi.fn(), notify: vi.fn(), deps: fixtureState.deps });
    expect(result).toEqual({ state: "needs_manual", bv: null });
    expect(concurrent).toBeDefined();
    expect(fixtureState.raw()).toEqual(concurrent);
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(false);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.cleanup).not.toHaveBeenCalled();
    expect(fixtureState.rmStage).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("stops after the case cleanup await when the hold is case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["node", "changed"], ["node", "throw"], ["stage", "changed"], ["stage", "throw"],
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (phase, failure) => {
    const fixtureState = fixture();
    let concurrent: ReturnType<typeof fixtureState.raw> | undefined;
    const replace = async () => { await Promise.resolve(); concurrent = fixtureState.replace(); };
    if (phase === "node") fixtureState.cleanup.mockImplementation(replace);
    else fixtureState.rmStage.mockImplementation(replace);
    const hold = vi.spyOn(fixtureState.ledger, "holdUnqualifiedFinalization").mockImplementation(() => {
      if (failure === "throw") throw new Error("hold write failed");
      return "changed";
    });
    const result = await cleanupSourcesShared({ streamKey: KEY, ledger: fixtureState.ledger,
      transports: fixtureState.deps.transports, members: fixtureState.members,
      cleanup: { sourceAfterDone: phase === "node", stageSourceAfterMerge: true, stageAfterDone: true },
      stagePulledSources: [fixtureState.source], rmStage: fixtureState.rmStage, log: vi.fn() });
    expect(result).toEqual({ ok: false, blocked: UPLOAD_FINALIZATION_HOLD,
      failed: [{ target: "upload-finalization", error: UPLOAD_FINALIZATION_HOLD }] });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(concurrent).toBeDefined();
    expect(fixtureState.raw()).toEqual(concurrent);
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(false);
    expect(fixtureState.nextCleanup).not.toHaveBeenCalled();
    expect(fixtureState.cleanup).toHaveBeenCalledTimes(phase === "node" ? 1 : 0);
    expect(fixtureState.rmStage).toHaveBeenCalledTimes(phase === "stage" ? 1 : 0);
    expect(fixtureState.run).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps an all-done DAG negative after case hold and history-free replacement (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["changed", "unconfirmed", "throw"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (failure) => {
    const fixtureState = fixture();
    fixtureState.ledger.setBv(KEY, ARCHIVE);
    fixtureState.ledger.setSeasonState(KEY, "pending");
    const workflow = buildWorkflow({ streamKey: KEY, stageSub: fixtureState.stage, deps: fixtureState.deps,
      cfg: fixtureState.deps.cfg, log: vi.fn(), willUpload: true, burnDanmu: true, burnLivechat: true, segmentCount: 1,
      products: { dateName: "fixture", sessionBase: "fixture", sessionBases: ["fixture"],
        plain: fixtureState.aliases[1]!, danmuMp4: fixtureState.aliases[1]!, livechatMp4: fixtureState.aliases[1]!, plainXml: "", xmlArg: "" } });
    for (const node of workflow.nodes) {
      fixtureState.ledger.syncNodeState(KEY, node.key, "done");
      node.run = vi.fn(async () => { throw new Error("completed node must not rerun"); });
    }
    let concurrent: ReturnType<typeof fixtureState.raw> | undefined;
    const hold = vi.spyOn(fixtureState.ledger, "holdUnqualifiedFinalization").mockImplementation(() => {
      queueMicrotask(() => { concurrent = fixtureState.replace(); });
      if (failure === "throw") throw new Error("hold persistence unavailable");
      return failure;
    });
    const result = await runWorkflowNodes({ streamKey: KEY, nodes: workflow.nodes, edges: workflow.edges,
      ctx: workflow.ctx, pool: new ResourcePool() });
    expect(result).toEqual({ ok: false, failed: [], blocked: [], blockedReason: UPLOAD_FINALIZATION_HOLD });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(concurrent).toBeDefined();
    expect(fixtureState.raw()).toEqual(concurrent);
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(false);
    for (const node of workflow.nodes) expect(node.run).not.toHaveBeenCalled();
    for (const callback of [fixtureState.run, fixtureState.cleanup, fixtureState.nextCleanup, fixtureState.rmStage]) expect(callback).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rejects direct create and append for a case owner before target dispatch (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["done", "needs_manual", "missing"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (state) => {
    const fixtureState = fixture();
    if (state === "missing") fixtureState.database.prepare("DELETE FROM sync_jobs WHERE streamKey=?").run(KEY);
    else fixtureState.database.prepare("UPDATE sync_jobs SET state=? WHERE streamKey=?").run(state, KEY);
    const before = fixtureState.raw();
    await expect(createMasterArchive(fixtureState.deps, KEY, { video: fixtureState.source, cookies: fixtureState.cookies,
      title: "fixture", tag: "fixture", tid: 21, public: false })).rejects.toThrow("master submission owner is terminal or missing");
    await expect(appendMasterParts(fixtureState.deps, KEY, ARCHIVE, "append_danmu", [0], [fixtureState.source], false))
      .rejects.toThrow("master submission owner is terminal or missing");
    expect(fixtureState.raw()).toEqual(before);
    expect(fixtureState.run).not.toHaveBeenCalled();
    fixtureState.retained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rechecks a case owner after actual asynchronous source fingerprinting (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["done", "needs_manual"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (state) => {
    const fixtureState = fixture();
    prepareMasterUpload(fixtureState.ledger, KEY);
    const accountKey = fixtureState.target.accountKey!.bind(fixtureState.target);
    let concurrent: ReturnType<typeof fixtureState.raw> | undefined;
    vi.spyOn(fixtureState.target, "accountKey").mockImplementation((input) => {
      const result = accountKey(input);
      queueMicrotask(() => {
        fixtureState.database.prepare("UPDATE sync_jobs SET state=? WHERE streamKey=?").run(state, KEY);
        concurrent = fixtureState.raw();
      });
      return result;
    });
    await expect(createMasterArchive(fixtureState.deps, KEY, { video: fixtureState.source, cookies: fixtureState.cookies,
      title: "fixture", tag: "fixture", tid: 21, public: false })).rejects.toThrow("master submission owner is terminal or missing");
    expect(concurrent).toBeDefined();
    expect(fixtureState.raw()).toEqual(concurrent);
    expect(JSON.parse(fixtureState.ledger.get(KEY)!.uploadJournal!).entries).toEqual([]);
    expect(fixtureState.run).not.toHaveBeenCalled();
    fixtureState.retained();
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
