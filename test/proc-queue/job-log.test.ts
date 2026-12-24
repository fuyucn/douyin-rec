import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactProcLog, registerProcessor, _resetProcessors, type Processor } from "@drec/core";
import { ProcRunner, procLogFileName, type ProcRunnerOpts } from "@drec/proc-queue";
import { buildProc } from "../../packages/app/src/web/api/proc.js";
import { matchRoute } from "../../packages/app/src/web/server.js";
import { fakeProcessor, makeEnv, type Env } from "./helpers.js";

// 模拟磁盘满:打开成功、写入抛 ENOSPC。
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>): void => {
      if (disk.full && typeof args[0] === "number") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      real.writeFileSync(...args);
    },
  };
});

let env: Env;
let logs: string;
const runners: ProcRunner[] = [];

beforeEach(() => {
  _resetProcessors();
  env = makeEnv();
  logs = join(env.root, "logs");
});
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop();
  disk.full = false;
  env.cleanup();
});

/** 跑一个任务直到它离开 pending/running;返回行、日志路径和告警。 */
async function runJob(proc: Partial<Processor>, opts: Partial<ProcRunnerOpts> = {}, name = "a.mp4") {
  registerProcessor(fakeProcessor(proc));
  const store = env.open();
  const job = env.job(name);
  const id = store.enqueue(job, { allowedRoots: [env.rec] }).jobId;
  const alerts: string[] = [];
  const runner = new ProcRunner({
    store, owner: "t", timers: false, diskMinGB: () => 0, alert: (_t, m) => alerts.push(m),
    logDir: join(logs, "proc"), scheduleRetry: () => () => {}, now: env.now, ...opts,
  });
  runners.push(runner);
  runner.start();
  const tick = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !done(); i++) {
      runner.tick();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(done()).toBe(true);
  };
  const path = join(logs, "proc", procLogFileName(id));
  const api = buildProc({ logsDir: logs, jobExists: (x) => store.get(x) !== null });
  return { store, id, tick, path, api, alerts };
}

const count = (text: string, part: string): number => text.split(part).length - 1;

describe("处理任务过程日志", () => {
  it("失败任务按 ID 查到日志和失败原文;error 保持原样,备注给路径", async () => {
    const reason = "boom: 上传接口返回 -101 账号未登录";
    const t = await runJob({
      retryable: false,
      run: async (_job, ctx) => { ctx.log("step one"); ctx.setState?.({ step: "transfer" }); throw new Error(reason); },
    });
    await t.tick(() => (t.store.get(t.id)?.note ?? "") !== "");

    const row = t.store.get(t.id)!;
    expect(row.state).toBe("failed");
    expect(row.error).toBe(reason);
    expect(row.note).toBe(`过程日志: ${t.path}`);
    const res = t.api.procLog(t.id);
    expect(res.status).toBe(200);
    const log = (res.body as { log: string }).log;
    expect(log).toContain("[尝试 1] step one");
    expect(log).toContain("步骤: transfer");
    expect(log).toContain(`执行失败: ${reason}`);
    expect(log).toContain(`结束: state=failed error=${reason}`);
  });

  it("可重试失败追加写入同一文件,按尝试次数区分", async () => {
    let n = 0;
    const t = await runJob({ run: async () => { if (++n === 1) throw new Error("first failure"); return { outputs: [] }; } },
      { leaseMs: 7 * 24 * 3600_000 });
    await t.tick(() => (t.store.get(t.id)?.note ?? "") !== "");
    expect(t.store.get(t.id)!.state).toBe("pending");
    env.clock.t += 24 * 3600_000;
    await t.tick(() => t.store.get(t.id)!.state === "done");
    await new Promise((r) => setTimeout(r, 20));

    const log = readFileSync(t.path, "utf-8");
    expect(log).toContain("[尝试 1] 执行失败: first failure");
    expect(log).toContain("[尝试 2] 开始执行");
    expect(log).toContain("[尝试 2] 结束: state=done");
    expect(count(log, "开始执行")).toBe(2);
    expect(readdirSync(dirname(t.path))).toHaveLength(1);
  });

  it("接管 recover 判不确定也写日志和备注", async () => {
    registerProcessor(fakeProcessor({ recover: async () => "uncertain" }));
    const store = env.open();
    const id = store.enqueue(env.job("o.mp4"), { allowedRoots: [env.rec] }).jobId;
    store.acquireLease("fake", "dead", { leaseMs: 10, requestHandover: false });
    store.claim({ kinds: ["fake"], owner: "dead" });
    env.clock.t += 60_000;
    const runner = new ProcRunner({ store, owner: "t", timers: false, diskMinGB: () => 0, alert: () => {}, logDir: join(logs, "proc") });
    runners.push(runner);
    runner.start();
    runner.tick();
    for (let i = 0; i < 200 && !store.get(id)!.note; i++) await new Promise((r) => setTimeout(r, 5));
    expect(store.get(id)!.state).toBe("uncertain");
    expect(store.get(id)!.note).toContain(procLogFileName(id));
    expect(readFileSync(join(logs, "proc", procLogFileName(id)), "utf-8")).toContain("结束: state=uncertain");
  });

  for (const [title, broken] of [
    ["目录建不出来", (): void => { mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, "proc"), "not a dir"); }],
    ["权限不足", (): void => { mkdirSync(join(logs, "proc"), { recursive: true }); chmodSync(join(logs, "proc"), 0o500); }],
  ] as const) {
    it(`日志写不进去(${title}):任务照常完成,只提示一次`, async () => {
      broken();
      const lines: string[] = [];
      let ran = 0;
      const t = await runJob({ run: async (_j, ctx) => { ran++; ctx.log("x"); ctx.alert("y"); return { outputs: [], note: "ok" }; } },
        { log: (m) => lines.push(m) });
      await t.tick(() => t.store.get(t.id)!.state === "done");
      expect(ran).toBe(1);
      expect(t.alerts).toEqual(["y"]);
      expect(t.store.get(t.id)!.note).toBe("ok");
      // root 不受 chmod 限制。
      if (title === "目录建不出来" || process.getuid?.() !== 0) expect(count(lines.join("\n"), "过程日志写入失败")).toBe(1);
      if (title === "权限不足") chmodSync(join(logs, "proc"), 0o700);
    });
  }

  it("磁盘满(写入抛 ENOSPC):失败任务的状态和原错误不变,备注不给不存在的路径", async () => {
    disk.full = true;
    const lines: string[] = [];
    const t = await runJob({ retryable: false, run: async () => { throw new Error("real reason"); } }, { log: (m) => lines.push(m) });
    await t.tick(() => t.store.get(t.id)!.state === "failed");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.store.get(t.id)!.error).toBe("real reason");
    expect(t.store.get(t.id)!.note).toBeNull();
    expect(lines.join("\n")).toContain("(ENOSPC)");
  });

  it("日志不含 cookie / 令牌", async () => {
    const secrets = ["S3CRETsess", "S3CRETjct", "S3CRETjson", "S3CRETbear", "S3CREThook", "S3CRETupos", "S3CRETfile", "S3CRETq"];
    const t = await runJob({
      retryable: false,
      run: async (_j, ctx) => {
        ctx.log(`cookies: a=1; SESSDATA=${secrets[0]}`);
        ctx.alert(`bili_jct=${secrets[1]} {"access_token":"${secrets[2]}"}`);
        ctx.log(`Authorization: Bearer ${secrets[3]}`);
        ctx.log(`https://discord.com/api/webhooks/1/${secrets[4]}\nX-Upos-Auth: ${secrets[5]}`);
        ctx.log(`{"name":"SESSDATA","value":"${secrets[6]}"} https://cdn/x?wsSecret=${secrets[7]}`);
        throw new Error(`rejected, SESSDATA=${secrets[0]}`);
      },
    });
    await t.tick(() => t.store.get(t.id)!.state === "failed");
    await new Promise((r) => setTimeout(r, 20));
    const log = readFileSync(t.path, "utf-8");
    for (const s of secrets) expect(log).not.toContain(s);
    expect(log).toContain("执行失败: rejected,");
    // 嵌在字符串里的 JSON(平台原始响应再序列化一层)。
    expect(redactProcLog(JSON.stringify({ raw: JSON.stringify({ access_token: "S3CRETn", value: "S3CRETv" }) })))
      .not.toContain("S3CRET");
    expect(redactProcLog("a-".repeat(200_000))).toHaveLength(400_000);
    expect(redactProcLog("B 站返回 -101 账号未登录")).toBe("B 站返回 -101 账号未登录");
  });
});

describe("GET /api/proc/logs", () => {
  it("路由存在;任务不存在 / 无日志有明确说明", () => {
    expect(matchRoute("GET", "/api/proc/logs")?.name).toBe("procLog");
    expect(matchRoute("POST", "/api/proc/logs")).toBeNull();
    const api = buildProc({ logsDir: logs, jobExists: (id) => id === "fake:has#g1" });
    expect(api.procLog("fake:has#g1")).toEqual({ status: 404, body: { error: "该任务暂无日志" } });
    expect(api.procLog("fake:none#g1")).toEqual({ status: 404, body: { error: "任务不存在,也没有日志" } });
  });

  it("越界 ID、软链和硬链接被拒绝", () => {
    const dir = join(logs, "proc");
    mkdirSync(dir, { recursive: true });
    const outside = join(env.root, "outside.log");
    writeFileSync(outside, "TOPSECRET");
    const api = buildProc({ logsDir: logs, jobExists: () => false });
    for (const id of ["", "../outside", "../../outside.log", outside, "fake:../../x#g1", "fake:..\\..\\x#g1", "fake:..#g1", "fake:a\0#g1"]) {
      expect(api.procLog(id).status, JSON.stringify(id)).toBe(400);
    }
    // 含分隔符但没有 `..` 的合法 ID:只会落到目录内的转义文件名。
    expect(procLogFileName("fake:/etc/passwd#g1")).not.toMatch(/[/\\]/);
    symlinkSync(outside, join(dir, procLogFileName("fake:soft#g1")));
    linkSync(outside, join(dir, procLogFileName("fake:hard#g1")));
    for (const id of ["fake:soft#g1", "fake:hard#g1"]) {
      const res = api.procLog(id);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("TOPSECRET");
    }
  });

  it("proc 目录本身是软链时不读不写;超长 ID 仍是合法文件名;只回尾部", () => {
    const elsewhere = join(env.root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(logs);
    writeFileSync(join(elsewhere, procLogFileName("fake:k#g1")), "TOPSECRET");
    symlinkSync(elsewhere, join(logs, "proc"));
    expect(buildProc({ logsDir: logs }).procLog("fake:k#g1").status).toBe(400);

    const long = `fake:${"长".repeat(300)}#g1`;
    expect(Buffer.byteLength(procLogFileName(long))).toBeLessThanOrEqual(255);
    expect(procLogFileName(long)).not.toBe(procLogFileName(long.replace("#g1", "#g2")));

    const other = join(env.root, "logs2");
    mkdirSync(join(other, "proc"), { recursive: true });
    writeFileSync(join(other, "proc", procLogFileName("fake:big#g1")), "head\n" + "x".repeat(70_000) + "\ntail\n");
    const body = buildProc({ logsDir: other }).procLog("fake:big#g1").body as { log: string };
    expect(body.log).toContain("tail");
    expect(body.log).not.toContain("head");
  });
});
