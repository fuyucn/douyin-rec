import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { UploadGate } from "@drec/core";
import type { Transport } from "@drec/orchestrator";
import { RollingUploader, type RollingUploaderOpts } from "../../packages/app/src/rolling-upload.js";
import { ANCHOR, ROOM, Scenario } from "./harness/scenario.js";
import { pastStartMs, sessionBaseOf, writeRecording } from "./harness/fake-recordings.js";
import { fakeUploadTarget } from "@drec/core";

let s: Scenario;
afterEach(() => s?.dispose());

const SEG_SEC = 600;
const gate = (): UploadGate => new UploadGate({ rateLimit: 1000, sleep: async () => {}, warn: () => {} });
const dir = (): string => join(s.recordingsDir, ANCHOR);

/** 录制端「新开一段」:写文件(JSON 占位)+ 把 mtime 定到该段结束时刻(封口/碎片判定看 mtime)。 */
function writeSegment(startMs: number, idx: number): string {
  const base = sessionBaseOf(ANCHOR, startMs);
  const p = join(dir(), `${base}_${String(idx).padStart(3, "0")}.ts`);
  writeFileSync(p, JSON.stringify({ durationSec: SEG_SEC, startMs: startMs + idx * SEG_SEC * 1000 }));
  const t = (startMs + (idx + 1) * SEG_SEC * 1000) / 1000;
  utimesSync(p, t, t);
  return p;
}

function uploader(logs: string[], over: Partial<RollingUploaderOpts> = {}): RollingUploader {
  return new RollingUploader({
    room: { platform: "douyin", roomSlug: ROOM },
    uploadMeta: { tag: "直播,录像", tid: 21, desc: "e2e" },
    cookies: join(s.root, "cookies.json"),
    gate: gate(),
    log: (m) => logs.push(m),
    upload: fakeUploadTarget({ uploadPlain: (o) => s.fake.uploadPlain(o), appendGroup: (o) => s.fake.appendGroup(o) }),
    countPartsRaw: (bv) => s.fake.countVideoParts(bv),
    ...over,
  });
}

/** 录制端写会话 sidecar(xml/session.json),与真实录制一致(先于分段,结束后仍在)。 */
function writeSidecars(startMs: number): { xmlPath: string; sessionJson: string; base: string } {
  const [w] = writeRecording({ recordingsDir: s.recordingsDir, anchor: ANCHOR, roomSlug: ROOM, sessions: [{ startMs, segments: 0, segSec: SEG_SEC }] });
  s.sessions.push(w!);
  return w!;
}
const readRolling = (base: string): { bv?: string; confirmed: number[]; ambiguous?: number[]; uploading?: { index: number; kind: string }; accepted?: { index: number; kind: string } } =>
  JSON.parse(readFileSync(join(dir(), `${base}.rolling.json`), "utf-8"));

/** 把一场录完:边录边上报分段 + flush,最后收尾。 */
async function recordSession(u: RollingUploader, startMs: number, segments: number): Promise<string[]> {
  const files: string[] = [];
  for (let i = 0; i < segments; i++) {
    const p = writeSegment(startMs, i);
    files.push(p);
    u.noteSegment(p);
    if (i < segments - 1) await u.flush({ recordingActive: true });
  }
  await u.flush({ recordingActive: false });
  await u.markClosed(); // what the session-end hook does after the final flush
  return files;
}

/** The test process stays alive, so a "killed" owner is simulated by pointing the sidecar at an exited pid. */
function simulateOwnerExit(base: string): void {
  const f = join(dir(), `${base}.rolling.json`);
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf-8")), ownerPid: deadPid }));
}

async function seedLegacyAppend(options: { ambiguous?: boolean; landed?: boolean } = {}): Promise<{ oldStart: number; oldFiles: string[]; oldBase: string }> {
  const oldStart = pastStartMs(0, 10, 0);
  const oldBase = sessionBaseOf(ANCHOR, oldStart);
  writeSidecars(oldStart);
  const capture = uploader([]);
  const oldFiles = Array.from({ length: 3 }, (_, index) => {
    const file = writeSegment(oldStart, index);
    capture.noteSegment(file);
    return file;
  });
  const bv = await s.fake.uploadPlain({
    video: oldFiles[0], cookies: join(s.root, "cookies.json"), title: "legacy fixture", tag: "test", tid: 21, public: false,
  });
  if (options.landed) s.fake.onlyArchive.parts.push(basename(oldFiles[1]!));
  rmSync(oldFiles[0]!);
  const statePath = join(dir(), oldBase + ".rolling.json");
  writeFileSync(statePath, JSON.stringify({
    ...JSON.parse(readFileSync(statePath, "utf-8")), bv, confirmed: [0], uploading: { index: 1, kind: "append" },
    ...(options.ambiguous ? { ambiguous: [1] } : {}), closedAt: Date.now(),
  }));
  simulateOwnerExit(oldBase);
  return { oldStart, oldFiles, oldBase };
}

describe("e2e: rolling(边录边传)", () => {
  it("a fresh ACK retains accepted intent and every source; master holds instead of reporting delivery", async () => {
    s = await Scenario.create();
    const start = pastStartMs(0, 10, 0);
    const side = writeSidecars(start);
    const logs: string[] = [];
    const files = await recordSession(uploader(logs), start, 4);

    expect(s.fake.draftCount).toBe(1);
    expect(s.fake.onlyArchive.parts).toEqual([basename(files[0]!)]);
    const alias = join(s.root, "source-alias.ts");
    linkSync(files[0]!, alias);
    const sources = files.map(file => ({ file, bytes: readFileSync(file, "utf-8") }));
    const state = readRolling(sessionBaseOf(ANCHOR, start));
    expect(state).toMatchObject({
      bv: s.fake.onlyArchive.bv, confirmed: [], accepted: { index: 0, kind: "create" }, uploading: { index: 0, kind: "create" },
    });
    for (const file of files) expect(existsSync(file), "ACK is not source cleanup authority").toBe(true);

    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("未确认");
    expect(readRolling(sessionBaseOf(ANCHOR, start)).bv).toBe(s.fake.onlyArchive.bv);
    expect(s.fake.draftCount, "master 不得重复建稿").toBe(1);
    expect(s.fake.calls.filter((c) => c.op === "upload")).toHaveLength(1);
    expect(s.ledgerRejections()).toEqual([]);
    expect(existsSync(side.xmlPath)).toBe(true);
    expect(existsSync(side.sessionJson)).toBe(true);
    expect(s.stageResidue()).toEqual([]);
    expect(s.notifications.some((n) => n.kind === "uploadDone")).toBe(false);
    expect(s.notifications.some((n) => n.kind === "error")).toBe(true);
    const calls = [...s.fake.calls];
    await s.reconcile();
    expect(s.fake.calls).toEqual(calls);
    expect(s.fake.calls.filter(call => call.op === "append")).toHaveLength(0);
    expect(readRolling(sessionBaseOf(ANCHOR, start))).toEqual(state);
    sources.forEach(({ file, bytes }) => expect(readFileSync(file, "utf-8")).toBe(bytes));
    expect(readFileSync(alias, "utf-8")).toBe(sources[0]!.bytes);
    expect(statSync(alias).ino).toBe(statSync(files[0]!).ino);
    void logs;
  });

  it("an old ambiguous append stays manual with unreadable counts and never replays or deletes the tail", async () => {
    s = await Scenario.create();
    s.fake.countAvailable = false;
    const { oldBase, oldFiles: files } = await seedLegacyAppend({ ambiguous: true, landed: true });
    const before = readFileSync(join(dir(), oldBase + ".rolling.json"), "utf-8");
    const count = vi.fn(async () => null);
    const remove = vi.fn(() => true);
    const current = uploader([], { countPartsRaw: count, removeFile: remove });
    files.forEach(file => current.noteSegment(file));
    expect(await current.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [1] });
    const st = readRolling(oldBase);
    expect(st.ambiguous).toEqual([1]);
    expect(s.fake.draftCount).toBe(1);
    expect(existsSync(files[0]!)).toBe(false);
    for (const f of files.slice(1)) expect(existsSync(f), `未确认段应保留 ${f}`).toBe(true);
    expect(s.fake.calls.filter((c) => c.op === "append")).toHaveLength(0);

    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("不确定");
    expect(s.fake.draftCount, "master 不得补建稿").toBe(1);
    expect(s.ledgerRejections()).toEqual([]);
    // 再对账一轮:needs_manual 不被自动推进,也不触发任何新上传。
    const calls = s.fake.calls.length;
    await s.reconcile();
    expect(s.fake.calls).toHaveLength(calls);
    expect(readFileSync(join(dir(), oldBase + ".rolling.json"), "utf-8")).toBe(before);
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("a larger archive count cannot confirm an old append WAL or complete the order", async () => {
    s = await Scenario.create();
    const { oldBase, oldFiles } = await seedLegacyAppend({ landed: true });
    const before = readFileSync(join(dir(), oldBase + ".rolling.json"), "utf-8");
    const calls = [...s.fake.calls];
    const count = vi.fn((bv: string) => s.fake.countVideoParts(bv));
    const remove = vi.fn(() => true);
    const current = uploader([], { countPartsRaw: count, removeFile: remove });
    oldFiles.forEach(file => current.noteSegment(file));
    expect(await current.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
    expect(s.fake.onlyArchive.parts).toHaveLength(2);
    expect(readRolling(oldBase)).toMatchObject({ confirmed: [0], uploading: { index: 1, kind: "append" } });
    expect(readRolling(oldBase).accepted).toBeUndefined();
    await s.reconcile();
    expect(s.jobState(s.onlyKey())).toBe("needs_manual");
    expect(s.notifications.some(notification => notification.kind === "uploadDone")).toBe(false);
    expect(s.ledgerRejections()).toEqual([]);
    expect(s.fake.calls).toEqual(calls);
    expect(readFileSync(join(dir(), oldBase + ".rolling.json"), "utf-8")).toBe(before);
    expect(count).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    oldFiles.slice(1).forEach(file => expect(existsSync(file)).toBe(true));
  });

  describe("重启后孤立分段(https://github.com/fuyucn/douyin-rec/issues/46)", () => {
    it("现状护栏:被孤立的旧段源文件不会被删(不丢数据)", async () => {
      s = await Scenario.create();
      const { oldFiles, oldBase } = await seedLegacyAppend();
      expect(readRolling(oldBase).uploading).toMatchObject({ kind: "append" });
      await s.restart();
      expect(existsSync(oldFiles[0]!), "段0已确认应已删").toBe(false);
      expect(existsSync(oldFiles[1]!)).toBe(true);
      expect(existsSync(oldFiles[2]!)).toBe(true);
    });

    it("restart preserves the legacy predecessor intent and sources and holds the successor for manual review", async () => {
      s = await Scenario.create();
      const { oldBase, oldFiles } = await seedLegacyAppend();
      const oldPath = join(dir(), oldBase + ".rolling.json");
      const before = readFileSync(oldPath, "utf-8");
      const sources = oldFiles.slice(1).map(file => ({ file, bytes: readFileSync(file, "utf-8") }));
      const calls = [...s.fake.calls];
      const parts = [...s.fake.onlyArchive.parts];
      await s.restart();
      const newStart = pastStartMs(0, 11, 0);
      writeSidecars(newStart);
      const create = vi.fn(s.fake.uploadPlain.bind(s.fake));
      const append = vi.fn(s.fake.appendGroup.bind(s.fake));
      const count = vi.fn(async () => 3);
      const remove = vi.fn(() => true);
      const notify = vi.fn();
      const next = uploader([], {
        stableCheckMs: 0, countPartsRaw: count, removeFile: remove, notify,
        upload: fakeUploadTarget({ uploadPlain: create, appendGroup: append }),
      });
      const newFiles = await recordSession(next, newStart, 2);
      expect(await next.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });

      const old = readRolling(oldBase);
      expect(readFileSync(oldPath, "utf-8")).toBe(before);
      expect(old.uploading).toEqual({ index: 1, kind: "append" });
      expect(old.confirmed).toEqual([0]);
      expect(old.ambiguous ?? []).toEqual([]);
      expect(readRolling(sessionBaseOf(ANCHOR, newStart))).toMatchObject({ confirmed: [] });
      expect(readRolling(sessionBaseOf(ANCHOR, newStart)).bv).toBeUndefined();
      expect(readRolling(sessionBaseOf(ANCHOR, newStart)).uploading).toBeUndefined();
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("manual review"));
      expect(create).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(s.fake.calls).toEqual(calls);
      expect(s.fake.draftCount).toBe(1);
      expect(s.fake.onlyArchive.parts).toEqual(parts);
      expect(existsSync(oldFiles[0]!)).toBe(false);
      sources.forEach(({ file, bytes }) => expect(readFileSync(file, "utf-8")).toBe(bytes));
      newFiles.forEach(file => expect(existsSync(file)).toBe(true));
    });
  });

  // ── #57 R1 主控止血:建稿中被杀、无稿件号 → 主控绝不走常规整场管线(否则重复建稿),转人工 ──────
  describe("建稿中被杀(#57 R1)", () => {
    async function crashMidCreate(opts: { ownerAlive?: boolean } = {}): Promise<{ base: string; files: string[] }> {
      const start = pastStartMs(0, 10, 0);
      writeSidecars(start);
      // 建稿(create)永不返回 = 进程在「建稿中」被杀:意图标记已落盘,稿件号没有。
      const u = uploader([], { upload: fakeUploadTarget({ uploadPlain: () => new Promise(() => {}) }) });
      const files: string[] = [];
      for (let i = 0; i < 2; i++) { const p = writeSegment(start, i); files.push(p); u.noteSegment(p); }
      void u.flush({ recordingActive: false });
      await new Promise((r) => setTimeout(r, 50));
      if (!opts.ownerAlive) simulateOwnerExit(sessionBaseOf(ANCHOR, start));
      return { base: sessionBaseOf(ANCHOR, start), files };
    }

    it("issue #309: create still in flight (owner alive, session not closed) -> master waits, no job, no manual", async () => {
      s = await Scenario.create();
      const { files } = await crashMidCreate({ ownerAlive: true });
      await s.reconcile();
      expect(s.ledger.listKeys(), "must not judge a session its owner is still uploading").toHaveLength(0);
      expect(s.fake.draftCount).toBe(0);
      for (const f of files) expect(existsSync(f)).toBe(true);
    });

    it("无稿件号 + uploading=create → 主控转人工,不建稿、不 pull、不删源、通知", async () => {
      s = await Scenario.create();
      const { base, files } = await crashMidCreate();
      const st = readRolling(base);
      expect(st.bv).toBeUndefined();
      expect(st.uploading).toMatchObject({ kind: "create" });
      await s.restart();

      await s.reconcile();
      const key = s.onlyKey();
      expect(s.jobState(key)).toBe("needs_manual");
      expect(s.ledger.get(key)?.error).toContain("无稿件号");
      expect(s.fake.draftCount, "主控不得走常规管线建稿").toBe(0);
      expect(s.fake.calls.filter((c) => c.op === "upload")).toHaveLength(0);
      for (const f of files) expect(existsSync(f), `源必须保留 ${f}`).toBe(true);
      expect(s.notifications.some((n) => n.kind === "error" && String((n as { message?: string }).message).includes("无稿件号"))).toBe(true);
      expect(s.ledgerRejections()).toEqual([]);
      // 再对账:needs_manual 不被自动推进。
      await s.reconcile();
      expect(s.fake.draftCount).toBe(0);
    });

    // #70 item 1: the prune step must keep a member that has no BV but left an intent or an ambiguous
    // segment, even when its listed videos are already gone. Pruning it hides the member from the rolling
    // guard, so the broadcast falls through to the normal path instead of needs_manual.
    const filesGone = (base: Transport): Transport => new Proxy(base, {
      get(target, prop, recv) {
        if (prop === "exists") return async () => false;
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    it("listed videos missing + uploading=create, no BV → member kept, needs_manual (#70)", async () => {
      s = await Scenario.create({ wrapTransport: (base) => filesGone(base) });
      await crashMidCreate();
      await s.restart();

      await s.reconcile();
      const key = s.onlyKey();
      expect(s.jobState(key)).toBe("needs_manual");
      expect(s.ledger.get(key)?.error).toContain("无稿件号");
      expect(s.fake.draftCount).toBe(0);
      expect(s.warnings.some((w) => w.includes("剔除成员")), "member must not be pruned").toBe(false);
    });

    it("listed videos missing + ambiguous segment, no BV → member kept, needs_manual (#70)", async () => {
      s = await Scenario.create({ wrapTransport: (base) => filesGone(base) });
      const start = pastStartMs(0, 10, 0);
      const side = writeSidecars(start);
      writeSegment(start, 0);
      writeFileSync(join(dir(), `${side.base}.rolling.json`), JSON.stringify({ confirmed: [], ambiguous: [0] }));

      await s.reconcile();
      const key = s.onlyKey();
      expect(s.jobState(key)).toBe("needs_manual");
      expect(s.ledger.get(key)?.error).toContain("无稿件号");
      expect(s.fake.draftCount).toBe(0);
      expect(s.warnings.some((w) => w.includes("剔除成员")), "member must not be pruned").toBe(false);
    });
  });
});
