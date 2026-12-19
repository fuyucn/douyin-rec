import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../../packages/app/src/store.js";
import { MergeJobStore } from "../../packages/app/src/merge-jobs.js";
import { makeApi, type ManagerLike } from "../../packages/app/src/web/api.js";

const SESSION = "anchor_2026-10-15_21-00-00";
let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("startMerge fixed MP4 output", () => {
  it("records the MP4 destination for an original-format legacy task", async () => {
    root = mkdtempSync(join(tmpdir(), "merge-fixed-mp4-"));
    const recordings = join(root, "anchor");
    mkdirSync(recordings, { recursive: true });
    writeFileSync(join(recordings, SESSION + ".ts"), "invalid media");
    writeFileSync(join(recordings, SESSION + ".xml"), "<i></i>");

    const store = new TaskStore(":memory:");
    const mergeJobs = new MergeJobStore(store.db);
    const api = makeApi({
      store,
      manager: { getAnchorName: () => undefined } as unknown as ManagerLike,
      mergeJobs,
    });
    const task = store.addTask({ room: "123", name: "anchor", outDir: root, outputFormat: "original" });
    const started = api.startMerge(task.id, { sessions: [SESSION] });
    expect(started.status).toBe(202);
    const jobId = (started.body as { id: string; mp4: string }).id;
    const output = join(recordings, SESSION + "_merged.mp4");
    expect((started.body as { mp4: string }).mp4).toBe(output);

    for (let attempt = 0; attempt < 200 && mergeJobs.view(jobId)?.state === "running"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mergeJobs.view(jobId)?.state).toBe("error");
    expect(mergeJobs.view(jobId)?.mp4).toBe(output);
    store.close();
  });
});
