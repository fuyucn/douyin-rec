import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  candidate, check, connection, emptyCandidate, expectReport, fixture, json, liveState,
  queueRow, scan, snapshot, temporaryRoot, topology, writeAck, writeLive, writeRolling,
  type Family,
} from "./proof-compatibility-fixtures.js";

describe("proof compatibility candidate and protected inventory", () => {
  it.each(["live-pump", "live-ack-history", "rolling", "proc-queue"] as const)(
    "requires an explicit qualified reader for %s without rewriting evidence", async (family) => {
      const f = fixture();
      if (family === "live-pump") writeLive(f);
      if (family === "live-ack-history") writeAck(f);
      if (family === "rolling") writeRolling(f);
      if (family === "proc-queue") queueRow(connection(f.queuePath), f);
      const compatible = await scan(f, 0);
      expect(compatible.counts[family]).toBe(1);
      expect((await scan(f, 1, { candidate: emptyCandidate() })).counts).toEqual(compatible.counts);
      const incomplete = candidate();
      delete (incomplete.proofCompatibility.families as Partial<Record<Family, unknown>>)[family];
      await scan(f, 1, { candidate: incomplete });
    });

  it("does not use a higher version as a substitute for declared proof support", async () => {
    const f = fixture();
    writeLive(f);
    await scan(f, 2, { candidate: { version: "999.999.999" } });
    await scan(f, 1, { candidate: emptyCandidate() });
    const unsupported = candidate();
    unsupported.proofCompatibility.families["live-pump"].schemas = [2];
    await scan(f, 1, { candidate: unsupported });
  });

  it.each([
    ["missing", undefined], ["null", null], ["array", []],
    ["capability schema", { proofCompatibility: { schema: 2, families: {} } }],
    ["families array", { proofCompatibility: { schema: 1, families: [] } }],
  ])("holds an invalid candidate: %s", async (_name, value) => {
    const f = fixture();
    writeLive(f);
    await scan(f, 2, { candidate: value });
  });

  it.each([
    ["schemas", "1"], ["schemas", [1, "2"]], ["schemas", [0]], ["schemas", [1.5]],
    ["retain", false], ["noReplay", false], ["cleanup", "count-based"],
  ])("holds malformed reader capability %s=%j", async (field, value) => {
    const f = fixture();
    writeLive(f);
    const manifest = candidate();
    Object.assign(manifest.proofCompatibility.families["live-pump"], { [String(field)]: value });
    await scan(f, 2, { candidate: manifest });
  });

  it.each(["", ".archived-previous", ".archived-older"])("includes live state archive suffix %j", async (suffix) => {
    const f = fixture();
    writeLive(f, {}, suffix);
    expect((await scan(f, 1, { candidate: emptyCandidate() })).counts["live-pump"]).toBe(1);
  });

  it.each([undefined, 1, 2])("retains rolling schema %j without promoting ACKs to proof", async (version) => {
    const f = fixture();
    writeRolling(f, version);
    expect((await scan(f, 1, { candidate: emptyCandidate() })).counts.rolling).toBe(1);
    await scan(f, 0);
  });

  it.each([
    ["outer schema", { schemaVersion: 99 }], ["proof version", { submissionProofVersion: 2 }],
    ["part proof", { parts: [{ proof: "confirmed" }] }],
    ["part proof version", { parts: [{ submissionProofVersion: 2 }] }],
    ["pending state", { pending: { submissionState: "done" } }],
    ["pending observation", { pending: { observation: { version: 2 } } }],
    ["null part", { parts: [null] }], ["null pending", { pending: null }],
  ])("holds unknown live %s rather than reporting a compatible reader", async (_name, changes) => {
    const f = fixture();
    writeLive(f, changes as Record<string, unknown>);
    await scan(f, 2);
  });

  it.each(["live", "rolling", "journal"])("holds corrupt %s data and preserves every original byte", async (kind) => {
    const f = fixture();
    const file = kind === "live" ? writeLive(f) : kind === "rolling" ? writeRolling(f) : writeAck(f);
    writeFileSync(file, kind === "journal" ? '{"index":0}\n{' : '{"private-proof-fixture-marker":');
    await scan(f, 2);
  });

  it("inventories an archived historical ACK journal independently of the active state", async () => {
    const f = fixture();
    const file = join(f.root, "recordings", "live-pump-private.state.json.archived-previous.confirmed");
    json(file, { index: 0, bv: "historical-private-archive", at: 2, createdAt: 1 });
    expect((await scan(f, 1, { candidate: emptyCandidate() })).counts["live-ack-history"]).toBe(1);
  });
});

describe("proof compatibility inventory completeness", () => {
  it.each(["empty", "nonexistent"])("allows a genuinely %s fresh root without creating files", async (kind) => {
    const sandbox = temporaryRoot();
    const root = kind === "empty" ? sandbox : join(sandbox, "not-created");
    const before = snapshot(sandbox);
    const result = await check({ root, candidate: emptyCandidate() });
    expectReport(result, 0, [sandbox]);
    expect(result.counts).toEqual({});
    expect(snapshot(sandbox)).toEqual(before);
  });

  it.each(["config", "db", "run", "recordings"])("does not mistake an existing %s entry for a fresh install", async (entry) => {
    const root = temporaryRoot();
    mkdirSync(join(root, entry));
    const before = snapshot(root);
    expectReport(await check({ root, candidate: candidate() }), 2, [root]);
    expect(snapshot(root)).toEqual(before);
  });

  it.each(["missing", "incomplete", "wrong-root", "future-schema", "relative-extra"])("holds %s topology", async (kind) => {
    const f = fixture();
    const file = topology(f.root);
    if (kind === "missing") rmSync(file);
    else json(file, { schema: kind === "future-schema" ? 2 : 1, complete: kind !== "incomplete",
      root: kind === "wrong-root" ? f.sandbox : f.root,
      extraRoots: kind === "relative-extra" ? ["relative-spool"] : [] });
    await scan(f, 2);
  });

  it("does not accept an existing unmounted database directory as empty inventory", async () => {
    const f = fixture();
    rmSync(f.dbPath);
    rmSync(f.queuePath);
    await scan(f, 2);
  });

  it.each(["topology", "spool", "output", "task", "hub"])("finds protected records in an external %s root", async (kind) => {
    const f = fixture();
    const external = join(f.sandbox, "external");
    mkdirSync(external);
    writeLive(f, {}, "", external);
    const options: { spoolRoots?: string[]; outputDir?: string; hubConfig?: string } = {};
    if (kind === "topology") topology(f.root, [external]);
    if (kind === "spool") options.spoolRoots = [external];
    if (kind === "output") options.outputDir = external;
    if (kind === "task") connection(f.dbPath).prepare("INSERT INTO tasks(room,outDir) VALUES(?,?)").run("fixture", external);
    if (kind === "hub") {
      options.hubConfig = join(f.root, "config", "hub.config.json");
      json(options.hubConfig, { stageDir: external, workers: [] });
    }
    expect((await scan(f, 1, { candidate: emptyCandidate(), ...options })).counts["live-pump"]).toBe(1);
    await scan(f, 0, options);
  });

  it.each(["spool", "output", "topology", "task", "hub"])("holds a missing declared %s root", async (kind) => {
    const f = fixture();
    const missing = join(f.sandbox, "not-mounted");
    const options: { spoolRoots?: string[]; outputDir?: string; hubConfig?: string } = {};
    if (kind === "spool") options.spoolRoots = [missing];
    if (kind === "output") options.outputDir = missing;
    if (kind === "topology") topology(f.root, [missing]);
    if (kind === "task") connection(f.dbPath).prepare("INSERT INTO tasks(room,outDir) VALUES(?,?)").run("fixture", missing);
    if (kind === "hub") {
      options.hubConfig = join(f.root, "config", "hub.config.json");
      json(options.hubConfig, { stageDir: missing });
    }
    await scan(f, 2, options);
  });

  it.each(["directory", "record", "dangling"])("refuses an arbitrary %s symlink without following or deleting it", async (kind) => {
    const f = fixture();
    const external = join(f.sandbox, "external");
    mkdirSync(external);
    const record = writeLive(f, {}, "", external);
    const destination = kind === "directory" ? external : kind === "record" ? record : join(external, "missing");
    symlinkSync(destination, join(f.root, "recordings", "linked-state"));
    await scan(f, 2);
  });

  it("checks explicit external overrides even for an empty root", async () => {
    const root = temporaryRoot();
    expectReport(await check({ root, candidate: candidate(), spoolRoots: [join(root, "missing")] }), 2, [root]);
    expect(snapshot(root)).toEqual({ [root]: expect.any(Object) });
  });

  it("derives an external sibling inventory from a live pending source reference", async () => {
    const f = fixture();
    const external = join(f.sandbox, "external");
    mkdirSync(external);
    writeAck(f, external);
    writeLive(f, { pending: { ...liveState(f).pending, spoolPath: join(external, "already-absent.ts") } });
    const result = await scan(f, 1, { candidate: emptyCandidate() });
    expect(result.counts).toMatchObject({ "live-pump": 1, "live-ack-history": 1 });
  });

  it.each(["local", "ssh", "tailscale-ssh"])("handles %s worker roots without probing remote hosts", async (kind) => {
    const f = fixture();
    const external = join(f.sandbox, "local-worker");
    const hubConfig = join(f.root, "config", "hub.config.json");
    if (kind === "local") { mkdirSync(external); writeLive(f, {}, "", external); }
    json(hubConfig, { workers: [{ kind, id: "fixture-worker", dataRoot: external }] });
    const result = await scan(f, kind === "local" ? 1 : 0, { candidate: emptyCandidate(), hubConfig });
    if (kind === "local") expect(result.counts["live-pump"]).toBe(1);
  });

  it("inventories legacy tenants local roots without writing a workers migration", async () => {
    const f = fixture();
    const external = join(f.sandbox, "legacy-local");
    writeLive(f, {}, "", external);
    const hubConfig = join(f.root, "config", "hub.config.json");
    json(hubConfig, { tenants: [{ kind: "local", id: "legacy", dataRoot: external }] });
    expect((await scan(f, 1, { candidate: emptyCandidate(), hubConfig })).counts["live-pump"]).toBe(1);
  });
});
