import { Command } from "commander";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLivePumpAccountIdentity } from "../../zero-upload/src/live-pump-account.js";
import { LivePumpCapture } from "../../zero-upload/src/live-pump-capture.js";
import { runLivePump as actualRunLivePump } from "../../zero-upload/src/live-pump-run.js";
import type { LivePumpSession } from "../../zero-upload/src/live-pump-session.js";
import { LivePumpStartup } from "../../zero-upload/src/live-pump-startup.js";
import { registerLivePumpCommand } from "./live-pump-command.js";

const hooks = vi.hoisted(() => ({ platform: vi.fn(), stream: vi.fn(), build: vi.fn(), run: vi.fn() }));
vi.mock("@drec/core", async importOriginal => ({
  ...await importOriginal<typeof import("@drec/core")>(), platformForRoom: hooks.platform,
}));
vi.mock("@drec/zero-upload", async importOriginal => ({
  ...await importOriginal<typeof import("@drec/zero-upload")>(), runLivePump: hooks.run,
}));
vi.mock("./live-pump-submitter.js", () => ({ buildLivePumpSubmitter: hooks.build }));

let root: string, cookies: string, spool: string;
const priorExitCode = process.exitCode;
const policy = { maxAttempts: 4, maxActiveMs: 1000, delaysMs: [10, 25] };
const flags = ["--observation-attempts", "4", "--observation-active-ms", "1000", "--observation-delays-ms", "10,25"];

beforeEach(() => {
  vi.resetAllMocks(); process.exitCode = undefined;
  root = mkdtempSync(join(tmpdir(), "qualified-command-"));
  cookies = join(root, "cookies.json"); spool = join(root, "spool");
  writeFileSync(cookies, JSON.stringify({ cookies: [{ name: "DedeUserID", value: "qualified-command-account" }] }));
  const account = readLivePumpAccountIdentity(cookies, "bilibili-upos");
  hooks.platform.mockReturnValue({ roomToUrl: (room: string) => room, extractRoomSlug: () => "qualified-room",
    defaultQuality: "test", getStream: hooks.stream });
  hooks.build.mockReturnValue({ accountIdentity: () => ({ ...account }), ensureStreamedArchive: vi.fn(),
    appendStreamedPart: vi.fn(), observeStreamedPart: vi.fn(), verify: vi.fn() });
  hooks.run.mockResolvedValue({ ok: true, title: "test", segments: [], spoolDir: spool, statePath: join(spool, "state.json") });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
});
afterEach(() => {
  vi.restoreAllMocks(); process.exitCode = priorExitCode;
  rmSync(root, { recursive: true, force: true });
});

function parse(args: string[]) {
  const program = new Command().exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerLivePumpCommand(program);
  return program.parseAsync(["_live-pump", "test-room", "--cookies", cookies, ...args], { from: "user" });
}
function qualified(policyFlags = flags) {
  return ["--qualified-delivery", "--submit", "--spool-dir", spool, ...policyFlags];
}
async function refused(args: string[]) {
  const before = readFileSync(cookies);
  await expect(parse(args)).rejects.toThrow();
  expect(hooks.build).not.toHaveBeenCalled(); expect(hooks.run).not.toHaveBeenCalled();
  expect(hooks.stream).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(existsSync(spool)).toBe(false); expect(readFileSync(cookies)).toEqual(before);
  expect(process.stdout.write).not.toHaveBeenCalled();
}

describe("qualified manual live-pump command", () => {
  it.each(["--observation-attempts", "--observation-active-ms", "--observation-delays-ms"])("requires explicit %s", async missing => {
    const index = flags.indexOf(missing);
    await refused(qualified(flags.filter((_value, position) => position !== index && position !== index + 1)));
  });

  it.each(["missing-spool", "relative-spool", "missing-submit"])("rejects %s without falling back to temporary storage", async kind => {
    const args = qualified();
    if (kind === "missing-submit") args.splice(args.indexOf("--submit"), 1);
    else {
      const index = args.indexOf("--spool-dir");
      if (kind === "missing-spool") args.splice(index, 2); else args[index + 1] = "relative-spool";
    }
    await refused(args);
  });

  it.each([
    ["--observation-attempts", "0"], ["--observation-attempts", "-1"],
    ["--observation-attempts", "1.5"], ["--observation-attempts", "NaN"],
    ["--observation-attempts", String(Number.MAX_SAFE_INTEGER + 1)],
    ["--observation-active-ms", "0"], ["--observation-active-ms", "-1"],
    ["--observation-active-ms", "1.5"], ["--observation-active-ms", "Infinity"],
    ["--observation-active-ms", String(Number.MAX_SAFE_INTEGER + 1)],
    ["--observation-delays-ms", "0"], ["--observation-delays-ms", "-1"],
    ["--observation-delays-ms", "1.5"], ["--observation-delays-ms", ""],
    ["--observation-delays-ms", "5,,10"], ["--observation-delays-ms", "5," + String(Number.MAX_SAFE_INTEGER + 1)],
  ])("rejects invalid policy %s=%j before constructing a submitter", async (name, value) => {
    const invalid = [...flags]; invalid[invalid.indexOf(name) + 1] = value;
    await refused(qualified(invalid));
  });

  it.each([
    ["--size", "0"], ["--size", "-1"], ["--size", "1.5"], ["--size", "Infinity"],
    ["--size", String(Number.MAX_SAFE_INTEGER + 1)],
    ["--segments", "0"], ["--segments", "-1"], ["--segments", "1.5"], ["--segments", "NaN"],
    ["--segments", String(Number.MAX_SAFE_INTEGER + 1)],
    ["--max-sec", "-1"], ["--max-sec", "NaN"], ["--max-sec", "Infinity"], ["--max-sec", "0.0001"],
    ["--max-sec", String(Number.MAX_SAFE_INTEGER)],
  ])("rejects invalid capture bound %s=%j before side effects", async (name, value) => {
    await refused([...qualified(), name, value]);
  });

  it("preserves explicit zero duration as byte-bounded qualified capture", async () => {
    await parse([...qualified(), "--max-sec", "0"]);
    expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(hooks.run).toHaveBeenCalledWith(expect.objectContaining({ qualifiedDelivery: true, maxMs: undefined }));
    expect(hooks.stream).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(existsSync(spool)).toBe(false);
  });

  it.each([
    ["--observation-attempts", "4"], ["--observation-active-ms", "1000"], ["--observation-delays-ms", "10"],
  ])("rejects %s without qualified opt-in instead of silently ignoring it", async (name, value) => {
    await refused(["--submit", "--spool-dir", spool, name, value]);
  });

  it("forwards only explicitly selected bounded account-bound direct full-spool delivery", async () => {
    await parse(qualified());
    expect(hooks.build).toHaveBeenCalledTimes(1); expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(hooks.run).toHaveBeenCalledWith(expect.objectContaining({ qualifiedDelivery: true,
      requireAccountBinding: true, submit: true, submitMode: "direct", spoolMode: "full", spoolDir: spool,
      cookiesPath: cookies, observationPolicy: policy, submitter: hooks.build.mock.results[0]!.value }));
    expect(hooks.stream).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(existsSync(spool)).toBe(false);
  });

  it.each([
    { ok: true }, { ok: true, outcome: "idle", bvid: "idle-archive" },
    { ok: true, outcome: "no-stream", bvid: "no-stream-archive" },
    { ok: false, bvid: "accepted-only-archive" },
    { ok: true, outcome: "uploaded", bvid: "pending-archive", uploadPending: true },
    { ok: true, outcome: "uploaded", bvid: "paused-archive", observationPaused: true },
    { ok: false, bvid: "held-archive", uploadPending: true, observationPaused: true },
    { ok: true, outcome: "uploaded", bvid: "observed-archive", uploadPending: false, observationPaused: false },
  ])("does not confuse publication metadata with delivery: %j", async status => {
    hooks.run.mockResolvedValue({ title: "test", segments: [], spoolDir: spool, statePath: join(spool, "state.json"), ...status });
    await parse(qualified());
    const stdout = vi.mocked(process.stdout.write).mock.calls.map(call => String(call[0])).join("");
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({ ok: status.ok, submitted: Boolean(status.bvid),
      uploadPending: Boolean("uploadPending" in status && status.uploadPending),
      observationPaused: Boolean("observationPaused" in status && status.observationPaused),
      delivered: status.ok && ("outcome" in status && status.outcome === "uploaded")
        && !("uploadPending" in status && status.uploadPending)
        && !("observationPaused" in status && status.observationPaused) });
  });

  it.each(["SIGINT", "SIGTERM"] as const)("forwards %s cancellation and removes only its handlers after failure", async signal => {
    const beforeInt = process.listeners("SIGINT"), beforeTerm = process.listeners("SIGTERM");
    hooks.run.mockImplementation(async options => {
      expect(options.signal).toBeInstanceOf(AbortSignal); expect(options.signal.aborted).toBe(false);
      const prior = signal === "SIGINT" ? beforeInt : beforeTerm;
      const added = process.listeners(signal).filter(listener => !prior.includes(listener));
      expect(added).toHaveLength(1); added[0]!(signal);
      expect(options.signal.aborted).toBe(true); throw new Error("cancelled qualified run");
    });
    await expect(parse(qualified())).rejects.toThrow("cancelled qualified run");
    expect(hooks.run).toHaveBeenCalledTimes(1); expect(process.stdout.write).not.toHaveBeenCalled();
    expect(process.listeners("SIGINT")).toEqual(beforeInt); expect(process.listeners("SIGTERM")).toEqual(beforeTerm);
    expect(existsSync(spool)).toBe(false); expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("removes qualified signal handlers after an unrelated run exception", async () => {
    const beforeInt = process.listeners("SIGINT"), beforeTerm = process.listeners("SIGTERM");
    hooks.run.mockImplementation(async options => {
      expect(options.signal.aborted).toBe(false); throw new Error("preflight failure");
    });
    await expect(parse(qualified())).rejects.toThrow("preflight failure");
    expect(process.listeners("SIGINT")).toEqual(beforeInt); expect(process.listeners("SIGTERM")).toEqual(beforeTerm);
    expect(process.stdout.write).not.toHaveBeenCalled(); expect(existsSync(spool)).toBe(false);
  });

  it.each(["fresh", "missing-capability"])("uses real run/startup/session admission for %s command input", async kind => {
    const sessions: LivePumpSession[] = [], beforeCookies = readFileSync(cookies);
    const beforeInt = process.listeners("SIGINT"), beforeTerm = process.listeners("SIGTERM");
    hooks.stream.mockResolvedValue({ living: false });
    hooks.run.mockImplementation(options => actualRunLivePump({ ...options, sleep: async () => {
      if (!options.signal.aborted) {
        const added = process.listeners("SIGINT").filter(listener => !beforeInt.includes(listener));
        expect(added).toHaveLength(1); added[0]!("SIGINT");
        expect(options.signal.aborted).toBe(true);
      }
    } }));
    const original = LivePumpStartup.prototype.open;
    const open = vi.spyOn(LivePumpStartup.prototype, "open").mockImplementation(async function (this: LivePumpStartup) {
      const result = await original.call(this);
      if ("session" in result && !sessions.includes(result.session)) sessions.push(result.session);
      return result;
    });
    const capture = vi.spyOn(LivePumpCapture.prototype, "connect");
    if (kind === "missing-capability") {
      const submitter = hooks.build.getMockImplementation()!();
      hooks.build.mockReturnValue({ ...submitter, accountIdentity: undefined });
      await expect(parse(qualified())).rejects.toThrow(/qualified/i);
      expect(open).not.toHaveBeenCalled(); expect(hooks.stream).not.toHaveBeenCalled();
      expect(existsSync(spool)).toBe(false); expect(process.stdout.write).not.toHaveBeenCalled();
    } else {
      await parse(qualified()); expect(sessions).toHaveLength(1);
      expect(sessions[0]!.snapshot()).toMatchObject({ submissionAccount: readLivePumpAccountIdentity(cookies, "bilibili-upos"),
        deliveryQualification: { version: 1, policy } });
      expect(hooks.stream).toHaveBeenCalledTimes(6); expect(existsSync(spool)).toBe(true);
      expect(hooks.run.mock.calls[0]![0].signal.aborted).toBe(true);
      const stdout = vi.mocked(process.stdout.write).mock.calls.map(call => String(call[0])).join("");
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, submitted: false, delivered: false, uploadPending: false, observationPaused: false });
    }
    expect(hooks.run).toHaveBeenCalledTimes(1); expect(capture).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled(); expect(readFileSync(cookies)).toEqual(beforeCookies);
    expect(process.listeners("SIGINT")).toEqual(beforeInt); expect(process.listeners("SIGTERM")).toEqual(beforeTerm);
  });

  it("keeps the legacy command free of implicit qualification or observation defaults", async () => {
    const beforeInt = process.listeners("SIGINT"), beforeTerm = process.listeners("SIGTERM");
    hooks.run.mockImplementation(async options => {
      expect(options.signal).toBeUndefined(); expect(process.listeners("SIGINT")).toEqual(beforeInt);
      expect(process.listeners("SIGTERM")).toEqual(beforeTerm);
      return { ok: true, title: "test", segments: [], spoolDir: spool, statePath: join(spool, "state.json") };
    });
    await parse(["--spool-dir", spool]);
    const options = hooks.run.mock.calls[0]![0];
    expect(hooks.run).toHaveBeenCalledTimes(1); expect(options.submit).toBe(false);
    expect(options.qualifiedDelivery ?? false).toBe(false); expect(options.requireAccountBinding ?? false).toBe(false);
    expect(options.observationPolicy).toBeUndefined(); expect(existsSync(spool)).toBe(false);
  });
});
