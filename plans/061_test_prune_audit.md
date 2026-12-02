# T-254 test prune: strict + policy/implementation cleanup

Issue: [#758](https://github.com/fuyucn/douyin-rec/issues/758). Branch: `codex/issue-758-test-cleanup` (based on `origin/main` plus the earlier T-254 rounds on this branch).

Owner decision (2026-12-01): choose the middle option — strict prune plus policy/implementation cleanup, expected about 295–380 cases (5–6 %). The owner explicitly accepted losing some architecture/gate and internal-wiring guards. Behavior/safety regressions are retained.

## Baseline and result

| Metric | Before | After |
| --- | ---: | ---: |
| Passing tests | 6,050 | 5,732 |
| Existing skips | 42 | 42 |
| Test files | 393 | 369 (368 passed + 1 skipped) |
| Wall time (6 forks) | 108–112 s | 38.8 s |
| Statements / lines | 85.84 % | 85.84 % |
| Branches | 85.74 % | 85.77 % |
| Functions | 90.66 % | 90.66 % |

Removed: 295 static test calls (318 reported tests after table expansion), 5.3 %. Coverage is unchanged because the removed tests did not execute product code: they asserted source text, comments, docs, CSS/asset snapshots, architecture/gate tooling, or duplicated an existing behavior. The wall-time reduction comes from deleting the 79 s `test/scripts` block and sharding the 99 s `live-pump` file, not from behavior deletion.

## Strict prune (82 static cases)

Whole files (35):

- `test/web/account-toggle-wording.test.ts` (5), `archive-wording` (4), `live-direct-name` (2), `live-upload-contract` (1), `mode-assets` (3) — copy/asset/type pins, no runtime behavior.
- `test/cli/h975-upload-flag-comments.test.ts` (19) — comments/JSDoc only; strict parser behavior remains in `record-upload-flag-baseline`, `cli-flags`, `bool-flag` tests.
- `test/cli/live-pump-driver-wiring.test.ts` (1) — AST registration; command behavior remains in the node-command tests.

Trims (47):

- `test/web/ui-consistency.test.ts` 6/7 (kept the emoji cross-OS guard).
- `test/web/rooms-queue-pass.test.ts` 11/15 (kept aria filters, alert rows, empty-state, empty-group hiding).
- `test/web/nav.test.ts` 8/13 (route/API/editor source checks; kept the `navSections` behavior).
- `test/web/hub-job-retry.test.ts` 4/14 (component source; kept the 10 behavior/allowlist cases).
- `test/web/no-spool-option.test.ts` 1/3; `room-editor-form` 1/41; `room-mode-indicators` 1/17 (source/width pins).
- `test/web/room-start-stop-mark.test.ts` 2/5 (source rendering guard; kept `startStopVisual`).
- `test/web/room-logs.test.ts` 2/24 (component wiring source; kept the log reader/merge behavior).
- `test/app/cli-task-rolling-flag.test.ts` 3/5 (source/intra-file order; kept real-CLI exit/no-DB cases).
- `test/app/sync-receipt-wiring.test.ts` 3/10 (kept 7 source guards for non-importable wiring).
- `test/app/sync-desired-442.test.ts` 2/3; `gate-wiring` 1/2; `hub-rule-identity` 2/12.
- `test/cli/node-commands.test.ts` 1/12; `node-pipeline-commands` 2/5 (Commander private fields).
- `packages/app/src/rolling-queue.test.ts` 1 (static B2b source check).
- `test/app/new-broadcast-gate-session.test.ts` 1 (constant equality).

## Policy/implementation cleanup (213 static cases)

- `test/docs/*` (8, bookkeeping pins).
- `test/scripts/*` (150, repo gate/tool self-tests). Scripts and CI gates remain; their own regression tests are removed. This is the owner-accepted risk.
- `test/arch/*` except `layering.test.ts` (41). `layering.test.ts` is retained because `scripts/gen-architecture.mjs --check` reads it and the repo has no eslint.
- `test/web/css-class-guard.test.ts` (5), `css-tokens.test.ts` (2), `i18n-completeness.test.ts` (1) — policy/tooling guards.
- `test/proc-queue/wiring.test.ts` 2/5 — package source/import guards; routes/handler/path behavior kept.

## Speed work (no behavior deleted)

`packages/zero-upload/src/live-pump.test.ts` (6,592 lines, 99 s, one worker) was split into eight files with the same 257 tests:

- `live-pump-a1/a2` — the seamless-parts describe; helpers duplicated because they are local to that describe. The slow finalize tests were balanced between a1 (14.4 s) and a2 (19.0 s).
- `live-pump-b1/b2` — runSegment; degrade-visibility.
- `live-pump-c1/c2` — failure fallback/audit; stall/pump gate.
- `live-pump-d1/d2` — the remaining top-level describes, balanced by measured runtime.

Each file carries the shared harness prologue (about 200 lines). Test bodies, titles and assertions are unchanged. Vitest now runs eight files in parallel instead of one, which removes the 99 s single-worker floor.

Measured after full cleanup: 38.8 s wall (2.8x). 100x (about 1.1 s) is not reachable: 369 files' import/transform/setup and the real subprocess tests already cost tens of seconds; a single Vitest file starts in about 1–2 s. No speedup is claimed beyond the measured 2.8x.

## What is retained

Recovery/restart, concurrency/fencing/leases, durable journal/evidence, duplicate-submission prevention, source retention (`.xml`/`.ass`), old-data compatibility, safe retry and upload path regressions are untouched. The changes are test-only; no production file, bundle, version, dependency, timeout, skip or discovery rule changed. No version bump or bundle is required.

## Residual risks

- Gate scripts (`pr-gate`, `pr-risk-scan`, `issue-guard`, `deploy-precheck`, `issue-state`, `review-gates`, `reinforce-metrics`, `install-worker --check-busy`, version-exempt doc) no longer have their own regression tests. The scripts are unchanged; a future script edit can regress silently.
- Architecture drift is now guarded only by `layering.test.ts`; the path/deletion/contract/session-name/upload-single-path guards were removed.
- Some CLI/entry wiring is no longer pinned by source text (sync receipt, gate wiring, CLI task parse ordering). Their behavior tests remain where the entry is importable; seven sync-receipt source guards were kept because no behavioral counterpart exists.
- The live-pump split duplicates the shared harness prologue in eight files. If a helper changes, all eight copies must change together.
- The wall-time number is one local run on an 11-core host; it is not a statistical benchmark.

## Evidence

- Before full run: `/tmp/t254b-full-after-delete.log` (5,732 / 42, 98.53 s before sharding).
- After deletion before sharding: `/tmp/t254b-full-after-shard.log` (5,732 / 42, 38.93 s).
- Final: `/tmp/t254b-full-final3.log` (5,732 / 42, 38.80 s).
- Coverage before: `/tmp/t254b-coverage-summary-baseline.json`; after: `/tmp/t254b-coverage-summary-after.json`.
- Focused shard check: `/tmp/t254b-shards2.log` (8 files, 257 live-pump tests).
- Typecheck and `arch:check` pass; `pr-risk-scan` reports RISK because it matches `packages/.../*.test.ts` paths on its sensitive list. The change set contains test files only; this is a false positive for a test-only PR, not an upload/cleanup/deletion change.
