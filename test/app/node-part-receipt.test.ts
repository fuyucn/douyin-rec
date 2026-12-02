import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY, jobIdOf, type ProcessJob } from "@drec/core";
import { handleEnqueue, handleProcStatus } from "../../packages/app/src/node-enqueue.js";
import { fakeProcessor, makeEnv, type Env } from "../proc-queue/helpers.js";

let env: Env;
beforeEach(() => {
  env = makeEnv();
  const directory = join(env.root, "config", "biliup");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "cookies.json");
  writeFileSync(file, JSON.stringify({ cookies: [{ name: "DedeUserID", value: "synthetic-account" }] }));
  vi.stubEnv("BILIUP_COOKIE", file);
});
afterEach(() => { vi.unstubAllEnvs(); env.cleanup(); });

function job(): ProcessJob {
  const file = realpathSync(env.file("part.ts", "source-bytes"));
  utimesSync(file, 1_700_000_000, 1_700_000_000);
  const source = statSync(file);
  const logicalKey = "order-fixture:part:1";
  return { jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey, generation: 1,
    inputs: [file], replaceInputs: false, owner: { streamKey: "order-fixture" }, createdAt: env.now(), orderKey: "order-fixture", seq: 1,
    params: { partReceiptVersion: 1, observationPolicy: null, partWorkflow: "whole-order",
      partOrigin: { kind: "hub", nodeId: "node-fixture", orderKey: "order-fixture",
      planGeneration: 1, journalGeneration: "journal-fixture" }, ctx: { v: 1, orderKey: "order-fixture", index: 1,
      file, fp: { size: source.size, mtimeMs: source.mtimeMs } } } };
}
const options = () => ({ taskOutDirs: [], stageDir: null,
  capabilities: [PART_KINDS.upload, QUALIFIED_PART_RECEIPT_CAPABILITY],
  getProcessor: () => fakeProcessor({ kind: PART_KINDS.upload }),
});

describe("node qualified part enrollment wire", () => {
  it("rejects same-inode/size/restored-mtime replay without refreshing the durable queued source", () => {
    const request = job(), before = statSync(request.inputs[0]!);
    const first = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    expect(first.partReceipt?.subject.source.ctimeMs).toBe(before.ctimeMs);
    writeFileSync(request.inputs[0]!, "changed-data");
    utimesSync(request.inputs[0]!, before.atimeMs / 1000, before.mtimeMs / 1000);
    const changed = statSync(request.inputs[0]!);
    expect([changed.ino, changed.size, changed.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]?.state).toBe("rejected");
    expect(handleProcStatus(env.root, [request.jobId])[0]?.partReceipt).toEqual(first.partReceipt);
  });

  it("never silently upgrades an existing receipt missing its enrollment discriminator", () => {
    const request = job();
    const enrolled = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!.partReceipt!;
    const previous = structuredClone(enrolled) as unknown as { subject: { source: Record<string, unknown> } };
    delete previous.subject.source.ctimeMs;
    const bytes = JSON.stringify(previous);
    const database = new DatabaseSync(env.dbPath);
    try {
      database.prepare("UPDATE proc_jobs SET partReceipt=? WHERE jobId=?").run(bytes, request.jobId);
      expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]?.state).toBe("rejected");
      expect(database.prepare("SELECT partReceipt FROM proc_jobs WHERE jobId=?").get(request.jobId)?.partReceipt).toBe(bytes);
    } finally { database.close(); }
    expect(env.open().readPartReceipt(request.jobId).kind).toBe("invalid");
  });
  it("enrolls an explicit null policy as a durable fresh retain-source receipt", () => {
    const request = job();
    const result = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    expect(result).toMatchObject({ jobId: request.jobId, state: "pending", partReceipt: { stage: "queued", policy: null,
      subject: { jobId: request.jobId, source: { path: request.inputs[0] }, account: { targetId: "bilibili-upos" } } } });
    const status = handleProcStatus(env.root, [request.jobId]);
    expect(status[0]?.partReceipt).toEqual(result.partReceipt);
    expect(result.partReceipt?.subject.account.accountHash).toMatch(/^[a-f0-9]{64}$/);
    const store = env.open();
    expect(store.get(request.jobId)?.params.observationPolicy).toBeNull();
  });

  it.each([undefined, false])("rejects an unnormalized node policy %s instead of choosing one", policy => {
    const request = job();
    if (policy === undefined) delete request.params.observationPolicy;
    else request.params.observationPolicy = policy;
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]).toMatchObject({
      state: "rejected", error: expect.stringContaining("Explicit null"),
    });
    expect(handleProcStatus(env.root, [request.jobId])).toEqual([]);
  });

  it("preserves an explicit selected policy without inserting default budgets", () => {
    const request = job();
    const policy = { maxAttempts: 2, maxActiveMs: 100, delaysMs: [0, 10] };
    request.params.observationPolicy = policy;
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]).toMatchObject({
      state: "pending", partReceipt: { policy },
    });
  });

  it("does not upgrade an unversioned historical row when a fresh request reuses its ID", () => {
    const request = job();
    const historical = { ...request, params: { ...request.params } };
    delete historical.params.partReceiptVersion;
    delete historical.params.partOrigin;
    delete historical.params.observationPolicy;
    const legacy = handleEnqueue(env.root, { v: 1, jobs: [historical] }, options()).results[0]!;
    expect(legacy.state).toBe("pending");
    expect(legacy.partReceipt).toBeUndefined();
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]?.state).toBe("rejected");
    expect(env.open().get(request.jobId)?.partReceipt.kind).toBe("legacy-or-missing");
  });

  it.each([{ partReceiptVersion: undefined }, { partReceiptVersion: 2 }, { partWorkflow: "rolling" }])(
    "holds an unpinned or unsupported fresh path %j", changed => {
      const request = job();
      request.params = { ...request.params, ...changed };
      expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]?.state).toBe("rejected");
      expect(handleProcStatus(env.root, [request.jobId])).toEqual([]);
    },
  );

  it("replays the same durable enrollment without rebinding replaced bytes or explicit policy", () => {
    const request = job();
    const first = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    writeFileSync(request.inputs[0]!, "replacement-content");
    const replay = { ...request, params: { ...request.params, observationPolicy: null } };
    const second = handleEnqueue(env.root, { v: 1, jobs: [replay] }, options()).results[0]!;
    expect(second).toMatchObject({ state: "rejected", error: expect.stringContaining("source changed") });
    expect(handleProcStatus(env.root, [request.jobId])[0]?.partReceipt).toEqual(first.partReceipt);
    expect(first.partReceipt?.subject.source.fp.size).not.toBe(statSync(request.inputs[0]!).size);
  });

  it("replays unchanged selected account identity after the same cookie file is renewed", () => {
    const request = job();
    const first = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    writeFileSync(process.env.BILIUP_COOKIE!, JSON.stringify({ cookies: [
      { name: "DedeUserID", value: "synthetic-account" }, { name: "session", value: "synthetic-renewed-token" },
    ] }));
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]).toEqual(first);
    expect(handleProcStatus(env.root, [request.jobId])[0]?.partReceipt).toEqual(first.partReceipt);
  });

  it.each(["account", "unreadable", "target"] as const)("rejects replay after selected %s substitution without rebinding original source", changed => {
    const request = job();
    const first = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    expect(first.partReceipt).toBeDefined();
    writeFileSync(request.inputs[0]!, "replacement-content-must-not-be-enrolled");
    if (changed === "account") writeFileSync(process.env.BILIUP_COOKIE!, JSON.stringify({ cookies: [
      { name: "DedeUserID", value: "synthetic-replacement-account" },
    ] }));
    if (changed === "unreadable") writeFileSync(process.env.BILIUP_COOKIE!, "not-readable-as-credentials");
    if (changed === "target") request.params.targetId = "unsupported-replacement-target";
    const result = handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]!;
    expect(result.state).toBe("rejected");
    expect(handleProcStatus(env.root, [request.jobId])[0]?.partReceipt).toEqual(first.partReceipt);
    expect(env.open().get(request.jobId)?.partReceipt).toMatchObject({ kind: "qualified", receipt: first.partReceipt });
  });

  it("cannot bypass mandatory fresh checks through an unknown enrollment callback option", () => {
    const request = job();
    delete request.params.partReceiptVersion;
    const bypass = vi.fn(() => { throw new Error("Enrollment callback must never run"); });
    const unusedOption = { ...options(), partEnrollment: bypass };
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, unusedOption).results[0]).toMatchObject({ state: "rejected" });
    expect(bypass).not.toHaveBeenCalled();
    expect(handleProcStatus(env.root, [request.jobId])).toEqual([]);
  });

  it("holds invalid policy, missing capability, caller proof and mutated origin", () => {
    const request = job();
    expect(handleEnqueue(env.root, { v: 1, jobs: [{ ...request, params: { ...request.params, observationPolicy: {} } }] },
      options()).results[0]?.state).toBe("rejected");
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, { ...options(), capabilities: [PART_KINDS.upload] })
      .results[0]?.state).toBe("rejected");
    expect(handleEnqueue(env.root, { v: 1, jobs: [{ ...request, params: { ...request.params, partReceipt: {} } }] },
      options()).results[0]?.state).toBe("rejected");
    expect(handleEnqueue(env.root, { v: 1, jobs: [request] }, options()).results[0]?.state).toBe("pending");
    const changed = { ...request, params: { ...request.params, partOrigin: { ...(request.params.partOrigin as object), journalGeneration: "other" } } };
    expect(handleEnqueue(env.root, { v: 1, jobs: [changed] }, options()).results[0]?.state).toBe("rejected");
  });
});
