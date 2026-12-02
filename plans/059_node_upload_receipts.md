# T-251: node upload receipts and safe completion

Issue: [#755](https://github.com/fuyucn/douyin-rec/issues/755). Local index: [TODO.md](../TODO.md).

## Goal

Complete the existing node-owned upload queue without adding another database, queue,
service, configuration family or production Compose definition. A node persists its
upload facts in its own drec.db; the Hub mirrors those facts in its existing control
ledger. A merged preparatory PR is not completion of this goal.

## Grounding

- The current branch starts at merged main commit 755bd7b1. The primary checkout has
  unrelated changes and must not be used for this implementation.
- The single-database migration is already present. Legacy database names are migration
  inputs, not additional runtime databases.
- The built-in upload-part processor and generic runner currently hold all part uploads;
  cleanup-part also holds. These safeguards cannot simply be removed.
- The current Hub journal persists archive-level accepted receipts, not qualified native
  per-part observations. Its dispatch ingestion matches receipt positions and reports
  whether any receipt was saved; it does not establish complete persisted coverage.
- UPOS produces a native filename before metadata submission. An authenticated archive
  member read can verify that identity. An ACK or locally assembled edit response cannot.
- The production deployment script still stops and rebuilds through ordinary Compose.
  A successful Docker command or idle API snapshot does not prove runtime isolation.

## Architecture

### Caller's view

The node executor must have one supported path that persists the exact source/account
binding and native member key before metadata submission. The same durable row retains
intent, acceptance and later observation as distinct facts. Recovery of a possibly sent
request performs read-only observation, never an automatic metadata replay.

The Hub consumes the existing node status transport. Every forwarded archive checkpoint
must have matching persisted coverage for its planned job identity. Finalization reads
the committed journal; one accepted receipt never stands in for another missing receipt.

### Synthesis decision

Two independent 6.1 Sol max candidates were prepared against the same source baseline.
Candidate A extends targetState and keeps more protocol orchestration in the processor;
candidate B adds one nullable receipt column to proc_jobs and one bounded operation to
the existing UploadTarget. Both retain the node-owned queue and the existing Hub ledger.

Select B's storage and protocol boundary. It represents intent before an archive exists
without broadening legacy targetState parsing or inventing a placeholder archive ID.
Graft A's atomic order completion: the Hub must compare the committed upload plan and
journal in the same transaction that records completion, not set BV and mark done in
separate unchecked writes. No new database, service or coordination framework is needed.

The independent comparison changed the initial prefix decision: a visibility gate before
every edit would block the next part on delayed visibility. For a fresh archive pinned to
one node/order/account, use the immutable contiguous accepted native prefix plus the next
part. Recheck that prefix in the write-ahead intent transaction. The prefix identity hash
excludes later observation revisions, which cannot change the accepted native filenames.
An unknown, missing or conflicting predecessor blocks that archive, not other orders.

This is explicitly a single-archive-writer support boundary, not remote CAS or evidence
that arbitrary concurrent creator-center edits are safe. Never use a stale member list to
replace a longer accepted prefix; never label a local request payload observed. Existing
archives or competing writers do not silently opt into this fresh-archive path. Real
platform and operational isolation evidence remains required before activation.

The reviewer resolved the later readback-gate objection in favor of this limited design:
web edit replaces the entire videos array, so each accepted native stem and its per-part
title/description must be immutable submission input, including when a stale GET omits
an accepted predecessor. Persist that member metadata before intent and cover it with
the ordered-prefix identity check. A local payload is never an observation. An unexpected
remote member or a detected competing writer violates the fresh exclusive-archive
boundary and must hold; do not silently drop, adopt or overwrite it. The shared delivery
contract must not keep a required-prefix-not-visible branch as a universal append gate.

Independent 6.2 Sol review of B found two required integration repairs: accepted
predecessors need a narrow scheduling exception in the existing claim predicate, and
per-job persisted coverage must reach the poller's held-dispatch boundary. The review
also requires immutable ordered-prefix validation and post-intent no-resubmit tombstones
to survive normal terminal-row GC. The A/B comparison also found that deterministic
part-job membership must be persisted before the first node enqueue, not after dispatch.
These are implementation requirements, not completed evidence. The combined design has
an independent selection; implemented source still requires review and tests.

| Candidate | Shape | Decision |
| --- | --- | --- |
| A, 6.1 Sol max | Extended targetState; processor-owned native execution | Keep atomic Hub completion and fresh single-writer accepted-prefix execution; reject nullable legacy checkpoint and a second full synchronous file read. |
| B, 6.1 Sol max | Same-row receipt; deep target operation; queue owns durability | Selected, with claim, per-job coverage, durable pre-enqueue membership and tombstone repairs. Reject a universal visibility wait before the next edit. |
| 6.2 Sol max review | Read-only source/design verification | B review and combined selection complete; implemented candidate review still pending. |

Architecture artifacts and original review are retained under the ignored local evidence
directory .codex/t251-20261201/architecture. Neither design is an implementation or a
real-platform proof.

### Implementation ownership

- Core receipt contract, existing SQLite store, runner, node enrollment and CLI assembly:
  the reused candidate A developer, on 6.1 Sol max through xingchiapi. After the v3
  enrollment freeze, this developer owns the existing Hub journal and plan integration.
- Native upload target, protocol, upload-part processor and matching native tests:
  the reused candidate B Orca Worker, on the same model and provider. The earlier broad
  native-plus-Hub assignment was replaced; the cleanup processor remains held.
- Independent design and source review: the existing 6.2 Sol max reviewer. No source edits.
- Integration gates run serially from this worktree after the contributors freeze files.
  Developers do not run competing test processes or commit independently.

Delayed visibility does not hold a global upload slot or gate the next known accepted
part. The accepted prefix and source remain distinct from authenticated observation and
can never authorize cleanup. Unknown submission is not delayed acceptance.

An absent automatic observation budget is not permission to invent one and is not a
reason to reject a fresh upload. The supported no-auto-observer mode records durable
intent and acceptance, retains source, and cannot mark the order done or authorize
cleanup. The receipt contract must represent that mode explicitly. Protocol reads do
not silently become background observation or spend an invented policy budget.

## Interim integration evidence (2026-12-01)

- A real SQLite reproduction now accepts reordered receipt arrays and persists both
  planned identities. When the second journal write throws, it retains the first fact
  but reports incomplete coverage. The baseline did the opposite for both cases.
- The bounded Hub regression run passed 44 of 45 cases. The remaining assertion expects
  an uncommitted archive checkpoint to survive a failed journal CAS; the implemented
  boundary correctly redacts it. The test must retain the CAS-failure, no-checkpoint and
  no-enqueue checks while asserting complete redaction of the uncommitted fact.
- After correcting that assertion, all 122 Hub dispatch, plan, poll, status and completion
  regressions passed across six files in 2.18 seconds. The original failed run is retained;
  this passing bounded run does not exercise the unfinished native-delivery path.
- The new strict receipt decoder tests passed all 22 cases in 343 milliseconds, with one
  Vitest worker and 1024 MiB V8 old space. Queued/prepared receipts reject residual
  submission fields, and accepted receipts remain distinct from observed receipts after
  JSON round-trip. This bounded result is not a store, native protocol or final gate.
- Earlier queue regressions passed 80 cases and failed 15 complete-and-chain diagnostic
  cases. The new guard ran before existing structural and lease checks; implementation
  ordering must be repaired without weakening those assertions or allowing legacy proof.
- A real SQLite prefix reproduction found that a legacy skipped first part allows a
  qualified second part to obtain an empty create fence. Qualified archive membership
  must not inherit that legacy scheduling exception; this finding is with the queue owner.
- A separate real SQLite lease-handoff reproduction with a fake clock found an unfinished
  observation reservation loses its elapsed active-time charge: 80 milliseconds of a
  selected 100-millisecond budget recovered as zero consumed. Recovery must conservatively
  retain the interrupted reservation's charge without resetting attempts or accepted
  facts. This is a local accounting reproduction, not network or process-crash evidence.
- The next seven-file queue integration run passed 166 of 168 tests in 4.32 seconds,
  including all 15 previously failing complete-and-chain diagnostics, all 15 new store
  receipt cases, the repaired skipped-prefix and handoff accounting cases, and 23 core
  decoder cases. Two new runner scheduling cases failed: their timers-disabled harness
  waits for another claim without issuing the next tick. The queue owner must correct
  the harness while retaining the slot-release and no-auto-observer assertions. All
  snapshotted queue/core inputs were unchanged across this run; it is still not a final
  full-path gate.
- After the harness fixes and submit-callback lifecycle fence, the next eight-file run
  passed all 180 tests in 3.26 seconds (runner 3.783 seconds, natural exit 0, no timeout
  or remaining owned processes). This includes the new node enrollment tests, durable
  accepted-prefix scheduling, interrupted observation accounting and late-callback
  rejection. All 954 snapshotted source, test and configuration inputs were unchanged
  throughout that run. The earlier failures and their receipts remain retained. The
  subsequently added exact-transfer SHA-256 contract is not covered by this result.
- These are work-in-progress results, not final gates. The complete implementation has
  not been frozen; native delivery and atomic order completion remain unfinished.
- The core owner's frozen v2 boundary subsequently passed the same 180-case focused
  gate with the required exact-transfer digest contract included: 8 files, 3.14 seconds
  (runner 3.602 seconds), natural exit 0, no timeout or owned-process residue. All 17
  owner-manifest hashes matched before and after; the full 954-file input set had no
  additions, removals or changed hashes. This qualifies the frozen core/queue/enrollment
  slice only. Actual native delivery, complete Hub finalization and independent final
  implemented-source review remain outstanding.
- The subsequent v3 change touched only node enrollment and its regression tests. The
  changed-scope gate passed 57 of 57 tests across three enrollment files in 1.52 seconds
  (runner 1.947 seconds), with natural exit 0, no timeout and no owned-process residue.
  All 17 owner hashes and seven additional test/configuration hashes matched before
  and after. Explicit v1, whole-order, pinned-origin enrollment requires an explicit
  null or valid observation policy; missing or false node policies are rejected and
  historical IDs cannot be upgraded. The unchanged core/queue gate was not repeated.
- A new private SQLite reproduction with an injected Hub journal-write failure confirms
  the existing redactor removes bv and targetState but still forwards the new partReceipt
  field despite zero persisted coverage. The Hub integration must redact that field too
  and consume only the committed matching receipt. Evidence is retained in the ignored
  hub-uncommitted-part-receipt-repro.mts and its before.json report; no platform upload
  occurred. The current completion HOLD is not evidence that this transport gap is safe
  to carry into the new positive finalization path.
- The Hub owner's redactor fix subsequently passed the same private real-SQLite
  write-failure reproduction: zero persisted coverage now forwards none of bv,
  targetState or partReceipt. The runner exited naturally with code 0 in 0.447 seconds,
  with no timeout or owned-process residue, and the redactor/harness input hashes were
  unchanged. The original failing report was preserved; the new report uses exclusive
  creation under a distinct filename. This proves the local failed-write redaction
  boundary only, not complete Hub integration or platform upload behavior.
- Independent 6.2 Sol Standards/Spec review of frozen core v3 reported no actionable
  Standards findings and four P2 Spec findings: replay must reject substituted current
  upload credentials without rebinding the original enrollment; persisted observed
  receipts need local-only settlement recovery after a completion-transaction failure;
  local Hub enqueue must use processor-declared capabilities, as the CLI does; and the
  unused public enrollment injection bypass must be removed or made unreachable.
  These remain actionable work, not an approved feature boundary. Preserve the v3
  manifest and passing evidence, publish a separate corrected manifest, and test the
  changed recovery/enrollment/local-channel paths before the implemented-source re-review.
- The Hub owner's frozen v1 passed its 35 new native-receipt cases. The accumulated
  ten-file run passed 212 of 218 cases; the six failures stopped at the old expected
  diagnostic for unqualified orphan recovery. All 13 Hub owner hashes and 211 captured
  supporting inputs matched before and after. The run exited naturally with code 1
  in 3.970 seconds, without timeout or owned-process residue. Its failing log remains
  preserved as t251-hub-owner-v1-focused in the private validation directory.
- Only the legacy restart test's diagnostic matcher was corrected for its orphan branch.
  Runtime behavior and the no-submit, no-fallback, no-cleanup, source-inventory and
  both-restart assertions were unchanged. The changed file then passed all 20 cases
  in 1.03 seconds (runner 1.478 seconds), with natural exit 0, no timeout and no owned
  residue. All 955 captured source/test/configuration inputs matched before and after,
  including file membership; the 13-file Hub freeze was unchanged. This reuses the
  other nine passing files rather than repeating them. Neither bounded run proves
  native platform delivery, deployment isolation or full-repository acceptance.
- The corrected core-owner v4 implements the four P2 repairs without changing receipt
  contracts. Its eleven-file changed-scope and compatibility run passed 290 of 292
  cases, including every new credential, SQLite-abort recovery and actual local-channel
  case. Two old orphan-recovery cases stopped at the same stale diagnostic matcher.
  The run exited naturally in 8.803 seconds without timeout or owned residue; all 19
  core owner hashes, 13 Hub owner hashes and 956 captured inputs were unchanged.
- The generic runner test now asserts the exact legacy/malformed source-retention
  diagnostic. No runtime code or other safety assertion changed. Its changed-file
  rerun passed 76 of 76 cases in 4.63 seconds (runner 5.006 seconds), with natural
  exit 0, no timeout and no owned residue. The same owner hashes and all 956 inputs,
  including file membership, remained unchanged. The other ten passing files are
  reused; independent review of corrected v4 is still required. Evidence is retained
  as t251-core-owner-v4-focused and t251-core-v4-legacy-runner-diagnostic-v1.
- The native owner's earlier conversation-limit failure was compacted in place. A later
  resumed coordination message ended in a provider request rejection; the current
  complete native-only continuation remains queued and no native-ready artifact exists.
  Neither compaction nor queued delivery is implementation or validation evidence.
  The outstanding native caller type errors and delivery path remain unresolved.
- Independent 6.2 Sol review of frozen Hub owner v1 is complete. The reviewer verified
  all 13 manifest hashes, reviewed the source and supplemental diagnostic matcher,
  and reported no actionable standards findings or specification P1/P2 findings.
  The report is retained privately as review-hub-owner-v1.md. This qualifies only the
  frozen Hub slice, not native delivery, platform behavior or deployment isolation.
  Corrected core owner v4 has a separate independent re-review already in progress.
- The failed native session is execution-paused and its unconsumed lead writing order
  has been withdrawn. Its existing patch and historical coordination notes are retained;
  no native code was discarded or replayed. The remaining implementation needs a single
  available owner, without changing providers or bypassing provider safeguards.
- The existing available implementation task now owns only the unfinished native
  upload packages and corresponding tests. Core owner v4 and Hub owner v1 remain
  frozen. The former native session stays paused; implementation continues from its
  preserved transfer-digest patch rather than duplicating changes or selecting a new
  architecture. No test, commit, upload or deployment permission was added.
- Independent 6.2 Sol follow-up review of corrected core owner v4 is complete. The
  reviewer verified all 19 core entries and the separate 13 Hub entries unchanged
  before and after review, and found all four prior P2 findings repaired with no
  actionable standards findings or specification P1/P2 findings in that bounded slice.
  The supplemental runner matcher preserves the existing safety assertions. Evidence
  is retained privately as review-core-owner-v4.md; prior bounded test receipts were
  reused, not rerun. Native execution and final acceptance remain unqualified.
- Native observation retains the current frozen API boundary: a lost initial create
  response with no durable archive reference remains held for manual review, never
  rediscovered by title/count or resubmitted. A fresh authenticated observation proves
  only its own exact source/account/archive/native-key binding, not whole-archive
  exclusivity. Malformed lists, duplicate keys and mismatched or absent own identity
  are rejected; another valid member alone is not classified as foreign or owned.
  Replacement POSTs still require strict validation against the complete current
  accepted-order write fence. Concurrent external archive writers are unsupported,
  and all source files remain retained with cleanup held.
- The completed native owner v1 is frozen as seven source/test files, with manifest
  SHA-256 d1f4d4dec1d48502638648b54cc9926067abdbb4e4858857f5501f3723075a73.
  Its first runtime gate passed all 169 cases across six native/protocol/processor
  and legacy compatibility files in 8.22 seconds (runner 8.687 seconds), with natural
  exit 0, no timeout and no owned-process residue. The 7 native, 19 core and 13 Hub
  frozen hashes matched before and after; all 962 captured inputs and file membership
  were unchanged. Evidence is retained as t251-native-owner-v1-focused. This is not
  independent native review, complete-repository acceptance or real platform proof.
- The first complete candidate passed root typecheck and architecture generation
  checks. Its full suite exited naturally after 297.080 seconds with 7,121 passed,
  8 failed and 48 skipped cases across 432 files; no timeout or owned residue remained.
  All 962 input hashes and file membership, plus all frozen owner images, remained
  unchanged. The eight failures are three outdated unified-database schema-version
  expectations, three reconciliation expectations that now conflict with protected
  receipt out-edges, one upload tombstone GC expectation and one CLI wiring matcher.
  They require explicit compatibility review, not removal of receipt protections.
  Original evidence remains t251-candidate-v1-full-suite; this is a failed final gate.
- Independent native v1 review found five actionable defects despite the passing
  focused gate: strict archive parsing can turn missing visibility into public;
  missing description/tags can be erased by replacement edits; queued source mutation
  with restored mtime lacks an enrollment-time change discriminator; guarded fetch
  drops request deadlines; and explicit pre-intent UPOS limits become terminal
  uncertainty instead of existing safe deferral. Native v1 is not approved. Fixes
  require narrowly reopening native code and the existing sealed-source identity
  contract/enrollment checks, preserving the single-database architecture and #752.
- The reworked candidate freezes the five review repairs and compatibility changes
  as core-owner v5, native-owner v2 and one additive Hub source-identity fixture.
  Strict archive reads reject unknown visibility or absent description/tags; the
  enrolled source retains immutable ctimeMs across replay, storage and prefix hashes;
  request deadlines and cancellation are composed; explicit pre-intent UPOS limits
  use the existing account cooldown and safe transfer deferral. Metadata intent still
  forbids replay, runner policy is unchanged, and all sources remain retained.
- The rework focused gate exited naturally with 435 passed and two failed cases
  across 16 files. Both failures came from one overbroad raw-copy migration assertion:
  migrateNodeDatabase preserves the handcrafted legacy database's version 6 until
  ProcQueueStore actually performs schema migration. Only that assertion was restored
  to 6; final-runtime schema 7 expectations remain. The single-file supplement then
  passed all 20 cases naturally. The unchanged 15-file results plus this supplement
  cover all 437 focused cases, without claiming a new combined invocation. Original
  failed evidence is preserved as t251-rework-v2-focused; the correction is recorded
  as t251-rework-v2-raw-migration-supplement.
- Recovery confirmed that t251-candidate-v2a-typecheck and
  t251-candidate-v2a-arch-check both finished naturally with exit 0 and no owned
  process residue. Their persisted receipts, rather than a lost terminal handle,
  establish completion. The combined candidate-v2a manifest covers 43 exact images;
  core-owner v5 intentionally no longer matches the single corrected migration test.
- The final release candidate increments the required runtime version to 0.0.445
  before bundle and full-suite validation. This changes no owner-frozen source image.
  Final full-suite acceptance and independent rework review remain pending; neither
  deployment nor real platform validation follows from the focused evidence.
- Candidate v2b adds only package.json to the 43 repaired frozen images, producing a
  44-image manifest with SHA-256
  de5600d0e39850d7b1fc7f5d4e74650076272d5bcc054fa6a222dc0e349819d2.
  Bundle, root typecheck and architecture checks completed naturally with exit 0.
  The CLI reports 0.0.445-ddafdd, correctly using the existing package-version plus
  current baseline commit-suffix format; it is not a committed or deployed release.
  The first validation-driver version comparison incorrectly expected the bare package
  version; only that evidence driver was repaired, and the completed bundle was reused.
- Final v2b full-suite validation started on December 1, 2026 at 07:30:00 PST with one
  Vitest invocation, one worker, no file parallelism and 1024 MiB V8 old space. Its
  captured input set has 962 files; completion must verify those bytes and membership
  plus all 44 candidate images. Evidence is written to
  .codex/t251-20261201/validation/t251-candidate-v2b-full-suite and the durable driver
  summary. Starting this gate is not a passing result.
- The final v2b full suite completed naturally with exit 0 in 327.581 seconds:
  431 test files passed, one skipped; 7,181 tests passed and 42 skipped. Bundle,
  typecheck and architecture checks also exited 0. The Lead read the persisted
  validation summary: all 962 input bytes and membership and all 44 frozen images
  were unchanged, with no timeout or owned-process residue. This remains a verified
  baseline, not approval of later source changes.
- Independent 6.2 Sol repair review cleared the five native findings and compatibility
  assertions, but found one Standards P2 in store.gc: every ever-claimed legacy upload
  is exempted from both terminal retention and explicit failed purge. Acknowledging
  uncertain to failed therefore cannot release its full job row. The repair review
  is not clear. The existing 6.1 Sol implementation owner is authorized to reopen only
  the minimal retention/store/schema and unavoidable migration-test consumers, restore
  the legacy cleanup contract, and retain compact anti-replay authority in the same
  database without weakening qualified receipts, prefix safety or source retention.
  That delta needs its own real SQLite regressions, frozen handoff, final gates and
  independent follow-up; no production or public-write permission was added.
- GC owner v1 freezes five changed source/test images, and candidate v3 GC combines
  45 images (manifest SHA-256
  315b423ce4d9c3b54a2c80093ae29522a7746b62da15e3d6a787a28c4fcbad9d).
  Schema 8 adds compact non-executable proc_upload_tombstones inside the same drec.db.
  GC transactionally records claimed legacy identity before removing its expired or
  explicitly purged full row. All raw non-null receipt rows remain authoritative and
  protected. Enqueue, claim, skipped/source-gone paths and migration preserve the
  identity fence without manufacturing proof. Compact markers have no automatic expiry;
  they carry no source payload or credentials and are not runnable jobs or receipts.
- The GC focused gate passed all 126 cases across five files, naturally exiting 0
  with no timeout or owned residue. The same v3 candidate then passed bundle, root
  typecheck and architecture checks. Its source/test/config membership has 963 files.
  The v3 full suite started on December 1, 2026 at 08:29:31 PST using the same single
  Vitest worker and heap limit. Final receipt/input verification and the independent
  retention re-review are pending; v2b's passing result is not reused as this delta's
  full-suite approval.
- The v3 GC full suite completed naturally with exit 0 in 307.947 seconds: 432 test
  files passed and one skipped; 7,203 tests passed and 42 skipped. The Lead read the
  final persisted summary, confirming all 963 captured input bytes/membership and
  all 45 candidate images unchanged, with no timeout or owned-process residue.
  The independent GC follow-up review remains outstanding. A separate read-only
  deployment-readiness audit is assigned to the implementation owner; it may document
  supported packaging, activation and schema-8 rollback boundaries, but cannot run
  deployment, real upload, source deletion, commits or public writes.
- The terminal Orca Worker GC follow-up is clear for the exact retention/migration
  slice: no actionable Standards or Spec P1/P2. The original full-row retention P2
  is repaired by atomic legacy compaction into permanent minimal identity markers
  in the same drec.db. Both before/after manifests match: owner five images and
  complete candidate 45 images. The reviewer found no #752 eligibility or backoff
  change and reused the exact completed gates, without running duplicate tests.
  The report is retained at .codex/t251-20261201/review-gc-owner-v1.md
  (SHA-256 4d4d83838c986bec336a40195505624d423f51f41ca49812c901066517e25a23).
- The existing implementation task's terminal deployment-boundary audit is retained
  at .codex/t251-20261201/deployment-readiness-v3.md (SHA-256
  ed3f24555d221fc53ea9752922b9a5b95b183a9abcb93d354e6c13d337e84c2e).
  It confirms concrete delivery gaps: required Web dist and supported worker
  archives are absent, and the current candidate has no real Linux process/storage
  qualification. Existing queue plus partChain settings can activate fresh native
  orders upon upgrade; null observation policy is not a no-POST switch. Production
  Compose fixes volume/container names, so a new project name alone is not isolation.
  An existing arm64-host release-builder execution-order/architecture caveat is
  static-only and remains outside this repair; no alternative packager was added.
- A local source handoff captures 1,129 tracked/non-ignored new files and the exact
  tested bundle, plus gate receipts/logs and input manifests. Archive read-back
  matches all 963 tested inputs and all 45 frozen images. Source archive SHA-256:
  bd95017e040382db2c4cd10b4c98b94f45e996f2578c53b43dab6fa0068b7048.
  It is not a worker installation archive or release. Documentation captured before
  the terminal reports is supplemented separately, without altering tested inputs.
  The existing 0.0.445-ddafdd suffix identifies base HEAD, not the uncommitted patch.
  No duplicate gates, source changes, installer/container actions, commits, public
  writes or real uploads were performed while assembling this handoff.
- Schema-8 rollback must preserve current submission facts. The old binary does not
  reject a future schema and can GC proof without tombstones. A pre-migration backup
  is only a clean rollback before newer facts exist under established quiescence;
  never blindly restore it after intent/acceptance or run a receipt-unaware binary
  against newer state. Sources and facts remain retained for manual reconciliation.

## Global constraints

- One local drec.db plus existing configs per independent deployment; never a shared
  SQLite file across hosts. Upload execution, ordering and recovery remain on the node.
- Preserve #752 eligibility, attempt budgets, backoff and explicit-rejection semantics.
- Unknown requests retain intent and source. Legacy targets without stable native member
  identity remain held. Counts, titles, archive IDs and process exit are not cleanup proof.
- Use the existing journal, transaction and expected-plan CAS on the Hub. Reject stale,
  conflicting, duplicate or unplanned receipt identities without manufacturing lineage.
- Use docker-compose.yml for production. Existing isolated development harness Compose
  is not an alternative production deployment configuration.
- Run one local Vitest invocation with one worker and 1024 MiB V8 old space. That value is
  not a hard process-RSS limit. No remote CI starts or reruns while quota is exhausted.
- Source and comments are English. Source/test commits and plan/TODO commits are separate;
  every commit includes [skip ci]. No deployment, activation or real upload in this step.

## Implementation and acceptance

- [x] Verify the actual local time, clean task branch, remote main and existing agents.
- [x] Recover prior passing test receipts instead of repeating completed gates.
- [x] Confirm Kiri's Docker CLI and daemon respond using read-only commands.
- [x] Repair Hub receipt membership and complete persisted coverage with real SQLite tests.
- [x] Select and record the independently reviewed complete node receipt design.
- [x] Wire native upload, pre-submit durability, acceptance, read-only recovery and source
  identity through the existing node queue and node-status transport.
- [x] Mirror exact node receipt revisions into the existing Hub journal; require all
  planned observations for positive finalization and guarded cleanup.
- [x] Test lost responses, checkpoint failures, delayed/empty/stale/unrelated reads,
  source replacement, receipt replay, restart with zero metadata re-POST and retention.
- [x] Run final focused tests, full suite, typecheck, architecture check and bundle on the
  exact frozen candidate; obtain independent 6.2 Sol review and fix actionable findings.
- [ ] Validate the supported deployment entry and real Linux/systemd/Docker process and
  storage isolation on the selected candidate. Do not infer this from callback mocks.
- [ ] Request the owner's explicit canary scope before production upload or activation;
  report exact node/version/branch/commit and residual limitations after actual receipts.

## Current limit

T-251 is not complete and no deployment ETA is established. The native node path and
Hub completion have passed exact-candidate final automated gates and the bounded
independent repair reviews. Supported installation artifacts and real Linux process/
storage evidence remain outstanding. Isolated packaging/staging needs a separately
bounded scope; production activation and a platform canary are separate decisions.
All sources are retained, and no production rollout, real upload, public write or
cleanup activation is authorized by these gates.

## Real VPS canary (2026-12-02, isolated node; not production)

Executed on VPS1 with the candidate bundle in an isolated data root. The production
serve, its tasks and its recordings were not touched, restarted or upgraded.

- The whole-order producer previously had no supported way to select an observation
  policy (`node-upload-dispatch.ts` pinned `null`), so the Hub could only hold such an
  order at `needs_manual`. This delta adds `hub.config.json#nodeUpload.observationPolicy`
  as an explicit opt-in; absent or invalid stays `null`, so the default no-auto-observer
  mode and every legacy path are unchanged.
- Real recording used the candidate's own recorder and two sessions of one broadcast
  (a locally stopped task was re-enabled by the master's desired state, so the node
  restarted and the pipeline clustered both sessions). Four parts were uploaded with
  actual media durations 171.46 / 169.69 / 171.46 / 121.81 s; every part is <= 180 s
  and the whole round stayed inside 30 minutes.
- Node receipts: 4/4 `done` with `submitted` + `accepted` + `observed`
  (`authenticated-member-view`) on the same account and one archive. Part 1 created
  (intent archive null); parts 2-4 appended with growing required predecessors. Each
  receipt's `transferSha256` matches the retained source file's SHA-256.
- The Hub journal mirrored all four observations and finalized the order `done` with
  the private draft reference (retained in ignored local evidence). Cleanup remained
  off and all source recordings plus stage parts were retained.
- A follow-up delta makes a stopped order with a fully enrolled, fully pinned
  qualified plan observe-only: receipts still reach the journal, but no job is
  enqueued and the ledger state never changes. It refuses observation when `attempted`
  was persisted without pinned subjects, exempts explicit `null` from the
  invalid-policy warning, documents the field in the example config, warns when
  `mode=queue` + `partChain` has no valid policy, and makes the liveness `touch`
  exclude stopped/done rows in the UPDATE predicate itself.
- Gates after both deltas: focused 105/105 across four files, full suite 433 files with
  7,224 passed and 42 skipped, typecheck, architecture and bundle exited 0 (pre-bump
  bundle SHA-256
  623a09794ec4d9e69f95000cb0e6ad110df1ec045c44cde021b2dfdf70725691). The live canary
  above ran on bundle
  a12c7a272305af75fb3c52572580b6aa97d0e2455f596e703138a2b07cf98801, before this
  stopped-order delta; the delta is local-tested only. The 0.0.446 release bundle is
  rebuilt from the committed source and recorded in the ignored evidence directory.
- Attribution: `vps1` is the hub transport id in the canary configuration; the node's
  own stable identity in the isolated root is `vps3` (`config/node.json`, recorded in
  the retained node serve log).

Not done or not proven here: production deployment/activation and target Docker or
systemd process/storage isolation. Two independent reviewer rounds covered the final
delta (first round 1 P2 + 3 P3, all repaired; second round no actionable findings). The
release-preparation version bump moves the runtime to 0.0.446; no push or deployment.

## Stability hardening (2026-12-02)

A separate stability-focused review (not feature correctness) found three P2 issues and
one P3 in the observation path. All four were repaired before the 0.0.447 release
candidate:

- **P2 pre-reservation failures:** a source digest, credential resolution or transport
  setup failure happened before the GET reservation, so it neither consumed an attempt
  nor moved `nextAt`; every reconcile tick reselected the same row and could starve
  every other part. The runner now applies a process-local 30s→15min backoff to that
  row and continues to the next due part. It clears on observation. The persisted
  receipt still owns attempt and active-time accounting; the local backoff is lost on
  restart by design.
- **P2 interrupted-observation repair:** after a restart, a failed repair write
  (for example temporary disk-full) left `activeDeadlineAt` non-null, excluded from the
  due list, with no retry until another lease acquisition. The runner now retries the
  repair while the same upload lease is held, with 30s→10min backoff, only when no
  observer is active.
- **P2 stopped-order polling:** stopped orders with a permanently held observation (or
  explicit null policy) stayed `reconciling`, so `journalSettled()` never became true
  and the master polled the node forever. The journal is now considered quiescent when
  every planned part is submitted and either held or policy-null. This is read-only:
  it does not mark the order done, authorize cleanup, or change its state.
- **P3 scan/dedup growth:** permanently held receipts were decoded on every reconcile
  tick and `partHoldAlerted` grew without a bound. Held receipts are now excluded from
  the due/settlement SQL scans with JSON1 (malformed JSON stays included and is
  filtered by the existing parser), and the in-process alert dedupe is capped at 4096.

The fix commit is `9bfd01bc` (`fix(hub,queue)`, `[skip ci]`), version `0.0.447`,
runtime `0.0.447-7e23bc`, bundle SHA-256
`25efc7203617885f0ad5cf5facceab15df24a90645e94164cb3dee2a3b7b60c4`. Full suite:
433 files passed / 1 skipped, 7,227 passed / 42 skipped; focused 211/211; typecheck,
architecture and bundle exit 0. A GPT-6.2 independence review of the fix delta closed
all four findings with no new P1/P2/P3 and confirmed no persisted-shape or wire-format
change. Both retry schedules and the dedupe cap remain process-local; a restart resets
them, while the persisted receipt remains authoritative.

Release artifacts rebuilt from the committed source: worker archives embed the same
bundle; the arm64 v7 image is
`sha256:5e32c2d001cde5047b413a5db02ff775fe5c814ee3a8c3222095ffe826d2131b`
(`0.0.447-7e23bc`). Local Docker qualification passed for worker and master (two
separately created containers each, `network none`, one schema-8 DB on a named volume,
graceful exit, zero leases, recreation persistence); the sole T-251 test allocation was
restored identically. This remains local qualification, not target-host isolation or
deployment. No push, deployment, native activation or source cleanup has occurred.
