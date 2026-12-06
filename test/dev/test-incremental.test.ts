import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseChanges, planRun, readChanges, requiresFullSuite, runIncremental, vitestArguments } from "../../scripts/test-incremental.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawnSync: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("incremental launcher", () => {
  it("pins the actual child environment without mutating inherited limits or losing its exit status", () => {
    const inherited = {
      VITEST_MAX_FORKS: "6",
      VITEST_MIN_FORKS: "5",
      VITEST_MAX_THREADS: "6",
      VITEST_MIN_THREADS: "5",
      NODE_OPTIONS: "--trace-warnings",
      DREC_TEST_ENVIRONMENT_MARKER: "preserved",
    };
    for (const [name, value] of Object.entries(inherited)) vi.stubEnv(name, value);
    vi.mocked(spawnSync).mockReturnValue({
      pid: 1, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 7, signal: null,
    });

    expect(runIncremental(["related", "test/dev/test-incremental.test.ts"])).toBe(7);
    expect(spawnSync).toHaveBeenCalledOnce();
    const [executable, vitestArgs, options] = vi.mocked(spawnSync).mock.calls[0];
    expect(executable).toBe(process.execPath);
    expect(vitestArgs).toEqual(expect.arrayContaining([
      "related", "--run", "--no-passWithNoTests", "--maxWorkers=1", "--minWorkers=1",
    ]));
    expect(options?.stdio).toBe("inherit");
    const expectedEnvironment = {
      ...inherited,
      VITEST_MAX_FORKS: "1",
      VITEST_MIN_FORKS: "1",
      VITEST_MAX_THREADS: "1",
      VITEST_MIN_THREADS: "1",
      NODE_OPTIONS: "--trace-warnings --max-old-space-size=1024",
    };
    for (const [name, value] of Object.entries(expectedEnvironment)) expect(options?.env?.[name], name).toBe(value);
    for (const [name, value] of Object.entries(inherited)) expect(process.env[name]).toBe(value);
  });

  it("propagates a startup error instead of reporting successful feedback", () => {
    const error = new Error("Cannot start test process");
    vi.mocked(spawnSync).mockReturnValue({
      pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: null, signal: null, error,
    });
    expect(() => runIncremental(["related", "test/dev/test-incremental.test.ts"])).toThrow(error);
  });
});

describe("incremental selection", () => {
  it("overrides related mode's implicit empty-selection success", () => {
    expect(vitestArguments({ mode: "related", paths: ["test/dev/unreferenced.ts"] })).toEqual([
      "related", "--run", "--no-passWithNoTests", "test/dev/unreferenced.ts", "--maxWorkers=1", "--minWorkers=1",
    ]);
    expect(vitestArguments({ mode: "full", paths: ["package.json"] })).toEqual([
      "run", "--maxWorkers=1", "--minWorkers=1",
    ]);
  });

  it.each([
    "package.json", "packages/core/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "tsconfig.vitest.json", "vitest.config.ts", "packages/web/vite.config.ts", "esbuild.config.mjs",
    ".oxlintrc.json", ".oxlint-baseline.json", "test/setup.ts", "scripts/check.ts",
    "configs/default.yaml", "assets/input.bin", "templates/input.txt", "packages/core/src/fixtures/input.ts",
    "test/fixtures/input.ts", "packages/core/src/schema.sql", "test/data.json", "test/probe.sh",
    "packages/douyin-live/src/input.proto", "packages/web/src/App.tsx", "packages/web/src/api.ts", "../outside.ts",
  ])("forces full verification for %s regardless of hidden ancestors", path => {
    expect(planRun([{ path, status: "M" }]).mode).toBe("full");
  });

  it("keeps source and test paths on the native dependency graph", () => {
    expect(planRun([
      { path: "packages/core/src/input.ts", status: "M" },
      { path: "test/dev/input.test.ts", status: "A" },
      { path: "test/dev/input.test.ts", status: "A" },
    ])).toEqual({ mode: "related", paths: ["packages/core/src/input.ts", "test/dev/input.test.ts"] });
  });

  it("rejects empty and malformed input instead of reporting success", () => {
    expect(() => planRun([])).toThrow("No changed paths");
    expect(() => parseChanges("M\0")).toThrow("Malformed");
    expect(() => parseChanges("R100\0old.ts\0new.ts\0")).toThrow();
    expect(requiresFullSuite({ path: "test/old.test.ts", status: "D" })).toBe(true);
    expect(requiresFullSuite({ path: "packages/core/src/input.ts", status: "U" })).toBe(true);
  });

  it("includes committed, staged, unstaged, untracked and deleted paths in a hidden worktree", () => {
    const parent = mkdtempSync(join(tmpdir(), "drec-incremental-"));
    const root = join(parent, ".hidden", "worktree");
    mkdirSync(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const write = (path: string, content: string) => writeFileSync(join(root, path), content);
    try {
      git("init", "--quiet");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.invalid");
      for (const path of ["committed.ts", "staged.ts", "unstaged.ts", "old name.ts", "deleted.ts"]) write(path, "export {};\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "fixture");
      const base = git("rev-parse", "HEAD");
      write("committed.ts", "export const committed = true;\n");
      git("add", "committed.ts");
      git("commit", "--quiet", "-m", "change");
      write("staged.ts", "export const staged = true;\n");
      git("add", "staged.ts");
      write("unstaged.ts", "export const unstaged = true;\n");
      write("untracked.ts", "export {};\n");
      renameSync(join(root, "old name.ts"), join(root, "new name.ts"));
      unlinkSync(join(root, "deleted.ts"));
      const changes = readChanges(root, base);
      expect(changes.map(change => change.path).sort()).toEqual([
        "committed.ts", "deleted.ts", "new name.ts", "old name.ts", "staged.ts", "unstaged.ts", "untracked.ts",
      ]);
      expect(changes.find(change => change.path === "old name.ts")?.status).toBe("D");
      expect(planRun(changes).mode).toBe("full");
      expect(() => readChanges(root, "missing-revision")).toThrow();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
