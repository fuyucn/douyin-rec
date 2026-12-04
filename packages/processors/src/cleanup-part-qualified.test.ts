import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PART_KINDS, jobIdOf, qualifyObservedPart,
  type ObservedPartReceipt, type PartCtx, type ProcessContext, type ProcessJob, type Processor,
} from "@drec/core";
import { makeCleanupPartProcessor, uploadAliasPath } from "./cleanup-part.js";
import { makeEnv, type Env } from "../../../test/proc-queue/helpers.js";
import { archive, checkpoint, enroll, receiptOf, submit } from "../../../test/proc-queue/part-receipt-fixture.js";

const faults = vi.hoisted(() => ({
  lstatPath: null as string | null, lstatCode: null as string | null, unlinkCode: null as string | null,
}));

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    statSync: vi.fn(actual.statSync),
    lstatSync: vi.fn((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(path) === faults.lstatPath && faults.lstatCode) {
        throw Object.assign(new Error("Source lstat failed"), { code: faults.lstatCode });
      }
      return actual.lstatSync(path, options);
    }),
    realpathSync: vi.fn(actual.realpathSync),
    readdirSync: vi.fn(actual.readdirSync),
    unlinkSync: vi.fn((path: fs.PathLike) => {
      if (faults.unlinkCode) throw Object.assign(new Error("Source unlink failed"), { code: faults.unlinkCode });
      return actual.unlinkSync(path);
    }),
  };
});

let env: Env;
beforeEach(() => {
  faults.lstatPath = null;
  faults.lstatCode = null;
  faults.unlinkCode = null;
  vi.clearAllMocks();
  env = makeEnv();
});
afterEach(() => env.cleanup());

function fixture() {
  const file = fs.realpathSync(env.file("cleanup-order-1.ts", "source-bytes"));
  const root = fs.realpathSync(env.rec);
  const alias = uploadAliasPath(file);
  fs.mkdirSync(dirname(alias));
  fs.linkSync(file, alias);
  const xml = env.file("cleanup-order.xml", "last danmu source");
  const ass = env.file("cleanup-order.ass", "last subtitle source");
  const sidecar = env.file("cleanup-order.session.json", "{\"preserve\":true}");
  const store = env.open();
  const upload = enroll(env, store, 1, { order: "cleanup-order", workflow: "rolling" });
  const next = enroll(env, store, 2, { order: "cleanup-order", workflow: "rolling" });
  const queued = receiptOf(store, upload.jobId);
  const owner = "cleanup-proof-fixture";
  expect(store.acquireLease(PART_KINDS.upload, owner, { pid: process.pid }).acquired).toBe(true);
  expect(store.claim({ kinds: [PART_KINDS.upload], owner, accept: row => row.jobId === upload.jobId })?.jobId).toBe(upload.jobId);
  const accepted = submit(store, upload.jobId, owner, env.now());
  checkpoint(store, upload.jobId, owner, { kind: "reserve-observation-request", now: env.now() });
  const submitted = receiptOf(store, upload.jobId);
  if (submitted.stage !== "submitted") throw new Error("Expected submitted fixture receipt");
  const observed = checkpoint(store, upload.jobId, owner, { kind: "observed", ref: archive,
    account: submitted.subject.account, nativePartKey: submitted.nativePartKey, at: env.now(), activeMs: 1 });
  store.settlePartExecution(upload.jobId, { owner, attempts: store.get(upload.jobId)!.attempts, expectedRevision: observed.revision });
  const cleanup: ProcessJob = {
    jobId: jobIdOf(PART_KINDS.cleanup, upload.logicalKey, upload.generation),
    logicalKey: upload.logicalKey, generation: upload.generation, kind: PART_KINDS.cleanup,
    inputs: [file], replaceInputs: false, owner: upload.owner, createdAt: env.now(),
    params: { ctx: { ...upload.params.ctx as PartCtx, bv: archive.id } },
  };
  const proof = store.observedForCleanup(cleanup);
  if (!proof) throw new Error("Expected SQLite-qualified cleanup proof");
  expect(qualifyObservedPart(proof, proof.subject)).not.toBeNull();
  const context = (over: Partial<ProcessContext> = {}): ProcessContext => ({
    signal: new AbortController().signal, assertLease: vi.fn(), markProgress: vi.fn(), log: vi.fn(), alert: vi.fn(),
    observedPart: vi.fn(() => store.observedForCleanup(cleanup)), ...over,
  });
  return { file, root, alias, xml, ass, sidecar, store, upload, next, queued, accepted, proof, cleanup, context };
}

type Fixture = ReturnType<typeof fixture>;

function contextWithProof(test: Fixture, proof: unknown): ProcessContext {
  return test.context({ observedPart: vi.fn(() => proof as ObservedPartReceipt | null) });
}

async function expectHeld(processor: Processor, job: ProcessJob, context: ProcessContext): Promise<void> {
  await expect(processor.run(job, context)).rejects.toThrow();
  await expect(processor.recover!(job, context)).resolves.toBe("uncertain");
}

function expectNoFilesystem(): void {
  for (const operation of [fs.existsSync, fs.statSync, fs.lstatSync, fs.realpathSync, fs.readdirSync, fs.unlinkSync]) {
    expect(operation).not.toHaveBeenCalled();
  }
}

function expectCompanions(test: Fixture): void {
  expect(fs.readFileSync(test.alias, "utf8")).toBe("source-bytes");
  expect(fs.readFileSync(test.xml, "utf8")).toBe("last danmu source");
  expect(fs.readFileSync(test.ass, "utf8")).toBe("last subtitle source");
  expect(fs.readFileSync(test.sidecar, "utf8")).toBe("{\"preserve\":true}");
  expect(fs.readFileSync(test.next.inputs[0]!, "utf8")).toBe("source-bytes");
}

const badProofs: Array<[string, (test: Fixture) => unknown]> = [
  ["missing proof", () => null],
  ["legacy BV/done fields", () => ({ bv: archive.id, state: "done" })],
  ["queued receipt", test => test.queued],
  ["accepted without observation", test => test.accepted],
  ["unknown submission without observation", test => ({ ...test.accepted, submission: { state: "unknown", reason: "ACK lost" } })],
  ["held observation", test => ({ ...test.accepted, observation: { state: "held", reason: "manual review",
    accounting: test.proof.observation.accounting } })],
  ["forged native part key", test => ({ ...test.proof, observation: { ...test.proof.observation, nativePartKey: "another-native-part" } })],
  ["forged account", test => ({ ...test.proof, observation: { ...test.proof.observation,
    account: { ...test.proof.subject.account, accountHash: "b".repeat(64) } } })],
  ["forged archive", test => ({ ...test.proof, observation: { ...test.proof.observation, ref: { ...archive, id: "other-archive" } } })],
  ["forged archive target", test => ({ ...test.proof, observation: { ...test.proof.observation, ref: { ...archive, targetId: "other-target" } } })],
  ["unqualified observation basis", test => ({ ...test.proof, observation: { ...test.proof.observation, basis: "BV-only" } })],
  ["malformed receipt version", test => ({ ...test.proof, version: 2 })],
  ["wrong upload job identity", test => ({ ...test.proof, subject: { ...test.proof.subject,
    jobId: jobIdOf(PART_KINDS.upload, "another-order:part:1", 1) } })],
  ["cleanup job masquerading as upload proof", test => ({ ...test.proof, subject: { ...test.proof.subject, jobId: test.cleanup.jobId } })],
  ["different origin order", test => ({ ...test.proof, subject: { ...test.proof.subject,
    origin: { kind: "local", orderKey: "another-order", generation: 1 } } })],
  ["different origin generation", test => ({ ...test.proof, subject: { ...test.proof.subject,
    origin: { kind: "local", orderKey: "cleanup-order", generation: 2 } } })],
  ["different hub plan generation", test => ({ ...test.proof, subject: { ...test.proof.subject,
    origin: { kind: "hub", nodeId: "fixture-node", orderKey: "cleanup-order", planGeneration: 2, journalGeneration: "fixture-journal" } } })],
  ["different subject index", test => ({ ...test.proof, subject: { ...test.proof.subject, index: 2 } })],
  ["different source path", test => ({ ...test.proof, subject: { ...test.proof.subject,
    source: { ...test.proof.subject.source, path: test.next.inputs[0]! } } })],
];

describe("cleanup-part qualified proof boundary", () => {
  it.each(badProofs)("holds %s before any filesystem or lease access", async (_label, change) => {
    const test = fixture();
    const context = contextWithProof(test, change(test));
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expectNoFilesystem();
    expect(context.assertLease).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  const mismatches: Array<[string, (job: ProcessJob) => ProcessJob]> = [
    ["ctx order", job => ({ ...job, params: { ctx: { ...job.params.ctx as PartCtx, orderKey: "another-order" } } })],
    ["ctx index", job => ({ ...job, params: { ctx: { ...job.params.ctx as PartCtx, index: 2 } } })],
    ["ctx source fingerprint size", job => {
      const ctx = job.params.ctx as PartCtx;
      return { ...job, params: { ctx: { ...ctx, fp: { ...ctx.fp, size: ctx.fp.size + 1 } } } };
    }],
    ["ctx source fingerprint mtime", job => {
      const ctx = job.params.ctx as PartCtx;
      return { ...job, params: { ctx: { ...ctx, fp: { ...ctx.fp, mtimeMs: ctx.fp.mtimeMs + 1 } } } };
    }],
    ["ctx archive", job => ({ ...job, params: { ctx: { ...job.params.ctx as PartCtx, bv: "other-archive" } } })],
    ["job generation", job => ({ ...job, generation: 2, jobId: jobIdOf(PART_KINDS.cleanup, job.logicalKey, 2) })],
    ["job logical identity", job => ({ ...job, logicalKey: "another-order:part:1",
      jobId: jobIdOf(PART_KINDS.cleanup, "another-order:part:1", job.generation) })],
    ["job ID disagrees with logical identity", job => ({ ...job,
      jobId: jobIdOf(PART_KINDS.cleanup, "another-order:part:1", job.generation) })],
  ];

  it.each(mismatches)("holds %s binding mismatch before filesystem access", async (_label, change) => {
    const test = fixture();
    const context = contextWithProof(test, test.proof);
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), change(test.cleanup), context);
    expectNoFilesystem();
    expect(context.assertLease).not.toHaveBeenCalled();
    expectCompanions(test);
  });

  it("rejects a redirected ctx/input pair even with another valid video present", async () => {
    const test = fixture();
    const redirected = { ...test.cleanup, inputs: test.next.inputs,
      params: { ctx: { ...test.cleanup.params.ctx as PartCtx, file: test.next.inputs[0]! } } };
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), redirected, contextWithProof(test, test.proof));
    expectNoFilesystem();
    expectCompanions(test);
  });

  it("holds an exception from the trusted proof callback without probing the source", async () => {
    const test = fixture();
    const context = test.context({ observedPart: () => { throw new Error("receipt no longer current"); } });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expectNoFilesystem();
  });
});

describe("cleanup-part exact independently observed source", () => {
  it("unlinks only the SQLite-proven video while the next P is pending, preserving XML, ASS, sidecar and alias", async () => {
    const test = fixture();
    const context = test.context();
    const processor = makeCleanupPartProcessor({ allowedRoots: () => [test.root] });
    expect(test.store.get(test.upload.jobId)?.state).toBe("done");
    expect(test.store.get(test.next.jobId)?.state).toBe("pending");
    expect(test.upload.params.partWorkflow).toBe("rolling");
    vi.clearAllMocks();
    await expect(processor.run(test.cleanup, context)).resolves.toMatchObject({ outputs: [] });
    expect(context.observedPart).toHaveBeenCalled();
    expect(context.assertLease).toHaveBeenCalled();
    expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
    expect(fs.unlinkSync).toHaveBeenCalledWith(test.file);
    expect(fs.readdirSync).not.toHaveBeenCalled();
    expect(fs.existsSync(test.file)).toBe(false);
    expectCompanions(test);
    expect(test.store.get(test.next.jobId)?.state).toBe("pending");
  });

  it("recovers through the same qualified source deletion path before returning done", async () => {
    const test = fixture();
    const context = test.context();
    vi.clearAllMocks();
    await expect(makeCleanupPartProcessor().recover!(test.cleanup, context)).resolves.toBe("done");
    expect(context.observedPart).toHaveBeenCalled();
    expect(context.assertLease).toHaveBeenCalled();
    expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
    expect(fs.unlinkSync).toHaveBeenCalledWith(test.file);
    expect(fs.existsSync(test.file)).toBe(false);
    expectCompanions(test);
  });

  it("accepts an already absent exact source on repeated run and recover only with persisted observation", async () => {
    const test = fixture();
    fs.rmSync(test.file);
    const reopened = env.open({ readOnly: true });
    const context = test.context({ observedPart: () => reopened.observedForCleanup(test.cleanup) });
    const processor = makeCleanupPartProcessor();
    vi.clearAllMocks();
    await expect(processor.run(test.cleanup, context)).resolves.toMatchObject({ outputs: [] });
    await expect(processor.run(test.cleanup, context)).resolves.toMatchObject({ outputs: [] });
    await expect(processor.recover!(test.cleanup, context)).resolves.toBe("done");
    expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(context.assertLease).toHaveBeenCalled();
    expectCompanions(test);
  });

  it("does not treat an absent video plus a surviving alias as proof", async () => {
    const test = fixture();
    fs.rmSync(test.file);
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, contextWithProof(test, test.accepted));
    expectNoFilesystem();
    expectCompanions(test);
  });

  it("does not treat a false exists seam as absence when lstat finds the proven source", async () => {
    const test = fixture();
    const exists = vi.fn(() => false);
    const processor = makeCleanupPartProcessor({ exists });
    vi.clearAllMocks();
    await expect(processor.run(test.cleanup, test.context())).resolves.toMatchObject({ outputs: [] });
    expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
    expect(fs.unlinkSync).toHaveBeenCalledWith(test.file);
    expect(fs.existsSync(test.file)).toBe(false);
    expectCompanions(test);
  });

  it.each(["EACCES", "EIO", "ENOTDIR"])("holds source lstat %s instead of interpreting it as absence", async code => {
    const test = fixture();
    faults.lstatPath = test.file;
    faults.lstatCode = code;
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it.each(["EACCES", "EIO"])("never reports successful cleanup after unlink %s", async code => {
    const test = fixture();
    faults.unlinkCode = code;
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.unlinkSync).toHaveBeenCalledWith(test.file);
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });
});

describe("cleanup-part sealed source and root fences", () => {
  const seals: Array<[string, (source: ObservedPartReceipt["subject"]["source"]) => ObservedPartReceipt["subject"]["source"]]> = [
    ["root dev", source => ({ ...source, rootDev: source.rootDev + 1 })],
    ["root inode", source => ({ ...source, rootIno: source.rootIno + 1 })],
    ["file dev", source => ({ ...source, fp: { ...source.fp, dev: source.fp.dev + 1 } })],
    ["file inode", source => ({ ...source, fp: { ...source.fp, ino: source.fp.ino + 1 } })],
    ["file ctime", source => ({ ...source, ctimeMs: source.ctimeMs + 1 })],
    ["file size", source => ({ ...source, fp: { ...source.fp, size: source.fp.size + 1 } })],
    ["file mtime", source => ({ ...source, fp: { ...source.fp, mtimeMs: source.fp.mtimeMs + 1 } })],
  ];

  it.each(seals)("preserves the source when sealed %s differs even if the ctx agrees", async (_label, change) => {
    const test = fixture();
    const source = change(test.proof.subject.source);
    const proof = { ...test.proof, transferredBytes: source.fp.size, subject: { ...test.proof.subject, source } };
    expect(qualifyObservedPart(proof, proof.subject)).not.toBeNull();
    const cleanup = { ...test.cleanup, params: { ctx: { ...test.cleanup.params.ctx as PartCtx,
      fp: { size: source.fp.size, mtimeMs: source.fp.mtimeMs } } } };
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), cleanup, contextWithProof(test, proof));
    expect(fs.lstatSync).toHaveBeenCalledWith(test.root);
    if (_label.startsWith("file ")) expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it("preserves a replacement inode despite matching size and mtime", async () => {
    const test = fixture();
    const retained = join(test.root, "retained-original.ts");
    fs.renameSync(test.file, retained);
    fs.writeFileSync(test.file, "source-bytes");
    const source = test.proof.subject.source;
    fs.utimesSync(test.file, source.fp.mtimeMs / 1000, source.fp.mtimeMs / 1000);
    expect(fs.statSync(test.file).ino).not.toBe(source.fp.ino);
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expect(fs.readFileSync(retained, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it.each(["source", "root"])("preserves a substituted %s symlink and its target", async location => {
    const test = fixture();
    const path = location === "source" ? test.file : test.root;
    const retained = join(env.root, location === "source" ? "retained-source.ts" : "retained-root");
    fs.renameSync(path, retained);
    fs.symlinkSync(retained, path, location === "source" ? "file" : "dir");
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.lstatSync(path).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it.each(["directory", "dangling symlink"])("does not mistake a source %s for an absent regular file", async replacement => {
    const test = fixture();
    fs.rmSync(test.file);
    if (replacement === "directory") fs.mkdirSync(test.file);
    else fs.symlinkSync(join(test.root, "missing-target.ts"), test.file);
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(replacement === "directory" ? fs.lstatSync(test.file).isDirectory() : fs.lstatSync(test.file).isSymbolicLink()).toBe(true);
    expectCompanions(test);
  });

  it("preserves files in a replaced root directory", async () => {
    const test = fixture();
    const retained = join(env.root, "retained-root");
    fs.renameSync(test.root, retained);
    fs.mkdirSync(test.root);
    fs.writeFileSync(test.file, "unrelated replacement");
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("unrelated replacement");
    expect(fs.readFileSync(join(retained, basename(test.file)), "utf8")).toBe("source-bytes");
    expect(fs.readFileSync(join(retained, basename(test.xml)), "utf8")).toBe("last danmu source");
  });

  it("does not confuse a missing root ENOENT with an absent exact file", async () => {
    const test = fixture();
    const retained = join(env.root, "retained-root");
    fs.renameSync(test.root, retained);
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context());
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(join(retained, basename(test.file)), "utf8")).toBe("source-bytes");
  });
});

describe("cleanup-part cancellation and lease fences", () => {
  it("holds valid proof when the lease is lost", async () => {
    const test = fixture();
    const context = test.context({ assertLease: vi.fn(() => { throw new Error("lease lost"); }) });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expect(context.assertLease).toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it("does not return idempotent success for a missing source after lease loss", async () => {
    const test = fixture();
    fs.rmSync(test.file);
    const context = test.context({ assertLease: () => { throw new Error("lease lost"); } });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expectCompanions(test);
  });

  it("rechecks the lease after inspecting the source and before unlinking", async () => {
    const test = fixture();
    const context = test.context({ assertLease: () => {
      if (vi.mocked(fs.lstatSync).mock.calls.some(([path]) => String(path) === test.file)) throw new Error("lease lost after source check");
    } });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expect(fs.lstatSync).toHaveBeenCalledWith(test.file);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it.each(["present", "absent"])("holds an aborted cleanup when the source is %s", async presence => {
    const test = fixture();
    if (presence === "absent") fs.rmSync(test.file);
    const controller = new AbortController();
    controller.abort(new Error("cleanup cancelled"));
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, test.context({ signal: controller.signal }));
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expectCompanions(test);
  });

  it("rechecks cancellation after a post-inspection lease callback instead of unlinking", async () => {
    const test = fixture();
    const controller = new AbortController();
    const context = test.context({ signal: controller.signal, assertLease: () => {
      if (vi.mocked(fs.lstatSync).mock.calls.some(([path]) => String(path) === test.file)) controller.abort(new Error("cancelled during lease check"));
    } });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expect(controller.signal.aborted).toBe(true);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("source-bytes");
    expectCompanions(test);
  });

  it.each(["source", "root"])("revalidates the %s after a post-inspection lease callback replaces it", async location => {
    const test = fixture();
    const retained = join(env.root, location === "source" ? "retained-before-lease.ts" : "retained-before-lease-root");
    let replaced = false;
    const context = test.context({ assertLease: () => {
      if (replaced || !vi.mocked(fs.lstatSync).mock.calls.some(([path]) => String(path) === test.file)) return;
      replaced = true;
      fs.renameSync(location === "source" ? test.file : test.root, retained);
      if (location === "root") fs.mkdirSync(test.root);
      fs.writeFileSync(test.file, "replacement during lease check");
    } });
    vi.clearAllMocks();
    await expectHeld(makeCleanupPartProcessor(), test.cleanup, context);
    expect(replaced).toBe(true);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.readFileSync(test.file, "utf8")).toBe("replacement during lease check");
    expect(fs.readFileSync(location === "source" ? retained : join(retained, basename(test.file)), "utf8")).toBe("source-bytes");
    if (location === "source") expectCompanions(test);
    else expect(fs.readFileSync(join(retained, basename(test.xml)), "utf8")).toBe("last danmu source");
  });
});
