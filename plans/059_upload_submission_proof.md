# Upload Submission Proof Safety

## Goal

Close the evidence gap around retry and source cleanup without creating a second
delivery database or changing the public upload mode values. The implementation
is tracked by issue #755 and is intentionally separate from the approved,
narrow retry policy in issue #752 / PR #754.

Task index: T-251 in TODO.md. Opus's limited review passed this design with the
nonblocking landing-verification clarification below; that clarification is now
incorporated and requires no further full design review. Design PASS is not
implementation/test/deployment PASS or activation authorization. Source references
below are static evidence, not executed reproductions or confirmed production incidents.

## Scope decision: B with safe degradation

Select **B for this candidate**: UPOS/live-pump has a transport-produced stem
frozen before metadata submission and owns this batch's P0b. Biliup receives
P0a at every application entry, but gains no per-part observation or automatic
cleanup without an attributable native part identity. Activation requires
acceptance of the retained-source/manual cost; preserving old ACK cleanup in a
protected order is not an alternative implementation of B.

- A is deferred, not proved impossible: current biliup lacks a durable
  request-bound source-P -> native remote-key mapping. Even with one writer,
  before/after filename differences/count/title do not supply the same binding
  as UPOS's frozen transport stem. Read completeness, partial success and binary
  behavior remain unproved. External writers are an additional risk shared with
  UPOS, not the unique objection to A. A may be selected later with evidence.
- C, migrating biliup to UPOS, is a separate future decision. Do not switch
  target or executor to escape accepted/unknown evidence.
- Already-deleted legacy history cannot acquire fabricated observed proof.

### Applicability matrix

| Domain | This batch | Completion/source policy |
| --- | --- | --- |
| UPOS/live-pump direct with frozen native stem | P0a + P0b | Request ACK is accepted; durable same-archive/stem membership may become observed and permit policy-controlled per-P cleanup. |
| UPOS direct via existing in-process upload-runtime adapter | P0a + P0b native identity passthrough | Direct session owns positive observation/cleanup. No current UPOS queue executor is registered; do not invent one in this batch. |
| Existing part queue/import/reconcile/cleanup | P0a rejection/containment only | Block unsafe submission/import/cleanup. reconcile-part remains shadow; positive per-P settlement and runner cleanup chaining await a separately qualified executor. |
| Biliup plain/create, append, rolling, node processor/recovery and import | P0a everywhere | No negative/count inference or new cleanup authority. Preserve sources and known ACK/archive facts; unidentifiable membership remains unknown/manual, blocking same-order successors. |
| Shared wrappers -> core/upload-call -> master-upload | Required minimal typed-receipt seam | Preserve actual proof/ref in the same journal entry regardless of deferred/count flags. This necessary 059 scope extension changes proof propagation, not PR754 retry eligibility/code/budget. |
| Existing master whole-order finalization/count policy | Not converted to P0b | Explicitly selected unprotected legacy progression/cleanup retains risks below; protected orders cannot enter it or bypass proof via count/skip. |
| Old target/reader missing proof support | No protected execution | Keep intent, owner and source; block or quarantine, never reinterpret accepted as confirmed or not-attempted. |

## Architecture

- A recovered/unresolved intent or unknown means the metadata request may have
  had a side effect. Preserve the source and do not submit again from a negative
  query, stale count or title-only match. A fresh intent written for an authorized
  first submission is not itself a recovery barrier; see Persistence ordering.
  An ordinary success response never supplies per-part membership.
- Accepted records a request-level positive acknowledgement. It is not proof
  that a particular part is visible and it never authorizes source cleanup.
- P0b observed requires positive evidence identifying the same target/account/
  archive and native part identity frozen before submission. Biliup is not
  claimed to satisfy this property in this batch.
- Unknown predecessors remain a submission barrier. Read-only observation may
  continue without occupying the shared upload slot; later edits must not use a
  stale snapshot that can overwrite accepted parts.
- Existing ledger, sidecar, live state, proc-queue and target adapters remain
  the durable fact owners. No Delivery database, cross-node lease, or queue
  migration is part of this plan.

## P0a: complete entry inventory

Every row is an implementation and fault-test requirement, including normal
execution. Missing a row blocks activation of the affected path.

| Entry and current evidence | Required replacement |
| --- | --- |
| packages/bilibili-upload/src/run-biliup.ts:86, :215, retryable-line classifier and uploadPlain | Mixed tail logs can contain an earlier transfer error plus a later metadata error. They cannot authorize line respawn. Preserve transfer retry only with positive proof of no metadata submit AND termination of the old child; otherwise hold unknown. Disable wrapper retry if its interface cannot prove the phase. |
| packages/bilibili-upload/src/run-biliup.ts:312 appendGroup; packages/bilibili-upload/src/biliup-target.ts:156 | Remove unchanged-count retry, increased-count success, proofOnly count success and unknown-as-success. No deferVerificationUntilCleanup escape. Explicit attributable ACK may remain accepted, never observed. |
| packages/bilibili-upload/src/biliup.ts:379 afterStall, :432 verifyStopped | Empty title/duration lookup or readable count cannot authorize recreation/rerun/safe-to-resubmit. A dead child proves termination, not absence of a completed POST. |
| packages/bilibili-upload/src/biliup.ts:336 count resume/append loop | Do not derive appendFrom from server count. Retain original cursor/intent and hold at unresolved P, rather than skip or resend it. |
| packages/bilibili-upload/src/upload-part.ts legacy direct call/ackSeen assignment | Legacy wrapper return or rc=0 must not produce per-P confirmed or cleanup-ready success. Keep known archive/request facts; block retry and chain completion on ambiguity, including recover/verifyStopped. |
| packages/app/src/rolling-upload.ts:709, :1333, :1356, :873 | Close negative/count recovery AND normal create/append fake confirmation. No confirmed insertion or deletion from wrapper return; unidentifiable biliup membership remains held. |
| packages/app/src/rolling-queue.ts:201; packages/proc-queue/src/store.ts:428 and :441 | Legacy confirmed/BV/done cannot create observed, advance a protected cursor or enqueue cleanup. Close old-done cleanup repair and reject previously queued unsafe cleanup too. Import provenance/hold only; retain terminal history without upgrading it. |
| packages/app/src/live-pump-queue.ts:67, :85 and early/final exit-75 handoff/receipt/restart callers | Before !confirmed/!journal/pendingIndex filtering or BV inheritance, block protected direct UPOS -> biliup/upload-part fallback for the whole order. No intent/accepted/unknown/observed or legacy lacking explicit never-attempted proof enters submission enqueue. Preserve original target/owner/generation/native key; use blocked/observe-only, not false owned/queueManaged receipts or zero-enqueue exit-75 retry loops. |
| packages/zero-upload/src/live-pump-recovery.ts:20, :53; live-pump-session-recovery.ts:131 | Even nonempty exact-title searches with zero matches are negative reads. Missing stem is not non-submission. Keep pending/original stem; never clear pending, rotate stem or resend from absence. |
| packages/zero-upload/src/studio-submit.ts:78, :90; packages/bilibili-upload/src/upos-target.ts:363; packages/upload-runtime/src/driver.ts:419, :535; packages/zero-upload/src/live-pump-session.ts:224, :245, :365 | Close normal code0 -> confirmed -> delete. Explicit code0 is request accepted only; locally assembled post-edit archive is not independent member-view proof. |

P0a is fail-closed: until accepted persistence is fully active, retain existing
intent/unknown and source, not temporary ACK-to-confirmed behavior. No relaxed
legacy default in shared wrappers to preserve availability. Pure preparation or
transfer retry requires proved pre-submit phase and stopped previous execution;
network/rate-limit tail text alone is insufficient. PR754's separately proved
single-file rejection rule remains unchanged.

### Exit-75 containment includes receipts and restart

The handoff eligibility gate runs before opening a submission batch and at every
early/final receipt/restart entry, not just at pendingIndex. Accepted may have
cleared pending and still cannot be retried through biliup. Protected direct
UPOS has no qualified queue executor in this batch, so even a never-attempted
later P cannot use this fallback; keep the protected order with its original
delivery owner. Observation/fact repair is not a new upload-part submission.

- Existing active/done/skipped queue rows and journal hit/already are historical
  facts, not evidence that the queue now owns this protected order. Do not
  manufacture owned receipts, set queueManaged or advance the submission cursor.
- An enqueueBatch exception and reversal of queueManaged do not release the
  original owner/target or authorize a direct retry. Retain original identity
  and an explicit blocked/observe-only hold; do not spin on zero-enqueue exit-75.
  Handoff callers must distinguish this receipt from unsupported/empty/owned:
  keep observation-paused/manual status when no direct executor remains, instead
  of manufacturing queue ownership or repeatedly restarting an exit-75 child.
- Alias existence, rename or a different path is not a new P/target permission.
  Alias deletion is subject to the source proof/retention gate, including this
  failure/receipt path; neither source nor alias is deleted to escape the hold.
- Tests cover accepted with pending cleared, every disposition, legacy without
  never-attempted evidence, old rows/journal hits, batch exception and early/final/
  restart receipts: zero new rows, upload subprocesses or metadata POST; no
  owner/target/generation/key change and no source/alias deletion.

### Mandatory minimum master typed-receipt seam

Removing proofOnly/count/deferred exceptions affects master non-deferred append.
This is an explicit necessary scope extension in 059, separate from PR754, not
a claim that shared hardening leaves master or its journal proof field unchanged.
Choose **typed receipts**, not a second outcome-exception protocol:

1. Shared append/biliup-target returns a request-bound rc=0 as at most accepted,
   never observed from count, regardless of deferred/countParts/plain baseline.
   Real ambiguity remains unknown, not fabricated accepted.
   Preserve the existing non-deferred legacy master append confirmAppendLanded
   protection: after rc=0, a mismatched part count or failed/unreadable landing
   read may still yield unknown landing evidence/hold and preserve source, never
   observed and never retry/resend. This is evidence-driven retention of an
   existing protection, NOT adapter-induced unknown. Keep the known request ACK/
   BV as facts even when landing verification is held. Missing countParts or a
   plain baseline does not grant cleanup from rc=0 or finalizer skip: hold this
   typed-receipt path before legacy finalization instead of granting new cleanup
   eligibility. Neither count equality nor a readable result grants per-P observed.
2. packages/core/src/upload-call.ts:43 currently returns void and accepts accepted
   only when deferred. Return structured proof/ref to every caller; accepted with
   deferred=false alone must not turn into an unknown exception; actual failed
   landing verification may hold as above without erasing ACK/BV. Preserve known create
   BV/ref as well; request-created does not mean per-P observed. Audit all callers
   so none discards receipt proof or treats any return as observed.
3. The master upload seam consumes actual proof/ref
   and saves accepted/BV on the SAME existing journal entry, including deferred=false;
   do not derive observed from input.deferred. This is not a journal redesign.
   Accepted resume skips the original POST. If receipt persistence fails, keep
   intent/known facts, only repair writes or observe; never repeat POST. Missing
   attributable ACK evidence in an old job stays unknown, not manufactured accepted.
4. Protected strict-B work holds after accepted. Explicit legacy-domain successors
   follow the isolated old-domain policy below, not new per-P authority. Preserve
   PR754's current-run explicit single-file rejection eligibility/code/attempt
   budget/backoff and legacy finalizer; no new retry permission.

Required regression cross-product: deferred true/false x countParts present/absent
x plain baseline present/absent, old jobs, append continuation/restart, lost ACK
and journal-write failure. Do not lose accepted/BV, turn it unknown by adapter
erasure, fake observed or repeat a request. Also retain original single-file
rejection-budget regression. Land this seam WITH shared-wrapper hardening; do
not deploy a broken intermediate wrapper and promise to repair master later.

## Durable proof contract and single writers

Use additive records in existing stores, not a second persistent Plan. Freeze
target/account/order/generation/local P/source fp before metadata POST/metadata
side effects; persist transport-native stem before that metadata POST. This does
not gate byte preupload: streamUpload may preupload bytes while capture is active,
before sealing or a complete source fp exists. Bind the final sealed source fp
before metadata publication, not before starting byte transfer. Preserve the
native key through the existing direct target -> driver -> session. Basename, P number, title,
BV and count do not substitute for it.

| Fact domain | Authority and writer | Binding |
| --- | --- | --- |
| Direct live source/submission | Existing live-pump-state WAL; session/checkpoint writer serializing observation callbacks | Target/account; order/session and generation; local P, sealed source fp, native stem; submit intent, ACK/ref and observation. |
| Queue-owned legacy execution/submission | Existing proc_jobs state/targetState/part ctx; runner under existing lease | Preserve original job/order generation and known facts; reject unsafe replay/cleanup. No positive UPOS per-P observation or cleanup producer exists here yet. |
| Legacy rolling source/intent | Existing sidecar writer until existing handoff completes | Local source/part/archive facts and unresolved provenance. No synthesized biliup native key. |
| Master control/order ownership | Existing master ledger/journal writer | Existing owner/order/target-account binding remains irreducible; remote execution does not replace it. No new master per-P certificate here. |

Required additive P0b semantics: proof contract version; disposition
intent/accepted/observed/unknown; native part key; known archive ref; acceptedAt
for explicit attributable ACK; observedAt and positive membership evidence bound
to archive/key; observation attempts/consumedActiveMs/nextAt/budget/deadline. Reuse existing identity/fp
fields. Direct live-session observation produces these new positive facts, not
a hypothetical UPOS queue executor. Account identity is stable and public-safe,
not cookie contents. Validate
cross-field bindings; missing/conflicting data fails closed. Node numeric job
generation is not master UUID/runId; retry/restart must not mint either to erase
unknown evidence.

Accepted never becomes not-attempted when membership is absent or observation
expires. A request ACK lacking attributable P mapping can remain an ACK fact
while membership is unknown. Lost ACK remains unknown until an independent
exact-P positive observation binds it. Legacy confirmed/BV/done fills no gaps.

### Persistence ordering

1. For a new order/new P with no prior unresolved submission and all applicable
   predecessor/mustContain gates satisfied, persist its source identity and fresh
   intent, then issue exactly one first metadata POST in that authorized execution.
   The just-written intent does not block its own first POST. Persistence failure
   means zero metadata POST, not a ban on earlier byte preupload. Serialize reentry
   through the existing owner/executor. A crash/recovery seeing that intent treats
   it as ambiguous, even if the crash may have preceded the POST: no replay from
   intent alone. A new attempt requires durable, attributable explicit proof of
   non-submission and eligibility under the existing approved retry policy; preserve
   attempt history, and never replace such proof with a negative query or count.
2. On explicit ACK, durably retain archive ref and accepted before returning
   success. If that write fails, existing intent still blocks replay: preserve
   source, alert and retry only the write/read observation, never the POST.
3. Persist observed in the authority, then synchronize required live sidecar/
   journal projections before cleanup. Cross-store writes are not atomic:
   restart repairs projections from durable facts, holding cleanup throughout.
4. upload-part sidecar failure cannot merely alert and return cleanup-ready
   success. In-memory confirmed after failed session persist is not authority;
   later sweeps/restarts reload and validate durable proof before deletion.
5. Existing queue transactions/lease reject unproved cleanup and preserve holds.
   Positive queue settlement/cleanup chaining is deferred until there is a
   qualified executor. Queue errors never authorize direct fallback/rePOST.
6. Exit-75 cannot transfer protected UPOS after accepted clears pending. Its
   original delivery owner retains discovery/observation/alert responsibility;
   rollover/archival cannot erase that obligation or generate a replacement draft.

## P0b: persistent observer and same-archive barrier

packages/processors/src/reconcile-part.ts:14, :76, :112 currently uses archive/
title/duration and can map yes to done or no to pending. It is **not a per-P
observer**. Current registration/upload-part is biliup-only: no qualified UPOS
queue executor exists to feed positive settlement. Keep reconcile-part shadow,
do not enable old settle/allowResend for protected work, and defer positive
queue-native settlement/runner cleanup chaining. This batch closes rejection/
containment bypasses only there. Direct UPOS reuses its live-session observer.

- Input: exact target/account/archive, original order generation, native stem,
  local P/source fp. If create lost its archive ref, discovery yields candidates
  only; require unambiguous same-account archive binding plus exact stem
  membership. No reliable locator means manual hold, not recreation.
- Only a real member-view response containing the bound key may settle observed.
  Title/duration yes, count, POST-local archive object or observation-job done
  cannot settle delivery or advance the same-order cursor.
- Negative/error/timeout retains accepted/unknown, original stem and barriers;
  never not-submitted/resend. Unknown -> observed needs the same exact binding.
- Direct observation runs only while the original session executor is alive,
  never holding shared UploadSlot/account submit gate. Reuse existing pump
  wake/tick/checkpoint writer, not another queue/daemon. Persist due
  work before returning accepted. Restart scans that owner's unresolved durable
  parts and resumes due observations, never submission.
  Persist due/attempts/budget/deadline before yielding/stopping; a crash resumes
  from the last durable checkpoint. With no live executor expose observation-paused;
  no background progress is promised. Capture end alone is
  not delivery done. Rollover treats accepted/unknown as unresolved: hold the
  original state, or retain its locator/lineage and original-owner responsibility
  for discovery/observation/alert. If existing recovery cannot observe an archived
  state, retain sources/manual hold, not discard it or create a replacement draft.
- Candidate bounded read policy: 5s, 15s, 30s then at most once per 60s with
  jitter; stop at 1,440 actual query attempts or 24h of ACTIVE observer time,
  whichever first. Persist consumed active time/attempts and selected due/deadline.
  Candidate active time includes scheduled waits while that observer is running,
  not just HTTP request duration; its persisted budget is not an intent-age expiry.
  Pause/offline/no-executor intervals do not consume active time; do not charge
  an uncheckpointed crash gap as active. Resume of non-exhausted work performs
  a due read regardless of wall age, so 24h without an executor cannot cause
  immediate zero-query budget exhaustion. Previously exhausted budgets do not
  reset. These are candidate values/accounting rules, NOT owner-approved SLA or
  activation defaults. Explicit owner budget selection, including pause/resume
  accounting, is required; no implicit extension/reset or new POST is authorized.
  Exhaustion only preserves evidence/source and keeps the submission/cleanup barriers in a
  visible manual hold; it NEVER authorizes resend or cleanup. No automatic budget
  reset. Tests inject time. This budget is separate from PR754's retry budget.

### UPOS mustContain before every whole-list edit

Implement at studio-submit.ts:90 and pass through the existing direct UPOS
target/driver/session, not a call-site convention or invented queue executor.

1. Load all durable accepted/observed native identities for that archive and its
   pinned order lineage, including inherited sessions and earlier P whose source
   was deleted. Keep each member's original generation binding: a current-session
   filter must not drop an inherited accepted prefix. Missing lineage/provenance
   blocks edit. This is mustContain; negative reads never shrink it.
2. Fetch a real snapshot for the exact archive/account. It must contain EVERY
   mustContain identity. Empty/stale/failed read, or a same-stem hit with missing
   predecessors, means zero edit POST. Do not reconstruct from local ACK lists.
3. Preserve the snapshot's existing members in the next edit. Unknown P is an
   absolute metadata barrier until exact-P proof settles it. Accepted predecessors
   also wait for a real snapshot containing them; no pending/cursor bypass.
4. Release submission resources while waiting; revalidate durable prefix and
   real snapshot within existing submission serialization before POST. Other
   archives, recording and byte preparation may proceed; later same-archive
   metadata cannot bypass unknown or accepted-but-unseen predecessors.

Assumption: one application-controlled active metadata writer per archive under
existing ownership. No server CAS or strong cross-node fence is added. External
concurrent edits can race GET -> POST; this batch cannot promise protection from
that race. Missing mustContain later is a visible conflict, not permission to
erase historic proof. Before S3, preupload/recovery can still block capture and
continued spooling requires available disk. Alert on held delivery/retained-source
growth; do not promise unlimited spooling or reservation.

## Direct cleanup proof gate and queue containment

Use the existing durable versioned proof contract, not another cleanup queue. Direct cleanup requires
durable observed bound to target/account/archive/order generation/local P/native
key/source fp, then existing sealed/complete/retention/lease/final-verification
checks. Proof grants eligibility only and does not override existing stop.
Unidentifiable biliup fails this gate even after rc=0.

- packages/processors/src/cleanup-part.ts:47 currently accepts v1/BV/fp. Both
  validate and run reject protected queue cleanup in this batch: no qualified
  executor produces its per-P proof. Reject old queued v1/BV-only work too; never
  upgrade it to v2. Positive cleanup-part v2 is reserved for the future qualified
  queue executor, not implemented or activated here. Deployment gates remain
  necessary because old readers can still consume sidecars/v1 work.
- packages/proc-queue/src/runner.ts:700 cannot chain from confirmed/BV/fp alone.
  Reject protected positive cleanup chaining, including repair/import/retry,
  rather than implementing a new positive settlement transaction without a
  qualified producer. Positive v2 queue chain production is deferred. Direct
  session positive cleanup remains in scope with its own durable proof gate.
- Close rolling-queue.ts:201 import and proc-queue/src/store.ts:441 old-done
  repair; legacy done neither bypasses proof nor settles a protected cursor.
- Gate rolling-upload normal delete, confirmed sweep, inherited sidecar and
  legacy imports; old confirmed[] grants no fresh cleanup authority.
- Gate live-pump-session direct delete/sweep/recovery, app/live-pump-queue.ts
  confirmed/journal-already shortcuts, and every direct rmSync/unlink that can
  remove a protected video's last source. Journal already proves handoff history,
  not membership or permission to resubmit.
- Inventory orchestrator finalization/handoff cleanup callers during implementation:
  protected orders cannot reach final source deletion through count/skip/done.
  Unknown protection/provenance cannot be classified legacy to permit deletion.
  Temp cleanup which cannot remove the last source stays separate.

B therefore preserves sources for **all newly protected biliup orders**, holding
all automatic same-order metadata successors after the first accepted request
when native P identity is unavailable. This is not merely reduced throughput:
node merge+danmu/livechat, rolling/part queue, upload-part chains and whole-order
append can all stop after P1/first metadata ACK. Even single-P work cannot
automatically settle delivery/delete its only source. Manual per-step handling
and all-source retention may be needed; manual resubmission is not authorized
by this plan. Pause old biliup source cleanup at activation;
quarantine unproved legacy jobs instead of backfilling deletion. Expose held
source bytes/reason. Operators may obtain independent evidence or follow a
separately authorized manual procedure; no deletion/force is authorized here.
Disk growth and increased manual intervention are explicit availability costs.

Batch 1 standalone can similarly stop UPOS after its first metadata ACK until
Batch 3 supplies direct native observation/completion. Do not deploy containment
as availability-neutral. Activation choices are combined reviewed Batches 1–3,
or an explicit maintenance/paused window accepting holds between Batch 1 and 3.
Owner must select the combination/window before activation.

For affected paths the product options are strict B with per-step manual holds/
all-source retention, pause the path, or separately approve routing entirely NEW,
NEVER-ATTEMPTED orders to the master legacy domain with its original count/skip
risks. This is not automatic hub-rule/deployment authority. Existing protected
intent/accepted/unknown orders never change domain/owner/target/generation as an
escape. ACK + member-view progress while preserving all biliup sources is only
a future unproved option, not a third B variant: source retention reduces local
irrecoverable loss but does not prove no duplicate/missing remote P. Request-bound
native-key mapping, prefix safety and binary single-submit behavior would need
proof/separate approval; count/title/delta does not relax this batch's barriers.

## Rollout, mixed versions and rollback

This adds compatibility mechanisms, not just optional fields. An old reader can
ignore fields and resend/delete. Gates below must actually run before activation.

1. **Inventory/pause:** identify owners, sidecars, unresolved intents, queue and
   pending cleanup. Through existing operational procedures stop/drain submitters
   AND cleanup consumers; verify old processes exited before sharing roots with
   new writers. A flag cannot fence an old live process. Inventory does not
   authorize changing live orders or deleting sources.
2. **Expand:** deploy proof-aware readers, target passthrough, protected queue
   cleanup rejection and version checks with protected writes disabled. Existing worker capability
   checks must reject incompatible protected work; this adds no UPOS queue
   executor. Extend scripts/install-worker.sh:283 and scripts/deploy-precheck.sh /
   scripts/deploy-precheck.py with an INDEPENDENT proof-record compatibility gate,
   checking actual mounted data roots/persistent stores before replacement/start.
   Current busy checking is not this gate: API ECONNREFUSED is treated idle and
   stopped services can still have accepted records; --force can bypass busy.
   With protected records, incompatible/unknown reader versions must be refused
   even when idle/stopped; unreadable/unknown inventory requires pause/isolation.
   Busy --force does not override the proof gate. This is required new work in
   existing mechanisms, not a claim those scripts already implement it.
   Shared-root direct writers require verified quiescence and
   single upgraded writer; a version field is not an old-binary fence. This is
   new compatibility work, not a new DB/queue/distributed lease.
3. **Normalize safely:** retain old confirmed/done facts with legacy/unknown
   provenance; do not upgrade them. Block unsafe old cleanup at execution, not
   merely enqueue. Already-deleted history stays explicit. Keep master legacy
   orders separate; ambiguous routing is held.
4. **Activate:** only after P0a and every cleanup gate passes AND an explicit
   owner observation-budget decision is recorded, enable UPOS P0b on eligible
   owners. Persist protection/version before metadata POST/metadata side effects.
   This does not require delaying byte preupload until source sealing. Lost enqueue
   ACK queries/reuses same job/owner, never timeout theft, target swap or generation
   replacement. Master ledger order binding survives node unreachability.
   Also require the explicit Batch 1–3 activation combination/maintenance-window
   decision, including first-ACK-stop consequences for both biliup and UPOS.
5. **Contract later:** retire compatibility only after inventory proves no
   incompatible consumer or accessible unresolved protected work remains. No
   destructive migration is required by this plan.

Rollback is pause-first: stop new submission/cleanup and retain durable records
and source. Repair/resume with proof-aware binaries. Accepted/unknown/unresolved
intent cannot downgrade, and a flag rollback cannot return them to legacy direct
or rolling execution. If old binaries must serve unrelated clean orders, enforce
isolation/quarantine of protected roots/orders; otherwise rollback is blocked.
No adapter may translate accepted to confirmed or pending, clear protection, or
release ownership on timeout.
Managed installer/precheck refusal is not an absolute fence: old scripts,
manual Docker starts and directly launched old binaries are not mechanically
controlled by these new checks. They require verified no-old-process and actual
operational isolation of protected roots/orders. If that prerequisite cannot be
enforced, protected activation/rollback is blocked; no distributed fence is claimed.

## Master exception and remaining risks

PR754 remains the current-run, durably proved single-file rate-limit rejection
policy with unchanged eligibility/code/attempt budget/backoff. Unlike earlier
drafts, 059 DOES change the minimum core/upload-call/master-upload typed receipt
propagation and existing journal entry's actual proof/ref assignment above, not
the journal architecture. This separate 059 change must not be mixed into PR754.
The whole-order finalizer remains legacy; request/count facts never become per-P
certificates. Accepted legacy continuation follows only its explicitly selected
old-domain policy, not protected strict-B semantics.

packages/orchestrator/src/verify.ts:120, :154, :331 allows legacy finalization
when count is skipped (missing count reader/baseline) or count matches. Equal
counts cannot identify this P or exclude replacement/unrelated members. Explicitly
legacy unprotected master orders retain that static risk and are **outside 059's
per-P cleanup guarantee**. If keeping that policy is not accepted, pause that
domain rather than claim it fixed. Protected orders must hold final cleanup
without proof; handoff/master finalization/format cleanup cannot strip protection.

Static inspection does not establish a real target visibility bound, complete
member-view consistency, exclusion of external writers or binary-internal biliup
retry behavior. Application P0a does not prove control of unobservable external
binary retries: if safe single-submit behavior cannot be established, protected
biliup execution remains disabled.

## Delivery order

- [ ] P0a: remove negative/count-based retry and fake-confirmation paths from
  every inventory row, including ordinary calls, recovery and old imports.
- [ ] Land typed core/upload-call/master-upload actual proof/ref preservation
  with shared-wrapper hardening; preserve PR754 rejection policy/budget unchanged.
- [ ] Install proof-aware readers, cleanup rejection and compatibility gates
  before activating protected writers; preserve PR754's narrow exception.
- [ ] P0b: UPOS/live-pump native key passthrough, persistent accepted/observed,
  restartable observer and mustContain; biliup stays P0a plus source hold.
- [ ] Gate protected queue cleanup REJECTION and every protected deletion/replay sink,
  including legacy done/ACK/journal, exit-75 receipts and failed sidecar writes.
  Direct UPOS positive cleanup is in scope; positive queue settlement/chaining
  remains deferred until a separately qualified executor exists.
- [ ] Add fault tests for lost responses, stale/empty reads, unrelated part
  count changes, restart, mixed versions and rejection of protected queue cleanup
  chaining; no positive queue-settlement work is included.
- [x] Limited Opus design review PASS; nonblocking landing-verification text
  incorporated without another full review. Lead implements only after required
  approval; this checkbox grants no implementation/test/activation approval.
- [ ] Run repository implementation validation gates before closing #755.

### Reviewable batches and activation gates

| Batch | Change / not changed | Gate | Rollback |
| --- | --- | --- | --- |
| 1 P0a containment | Complete entry/exit-75 receipt inventory and minimal master receipt seam; source/cursor holds and unsafe cleanup rejection. No P0b activation. | Per-entry/core-master regressions. Standalone can stop biliup AND UPOS after first ACK: require approved paused window or combined 1–3 activation. No positive queue executor. | Pause, never restore unsafe replay/cleanup for unresolved intent. |
| 2 Expand | Direct proof readers/native key/persistent accepted/session observer; queue rejection only. Protected positive flow disabled. | Durable write recovery, independent managed proof-version refusal and verified local quiescence/isolation. | Disable new activation; keep proof-aware readers for protected work. |
| 3 P0b activation | DIRECT UPOS/live-pump only: mustContain and session observation/cleanup. Queue positive settlement/chaining stays deferred. | Fault/restart/slot/repository gates, explicit strict-B/pause/new-master-legacy choice, activation combination/window AND owner observation-budget decision; 1,440 queries/24 active hours is not a default. | Pause; no accepted/unknown downgrade or owner/target/generation swap. |
| 4 Optional contract | Remove compatibility only after no incompatible consumers/access to unresolved protected work. | Inventory and separate review. | Keep proof/source, no destructive back-conversion. |

Dependency-ordered batches are not permission to deploy a half-wired accepted
producer. Any narrower activation remains fail-closed.

## Acceptance matrix: future implementation tests

| Scenario | Required result |
| --- | --- |
| New order/new P, no unresolved predecessor, fresh intent persisted | Exactly one first metadata POST is permitted after other gates pass. Fresh intent does not self-block. Crash/reentry with persisted intent is ambiguous and cannot replay without durable attributable non-submission proof and approved retry eligibility. Byte preupload may start before sealing/full source fp. |
| Each P0a entry: committed POST/response lost, stale/empty/failed reads, restart | Cumulative metadata POST stays one; original intent/stem/source remains. No false confirmation, cleanup, new generation or wrong cursor. Exercise actual callers, not only shared helper. |
| Mixed transfer/submit tail; stall; count resume; unrelated P same count or +1; partial batch | No respawn, skip or append from log/count/title inference. Only proved pre-submit transfer with stopped child retains transfer retry. |
| code0 ACK with absent membership/read failure | Persist accepted/ref, no repost/delete; release shared slot and resume observation across restart. Missing native identity means unknown/hold. |
| Protected direct UPOS accepted not yet visible/pending cleared, all proof dispositions, unproved legacy; early/final exit-75 and restart | Zero new submission rows, upload subprocesses or metadata POST. Original target/owner/generation/key retained. blocked/observe-only, not false queue-owned/queueManaged receipt or infinite exit-75 loop; no source/alias deletion. |
| Exit-75 with old active/done/skipped rows, journal already/hit, enqueueBatch exception/queueManaged rollback, alias exists/renamed | None authorizes ownership transfer, replay or deletion. Fact repair/observation stays with original direct owner; no upload-part fallback or false cursor settlement. |
| Master deferred true/false x countParts present/absent x plain baseline present/absent; old jobs, append resume, ACK loss/journal failure | Actual structured ACK/accepted/BV facts retained through core adapter and same master journal entry. No adapter-induced unknown, false observed or repeated POST. Specifically deferred=false + rc=0 then landing-count mismatch or read failure yields hold/source retention, no resend and non-observed; this evidence-driven unknown is not adapter erasure. Missing countParts/plain baseline cannot obtain cleanup from rc=0/skip. Retain original PR754 single-file rejection-code/attempt-budget tests. |
| Protected multi-request biliup: node merge+danmu/livechat, rolling/part queue, whole-order; single-P; UPOS Batch 1 only | First accepted without native proof holds all successors and all source cleanup; single-P cannot auto-settle/delete either. Visible first-request hold/manual burden; UPOS positive flow starts only with Batch 3, not queue fallback. |
| Exact archive/stem positive, then authority/projection failure | No cleanup until required durable facts agree. Retry observation/writes only. Later persisted proof permits only that P's policy-controlled cleanup. |
| Old title/duration yes; observation no/error/timeout/budget end | No observed, resend, cleanup or cursor advance. Activation without explicit owner budget decision is rejected; candidate values are not defaults. Persist selected backoff/deadline; exhaustion preserves evidence/source/barriers in manual hold. Observation-job done is not delivery done. |
| Session exits at close/off-window, crashes, rolls over/archives, no executor for >24 wall hours; restart and budget boundary | observation-paused and durable locator/lineage/due/attempts/budget remain under original owner. No wall-age-only zero-read exhaustion for a non-exhausted active-time candidate; no unapproved reset/extension, replacement draft or background progress claim. If archived continuation unsupported, preserve sources/manual alert. |
| Snapshot missing accepted/observed predecessor even with current stem already present | Zero edit POST; stale reads never shrink mustContain. Valid snapshot preserves all members; unknown still blocks. |
| Slow observation alongside other archives/capture | No shared UploadSlot/account submission gate occupied by observation. Other archives continue. Pre-S3 capture blocking and finite spool capacity remain explicit. |
| Old done import/cleanup repair, v1 cleanup, journal already, sweeps/inherited/direct delete | Reject all protected queue cleanup/settlement in current B; direct source/alias deletion requires exact durable proof. Unproved biliup retained even after flag rollback. |
| Crash after ACK/before accepted persistence; observed before projection; sidecar/journal write failure; before/after cleanup transaction | Durable intent prevents repost. Repair only missing facts/projections; in-memory confirmed or old done cannot delete. No fabricated history. |
| Mixed old readers/workers/capabilities, old local process alive, lost dispatch ACK, node offline/master restart | Activation rejected or quarantine; same owner/job/generation retained. Verify actual consumer rejection and no fallback, not merely version-field presence. |
| Managed incompatible downgrade with idle/offline/stopped API, unreadable store or --force | Independent actual-root proof inventory gate refuses replacement/start or requires pause/isolation, regardless of busy override. Old-script/manual-Docker/old-binary bypass has explicit operational isolation prerequisites, not a claimed strong fence. |
| Protected work with reconcile-part title yes or old queue done | Remains shadow/held, never positive per-P settlement, upload-part enqueue or runner cleanup chaining; no current UPOS queue executor is assumed. |
| Protected order reaches master count-equal/skipped verifier | No per-P certificate or final cleanup bypass. Legacy master fixtures keep explicit excluded semantics, not a global safety claim. |

Primary existing test locations: test/upload/biliup.test.ts,
test/upload/biliup-append.test.ts, test/processors/biliup-stall.test.ts,
test/processors/biliup.test.ts, packages/bilibili-upload/src/biliup-target.test.ts,
packages/app/src/rolling-upload.test.ts, packages/app/src/rolling-queue.test.ts,
test/processors/reconcile-part.test.ts, test/processors/cleanup-part.test.ts,
packages/app/src/live-pump-queue.test.ts, packages/zero-upload/src/live-pump.test.ts,
packages/zero-upload/src/live-pump-submitter.test.ts and existing proc-queue store/
runner rejection suites. Positive queue observed settlement/chaining tests are
future work with a qualified executor, not a claimed reachable flow here. Add
core upload-call/master-upload and installer/deploy-precheck compatibility tests
in the core and orchestrator upload suites,
test/scripts/install-worker-busy.test.ts and test/scripts/deploy-precheck.test.ts.
Extend DIRECT upload-runtime/UPOS/harness seams for key passthrough and
cross-layer faults. Fake lag tests do not prove real target consistency bounds.

Implementation validation: targeted tests first, then pnpm test, pnpm typecheck,
the repository architecture gate, pnpm bundle for runtime changes and applicable
affected builds. Respect machine test concurrency limits. This plan revision
runs no tests and changes no runtime files.

## Decisions and blockers

- Select strict B with first-accepted stops/per-step manual handling/all-source
  retention, pause affected paths, or separately approve routing wholly NEW,
  NEVER-ATTEMPTED work to master legacy with its risks. No option is already
  approved; none authorizes hub/deploy changes or protected-order relabeling.
- Explicitly decide whether to continue or pause the EXISTING master legacy risk
  domain described above. It has not been approved by default; selecting routing
  for entirely new work is a separate decision and does not authorize continued
  legacy risk, rc=0/skip cleanup on held receipts, or protected-order downgrade.
- Select combined Batch 1–3 activation or an explicit maintenance/paused window;
  Batch 1 alone may hold UPOS after its first metadata ACK too.
- Explicitly select the observation budget before activation. The candidate
  1,440 actual queries/24 active observer hours and pause/resume accounting are
  not approved SLA/defaults and cannot activate implicitly;
  exhaustion never grants resend/cleanup. This is not PR754's retry-budget decision.
- Before activation, native identity passthrough, durable observation/projection
  ordering, core/master typed receipts, all exit-75 receipt/restart gates and actual
  managed proof-version refusal/manual isolation must be implemented/tested.
  Design review is complete subject to this incorporated clarification; future
  implementation review/tests and required approvals remain engineering gates,
  not permission to implement or activate from design PASS alone.
- PR754's retry budget and S3's disk-bound capture policy remain separate owner
  decisions, not extensions of this batch. No strong stop guarantee is implied.

## Implementation checkpoints

### 2026-11-28: direct-flow increment, not activation approval

- The first code increment separates streamed metadata acceptance from an exact
  native-part observation in the existing runtime and live-session state.
- Unknown and accepted direct submissions keep their original intent, archive
  identity and source. A negative read does not authorize another metadata POST.
- Protected direct work cannot fall back to the legacy queue or its confirmation
  journal. Direct cleanup reloads persisted proof and rejects unreadable state.
- The increment includes restart, wrong-archive, stale-read and checkpoint-write
  failure regressions. Code checkpoint bc0f3880 is pushed to the task branch.
- Validation at that checkpoint: 41 peripheral tests, typecheck, architecture
  generation check and bundle passed. The earlier full suite reported 5,716
  passed, 28 failed and 42 skipped; its related fixtures were then repaired.
  The updated full-suite gate remains open, so this is not a green delivery.
- Self-review fixes include wrong-archive native-key attribution, preventing
  an acknowledged request from retrying after a checkpoint write failure, and
  detecting recovery iterations that make no durable progress. Test fakes now
  model independent native-member reads instead of treating ACKs as observation.
- This is not completion of P0a/P0b. Whole-order and rolling containment, the
  core/master typed-receipt seam, qualified source/owner binding, durable
  nonblocking observation and mixed-version activation gates remain required.
- Every verified increment is committed and pushed to the task branch. A push
  is neither a release nor permission to deploy or activate protected delivery.

### 2026-11-28: source and append-prefix checkpoint, runtime gates pending

- Code checkpoint f51b3926 is pushed to the task branch; it is not a green
  delivery, activation candidate, release or deployment.
- Source size, mtime, device and inode are frozen in the existing intent before
  metadata publication and copied through accepted/recovered state. Cleanup
  retains missing-fingerprint history, changed files, substituted symlinks and
  incomplete/open spools. These stat facts are not a content hash or an atomic
  defense against adversarial concurrent filesystem mutation.
- Streamed append carries the union of inherited session keys and the durable
  driver prefix. The target checks every required predecessor in the actual
  member snapshot before both edit and idempotent success. Missing native
  provenance holds the order instead of overwriting a stale prefix.
- Self-review also found that unreadable state could previously be archived and
  replaced with a fresh submission. Unreadable/future-version state now refuses
  rollover; missing archive identity and cross-part native-key reuse also hold.
- Independent narrow static review found no P0/P1 in this increment. Typecheck,
  architecture, bundle, privacy and diff checks passed. Added QA regressions are
  frozen, but have not run: the shared machine test window is still reserved.
  The preceding pump run was 265 passed / 2 failed before these fixture and
  safety changes. The preceding full-suite failure is not superseded by a green
  result. Neither report may be relabeled as validation of this checkpoint.
- Rechecked the remote baseline: main remains e4569d33; prerequisite PR #754 is
  open at eeb2caf9 and its master-upload journal does not exist on main yet. The
  minimum typed master receipt seam must be integrated on that dependency, not
  implemented against a nonexistent journal or substituted with another store.
- Remaining work still includes complete account/owner/generation/source
  qualification, the durable nonblocking observer, whole-order/rolling/queue
  containment, compatibility/activation gates and the repository runtime gates.
  Existing owner decisions and deployment restrictions are unchanged.

### 2026-11-28: direct recovery checkpoint, full runtime gate passed

- Code checkpoint d18f6fe8 and its two preceding code increments are pushed.
  This supersedes the pending runtime results above for this direct-flow slice;
  it is not T-251 completion, a release, deployment or activation approval.
- Self-review and runtime regression found that an adopted, validated orphan
  could retain an open seal after recovery and therefore never become eligible
  for proof-gated cleanup. Recovery now persists an explicit seal only after
  successful preparation and the abort check, before metadata publication. A
  failed durable write stops publication and preserves the source; failed or
  aborted preparation never promotes the row.
- Four focused regressions cover seal-before-publication ordering, checkpoint
  write failure, failed preparation and stop during preparation. The existing
  real SIGKILL recovery test also asserts the durable seal and retains its
  original WAL and source-deletion checks.
- Test fixtures now bind native keys to their requests and retain remote archive
  history across local restarts. Signal tests wait for installed handlers rather
  than a fixed startup delay. Identity-recovery tests qualify their observed
  prefix and assert the actual GET-only lookup endpoints; the legacy-prefix hold
  and duplicate-native-key negative regressions remain in place. The streamed
  append contract explicitly asserts its required native predecessor.
- On d18f6fe8, the full runtime suite passed: 5,770 passed, 0 failed, 42 existing
  skips across 389 test files, exit 0 without timeout (407.3 seconds). The focused
  contract gate passed 13/13. Typecheck, architecture, bundle, privacy and diff
  checks passed. The ignored bundle was rebuilt without changing version 0.0.408.
- Independent narrow static review found no P0/P1 in the recovery slice; it does
  not certify the unimplemented account/owner binding, observer or whole-order
  scope. Prior failing reports remain historical failures, not green evidence.
- The remote prerequisite is unchanged: main e4569d33 has no PR #754 journal;
  PR #754 remains open at eeb2caf9. The typed core/master receipt must use that
  existing journal, without adding a second store or changing its retry policy.
- Complete identity qualification, durable nonblocking observation, whole-order/
  rolling/queue containment, compatibility and activation gates remain open.
  No full-feature checkbox is completed by this runtime checkpoint. No real
  upload, merge, deployment, release or activation was performed.

### 2026-11-28: protected handoff receipts, runtime gates pending

- Source checkpoint 6e0a4875 is pushed and remote-verified. This is an incremental
  development checkpoint, not a green delivery or activation candidate.
- Protected queue handoff returns an explicit blocked reason before credentials,
  journal filtering or queue access, including all-observed orders with no new
  rows. The classifier preserves that hold ahead of errors and historical counts.
- Early handoff rejects an unqualified owned callback locally. Final handoff
  reports failure and observation-paused detail before any success receipt/ledger
  update; blocked work returns manual failure rather than exit-75 retry. A blocked
  receipt is retained only within the current lifecycle; transient retryable
  errors are not cached. This is not a durable observer or an execution fence.
- Review found that sharing the legacy full-spool branch still called recovery
  and could mutate proof or delete the retained source. A distinct protected hold
  now skips recovery, cleanup, dropping and revalidation of old rows while leaving
  capture-only recording possible. No-spool restart returns manual failure without
  claiming queue ownership. Capture also reserves pending-only part indexes.
- Separate QA added 21 expanded fault cases and strengthened two existing cases.
  Coverage includes accepted without pending, intent, observed, later protected P,
  historical queue/journal facts, source aliases, early/final receipts, stale owned
  adapters, both spool modes and pending-only index reservation. These tests are
  frozen but NOT executed: the shared Vitest window has not been handed over.
- Root typecheck, separate typecheck for the affected integration tests, architecture,
  supported source-quality metrics and whitespace checks passed. Independent narrow
  static review passed after the recovery bypass was corrected. None of this
  supersedes runtime validation; the earlier 5,770/0/42 applies only to d18f6fe8.
- Old no-proof and replay/cleanup containment remain incomplete, as do qualified
  ownership, durable nonblocking observation, rolling/whole-order containment,
  mixed-version gates and the master typed-receipt dependency. No full-feature
  checkbox or issue is closed. No real upload, merge, deployment or release.

### 2026-11-28: cleanup consumer containment and full runtime checkpoint

- Source checkpoint c6b8188b is pushed and remote-verified, version 0.0.409.
  This completes one incremental containment slice, not T-251 or activation.
- Persisted cleanup consumers remain registered, but valid legacy contexts now
  fail visibly before existence, fingerprint, lease or unlink callbacks. A BV
  and source fingerprint are not native per-P observation. Automatic retries
  are disabled; recovery of an old running row returns uncertain, not rerun or
  done. Sources, aliases, context and historical archive facts are retained.
- No positive v2 cleanup executor, observation producer, queue or store was
  invented. Existing public factory/dependency shape and invalid-context/root
  checks remain compatible. This does not close other direct cleanup exits.
- QA added real SQLite reopen/pending and expired-lease/running regressions;
  both assert retained hardlinks, unchanged context/archive facts, one visible
  hold and no automatic retries. Direct cleanup cases cover absent/replaced
  sources, aliases, lost leases, repeated calls and unsupported versions.
- Self-review/runtime validation found an obsolete architecture inventory still
  requiring the three removed cleanup deletion calls. The correction removes
  only those pins, preserves both scan directories, the deletion matcher and
  global missing/unmatched checks, and independently requires zero cleanup
  deletion calls AND zero cleanup whitelist entries. The other three legacy
  deletion anchors remain unchanged. Independent narrow static review passed
  both the consumer change and this non-weakening guard correction.
- The previously pending protected handoff/startup regression passed 316/316
  across six files. The final combined cleanup/runner/deletion/layering gate
  passed 96/96 across four files, without timeout or owned-process remnants.
- Full-v6 passed 5,796 tests, 0 failed and 42 existing skips across 390 files,
  exit 0 without timeout in 452.305 seconds, with zero owned-process remnants.
  Full-v5 remains a historical failed run; its obsolete deletion-inventory
  failure is not retrospectively green. Root and expanded integration-test
  typechecks, architecture, whitespace and branch privacy checks passed. The
  ignored bundle was rebuilt from this source as 0.0.409-03b907, not force-added.
- A bounded read-only follow-up mapped the next coherent slice: quarantine
  legacy no-proof live-pump import, persisted executor/confirmation, checkpoint
  and startup-marker shortcuts. Generic old-done repair and rolling/cursor
  containment remain separate unfinished paths; scheduler fairness timestamps
  are not delivery proof. Development follows the approved containment design;
  pausing/retained-source availability costs still require activation approval.
- PR #754 remains open at eeb2caf9; main e4569d33 still lacks its existing
  journal. The required typed master receipt seam must use that journal without
  creating a second store or changing #752 retry eligibility/budget/policy.
- Complete identity qualification, durable nonblocking observation, whole-order/
  rolling/replay containment, compatibility and activation gates remain open.
  No full-feature checkbox or issue is closed. No real upload, merge, deployment,
  release or activation was performed.

### 2026-11-28: legacy live-pump containment and corrected runtime checkpoint

- Source checkpoints 31745dc0 and da7d0691 are pushed and remote-verified;
  the latter is version 0.0.411. This is another development increment, not
  completion, deployment, release or activation permission.
- Every readable legacy live-pump queue handoff is blocked before credentials,
  confirmation journals, old queue rows or ownership shortcuts. Persisted and
  direct live-pump upload-part entry points refuse execution before effects.
  ACK/journal confirmation and checkpoint merging no longer invent native
  observation, clear pending intent or transfer ownership.
- Startup and checkpoints share the native-unobserved work predicate. Legacy
  pending/part/marker/archive facts are retained before broadcast rollover;
  wrong-room state is rejected. Markerless legacy work and custom handoff
  callbacks cannot produce false ownership or idle success. Full spool can
  continue capture-only; no-spool and offline prewait holds require manual review.
- Source CI for 31745dc0 failed with 5,807 passing, 16 failing and 48 skipped
  tests. Review found one real regression: the new startup hold bypassed the
  finalizing phase notification. The one-line correction preserves that phase
  assertion. QA corrected legacy-only rollover positives to native-observed
  fixtures and distinguished prewait manual holds from non-prewait full-spool
  pending results; all effect/source/alias/proof protections remain in place.
- Source CI for da7d0691 passed 5,823 tests, zero failures and
  48 skips across 390 files in 128.03 seconds. The test total is unchanged from
  the failed run: the 16 failures became passes, not skips. CI root typecheck,
  bundle, web install/typecheck/build, CSS and browser regressions all passed.
  Historical failed runs remain failed, not retrospectively validated.
- Local root and expanded integration-test typechecks, architecture, whitespace
  and committed-branch privacy gates passed. Independent narrow source and test
  reviews passed. Supported source-size/comment metrics passed; the checker
  does not measure TypeScript function size or nesting. The ignored bundle was
  rebuilt as 0.0.411-f97414; it was not force-added. No local Vitest was launched
  for this increment, preserving the explicitly reserved peer test window.
- Generic old-done/importConfirmedPart cleanup repair, rolling/replay/cursor
  containment, complete identity binding, durable nonblocking observation,
  mixed-version and activation gates remain unfinished. PR #754 remains open
  at eeb2caf9 and main e4569d33 lacks its journal; the typed master seam must
  reuse that journal without changing the approved #752 retry policy.
- No full-feature checkbox or issue is closed. No real upload, merge,
  deployment, release, activation or new persistent store was performed.

### 2026-11-28: legacy confirmed import and rolling admission checkpoint

- Source checkpoints 010e6408, 2dab881b and 14ff4491 are pushed and remote-verified;
  the final correction is version 0.0.414. This is a development increment only.
- Generic legacy confirmed import now refuses before inserting done, repairing a
  cleanup successor or updating an old row, target state, cursor or timestamp.
  The rolling adapter returns blocked before reading source files or opening the
  queue database; blocked is not counted as queued or terminal success.
- A loaded rolling order with legacy archive, intent, confirmed, ambiguity,
  queue or inheritance facts holds before recovery, counting, import, key/sequence
  allocation or enqueue callbacks. Same-broadcast predecessors cannot be adopted,
  including queue-off and marker-only cases. Original intent, archive, sequence
  and recorder ownership facts survive refresh/merge and close attempts.
- Locked read-only refresh and the first-intent writer lock cover durable changes
  during admission. Missing or corrupt loaded sidecars hold instead of being
  recreated as fresh. Only the first successfully durable own intent ends the
  historical-sidecar classification; ordinary fresh-session success stays covered.
- The first source CI failed with 5,859 passes, three failures and 48 skips.
  Review found one genuine own-intent regression and two obsolete legacy-intent
  assertions. The next source CI failed with 5,858 passes, five failures and
  48 skips: four real-timer test harness regressions and one late-admission bug.
  These failed runs remain failed. The harness now restores its injected no-op
  sleep with the correct type, without changing production timers or timeouts.
- Self-review finding and fix: a slot-wait refresh could refuse before any request
  but then enter the generic uncertain-upload catch and rewrite legacy history.
  A dedicated pre-submit admission outcome now stops without synthetic ambiguity
  or persistence. The injection test retains byte equality, zero requests/counts/
  deletions, source/owner preservation, repeated flush/close and slot-release checks.
- Exact source CI for 14ff4491 passed 5,863 tests, zero failures and 48 skips
  across 390 files in 127.43 seconds. Root typecheck, bundle, web typecheck/build,
  CSS and browser gates passed. Local root/expanded-test typechecks, architecture,
  whitespace and privacy checks plus independent narrow source/QA reviews passed.
  Supported source metrics report no violations; TypeScript function-size and
  nesting metrics remain unmeasured. The ignored bundle was rebuilt from the
  source commit as 0.0.414-87ebbc. No local Vitest was launched for this increment.
- Generic old-done completion receipts, queued rolling/whole-order execution,
  fresh rolling confirmation/cursor/replay, complete identity, durable nonblocking
  observation, typed master receipts and compatibility/activation remain open.
  No real upload, merge, deployment, release, activation or new store occurred;
  no full-feature checkbox or issue is closed.

### 2026-11-28: historical done completion-receipt fence

- Source bedfb230 is pushed and remote-verified, version 0.0.415. Re-entry into
  done plus an existing deterministic cleanup successor returns a qualified-
  observation refusal, not success based on row existence. Missing-successor
  errors remain explicit. This read-only branch does not repair either row.
- Two obsolete historical retry-success expectations now require refusal.
  Three additional missing-context, different-part and different-archive cases
  prove malformed historical successors cannot authorize completion or repair.
  Repeated calls, reopen, expired leases and incorrect owner/attempts preserve
  full job/cursor/lease snapshots, source and hard-link alias contents/identity;
  the insertion callback is never invoked. Ten other original cases, including
  fresh-running success, rollback, lease/CAS and missing successor, stay intact.
- Exact source CI passed 5,866 tests, zero failures and 48 skips across 390 files
  in 121.70 seconds. All other CI steps passed. Root and focused-test typechecks,
  architecture, whitespace, privacy and independent source/test static review
  passed; no local Vitest was launched. The ignored source bundle was rebuilt
  as 0.0.415-1adbc5. Comment metrics pass; TypeScript function-size and nesting
  metrics remain unavailable, and no file-size gate is claimed.
- Scope is the store's done-history receipt only. Running-chain qualification,
  old queued execution and runner delivery mutations are NOT thereby closed.
  Other full-feature identity, observation, receipt and activation work remains
  open. No full-feature checkbox or issue is closed; no real upload, merge,
  release, deployment, activation or new persistent store occurred.

### 2026-11-28: built-in queued executor containment

- Runtime source 127d0abf and regression fixture correction 0bddb0ce are pushed
  and remote-verified, version 0.0.416. Every built-in upload-part validate, run
  and exported direct-helper entry refuses before shape, metadata, filesystem,
  dependency or supervisor access for rolling, whole-order, live-pump and
  missing/invalid workflows. Recovery remains uncertain; public registration,
  injection contracts and the pure workflow policy helper remain available.
- Runner validation now precedes in-memory historical BV inheritance. Tests
  cover done and missing predecessors with database reopen, unchanged archive
  facts/history and source/hard-link identity, zero inheritance/run/cleanup and
  no automatic retry. Five workflow cases plus an unreadable-argument case
  cover all built-in execution entries. Producer metadata assertions and generic
  processor, watchdog and #752 retry positive coverage remain intact.
- The initial v416 full CI failed with 5,872 passes, two failures and 48 skips.
  Both new runner fixtures used a noncanonical sidecar and never entered the
  queue. The correction uses the canonical path and explicitly asserts admission
  and initial durable facts, retaining all preservation and zero-effect checks.
  The failed run remains failed; no extra skips or timeouts were introduced.
- Exact 0bddb0ce full CI passed 5,874 tests, zero failures and 48 skips across
  390 files in 126.04 seconds. Every other CI gate passed. Root/expanded-test
  typechecks, architecture, whitespace, privacy, bundle and independent frozen
  source/test static reviews passed. The ignored bundle is 0.0.416-c109c3.
  Supported source metrics pass; TypeScript function-size/nesting are unmeasured.
  No local Vitest was launched. Refusal permits normal failed/blocked/alert
  lifecycle changes; it does not mean the queue is wholly read-only.
- Self-review confirmed a separate, still-open fresh rolling defect: ordinary
  create/append returns can become confirmed and clear their own intent before
  deletion. The loaded-history fence does not protect a process's own fresh ACK.
  This is the next bounded implementation, not a closed acceptance criterion.
  Generic running-chain qualification, complete identity, durable nonblocking
  observation, typed master receipts and compatibility/activation also remain
  open. No feature checkbox or issue is closed; no real upload, new persistent
  store, merge, release, deployment or activation occurred.

### 2026-11-28: fresh rolling acceptance and intent preservation

- Runtime source and tests 04a4785a, corrected by 35e1a833, are committed,
  pushed and remote-verified, version 0.0.417. Ordinary create/append ACKs now
  preserve accepted, archive reference and the original uploading intent. They
  never become confirmed, uploaded results or source-deletion authority. The
  acceptance hold precedes queue branching/recovery and follows each submission.
- Repeated flush, restart, same-order successors and queue downgrade do not
  resend or use counts to recover. Known acceptance survives later reporting,
  persistence and season failures without fabricating a new ambiguous outcome.
  Unknown exceptions preserve intent; pre-intent slot-busy remains retryable.
- The existing writer lock refuses missing/corrupt history after local intent or
  acceptance and contradictory intent, acceptance or archive facts. A fresh
  capture cannot overwrite late external intent-only, ambiguous-only or accepted
  facts. Already-loaded capture retains the existing safe merge, persisting new
  segments without erasing held delivery or ownership facts.
- Self-review found a real regression in the initial v417 candidate: a fresh-
  capture guard also rejected safe already-loaded capture merges. Full CI
  for 04a4785a failed with 5,880 passes, nine failures and 48 skips in 116.90
  seconds. Seven failures exposed that source regression; the fix narrows the
  guard to fresh instances and leaves all seven existing positive tests unchanged.
  The other two cases expected ordinary ACK completion/deletion. Their updated
  checks retain the first send exactly once and require accepted plus intent,
  empty confirmation, intact sources, and no resend/cleanup through restart.
  That earlier run remains failed; no skips or timeouts were added.
- Exact 35e1a833 full CI passed 5,889 tests, zero failures and
  48 skips across 390 files in 126.72 seconds. All other CI steps passed,
  including root types, bundle, web build/types and browser regression. Local
  root/expanded-test types, architecture, whitespace, privacy and independent
  frozen static review passed. Static review is not runtime proof and missed
  the initial capture regression. The ignored bundle is 0.0.417-486cdd;
  TypeScript function-size/nesting metrics remain unmeasured. No local Vitest
  was launched.
- This slice does not close shared-wrapper internal replay or the remaining
  whole-order paths, generic running-chain qualification, complete binding,
  durable NONBLOCKING observation, typed master receipts or compatibility and
  activation. The shared-wrapper/master seam must reuse PR #754's journal;
  fresh inspection still finds that PR open and unmerged. Do not duplicate its
  persistence or change #752 retry eligibility, budget or backoff. No full-
  feature checkbox or issue is closed; no merge, release, deployment, activation,
  real upload or new persistent store occurred.

### 2026-11-28: queued result, recovery and checkpoint containment

- Runtime increments 3854748 and 684d038d, with final 979edc92, are committed,
  pushed and remote-verified, version 0.0.418. Ordinary queued upload ACKs,
  archive references, local fingerprints and byte samples cannot become done
  or cleanup authority. Preserve archive facts and sources in an uncertain hold
  and block same-order successors. Atomic completion refuses both running and
  historical done receipts without qualified per-part observation; existing
  lease, attempts CAS, contract and history checks remain. No insert hook runs.
- Self-review and independent Spec review found two adjacent P1 bypasses.
  Unqualified custom orphan recover could return done/rerun; post-ACK hold-write
  exceptions could enter generic retry for a retryable processor. The first now
  remains uncertain after takeover and blocks later parts. The second captures
  returned facts before writes and permits evidence repair only. Persistent
  write failure preserves the running hold for safe recovery, not a new POST.
  These were adjacent gaps, not failures in the earlier green v418 runtime CI.
- Regressions cover both orphan outcomes, transient/persistent checkpoint errors,
  actual first execution, repeat/restart, original archive, source/hard-link
  identity, successor holds and zero cleanup/replay. Ordinary ACK, byte-only,
  null-byte-sample, live-pump, rolling, whole-order and missing-mode results stay
  unqualified. Explicit rate-limit retry, skipped-predecessor, watchdog and
  generic non-upload completion/recovery positive controls remain. No #752
  eligibility, budget or backoff change occurred.
- Exact final 979edc92 full CI passed 5,896 tests, zero failures and 48 skips
  across 390 files in 96.38 seconds; every other CI step passed. Earlier 3854748
  passed 5,892 tests in 126.50 seconds, but was not substituted for final
  verification. Both independent frozen review axes passed after the fixes.
  Root/expanded-test types, architecture, whitespace, privacy and bundle passed.
  The ignored exact bundle is 0.0.418-bd7a21. No local Vitest or extra skips/
  timeouts were introduced; TypeScript function-size/nesting remain unmeasured.
- This closes the selected result/recovery/completion-receipt bypasses, not all
  extension execution qualification or the full feature. Shared-wrapper replay,
  remaining whole-order paths, full identity, durable NONBLOCKING observation,
  typed master receipts and compatibility/activation remain open. PR #754's
  unmerged journal is required for the master seam. Observation-budget and
  activation decisions are not implicit defaults. No full-feature checkbox or
  issue is closed; no real upload, merge, release, deployment, activation or new
  persistent store occurred.

### 2026-11-28: direct repeat and cleanup owner/source binding

- Initial a98dbc23 and corrected 14f1fd9a are committed, pushed and remote-
  verified; the final runtime version is 0.0.420. An observed local index cannot
  borrow a different native stem, source path or hard-link alias, byte count or
  existing-file fingerprint. Duplicate local indexes fail closed. Exact repeats
  after real source removal remain idempotent; lstat distinguishes a missing
  file from a dangling final symlink or an uninspectable/non-file replacement.
- Repeat restoration requires matching owner/durable archive/session/version
  and the complete observed part inventory, with no pending or ownership hold.
  Read-only failure, extra or changed rows and another part's pending evidence
  refuse success before observer restoration. Self-review and independent review
  found that merely skipping cleanup still returned success and let a later
  whole-memory write erase the conflict. Checks now run before and after
  restoration and at cleanup entry plus after each observer, before unlink.
- Cleanup independently matches each unique durable row to its current owner,
  including observed/native/source identity, byte count, proof timestamp and all
  fingerprint fields; sealed/completeness and actual-file checks remain. Repeat
  callbacks cannot substitute a row/source or introduce held inventory and then
  remove the source. Ordinary publication/recovery cleanup retains its separate
  eligibility to clean an earlier observed part while another part is pending.
- The initial full CI for a98dbc23 failed with 5,999 passes, five failures and
  48 skips across 390 files in 131.64 seconds. All 108 new scenarios passed; the
  five existing positive recovery tests exposed a real source regression that
  static review missed. A newly mandatory optional top-level version check
  rejected already source-bound native observations in supported older states.
  The fix removes only that new requirement, not version consistency or row
  proof. No version is fabricated, raw confirmed remains insufficient, and
  missing historical fingerprints never gain cleanup authority. All five
  original positives and all existing test bodies remain unchanged.
- Exact final 14f1fd9a full CI passed 6,004 tests, zero failures and 48 skips
  across 390 files in 97.79 seconds; every CI step passed, including root/web
  types, bundle, CSS and Chromium browser regression. Both independent static
  review axes support the bounded corrected slice. Root/expanded-test types,
  architecture, whitespace, privacy and bundle passed locally. The ignored exact
  bundle is 0.0.420-5d5444. No local Vitest, new skip or timeout was introduced;
  TypeScript function-size/nesting metrics remain unmeasured. The initial failed
  run remains failed and is not substituted for final-candidate evidence.
- This is not full target/account/order/generation/owner binding, a content hash
  or an atomic/global concurrent-write fence. Remaining recovery/extension and
  whole-order qualification, shared-wrapper replay, durable NONBLOCKING
  observation, typed master receipts, mixed-version and activation work remain.
  The shared-wrapper/master seam must reuse unmerged PR #754's journal, without
  changing #752 retry policy. Budget and activation decisions are not implicit
  defaults. No feature checkbox or issue is closed; no real upload, merge,
  release, deployment, activation or new persistent store occurred.

### 2026-11-28: pending recovery retains explicit accepted archive bindings

- Runtime d205e053 is committed, pushed and remote-verified, version 0.0.421.
  Before any archive lookup or title discovery, recovery checks every existing
  acceptedBvid/acceptedAid against the corresponding current archive identity.
  Missing, conflicting, empty or malformed counterparts hold the original WAL
  and sources. The check does not depend on submissionState, so changing that
  marker to intent cannot erase previously persisted ACK constraints. No new
  identity producer, store, queue, policy or activation default is introduced.
- Self-review identified that a same-stem member response for a substituted
  current archive could otherwise promote the old pending part and clean its
  source. An independent QA author added 20 cases in a separate 176-line test
  file, with the remote fixture returning the current archive's own references
  rather than accidentally hiding the bug behind a response/top-level mismatch.
  Rejected cases assert zero queries, metadata publication, observer calls or
  intent rewrites across restart, preserving source bytes/fingerprints and a
  hard-link alias. Valid dual/single refs, absent historical ACK refs and legacy
  discovery remain supported, including cleanup with existing source proof and
  retention without a fingerprint. Every earlier test remains unchanged.
- Exact candidate full CI passed 6,024 tests, zero failures and 48 skips across
  391 files in 97.18 seconds; root/web types, layering, bundle, CSS and Chromium
  browser checks also passed. Both independent static review axes passed the
  bounded slice. Root types, architecture, bundle, privacy, whitespace and
  source/test comment/file checks passed locally. The exact ignored bundle is
  0.0.421-aa2183. Compiler-AST source function sizes are 6/37/33 lines; TypeScript
  nesting remains unmeasured. No local Vitest, new skip or timeout was introduced.
- Known next unblocked defect: an older in-flight recovery result can clear a
  newer pending intent after another recovery and subsequent submission. This
  accepted-ref guard does not revalidate owner/archive/durable state after the
  await. Capture an immutable pending-owner projection and check both current
  memory and durable state before committing, including disk-only drift. Do not
  compare against a pre-await whole-session snapshot: legitimate capture may
  append rows and mark deliveryDeferred during the query, and that existing
  positive merge behavior must remain. Read/write revalidation is not an atomic
  cross-process CAS or a global owner fence. This remains part of T-251.
- Full target/account/order/generation/owner binding, durable NONBLOCKING
  observation, whole-order/extensions, the shared-wrapper/master typed-receipt
  seam and mixed-version/activation qualification remain unfinished. PR #754 is
  still open and unmerged; reuse its journal without changing #752 retry policy.
  No real upload, merge, release, deployment, activation or full-feature closure.

### 2026-11-28: pending-owner revalidation after asynchronous observation

- Runtime 9e4da9bd is committed, pushed and remote-verified, version 0.0.422.
  This resolves the stale recovery/new-intent race identified in the preceding
  v421 checkpoint. Recovery and the first accepted observation capture immutable
  pending-owner values, then compare them with both current memory and the WAL
  before any positive or blocked outcome is returned. The projection includes
  archive/session/proof versions, full pending ACK/source fields, queue ownership,
  the pending-index rows and the lookup title when no archive identity exists.
- Compare the current memory and durable contents, not an old whole-session
  snapshot: persisted capture additions and deliveryDeferred changes survive.
  Ignore only writer-updated updatedAt and best-effort seasonState metadata.
  Accepted-row intent reconstruction checks durable consistency before writing.
  A disk mismatch latches this checkpoint instance untrusted and refuses later
  persist calls, including seasonOnly, until a fresh instance reloads the WAL.
  This latch is in memory, not a new persisted lock, lease or atomic/global CAS.
  An expired R1 with current memory equal to disk does not poison a valid P2.
- Self-review and independent review found two follow-on holes: a blocked lookup
  initially bypassed the latch, and a later deferred callback could overwrite
  disk-only work after a hold. Guards now precede blocked returns and the sole
  writer refuses subsequent stale writes. Review also caught a compatibility
  regression: a metadata-only season write failure must not poison part delivery;
  seasonState is excluded while all delivery and ownership evidence is compared.
- Independent QA added 54 cases in a new 338-line test file; every existing test
  is unchanged. Coverage includes overlapping recovery, pending/ACK/source/archive
  and session drift, target-index row and queue handoff, missing/malformed WAL,
  disk-only additional rows, reconstruction drift, the real first-submit
  observation path, negative/failed lookups followed by stale writes, source and
  hard-link preservation, capture/deferred merging, current-owner continuation
  and season-only write-failure compatibility. Both static review axes passed
  with zero remaining bounded findings; QA scores are 4/4/5/4/5.
- Exact runtime full CI passed 6,078 tests, zero failures and 48 skips across
  392 files in 97.10 seconds. Root/web types, layering, bundle, CSS and Chromium
  browser checks all passed. Local root types including the new tests, arch,
  privacy, whitespace and exact ignored bundle 0.0.422-fdfdef passed. Comment/file
  checks passed: new test under 400 nonblank lines; the source limit of 650
  accommodates the existing 608-line session without unrelated restructuring.
  Compiler-AST new-helper lengths are 9/3/14/11 lines; TypeScript nesting remains
  unmeasured. No local Vitest, new skip or timeout was introduced.
- Full target/account/order/generation/source/owner qualification, durable
  NONBLOCKING observation, whole-order/extensions, the shared-wrapper/master
  typed-receipt seam and mixed-version/activation remain unfinished. The seam
  must reuse PR #754's journal without changing #752 retry policy. No implicit
  observation budget, new store, real upload, merge, release, deployment,
  activation or whole-feature closure occurred.

### 2026-11-28: durable observation accounting, not production scheduling

- Runtime 19636d5e and test-only follow-up 5f84f825 are committed, pushed and
  remote-verified; version 0.0.423. The existing live state now holds the selected
  immutable observation policy, pending-owner key, part identity, attempts,
  consumed active time, next due time, active deadline and exhaustion. There is
  no default policy, CLI switch, production scheduler, new daemon or new store.
- Prepare persists due/accounting without HTTP; resolve accounts for recovery
  reads. Each actual GET reserves and persists an attempt before dispatch,
  including fallback reads. Create discovery really performs two listing reads
  plus a view read, so tests require three attempts rather than assuming two.
  Due gating applies between rounds without starving discovery within a round.
  The last allowed exact positive may still settle an observed part.
- Active accounting uses a monotonic clock by default and excludes pause,
  restart, offline and crash gaps. Exhausted work does not keep consuming active
  time on subsequent ticks or pause. Pause checkpoints accounting and invalidates
  in-flight results. Accepted handling prepares due work even on accepted-abort;
  session drain pauses accounting and still drains resources if persistence
  fails, retaining the held evidence and emitting the existing alert/log path.
- Positive observation archives accounting on the observed part and clears the
  top-level accounting/pending state together before callbacks or cleanup.
  Orphan accounting prevents false recovery success, submission and rollover,
  preserves sources and reserves its part index. Persisted policy conflicts and
  same-instance accounting disappearance or rollback hold instead of resetting
  the budget. Pending-owner validation reuses the preceding v422 guards.
- Self-review fixed orphan false success, downtime/wall-clock debit, pause
  laundering rolled-back accounting and continued debit after exhaustion. The
  terminal-time correction exposed a weak premise in one new rollback fixture:
  it now uses a non-exhausted attempt budget and first asserts consumed time
  before rolling it back. All earlier assertions remain, and every pre-existing
  test is unchanged. Independent QA added 35 cases in one 386-line file, frozen
  after that strengthening; both bounded static review axes passed with no
  remaining findings. QA scores are 4/4/5/4/4.
- Exact final 5f84f825 full CI passed 6,113 tests, zero failures and 48 skips
  across 393 files in 97.83 seconds. The new suite passed in 124 milliseconds.
  All CI steps passed, including privacy, root/web types, full Vitest/layering,
  bundle, CSS and Chromium browser regression. The initial source candidate run
  was superseded/cancelled by the test follow-up, not counted as passed or failed.
  Local root types including frozen tests, arch, source-aware privacy, whitespace
  and exact ignored bundle 0.0.423-8055cd passed. Source/test quality checks passed;
  the new test has 366 nonblank lines under 400, and the existing source allowance
  remains 650. New-helper AST method lengths are at most 19 lines; TypeScript
  nesting remains unmeasured. No local Vitest, new skip or timeout was introduced.
- This is bounded accounting and lookup integration, not complete durable
  NONBLOCKING observation. Production wake/scheduling, lifecycle/cancellation,
  full target/account/archive/order/generation/source/owner qualification,
  whole-order/extensions, shared-wrapper replay with the typed core/upload-call/
  master-receipt seam and mixed-version/activation gates remain. The active
  deadline is metadata, not a new hard network cancellation guarantee. Existing
  single-writer assumptions remain: no global budget fence or reset-proof history
  across external deletion is claimed. Accounting grants no cleanup authority.
  PR #754 remains open and unmerged; reuse its journal without changing #752
  retry eligibility, attempts, budget or backoff. Neither 1,440 queries nor
  24 active hours is an approved default. No real upload, merge, release,
  deployment, activation or whole-feature closure occurred.

### 2026-11-28 checkpoint: cancellable observation reads, not wake scheduling

- Runtime b95f3c8b is committed, pushed and remote-verified, version 0.0.424.
  The existing session/recovery executor propagates its optional AbortSignal
  through accepted observation, accepted resubmission, startup and direct
  delivery recovery into authenticated discovery/view reads. No production
  scheduler, default budget, extra queue/daemon or persistent store is added.
- Each active round owns cancellation. Session pause invalidates its lifecycle
  and aborts every owned read even if the accounting checkpoint subsequently
  fails. The no-policy compatibility path retains concurrent recovery rather
  than inheriting the budgeted path's single-flight restriction. Pre-aborted
  work dispatches no GET and reserves no attempt; an already-dispatched read
  retains its existing durable reservation. Budget policy is not reset/refunded.
- Request/caller/owned signals are composed without discarding the transport
  timeout. Discovery stops after caller/pause cancellation, including late body
  completion. Each authenticated helper checks its effective request signal
  after body parsing: an expired positive is discarded, while a genuine later
  fallback may still prove membership. No hard settlement bound is claimed for
  an injected fetch/json implementation that ignores its signal.
- Both positive consumers recheck cancellation/pause after awaiting recovery.
  The accepted confirmation path also rechecks lifecycle and pending owner after
  its synchronous season reporter, before confirmation persistence. That
  reporter runs before capturing the latest rollback baseline and merging the
  observed part, preserving any concurrent P2 capture/deferred facts on both
  successful confirmation and a failed confirmation write. Pending intent,
  native key, accounting and sources remain held on cancellation; no new cleanup
  authority or negative-read resend rule is introduced.
- Self-review and independent Standards review found and fixed three concrete
  edges: cancellation during the pre-confirmation reporter, an expired response
  body still returning positive data, and the first callback fix overwriting
  newly captured P2/deferred facts with a stale candidate snapshot. Independent
  QA added and froze 38 cases in two new files, including positive/fallback and
  write-failure controls. Every pre-existing test and earlier assertion remains
  unchanged. Final bounded Standards and Spec reviews passed with zero findings;
  QA scores are 4/4/5/4/4.
- Exact b95f3c8b full CI passed 6,151 tests, zero failures and 48 existing skips
  across 395 files in 96.80 seconds. The new cancellation suite passed all 30
  cases in 100 milliseconds and the new boundary suite all eight in 56
  milliseconds. Every CI step passed, including privacy, root/web types,
  full Vitest/layering, bundle, CSS and Chromium browser regression. The
  preceding docs checkpoint also passed its exact CI. Local root types with
  frozen new tests, architecture, source-aware privacy, whitespace, quality and
  exact ignored bundle 0.0.424-608980 passed. The two new files have 397/271
  nonblank lines under the 400 limit; the source allowance remains 650 for the
  existing large session. Observation-helper AST methods are at most 25 lines;
  TypeScript nesting remains unmeasured. No local Vitest, new skip or test
  timeout was introduced.
- This closes only a bounded cancellation lifecycle slice. Durable NONBLOCKING
  wake/tick scheduling and remaining executor lifecycle/paused-status behavior,
  full target/account/archive/order/generation/source/owner qualification,
  whole-order/extensions, shared-wrapper replay together with typed core,
  upload-call and master receipts, plus mixed-version/downgrade/activation gates
  remain unfinished. PR #754 is still open and unmerged: reuse its journal,
  never a parallel store or a change to #752 retry eligibility/attempts/budget/
  backoff. Neither 1,440 reads nor 24 active hours is an approved default.
  Development authorization is not activation or deployment authorization.
  No real upload, merge, release, deployment, activation or whole-feature closure.

### 2026-11-28 checkpoint: original-executor nonblocking observation

- Runtime f732a4d1 introduced an internal wake/tick helper on the original
  live-session executor. It reads durable due/accounting and invokes only
  session recovery. Explicit or persisted policies detach accepted observation
  after persisting ACK/ref and due state; no new default policy, public config,
  queue, daemon, UploadSlot/account-submit hold or production activation exists.
  Same-order predecessors remain metadata barriers. Standalone/no-policy inline
  compatibility is retained. Stop clears the timer, detaches, aborts and pauses
  without waiting for a noncooperative GET; late responses remain fenced.
- Startup attaches only after submit and queue-ownership authorization. Cached
  pre-broadcast/live opening shares one executor. A fully observed durable owner
  rechecks the existing broadcast rollover rule; unresolved work never rolls
  over. Capture/spooling can proceed behind an unresolved predecessor when
  space permits; zero-disk capture stops before opening another part. Managed
  unresolved exit reports paused delivery, never uploaded/idle success. Retry
  chains preserve accepted-pending, predecessor-held and observation-write holds.
- Self-review and independent review fixed five concrete lifecycle edges:
  observation ownership attaching before authorization; disposition/hold loss
  through retry consumers; accepting a failed observation checkpoint and
  falling back to inline work; part cancellation incorrectly owning the
  background observer; and a delayed old-season response overwriting a new
  broadcast checkpoint. Retired checkpoints now permanently reject every write,
  including season-only writes, without awaiting a hung request. Positive
  observation retains the existing season continuation only after durable proof.
- Failed candidates remain failed. f732a4d1's exact CI stopped at privacy before
  installation/types/tests: a timer-limit decimal literal was misclassified as
  an identifier. b7ea3d9a uses the equivalent power-of-two expression without
  changing the guard. That exact full CI then genuinely failed: 6,173 passed,
  20 failed and 48 existing skips across 399 files in 119.68 seconds. All 42 new
  wake/executor/retry/retirement cases passed. Eighteen old cases exposed manual
  holds incorrectly claiming uploadPending; two exposed standalone accepted
  create prematurely persisting season pending. Bundle/web/browser steps were
  skipped after the unit-test failure, not passed.
- Corrected runtime 8eea0ebd, version 0.0.427, scopes pending status to actual
  managed observation and accepted-season continuation to an attached observer
  with an explicit/persisted policy. Four additional compatibility regressions
  preserve manual versus managed idle classification, standalone abort/drain,
  accepted evidence and source/hard-link identity. All earlier tests/assertions
  remain unchanged. Root types, architecture, source-aware committed-HEAD
  privacy, whitespace, source/test quality and exact ignored bundle
  0.0.427-30333b passed locally. Exact full CI passed 6,197 tests, zero failures
  and 48 existing skips across 400 files in 99.18 seconds; every CI step passed.
  The five new suites passed 19/14/8/1/4 cases respectively.
- A subsequent independent review found a distinct persisted-policy-only edge:
  after P1 settled, sticky observer ownership could detach a new P2 even though
  P2 had no selected policy/accounting. The next correction uses this part's
  actual prepare result plus attached wake to decide detachment; sticky managed
  ownership remains only for lifecycle/exit barriers. An additive regression
  requires a real inline P2 read and durable positive evidence before cleanup,
  without inheriting/resetting a previous part's budget.
  Corrected runtime 53e6e85c, version 0.0.428, is pushed and remote-verified. Its
  exact full CI passed 6,198 tests, zero failures and 48 existing skips across
  400 files in 132.40 seconds. Every CI step passed, including privacy, root/web
  types, full Vitest/layering, bundle, CSS and browser regression. All 47 new
  cases passed: wake 19, executor 14, retry eight, retirement one, compatibility
  five. Final independent static review found no remaining issue in this bounded
  correction; local quality/whitespace/types/architecture and exact ignored
  bundle 0.0.428-399436 passed. The prior candidate's green run is retained as
  separate evidence, not substituted for this run.
- The 47 new cases occupy five new files, each below 400 nonblank lines. The
  original-executor helper has at most 19 lines per compiler-AST method; the
  existing large-session source allowance remains 650. TypeScript nesting is
  still unmeasured. No local Vitest, added skip or test-timeout relaxation.
- This is a bounded original-executor lifecycle increment, not whole-feature
  completion. Full target/account/archive/order/generation/source/owner binding,
  whole-order/extensions, the shared-wrapper replay change together with typed
  core/upload-call/master receipts, and mixed-version/downgrade/activation gates
  remain. Reuse PR #754's existing journal; do not alter #752 retry eligibility,
  attempts, budget or backoff. Observation-budget selection and activation are
  still separate owner decisions; no default query/active-time SLA is approved.
  No real upload, merge, release, deployment, activation or feature closure.

### Next unblocked direct identity seam

- Add an optional qualified target/account capability at the existing core
  submitter seam and assemble it in the existing CLI. Reuse the bilibili-api
  account parser and hash only a known account key; its unknown-account result
  cannot qualify proof. The target's credential-path hash remains only a
  rate-limit fallback, never an account certificate.
- Only an explicitly selected new proof contract on a genuinely fresh direct
  owner may initialize the binding in the existing WAL. Historical missing
  fields must not be synthesized from the current login, archive reference or
  timestamp. Validate the actual HTTP credential snapshot, not merely a
  constructor-time account read. Recheck binding after awaits/callbacks and
  before publication, observed commit, repeated-confirmation shortcuts and
  cleanup. Preserve no-opt-in compatibility without claiming it is qualified.
- Local session identity is not master lineage. Original order/generation must
  come from its authority; a fresh UUID, timestamp or local job generation
  cannot replace it during retry/restart. Carry exact local P/native/source and
  archive bindings through the existing writer and submitter cache; do not add
  another store or turn legacy confirmations into evidence.
- Required matrix: same account at a moved login path succeeds; same path with
  another account, account drift during a request, owner/order/generation/native/
  source conflicts and missing historical bindings hold. Restart retains the
  original binding. Credential snapshot mismatch permits no metadata POST or
  cleanup. This seam is planned work, not implemented or activated here.

### Bounded direct account binding and compatibility correction

- Runtime/test HEAD e0b0df12, version 0.0.430, is pushed and remote-verified.
  This implements the target/account portion of the preceding direct identity
  seam, not full order/generation/source qualification or feature activation.
  Fresh owners must explicitly opt in. Known account identity comes from the
  canonical parser, not a credential-path hash. The existing WAL retains it at
  session, part and pending intent level; historical omissions are held, never
  inferred from the current login. Every actual HTTP dispatch checks both the
  outgoing credential snapshot and current login. Cookie and CSRF share one
  file snapshot. Bound custom targets without the known capability are held.
- The default CLI driver reuses its existing WAL-backed view and checks durable
  account, archive and pending ownership at request dispatch. No parallel store
  or new durable owner is added. Known ACK may be retained after login-only
  drift, but cannot authorize resubmission or cleanup; durable inventory drift
  remains latched independently. Previously extracted observed-source equality
  helpers retain their earlier behavior.
- Preserve the actual failure history. A local committed privacy gate caught
  two literal synthetic credential assignments before push. Equivalent fixture
  construction fixed that finding without changing guard rules or assertions.
  Candidate 3cceceff then failed full CI: 6,224 passed, 44 earlier tests failed
  and 48 skipped across 404 files in 127.72s. All 70 account tests passed, but
  shallow-copying options hid late submitter, cleanup, season and fetch updates.
  Restoring shared original options and lazily wrapping the current fetch fixed
  the source regression while retaining all account guards and prior tests.
- Candidate 7939fc3a failed full CI: 6,268 passed, three new compatibility cases
  failed and 48 skipped across 405 files in 120.09s. Every earlier test passed.
  The three never-green assertions incorrectly expected one observation callback
  rather than the existing two. QA corrected only that new file, requiring both
  callbacks, identical identity arguments and intact source/alias fingerprints
  inside each callback. No earlier assertion/test, timeout or skip was weakened.
- Exact final e0b0df12 full CI passed 6,271 tests, zero failures and 48 existing
  skips across 405 files in 131.29s. Every CI step passed: privacy, root/web
  types, full Vitest/layering, bundle, CSS and browser regression. The new suites
  passed 41/22/2 account-session/helper/credential cases, five default-CLI cases
  and three mutable-options cases. Independent Standards/Spec and bounded QA
  passed with zero findings. Local types, architecture, committed-HEAD privacy,
  whitespace, source/test quality and exact bundle 0.0.430-a08862 passed.
  No local Vitest, real upload, merge, release, deployment or activation.
- All five new test files are below 400 nonblank lines. Existing session source
  remains within its 650-line allowance; new helper AST methods are at most
  14 lines. TypeScript nesting remains unmeasured. Bounded quality scores are
  4/4/5/4/4.5. Residual coverage: no distinct default-CLI race cases replace
  archive bvid/aid or pending during a GET, and no dedicated late-options
  season-reconcile case. Corresponding guards were reviewed; this is not a
  claim of executed coverage or a confirmed source defect.

### Next implementation and dependency boundary

- The managed install/deploy compatibility refusal gate can proceed without
  PR #754. It must combine actual persistent inventory and candidate-supported
  proof schemas/read/reject semantics, not a version threshold or API busy
  check. Include mounted/named-volume databases with WAL-visible records and
  configured external stage/output/spool roots. Unreadable/unknown/missing
  inventory or capability means hold. No migration or new proof store.
- Wire refusal before replacement AND startup in the existing installer and
  precheck; --force and --no-start cannot bypass it. Regressions must cover
  stopped/offline accepted records, corrupt/missing inventory, unknown readers,
  external roots, compatible records and rejection before any replacement.
  Actual deployment still requires quiescence/isolation of old submitters and
  cleanup consumers, followed by re-inventory. A snapshot/version flag is not a
  global lock, old-binary fence or deployment permission.
- The mandatory shared-wrapper/typed-master joint increment still needs the
  existing PR #754 journal and CAS writer. That PR remains open/unmerged at
  eeb2caf9; this task must not merge/cherry-pick it or create another journal.
  Preserve actual ACK/ref in the same entry even when landing verification
  holds; restart must never repeat the POST. Do not infer observed from count
  or deferred and do not change #752 rejection eligibility/budget/backoff.
- Fresh isolated standalone UPOS adoption does not require a master-generation
  producer. It needs one archive writer, a fixed source/native-part/account
  identity, a real startup binding and an approved bounded observation policy.
  Unknown or historical inventory must hold rather than acquire invented
  lineage. Missing master integration does not block this bounded direct seam.
- Master-generation and cross-owner handoff still need their authoritative
  producer before publication; a local timestamp, process owner or UUID is not
  master authority. Shared wrappers and typed master receipts remain a joint
  increment with the existing journal. Holding all master traffic is not a
  substitute for delivering that path. Whole-order/extensions and mixed-version
  activation remain unchecked; inventory snapshots are not global fencing.

### 2026-11-28: compatibility inventory and runtime-entry verification

- Scanner/distribution commit `451ee058` is pushed and its remote SHA verified.
  The standalone read-only scanner covers persistent proof families, queue
  history and WAL-visible rows with explicit topology; unsupported, unreadable
  or missing inventory holds. The release archive contains the exact checked
  scanner bytes and digest. Candidate families remain empty: no unimplemented
  reader or cleanup capability is advertised. This is not installer enforcement.
- Focused scanner, storage, CLI and packaging tests passed: 116 tests in four
  files. The first serial local full gate ended naturally with 6392 passed,
  one failed and 42 skipped across 409 files. The unchanged SSH timeout test
  missed its expected stderr suffix; its exact two-test file then passed
  unchanged. Preserve the failed full result; a targeted pass does not replace
  the required final full gate. Both runs ended without owned process remnants.
- The next runtime increment forwards the existing account-binding opt-in from
  run options through startup into the session, preserving false/undefined and
  adding no CLI activation or default. Its ten real run/startup/session cases
  passed, including fresh binding, historical holds, accepted restart, unbound
  compatibility and observation-policy/clock propagation. Root and file-level
  types, architecture and pre-commit bundle passed. Runtime/test `d241e9db`,
  version `0.0.431`, is pushed and remote-SHA verified. The final serial local
  full gate passed 6403 tests, zero failures and 42 existing skips across 410
  files in 345.59 seconds. Its receipt reports natural exit zero, no timeout
  and no owned remnants; all inventoried source/test/bundle bytes were unchanged
  throughout the run. The exact post-commit ignored bundle is
  `0.0.431-1843a7`. Independent bounded Standards/Spec and static QA found no
  blocking issue. These checks do not establish production activation.
- Remote CI quota is exhausted. New commits explicitly skip remote CI; local
  evidence is not represented as new remote CI success. The managed replacement
  and startup refusal gate, actual isolated opt-in, approved observer budget,
  shared-wrapper/master integration and rollout verification remain unfinished.

### 2026-11-28: qualified account-bound reader capability

- Scanner/capability/test b1ead7bd is pushed and remote-SHA verified. The release
  capability is schema two and advertises only account-bound live-pump schema
  one with proof-required cleanup. Every part and pending entry must deeply
  match the top-level known target/account binding. Unbound, partial, mixed or
  conflicting records hold; this is not blanket historical reader support.
- The contract version bump is required because the previously distributed
  scanner ignores unknown qualifier fields. Its exact original bytes reject
  the actual schema-two capability even on an empty root. The managed installer
  must pin the new scanner revision and digest, not the earlier scanner bytes.
- The first qualifier run passed 114 cases and failed two old release-manifest
  shape assertions. Those assertions now require the complete qualified shape;
  none were removed. The next run passed 156 and failed three new fixtures:
  the write helper reintroduced a default pending entry after deletion, and
  a temporary-directory alias bypassed the old scanner's main-entry comparison.
  Explicit pending serialization, on-disk absence assertions and canonical
  executable paths fixed these fixture errors. The old scanner bytes/digest,
  positive expectations and strict nonempty structured-report checks remain.
- The final five-suite focused gate passed 159 cases, including 43 new cases,
  with natural exit zero, no timeout and no owned process remnants. Root and
  expanded test types, source-aware privacy and whitespace passed. Two
  synthetic encoded-fixture privacy matches were split without changing bytes
  or weakening the guard. No production default or activation changed.
- The historical alias fixture also exposed a real current-scanner defect:
  starting a file symlink could exit successfully without producing a report.
  The entrypoint now tries the original absolute path before its canonical
  fallback. Independent static review caught the preserve-symlinks-main mode
  before runtime; retaining both comparisons covers that mode as well. Both
  direct-spawn regressions passed with strict nonempty single-report and
  source/alias/WAL-retention assertions. The final focused gate passed all 161
  cases across five files, including 45 new account/entry cases. Earlier tests
  and the historical scanner bytes remain unchanged.
- Entrypoint source/test b0ac0d82 is pushed and remote-SHA verified. Its exact
  full local gate passed 6448 tests, zero failures and 42 existing skips across
  411 files in 311.27 seconds, with natural exit zero and no owned remnants.
  All 962 source/test/tool/config/bundle input hashes were unchanged during
  execution. The earlier runtime-only result was not reused for this revision.
  Expanded test types, syntax, quality, whitespace and source-aware privacy
  passed. No new remote CI was launched. Managed replacement/start enforcement,
  quiescence, actual isolated startup binding and rollout verification remain
  unfinished; capability qualification alone does not authorize deployment.

### Next managed enforcement increment

- Implement the installer guard and its single read-only old-service inventory
  helper together, with fixture-driven installer tests. Do not stop at an unused
  parser or another busy-API check. Use the qualified scanner's immutable
  revision/digest before replacement and again before startup, independently
  of force/no-start. A zero exit without the exact structured report is unknown.
- Capture effective systemd properties before overwriting the environment.
  The fixed env-file sed reader and concatenated unit text are not effective
  configuration. Parse only an explicit supported direct-executable grammar;
  wrappers, ambiguous escapes, missing files/properties, pending daemon reload
  or namespace remapping hold. Read EnvironmentFiles in their effective order
  without source/eval. Missing optional files may conservatively hold.
- A running service also needs stable MainPID/invocation and initial process
  argv/environment comparison; show plus changed files cannot establish its old
  root. Failure to establish that authority holds. Identified old root/DB/output/
  hub and the proposed inventory both go through the existing scanner function
  without inheriting installer environment. Identification is not quiescence.
- A genuinely fresh first pass needs a transaction-local second-pass receipt
  binding root identity, scanner/candidate digests and exact installer assets;
  it is not a permanent proof store or a bare fresh bypass. New unrelated data,
  mount/root drift or any unknown inventory holds before startup. Actual Docker
  named-volume and pending seed inventories must not fall back to host paths.

### Managed installer enforcement implementation (bounded local gates passed)

- The installer now stages its proposed environment and service configuration
  before target writes. It verifies an installer-pinned helper digest and an
  independent, immutable qualified scanner revision/digest, rather than trust
  the candidate's self-declared scanner. Packaging includes the exact helper.
  Actual replacement and post-reload/pre-start checks are unconditional;
  force and no-start do not bypass them. Empty or malformed reports hold.
- The bounded supported service grammar is deliberately conservative: only
  an inactive/dead service with zero process identifiers, no pending job and
  stable effective properties can proceed. Running, activating, wrapped,
  remapped, stale or ambiguous services hold. This increment does not claim
  running-process identity qualification, global quiescence or deployment
  authorization. Optional installer side effects and legacy archives also hold.
- Effective ordered environment files select the old root and explicit external
  DB/output/hub inventory. Installer environment cannot supply scanner paths.
  The old inventory remains in a private transaction receipt after configuration
  replacement and is checked again, alongside the actual new configuration.
  Existing and newly installed runtime assets are restricted to known asset
  namespaces so the installer cannot treat proof/source files as disposable code.
- A fresh first pass requires a genuinely empty inventory. An intermediate
  created-directory check binds the new root inode before replacement. The final
  fresh check admits only the exact selected asset tree and empty data folders,
  with candidate/archive/scanner/helper/configuration digests unchanged. This
  transaction-local empty-bootstrap exception grants no historical proof or
  cleanup authority and creates no permanent topology or journal. A fresh same-
  root old service with any external selector holds rather than exempt it.
- Static self-review and independent review found and fixed an external-inventory
  bootstrap bypass, acceptance of an arbitrary script wrapper, and an own-key
  omission for a specially named file. Candidate asset pollution and explicit
  empty selector semantics were also closed. Final independent bounded static
  review reports no remaining findings. Source/test bb16f770 is pushed and exact-
  remote verified. All 34 new installer cases and all related busy, packaging
  and layering cases passed: 61 tests across four files. The exact final local
  full gate passed 6482 tests, zero failures and 42 existing skips across 412
  files in 401.11 seconds. The runner exited naturally with no timeout and no
  owned process remnants. All 970 inventoried source/test/tool/config/bundle
  hashes remained unchanged during the run. No completed earlier gate was
  rerun as evidence for this new revision.
- Preserve the first focused failure: 28 passed and 33 failed. The isolated
  fixture correctly rejected a temporary path outside its sandbox because the
  host temporary-directory command did not use the fixture location. The fixture
  now provides a narrow sandbox-only temporary-directory command, while keeping
  path confinement, exact trust pins and all prior assertions. Added diagnostic
  checks also reject unexpected fixture requests. A diagnostic single case
  passed before the complete 61-case rerun; that single-case pass is not the
  full gate. No timeout, skip or production guard was relaxed.
- Root and expanded-test types, generated architecture, shell/JavaScript syntax,
  whitespace and committed source-aware privacy passed. The helper has 292
  nonblank lines and its longest named function has 14 lines; the new test has
  321 nonblank lines. TypeScript nesting remains unmeasured. Independent bounded
  source review and the final fixture-adjustment review found no further
  actionable issue. These are local results, not a new remote CI success; the
  source commit explicitly skips remote CI because quota is exhausted.
- Real systemd/platform verification, actual startup account binding, isolated
  adoption, shared-wrapper/core/master integration and activation are not claimed.

### Qualified isolated startup delivery checkpoint

- Source/test f2792925 is pushed and exact-remote verified. Runtime is 0.0.432;
  the exact committed bundle reports 0.0.432-4419f3. This is an explicit
  standalone entry, not automatic task activation or a legacy queue handoff.
  The existing hidden manual live-pump command now requires an
  explicit opt-in, explicit isolated spool path, actual submission selection
  and a complete caller-selected observation budget. No temporary-path fallback
  or invented policy default silently activates qualified delivery.
- Before recovery, acquisition or persistent mutation, the entry qualifies real
  submitter/account capability and supported fresh or already-bound inventory.
  A flag or path-derived identity is not account evidence. Unknown or historical
  inventory, incompatible spool/submit modes and handoff hooks are held.
- Protected metadata requests require the actual sealed source
  fingerprint and matching byte count plus the transport-produced native key.
  Private per-session/index/root/account authority binds an actual transport
  completion receipt, with single consumption after awaited identity lookup and
  before intent. Source identity is checked again before metadata. Copying,
  forging, cross-session/index reuse and replacement-source reuse do not acquire
  submission authority. This is an in-process provenance check, not global CAS.
- Self-review and independent review found and fixed mutable qualified options,
  receipt cross-owner/replay, account substitution before preupload, source
  replacement during awaited identity lookup, and a restart refusal caused by
  a later proofless placeholder. Qualified options/policy are cloned/frozen and
  account fetch is pinned before callback-bearing preflight. A lower accepted
  pending part can resume observation with a later proofless placeholder, but
  the placeholder gains no native/source proof or publication authority.
  Missing observed historical files retain proof without permanently reserving
  their reusable inode. Existing unselected shared-option semantics remain.
- Exhausted preparation returns a validated copy without debit/persistence;
  pause does not rewrite exhausted accounting or updatedAt. Qualified capture
  refuses pre-existing/owned names before preupload and again before WAL,
  creates the file exclusively without following links, and seals its original
  file-descriptor fingerprint. Missing proof or local failure does not authorize
  an automatic replacement-byte retry. Qualified signal forwarding is removed
  in the command's finally path. Pending/paused output and durable policy survive
  restart; delivered requires the uploaded outcome with neither flag present.
- All 148 new cases and existing selected compatibility cases passed in the
  final focused gate: 227 tests across nine files, 4.36 seconds. The four new
  files contain 56 command, 57 qualification, 24 transfer and 11 capture cases.
  Tests exercise the real command/run/startup/session seam with controlled
  acquisition and fake HTTP, including zero-side-effect refusal, substitution,
  accepted restart without POST replay, policy conflict and source retention.
  They do not establish real media/network or production-isolation behavior.
- Preserve the failed focused runs. The first executed focused gate had 127
  passes and three failures: a real-run fixture waited normal idle polling,
  wrong-index refusal lacked manual HOLD, and exhausted restart rewrote state.
  The controlled fixture now uses the installed signal; the latter two source
  defects were corrected. The next 198-case gate passed. A later 227-case gate
  passed 225 and failed two newly added placeholder expectations: the existing
  schema persists the absent native stem as an empty string. Only those new
  expectations were corrected; proof/native/fingerprint absence, zero POST and
  retention assertions remain. The final 227-case gate passed without changing
  an earlier assertion or increasing a test timeout.
- The first exact frozen full gate failed one existing heartbeat hello case:
  6629 passed, one failed and 42 existing skips across 416 files in 371.47
  seconds. Its runner exited naturally with code one, no timeout or owned
  remnants. Without changing source, tests, timeout or skip selection, the
  complete heartbeat file passed 17/17 in 9.64 seconds. The subsequent complete
  full gate passed 6630 tests, zero failures and 42 existing skips across 416
  files in 376.17 seconds. All 1107 inventoried source/test/tool/config/bundle
  hashes stayed unchanged through both full runs and the diagnostic. The final
  runner exited naturally with code zero and no timeout or owned remnants.
  This demonstrates non-reproduction, not a diagnosed fix for the first hello
  failure. No failed gate is rewritten as a pass.
- Root and expanded-test types, generated architecture, bounded source/test
  quality, source-aware privacy, whitespace and exact committed bundle passed.
  TypeScript function/nesting metrics remain unmeasured. Final independent
  bounded source review reports zero actionable findings; QA scores are
  4/4/5/4/4. Earlier source and test typing errors were corrected before the
  final gates. All results above are local; no new remote CI was started because
  quota is exhausted and commits explicitly skip it.
- No master-generation producer or journal integration was needed for this
  isolated seam. Actual activation still needs
  an approved budget and evidence that other writers/cleanup consumers cannot
  touch the selected account/archive/source. These prerequisites are not proved
  by the installer guard, explicit selection or a local snapshot. Whole T-251
  remains unfinished and is not deployable yet.

### Actual Docker inventory precheck increment

- Wire a shared read-only inventory helper into the local deployment precheck,
  independently of busy/API state. Host LOCAL_DATA_ROOT is not authoritative
  for the named volume overlaid on the container's db directory. Resolve actual
  container identity, image, effective selectors and all mounted namespaces;
  reject unknown, conflicting, incomplete or changing configurations.
- Keep immutable trusted scanner bytes separate from the exact candidate's
  reader capability. Scan actual named-volume DB/WAL/SHM and the obscured host
  seed source, retaining original logical topology paths. Include incomplete
  seed inventory; a seed-complete marker does not prove compatibility. No
  copying only a main database, immutable SQLite fallback or empty new volume
  may stand in for actual persistent inventory.
- A constrained temporary reader is an option, not already implemented or
  authorized production activity: pin a pre-existing trusted image ID, forbid
  pulling or image VOLUME side effects, use read-only existing data mounts,
  disable networking/healthcheck/capabilities and verify identities before and
  after. Container creation is still an operational side effect. Named-volume
  removal/prune must be excluded; post-inspection alone cannot prevent Docker
  from creating an absent named volume. Unknown prerequisites hold.
- Add independent shim-backed tests for an incompatible actual volume behind a
  clean host, WAL-visible records, pending seed data, wrong/nested mounts,
  unknown configuration/reader/report, offline or stopped API and unchanged
  sources. No real Docker operation has been run for this increment.
- This completes precheck only when implemented and verified. A separate
  stopped-service, pre-seed/start recheck is still needed; a precheck snapshot
  is not a startup fence. Real Linux/systemd and Docker evidence, operational
  isolation/activation, whole-order/extensions and joint shared-wrapper/core/
  master receipt work with PR #754 remain. No parallel journal or #752 retry
  eligibility/attempt/budget/backoff change is introduced.

#### Implemented checkpoint and validation

- Source/test 9654837 (version 0.0.434) is pushed and exact-remote verified.
  The immutable scanner artifact published by the first source commit was
  independently read back; its Git blob matches the local fixed scanner.
  Running-container precheck is now mandatory independently of API/busy state.
  Ordinary stopped containers HOLD because no managed lifecycle provenance
  exists yet. This checkpoint does not claim startup enforcement.
- The implementation resolves actual image, configuration, selectors, mounts,
  process namespace and seed identity. It scans actual DB/WAL/SHM and obscured
  host seed through read-only existing engine-side bind mounts, not potentially
  auto-created named volumes. Reader containers use pre-existing exact images,
  no network, no healthcheck, dropped capabilities and verified owned cleanup.
  Unmodeled mounts, incomplete seed, conflicting identity and drift HOLD.
  No real Docker operation, deployment, upload or activation was performed.
- Seventy-four additive Docker cases cover these boundaries. The first focused
  gate passed 90 and failed one fixture that had not enabled WAL; enabling WAL
  retained every source/alias assertion. Two subsequent focused gates passed
  246/246. The first full gate passed 6670 and failed 34 installer cases because
  the immutable scanner pin was stale after the scanner extension. Updating
  that pin and its exact-ref fixture fixed the actual integration regression,
  without relaxing digest checks. The post-fix focused gate passed 295/295.
- The second full gate was intentionally cancelled for new-code descriptive
  identifier compliance; its runner exited after 59.524 seconds, with no
  timeout or owned remnants. It is not a passing or failing complete gate.
  Only new identifiers were renamed; lexical comparison retained all test
  strings, assertions, case names, timeouts and skips.
- Final exact full gate: 6704 passed, zero failures and 42 existing skips
  across 417 files in 405.03 seconds. All 1112 frozen source/test/tool/config/
  bundle hashes remained unchanged. Natural exit zero, no timeout, owned
  processes empty before and after cleanup. Exact ignored bundle is
  0.0.434-696706. Root and expanded-test types, architecture, syntax,
  source-aware privacy, bounded quality and whitespace passed. JavaScript/
  TypeScript function/nesting metrics remain unmeasured. Independent bounded
  source review found no actionable findings; QA scores are 4/4/5/4/4.
  These are local results, not remote CI; new commits skip exhausted CI.

### Next managed Docker lifecycle transaction

- Keep ordinary stopped precheck fail-closed. Before stopping, pin effective
  Compose configuration, exact candidate/reader/seed images, original service
  identity and mounted objects while running precheck succeeds.
- After a confirmed stop and before any seed/replacement/start, revalidate
  transaction identities and independently scan actual volume plus hidden
  seed. A previous successful snapshot or old completed seed is not authority.
  Preserve mounted-object identity across legitimate SQLite shutdown changes;
  freshly scan metadata/content rather than require old timestamps unchanged.
- After seed and before application start, scan again and qualify the exact
  not-yet-started candidate image/configuration/mounts. Start only that verified
  instance. Any failure leaves service stopped; no implicit old-binary rollback.
- Use in-process transaction provenance, not a new durable store. Replacement
  identity, image/configuration drift, unknown shared writers or cleanup
  consumers HOLD. A stopped PID alone does not prove operational isolation.
- Add zero-side-effect refusal, post-seed incompatibility, drift, stale-seed
  and exact-start regressions. Real platform and operational-isolation evidence,
  approved observation/activation policy, whole-order/extensions and the joint
  shared-wrapper/core/master seam using PR #754's existing journal still remain.
  This does not change #752 retry policy or create another journal.

### Managed Docker transaction library checkpoint

- Source/test 363dbd13 is committed, pushed and exact-remote verified. This
  changes only tool/test paths, so runtime 0.0.434 and the previously verified
  ignored bundle 0.0.434-696706 are unchanged under the tool-path exemption.
- The library binds the original live instance, exact precreated and never
  started candidate, fixed image identities, mounts, selected roots, hidden
  seed and an external isolation authority to one private in-process handle.
  The handle cannot be copied, serialized, forged, replayed or used out of
  order. No default isolation implementation or new durable store is added.
- Stop is followed by fresh actual-volume and hidden-seed scans. Legitimate
  shutdown metadata and Docker network detachment are accepted, while mounted
  object substitution still holds. Seed is freshly executed through the exact
  pinned container with the reviewed Compose program, fixed execution
  configuration and empty writable layer; historical seed success is not
  authority. Post-seed incompatibility prevents candidate start. Only the
  exact verified candidate may start, followed by actual namespace checks.
- Self-review and independent review found four defects and the source fixes
  retain every existing assertion: pinning a seed image did not pin its actual
  shell program; cleanup failure incorrectly released isolation; a reentrant
  verify callback could cancel then permit late dispatch; full inspect equality
  incorrectly rejected normal NetworkSettings changes. The final bounded
  independent static review found no remaining actionable P1/P2 findings.
  Failed owned cleanup retains the private handle and isolation for cancel
  retry; no old-binary rollback or untouched-container cleanup is introduced.
- Fifty additive lifecycle cases pass. The final focused gate passed all 207
  cases across four files in 44.34 seconds. The final full gate passed 6754
  cases, with zero failures and 42 existing skips across 418 collected files
  in 409.07 seconds. The full runner exited naturally, without timeout or
  owned remnants; all 1115 frozen input hashes, including the ignored bundle,
  remained unchanged. Root and expanded test types, architecture, syntax,
  source-aware privacy, whitespace and bounded quality checks pass. QA scores
  are 4/4/5/4/4; JavaScript/TypeScript function/nesting metrics are unmeasured.
  One local Vitest invocation/worker was used; no nested or remote CI ran.
- These tests use a Docker command shim with the real scanner, SQLite/WAL
  files and retained-source fingerprints. They do not execute the seed shell,
  prove a real Docker namespace or establish operational exclusion. The real
  external authority must exclude other submitters, cleanup consumers and
  start/remove/prune paths, and keep isolation after driver crash or uncertain
  cleanup. A local lock, true-returning callback or owner declaration alone
  does not establish that property.
- Actual caller integration is still absent: auto-deploy retains its generic
  stop then compose-up path. The next integration must replace that master
  path with a same-process driver over the private transaction and exact
  precreated candidate; no generic compose-up may follow or bypass it. Missing
  operational isolation must hold before stopping, and cleanup-held cannot
  become an ordinary exiting error that silently releases isolation. Existing
  serve shutdown and no-schedule controls do not cover other CLI/container or
  shared-root consumers. No honest automatic isolation authority exists in
  the current repository; choosing and implementing its real mapping is an
  operational prerequisite, not a PR #754 dependency or a new distributed
  lease authorized by this checkpoint.
- Ordinary stopped precheck still holds. Real Linux/systemd and Docker
  evidence, approved activation/observation budget, whole-order/extensions
  and the joint shared-wrapper/typed-core/master work using PR #754's existing
  journal remain. PR #754 was freshly verified open and unmerged at eeb2caf9.
  No retry eligibility, attempts, budget or backoff policy from #752 changes.
  No deployment, release, real upload or activation occurred; whole T-251 is
  unfinished and not deployable, with no reliable deployment ETA established.

### Qualified tail cleanup ownership checkpoint

- Source/test 3799e4b4 is committed, pushed and exact-remote verified. Runtime
  is 0.0.435 and the tested ignored bundle is 0.0.435-b55fb0. This is source
  safety for the existing explicitly qualified path, not activation approval.
- An executed baseline probe reproduced a qualified spool being renamed away
  and an unrelated file being created at its old path: seal had no matching
  original-descriptor fingerprint, yet discard removed the replacement. The
  original renamed file remained. Static review found a second raw unlink
  in negligible final-tail delivery before source qualification.
- Spool seal now closes its descriptor once, retains its first fingerprint
  privately and returns independent copies. Qualified discard requires the
  actual path to match that sealed original descriptor; missing identity,
  substitution, symlinks, post-seal mutation or unlink failure hold. Legacy
  and none-mode behavior remain unchanged. This adds no cleanup authority.
- StreamCapture rejects held empty-tail cleanup after stopping/draining only
  its own child, so it does not report successful discardedTail or reach the
  capture index rollback. Ordered negligible-tail finalization reuses the
  same guarded sink cleanup. Failure retains the WAL row and index reservation;
  abort preservation checks identity without gaining a new unlink operation.
  An earlier valid observed part remains valid rather than being rolled back.
- Self-review and independent review found and fixed replacement unlink, the
  second finalizer bypass and a logging callback that could throw before hold
  was latched. Hold now latches failure first and makes logging best-effort.
  The final bounded Standards/Spec review has no remaining actionable findings.
- Thirty-five additive cases in three new files cover descriptor lifetime,
  source/alias retention, both actual discard paths, ordered-session WAL/index
  retention, abort and throwing logging. Existing test files, assertions, skips
  and timeouts are unchanged. Focused validation passed 76 cases across six
  files in 2.15 seconds. The final local full gate passed 6789, zero failed,
  with 42 existing skips across 421 collected files in 410.09 seconds. The
  runner exited naturally in 410.597 seconds without timeout or owned remnants.
  All 1118 frozen input hashes, including the ignored bundle, remained unchanged.
  Root types, architecture, bundle, source-aware privacy, whitespace and bounded
  quality checks pass. QA scores are 4/4/5/4/4; JavaScript/TypeScript function
  and nesting metrics are unmeasured. No nested or remote CI invocation ran.
- New lifecycle cases use real local files and controlled fake children, not
  real ffmpeg, upload, Docker or operational-isolation evidence. The existing
  metadata fingerprint is not a content hash or an atomic check-and-unlink
  primitive. Pre-seal same-inode/same-size mutation and external TOCTOU remain
  outside this bounded proof under the existing single-writer/isolation premise.

### Next complete node containment slice and test-contract conflict

- Plan P0a explicitly includes node whole-order biliup recovery. The registered
  processor still uses negative archive lookup/count as watchdog retry or
  shutdown-safe authority, and remote count as a persisted-row append cursor.
  The legacy master finalizer exception does not exempt this node processor.
- The required source slice must retain actual ACK/archive facts and sources
  while refusing uncertain restart/retry/count-derived completion. A truly
  never-started slot-busy wait and unrelated safe retry/budget/watchdog behavior
  must remain. Reuse existing uncertain outcomes and stores; no parallel journal
  or change to #752 rejection eligibility, attempts, budget or backoff.
- Five existing positive expectations in the processor and stall suites require
  exactly the negative-query/count retry or count-derived resume/success that
  this plan forbids. The same inputs cannot honestly satisfy both contracts.
  They must be explicitly strengthened while keeping their scenarios, child
  termination/alert checks, known facts, source/alias retention and no-second-
  submission assertions. Do not hide behavior behind injected runners, a test
  mode, a new legacy bypass, skips, weaker assertions or frozen production code.
- This conflicts with the current additive-only QA constraint. No source/test
  change for this next slice has been made. Resolve that constraint explicitly
  before changing those existing expectations. This is a test-contract conflict,
  not a claim that PR #754 blocks node containment or that P0a is complete.
  Shared wrapper ACK/ref hardening remains inseparable from typed core/upload-
  call/master persistence using PR #754's existing journal/CAS. The PR was
  freshly checked open and unmerged at eeb2caf9; no merge/cherry-pick occurred.
- Actual operational isolation remains an independent deployment prerequisite.
  Decision: choose the real authority controlling every shared-root submitter,
  cleanup consumer and container start/remove/prune operation. Without it, the
  managed driver must hold before stop and remain isolated after uncertain
  cleanup or driver crash. Suggested direction is a trusted host-supervised
  maintenance control with actual platform evidence, not a local lock or a
  true-returning callback. No such authority or production adapter is claimed.
- Existing auto-deploy still has its generic stop/compose-up branch; the managed
  library is not a usable deployment path yet. Caller integration, real Linux/
  systemd/Docker evidence, selected observation/activation budget, whole-order/
  extensions, authoritative master generation/handoff and the joint receipt
  seam remain. No deployment, release, real upload or activation occurred.
  Whole T-251 is still unfinished and not deployable, without a reliable ETA.

### 2026-11-28: bounded node whole-order containment, not deployment readiness

- The node processor now holds a persisted archive before alias creation,
  archive queries, season callbacks or child dispatch. A remote count cannot
  choose a resumed append cursor or certify completion. A watchdog stop and
  negative archive lookup cannot authorize another transfer or certify a safe
  stopped job; both remain uncertain with sources retained.
- Dispatch latches when the wrapper actually invokes its supplied runner,
  before the supervisor call. Only a never-dispatched job without persisted
  archive facts may yield for slot-busy. Errors escaping the wrapper after
  dispatch are uncertain, including mixed explicit-rate-limit text, so the
  generic runner cannot treat that text as permission to requeue this job.
  Shared-wrapper internal line retries/count-growth success and the existing
  explicit-rejection eligibility, attempts, budget and backoff are unchanged.
- Self-review and independent review found and fixed loss of a newly known
  archive when slot release or the account gate throws after create: latch it
  inside the slotted callback first. Best-effort repair uses the existing row,
  asserts the lease before writing and retains uncertainty if the write fails.
  No second journal, queue, cleanup permission or shutdown proof was added.
- Five contradictory old positive expectations were explicitly strengthened:
  three negative-query watchdog retry/backoff outcomes and two count-derived
  resume/completion outcomes now require uncertain/no-retry/no-dispatch.
  All original scenarios and fifty-four old cases remain, including child
  termination, alerts, known facts and source/alias fingerprint assertions.
  Three other old cases have stronger assertions; eighteen new cases cover
  pre/post-dispatch slot-busy, real classifier-matching mixed rejection errors,
  checkpoint failure, post-create callback failure and lost-lease repair.
  No cases, skips or timeouts were removed or weakened. These three suites
  pass all seventy-two cases; this is not a claim of additive-only file edits.
- The first expanded-test type check exposed a zero-argument mock inference
  error. Corrected the mock declaration without removing its assertions; the
  final expanded-test and root type checks pass. The final static Standards/
  Spec review has zero actionable findings; QA scores are 4/4/4/4/4. The new
  test has 214 nonblank lines; function/nesting metrics remain unmeasured.
- The first full invocation was deliberately cancelled after fixture Git
  commits waited for interactive signing inherited from the host. It ran for
  533.602 seconds, exited on TERM and left no owned remnants; it is neither a
  passing gate nor a timeout. The second invocation disables signing only
  through its inherited per-process Git configuration, not repository/global
  configuration or changed test expectations. Keep both logs and receipts.
- Runtime 0.0.436 source/test 54f8abe0 is pushed and exact-remote verified;
  the tested ignored bundle is 0.0.436-5fe9dd. Focused validation passed 72
  cases across three files in 2.90 seconds. Final full validation passed 6807,
  zero failed, with 42 existing skips across 422 collected files (421 passed,
  one skipped), in 373.44 seconds. The runner exited naturally in 374.243
  seconds, no timeout and no owned remnants. All 1122 frozen input hashes,
  including the ignored bundle, remained unchanged before documentation edits.
  Root/expanded-test types, architecture, bundle, source-aware committed-diff
  privacy and whitespace checks pass. This is local validation, not remote CI.
- No remote CI was started because quota is exhausted. No real upload,
  recording, Docker operation, deployment, release or activation took place.

### Next independently actionable queue-extension containment

- The built-in upload-part processor already refuses unqualified work, but the
  generic runner currently calls extension validate/run before its result hold
  and extension recover before forcing uncertainty. Disk estimation is another
  callback before admission. Moving the hold ahead of those callbacks is a
  coherent P0a slice in this branch, independent of PR #754 or operational
  isolation. It is the current next implementation, not a completed gate.
- Preserve lease/attempt CAS, existing facts, blocked successors and sources;
  do not introduce a qualification switch or positive queue settlement. Hold
  persistence failure must not fall into generic retry classification. Existing
  recovery expectations that require the forbidden callback must be explicitly
  strengthened, not skipped or changed to an unrelated kind.

### Joint receipt integration and independent operational prerequisites

- Read-only verification confirms this branch has no master upload journal
  or its CAS seam. The existing journal on the still-open, unmerged PR #754
  candidate remains the only permitted authority. Its intent/submit/receipt
  path and atomic archive/part checkpoint must be updated together with the
  shared wrapper, target and typed core/upload-call consumers. Do not copy it
  into this branch, create parallel persistence or erase ACK/ref while waiting.
- Current wrapper count inference, deferred-derived target proof and core
  create/append receipt erasure remain. The next joint candidate must persist
  actual accepted/ref on the same journal entry even with deferred=false;
  ACK followed by landing/write failure or restart may only repair/observe,
  never repeat the original request. Preserve the approved rejection policy.
- Concrete integration decision: choose ownership and a coordinated candidate
  based on the existing PR #754 journal, under joint review. The current
  branch-only/no-merge/no-cherry-pick constraints do not provide that seam.
  No branch/base change, merge, cherry-pick or journal copy is performed here.
- Separately, real operational isolation of every shared-root submitter and
  cleanup consumer plus container start/remove/prune control is still absent.
  The managed Docker library is not wired into the master deployment entry.
  The same-process caller must retain its opaque token and real exclusion
  through stop/fresh seed/exact start and crash/cleanup uncertainty. A local
  lock, operator declaration or true-returning test callback is not authority.
  Real Linux/systemd/Docker evidence and an approved observation/activation
  budget remain prerequisites, not mock-derived completed work.

### Planned master and worker acceptance, not present deployment authorization

1. Finish the joint receipt/generation/whole-order implementation and fault
   matrix, then freeze and fully validate the exact candidate and bundle.
2. Inventory every participating node/root/owner and establish real maintenance
   isolation; confirm no recording/upload and no incompatible submitter or
   cleanup process can access protected work. Unknown status holds.
3. Install proof-aware readers on every possible consumer, or isolate old
   consumers from protected roots; keep protected writers disabled initially.
4. After separate scope/budget/activation approval, use master plus ONE worker
   as the first canary, not every node at once. Confirm exact deployed versions,
   reader compatibility and the same durable identities on both sides.
5. Exercise accepted restart with zero resubmission, held successors, delayed
   same-identity observation, cross-node receipt retention, mixed-version
   refusal and cleanup only after observed evidence with no final-source loss.
   Expand only after the canary evidence passes. Rollback pauses and retains
   proof-aware readers; it must not replay protected work on an old binary.

A real live room is not needed to unblock the current local fault gates or
missing integration. A later bounded real-room/account canary can validate
platform behavior but cannot substitute for these gates or authorize production
writes now. Whole T-251 remains unfinished and not deployable; there is no
reliable deployment ETA yet.

### 2026-11-28: queue extension pre-execution containment, not positive settlement

- The generic runner now claims upload-part only to persist an uncertainty hold,
  before calling extension disk estimation, validate, run or predecessor archive
  inheritance. Whole-order, rolling and missing workflow cannot opt out. There
  is no qualification switch or new positive queue executor. The former
  post-result guard remains defense in depth, not a reachable submit path.
- Orphan recovery selects the same uncertainty hold before extension recover,
  retaining the existing lease and attempts CAS, known archive/target facts,
  generation, sources and blocked successors. A hold write failure or owner-CAS
  rejection cannot enter generic retry or cascade as though persistence passed.
- Independent review found a P1 in the first shutdown version: after an initial
  hold write failure, generic interruptible shutdown could return pending and
  noninterruptible shutdown could mark cancelled, exposing history to ordinary
  GC. Both timeout branches now try the existing uncertain hold first; failure
  preserves running for takeover. Extension verifyStopped is never called.
  Already-held rows are not downgraded. The final bounded Standards/Spec review
  has zero remaining actionable findings.
- Thirty-one new cases cover workflow/low-disk callbacks, real local SQLite
  restart/fencing/CAS, exact source/hardlink/sidecar facts, no cleanup/retry and
  eight interruptible x initial-write-failure x shutdown-write-failure cases.
  All 76 original runner cases and 14 original chain cases remain. Twelve
  runner cases and the chain expectations were explicitly strengthened to
  pre-execution holds and zero callbacks, not silently removed or marked skip.
  Existing archive fixtures seed actual row facts before admission; an offered
  callback ACK that was never produced cannot fabricate a fresh archive fact.
  Attempt races now occur at the real finish boundary rather than an unreachable
  upload callback. Non-upload success/recovery/retry/budget cases are unchanged.
- Focused validation passes 121 cases across those three files in 5.06 seconds;
  the runner exited naturally in 5.488 seconds without timeout or owned remnants.
  Root and expanded-test types, architecture, bundle and whitespace pass. The
  new test has 295 nonblank lines; the two new helpers are 11 and 9 AST-measured
  raw lines. Universal function/nesting metrics remain unmeasured. The earlier
  mistyped checker command is retained as a failed invocation, not a passing
  architecture gate; the official architecture command passes.
- Runtime 0.0.437 source/test 06c3d03d is pushed and exact-remote verified.
  Final full validation passed 6838, zero failed, with 42 existing skips across
  423 collected files (422 passed, one skipped) in 379.88 seconds. The runner
  exited naturally in 380.305 seconds, no timeout and no owned remnants. All
  1123 frozen input hashes, including the ignored bundle, remained unchanged
  before this documentation update. Committed added-line privacy passes. QA
  scores are 4/4/4/4/4. No nested invocation was started.
- Synthetic historical-child fingerprints are injected; these local fixtures
  do not execute real uploads or certify Docker/systemd/operational isolation.
  No remote CI, deployment, release, real recording/upload or activation ran.
  The exact tested ignored bundle is 0.0.437-b0fc3f; do not rebuild merely to
  replace its parent-commit suffix after committing the frozen candidate.

The master receipt/journal seam, authoritative generation/handoff, complete
whole-order behavior, real deployment caller/isolation/platform evidence and
explicit observation/activation budget remain. The master-plus-one-worker
canary in the preceding checkpoint is still future acceptance, not current
permission to deploy or activate. A real live room cannot unblock the missing
integration or substitute for fault gates. T-251 remains unfinished and not
fully deployable; there is no reliable whole-feature deployment ETA.

### Actual next decision after the bounded current-tree review

The read-only inventory review did not establish another complete independent
source slice under the current branch-only constraints. This is not an exhaustive
defect audit. The next demonstrated coherent increment is the shared-wrapper/
target/typed-core/master receipt seam on the existing PR #754 journal/CAS.
Choose its joint candidate base and source owner without merging, cherry-picking
or copying that journal here; otherwise hold this integration rather than
creating a green partial adapter. The actual operational isolation authority,
managed caller and observation/activation budget are independent prerequisites.
No real-room test, repeated green gate or generic compose-up bypass resolves
those decisions. T-251 is marked blocked pending these explicit unblock steps,
not complete. Continue only genuinely unblocked work or new approved decisions.

### 2026-11-28: authorized joint journal baseline and actual receipt integration

The user resolved the joint-base/source-owner decision above: continue on the
existing PR #754 journal history, with the main implementation session owning
source changes. No repeated approval request is needed for that engineering.
The original T-251 branch remains separate and retains all its earlier tested
increments. The new joint candidate starts from the existing journal branch;
it does not yet include every original T-251 protection. Neither a merge nor
cherry-pick nor copied/parallel journal is used.

- The real shared append wrapper returns request-bound accepted/archive facts
  for protected calls, independently of deferred verification. Protected errors
  cannot become success from a count increase or fall through to another line.
  The target and typed core retain those facts into the existing master journal
  CAS. Accepted remains an unresolved intent with no completed parts, even when
  deferred verification is false. Restart holds it without another submission.
- Legal negative/unknown proofs and their actual references are retained, not
  erased or upgraded. Known archive identity is checkpointed only atomically
  with matching journal evidence. A committed checkpoint whose acknowledgment
  is lost is recognized by exact readback; conflicting CAS history is not
  overwritten. Explicit rejection retry policy and its budgets are unchanged.
- Initial joint focused validation failed four stale expectations after the
  target correctly retained unknown. The corrected six-file focused gate passed
  170 cases. The first full gate then failed 61, with 5821 passing and 42 existing
  skips across 391 collected files. It exited naturally, no timeout or owned
  remnants, with all 1073 frozen inputs unchanged. This is retained failure
  history, not a passing full gate.
- Those failures exposed synthetic fixtures that erased actual append receipts
  and inferred proof from the deferral flag. Unit void callbacks now explicitly
  model synthetic observation regardless of that flag; explicit results remain
  verbatim. The integration harness preserves the actual wrapper result and
  separately observes synthetic server member identity after a normal accepted
  invocation. It checks invocation token, archive object and identifier, full
  ordered native-member IDs and multiplicity. Count, basename and deferral are
  not observation proof. Lost responses do not enter the observer.
- Independent review found an aliasing P2 in the first synthetic model: mutating
  the wrapper's file array could shrink the expected membership set too. A
  private expected snapshot and a separate wrapper copy fix it; both in-place
  mutation and partial-copy regressions remain. Standards/Spec static review
  passes with no remaining actionable finding. This model is test evidence,
  not certification of real uploader/native-platform qualification.
- All 37 prior upload-retry scenarios remain. Four unsafe old positive cases
  are explicitly strengthened: two lost-response/count-success cases hold after
  restart without reposting, and both accepted/drop variants block successors
  and retain sources/sidecars. Cleanup/count-lag/final-readback negatives and
  explicit rate-limit positives remain. Three new suites contain 108 cases.
  Two pre-existing test-only type issues were narrowed without removing any
  assertions or changing expected values.
- Final expanded types, root types, architecture, bundle, source-aware working
  privacy and whitespace pass. Runtime is 0.0.438, exact ignored bundle
  0.0.438-f4c1f3. The expanded focused gate passes 480 cases across 15 files in
  19.30 seconds; natural exit, no timeout or owned remnants, all 1074 frozen
  inputs unchanged. Final full validation then passed 5941, zero failed, with
  42 existing skips across 392 collected files (391 passed, one skipped) in
  333.83 seconds. The runner exited naturally in 334.485 seconds, no timeout,
  with no owned processes before or after cleanup. All 1074 frozen input hashes,
  including the ignored bundle, stayed unchanged. Source/test fb160e61 is pushed
  and exact-remote verified on the existing PR #754 branch; the joint worktree is
  detached at that commit. The other worktree/local branch is not rewritten.
- Committed added-line privacy passes. QA scores are 4/4/4/4/4. The new suites
  have 341, 210 and 160 nonblank lines. The four receipt helpers are 16, 12, 19
  and four AST-measured raw lines; universal function/nesting metrics remain
  unmeasured. No remote CI, nested call, deployment, release, real upload or
  activation ran. Do not rebuild the tested bundle merely to change its suffix.

The next coherent integration selected here was the original P0a part-queue
containment across the runner, queue store, direct upload/cleanup processors and
rolling consumer. Its completed bounded checkpoint follows; this is not a claim
that the entire original branch has been consolidated.

### 2026-11-28: joint queue admission and real master polling containment

- Source/test d7d4820b is pushed and exact-remote verified on the existing
  PR #754 journal branch. Runtime is 0.0.439; exact tested ignored bundle is
  0.0.439-5d3daf. The joint worktree remains detached, with the other worktree's
  local branch untouched. No merge, cherry-pick or alternate journal is used.
- Generic upload-part admission holds before built-in/extension estimation,
  validation, inheritance, execution, recovery or stopped-process verification.
  Shutdown hold-write failure preserves running/uncertain history, never a
  fabricated safe pending/cancelled state. Existing lease/attempt CAS remains.
  The store rejects legacy confirmation import and unqualified completion/
  cleanup replay, including an existing done row. Direct built-in execution and
  cleanup preserve source and alias; the deletion guard now permits zero cleanup
  deletion calls while retaining its other three legacy pins and scan scope.
- The real rolling consumer uses the shared blocked outcome. It no longer uses
  archive counts to recover/import legacy delivery. External uploading, inherited
  parts and other historical facts are merged at the locked write boundary;
  conflicts or a missing/corrupt established sidecar hold instead of overwriting
  evidence. Held owner, heartbeat, closed time and update time are retained.
  A fresh empty start still admits normal queue rows; a blocked head never
  reports upload or dispatches successors across later flushes.
- Actual SQLite runner-to-master polling holds part-chain enqueue/done/partial
  receipts without upgrading them to archive checkpoints or master completion.
  Original generation, raw receipts, target state, archive facts, existing journal,
  files and hardlinks are preserved across both sides' restarts. The generic
  whole-order receipt mapping remains unchanged in this increment.
- Runtime gates exposed a real interleaving: sequence lookup can add a durable
  intent after the earlier guard, and persistence correctly merged it but flush
  still continued. A fresh post-sequence hold closes that dispatch gap. Another
  retained assertion exposed repeated sequence bookkeeping after a callback held
  the head; the latched early return now preserves that hold and ambiguity.
  Independent final bounded Standards/Spec review passes with no actionable
  finding, including the tighter deletion and historical-store tests.
- All earlier scenarios remain. Ten modified/new queue suites grow from 205 to
  324 cases, a net 119; two additional existing store/architecture suites retain
  their 74 cases. Unsafe positive expectations are explicitly strengthened, not
  presented as additive-only edits. Canonical sidecars are real per-source paths;
  historical done rows are explicitly seeded, not fabricated through a rejected
  import. No skip, timeout or unrelated retry-budget positive is weakened.
- Preserve the first focused failure: 540 passed and 18 failed, natural exit in
  20.397 runner seconds, no owned remnants. The second focused passed 554 and
  failed four in 17.69 runner seconds, also natural with no remnants. The third
  focused passed all 558 across 17 files. Its full gate passed 6058 and failed two
  obsolete deletion/import expectations, with 42 existing skips across 394 files,
  in 380.49 seconds; natural runner exit in 381.215 seconds, no owned remnants.
  All 1076 frozen inputs stayed unchanged before the targeted test repairs.
- The final expanded focused gate passed 632 across 19 files in 22.49 seconds,
  natural runner exit in 23.332 seconds, no owned remnants. The next full gate
  passed 6059 but hit the unchanged legacy WAL concurrency test's existing
  five-second timeout; it is retained as a failed full gate, not relabeled green.
  Source, tests, assertions and timeouts were not changed for the retry. Its
  isolated six-case diagnostic passed in 1.53 seconds, then the complete final
  full passed 6060, zero failed, 42 existing skips across 394 collected files
  (393 passed, one skipped) in 342.62 seconds. The runner exited naturally in
  343.368 seconds, no timeout, with no owned processes before or after cleanup.
  All 1076 frozen inputs, including the exact bundle, remained unchanged.
- Root/expanded-test types, architecture, bundle, working/committed added-line
  privacy and whitespace pass. QA scores are 4/4/4/4/4. The seven new helpers are
  three, three, five, 17, 16, 11 and nine AST-measured raw lines; universal function/
  nesting metrics remain unmeasured. No remote CI, nested Vitest, real upload,
  Docker operation, deployment, release or activation ran. Do not rebuild the
  tested bundle merely to align its suffix after the commit.

The next unblocked coherent increment is historical master-already-done
finalization. Existing done branches still reach season association and exported
finalizers before the journal guard, and count/no-baseline cleanup is not native
identity proof. Close the done/restart, direct finalizer/shared-cleanup, segment,
season and node-side completion paths together using the same existing journal
and ledger transaction/CAS. Preserve evidence and sources; do not let a commitDone
callback, request-level created/observed label or a count grant cleanup authority.
Cover CAS/write acknowledgment loss, concurrent archive/journal changes, pending
season history, stage already empty and direct export calls. This negative
containment needs no new owner decision; native positive qualification is separate.

Joint consolidation of the original T-251 protections, authoritative generation
and handoff, positive native identity qualification, complete whole-order and
extension coverage still remain. Real host-supervised isolation, the same-process
deployment caller and Linux/systemd/Docker evidence are independent prerequisites.
The observation/activation budget remains unapproved. A real-room canary cannot
replace these fault gates and is not authorized by this engineering decision.

## Joint historical finalization checkpoint (2026-11-29)

- Existing PR #754 journal branch source/test 298164d8, runtime 0.0.440, is
  pushed and exact-remote verified. No merge or alternate journal was used.
- Historical master-done, segment, season, direct finalizer/shared cleanup and
  node-side completion retain sources and evidence before irreversible actions
  when native member identity is unqualified. Existing journal/ledger CAS guards
  against concurrent archive and checkpoint changes. Request-level receipts,
  count equality and commit callbacks do not grant cleanup authority.
- Independent review found notification-Promise reentry; finalization now keeps
  the reporting latch until the asynchronous callback settles. Bounded final
  Standards/Spec review passes. These are negative holds, not positive proof.
- Final focused passed 237 across five files. Final full passed 6133, zero
  failed, 42 existing skips across 396 collected files in 402.70 seconds;
  natural runner exit in 403.793 seconds, no timeout and no owned remnants.
  All 1079 frozen inputs, including the exact tested bundle, stayed unchanged.
  Retain the earlier failed full gates; they are not retroactively green.
- Root/expanded-test types, architecture, bundle, added-line privacy and
  whitespace pass. New-helper AST measurements are bounded; universal function
  and nesting metrics remain unmeasured. No remote CI, nested Vitest, real
  upload, Docker, deployment, release or activation ran.
- Next consolidate the original explicit standalone UPOS path as a complete
  dependency closure: actual transport, durable accepted state, same-account/
  archive/native-member observation, exact source cleanup, recovery and
  CLI/handoff isolation. Preserve joint proof-only admission, typed request-bound
  receipts and the same existing journal/CAS; do not replace shared interfaces
  wholesale or weaken explicit-rejection retry positives. This does not qualify
  master whole-order/generation or authorize queue execution and activation.
- Real crash-surviving operational isolation, the managed deployment entry,
  Linux/systemd/Docker fault evidence and the selected observation/activation
  budget remain independent prerequisites. Whole T-251 is not deployable.

## Joint standalone UPOS consolidation checkpoint (2026-11-29)

- Existing PR #754 journal branch source/test 3fc19200, runtime 0.0.441, is
  pushed and exact-remote verified. The exact tested ignored bundle remains
  0.0.441-a0d113; its suffix is not rewritten after the source commit.
- Explicitly selected standalone UPOS delivery consolidates account-bound actual
  transport, durable accepted state, same-account/archive/native-member
  observation, bounded nonblocking observation wakes, exact-source retention and
  recovery, plus CLI/handoff isolation. Existing proof-only queue admission,
  typed request-bound receipts and the same joint journal/CAS remain intact.
  No queue executor, default observation budget or production activation is added.
- Integrate the three reviewed cleanup rounds at six paths: ten redundant
  passing cases and one file removed, not ten removed behaviors. Thirty-nine
  imported donor test files remain byte-identical; one other differs only by
  the reviewed framework-existence assertion deletion. No measured speedup is
  claimed and no further speculative deletion is authorized by this checkpoint.
- Final focused history remains 1242 original cases across 50 files, cleaned
  541 across seven files, and repaired live-gate 51 across one file. Full-v1
  naturally exited with 6794 passed, one failed and 42 existing skips; retain
  that failure. The old boolean-only confirmed fixture incorrectly expected
  settled delivery. Strengthen it to require recovery and add one distinct
  native-observed/no-queue-marker positive; this does not grant cleanup or
  repost authority and makes no runtime change.
- Final full-v2: 6796 passed, zero failed, 42 existing skips across 422 collected
  files (421 passed, one skipped), 342.95 seconds; runner naturally exited zero
  in 343.608 seconds, no timeout and no owned remnants. All 1111 frozen inputs,
  including the exact tested bundle, stayed unchanged before documentation edits.
- Root and original expanded new-case types, official architecture, exact
  bundle, committed added-line privacy and whitespace pass. Optional wider
  legacy-test typing is not green: cleanup comparison 50 to 49 diagnostics,
  and the live-gate scope one to one, both with zero added diagnostics. The
  inherited async helper signature and unrelated legacy fixture issues remain
  explicit. Quality measurements are bounded; universal JS/TS function and
  nesting metrics remain unmeasured. Independent bounded Standards/Spec review
  reports no actionable findings; QA scores are 4/4/4/4/4.
- Next consolidate node whole-order containment before alias/query/dispatch,
  preserving the existing joint receipt and explicit-rejection retry positives.
  This does not qualify legacy internal count-based append success, native
  positive whole-order identity or authoritative generation/handoff. Remaining
  original nonqueue rolling and extension protections must also be reconciled.
- Real crash-surviving host operational isolation, the same-process managed
  deployment entry and Linux/systemd/Docker fault evidence remain independent
  requirements. The observation/activation budget is unapproved. No remote CI,
  nested Vitest, real upload, Docker, deployment, release or activation ran.
  Whole T-251 remains unfinished and not deployable.

## Joint node containment checkpoint (2026-11-29)

- Existing PR #754 journal branch source/test `9394f7ef` is pushed and exact-remote
  verified. Runtime is 0.0.442; the exact tested ignored bundle remains
  0.0.442-3633a0. The bundle suffix is intentionally not rewritten after commit.
- A persisted archive identity now holds before archive counts, alias creation,
  lookup, or dispatch; count equality and unavailable/negative evidence cannot
  resume or settle the row. Dispatch is latched at the actual child call, and a
  successful create ACK is latched before slot release or account-gate failures.
  Lost leases block checkpoint repair. #752 retry policy and the joint typed,
  request-bound receipt/journal remain unchanged.
- Added 18 focused containment cases and strengthened 8 existing scenarios.
  Focused gate: 189 passed in 7 files (5.293s runner). Full gate: 6814 passed,
  zero failed, 42 existing skips across 423 collected files (345.94s Vitest;
  346.767s runner), natural exit, no timeout, no owned remnants. All 1112 frozen
  inputs, including the ignored bundle, remained unchanged. Root/new-case types,
  architecture, bundle, added-line privacy, whitespace and bounded independent
  Standards/Spec review pass. Universal helper-function/nesting metrics remain
  unmeasured.
- No remote CI, real upload, Docker operation, deployment, release, or activation
  ran. This increment does not qualify legacy internal append count/line success,
  native whole-order identity, or authoritative generation/handoff.
- Next reconcile original nonqueue rolling and extension protections with the
  same existing journal and request-bound receipt; do not change #752 retry
  eligibility, attempts, budget, or backoff.
- Crash-surviving operational isolation, the managed deployment entry, actual
  Linux/systemd/Docker fault evidence, and a selected observation/activation
  budget remain separate requirements. Whole T-251 is not deployable.

## Kiri precheck checkpoint (2026-11-30)

- Original-branch source/test aa3e50f6d0f8cdab331604c29dc8e97c9c3d14ba
  is pushed and exact-remote verified. The inventory recognizes only one exact
  C /etc plus A /etc/hosts Docker-generated metadata pair. Changed hosts,
  extra critical files, duplicates and the existing protected-layer cases
  remain blocked. Four cases were added without removing prior assertions.
- Final focused gate: 78 passed in one file, 17.11s Vitest / 17.821s runner.
  Final full: 6842 passed, zero failed, 42 existing skips, 423 collected files
  (422 passed, one skipped), 410.01s Vitest / 410.628s runner. Both naturally
  exited zero without timeout or owned remnants. They used one worker and
  NODE_OPTIONS=--max-old-space-size=500; V8 old-space is not a process-RSS
  cap. The final full also disables Git signing only for that process so Git
  fixtures do not wait on an interactive signer. No global/repository signing
  setting changed. The earlier interrupted full remains interrupted; the
  6841-pass superseded full is not evidence for the final extra test.
- Root types and architecture passed before handoff; the resumed final review
  found no further defect in the bounded two-file change. JavaScript syntax
  and whitespace checks pass. This tooling/test-only change neither bumps
  runtime 0.0.437 nor rebuilds the exact ignored bundle. There was no complete
  pre-gate frozen-input manifest for this increment; do not claim one. Final
  source/test/bundle hashes and original gate logs/receipts are retained under
  ignored output/t251/kiri-host-diff-final/, rather than only in OS temporary
  storage. No new Vitest or remote CI invocation was launched on resume.
- The actual Kiri context and daemon respond (kiri, Docker 27.5.1). The
  unauthenticated master tasks request currently returns HTTP 401, not an idle
  task list. The prior Docker inventory precheck remains unknown/HOLD, and the
  current running image cannot substitute for a proof-qualified new candidate.
  No production stop, seed, start, image build, deployment, release, real
  upload or activation took place.
- The joint base and main source-owner decision were resolved earlier. The
  existing PR #754 journal branch is still open/unmerged at 9394f7ef; its
  19-file uncommitted integration was inspected read-only and not copied,
  committed or modified here. Its earlier full-gate receipt does not establish
  final review or deployment readiness. The original branch has no master
  journal seam, so this fix does not claim node-to-Hub integration is finished.
- Remaining deployment blockers are actual joint integration, honest
  crash-surviving operational isolation over all shared-root consumers, the
  same-process managed deployment entry (not generic stop/Compose-up), real
  platform/fault evidence and the selected observation/activation policy.
  Node queues execute uploads locally; Hub only persists their factual receipts
  into the existing journal through its existing compare-and-swap boundary.
  No second queue, journal, distributed lease or retry-policy change is added.
  Whole T-251 is unfinished and not deployable.

## Out of scope

- No production spool=none enablement, disk-watermark product decision, or
  strong remote stop fence.
- No legacy/manual force relaxation.
- No master-to-worker queue migration or new distributed lease.
- No UPOS queue executor or positive reconcile-part settlement/runner cleanup
  chain; those require a separately qualified executor. Queue rejection and replay/
  cleanup bypass closure plus the minimum core/master typed seam ARE in scope.
- S2 independent stopRequestedAt, S3 capture-first/asynchronous preupload/full-
  spool disk behavior, and S4 strong fence remain deferred. Existing stop controls
  stay; this batch does not claim remote cancellation or fix capture/disk admission.

