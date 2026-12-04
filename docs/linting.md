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

The first command is the `lint` script equivalent. It passes only when the
repository is clean: the reviewed baseline is empty, so **any** diagnostic fails,
and a stale entry still fails too. It reports total diagnostics together with new
and stale findings. Passing now means zero diagnostics — not "no new ones".

The raw JSON command bypasses baseline comparison and exits 0 only when the
repository is clean. It reports rules, filenames and source locations for review.
The runner always passes `--deny-warnings`, so warnings cannot silently pass.
There is no public `--fix`, `--update` or baseline regeneration command.

CI runs `pnpm lint` in the `check` job right after `pnpm install`, so the empty
baseline is enforced on every pull request and branch push. A new diagnostic
turns the check red there, not only on a developer's machine.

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

## Curated gate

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
live-pump split-test files in the zero-upload package.
Removing that noise is preferable to a mass unrelated source cleanup.

`allowTernary: true` is enabled for `eslint/no-unused-expressions`: the
conditional in `packages/orchestrator/src/transport-ssh.ts:98` calls either
`resolve` or `reject` and is not an unused computation. This removes one
more diagnostic while retaining the check for bare expressions.

With Oxlint 1.96.0 on 2026-12-03 the first root scan reported 25 errors against
an empty baseline. Synchronizing main's queue changes later removed two test
expressions, leaving 23 distinct fingerprints (each count 1). Those 23 were burned
down on 2026-12-04 and the baseline is now empty, so the gate fails on any
diagnostic.

The current scan checks 901 files with 96 rules and reports **0 diagnostics**. A
raw CLI fixture probe still covers 19 files with 17 expected errors in ~38 ms and
zero errors after correction. These are smoke measurements, not a controlled
speedup benchmark.

### Debt burn-down (2026-12-04)

The 23 reviewed findings were fixed rather than suppressed. Nothing was added to
`ignorePatterns` and no rule was disabled to make lint pass.

| Location | Finding | Resolution |
| --- | --- | --- |
| `packages/web/src/pages/rooms/shared.tsx` | `useCallback` missing `mark` | `mark` is a `useCallback(…, [])`; added to deps (no runtime change) |
| `packages/web/src/pages/RoomsPage.tsx` | `useMemo` missing `data` | destructured `const taskOf = data.taskOf` and depend on it, so the memo still memoizes |
| `packages/web/src/pages/StatsPage.tsx` | `useEffect` missing `load` | `load` wrapped in `useCallback([days])`; the effect depends on it, so it re-runs on exactly the same trigger as before |
| `packages/web/src/pages/QueuePage.tsx` | `useCallback` missing `toast` | `toast` is stable (`useCallback(…, [])`); added to deps |
| `packages/web/src/pages/QueuePage.tsx` | `useMemo` depends on `rows`, which changes every render | `rows` is now `useMemo(() => data?.rows ?? [], [data])`; downstream still recomputes every second through `now` |
| `packages/web/src/lib/dragReorder.ts` | `useMemo` missing `keyOf` | the reorder became a pure module-level function driven by precomputed keys; `keyOf` no longer appears in a memo body, and no ref was introduced |
| `packages/web/src/components/RoomRunsPanel.tsx` | unnecessary dependency `room.key` | removed; `room.processing` already changes with the room |
| `packages/web/src/components/LiveUploadTimeline.tsx` | `useEffect` missing `newest` | the effect now depends on primitive fields (`newestState`, `newestUpdatedAt`, `newestActive`); adding the per-render `newest` object would have rebuilt the 10 s poll on every render |
| `packages/web/src/modals/SettingsDialog.tsx` | `useEffect` missing `setServerTimezone` | jotai `useSetAtom` is stable; added to deps |
| `test/orchestrator/finalize-format-pipeline.test.ts` | optional chain + non-null assertion | asserted with `expect(value).toMatch(/\.mp4$/)`, so a missing path fails instead of asserting on `undefined` |
| `test/orchestrator/output-format-pipeline.test.ts` | same | same |
| `packages/app/src/cli-task.ts` | bare `task` expression | removed; the following `return task` is the real use |
| `test/app/orphan-cleanup.test.ts` (three sites) | leftover standalone `+` | removed; these were patch leftovers, not syntax |
| `scripts/check-i18n.ts`, `test/web/nav.test.ts`, `test/web/queue-chain.test.ts` | `no-eval` | the dictionary moved out of the React module into `packages/web/src/lib/i18n-dict.ts` (pure data, `export const DICT`). The check script and both tests now `import` that constant instead of evaluating source text, so no `eval` or `Function` remains. Parsed key counts were verified unchanged (zh 1226 / en 1228) |
| `packages/observability/src/notifier/index.ts` | `no-control-regex` | replaced with a code-point scan that rejects exactly C0, DEL and angle brackets; C1 (`U+0080–U+009F`) still passes, pinned by a new test |
| `packages/core/src/title-template.ts` | two `no-misleading-character-class` | the character class became an alternation; a full-code-point sweep showed zero difference from the old class, and new skin-tone/keycap tests cover the two flagged branches |

Verify the emoji regex only by equivalence: an alternation of single code points
matches exactly the same set as the character class it replaced.

### Exact baseline behavior

The root lint baseline is now empty. Each fingerprint would still contain the
rule, repository-relative file, severity, exact message, source context for every
diagnostic label, and occurrence count, so the mechanism is intact if a future
accepted-debt decision ever needs it. Context includes one line before and after
each labeled line. CRLF and path separators are normalized; absolute line numbers
are not keys, so unrelated line insertions do not invalidate unchanged findings.
Nearby source edits or changed diagnostic messages require review rather than
matching a wildcard.

`scripts/lint.ts` runs the installed pinned Oxlint binary, checks its version
against the baseline, and compares diagnostic multisets. Every additional
occurrence fails, even if the total count stays unchanged because another defect
was fixed. Disappeared findings or reduced duplicate counts also fail as stale
debt. Malformed baseline/CLI JSON, unsupported severity, empty source locations,
unexpected subprocess status, stderr, signals and exit/diagnostic mismatches
fail closed. Importing the module does not invoke Oxlint.

When a finding appears, fix it or post a reviewed justification. If an entry is
ever added, inspect the raw diagnostics and add only the corresponding reviewed
entry or its exact count. A context-only change still needs the old and new
finding checked together. Do not regenerate the whole baseline or raise counts
merely to make lint pass, and never disable a rule or add an ignore pattern to
make a finding disappear. An Oxlint version change also requires baseline review
because messages may change.

