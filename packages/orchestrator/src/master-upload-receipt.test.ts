import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBiliupFileTarget, BILIUP_TARGET_ID } from "@drec/bilibili-upload";
import type { AppendPartsResult, CreateArchiveResult } from "@drec/core";
import { SyncLedger } from "./ledger.js";
import type { PipelineDeps } from "./pipeline.js";
import {
  appendMasterParts, createMasterArchive, hasVerifiedMasterHistory,
  markMasterFailure, masterUploadFailurePlan, masterUploadHasUnresolvedSubmission, validateMasterParts,
} from "./master-upload.js";

const KEY = "douyin:receipt-fixture:2026-06-22";
const ARCHIVE = ["BV", "1Ab4y", "1C7xY"].join("");
const REF = { targetId: BILIUP_TARGET_ID, id: ARCHIVE };
const ledgers = new Set<SyncLedger>();
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const ledger of ledgers) ledger.close();
  ledgers.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Entry = { kind: string; group: string; indices: number[]; state: string; proof?: string; bv?: string; ref?: typeof REF; fingerprint: string };
type Journal = { entries: Entry[]; identity: { targetId: string; generation: string }; generation: string; failure?: { ambiguous: boolean; message: string } };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "master-receipt-"));
  roots.push(root);
  const dbPath = join(root, "control.db");
  const ledger = new SyncLedger(dbPath);
  ledgers.add(ledger);
  ledger.upsertPending(KEY);
  const files = [0, 1, 2].map((index) => {
    const path = join(root, "part-" + index + ".mp4");
    writeFileSync(path, "original source " + index);
    return path;
  });
  const aliases = files.map((path) => { const alias = path + ".alias"; linkSync(path, alias); return alias; });
  const cookies = join(root, "cookies.json");
  writeFileSync(cookies, JSON.stringify({ cookie_info: { cookies: [{ name: "DedeUserID", value: "receipt-account" }] } }));
  let dispatch = async (_argv: string[]): Promise<string> => "invocation complete " + ARCHIVE;
  const run = vi.fn((argv: string[]) => dispatch(argv));
  const countParts = vi.fn(async (): Promise<number | null> => { throw new Error("no count-based authority"); });
  const target = createBiliupFileTarget({ run, countParts });
  const sh = vi.fn(async () => {});
  const deps: PipelineDeps = {
    ledger, upload: target, transports: new Map(), sh, notify: vi.fn(),
    cfg: { cleanMaxGapSec: 30, stageDir: root, cookies, uploadMode: "upload", uploadMeta: { tag: "fixture", tid: 21 } },
  };
  const opts = { video: files[0]!, cookies, title: "fixture", tag: "fixture", tid: 21, public: false };
  const snapshot = () => [...files, ...aliases, cookies].map((path) => {
    const stats = statSync(path);
    return { path, bytes: readFileSync(path).toString("hex"), dev: stats.dev, ino: stats.ino, size: stats.size,
      links: stats.nlink, mtime: stats.mtimeMs, ctime: stats.ctimeMs };
  });
  const original = snapshot();
  const journal = (): Journal => JSON.parse(deps.ledger.get(KEY)!.uploadJournal!);
  const append = (deferred = false) => appendMasterParts(deps, KEY, ARCHIVE, "append_danmu", [0], [files[1]!], deferred);
  const successor = () => appendMasterParts(deps, KEY, ARCHIVE, "append_livechat", [0], [files[2]!], false);
  const reopen = () => {
    deps.ledger.close(); ledgers.delete(deps.ledger);
    deps.ledger = new SyncLedger(dbPath); ledgers.add(deps.ledger);
  };
  return { root, dbPath, files, aliases, deps, opts, run, target, countParts, sh, snapshot, original, journal, append, successor, reopen,
    setDispatch: (next: typeof dispatch) => { dispatch = next; } };
}

function held(fixtureState: ReturnType<typeof fixture>, expectedFiles = fixtureState.original) {
  expect(fixtureState.deps.ledger.get(KEY)).toMatchObject({ bv: ARCHIVE });
  expect(fixtureState.deps.ledger.get(KEY)?.state).not.toBe("done");
  expect(fixtureState.deps.ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
  expect(fixtureState.deps.ledger.doneParts(KEY, "append_livechat")).toEqual(new Set());
  expect(masterUploadHasUnresolvedSubmission(fixtureState.deps.ledger, KEY)).toBe(true);
  expect(hasVerifiedMasterHistory(fixtureState.deps.ledger, KEY)).toBe(false);
  expect(masterUploadFailurePlan(fixtureState.deps.ledger, KEY)).toMatchObject({ class: "verify-manual", retryable: false });
  expect(fixtureState.snapshot()).toEqual(expectedFiles);
  expect(fixtureState.countParts).not.toHaveBeenCalled();
  expect(fixtureState.sh).not.toHaveBeenCalled();
}

describe("actual biliup receipt through master SQLite submission fencing", () => {
  it("persists accepted facts but no done parts, including after restart: deferred=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const fingerprint = JSON.stringify([{ size: statSync(fixtureState.files[1]!).size,
      sha256: createHash("sha256").update(readFileSync(fixtureState.files[1]!)).digest("hex") }]);
    await expect(fixtureState.append(deferred)).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "intent", proof: "accepted", bv: ARCHIVE, ref: REF, fingerprint });
    expect(fixtureState.journal().entries[0]).toMatchObject({ state: "submitted", proof: "created", ref: REF });
    expect(fixtureState.journal().identity).toMatchObject({ targetId: BILIUP_TARGET_ID, generation: fixtureState.journal().generation });
    expect(fixtureState.deps.ledger.doneParts(KEY, "plain")).toEqual(new Set([0]));
    const raw = fixtureState.deps.ledger.get(KEY)!.uploadJournal;
    fixtureState.reopen();
    await expect(fixtureState.append(deferred)).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("blocks a successor while the actual invocation is awaiting its response", async () => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    let resolveRun!: (value: string) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    fixtureState.setDispatch(() => new Promise<string>((resolve) => { resolveRun = resolve; entered(); }));
    const pending = fixtureState.append();
    const rejected = expect(pending).rejects.toThrow("[append-ambiguous]");
    await started;
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "intent" });
    expect(fixtureState.journal().entries.at(-1)?.proof).toBeUndefined();
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    resolveRun("submitted"); await rejected;
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ proof: "accepted", ref: REF });
    held(fixtureState);
  });

  it("retains factual receipt and original fingerprint after case source drift (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["in-place", "replacement"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const originalBytes = readFileSync(fixtureState.files[1]!);
    let retained = fixtureState.original;
    fixtureState.setDispatch(async () => {
      if (mode === "replacement") renameSync(fixtureState.files[1]!, fixtureState.files[1]! + ".original");
      writeFileSync(fixtureState.files[1]!, "changed source");
      retained = fixtureState.snapshot();
      return "submitted";
    });
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    const receipt = fixtureState.journal().entries.at(-1)!;
    expect(receipt).toMatchObject({ state: "intent", proof: "accepted", bv: ARCHIVE, ref: REF });
    expect(JSON.parse(receipt.fingerprint)).toEqual([{ size: originalBytes.length, sha256: createHash("sha256").update(originalBytes).digest("hex") }]);
    if (mode === "replacement") expect(readFileSync(fixtureState.aliases[1]!)).toEqual(originalBytes);
    fixtureState.reopen();
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState, retained);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("recognizes an accepted CAS committed before the write response throws, without promoting it", async () => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const save = fixtureState.deps.ledger.saveUploadJournal.bind(fixtureState.deps.ledger);
    const acceptedWrites: Array<Parameters<SyncLedger["saveUploadJournal"]>[3]> = [];
    const checkpoint = vi.spyOn(fixtureState.deps.ledger, "saveUploadJournal").mockImplementation((key, previous, next, success) => {
      save(key, previous, next, success);
      if ((JSON.parse(next) as Journal).entries.at(-1)?.proof === "accepted") {
        acceptedWrites.push(success);
        throw new Error("write acknowledgement lost after commit");
      }
    });
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    expect(checkpoint).toHaveBeenCalled();
    expect(acceptedWrites).toEqual([{ bv: ARCHIVE, group: "append_danmu", indices: [] }]);
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ proof: "accepted", ref: REF, state: "intent" });
    fixtureState.reopen();
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState);
  });

  it("holds actual failed target invocations regardless of offered count=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([null, 1, 2, 3]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (count) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    fixtureState.countParts.mockResolvedValue(count);
    fixtureState.setDispatch(async () => { throw new Error("connection reset start=0 end=1 uploader.rs:12"); });
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    const entry = fixtureState.journal().entries.at(-1)!;
    expect(entry.state).toBe("intent");
    expect(entry.proof).toBe("unknown");
    expect(entry.ref).toBeUndefined();
    const raw = fixtureState.deps.ledger.get(KEY)!.uploadJournal!;
    held(fixtureState);
    fixtureState.reopen();
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(fixtureState.journal().entries.at(-1)).toEqual(entry);
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "intent", proof: "unknown" });
    expect(fixtureState.journal().entries.at(-1)?.ref).toBeUndefined();
    expect(fixtureState.journal().entries.slice(1).map((receipt) => receipt.proof)).toEqual(["unknown"]);
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps the original intent if SQLite refuses the receipt transaction", async () => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const database = new DatabaseSync(fixtureState.dbPath);
    database.exec("CREATE TRIGGER reject_receipt BEFORE UPDATE OF uploadJournal ON sync_jobs WHEN NEW.uploadJournal LIKE '%accepted%' BEGIN SELECT RAISE(ABORT, 'receipt write unavailable'); END");
    try {
      await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    } finally { database.exec("DROP TRIGGER reject_receipt"); database.close(); }
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "intent" });
    expect(fixtureState.journal().entries.at(-1)?.proof).toBeUndefined();
    const raw = fixtureState.deps.ledger.get(KEY)!.uploadJournal;
    fixtureState.reopen();
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState);
  });

  it("does not overwrite a competing SQLite CAS after remote acceptance", async () => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const competing = new SyncLedger(fixtureState.dbPath); ledgers.add(competing);
    let competingRaw = "";
    fixtureState.setDispatch(async () => {
      const previous = competing.get(KEY)!.uploadJournal!;
      const journal = JSON.parse(previous) as Journal;
      journal.failure = { ambiguous: true, message: "concurrent owner evidence" };
      competingRaw = JSON.stringify(journal);
      competing.saveUploadJournal(KEY, previous, competingRaw);
      return "submitted";
    });
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(competingRaw);
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    held(fixtureState);
  });

  it("keeps a genuinely observed fake result observed: deferred=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const append = vi.fn(async () => ({ proof: "observed" as const, ref: REF }));
    fixtureState.deps.upload = { ...fixtureState.target, append };
    await expect(fixtureState.append(deferred)).resolves.toBeUndefined();
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "submitted", proof: "observed", ref: REF });
    expect(fixtureState.deps.ledger.doneParts(KEY, "append_danmu")).toEqual(new Set([0]));
    expect(fixtureState.snapshot()).toEqual(fixtureState.original);
    expect(append).toHaveBeenCalledTimes(1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("reads back a complete case commit after its acknowledgement is lost (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["create", "append"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const fixtureState = fixture();
    if (kind === "append") await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const append = vi.fn(async () => ({ proof: "observed" as const, ref: REF }));
    fixtureState.deps.upload = { ...fixtureState.target, append };
    const save = fixtureState.deps.ledger.saveUploadJournal.bind(fixtureState.deps.ledger);
    vi.spyOn(fixtureState.deps.ledger, "saveUploadJournal").mockImplementation((key, previous, next, success) => {
      save(key, previous, next, success);
      if (success?.indices.length) throw new Error("acknowledgement lost after complete commit");
    });
    if (kind === "create") await expect(createMasterArchive(fixtureState.deps, KEY, fixtureState.opts)).resolves.toBe(ARCHIVE);
    else await expect(fixtureState.append()).resolves.toBeUndefined();
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "submitted", proof: kind === "create" ? "created" : "observed" });
    expect(fixtureState.deps.ledger.doneParts(KEY, kind === "create" ? "plain" : "append_danmu")).toEqual(new Set([0]));
    expect(fixtureState.snapshot()).toEqual(fixtureState.original);
    expect(fixtureState.run).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(kind === "create" ? 0 : 1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("treats a legacy submitted/accepted checkpoint as unresolved without erasing its history", async () => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    const previous = fixtureState.deps.ledger.get(KEY)!.uploadJournal!;
    const legacy = fixtureState.journal(); legacy.entries.at(-1)!.state = "submitted";
    fixtureState.deps.ledger.saveUploadJournal(KEY, previous, JSON.stringify(legacy), { bv: ARCHIVE, group: "append_danmu", indices: [0] });
    fixtureState.reopen();
    expect(masterUploadHasUnresolvedSubmission(fixtureState.deps.ledger, KEY)).toBe(true);
    expect(hasVerifiedMasterHistory(fixtureState.deps.ledger, KEY)).toBe(false);
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.doneParts(KEY, "append_danmu")).toEqual(new Set([0]));
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "submitted", proof: "accepted", ref: REF });
    expect(fixtureState.run).toHaveBeenCalledTimes(2);
    expect(fixtureState.snapshot()).toEqual(fixtureState.original);
  });

  it("holds a $label receipt without promoting or resending it (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    { label: "unknown", receipt: { proof: "unknown" } },
    { label: "not submitted", receipt: { proof: "confirmed-not-submitted" } },
    { label: "unsupported proof", receipt: { proof: "created", ref: REF } },
    { label: "accepted wrong target", receipt: { proof: "accepted", ref: { ...REF, targetId: "other" } } },
    { label: "accepted wrong archive", receipt: { proof: "accepted", ref: { ...REF, id: "other-archive" } } },
    { label: "observed wrong target", receipt: { proof: "observed", ref: { ...REF, targetId: "other" } } },
    { label: "observed wrong archive", receipt: { proof: "observed", ref: { ...REF, id: "other-archive" } } },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ receipt }) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    const append = vi.fn(async () => receipt as AppendPartsResult);
    fixtureState.deps.upload = { ...fixtureState.target, append };
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "intent", bv: ARCHIVE });
    expect(fixtureState.journal().entries.at(-1)?.proof).toBe(receipt.proof);
    if ("ref" in receipt) expect(fixtureState.journal().entries.at(-1)?.ref).toEqual(receipt.ref);
    const raw = fixtureState.deps.ledger.get(KEY)!.uploadJournal;
    fixtureState.reopen();
    expect(fixtureState.journal().entries.at(-1)?.proof).toBe(receipt.proof);
    if ("ref" in receipt) expect(fixtureState.journal().entries.at(-1)?.ref).toEqual(receipt.ref);
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(append).toHaveBeenCalledTimes(1);
    expect(fixtureState.run).toHaveBeenCalledTimes(1);
    held(fixtureState);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("never promotes a referenced case create receipt into archive ownership (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["found-existing", "unknown", "confirmed-not-submitted"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
    const fixtureState = fixture();
    const create = vi.fn(async () => ({ proof, ref: REF } as CreateArchiveResult));
    fixtureState.deps.upload = { ...fixtureState.target, create };
    await expect(createMasterArchive(fixtureState.deps, KEY, fixtureState.opts)).rejects.toThrow("[append-ambiguous]");
    const entry = fixtureState.journal().entries[0]!;
    expect(entry).toMatchObject({ kind: "create", state: "intent", proof, bv: ARCHIVE, ref: REF });
    expect(JSON.parse(entry.fingerprint)).toEqual([{ size: statSync(fixtureState.files[0]!).size,
      sha256: createHash("sha256").update(readFileSync(fixtureState.files[0]!)).digest("hex") }]);
    expect(fixtureState.deps.ledger.get(KEY)?.bv).toBeNull();
    expect(fixtureState.deps.ledger.doneParts(KEY, "plain")).toEqual(new Set());
    const raw = fixtureState.deps.ledger.get(KEY)!.uploadJournal;
    fixtureState.reopen();
    expect(fixtureState.journal().entries[0]).toEqual(entry);
    expect(masterUploadHasUnresolvedSubmission(fixtureState.deps.ledger, KEY)).toBe(true);
    expect(hasVerifiedMasterHistory(fixtureState.deps.ledger, KEY)).toBe(false);
    await expect(validateMasterParts(fixtureState.deps.ledger, KEY, "plain", [fixtureState.files[0]!], true))
      .rejects.toThrow("[append-ambiguous]");
    await expect(createMasterArchive(fixtureState.deps, KEY, fixtureState.opts)).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.successor()).rejects.toThrow("[append-ambiguous]");
    expect(masterUploadFailurePlan(fixtureState.deps.ledger, KEY)).toMatchObject({ class: "verify-manual", retryable: false });
    markMasterFailure(fixtureState.deps, KEY, "receipt requires manual review");
    expect(fixtureState.deps.ledger.get(KEY)).toMatchObject({ state: "needs_manual", bv: null, nextAttemptAt: null });
    expect(fixtureState.deps.ledger.doneParts(KEY, "plain")).toEqual(new Set());
    expect(fixtureState.deps.ledger.doneParts(KEY, "append_danmu")).toEqual(new Set());
    expect(fixtureState.deps.ledger.doneParts(KEY, "append_livechat")).toEqual(new Set());
    expect(fixtureState.deps.ledger.get(KEY)!.uploadJournal).toBe(raw);
    expect(fixtureState.snapshot()).toEqual(fixtureState.original);
    expect(create).toHaveBeenCalledTimes(1);
    expect(fixtureState.run).not.toHaveBeenCalled();
    expect(fixtureState.countParts).not.toHaveBeenCalled();
    expect(fixtureState.sh).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("preserves the proven single-file rejection retry boundary: code=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([601, 21566]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (code) => {
    const fixtureState = fixture();
    await createMasterArchive(fixtureState.deps, KEY, fixtureState.opts);
    fixtureState.setDispatch(async () => { throw new Error(JSON.stringify({ code, message: "upload rate limit" })); });
    await expect(fixtureState.append()).rejects.toThrow(String(code));
    expect(fixtureState.journal().entries.at(-1)).toMatchObject({ state: "not-submitted" });
    expect(masterUploadFailurePlan(fixtureState.deps.ledger, KEY)).toMatchObject({ retryable: true });
    fixtureState.setDispatch(async () => "submitted");
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    await expect(fixtureState.append()).rejects.toThrow("[append-ambiguous]");
    expect(fixtureState.run).toHaveBeenCalledTimes(3);
    held(fixtureState);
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
