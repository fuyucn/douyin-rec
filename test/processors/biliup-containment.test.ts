import { afterEach, describe, expect, it, vi } from "vitest";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyRetryableFailure, isUncertainOutcome, SLOT_BUSY_MARKER, type ProcessContext, type ProcessJob, type UploadSlot } from "@drec/core";
import { aliasPartFiles, makeBiliupProcessor, type BiliupDeps } from "../../packages/bilibili-upload/src/biliup.js";

const archiveId = ["BV1", "aaaaaaaaa"].join("");
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inventory(root: string): unknown {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, nlink: stat.nlink,
      ...(stat.isDirectory() ? { children: inventory(path) } : { bytes: readFileSync(path) }) };
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "biliup-containment-"));
  roots.push(root);
  const inputs = Array.from({ length: 3 }, (_, index) => {
    const path = join(root, "part-" + index + ".mp4");
    writeFileSync(path, "original-part-" + index);
    return path;
  });
  const titleCtx = { sessionBase: "fixture", startMs: 1, timeZone: "UTC" };
  const aliases = aliasPartFiles(inputs, "{part}-{parts}", titleCtx);
  expect(aliases.every(path => !inputs.includes(path))).toBe(true);
  const before = inventory(root), state: Record<string, unknown> = {};
  const checkpoint = vi.fn<NonNullable<ProcessContext["setState"]>>(patch => { Object.assign(state, patch); });
  const context: ProcessContext = { log: vi.fn(), alert: vi.fn(), markProgress: vi.fn(), assertLease: vi.fn(),
    signal: new AbortController().signal, setState: checkpoint };
  const job: ProcessJob & { attempts: number; bv?: string; seasonState?: "pending" } = { jobId: "biliup:containment#g1", kind: "biliup", logicalKey: "containment", generation: 1,
    attempts: 1, inputs, params: { cookies: "fixture-login", title: "fixture", tid: 21, tag: "fixture", expectedDurationSec: 60 },
    replaceInputs: false, owner: { taskId: 1 }, createdAt: 1 };
  let nextPid = 100;
  const run = vi.fn<NonNullable<BiliupDeps["run"]>>(async (argv, hooks) => {
    hooks?.onSpawn?.(++nextPid);
    return argv.includes("upload") ? archiveId : "ok";
  });
  const lookup = vi.fn(async (_argv: string[]) => "[]");
  const countParts = vi.fn<NonNullable<BiliupDeps["countParts"]>>(async () => null);
  const kill = vi.fn<NonNullable<BiliupDeps["kill"]>>();
  const deps: BiliupDeps = { run, countParts, kill, lookup: { run: lookup, trustNo: true }, probe: () => null,
    readAcked: () => new Map(), tickMs: 5, killGraceMs: 5 };
  const slot = { index: null, acquire: vi.fn(async () => true), release: vi.fn(), touch: vi.fn(), close: vi.fn() };
  const processor = (overrides: BiliupDeps = {}) => makeBiliupProcessor({ ...deps, ...overrides });
  const assertRetained = () => expect(inventory(root)).toEqual(before);
  const assertHeld = (outcome: unknown, calls: number, knownArchive = true) => {
    expect(isUncertainOutcome(outcome)).toBe(true);
    expect(outcome).not.toHaveProperty("retry");
    expect(outcome).not.toHaveProperty("outputs");
    expect(run).toHaveBeenCalledTimes(calls);
    expect(kill).not.toHaveBeenCalled();
    if (knownArchive) expect(String(outcome)).toContain(archiveId);
    assertRetained();
  };
  return { root, job, state, titleCtx, aliases, context, checkpoint, run, lookup, countParts, kill, slot,
    processor, assertRetained, assertHeld };
}

describe("node biliup uncertain containment", () => {
  it("persisted archive does not use remote count case to append or declare completion (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([null, 0, 1, 3, 99]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async count => {
    const test = fixture();
    test.job.bv = archiveId;
    test.job.seasonState = "pending";
    Object.assign(test.job.params, { seasonSectionId: 123, partTitleTemplate: "{part}-{parts}", titleCtx: test.titleCtx });
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("unexpected season request"); });
    vi.stubGlobal("fetch", fetchImpl);
    test.countParts.mockResolvedValue(count);
    const rowBefore = structuredClone(test.job);
    const outcome = await test.processor().run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 0);
    expect(test.job).toEqual(rowBefore);
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.lookup).not.toHaveBeenCalled();
    expect(test.checkpoint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("a throwing counter and explicit params archive cannot bypass persisted-row hold", async () => {
    const test = fixture();
    test.job.bv = archiveId;
    Object.assign(test.job.params, { bv: archiveId });
    test.countParts.mockRejectedValue(new Error("counter unavailable"));
    const outcome = await test.processor().run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 0);
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.lookup).not.toHaveBeenCalled();
    expect(test.checkpoint).not.toHaveBeenCalled();
    expect(test.job.bv).toBe(archiveId);
  });

  it("verifyStopped stays uncertain without consulting case archive lookup (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["negative", "unavailable"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async proof => {
    const test = fixture();
    if (proof === "unavailable") test.lookup.mockRejectedValue(new Error("lookup unavailable"));
    expect(await test.processor().verifyStopped!(test.job, test.context)).toBe("uncertain");
    expect(test.lookup).not.toHaveBeenCalled();
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.run).not.toHaveBeenCalled();
    expect(test.checkpoint).not.toHaveBeenCalled();
    test.assertRetained();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("zero-dispatch explicit append can yield a busy slot without inventing an uncertain submission", async () => {
    const test = fixture();
    Object.assign(test.job.params, { bv: archiveId });
    test.slot.acquire.mockResolvedValue(false);
    const outcome = await test.processor({ slot: test.slot as unknown as UploadSlot }).run(test.job, test.context);
    expect(outcome).toMatchObject({ outputs: [], retry: { reason: "slot-busy" } });
    expect(test.run).not.toHaveBeenCalled();
    expect(test.slot.release).not.toHaveBeenCalled();
    expect(test.lookup).not.toHaveBeenCalled();
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.checkpoint).not.toHaveBeenCalledWith(expect.objectContaining({ bv: expect.anything() }));
    test.assertRetained();
  });

  it("a busy next slot after create retains the archive and a fresh processor cannot replay it", async () => {
    const test = fixture();
    test.slot.acquire.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const outcome = await test.processor({ slot: test.slot as unknown as UploadSlot }).run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1);
    expect(test.state).toMatchObject({ bv: archiveId, targetState: { targetId: "bilibili-biliup", archiveId } });
    expect(test.slot.acquire).toHaveBeenCalledTimes(2);
    expect(test.slot.release).toHaveBeenCalledTimes(1);
    expect(test.countParts).not.toHaveBeenCalled();
    const restartedJob = { ...test.job, ...structuredClone(test.state), bv: archiveId, attempts: 2 };
    const rowBefore = structuredClone(restartedJob), stateBefore = structuredClone(test.state);
    const checkpointCalls = test.checkpoint.mock.calls.length, lookupCalls = test.lookup.mock.calls.length;
    const restartedOutcome = await test.processor({ slot: test.slot as unknown as UploadSlot })
      .run(restartedJob, test.context).catch((error: unknown) => error);
    test.assertHeld(restartedOutcome, 1);
    expect(restartedJob).toEqual(rowBefore);
    expect(test.state).toEqual(stateBefore);
    expect(test.checkpoint).toHaveBeenCalledTimes(checkpointCalls);
    expect(test.lookup).toHaveBeenCalledTimes(lookupCalls);
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.slot.acquire).toHaveBeenCalledTimes(2);
    expect(test.slot.release).toHaveBeenCalledTimes(1);
  });

  it("a slot-busy-shaped error after actual child dispatch cannot yield the job for retry", async () => {
    const test = fixture();
    test.run.mockImplementationOnce(async (_argv, hooks) => {
      hooks?.onSpawn?.(101);
      throw new Error(SLOT_BUSY_MARKER);
    });
    const outcome = await test.processor().run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1, false);
    expect(test.state.bv).toBeUndefined();
    expect(test.countParts).not.toHaveBeenCalled();
  });

  it("post-dispatch mixed error case cannot escape as retryable (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (['{"code":601}; connection reset after submit', '{"code":21566}; network response missing']).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async message => {
    const test = fixture();
    const originalError = new Error(message);
    expect(classifyRetryableFailure(originalError)).toEqual({
      kind: "rate-limit", code: "rate-limit", retry: true, countsAsFailure: false,
    });
    test.run.mockImplementationOnce(async (_argv, hooks) => {
      hooks?.onSpawn?.(101);
      hooks?.onLine?.("All files uploaded successfully");
      throw originalError;
    });
    const outcome = await test.processor().run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1, false);
    expect(String(outcome)).toContain(message);
    expect(test.countParts).not.toHaveBeenCalled();
    expect(test.lookup).toHaveBeenCalledTimes(3);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("create ACK survives a throwing slot release before any append can start", async () => {
    const test = fixture();
    test.slot.release.mockImplementation(() => { throw new Error("slot release failed"); });
    const outcome = await test.processor({ slot: test.slot as unknown as UploadSlot }).run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1);
    expect(test.slot.acquire).toHaveBeenCalledTimes(1);
    expect(test.slot.release).toHaveBeenCalledTimes(1);
    expect(test.checkpoint).toHaveBeenCalledWith({ bv: archiveId });
    expect(test.state.bv).toBe(archiveId);
    expect(test.countParts).not.toHaveBeenCalled();
  });

  it("create ACK survives an account gate failure after its callback resolves", async () => {
    const test = fixture(), gateCalls = vi.fn();
    const gate = { async run<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
      gateCalls(key);
      await work();
      throw new Error("account gate post-callback failed");
    } };
    const outcome = await test.processor({ gate: () => gate, accountKey: () => "fixture-account" }).run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1);
    expect(gateCalls).toHaveBeenCalledTimes(1);
    expect(gateCalls).toHaveBeenCalledWith("fixture-account");
    expect(test.checkpoint).toHaveBeenCalledWith({ bv: archiveId });
    expect(test.state.bv).toBe(archiveId);
    expect(test.countParts).not.toHaveBeenCalled();
  });

  it("checkpoint failure after create ACK remains uncertain when persistent=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async persistent => {
    const test = fixture();
    let archiveWrites = 0;
    test.checkpoint.mockImplementation(patch => {
      if (patch.bv && (++archiveWrites === 1 || persistent)) throw new Error("checkpoint unavailable");
      Object.assign(test.state, patch);
    });
    const outcome = await test.processor().run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1);
    expect(archiveWrites).toBe(2);
    expect(test.state.bv).toBe(persistent ? undefined : archiveId);
    expect(test.countParts).not.toHaveBeenCalled();
    if (persistent) expect(String(outcome)).toMatch(/archive checkpoint repair failed.*checkpoint unavailable/);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("lost lease blocks BV repair after a durable create checkpoint without losing known facts", async () => {
    const test = fixture();
    let leaseHeld = true, checkpointAtLoss: Record<string, unknown> | undefined;
    test.context.assertLease = vi.fn(() => { if (!leaseHeld) throw new Error("lease lost"); });
    test.slot.acquire.mockImplementationOnce(async () => true).mockImplementationOnce(async () => {
      checkpointAtLoss = structuredClone(test.state);
      leaseHeld = false;
      return false;
    });
    const outcome = await test.processor({ slot: test.slot as unknown as UploadSlot }).run(test.job, test.context).catch((error: unknown) => error);
    test.assertHeld(outcome, 1);
    expect(String(outcome)).toMatch(/archive checkpoint repair failed.*lease lost/);
    expect(test.checkpoint.mock.calls.filter(([patch]) => patch.bv)).toHaveLength(1);
    expect(test.state).toEqual(checkpointAtLoss);
    expect(test.state).toMatchObject({ bv: archiveId, targetState: { targetId: "bilibili-biliup", archiveId } });
    expect(test.context.assertLease).toHaveBeenCalled();
    expect(test.slot.release).toHaveBeenCalledTimes(1);
    expect(test.countParts).not.toHaveBeenCalled();
  });
});
