import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PartSubmitter } from "@drec/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLivePumpAccountIdentity } from "./live-pump-account.js";
import { LivePumpCapture } from "./live-pump-capture.js";
import { LivePumpDelivery } from "./live-pump-delivery.js";
import { LivePumpObserver } from "./live-pump-observer.js";
import { runLivePump } from "./live-pump-run.js";
import type { RunLivePumpOptions } from "./live-pump-run-options.js";
import { LivePumpSession } from "./live-pump-session.js";
import { livePumpStatePath } from "./live-pump-state.js";
import * as uposHttp from "./upos-http.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function login(path: string, value = "qualified-capture-account") {
  writeFileSync(path, JSON.stringify({ cookies: [{ name: "DedeUserID", value }, { name: "bili_jct", value: "test" }] }));
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qualified-capture-")); roots.push(root);
  const spoolDir = join(root, "spool"), cookiesPath = join(root, "cookies.json"); login(cookiesPath);
  const account = readLivePumpAccountIdentity(cookiesPath, "bilibili-upos");
  const submitter = { accountIdentity: vi.fn(() => ({ ...account })),
    ensureStreamedArchive: vi.fn<PartSubmitter["ensureStreamedArchive"]>(), appendStreamedPart: vi.fn<PartSubmitter["appendStreamedPart"]>(),
    observeStreamedPart: vi.fn<PartSubmitter["observeStreamedPart"]>(), verify: vi.fn<PartSubmitter["verify"]>() } satisfies PartSubmitter;
  const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("unexpected raw network request"); });
  const options: RunLivePumpOptions = { room: "qualified-capture", spoolDir, cookiesPath, title: "test", tid: 21, tag: "test",
    submitter, fetchImpl, qualifiedDelivery: true, requireAccountBinding: true, submit: true, submitMode: "direct", spoolMode: "full",
    observationPolicy: { maxAttempts: 4, maxActiveMs: 1000, delaysMs: [10] }, observationNow: () => 1000,
    sizeCap: 1024, quality: "test", fetch: vi.fn(async () => ({ living: true, url: "https://capture.invalid/live" })),
    log: vi.fn(), sleep: vi.fn(async () => {}), reporter: { event: vi.fn(), progress: vi.fn() } };
  return { root, options, submitter, fetchImpl, cookiesPath, spoolDir, statePath: livePumpStatePath(spoolDir, options.room) };
}
function snapshot(root: string): unknown {
  const entries: unknown[] = [];
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    entries.push({ path, dev: stat.dev, ino: stat.ino, mode: stat.mode,
      ...(stat.isFile() ? { bytes: readFileSync(path), mtimeMs: stat.mtimeMs } : {}) });
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root); return entries;
}

describe("qualified capture opening and initial credential dispatch", () => {
  it("rejects $kind through actual $method before WAL changes or preupload (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["wal", "activity", "owned-missing", "existing", "allocated"].flatMap(kind =>
    ["fileNameFor", "openPart"].map(method => ({ kind, method })))).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((({ kind, method }) => {
    const test = fixture(), session = new LivePumpSession(test.options);
    const source = join(test.spoolDir, "owned.ts"), alias = join(test.root, "source.alias");
    writeFileSync(source, "data"); linkSync(source, alias);
    expect(session.noteUnconfirmedPart({ index: 0, spoolPath: source, title: "P1", bytes: 4, durationSec: 1,
      sealed: true, validated: true })).toEqual({ ok: true });
    const name = kind === "wal" ? basename(test.statePath) : kind === "activity" ? basename(test.statePath) + ".activity"
      : kind === "owned-missing" ? "owned.ts" : kind === "existing" ? "existing.ts" : "allocated.ts";
    if (kind === "owned-missing") unlinkSync(source);
    if (kind === "existing" || kind === "activity") writeFileSync(join(test.spoolDir, name), "retained");
    test.options.spoolName = () => name;
    const events = new LivePumpObserver(test.options), delivery = new LivePumpDelivery(test.options, session, events, false);
    const capture = new LivePumpCapture(test.options, delivery, events);
    if (kind === "allocated") expect(capture.fileNameFor(1)).toBe(name);
    const before = snapshot(test.root), durable = readFileSync(test.statePath, "utf8"), state = session.snapshot();
    if (method === "fileNameFor") expect(() => capture.fileNameFor(0)).toThrow(/qualified/i);
    else expect(() => capture.openPart(undefined, name)).toThrow(/qualified/i);
    expect(capture.partsOpened).toBe(0); expect(capture.partSeq).toBe(0);
    expect(session.snapshot()).toEqual(state); expect(readFileSync(test.statePath, "utf8")).toBe(durable);
    expect(snapshot(test.root)).toEqual(before); expect(readFileSync(alias, "utf8")).toBe("data");
    expect(test.fetchImpl).not.toHaveBeenCalled(); expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled();
    expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled(); expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("pins the first actual run capture preupload across cookie A-to-B-to-A before raw dispatch", async () => {
    const test = fixture(), beforeCookies = readFileSync(test.cookiesPath);
    const originalCookie = uposHttp.readBiliupCookieHeader;
    const cookie = vi.spyOn(uposHttp, "readBiliupCookieHeader").mockImplementation(path => {
      login(path, "different-capture-account");
      const header = originalCookie(path); login(path); return header;
    });
    const originalPreupload = LivePumpCapture.prototype.startPreupload;
    const preupload = vi.spyOn(LivePumpCapture.prototype, "startPreupload");
    preupload.mockImplementation(originalPreupload);
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect").mockImplementation(async function (this: LivePumpCapture) {
      const before = snapshot(test.spoolDir);
      await expect(this.startPreupload("fresh.ts", new AbortController().signal)).rejects.toThrow(/account/i);
      expect(snapshot(test.spoolDir)).toEqual(before); return { ended: true };
    });
    expect(await runLivePump(test.options)).toMatchObject({ ok: true, outcome: "no-stream" });
    expect(capture).toHaveBeenCalledTimes(1); expect(preupload).toHaveBeenCalledTimes(1); expect(cookie).toHaveBeenCalledTimes(1);
    expect(test.options.fetch).toHaveBeenCalledTimes(1); expect(test.fetchImpl).not.toHaveBeenCalled();
    expect(readFileSync(test.cookiesPath)).toEqual(beforeCookies); expect(existsSync(test.statePath)).toBe(false);
    expect(test.submitter.ensureStreamedArchive).not.toHaveBeenCalled(); expect(test.submitter.appendStreamedPart).not.toHaveBeenCalled();
    expect(test.submitter.observeStreamedPart).not.toHaveBeenCalled();
  });
});
