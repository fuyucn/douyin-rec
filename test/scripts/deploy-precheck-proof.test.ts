import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HELPER, PRECHECK, proofChecker, proofDockerFixture } from "./deploy-precheck-proof-fixtures.js";
import { connection, expectReport, json, liveState, queueRow, snapshot } from "./proof-compatibility-fixtures.js";

type Fixture = ReturnType<typeof proofDockerFixture>;
const check = await proofChecker();
function evidence(fixture: Fixture) { return { host: snapshot(fixture.root), volume: snapshot(fixture.volumeDir) }; }
function retained(fixture: Fixture, before: ReturnType<typeof evidence>) {
  expect(evidence(fixture)).toEqual(before);
  expect(statSync(fixture.source).ino).toBe(statSync(fixture.alias).ino);
  expect(statSync(fixture.source).dev).toBe(statSync(fixture.alias).dev);
}
function verify(fixture: Fixture, code: 0 | 1 | 2) {
  const before = evidence(fixture), result = check(fixture.state.options, fixture.docker);
  expectReport(result, code, [fixture.sandbox, fixture.root, fixture.volumeDir, fixture.source, fixture.alias]);
  retained(fixture, before);
  expect(fixture.state.unexpected).toEqual([]);
  for (const event of fixture.state.events.filter(event => event.args[1] === "rm")) {
    expect(event.args.at(-1)).not.toBe(fixture.state.container.Id);
    expect(event.args.at(-1)).not.toBe(fixture.state.seed.Id);
  }
  return result;
}
function protectedQueue(fixture: Fixture, directory: string) {
  const db = connection(join(directory, "proc-queue.db"));
  db.exec("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  queueRow(db, fixture);
  db.exec("UPDATE proc_jobs SET inputs='[]'");
  return db;
}
function command(fixture: Fixture, name: string, body: string) {
  const file = join(fixture.commands, name);
  writeFileSync(file, "#!/bin/bash\nset -eu\n" + body + "\n");
  chmodSync(file, 0o755);
}
function shell(fixture: Fixture, offline = false, missingSelector = false) {
  command(fixture, "df", "printf 'header\\nfixture 1 1 50 1%% /\\n'");
  command(fixture, "ssh", "case \"\u0024{@: -1}\" in df*) echo 50;; *) exit 97;; esac");
  command(fixture, "curl", offline ? "exit 7" : String.raw`out=""; previous=""
for argument in "$@"; do
  if [ "$previous" = "-o" ]; then out="$argument"; fi
  previous="$argument"
done
case "$*" in
  *api/tasks*) [ -n "$out" ]; printf '[]' > "$out";;
  *api/proc/active*) printf '{"host":true,"running":{"biliup":0}}\n200';;
  *) exit 97;;
esac`);
  fixture.save();
  return spawnSync("bash", [PRECHECK, "--node", "local"], { encoding: "utf8", env: {
    ...process.env, ...fixture.environment, LOCAL_DATA_ROOT: fixture.root,
    ...(missingSelector ? { DREC_DEPLOY_SEED_CONTAINER: "" } : {}),
  } });
}

describe("Docker deployment proof inventory", () => {
  it("runs actual checkout scanner bytes on mounted SQLite and hidden seed inventory", () => {
    const fixture = proofDockerFixture();
    verify(fixture, 0);
    expect(fixture.state.probes).toBe(2);
    expect(Object.keys(fixture.state.created)).toEqual([]);
    const readers = fixture.state.events.filter(event => event.input?.includes("identityBefore,identityAfter,report"));
    expect(readers).toHaveLength(2);
    expect(readers[0].input).toContain("/proc/self/mountinfo");
    const programs = fixture.state.events.filter(event => event.args[1] === "create");
    expect(programs).toHaveLength(4);
    for (const event of programs) {
      expect(event.args).toEqual(expect.arrayContaining(["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--no-healthcheck"]));
      expect(event.args.join(" ")).not.toContain("type=volume");
    }
    expect(programs.at(-1)!.args.join(" ")).toContain("dst=/output-data,readonly,bind-recursive=readonly");
    expect(programs.at(-1)!.args.join(" ")).not.toContain("dst=/output-data/db,");
  });
  it("blocks incompatible named-volume records despite a clean host seed", () => {
    const fixture = proofDockerFixture();
    protectedQueue(fixture, fixture.volumeDir);
    expect(connection(fixture.queuePath).prepare("SELECT count(*) AS count FROM proc_jobs").get()).toEqual({ count: 0 });
    verify(fixture, 1);
  });
  it("reads committed WAL-only records without checkpointing or changing evidence", () => {
    const fixture = proofDockerFixture(), file = join(fixture.volumeDir, "proc-queue.db"), db = connection(file);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
    const database = readFileSync(file);
    queueRow(db, fixture, "done");
    db.exec("UPDATE proc_jobs SET inputs='[]'");
    const wal = readFileSync(file + "-wal");
    expect(wal.length).toBeGreaterThan(0);
    expect(readFileSync(file)).toEqual(database);
    verify(fixture, 1);
    expect(readFileSync(file)).toEqual(database);
    expect(readFileSync(file + "-wal")).toEqual(wal);
    expect(db.prepare("SELECT state FROM proc_jobs").get()).toEqual({ state: "done" });
  });
  it("scans hidden seed records even with a completion marker and clean named volume", () => {
    const fixture = proofDockerFixture();
    protectedQueue(fixture, join(fixture.root, "db"));
    writeFileSync(join(fixture.root, "db/.seed-complete"), "complete");
    verify(fixture, 1);
  });
  it("permits an actually empty hidden seed directory", () => {
    const fixture = proofDockerFixture();
    rmSync(join(fixture.root, "db"), { recursive: true });
    mkdirSync(join(fixture.root, "db"));
    verify(fixture, 0);
  });
  it.each(["actual", "seed"])("holds incomplete %s seed staging", location => {
    const fixture = proofDockerFixture();
    mkdirSync(join(location === "actual" ? fixture.volumeDir : join(fixture.root, "db"), ".seed-tmp"));
    verify(fixture, 2);
  });
  it.each(["corrupt", "future", "unmounted"])("holds %s mounted inventory", change => {
    const fixture = proofDockerFixture();
    if (change === "corrupt") writeFileSync(join(fixture.volumeDir, "proc-queue.db"), "not sqlite");
    if (change === "future") connection(join(fixture.volumeDir, "proc-queue.db")).exec("PRAGMA user_version=99");
    if (change === "unmounted") fixture.state.container.Config.Env.push("DOUYIN_REC_OUTPUT=/external-inventory");
    verify(fixture, 2);
  });
  it("blocks legacy unbound live proof despite a qualified higher-version candidate", () => {
    const fixture = proofDockerFixture(), state = liveState(fixture), path = "/output-data/recordings/retained-source.ts";
    state.parts[0].spoolPath = path;
    state.pending.spoolPath = path;
    json(join(fixture.root, "recordings/live-pump-legacy.state.json"), state);
    fixture.state.candidate = { ...(fixture.state.candidate as object), version: "999.999.999" };
    verify(fixture, 1);
  });
  it.each([null, {}, { proofCompatibility: { schema: 99, families: {} } }])("holds unknown candidate capability %#", candidate => {
    const fixture = proofDockerFixture();
    fixture.state.candidate = candidate;
    verify(fixture, 2);
  });
  it("supports the exact inherited official Node entrypoint", () => {
    const fixture = proofDockerFixture(), current = fixture.state.container;
    current.Path = "/usr/local/bin/docker-entrypoint.sh";
    current.Args.unshift("node");
    current.Config.Entrypoint = [current.Path];
    current.Config.Cmd = [...current.Args];
    verify(fixture, 0);
  });
  it.each(["stopped", "entrypoint", "seed-project", "seed-source", "seed-volume", "seed-running", "nested", "volume-source", "reader-volume", "state", "tmpfs"])("holds invalid %s configuration", change => {
    const fixture = proofDockerFixture(), current = fixture.state.container;
    if (change === "stopped") current.State = { Running: false, Paused: false, Restarting: false, Dead: false, Status: "exited", Pid: 0 };
    if (change === "entrypoint") { current.Path = "docker-entrypoint.sh"; current.Config.Entrypoint = [current.Path]; current.Config.Cmd = ["different"]; }
    if (change === "seed-project") fixture.state.seed.Config.Labels["com.docker.compose.project"] = "another-project";
    if (change === "seed-source") fixture.state.seed.Mounts[0].Destination = "/from";
    if (change === "seed-volume") fixture.state.seed.Mounts[1].Name = "another-volume";
    if (change === "seed-running") fixture.state.seed.State = { Running: true, Paused: false, Restarting: false, Dead: false, Pid: 7, Status: "running" };
    if (change === "nested") current.Mounts.push({ Type: "bind", Source: fixture.commands, Destination: "/output-data/recordings/nested", RW: false, Propagation: "rprivate" });
    if (change === "volume-source") fixture.state.volume.Mountpoint = fixture.commands;
    if (change === "reader-volume") fixture.state.images[fixture.state.options.readerImage].Config.Volumes = { "/output-data": {} };
    if (change === "state") delete current.State.Paused;
    if (change === "tmpfs") current.HostConfig.Tmpfs = [];
    verify(fixture, 2);
  });
  it.each(["NODE_V8_COVERAGE=/output-data/coverage", "NODE_OPTIONS=--require=wrapper", "PATH=/wrappers:/usr/bin", "DOUYIN_REC_OUTPUT=", "DOUYIN_REC_UNKNOWN=/elsewhere"])("rejects unsafe environment %s before readers", entry => {
    const fixture = proofDockerFixture();
    if (entry.startsWith("PATH=")) fixture.state.container.Config.Env = fixture.state.container.Config.Env.filter(value => !value.startsWith("PATH="));
    fixture.state.container.Config.Env.push(entry);
    verify(fixture, 2);
    expect(fixture.state.events.some(event => event.args[1] === "start")).toBe(false);
  });
  it.each(["privileged", "SYS_ADMIN", "ALL", "host-pid", "propagation"])("rejects %s namespace mutation capability", change => {
    const fixture = proofDockerFixture();
    if (change === "privileged") fixture.state.container.HostConfig.Privileged = true;
    if (change === "SYS_ADMIN" || change === "ALL") fixture.state.container.HostConfig.CapAdd = [change];
    if (change === "host-pid") fixture.state.container.HostConfig.PidMode = "host";
    if (change === "propagation") fixture.state.container.Mounts[0].Propagation = "rshared";
    verify(fixture, 2);
  });
  it.each(["argv", "environment", "exe", "root", "cwd", "capabilities", "child", "missing", "shared"])("validates actual target /proc %s independently of inspect", fault => {
    const fixture = proofDockerFixture();
    fixture.state.control.proc = fault;
    verify(fixture, 2);
    expect(fixture.state.probes).toBe(1);
    expect(fixture.state.events.some(event => event.args[1] === "start")).toBe(false);
  });
  it.each(["child", "missing", "shared"])("rejects actual reader %s mountinfo", fault => {
    const fixture = proofDockerFixture();
    fixture.state.control.readerMounts = fault;
    verify(fixture, 2);
  });
  it.each(["empty", "malformed", "envelope", "schema", "status", "identity", "reader-object", "counts", "extra", "exit"])("rejects %s report without trusting bare zero", fault => {
    const fixture = proofDockerFixture();
    fixture.state.control.report = fault;
    verify(fixture, 2);
  });
  it.each(["engine", "environment", "namespace"])("holds %s drift across the scan", fault => {
    const fixture = proofDockerFixture();
    fixture.state.control.drift = fault;
    verify(fixture, 2);
  });
  it.each(["name", "label", "writable"])("never trusts a created reader with changed %s", fault => {
    const fixture = proofDockerFixture();
    fixture.state.control.owned = fault;
    verify(fixture, 2);
    expect(fixture.state.events.some(event => event.input?.includes("identityBefore,identityAfter,report"))).toBe(false);
  });
  it("cleans only the verified own container after an ambiguous create failure", () => {
    const fixture = proofDockerFixture();
    fixture.state.control.createFailure = true;
    verify(fixture, 2);
    expect(Object.keys(fixture.state.created)).toEqual([]);
    expect(fixture.state.events.filter(event => event.args[1] === "rm")).toHaveLength(1);
  });
  it.each(["/app/dist/runner.mjs", "/usr/local/bin/node", "/etc/ld.so.preload"])("rejects runtime layer changes at %s", path => {
    const fixture = proofDockerFixture();
    fixture.state.control.diff = "C " + path;
    verify(fixture, 2);
  });
  it("accepts the exact Docker-generated hosts metadata pair", () => {
    const fixture = proofDockerFixture();
    fixture.state.control.diff = "C /etc\nA /etc/hosts";
    verify(fixture, 0);
  });
  it.each(["C /etc\nC /etc/hosts", "C /etc\nA /etc/hosts\nC /etc/passwd",
    "C /etc\nA /etc/hosts\nA /etc/hosts"])("rejects unsafe /etc changes beside Docker hosts metadata: %s", diff => {
    const fixture = proofDockerFixture();
    fixture.state.control.diff = diff;
    verify(fixture, 2);
  });
  it("rejects unpinned candidate images before starting readers", () => {
    const fixture = proofDockerFixture();
    fixture.state.options.candidateImage = "candidate:latest";
    verify(fixture, 2);
    expect(fixture.state.events.some(event => event.args[1] === "create")).toBe(false);
  });
  it("exercises actual helper CLI through the strict Docker shim", () => {
    const fixture = proofDockerFixture(), before = evidence(fixture);
    fixture.save();
    const result = spawnSync(process.execPath, [HELPER, "--container", fixture.state.options.container,
      "--seed-container", fixture.state.options.seedContainer, "--candidate-image", fixture.state.options.candidateImage,
      "--reader-image", fixture.state.options.readerImage], { encoding: "utf8", env: { ...process.env, ...fixture.environment } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expectReport(JSON.parse(result.stdout), 0, [fixture.sandbox, fixture.source, fixture.alias]);
    expect(fixture.saved().unexpected).toEqual([]);
    retained(fixture, before);
  });
  it.each([
    { offline: false, incompatible: false, missing: false, code: 0 },
    { offline: true, incompatible: true, missing: false, code: 1 },
    { offline: true, incompatible: false, missing: false, code: 2 },
    { offline: false, incompatible: false, missing: true, code: 2 },
  ])("enforces mounts with API offline=$offline blocked=$incompatible missing=$missing", options => {
    const fixture = proofDockerFixture();
    if (options.incompatible) protectedQueue(fixture, fixture.volumeDir);
    const before = evidence(fixture), result = shell(fixture, options.offline, options.missing);
    expect(result.status).toBe(options.code);
    expect(fixture.saved().unexpected).toEqual([]);
    retained(fixture, before);
  });
});
