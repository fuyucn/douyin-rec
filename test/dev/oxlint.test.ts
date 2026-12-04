import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const configPath = join(repoRoot, ".oxlintrc.json");
const oxlintCli = join(repoRoot, "node_modules/oxlint/bin/oxlint");

const fixtures = [
  {
    filename: "packages/core/src/array.ts",
    rule: "eslint(array-callback-return)",
    invalid: `export const doubled = [1, 2].map(value => { if (value > 0) return value * 2; });`,
    valid: `export const doubled = [1, 2].map(value => value * 2);`,
  },
  {
    filename: "packages/core/src/promise.ts",
    rule: "eslint(no-async-promise-executor)",
    invalid: `export const job = new Promise(async resolve => { resolve(1); });`,
    valid: `export const job = new Promise(resolve => { resolve(1); });`,
  },
  {
    filename: "packages/core/src/comparison.ts",
    rule: "oxc(bad-comparison-sequence)",
    invalid: `export function within(value: number) { return 0 < value < 10; }`,
    valid: `export function within(value: number) { return 0 < value && value < 10; }`,
  },
  {
    filename: "packages/core/src/states.ts",
    rule: "typescript(no-duplicate-enum-values)",
    invalid: `export enum State { Pending = 1, Done = 1 }`,
    valid: `export enum State { Pending = 1, Done = 2 }`,
  },
  {
    filename: "packages/app/src/optional.ts",
    rule: "typescript(no-non-null-asserted-optional-chain)",
    invalid: `export function text(value?: { text: string }) { return value?.text!; }`,
    valid: `export function text(value?: { text: string }) { return value?.text ?? ""; }`,
  },
  {
    filename: "packages/web/src/row.tsx",
    rule: "react(jsx-no-duplicate-props)",
    invalid: `export const Row = () => <div title="first" title="second" />;`,
    valid: `export const Row = () => <div title="first" />;`,
  },
  {
    filename: "packages/web/src/list.tsx",
    rule: "react(jsx-key)",
    invalid: `export function List({ values }: { values: string[] }) { return <div>{values.map(value => <span>{value}</span>)}</div>; }`,
    valid: `export function List({ values }: { values: string[] }) { return <div>{values.map(value => <span key={value}>{value}</span>)}</div>; }`,
  },
  {
    filename: "packages/web/src/counter.tsx",
    rule: "react-hooks(rules-of-hooks)",
    invalid: `import { useState } from "react"; export function Counter({ ready }: { ready: boolean }) { if (ready) { const [count] = useState(0); return <p>{count}</p>; } return null; }`,
    valid: `import { useState } from "react"; export function Counter({ ready }: { ready: boolean }) { const [count] = useState(0); return ready ? <p>{count}</p> : null; }`,
  },
  {
    filename: "packages/web/src/hooks.ts",
    rule: "react-hooks(exhaustive-deps)",
    invalid: `import { useEffect } from "react"; export function useReport(value: string) { useEffect(() => { console.log(value); }, []); }`,
    valid: `import { useEffect } from "react"; export function useReport(value: string) { useEffect(() => { console.log(value); }, [value]); }`,
  },
  {
    filename: "packages/web/src/widget.tsx",
    rule: "react(jsx-no-undef)",
    invalid: `export const Widget = () => <Missing />;`,
    valid: `function Missing() { return null; } export const Widget = () => <Missing />;`,
  },
  {
    filename: "packages/web/src/void.jsx",
    rule: "react(void-dom-elements-no-children)",
    invalid: `export const Spacer = () => <br>text</br>;`,
    valid: `export const Spacer = () => <br />;`,
  },
  {
    filename: "packages/web/src/content.tsx",
    rule: "react(no-danger-with-children)",
    invalid: `export const Content = () => <div dangerouslySetInnerHTML={{ __html: "safe" }}>text</div>;`,
    valid: `export const Content = () => <div dangerouslySetInnerHTML={{ __html: "safe" }} />;`,
  },
  {
    filename: "packages/zero-upload/src/safety.test.ts",
    rule: "eslint(no-unsafe-optional-chaining)",
    invalid: `export function size(input?: { values: number[] }) { return (input?.values).length; }`,
    valid: `export function size(input?: { values: number[] }) { return input?.values.length ?? 0; }`,
  },
  {
    filename: "packages/app/src/expression.ts",
    rule: "eslint(no-unused-expressions)",
    invalid: `export function report(value: boolean) { value; }`,
    valid: `export function report(value: boolean) { value ? console.log("yes") : console.log("no"); }`,
  },
  {
    filename: "packages/douyin-live/src/danmaku/client.ts",
    rule: "eslint(no-dupe-keys)",
    invalid: `export const transport = { state: "pending", state: "done" };`,
    valid: `export const transport = { state: "pending" };`,
  },
  {
    filename: "scripts/lint-fixture.mjs",
    rule: "eslint(no-self-compare)",
    invalid: `export function equal(value) { return value === value; }`,
    valid: `export function equal(value, other) { return value === other; }`,
  },
  {
    filename: "test/diagnostic.test.ts",
    rule: "eslint(no-self-compare)",
    invalid: `export function equal(value: number) { return value === value; }`,
    valid: `export function equal(value: number, other: number) { return value === other; }`,
  },
];

const ignoredFiles = [
  "node_modules/dependency/index.js",
  "dist/entry.js",
  "packages/web/dist/entry.js",
  "coverage/report.js",
  "packages/douyin-live/src/danmaku/proto.js",
  "packages/douyin-live/src/danmaku/webmssdk.js",
];

interface LintOutput {
  diagnostics: { filename: string; code: string; severity: string }[];
  number_of_files: number;
}

let fixtureRoot: string;
let invalidResult: ReturnType<typeof runOxlint>;
let validResult: ReturnType<typeof runOxlint>;

function writeFixture(filename: string, source: string) {
  const target = join(fixtureRoot, filename);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source);
}

function runOxlint() {
  const result = spawnSync(process.execPath, [
    oxlintCli, "--config", ".oxlintrc.json",
    "--threads=1", "--deny-warnings", "--format=json", ".",
  ], { cwd: fixtureRoot, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr).toBe("");
  return { status: result.status, output: JSON.parse(result.stdout) as LintOutput };
}

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "drec-oxlint-"));
  copyFileSync(configPath, join(fixtureRoot, ".oxlintrc.json"));
  for (const fixture of fixtures) writeFixture(fixture.filename, fixture.invalid);
  for (const filename of ignoredFiles) {
    writeFixture(filename, `export const duplicate = { value: 1, value: 2 };`);
  }
  writeFixture("packages/app/src/helpers.ts", `declare function useRoot(): string; export function masterRule() { return useRoot(); }`);
  writeFixture("packages/douyin-live/src/danmaku/proto.d.ts", `export interface ProtoCodec { decode(data: Uint8Array): unknown; }`);
  invalidResult = runOxlint();
  for (const fixture of fixtures) writeFixture(fixture.filename, fixture.valid);
  validResult = runOxlint();
});

afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("Oxlint diagnostics from the installed CLI", () => {
  it.each(fixtures)("reports $rule in $filename", ({ filename, rule }) => {
    expect(invalidResult.output.diagnostics.filter(diagnostic => diagnostic.filename.replaceAll("\\", "/") === filename)).toEqual([
      expect.objectContaining({ code: rule, severity: "error" }),
    ]);
  });

  it("fails for the selected defects without linting generated or third-party files", () => {
    expect(invalidResult.status).toBe(1);
    expect(invalidResult.output.diagnostics).toHaveLength(fixtures.length);
    expect(invalidResult.output.number_of_files).toBe(fixtures.length + 2);
  });

  it("accepts valid TS, JSX, hook dependencies and non-React use-prefixed helpers", () => {
    expect(validResult.status).toBe(0);
    expect(validResult.output.diagnostics).toEqual([]);
    expect(validResult.output.number_of_files).toBe(fixtures.length + 2);
  });

  it("keeps lint syntax-only so tsc remains a separate gate", () => {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    expect(config.options).toEqual({ typeAware: false, typeCheck: false });
  });
});
