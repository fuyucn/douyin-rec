import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  candidate, connection, emptyCandidate, expectReport, fixture, liveState, PRIVATE_MARKER,
  queueRow, scan, SCANNER, snapshot, writeAck, writeLive, writeRolling,
  type Fixture, type ScanResult,
} from "./proof-compatibility-fixtures.js";

const CAPABILITIES = fileURLToPath(new URL("../../scripts/proof-reader-capabilities.json", import.meta.url));
const ACCOUNT = { targetId: "bilibili-upos", accountHash: "a".repeat(64),
  detail: { generation: 1, labels: ["retained"] } };
type Account = Omit<typeof ACCOUNT, "detail"> & { detail?: typeof ACCOUNT.detail; extra?: string };
type OriginalState = ReturnType<typeof liveState>;
type BoundState = Omit<OriginalState, "parts" | "pending"> & {
  submissionAccount?: Account;
  parts: (OriginalState["parts"][number] & { submissionAccount?: Account; observedAt?: number })[];
  pending?: OriginalState["pending"] & { submissionAccount?: Account };
};
interface Manifest {
  proofCompatibility: { schema: number; families: Record<string, {
    schemas: number[]; retain: boolean; noReplay: boolean; cleanup: string; qualifier?: unknown;
  }> };
}
function releaseManifest(): Manifest {
  return JSON.parse(readFileSync(CAPABILITIES, "utf8")) as Manifest;
}
function retainedFixture(): Fixture {
  const f = fixture();
  const db = connection(f.dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  const checkpoint = readFileSync(f.dbPath);
  db.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run("account-proof-fixture", PRIVATE_MARKER);
  expect(readFileSync(f.dbPath)).toEqual(checkpoint);
  expect(statSync(f.dbPath + "-wal").size).toBeGreaterThan(32);
  return f;
}
function boundState(f: Fixture): BoundState {
  const state = liveState(f);
  return { ...state, submissionAccount: structuredClone(ACCOUNT),
    parts: state.parts.map(part => ({ ...part, submissionAccount: structuredClone(ACCOUNT) })),
    pending: { ...state.pending, submissionAccount: structuredClone(ACCOUNT) } };
}
function replaceBinding(state: BoundState, account: Account): void {
  state.submissionAccount = structuredClone(account);
  for (const part of state.parts) part.submissionAccount = structuredClone(account);
  if (state.pending) state.pending.submissionAccount = structuredClone(account);
}
async function qualifiedScan(f: Fixture, code: 0 | 1 | 2, manifest = releaseManifest()): Promise<ScanResult> {
  const source = [readFileSync(SCANNER), readFileSync(CAPABILITIES)];
  const report = await scan(f, code, { candidate: manifest });
  expectReport(report, code, [ACCOUNT.accountHash, "b".repeat(64)]);
  expect([readFileSync(SCANNER), readFileSync(CAPABILITIES)]).toEqual(source);
  return report;
}
function cli(f: Fixture, code: 0 | 1 | 2, scanner = SCANNER, root = f.root,
  args = ["--candidate", CAPABILITIES]): ScanResult {
  const before = snapshot(f.sandbox);
  const source = [readFileSync(SCANNER), readFileSync(CAPABILITIES)];
  const env = { ...process.env };
  for (const name of ["DOUYIN_REC_DB", "DOUYIN_REC_OUTPUT", "DOUYIN_REC_HUB_CONFIG", "DOUYIN_REC_HUB_CONFIG_JSON"]) delete env[name];
  const result = spawnSync(process.execPath, [realpathSync(scanner), "--root", root, ...args], {
    cwd: f.sandbox, env, encoding: "utf8", timeout: 10_000,
  });
  expect(result.error).toBeUndefined(); expect(result.signal).toBeNull(); expect(result.status).toBe(code);
  expect(result.stdout.trim()).not.toBe("");
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  const report = JSON.parse(result.stdout) as ScanResult;
  expectReport(report, code, [f.sandbox, f.source, f.alias, ACCOUNT.accountHash]);
  for (const value of [f.sandbox, PRIVATE_MARKER, ACCOUNT.accountHash]) expect(result.stderr).not.toContain(value);
  expect(snapshot(f.sandbox)).toEqual(before);
  expect(statSync(f.source).ino).toBe(statSync(f.alias).ino);
  expect([readFileSync(SCANNER), readFileSync(CAPABILITIES)]).toEqual(source);
  return report;
}

const bindingChanges: [string, (state: BoundState) => void][] = [
  ["missing top account", state => { delete state.submissionAccount; }],
  ["missing part account", state => { delete state.parts[0]!.submissionAccount; }],
  ["missing pending account", state => { delete state.pending!.submissionAccount; }],
  ["conflicting part hash", state => { state.parts[0]!.submissionAccount!.accountHash = "b".repeat(64); }],
  ["conflicting pending target", state => { state.pending!.submissionAccount!.targetId = "unsupported-target"; }],
  ["unqualified target everywhere", state => { replaceBinding(state, { ...ACCOUNT, targetId: "unsupported-target" }); }],
  ["nonhex hash everywhere", state => { replaceBinding(state, { ...ACCOUNT, accountHash: "g".repeat(64) }); }],
  ["short hash everywhere", state => { replaceBinding(state, { ...ACCOUNT, accountHash: "a".repeat(63) }); }],
  ["unbound extra part", state => { const part = { ...state.parts[0]!, index: 1 }; delete part.submissionAccount; state.parts.push(part); }],
  ["conflicting extra part", state => { state.parts.push({ ...state.parts[0]!, index: 1,
    submissionAccount: { ...ACCOUNT, accountHash: "b".repeat(64) } }); }],
  ["part drops optional fields", state => { delete state.parts[0]!.submissionAccount!.detail; }],
  ["pending adds optional fields", state => { state.pending!.submissionAccount!.extra = "unexpected"; }],
  ["part changes nested fields", state => { state.parts[0]!.submissionAccount!.detail!.generation = 2; }],
  ["empty inventory without top binding", state => { state.parts = []; delete state.pending; delete state.submissionAccount; }],
];

describe("account-bound-only proof reader compatibility", () => {
  it("advertises only the exact qualified live-pump schema2 capability in the checked-in manifest", () => {
    expect(releaseManifest()).toEqual({ proofCompatibility: { schema: 2, families: {
      "live-pump": { schemas: [1], retain: true, noReplay: true, cleanup: "proof-required", qualifier: "account-bound-only" },
    } } });
  });

  it.each(["accepted", "observed", "restart", "empty-parts"])("accepts bound %s evidence without rewriting it", async shape => {
    const f = retainedFixture(); const state = boundState(f);
    if (shape === "observed") {
      Object.assign(state.parts[0]!, { confirmed: true, proof: "observed", observedAt: 3 }); delete state.pending;
    }
    if (shape === "empty-parts") { state.parts = []; delete state.pending; }
    const observation = shape === "restart" ? { observation: { version: 1, ownerKey: "b".repeat(64), partIndex: 0,
      stem: state.parts[0]!.stem, policy: { maxAttempts: 4, maxActiveMs: 100, delaysMs: [10] },
      attempts: 1, consumedActiveMs: 5, nextAt: 2000, activeDeadlineAt: 2100, exhausted: false } } : {};
    const file = writeLive(f, { ...state, ...observation, pending: state.pending });
    const serialized = JSON.parse(readFileSync(file, "utf8"));
    expect(serialized).toEqual(JSON.parse(JSON.stringify({ ...state, ...observation })));
    if (shape === "observed" || shape === "empty-parts") expect(serialized).not.toHaveProperty("pending");
    expect((await qualifiedScan(f, 0)).counts).toEqual({ "live-pump": 1 });
  });

  it("compares full accounts structurally rather than by JSON property order", async () => {
    const f = retainedFixture(); const state = boundState(f);
    state.parts[0]!.submissionAccount = { detail: { labels: ["retained"], generation: 1 },
      accountHash: ACCOUNT.accountHash, targetId: ACCOUNT.targetId };
    state.parts.push({ ...state.parts[0]!, index: 1 });
    writeLive(f, { ...state });
    expect((await qualifiedScan(f, 0)).counts["live-pump"]).toBe(1);
  });

  it.each(bindingChanges)("blocks %s without converting or deleting evidence", async (_name, change) => {
    const f = retainedFixture(); const state = boundState(f); change(state);
    const file = writeLive(f, { ...state, pending: state.pending });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(JSON.stringify(state)));
    expect((await qualifiedScan(f, 1)).counts["live-pump"]).toBe(1);
  });

  it.each([["absent", undefined, 1], ["future", 2, 2], ["invalid", 0, 2]] as const)(
    "holds %s submission proof version without inferring an upgrade", async (_name, version, code) => {
      const f = retainedFixture();
      writeLive(f, { ...boundState(f), submissionProofVersion: version });
      await qualifiedScan(f, code);
    });

  it("blocks mixed archived legacy history even beside current fully bound evidence", async () => {
    const f = retainedFixture(); writeLive(f, { ...boundState(f) }); writeLive(f, {}, ".archived-previous");
    expect((await qualifiedScan(f, 1)).counts["live-pump"]).toBe(2);
  });

  it.each(["live-ack-history", "rolling", "proc-queue"] as const)("does not advertise support for protected %s evidence", async family => {
    const f = retainedFixture(); writeLive(f, { ...boundState(f) });
    if (family === "live-ack-history") writeAck(f);
    if (family === "rolling") writeRolling(f);
    if (family === "proc-queue") queueRow(connection(f.queuePath), f);
    expect((await qualifiedScan(f, 1)).counts).toEqual({ "live-pump": 1, [family]: 1 });
  });

  it("preserves old unqualified schema1 candidates without granting their support to the real manifest", async () => {
    const f = retainedFixture(); writeLive(f);
    await scan(f, 0, { candidate: candidate() });
    await qualifiedScan(f, 1);
  });

  it.each(["v1-qualified", "v1-unknown", "v2-missing", "v2-unknown", "v2-null", "v2-object", "v2-empty", "v2-cleanup"])(
    "rejects %s candidate contracts as unknown before inventory", async kind => {
      const f = retainedFixture(); writeLive(f, { ...boundState(f) }); const manifest = releaseManifest();
      const reader = manifest.proofCompatibility.families["live-pump"]!;
      if (kind.startsWith("v1")) manifest.proofCompatibility.schema = 1;
      if (kind === "v1-unknown" || kind === "v2-unknown") reader.qualifier = "unknown-qualifier";
      if (kind === "v2-missing") delete reader.qualifier;
      if (kind === "v2-null") reader.qualifier = null;
      if (kind === "v2-object") reader.qualifier = {};
      if (kind === "v2-empty") manifest.proofCompatibility.families = {};
      if (kind === "v2-cleanup") reader.cleanup = "reject-protected";
      const report = await qualifiedScan(f, 2, manifest);
      expect(report.counts).toEqual({}); expect(report.reasons).toEqual(["unknown-candidate"]);
    });

  it.each(["live-ack-history", "rolling", "proc-queue"])("rejects an account qualifier on %s", async family => {
    const f = retainedFixture(); const manifest = releaseManifest();
    manifest.proofCompatibility.families[family] = { ...manifest.proofCompatibility.families["live-pump"]! };
    await qualifiedScan(f, 2, manifest);
  });

  it.each([["accepted", 0], ["archived-legacy", 1], ["schema1-qualifier", 2]] as const)(
    "uses the checked-in release contract in the %s CLI case", (shape, code) => {
      const f = retainedFixture(); writeLive(f, { ...boundState(f) });
      if (shape === "archived-legacy") writeLive(f, {}, ".archived-previous");
      const manifest = releaseManifest(); manifest.proofCompatibility.schema = 1;
      const args = shape === "schema1-qualifier" ? ["--candidate-json", JSON.stringify(manifest)] : ["--candidate", CAPABILITIES];
      const report = cli(f, code, SCANNER, f.root, args);
      expect(report.counts).toEqual(code === 2 ? {} : { "live-pump": code === 1 ? 2 : 1 });
    });

  it.each([false, true])("emits a strict compatible symlink report with preserve-symlinks-main=%s", preserveMain => {
    const f = retainedFixture(); writeLive(f, { ...boundState(f) });
    const scannerLink = join(f.sandbox, "scanner-link.mjs"); symlinkSync(SCANNER, scannerLink);
    const before = snapshot(f.sandbox);
    const source = [readFileSync(SCANNER), readFileSync(CAPABILITIES)];
    const env = { ...process.env };
    for (const name of ["NODE_OPTIONS", "DOUYIN_REC_DB", "DOUYIN_REC_OUTPUT", "DOUYIN_REC_HUB_CONFIG", "DOUYIN_REC_HUB_CONFIG_JSON"]) delete env[name];
    const nodeArgs = preserveMain ? ["--preserve-symlinks-main"] : [];
    const result = spawnSync(process.execPath, [...nodeArgs, scannerLink, "--root", f.root, "--candidate", CAPABILITIES], {
      cwd: f.sandbox, env, encoding: "utf8", timeout: 10_000,
    });
    expect(result.error).toBeUndefined(); expect(result.signal).toBeNull(); expect(result.status).toBe(0);
    expect(result.stdout.trim()).not.toBe("");
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    const report = JSON.parse(result.stdout) as ScanResult;
    expectReport(report, 0, [f.sandbox, f.source, f.alias, ACCOUNT.accountHash]);
    expect(report.counts).toEqual({ "live-pump": 1 });
    for (const value of [f.sandbox, PRIVATE_MARKER, ACCOUNT.accountHash]) expect(result.stderr).not.toContain(value);
    expect(snapshot(f.sandbox)).toEqual(before);
    expect(statSync(f.source).ino).toBe(statSync(f.alias).ino);
    expect([readFileSync(SCANNER), readFileSync(CAPABILITIES)]).toEqual(source);
  });

  it("makes the actual distributed schema1 scanner reject the new manifest even on a genuinely empty root", () => {
    const f = retainedFixture(); const empty = join(f.sandbox, "empty-root"); mkdirSync(empty);
    const source = gunzipSync(Buffer.from(DISTRIBUTED_451EE058_GZIP.join(""), "base64"));
    expect(createHash("sha256").update(source).digest("hex")).toBe("01ec0a699ca88d51420" + "85579b67badd95adfcd5ff4bd49b0c2f22b10392dac32");
    const scanner = join(f.sandbox, "distributed-451ee058.mjs"); writeFileSync(scanner, source);
    expect(cli(f, 0, scanner, empty, ["--candidate-json", JSON.stringify(emptyCandidate())]).counts).toEqual({});
    const report = cli(f, 2, scanner, empty);
    expect(report.counts).toEqual({}); expect(report.reasons).toEqual(["unknown-candidate"]);
  });
});

const DISTRIBUTED_451EE058_GZIP = [
  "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",
];
