# Live-upload broadcast identity isolation — evidence

Issue: #293 (reopened; T-262). Date: 2026-12-04 (Asia/Shanghai).

## Symptom

Since the previous day, broadcasts on affected rooms recorded but did not create or append
an archive. The auto path never reached upload for the new broadcast.

## Root cause

- Live-upload state is keyed by room only and did not store the platform broadcast identity.
- `LivePumpStartup.recheckBroadcast` returned early whenever the old state had unobserved
  work, so the 30-minute same-broadcast heuristic could not roll it over.
- A legacy state (no submission proof version, archive identity set, parts unconfirmed)
  hit the protected-hold branch in `queueOwnership`, so each later broadcast ran spool-only.
- Because the state had no identity, a restart could not prove that the room was now in a
  different broadcast.

Production read-only check on both recording nodes (2026-12-04 12:19 Asia/Shanghai):

- 24 live-upload state files in total (13 on the first node, 11 on the second).
- 24/24 had no `liveSessionId`.
- 23/24 had an archive identity plus unconfirmed parts; 2/24 carried `queueManaged`.
- Last-write ages ranged 0.4–847 hours; source files were still present.

No production file, queue row, or task was changed during this check.

## Fix

- Persist `PlatformStream.liveSessionId` (Douyin `liveId`, Bilibili `liveTime`) in the state.
- Once the room is confirmed live, a different known identity archives the old state, its
  confirmation journal and activity marker as-is, then a fresh session opens. Sources are
  retained and old parts are never resubmitted.
- Same identity resumes normally; a missing incoming identity with a known stored identity
  fails closed for manual review.
- Archive order is state first, then sidecars. A fresh session clears stale sidecars left by
  an interrupted archive, so a crash cannot leave an orphan sidecar that blocks every later
  rollover.
- The runner stops only when two confirmed broadcast identities differ; a transient missing
  probe field does not abort a healthy session.
- Qualified delivery keeps its existing no-rollover guard.

## Verification (local worktree, single vitest worker)

- Targeted live-pump + stream-upload suites: 44 files / 573 tests passed.
- Full suite: 400 files, 4928 passed / 42 skipped; no failures.
- `tsc --noEmit` clean; `scripts/gen-architecture.mjs --check` clean.
- Bundle: `APP_VERSION=0.0.455-3f0736`.

New regressions in `packages/zero-upload/src/live-pump-broadcast.test.ts` cover:

- known new broadcast archives uncertain prior work and starts fresh (source and spool kept);
- same broadcast retains state regardless of age, observed or not;
- a different known broadcast rolls over inside the old 30-minute window;
- legacy state without identity is archived when the incoming broadcast has one;
- missing incoming identity cannot roll over known state;
- journals cannot confirm a new broadcast's reused part indexes;
- startup releases a protected legacy broadcast instead of holding the new one;
- stale live sidecars from a crash are cleared before a new session;
- invalid persisted identity fails closed.

## Residual risks

- Kuaishou and the hidden manual `_live-pump` path do not supply a broadcast identity; they
  keep the legacy time-gap rule and can still hold an old state with unobserved work.
- If the platform changes its broadcast id mid-broadcast, the runner stops before capturing a
  second broadcast; the remaining delivery finishes under the old session.
- Deleting archived states manually remains a human decision; the fix never deletes them.

## Deployment (2026-12-04, Asia/Shanghai)

- Master and both recording nodes run `0.0.455-0965e3`; bundle SHA-256 prefix
  `b1f2ce7d…`; previous node bundle kept as `douyin-rec.mjs.rollback-0.0.453`.
- Master image tag `douyin-rec:rollback-0.0.453-9a0508` kept for rollback.
- Release `v0.0.455` carries the amd64 worker archive whose bundle hash matches the
  deployed bundle.
- After the restart, both nodes logged `历史状态缺少直播身份,本场身份已确认; archived old
  state … starting a new submission` and created a new state with `liveSessionId`.
- One node then confirmed its first part into a **new** archive: the archive id does not
  match any archived old id and the part proof is `observed`. The other node's new
  session was still recording its first part.
- No old source, journal, or receipt was deleted or resubmitted.
