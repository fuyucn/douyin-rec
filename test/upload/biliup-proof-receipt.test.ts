import { describe, expect, it, vi } from "vitest";
import {
  APPEND_AMBIGUOUS_MARKER, appendArchive, appendArchiveReceipt, createArchive,
  createArchiveReceipt, fakeUploadTarget, type AppendPartsInput, type AppendPartsResult, type UploadChildHooks,
} from "@drec/core";
import { createBiliupFileTarget, BILIUP_TARGET_ID } from "../../packages/bilibili-upload/src/biliup-target.js";
import { appendGroup } from "../../packages/bilibili-upload/src/run-biliup.js";

const ARCHIVE = ["BV", "1Ab4y", "1C7xY"].join("");
const REF = { targetId: BILIUP_TARGET_ID, id: ARCHIVE };
const OPTIONS = { cookies: "fixture-cookies", bv: ARCHIVE, files: ["fixture.mp4"], proofOnly: true };

describe("proof-only append invocation receipts", () => {
  it("accepts a resolved invocation without visibility reads: deferred=case (table cases) | does not invent acceptance before the invocation resolves", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const run = vi.fn(async (_argv: string[]) => "submitted");
    const countParts = vi.fn(async () => null);
    const sleep = vi.fn(async () => {});
    await expect(appendGroup({
      ...OPTIONS, run, countParts, sleep, lines: ["alia", "txa"], deferVerificationUntilCleanup: deferred,
    })).resolves.toEqual({ proof: "accepted", bv: ARCHIVE });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain("alia");
    expect(countParts).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    let resolveRun!: (value: string) => void;
    const run = vi.fn(() => new Promise<string>((resolve) => { resolveRun = resolve; }));
    const countParts = vi.fn(async () => 2);
    let settled = false;
    const result = appendGroup({ ...OPTIONS, run, countParts }).then((receipt) => { settled = true; return receipt; });
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(countParts).not.toHaveBeenCalled();
    resolveRun("submitted");
    await expect(result).resolves.toEqual({ proof: "accepted", bv: ARCHIVE });
  })();
}, 60000);

  it("never converts a failed invocation into count-derived success: count=case (table cases) | preserves an explicit rejection without line fallback: code=case (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([null, 0, 1, 2, 3]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (count) => {
    const run = vi.fn(async () => { throw new Error("connection reset start=0 end=1 uploader.rs:12"); });
    const countParts = vi.fn(async () => count);
    const sleep = vi.fn(async () => {});
    await expect(appendGroup({ ...OPTIONS, run, countParts, sleep, lines: ["alia", "txa"] }))
      .rejects.toThrow(APPEND_AMBIGUOUS_MARKER);
    expect(run).toHaveBeenCalledTimes(1);
    expect(countParts).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([601, 21566]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (code) => {
    const error = new Error(JSON.stringify({ code, message: "upload rate limit" }));
    const run = vi.fn(async () => { throw error; });
    const countParts = vi.fn(async () => 2);
    await expect(appendGroup({ ...OPTIONS, run, countParts, lines: ["alia", "txa"] })).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1);
    expect(countParts).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
}, 60000);

  it("does not issue a receipt for an empty invocation", async () => {
    const run = vi.fn(async () => "submitted");
    const countParts = vi.fn(async () => 2);
    await expect(appendGroup({ ...OPTIONS, files: [], run, countParts })).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(countParts).not.toHaveBeenCalled();
  });
});

describe("real biliup target through typed core receipts", () => {
  it("preserves accepted proof and its exact archive: deferred=case (table cases) | keeps actual creation distinct from observed part proof", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const lines: string[] = [];
    const hooks = { onLine: (line: string) => { lines.push(line); } };
    const run = vi.fn(async (_argv: string[], childHooks?: UploadChildHooks) => {
      childHooks?.onLine?.("invocation complete");
      return "submitted";
    });
    const countParts = vi.fn(async () => { throw new Error("visibility is unavailable"); });
    const target = createBiliupFileTarget({ run, countParts, exists: () => true });
    await expect(appendArchiveReceipt(target, {
      ...OPTIONS, public: false, deferVerificationUntilCleanup: deferred,
    }, hooks)).resolves.toEqual({ proof: "accepted", ref: REF });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(["append", "--vid", ARCHIVE, ...OPTIONS.files]));
    expect(run.mock.calls[0]?.[1]).toBe(hooks);
    expect(lines).toEqual(["invocation complete"]);
    expect(countParts).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    const run = vi.fn(async () => "created " + ARCHIVE);
    const target = createBiliupFileTarget({ run, exists: () => true });
    await expect(createArchiveReceipt(target, {
      video: "fixture.mp4", cookies: OPTIONS.cookies, title: "fixture", tag: "a, b", tid: 21, public: false, proofOnly: true,
    })).resolves.toEqual({ proof: "created", ref: REF });
    expect(run).toHaveBeenCalledTimes(1);
  })();
}, 60000);

  it("does not reinterpret a typed case receipt (table cases) | preserves an unknown creation receipt without fabricating an archive", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["unknown", "confirmed-not-submitted", "accepted", "observed"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (proof) => {
    const receipt: AppendPartsResult = { proof, ref: { targetId: "fake", id: ARCHIVE } };
    const append = vi.fn(async (_input: AppendPartsInput) => receipt);
    const target = { ...fakeUploadTarget(), append };
    await expect(appendArchiveReceipt(target, { ...OPTIONS, public: false })).resolves.toBe(receipt);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({ proofOnly: true, ref: { targetId: "fake", id: ARCHIVE } });
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    const receipt = { proof: "unknown" as const, ref: null };
    const target = { ...fakeUploadTarget(), create: vi.fn(async () => receipt) };
    await expect(createArchiveReceipt(target, {
      video: "fixture.mp4", cookies: OPTIONS.cookies, title: "fixture", tag: "fixture", tid: 21, public: false,
    })).resolves.toBe(receipt);
    expect(target.create).toHaveBeenCalledTimes(1);
  })();
}, 60000);

  it("keeps legacy string and void adapters separate from receipt preservation", async () => {
    const target = fakeUploadTarget();
    const create = vi.fn(async () => ({ proof: "created" as const, ref: { targetId: target.id, id: ARCHIVE } }));
    const append = vi.fn(async () => ({ proof: "accepted" as const }));
    await expect(createArchive({ ...target, create }, {
      video: "fixture.mp4", cookies: OPTIONS.cookies, title: "fixture", tag: "fixture", tid: 21, public: false,
    })).resolves.toBe(ARCHIVE);
    await expect(appendArchive({ ...target, append }, { ...OPTIONS, public: false })).rejects.toThrow(APPEND_AMBIGUOUS_MARKER);
    await expect(appendArchive({ ...target, append }, {
      ...OPTIONS, public: false, deferVerificationUntilCleanup: true,
    })).resolves.toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(2);
  });
});

describe("synthetic target factory receipt boundaries", () => {
  it("preserves explicit $proof withRef=$withRef deferred=$deferred (table cases) | waits for the explicit callback receipt: deferred=case (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ((["accepted", "unknown", "confirmed-not-submitted", "observed"] as const).flatMap((proof) =>
    [false, true].flatMap((deferred) => [false, true].map((withRef) => ({ proof, deferred, withRef }))),
  )).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ proof, deferred, withRef }) => {
    const receipt: AppendPartsResult = { proof, ...(withRef ? { ref: REF } : {}) };
    const append = vi.fn(async () => receipt);
    const target = fakeUploadTarget({ appendGroup: append });
    const returned = await appendArchiveReceipt(target, { ...OPTIONS, public: false, deferVerificationUntilCleanup: deferred });
    expect(returned).toBe(receipt);
    expect(returned.ref).toBe(receipt.ref);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ ...OPTIONS, public: false }));
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const receipt: AppendPartsResult = { proof: "accepted", ref: REF };
    let release!: (value: AppendPartsResult) => void;
    const append = vi.fn(() => new Promise<AppendPartsResult>((resolve) => { release = resolve; }));
    const target = fakeUploadTarget({ appendGroup: append });
    let settled = false;
    const result = appendArchiveReceipt(target, { ...OPTIONS, public: false, deferVerificationUntilCleanup: deferred })
      .then((value) => { settled = true; return value; });
    await Promise.resolve();
    expect(append).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    release(receipt);
    await expect(result).resolves.toBe(receipt);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
}, 60000);

  it("models only a void synthetic callback as observed: deferred=case (table cases) | does not default an invalid null receipt to observed: deferred=case (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const append = vi.fn(async () => {});
    await expect(appendArchiveReceipt(fakeUploadTarget({ appendGroup: append }),
      { ...OPTIONS, public: false, deferVerificationUntilCleanup: deferred })).resolves.toEqual({
      proof: "observed", observation: { nativePartKey: `fake-append:${ARCHIVE}:fixture.mp4`, filePath: "fixture.mp4" },
    });
    expect(append).toHaveBeenCalledTimes(1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const append = vi.fn(async () => null as unknown as AppendPartsResult);
    await expect(appendArchiveReceipt(fakeUploadTarget({ appendGroup: append }),
      { ...OPTIONS, public: false, deferVerificationUntilCleanup: deferred })).resolves.toBeNull();
    expect(append).toHaveBeenCalledTimes(1);
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
}, 60000);
});
