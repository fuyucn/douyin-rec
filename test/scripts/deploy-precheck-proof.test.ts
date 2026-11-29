import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HELPER, PRECHECK, proofChecker, proofDockerFixture } from "./deploy-precheck-proof-fixtures.js";
import { connection, expectReport, json, liveState, queueRow, snapshot } from "./proof-compatibility-fixtures.js";

type Fixture = ReturnType<typeof proofDockerFixture>;
const check = await proofChecker();
function evidence(f: Fixture) { return { host: snapshot(f.root), volume: snapshot(f.volumeDir) }; }
function retained(f: Fixture, before: ReturnType<typeof evidence>) {
  expect(evidence(f)).toEqual(before);
  expect(statSync(f.source).ino).toBe(statSync(f.alias).ino);
  expect(statSync(f.source).dev).toBe(statSync(f.alias).dev);
}
function verify(f: Fixture, code: 0 | 1 | 2) {
  const before = evidence(f), result = check(f.state.options, f.docker);
  expectReport(result, code, [f.sandbox, f.root, f.volumeDir, f.source, f.alias]);
  retained(f, before);
  expect(f.state.unexpected).toEqual([]);
  for (const event of f.state.events.filter(event => event.args[1] === "rm")) {
    expect(event.args.at(-1)).not.toBe(f.state.container.Id);
    expect(event.args.at(-1)).not.toBe(f.state.seed.Id);
  }
  return result;
}
function protectedQueue(f: Fixture, directory: string) {
  const db = connection(join(directory, "proc-queue.db"));
  db.exec("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  queueRow(db, f);
  db.exec("UPDATE proc_jobs SET inputs='[]'");
  return db;
}
function command(f: Fixture, name: string, body: string) {
  const file = join(f.commands, name);
  writeFileSync(file, "#!/bin/bash\nset -eu\n" + body + "\n");
  chmodSync(file, 0o755);
}
function shell(f: Fixture, offline = false, missingSelector = false) {
  command(f, "df", "printf 'header\\nfixture 1 1 50 1%% /\\n'");
  command(f, "ssh", "case \"\u0024{@: -1}\" in df*) echo 50;; *) exit 97;; esac");
  command(f, "curl", offline ? "exit 7" : String.raw`out=""; previous=""
for argument in "$@"; do
  if [ "$previous" = "-o" ]; then out="$argument"; fi
  previous="$argument"
done
case "$*" in
  *api/tasks*) [ -n "$out" ]; printf '[]' > "$out";;
  *api/proc/active*) printf '{"host":true,"running":{"biliup":0}}\n200';;
  *) exit 97;;
esac`);
  f.save();
  return spawnSync("bash", [PRECHECK, "--node", "local"], { encoding: "utf8", env: {
    ...process.env, ...f.environment, LOCAL_DATA_ROOT: f.root,
    ...(missingSelector ? { DREC_DEPLOY_SEED_CONTAINER: "" } : {}),
  } });
}

describe("Docker deployment proof inventory", () => {
  it("runs actual checkout scanner bytes on mounted SQLite and hidden seed inventory", () => {
    const f = proofDockerFixture();
    verify(f, 0);
    expect(f.state.probes).toBe(2);
    expect(Object.keys(f.state.created)).toEqual([]);
    const readers = f.state.events.filter(event => event.input?.includes("identityBefore,identityAfter,report"));
    expect(readers).toHaveLength(2);
    expect(readers[0].input).toContain("/proc/self/mountinfo");
    const programs = f.state.events.filter(event => event.args[1] === "create");
    expect(programs).toHaveLength(4);
    for (const event of programs) {
      expect(event.args).toEqual(expect.arrayContaining(["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--no-healthcheck"]));
      expect(event.args.join(" ")).not.toContain("type=volume");
    }
    expect(programs.at(-1)!.args.join(" ")).toContain("dst=/output-data,readonly,bind-recursive=readonly");
    expect(programs.at(-1)!.args.join(" ")).not.toContain("dst=/output-data/db,");
  });
  it("blocks incompatible named-volume records despite a clean host seed", () => {
    const f = proofDockerFixture();
    protectedQueue(f, f.volumeDir);
    expect(connection(f.queuePath).prepare("SELECT count(*) AS count FROM proc_jobs").get()).toEqual({ count: 0 });
    verify(f, 1);
  });
  it("reads committed WAL-only records without checkpointing or changing evidence", () => {
    const f = proofDockerFixture(), file = join(f.volumeDir, "proc-queue.db"), db = connection(file);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
    const database = readFileSync(file);
    queueRow(db, f, "done");
    db.exec("UPDATE proc_jobs SET inputs='[]'");
    const wal = readFileSync(file + "-wal");
    expect(wal.length).toBeGreaterThan(0);
    expect(readFileSync(file)).toEqual(database);
    verify(f, 1);
    expect(readFileSync(file)).toEqual(database);
    expect(readFileSync(file + "-wal")).toEqual(wal);
    expect(db.prepare("SELECT state FROM proc_jobs").get()).toEqual({ state: "done" });
  });
  it("scans hidden seed records even with a completion marker and clean named volume", () => {
    const f = proofDockerFixture();
    protectedQueue(f, join(f.root, "db"));
    writeFileSync(join(f.root, "db/.seed-complete"), "complete");
    verify(f, 1);
  });
  it("permits an actually empty hidden seed directory", () => {
    const f = proofDockerFixture();
    rmSync(join(f.root, "db"), { recursive: true });
    mkdirSync(join(f.root, "db"));
    verify(f, 0);
  });
  it.each(["actual", "seed"])("holds incomplete %s seed staging", location => {
    const f = proofDockerFixture();
    mkdirSync(join(location === "actual" ? f.volumeDir : join(f.root, "db"), ".seed-tmp"));
    verify(f, 2);
  });
  it.each(["corrupt", "future", "unmounted"])("holds %s mounted inventory", change => {
    const f = proofDockerFixture();
    if (change === "corrupt") writeFileSync(join(f.volumeDir, "proc-queue.db"), "not sqlite");
    if (change === "future") connection(join(f.volumeDir, "proc-queue.db")).exec("PRAGMA user_version=99");
    if (change === "unmounted") f.state.container.Config.Env.push("DOUYIN_REC_OUTPUT=/external-inventory");
    verify(f, 2);
  });
  it("blocks legacy unbound live proof despite a qualified higher-version candidate", () => {
    const f = proofDockerFixture(), state = liveState(f), path = "/output-data/recordings/retained-source.ts";
    state.parts[0].spoolPath = path;
    state.pending.spoolPath = path;
    json(join(f.root, "recordings/live-pump-legacy.state.json"), state);
    f.state.candidate = { ...(f.state.candidate as object), version: "999.999.999" };
    verify(f, 1);
  });
  it.each([null, {}, { proofCompatibility: { schema: 99, families: {} } }])("holds unknown candidate capability %#", candidate => {
    const f = proofDockerFixture();
    f.state.candidate = candidate;
    verify(f, 2);
  });
  it("supports the exact inherited official Node entrypoint", () => {
    const f = proofDockerFixture(), current = f.state.container;
    current.Path = "/usr/local/bin/docker-entrypoint.sh";
    current.Args.unshift("node");
    current.Config.Entrypoint = [current.Path];
    current.Config.Cmd = [...current.Args];
    verify(f, 0);
  });
  it.each(["stopped", "entrypoint", "seed-project", "seed-source", "seed-volume", "seed-running", "nested", "volume-source", "reader-volume", "state", "tmpfs"])("holds invalid %s configuration", change => {
    const f = proofDockerFixture(), current = f.state.container;
    if (change === "stopped") current.State = { Running: false, Paused: false, Restarting: false, Dead: false, Status: "exited", Pid: 0 };
    if (change === "entrypoint") { current.Path = "docker-entrypoint.sh"; current.Config.Entrypoint = [current.Path]; current.Config.Cmd = ["different"]; }
    if (change === "seed-project") f.state.seed.Config.Labels["com.docker.compose.project"] = "another-project";
    if (change === "seed-source") f.state.seed.Mounts[0].Destination = "/from";
    if (change === "seed-volume") f.state.seed.Mounts[1].Name = "another-volume";
    if (change === "seed-running") f.state.seed.State = { Running: true, Paused: false, Restarting: false, Dead: false, Pid: 7, Status: "running" };
    if (change === "nested") current.Mounts.push({ Type: "bind", Source: f.commands, Destination: "/output-data/recordings/nested", RW: false, Propagation: "rprivate" });
    if (change === "volume-source") f.state.volume.Mountpoint = f.commands;
    if (change === "reader-volume") f.state.images[f.state.options.readerImage].Config.Volumes = { "/output-data": {} };
    if (change === "state") delete current.State.Paused;
    if (change === "tmpfs") current.HostConfig.Tmpfs = [];
    verify(f, 2);
  });
  it.each(["NODE_V8_COVERAGE=/output-data/coverage", "NODE_OPTIONS=--require=wrapper", "PATH=/wrappers:/usr/bin", "DOUYIN_REC_OUTPUT=", "DOUYIN_REC_UNKNOWN=/elsewhere"])("rejects unsafe environment %s before readers", entry => {
    const f = proofDockerFixture();
    if (entry.startsWith("PATH=")) f.state.container.Config.Env = f.state.container.Config.Env.filter(value => !value.startsWith("PATH="));
    f.state.container.Config.Env.push(entry);
    verify(f, 2);
    expect(f.state.events.some(event => event.args[1] === "start")).toBe(false);
  });
  it.each(["privileged", "SYS_ADMIN", "ALL", "host-pid", "propagation"])("rejects %s namespace mutation capability", change => {
    const f = proofDockerFixture();
    if (change === "privileged") f.state.container.HostConfig.Privileged = true;
    if (change === "SYS_ADMIN" || change === "ALL") f.state.container.HostConfig.CapAdd = [change];
    if (change === "host-pid") f.state.container.HostConfig.PidMode = "host";
    if (change === "propagation") f.state.container.Mounts[0].Propagation = "rshared";
    verify(f, 2);
  });
  it.each(["argv", "environment", "exe", "root", "cwd", "capabilities", "child", "missing", "shared"])("validates actual target /proc %s independently of inspect", fault => {
    const f = proofDockerFixture();
    f.state.control.proc = fault;
    verify(f, 2);
    expect(f.state.probes).toBe(1);
    expect(f.state.events.some(event => event.args[1] === "start")).toBe(false);
  });
  it.each(["child", "missing", "shared"])("rejects actual reader %s mountinfo", fault => {
    const f = proofDockerFixture();
    f.state.control.readerMounts = fault;
    verify(f, 2);
  });
  it.each(["empty", "malformed", "envelope", "schema", "status", "identity", "reader-object", "counts", "extra", "exit"])("rejects %s report without trusting bare zero", fault => {
    const f = proofDockerFixture();
    f.state.control.report = fault;
    verify(f, 2);
  });
  it.each(["engine", "environment", "namespace"])("holds %s drift across the scan", fault => {
    const f = proofDockerFixture();
    f.state.control.drift = fault;
    verify(f, 2);
  });
  it.each(["name", "label", "writable"])("never trusts a created reader with changed %s", fault => {
    const f = proofDockerFixture();
    f.state.control.owned = fault;
    verify(f, 2);
    expect(f.state.events.some(event => event.input?.includes("identityBefore,identityAfter,report"))).toBe(false);
  });
  it("cleans only the verified own container after an ambiguous create failure", () => {
    const f = proofDockerFixture();
    f.state.control.createFailure = true;
    verify(f, 2);
    expect(Object.keys(f.state.created)).toEqual([]);
    expect(f.state.events.filter(event => event.args[1] === "rm")).toHaveLength(1);
  });
  it.each(["/app/dist/runner.mjs", "/usr/local/bin/node", "/etc/ld.so.preload"])("rejects runtime layer changes at %s", path => {
    const f = proofDockerFixture();
    f.state.control.diff = "C " + path;
    verify(f, 2);
  });
  it("rejects unpinned candidate images before starting readers", () => {
    const f = proofDockerFixture();
    f.state.options.candidateImage = "candidate:latest";
    verify(f, 2);
    expect(f.state.events.some(event => event.args[1] === "create")).toBe(false);
  });
  it("exercises actual helper CLI through the strict Docker shim", () => {
    const f = proofDockerFixture(), before = evidence(f);
    f.save();
    const result = spawnSync(process.execPath, [HELPER, "--container", f.state.options.container,
      "--seed-container", f.state.options.seedContainer, "--candidate-image", f.state.options.candidateImage,
      "--reader-image", f.state.options.readerImage], { encoding: "utf8", env: { ...process.env, ...f.environment } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expectReport(JSON.parse(result.stdout), 0, [f.sandbox, f.source, f.alias]);
    expect(f.saved().unexpected).toEqual([]);
    retained(f, before);
  });
  it.each([
    { offline: false, incompatible: false, missing: false, code: 0 },
    { offline: true, incompatible: true, missing: false, code: 1 },
    { offline: true, incompatible: false, missing: false, code: 2 },
    { offline: false, incompatible: false, missing: true, code: 2 },
  ])("enforces mounts with API offline=$offline blocked=$incompatible missing=$missing", options => {
    const f = proofDockerFixture();
    if (options.incompatible) protectedQueue(f, f.volumeDir);
    const before = evidence(f), result = shell(f, options.offline, options.missing);
    expect(result.status).toBe(options.code);
    expect(f.saved().unexpected).toEqual([]);
    retained(f, before);
  });
});
