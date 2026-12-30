import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LivePumpObserver } from "./live-pump-observer.js";
import { LivePumpSession } from "./live-pump-session.js";
import { LivePumpSource } from "./live-pump-source.js";
import { LivePumpStartup } from "./live-pump-startup.js";
import { confirmedJournalPath, readConfirmedJournal } from "./live-pump-confirmations.js";
import { archivedSpoolPathsToKeep, spoolSweepSafe } from "./live-pump-spool-policy.js";
import { livePumpStatePath, readLivePumpState, writeLivePumpState, type LivePumpState } from "./live-pump-state.js";

describe("platform broadcast identity isolates live-upload state", () => {
  let root: string, cookiesPath: string, statePath: string, spoolPath: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "live-pump-broadcast-"));
    cookiesPath = join(root, "cookies.json");
    statePath = livePumpStatePath(root, "room");
    spoolPath = join(root, "old.ts");
    writeFileSync(cookiesPath, JSON.stringify({ cookie_info: { cookies: [
      { name: "SESSDATA", value: "test" }, { name: "bili_jct", value: "test" },
    ] } }));
    writeFileSync(spoolPath, "original-source");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  function seed(liveSessionId?: string, observed = false): LivePumpState {
    const state: LivePumpState = {
      schemaVersion: 1, submissionProofVersion: 1, room: "room", liveSessionId,
      createdAt: 1, updatedAt: Date.now() - 3_600_000, title: "old", tid: 21, tag: "x", private: true,
      bvid: "archive-old", aid: 7,
      parts: [{ index: 0, spoolPath, filename: "old.ts", stem: "old", title: "P1", bytes: 15,
        durationSec: 1, confirmed: observed,
        ...(observed ? { proof: "observed" as const, nativeKey: "old", observedAt: 1 } : {}),
      }],
    };
    writeFileSync(statePath, JSON.stringify(state));
    return state;
  }
  function open(liveSessionId?: string): LivePumpSession {
    return new LivePumpSession({ cookiesPath, room: "room", spoolDir: root, liveSessionId,
      title: "new", tid: 21, tag: "x", private: true, log: () => {} });
  }
  function archives(): string[] {
    return readdirSync(root).filter(name => name.startsWith(basename(statePath) + ".archived-")
      && !name.endsWith(".confirmed") && !name.endsWith(".activity"));
  }
  it("known new broadcast preserves uncertain prior work and starts fresh", () => {
    const previous = seed("old-live");
    const before = readFileSync(statePath, "utf8");
    const session = open("new-live");
    expect(session.bvid).toBeUndefined();
    expect(session.snapshot().liveSessionId).toBe("new-live");
    expect(session.parts).toEqual([]);
    expect(archives()).toHaveLength(1);
    expect(readFileSync(join(root, archives()[0]!), "utf8")).toBe(before);
    expect(readLivePumpState(join(root, archives()[0]!))).toEqual(previous);
    expect(archivedSpoolPathsToKeep(root, "room")).toContain(spoolPath);
    expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
    expect(spoolSweepSafe(root, "room")).toBe(true);
  });
  it.each([false, true])("same broadcast retains state regardless of age, observed=%s", observed => {
    seed("same-live", observed);
    const before = readFileSync(statePath, "utf8");
    expect(open("same-live").bvid).toBe("archive-old");
    expect(readFileSync(statePath, "utf8")).toBe(before);
    expect(archives()).toEqual([]);
  });
  it("different known broadcast rolls over inside the old 30-minute heuristic", () => {
    const previous = seed("old-live", true);
    writeFileSync(statePath, JSON.stringify({ ...previous, updatedAt: Date.now() }));
    expect(open("new-live").bvid).toBeUndefined();
    expect(archives()).toHaveLength(1);
  });
  it("legacy state is archived when the incoming broadcast has an identity", () => {
    const previous = seed();
    const before = readFileSync(statePath, "utf8");
    const session = open("new-live");
    expect(session.bvid).toBeUndefined();
    expect(session.snapshot().liveSessionId).toBe("new-live");
    expect(session.parts).toEqual([]);
    expect(archives()).toHaveLength(1);
    expect(readFileSync(join(root, archives()[0]!), "utf8")).toBe(before);
    expect(readLivePumpState(join(root, archives()[0]!))).toEqual(previous);
    expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
  });
  it("missing incoming identity cannot roll over known state", () => {
    seed("old-live", true);
    expect(open().bvid).toBe("archive-old");
    expect(archives()).toEqual([]);
  });
  it("journals cannot confirm a new broadcast's reused part indexes", () => {
    const previous = seed("old-live");
    const journal = JSON.stringify({ index: 0, bv: previous.bvid, at: 2, createdAt: previous.createdAt }) + "\n";
    writeFileSync(confirmedJournalPath(statePath), journal);
    open("new-live");
    expect(readConfirmedJournal(statePath).size).toBe(0);
    expect(existsSync(confirmedJournalPath(statePath))).toBe(false);
    expect(readFileSync(join(root, archives()[0]! + ".confirmed"), "utf8")).toBe(journal);
  });
  it("startup releases a protected legacy broadcast instead of holding the new one", async () => {
    // Production shape: a legacy state without proof fields owns unconfirmed parts, so the
    // pre-wait recovery used to open a protected-hold session and every later broadcast stalled.
    const legacy: LivePumpState = {
      schemaVersion: 1, room: "room", createdAt: 1, updatedAt: Date.now() - 3_600_000,
      title: "old", tid: 21, tag: "x", private: true, bvid: "archive-old", aid: 7,
      parts: [{ index: 0, spoolPath, filename: "old.ts", stem: "old", title: "P1", bytes: 15, durationSec: 1, confirmed: false }],
    };
    writeLivePumpState(statePath, legacy);
    const before = readFileSync(statePath, "utf8");
    const options = {
      cookiesPath, room: "room", spoolDir: root, title: "new", tid: 21, tag: "x", private: true,
      quality: "test", sizeCap: 1024, submit: true, spoolMode: "full" as const, waitForBroadcast: true,
      fetch: async () => ({ living: true, url: "https://capture.invalid/live", liveSessionId: "new-live" }),
      sleep: async () => {}, log: () => {},
    };
    const events = new LivePumpObserver(options);
    const startup = new LivePumpStartup(options, events, new LivePumpSource(options, events.log));
    try {
      expect(await startup.prepare()).toBeUndefined();
      const opened = await startup.open();
      if (!("session" in opened)) throw new Error("expected a fresh broadcast session");
      expect(opened.spoolOnlyRun).toBe(false);
      expect(opened.session.bvid).toBeUndefined();
      expect(opened.session.parts).toEqual([]);
      expect(opened.session.snapshot().liveSessionId).toBe("new-live");
      expect(archives()).toHaveLength(1);
      expect(readFileSync(join(root, archives()[0]!), "utf8")).toBe(before);
      expect(archivedSpoolPathsToKeep(root, "room")).toContain(spoolPath);
      expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
    } finally {
      const opened = await startup.open();
      if ("session" in opened) opened.session.retire();
    }
  });

  it("defers a failed stale recovery until a new live identity can isolate it", async () => {
    const account = { targetId: "bilibili-upos", accountHash: "a".repeat(64) } as const;
    const stale: LivePumpState = {
      schemaVersion: 1, submissionProofVersion: 1, submissionAccount: account, room: "room",
      liveSessionId: "old-live", createdAt: 1, updatedAt: Date.now() - 3_600_000, title: "old", tid: 21, tag: "x", private: true,
      bvid: "archive-old", aid: 7,
      parts: [{ index: 0, submissionAccount: account, spoolPath, filename: "old.ts", stem: "old", title: "P1",
        bytes: 15, durationSec: 1, confirmed: false, proof: "accepted", nativeKey: "old", acceptedAt: 1 }],
      pending: { kind: "append", submissionState: "accepted", partIndex: 0, stem: "old", title: "P1",
        bytes: 15, durationSec: 1, spoolPath, acceptedAt: 1, acceptedBvid: "archive-old", acceptedAid: 7,
        submissionAccount: account },
    };
    writeLivePumpState(statePath, stale);
    const before = readFileSync(statePath, "utf8");
    const logs: string[] = [];
    const options = {
      cookiesPath, room: "room", spoolDir: root, title: "new", tid: 21, tag: "x", private: true,
      quality: "test", sizeCap: 1024, submit: true, spoolMode: "none" as const, waitForBroadcast: true,
      fetch: async () => ({ living: true, url: "https://capture.invalid/live", liveSessionId: "fresh-live" }),
      sleep: async () => {}, log: (message: string) => logs.push(message),
    };
    const events = new LivePumpObserver(options);
    const startup = new LivePumpStartup(options, events, new LivePumpSource(options, events.log));
    expect(await startup.prepare()).toBeUndefined();
    expect(logs.join("\n")).toContain("恢复失败");
    expect(logs.join("\n")).not.toContain("Protected delivery observation paused");
    const opened = await startup.open();
    if (!("session" in opened)) throw new Error("expected a fresh broadcast session");
    expect(opened.session.snapshot()).toMatchObject({ liveSessionId: "fresh-live", parts: [] });
    expect(opened.session.bvid).toBeUndefined();
    expect(opened.session.snapshot().pending).toBeUndefined();
    expect(archives()).toHaveLength(1);
    expect(readFileSync(join(root, archives()[0]!), "utf8")).toBe(before);
    expect(archivedSpoolPathsToKeep(root, "room")).toContain(spoolPath);
    expect(spoolSweepSafe(root, "room")).toBe(true);
    expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
    opened.session.retire();
  });
  it("keeps a failed stale recovery fail-closed when no new broadcast appears", async () => {
    const account = { targetId: "bilibili-upos", accountHash: "a".repeat(64) } as const;
    writeLivePumpState(statePath, {
      schemaVersion: 1, submissionProofVersion: 1, submissionAccount: account, room: "room",
      liveSessionId: "old-live", createdAt: 1, updatedAt: Date.now() - 3_600_000,
      title: "old", tid: 21, tag: "x", private: true, bvid: "archive-old", aid: 7,
      parts: [{ index: 0, submissionAccount: account, spoolPath, filename: "old.ts", stem: "old", title: "P1",
        bytes: 15, durationSec: 1, confirmed: false, proof: "accepted", nativeKey: "old", acceptedAt: 1 }],
      pending: { kind: "append", submissionState: "accepted", partIndex: 0, stem: "old", title: "P1",
        bytes: 15, durationSec: 1, spoolPath, acceptedAt: 1, acceptedBvid: "archive-old", acceptedAid: 7,
        submissionAccount: account },
    });
    const options = {
      cookiesPath, room: "room", spoolDir: root, title: "new", tid: 21, tag: "x", private: true,
      quality: "test", sizeCap: 1024, submit: true, spoolMode: "none" as const, waitForBroadcast: true,
      shouldStop: () => true, fetch: async () => ({ living: false }), sleep: async () => {}, log: () => {},
    };
    const events = new LivePumpObserver(options);
    const startup = new LivePumpStartup(options, events, new LivePumpSource(options, events.log));
    const result = await startup.prepare();
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/account/i) });
    expect(archives()).toEqual([]);
    expect(readFileSync(statePath, "utf8")).toContain("old-live");
    expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
  });

  it("keeps an unresolved same-identity submission fail-closed", async () => {
    const account = { targetId: "bilibili-upos", accountHash: "a".repeat(64) } as const;
    writeLivePumpState(statePath, {
      schemaVersion: 1, submissionProofVersion: 1, submissionAccount: account, room: "room",
      liveSessionId: "same-live", createdAt: 1, updatedAt: Date.now() - 3_600_000,
      title: "old", tid: 21, tag: "x", private: true, bvid: "archive-old", aid: 7,
      parts: [{ index: 0, submissionAccount: account, spoolPath, filename: "old.ts", stem: "old", title: "P1",
        bytes: 15, durationSec: 1, confirmed: false, proof: "accepted", nativeKey: "old", acceptedAt: 1 }],
      pending: { kind: "append", submissionState: "accepted", partIndex: 0, stem: "old", title: "P1",
        bytes: 15, durationSec: 1, spoolPath, acceptedAt: 1, acceptedBvid: "archive-old", acceptedAid: 7,
        submissionAccount: account },
    });
    const options = {
      cookiesPath, room: "room", spoolDir: root, title: "new", tid: 21, tag: "x", private: true,
      quality: "test", sizeCap: 1024, submit: true, spoolMode: "none" as const, waitForBroadcast: true,
      fetch: async () => ({ living: true, url: "https://capture.invalid/live", liveSessionId: "same-live" }),
      sleep: async () => {}, log: () => {},
    };
    const events = new LivePumpObserver(options);
    const startup = new LivePumpStartup(options, events, new LivePumpSource(options, events.log));
    expect(await startup.prepare()).toBeUndefined();
    const opened = await startup.open();
    expect(opened).toHaveProperty("fail.ok", false);
    expect(opened).toHaveProperty("fail.error", expect.stringMatching(/account/i));
    expect(archives()).toEqual([]);
    expect(readFileSync(statePath, "utf8")).toContain("same-live");
    expect(readFileSync(spoolPath, "utf8")).toBe("original-source");
  });

  it("clears stale live sidecars left by a crash before creating a new session", () => {
    writeFileSync(confirmedJournalPath(statePath), JSON.stringify({ index: 0, bv: "archive-old", at: 1, createdAt: 1 }) + "\n");
    writeFileSync(statePath + ".activity", "1\n");
    const session = open("fresh-live");
    expect(existsSync(confirmedJournalPath(statePath))).toBe(false);
    expect(existsSync(statePath + ".activity")).toBe(false);
    expect(readConfirmedJournal(statePath).size).toBe(0);
    expect(session.snapshot().liveSessionId).toBe("fresh-live");
    expect(session.snapshot().parts).toEqual([]);
  });
  it("invalid persisted broadcast identity fails closed", () => {
    const previous = seed("old-live");
    writeFileSync(statePath, JSON.stringify({ ...previous, liveSessionId: " " }));
    expect(readLivePumpState(statePath)).toBeNull();
    expect(() => open("new-live")).toThrow();
    expect(archives()).toEqual([]);
  });
});
