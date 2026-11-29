import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connection, fixture as proofFixture, liveState, snapshot, topology, writeLive, SCANNER } from "./proof-compatibility-fixtures.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/install-worker.sh", import.meta.url));
const HELPER = fileURLToPath(new URL("../../scripts/install-worker-proof.mjs", import.meta.url));
const CAPABILITIES = fileURLToPath(new URL("../../scripts/proof-reader-capabilities.json", import.meta.url));
const FLAGS = [{ label: "default", args: [] }, { label: "force", args: ["--force"] },
  { label: "no-start", args: ["--no-start"] }, { label: "force + no-start", args: ["--force", "--no-start"] }];
const VERSION = "1.2.3";
const LOOPBACK = ["127", "0", "0", "1"].join(".");
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
function literalHex(source: string, name: string, length: number): string {
  const assignment = new RegExp('^' + name + '=((?:"[a-f0-9]+")+)\\r?$', "m").exec(source);
  expect(assignment, name + " must contain only adjacent quoted hex literals").not.toBeNull();
  const value = assignment![1]!.match(/"[a-f0-9]+"/g)!.map(chunk => chunk.slice(1, -1)).join("");
  expect(value).toHaveLength(length);
  return value;
}
interface Control {
  running?: boolean; fresh?: boolean; reloaded?: boolean; damageAfter?: boolean; injectCreated?: boolean;
  missingProperty?: string; managerEnvironment?: string; environment?: string; protoAfter?: boolean; externalAfter?: string;
  report?: "empty" | "malformed" | "wrong-phase" | "exit-mismatch"; scannerTampered?: boolean;
}
interface Event {
  name: string; args?: string[]; phase?: string; status?: number; receipt?: Record<string, unknown>;
}

function retainedData() {
  const original = proofFixture();
  const data = Object.fromEntries(Object.entries(original).map(([name, value]) => [name, realpathSync(value)])) as typeof original;
  topology(data.root);
  const database = connection(data.dbPath);
  database.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
  const checkpoint = readFileSync(data.dbPath);
  database.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run("installer-proof-fixture", "retained");
  expect(readFileSync(data.dbPath)).toEqual(checkpoint);
  expect(statSync(data.dbPath + "-wal").size).toBeGreaterThan(32);
  const state = liveState(data);
  const account = { targetId: "bilibili-upos", accountHash: "a".repeat(64) };
  writeLive(data, { ...state, submissionAccount: account,
    parts: state.parts.map(part => ({ ...part, submissionAccount: account })),
    pending: { ...state.pending, submissionAccount: account } });
  for (const folder of ["dist", "bin"]) mkdirSync(join(data.root, folder));
  writeFileSync(join(data.root, "dist/douyin-rec.mjs"), "export const originalRuntime = true;\n");
  writeFileSync(join(data.root, "bin/mesio"), "original-mesio\n");
  return data;
}

function fixture(control: Control = {}) {
  const data = retainedData();
  const sandbox = data.sandbox;
  const bin = join(sandbox, "commands"), temporary = join(sandbox, "tmp"), payload = join(sandbox, "payload");
  const etc = join(sandbox, "etc"), envFile = join(etc, "proof-fixture.env");
  const unitFile = join(etc, "systemd/system/proof-fixture.service");
  const settings = join(sandbox, "control.json"), events = join(sandbox, "events.jsonl");
  const root = control.fresh ? join(sandbox, "new-data") : data.root;
  for (const folder of [bin, temporary, dirname(unitFile), join(payload, "packages/base/dist"),
    join(payload, "packages/base/bin"), join(payload, "packages/base/scripts"), join(payload, "packages/web/dist")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(settings, JSON.stringify(control)); writeFileSync(events, "");
  writeFileSync(envFile, "DOUYIN_REC_ROOT=" + data.root + "\n");
  writeFileSync(unitFile, "[Service]\nWorkingDirectory=" + data.root + "\nEnvironmentFile=" + envFile
    + "\nExecStart=" + join(bin, "node") + " " + join(data.root, "dist/douyin-rec.mjs") + " task serve\n");
  const source = readFileSync(SCRIPT, "utf8");
  const replacements = [
    ['ENV_FILE="/etc/${SERVICE}.env"', 'ENV_FILE="' + etc + '/${SERVICE}.env"'],
    ['UNIT_FILE="/etc/systemd/system/${SERVICE}.service"', 'UNIT_FILE="' + dirname(unitFile) + '/${SERVICE}.service"'],
  ];
  let isolated = source;
  for (const [before, after] of replacements) {
    expect(isolated.split(before!).length).toBe(2); isolated = isolated.replace(before!, after!);
  }
  const installer = join(sandbox, "install-worker.sh"); writeFileSync(installer, isolated);
  const scannerPin = literalHex(source, "PROOF_SCANNER_SHA256", 64);
  const helperPin = literalHex(source, "PROOF_HELPER_SHA256", 64);
  const scannerRef = literalHex(source, "PROOF_SCANNER_REF", 40);
  expect(scannerRef).toBe("b4a61e78794b43a862a6" + "f7b53238fcae5970" + "122a");
  expect(hash(readFileSync(SCANNER))).toBe(scannerPin); expect(hash(readFileSync(HELPER))).toBe(helperPin);
  const common = `const fs = require("node:fs"); const child = require("node:child_process");
const sandbox = ${JSON.stringify(sandbox)}, settings = ${JSON.stringify(settings)}, events = ${JSON.stringify(events)};
const envFile = ${JSON.stringify(envFile)}, unitFile = ${JSON.stringify(unitFile)}, installRoot = ${JSON.stringify(root)};
const unboundState = ${JSON.stringify(liveState(data))};
const args = process.argv.slice(2), config = JSON.parse(fs.readFileSync(settings, "utf8"));
const event = (name, detail = {}) => fs.appendFileSync(events, JSON.stringify({ name, ...detail }) + "\\n");
const confined = value => { if (!value.startsWith(sandbox + "/")) { event("unexpected-command", { value }); process.exit(97); } };
`;
  const command = (name: string, body: string) => writeFileSync(join(bin, name), "#!" + process.execPath + "\n" + common + body + "\n", { mode: 0o755 });
  command("systemctl", String.raw`
event("systemctl", { args });
if (args[0] === "show-environment") { process.stdout.write(config.managerEnvironment || "LANG=C\n"); }
else if (args[0] === "daemon-reload") {
  config.reloaded = true; fs.writeFileSync(settings, JSON.stringify(config));
  if (config.damageAfter) fs.writeFileSync(installRoot + "/dist/douyin-rec.mjs", "changed-after-reload\n");
  if (config.protoAfter) fs.writeFileSync(installRoot + "/__proto__", "retained-unexpected-entry\n");
  if (config.externalAfter) { confined(config.externalAfter); fs.writeFileSync(config.externalAfter, JSON.stringify(unboundState)); }
} else if (args[0] === "enable" || args[0] === "restart") {}
else if (args[0] === "show" && args.includes("--value")) {
  process.stdout.write(${JSON.stringify(data.root)} + "\n");
} else if (args[0] === "show") {
  const request = args.find(value => value.startsWith("--property=")); if (!request) process.exit(97);
  const missing = config.fresh && !config.reloaded, unit = fs.readFileSync(unitFile, "utf8");
  const cwd = /^WorkingDirectory=(.*)$/m.exec(unit)[1], exec = /^ExecStart=(.*)$/m.exec(unit)[1];
  const no = new Set(["PrivateMounts", "PrivateTmp", "PrivateUsers", "DynamicUser", "ProtectHome", "ProtectSystem"]);
  const values = { LoadState: missing ? "not-found" : "loaded", ActiveState: config.running ? "active" : "inactive",
    SubState: config.running ? "running" : "dead", MainPID: config.running ? "42" : "0", ControlPID: "0", Job: "0",
    NeedDaemonReload: "no", WorkingDirectory: missing ? "" : cwd,
    Environment: missing ? "" : (config.environment || ""), EnvironmentFiles: missing ? "" : envFile + " (ignore_errors=no)",
    ExecStart: missing ? "" : "{ path=" + exec.split(" ")[0] + " ; argv[]=" + exec + " ; ignore_errors=no ; pid=0 ; }" };
  for (const key of request.slice("--property=".length).split(",")) {
    if (key !== config.missingProperty) process.stdout.write(key + "=" + (values[key] ?? (no.has(key) ? "no" : "")) + "\n");
  }
} else process.exit(97);
`);
  command("node", String.raw`
if (args[0] === "-e" && args[1].includes('require("node:http")')) { event("api-unavailable"); process.exit(1); }
if (args[0] === "-e" && !args[1].includes("JSON.parse(process.argv[1])")) { event("unexpected-command", { args }); process.exit(97); }
if (args[0].endsWith("/install-worker-proof.mjs")) {
  const phase = args[1]; event("guard", { phase, args });
  if (config.injectCreated && phase === "created") fs.writeFileSync(installRoot + "/unexpected.json", "{}");
  const result = child.spawnSync(${JSON.stringify(process.execPath)}, args, { encoding: "utf8", env: process.env });
  const receipt = fs.existsSync(args[6]) ? JSON.parse(fs.readFileSync(args[6], "utf8")) : undefined;
  event("guard-result", { phase, status: result.status, receipt }); process.stderr.write(result.stderr || "");
  if (result.status === 0 && phase === "before" && config.report) {
    if (config.report === "malformed") process.stdout.write("{\n");
    if (config.report === "wrong-phase") process.stdout.write(result.stdout.replace('"before"', '"after"'));
    if (config.report === "exit-mismatch") { process.stdout.write(result.stdout); process.exit(2); }
    process.exit(0);
  }
  process.stdout.write(result.stdout || ""); process.exit(result.status ?? 97);
}
const result = child.spawnSync(${JSON.stringify(process.execPath)}, args, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 97);
`);
  command("curl", String.raw`
event("curl", { args });
const output = args.indexOf("-o"), url = args.find(value => value.startsWith("https://") || value.startsWith("http://"));
if (url && url.endsWith("/api/version") && output < 0) process.stdout.write(JSON.stringify({ version: ${JSON.stringify(VERSION)} }));
else if (url && url.endsWith(${JSON.stringify("/" + scannerRef + "/scripts/proof-compatibility.mjs")}) && output >= 0) {
  confined(args[output + 1]); fs.copyFileSync(${JSON.stringify(SCANNER)}, args[output + 1]);
  if (config.scannerTampered) fs.appendFileSync(args[output + 1], "\n ");
} else { event("unexpected-command", { args }); process.exit(97); }
`);
  command("id", 'if (args[0] === "-u") process.stdout.write("0\\n"); else if (args[0] === "-gn") process.stdout.write("fixture\\n");');
  command("uname", 'process.stdout.write(args[0] === "-s" ? "Linux\\n" : "x86_64\\n");');
  for (const name of ["chown", "chmod"]) command(name, 'for (const value of args) if (value.startsWith("/")) confined(value); event("' + name + '", { args });');
  command("sleep", 'event("sleep", { args });');
  command("mktemp", 'if (args.length !== 1 || args[0] !== "-d") process.exit(97); process.stdout.write(fs.mkdtempSync(sandbox + "/tmp/install-") + String.fromCharCode(10));');
  for (const name of ["ffmpeg", "ffprobe", "rsync", "wget", "systemd-run", "sudo", "install"]) command(name, 'event("unexpected-command", { args }); process.exit(97);');
  writeFileSync(join(payload, "VERSION"), VERSION + "\n"); copyFileSync(CAPABILITIES, join(payload, "manifest.json"));
  copyFileSync(HELPER, join(payload, "packages/base/scripts/install-worker-proof.mjs"));
  writeFileSync(join(payload, "packages/base/dist/douyin-rec.mjs"), "export const candidateRuntime = true;\n");
  writeFileSync(join(payload, "packages/base/bin/mesio"), "#!/bin/sh\nprintf 'offline mesio\\n'\n", { mode: 0o755 });
  writeFileSync(join(payload, "packages/web/dist/index.html"), "<main>Offline installer fixture</main>\n");
  return { data, sandbox, bin, temporary, payload, etc, envFile, unitFile, settings, events, root, installer,
    archive: join(sandbox, "worker.tar.gz"), control };
}
type Fixture = ReturnType<typeof fixture>;

function trace(context: Fixture): Event[] {
  return readFileSync(context.events, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Event);
}
function preserved(context: Fixture) {
  return ["db", "recordings", "stage"].map(folder => snapshot(join(context.data.root, folder)))
    .concat([snapshot(join(context.data.root, "config/proof-topology.json"))]);
}
function invoke(context: Fixture, flags: string[] = [], root = context.root) {
  const sources = [SCRIPT, HELPER, SCANNER, CAPABILITIES].map(file => snapshot(file));
  const inputs = snapshot(context.payload), evidence = preserved(context);
  const archive = spawnSync("tar", ["-czf", context.archive, "-C", context.payload, "."], { encoding: "utf8" });
  expect(archive.error).toBeUndefined(); expect(archive.status, archive.stderr).toBe(0);
  const archiveBefore = snapshot(context.archive);
  const result = spawnSync("/bin/sh", [context.installer, "--root", root, "--archive", context.archive,
    "--service", "proof-fixture", "--user", "fixture", "--packages", "base,web", "--role", "worker",
    "--tunnel", "none", "--host", LOOPBACK, "--port", "1", ...flags], {
    cwd: context.sandbox, encoding: "utf8", timeout: 30_000,
    env: { PATH: context.bin + ":" + dirname(process.execPath) + ":/usr/bin:/bin", HOME: context.sandbox,
      TMPDIR: context.temporary, LC_ALL: "C" },
  });
  expect(result.error).toBeUndefined(); expect(result.signal).toBeNull();
  expect([SCRIPT, HELPER, SCANNER, CAPABILITIES].map(file => snapshot(file))).toEqual(sources);
  expect(snapshot(context.payload)).toEqual(inputs); expect(snapshot(context.archive)).toEqual(archiveBefore);
  expect(preserved(context)).toEqual(evidence); expect(statSync(context.data.source).ino).toBe(statSync(context.data.alias).ino);
  expect(trace(context).filter(event => event.name === "unexpected-command")).toEqual([]);
  return result;
}
function noActivation(context: Fixture) {
  expect(trace(context).filter(event => event.name === "systemctl" && ["enable", "restart"].includes(event.args![0]!))).toEqual([]);
}
function unchangedBefore(context: Fixture, flags: string[], reason: string, root = context.root) {
  const before = [snapshot(context.data.root), snapshot(context.etc)];
  const proposed = existsSync(root) ? snapshot(root) : undefined;
  const result = invoke(context, flags, root);
  expect(result.status).toBe(1); expect(result.stderr).toContain(reason);
  expect([snapshot(context.data.root), snapshot(context.etc)]).toEqual(before);
  expect(existsSync(root) ? snapshot(root) : undefined).toEqual(proposed); noActivation(context);
  expect(trace(context).filter(event => event.name === "systemctl" && event.args![0] === "daemon-reload")).toEqual([]);
}

describe("managed installer proof transaction", () => {
  it.each(FLAGS)("refuses incompatible inventory before replacement: $label", ({ args: flags }) => {
    const context = fixture(); writeLive(context.data);
    unchangedBefore(context, flags, "incompatible-protected-records");
    expect(trace(context).filter(event => event.name === "guard").map(event => event.phase)).toEqual(["before"]);
  });

  it.each(FLAGS)("rechecks after replacement before activation: $label", ({ args: flags }) => {
    const context = fixture({ damageAfter: true });
    const result = invoke(context, flags);
    expect(result.status).toBe(1); expect(result.stderr).toContain("unknown-installed-assets");
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 0], ["after", 2]]);
    expect(readFileSync(join(context.root, "dist/douyin-rec.mjs"), "utf8")).toBe("changed-after-reload\n");
    expect(readFileSync(join(context.root, "manifest.json"))).toEqual(readFileSync(CAPABILITIES)); noActivation(context);
  });

  it.each(FLAGS)("holds a running service with no reachable API: $label", ({ args: flags }) => {
    const context = fixture({ running: true }); unchangedBefore(context, flags, "unknown-service-not-stopped");
  });

  it.each([false, true])("installs compatible stopped inventory, no-start=%s, using all real guard phases", noStart => {
    const context = fixture(); const result = invoke(context, noStart ? ["--no-start"] : []);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const events = trace(context);
    expect(events.filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 0], ["after", 0]]);
    for (const event of events.filter(event => event.name === "guard")) expect(event.args).toHaveLength(11);
    const created = events.find(event => event.name === "guard-result" && event.phase === "created")!, info = statSync(context.root);
    expect(created.receipt!.installedRoot).toEqual({ path: context.root, dev: info.dev, ino: info.ino, directory: true });
    expect(readFileSync(join(context.root, "dist/douyin-rec.mjs"))).toEqual(readFileSync(join(context.payload, "packages/base/dist/douyin-rec.mjs")));
    expect(readFileSync(context.envFile, "utf8")).toContain("DOUYIN_REC_ROOT=" + context.root + "\n");
    expect(readFileSync(context.unitFile, "utf8")).toContain("ExecStart=" + join(context.bin, "node") + " " + join(context.root, "dist/douyin-rec.mjs") + " task serve");
    const activation = events.filter(event => event.name === "systemctl" && ["enable", "restart"].includes(event.args![0]!));
    expect(activation.map(event => event.args![0])).toEqual(noStart ? [] : ["enable", "restart"]);
    if (!noStart) expect(events.indexOf(activation[0]!)).toBeGreaterThan(events.findIndex(event => event.name === "guard-result" && event.phase === "after"));
  });

  it("installs a genuinely fresh root without topology but never starts with no-start", () => {
    const context = fixture({ fresh: true }); expect(existsSync(context.root)).toBe(false);
    const result = invoke(context, ["--no-start"]); expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 0], ["after", 0]]);
    expect(existsSync(join(context.root, "config/proof-topology.json"))).toBe(false);
    expect(readFileSync(join(context.root, "manifest.json"))).toEqual(readFileSync(CAPABILITIES)); noActivation(context);
  });

  it("refuses unexpected fresh-root inventory at created before replacing assets", () => {
    const context = fixture({ fresh: true, injectCreated: true }); const result = invoke(context, ["--force", "--no-start"]);
    expect(result.status).toBe(1); expect(result.stderr).toContain("unknown-bootstrap-inventory");
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 2]]);
    expect(existsSync(join(context.root, "dist"))).toBe(false);
    expect(readFileSync(join(context.root, "unexpected.json"), "utf8")).toBe("{}"); noActivation(context);
  });

  it.each(["old", "proposed"])("checks incompatible %s root independently before replacement", badRoot => {
    const context = fixture(), proposed = retainedData(); writeLive(badRoot === "old" ? context.data : proposed);
    const before = snapshot(proposed.root);
    unchangedBefore(context, ["--force", "--no-start"], "incompatible-protected-records", proposed.root);
    expect(snapshot(proposed.root)).toEqual(before);
  });

  it.each(["missing-property", "manager-selector", "missing-external-root"])("holds ambiguous inventory: %s", kind => {
    const context = fixture(kind === "missing-property" ? { missingProperty: "ControlPID" }
      : kind === "manager-selector" ? { managerEnvironment: "DOUYIN_REC_ROOT=/untrusted-root\n" } : {});
    if (kind === "missing-external-root") topology(context.root, [join(context.sandbox, "missing-mount")]);
    unchangedBefore(context, ["--force", "--no-start"], kind === "missing-property" ? "unknown-service-properties"
      : kind === "manager-selector" ? "unknown-manager-environment" : "unknown-proof-inventory");
  });

  it.each(["empty", "malformed", "wrong-phase", "exit-mismatch"] as const)("rejects %s guard output instead of trusting exit zero", report => {
    const context = fixture({ report });
    unchangedBefore(context, ["--no-start"], report === "exit-mismatch" ? "Proof compatibility refused before" : "Unknown proof guard report");
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status])).toEqual([["before", 0]]);
  });

  it.each(["helper", "scanner"])("retains literal trust checks for a changed %s", target => {
    const context = fixture({ scannerTampered: target === "scanner" });
    if (target === "helper") writeFileSync(join(context.payload, "packages/base/scripts/install-worker-proof.mjs"), readFileSync(HELPER, "utf8") + "\n ");
    unchangedBefore(context, ["--force", "--no-start"], target === "helper" ? "Missing or untrusted managed proof guard" : "Proof guard identity changed");
    expect(trace(context).filter(event => event.name === "guard")).toEqual([]);
  });

  it.each(["database", "output", "hub-json"])("refuses a fresh same-root service with explicit %s inventory before bootstrap", selector => {
    const context = fixture(), root = join(context.sandbox, "empty-effective-root");
    const selected = selector === "database" ? "DOUYIN_REC_DB=" + context.data.dbPath
      : selector === "output" ? "DOUYIN_REC_OUTPUT=" + dirname(context.data.source) : "DOUYIN_REC_HUB_CONFIG_JSON={}";
    writeFileSync(context.envFile, "DOUYIN_REC_ROOT=" + root + "\n" + selected + "\n");
    writeFileSync(context.unitFile, readFileSync(context.unitFile, "utf8").replaceAll(context.data.root, root));
    unchangedBefore(context, ["--force", "--no-start"], "unknown-bootstrap-external-inventory", root);
    expect(trace(context).filter(event => event.name === "guard").map(event => event.phase)).toEqual(["before"]);
    expect(existsSync(root)).toBe(false);
  });

  it("rejects an explicit empty topology selector instead of treating it as absent", () => {
    const context = fixture();
    writeFileSync(context.envFile, readFileSync(context.envFile, "utf8") + "DOUYIN_REC_OUTPUT=\n");
    unchangedBefore(context, ["--force", "--no-start"], "unknown-environment");
  });

  it("refuses a loaded service pointing at a script outside its working-directory bundle", () => {
    const context = fixture(), alternate = join(context.sandbox, "alternate.mjs");
    writeFileSync(alternate, "export const alternateRuntime = true;\n");
    writeFileSync(context.unitFile, readFileSync(context.unitFile, "utf8").replace(join(context.root, "dist/douyin-rec.mjs"), alternate));
    const before = snapshot(alternate);
    unchangedBefore(context, ["--force", "--no-start"], "unknown-service-command"); expect(snapshot(alternate)).toEqual(before);
  });

  it("detects a literal __proto__ file added after created before starting a fresh installation", () => {
    const context = fixture({ fresh: true, protoAfter: true }), result = invoke(context);
    expect(result.status).toBe(1); expect(result.stderr).toContain("unknown-bootstrap-inventory");
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 0], ["after", 2]]);
    expect(readFileSync(join(context.root, "__proto__"), "utf8")).toBe("retained-unexpected-entry\n"); noActivation(context);
  });

  it("rescans a different old root and its external inventory after fresh-root replacement", () => {
    const context = fixture(), output = join(context.sandbox, "external-recordings"), root = join(context.sandbox, "fresh-proposed-root");
    mkdirSync(output);
    const source = join(output, "retained-source.ts"), alias = join(output, "retained-alias.ts");
    linkSync(context.data.source, source); linkSync(source, alias);
    topology(context.data.root, [output]);
    const late = join(output, "live-pump-late.state.json");
    writeFileSync(context.settings, JSON.stringify({ externalAfter: late }));
    writeFileSync(context.envFile, readFileSync(context.envFile, "utf8") + "DOUYIN_REC_OUTPUT=" + output + "\n");
    const externalDb = snapshot(dirname(context.data.dbPath)), retained = [snapshot(source), snapshot(alias)];
    const result = invoke(context, ["--force"], root);
    expect(result.status).toBe(1); expect(result.stderr).toContain("incompatible-protected-records");
    expect(trace(context).filter(event => event.name === "guard-result").map(event => [event.phase, event.status]))
      .toEqual([["before", 0], ["created", 0], ["after", 1]]);
    expect(JSON.parse(readFileSync(late, "utf8"))).toEqual(liveState(context.data));
    expect(snapshot(dirname(context.data.dbPath))).toEqual(externalDb);
    expect([snapshot(source), snapshot(alias)]).toEqual(retained); noActivation(context);
  });
});
