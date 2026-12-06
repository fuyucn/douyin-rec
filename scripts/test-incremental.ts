import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ChangedFile {
  path: string;
  status: string;
}

export function parseChanges(output: string): ChangedFile[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0) throw new Error("Malformed git diff output");
  const changes: ChangedFile[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    if (!/^[ACDMTUXB]$/.test(fields[index])) throw new Error("Unexpected git diff status");
    changes.push({ status: fields[index], path: fields[index + 1] });
  }
  return changes;
}

export function readChanges(root: string, base: string): ChangedFile[] {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const changes = parseChanges(git(["diff", "--name-status", "--no-renames", "-z", base, "--"]));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const path of untracked.split("\0").filter(Boolean)) changes.push({ path, status: "A" });
  return changes;
}

export function requiresFullSuite(change: ChangedFile): boolean {
  if (change.status !== "A" && change.status !== "M") return true;
  const path = change.path;
  if (path === "test/setup.ts" || path.startsWith("test/fixtures/")) return true;
  if (/(^|\/)(fixtures|__fixtures__|assets|templates|configs|scripts)\//.test(path)) return true;
  if (/(^|\/)(?:vitest|vite|esbuild)\.config\./.test(path)) return true;
  if (/(^|\/)tsconfig[^/]*\.json$/.test(path)) return true;
  if (!/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(path)) return true;
  if (path.startsWith("test/")) return false;
  return !/^packages\/(?!web\/)[^/]+\/src\//.test(path);
}

export function planRun(changes: ChangedFile[]): { mode: "full" | "related"; paths: string[] } {
  if (changes.length === 0) throw new Error("No changed paths; run pnpm test for full verification");
  const paths = [...new Set(changes.map(change => change.path))];
  return { mode: changes.some(requiresFullSuite) ? "full" : "related", paths };
}

export function vitestArguments(plan: ReturnType<typeof planRun>): string[] {
  const selection = plan.mode === "full" ? ["run"] : ["related", "--run", "--no-passWithNoTests", ...plan.paths];
  return [...selection, "--maxWorkers=1", "--minWorkers=1"];
}

export function runIncremental(args: string[]): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let changes: ChangedFile[];
  if (args[0] === "changed") {
    if (args.length > 2 || (args[1] && !args[1].startsWith("--base="))) {
      throw new Error("Usage: test:changed [--base=origin/main]");
    }
    const base = args[1]?.slice("--base=".length) ?? "HEAD";
    if (!base || base.startsWith("-")) throw new Error("Invalid comparison base");
    changes = readChanges(root, base);
  } else if (args[0] === "related") {
    if (args.length < 2 || args.slice(1).some(path => path.startsWith("-"))) {
      throw new Error("Usage: test:related <source-or-test-path> [...paths]");
    }
    changes = args.slice(1).map(path => {
      const absolute = resolve(process.cwd(), path);
      return { path: relative(root, absolute).split("\\").join("/"), status: existsSync(absolute) ? "M" : "D" };
    });
  } else {
    throw new Error("Expected changed or related mode");
  }
  const plan = planRun(changes);
  console.log("Incremental selection: " + plan.mode + " (" + plan.paths.length + " input paths)");
  const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
  const result = spawnSync(process.execPath, [vitest, ...vitestArguments(plan)], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      VITEST_MAX_FORKS: "1",
      VITEST_MIN_FORKS: "1",
      VITEST_MAX_THREADS: "1",
      VITEST_MIN_THREADS: "1",
      NODE_OPTIONS: (process.env.NODE_OPTIONS ?? "") + " --max-old-space-size=1024",
    },
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = runIncremental(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
