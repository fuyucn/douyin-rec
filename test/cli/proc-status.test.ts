import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProcQueueStore } from "@drec/proc-queue";
import { SshTransport } from "../../packages/orchestrator/src/transport-ssh.js";
import { ProcUnsupported } from "../../packages/orchestrator/src/transport.js";

const workspace = join(__dirname, "../..");
const scratch = mkdtempSync(join(tmpdir(), "proc-status-cli-"));
const entry = join(scratch, "douyin-rec.mjs");

beforeAll(() => {
  execFileSync(process.execPath, ["esbuild.config.mjs"], {
    cwd: workspace, timeout: 120_000, stdio: "pipe",
    env: { ...process.env, DREC_BUNDLE_MAIN_OUT: entry },
  });
}, 120_000);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("_proc-status through the bundled CLI and SSH transport", () => {
  it.each([
    { receipts: [null], queuePresent: true },
    { receipts: [{ jobId: "bad", state: "not-a-job-state", leaseAlive: true }], queuePresent: true },
  ])("rejects malformed SSH wire receipts before granting authority: %j", async (reply) => {
    const transport = new SshTransport({ id: "fixture", host: "unused", dataRoot: scratch, run: async () => JSON.stringify(reply) });
    const error = await transport.procStatus(["fixture:fixture#g1"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProcUnsupported);
  });

  it("normalizes valid legacy SSH receipts to unknown queue authority", async () => {
    const receipts = [{ jobId: "fixture:fixture#g1", state: "pending", leaseAlive: false }];
    const transport = new SshTransport({ id: "fixture", host: "unused", dataRoot: scratch, run: async () => JSON.stringify({ receipts }) });
    expect(await transport.procStatus(["fixture:fixture#g1"])).toEqual({ receipts, queuePresent: false });
  });
  it.each(["absent", "settings-only", "zero-byte", "corrupt", "directory", "healthy", "locked"])(
    "%s processing data gives the same authority for empty and nonempty requests", async (kind) => {
      const root = join(scratch, kind);
      const dbPath = join(root, "db/drec.db");
      mkdirSync(join(root, "db"), { recursive: true });
      let lock: DatabaseSync | undefined;
      if (kind === "settings-only") {
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)");
        db.close();
      } else if (kind === "zero-byte" || kind === "corrupt") {
        writeFileSync(dbPath, kind === "corrupt" ? "not a sqlite database" : "");
      } else if (kind === "directory") {
        mkdirSync(dbPath);
      } else if (kind === "healthy" || kind === "locked") {
        new ProcQueueStore(dbPath).close();
        if (kind === "locked") {
          lock = new DatabaseSync(dbPath);
          lock.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
        }
      }
      const env = { ...process.env, DOUYIN_REC_ROOT: root, DOUYIN_REC_DB: dbPath };
      const transport = new SshTransport({
        id: "fixture", host: "unused", dataRoot: root,
        remoteNode: '"' + process.execPath + '" "' + entry + '"',
        run: async (argv) => {
          const result = spawnSync("/bin/sh", ["-c", argv[0]], { env, encoding: "utf8", timeout: 12_000 });
          if (result.error) throw result.error;
          if (result.status !== 0) throw new Error("ssh rc=" + result.status + ": " + result.stderr);
          return result.stdout;
        },
      });
      try {
        for (const ids of [[], ["fixture:fixture#g1"]]) {
          const result = spawnSync(process.execPath, [entry, "_proc-status", root, Buffer.from(JSON.stringify(ids)).toString("base64")], {
            env, encoding: "utf8", timeout: 12_000,
          });
          expect(result.error).toBeUndefined();
          const output = JSON.parse(result.stdout);
          if (kind === "absent" || kind === "healthy") {
            expect(result.status).toBe(0);
            expect(output).toEqual({ receipts: [], queuePresent: kind === "healthy" });
            expect(await transport.procStatus(ids)).toEqual(output);
          } else {
            expect(result.status).toBe(1);
            expect(output.error).toMatch(/proc-queue status unavailable/);
            const error = await transport.procStatus(ids).catch((caught: unknown) => caught);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(ProcUnsupported);
          }
        }
        if (kind === "absent") expect(existsSync(dbPath)).toBe(false);
        if (kind === "settings-only") {
          const db = new DatabaseSync(dbPath, { readOnly: true });
          try { expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "settings" }]); }
          finally { db.close(); }
        }
      } finally {
        if (lock) { lock.exec("ROLLBACK"); lock.close(); }
      }
    }, 30_000,
  );
});
