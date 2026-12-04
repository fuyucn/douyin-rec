import { describe, expect, it } from "vitest";
import { archivePrefixHash } from "./part-delivery.js";
import {
  advancePartReceipt, decodePartReceipt, qualifyObservedPart,
  type ObservedPartReceipt, type PartReceipt, type QueuedPartReceipt,
} from "./part-receipt.js";

const archive = { targetId: "bilibili-upos", id: "archive-fixture" };
const queued = (): QueuedPartReceipt => ({
  version: 1, revision: 1, stage: "queued",
  subject: {
    jobId: "part-fixture", index: 1, origin: { kind: "local", orderKey: "order-fixture", generation: 1 },
    account: { targetId: archive.targetId, accountHash: "a".repeat(64) },
    source: { path: "/sealed/part.ts", root: "/sealed", rootDev: 1, rootIno: 2, ctimeMs: 90,
      fp: { dev: 1, ino: 3, size: 10, mtimeMs: 100 } },
  },
  policy: { maxAttempts: 2, maxActiveMs: 10, delaysMs: [1, 2] },
});
const prepared = (): PartReceipt => advancePartReceipt(queued(), { kind: "prepared", nativePartKey: "native-fixture", transferredBytes: 10,
  transferSha256: "b".repeat(64), member: { title: "Part 1", description: "" } });
const accepted = (): PartReceipt => advancePartReceipt(
  advancePartReceipt(prepared(), { kind: "intent", intent: { archive: null, startedAt: 100, requiredPredecessors: [], prefixHash: archivePrefixHash([]) } }),
  { kind: "accepted", ref: archive, at: 101 },
);
const observed = (): ObservedPartReceipt => {
  const reserved = advancePartReceipt(accepted(), { kind: "reserve-observation-request", now: 101 });
  return advancePartReceipt(reserved, { kind: "observed", ref: archive,
    account: queued().subject.account, nativePartKey: "native-fixture", at: 102, activeMs: 1 }) as ObservedPartReceipt;
};

function replaceField(receipt: PartReceipt, key: string, value: unknown): Record<string, unknown> {
  return { ...structuredClone(receipt), [key]: value };
}

describe("qualified part receipt discriminants", () => {
  it("holds missing or malformed enrollment ctime case without qualifying old bytes (table cases) | preserves the immutable enrollment discriminator through JSON and the archive prefix hash", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, null, -1, NaN, "90", {}]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((ctimeMs => {
    const original = queued();
    const value = { ...original, subject: { ...original.subject, source: { ...original.subject.source, ctimeMs } } };
    expect(decodePartReceipt(value).kind).toBe("invalid");
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (() => {
    const original = queued();
    expect(decodePartReceipt(JSON.stringify(original))).toEqual({ kind: "qualified", receipt: original });
    const member = { subject: original.subject, nativePartKey: "native-fixture", ref: archive,
      member: { title: "Part 1", description: "" }, transferSha256: "b".repeat(64) };
    const changed = { ...member, subject: { ...member.subject, source: { ...member.subject.source, ctimeMs: 91 } } };
    expect(archivePrefixHash([member])).not.toBe(archivePrefixHash([changed]));
  })();
}, 60000);

  it("holds a queued discriminator carrying dispatched fields case (table cases) | holds a prepared discriminator carrying post-intent fields case (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([
    { intent: { archive: null, startedAt: 100, requiredPredecessors: [] } },
    { submission: { state: "unknown", reason: "response lost" } },
    { observation: { state: "pending", accounting: {} } },
    { nativePartKey: "retained-native" },
    { transferredBytes: 10 },
    { transferSha256: "b".repeat(64) },
    { rejection: { kind: "confirmed-not-submitted", evidence: "old rejection" } },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((extra => {
    expect(decodePartReceipt({ ...queued(), ...extra }).kind).toBe("invalid");
    expect(decodePartReceipt(JSON.stringify({ ...queued(), ...extra })).kind).toBe("invalid");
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
    for (const [__caseIndex, __caseRow] of ([
    { intent: { archive: null, startedAt: 100, requiredPredecessors: [] } },
    { submission: { state: "unknown", reason: "response lost" } },
    { observation: { state: "pending", accounting: {} } },
    { rejection: { kind: "confirmed-not-submitted", evidence: "old rejection" } },
  ]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((extra => {
    expect(decodePartReceipt({ ...prepared(), ...extra }).kind).toBe("invalid");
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

  it("rejects malformed original account identity case (table cases) | rejects contradictory accepted, intent and observed references", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([null, {}, { targetId: archive.targetId }, { targetId: archive.targetId, accountHash: "" },
    { targetId: archive.targetId, accountHash: false }, { targetId: archive.targetId, accountHash: "not-a-hash" },
    { targetId: archive.targetId, accountHash: "a".repeat(64), extra: "credential" }]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((account => {
      expect(decodePartReceipt({ ...queued(), subject: { ...queued().subject, account } }).kind).toBe("invalid");
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  })();
  await (() => {
    const receipt = observed();
    expect(decodePartReceipt(replaceField(receipt, "intent", { ...receipt.intent, archive: { ...archive, id: "wrong" } })).kind).toBe("invalid");
    expect(decodePartReceipt(replaceField(receipt, "submission", { state: "accepted", ref: { ...archive, id: "wrong" }, acceptedAt: 101 })).kind).toBe("invalid");
    expect(decodePartReceipt(replaceField(receipt, "observation", { ...receipt.observation, ref: { ...archive, id: "wrong" } })).kind).toBe("invalid");
  })();
}, 60000);

  it("rejects an observed member belonging to a different account or native key | rejects residual accepted fields beneath an intent discriminator", async () => {
  await (() => {
    const receipt = observed();
    expect(decodePartReceipt(replaceField(receipt, "observation", { ...receipt.observation, nativePartKey: "unrelated-native" })).kind).toBe("invalid");
    expect(decodePartReceipt(replaceField(receipt, "observation", { ...receipt.observation, account: { ...receipt.subject.account, accountHash: "other" } })).kind).toBe("invalid");
    expect(decodePartReceipt(replaceField(receipt, "observation", { ...receipt.observation, account: { targetId: archive.targetId, accountHash: [] } })).kind).toBe("invalid");
  })();
  await (() => {
    expect(decodePartReceipt(replaceField(accepted(), "submission", { state: "intent", ref: archive, acceptedAt: 101 })).kind).toBe("invalid");
  })();
}, 10000);

  it("keeps accepted distinct from observed through JSON round-trip | qualifies only the exact original source and subject", async () => {
  await (() => {
    const receipt = accepted();
    const decoded = decodePartReceipt(JSON.stringify(receipt));
    expect(decoded).toEqual({ kind: "qualified", receipt });
    expect(qualifyObservedPart(receipt, receipt.subject)).toBeNull();
    expect(() => advancePartReceipt(receipt, { kind: "unknown", reason: "late failure" })).toThrow(/demote/);
  })();
  await (() => {
    const receipt = observed();
    expect(qualifyObservedPart(receipt, receipt.subject)).toEqual(receipt);
    expect(qualifyObservedPart(receipt, { ...receipt.subject, source: { ...receipt.subject.source,
      fp: { ...receipt.subject.source.fp, ino: 999 } } })).toBeNull();
  })();
}, 10000);

  it("retains source and acceptance with an explicit null observation policy | rejects malformed frozen member metadata and impossible prefix membership", async () => {
  await (() => {
    let receipt = advancePartReceipt({ ...queued(), policy: null }, { kind: "prepared", nativePartKey: "native-fixture",
      transferredBytes: 10, transferSha256: "b".repeat(64), member: { title: "Part 1", description: "" } });
    receipt = advancePartReceipt(receipt, { kind: "intent", intent: { archive: null, startedAt: 100,
      requiredPredecessors: [], prefixHash: archivePrefixHash([]) } });
    receipt = advancePartReceipt(receipt, { kind: "accepted", ref: archive, at: 101 });
    expect(decodePartReceipt(JSON.stringify(receipt)).kind).toBe("qualified");
    expect(receipt).toMatchObject({ policy: null, submission: { state: "accepted" }, observation: { state: "held" } });
    expect(() => advancePartReceipt(receipt, { kind: "reserve-observation-request", now: 102 })).toThrow(/no automatic/);
    expect(qualifyObservedPart(receipt, receipt.subject)).toBeNull();
  })();
  await (() => {
    const receipt = accepted();
    if (receipt.stage !== "submitted") throw new Error("Expected submitted receipt");
    for (const member of [null, {}, { title: "Part 1" }, { title: "Part 1", description: "", mutable: true }]) {
      expect(decodePartReceipt({ ...receipt, member }).kind).toBe("invalid");
    }
    for (const transferSha256 of [null, undefined, "", "not-a-digest", "B".repeat(64)]) {
      expect(decodePartReceipt({ ...receipt, transferSha256 }).kind).toBe("invalid");
    }
    expect(decodePartReceipt({ ...receipt, intent: { ...receipt.intent, requiredPredecessors: ["unplanned-native"] } }).kind).toBe("invalid");
    expect(decodePartReceipt({ ...receipt, intent: { ...receipt.intent, prefixHash: "bad" } }).kind).toBe("invalid");
    expect(decodePartReceipt({ ...observed(), observation: { ...observed().observation,
      accounting: { ...observed().observation.accounting, attempts: 0 } } }).kind).toBe("invalid");
  })();
}, 10000);

  it("allows the final reserved positive at the accounting edge without resetting budgets", () => {
    const initial = { ...queued(), policy: { maxAttempts: 1, maxActiveMs: 1, delaysMs: [1] } };
    let receipt = advancePartReceipt(initial, { kind: "prepared", nativePartKey: "native-fixture", transferredBytes: 10,
      transferSha256: "b".repeat(64), member: { title: "Part 1", description: "" } });
    receipt = advancePartReceipt(receipt, { kind: "intent", intent: { archive: null, startedAt: 100, requiredPredecessors: [], prefixHash: archivePrefixHash([]) } });
    receipt = advancePartReceipt(receipt, { kind: "reserve-observation-request", now: 101 });
    receipt = advancePartReceipt(receipt, { kind: "observed", ref: archive, account: initial.subject.account,
      nativePartKey: "native-fixture", at: 105, activeMs: 4 });
    expect(qualifyObservedPart(receipt, initial.subject)?.observation.accounting).toMatchObject({
      attempts: 1, consumedActiveMs: 1, exhausted: true, activeDeadlineAt: null,
    });
  });

  it("returns a pre-submit rate-limit intent to prepared and refuses to roll back accepted proof", () => {
    const intent = { archive: null, startedAt: 100, requiredPredecessors: [], prefixHash: archivePrefixHash([]) };
    const dispatched = advancePartReceipt(prepared(), { kind: "intent", intent });
    const rolled = advancePartReceipt(dispatched, { kind: "rate-limited-before-submit" });
    expect(rolled.stage).toBe("prepared");
    expect(decodePartReceipt(JSON.stringify(rolled)).kind).toBe("qualified");
    expect(advancePartReceipt(rolled, { kind: "intent", intent })).toMatchObject({
      stage: "submitted", submission: { state: "intent" },
    });
    expect(() => advancePartReceipt(accepted(), { kind: "rate-limited-before-submit" })).toThrow(/unaccepted/);
  });
});
