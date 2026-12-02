import { afterEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBiliupFileTarget } from "@drec/bilibili-upload";
import { addArchiveToSeasonIfConfigured } from "@drec/bilibili-api";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";
import { cleanupSourcesShared, finalizeAfterUpload, finalizeOnly, type PipelineDeps } from "../../packages/orchestrator/src/pipeline.js";
import { runSegmentPipeline } from "../../packages/orchestrator/src/segment-pipeline.js";
import { tryNodeSideUpload } from "../../packages/orchestrator/src/node-side-upload.js";
import { associateSeasonForJob } from "../../packages/orchestrator/src/workflow.js";
import { blockUploadFinalization, hasUploadFinalizationHistory, UPLOAD_FINALIZATION_HOLD } from "../../packages/orchestrator/src/upload-finalization.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";

vi.mock("@drec/bilibili-api", async (original) => ({
  ...await original<typeof import("@drec/bilibili-api")>(),
  addArchiveToSeasonIfConfigured: vi.fn(async () => ({ status: "added" })),
}));

const KEY = "douyin:finalization-fixture:2026-06-22";
const ARCHIVE = ["BV", "1Ab4y", "1C7xY"].join("");
const roots: string[] = [];
const ledgers = new Set<SyncLedger>();
const databases = new Set<DatabaseSync>();
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(addArchiveToSeasonIfConfigured).mockClear();
  for (const ledger of ledgers) ledger.close();
  ledgers.clear();
  for (const database of databases) database.close();
  databases.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(history = true) {
  const root = mkdtempSync(join(tmpdir(), "master-done-hold-"));
  roots.push(root);
  const databasePath = join(root, "control.db");
  let ledger = new SyncLedger(databasePath);
  ledgers.add(ledger);
  const database = new DatabaseSync(databasePath);
  databases.add(database);
  ledger.upsertPending(KEY);
  const stage = join(root, "stage");
  mkdirSync(join(stage, ".upload"), { recursive: true });
  const source = join(root, "source.ts");
  writeFileSync(source, "retained original source");
  const files = [source, join(root, "source.alias"), join(stage, "source.ts"), join(stage, ".upload", "plain.mp4")];
  for (const alias of files.slice(1)) linkSync(source, alias);
  const xml = join(root, "source.xml");
  writeFileSync(xml, "<retained/>");
  files.push(xml);
  const inventory = () => ({ stage: readdirSync(stage), upload: readdirSync(join(stage, ".upload")),
    files: files.map((path) => {
      const stat = statSync(path);
      return { path, bytes: readFileSync(path).toString("hex"), dev: stat.dev, ino: stat.ino,
        size: stat.size, links: stat.nlink, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
    }) });
  const original = inventory();
  if (history) {
    ledger.markDone(KEY, ARCHIVE);
    ledger.setSeasonState(KEY, "pending");
    ledger.setUploadPlan(KEY, JSON.stringify({ generation: "retained-generation", jobs: ["original-job"] }));
    ledger.setUploadStatus(KEY, JSON.stringify({ state: "done", targetState: { bv: ARCHIVE } }));
    ledger.saveUploadJournal(KEY, null, JSON.stringify({ version: 1, generation: "original-generation", entries: [
      { kind: "create", group: "plain", indices: [0], state: "submitted", proof: "created",
        bv: ARCHIVE, ref: { targetId: "biliup", id: ARCHIVE }, fingerprint: "original-fingerprint" },
    ] }));
    ledger.markPartDone(KEY, "plain", 0);
    ledger.syncNodeState(KEY, "upload_plain", "done");
    ledger.logStep(KEY, "upload_plain", "done", "retained request receipt");
    database.prepare("UPDATE sync_jobs SET winnerWorker=?, outputStem=?, followups=?, fails=?, ackedAt=?, ackNote=?, failureClass=?, nextAttemptAt=?, retryDeferredAt=? WHERE streamKey=?")
      .run("fixture-node", "retained-stem", '{"open":true}', 3, 10, "historical ACK", "resume-append", 20, 15, KEY);
  }
  const run = vi.fn(async () => { throw new Error("no upload dispatch allowed"); });
  const countParts = vi.fn(async (): Promise<number | null> => 1);
  const cleanup = vi.fn(async () => {});
  const nodePipeline = vi.fn(async () => { throw new Error("no node dispatch allowed"); });
  const transport = { cleanup, nodePipeline } as unknown as Transport;
  const rmStage = vi.fn(async (_paths: string[]) => {});
  const sh = vi.fn(async (_command: string) => {});
  const notify = vi.fn();
  const deps: PipelineDeps = { ledger, transports: new Map([["fixture-node", transport]]),
    upload: createBiliupFileTarget({ run, countParts }), sh, countParts, rmStage, notify,
    sleep: vi.fn(async () => {}), readParts: vi.fn(async () => []),
    cfg: { cleanMaxGapSec: 30, stageDir: stage, cookies: join(root, "cookies.json"), uploadMode: "upload",
      uploadMeta: { tag: "fixture", tid: 21, seasonSectionId: 1 },
      cleanup: { sourceAfterDone: true, stageAfterDone: true } } };
  const members = [{ workerId: "fixture-node", rec: {
    roomSlug: "finalization-fixture", platform: "douyin", sessionBase: "source",
    tsFiles: [source], xmlPath: xml, durationSec: 900, totalGapSec: 0,
    startMs: Date.parse("2026-06-22T00:00:00Z"), endMs: Date.parse("2026-06-22T00:15:00Z"),
  } }];
  const raw = () => Object.fromEntries(["sync_jobs", "sync_parts", "sync_node_states", "sync_job_steps", "sync_job_events"]
    .map((table) => [table, database.prepare("SELECT * FROM " + table + " WHERE streamKey=? ORDER BY rowid").all(KEY)]));
  const facts = () => {
    const rows = raw();
    const { state, error, ackedAt, ackNote, failureClass, nextAttemptAt, retryDeferredAt, updatedAt, ...job } = ledger.get(KEY)!;
    return { job, parts: rows.sync_parts, nodes: rows.sync_node_states, steps: rows.sync_job_steps };
  };
  const reopen = () => {
    ledger.close(); ledgers.delete(ledger);
    ledger = new SyncLedger(databasePath); ledgers.add(ledger); deps.ledger = ledger;
  };
  const untouched = () => {
    expect(inventory()).toEqual(original);
    for (const callback of [run, countParts, cleanup, nodePipeline, rmStage, sh, deps.sleep!, deps.readParts!]) expect(callback).not.toHaveBeenCalled();
    expect(addArchiveToSeasonIfConfigured).not.toHaveBeenCalled();
  };
  return { get ledger() { return ledger; }, database, stage, source, files, deps, members, raw, facts, reopen,
    inventory, original, untouched, run, countParts, cleanup, rmStage, transport, notify };
}

describe("finalization ledger snapshot and atomic negative hold", () => {
  it("captures raw future columns and all evidence tables, preserving facts through hold and restart", () => {
    const fixtureState = fixture();
    fixtureState.database.exec("ALTER TABLE sync_jobs ADD COLUMN retainedOpaque TEXT");
    fixtureState.database.prepare("UPDATE sync_jobs SET retainedOpaque=? WHERE streamKey=?").run("opaque evidence", KEY);
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    const image = JSON.parse(snapshot.image);
    expect(image).toMatchObject({ job: { retainedOpaque: "opaque evidence", bv: ARCHIVE }, parts: [{ partIndex: 0 }],
      nodes: [{ node: "upload_plain", state: "done" }], steps: [{ detail: "retained request receipt" }] });
    const before = fixtureState.facts();
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("held");
    expect(fixtureState.facts()).toEqual(before);
    expect(fixtureState.ledger.get(KEY)).toMatchObject({ state: "needs_manual", error: UPLOAD_FINALIZATION_HOLD,
      ackedAt: null, ackNote: null, failureClass: null, nextAttemptAt: null, retryDeferredAt: null });
    const heldImage = fixtureState.raw();
    fixtureState.reopen();
    expect(fixtureState.ledger.holdUnqualifiedFinalization(fixtureState.ledger.captureFinalizationSnapshot(KEY), UPLOAD_FINALIZATION_HOLD)).toBe("already-held");
    expect(fixtureState.raw()).toEqual(heldImage);
    expect(fixtureState.ledger.getEvents(KEY).filter((event) => event.state === "needs_manual")).toHaveLength(1);
    expect(fixtureState.ledger.dueForRetry()).toEqual([]);
    fixtureState.untouched();
  });

  it("refuses stale case evidence without changing the concurrent writer's state (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    ["archive", "UPDATE sync_jobs SET bv='concurrent-archive' WHERE streamKey=?"],
    ["journal", "UPDATE sync_jobs SET uploadJournal='concurrent-journal' WHERE streamKey=?"],
    ["plan", "UPDATE sync_jobs SET uploadPlan='concurrent-plan' WHERE streamKey=?"],
    ["season", "UPDATE sync_jobs SET seasonState='done' WHERE streamKey=?"],
    ["part", "UPDATE sync_parts SET partIndex=1 WHERE streamKey=?"],
    ["node", "UPDATE sync_node_states SET attempts=attempts+1 WHERE streamKey=?"],
    ["step", "UPDATE sync_job_steps SET detail='concurrent-step' WHERE streamKey=?"],
    ["event", "UPDATE sync_job_events SET at=at+1 WHERE streamKey=?"],
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((_label, statement) => {
    const fixtureState = fixture();
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    fixtureState.database.prepare(statement).run(KEY);
    const concurrent = fixtureState.raw();
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("changed");
    expect(fixtureState.raw()).toEqual(concurrent);
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("rolls back a failing case, then remains usable for a fresh hold (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["update", "event"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await (((failure) => {
    const fixtureState = fixture();
    fixtureState.database.exec(failure === "update"
      ? "CREATE TRIGGER fail_hold BEFORE UPDATE ON sync_jobs WHEN NEW.state='needs_manual' BEGIN SELECT RAISE(ABORT,'hold failed'); END"
      : "CREATE TRIGGER fail_hold BEFORE INSERT ON sync_job_events WHEN NEW.state='needs_manual' BEGIN SELECT RAISE(ABORT,'event failed'); END");
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    const before = fixtureState.raw();
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("unconfirmed");
    expect(fixtureState.raw()).toEqual(before);
    expect(blockUploadFinalization(fixtureState.ledger, KEY, vi.fn())).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(fixtureState.raw()).toEqual(before);
    fixtureState.database.exec("DROP TRIGGER fail_hold");
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("held");
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("does not recreate a job removed after its snapshot", () => {
    const fixtureState = fixture();
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    fixtureState.database.prepare("DELETE FROM sync_jobs WHERE streamKey=?").run(KEY);
    const before = fixtureState.raw();
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("missing");
    expect(blockUploadFinalization(fixtureState.ledger, KEY, vi.fn())).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(fixtureState.raw()).toEqual(before);
    fixtureState.untouched();
  });

  it("captures one read transaction when a concurrent writer changes BV and parts between reads", () => {
    const fixtureState = fixture();
    const actualGet = fixtureState.ledger.get.bind(fixtureState.ledger);
    vi.spyOn(fixtureState.ledger, "get").mockImplementationOnce((key) => {
      const row = actualGet(key);
      fixtureState.database.exec("BEGIN IMMEDIATE");
      fixtureState.database.prepare("UPDATE sync_jobs SET bv='concurrent-archive' WHERE streamKey=?").run(KEY);
      fixtureState.database.prepare("UPDATE sync_parts SET partIndex=1 WHERE streamKey=?").run(KEY);
      fixtureState.database.exec("COMMIT");
      return row;
    });
    const snapshot = JSON.parse(fixtureState.ledger.captureFinalizationSnapshot(KEY).image);
    expect(snapshot).toMatchObject({ job: { bv: ARCHIVE }, parts: [{ partIndex: 0 }] });
    const next = JSON.parse(fixtureState.ledger.captureFinalizationSnapshot(KEY).image);
    expect(next).toMatchObject({ job: { bv: "concurrent-archive" }, parts: [{ partIndex: 1 }] });
    fixtureState.untouched();
  });

  it("lost acknowledgement after a real committed hold cannot authorize finalization", async () => {
    const fixtureState = fixture();
    const before = fixtureState.facts();
    const actualHold = fixtureState.ledger.holdUnqualifiedFinalization.bind(fixtureState.ledger);
    vi.spyOn(fixtureState.ledger, "holdUnqualifiedFinalization").mockImplementation((snapshot, reason) => {
      expect(actualHold(snapshot, reason)).toBe("held");
      throw new Error("acknowledgement lost after commit");
    });
    const result = await finalizeOnly(KEY, ARCHIVE, fixtureState.deps, vi.fn(), fixtureState.notify, [], fixtureState.stage);
    expect(result).toEqual({ state: "needs_manual", bv: ARCHIVE });
    expect(fixtureState.facts()).toEqual(before);
    fixtureState.reopen();
    expect(fixtureState.ledger.get(KEY)?.state).toBe("needs_manual");
    fixtureState.untouched();
  });
});

describe("direct exported finalizers have no count or request-receipt cleanup authority", () => {
  it("blocks case before every readback, commit and cleanup callback (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["matching", "missing-count", "missing-baseline", "unknown", "throws"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const fixtureState = fixture();
    if (mode === "missing-count") delete fixtureState.deps.countParts;
    if (mode === "missing-baseline") fixtureState.database.prepare("DELETE FROM sync_parts WHERE streamKey=?").run(KEY);
    if (mode === "unknown") fixtureState.countParts.mockResolvedValue(null);
    if (mode === "throws") fixtureState.countParts.mockRejectedValue(new Error("offline"));
    const before = fixtureState.facts();
    const commitDone = vi.fn();
    const cleanupSources = vi.fn(async () => ({ ok: true, failed: [] }));
    const result = await finalizeAfterUpload({ streamKey: KEY, bv: ARCHIVE, deps: fixtureState.deps,
      log: vi.fn(), notify: fixtureState.notify, cleanupSources, commitDone,
      on: { plain: true, danmu: false, livechat: false } });
    expect(result.blocked).toBe(UPLOAD_FINALIZATION_HOLD);
    expect(fixtureState.ledger.get(KEY)?.state).toBe("needs_manual");
    expect(fixtureState.facts()).toEqual(before);
    expect(commitDone).not.toHaveBeenCalled();
    expect(cleanupSources).not.toHaveBeenCalled();
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("preserves factual case request evidence without promoting it to native proof (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["created", "observed"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
    const fixtureState = fixture();
    const journal = JSON.parse(fixtureState.ledger.get(KEY)!.uploadJournal!);
    journal.entries[0].proof = proof;
    fixtureState.database.prepare("UPDATE sync_jobs SET uploadJournal=? WHERE streamKey=?").run(JSON.stringify(journal), KEY);
    const before = fixtureState.facts();
    for (const restart of [false, true]) {
      if (restart) fixtureState.reopen();
      expect(await finalizeOnly(KEY, ARCHIVE, fixtureState.deps, vi.fn(), fixtureState.notify, [], fixtureState.stage))
        .toEqual({ state: "needs_manual", bv: ARCHIVE });
      expect(fixtureState.facts()).toEqual(before);
      fixtureState.untouched();
    }
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("empty stage and failed hold persistence still block without cleanup or false done", async () => {
    const fixtureState = fixture();
    const emptyStage = join(fixtureState.stage, "empty");
    mkdirSync(emptyStage);
    fixtureState.database.exec("CREATE TRIGGER fail_hold BEFORE UPDATE ON sync_jobs WHEN NEW.state='needs_manual' BEGIN SELECT RAISE(ABORT,'disk full'); END");
    const before = fixtureState.raw();
    expect(await finalizeOnly(KEY, ARCHIVE, fixtureState.deps, vi.fn(), fixtureState.notify, [], emptyStage))
      .toEqual({ state: "needs_manual", bv: ARCHIVE });
    expect(fixtureState.raw()).toEqual(before);
    expect(readdirSync(emptyStage)).toEqual([]);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.rmStage).not.toHaveBeenCalled();
    expect(fixtureState.countParts).not.toHaveBeenCalled();
  });

  it("a concurrent BV and journal update cannot be overwritten or treated as successful finalization", async () => {
    const fixtureState = fixture();
    const capture = fixtureState.ledger.captureFinalizationSnapshot.bind(fixtureState.ledger);
    vi.spyOn(fixtureState.ledger, "captureFinalizationSnapshot").mockImplementation((key) => {
      const snapshot = capture(key);
      fixtureState.database.prepare("UPDATE sync_jobs SET bv=?,uploadJournal=? WHERE streamKey=?")
        .run("concurrent-archive", "concurrent-journal", KEY);
      return snapshot;
    });
    const result = await finalizeOnly(KEY, ARCHIVE, fixtureState.deps, vi.fn(), fixtureState.notify, [], fixtureState.stage);
    expect(result.state).toBe("needs_manual");
    expect(fixtureState.ledger.get(KEY)).toMatchObject({ bv: "concurrent-archive", uploadJournal: "concurrent-journal" });
    fixtureState.untouched();
  });

  it("shared cleanup refuses persisted case history before source or stage removal (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["bv", "journal", "plan", "status", "node", "part", "step", "done"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (history) => {
    const fixtureState = fixture(false);
    if (history === "bv") fixtureState.ledger.setBv(KEY, ARCHIVE);
    if (history === "journal") fixtureState.ledger.saveUploadJournal(KEY, null, '{"entries":[]}');
    if (history === "plan") fixtureState.ledger.setUploadPlan(KEY, '{"generation":"historical"}');
    if (history === "status") fixtureState.ledger.setUploadStatus(KEY, '{"state":"done"}');
    if (history === "node") fixtureState.ledger.syncNodeState(KEY, "node_upload", "done");
    if (history === "part") fixtureState.ledger.markPartDone(KEY, "plain", 0);
    if (history === "step") fixtureState.ledger.logStep(KEY, "upload_plain", "done", "historical receipt");
    if (history === "done") fixtureState.ledger.markDone(KEY, "");
    const before = fixtureState.facts();
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(true);
    const result = await cleanupSourcesShared({ streamKey: KEY, ledger: fixtureState.ledger,
      transports: fixtureState.deps.transports, members: fixtureState.members, cleanup: fixtureState.deps.cfg.cleanup,
      stagePulledSources: [fixtureState.files[2]!], rmStage: fixtureState.rmStage, log: vi.fn(), notify: fixtureState.notify });
    expect(result.ok).toBe(false);
    expect(fixtureState.facts()).toEqual(before);
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("a missing master row cannot authorize direct shared cleanup", async () => {
    const fixtureState = fixture();
    fixtureState.database.prepare("DELETE FROM sync_jobs WHERE streamKey=?").run(KEY);
    const before = fixtureState.raw();
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(true);
    const result = await cleanupSourcesShared({ streamKey: KEY, ledger: fixtureState.ledger,
      transports: fixtureState.deps.transports, members: fixtureState.members, cleanup: fixtureState.deps.cfg.cleanup,
      rmStage: fixtureState.rmStage, log: vi.fn() });
    expect(result.ok).toBe(false);
    expect(fixtureState.raw()).toEqual(before);
    fixtureState.untouched();
  });

  it("an upload node that is only case does not invent upload history (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["pending", "skipped"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (state) => {
    const fixtureState = fixture(false);
    fixtureState.ledger.syncNodeState(KEY, "upload_plain", state);
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(false);
    const result = await cleanupSourcesShared({ streamKey: KEY, ledger: fixtureState.ledger,
      transports: fixtureState.deps.transports, members: fixtureState.members,
      cleanup: { sourceAfterDone: true }, rmStage: fixtureState.rmStage, log: vi.fn() });
    expect(result.ok).toBe(true);
    expect(fixtureState.cleanup).toHaveBeenCalledTimes(1);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.countParts).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("stage-only cleanup without upload history keeps its existing positive contract", async () => {
    const fixtureState = fixture(false);
    expect(hasUploadFinalizationHistory(fixtureState.ledger, KEY)).toBe(false);
    const result = await cleanupSourcesShared({ streamKey: KEY, ledger: fixtureState.ledger,
      transports: fixtureState.deps.transports, members: fixtureState.members,
      cleanup: { sourceAfterDone: true, stageAfterDone: true }, rmStage: fixtureState.rmStage, log: vi.fn() });
    expect(result.ok).toBe(true);
    expect(fixtureState.cleanup).toHaveBeenCalledTimes(1);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.countParts).not.toHaveBeenCalled();
  });

  it("pending season helper blocks before network, reconcileFirst=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (reconcileFirst) => {
    const fixtureState = fixture();
    const before = fixtureState.facts();
    await associateSeasonForJob(fixtureState.ledger, fixtureState.deps.cfg, KEY, vi.fn(), { reconcileFirst });
    expect(fixtureState.ledger.get(KEY)).toMatchObject({ state: "needs_manual", seasonState: "pending", bv: ARCHIVE });
    expect(fixtureState.facts()).toEqual(before);
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("direct segment entry cannot resume a historical done job or its pending season", async () => {
    const fixtureState = fixture();
    const before = fixtureState.facts();
    const result = await runSegmentPipeline({ streamKey: KEY, deps: fixtureState.deps, jlog: vi.fn(), stageSub: fixtureState.stage,
      winnerMembers: [], allMembers: [], dateName: "fixture" });
    expect(result).toEqual({ state: "needs_manual", bv: ARCHIVE });
    expect(fixtureState.facts()).toEqual(before);
    fixtureState.untouched();
  });

  it("direct segment reentry preserves an already-held upload owner exactly in case mode (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["upload", "stage"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (uploadMode) => {
    const fixtureState = fixture();
    const snapshot = fixtureState.ledger.captureFinalizationSnapshot(KEY);
    expect(fixtureState.ledger.holdUnqualifiedFinalization(snapshot, UPLOAD_FINALIZATION_HOLD)).toBe("held");
    fixtureState.deps.cfg = { ...fixtureState.deps.cfg, uploadMode };
    const segmentDuration = vi.fn(async () => 900);
    fixtureState.deps.segmentDuration = segmentDuration;
    const log = vi.fn();
    const before = fixtureState.raw();
    const result = await runSegmentPipeline({ streamKey: KEY, deps: fixtureState.deps, jlog: log, stageSub: fixtureState.stage,
      winnerMembers: fixtureState.members, allMembers: fixtureState.members, dateName: "fixture" });
    expect(result).toEqual({ state: "needs_manual", bv: ARCHIVE });
    expect(fixtureState.raw()).toEqual(before);
    expect(fixtureState.notify).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(segmentDuration).not.toHaveBeenCalled();
    fixtureState.untouched();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("an explicit retrying owner still reaches segment validation without granting submission authority", async () => {
    const fixtureState = fixture();
    fixtureState.ledger.setState(KEY, "retrying", {}, { force: true });
    const journal = fixtureState.ledger.get(KEY)?.uploadJournal;
    const log = vi.fn();
    const result = await runSegmentPipeline({ streamKey: KEY, deps: fixtureState.deps, jlog: log, stageSub: fixtureState.stage,
      winnerMembers: [], allMembers: [], dateName: "fixture" });
    expect(result).toEqual({ state: "failed" });
    expect(fixtureState.ledger.get(KEY)).toMatchObject({ state: "failed", bv: ARCHIVE, uploadJournal: journal, error: "无可用分段" });
    expect(log).toHaveBeenCalledWith("分段模式:无可用分段");
    fixtureState.untouched();
  });

  it("direct node-side historical done entry holds without node execution, fallback or cleanup", async () => {
    const fixtureState = fixture();
    const before = fixtureState.facts();
    const result = await tryNodeSideUpload({ streamKey: KEY, cfg: fixtureState.deps.cfg,
      winner: fixtureState.members[0]!, winnerMembers: fixtureState.members, transport: fixtureState.transport,
      ledger: fixtureState.ledger, jlog: vi.fn(), notify: fixtureState.notify, deps: fixtureState.deps });
    expect(result).toEqual({ state: "needs_manual", bv: ARCHIVE });
    expect(fixtureState.facts()).toEqual(before);
    fixtureState.untouched();
  });
});
