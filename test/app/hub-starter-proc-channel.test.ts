import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskStore } from "../../packages/app/src/index.js";
import { _resetProcessors, jobIdOf, PART_KINDS, QUALIFIED_PART_RECEIPT_CAPABILITY, registerProcessor, type ProcessJob } from "@drec/core";
import * as orchestrator from "../../packages/orchestrator/src/index.js";
import { createHubStarter } from "../../packages/hub-compose/src/hub-starter.js";
import { setReceiptSettings } from "../../packages/hub-compose/src/hub-runtime.js";
import { fakeProcessor, makeEnv, type Env } from "../proc-queue/helpers.js";

let env: Env;
let tasks: TaskStore;
beforeEach(() => {
  env = makeEnv();
  env.open();
  tasks = new TaskStore(env.dbPath);
  _resetProcessors();
  orchestrator._resetTransports();
  vi.stubEnv("DOUYIN_REC_ROOT", env.root);
  vi.stubEnv("DOUYIN_REC_DB", env.dbPath);
  const directory = join(env.root, "config", "biliup");
  mkdirSync(directory, { recursive: true });
  const cookies = join(directory, "cookies.json");
  writeFileSync(cookies, JSON.stringify({ cookies: [{ name: "DedeUserID", value: "synthetic-local-account" }] }));
  vi.stubEnv("BILIUP_COOKIE", cookies);
});
afterEach(() => {
  vi.restoreAllMocks();
  orchestrator._resetTransports();
  _resetProcessors();
  setReceiptSettings(undefined);
  tasks.close();
  env.cleanup();
  vi.unstubAllEnvs();
});

function uploadJob(): ProcessJob {
  const file = realpathSync(env.file("local-part.ts", "source-bytes"));
  const fingerprint = statSync(file);
  const orderKey = "local-hub-order";
  const logicalKey = orderKey + ":part:1";
  return { jobId: jobIdOf(PART_KINDS.upload, logicalKey, 1), kind: PART_KINDS.upload, logicalKey,
    generation: 1, inputs: [file], replaceInputs: false, owner: { streamKey: orderKey }, createdAt: env.now(), orderKey, seq: 1,
    params: { partReceiptVersion: 1, partWorkflow: "whole-order", observationPolicy: null,
      partOrigin: { kind: "hub", nodeId: "local", orderKey, planGeneration: 1, journalGeneration: "existing-local-journal" },
      ctx: { v: 1, orderKey, index: 1, file, fp: { size: fingerprint.size, mtimeMs: fingerprint.mtimeMs } } } };
}

async function localChannel(): Promise<orchestrator.Transport> {
  const stopAfterRegistration = new Error("Local channel registered; do not start orchestration");
  const register = orchestrator.registerBuiltinTransports;
  vi.spyOn(orchestrator, "registerBuiltinTransports").mockImplementation(deps => {
    register(deps);
    throw stopAfterRegistration;
  });
  const starter = createHubStarter({ localRoomProbes: (_root, _deps, fallback) => fallback, masterUploadAccountKey: () => "synthetic-local-account" });
  await expect(starter.start({ hubConfigJson: JSON.stringify({ workers: [] }), dbPath: env.dbPath, store: tasks,
    manager: { isRecording: () => false, isRunning: () => false, stop: async () => {}, requestStop: () => {} },
    onEvent: vi.fn(), log: vi.fn(), warn: vi.fn(),
  })).rejects.toBe(stopAfterRegistration);
  return orchestrator.getTransport({ id: "local", kind: "local", dataRoot: env.root });
}

describe("Hub starter actual local proc channel", () => {
  it("uses advertised processor capabilities to durably enroll a qualified local upload", async () => {
    registerProcessor(fakeProcessor({ kind: PART_KINDS.upload, capabilities: [QUALIFIED_PART_RECEIPT_CAPABILITY] }));
    const transport = await localChannel();
    const job = uploadJob();
    const result = await transport.enqueue!({ v: 1, jobs: [job] });
    expect(result.results[0]).toMatchObject({ jobId: job.jobId, state: "pending",
      partReceipt: { stage: "queued", policy: null, subject: { jobId: job.jobId, source: { path: job.inputs[0] } } } });
    expect((await transport.procStatus!([job.jobId]))[0]?.partReceipt).toEqual(result.results[0]!.partReceipt);
    expect(env.open().get(job.jobId)?.partReceipt.kind).toBe("qualified");
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });

  it("retains the same strict enrollment rejection when the registered kind lacks qualified capability", async () => {
    registerProcessor(fakeProcessor({ kind: PART_KINDS.upload }));
    const transport = await localChannel();
    const job = uploadJob();
    expect((await transport.enqueue!({ v: 1, jobs: [job] })).results[0]).toMatchObject({ state: "rejected",
      error: expect.stringContaining("Qualified part receipt capability") });
    expect(await transport.procStatus!([job.jobId])).toEqual([]);
    expect(env.open().get(job.jobId)).toBeNull();
    expect(existsSync(job.inputs[0]!)).toBe(true);
  });
});
