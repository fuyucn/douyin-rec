# 068 单日稿件覆盖所有上传方式 — 设计

> 关联：#774 / T-261。前序实现：`plans/065_single_day_drafts.md`。本文件只描述设计，不含部署与启用。

## 1. 目标与语义（用户 2026-09-02 示例）

- 日期 = 这场直播的**开播日期**，按全局 `settings.timezone` 计算。
- 09-02 早上开播、当日无稿 → 创建；中午停播、下午再开 → **append 同一稿**。
- 09-02 晚上开播跨 0 点 → 仍属 09-02，同一稿；09-03 00:30 的**新场**属 09-03，新稿。
- 三种上传方式（收播后 `upload`、滚动 `rolling`、直播直传 `streamUpload`）同一语义。
- 检查发生在**每场 P0**（本场第一个要投稿的分段）：无当日目标则创建并把目标带进本场 context；
  下一场开播时再查一次，有则直接 append。
- 时区/开关变更只影响之后开播的场次；正在录的场次保持冻结值。关开关不解除绑定、不删文件。
- 稿件被删或满额 → 建新稿（记录原因）；投稿失败 → 继续按既有策略重试，失败记录在本地供人工处理。

## 2. 身份与数据模型

唯一日键：`(投稿目标 targetId, 账号 accountHash, 平台, 规范房间 roomSlug, 开播日期 date)`。

- `date = zonedStamp(startMs, settings.timezone).date`；`startMs` 是本场**开播时间**，
  在 P0 前冻结并持久化，重启/重连/回填只读。
- 一个日键只有一个稿件引用 `ArchiveRef`；同日后续场次 append。
- 一天一个执行者：谁上传谁持账（收播后=master，滚动/直播直传=录制节点）。同一房间同一天出现第二个
  执行者（切方式、多节点）不在支持范围，遇到即 fail-closed 保源，不开第二稿。

节点侧台账 `packages/app/src/daily-target-store.ts`（已实现）：

| 表 | 键 | 作用 |
|---|---|---|
| `daily_targets` | `dayKey` | `date`、`ref`（稿件）、`revision` |
| `daily_target_sessions` | `sessionId` | 冻结的 binding（开播时间、时区、账号、房间、owner） |
| `daily_target_rebinds` | `(dayKey, previous, next)` | 换稿审计：`archive-deleted` / `archive-full` |

API：`bind`（P0 解析/冻结）、`get`、`adopt`（建稿后记录 BVID）、`rebind`（换稿，带原因）。
所有写入短事务 `BEGIN IMMEDIATE`；冲突抛错并保源。

master 的收播后路径已用 `packages/orchestrator/src/daily-draft-ledger.ts`（键缺账号，按
`streamKey` 注册），设计与本表同构；本期**不迁移历史数据**，两套台账在各自执行者内保持权威。

## 3. 三种方式的插入点

### 3.1 收播后上传（master，已上线）

- 现有：`daily-draft-upload.ts` 的 `claimDailyDraft()` 在管线 P1 前认领日稿；
  `pipeline.ts` 用 `singleDayDraftSince` 判定是否纳入。
- 需补：① 稿件被删/满时走 `rebind` 语义建新稿（当前是 hold 到 `needs_manual`）；
  ② 账号进入日键（现键只有 platform+room+date），避免换账号后误 append 到另一账号的稿。

### 3.2 滚动上传（节点）

- 现状：`packages/app/src/rolling-upload.ts` 的 `resolveDeliveryContinuation`（约 1146 行）
  用「与上一场间隔 ≤ `SAME_BROADCAST_GAP_MS` 才续用上稿 BV」；间隔大就 `none`（新稿）。
  这正是「同日复播被拆成两稿」的来源。
- 改法：在写 create/append intent（约 105 行）**之前**调用 `DailyTargetStore.bind`：
  - 本场 P0：`bind`（`startMs` 取本场第一个分段的会话开始，时区取当前 `settings.timezone`）；
  - `snapshot.ref` 存在 → intent 固定为 `append` + 该 ref（无论间隔多久）；
  - 不存在 → `create`，成功后 `adopt`（BVID 落库）；
  - append 返回稿件不存在/满额 → `rebind` + 重新 create（只此一种情况允许新建）。
- 前缀/幂等仍用既有 per-session fence 与 native-part journal，不改其语义。

### 3.3 直播直传（节点 record 进程）

- 现状：`packages/zero-upload/src/live-pump-session.ts`
  - `submitLegacy` 第 252 行 `kind: state.bvid || state.aid ? "append" : "create"`；
  - `submitPartViaSubmitter` 走 upload-runtime driver 的 `ensureArchive`。
  两种路径都只看**本场自己**的 `state.bvid`，所以跨场必新建。
- 改法：
  - `LivePumpSession` 增加可选 `dailyTargets` 端口（store + platform + owner + timeZone）；
  - 每场 P0（`input.index === 0` 且无 `state.bvid/aid`）先 `bind`：
    有 `ref` → 把 `state.bvid` 设为该 BVID（持久化），kind=append；
    无 `ref` → kind=create，create 成功后 `adopt`（响应里的 BVID）；
  - 重启/重连：binding 已持久化，直接读回；未确认的 pending intent 仍按既有 WAL 规则阻塞，
    不重发、不换稿；
  - `state.bvid` 只在「自己建稿成功」或「日目标 adopt 成功」两种情况下写入，免得半途把别的场次稿件当成本场。
- `createdAt` 只是状态文件创建时间，不能当开播时间：新增 `broadcastStartMs`，在首次确认开播
  （第一段 sealed/提交前）写入，之后只读；老状态缺该字段时按状态文件 `createdAt` 兜底并标注。

## 4. 失败语义矩阵

| 情况 | 行为 |
|---|---|
| 当日无目标 | create → adopt |
| 当日已有目标 | append，不新建 |
| append 报「稿件不存在」 | rebind(`archive-deleted`) → create 新稿 |
| append 报「满额/不可再追加」 | rebind(`archive-full`) → create 新稿 |
| 网络/5xx/限流 | 按既有重试（限流退避 5 次）；失败留本地 pending，保源 |
| 结果不确定（超时） | 保源、阻塞后续 P、人工处理；**绝不自动 create** |
| 台账打不开/归属变化 | fail-closed 保源，不投稿 |
| 旧节点/旧版本无此功能 | 回落原行为（每日新建），并在状态里标注，不猜 |

## 5. API / UI

- 放开前：`packages/app/src/web/api/context.ts` 的 `zeroDiskRuleError` 与 `tasks.ts` 的
  `singleDayDraft` 校验只允许收播后；滚动/直播直传组合直接拒绝。
- 接线完成后：三种 `upload.mode` 均可勾选；仍然默认关闭，启用时间 `singleDayDraftSince`
  只对之后开播的场次生效；UI 文案注明「按开播日期合并，跨午夜算开播当天」。
- 任务详情展示：当日 `date`、目标 BVID、本场是 create/append、是否 rebind 及原因。

## 6. 兼容与迁移

- 不迁移历史稿件、不合并已存在稿件；老任务无绑定 → 按本场开播时间新建。
- 老状态文件无 `broadcastStartMs`/日键 → 兜底并标注，不猜日期。
- 旧节点（未升级）不认识新状态字段 → 保持原行为（每日新稿），master 侧不派发单日语义。

## 7. 测试矩阵

参数化跑三种方式：同日复播 append、跨午夜算开播日、00:30 新场新稿、宿主时区无关、
重启复用绑定、重连不换稿、回填幂等、并发只建一次、append 失败不回落 create、
稿件被删/满 → 新稿且留审计、台账不可读保源、旧状态兜底、跨日新稿、账号隔离、
切换上传方式只允许一个执行者。

## 8. 增量与门禁

1. 台账与解析（已完成：`DailyTargetStore` + 12 用例）。
2. master 收播后补齐账号键 + rebind 语义（含回归）。
3. 滚动接入（`resolveDeliveryContinuation` 前解析），补前缀/幂等回归。
4. 直播直传接入（P0 bind + adopt + rebind），补 WAL/恢复回归。
5. 放开 API/UI，跑全量 test / typecheck / 架构检查 / web build / bundle + 独立 review。
6. 不部署、不真实投稿、不自动启用、不迁移历史、不清源。

## 9. 待确认

- 同日间隔多久都算一稿（按开播日期，不设 30 分钟阈值）——与现有 rolling 的
  `SAME_BROADCAST_GAP_MS` 冲突，需确认后以日期为准。
- 稿件删除仅能由平台侧发现（append 报错）；是否需要额外的主动探测（每天开播前查一次 BVID 是否还在），
  还是等到第一次 append 失败再换稿（更省请求）。

## 实施状态（2026-12-04，draft PR）

已落地（默认关闭，未部署）：

- `DailyTargetStore`（节点台账）+ P0 `bind` / `adopt` / `rebind`（含 `archive-deleted`、`archive-full` 审计）。
- 直播直传：`LivePumpSession` 在首段前绑定当日目标，有目标走 append，create 成功后 adopt；仅明确「稿件不存在/满额」允许换新稿；
  台账异常、结果不确定一律保源阻塞。`broadcastStartMs` 在首次确认开播时冻结；重启/重连只读。
- 零盘下发带 `singleDayDraft` 开关（master 规则 → 节点），节点只在该开关打开时启用台账。
- API/UI：收播后与直播直传可开；普通 rolling 仍拒绝并指向 #788。

独立 review 指出的未完成项（启用任何房间前必须解决，PR 保持 draft）：

1. 跨场 append 未携带前一场分 P 前缀；提交器路径可能因前缀校验拒绝（safe）或缺少完整前缀校验（需补）。
2. 日级事务只覆盖 adopt，不覆盖投稿意图；两个同房间进程可并发 create（单执行者假设之外的场景）。
3. 切换上传方式/录制节点时，节点本地台账看不到另一种执行者的当日稿；无法证明同一目标时应拒绝投稿。
4. 旧节点不认识 `singleDayDraft` 字段仍会启用任务；下发前需按能力拒绝，不能静默降级。

### 阻塞处理（2026-12-04 第二轮）

- ② 投稿意图：`DailyTargetStore.beginIntent/finishIntent/clearIntent` 已实现；直播直传在持久化 pending 前认领日级 intent，
  成功才 finish（adopt/rebind + 释放），已知未提交才 clear，结果不确定保持占用；两个同房间进程无法同时建稿。
- ④ 旧节点：新增能力标签 `zero-disk-daily-draft`；master 只对声明该能力的节点（或本机）下发 `singleDayDraft`，
  否则按规则错误停用零盘，不静默降级。
- ③ 归属：日目标记录 owner，第二个执行者 bind 直接拒绝；跨执行者（另一本台账）仍是配置约束（一个房间一天一个上传方式），
  已写入残余风险。
- ① 前缀：直播路径从不下发 `acceptedPrefix`（仅 legacy/studio-submit 的完整远端列表路径），
  跨场 append 会保留远端全部分 P 再追加；无部分前缀替换路径。已核对调用链（`live-pump-session` 不传 acceptedPrefix）。

### 阻塞收口（2026-12-04 第三轮）

- ③ 跨执行者：收播后管线在 create 前也按标题查账号稿件列表（唯一命中 adopt、多条/列表不可用 hold）；
  直播直传同样处理。平台现有稿件成为跨执行者唯一真相，本地台账只是缓存。查表通过 `PipelineDeps.findArchiveByTitle` 注入，
  测试无网络时不启用。
- ④ 旧节点：改为真实能力探测——节点 `_node-capabilities` 返回 `dailyDraft`，master 由 ZeroDiskFleet 保存探测结果，
  `supportsDailyDraft` 接入 desired 构造；探测不到即按规则错误停用零盘，不再依赖配置标签。
