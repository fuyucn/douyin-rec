/**
 * web-session-logs.test.ts — 台账库读不出来时仍能列出并打开磁盘上的场次日志。
 *
 * 走真实 HTTP + 真实文件系统;台账故障用「不是数据库的文件」真实注入(不 mock SQLite)。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../../packages/app/src/store.js";
import { createWebServer } from "../../packages/app/src/web/server.js";
import type { ManagerLike } from "../../packages/app/src/web/api.js";
import { SESSION_LOG_LIMIT } from "../../packages/app/src/session-logs.js";
import { SyncLedger } from "../../packages/orchestrator/src/ledger.js";

class MockManager implements ManagerLike {
  runningIds(): number[] { return []; }
  isRunning(): boolean { return false; }
  start(): boolean { return false; }
  async stop(): Promise<void> {}
  async stopWithin(): Promise<boolean> { return false; }
  async stopGraceful(): Promise<void> {}
  logs(): string[] { return []; }
  async requestStop(): Promise<void> {}
  isDraining(): boolean { return false; }
  isGated(): boolean { return false; }
}

interface Listing {
  ledgerAvailable: boolean;
  logs: Array<{ id: string; room: string; name: string; mtime: number; size: number }>;
  limit: number;
  error?: string;
}

describe("台账不可用时的场次文件日志", () => {
  let store: TaskStore;
  let root: string;
  let hubLogs: string;
  let prevRoot: string | undefined;
  const servers: Server[] = [];

  beforeEach(() => {
    prevRoot = process.env.DOUYIN_REC_ROOT;
    root = mkdtempSync(join(tmpdir(), "web-session-logs-"));
    process.env.DOUYIN_REC_ROOT = root;
    hubLogs = join(root, "logs", "hub");
    store = new TaskStore(":memory:");
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
    if (prevRoot === undefined) delete process.env.DOUYIN_REC_ROOT;
    else process.env.DOUYIN_REC_ROOT = prevRoot;
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function start(syncDbPath: string): Promise<string> {
    const server = createWebServer({
      store,
      manager: new MockManager(),
      log: () => {},
      resolveAnchor: async () => null,
      resolveShortUrl: async () => null,
      hubDir: join(root, "config", "hub"),
      syncDbPath,
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function brokenLedger(): string {
    const p = join(root, "broken.db");
    writeFileSync(p, "this is not a sqlite file\n");
    return p;
  }

  function healthyLedger(): string {
    const p = join(root, "sync.db");
    new SyncLedger(p).close();
    return p;
  }

  function writeLog(room: string, name: string, text: string, mtimeSec: number): void {
    mkdirSync(join(hubLogs, room), { recursive: true });
    writeFileSync(join(hubLogs, room, name), text);
    utimesSync(join(hubLogs, room, name), mtimeSec, mtimeSec);
  }

  const list = async (base: string): Promise<Listing> => {
    const res = await fetch(`${base}/api/hub/session-logs`);
    expect(res.status).toBe(200);
    return await res.json() as Listing;
  };
  const read = (base: string, id: string): Promise<Response> =>
    fetch(`${base}/api/hub/session-logs/content?id=${encodeURIComponent(id)}`);

  it("台账库损坏 → 按修改时间倒序列出日志,并能打开内容", async () => {
    writeLog("douyin_10001", "douyin_10001_2026-01-01.log", "older line\n", 1_700_000_000);
    writeLog("bilibili_10002", "bilibili_10002_2026-01-03.log", "newest line\n", 1_700_000_200);
    writeLog("douyin_10001", "douyin_10001_2026-01-02.log", "middle line\n", 1_700_000_100);
    writeLog("douyin_10001", "notes.txt", "not a log", 1_700_000_300);
    const base = await start(brokenLedger());

    const body = await list(base);
    expect(body.ledgerAvailable).toBe(false);
    expect(body.logs.map((l) => l.name)).toEqual([
      "bilibili_10002_2026-01-03.log", "douyin_10001_2026-01-02.log", "douyin_10001_2026-01-01.log",
    ]);
    expect(body.logs[0]).toMatchObject({ room: "bilibili_10002", size: 12, mtime: 1_700_000_200_000 });

    const res = await read(base, body.logs[0]!.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: body.logs[0]!.id, log: "newest line\n" });
  });

  it("任务表读不出来(同一台账库)也判为不可用,且不需要任何库读取就能开日志", async () => {
    writeLog("douyin_10001", "a.log", "hello", 1_700_000_000);
    const base = await start(healthyLedger());
    vi.spyOn(store, "listTasks").mockImplementation(() => { throw new Error("database disk image is malformed"); });
    const body = await list(base);
    expect(body.ledgerAvailable).toBe(false);
    expect((await read(base, body.logs[0]!.id)).status).toBe(200);
  });

  it("列表有数量上限,保留最新的", async () => {
    for (let i = 0; i < SESSION_LOG_LIMIT + 3; i++) {
      writeLog("douyin_10001", `s${String(i).padStart(3, "0")}.log`, "x", 1_700_000_000 + i);
    }
    const body = await list(await start(brokenLedger()));
    expect(body.limit).toBe(SESSION_LOG_LIMIT);
    expect(body.logs).toHaveLength(SESSION_LOG_LIMIT);
    expect(body.logs[0]!.name).toBe(`s${String(SESSION_LOG_LIMIT + 2).padStart(3, "0")}.log`);
    expect(body.logs.at(-1)!.name).toBe("s003.log");
  });

  it("没有日志目录 → 空列表,不报错", async () => {
    const body = await list(await start(brokenLedger()));
    expect(body).toEqual({ ledgerAvailable: false, logs: [], limit: SESSION_LOG_LIMIT });
  });

  it("日志目录读不了 → 仍说明台账不可用,并带出错误而不是装成没有日志", async () => {
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(hubLogs, "a file where the directory should be");
    const body = await list(await start(brokenLedger()));
    expect(body.ledgerAvailable).toBe(false);
    expect(body.logs).toEqual([]);
    expect(body.error).toContain("ENOTDIR");
    expect(body.error).not.toContain(root);
  });

  it("台账正常 → ledgerAvailable=true 且不列文件;队列接口照常 200", async () => {
    writeLog("douyin_10001", "a.log", "hello", 1_700_000_000);
    const base = await start(healthyLedger());
    expect(await list(base)).toEqual({ ledgerAvailable: true, logs: [], limit: SESSION_LOG_LIMIT });
    expect((await fetch(`${base}/api/hub/queue`)).status).toBe(200);
  });

  it("台账恢复后同一服务回到可用", async () => {
    const ledger = brokenLedger();
    const base = await start(ledger);
    expect((await list(base)).ledgerAvailable).toBe(false);
    rmSync(ledger);
    new SyncLedger(ledger).close();
    expect((await list(base)).ledgerAvailable).toBe(true);
    expect((await fetch(`${base}/api/hub/queue`)).status).toBe(200);
  });

  it("台账损坏时其他台账接口仍按原状态码和文案报错", async () => {
    const base = await start(brokenLedger());
    for (const [path, label] of [
      ["/api/hub/jobs", "读 hub 台账失败"],
      ["/api/hub/queue", "读 hub 队列失败"],
      ["/api/hub/latest-runs", "读 hub 最近运行失败"],
    ] as const) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(500);
      expect((await res.json() as { error: string }).error, path).toMatch(new RegExp(`^${label} .*数据库损坏`));
    }
  });

  it.each(["损坏", "正常"])("台账%s时越界路径一律拒绝,不泄露目录外内容", async (state) => {
    writeLog("douyin_10001", "a.log", "inside", 1_700_000_000);
    writeFileSync(join(root, "logs", "secret.log"), "SECRET");
    writeFileSync(join(root, "secret.log"), "SECRET");
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "o.log"), "SECRET");
    symlinkSync(join(root, "secret.log"), join(hubLogs, "douyin_10001", "link.log"));
    symlinkSync(join(root, "outside"), join(hubLogs, "linkroom"));
    writeFileSync(join(hubLogs, "douyin_10001", "x.txt"), "SECRET");
    const base = await start(state === "正常" ? healthyLedger() : brokenLedger());

    for (const id of [
      "../secret.log", "douyin_10001/../../secret.log", "douyin_10001/..", "./a.log",
      join(root, "secret.log"), "douyin_10001\\a.log", "douyin_10001/a.log\0", "douyin_10001/x.txt",
      "douyin_10001", "", "douyin_10001/link.log", "linkroom/o.log",
    ]) {
      const res = await read(base, id);
      expect(res.status, JSON.stringify(id)).toBe(400);
      expect(await res.text(), JSON.stringify(id)).not.toContain("SECRET");
    }
    // 软链既不能读,也不进列表
    expect((await list(base)).logs.map((l) => l.id)).toEqual(state === "正常" ? [] : ["douyin_10001/a.log"]);
  });

  function symlinkedRoot(): void {
    mkdirSync(join(root, "outside", "douyin_10001"), { recursive: true });
    writeFileSync(join(root, "outside", "douyin_10001", "a.log"), "SECRET");
    mkdirSync(join(root, "logs"));
    symlinkSync(join(root, "outside"), hubLogs);
  }

  it("场次日志根目录 hub 本身是软链 → 不列不读链接目标,并报出错误", async () => {
    symlinkedRoot();
    const base = await start(brokenLedger());

    const body = await list(base);
    expect(body.logs).toEqual([]);
    expect(body.error).toBe("ELOOP");
    const res = await read(base, "douyin_10001/a.log");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("SECRET");
  });

  // 内容接口不看台账状态,台账正常时直接请求也必须守住同一边界。
  it("台账正常时 hub 本身是软链 → 内容接口同样拒绝读取链接目标", async () => {
    symlinkedRoot();
    const base = await start(healthyLedger());

    expect((await list(base)).ledgerAvailable).toBe(true);
    const res = await read(base, "douyin_10001/a.log");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("SECRET");
  });

  it("日志目录的上层(logs)是软链时照常列出和读取", async () => {
    mkdirSync(join(root, "disk"));
    symlinkSync(join(root, "disk"), join(root, "logs"));
    writeLog("douyin_10001", "a.log", "inside", 1_700_000_000);
    const base = await start(brokenLedger());

    expect((await list(base)).logs.map((l) => l.id)).toEqual(["douyin_10001/a.log"]);
    expect((await read(base, "douyin_10001/a.log")).status).toBe(200);
  });

  it("硬链接(可指向目录外文件)不列也不读", async () => {
    writeLog("douyin_10001", "a.log", "inside", 1_700_000_000);
    writeFileSync(join(root, "secret.txt"), "SECRET");
    linkSync(join(root, "secret.txt"), join(hubLogs, "douyin_10001", "hard.log"));
    const base = await start(brokenLedger());

    expect((await list(base)).logs.map((l) => l.id)).toEqual(["douyin_10001/a.log"]);
    const res = await read(base, "douyin_10001/hard.log");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("SECRET");
  });

  it("目录内的软链也不能借 .log 名读到非日志文件", async () => {
    writeLog("douyin_10001", "x.txt", "SECRET", 1_700_000_000);
    symlinkSync(join(hubLogs, "douyin_10001", "x.txt"), join(hubLogs, "douyin_10001", "alias.log"));
    const res = await read(await start(brokenLedger()), "douyin_10001/alias.log");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("SECRET");
  });

  it("日志已不存在 → 404;超长日志只给尾部", async () => {
    writeLog("douyin_10001", "big.log", "head\n" + "x".repeat(70_000) + "\ntail\n", 1_700_000_000);
    const base = await start(brokenLedger());
    expect((await read(base, "douyin_10001/gone.log")).status).toBe(404);
    const { log } = await (await read(base, "douyin_10001/big.log")).json() as { log: string };
    expect(log).toBe("tail\n");
  });
});
