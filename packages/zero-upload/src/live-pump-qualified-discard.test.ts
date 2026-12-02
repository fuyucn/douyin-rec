import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartSink } from "./live-pump-part-sink.js";
import { PartSpool } from "./live-pump-part-spool.js";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fstatSync: vi.fn(actual.fstatSync), rmSync: vi.fn(actual.rmSync) };
});

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(options: { qualifiedDelivery?: boolean; spoolMode?: "full" | "none" } = { qualifiedDelivery: true }) {
  const root = fs.mkdtempSync(join(tmpdir(), "qualified-discard-"));
  roots.push(root);
  const source = join(root, "part.ts"), original = join(root, "original.ts"), alias = join(root, "original.alias");
  const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("unexpected network request"); });
  const sink = new PartSink({ sizeCap: 1024, spoolPath: source, ...options, fetchImpl });
  return { root, source, original, alias, sink, fetchImpl };
}

function snapshot(root: string): unknown {
  return fs.readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = fs.lstatSync(path);
    return { name, dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size,
      mtimeMs: stat.mtimeMs, nlink: stat.nlink,
      ...(stat.isSymbolicLink() ? { target: fs.readlinkSync(path) } : { bytes: fs.readFileSync(path) }) };
  });
}

describe("qualified spool discard ownership", () => {
  it("removes the original exclusive spool containing case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([Buffer.alloc(0), Buffer.from("owned payload")]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async bytes => {
    const test = fixture();
    test.sink.write(bytes);
    fs.linkSync(test.source, test.alias);
    const aliasBefore = fs.readFileSync(test.alias), identity = fs.statSync(test.alias);
    expect(() => test.sink.discard()).not.toThrow();
    expect(fs.existsSync(test.source)).toBe(false);
    expect(fs.readFileSync(test.alias)).toEqual(aliasBefore);
    expect(fs.statSync(test.alias).ino).toBe(identity.ino);
    expect(await test.sink.finished).toMatchObject({ spooledBytes: bytes.length, uploadError: "discarded", spoolIncomplete: false });
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains a replaced regular file and original hardlinks case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["before-seal", "after-seal"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async timing => {
    const test = fixture();
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    if (timing === "after-seal") test.sink.seal();
    fs.renameSync(test.source, test.original);
    fs.writeFileSync(test.source, "unrelated replacement");
    const before = snapshot(test.root);
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(snapshot(test.root)).toEqual(before);
    expect(fs.readFileSync(test.source, "utf8")).toBe("unrelated replacement");
    expect(fs.readFileSync(test.original, "utf8")).toBe("original payload");
    expect(fs.readFileSync(test.alias, "utf8")).toBe("original payload");
    expect((await test.sink.finished).spooledBytes).toBe(Buffer.byteLength("original payload"));
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains a substituted symlink, its target and original aliases case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["before-seal", "after-seal"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async timing => {
    const test = fixture(), target = join(test.root, "unrelated.ts");
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    if (timing === "after-seal") test.sink.seal();
    fs.renameSync(test.source, test.original);
    fs.writeFileSync(target, "target payload");
    fs.symlinkSync(target, test.source);
    const before = snapshot(test.root);
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(snapshot(test.root)).toEqual(before);
    expect(fs.lstatSync(test.source).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(test.source)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe("target payload");
    expect(fs.readFileSync(test.alias, "utf8")).toBe("original payload");
    await test.sink.finished;
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("retains post-seal in-place case mutation and every hardlink (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["size", "same-size-mtime"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async mutation => {
    const test = fixture();
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    test.sink.seal();
    const sealed = await test.sink.finished;
    expect(sealed.sourceFp).toBeDefined();
    const identity = fs.statSync(test.source);
    if (mutation === "size") fs.appendFileSync(test.source, " changed");
    else {
      fs.writeFileSync(test.source, "modified payload");
      fs.utimesSync(test.source, identity.atime, new Date(identity.mtimeMs + 2000));
      expect(fs.statSync(test.source).size).toBe(sealed.sourceFp!.size);
    }
    expect(fs.statSync(test.source).ino).toBe(identity.ino);
    const before = snapshot(test.root);
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(snapshot(test.root)).toEqual(before);
    expect(fs.readFileSync(test.alias)).toEqual(fs.readFileSync(test.source));
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds a missing source case without unlinking its remaining aliases (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of (["before-seal", "after-seal"]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async timing => {
    const test = fixture();
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    if (timing === "after-seal") test.sink.seal();
    fs.renameSync(test.source, test.original);
    const before = snapshot(test.root);
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(snapshot(test.root)).toEqual(before);
    expect(fs.existsSync(test.source)).toBe(false);
    expect(fs.readFileSync(test.alias, "utf8")).toBe("original payload");
    await test.sink.finished;
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("holds an unavailable original-FD fingerprint without deleting source or alias", async () => {
    const test = fixture();
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    const before = snapshot(test.root);
    const fingerprint = vi.spyOn(fs, "fstatSync").mockImplementationOnce(() => { throw new Error("unreadable original descriptor"); });
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(fingerprint).toHaveBeenCalledTimes(1);
    fingerprint.mockRestore();
    expect((await test.sink.finished).sourceFp).toBeUndefined();
    expect(snapshot(test.root)).toEqual(before);
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it("reports an unlink failure instead of silently discarding a qualified source", async () => {
    const test = fixture();
    test.sink.write(Buffer.from("original payload"));
    test.sink.seal();
    const before = snapshot(test.root);
    const remove = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("permission denied"); });
    expect(() => test.sink.discard()).toThrow(/qualified spool discard held/);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(test.source, { force: true });
    remove.mockRestore();
    expect(snapshot(test.root)).toEqual(before);
    await test.sink.finished;
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it("returns independent original-FD seal copies without touching a descriptor reused by another file", () => {
    const root = fs.mkdtempSync(join(tmpdir(), "qualified-discard-close-"));
    roots.push(root);
    const source = join(root, "source.ts"), unrelated = join(root, "unrelated.ts");
    const spool = new PartSpool(source, "full", undefined, true);
    spool.append(Buffer.from("owned"));
    const sealed = spool.close();
    expect(sealed).toBeDefined();
    const expected = { ...sealed! }, descriptor = fs.openSync(unrelated, "w");
    try {
      sealed!.size = 0;
      const repeated = spool.close();
      expect(repeated).toEqual(expected);
      expect(repeated).not.toBe(sealed);
      expect(() => fs.writeSync(descriptor, Buffer.from("unrelated"))).not.toThrow();
      spool.discard();
      expect(fs.existsSync(source)).toBe(false);
      expect(fs.readFileSync(unrelated, "utf8")).toBe("unrelated");
    } finally { fs.closeSync(descriptor); }
  });

  it("preserves legacy path-based discard when qualifiedDelivery=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([undefined, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async qualifiedDelivery => {
    const test = fixture({ qualifiedDelivery });
    test.sink.write(Buffer.from("original payload"));
    fs.linkSync(test.source, test.alias);
    fs.renameSync(test.source, test.original);
    fs.writeFileSync(test.source, "legacy replacement");
    expect(() => test.sink.discard()).not.toThrow();
    expect(fs.existsSync(test.source)).toBe(false);
    expect(fs.readFileSync(test.original, "utf8")).toBe("original payload");
    expect(fs.readFileSync(test.alias, "utf8")).toBe("original payload");
    await test.sink.finished;
    expect(test.fetchImpl).not.toHaveBeenCalled();
  }) as (...__eachArgs: any[]) => any).apply(undefined, __caseArgs as any[]);
      } catch (__caseError) {
        if (__caseError instanceof Error) {
          __caseError.message = `[case ${__caseIndex}] ${__caseError.message}`;
        }
        throw __caseError;
      }
    }
  }, 60000);

  it("never cleans a filesystem path in none mode with qualifiedDelivery=case (table cases)", async () => {
    for (const [__caseIndex, __caseRow] of ([true, false]).entries()) {
      try {
        const __caseArgs = Array.isArray(__caseRow) ? __caseRow : [__caseRow];
        await ((async qualifiedDelivery => {
    const test = fixture({ qualifiedDelivery, spoolMode: "none" });
    expect(fs.existsSync(test.source)).toBe(false);
    fs.writeFileSync(test.source, "foreign file");
    fs.linkSync(test.source, test.alias);
    test.sink.write(Buffer.from("streamed only"));
    const before = snapshot(test.root);
    expect(() => test.sink.discard()).not.toThrow();
    expect(snapshot(test.root)).toEqual(before);
    expect((await test.sink.finished).sourceFp).toBeUndefined();
    expect(test.fetchImpl).not.toHaveBeenCalled();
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
