import { describe, expect, it, vi } from "vitest";
import type { SeasonAddOutcome } from "@drec/bilibili-api";
import type { ProcessContext, ProcessResult } from "@drec/core";
import { associateDeliveredSeason, type UploadPartDeps } from "./upload-part.js";

const BV = ["B", "Vseasonfixture"].join("");

function delivered(submission: "accepted" | "unknown" = "accepted"): ProcessResult {
  return { outputs: [], partDelivery: { kind: "awaiting-observation", receipt: {
    stage: "submitted",
    submission: submission === "accepted"
      ? { state: "accepted", ref: { targetId: "bilibili-upos", id: BV }, acceptedAt: 1 }
      : { state: "unknown", reason: "ack lost" },
  } } } as unknown as ProcessResult;
}

function context(seasonState: "pending" | "done" | "failed" | null) {
  const setState = vi.fn();
  const log = vi.fn();
  return { context: { seasonState, setState, log } satisfies Pick<ProcessContext, "seasonState" | "setState" | "log">, setState, log };
}

describe("associateDeliveredSeason", () => {
  it("associates an accepted part once and persists the done checkpoint", async () => {
    const addSeason = vi.fn(async (): Promise<SeasonAddOutcome> => ({
      status: "added", sectionId: 77, aid: 1, cid: 2, title: "fixture",
    }));
    const deps = { addSeason } as UploadPartDeps;
    const { context: ctx, setState } = context(null);
    await associateDeliveredSeason(deps, { seasonSectionId: 77 }, delivered(), "/cookies.json", ctx);
    expect(addSeason).toHaveBeenCalledWith({ bvid: BV, cookiesPath: "/cookies.json", sectionId: 77,
      reconcileFirst: false, note: expect.any(Function) });
    expect(setState).toHaveBeenCalledWith({ seasonState: "done" });
  });

  it("keeps a retryable failure pending and retries with reconcileFirst", async () => {
    const addSeason = vi.fn(async (): Promise<SeasonAddOutcome> => ({
      status: "failed", sectionId: 0, error: "temporary", retryable: true,
    }));
    const deps = { addSeason } as UploadPartDeps;
    const { context: ctx, setState } = context("pending");
    await associateDeliveredSeason(deps, { seasonSectionId: 77 }, delivered(), "/cookies.json", ctx);
    expect(addSeason).toHaveBeenCalledWith(expect.objectContaining({ reconcileFirst: true }));
    expect(setState).toHaveBeenCalledWith({ seasonState: "pending" });
  });

  it("marks a non-retryable failure failed", async () => {
    const addSeason = vi.fn(async (): Promise<SeasonAddOutcome> => ({
      status: "failed", sectionId: 0, error: "forbidden", retryable: false,
    }));
    const deps = { addSeason } as UploadPartDeps;
    const { context: ctx, setState } = context("pending");
    await associateDeliveredSeason(deps, { seasonSectionId: 77 }, delivered(), "/cookies.json", ctx);
    expect(setState).toHaveBeenCalledWith({ seasonState: "failed" });
  });

  it("never calls the target for a settled checkpoint, an unknown submission or no configuration", async () => {
    const addSeason = vi.fn(async (): Promise<SeasonAddOutcome> => ({ status: "skipped", reason: "unused" }));
    const deps = { addSeason } as UploadPartDeps;
    for (const [selected, result, seasonState] of [
      [{ seasonSectionId: 77 }, delivered(), "done"] as const,
      [{ seasonSectionId: 77 }, delivered(), "failed"] as const,
      [{ seasonSectionId: 77 }, delivered("unknown"), null] as const,
      [{}, delivered(), null] as const,
    ]) {
      await associateDeliveredSeason(deps, selected, result, "/cookies.json", context(seasonState).context);
    }
    expect(addSeason).not.toHaveBeenCalled();
  });
});
