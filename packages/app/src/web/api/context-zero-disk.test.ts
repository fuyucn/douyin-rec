import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { TaskDTO } from "@drec/core";
import { TaskStore } from "../../store.js";
import { liveUploadPath } from "../../zero-disk-node.js";
import { makeApi, type ManagerLike } from "../api.js";

afterEach(() => vi.unstubAllEnvs());

it("本机直播直传条目:只有失败的场带发生时间(取快照时间,不取当前时间)", () => {
  vi.stubEnv("DOUYIN_REC_ROOT", mkdtempSync(join(tmpdir(), "zero-disk-time-")));
  const store = new TaskStore(":memory:");
  const manager = { isStopping: () => false, isRunning: () => false, isRecording: () => false, getAnchorName: () => null, isGated: () => false } as unknown as ManagerLike;
  const api = makeApi({ store, manager });
  for (const [slug, state] of [["111", "failed"], ["222", "finished"]] as const) {
    const path = liveUploadPath("douyin", slug);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      v: 1, platform: "douyin", roomSlug: slug, pid: 0, updatedAt: 9,
      current: { schemaVersion: 1, mode: "zero-disk", sessionId: `${slug}:1`, createdAt: 1, platform: "douyin", roomSlug: slug,
        state, startedAt: 1, updatedAt: 5, parts: [], events: [] },
    }));
    // 快照有短缓存:先落盘,再建任务(建任务本身就会读一次)。
    api.createTask({ room: slug, streamUpload: true });
  }
  const entries = (api.listTasks().body as TaskDTO[]).map((t) => t.zeroDisk?.[0]);
  expect(entries.map((z) => z?.run).sort()).toEqual(["failed", "finished"]);
  expect(entries.find((z) => z?.run === "failed")?.occurredAt).toBe(5);
  expect(entries.find((z) => z?.run === "finished")?.occurredAt).toBeUndefined();
});
