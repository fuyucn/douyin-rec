/**
 * 台账库在运行中变得读不出来时,serve 进程必须活着(否则没有页面可看日志),恢复后照常工作。
 * 依赖已构建的 dist/douyin-rec.mjs(`pnpm bundle`),未构建则跳过。
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BUNDLE = resolve(__dirname, "../../dist/douyin-rec.mjs");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe.skipIf(!existsSync(BUNDLE))("serve 运行中台账库损坏", () => {
  it("进程不退出,文件日志可读,台账恢复后队列回到 200", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-ledger-"));
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "hub.config.json"), JSON.stringify({ workers: [], pollMs: 500, syncIntervalMs: 1000 }));
    mkdirSync(join(root, "logs", "hub", "douyin_10001"), { recursive: true });
    writeFileSync(join(root, "logs", "hub", "douyin_10001", "a.log"), "hello\n");

    const env: NodeJS.ProcessEnv = { ...process.env, DOUYIN_REC_ROOT: root };
    delete env.DOUYIN_REC_DB;
    delete env.DOUYIN_REC_OUTPUT;
    const port = await freePort();
    const child = spawn("node", [BUNDLE, "task", "serve", "--port", String(port), "--hub"], { env, cwd: root });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    const get = (path: string): Promise<Response> => fetch(`http://localhost:${port}${path}`);
    try {
      for (let i = 0; i < 200 && !output.includes("[hub] 已启用"); i++) await sleep(100);
      expect((await get("/api/hub/queue")).status).toBe(200);

      const db = join(root, "db", "drec.db");
      const files = [db, `${db}-wal`, `${db}-shm`];
      const backup = files.map((f) => (existsSync(f) ? readFileSync(f) : null));
      writeFileSync(db, Buffer.alloc(backup[0]!.length, "garbage "));
      if (backup[1]) truncateSync(files[1]!, 0);
      if (backup[2]) writeFileSync(files[2]!, Buffer.alloc(backup[2].length));

      await sleep(4_500); // 跨过 3s 的开播/收播观察周期
      expect(child.exitCode, output.slice(-600)).toBeNull();
      const listing = await (await get("/api/hub/session-logs")).json() as { ledgerAvailable: boolean; logs: Array<{ id: string }> };
      expect(listing.ledgerAvailable).toBe(false);
      expect(listing.logs.map((l) => l.id)).toEqual(["douyin_10001/a.log"]);
      expect((await get("/api/hub/queue")).status).toBe(500);

      files.forEach((f, i) => (backup[i] ? writeFileSync(f, backup[i]!) : rmSync(f, { force: true })));
      expect((await get("/api/hub/queue")).status).toBe(200);
    } finally {
      child.kill("SIGKILL");
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
