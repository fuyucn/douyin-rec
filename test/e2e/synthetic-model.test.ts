import { describe, expect, it, vi } from "vitest";
import { APPEND_AMBIGUOUS_MARKER } from "@drec/core";
import { FakeBiliup, type RealBiliup } from "./harness/fake-biliup.js";
import { loadRealBiliup } from "./harness/scenario.js";

async function fixture() {
  const fake = new FakeBiliup(await loadRealBiliup());
  const bv = await fake.uploadPlain({ video: "old.mp4", cookies: "fixture", title: "fixture",
    tid: 21, tag: "fixture", public: false, proofOnly: true });
  const countParts = vi.fn(async () => 3);
  const options = { bv, files: ["first.mp4", "second.mp4"], cookies: "fixture",
    public: false, proofOnly: true, countParts };
  const accepted = { proof: "accepted", ref: { targetId: "fake", id: bv } };
  return { fake, bv, options, countParts, accepted };
}

describe("explicit synthetic exact-member observation, not production qualification", () => {
  it("preserves the raw wrapper acceptance without observation: deferred=case (table cases) | observes only exact native members after acceptance: deferred=case (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([false, true]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (deferred) => {
    const state = await fixture();
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendGroup({ ...state.options, deferVerificationUntilCleanup: deferred }))
      .resolves.toEqual({ proof: "accepted", bv: state.bv });
    expect(readback).not.toHaveBeenCalled();
    expect(state.countParts).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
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
    const state = await fixture();
    state.fake.countAvailable = false;
    state.fake.countLagReads = 5;
    const wrapper = vi.spyOn(state.fake, "appendGroup");
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendWithObservation({ ...state.options, deferVerificationUntilCleanup: deferred }))
      .resolves.toEqual({ proof: "observed", ref: state.accepted.ref });
    await expect(wrapper.mock.results[0]!.value).resolves.toEqual({ proof: "accepted", bv: state.bv });
    expect(readback).toHaveBeenCalledTimes(1);
    const members = state.fake.onlyArchive.members.slice(1);
    expect(members.map((member) => member.file)).toEqual(state.options.files);
    expect(members.map((member) => member.ordinal)).toEqual([1, 2]);
    expect(new Set(members.map((member) => member.id)).size).toBe(2);
    expect(members[0]!.token).toBe(members[1]!.token);
    expect(state.countParts).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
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

  it("retains acceptance when archive readback is case (table cases) | does not observe case member evidence (table cases)", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of (["missing", "wrong-id", "wrong-object", "replaced-object", "unreadable"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
      const state = await fixture();
      const read = state.fake.readMembers;
      vi.spyOn(state.fake, "readMembers").mockImplementation(async (bv, token) => {
        const result = (await read(bv, token))!;
        if (mode === "missing") return null;
        if (mode === "unreadable") throw new Error("synthetic reader unavailable");
        if (mode === "wrong-id") return { ...result, bv: "different-archive" };
        if (mode === "wrong-object") return { ...result, archive: { ...result.archive } };
        state.fake.archives.set(bv, { ...result.archive });
        return result;
      });
      await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
      expect(state.fake.onlyArchive.parts).toEqual(["old.mp4", ...state.options.files]);
      expect(state.countParts).not.toHaveBeenCalled();
      expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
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
    for (const [__caseIndex, __caseRow] of (["partial", "reordered", "duplicate-id", "wrong-id", "wrong-file", "foreign-token", "wrong-ordinal"] as const).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (mode) => {
      const state = await fixture();
      const read = state.fake.readMembers;
      vi.spyOn(state.fake, "readMembers").mockImplementation(async (bv, token) => {
        const result = (await read(bv, token))!;
        if (mode === "partial") result.members.pop();
        if (mode === "reordered") result.members.reverse();
        if (mode === "duplicate-id") result.members[1]!.id = result.members[0]!.id;
        if (mode === "wrong-id") result.members[0]!.id = "foreign-member";
        if (mode === "wrong-file") result.members[0]!.file = "other/first.mp4";
        if (mode === "foreign-token") result.members[0]!.token = Symbol("foreign");
        if (mode === "wrong-ordinal") result.members[0]!.ordinal++;
        return result;
      });
      await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
      expect(state.fake.onlyArchive.members).toHaveLength(3);
      expect(state.countParts).not.toHaveBeenCalled();
      expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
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

  it("does not reuse old same-name members as evidence for a new invocation | retains dropped acceptance even when old names and offered counts match", async () => {
  await (async () => {
    const state = await fixture();
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual({ proof: "observed", ref: state.accepted.ref });
    const old = state.fake.onlyArchive.members.slice(1).map((member) => ({ ...member }));
    const readback = vi.spyOn(state.fake, "readMembers").mockResolvedValue({
      archive: state.fake.onlyArchive, bv: state.bv, members: old,
    });
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
    expect(readback).toHaveBeenCalledTimes(1);
    expect(state.fake.onlyArchive.parts).toEqual(["old.mp4", ...state.options.files, ...state.options.files]);
    expect(state.fake.onlyArchive.members.slice(3).map((member) => member.id)).not.toEqual(old.map((member) => member.id));
    expect(state.countParts).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(2);
  })();
  await (async () => {
    const state = await fixture();
    state.fake.inject({ op: "append", mode: "drop" });
    await expect(state.fake.appendWithObservation({ ...state.options, files: ["old.mp4"] }))
      .resolves.toEqual(state.accepted);
    expect(state.fake.onlyArchive.parts).toEqual(["old.mp4"]);
    expect(state.fake.onlyArchive.members).toHaveLength(1);
    expect(state.countParts).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toMatchObject([{ outcome: "dropped" }]);
  })();
}, 10000);

  it("does not observe a partially applied accepted request | does not shrink expected membership when the wrapper pops files in place", async () => {
  await (async () => {
    const state = await fixture();
    const append = state.fake.appendGroup;
    vi.spyOn(state.fake, "appendGroup").mockImplementation((options) => append({ ...options, files: options.files.slice(0, 1) }));
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
    expect(state.fake.onlyArchive.parts).toEqual(["old.mp4", state.options.files[0]]);
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
    expect(state.countParts).not.toHaveBeenCalled();
  })();
  await (async () => {
    const state = await fixture();
    const append = state.fake.appendGroup;
    const readback = vi.spyOn(state.fake, "readMembers");
    vi.spyOn(state.fake, "appendGroup").mockImplementation((options) => {
      options.files.pop();
      return append(options);
    });
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
    expect(state.options.files).toEqual(["first.mp4", "second.mp4"]);
    expect(state.fake.onlyArchive.parts).toEqual(["old.mp4", "first.mp4"]);
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(1);
    expect(readback).not.toHaveBeenCalled();
    expect(state.countParts).not.toHaveBeenCalled();
  })();
}, 10000);

  it("does not observe a fabricated acceptance without a real synthetic invocation | does not read positive membership after an actually applied lost response", async () => {
  await (async () => {
    const state = await fixture();
    vi.spyOn(state.fake, "appendGroup").mockResolvedValue({ proof: "accepted", bv: state.bv });
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
    expect(readback).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(0);
    expect(state.countParts).not.toHaveBeenCalled();
  })();
  await (async () => {
    const state = await fixture();
    const readback = vi.spyOn(state.fake, "readMembers");
    state.fake.inject({ op: "append", mode: "ambiguous" });
    await expect(state.fake.appendWithObservation(state.options)).rejects.toThrow(APPEND_AMBIGUOUS_MARKER);
    expect(readback).not.toHaveBeenCalled();
    expect(state.fake.onlyArchive.parts).toEqual(["old.mp4", ...state.options.files]);
    expect(state.fake.calls.filter((call) => call.op === "append")).toMatchObject([{ outcome: "lost" }]);
    expect(state.countParts).not.toHaveBeenCalled();
  })();
}, 10000);

  it("preserves the original wrapper error without invoking the observer | retains explicit rate-limit rejection without observation or line fallback", async () => {
  await (async () => {
    const state = await fixture();
    const error = new Error("original wrapper error");
    vi.spyOn(state.fake, "appendGroup").mockRejectedValue(error);
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendWithObservation(state.options)).rejects.toBe(error);
    expect(readback).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(0);
  })();
  await (async () => {
    const state = await fixture();
    state.fake.inject({ op: "append", mode: "rate-limit" });
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendWithObservation(state.options)).rejects.toThrow("601");
    expect(readback).not.toHaveBeenCalled();
    expect(state.countParts).not.toHaveBeenCalled();
    expect(state.fake.calls.filter((call) => call.op === "append")).toMatchObject([{ outcome: "rejected" }]);
  })();
}, 10000);

  it("does not invent observation for an invalid or void wrapper output: case (table cases) | retains a wrong archive receipt rather than replacing its factual reference", async () => {
  await (async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, null, {}, [], "accepted", { proof: "unknown" }, { proof: "observed", bv: "archive" },
    { proof: "accepted" }, { proof: "accepted", bv: "" }, { proof: "accepted", bv: 2 }]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async (output) => {
      const state = await fixture();
      vi.spyOn(state.fake, "appendGroup").mockResolvedValue(output as Awaited<ReturnType<RealBiliup["appendGroup"]>>);
      const readback = vi.spyOn(state.fake, "readMembers");
      await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual({ proof: "unknown" });
      expect(readback).not.toHaveBeenCalled();
      expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(0);
      expect(state.countParts).not.toHaveBeenCalled();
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
    const state = await fixture();
    vi.spyOn(state.fake, "appendGroup").mockResolvedValue({ proof: "accepted", bv: "other-archive" });
    const readback = vi.spyOn(state.fake, "readMembers");
    await expect(state.fake.appendWithObservation(state.options))
      .resolves.toEqual({ proof: "accepted", ref: { targetId: "fake", id: "other-archive" } });
    expect(readback).not.toHaveBeenCalled();
    expect(state.countParts).not.toHaveBeenCalled();
  })();
}, 60000);

  it("rejects multiple applied submissions as ambiguous instead of stitching their member IDs | keeps concurrent same-name invocations separate by token and native ID", async () => {
  await (async () => {
    const state = await fixture();
    const append = state.fake.appendGroup;
    vi.spyOn(state.fake, "appendGroup").mockImplementation(async (options) => {
      await append(options);
      return append(options);
    });
    await expect(state.fake.appendWithObservation(state.options)).resolves.toEqual(state.accepted);
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(2);
    expect(state.countParts).not.toHaveBeenCalled();
  })();
  await (async () => {
    const state = await fixture();
    await expect(Promise.all([state.fake.appendWithObservation(state.options), state.fake.appendWithObservation(state.options)]))
      .resolves.toEqual([{ proof: "observed", ref: state.accepted.ref }, { proof: "observed", ref: state.accepted.ref }]);
    const members = state.fake.onlyArchive.members.slice(1);
    expect(new Set(members.map((member) => member.id)).size).toBe(4);
    expect(members[0]!.token).not.toBe(members[2]!.token);
    expect(state.fake.calls.filter((call) => call.op === "append")).toHaveLength(2);
    expect(state.countParts).not.toHaveBeenCalled();
  })();
}, 10000);
});
