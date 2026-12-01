import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeUploadTarget, PART_KINDS } from "@drec/core";
import { ProcQueueStore, procQueueDbPath } from "@drec/proc-queue";
import { RollingUploader } from "../../packages/app/src/rolling-upload.js";
import { enqueueRollingSkipPart, enqueueRollingUploadPart, importRollingConfirmedPart, rollingQueueMaxSeq } from "../../packages/app/src/rolling-queue.js";

const BASE = "queue_2026-06-27_08-00-00";
const START = Date.UTC(2026, 5, 27);
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolling-admission-"));
  mkdirSync(join(root, "recordings"));
  vi.stubEnv("DOUYIN_REC_ROOT", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function inventory(paths: string[]) {
  return paths.map((path) => {
    const stat = lstatSync(path);
    return { path, bytes: readFileSync(path), dev: stat.dev, ino: stat.ino, size: stat.size,
      links: stat.nlink, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  });
}

function fixture() {
  const files = [0, 1, 2].map((index) => {
    const file = join(root, "recordings", BASE + "_" + String(index).padStart(3, "0") + ".ts");
    writeFileSync(file, "source-media-" + index);
    utimesSync(file, new Date(START + index * 60_000), new Date(START + index * 60_000));
    return file;
  });
  const aliases = files.map((file) => { const alias = file + ".upload"; linkSync(file, alias); return alias; });
  const sidecar = join(root, "recordings", BASE + ".rolling.json");
  const enqueue = vi.fn(enqueueRollingUploadPart);
  const skip = vi.fn(enqueueRollingSkipPart);
  const importer = vi.fn(importRollingConfirmedPart);
  const count = vi.fn(async (): Promise<number | null> => { throw new Error("count is not delivery authority"); });
  const create = vi.fn(async () => { throw new Error("no recorder submission"); });
  const append = vi.fn(async () => { throw new Error("no recorder append"); });
  const remove = vi.fn(() => true);
  const maxSeq = vi.fn(rollingQueueMaxSeq);
  const notify = vi.fn();
  const uploader = new RollingUploader({ room: { platform: "douyin", roomSlug: "fixture" },
    uploadMeta: { tag: "fixture", tid: 21 }, minSegmentSec: 0, now: () => START + 3_600_000, queueMode: true,
    enqueueQueuePart: enqueue, enqueueQueueSkip: skip, importQueueConfirmed: importer, queueMaxSeq: maxSeq,
    countPartsRaw: count, upload: fakeUploadTarget({ uploadPlain: create, appendGroup: append }), removeFile: remove, notify });
  const recovery = vi.spyOn(uploader as unknown as { recoverDanglingUpload(): Promise<void> }, "recoverDanglingUpload");
  const note = () => files.forEach((file) => uploader.noteSegment(file));
  const effects = [count, importer, create, append, remove, recovery];
  return { files, aliases, sidecar, enqueue, skip, importer, count, maxSeq, notify, uploader, note, effects };
}

describe("real rolling queue consumer admission without legacy proof promotion", () => {
  const facts = [
    { label: "archive", state: { bv: "KNOWN-ARCHIVE" } },
    { label: "confirmed", state: { confirmed: [0] } },
    { label: "pending append", state: { bv: "KNOWN-ARCHIVE", uploading: { index: 1, kind: "append" } } },
    { label: "inherited delivery", state: { inheritedParts: 1 } },
  ];
  it.each(facts.flatMap((fact) => ["loaded", "late-disk"].map((timing) => ({ ...fact, timing }))))(
    "$timing $label blocks before recovery, count, import and successor enqueue across restart", async ({ state, timing }) => {
      const current = fixture();
      const seed = { streamKey: "fixture-order", sessionBase: BASE,
        segments: current.files.map((path, index) => ({ index, path })), confirmed: [], updatedAt: START, ...state };
      if (timing === "loaded") writeFileSync(current.sidecar, JSON.stringify(seed));
      current.note();
      if (timing === "late-disk") {
        writeFileSync(current.sidecar, JSON.stringify({ ...JSON.parse(readFileSync(current.sidecar, "utf8")), ...state }));
      }
      const before = inventory([...current.files, ...current.aliases, current.sidecar]);
      for (const recordingActive of [true, false, false]) {
        const result = await current.uploader.flush({ recordingActive });
        expect(result.uploaded).toEqual([]);
        expect(result.deleted).toEqual([]);
      }
      expect(inventory([...current.files, ...current.aliases, current.sidecar])).toEqual(before);
      expect(JSON.parse(readFileSync(current.sidecar, "utf8"))).toMatchObject(state);
      expect(current.notify).toHaveBeenCalledTimes(1);
      expect(current.notify).toHaveBeenCalledWith(expect.stringContaining("manual review"));
      for (const effect of [...current.effects, current.enqueue, current.skip, current.maxSeq]) expect(effect).not.toHaveBeenCalled();
      const restarted = new RollingUploader({ room: { platform: "douyin", roomSlug: "fixture" },
        uploadMeta: { tag: "fixture", tid: 21 }, minSegmentSec: 0, now: () => START + 3_600_000, queueMode: true,
        countPartsRaw: current.count, enqueueQueuePart: current.enqueue, enqueueQueueSkip: current.skip, importQueueConfirmed: current.importer });
      current.files.forEach((file) => restarted.noteSegment(file));
      expect(await restarted.flush({ recordingActive: false })).toMatchObject({ uploaded: [], deleted: [] });
      expect(inventory([...current.files, ...current.aliases, current.sidecar])).toEqual(before);
      for (const effect of [...current.effects, current.enqueue, current.skip, current.maxSeq]) expect(effect).not.toHaveBeenCalled();
      expect(existsSync(procQueueDbPath(root))).toBe(false);
    });

  it.each([
    { label: "append intent", state: { uploading: { index: 1, kind: "append" } } },
    { label: "inherited parts", state: { inheritedParts: 2 } },
  ].flatMap((fact) => ["flush-before-note", "note-before-flush"].map((order) => ({ ...fact, order }))))(
    "disk-only $label survives $order without delivery authority", async ({ state, order }) => {
      const current = fixture();
      expect(current.uploader.noteSegment(current.files[0]!)).toBe(0);
      writeFileSync(current.sidecar, JSON.stringify({
        ...JSON.parse(readFileSync(current.sidecar, "utf8")), ...state, ambiguous: [0],
      }));
      const before = inventory([...current.files, ...current.aliases]);
      if (order === "flush-before-note") {
        expect(await current.uploader.flush({ recordingActive: false })).toMatchObject({ uploaded: [], deleted: [] });
      }
      expect(current.uploader.noteSegment(current.files[1]!)).toBe(1);
      for (const recordingActive of [true, false]) {
        expect(await current.uploader.flush({ recordingActive })).toMatchObject({ uploaded: [], deleted: [] });
      }
      const persisted = JSON.parse(readFileSync(current.sidecar, "utf8"));
      for (const [key, value] of Object.entries(state)) expect(persisted[key]).toEqual(value);
      expect(persisted.ambiguous).toEqual([0]);
      expect(persisted.segments).toEqual(current.files.slice(0, 2).map((path, index) => ({ index, path })));
      for (const effect of [...current.effects, current.enqueue, current.skip, current.maxSeq]) expect(effect).not.toHaveBeenCalled();
      expect(inventory([...current.files, ...current.aliases])).toEqual(before);
      expect(existsSync(procQueueDbPath(root))).toBe(false);
    });

  it.each(["missing", "malformed", "directory"] as const)(
    "a %s sidecar cannot trigger recovery, queries or dispatch", async (damage) => {
      const current = fixture();
      current.note();
      rmSync(current.sidecar);
      if (damage === "malformed") writeFileSync(current.sidecar, "{unreadable-json");
      if (damage === "directory") {
        mkdirSync(current.sidecar);
        writeFileSync(join(current.sidecar, "retained"), "unrelated-directory-entry");
      }
      const before = inventory([...current.files, ...current.aliases]);
      for (const recordingActive of [true, false]) {
        expect(await current.uploader.flush({ recordingActive })).toMatchObject({ uploaded: [], deleted: [] });
      }
      for (const effect of [...current.effects, current.enqueue, current.skip, current.maxSeq]) expect(effect).not.toHaveBeenCalled();
      expect(inventory([...current.files, ...current.aliases])).toEqual(before);
      if (damage === "missing") expect(existsSync(current.sidecar)).toBe(false);
      if (damage === "malformed") expect(readFileSync(current.sidecar, "utf8")).toBe("{unreadable-json");
      if (damage === "directory") expect(readFileSync(join(current.sidecar, "retained"), "utf8")).toBe("unrelated-directory-entry");
      expect(current.notify).toHaveBeenCalledWith(expect.stringContaining("manual review"));
      expect(existsSync(procQueueDbPath(root))).toBe(false);
    });

  it.each(["missing", "malformed", "directory"] as const)(
    "noteSegment cannot recreate an established %s sidecar before flush", async (damage) => {
      const current = fixture();
      current.uploader.noteSegment(current.files[0]!);
      rmSync(current.sidecar);
      if (damage === "malformed") writeFileSync(current.sidecar, "{retained-corruption");
      if (damage === "directory") {
        mkdirSync(current.sidecar);
        writeFileSync(join(current.sidecar, "retained"), "foreign-directory-data");
      }
      const retained = [...current.files, ...current.aliases,
        ...(damage === "malformed" ? [current.sidecar] : []),
        ...(damage === "directory" ? [join(current.sidecar, "retained")] : [])];
      const before = inventory(retained);
      expect(current.uploader.noteSegment(current.files[1]!)).toBe(1);
      expect(await current.uploader.flush({ recordingActive: false })).toMatchObject({ uploaded: [], deleted: [] });
      expect(inventory(retained)).toEqual(before);
      if (damage === "missing") expect(existsSync(current.sidecar)).toBe(false);
      if (damage === "directory") expect(lstatSync(current.sidecar).isDirectory()).toBe(true);
      for (const effect of [...current.effects, current.enqueue, current.skip, current.maxSeq]) expect(effect).not.toHaveBeenCalled();
      expect(current.notify).toHaveBeenCalled();
      expect(existsSync(procQueueDbPath(root))).toBe(false);
    });

  it.each(["part", "skip"] as const)("a blocked %s callback holds the head across flushes without dispatching successors", async (kind) => {
    const current = fixture();
    if (kind === "skip") writeFileSync(current.files[0]!, "");
    current.maxSeq.mockReturnValue(0);
    current.enqueue.mockReturnValue("blocked");
    current.skip.mockReturnValue("blocked");
    current.note();
    const before = inventory([...current.files, ...current.aliases]);
    for (const recordingActive of [false, true, false]) {
      expect(await current.uploader.flush({ recordingActive })).toMatchObject({ uploaded: [], deleted: [] });
    }
    const blocked = kind === "part" ? current.enqueue : current.skip;
    const unused = kind === "part" ? current.skip : current.enqueue;
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith(expect.objectContaining({ index: 0, file: current.files[0] }));
    expect(current.maxSeq).toHaveBeenCalledTimes(1);
    expect(unused).not.toHaveBeenCalled();
    for (const effect of current.effects) expect(effect).not.toHaveBeenCalled();
    expect(current.notify).toHaveBeenCalledTimes(1);
    expect(current.notify).toHaveBeenCalledWith(expect.stringContaining("manual review"));
    expect(inventory([...current.files, ...current.aliases])).toEqual(before);
    expect(existsSync(procQueueDbPath(root))).toBe(false);
  });

  it("an empty cold-start flush does not poison subsequent real SQLite enqueue", async () => {
    const current = fixture();
    expect(await current.uploader.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    expect(current.notify).not.toHaveBeenCalled();
    expect(current.maxSeq).not.toHaveBeenCalled();
    expect(current.enqueue).not.toHaveBeenCalled();
    expect(existsSync(current.sidecar)).toBe(false);
    expect(existsSync(procQueueDbPath(root))).toBe(false);
    current.note();
    const before = inventory([...current.files, ...current.aliases]);
    expect(await current.uploader.flush({ recordingActive: false })).toMatchObject({ uploaded: [0, 1, 2], deleted: [] });
    expect(current.enqueue.mock.calls.map(([part]) => part.index)).toEqual([0, 1, 2]);
    expect(current.notify).not.toHaveBeenCalled();
    const store = new ProcQueueStore(procQueueDbPath(root), { readOnly: true });
    try {
      expect(store.list({ kind: PART_KINDS.upload }).map((row) => ({ state: row.state, seq: row.seq })))
        .toEqual([1, 2, 3].map((seq) => ({ state: "pending", seq })));
      expect(store.list({ kind: PART_KINDS.cleanup })).toHaveLength(0);
    } finally { store.close(); }
    for (const effect of current.effects) expect(effect).not.toHaveBeenCalled();
    expect(inventory([...current.files, ...current.aliases])).toEqual(before);
  });
});
