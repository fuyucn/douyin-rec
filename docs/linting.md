# Oxlint

Oxlint is a fast, syntax-only check alongside TypeScript and the existing test
suite. It does not replace `pnpm typecheck`, package build checks, or the full
Vitest gate. Whole-program type-aware linting and Oxlint type checking are both
disabled; no additional type-service dependency is required.

## Commands

Run from the repository root after installing the pinned dependencies:

```sh
pnpm lint
pnpm exec oxlint --threads=1 --deny-warnings --format=json .
pnpm typecheck
```

The first command is the `lint` script equivalent. It passes only when every
diagnostic matches the reviewed existing-debt baseline and no baseline entry is
stale. It reports total diagnostics and tracked debt separately from new and
stale findings. Passing does not mean zero total diagnostics.

The raw JSON command bypasses baseline comparison and currently exits 1 for the
25 existing diagnostics. It reports rules, filenames and source locations for
review. The runner always passes `--deny-warnings`, so warnings cannot silently
pass. There is no public `--fix`, `--update` or baseline regeneration command.

## Rule choices

The curated configuration promotes the default correctness rules from the
TypeScript, Unicorn and Oxc plugins to errors. ESLint core rules are available
without a separate plugin entry. Two additional checks catch missing array
callback returns and comparisons of a value with itself. There is no formatter,
naming convention, import-order policy or whole-program type analysis.

React is enabled in an override for all JSX/TSX files and the JavaScript and
TypeScript files under `packages/web`. The override explicitly enables:

- `react/jsx-key`, `react/jsx-no-duplicate-props`, `react/jsx-no-undef`
- `react/no-danger-with-children`, `react/void-dom-elements-no-children`
- `react/rules-of-hooks`, `react/exhaustive-deps`

This also checks hooks in ordinary web `.ts` files. It does not mistake unrelated
backend helpers such as `useRoot` for React hooks. Enabling the entire React
correctness category at the root would also turn on React Compiler migration
checks; that is not part of this gate. Oxlint reports the two hook rules with
`react-hooks(...)` diagnostic codes even though their configuration keys start
with `react/`.

## Exclusions

Only dependency/build/coverage output and two specific upstream files are
explicitly excluded:

| Pattern or file | Reason |
| --- | --- |
| `**/node_modules/**` | Installed dependencies |
| `**/dist/**` | Generated build output, including nested package builds |
| `**/coverage/**` | Generated coverage output |
| `packages/douyin-live/src/danmaku/proto.js` | Upstream `dy.proto` generated with `pbjs --target static-module`; provenance is documented in `proto.d.ts` |
| `packages/douyin-live/src/danmaku/webmssdk.js` | Vendored browser signature SDK; the extraction header and `webmssdk.d.ts` document its provenance |

Oxlint also honors the repository's ignore files. There is no blanket application,
test, script or platform-package exclusion. The handwritten danmaku client,
declaration wrappers, stream helpers and other JavaScript files remain checked.

## Diagnostic fixtures

`test/dev/oxlint.test.ts` uses only public Vitest APIs supported by Vitest 2.
It copies the real configuration into a disposable directory and invokes the
installed Oxlint CLI through Node, not another Vitest process. Two single-threaded
Oxlint invocations check invalid inputs and their corrected counterparts.

Six deliberately invalid files under the excluded paths must remain ignored,
while neighboring application code, tests, scripts and a declaration wrapper
remain included. Exact per-file diagnostic codes, error severity, file counts
and process status are checked, so a configuration/parser failure is not accepted
as proof of a rule. The configuration path passed to the CLI is relative to its
working directory; a non-canonical absolute temporary-directory path can change
override and ignore matching on macOS.

The test-file negative fixture uses retained unsafe-optional-chaining detection,
not the disabled unused-variable rule. A bare-expression fixture fails while its
side-effect ternary counterpart passes. Application, test and script inclusion
remain independently covered.

`test/dev/lint-baseline.test.ts` imports the pure comparator without running the
CLI. It covers exact matches, replacement at unchanged total count, duplicate
increases/decreases, stale entries, malformed baselines, path normalization and
source-context changes. It never starts a nested Vitest process. Only the owner
of the shared local Vitest slot should run these tests or the full suite.

## Curated gate and tracked debt

The initial default-correctness configuration reported 628 errors. The curated
gate explicitly disables the nine rules below, removing 602 redundant-writing
or unused-code diagnostics without excluding application or test files.

| Disabled rule | Removed existing diagnostics |
| --- | ---: |
| `eslint/no-unused-vars` | 559 |
| `eslint/no-useless-escape` | 4 |
| `eslint/no-extra-boolean-cast` | 1 |
| `typescript/no-useless-empty-export` | 1 |
| `unicorn/no-useless-spread` | 18 |
| `unicorn/prefer-string-starts-ends-with` | 8 |
| `unicorn/no-useless-fallback-in-spread` | 8 |
| `unicorn/no-useless-length-check` | 2 |
| `unicorn/no-new-array` | 1 |

Of the 559 unused-code diagnostics, 432 are in the eight split
`packages/zero-upload/src/live-pump-{a1,a2,b1,b2,c1,c2,d1,d2}.test.ts` files.
Removing that noise is preferable to a mass unrelated source cleanup.

`allowTernary: true` is enabled for `eslint/no-unused-expressions`: the
conditional in `packages/orchestrator/src/transport-ssh.ts:98` calls either
`resolve` or `reject` and is not an unused computation. This removes one
more diagnostic while retaining the check for bare expressions.

With Oxlint 1.96.0 on 2026-12-03, the resulting root scan checked 896 files using
96 rules: **25 errors, 25 tracked debt, 0 new, 0 stale**, and the runner exited 0.
The baseline has 25 distinct fingerprints, each with count 1. Direct CLI fixture
probes checked 19 files: 17 expected errors in 38 ms, then zero errors after
correction in 35 ms. These are smoke measurements, not a controlled speedup
benchmark. No Vitest invocation was run by the lint worker.

### Hooks: nine findings

All paths in this table are relative to `packages/web/src/`. Review the closure
and intended effect lifetime before changing dependencies; do not bulk-append
dependency names or blanket-disable the rule.

| Location | Diagnostic |
| --- | --- |
| `pages/rooms/shared.tsx:83` | `useCallback` missing `mark` |
| `pages/RoomsPage.tsx:56` | `useMemo` missing `data` |
| `pages/StatsPage.tsx:67` | `useEffect` missing `load` |
| `pages/QueuePage.tsx:529` | `useCallback` missing `toast` |
| `pages/QueuePage.tsx:597` | `useMemo` depends on `rows`, which changes every render |
| `lib/dragReorder.ts:64` | `useMemo` missing `keyOf` |
| `components/RoomRunsPanel.tsx:191` | `useMemo` has unnecessary dependency `room.key` |
| `components/LiveUploadTimeline.tsx:16` | `useEffect` missing `newest` |
| `modals/SettingsDialog.tsx:116` | `useEffect` missing `setServerTimezone` |

### Optional chaining: six diagnostics at four locations

Keep both `eslint/no-unsafe-optional-chaining` and
`typescript/no-non-null-asserted-optional-chain`. An optional access followed by
an assertion, destructure or spread still needs a real value. In tests, prefer
an explicit assertion or guard over pretending that a non-null assertion checks
anything at runtime.

| Location | Rules |
| --- | --- |
| `packages/app/src/rolling-queue.test.ts:171` | Unsafe optional chaining |
| `packages/app/src/rolling-queue.test.ts:192` | Unsafe optional chaining |
| `test/orchestrator/finalize-format-pipeline.test.ts:158` | Unsafe optional chaining and TS non-null assertion |
| `test/orchestrator/output-format-pipeline.test.ts:192` | Unsafe optional chaining and TS non-null assertion |

### Other remaining findings: ten diagnostics

| Location | Rule and suggested triage |
| --- | --- |
| `packages/app/src/cli-task.ts:637` | `no-unused-expressions`: bare `task` expression |
| `test/app/orphan-cleanup.test.ts:214` | `no-unused-expressions`: standalone `+` before a test registration |
| `test/app/orphan-cleanup.test.ts:220` | Same leftover unary `+` pattern |
| `test/app/orphan-cleanup.test.ts:232` | Same leftover unary `+` pattern |
| `scripts/check-i18n.mjs:23` | `no-eval`: intentional extraction of a local source dictionary; review its trust boundary |
| `test/web/nav.test.ts:48` | `no-eval`: the same local dictionary extraction approach |
| `test/web/queue-chain.test.ts:30` | `no-eval`: the same local dictionary extraction approach |
| `packages/observability/src/notifier/index.ts:58` | `no-control-regex`: deliberately rejects control characters in URLs |
| `packages/core/src/title-template.ts:269` | Two `no-misleading-character-class` diagnostics for combining marks and emoji modifiers in an intentional emoji-removal regex |

The last six diagnostics need contextual review, not automatic edits to security
or filename behavior. The findings are not all proven runtime bugs.

### Exact baseline behavior

`.oxlint-baseline.json` records only the reviewed findings listed above. Each
fingerprint contains the rule, repository-relative file, severity, exact message,
source context for every diagnostic label, and occurrence count. Context includes
one line before and after each labeled line. CRLF and path separators are
normalized; absolute line numbers are not keys, so unrelated line insertions do
not invalidate unchanged findings. Nearby source edits or changed diagnostic
messages require review rather than matching a wildcard.

`scripts/lint.ts` runs the installed pinned Oxlint binary, checks its version
against the baseline, and compares diagnostic multisets. Every additional
occurrence fails, even if the total count stays unchanged because another defect
was fixed. Disappeared findings or reduced duplicate counts also fail as stale
debt. Malformed baseline/CLI JSON, unsupported severity, empty source locations,
unexpected subprocess status, stderr, signals and exit/diagnostic mismatches
fail closed. Importing the module does not invoke Oxlint.

After fixing debt, inspect the raw diagnostics and remove only the corresponding
reviewed entries or reduce their counts. A context-only change still needs the
old and new finding checked together. Do not regenerate the whole baseline or
raise counts merely to make lint pass. New diagnostics should normally be fixed;
adding accepted debt requires an explicit, separately reviewed decision. An
Oxlint version change also requires baseline review because messages may change.

