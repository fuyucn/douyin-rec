# T-254 test prune: strict + policy/implementation cleanup

## Contribution follow-up (2026-12-07)

Issue: [#758](https://github.com/fuyucn/douyin-rec/issues/758). Local index: [T-254](../TODO.md).
Audit branch: audit/758-case-contribution. Frozen revision: 94d5732c9febc87f9f752bb01f3bf8f35f4217e3.
The fourth-round material below is historical, not a new deletion authorization.

### Result and decision

Every one of the frozen suite's **5,229 cases in 415 files** is accounted for: 5,187 runnable,
42 explicitly skipped, no pending/selected cases and no collection errors. The runnable
display-name multiset exactly matches the independent Vitest list, including repeated names.
All 415 collected source hashes match the frozen revision; every case has a unique identity
and a runner source location. The eight new audit-tool tests are outside this frozen inventory.

**No further tests were removed or consolidated.** For all 5,229 cases, actual distinct
historical product-regression catches remain **UNKNOWN**, and a contribution rate is **N/A**.
Zero verified catches documented in this bounded audit is only a lower bound, not evidence
that any case has caught zero bugs. There is no defensible lowest-contribution ranking and
there are **zero demonstrated safe deletion candidates**. This is the Phase A result;
Phase B was not started. No deletion quota or speedup claim is attached to it.

### Metrics and interpretation

| Observation | Result | Limit |
| --- | ---: | --- |
| Path-labelled unit / integration / process / architecture cases | 4,772 / 154 / 300 / 3 | Heuristic categories, not a manually verified taxonomy; all categories remain in the inventory |
| Cases uniquely matched to a static registration | 5,229 | Registration identity is not proof of the protected business contract |
| Current wrapper costs measured | 5,183 | One passing baseline run; 42 skips and four ambiguous display identities have no attributed cost |
| T-255 paired-body wrappers | 869 | A wrapper is not one independent behavior |
| Wrappers containing T-255 inner tables | 212 | May overlap paired wrappers; inner rows are not independently scheduled cases |
| Cases with every segment source-mapped to the pre-T-255 reference | 4,472 | Exact callback-token lineage only, not fixture, hook, input or semantic equivalence |
| Cases with unresolved or ambiguous pre-T-255 mapping | 757 | UNKNOWN, including later additions/edits; not evidence of lost behavior |
| Safe deletion candidates | 0 | No retained-contract and representative-fault equivalence proof |

Each machine-readable record includes project/file/suite/full case name/occurrence, source
location and hash, expanded runner-row attribution where static cardinality permits it,
wrapper segments and source loops, predecessor candidates, registration blame and file
creation references, measured wrapper cost, label-derived protected behavior, confidence,
UNKNOWN history/exposure/introduction fields and a conservative retain recommendation.
Registration blame and file creation dates are deliberately not called behavior-introduction
dates. Dynamic, mutated, exported, escaped, shadowed or cyclic table inputs remain UNKNOWN;
the static analysis never evaluates source code. The collector itself imports test modules.

T-255 reference: parent of 7cb82adfc41d4a015c53672a3a86e0fcd2596616. Matching includes
same-suite callback tokens, paired-body segments and callbacks moved into generated inner
tables. Literal input-token fingerprints distinguish changed table rows without evaluating
them. Rename detection between the two endpoints found no file rename; moves, splits and
intermediate changes are not comprehensively proven. First-body/first-row failure can stop
later bodies/rows, and hooks now run at wrapper boundaries. Neither fewer wrappers nor
identical tokens proves preserved fault detection or redundant behavior.

### Historical evidence window

The local repository is not shallow: 2,445 reachable commits, from
78e284cb320b854c914f375768bedef1b8ac3da8 through the frozen revision. This is an available
source-history window, not 2,445 observed exposures for every case.

The bounded CI sample reports 322 main-workflow runs, including 35 failed runs. Five failed
run records, three job lists and two failed log archives were inspected; this is **not** an
exhaustive CI, PR, local or pre-merge failure archive. The two archived failures share one
documentation-wording assertion signature, are deduplicated as one observed event, and
receive no product-bug credit. Another sampled failed job was a browser regression step,
not evidence against a unit case. The frozen revision's successful CI also grants no catch
credit. Recent tests added to reproduce already-discovered defects are labelled reproducers,
not pre-existing interceptions. No historical replay or synthetic mutation campaign was run;
present-day fault detection is separately marked not-run, never counted as a real caught bug.

### Review shortlist, not a fabricated contribution leaderboard

| Priority | Group | Decision and evidence required before reconsideration |
| --- | --- | --- |
| 1 | Unique safety and retained receipt-wiring guards | Retain, regardless of historical count; preserve recovery, fencing, durable receipts, nonduplication, source retention, compatibility and retry authority |
| 2 | Paired wrappers and inner tables | Retain; resolve independent failure boundaries, hooks and input mapping before considering further consolidation |
| 3 | Same-suite identical callback tokens | Retain until fixtures, observable contracts, boundaries and representative-fault detection are shown equivalent |
| 4 | New or historically unobserved cases | Retain; UNKNOWN is not low contribution and a new reproducer gets no earlier catch credit |

### Previously removed protection remains a limitation

The historical evidence ledger inventories the 12 architecture-guard files / 41 static
declarations removed in the earlier cleanup. Static declarations are not expanded runner
case counts. Lost checks include path/deletion/contract/session-name/upload-owner canaries
and gate-script self-tests. This audit neither restores nor expands those removals, and it
does not infer replacement coverage from aggregate percentages or token similarity.

The retained layering file has six logical checks in three wrappers; the architecture
generator check is not a replacement for those assertions or the removed guards. Receipt
wiring retains seven logical checks in five wrappers; expected-version transmission,
apply-result/error recording and receipt-attachment source groups were removed. Helper
behavior tests are only partial counterparts, not complete app-assembly coverage. Do not
blindly restore an obsolete processor-deletion allowlist: the current qualified per-part
cleanup contract differs and indirect deletion also defeats that old source expression.

### Artifacts, reproduction and validation

The evidence directory contains compressed per-case inventory and contribution records,
the summary, compressed bounded historical ledger and runner list, normalized baseline/final
execution records and verification receipts. Compressed JSON can be read with Node's gunzipSync or
the exported readEvidence helper. Large stale intermediate JSON and private raw logs are
not repository deliverables. Reproduction must collect at the frozen revision, not at a
later revision that also contains the eight audit-tool tests.

From a clean detached worktree at the frozen revision, install the frozen lockfile and
invoke the collector from this audit branch with NODE_OPTIONS=--max-old-space-size=1024,
passing an absolute --output destination. Its process working directory selects the audited
checkout. Run Vitest list with --maxWorkers=1 --minWorkers=1 --no-file-parallelism and save
its plain output. Invoke the enrichment script in that same checkout with --input,
--output, --runner-list and --execution-report pointing to the saved files. The enrichment
uses Git objects and ASTs, not evaluated source; it checks hashes and multiset reconciliation
before writing. Collection errors prevent publication and the runner closes in finally.
When reusing the published runner archive, run this from the audit checkout:

    gzip -dc plans/evidence/t254-case-audit/runner-list.txt.gz

Save the output to a plain-text file outside the audited checkout. Pass that absolute path
to --runner-list: this option reads plain text, unlike the JSON evidence options that accept gzip.

| Full gate | Passed | Failed | Existing skips | Files | Vitest time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Frozen baseline | 5,187 | 0 | 42 | 415 | 506.72 s |
| Final candidate, including eight audit-tool cases | 5,195 | 0 | 42 | 416 | 488.80 s |

Both commands were NODE_OPTIONS=--max-old-space-size=1024 pnpm exec vitest run with
--maxWorkers=1 --minWorkers=1 --no-file-parallelism and default/JSON reporters. The checked-in
fork-specific 512 MiB old-space/16 MiB semi-space options stayed unchanged; the 1 GiB setting
is not a process-RSS cap. No all-core fast path was used. Both runs used the same freshly
built frozen-revision bundle, not the pre-existing ignored local bundle. The compressed
final-verification receipt records its exact SHA-256 and the four gated code-input hashes.
The single-pair timing difference is not a measured speedup and has no diagnosed cause.

Root and Vitest-tooling typechecks, architecture consistency and zero-diagnostic lint
(930 files) passed. The initial post-run comparison matched all 1,141 stamped inputs.
A later comparison identified `TODO.md` and this report as documentation-only changes; the
verification receipt records that scope, and all four gated code-input hashes still match.
Existing test bodies, hooks, assertions, discovery, exclusions, skips and timeouts are
unchanged. No runtime source, dependency, version, deployment, real upload or production
data changed.

### Self-review and independent review

Self-review found and fixed ambiguous display-name timing attribution, curried runner
locations, regex/template token handling, dynamic/escaped/exported table attribution,
partial collection publication and compressed-output summary naming. Tests now reject
incomplete inventories and keep changed/ambiguous predecessors UNKNOWN. Token lineage is
explicitly separated from behavior equivalence. All eight audit-tool cases passed in the
final full suite. A representative exported-table AST mutant fails the direct fixture
assertion and the restored implementation passes; that proves the guard only, not a
historical bug catch. Independent Standards and Spec reviews both passed. The Spec review
initially found one documentation-receipt omission; the receipt now lists the post-gate TODO
change and explicitly scopes its hash comparison. The Phase A result and retained-candidate
shortlist were [written back to the issue](https://github.com/fuyucn/douyin-rec/issues/758).
The authorized draft [PR #822](https://github.com/fuyucn/douyin-rec/pull/822) is published.
Publication and immutable artifact receipts are tracked in that issue; integration is still pending.

### Draft CI evidence packaging correction

The first draft checks failed at the cumulative added-line privacy gate, before install,
lint, types or tests ran. Local reproduction found 138 matches: 113 in frozen runner labels,
22 in the historical/final receipts and three in this report and the task index. These
findings were reviewed against their sources rather than treated as proof of leaked data.

Every runner line is a Vitest display name from the public committed frozen suite. The
5,187-line multiset, including duplicates, matches the discovered inventory, its original
byte hash matches the reconciliation receipt, and all 415 source hashes match Git objects.
Receipt matches are public GitHub run/job identifiers or exact hash substrings; the six run
records and three job lists were read back through GitHub, and local log/archive hashes and
the four gated code hashes match their receipts. The three documentation matches were a
public comment anchor and a hash substring; prose now links the issue and references the receipt.

The runner list, historical ledger and final-verification receipt now use the existing gzip
evidence convention. Fixed compression parameters omit filename and timestamp metadata;
decompressed bytes and their hashes remain unchanged. Container hashes are distinct and
can depend on the compressor version. The text-diff privacy gate does not inspect binary
gzip contents: passing that gate is not a claim that decompressed evidence passes its rules.
The separate public-source provenance review above is the safeguard for those contents.
No privacy rule, workflow, allow marker or exclusion was changed.

This is evidence packaging and documentation only. The full test/type/architecture/lint
gates above are reused, not newly run: all four gated code hashes still match, and the only
differences among the 1,141 stamped inputs remain this report and the task index. Existing
tests, production behavior and bundle are unchanged. The PR remains draft; the issue stays
open pending integration, with no automatic follow-up, merge or deployment enabled.

## Historical fourth round (2026-12-01)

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
