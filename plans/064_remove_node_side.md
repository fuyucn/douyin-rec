# 064 移除 nodeSide 上传与 nodeUpload whole-order 队列

Issue: [#769](https://github.com/fuyucn/douyin-rec/issues/769)

## Goal

只保留三种上传方式：

1. Hub 处理（收播后 master 合并/烧录/上传）
2. rolling（边录边传）
3. live（直播直传，rolling 的任务级子开关）

删除 `nodeSideUpload` 的 UI、规则字段、旧节点执行体和 nodeUpload whole-order 队列。

## Scope

删除：

- `packages/orchestrator/src/node-side-upload.ts` 及 `_node-pipeline` 调度
- `_node-pipeline` / `_node-result` / `_node-abort` 隐藏命令
- `nodeUpload` whole-order 队列：dispatch / poll / complete / status / config / queue / recover-order
- `sync_jobs.uploadPlan` / `uploadStatus` 的写入与消费（列保留给旧台账证据）
- Transport 的 `nodePipeline` / `nodeResult` / `abortNodePipeline` / `recoverOrder`
- UI 的 `nodeSide` 方法、`node_upload` 步骤、相关 i18n 与指标
- 只服务上述路径的测试、计划和文档

保留：

- `_node-capabilities` 与 `_node-status` 等 zero-disk / drain / 入队能力探测
- rolling 仍使用的 `upload-part` / `cleanup-part` 契约、native receipt 原语、proc-queue
- live-pump 的状态、回执、清理与 spool 保护
- Hub 的 master-upload、合并、烧录、清理与 upload gate

## Rolling stays

T-251 的 native receipt 与 `upload-part` / rolling queue 共用。用户确认 rolling 队列行为不变：继续按分 P 顺序入队、依次上传。因此保留 receipt 与 rolling queue；只删除 nodeSide 和 nodeUpload whole-order 队列。

若后续要求连 rolling queue 也回退到纯进程内上传，需另开计划并重新验收删除/清理语义。

## Residual

- `node_upload` 步骤名与 `uploadPlan`/`uploadStatus` 列保留：只用于读取已存在的旧台账并展示/阻断，不产生新任务。
- `node-upload-plan.ts` 只剩历史订单形状；没有派发、轮询或入队实现。
- 生产唯一曾开启 nodeSide 的规则按 `upload.mode=upload` 走 Hub；旧布尔字段不再被读取，配置文件在部署窗口清理。
- `_enqueue` 不再广告/受理 `upload-prep` 与 `biliup`。**残余**：旧 master 仍可能提交 `partWorkflow="whole-order"` 的 upload-part；当前 `upload-part` 执行器仍接受这形状，xingchi 复审将此列为 F1 BLOCK。是否删除该执行器及其测试待拍板。
- 残留 `nodeUpload` DTO 字段与 `node_upload` 步骤名只展示旧台账，没有派发或执行入口。

## Acceptance

- UI/规则只剩 Hub 处理 / rolling / live；没有 `nodeSide` 选项
- 后端没有 nodeSide 执行分支、没有 nodeUpload queue poller/dispatch
- 现有唯一 nodeSide 规则迁移为 Hub 处理（配置迁移记录在 issue）
- rolling / live 的源保留、确认、清理、XML/ASS 保护不变
- 全量测试、typecheck、arch、bundle 通过；版本 bump
- 已部署的 0.0.450 库不因本 PR 再次要求 schema 迁移；未使用的旧列保留并在 PR 记录

## Sequence

1. UI / 类型 / 规则投影删除，现有规则迁移
2. nodeSide 执行与 `_node-pipeline` 命令删除
3. nodeUpload queue 派发、poll、complete、status 删除
4. 移除死测试/文档，保留 rolling/live 回归
5. 全量验证、版本、bundle
