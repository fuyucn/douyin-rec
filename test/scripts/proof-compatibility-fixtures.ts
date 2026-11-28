import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect } from "vitest";
import { migrate } from "../../packages/app/src/db.js";
import { migrateSchema } from "../../packages/proc-queue/src/schema.js";

export const SCANNER = fileURLToPath(new URL("../../scripts/proof-compatibility.mjs", import.meta.url));
export const PRIVATE_MARKER = "private-proof-fixture-marker";
export const ARCHIVE = ["B", "V", "private-proof-fixture"].join("");
export type Family = "live-pump" | "live-ack-history" | "rolling" | "proc-queue";
export interface ScanOptions {
  root: string; candidate?: unknown; dbPath?: string; outputDir?: string;
  spoolRoots?: string[]; hubConfig?: string;
}
export interface ScanResult {
  schema: 1; code: 0 | 1 | 2; status: "compatible" | "blocked" | "unknown";
  counts: Record<string, number>; reasons: string[];
}
export function candidate() {
  const protectedCleanup = { schemas: [1], retain: true, noReplay: true, cleanup: "reject-protected" };
  return { proofCompatibility: { schema: 1, families: {
    "live-pump": { ...protectedCleanup, cleanup: "proof-required" },
    "live-ack-history": { ...protectedCleanup },
    rolling: { ...protectedCleanup, schemas: [1, 2] },
    "proc-queue": { ...protectedCleanup, schemas: [6] },
  } } };
}
export function emptyCandidate() {
  return { version: "999.999.999", proofCompatibility: { schema: 1, families: {} } };
}
const roots: string[] = [];
const connections: DatabaseSync[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
export function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "proof-compat-"));
  roots.push(root);
  return root;
}
export function json(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}
export function topology(root: string, extraRoots: string[] = []): string {
  const file = join(root, "config", "proof-topology.json");
  json(file, { schema: 1, complete: true, root, extraRoots });
  return file;
}
export function fixture() {
  const sandbox = temporaryRoot();
  const root = join(sandbox, "data");
  for (const dir of ["db", "config", "recordings", "stage"]) mkdirSync(join(root, dir), { recursive: true });
  const dbPath = join(root, "db", "drec-control.db");
  const queuePath = join(root, "db", "proc-queue.db");
  for (const [file, initialize] of [[dbPath, migrate], [queuePath, migrateSchema]] as const) {
    const db = new DatabaseSync(file);
    try { initialize(db); } finally { db.close(); }
  }
  topology(root);
  const source = join(root, "recordings", "retained-source.ts");
  const alias = join(root, "recordings", "retained-alias.ts");
  writeFileSync(source, PRIVATE_MARKER);
  linkSync(source, alias);
  return { sandbox, root, dbPath, queuePath, source, alias };
}
export type Fixture = ReturnType<typeof fixture>;
export function connection(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  connections.push(db);
  return db;
}
export function snapshot(root: string): unknown {
  const result: Record<string, unknown> = {};
  const visit = (file: string): void => {
    const info = lstatSync(file);
    if (file.endsWith("-shm")) return;
    result[file] = { mode: info.mode, ino: info.ino, dev: info.dev,
      ...(info.isFile() ? { bytes: readFileSync(file).toString("hex"), mtimeMs: info.mtimeMs } : {}),
      ...(info.isSymbolicLink() ? { link: readlinkSync(file) } : {}) };
    if (info.isDirectory()) for (const name of readdirSync(file).sort()) visit(join(file, name));
  };
  visit(root);
  return result;
}
export function expectReport(result: ScanResult, code: 0 | 1 | 2, privateValues: string[] = []): void {
  expect(Object.keys(result).sort()).toEqual(["code", "counts", "reasons", "schema", "status"]);
  expect(result).toMatchObject({ schema: 1, code, status: ["compatible", "blocked", "unknown"][code] });
  expect(result.counts).toBeTypeOf("object");
  expect(Array.isArray(result.counts)).toBe(false);
  for (const value of Object.values(result.counts)) {
    expect(Number.isSafeInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  expect(Array.isArray(result.reasons)).toBe(true);
  if (code !== 0) expect(result.reasons.length).toBeGreaterThan(0);
  for (const reason of result.reasons) expect(typeof reason).toBe("string");
  for (const value of [PRIVATE_MARKER, ARCHIVE, ...privateValues]) expect(JSON.stringify(result)).not.toContain(value);
}
export async function check(options: ScanOptions): Promise<ScanResult> {
  const scanner = await import(pathToFileURL(SCANNER).href);
  return await scanner.checkProofCompatibility(options) as ScanResult;
}
export async function scan(f: Fixture, code: 0 | 1 | 2, options: Partial<ScanOptions> = {}): Promise<ScanResult> {
  const before = snapshot(f.sandbox);
  const result = await check({ root: f.root, candidate: candidate(), ...options });
  expectReport(result, code, [f.sandbox, f.root, f.source, f.alias]);
  expect(snapshot(f.sandbox)).toEqual(before);
  expect(statSync(f.source).ino).toBe(statSync(f.alias).ino);
  return result;
}
export function liveState(f: Fixture) {
  const info = statSync(f.source);
  const sourceFp = { size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino };
  const part = { index: 0, spoolPath: f.source, filename: "native-private-fixture",
    stem: "native-private-fixture", title: PRIVATE_MARKER, bytes: info.size, durationSec: 1,
    confirmed: false, proof: "accepted", nativeKey: "native-private-fixture", acceptedAt: 2, sourceFp, sealed: true };
  return { schemaVersion: 1, submissionProofVersion: 1, room: PRIVATE_MARKER, createdAt: 1, updatedAt: 2,
    title: PRIVATE_MARKER, tid: 1, tag: PRIVATE_MARKER, private: true, bvid: ARCHIVE, parts: [part],
    pending: { kind: "create", submissionState: "accepted", acceptedBvid: ARCHIVE, acceptedAt: 2,
      partIndex: 0, stem: part.stem, title: part.title, bytes: part.bytes, durationSec: 1, spoolPath: f.source, sourceFp } };
}
export function writeLive(f: Fixture, changes: Record<string, unknown> = {}, suffix = "", dir = join(f.root, "recordings")): string {
  const file = join(dir, "live-pump-private.state.json" + suffix);
  json(file, { ...liveState(f), ...changes });
  return file;
}
export function writeAck(f: Fixture, dir = join(f.root, "recordings")): string {
  const file = join(dir, "live-pump-private.state.json.confirmed");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ index: 0, bv: ARCHIVE, at: 2, createdAt: 1 }) + "\n");
  return file;
}
export function writeRolling(f: Fixture, version?: number): string {
  const file = join(f.root, "recordings", "private.rolling.json");
  json(file, { ...(version === undefined ? {} : { schemaVersion: version }), streamKey: PRIVATE_MARKER,
    sessionBase: PRIVATE_MARKER, segments: [{ index: 0, path: f.source }], confirmed: [0], bv: ARCHIVE,
    accepted: { index: 0, kind: "create" }, updatedAt: 2 });
  return file;
}
export function queueRow(db: DatabaseSync, f: Fixture, state = "uncertain", kind = "upload-part"): void {
  db.prepare("INSERT INTO proc_jobs(jobId,kind,logicalKey,generation,state,inputs,params,replaceInputs,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("private-job", kind, PRIVATE_MARKER, 0, state, JSON.stringify([f.source]), "{}", 0, 1, 2);
}
