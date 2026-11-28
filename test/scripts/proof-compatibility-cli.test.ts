import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  candidate, connection, emptyCandidate, expectReport, fixture, json, SCANNER, snapshot, topology,
  writeLive, type Fixture, type ScanResult,
} from "./proof-compatibility-fixtures.js";

function cli(f: Fixture, args: string[], code: 0 | 1 | 2, extraEnv: NodeJS.ProcessEnv = {}): ScanResult {
  const env = { ...process.env };
  for (const name of ["DOUYIN_REC_DB", "DOUYIN_REC_OUTPUT", "DOUYIN_REC_HUB_CONFIG", "DOUYIN_REC_HUB_CONFIG_JSON"]) delete env[name];
  const before = snapshot(f.sandbox);
  const result = spawnSync(process.execPath, [SCANNER, "--root", f.root, ...args], {
    cwd: f.sandbox, encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(code);
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  const report = JSON.parse(result.stdout) as ScanResult;
  expectReport(report, code, [f.sandbox, f.source, f.alias]);
  for (const value of [f.sandbox, "private-proof-fixture-marker"]) expect(result.stderr).not.toContain(value);
  expect(snapshot(f.sandbox)).toEqual(before);
  return report;
}

describe("proof compatibility scanner CLI", () => {
  it.each(["file", "inline"])("accepts a %s manifest and reports matching exit status without writes", (mode) => {
    const f = fixture();
    writeLive(f);
    const file = join(f.sandbox, "candidate.json");
    json(file, candidate());
    const supported = mode === "file" ? ["--candidate", "candidate.json"] : ["--candidate-json", JSON.stringify(candidate())];
    expect(cli(f, supported, 0).counts["live-pump"]).toBe(1);
    const unsupported = mode === "file" ? ["--candidate", "candidate.json"] : ["--candidate-json", JSON.stringify(emptyCandidate())];
    if (mode === "file") json(file, emptyCandidate());
    expect(cli(f, unsupported, 1).counts["live-pump"]).toBe(1);
  });

  it.each(["missing", "invalid-json", "unknown-schema"])("returns sanitized unknown for %s candidate", (kind) => {
    const f = fixture();
    const args = kind === "missing" ? [] : ["--candidate-json", kind === "invalid-json" ? "{" : JSON.stringify({ proofCompatibility: { schema: 99, families: {} } })];
    cli(f, args, 2);
  });

  it("accepts explicit database, output, hub and repeated spool inventory options", () => {
    const f = fixture();
    const first = join(f.sandbox, "first-spool");
    const second = join(f.sandbox, "second-spool");
    writeLive(f, {}, "", first);
    writeLive(f, {}, "", second);
    const hub = join(f.root, "config", "hub.config.json");
    json(hub, { stageDir: join(f.root, "stage") });
    const args = ["--candidate-json", JSON.stringify(emptyCandidate()), "--db", f.dbPath,
      "--output", join(f.root, "recordings"), "--hub-config", hub,
      "--spool-root", first, "--spool-root", second];
    expect(cli(f, args, 1).counts["live-pump"]).toBe(2);
  });

  it.each(["path", "json"])("visits an external stage selected by hub %s environment", (kind) => {
    const f = fixture();
    const external = join(f.sandbox, "external-stage");
    writeLive(f, {}, "", external);
    const hub = join(f.sandbox, "external-hub.json");
    json(hub, { stageDir: external });
    const env = kind === "path" ? { DOUYIN_REC_HUB_CONFIG: hub }
      : { DOUYIN_REC_HUB_CONFIG_JSON: JSON.stringify({ stageDir: external }) };
    expect(cli(f, ["--candidate-json", JSON.stringify(emptyCandidate())], 1, env).counts["live-pump"]).toBe(1);
    cli(f, ["--candidate-json", JSON.stringify(candidate())], 0, env);
  });

  it.each(["path", "json"])("refuses hub %s environment conflicting with asserted topology", (kind) => {
    const f = fixture();
    const asserted = join(f.root, "config", "asserted-hub.json");
    const alternate = join(f.sandbox, "alternate-hub.json");
    const external = join(f.sandbox, "different-stage");
    mkdirSync(external);
    json(asserted, { stageDir: join(f.root, "stage") });
    json(alternate, { stageDir: external });
    const file = topology(f.root);
    json(file, { schema: 1, complete: true, root: f.root, extraRoots: [], hubConfig: asserted });
    const env = kind === "path" ? { DOUYIN_REC_HUB_CONFIG: alternate }
      : { DOUYIN_REC_HUB_CONFIG_JSON: JSON.stringify({ stageDir: external }) };
    cli(f, ["--candidate-json", JSON.stringify(candidate())], 2, env);
  });

  it.each([
    ["db", "conflicting"], ["output", "conflicting"],
    ["db", "matching"], ["output", "matching"],
  ])("checks %s environment against %s explicit inventory selection", (kind, relation) => {
    const f = fixture();
    const matching = relation === "matching";
    const explicit = kind === "db" ? f.dbPath : join(f.root, "recordings");
    let selected = explicit;
    if (matching) writeLive(f);
    else {
      const external = join(f.sandbox, "environment-inventory");
      writeLive(f, {}, "", external);
      if (kind === "db") {
        selected = join(external, "drec-control.db");
        copyFileSync(f.dbPath, selected);
        connection(selected).prepare("INSERT INTO tasks(room,outDir) VALUES(?,?)").run("fixture", external);
      } else selected = external;
    }
    const env = { [kind === "db" ? "DOUYIN_REC_DB" : "DOUYIN_REC_OUTPUT"]: selected };
    const manifest = matching ? candidate() : emptyCandidate();
    const result = cli(f, ["--candidate-json", JSON.stringify(manifest), "--" + kind, explicit], matching ? 0 : 2, env);
    if (matching) expect(result.counts["live-pump"]).toBe(1);
  });
});
