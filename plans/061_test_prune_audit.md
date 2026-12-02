# T-254 test prune: strict + policy/implementation cleanup

Issue: [#758](https://github.com/fuyucn/douyin-rec/issues/758). Branch: `codex/issue-758-test-cleanup`, merged with current `origin/main` (T-251 node-receipt work).

Owner decision (2026-12-01): strict prune plus policy/implementation cleanup, expected about 295–380 cases (5–6 %). The owner explicitly accepted losing some architecture/gate and internal-wiring guards. Behavior/safety regressions are retained.

## Pre-merge pruning result

| Metric | Baseline | After prune |
| --- | ---: | ---: |
| Passing tests | 6,050 | 5,732 |
| Existing skips | 42 | 42 |
| Test files | 393 | 369 |
| Statements / lines | 85.84 % | 85.84 % |
| Branches | 85.74 % | 85.77 % |
| Functions | 90.66 % | 90.66 % |

Removed 295 static test calls (318 reported tests after table expansion, 5.3 %). Aggregate coverage was unchanged; the removed tests largely did not execute product code. One module-level branch delta remained: the web hub retry helper went from 17/17 to 15/16 branches because the removed mixed source/behavior case exercised an optional merge flag; no production caller supplies it and the component enforces the restriction separately.

## After merging current main

Current main carries the T-251 feature work and reports 7,224 passing tests / 42 skips / 433 files. After merging main and keeping the prune, this branch has:

| Metric | Value |
| --- | ---: |
| Passing tests | 6,909 |
| Existing skips | 42 |
| Test files | 410 (409 passed + 1 skipped) |
| Net reduction vs main | 315 tests (4.4 %) |
| 1-worker full run | 271.82 s |
| 4-worker full run (this 11-core host) | 76.40 s |
| Statements / lines | 86.80 % |
| Branches | 85.88 % |
| Functions | 89.99 % |

The post-merge coverage numbers are not a controlled comparison with the pre-merge baseline: main added product code and tests. The prune removed only non-executing suites; the one module-level branch delta above is the only known coverage change attributable to the removed tests. A like-for-like main baseline was not re-measured in this session.

The main branch pins `maxWorkers: 1`. This branch sets `maxWorkers = max(1, min(4, availableParallelism() - 1))` and keeps `minWorkers: 1`. A 2-core CI runner therefore stays at one worker; an 11-core developer host uses four. The 271.82 s / 76.40 s pair is the same suite on the same host with one and four workers (3.56x), not a behavior change. This is test tooling, not a runtime path.

## Strict prune (82 static cases)

Whole files (35):

- Web copy/asset/type pins (15 cases): `account-toggle-wording`, `archive-wording`, `live-direct-name`, `live-upload-contract`, `mode-assets`.
- CLI comment and AST wiring (20): `h975-upload-flag-comments`, `live-pump-driver-wiring`.

Trims (47):

- Web UI source/presentation (29): `ui-consistency` 6/7 (kept the emoji cross-OS guard), `rooms-queue-pass` 11/15, `nav` 8/13, `hub-job-retry` 4/14, `no-spool-option` 1/3, `room-editor-form` 1/41, `room-mode-indicators` 1/17, `room-start-stop-mark` 2/5, `room-logs` 2/24.
- App/CLI wiring and private fields (14): `cli-task-rolling-flag` 3/5, `sync-receipt-wiring` 3/10, `sync-desired-442` 2/3, `gate-wiring` 1/2, `hub-rule-identity` 2/12, `node-commands` 1/12, `node-pipeline-commands` 2/5, `new-broadcast-gate-session` 1.
- App static B2b (1): rolling queue.
- Proc queue source guards (2): `wiring` 2/5.

## Policy/implementation cleanup (213 static cases)

- Docs pins (8).
- Repo gate/tool self-tests (150): pr-gate, risk scan, issue guard, deploy precheck, issue state, review gates, reinforce metrics, install-worker busy, version-exempt doc. Scripts and CI gates remain; their own regression tests are removed. This is the owner-accepted risk.
- Architecture guards (41), except `layering`, retained because `arch:check` reads it and the repo has no eslint.
- Web tooling guards (8): CSS class parser, CSS tokens, i18n completeness.
- Proc-queue package source/import guards (2); route/handler/path behavior kept.

## Live-pump split

Main's expanded live-pump suite (6,859 lines, 249 static calls, 266 runtime tests) was split by top-level describe into eight files:

- `live-pump-a1/a2` — seamless parts; the local harness is duplicated because it lives inside that describe. The slow finalize tests are balanced between the halves.
- `live-pump-b1/b2` — runSegment; degrade visibility.
- `live-pump-c1/c2` — failure fallback/audit; stall/pump gate.
- `live-pump-d1/d2` — the remaining describes, balanced by measured runtime.

Each file carries the about 200-line shared harness prologue. Test bodies, titles and assertions are unchanged; the eight files together still run 266 tests. Main's separately added observation/account/qualification test files are untouched.

## What is retained

Recovery/restart, concurrency/fencing/leases, durable journal/evidence, duplicate-submission prevention, source retention, old-data compatibility, safe retry and upload path regressions are untouched. No production code, dependency, version, bundle, timeout or skip changed. Test runner worker bound changed only; CI with 2 cores remains at one worker. No version bump or bundle is required.

## Residual risks

- Gate scripts no longer have their own regression tests. The scripts are unchanged; a future edit can regress silently.
- Architecture drift is now guarded only by `layering`; path/deletion/contract/session-name/upload-single-path guards were removed.
- Some CLI/entry wiring is no longer pinned by source text. Behavior tests remain where the entry is importable; seven sync-receipt source guards were kept because no behavioral counterpart exists.
- The live-pump split duplicates the shared harness prologue in eight files; a helper change must be applied to all copies.
- Coverage after merging main is not a controlled comparison with the pre-merge baseline; main added code and tests. The prune itself removed non-executing suites, with one module-level branch delta recorded above.
- The 76.40 s run is one local measurement on an 11-core host, not a statistical benchmark. 100x (about 1.1 s) is not reachable: 410 files' import/transform/setup and the real subprocess tests already cost tens of seconds; a single Vitest file starts in about 1–2 s.

## Evidence

- Pre-merge full run: `/tmp/t254b-full-final3.log` (5,732 / 42, 38.80 s on the old 6-fork base).
- Merged 1-worker full run: `/tmp/t254b-full-merged-w1-green.log` (6,909 / 42, 271.82 s).
- Merged 4-worker full run: `/tmp/t254b-full-merged-w4.log` (6,909 / 42, 76.40 s).
- Merged coverage run: `/tmp/t254b-coverage-merged.log` and the coverage summary.
- Focused shard check: `/tmp/t254b-shards-merge.log` (8 files, 266 live-pump tests).
- Typecheck and `arch:check` pass; `pr-risk-scan` reports RISK because it matches package test paths on its sensitive list. The change set contains test files and test tooling only; this is a false positive for a test-only PR, not an upload/cleanup/deletion change.
