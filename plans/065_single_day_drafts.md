# T-261 · 单日稿件（#774）

## 目标与边界

默认关闭。只接纳开播时间不早于服务端启用时间的新场，已启用期间保持该时间不变；按平台、房间、配置时区的开播日期共享一个 BVID。跨日的新场新建稿件，跨午夜的同一场不拆稿。
不迁移历史稿件，不改变 rolling/live-pump/节点直传，不部署、不触发真实上传。

## 实施

1. 在房间与 Hub 规则配置/API/UI 增加开关；只允许 master 上传模式，拒绝不兼容模式组合。
2. 在现有本机 SQLite 增加日期目标与会话成员；选中节点清单全部可达后先登记同日成员、按 startMs 排序，事务化认领。无 BVID 的后续场等待，不另建；强制重跑也不能跳过未知顺序。
3. 首场 create，后续场 append；稿件与逐 P 上传 journal 同事务保存。重启恢复仍使用同一 target；append 失败保源转人工，禁止 fallback create。
4. API/任务详情显示日目标、BVID 和追加状态；关闭开关不改变已有任务的上传身份。
5. 回归覆盖默认关闭、排序、同日共 BV、跨日/跨平台/房间隔离、时区、空场、并发、重启和失败保源；完成全量测试、类型、前端构建与 bundle。

## 验收证据

- 2026-12-03：全量回归 4,918 项通过、42 项既有跳过；类型检查、Web 构建（含 TypeScript）、架构检查与 bundle 通过。版本 0.0.453 → 0.0.454。
- 日稿台账与上传测试使用模拟目标、独立测试 SQLite。覆盖日期/房间/平台隔离、先创建后追加、并发排序、重启、缺失或损坏凭据、追加失败保源及默认关闭。
- 登记失败重跑、重新启用后的恢复、暂停落库失败日志、空字幕分组均先得到失败回归，再修复到通过。
- 本地实跑使用隔离空数据根、零 worker、无上传账号和关闭定时调度的服务；新增房间的上传页显示开关默认关闭，切到 Hub 合并上传后可开启；取消后房间 API 仍为空。验证服务已停止。

## 自审发现 → 修复

1. 登记失败后，手动或强制重跑可退回普通建稿 → 持久化登记阻塞，未恢复登记前禁止普通重跑、强制重跑与新建任务绕过；恢复配置后绑定原日稿。
2. 关闭再开启导致启用时间更新，原登记失败任务不再满足日期门槛 → 仅对有持久化恢复标记且无上传证据的任务保留原资格；其他历史任务仍不追认。
3. 暂停日稿写入失败被吞掉 → 两条失败分支记录原始异常；保留原有活动成员与阻塞行为。
4. 空的可选字幕分组被正常跳过，却阻塞当天后续场次 → 只放行匹配且没有 journal 条目或分 P 凭据的可选跳过组；主视频提交证据、待处理及失败分组仍严格核对。

## 交付边界

代码提交审查，不部署、不真实上传、不清理线上源文件。未验证真实账号与远端投稿接口；上传及 ledger 改动命中 RISK 门禁，不自动合并。
本任务索引为 TODO.md 的 T-261。

## Live-direct extension (2026-12-04)

Issue #774 was reopened because PR #778 only covered post-broadcast uploads.
The user approved development and tests for the same default-off option in live-direct mode.
No deployment, automatic activation, real publication, historical manuscript migration or online source cleanup is authorized.

### Goal and data ownership

- One manuscript per platform, canonical room, submission account and broadcast-start date in the configured time zone.
- Freeze each broadcast's date before its first publication. Reconnects, restarts, midnight and backfills retain that binding.
- Borrow the executor's existing drec.db. A core contract describes publication ownership; an app store persists targets, session bindings and the full accepted native-part prefix. This is not another upload queue.
- Keep each broadcast's source fingerprints, part counts and cleanup authority in its existing checkpoint. A daily receipt never authorizes deletion.
- Freeze the execution owner before enabling a delivered task; missing capability, a changed owner or missing durable state must fail closed. Cross-node takeover is not implemented by an empty local daily store.
- Do not switch between Hub-post-broadcast and live-direct daily writers without proving they share the same target. Preserve existing validators until the complete live-direct path is safe.

### Publication and crash protocol

1. Bind the broadcast to its original date and account. Persist a day-scoped publication intent before HTTP; an unknown outcome never expires into permission to resend or create.
2. Persist the same operation identity in the broadcast WAL. Publish through the existing target and retry policy, not a new uploader.
3. Persist the accepted archive identity in the broadcast checkpoint, then commit the day operation with a matching revision. Preserve the full accepted native-part/title prefix across broadcasts and release publication ownership only for this exact operation.
4. Observe each accepted part independently. Final visibility must not block later publications; a lagging remote list cannot cause an edit to omit an accepted predecessor. Late observations cannot clear a later operation's ownership.
5. Preserve sources after uncertain publication, persistence failure, observation delay or platform limits. Pause and alert instead of falling back to a new manuscript.

### Work and acceptance

- [x] Add a node-local daily-target contract and SQLite store, including immutable session/date/account binding, serialized publication, idempotent accepted receipts and stale-write protection. Not instantiated in production.
- [ ] Integrate explicit operation IDs into the live checkpoint and recovery path; separate publication from per-part observation without weakening source-retention checks.
- [x] Add opt-in transport of the complete accepted prefix through streamed edits; cover a stale remote list with same-session and cross-session checkpoints. Production live callers do not yet supply this prefix.
- [ ] Deliver authoritative time-zone/enable-time context, persist execution ownership and gate older nodes before opening API/UI support for live-direct. Keep ordinary rolling upload unsupported.
- [ ] Run isolated SQLite/fake-target regressions for timezone boundaries, midnight/restarts, unknown outcomes, all persistence boundaries, concurrent writers, limits, stale receipts and source retention.
- [ ] Run repository gates and independent final review. Record evidence separately from the historical PR #778 evidence above; no real account or production process is part of these tests.

The first store increment is deliberately not wired into production. It cannot, by itself,
make the live-direct option available or establish cross-node uniqueness.

### Foundation verification (2026-12-04)

- Code checkpoint: 77b427e8 on the task branch. This is a validated foundation increment, not completion of T-261.
- Real disposable SQLite tests cover immutable dates/accounts, concurrent publication, uncertain outcomes, receipt replay, later observations and missing ownership history. The store borrows the existing database connection; it opens no additional runtime database.
- Isolated streamed-edit tests retain accepted predecessors when the remote list lags, reject manual metadata/list conflicts and keep accepted proof distinct from observed proof. Four new regressions failed before the metadata/ownership fixes, then passed.
- Focused foundation run: 113 tests passed in four files. The target capability contract also passed its 13-test file after updating its exact expected capability object.
- Final full suite: 403 files passed, one skipped; 5,076 tests passed, 42 skipped. One Vitest invocation, one worker, 1 GiB V8 old-space setting.
- Typecheck, lint, architecture check and bundle passed. Lint reported 23 existing tracked diagnostics, zero new and zero stale. Development version: 0.0.458; no release or deployment.
- Independent read-only review passed for the unwired foundation after metadata-conflict and missing-history regressions were fixed. This does not approve the pending production integration.
- The generated prototype initialized without JavaScript errors at 390 px and 1,280 px in an isolated offline browser. This is a proposal, not an implemented UI change.
- Remaining work is the live checkpoint/ledger handoff, authoritative start/timezone context, persistent node ownership, old-node gates and nonblocking per-part observation/source retention. UI/API support remains closed pending preview confirmation and those safeguards.

## All upload modes (2026-12-04, scope expanded by user)

The option must work for every upload path, with one shared semantics instead of three:

- Before creating a manuscript or appending a film, resolve the target by
  (submission account, platform, canonical room, broadcast start date in the configured time zone).
  If the option is on and the target exists, always append; never create a second manuscript for the same day.
- The date comes from `settings.timeZone` (global setting), never the host `TZ`.
- The date of one broadcast is frozen at its start: a session that crosses midnight stays on its start date.

Status and remaining work:

- [x] Post-broadcast upload (`upload.mode=upload`): shipped in main (PR #778) and enabled in production 2026-12-04.
- [ ] Live-direct (`streamUpload`): the create decision is still `state.bvid ? append : create`. A new session on the same
  day creates a second manuscript. Needs a day-target resolver injected into `LivePumpSession` (state `createdAt` as start,
  configured time zone, account from the checkpoint), plus binding on first create and checkpoint operation identity.
- [ ] Rolling (`upload.mode=rolling`): not supported; the API still rejects the combination. Needs the same resolver at the
  node driver's create decision, keyed by the node's own database, and the enable-gate/UI kept closed until the validator is safe.
- [ ] Shared regressions: timezone boundary (date changes at midnight in the configured zone), same-day append, cross-day new
  manuscript, midnight-spanning single broadcast, restart/reconnect reuse, append failure retains sources and never falls back
  to create, concurrent writers.
- [ ] Repository gates (full test, typecheck, architecture check, web build, bundle) and independent review.

## Design decisions after planner review (2026-12-04)

Adopted defaults for the six open questions:

1. Execution stays where the upload runs today: master for post-broadcast, the recording node for rolling and
   live-direct. Each uploading executor holds the authoritative ledger for the rooms it publishes; a room must have
   one executor per day. Multi-node same room or mid-day mode switches are out of scope and fail closed (source retained,
   no second manuscript).
2. Broadcast start is captured once and persisted with the session before the first publication; restarts, reconnects
   and backfills reuse it. Never derive the date from process start, upload time or completion time.
3. New broadcast vs reconnect is decided by the reliable live identity the executor already tracks
   (`liveSessionId`/session id). When it cannot be proven, hold the part for manual handling instead of guessing.
4. Time zone or option changes apply only to broadcasts that start after the change; already bound sessions keep their
   frozen date and target, and disabling the option never unlinks or deletes anything.
5. Same-day backfill and mode switches resolve the same day target and append in submission order; existing parts are
   never reordered or re-titled.
6. A full or deleted manuscript pauses publication with an alert; never auto-create a second manuscript.

Increments (each reviewable on its own, feature stays closed):

1. Revise this plan and the core contract; add the day-target resolver over the existing ledger and its tests
   (time-zone boundary, midnight-spanning broadcast, cross-day new manuscript, same-day append, restart reuse).
2. Wire the resolver into live-direct (`LivePumpSession`) and rolling (`runOneBiliupPart`/driver) create decisions,
   including the persisted operation identity and fail-closed paths.
3. Enable the API/UI combination for the three modes behind the same default-off switch.
4. Run the full gates and independent review; no deployment, no real uploads, no historical merge, no source cleanup.

### Clarifications from the user (2026-12-04, second round)

- Rooms are independent like the processing queue: several rooms may record at once, but uploads are serialized per room.
  No cross-room concurrency in the day target.
- The check happens at **P0 of the broadcast** (when the broadcast starts): if the day has no target, create it and carry the
  context through that broadcast; the next broadcast checks again at its own P0 and adopts an existing target directly.
- A time-zone change only applies to broadcasts that start after the change, never to the session already recording.
- Same-day backfill appends in submission order.
- If the bound manuscript was deleted (or cannot accept more parts), create a new manuscript: deletion always creates one.
  Every failed attempt is still retried and recorded locally so it can be handled manually later.

Node-side resolution lives in `packages/app/src/daily-target-store.ts` (`DailyTargetStore`): `bind` at P0 freezes the
broadcast start/date, `adopt` records the created manuscript, `rebind` records replacement (with reason and audit row).
Native per-part observation stays in the executor checkpoint.
