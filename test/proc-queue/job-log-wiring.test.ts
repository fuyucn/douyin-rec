/**
 * 过程日志的装配:节点上传宿主写到 `<root>/logs/proc`,Web 服务经真实 HTTP(仅回环)按 ID 读回。
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jobIdOf, PART_KINDS, registerProcessor, _resetProcessors } from "@drec/core";
import { cleanupPartProcessor } from "@drec/processors";
import { startRollingQueueHost } from "../../packages/app/src/rolling-host.js";
import { TaskStore } from "../../packages/app/src/store.js";
import { createWebServer } from "../../packages/app/src/web/server.js";
import { makeEnv, type Env } from "./helpers.js";

let env: Env;
let prevRoot: string | undefined;
const servers: Server[] = [];

beforeEach(() => {
  _resetProcessors();
  env = makeEnv();
  prevRoot = process.env.DOUYIN_REC_ROOT;
  process.env.DOUYIN_REC_ROOT = env.root;
});
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  if (prevRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
  else process.env.DOUYIN_REC_ROOT = prevRoot;
  env.cleanup();
});

describe("过程日志装配", () => {
  it("失败任务的日志经 GET /api/proc/logs 读回", async () => {
    registerProcessor(cleanupPartProcessor);
    const store = env.open();
    // cleanup-part 没有逐 P 观测证明,处理器会拒绝它。
    const id = store.enqueue(env.job("a.mp4", { kind: PART_KINDS.cleanup, logicalKey: "wiring:part:1",
      jobId: jobIdOf(PART_KINDS.cleanup, "wiring:part:1", 1) }), { allowedRoots: [env.rec] }).jobId;
    const host = startRollingQueueHost({ outDir: env.rec, dbPath: env.dbPath, alert: () => {}, settleMs: 5_000, pollMs: 10 });
    for (let i = 0; i < 200 && !store.get(id)!.note; i++) await new Promise((r) => setTimeout(r, 5));
    await host.close();
    expect(store.get(id)!.state).toBe("failed");

    const tasks = new TaskStore(":memory:");
    const server = createWebServer({
      store: tasks, manager: { runningIds: () => [], isRunning: () => false } as never, log: () => {},
      resolveAnchor: async () => null, resolveShortUrl: async () => null,
      procJobExists: (x) => store.get(x) !== null,
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/proc/logs`;
    const get = async (x: string): Promise<{ status: number; body: { log?: string; error?: string } }> => {
      const res = await fetch(`${base}?id=${encodeURIComponent(x)}`);
      return { status: res.status, body: await res.json() as { log?: string; error?: string } };
    };

    const ok = await get(id);
    expect(ok.status).toBe(200);
    expect(ok.body.log).toContain(`结束: state=failed error=${store.get(id)!.error}`);
    expect(await get("cleanup-part:none#g1")).toEqual({ status: 404, body: { error: "任务不存在,也没有日志" } });
    expect((await get("../../db/drec.db")).status).toBe(400);
  });
});
