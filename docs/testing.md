# Bounded test execution

Run the complete suite with `pnpm test`. Both this command and `pnpm test:e2e`
use the root Vitest configuration; the full suite already includes the e2e tests.
Do not run both commands just to validate the same change.

## Resource defaults

- Use one fork worker on hosts with one or two available CPUs and two fork
  workers on larger hosts. The default never exceeds two or increases Vitest's
  previous run-mode CPU-derived parallelism. CLI worker overrides remain available.
- Keep file isolation enabled. A fresh worker prevents platform registries, mocks,
  timers and SQLite connections from leaking between files. Do not enable
  `singleFork` or disable isolation to save startup time.
- Give each fork a 512 MiB V8 old-space limit and a 16 MiB semi-space limit
  (V8 young generation uses up to three semi-spaces). This is not an RSS limit:
  Buffers, native libraries and child processes consume additional memory.
  These flags apply to fork workers, not the coordinator or fixture children.
  An out-of-memory exit is a failed run, not a skipped test.
- Keep the setup file's (`test/setup.ts`) initialization order unchanged. Narrower imports can
  change when module mocks take effect, even when they expose the same registry.

This project has one reserved local test slot: one Vitest invocation with one
worker across all worktrees. Use the environment-pinned command below for
local full verification. Check existing processes before starting; do not wait
for another project's test permission or stop another project's processes.
Worker limits within an invocation do not enforce this cross-worktree slot.

In Vitest 2, inherited `VITEST_MAX_FORKS` and `VITEST_MIN_FORKS` populate pool
options, which take precedence over command-line `maxWorkers` and `minWorkers`.
For a reproducible single-worker full run, pin the pool environment for that
command only:

    VITEST_MAX_FORKS=1 VITEST_MIN_FORKS=1 VITEST_MAX_THREADS=1 VITEST_MIN_THREADS=1 pnpm test --maxWorkers=1 --minWorkers=1

Verify the actual coordinator/worker process tree as well as the final summary
and exit status. Command-line limits alone do not prove a one-worker run.
Do not compare a run with inherited pool overrides against one without them
as a same-budget speed measurement. These overrides do not change the default
or historical fast-entry worker policies.

## Historical CPU-budget full run

`pnpm test` keeps the 1–2 worker resource bound from #756. On a many-core
development host, the historical CPU-budget entry is:

    pnpm test:fast

It uses at most 75% of available CPUs (minimum 1 worker) and keeps file
isolation. On an 11-core host under the same load and checkout, the full suite
measured 141.58s with the default two workers and 51.54s with `test:fast`
(5,179 passed / 42 skipped); an earlier run measured 158.85s / 66.61s, and
10 workers measured 67.59s, so more is not better.
Host load changes wall time, so treat these as a local comparison, not a promise.
Do not use `test:fast` in the reserved one-worker local slot or as the CI command.
The historical CPU-budget result is not a same-budget speedup.

## Incremental feedback

    pnpm test:changed
    pnpm test:changed --base=origin/main
    pnpm test:related test/dev/oxlint.test.ts

These opt-in commands keep one isolated fork worker. `test:changed` includes
staged, unstaged and untracked files relative to HEAD; override the base to
compare the working tree against another revision, including committed changes.
`test:related` accepts explicit source or test paths and follows Vitest's
import graph, including dynamic imports with literal paths.
It does not include other working-tree changes automatically.
Both incremental commands pin the child fork and thread pool maximum/minimum
limits to one, overriding inherited `VITEST_*` pool limits without mutating the
parent environment. They retain the existing coordinator and fork heap budgets.

The wrapper classifies Git-relative paths, so hidden worktree ancestors do not
break glob matching. Deleted/renamed files, shared package/lock files,
configuration, setup, scripts and non-module inputs force the complete suite.
Only existing JS/TS paths under root tests or non-web package source directories
use Vitest's dependency graph. Invalid bases and empty change sets fail rather
than report a successful empty run. Runtime-computed imports, subprocess inputs and files read via
the filesystem are not reliably represented by the import graph. Use the full
suite whenever those may have changed. A selection with no tests exits nonzero;
neither command treats missing coverage as a passing full run.

Incremental feedback does not replace `pnpm test`, typechecking, architecture
checks or lint before a PR. A faster selection is reduced work, not evidence
that the complete suite became 10 times faster.

The historical #785 baseline on Node 24.15.0, pnpm 10.33.2 and Vitest 2.1.9
was initially 69.23s wall time (4,925 passed / 45 skipped), before creating the
CLI bundle. On base 447910ae, a matched baseline with the bundle present took 63.40s (4,928 passed /
42 skipped); the candidate took 62.24s (5,010 passed / 42 skipped). This single
pair is about 1.02x and does not establish a full-suite speedup. Later main changes
altered the suite; these historical numbers are not a benchmark of that new head.
A native related run for one
new lint test file took 13.64s: it still traverses the import graph. This is a
reduced-scope feedback measurement, not a same-suite speedup. A Vitest 5 upgrade
stalled in the SQLite pipeline suite and was reverted; fork isolation, the
existing setup imports and runtime dependency versions stay unchanged.

## Focused and diagnostic runs

    pnpm test test/dev/vitest-resources.test.ts
    pnpm test --maxWorkers=1 --minWorkers=1
    pnpm test --logHeapUsage
    pnpm typecheck
    pnpm exec tsc --noEmit -p tsconfig.vitest.json

The root typecheck covers package sources, not the root Vitest configuration or
developer-tool tests. The dedicated `tsconfig.vitest.json` check covers the
configuration, all root developer-tool tests and their imported tooling, and runs
in CI. It does not typecheck every test in the repository.

The resource guards check configuration, CPU-budget boundaries and setup/module
identity. One guard also checks the real fork's argv and V8 heap ceiling. They
do not measure runtime worker counts or peak RSS; those need process sampling.

A focused run helps iteration but does not replace the full-suite gate. The
single-worker command reduces concurrent test work while preserving isolation.
Do not run a full suite in parallel with its focused reruns. Use run mode, not a
background watch session, for one-off verification.

`--logHeapUsage` reports the JavaScript heap at file completion, not peak RSS.
For a useful memory comparison, record the same file selection, test counts,
exit status, elapsed time, sampled peak RSS for the coordinator and workers, and
the simultaneous process-tree RSS including fixture children. Sampling adds
overhead, can miss short peaks and excludes swapped or compressed pages. macOS
Activity Monitor's memory footprint and virtual address size are different measurements;
do not compare them directly with RSS or the configured heap ceiling.

After a run, require its final summary and exit status, then check for surviving
project-owned children. Stop only positively identified unnecessary test work;
do not delete regression tests, recordings, historical tasks or another
project's processes. Keep failure output and fix teardown leaks at their owner.
