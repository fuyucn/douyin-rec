/**
 * driver.ts streamed publish (plans/049 stage 2b-2b): the same decisions as create/append, applied
 * to a part whose bytes the transport already received.
 */
import { describe, it, expect } from "vitest";
import type {
  ArchiveInfo,
  PublishStreamedInput,
  PublishStreamedResult,
  UploadErrorClass,
  UploadPolicy,
  UploadTarget,
} from "@drec/core";
import type { UploadCheckpoint, UploadPartRecord, UploadStateStore } from "./state-store.js";
import { createUploadDriver, UploadDriverError } from "./driver.js";

const POLICY: UploadPolicy = { visibility: "private", watermark: false, copyright: "self" };
const CRED = { targetId: "t", locator: "ck" };
const REF = { targetId: "t", id: "a1" };
const ARCHIVE = { title: "T", tid: 1, tags: [], policy: POLICY };

class RateLimited extends Error {}
class Transient extends Error {}

function memoryStore(): UploadStateStore & { saved: UploadCheckpoint[]; parts: UploadPartRecord[] } {
  const saved: UploadCheckpoint[] = [];
  const parts: UploadPartRecord[] = [];
  const byKey = new Map<string, UploadCheckpoint>();
  return {
    saved,
    parts,
    load: (key) => byKey.get(key) ?? null,
    save: (key, cp) => { saved.push(cp); byKey.set(key, cp); },
    confirmPart: (key, part) => {
      parts.push(part);
      const cur = byKey.get(key);
      if (cur) byKey.set(key, { ...cur, parts: [...cur.parts, part] });
    },
    observePart: (key, nativeKey, observedAt) => {
      const cur = byKey.get(key);
      const part = cur?.parts.find((candidate) => candidate.nativeKey === nativeKey && (candidate.proof === "accepted" || candidate.proof === "observed"));
      if (!cur || !part) return false;
      if (part.proof === "observed") return true;
      byKey.set(key, { ...cur, parts: cur.parts.map((candidate) => candidate === part
        ? { ...candidate, proof: "observed", confirmedAt: observedAt, acceptedAt: undefined }
        : candidate) });
      return true;
    },
  };
}

function driver(o: {
  publishStreamed?: (input: PublishStreamedInput) => Promise<PublishStreamedResult>;
  findRecent?: UploadTarget["findRecent"];
  streamPublish?: boolean;
  acceptedStreamPrefix?: boolean;
  retryAttempts?: number;
  accounting?: { noteSubmit(): void; noteRateLimited(): void };
  /** Override the wait to prove a stop interrupts a genuinely pending cooldown. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Driver-wide stop (UploadRuntimeDeps.signal), distinct from the per-call one. */
  driverSignal?: AbortSignal;
  /** false = the fake rate-limit error carries no retryAfterMs hint, so the schedule applies. */
  rateLimitHint?: boolean;
} = {}) {
  const store = memoryStore();
  const sleeps: number[] = [];
  const calls: PublishStreamedInput[] = [];
  const observedStems = new Set<string>();
  const findRecentCalls: Array<Parameters<UploadTarget["findRecent"]>[0]> = [];
  const target: UploadTarget = {
    id: "t",
    platformIds: ["p"],
    resolveCredential: () => CRED,
    accountKey: () => "t:0",
    hardPolicy: () => POLICY,
    defaults: () => ({ tid: 1, tags: [], titleMaxLength: 80, maxParts: null }),
    create: async () => ({ proof: "created", ref: REF }),
    append: async () => ({ proof: "observed" }),
    inspect: async () => ({
      ref: REF,
      title: "T",
      partCount: observedStems.size,
      parts: [...observedStems].map((name, index) => ({ index: index + 1, name })),
    } as ArchiveInfo),
    findRecent: async (input) => { findRecentCalls.push(input); return o.findRecent ? o.findRecent(input) : "none"; },
    classifyError: (err): UploadErrorClass =>
      err instanceof RateLimited
        ? { kind: "rate-limited", ...(o.rateLimitHint === false ? {} : { retryAfterMs: 7 }) }
        : err instanceof Transient
          ? { kind: "transient", reason: "t" }
          : { kind: "permanent", reason: String((err as Error)?.message ?? err) },
    capabilities: { appendGranularity: "single", seasons: false, ...(o.streamPublish === false ? {} : { streamPublish: true }), acceptedStreamPrefix: o.acceptedStreamPrefix },
    ...(o.publishStreamed
      ? { publishStreamed: async (input: PublishStreamedInput) => {
        calls.push(input);
        const result = await o.publishStreamed!(input);
        if (result.proof === "created" || result.proof === "confirmed") observedStems.add(input.name);
        return result;
      } }
      : {}),
  };
  const d = createUploadDriver({
    target,
    store,
    sleep: o.sleep ?? (async (ms) => { sleeps.push(ms); }),
    now: () => 1_700_000_000_000,
    log: () => {},
    retry: { attempts: o.retryAttempts ?? 3, transientBaseMs: 1_000, rateLimitMs: 60_000, maxWaitMs: 300_000 },
    ...(o.accounting ? { accounting: o.accounting } : {}),
    ...(o.driverSignal ? { signal: o.driverSignal } : {}),
  });
  return { d, store, sleeps, calls, findRecentCalls };
}

/** Records what the driver told the shared account window, in order. */
function accountingSpy(limitFailures = 0) {
  const events: Array<"submit" | "rate-limited"> = [];
  let failures = 0;
  return {
    events,
    account: {
      noteSubmit() { events.push("submit"); },
      noteRateLimited() { failures++; events.push("rate-limited"); },
    },
    get rateLimitedCalls() { return failures; },
    /** true while the fake target should keep answering with a rate limit */
    shouldFail(n: number) { return n <= limitFailures; },
  };
}

describe("upload driver: streamed publish", () => {
  it("creates with metadata only and stores a checkpoint | reuses a matching archive without publishing anything", async () => {
  await (async () => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "created", ref: REF }) });
    const out = await d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0", title: "P1", expectedDurationSec: 10 });
    expect(out).toEqual({ ref: REF, reused: false, partProof: "observed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ref).toBeNull();
    expect(calls[0]!.archive).toMatchObject({ title: "T" });
    // The create published P1, so the checkpoint must not start empty (see the P2 case below).
    expect(store.saved).toEqual([{
      targetId: "t",
      archiveId: "a1",
      parts: [{ index: 1, size: 0, mtimeMs: 0, nativeKey: "stem0", title: "P1", proof: "observed", confirmedAt: "2023-11-14T22:13:20.000Z" }],
    }]);
  })();
  await (async () => {
    const { d, calls } = driver({
      findRecent: async () => ({ ref: REF, title: "T", partCount: 2 }),
      publishStreamed: async () => ({ proof: "created", ref: REF }),
    });
    const out = await d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0" });
    expect(out).toEqual({ ref: REF, reused: true });
    expect(calls).toHaveLength(0);
  })();
}, 10000);

  it("an unreadable archive list never creates a second archive | a create with no readable id is needs-manual and is not retried", async () => {
  await (async () => {
    const { d, calls } = driver({
      findRecent: async () => "unknown",
      publishStreamed: async () => ({ proof: "created", ref: REF }),
    });
    await expect(d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0" }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(0);
  })();
  await (async () => {
    const { d, calls } = driver({ publishStreamed: async () => ({ proof: "unknown", ref: null }) });
    await expect(d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0" }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(1);
  })();
}, 10000);

  it("appends one part and continues the checkpoint numbering | holds a case checkpoint without publishing a successor (table cases)", async () => {
  await (async () => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [{
      index: 1, size: 6, mtimeMs: 0, nativeKey: "stem0", proof: "observed", confirmedAt: "2023-11-14T22:13:20.000Z",
    }] });
    const out = await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", title: "P2", size: 6 });
    expect(out).toEqual({ confirmed: [2], accepted: [] });
    expect(calls[0]!.ref).toEqual(REF);
    expect(calls[0]!.mustContain).toEqual(["stem0"]);
    expect(store.parts.map((p) => p.index)).toEqual([2]);
  })();
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["legacy", "observed-without-key", "key-without-observation"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (kind) => {
    const { d, store, calls, sleeps } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    const part: UploadPartRecord = {
      index: 1, size: 6, mtimeMs: 0,
      ...(kind === "observed-without-key" ? { proof: "observed" as const, confirmedAt: "2023-11-14T22:13:20.000Z" } : {}),
      ...(kind === "key-without-observation" ? { nativeKey: "stem0" } : {}),
    };
    const checkpoint = { targetId: "t", archiveId: "a1", parts: [part] };
    store.save("t:a1", checkpoint);
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", size: 6 }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(0);
    expect(sleeps).toHaveLength(0);
    expect(store.parts).toHaveLength(0);
    expect(store.load("t:a1")).toEqual(checkpoint);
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

  it("forwards inherited native keys with a case driver checkpoint (table cases) | unions inherited session keys with every durably observed driver predecessor", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "empty"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (checkpointKind) => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    if (checkpointKind === "empty") store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [] });
    const mustContain = ["session-first", "session-second", "session-first"] as const;
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem2", mustContain }))
      .resolves.toEqual({ confirmed: [1], accepted: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mustContain).toEqual(["session-first", "session-second"]);
    expect(store.parts.map((part) => part.nativeKey)).toEqual(["stem2"]);
    expect(mustContain).toEqual(["session-first", "session-second", "session-first"]);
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
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [{
      index: 1, size: 6, mtimeMs: 0, nativeKey: "stem0", proof: "observed", confirmedAt: "2023-11-14T22:13:20.000Z",
    }] });
    await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", mustContain: ["session-first", "stem0"] });
    await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem2", mustContain: ["session-first"] });
    expect(calls.map((input) => input.mustContain)).toEqual([
      ["session-first", "stem0"],
      ["session-first", "stem0", "stem1"],
    ]);
    expect(store.parts.map((part) => part.index)).toEqual([2, 3]);
  })();
}, 60000);

  it("retries only confirmed-not-submitted, then records the part | an unreadable append records nothing and stops", async () => {
  await (async () => {
    let n = 0;
    const { d, store, sleeps } = driver({
      publishStreamed: async () => {
        n++;
        return n < 2 ? { proof: "confirmed-not-submitted", ref: null } : { proof: "confirmed", ref: REF };
      },
    });
    const out = await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 });
    expect(out).toEqual({ confirmed: [1], accepted: [] });
    expect(sleeps).toEqual([1_000]);
    expect(store.parts).toHaveLength(1);
  })();
  await (async () => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "unknown", ref: null }) });
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(1);
    expect(store.parts).toHaveLength(0);
  })();
}, 10000);

  it("a rate-limited publish waits the hint and then succeeds | a target without the capability is refused instead of uploading twice", async () => {
  await (async () => {
    let n = 0;
    const { d, sleeps } = driver({
      publishStreamed: async () => {
        n++;
        if (n < 2) throw new RateLimited("code:21540");
        return { proof: "confirmed", ref: REF };
      },
    });
    await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 });
    expect(sleeps).toEqual([7]);
  })();
  await (async () => {
    const { d, calls } = driver({ streamPublish: false, findRecent: async () => "none" });
    await expect(d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0" }))
      .rejects.toMatchObject({ failure: "fatal" });
    expect(calls).toHaveLength(0);
  })();
}, 10000);

  it("counts every publish attempt in the shared account window", async () => {
    const spy = accountingSpy();
    let n = 0;
    const { d } = driver({
      accounting: spy.account,
      publishStreamed: async () => {
        n++;
        if (n < 2) throw new RateLimited("code:21540");
        return { proof: "confirmed", ref: REF };
      },
    });
    await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 });
    // An attempt is recorded before each request, and a rate limit cools the account.
    expect(spy.events).toEqual(["submit", "rate-limited", "submit"]);
  });

  it("cools the account when the rate limit outlives the attempt budget", async () => {
    const spy = accountingSpy();
    const { d } = driver({
      retryAttempts: 3,
      accounting: spy.account,
      publishStreamed: async () => { throw new RateLimited("code:21540"); },
    });
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 }))
      .rejects.toMatchObject({ failure: "retry-exhausted" });
    // Three attempts, three rate-limit discounts: the account is cooling either way, and the
    // next upload on this node must see it.
    expect(spy.events.filter((e) => e === "submit")).toHaveLength(3);
    expect(spy.rateLimitedCalls).toBe(3);
  });

  it("accounting failures never stop a publish | a fresh create skips the title dedupe when asked, and still searches otherwise", async () => {
  await (async () => {
    let n = 0;
    const { d, store } = driver({
      accounting: {
        noteSubmit() { throw new Error("store closed"); },
        noteRateLimited() { throw new Error("store closed"); },
      },
      publishStreamed: async () => {
        n++;
        if (n < 2) throw new RateLimited("code:21540");
        return { proof: "confirmed", ref: REF };
      },
    });
    // A broken accounting store must not be able to eat a live part: the retry still happens and
    // the confirmation is still recorded.
    const out = await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 });
    expect(out).toEqual({ confirmed: [1], accepted: [] });
    expect(store.parts).toHaveLength(1);
  })();
  await (async () => {
    const skipped = driver({ publishStreamed: async () => ({ proof: "created", ref: REF }) });
    await skipped.d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0", skipFindRecent: true });
    expect(skipped.findRecentCalls).toHaveLength(0);

    const searched = driver({ publishStreamed: async () => ({ proof: "created", ref: REF }) });
    await searched.d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0" });
    expect(searched.findRecentCalls).toHaveLength(1);
    expect(searched.findRecentCalls[0]!.title).toBe("T");
  })();
}, 10000);

  it("waits 60s / 120s / 240s and caps at 300s, exactly like the legacy path | a hard-stop before the first attempt sends nothing", async () => {
  await (async () => {
    // The legacy path waits 60s, 120s, 240s, then caps at 300s. A flat 60s retry re-enters the
    // same cooldown window every time and burns the budget without ever cooling off; asserting
    // only "the last wait is >= 60s" would also pass for a flat minute.
    const { d, sleeps } = driver({
      publishStreamed: async () => { throw new RateLimited("upload rate limit code:601"); },
      rateLimitHint: false,
      retryAttempts: 5,
    });
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6 }))
      .rejects.toMatchObject({ failure: "retry-exhausted" });
    expect(sleeps).toEqual([60_000, 120_000, 240_000, 300_000]);
  })();
  await (async () => {
    const ac = new AbortController();
    ac.abort();
    const { d, calls } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6, signal: ac.signal }))
      .rejects.toMatchObject({ failure: "fatal" });
    expect(calls).toHaveLength(0);
  })();
}, 10000);

  it("a hard-stop ends a genuinely pending cooldown wait and fires no second request | a run-level stop also ends a pending cooldown (both signals are honoured)", async () => {
  await (async () => {
    const ac = new AbortController();
    // A wait that never settles on its own: only the abort can end it. Production sleeps own a
    // timer that is cleared by the signal; the driver must also settle when the sleep ignores it.
    const pending = new Promise<void>(() => { /* holds until aborted */ });
    const { d, calls, sleeps } = driver({
      publishStreamed: async () => { throw new RateLimited("code:21540"); },
      rateLimitHint: false,
      sleep: (ms) => {
        sleeps.push(ms);
        // The stop lands while the wait is genuinely pending, not before it starts.
        ac.abort();
        return pending;
      },
    });
    const settled = d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6, signal: ac.signal })
      .then(() => "settled", () => "settled");
    const outcome = await Promise.race([
      settled,
      new Promise<string>((r) => setTimeout(() => r("still-waiting"), 500)),
    ]);
    expect(outcome).toBe("settled");
    expect(calls).toHaveLength(1);
  })();
  await (async () => {
    // UploadRuntimeDeps.signal is the run-wide stop; the per-call signal only owns one part. The
    // two-signal branch must settle the wait and still not fire another request.
    const run = new AbortController();
    const perCall = new AbortController();
    const pending = new Promise<void>(() => { /* holds until aborted */ });
    const { d, calls } = driver({
      driverSignal: run.signal,
      rateLimitHint: false,
      publishStreamed: async () => { throw new RateLimited("code:21540"); },
      sleep: (ms) => {
        // The stop lands while the wait is pending.
        run.abort();
        return pending;
      },
    });
    const settled = d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0", size: 6, signal: perCall.signal })
      .then(() => "settled", () => "settled");
    const outcome = await Promise.race([
      settled,
      new Promise<string>((r) => setTimeout(() => r("still-waiting"), 500)),
    ]);
    expect(outcome).toBe("settled");
    expect(calls).toHaveLength(1);
  })();
}, 10000);

  it("does not repeat an acknowledged create when checkpoint persistence fails transiently | does not repeat an acknowledged append when checkpoint persistence fails transiently", async () => {
  await (async () => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "created", ref: REF }) });
    store.save = () => { throw new Transient("storage unavailable"); };
    await expect(d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0", skipFindRecent: true }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(1);
  })();
  await (async () => {
    const { d, store, calls } = driver({ publishStreamed: async () => ({ proof: "confirmed", ref: REF }) });
    store.confirmPart = () => { throw new Transient("storage unavailable"); };
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem0" }))
      .rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(1);
  })();
}, 10000);

  it("allows a later publication with an exact accepted prefix without promoting the earlier proof", async () => {
    const { d, store, calls } = driver({ acceptedStreamPrefix: true,
      publishStreamed: async () => ({ proof: "accepted", ref: REF }) });
    store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [
      { index: 1, size: 4, mtimeMs: 0, nativeKey: "stem0", title: "First", proof: "accepted", acceptedAt: "2026-12-04T00:00:00Z" },
    ] });
    const acceptedPrefix = { ref: REF, parts: [{ nativeKey: "stem0", title: "First", proof: "accepted" as const }] };
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", acceptedPrefix }))
      .resolves.toEqual({ confirmed: [], accepted: [2] });
    expect(calls).toMatchObject([{ acceptedPrefix, mustContain: ["stem0"] }]);
    expect(store.load("t:a1")!.parts.map(part => part.proof)).toEqual(["accepted", "accepted"]);
  });

  it("refuses a reordered durable prefix before dispatch", async () => {
    const { d, store, calls } = driver({ acceptedStreamPrefix: true,
      publishStreamed: async () => ({ proof: "accepted", ref: REF }) });
    store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [
      { index: 1, size: 4, mtimeMs: 0, nativeKey: "stem0", title: "First", proof: "accepted" },
      { index: 2, size: 4, mtimeMs: 0, nativeKey: "stem1", title: "Second", proof: "accepted" },
    ] });
    await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem2", acceptedPrefix: { ref: REF, parts: [
      { nativeKey: "stem1", title: "Second", proof: "accepted" },
      { nativeKey: "stem0", title: "First", proof: "accepted" },
    ] } })).rejects.toMatchObject({ failure: "needs-manual" });
    expect(calls).toHaveLength(0);
    expect(store.load("t:a1")!.parts).toHaveLength(2);
  });

  it.each(["old-target", "wrong-ref", "missing-prefix-part", "changed-title", "proof-regressed"])(
    "refuses a conflicting accepted prefix before dispatch: %s", async scenario => {
      const { d, store, calls } = driver({ acceptedStreamPrefix: scenario !== "old-target",
        publishStreamed: async () => ({ proof: "accepted", ref: REF }) });
      store.save("t:a1", { targetId: "t", archiveId: "a1", parts: [
        { index: 1, size: 4, mtimeMs: 0, nativeKey: "stem0", title: "First",
          proof: scenario === "proof-regressed" ? "observed" : "accepted" },
      ] });
      const acceptedPrefix = { ref: scenario === "wrong-ref" ? { ...REF, id: "other" } : REF, parts: [
        { nativeKey: scenario === "missing-prefix-part" ? "different" : "stem0",
          title: scenario === "changed-title" ? "Changed" : "First", proof: "accepted" as const },
      ] };
      await expect(d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", acceptedPrefix }))
        .rejects.toMatchObject({ failure: "needs-manual" });
      expect(calls).toHaveLength(0);
      expect(store.load("t:a1")!.parts).toHaveLength(1);
    });

  it("the create checkpoint starts at P1, so the next part is P2", async () => {
    const { d, store } = driver({ publishStreamed: async (input) => input.ref
      ? { proof: "confirmed", ref: input.ref }
      : { proof: "created", ref: REF } });
    await d.ensureStreamedArchive({ cred: CRED, archive: ARCHIVE, name: "stem0", title: "P1", skipFindRecent: true });
    // A checkpoint of "parts: []" made the next streamed part confirm itself as P1 while the
    // archive really held two parts.
    expect(store.saved.at(-1)!.parts.map((p) => p.index)).toEqual([1]);
    const next = await d.appendStreamedPart({ cred: CRED, ref: REF, name: "stem1", title: "P2", size: 6 });
    expect(next).toEqual({ confirmed: [2], accepted: [] });
  });
});
