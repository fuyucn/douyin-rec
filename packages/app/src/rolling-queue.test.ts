import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModuleKind, transpileModule } from "typescript";
import { PART_KINDS, formatPartTitle, jobIdOf, partLogicalKey, rollingSidecarPathOf, type ProcessContext, type ProcessJob, type TitleContext } from "@drec/core";
import { ProcQueueStore } from "@drec/proc-queue";
import { createUposTarget, makeUploadPartProcessor, type UploadPartDeps } from "@drec/bilibili-upload";
import { uploadAliasPath } from "@drec/processors";
import { resolveDbPath } from "./db.js";
import { makeRollingUploadHookFactory, RollingUploader } from "./rolling-upload.js";
import { uploadOwnerForTask } from "./hub-rule-match.js";
import {
  enqueueRollingUploadPart, enqueueRollingSkipPart, importRollingConfirmedPart, queueOrderHasRows,
  rollingQueueMaxSeq, rollingQueueStatus, sealRollingQueue, ROLLING_OBSERVATION_POLICY, type QueuePartInput,
} from "./rolling-queue.js";

const BASE_MS = Date.UTC(2026, 5, 27, 0, 0, 0);
const SESSION_BASE = "Recorder_2026-06-27_00-00-00";
const FAKE_BV = ["B", "V", "legacy", "0001"].join("");
const PRIMARY_ACCOUNT = "10001";
const SECONDARY_ACCOUNT = "10002";

let root: string;
let recordings: string;
let cookies: string;
let dbPath: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "rolling-queue-")));
  recordings = path.join(root, "recordings");
  cookies = path.join(root, "config", "biliup", "cookies.json");
  mkdirSync(recordings, { recursive: true });
  vi.stubEnv("DOUYIN_REC_ROOT", root);
  vi.stubEnv("DOUYIN_REC_DB", undefined);
  vi.stubEnv("BILIUP_COOKIE", undefined);
  vi.stubEnv("DOUYIN_REC_HUB_CONFIG", undefined);
  vi.stubEnv("DOUYIN_REC_HUB_CONFIG_JSON", undefined);
  dbPath = resolveDbPath();
  writeCookies(cookies);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function writeCookies(file: string, account = PRIMARY_ACCOUNT, session = "synthetic-session"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ cookie_info: { cookies: [
    { name: "DedeUserID", value: account }, { name: "SESSDATA", value: session },
    { name: "bili_jct", value: "synthetic-csrf" },
  ] } }));
}

function segments(count: number, base = SESSION_BASE): string[] {
  return Array.from({ length: count }, (_, index) => {
    const file = path.join(recordings, base + "_" + String(index).padStart(3, "0") + ".ts");
    writeFileSync(file, "source-" + index);
    utimesSync(file, new Date(BASE_MS + index * 60_000), new Date(BASE_MS + index * 60_000));
    return file;
  });
}

function orderKey(): string { return "douyin:123:" + SESSION_BASE; }

function input(file: string, index = 0, options: Partial<QueuePartInput> = {}): QueuePartInput {
  return { file, index, orderKey: orderKey(), taskId: 42, meta: {
    cookies, title: "Pinned replay", tid: 21, tag: "recording", desc: "pinned description", public: false,
    seasonSectionId: 123, partTitleTemplate: "Part {part}",
    titleCtx: { sessionBase: SESSION_BASE, startMs: BASE_MS, timeZone: "UTC" },
  }, ...options };
}

function withQueue<Result>(read: (queue: ProcQueueStore) => Result): Result {
  const queue = new ProcQueueStore(dbPath);
  try { return read(queue); } finally { queue.close(); }
}

function withDatabase<Result>(read: (db: DatabaseSync) => Result): Result {
  const db = new DatabaseSync(dbPath);
  try { return read(db); } finally { db.close(); }
}

function rows() {
  return withQueue(queue => queue.list({ kind: PART_KINDS.upload }).sort((left, right) => left.seq! - right.seq!));
}

function accountIdentity(account = PRIMARY_ACCOUNT) {
  return { targetId: "bilibili-upos", accountHash: createHash("sha256").update("bilibili:" + account).digest("hex") };
}

describe("persistent rolling queue admission", () => {
  it("atomically enrolls one deterministic native part and its immutable source inventory", () => {
    const file = segments(1)[0]!;
    const part = input(file, 0, { seq: 999, expectedDurationSec: 60 });
    expect(enqueueRollingUploadPart(part)).toBe("queued");
    expect(enqueueRollingUploadPart(part)).toBe("queued");
    const row = rows()[0]!;
    const logicalKey = partLogicalKey(orderKey(), 1);
    expect(rows()).toHaveLength(1);
    expect(row).toMatchObject({
      jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), logicalKey, kind: PART_KINDS.upload,
      generation: 1, state: "pending", orderKey: orderKey(), seq: 1, inputs: [file], replaceInputs: false,
      owner: { taskId: 42, streamKey: orderKey() }, params: {
        ...part.meta, partWorkflow: "rolling", partReceiptVersion: 1, expectedDurationSec: 60,
        partOrigin: { kind: "local", orderKey: orderKey(), generation: 1 }, observationPolicy: ROLLING_OBSERVATION_POLICY,
        sidecarPath: rollingSidecarPathOf(file), sidecarIndex: 0, queueOrderKey: orderKey(),
      }, partReceipt: { kind: "qualified", receipt: { subject: {
        jobId: row.jobId, index: 1, origin: { kind: "local", orderKey: orderKey(), generation: 1 },
        account: accountIdentity(), source: { path: file, root: recordings, fp: {
          dev: statSync(file).dev, ino: statSync(file).ino, size: statSync(file).size, mtimeMs: statSync(file).mtimeMs,
        } },
      } } },
    });
    expect(rollingQueueStatus(orderKey())?.manifest).toMatchObject({
      v: 1, orderKey: orderKey(), generation: 1, revision: 1, closed: false,
      sources: [{ file, session: rollingSidecarPathOf(file), index: 0, seq: 1, jobId: row.jobId }],
    });
    expect(rollingQueueMaxSeq(orderKey())).toBe(1);
    expect(queueOrderHasRows(orderKey())).toBe(true);
    expect(withQueue(queue => queue.list({ kind: PART_KINDS.cleanup }))).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it("defaults to the real queue and seals all sources without any mode switch", async () => {
    const files = segments(2);
    const hook = makeRollingUploadHookFactory({
      enabled: true, platform: "douyin", roomSlug: "123", minSegmentSec: 0, timeZone: "UTC",
      taskId: 42, now: () => BASE_MS + 3_600_000,
    })!();
    files.forEach(file => hook.onSegment(file));
    await hook.onSessionEnd({ broadcastEnded: true });
    expect(rows().map(row => row.inputs[0])).toEqual(files);
    expect(rows().every(row => row.partReceipt.kind === "qualified")).toBe(true);
    expect(rollingQueueStatus(orderKey())?.manifest).toMatchObject({
      closed: true, sealedSessions: [rollingSidecarPathOf(files[0]!)],
    });
    const saved = JSON.parse(readFileSync(rollingSidecarPathOf(files[0]!), "utf-8"));
    expect(saved).toMatchObject({ confirmed: [], queueProtocolVersion: 1, closedAt: BASE_MS + 3_600_000 });
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("records skips in source inventory, not as upload or cleanup placeholders", () => {
    const files = segments(3);
    writeFileSync(files[0]!, "");
    expect(enqueueRollingSkipPart(input(files[0]!, 0))).toBe("already");
    expect(enqueueRollingSkipPart(input(files[0]!, 0))).toBe("already");
    expect(enqueueRollingSkipPart(input(files[1]!, 1))).toBe("already");
    expect(queueOrderHasRows(orderKey())).toBe(true);
    expect(rollingQueueMaxSeq(orderKey())).toBe(2);
    expect(rows()).toEqual([]);
    expect(enqueueRollingUploadPart(input(files[2]!, 2, { seq: 100 }))).toBe("queued");
    expect(rows().map(row => row.seq)).toEqual([1]);
    expect(rollingQueueStatus(orderKey())?.manifest.sources.map(source => ({ index: source.index, seq: source.seq })))
      .toEqual([{ index: 0, seq: undefined }, { index: 1, seq: undefined }, { index: 2, seq: 1 }]);
    expect(rollingQueueMaxSeq(orderKey())).toBe(3);
    expect(withQueue(queue => queue.list({ kind: PART_KINDS.cleanup }))).toEqual([]);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("never promotes an admitted skip into a later upload", () => {
    const file = segments(1)[0]!;
    expect(enqueueRollingSkipPart(input(file))).toBe("already");
    expect(enqueueRollingUploadPart(input(file))).toBe("already");
    expect(rows()).toEqual([]);
    expect(rollingQueueStatus(orderKey())?.manifest.sources[0]).not.toHaveProperty("jobId");
  });

  it("rejects an out-of-order index without leaving a row or consuming sequence", () => {
    const files = segments(2);
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("failed");
    expect(rows()).toEqual([]);
    expect(rollingQueueStatus(orderKey())).toBeNull();
    expect(enqueueRollingUploadPart(input(files[0]!, 0))).toBe("queued");
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("queued");
    expect(rows().map(row => row.seq)).toEqual([1, 2]);
  });

  it.each(["outside-root", "missing", "directory", "symlink-escape"])("contains an invalid source: %s", reason => {
    let file = path.join(recordings, SESSION_BASE + "_000.ts");
    if (reason === "outside-root") {
      file = path.join(root, SESSION_BASE + "_000.ts");
      writeFileSync(file, "outside-allowed-roots");
    } else if (reason === "directory") mkdirSync(file);
    else if (reason === "symlink-escape") {
      const outside = path.join(root, "outside.ts");
      writeFileSync(outside, "outside-allowed-roots");
      symlinkSync(outside, file);
    }
    const log = vi.fn();
    expect(enqueueRollingUploadPart(input(file, 0, { log }))).toBe("failed");
    expect(rows()).toEqual([]);
    expect(rollingQueueStatus(orderKey())).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("preserve source"));
    if (reason !== "missing") expect(existsSync(file)).toBe(true);
  });

  it.each(["missing", "malformed", "unknown", "ambiguous"])("rolls back when the selected account is %s", reason => {
    const file = segments(1)[0]!;
    if (reason === "missing") rmSync(cookies);
    else if (reason === "malformed") writeFileSync(cookies, "not-json");
    else writeFileSync(cookies, JSON.stringify({ cookies: reason === "unknown"
      ? [{ name: "SESSDATA", value: "synthetic-session" }]
      : [{ name: "DedeUserID", value: PRIMARY_ACCOUNT }, { name: "DedeUserID", value: SECONDARY_ACCOUNT }] }));
    expect(enqueueRollingUploadPart(input(file))).toBe("failed");
    expect(rows()).toEqual([]);
    expect(rollingQueueStatus(orderKey())).toBeNull();
    writeCookies(cookies);
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    expect(rows().map(row => [row.generation, row.seq])).toEqual([[1, 1]]);
    expect(existsSync(file)).toBe(true);
  });

  it("rolls back both the job and inventory if the manifest write fails", () => {
    const file = segments(1)[0]!;
    withQueue(() => undefined);
    withDatabase(db => db.exec("CREATE TRIGGER reject_rolling_manifest BEFORE INSERT ON proc_rolling_orders BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END"));
    expect(enqueueRollingUploadPart(input(file))).toBe("failed");
    expect(rows()).toEqual([]);
    expect(rollingQueueStatus(orderKey())).toBeNull();
    withDatabase(db => db.exec("DROP TRIGGER reject_rolling_manifest"));
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    expect(rows().map(row => row.seq)).toEqual([1]);
    expect(existsSync(file)).toBe(true);
  });

  it("pins first-part metadata and generation across restart and configuration changes", () => {
    const files = segments(2);
    const first = input(files[0]!);
    expect(enqueueRollingUploadPart(first)).toBe("queued");
    const replacementCookies = path.join(root, "replacement-cookies.json");
    writeCookies(replacementCookies, SECONDARY_ACCOUNT);
    expect(enqueueRollingUploadPart(input(files[1]!, 1, { meta: {
      cookies: replacementCookies, title: "Changed title", tid: 17, tag: "changed", desc: "changed",
      public: true, seasonSectionId: 999, partTitleTemplate: "Changed {part}",
    } }))).toBe("queued");
    expect(rows().map(row => row.generation)).toEqual([1, 1]);
    expect(rows()[1]!.params).toMatchObject(first.meta);
    expect(formatPartTitle("Part {part}", { ...(rows()[0]!.params.titleCtx as TitleContext), partIndex: 1 }, "plain")).toBe("Part 1");
    expect(rows()[1]!.partReceipt).toMatchObject({ kind: "qualified", receipt: { subject: { account: accountIdentity() } } });
  });

  it("enrolls the node-selected account rather than the caller's alternate cookies", () => {
    const file = segments(1)[0]!;
    const alternate = path.join(root, "caller-cookies.json");
    writeCookies(alternate, SECONDARY_ACCOUNT);
    const selected = path.join(root, "node-cookies.json");
    writeCookies(selected);
    vi.stubEnv("BILIUP_COOKIE", selected);
    expect(enqueueRollingUploadPart(input(file, 0, { meta: { ...input(file).meta, cookies: alternate } }))).toBe("queued");
    expect(rows()[0]!.partReceipt).toMatchObject({ kind: "qualified", receipt: { subject: { account: accountIdentity() } } });
  });

  it("rejects account replacement at the same cookie path without changing pinned proof", () => {
    const files = segments(2);
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    const pinned = rows()[0]!.partReceipt;
    const manifest = rollingQueueStatus(orderKey())!.manifest;
    writeCookies(cookies, SECONDARY_ACCOUNT);
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("failed");
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("failed");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.partReceipt).toEqual(pinned);
    expect(rollingQueueStatus(orderKey())!.manifest).toEqual(manifest);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("allows refreshed credentials for the same pinned account", () => {
    const files = segments(2);
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    writeCookies(cookies, PRIMARY_ACCOUNT, "refreshed-synthetic-session");
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("queued");
    expect(rows().map(row => row.seq)).toEqual([1, 2]);
  });

  it("does not refresh a persisted source fingerprint during duplicate admission", () => {
    const file = segments(1)[0]!;
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    const pinned = rows()[0]!.partReceipt;
    writeFileSync(file, "replacement-source-with-another-size");
    enqueueRollingUploadPart(input(file));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.partReceipt).toEqual(pinned);
    expect(rollingQueueStatus(orderKey())?.manifest.sources).toHaveLength(1);
  });

  it("holds generation drift instead of silently creating a new upload generation", () => {
    const files = segments(2);
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    const before = rollingQueueStatus(orderKey())!.manifest;
    withDatabase(db => db.prepare("INSERT INTO proc_upload_tombstones(jobId,logicalKey,generation,orderKey,seq,retiredState,retiredAt) VALUES(?,?,?,?,?,'failed',?)")
      .run("fixture-retired-generation", "fixture-retired-logical-key", 2, orderKey(), 99, BASE_MS));
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("failed");
    expect(rows()).toHaveLength(1);
    expect(rollingQueueStatus(orderKey())!.manifest).toEqual(before);
  });

  it.each(["pending", "running", "reconciling", "failed", "cancelled"])("does not resubmit or rewrite a persisted %s part", state => {
    const file = segments(1)[0]!;
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    const pinned = rows()[0]!;
    withDatabase(db => db.prepare("UPDATE proc_jobs SET state=? WHERE jobId=?").run(state, pinned.jobId));
    expect(enqueueRollingUploadPart(input(file))).toBe(state === "failed" || state === "cancelled" ? "terminal" : "queued");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.partReceipt).toEqual(pinned.partReceipt);
    expect(existsSync(file)).toBe(true);
  });

  it("requires an admitted complete session inventory before sealing or continuing another session", () => {
    const files = segments(2);
    const nextFile = segments(1, "Recorder_2026-06-27_00-05-00")[0]!;
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    const before = rollingQueueStatus(orderKey())!.manifest;
    expect(() => sealRollingQueue(orderKey(), files, false)).toThrow(/unadmitted/);
    expect(enqueueRollingUploadPart(input(nextFile))).toBe("failed");
    expect(rollingQueueStatus(orderKey())!.manifest).toEqual(before);
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("queued");
    sealRollingQueue(orderKey(), files, false);
    expect(enqueueRollingUploadPart(input(nextFile))).toBe("queued");
    expect(rows().map(row => row.seq)).toEqual([1, 2, 3]);
    sealRollingQueue(orderKey(), [nextFile], true);
    expect(rollingQueueStatus(orderKey())?.manifest.closed).toBe(true);
    expect(enqueueRollingUploadPart(input(path.join(recordings, "Recorder_2026-06-27_00-10-00_000.ts")))).toBe("failed");
    [...files, nextFile].forEach(file => expect(existsSync(file)).toBe(true));
  });

  it("keeps a Hub-managed effective rolling task owned by its recording node", () => {
    expect(uploadOwnerForTask({
      id: 7, room: "https://live.douyin.com/123", managedBy: "hub", rollingEffective: true,
    }, path.join(root, "config", "hub"))).toBe("node");
  });
});

describe("historical rolling admission holds", () => {
  it.each([false, true])("blocks legacy import before reading a missing source or opening the database (cleanup=%s)", withCleanup => {
    const missing = path.join(recordings, SESSION_BASE + "_000.ts");
    const log = vi.fn();
    expect(importRollingConfirmedPart({ ...input(missing), bv: FAKE_BV, withCleanup, log })).toBe("blocked");
    expect(existsSync(dbPath)).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("manual review"));
  });

  it.each(["pending", "running", "reconciling", "done", "failed", "cancelled", "skipped"])("holds a legacy %s row with no manifest rather than enrolling or cleaning it", state => {
    const files = segments(2);
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("queued");
    withDatabase(db => {
      db.exec("DELETE FROM proc_rolling_orders");
      db.prepare("UPDATE proc_jobs SET state=?, partReceipt=NULL, bv=? WHERE orderKey=?").run(state, FAKE_BV, orderKey());
    });
    const original = rows()[0]!;
    expect(enqueueRollingUploadPart(input(files[0]!))).toBe("failed");
    expect(enqueueRollingUploadPart(input(files[1]!, 1))).toBe("failed");
    expect(importRollingConfirmedPart({ ...input(files[0]!), bv: FAKE_BV, withCleanup: true })).toBe("blocked");
    expect(rows()).toEqual([original]);
    expect(rollingQueueStatus(orderKey())).toBeNull();
    expect(withQueue(queue => queue.list({ kind: PART_KINDS.cleanup }))).toEqual([]);
    files.forEach(file => expect(existsSync(file)).toBe(true));
  });

  it.each(["present", "absent"])("does not repair legacy done-row cleanup with a %s source or delete its hardlink", presence => {
    const file = segments(1)[0]!;
    const alias = uploadAliasPath(file);
    mkdirSync(path.dirname(alias), { recursive: true });
    linkSync(file, alias);
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    withDatabase(db => {
      db.exec("DELETE FROM proc_rolling_orders");
      db.prepare("UPDATE proc_jobs SET state='done', partReceipt=NULL, bv=? WHERE orderKey=?").run(FAKE_BV, orderKey());
    });
    const original = rows()[0]!;
    if (presence === "absent") rmSync(file);
    expect(importRollingConfirmedPart({ ...input(file), bv: FAKE_BV, withCleanup: true })).toBe("blocked");
    expect(rows()).toEqual([original]);
    expect(readFileSync(alias, "utf-8")).toBe("source-0");
    expect(existsSync(file)).toBe(presence === "present");
    expect(withQueue(queue => queue.list({ kind: PART_KINDS.cleanup }))).toEqual([]);
  });

  it("does not let sidecar metadata or a BV substitute for processor receipt authority", async () => {
    const file = segments(1)[0]!;
    expect(enqueueRollingUploadPart(input(file))).toBe("queued");
    const { partReceipt: _receipt, ...unqualified } = rows()[0]!;
    const processor = makeUploadPartProcessor();
    // Params alone carry the workflow flags; the store's qualified receipt is the actual authority.
    expect(processor.validate(unqualified)).toBeNull();
    const context: ProcessContext = {
      signal: new AbortController().signal, assertLease: vi.fn(), markProgress: vi.fn(), log: vi.fn(), alert: vi.fn(),
    };
    await expect(processor.run(unqualified, context)).rejects.toThrow(/qualified per-part observation/);
    await expect(processor.run({ ...unqualified, params: { ...unqualified.params, bv: FAKE_BV } }, context))
      .rejects.toThrow(/qualified per-part observation/);
  });

  it("admits and seals a standalone recorder under a relative, symlinked output root", () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "rolling-outside-")));
    const link = path.join(root, "linked-outside");
    symlinkSync(outside, link);
    try {
      const file = path.join(link, SESSION_BASE + "_000.ts");
      writeFileSync(file, "outside-source");
      expect(enqueueRollingUploadPart(input(file, 0, { recordRoot: path.relative(process.cwd(), link) }))).toBe("queued");
      expect(rows()[0]!.partReceipt).toMatchObject({ kind: "qualified", receipt: {
        subject: { source: { path: realpathSync(file), root: outside } },
      } });
      sealRollingQueue(orderKey(), [file], true);
      expect(rollingQueueStatus(orderKey())?.manifest.closed).toBe(true);
      expect(existsSync(file)).toBe(true);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("seals a crashed predecessor session with admitted skips before admitting its successor", async () => {
    const files = segments(2);
    const first = files[0]!, skipped = files[1]!;
    expect(enqueueRollingUploadPart(input(first))).toBe("queued");
    writeFileSync(skipped, "");
    expect(enqueueRollingSkipPart(input(skipped, 1))).toBe("already");
    const key = orderKey();
    writeFileSync(rollingSidecarPathOf(first), JSON.stringify({
      schemaVersion: 1, streamKey: key, sessionBase: SESSION_BASE,
      segments: files.map((file, index) => ({ index, path: file })), confirmed: [], startMs: BASE_MS, updatedAt: BASE_MS,
      ownerPid: 987_654, heartbeatAt: BASE_MS, queueOrderKey: key, queueProtocolVersion: 1, queueSeqBase: 2,
    }));
    const nextBase = "Recorder_2026-06-27_00-05-00";
    const next = path.join(recordings, nextBase + "_000.ts");
    writeFileSync(next, "source-1");
    utimesSync(next, new Date(BASE_MS + 300_000), new Date(BASE_MS + 300_000));
    const uploader = new RollingUploader({
      room: { platform: "douyin", roomSlug: "123" }, uploadMeta: { tag: "recording", tid: 21 },
      minSegmentSec: 0, now: () => BASE_MS + 600_000, isPidAlive: () => false, cookies,
      enqueueQueuePart: enqueueRollingUploadPart, enqueueQueueSkip: enqueueRollingSkipPart,
      sealQueue: sealRollingQueue, queueMaxSeq: rollingQueueMaxSeq, queueStatus: rollingQueueStatus,
      queueOrderHasRows: queueOrderHasRows,
    });
    uploader.noteSegment(next);
    expect(await uploader.flush({ recordingActive: false })).toMatchObject({ uploaded: [0] });
    expect(rows()).toHaveLength(2);
    expect(rollingQueueStatus(key)?.manifest.sealedSessions).toContain(rollingSidecarPathOf(first));
    expect(rollingQueueStatus(key)?.manifest.sources.map(source => source.file)).toEqual([first, skipped, next]);
  });

  it("refuses a sealed and closed predecessor order instead of retrying admission", async () => {
    const first = segments(1)[0]!;
    expect(enqueueRollingUploadPart(input(first))).toBe("queued");
    const key = orderKey();
    sealRollingQueue(key, [first], true);
    writeFileSync(rollingSidecarPathOf(first), JSON.stringify({
      schemaVersion: 1, streamKey: key, sessionBase: SESSION_BASE,
      segments: [{ index: 0, path: first }], confirmed: [], startMs: BASE_MS, updatedAt: BASE_MS,
      ownerPid: 987_654, heartbeatAt: BASE_MS, queueOrderKey: key, queueProtocolVersion: 1,
      closedAt: BASE_MS, queueSeqBase: 1,
    }));
    const nextBase = "Recorder_2026-06-27_00-05-00";
    const next = path.join(recordings, nextBase + "_000.ts");
    writeFileSync(next, "source-1");
    utimesSync(next, new Date(BASE_MS + 300_000), new Date(BASE_MS + 300_000));
    const notify = vi.fn();
    const uploader = new RollingUploader({
      room: { platform: "douyin", roomSlug: "123" }, uploadMeta: { tag: "recording", tid: 21 },
      minSegmentSec: 0, now: () => BASE_MS + 600_000, isPidAlive: () => false, cookies, notify,
      enqueueQueuePart: enqueueRollingUploadPart, enqueueQueueSkip: enqueueRollingSkipPart,
      sealQueue: sealRollingQueue, queueMaxSeq: rollingQueueMaxSeq, queueStatus: rollingQueueStatus,
      queueOrderHasRows: queueOrderHasRows,
    });
    uploader.noteSegment(next);
    expect(await uploader.flush({ recordingActive: false })).toMatchObject({ uploaded: [] });
    expect(rows()).toHaveLength(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("前序队列已收口"));
  });

  it("keeps the SQL maximum beyond the list limit without admitting a legacy order", () => {
    const file = segments(1)[0]!;
    withQueue(() => undefined);
    withDatabase(db => {
      db.exec("BEGIN");
      const insert = db.prepare("INSERT INTO proc_jobs(jobId,kind,logicalKey,generation,state,inputs,params,replaceInputs,createdAt,updatedAt,orderKey,seq) VALUES(?,?,?,1,'done','[]','{}',0,1,1,?,?)");
      try {
        for (let index = 1; index <= 10_050; index += 1)
          insert.run("legacy-" + index, PART_KINDS.upload, "legacy-logical-" + index, orderKey(), index);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    });
    expect(rollingQueueMaxSeq(orderKey())).toBe(10_050);
    expect(enqueueRollingUploadPart(input(file))).toBe("failed");
    expect(rollingQueueStatus(orderKey())).toBeNull();
  });
});

describe("native node upload provider", () => {
  it("registers the native target with the shared gate, slot, account and local-cookie selection", async () => {
    const source = readFileSync(path.join(import.meta.dirname, "..", "..", "cli", "src", "providers-register.ts"), "utf-8");
    const captures: { part?: UploadPartDeps } = {};
    const registered = vi.fn();
    const openGate = vi.fn(() => ({ run: vi.fn() }));
    const slot = { index: 0, acquire: vi.fn(async () => true), release: vi.fn(), touch: vi.fn(), close: vi.fn() };
    const openSlot = vi.fn(() => slot);
    const accountKey = vi.fn(() => "selected-account");
    const modules: Record<string, unknown> = {
      "@drec/core": { registerEngine: vi.fn(), registerPlatform: vi.fn(), registerProcessor: registered },
      "@drec/douyin-live": { douyinPlatform: {} }, "@drec/bilibili-live": { bilibiliPlatform: {} },
      "@drec/kuaishou-live": { kuaishouPlatform: {} },
      "@drec/record-engine": { ffmpegEngine: {}, mesioEngine: {} }, "node:fs": { existsSync },
      "@drec/processors": { cleanupPartProcessor: {}, reconcilePartProcessor: {}, remuxProcessor: {} },
      "@drec/bilibili-upload": { createUposTarget,
        makeUploadPartProcessor: (deps: UploadPartDeps) => { captures.part = deps; return makeUploadPartProcessor(deps); } },
      "@drec/app": { openNodeUploadGate: openGate, openNodeUploadSlot: openSlot,
        resolveUploadAccountKey: accountKey, rootBiliupCookies: () => cookies },
      "@drec/bilibili-api": { addArchiveToSeasonIfConfigured: vi.fn() },
    };
    const compiled = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText;
    new Function("require", "exports", compiled)((id: string) => {
      if (!(id in modules)) throw new Error("Unexpected provider dependency " + id);
      return modules[id];
    }, {});
    const native = captures.part!;
    expect(native.targetFor!({} as ProcessJob)).toMatchObject({ id: "bilibili-upos", deliverPart: expect.any(Function) });
    expect(registered).toHaveBeenCalledWith(expect.objectContaining({ kind: PART_KINDS.upload, capabilities: ["upload-part-receipt-v1"] }));
    expect(native.gate!()).toBe(native.gate!());
    expect(openGate).toHaveBeenCalledOnce();
    expect(await native.slot!.acquire("queue", 123)).toBe(true);
    expect(await native.slot!.acquire("queue", 123)).toBe(true);
    expect(openSlot).toHaveBeenCalledOnce();
    expect(slot.acquire).toHaveBeenCalledWith("queue", 123);
    native.slot!.touch();
    native.slot!.release();
    expect(slot.touch).toHaveBeenCalledOnce();
    expect(slot.release).toHaveBeenCalledOnce();
    expect(native.accountKey).toBe(accountKey);
    const selected = path.join(root, "selected-cookies.json");
    writeCookies(selected);
    vi.stubEnv("BILIUP_COOKIE", selected);
    expect(native.localCookies!()).toBe(selected);
    vi.stubEnv("BILIUP_COOKIE", path.join(root, "missing-cookies.json"));
    expect(native.localCookies!()).toBeNull();
    vi.stubEnv("BILIUP_COOKIE", undefined);
    expect(native.localCookies!()).toBe(cookies);
  });
});
