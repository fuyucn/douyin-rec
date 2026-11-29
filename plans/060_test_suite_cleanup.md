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
| `test/cli/cli-flags.test.ts`: repeated `none` upload/spool checks | 1 | Both strict parsers retain the exact `none` input and false result in `OFF_WORDS`; the spool rejection matrix retains `none` with the same true result. |
| `test/cli/cli-flags.test.ts`: repeated lenient danmu checks | 1 | The provider-name matrix retains `flv` and `auto` with true results; the default-value case retains `undefined` with the same true result. These stateless calls have no differing hooks or fixtures. |
| `test/app/node-remux.test.ts`: repeated initial `mkv` result | 1 | The dynamic rule-binding case in the same describe block uses the same task factory and hooks, first asserts the identical `mkv` result before creating a rule, then checks the transition to `original`. Its initial assertion and transition remain unchanged. |

Total: ten passing test cases across three bounded cleanups, including one redundant test file. The first cleanup removed seven cases, the second removed two, and the third removed one. These are not ten distinct behaviors. No failed test is selected for removal.

## Acceptance

- [x] Inventory exact duplicate callbacks and manually verify the removal map with independent review.
- [x] Establish a complete clean baseline before edits and verify its frozen inputs.
- [x] Remove only the seven mapped cases and the unused import.
- [x] Verify surviving test calls are unchanged and no test call was added or modified.
- [x] Complete final full-suite, types, architecture, frozen-input and diff checks.
- [x] Complete independent final review and record the measured comparison.
- [x] Commit the test-only increment separately from this plan/index and verify its pushed SHA exactly.
- [x] Independently review the two additional same-file CLI duplicates, retain their exact matrix coverage, and complete the second cleanup's full gate and exact remote-SHA verification.
- [x] Independently review the same-describe initial remux duplicate, retain its full state-transition coverage, and complete the third cleanup's full gate and exact remote-SHA verification.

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
| Second cleaned suite | 6,051 | 0 | 42 | 393 | 316.27 s | 316.873 s |
| Third cleaned suite | 6,050 | 0 | 42 | 393 | 326.46 s | 327.115 s |

All four runs use `pnpm test --maxWorkers=1 --minWorkers=1 --no-file-parallelism`, exit naturally with code 0, do not time out and have empty owned-process cleanup receipts. The cumulative reduction is ten passing cases and one redundant test file, not newly skipped or undiscovered tests.

The first cleaned run is **71.98 seconds slower** in its single comparison with the baseline. No speedup is established and the cause of the timing difference has not been measured. The baseline's largest file is live-pump at 95.871 seconds; removing its one framework assertion does not remove its behavioral test cost. The deleted architecture smoke took 1.359 seconds in the baseline, which is not a guaranteed net saving.

Independent final Standards/Spec review found no actionable P1/P2 issue, changed surviving assertion, changed hook, or lost distinct behavior in this bounded patch. Main self-review confirms the deletion map and the unused-import cleanup; no additional issue was found.

Test-only commit `444ee49ff4add1c5affa9f73c011c5972072b99b` is pushed on `codex/issue-758-test-cleanup` and its exact remote SHA is verified. Both the unfinished feature's full binary diff and staged diff remain byte-identical to their preservation snapshots. No merge or deployment has occurred; integration into the feature candidate remains separate work.

## Second Cleanup Evidence

The second cleanup changes only `test/cli/cli-flags.test.ts`: twelve lines comprising the two mapped duplicate cases are removed. Every retained test call, assertion, hook and other text is byte-identical. The previous complete passing gate is reused as the starting baseline after verifying that only the separate plan/index changed afterward; it is not rerun merely for bookkeeping.

- Starting boundary and frozen inputs: `/tmp/t254-second-start-boundary.json` and `/tmp/t254-second-before-inputs.sha256`.
- Structural audit: `/tmp/t254-second-retained-test-audit.json`, 22 original static test calls, 20 retained unchanged, two removed, zero added or modified, and identical hooks/other text.
- Focused gate: `/tmp/t254-second-focused.log` and `-receipt.json`, 55 passed across two files in 3.05 seconds; runner 3.691 seconds. Natural exit 0, no timeout, no owned residue.
- Complete gate: `/tmp/t254-second-full.log` and `-receipt.json`, 6,051 passed, zero failed and 42 existing skips across 393 collected files (392 passed, one skipped), 316.27 seconds; runner 316.873 seconds. Natural exit 0, no timeout, owned processes empty before and after cleanup.
- Final frozen inputs: `/tmp/t254-second-final-inputs.sha256` and `/tmp/t254-second-final-input-verification.json`, all 1,076 inputs including the unchanged `0.0.439-cb7426` bundle verified.
- Types and official architecture: `/tmp/t254-second-final-types.log` and `/tmp/t254-second-final-arch.log`, both pass. Whitespace passes.
- Boundary and comparison: `/tmp/t254-second-change-boundary.json` and `/tmp/t254-second-comparison.json`.

Independent final Standards/Spec reviewers found no actionable P1/P2 issue or distinct behavior lost. Self-review confirms the exact retained-input mapping; no further issue was found. No production, configuration, dependency, skip, exclusion, timeout, discovery or bundle change is included. This is test-only and requires neither a version bump nor a rebuilt bundle. The separate unfinished feature's full and staged binary diffs still match their preservation snapshots.

Second test-only commit `deb1619d4e6141249e943ddcfb048472a4691855` is pushed and its exact remote SHA is verified. The second run's shorter elapsed time does not establish a speedup or its cause; no repeated controlled performance measurement was performed. Slow process/integration regressions remain because no safe equivalent replacement was established in this bounded review.

## Third Cleanup Evidence

The third cleanup deletes one line from `test/app/node-remux.test.ts`. The same-describe dynamic-binding test retains the identical initial assertion before any rule is created, plus its later state transition. All surviving test text and hooks remain byte-identical. After verifying that only the separate plan/index changed following the previous complete passing gate, that gate was reused as the starting baseline rather than rerun for bookkeeping.

- Starting boundary and frozen inputs: `/tmp/t254-third-start-boundary.json` and `/tmp/t254-third-before-inputs.sha256`.
- Structural audit: `/tmp/t254-third-retained-test-audit.json`, 78 original static test calls, 77 retained unchanged, one removed, zero added or modified, and identical hooks/other text. Table expansion makes the focused execution count 88, not 77.
- Focused gate: `/tmp/t254-third-focused.log` and `-receipt.json`, 88 passed in one file in 2.45 seconds; runner 3.137 seconds. Natural exit 0, no timeout, no owned residue.
- Complete gate: `/tmp/t254-third-full.log` and `-receipt.json`, 6,050 passed, zero failed and 42 existing skips across 393 collected files (392 passed, one skipped), 326.46 seconds; runner 327.115 seconds. Natural exit 0, no timeout, owned processes empty before and after cleanup.
- Final input verification: `/tmp/t254-third-final-input-verification.json` and `/tmp/t254-third-final-inputs.sha256`, all 1,076 frozen inputs including the unchanged bundle verified. Only the mapped test file differs from the pre-edit input set.
- Root types and official architecture: `/tmp/t254-third-final-types.log` and `/tmp/t254-third-final-arch.log`, both pass. Working and committed added-line privacy and whitespace pass.

Independent final Standards/Spec review found no actionable P1/P2 issue or lost distinct behavior in the actual one-line diff. Self-review confirms the retained initial state and transition; no further issue was found. Third test-only commit `f2b994cd1a4cc7b526f8d7ddf6ac386ad6a588eb` is pushed and its exact remote SHA is verified. No production, configuration, dependency, hook, timeout, skip, discovery or bundle change is included. The third run is 10.19 seconds longer than the second; these observations establish no durable speedup. Further deletion requires new retained-coverage evidence, not a deletion quota. Integration into the joint feature candidate remains separate work.

## Limits

The audit establishes these ten removals, not semantic non-redundancy of every remaining test. The static callback comparison is not instrumented code coverage. Runtime includes fixture, process-startup, collection and machine-load costs; these single runs cannot establish a durable speedup or quantify flakiness.

The separate unfinished feature's previous 100 failures remain preserved and are not represented by this clean baseline. This cleanup neither repairs those failures nor makes T-251 deployable. Deployment, real uploads and activation remain outside scope.
