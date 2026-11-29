# T-254: Evidence-based test cleanup

Issue: [#758](https://github.com/fuyucn/douyin-rec/issues/758). Local index: [TODO](../TODO.md).

## Goal

Remove redundant or non-behavioral tests without reducing the checks that protect system stability. Test count is not a quality target. A slow or failing test is not, by itself, a deletion candidate.

## Architecture

This is a test-only change based on `d7d4820b9cbe81a466d9273004c5218167cb7426`. The unfinished T-251 finalization changes remain in their original worktree, including their index and failing regressions. No production module, dependency, test configuration, timeout, skip or discovery rule changes.

## Global Constraints

- Retain recovery/restart, concurrency/fencing, durable evidence, duplicate-submission prevention, source retention, compatibility and safe-retry checks.
- Require an explicit retained-coverage mapping or a non-contract rationale for each deletion.
- Keep every surviving test body and assertion unchanged.
- Compare a complete clean baseline with the complete cleaned suite using the same command and one worker.
- Do not use this cleanup to hide the separate unfinished feature's failures.
- Do not claim deployment readiness or statistically established performance gains from these runs.
- This maintenance does not replace the resource-default work in #756.

## Removal Map

| Removed coverage | Count | Reason and retained authority |
| --- | ---: | --- |
| `packages/app/src/rolling-upload.test.ts`: pure `rollingUploadSingleNode` group | 4 | Direct calls to the core function, not the app integration. `packages/core/src/rolling.test.ts` retains all the same inputs and an additional no-rule/workers boundary. All app uploader integration cases remain. |
| `packages/zero-upload/src/live-pump.test.ts`: `typeof vi.fn` assertion | 1 | Only checks the test framework, not product behavior. The adjacent real EOF/tail-piece regression and all other live-pump cases remain. |
| `test/arch/architecture-docs.test.ts`: generator smoke | 1 | `test/arch/architecture-docs-check.test.ts` copies the actual structure inputs and runs the same checker. All six baseline/heat/timestamp/dependency/rank/missing-marker cases, including restore-green assertions, remain unchanged. |
| `test/cli/record-upload-flag-baseline.test.ts`: literal `1` parser sanity | 1 | The same file's on-value matrix retains both parsers with `1`; the actual CLI mutual-exclusion case also retains both exact parser assertions and exit/error checks. |

Total: seven test cases, including one redundant test file. No failed test is selected for removal.

## Acceptance

- [x] Inventory exact duplicate callbacks and manually verify the removal map with independent review.
- [x] Establish a complete clean baseline before edits and verify its frozen inputs.
- [x] Remove only the seven mapped cases and the unused import.
- [x] Verify surviving test calls are unchanged and no test call was added or modified.
- [x] Complete final full-suite, types, architecture, frozen-input and diff checks.
- [x] Complete independent final review and record the measured comparison.
- [x] Commit the test-only increment separately from this plan/index and verify its pushed SHA exactly.

## Evidence

The clean baseline passes: 6,060 tests passed, 42 existing skips, 394 collected files (393 passed, one skipped). Vitest duration: 362.84 seconds; bounded runner duration: 363.931 seconds. Natural exit 0, no timeout, no owned processes remaining. All 1,076 frozen inputs, including the unchanged `0.0.439-cb7426` bundle, verified after the run.

- Baseline: `/tmp/t254-test-cleanup-baseline.log` and `-receipt.json`.
- Input verification: `/tmp/t254-test-cleanup-baseline-input-verification.log`.
- Structural comparison: `/tmp/t254-test-cleanup-retained-test-audit.json` reports seven removed test calls and zero added or modified test calls in the changed files.
- Final run: `/tmp/t254-test-cleanup-final.log` and `-receipt.json`.
- Final input verification: `/tmp/t254-test-cleanup-final-input-verification.log`, all 1,075 frozen tracked inputs and the bundle unchanged during the gate.
- Change boundary: `/tmp/t254-test-cleanup-change-boundary.json`; the only baseline changes are the three mapped edited test files and the removed smoke file. Production inputs and the bundle are identical.
- Comparison: `/tmp/t254-test-cleanup-comparison.json`.
- Final types and architecture: `/tmp/t254-test-cleanup-final-types.log` and `/tmp/t254-test-cleanup-final-arch.log`, both pass. Whitespace check passes.

| Complete gate | Passed | Failed | Existing skips | Collected files | Vitest duration | Runner duration |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Clean baseline | 6,060 | 0 | 42 | 394 | 362.84 s | 363.931 s |
| Cleaned suite | 6,053 | 0 | 42 | 393 | 434.82 s | 435.668 s |

Both runs use `pnpm test --maxWorkers=1 --minWorkers=1 --no-file-parallelism`, exit naturally with code 0, do not time out and have empty owned-process cleanup receipts. The reduction is exactly seven passing cases and one test file, not newly skipped or undiscovered tests.

The cleaned run is **71.98 seconds slower** in this single comparison. No speedup is established and the cause of the timing difference has not been measured. The baseline's largest file is live-pump at 95.871 seconds; removing its one framework assertion does not remove its behavioral test cost. The deleted architecture smoke took 1.359 seconds in the baseline, which is not a guaranteed net saving.

Independent final Standards/Spec review found no actionable P1/P2 issue, changed surviving assertion, changed hook, or lost distinct behavior in this bounded patch. Main self-review confirms the deletion map and the unused-import cleanup; no additional issue was found.

Test-only commit `444ee49ff4add1c5affa9f73c011c5972072b99b` is pushed on `codex/issue-758-test-cleanup` and its exact remote SHA is verified. Both the unfinished feature's full binary diff and staged diff remain byte-identical to their preservation snapshots. No merge or deployment has occurred; integration into the feature candidate remains separate work.

## Limits

The audit establishes these seven removals, not semantic non-redundancy of every remaining test. The static callback comparison is not instrumented code coverage. Runtime includes fixture, process-startup, collection and machine-load costs; one before/after pair cannot establish a durable speedup or quantify flakiness.

The separate unfinished feature's previous 100 failures remain preserved and are not represented by this clean baseline. This cleanup neither repairs those failures nor makes T-251 deployable. Deployment, real uploads and activation remain outside scope.
