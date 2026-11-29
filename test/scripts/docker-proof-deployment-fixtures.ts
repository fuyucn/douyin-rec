import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { vi } from "vitest";
import { parse } from "yaml";
import { proofDockerFixture, type Container, type Reply } from "./deploy-precheck-proof-fixtures.js";
import { connection, queueRow, snapshot, type ScanResult } from "./proof-compatibility-fixtures.js";

const MODULE = fileURLToPath(new URL("../../scripts/docker-proof-deployment.mjs", import.meta.url));
type Docker = (args: string[], input?: string) => Reply;
interface Prepared { report: ScanResult; transaction?: object }
interface DeploymentAPI {
  prepareDockerProofDeployment(options: unknown, isolation?: unknown, docker?: Docker): Prepared;
  advanceDockerProofDeployment(transaction: unknown, action: string): ScanResult;
}
export async function deploymentAPI(): Promise<DeploymentAPI> {
  return await import(pathToFileURL(MODULE).href) as DeploymentAPI;
}
const clone = <Value>(value: Value): Value => JSON.parse(JSON.stringify(value)) as Value;
const ZERO = "0001-01-01T00:00:00Z";
export function deploymentFixture() {
  const fixture = proofDockerFixture();
  const original = Object.assign(fixture.state.container, { RestartCount: 0,
    NetworkSettings: { Networks: { fixture: { NetworkID: "fixture-network" } } } });
  const candidate = clone(original);
  candidate.Id = "f".repeat(64);
  candidate.Name = "/proof-precreated-candidate";
  candidate.Image = fixture.state.options.candidateImage;
  candidate.State = { Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0,
    Status: "created", StartedAt: ZERO, FinishedAt: ZERO, ExitCode: 0 };
  fixture.state.container.State.StartedAt = "2020-01-01T00:00:01Z";
  fixture.state.container.State.FinishedAt = ZERO;
  fixture.state.seed.State.StartedAt = "2020-01-01T00:00:02Z";
  fixture.state.seed.State.FinishedAt = "2020-01-01T00:00:03Z";
  fixture.state.seed.State.ExitCode = 0;
  const seedImage = "sha256:" + "9".repeat(64);
  const compose = parse(readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8")) as {
    services: Record<string, { entrypoint: string[] }>;
  };
  const entrypoint = compose.services["db-seed"].entrypoint.map(value => value.replaceAll("$$", "$"));
  const seedEnvironment = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=24.0.0", "YARN_VERSION=1.0.0"];
  fixture.state.images[seedImage] = { Id: seedImage, Config: { Env: clone(seedEnvironment), Volumes: {} } };
  fixture.state.seed.Image = seedImage;
  fixture.state.seed.Path = entrypoint[0];
  fixture.state.seed.Args = entrypoint.slice(1);
  fixture.state.seed.Config = { ...fixture.state.seed.Config, WorkingDir: "/", Env: clone(seedEnvironment), Entrypoint: entrypoint, Cmd: [] };
  fixture.state.seed.HostConfig = { Privileged: false, CapAdd: [], PidMode: "", Tmpfs: {}, VolumesFrom: [] };
  const options = { ...fixture.state.options, candidateContainer: candidate.Id, seedImage };
  const mutations: string[][] = [];
  const hooks: { stop?: () => void; seed?: () => void; start?: () => void; verify?: (scope: unknown, phase: string) => void } = {};
  const behavior = { seedExit: 0, staleSeed: false, startExit: 0, stopExit: 0,
    cleanupStopExit: 0, seedRunningOnFailure: false, engineChanged: false, seedDiff: "" };
  let timestamp = 10;
  const now = () => new Date(Date.UTC(2020, 0, 1, 0, 0, ++timestamp)).toISOString();
  const stopped = (container: Container) => {
    Object.assign(container.State, { Running: false, Paused: false, Restarting: false,
      Dead: false, Status: "exited", Pid: 0, FinishedAt: now() });
    Object.assign(container, { NetworkSettings: { Networks: {} } });
  };
  const reply = (value: unknown, status = 0): Reply => ({ status, stdout: typeof value === "string" ? value : JSON.stringify(value) });
  const docker: Docker = (args, input) => {
    const exact = (expected: string[]) => JSON.stringify(args) === JSON.stringify(expected);
    if (exact(["info", "--format", "{{json .ID}}"]) && behavior.engineChanged) {
      fixture.state.events.push({ args: [...args] });
      return reply(JSON.stringify("different-engine"));
    }
    if (exact(["container", "diff", fixture.state.seed.Id])) {
      fixture.state.events.push({ args: [...args] });
      return reply(behavior.seedDiff);
    }
    if (exact(["container", "inspect", "--", candidate.Id])) {
      fixture.state.events.push({ args: [...args] });
      return reply([candidate]);
    }
    if (exact(["container", "stop", "--", fixture.state.container.Id])) {
      mutations.push([...args]);
      if (behavior.stopExit !== 0) return reply("", behavior.stopExit);
      stopped(fixture.state.container);
      hooks.stop?.();
      return reply(fixture.state.container.Id);
    }
    if (exact(["container", "start", "--attach", "--", fixture.state.seed.Id])) {
      mutations.push([...args]);
      if (!behavior.staleSeed) {
        fixture.state.seed.State.StartedAt = now();
        stopped(fixture.state.seed);
      }
      fixture.state.seed.State.ExitCode = behavior.seedExit;
      if (behavior.seedRunningOnFailure) Object.assign(fixture.state.seed.State, { Running: true, Status: "running", Pid: 51, FinishedAt: ZERO });
      hooks.seed?.();
      return reply("", behavior.seedExit);
    }
    if (exact(["container", "start", "--", candidate.Id])) {
      mutations.push([...args]);
      if (behavior.startExit !== 0) return reply("", behavior.startExit);
      Object.assign(candidate.State, { Running: true, Status: "running", Pid: 43, StartedAt: now(), FinishedAt: ZERO });
      hooks.start?.();
      return reply(candidate.Id);
    }
    if (exact(["container", "stop", "--", candidate.Id]) || exact(["container", "stop", "--", fixture.state.seed.Id])) {
      mutations.push([...args]);
      if (behavior.cleanupStopExit !== 0) return reply("", behavior.cleanupStopExit);
      stopped(args.at(-1) === candidate.Id ? candidate : fixture.state.seed);
      return reply(args.at(-1));
    }
    if (args[0] === "container" && ((args[1] === "exec" && args[3] === candidate.Id)
      || (args[1] === "diff" && args[2] === candidate.Id))) {
      const prior = fixture.state.container;
      fixture.state.container = candidate;
      try { return fixture.docker(args, input); } finally { fixture.state.container = prior; }
    }
    return fixture.docker(args, input);
  };
  const ownership = { valid: true, throws: false, acquireThrows: false };
  const scopes: unknown[] = [];
  const release = vi.fn();
  const verify = vi.fn((scope: unknown, phase: string) => {
    if (scope !== scopes[0] || typeof phase !== "string") throw new Error("unexpected isolation scope");
    hooks.verify?.(scope, phase);
    if (ownership.throws) throw new Error("synthetic isolation loss");
    return ownership.valid;
  });
  const isolation = { acquire: vi.fn((scope: unknown) => {
    scopes.push(scope);
    if (ownership.acquireThrows) throw new Error("synthetic acquire failure");
    return { verify, release };
  }) };
  return { ...fixture, original, candidate, options, docker, mutations, hooks, behavior, ownership, scopes, verify, release, isolation };
}
export type DeploymentFixture = ReturnType<typeof deploymentFixture>;
export function deploymentEvidence(fixture: DeploymentFixture) {
  return { host: snapshot(fixture.root), volume: snapshot(fixture.volumeDir), source: readFileSync(fixture.source), alias: readFileSync(fixture.alias) };
}
export function addProtectedQueue(fixture: DeploymentFixture, directory = fixture.volumeDir) {
  const db = connection(join(directory, "proc-queue.db"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  queueRow(db, fixture, "done");
  db.exec("UPDATE proc_jobs SET inputs='[]'");
  return db;
}
