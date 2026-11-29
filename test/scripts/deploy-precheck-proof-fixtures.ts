import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { fixture, json, SCANNER } from "./proof-compatibility-fixtures.js";

export const HELPER = fileURLToPath(new URL("../../scripts/deploy-precheck-proof.mjs", import.meta.url));
export const PRECHECK = fileURLToPath(new URL("../../scripts/deploy-precheck.sh", import.meta.url));
const CAPABILITIES = fileURLToPath(new URL("../../scripts/proof-reader-capabilities.json", import.meta.url));
export interface Reply { status: number | null; stdout: string; error?: unknown; signal?: string | null }
export interface Mount { Type: string; Source: string; Destination: string; RW: boolean; Name?: string; Propagation?: string }
export interface Container {
  Id: string; Name: string; Image: string; Path: string; Args: string[]; Mounts: Mount[];
  Config: { WorkingDir: string; Env: string[]; Labels: Record<string, string>; Entrypoint?: string[]; Cmd?: string[] };
  State: Record<string, unknown>; HostConfig: Record<string, unknown>;
}
export interface Created {
  Id: string; Name: string; Image: string; Config: { Labels: Record<string, string> }; Mounts: Mount[];
  args: string[]; inspected: boolean;
}
export interface DockerState {
  container: Container; seed: Container; volume: Record<string, unknown>;
  images: Record<string, { Id: string; Config: { Env: string[]; Volumes: Record<string, unknown> } }>;
  options: { container: string; seedContainer: string; candidateImage: string; readerImage: string };
  candidate: unknown; created: Record<string, Created>; sequence: number; probes: number; infos: number;
  control: Record<string, string | boolean>; events: { args: string[]; input?: string }[]; unexpected: string[];
}
type Execute = (input: string, mounts: Mount[], args: string[]) => Reply;
type Respond = (state: DockerState, args: string[], input: string | undefined, execute: Execute, trusted: string) => Reply;

const PRELOAD = String.raw`const fs = require("node:fs");
const path = require("node:path");
const sqlite = require("node:sqlite");
const original = Object.fromEntries(["readFileSync", "readdirSync", "lstatSync", "existsSync", "realpathSync"].map(name => [name, fs[name]]));
const mounts = JSON.parse(process.env.DREC_FIXTURE_MOUNTS).sort((left, right) => right.Destination.length - left.Destination.length);
const container = JSON.parse(process.env.DREC_FIXTURE_CONTAINER);
const control = JSON.parse(process.env.DREC_FIXTURE_CONTROL);
function proc(value) {
  const entrypoint = ["docker-entrypoint.sh", "/usr/local/bin/docker-entrypoint.sh"].includes(container.Path);
  const argv = entrypoint ? container.Args : [container.Path, ...container.Args];
  if (value === "/proc/1/cmdline") return (control.proc === "argv" ? ["node", "other.mjs"] : argv).join("\0") + "\0";
  if (value === "/proc/1/environ") return [...container.Config.Env, ...(control.proc === "environment" ? ["NODE_V8_COVERAGE=/output-data/coverage"] : [])].join("\0") + "\0";
  if (value === "/proc/1/status") return "Name:\tnode\nCapEff:\t" + (control.proc === "capabilities" ? (1n << 21n).toString(16) : "0") + "\n";
  if (value === "/proc/1/mountinfo" || value === "/proc/self/mountinfo") {
    const target = value === "/proc/1/mountinfo", mode = target ? control.proc : control.readerMounts;
    const points = mounts.map(mount => mount.Destination);
    if (mode === "child") points.push("/output-data/recordings/private-child");
    if (mode === "missing") points.pop();
    return ["1 0 0:1 / / rw - overlay overlay rw", ...points.map((point, index) =>
      (index + 2) + " 1 0:2 / " + point + " rw" + (mode === "shared" ? " shared:7" : "") + " - ext4 fixture rw")].join("\n") + "\n";
  }
}
function selected(value) { return typeof value === "string" && mounts.find(mount => value === mount.Destination || value.startsWith(mount.Destination + "/")); }
function mapped(value) { const mount = selected(value); return mount ? mount.Source + value.slice(mount.Destination.length) : value; }
for (const name of ["readFileSync", "readdirSync", "lstatSync", "existsSync"]) fs[name] = function(value, ...args) {
  const simulated = name === "readFileSync" ? proc(value) : undefined;
  return simulated === undefined ? original[name](mapped(value), ...args) : args[0] === "utf8" ? simulated : Buffer.from(simulated);
};
fs.realpathSync = function(value, ...args) {
  if (value === "/proc/1/exe") return control.proc === "exe" ? "/untrusted/node" : "/usr/local/bin/node";
  if (value === "/usr/local/bin/node" || value === "node") return "/usr/local/bin/node";
  if (value === "/proc/1/root") return control.proc === "root" ? "/private-root" : "/";
  if (value === "/proc/1/cwd") return control.proc === "cwd" ? "/other" : container.Config.WorkingDir;
  const result = original.realpathSync(mapped(value), ...args), mount = selected(value);
  if (!mount) return result;
  const root = original.realpathSync(mount.Source);
  return result === root || result.startsWith(root + path.sep) ? mount.Destination + result.slice(root.length) : result;
};
fs.realpathSync.native = original.realpathSync.native;
const OriginalDatabase = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends OriginalDatabase { constructor(file, ...args) { super(mapped(file), ...args); } };
require("node:module").syncBuiltinESMExports();
`;

const MODEL = String.raw`function respond(state, args, input, execute, trusted) {
  state.events.push({args: [...args], ...(input === undefined ? {} : {input})});
  const reply = value => ({status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value)});
  const exact = expected => JSON.stringify(args) === JSON.stringify(expected);
  const fail = message => { state.unexpected.push(message + ": " + JSON.stringify(args)); throw new Error(message); };
  if (exact(["info", "--format", "{{json .ID}}"])) {
    state.infos++;
    if (state.control.drift === "environment" && state.infos === 2) state.container.Config.Env.push("DOUYIN_REC_OUTPUT=/outside");
    return reply(JSON.stringify(state.control.drift === "engine" && state.infos === 2 ? "changed-engine" : "fixture-engine"));
  }
  if (args.length === 4 && args[1] === "inspect" && args[2] === "--") {
    const kind = args[0], name = args[3];
    if (kind === "container") {
      if ([state.options.container, state.container.Id].includes(name)) return reply([state.container]);
      if ([state.options.seedContainer, state.seed.Id].includes(name)) return reply([state.seed]);
      const created = state.created[name];
      if (!created) return {status: 1, stdout: ""};
      created.inspected = true;
      const value = JSON.parse(JSON.stringify(created));
      if (state.control.owned === "label") value.Config.Labels["drec-proof-run"] = "different-owner";
      if (state.control.owned === "name") value.Name = "/different-reader";
      if (state.control.owned === "writable" && value.Mounts.length) value.Mounts[0].RW = true;
      return reply([value]);
    }
    if (kind === "image" && state.images[name]) return reply([state.images[name]]);
    if (kind === "volume" && name === state.volume.Name) return reply([state.volume]);
    return {status: 1, stdout: ""};
  }
  if (exact(["container", "diff", state.container.Id])) return reply(state.control.diff || "");
  if (exact(["container", "exec", "--interactive", state.container.Id, "/usr/local/bin/node", "--input-type=module", "-"])) {
    if (!input || !input.startsWith("import { lstatSync, realpathSync, readFileSync } from 'node:fs';\n") || !input.includes("proofIdentities()")
      || !input.includes("/proc/1/cmdline") || !input.includes("/proc/1/environ") || !input.includes("/proc/1/mountinfo")) return fail("unexpected identity probe");
    state.probes++;
    const result = execute(input, state.container.Mounts, []);
    if (state.control.drift === "namespace" && state.probes === 2 && result.status === 0) {
      const value = JSON.parse(result.stdout); value[0].ino = String(BigInt(value[0].ino) + 1n); result.stdout = JSON.stringify(value);
    }
    return result;
  }
  if (args[0] === "container" && args[1] === "create") {
    const name = args[3], label = args[5], token = label && label.slice("drec-proof-run=".length);
    if (args[2] !== "--name" || args[4] !== "--label" || !/^drec-proof-run=[a-f0-9-]+$/.test(label)
      || name !== "drec-proof-" + token) return fail("unexpected reader owner");
    const prefix = ["container", "create", "--name", name, "--label", label, "--pull=never", "--network=none", "--no-healthcheck", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--interactive", "--entrypoint=/usr/local/bin/node", "--workdir=/"];
    const imageOffset = args.findIndex(value => value.startsWith("sha256:")), image = state.images[args[imageOffset]];
    if (!image) return fail("unrecognized reader image");
    for (const entry of image.Config.Env) if (entry.startsWith("DOUYIN_REC_")) prefix.push("--env", entry.slice(0, entry.indexOf("=")) + "=");
    const mounts = [];
    while (args[prefix.length] === "--mount") {
      const value = args[prefix.length + 1], match = /^type=bind,src=([^,]+),dst=([^,]+),readonly,bind-recursive=readonly$/.exec(value);
      if (!match || !state.container.Mounts.some(mount => mount.Source === match[1] && mount.Destination === match[2])) return fail("unexpected reader mount");
      mounts.push({Type: "bind", Source: match[1], Destination: match[2], RW: false}); prefix.push("--mount", value);
    }
    if (prefix.length !== imageOffset || JSON.stringify(args.slice(0, imageOffset)) !== JSON.stringify(prefix)
      || args[imageOffset + 1] !== "--input-type=module" || args[imageOffset + 2] !== "-") return fail("unexpected reader flags");
    const id = (++state.sequence).toString(16).padStart(64, "0");
    state.created[id] = {Id: id, Name: "/" + name, Image: image.Id, Config: {Labels: {"drec-proof-run": token}}, Mounts: mounts, args: args.slice(imageOffset + 3), inspected: false};
    if (state.control.createFailure) { delete state.control.createFailure; return {status: 1, stdout: ""}; }
    return reply(id);
  }
  if (args.length === 5 && args.slice(0, 4).join(" ") === "container start --attach --interactive") {
    const created = state.created[args[4]];
    if (!created || !created.inspected || typeof input !== "string") return fail("uninspected reader start");
    const metadata = "import { existsSync, readFileSync } from 'node:fs';\nconst result = { dotenv: existsSync('/app/.env') };\n";
    const suffix = "console.log(JSON.stringify(result));\n";
    if (created.Image === state.options.candidateImage && input === metadata + "result.candidate = JSON.parse(readFileSync('/app/proof-reader-capabilities.json', 'utf8'));\n" + suffix) {
      if (created.Mounts.length || created.args.length) return fail("candidate received inventory");
      return reply({dotenv: Boolean(state.control.dotenv), candidate: state.candidate});
    }
    if (created.Image === state.container.Image && input === metadata + suffix) {
      if (created.Mounts.length || created.args.length) return fail("current image received inventory");
      return reply({dotenv: Boolean(state.control.dotenv)});
    }
    if (created.Image !== state.options.readerImage || !input.startsWith("process.argv[1] = '/__drec_proof_embedded_scanner__';\n" + trusted + "\n")
      || !input.includes("identityBefore,identityAfter,report") || !input.includes("readdirSync(seedDirectory).length === 0")
      || !input.includes("/proc/self/mountinfo")) return fail("untrusted scanner program");
    const result = execute(input, created.Mounts, created.args);
    if (state.control.report && result.status !== null && result.stdout.trim()) {
      if (state.control.report === "empty") return {status: 0, stdout: ""};
      if (state.control.report === "malformed") return {status: 0, stdout: "not-json"};
      const envelope = JSON.parse(result.stdout), mode = state.control.report;
      if (mode === "envelope") envelope.schema = 99;
      if (mode === "schema") envelope.report.schema = 99;
      if (mode === "status") envelope.report.status = "compatible" === envelope.report.status ? "blocked" : "compatible";
      if (mode === "identity") envelope.identityAfter[0].ino = String(BigInt(envelope.identityAfter[0].ino) + 1n);
      if (mode === "reader-object") envelope.identityBefore[0].dev = envelope.identityAfter[0].dev = "0";
      if (mode === "counts") envelope.report.counts = {bad: -1};
      if (mode === "extra") envelope.report.extra = true;
      if (mode === "exit") result.status = result.status === 0 ? 1 : 0;
      result.stdout = JSON.stringify(envelope);
    }
    return result;
  }
  if (args.length === 5 && args.slice(0, 4).join(" ") === "container rm --force --") {
    const created = state.created[args[4]];
    if (!created || !created.inspected) return fail("unverified or foreign removal");
    delete state.created[args[4]]; return reply(args[4]);
  }
  if (args.length === 7 && args.slice(0, 4).join(" ") === "container ls --all --filter" && /^label=drec-proof-run=[a-f0-9-]+$/.test(args[4]) && args[5] === "--format" && args[6] === "{{.ID}}") {
    const token = args[4].slice("label=drec-proof-run=".length);
    return reply(Object.values(state.created).filter(value => value.Config.Labels["drec-proof-run"] === token).map(value => value.Id).join("\n"));
  }
  return fail("unexpected docker command");
}`;

export function proofDockerFixture() {
  const data = fixture(), volumeDir = join(data.sandbox, "named-db"), commands = join(data.sandbox, "commands");
  cpSync(join(data.root, "db"), volumeDir, { recursive: true }); mkdirSync(commands);
  json(join(data.root, "config/proof-topology.json"), { schema: 1, complete: true, root: "/output-data", extraRoots: [] });
  const old = "sha256:" + "a".repeat(64), candidate = "sha256:" + "b".repeat(64), reader = "sha256:" + "c".repeat(64);
  const labels = { "com.docker.compose.project": "proof-fixture", "com.docker.compose.service": "douyin-rec" };
  const mounts: Mount[] = [{ Type: "bind", Source: data.root, Destination: "/output-data", RW: true, Propagation: "rprivate" },
    { Type: "volume", Source: volumeDir, Destination: "/output-data/db", RW: true, Name: "proof-db", Propagation: "" }];
  const state: DockerState = { container: { Id: "d".repeat(64), Name: "/proof-main", Image: old, Path: "node",
    Args: ["dist/douyin-rec.mjs", "task", "serve", "--hub"], Mounts: mounts,
    Config: { WorkingDir: "/app", Env: ["DOUYIN_REC_ROOT=/output-data", "DOUYIN_REC_DB=/output-data/db/drec-control.db", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], Labels: labels },
    State: { Running: true, Paused: false, Restarting: false, Dead: false, Pid: 42, Status: "running" }, HostConfig: { Tmpfs: {}, VolumesFrom: [], Privileged: false, CapAdd: [], PidMode: "" } },
    seed: { Id: "e".repeat(64), Name: "/proof-seed", Image: old, Path: "sh", Args: [], HostConfig: {},
      Config: { WorkingDir: "/", Env: [], Labels: { ...labels, "com.docker.compose.service": "db-seed" } },
      State: { Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0, Status: "exited" },
      Mounts: [{ Type: "bind", Source: join(data.root, "db"), Destination: "/src", RW: false, Propagation: "rprivate" },
        { Type: "volume", Source: volumeDir, Destination: "/db", RW: true, Name: "proof-db", Propagation: "" }] },
    volume: { Name: "proof-db", Driver: "local", Scope: "local", Mountpoint: volumeDir, Options: null },
    images: Object.fromEntries([old, candidate, reader].map(Id => [Id, { Id, Config: { Env: ["DOUYIN_REC_ROOT=/output-data"], Volumes: {} } }])),
    options: { container: "proof-main", seedContainer: "proof-seed", candidateImage: candidate, readerImage: reader },
    candidate: JSON.parse(readFileSync(CAPABILITIES, "utf8")), created: {}, sequence: 0, probes: 0, infos: 0, control: {}, events: [], unexpected: [] };
  const adapter = join(data.sandbox, "namespace.cjs"), settings = join(data.sandbox, "docker-state.json");
  writeFileSync(adapter, PRELOAD);
  const trusted = readFileSync(SCANNER, "utf8");
  const respond = runInNewContext(MODEL + "\nrespond") as Respond;
  const execute: Execute = (input, selected, args) => spawnSync(process.execPath, ["--require", adapter, "--input-type=module", "-", ...args], {
    input, encoding: "utf8", timeout: 10_000, env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", DREC_FIXTURE_MOUNTS: JSON.stringify(selected),
      DREC_FIXTURE_CONTAINER: JSON.stringify(state.container), DREC_FIXTURE_CONTROL: JSON.stringify(state.control) },
  });
  const docker = (args: string[], input?: string) => respond(state, args, input, execute, trusted);
  const script = "#!" + process.execPath + "\nimport * as fs from 'node:fs';\nimport {spawnSync} from 'node:child_process';\n"
    + MODEL + "\nconst file=" + JSON.stringify(settings) + "; const state=JSON.parse(fs.readFileSync(file,'utf8'));\n"
    + "const execute=(input,mounts,args)=>spawnSync(" + JSON.stringify(process.execPath) + ",[" + JSON.stringify("--require") + "," + JSON.stringify(adapter) + ",'--input-type=module','-',...args],{input,encoding:'utf8',timeout:10_000,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:'',DREC_FIXTURE_MOUNTS:JSON.stringify(mounts),DREC_FIXTURE_CONTAINER:JSON.stringify(state.container),DREC_FIXTURE_CONTROL:JSON.stringify(state.control)}});\n"
    + "let result; try {result=respond(state,process.argv.slice(2),fs.readFileSync(0,'utf8'),execute,fs.readFileSync(" + JSON.stringify(SCANNER) + ",'utf8'));} catch(error){state.unexpected.push(error.message);result={status:97,stdout:''};}\n"
    + "fs.writeFileSync(file,JSON.stringify(state));process.stdout.write(result.stdout||'');process.exitCode=result.status===null?97:result.status;\n";
  const shim = join(commands, "docker.mjs"); writeFileSync(shim, script); chmodSync(shim, 0o755);
  const launcher = join(commands, "docker"); writeFileSync(launcher, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(shim) + " \"$@\"\n"); chmodSync(launcher, 0o755);
  const save = () => writeFileSync(settings, JSON.stringify(state)); save();
  const environment = { DREC_DEPLOY_CONTAINER: state.options.container, DREC_DEPLOY_SEED_CONTAINER: state.options.seedContainer,
    DREC_DEPLOY_CANDIDATE_IMAGE: candidate, DREC_PROOF_READER_IMAGE: reader, PATH: commands + ":" + process.env.PATH };
  return { ...data, state, docker, volumeDir, commands, settings, environment, save,
    saved: () => JSON.parse(readFileSync(settings, "utf8")) as DockerState };
}

export async function proofChecker() {
  const module = await import(pathToFileURL(HELPER).href);
  return module.checkDockerProofCompatibility as (options: unknown, docker: (args: string[], input?: string) => Reply) => import("./proof-compatibility-fixtures.js").ScanResult;
}
