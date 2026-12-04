import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export interface BaselineEntry {
  rule: string;
  file: string;
  severity: "error" | "warning";
  message: string;
  context: string[];
  count: number;
}

export interface Baseline {
  version: 1;
  oxlintVersion: string;
  entries: BaselineEntry[];
}

export interface OxlintDiagnostic {
  code: string;
  filename: string;
  severity: "error" | "warning";
  message: string;
  labels: { span: { line: number } }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeFile(file: string): string {
  const normalized = posix.normalize(file.replaceAll("\\", "/"));
  if (normalized === "." || normalized.startsWith("/") || normalized.startsWith("../") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Expected a repository-relative diagnostic path: " + file);
  }
  return normalized;
}

function validateEntry(value: unknown): BaselineEntry {
  if (!isRecord(value)
    || typeof value.rule !== "string" || !value.rule
    || typeof value.file !== "string" || !value.file
    || typeof value.message !== "string" || !value.message
    || (value.severity !== "error" && value.severity !== "warning")
    || !Array.isArray(value.context) || value.context.length === 0
    || !value.context.every((part): part is string => typeof part === "string" && part.length > 0)
    || typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 1) {
    throw new Error("Invalid lint baseline entry");
  }
  return {
    rule: value.rule, file: normalizeFile(value.file), severity: value.severity,
    message: value.message, context: [...value.context], count: value.count,
  };
}

function fingerprintKey(entry: BaselineEntry): string {
  return JSON.stringify([entry.rule, entry.file, entry.severity, entry.message, entry.context]);
}

export function parseBaseline(value: unknown): Baseline {
  if (!isRecord(value) || value.version !== 1 || typeof value.oxlintVersion !== "string"
    || !value.oxlintVersion || !Array.isArray(value.entries)) {
    throw new Error("Unsupported or invalid lint baseline");
  }
  const entries = value.entries.map(validateEntry);
  if (new Set(entries.map(fingerprintKey)).size !== entries.length) {
    throw new Error("Duplicate lint baseline fingerprint; use its count instead");
  }
  return { version: 1, oxlintVersion: value.oxlintVersion, entries };
}

export function fingerprintDiagnostic(diagnostic: OxlintDiagnostic, source: string): BaselineEntry {
  if (!Array.isArray(diagnostic.labels) || diagnostic.labels.length === 0) {
    throw new Error("Oxlint diagnostic has no source location");
  }
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const context = diagnostic.labels.map(({ span }) => {
    if (!Number.isSafeInteger(span.line) || span.line < 1 || span.line > lines.length) {
      throw new Error("Oxlint diagnostic has an invalid source location");
    }
    return lines.slice(Math.max(0, span.line - 2), span.line + 1).join("\n");
  });
  return validateEntry({
    rule: diagnostic.code, file: diagnostic.filename, severity: diagnostic.severity,
    message: diagnostic.message, context, count: 1,
  });
}

function countEntries(entries: readonly BaselineEntry[]): Map<string, BaselineEntry> {
  const counts = new Map<string, BaselineEntry>();
  for (const value of entries) {
    const entry = validateEntry(value);
    const key = fingerprintKey(entry);
    const count = (counts.get(key)?.count ?? 0) + entry.count;
    if (!Number.isSafeInteger(count)) throw new Error("Lint diagnostic count overflow");
    counts.set(key, { ...entry, count });
  }
  return counts;
}

export function compareBaseline(actual: readonly BaselineEntry[], expected: readonly BaselineEntry[]) {
  const current = countEntries(actual);
  const baseline = countEntries(expected);
  const added: BaselineEntry[] = [];
  const stale: BaselineEntry[] = [];
  for (const key of [...new Set([...current.keys(), ...baseline.keys()])].sort()) {
    const observed = current.get(key);
    const accepted = baseline.get(key);
    const delta = (observed?.count ?? 0) - (accepted?.count ?? 0);
    if (delta > 0 && observed) added.push({ ...observed, count: delta });
    if (delta < 0 && accepted) stale.push({ ...accepted, count: -delta });
  }
  return { added, stale };
}

function total(entries: readonly BaselineEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.count, 0);
}

function runLint(): number {
  if (process.argv.length > 2) throw new Error("Usage: pnpm exec tsx scripts/lint.ts (no update or fix flags)");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const baseline = parseBaseline(JSON.parse(readFileSync(join(root, ".oxlint-baseline.json"), "utf8")));
  const installed: unknown = JSON.parse(readFileSync(join(root, "node_modules/oxlint/package.json"), "utf8"));
  if (!isRecord(installed) || installed.version !== baseline.oxlintVersion) {
    throw new Error("Oxlint version differs from reviewed baseline " + baseline.oxlintVersion);
  }
  const result = spawnSync(process.execPath, [
    join(root, "node_modules/oxlint/bin/oxlint"), "--config", ".oxlintrc.json",
    "--threads=1", "--deny-warnings", "--format=json", ".",
  ], { cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.signal || result.stderr || (result.status !== 0 && result.status !== 1)) {
    throw new Error("Oxlint failed: " + (result.signal ?? result.status) + "; " + result.stderr);
  }
  const output: unknown = JSON.parse(result.stdout);
  if (!isRecord(output) || !Array.isArray(output.diagnostics)
    || !Number.isSafeInteger(output.number_of_files) || Number(output.number_of_files) < 1) {
    throw new Error("Invalid Oxlint JSON output");
  }
  if (result.status !== (output.diagnostics.length > 0 ? 1 : 0)) {
    throw new Error("Oxlint exit status disagrees with its diagnostics");
  }
  const actual = output.diagnostics.map((diagnostic: OxlintDiagnostic) => fingerprintDiagnostic(
    diagnostic, readFileSync(join(root, normalizeFile(diagnostic.filename)), "utf8"),
  ));
  const comparison = compareBaseline(actual, baseline.entries);
  console.log("Oxlint " + baseline.oxlintVersion + ": " + output.number_of_files + " files, " + actual.length + " diagnostics, "
    + (actual.length - total(comparison.added)) + " tracked debt, " + total(comparison.added) + " new, " + total(comparison.stale) + " stale.");
  for (const [label, entries] of [["NEW", comparison.added], ["STALE", comparison.stale]] as const) {
    for (const entry of entries) {
      console.error(label + " " + entry.file + " " + entry.rule + " x" + entry.count + ": " + entry.message + "\n" + entry.context.join("\n...\n"));
    }
  }
  return comparison.added.length || comparison.stale.length ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = runLint();
  } catch (error) {
    console.error("Lint failed: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
