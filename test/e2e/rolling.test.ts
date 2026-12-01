import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    upload: fakeUploadTarget({
      uploadPlain: (o) => s.fake.uploadPlain(o),
      appendGroup: (o) => s.fake.appendGroup(o),
    }),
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
const readRolling = (base: string): { bv?: string; confirmed: number[]; accepted?: Array<{ index: number }>; observed?: Array<{ index: number }>; ambiguous?: number[]; segments?: unknown[]; uploading?: { index: number; kind: string } } =>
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

describe("e2e: rolling(边录边传)", () => {
  it("录完 → 录制端自己建稿/追加/删确认段;master 收口 done 且不重复建稿", async () => {
    s = await Scenario.create();
    const start = pastStartMs(0, 10, 0);
    const side = writeSidecars(start);
    const logs: string[] = [];
    const upload = fakeUploadTarget({
      uploadPlain: (o) => s.fake.uploadPlain(o),
      appendGroup: async (o) => {
        const receipt = await s.fake.appendWithObservation(o);
        const filePath = o.files[0];
        if (receipt.proof !== "observed" || !receipt.ref || o.files.length !== 1 || !filePath) return receipt;
        return {
          proof: "observed",
          ref: receipt.ref,
          observation: { nativePartKey: "fake-member:" + receipt.ref.id + ":" + filePath, filePath },
        };
      },
    });
    const files = await recordSession(uploader(logs, { upload }), start, 4);

    // 录制端:一份稿、4 个分 P、确认段的源已删。
    expect(s.fake.draftCount).toBe(1);
    expect(s.fake.onlyArchive.parts).toHaveLength(4);
    for (const f of files) expect(existsSync(f), `确认后应删源 ${f}`).toBe(false);

    // master 收口:识别 rolling.bv → 直接 done,不再建稿/不 pull。
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("done");
    expect(s.ledger.get(key)?.bv).toBe(s.fake.onlyArchive.bv);
    expect(s.fake.draftCount, "master 不得重复建稿").toBe(1);
    expect(s.fake.calls.filter((c) => c.op === "upload")).toHaveLength(1);
    expect(s.ledgerRejections()).toEqual([]);
    expect(existsSync(side.xmlPath)).toBe(true);
    expect(existsSync(side.sessionJson)).toBe(true);
    expect(s.stageResidue()).toEqual([]);
    expect(s.notifications.some((n) => n.kind === "uploadDone")).toBe(true);
    void logs;
  });

  it("an uncertain append with unavailable counts holds its intent and sources across restart without replay", async () => {
    s = await Scenario.create();
    const start = pastStartMs(0, 10, 0);
    const side = writeSidecars(start);
    s.fake.inject({ op: "append", mode: "ambiguous" });
    s.fake.countAvailable = false;
    const countParts = vi.fn((bv: string) => s.fake.countVideoParts(bv));
    const files = await recordSession(uploader([], { countPartsRaw: countParts }), start, 4);

    const base = sessionBaseOf(ANCHOR, start);
    const st = readRolling(base);
    expect(st.ambiguous).toEqual([1]);
    expect(st.uploading).toMatchObject({ index: 1, kind: "append", attemptId: expect.any(String) });
    expect(st.confirmed).toEqual([0]);
    expect(s.fake.draftCount).toBe(1);
    // 头阻塞:P1 已确认被删;第 1 段起(含不确定段与其后)全部保留,绝不越过空洞继续追加。
    expect(existsSync(files[0]!)).toBe(false);
    for (const f of files.slice(1)) expect(existsSync(f), `未确认段应保留 ${f}`).toBe(true);
    expect(s.fake.calls.filter((c) => c.op === "append")).toHaveLength(1);
    expect(s.fake.calls.map(({ op, outcome }) => ({ op, outcome }))).toEqual([
      { op: "upload", outcome: "ok" }, { op: "append", outcome: "lost" },
    ]);
    expect(s.fake.onlyArchive.parts).toHaveLength(2);

    simulateOwnerExit(base);
    const pendingPath = join(dir(), `${base}.rolling.json`);
    const pendingRaw = readFileSync(pendingPath, "utf-8");
    const pending = readRolling(base);
    const pendingEvidence = {
      bv: pending.bv,
      confirmed: pending.confirmed,
      segments: JSON.parse(pendingRaw).segments,
      uploading: pending.uploading,
    };
    const retained = [...files.slice(1), side.xmlPath, side.sessionJson];
    const sourceBytes = retained.map((file) => readFileSync(file));
    const requests = structuredClone(s.fake.calls);
    const countReads = countParts.mock.calls.length;

    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.ledger.get(key)?.error).toContain("不确定");
    expect(s.fake.draftCount, "master 不得补建稿").toBe(1);
    expect(s.ledgerRejections()).toEqual([]);
    // A retained intent also forbids closing or replaying the session after owner exit.
    const calls = s.fake.calls.length;
    for (let restart = 0; restart < 2; restart++) {
      await s.restart();
      const recovered = uploader([], { countPartsRaw: countParts });
      files.forEach((file) => recovered.noteSegment(file));
      for (let flush = 0; flush < 2; flush++) {
        expect(await recovered.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [1] });
        await recovered.markClosed();
        await s.reconcile();
        expect(s.jobState(key)).toBe("needs_manual");
        const current = readRolling(base);
        expect({ bv: current.bv, confirmed: current.confirmed, segments: current.segments, uploading: current.uploading })
          .toEqual(pendingEvidence);
        expect(current.ambiguous).toContain(1);
        expect(retained.map((file) => readFileSync(file))).toEqual(sourceBytes);
        expect(existsSync(files[0]!)).toBe(false);
        expect(s.fake.calls).toHaveLength(calls);
        expect(s.fake.calls).toEqual(requests);
        expect(countParts).toHaveBeenCalledTimes(countReads);
      }
    }
    expect(s.fake.draftCount).toBe(1);
    expect(s.fake.onlyArchive.parts).toHaveLength(2);
    expect(s.notifications.some((event) => event.kind === "uploadDone")).toBe(false);
  });

  it("append 已提交但响应丢失、仅能查到分P数 → 保留源并停止重试", async () => {
    s = await Scenario.create();
    const start = pastStartMs(0, 10, 0);
    const side = writeSidecars(start);
    s.fake.inject({ op: "append", mode: "ambiguous" });
    const countParts = vi.fn((bv: string) => s.fake.countVideoParts(bv));
    const upload = fakeUploadTarget({
      uploadPlain: (o) => s.fake.uploadPlain(o),
      appendGroup: (o) => s.fake.appendGroup(o),
    });
    const files = await recordSession(uploader([], { upload, countPartsRaw: countParts }), start, 3);
    const base = sessionBaseOf(ANCHOR, start);
    const state = readRolling(base);
    expect(s.fake.onlyArchive.parts).toHaveLength(2);
    expect(state.confirmed).toEqual([0]);
    expect(state.accepted ?? []).toEqual([]);
    expect(state.observed?.map((entry) => entry.index) ?? []).toEqual([0]);
    expect(state.ambiguous).toEqual([1]);
    expect(state.uploading).toMatchObject({ index: 1, kind: "append", attemptId: expect.any(String) });
    expect(countParts).not.toHaveBeenCalled();
    expect(existsSync(files[0]!)).toBe(false);
    expect(existsSync(files[1]!)).toBe(true);
    expect(existsSync(files[2]!)).toBe(true);
    expect(s.fake.calls.map(({ op, outcome }) => ({ op, outcome }))).toEqual([
      { op: "upload", outcome: "ok" }, { op: "append", outcome: "lost" },
    ]);
    simulateOwnerExit(base);
    const pending = readRolling(base);
    const pendingRaw = readFileSync(join(dir(), base + ".rolling.json"), "utf-8");
    const pendingEvidence = {
      bv: pending.bv,
      confirmed: pending.confirmed,
      segments: JSON.parse(pendingRaw).segments,
      uploading: pending.uploading,
    };
    const retained = [...files.slice(1), side.xmlPath, side.sessionJson];
    const sourceBytes = retained.map((file) => readFileSync(file));
    await s.reconcile();
    const key = s.onlyKey();
    expect(s.jobState(key)).toBe("needs_manual");
    expect(s.fake.calls.map(({ op }) => op)).toEqual(["upload", "append"]);
    const calls = structuredClone(s.fake.calls);
    const countReads = countParts.mock.calls.length;

    for (let restart = 0; restart < 2; restart++) {
      await s.restart();
      const recovered = uploader([], { countPartsRaw: countParts });
      files.forEach((file) => recovered.noteSegment(file));
      for (let flush = 0; flush < 2; flush++) {
        expect(await recovered.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [1] });
        await recovered.markClosed();
        await s.reconcile();
        expect(s.jobState(key)).toBe("needs_manual");
        const current = readRolling(base);
        expect({ bv: current.bv, confirmed: current.confirmed, segments: current.segments, uploading: current.uploading })
          .toEqual(pendingEvidence);
        expect(current.accepted ?? []).toEqual([]);
        expect(current.ambiguous).toContain(1);
        expect(retained.map((file) => readFileSync(file))).toEqual(sourceBytes);
        expect(existsSync(files[0]!)).toBe(false);
        expect(s.fake.calls).toEqual(calls);
        expect(countParts).toHaveBeenCalledTimes(countReads);
      }
    }
    expect(s.notifications.some((event) => event.kind === "uploadDone")).toBe(false);
  });

  // Issue #46: an interrupted predecessor must retain its evidence and block successor uploads.
  describe("重启后孤立分段(https://github.com/fuyucn/douyin-rec/issues/46)", () => {
    async function crashMidAppend(over: Partial<RollingUploaderOpts> = {}): Promise<{ oldStart: number; oldFiles: string[]; oldBase: string }> {
      const oldStart = pastStartMs(0, 10, 0);
      const oldBase = sessionBaseOf(ANCHOR, oldStart);
      writeSidecars(oldStart);
      // The real wrapper dispatches once; the fake server records the hung request without applying it.
      s.fake.inject({ op: "append", mode: "hang" });
      const u = uploader([], over);
      const files: string[] = [];
      for (let i = 0; i < 3; i++) { const p = writeSegment(oldStart, i); files.push(p); u.noteSegment(p); }
      void u.flush({ recordingActive: true }); // 段0建稿;段1 append 挂起
      await new Promise((r) => setTimeout(r, 50));
      return { oldStart, oldFiles: files, oldBase };
    }

    it("现状护栏:被孤立的旧段源文件不会被删(不丢数据)", async () => {
      s = await Scenario.create();
      const { oldFiles, oldBase } = await crashMidAppend();
      expect(readRolling(oldBase).uploading).toMatchObject({ kind: "append" });
      await s.restart();
      expect(existsSync(oldFiles[0]!), "段0已确认应已删").toBe(false);
      expect(existsSync(oldFiles[1]!)).toBe(true);
      expect(existsSync(oldFiles[2]!)).toBe(true);
    });

    it("a restarted successor preserves the predecessor intent and ownership without replay or source cleanup", async () => {
      s = await Scenario.create();
      const countParts = vi.fn((bv: string) => s.fake.countVideoParts(bv));
      const { oldBase, oldFiles } = await crashMidAppend({ countPartsRaw: countParts });
      simulateOwnerExit(oldBase);
      const pendingPath = join(dir(), `${oldBase}.rolling.json`);
      const pendingRaw = readFileSync(pendingPath, "utf-8");
      const pending = readRolling(oldBase);
      expect(pending.uploading).toMatchObject({ index: 1, kind: "append", attemptId: expect.any(String) });
      expect(pending.confirmed).toEqual([0]);
      expect(s.fake.calls.map(({ op, outcome }) => ({ op, outcome }))).toEqual([
        { op: "upload", outcome: "ok" }, { op: "append", outcome: "hung" },
      ]);
      const requests = structuredClone(s.fake.calls);
      const countReads = countParts.mock.calls.length;
      const retained = [...oldFiles.slice(1), join(dir(), `${oldBase}.xml`), join(dir(), `${oldBase}.session.json`)];
      const sourceBytes = retained.map((file) => readFileSync(file));
      await s.restart();
      const newStart = pastStartMs(0, 11, 0);
      const newSide = writeSidecars(newStart);
      const successor = uploader([], { stableCheckMs: 0, countPartsRaw: countParts });
      const newFiles = await recordSession(successor, newStart, 2);
      const successorSources = [...newFiles, newSide.xmlPath, newSide.sessionJson];
      const successorBytes = successorSources.map((file) => readFileSync(file));
      for (let restart = 0; restart < 2; restart++) {
        if (restart > 0) await s.restart();
        const current = restart === 0 ? successor : uploader([], { stableCheckMs: 0, countPartsRaw: countParts });
        newFiles.forEach((file) => current.noteSegment(file));
        for (let flush = 0; flush < 2; flush++) {
          expect(await current.flush({ recordingActive: false })).toEqual({ uploaded: [], deleted: [], ambiguous: [] });
          await current.markClosed();
          expect(readFileSync(pendingPath, "utf-8")).toBe(pendingRaw);
          expect(readRolling(oldBase)).toEqual(pending);
          expect(retained.map((file) => readFileSync(file))).toEqual(sourceBytes);
          expect(successorSources.map((file) => readFileSync(file))).toEqual(successorBytes);
          expect(existsSync(oldFiles[0]!)).toBe(false);
          expect(readRolling(newSide.base).confirmed).toEqual([]);
          expect(readRolling(newSide.base).bv).toBeUndefined();
          expect(s.fake.calls).toEqual(requests);
          expect(countParts).toHaveBeenCalledTimes(countReads);
          expect(s.fake.draftCount).toBe(1);
          expect(s.fake.onlyArchive.parts).toHaveLength(1);
        }
      }
    });
  });

  // ── #57 R1 主控止血:建稿中被杀、无稿件号 → 主控绝不走常规整场管线(否则重复建稿),转人工 ──────
  // 注:这是「主控判定」收紧;录制端重启后接管孤立分段见 #46(上面的用例)。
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
