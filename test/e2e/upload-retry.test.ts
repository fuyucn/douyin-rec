import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL_CLEANUP, Scenario } from "./harness/scenario.js";
import { pastStartMs } from "./harness/fake-recordings.js";
import { expectSubmittedHeld, expectLegalTrail, expectSourceSidecarsKept } from "./harness/invariants.js";
import { ResourcePool } from "../../packages/orchestrator/src/workflow.js";
import { clusterBroadcasts } from "../../packages/orchestrator/src/identity.js";
import type { Transport } from "../../packages/orchestrator/src/transport.js";
import { join } from "node:path";
import { readFileSync, rmSync, statSync } from "node:fs";

let s: Scenario;
afterEach(() => s?.dispose());

const THREE = ["主播甲_2026-06-27.mp4", "主播甲_2026-06-27_danmu.mp4", "主播甲_2026-06-27_livechat.mp4"];
const rec = (sc: Scenario): void => {
  sc.record({ sessions: [{ startMs: pastStartMs(0, 10, 0), segments: 3, segSec: 600 }] });
};
const create = (): Promise<Scenario> => Scenario.create({ cfg: { cleanup: FULL_CLEANUP } });
const tsLeft = (sc: Scenario): number => sc.recordingFiles().filter((f) => f.endsWith(".ts")).length;

async function expectHeldAfterRestart(scenario: Scenario, key: string): Promise<void> {
  const snapshot = () => [...scenario.sessions.flatMap((session) => [...session.tsFiles, session.xmlPath, session.sessionJson]),
    ...scenario.stageResidue().map((file) => join(scenario.stageDir, file))].map((file) => {
    const stats = statSync(file);
    return { file, bytes: readFileSync(file).toString("hex"), dev: stats.dev, ino: stats.ino,
      size: stats.size, links: stats.nlink, mtime: stats.mtimeMs, ctime: stats.ctimeMs };
  });
  const retained = snapshot();
  const calls = scenario.fake.calls.length;
  const journal = scenario.ledger.get(key)!.uploadJournal;
  expect(scenario.jobState(key)).toBe("needs_manual");
  expect(scenario.ledger.get(key)?.bv).toBe(scenario.fake.onlyArchive.bv);
  expect(scenario.ledger.doneParts(key, "append_danmu")).toEqual(new Set());
  expect(scenario.ledger.doneParts(key, "append_livechat")).toEqual(new Set());
  expect(scenario.fake.draftCount).toBe(1);
  expect(scenario.fake.onlyArchive).toMatchObject({ watermarkOff: true, onlySelf: true });
  for (const call of scenario.fake.calls.filter((entry) => entry.op === "append")) {
    expect(call.argv).toContain('{"watermark":{"state":0}}');
    const visibilityIndex = call.argv.indexOf("--is-only-self");
    expect(visibilityIndex >= 0 && call.argv[visibilityIndex + 1] === "1").toBe(true);
  }
  expectSourceSidecarsKept(scenario);
  await scenario.restart();
  await scenario.reconcile();
  expect(scenario.jobState(key)).toBe("needs_manual");
  expect(scenario.fake.calls).toHaveLength(calls);
  expect(scenario.ledger.get(key)!.uploadJournal).toBe(journal);
  expect(scenario.ledger.doneParts(key, "append_danmu")).toEqual(new Set());
  expect(scenario.ledger.doneParts(key, "append_livechat")).toEqual(new Set());
  expect(snapshot()).toEqual(retained);
  expect(tsLeft(scenario)).toBe(3);
  expectLegalTrail(scenario, key);
  expect(scenario.ledgerRejections()).toEqual([]);
}

describe("e2e: 上传超时/故障后的重试与降级", () => {
  it("明确限流回队列并跨重启续跑(merge=case,op=case),只建一稿且不重复分P (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([
    [true, "upload"], [true, "append"], [false, "upload"], [false, "append"],
  ] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mergeSegments, op) => {
    s = await Scenario.create({ cfg: { steps: { mergeSegments }, cleanup: FULL_CLEANUP },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) } });
    rec(s); s.fake.inject({ op, mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    const queued = s.ledger.get(key)!;
    expect(queued).toMatchObject({ state: "failed", fails: 0,
      failureClass: op === "upload" ? "safe-retry" : "resume-append" });
    expect(queued.nextAttemptAt).toBeGreaterThan(Date.now());
    const calls = s.fake.calls.length;
    await s.reconcile();
    expect(s.fake.calls).toHaveLength(calls);
    expect(tsLeft(s)).toBe(3);
    await s.restart();
    s.ledger.setFailurePlan(key, { failureClass: queued.failureClass, nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, key, { parts: mergeSegments ? 3 : 9 }), { timeout: 4_000 });
    expect(s.fake.draftCount).toBe(1);
    const accepted = s.fake.calls.filter((call) => call.outcome === "ok").flatMap((call) => call.files);
    expect(new Set(accepted).size).toBe(accepted.length);
    expectLegalTrail(s, key);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retries master upload after configured node-side upload falls back on unsupported transport", async () => {
    s = await Scenario.create({
      cfg: { steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false }, cleanup: FULL_CLEANUP },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });

    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", fails: 0, failureClass: "safe-retry" });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);

    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, key, { parts: 1 }), { timeout: 4_000 });

    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("retries master upload after the node-side disk gate falls back", async () => {
    const nodePipeline = vi.fn(async (_spec: Parameters<NonNullable<Transport["nodePipeline"]>>[0]) => {
      throw new Error("node-side pipeline should not run below the disk threshold");
    });
    s = await Scenario.create({
      cfg: {
        diskMinGB: 10,
        steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false },
        cleanup: FULL_CLEANUP,
      },
      wrapTransport: (base) => {
        const transport = base as unknown as Transport;
        transport.nodeCapabilities = async () => ({ biliup: true, cookies: true, diskFreeGB: 1, cjkFonts: false });
        transport.nodePipeline = nodePipeline;
        return transport;
      },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });

    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", fails: 0, failureClass: "safe-retry" });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
    expect(nodePipeline).not.toHaveBeenCalled();

    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, key, { parts: 1 }), { timeout: 4_000 });

    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(1);
    expect(nodePipeline).not.toHaveBeenCalled();
  });

  it("due retry maps a -N job to its broadcast, waits through live state, then posts once", async () => {
    let recording = false;
    s = await Scenario.create({
      cfg: { cleanup: FULL_CLEANUP },
      wrapTransport: (base) => {
        const transport = base as unknown as Transport;
        transport.isDone = async () => !recording;
        return transport;
      },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    const inventory = await s.transport.listInventory();
    const baseKey = clusterBroadcasts([{ workerId: "local", recordings: inventory.recordings }], 0, "douyin")[0]!.streamKey;
    const retryKey = baseKey + "-1";
    s.fake.inject({ op: "upload", mode: "rate-limit" });

    const first = await s.reconciler.runNow({ streamKey: retryKey, wait: true, force: true });
    expect(first).toMatchObject({ ok: true, code: 200, streamKey: retryKey });
    expect(s.ledger.get(retryKey)).toMatchObject({ state: "failed", fails: 0, failureClass: "safe-retry" });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);

    s.ledger.setFailurePlan(retryKey, { failureClass: "safe-retry", nextAttemptAt: 0 });
    recording = true;
    await s.reconciler.pollUploadRetries();
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
    expect(s.ledger.get(retryKey)?.nextAttemptAt).toBeGreaterThan(Date.now());

    recording = false;
    s.ledger.setFailurePlan(retryKey, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, retryKey, { parts: 3 }), { timeout: 4_000 });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("forced new submission cancels a sibling safe retry before creating its archive", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const baseKey = s.onlyKey();
    expect(s.ledger.get(baseKey)).toMatchObject({ state: "failed", failureClass: "safe-retry" });

    const forced = await s.reconciler.runNow({ streamKey: baseKey + "-1", wait: true, force: true });
    expect(forced).toMatchObject({ ok: true, code: 200, streamKey: baseKey + "-1" });
    expect(s.jobState(baseKey)).toBe("needs_manual");
    expect(s.fake.draftCount).toBe(1);

    await s.reconciler.pollUploadRetries();
    expect(s.fake.draftCount).toBe(1);
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
  });

  it("does not recreate a master retry after switching the room to stage mode", async () => {
    s = await Scenario.create({
      cfg: { cleanup: FULL_CLEANUP },
      shellFault: (command) => /\\bmerge\\b/.test(command),
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", failureClass: "safe-retry" });

    s.patchConfig({ uploadMode: "stage" });
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();

    expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", failureClass: null, nextAttemptAt: null });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
  });

  it("ordinary pipeline retry parks when a sibling -N job may still submit", async () => {
    s = await Scenario.create({
      cfg: { cleanup: FULL_CLEANUP },
      shellFault: () => true,
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    await s.reconcile();
    const baseKey = s.onlyKey();
    const sibling = baseKey + "-1";
    expect(s.jobState(baseKey)).toBe("failed");
    s.ledger.upsertPending(sibling);

    await s.reconcile();

    expect(s.jobState(baseKey)).toBe("needs_manual");
    expect(s.ledger.get(baseKey)?.error).toContain(sibling);
    expect(s.fake.draftCount).toBe(0);
  });

  it("an automatic retry stops if a same-broadcast sibling already owns a BV", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    const sibling = key + "-1";
    s.ledger.upsertPending(sibling);
    s.ledger.markDone(sibling, "existing-broadcast-archive");
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });

    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expect(s.jobState(key)).toBe("needs_manual"));

    expect(s.ledger.get(key)?.error).toContain("existing-broadcast-archive");
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("keeps a proven master retry on the master path when node-side capability later appears", async () => {
    let diskFreeGB = 1;
    const nodePipeline = vi.fn(async (_spec: Parameters<NonNullable<Transport["nodePipeline"]>>[0]) => {
      throw new Error("node-side pipeline must not take over a master retry");
    });
    s = await Scenario.create({
      cfg: {
        diskMinGB: 10,
        steps: { nodeSideUpload: true, burnDanmu: false, burnLivechat: false },
        cleanup: FULL_CLEANUP,
      },
      wrapTransport: (base) => {
        const transport = base as unknown as Transport;
        transport.nodeCapabilities = async () => ({ biliup: true, cookies: true, diskFreeGB, cjkFonts: false });
        transport.nodePipeline = nodePipeline;
        return transport;
      },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) },
    });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", failureClass: "safe-retry" });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);

    diskFreeGB = 100;
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, key, { parts: 1 }), { timeout: 4_000 });

    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(1);
    expect(nodePipeline).not.toHaveBeenCalled();
  });

  it("runNow preserves an expired upload retry classification through the real pipeline", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
    } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();

    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", fails: 0, failureClass: "safe-retry" });
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });

    const result = await s.reconciler.runNow({ streamKey: key, wait: true, force: true });

    expect(result.ok).toBe(true);
    expectSubmittedHeld(s, key, { parts: 3 });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(1);
  });

  it("a forced -N run supersedes a proven sibling retry before creating one archive", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
    } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)).toMatchObject({ state: "failed", failureClass: "safe-retry" });
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });

    const denied = await s.reconciler.runNow({ streamKey: key + "-1", wait: true });
    expect(denied).toMatchObject({ ok: false, code: 409 });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);

    const forced = await s.reconciler.runNow({ streamKey: key + "-1", wait: true, force: true });
    expect(forced.ok).toBe(true);
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key + "-1")).toMatchObject({ state: "failed", fails: 0, failureClass: "safe-retry" });
    expect(s.fake.draftCount).toBe(0);
    s.ledger.setFailurePlan(key + "-1", { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconciler.pollUploadRetries();
    await vi.waitFor(() => expectSubmittedHeld(s, key + "-1", { parts: 3 }), { timeout: 4_000 });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(3);
    expect(s.fake.draftCount).toBe(1);
  });

  it("a worker-restricted manual run does not schedule a retry with a different source plan", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
    } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    s.fake.inject({ op: "upload", mode: "rate-limit" });

    const result = await s.reconciler.runNow({ streamKey: key, winnerWorker: "local", wait: true, force: true });

    expect(result.ok).toBe(true);
    expect(s.ledger.get(key)).toMatchObject({ state: "needs_manual", failureClass: null, nextAttemptAt: null });
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(2);
    expect(s.fake.draftCount).toBe(0);
  });

  it("a due retry defers while the source broadcast is still recording", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
    } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    const transport = s.transports.get("local")!;
    s.transports.set("local", { ...transport, isDone: async () => false });

    await s.reconciler.pollUploadRetries();

    expect(s.ledger.get(key)).toMatchObject({ state: "failed", failureClass: "safe-retry" });
    expect(s.ledger.get(key)!.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(1);
    expect(s.fake.draftCount).toBe(0);
  });

  it("repeated single-file rate limits stop after the configured failure budget", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
    } });
    rec(s);
    s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    for (let attempt = 2; attempt <= 3; attempt++) {
      s.fake.inject({ op: "upload", mode: "rate-limit" });
      s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
      await s.reconcile();
      if (attempt < 3) expect(s.ledger.get(key)).toMatchObject({ state: "failed", failureClass: "safe-retry" });
    }

    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("自动重试上限");
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(3);
    expect(s.fake.draftCount).toBe(0);
    expect(s.notifications.filter((event) => "message" in event && event.message?.includes("已自动回队列"))).toHaveLength(1);
  });

  it("退避期间过滤规则变化不能让旧下标跳过另一源段并误删源", async () => {
    s = await Scenario.create({ cfg: { minSegmentSec: 2,
      steps: { mergeSegments: false, burnDanmu: false, burnLivechat: false }, cleanup: FULL_CLEANUP },
      deps: { pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }),
        segmentDuration: async (file) => file.endsWith("_000.ts") ? 10 : 30 } });
    rec(s); s.fake.inject({ op: "append", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)?.failureClass).toBe("resume-append");
    const before = s.fake.calls.length;
    s.patchConfig({ minSegmentSec: 20 });
    s.ledger.setFailurePlan(key, { failureClass: "resume-append", nextAttemptAt: 0 });
    await s.reconcile();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("plan changed");
    expect(s.fake.calls).toHaveLength(before);
    expect(s.fake.onlyArchive.parts).toHaveLength(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("历史限流不能把后来产物缺失误分类为限流重试", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) } });
    rec(s); s.fake.inject({ op: "upload", mode: "rate-limit" });
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.ledger.get(key)?.fails).toBe(0);
    rmSync(join(s.stageSubOf(key), THREE[0]));
    const uploadCalls = s.fake.calls.filter((call) => call.op === "upload").length;
    s.ledger.setFailurePlan(key, { failureClass: "safe-retry", nextAttemptAt: 0 });
    await s.reconcile();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.fails).toBe(0);
    expect(s.fake.calls.filter((call) => call.op === "upload")).toHaveLength(uploadCalls);
    expect(tsLeft(s)).toBe(3);
  });

  it("立即执行的 case 限流同样不计失败并进入自动队列 (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["upload", "append"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (op) => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: {
      pool: new ResourcePool({ minBurnFreeMemMB: 0, uploadRateLimit: 0, uploadCooldownMs: 0 }) } });
    rec(s); s.fake.inject({ op, mode: "rate-limit" });
    const keys = await s.transports.get("local")!.listInventory();
    expect(keys.recordings.length).toBeGreaterThan(0);
    const key = "douyin:" + keys.recordings[0].roomSlug + ":2026-06-27";
    await s.reconciler.runNow({ streamKey: key, wait: true, force: true });
    const job = s.ledger.get(key)!;
    expect(job).toMatchObject({ state: "failed", fails: 0,
      failureClass: op === "upload" ? "safe-retry" : "resume-append" });
    expect(job.nextAttemptAt).toBeGreaterThan(Date.now());
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("P1 建稿网关超时 → 主控禁止内部换线重发未知建稿", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "upload", mode: "gateway-timeout" });
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.fake.calls.filter((c) => c.op === "upload")).toHaveLength(1);
    expect(s.fake.draftCount).toBe(0);
    expect(tsLeft(s)).toBe(3);
  });

  it("append 整次包装网关超时 → 客户端缺少未提交证明,转人工且不重发", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "append", mode: "gateway-timeout", times: 5 }); // 5 条线路全败 = 一次包装调用失败
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.fake.calls.filter((c) => c.op === "append" && c.outcome === "rejected")).toHaveLength(1);
    const before = s.fake.calls.length;
    await s.restart(); await s.reconcile();
    expect(s.fake.calls).toHaveLength(before);
    expect(s.fake.draftCount).toBe(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("append 已提交但回读延迟超过内部窗口 → 仍只发一次,不换线路", async () => {
    s = await create(); rec(s);
    s.fake.countLagReads = 50;
    s.fake.inject({ op: "append", mode: "ambiguous" });
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.fake.calls.filter((c) => c.op === "append")).toHaveLength(1);
    expect(s.fake.onlyArchive.parts).toHaveLength(2);
    const before = s.fake.calls.length;
    await s.restart(); await s.reconcile();
    expect(s.fake.calls).toHaveLength(before);
    expect(tsLeft(s)).toBe(3);
  });

  it("holds an append with a lost response despite readable counts, without reposting", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "append", mode: "ambiguous" });
    await s.reconcile();
    expect(s.fake.onlyArchive.parts).toEqual(THREE.slice(0, 2));
    await expectHeldAfterRestart(s, s.onlyKey());
    expect(s.fake.calls.filter((c) => c.files[0]?.endsWith("_danmu.mp4"))).toHaveLength(1);
  });

  it("append 进程被杀 → 不能从退出码证明未提交,重启仍不重传", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "append", mode: "killed" });
    await s.reconcile();
    const calls = s.fake.calls.length;
    await s.restart();
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.fake.calls).toHaveLength(calls);
    expect(s.fake.draftCount).toBe(1);
    expect(tsLeft(s)).toBe(3);
  });

  it("建稿完成后、追加前进程重启 → 当前口径:上传类节点被中断视为不确定,转人工;不重复建稿、不再上传、保留源", async () => {
    // 现行为:append 中途进程死亡 → sweep 标「进程重启中断」→ 上传类节点禁止自动重试 → needs_manual
    // (保守取舍:不确定服务端是否已追加,不盲目续传)。若将来改成可按分P数续跑,改这里的期望即可。
    // staleMs=0:生产里僵尸 merging job 要等 600s 才被 sweep,这里视作重启已过去足够久。
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, staleMs: 0 }); rec(s);
    s.fake.inject({ op: "append", mode: "hang" }); // 第一次 append 调用中途「进程死亡」
    void s.reconcile(); // 永不返回;重启后丢弃
    for (let i = 0; i < 200 && !s.fake.calls.some((c) => c.outcome === "hung"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(s.fake.calls.some((c) => c.outcome === "hung"), "应已卡在 append").toBe(true);
    const calls = s.fake.calls.length;
    await s.restart();
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.fake.calls, "转人工后不得再有任何上传调用").toHaveLength(calls);
    expect(s.fake.draftCount, "没有第二份稿").toBe(1);
    expect(tsLeft(s), "不得删源").toBe(3);
    expectSourceSidecarsKept(s);
    expectLegalTrail(s, key);
    expect(s.ledgerRejections()).toEqual([]);
  });

  it("append 结果不确定且分P数不可查 → 不重传:失败→转人工,源与 stage 成品保留,不重复建稿", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "append", mode: "ambiguous" });
    s.fake.countAvailable = false;
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("append-ambiguous");
    const calls = s.fake.calls.length;
    await s.restart();
    await s.reconcile();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.fake.calls, "转人工后不得再有任何上传调用").toHaveLength(calls);
    expect(s.fake.draftCount).toBe(1);
    expect(tsLeft(s), "不确定时不得删源").toBe(3);
    expectSourceSidecarsKept(s);
    expectLegalTrail(s, key);
    expect(s.ledgerRejections()).toEqual([]);
  });

  it("P1 建稿被杀但服务端已提交(BV 未知)→ 绝不重建稿:转人工", async () => {
    s = await create(); rec(s);
    s.fake.inject({ op: "upload", mode: "killed", applied: true });
    await s.reconcile();
    await s.restart();
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.fake.draftCount, "没有第二份稿").toBe(1);
    expect(s.fake.calls.filter((c) => c.op === "upload")).toHaveLength(1);
    expect(tsLeft(s)).toBe(3);
    expectLegalTrail(s, key);
    expect(s.ledgerRejections()).toEqual([]);
  });

  it("P1 所有线路都超时(服务端从未提交)→ 当前口径:转人工、不建稿、保留源", async () => {
    // 现行为:upload_plain 失败一律视为「不可自动重试」(UNSAFE_RETRY_NODES)。
    // 即使确认没建稿也不自动重来——保守取舍;若将来放宽,改这里的期望即可。
    s = await create(); rec(s);
    s.fake.inject({ op: "upload", mode: "timeout", times: 5 });
    await s.reconcile();
    await s.restart();
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.fake.draftCount).toBe(0);
    expect(tsLeft(s)).toBe(3);
    expect(s.ledgerRejections()).toEqual([]);
  });

  it("fake: countLagReads keeps the pre-append count for N reads", async () => {
    // appendGroup 成功后现在也会回读并消耗 lag（生产行为）；这里用不带 countParts 的裸 append 验证 fake 语义。
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: { countParts: undefined } }); rec(s);
    await s.reconcile();
    const bv = s.fake.onlyArchive.bv;
    expect(s.fake.onlyArchive.parts).toHaveLength(3);
    s.fake.countLagReads = 2;
    await s.fake.appendGroup({ cookies: "", bv, files: ["lag-probe.mp4"] });
    expect(s.fake.onlyArchive.parts).toHaveLength(4);
    // 提交后前两次读仍是提交前的分 P 数，第三次才看到真实值。
    expect(await s.fake.countVideoParts(bv)).toBe(3);
    expect(await s.fake.countVideoParts(bv)).toBe(3);
    expect(await s.fake.countVideoParts(bv)).toBe(4);
  });

  it("holds accepted missing parts before later uploads and retains sources (merge=case) (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mergeSegments) => {
    s = await Scenario.create({ cfg: { steps: { mergeSegments }, cleanup: FULL_CLEANUP } }); rec(s);
    s.fake.inject({ op: "append", mode: "drop", match: (files) => files.some((f) => f.endsWith("_danmu.mp4")) });
    await s.reconcile();
    const key = s.onlyKey();
    const appended = s.fake.calls.filter((c) => c.op === "append");
    expect(appended.some((call) => call.files.some((file) => file.endsWith("_livechat.mp4")))).toBe(false);
    expect(s.fake.onlyArchive.parts).toHaveLength(mergeSegments ? 1 : 3);
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("[append-ambiguous]");
    expect(tsLeft(s)).toBe(3);
    expectSourceSidecarsKept(s);
    await expectHeldAfterRestart(s, key);
    const calls = s.fake.calls.length;
    await s.restart();
    await s.reconcile();
    expect(s.fake.calls).toHaveLength(calls);
    expect(tsLeft(s)).toBe(3);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("uploads each later part once while visibility lags, then holds without a count-based finalizer (merge=case) (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mergeSegments) => {
    let finalReads = 0;
    s = await Scenario.create({
      cfg: { steps: { mergeSegments }, cleanup: FULL_CLEANUP },
      deps: {
        countParts: async () => {
          finalReads++;
          expect(tsLeft(s)).toBe(3);
          expect(s.fake.calls.some((call) => call.files.some((file) => file.endsWith("_livechat.mp4")))).toBe(true);
          return finalReads < 3 ? 1 : s.fake.onlyArchive.parts.length;
        },
      },
    });
    rec(s);
    s.fake.countLagReads = 6;
    await s.reconcile();
    expect(finalReads).toBe(0);
    expect(s.fake.calls.some((call) => call.files.some((file) => file.endsWith("_livechat.mp4")))).toBe(true);
    expectSubmittedHeld(s, s.onlyKey(), { parts: mergeSegments ? 3 : 9 });
    const appendedFiles = s.fake.calls.filter((call) => call.op === "append").flatMap((call) => call.files);
    expect(new Set(appendedFiles).size).toBe(appendedFiles.length);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("keeps immediate append verification without a final reader", async () => {
    s = await Scenario.create({ cfg: { cleanup: FULL_CLEANUP }, deps: { countParts: undefined } });
    rec(s);
    s.fake.inject({ op: "append", mode: "drop", match: (files) => files.some((file) => file.endsWith("_danmu.mp4")) });
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.fake.calls.some((call) => call.files.some((file) => file.endsWith("_livechat.mp4")))).toBe(false);
    expect(tsLeft(s)).toBe(3);
  });

  it("append applied but response lost + delayed readback → must not append twice (#66)", async () => {
    s = await create(); rec(s);
    s.fake.countLagReads = 1;
    s.fake.inject({ op: "append", mode: "ambiguous" });
    await s.reconcile();
    expect(s.fake.calls.filter((c) => c.files[0]?.endsWith("_danmu.mp4")), "danmu appended once").toHaveLength(1);
    expect(s.fake.onlyArchive.parts).toEqual(THREE.slice(0, 2));
    await expectHeldAfterRestart(s, s.onlyKey());
  });
});
