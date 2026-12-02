import { EventEmitter } from "node:events";
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartSink } from "./live-pump-part-sink.js";
import { setSpawnForTest } from "./live-pump-process.js";
import { runStream } from "./live-pump-stream.js";
import type { ChildProcessLike, SealedPart, SpawnFn } from "./live-pump-types.js";
import { AUDIO, VIDEO, pat, pmt, stream as tsStream } from "./ts-fixture.js";

const roots: string[] = [], children: Array<() => void> = [];
afterEach(() => {
  for (const close of children.splice(0)) close();
  setSpawnForTest(undefined);
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function controlledChild(input: Buffer) {
  const stdout = new PassThrough(), stderr = new PassThrough(), events = new EventEmitter();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    stdout.end(); stderr.end(); events.emit("close", 0, null);
  };
  const child: ChildProcessLike = { stdout, stderr,
    on(event, callback) { events.on(event, callback); return child; },
    kill: vi.fn(() => true) };
  const spawn = vi.fn<SpawnFn>(() => child);
  children.push(close);
  setSpawnForTest(spawn);
  stdout.end(input);
  return { child, close, spawn, get closed() { return closed; } };
}

function inventory(root: string): unknown {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, size: stat.size, mode: stat.mode,
      mtimeMs: stat.mtimeMs, nlink: stat.nlink,
      ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : { bytes: readFileSync(path) }) };
  });
}

function fixture(qualifiedDelivery = true) {
  const root = mkdtempSync(join(tmpdir(), "qualified-stream-discard-"));
  roots.push(root);
  const completePart = tsStream({ gops: 1, framesPerGop: 8 });
  const input = Buffer.concat([completePart, pat(), pmt([[0x1b, VIDEO], [0x0f, AUDIO]])]);
  const process = controlledChild(input), sinks: PartSink[] = [];
  const open = (): PartSink => {
    const sink = new PartSink({ qualifiedDelivery, sizeCap: completePart.length, spoolPath: join(root, "part-" + sinks.length + ".ts") });
    sinks.push(sink); return sink;
  };
  const first = open(), sealed = vi.fn<(part: SealedPart) => void>();
  const statePath = join(root, "state.json");
  writeFileSync(statePath, JSON.stringify({ pending: "retained-owner" }));
  return { root, process, first, open, sealed, sinks, completePart, statePath };
}

describe("actual StreamCapture empty-tail discard", () => {
  it("rejects $replacement replacement with alreadyClosed=$alreadyClosed and drains only its owned child (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["regular", "symlink"].flatMap(replacement => [false, true].map(alreadyClosed => ({ replacement, alreadyClosed })))).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async ({ replacement, alreadyClosed }) => {
      const test = fixture(), original = join(test.root, "tail-original.ts"), alias = join(test.root, "tail.alias");
      const target = join(test.root, "foreign.ts"), stateBefore = readFileSync(test.statePath);
      let markDiscard!: () => void, before: unknown, settled = false;
      const entered = new Promise<void>(resolve => { markDiscard = resolve; });
      const openNext = vi.fn(() => {
        const tail = test.open(), discard = tail.discard.bind(tail);
        vi.spyOn(tail, "discard").mockImplementation(() => {
          tail.seal();
          linkSync(tail.spoolPath, alias);
          renameSync(tail.spoolPath, original);
          if (replacement === "regular") writeFileSync(tail.spoolPath, "foreign replacement");
          else { writeFileSync(target, "foreign target"); symlinkSync(target, tail.spoolPath); }
          before = inventory(test.root);
          if (alreadyClosed) test.process.close();
          markDiscard();
          discard();
        });
        return tail;
      });
      const outcome = runStream({ args: ["-fake"], sizeCap: test.completePart.length, firstSink: test.first,
        openNext, onPartSealed: test.sealed, stallTimeoutMs: 0 }).then(
        result => { settled = true; return { kind: "resolved" as const, result }; },
        error => { settled = true; return { kind: "rejected" as const, error: error as unknown }; });
      try {
        await entered;
        await Promise.resolve();
        if (!alreadyClosed) {
          expect(test.process.child.kill).toHaveBeenCalledTimes(1);
          expect(test.process.child.kill).toHaveBeenCalledWith("SIGKILL");
          expect(test.process.closed).toBe(false);
          expect(settled).toBe(false);
        } else expect(test.process.child.kill).not.toHaveBeenCalled();
      } finally { test.process.close(); }
      const result = await outcome;
      expect(result.kind).toBe("rejected");
      if (result.kind !== "rejected") throw new Error("foreign tail was reported as discarded");
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toMatch(/qualified spool discard held/);
      expect(test.process.closed).toBe(true);
      expect(test.process.spawn).toHaveBeenCalledTimes(1);
      expect(openNext).toHaveBeenCalledTimes(1);
      expect(test.sealed).toHaveBeenCalledTimes(1);
      expect(test.sealed.mock.calls[0]![0].sink).toBe(test.first);
      expect(test.sealed.mock.calls[0]![0].final).toBe(false);
      expect(test.sinks).toHaveLength(2);
      expect(inventory(test.root)).toEqual(before);
      expect(readFileSync(test.statePath)).toEqual(stateBefore);
      expect(readFileSync(test.first.spoolPath)).toEqual(test.completePart);
      expect(readFileSync(original)).toEqual(readFileSync(alias));
      if (replacement === "symlink") {
        expect(lstatSync(test.sinks[1]!.spoolPath).isSymbolicLink()).toBe(true);
        expect(readlinkSync(test.sinks[1]!.spoolPath)).toBe(target);
        expect(readFileSync(target, "utf8")).toBe("foreign target");
      } else expect(readFileSync(test.sinks[1]!.spoolPath, "utf8")).toBe("foreign replacement");
      await Promise.all(test.sinks.map(sink => sink.finished));
    }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("still discards a matching empty tail with qualifiedDelivery=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async qualifiedDelivery => {
    const test = fixture(qualifiedDelivery), stateBefore = readFileSync(test.statePath);
    const openNext = vi.fn(() => {
      const tail = test.open(), discard = tail.discard.bind(tail);
      vi.spyOn(tail, "discard").mockImplementation(() => { test.process.close(); discard(); });
      return tail;
    });
    const result = await runStream({ args: ["-fake"], sizeCap: test.completePart.length, firstSink: test.first,
      openNext, onPartSealed: test.sealed, stallTimeoutMs: 0 });
    expect(result.discardedTail).toBe(true);
    expect(result.discardedSink).toBe(test.sinks[1]);
    expect(result.finalPart).toBeUndefined();
    expect(result.exit).toMatchObject({ code: 0, signal: null });
    expect(existsSync(test.sinks[1]!.spoolPath)).toBe(false);
    expect(readFileSync(test.first.spoolPath)).toEqual(test.completePart);
    expect(readFileSync(test.statePath)).toEqual(stateBefore);
    expect(test.sealed).toHaveBeenCalledTimes(1);
    expect(openNext).toHaveBeenCalledTimes(1);
    expect(test.process.child.kill).not.toHaveBeenCalled();
    await Promise.all(test.sinks.map(sink => sink.finished));
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);
});
