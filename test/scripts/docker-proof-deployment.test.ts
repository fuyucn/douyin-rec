import { mkdirSync, readFileSync, renameSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deploymentAPI, deploymentEvidence, deploymentFixture, addProtectedQueue, type DeploymentFixture } from "./docker-proof-deployment-fixtures.js";
import { proofChecker } from "./deploy-precheck-proof-fixtures.js";
import { expectReport, type ScanResult } from "./proof-compatibility-fixtures.js";

const api = await deploymentAPI();
function report(fixture: DeploymentFixture, value: ScanResult, code: 0 | 1 | 2) {
  expectReport(value, code, [fixture.sandbox, fixture.root, fixture.volumeDir, fixture.source, fixture.alias]);
  expect(fixture.state.unexpected).toEqual([]);
}
function prepare(fixture: DeploymentFixture) {
  const prepared = api.prepareDockerProofDeployment(fixture.options, fixture.isolation, fixture.docker);
  report(fixture, prepared.report, 0);
  expect(prepared.transaction).toBeTypeOf("object");
  return prepared.transaction!;
}
function advance(fixture: DeploymentFixture, transaction: object, action: string, code: 0 | 1 | 2 = 0) {
  report(fixture, api.advanceDockerProofDeployment(transaction, action), code);
}
function retained(fixture: DeploymentFixture, before: ReturnType<typeof deploymentEvidence>) {
  expect(deploymentEvidence(fixture)).toEqual(before);
  expect(statSync(fixture.source).ino).toBe(statSync(fixture.alias).ino);
  expect(statSync(fixture.source).dev).toBe(statSync(fixture.alias).dev);
}
function frozen(value: unknown) {
  if (value === null || typeof value !== "object") return;
  expect(Object.isFrozen(value)).toBe(true);
  for (const child of Object.values(value)) frozen(child);
}
const stopCommand = (fixture: DeploymentFixture) => ["container", "stop", "--", fixture.original.Id];
const seedCommand = (fixture: DeploymentFixture) => ["container", "start", "--attach", "--", fixture.state.seed.Id];
const startCommand = (fixture: DeploymentFixture) => ["container", "start", "--", fixture.candidate.Id];

describe("isolated precreated Docker deployment transaction", () => {
  it("requires stop, fresh pinned seed and exact precreated candidate start with real scanner reads", () => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    expect(fixture.mutations).toEqual([]);
    for (const action of ["stop", "seed", "start"]) advance(fixture, transaction, action);
    expect(fixture.mutations).toEqual([stopCommand(fixture), seedCommand(fixture), startCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    expect(fixture.isolation.acquire).toHaveBeenCalledTimes(1);
    expect(fixture.candidate.State.Running).toBe(true);
    expect(fixture.original.State.Running).toBe(false);
    expect(fixture.state.events.filter(event => event.input?.includes("identityBefore,identityAfter,report")).length).toBeGreaterThanOrEqual(12);
    expect(Object.keys(fixture.state.created)).toEqual([]);
    retained(fixture, before);
  });
  it("binds one deeply frozen scope to all container, image, root and namespace identities", () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture);
    expect(fixture.scopes).toHaveLength(1);
    const scope = fixture.scopes[0];
    frozen(scope);
    expect(scope).toMatchObject({ engine: "fixture-engine", original: { Id: fixture.original.Id },
      candidate: { Id: fixture.candidate.Id }, seed: { Id: fixture.state.seed.Id },
      seedImage: { Id: fixture.options.seedImage }, seedDirectory: "/output-data/db", selectors: { root: "/output-data" } });
    for (const call of fixture.verify.mock.calls) expect(call[0]).toBe(scope);
    advance(fixture, transaction, "cancel", 2);
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });
  it.each(["absent", "false", "acquire-throws", "verify-false", "verify-throws"])("holds %s isolation without stopping the application", fault => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture);
    fixture.ownership.acquireThrows = fault === "acquire-throws";
    fixture.ownership.valid = fault !== "verify-false";
    fixture.ownership.throws = fault === "verify-throws";
    const isolation = fault === "absent" ? undefined : fault === "false" ? { acquire: () => false } : fixture.isolation;
    const prepared = api.prepareDockerProofDeployment(fixture.options, isolation, fixture.docker);
    report(fixture, prepared.report, 2);
    expect(prepared.transaction).toBeUndefined();
    expect(fixture.mutations).toEqual([]);
    retained(fixture, before);
  });
  it.each(["old-started", "old-restarts", "candidate-restarts", "candidate-started", "candidate-exited", "candidate-image", "candidate-mount"])("rejects unqualified %s before application stop", change => {
    const fixture = deploymentFixture();
    if (change === "old-started") fixture.original.State.StartedAt = "0001-01-01T00:00:00Z";
    if (change === "old-restarts") fixture.original.RestartCount = -1;
    if (change === "candidate-restarts") fixture.candidate.RestartCount = 1;
    if (change === "candidate-started") fixture.candidate.State.StartedAt = fixture.original.State.StartedAt;
    if (change === "candidate-exited") fixture.candidate.State.Status = "exited";
    if (change === "candidate-image") fixture.candidate.Image = fixture.options.readerImage;
    if (change === "candidate-mount") fixture.candidate.Mounts[0].Source = fixture.commands;
    const before = deploymentEvidence(fixture), prepared = api.prepareDockerProofDeployment(fixture.options, fixture.isolation, fixture.docker);
    report(fixture, prepared.report, 2);
    expect(prepared.transaction).toBeUndefined();
    expect(fixture.mutations).toEqual([]);
    retained(fixture, before);
  });
  it.each(["path", "args", "entrypoint", "cmd", "environment", "image", "diff"])("rejects untrusted seed %s before any lifecycle mutation", change => {
    const fixture = deploymentFixture(), seed = fixture.state.seed;
    if (change === "path") seed.Path = "/bin/sh";
    if (change === "args") seed.Args = ["-c", "rm -rf /db; exit 0"];
    if (change === "entrypoint") seed.Config.Entrypoint = ["sh", "-c", "exit 0"];
    if (change === "cmd") seed.Config.Cmd = ["extra-argument"];
    if (change === "environment") seed.Config.Env.push("DOUYIN_REC_ROOT=/db");
    if (change === "image") seed.Image = fixture.options.readerImage;
    if (change === "diff") fixture.behavior.seedDiff = "C /bin/sh";
    const before = deploymentEvidence(fixture), prepared = api.prepareDockerProofDeployment(fixture.options, fixture.isolation, fixture.docker);
    report(fixture, prepared.report, 2);
    expect(prepared.transaction).toBeUndefined();
    expect(fixture.mutations).toEqual([]);
    retained(fixture, before);
  });
  it("blocks WAL-only protected volume inventory before stopping a clean host application", () => {
    const fixture = deploymentFixture();
    addProtectedQueue(fixture);
    const file = join(fixture.volumeDir, "proc-queue.db-wal"), wal = readFileSync(file), before = deploymentEvidence(fixture);
    expect(wal.length).toBeGreaterThan(0);
    const prepared = api.prepareDockerProofDeployment(fixture.options, fixture.isolation, fixture.docker);
    report(fixture, prepared.report, 1);
    expect(prepared.transaction).toBeUndefined();
    expect(fixture.mutations).toEqual([]);
    expect(readFileSync(file)).toEqual(wal);
    retained(fixture, before);
  });
  it("does not seed or start when stopped-volume rescanning finds protected records", () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture);
    let expected = deploymentEvidence(fixture);
    fixture.hooks.stop = () => { addProtectedQueue(fixture); expected = deploymentEvidence(fixture); };
    advance(fixture, transaction, "stop", 1);
    expect(fixture.mutations).toEqual([stopCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, expected);
  });
  it("does not start the application when the freshly completed seed publishes incompatible records", () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    let expected = deploymentEvidence(fixture);
    fixture.hooks.seed = () => { addProtectedQueue(fixture); expected = deploymentEvidence(fixture); };
    advance(fixture, transaction, "seed", 1);
    expect(fixture.mutations).toEqual([stopCommand(fixture), seedCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, expected);
  });
  it("allows normal shutdown timestamp and NetworkSettings changes without allowing inode replacement", () => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    const root = statSync(fixture.root), database = statSync(fixture.volumeDir);
    fixture.hooks.stop = () => { utimesSync(fixture.root, 1, 2); utimesSync(fixture.volumeDir, 1, 2); };
    advance(fixture, transaction, "stop");
    expect(statSync(fixture.root).ino).toBe(root.ino);
    expect(statSync(fixture.root).mtimeMs).not.toBe(root.mtimeMs);
    expect(statSync(fixture.volumeDir).ino).toBe(database.ino);
    expect(fixture.original.NetworkSettings.Networks).toEqual({});
    advance(fixture, transaction, "seed");
    advance(fixture, transaction, "start");
    retained(fixture, before);
  });
  it.each(["engine", "container", "candidate-image", "environment", "mount", "reader-image"])("holds %s drift before stopping the application", change => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    if (change === "engine") fixture.behavior.engineChanged = true;
    if (change === "container") fixture.original.Name = "/changed-main";
    if (change === "candidate-image") fixture.candidate.Image = fixture.options.readerImage;
    if (change === "environment") fixture.original.Config.Env.push("DOUYIN_REC_OUTPUT=/output-data/elsewhere");
    if (change === "mount") fixture.candidate.Mounts[0].Source = fixture.commands;
    if (change === "reader-image") fixture.state.images[fixture.options.readerImage].Config.Env.push("NODE_ENV=changed");
    advance(fixture, transaction, "stop", 2);
    expect(fixture.mutations).toEqual([]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it("holds root inode substitution and retains the original source and hardlink", () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture), source = readFileSync(fixture.source);
    const inode = statSync(fixture.source).ino, parked = fixture.root + "-original";
    renameSync(fixture.root, parked);
    mkdirSync(fixture.root);
    advance(fixture, transaction, "stop", 2);
    expect(fixture.mutations).toEqual([]);
    for (const name of ["retained-source.ts", "retained-alias.ts"]) {
      const file = join(parked, "recordings", name);
      expect(readFileSync(file)).toEqual(source);
      expect(statSync(file).ino).toBe(inode);
    }
  });
  it("does not accept historical seed success in place of a fresh attached run", () => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    fixture.behavior.staleSeed = true;
    advance(fixture, transaction, "seed", 2);
    expect(fixture.mutations).toEqual([stopCommand(fixture), seedCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it.each(["seed", "start", "unknown"])("invalidates an out-of-order %s action and releases once", action => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    advance(fixture, transaction, action, 2);
    advance(fixture, transaction, "stop", 2);
    expect(fixture.mutations).toEqual([]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it.each(["json", "copy", "forged"])("does not authorize a %s transaction token", kind => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    const token = kind === "json" ? JSON.parse(JSON.stringify(transaction)) : kind === "copy" ? { ...transaction } : { phase: "seed-completed" };
    report(fixture, api.advanceDockerProofDeployment(token, "stop"), 2);
    expect(fixture.mutations).toEqual([]);
    expect(fixture.release).not.toHaveBeenCalled();
    advance(fixture, transaction, "cancel", 2);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it("invalidates replay without repeating stop, seed or candidate start", () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    advance(fixture, transaction, "stop", 2);
    advance(fixture, transaction, "seed", 2);
    expect(fixture.mutations).toEqual([stopCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });
  it.each(["prepared", "stopped", "seeded"])("cancels %s work without restarting old or untouched candidate containers", phase => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    if (phase !== "prepared") advance(fixture, transaction, "stop");
    if (phase === "seeded") advance(fixture, transaction, "seed");
    const mutations = [...fixture.mutations];
    advance(fixture, transaction, "cancel", 2);
    advance(fixture, transaction, "cancel", 2);
    expect(fixture.mutations).toEqual(mutations);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it.each(["false", "throw"])("holds lost isolation (%s) before another lifecycle action", fault => {
    const fixture = deploymentFixture(), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    fixture.ownership.valid = fault !== "false";
    fixture.ownership.throws = fault === "throw";
    advance(fixture, transaction, "seed", 2);
    expect(fixture.mutations).toEqual([stopCommand(fixture)]);
    expect(fixture.release).toHaveBeenCalledTimes(1);
  });
  it.each(["seed", "start"])("latches reentrant cancellation before %s can dispatch", action => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    if (action === "start") advance(fixture, transaction, "seed");
    const mutations = [...fixture.mutations];
    let nested: ScanResult | undefined;
    fixture.hooks.verify = () => { fixture.hooks.verify = undefined; nested = api.advanceDockerProofDeployment(transaction, "cancel"); };
    advance(fixture, transaction, action, 2);
    expect(nested).toBeDefined();
    report(fixture, nested!, 2);
    expect(fixture.mutations).toEqual(mutations);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it("retains isolation after failed owned-seed cleanup and permits only cancel retry", () => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    fixture.behavior.seedExit = 1;
    fixture.behavior.seedRunningOnFailure = true;
    fixture.behavior.cleanupStopExit = 1;
    advance(fixture, transaction, "seed", 2);
    expect(fixture.state.seed.State.Running).toBe(true);
    expect(fixture.release).not.toHaveBeenCalled();
    const mutations = [...fixture.mutations];
    advance(fixture, transaction, "start", 2);
    expect(fixture.mutations).toEqual(mutations);
    fixture.behavior.cleanupStopExit = 0;
    advance(fixture, transaction, "cancel", 2);
    expect(fixture.state.seed.State.Running).toBe(false);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    expect(fixture.mutations).not.toContainEqual(startCommand(fixture));
    retained(fixture, before);
  });
  it("cleans only the attempted candidate after its actual namespace probe fails", () => {
    const fixture = deploymentFixture(), before = deploymentEvidence(fixture), transaction = prepare(fixture);
    advance(fixture, transaction, "stop");
    advance(fixture, transaction, "seed");
    fixture.hooks.start = () => { fixture.state.control.proc = "child"; };
    advance(fixture, transaction, "start", 2);
    expect(fixture.mutations).toEqual([stopCommand(fixture), seedCommand(fixture), startCommand(fixture), ["container", "stop", "--", fixture.candidate.Id]]);
    expect(fixture.original.State.Running).toBe(false);
    expect(fixture.candidate.State.Running).toBe(false);
    expect(fixture.release).toHaveBeenCalledTimes(1);
    retained(fixture, before);
  });
  it("does not relax the ordinary precheck stopped-namespace hold", async () => {
    const fixture = deploymentFixture(), transaction = prepare(fixture), ordinary = await proofChecker();
    advance(fixture, transaction, "stop");
    report(fixture, ordinary(fixture.options, fixture.docker), 2);
    advance(fixture, transaction, "cancel", 2);
    expect(fixture.mutations).toEqual([stopCommand(fixture)]);
  });
});
