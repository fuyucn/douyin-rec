# 066 上传归属与 Hub 管理解耦

Issue: [#744](https://github.com/fuyucn/douyin-rec/issues/744)

## Goal

把「任务信息由 Hub 管理」与「上传在哪执行」分开：

- `rolling` 生效 → 录制节点建稿/分P上传，主控不 pull、不建稿，只做选优、台账、回读核验。
- `upload.mode=upload`，或 rolling 因烧录/多节点无法在节点执行 → 主控 pull 后合并/烧录，按规则上传或仅存档。
- 节点上传失败/不确定 → 人工处理，不自动创建第二份稿件。
- 新配置下一场生效；在跑场次与已有 `hubSkipped` 不热切归属。

## Scope

- 上传归属的单一判定改为读取 master 派生的 `rollingEffective`，不再以 `managedBy=hub` 短路。
- 保留非 rolling 的 master 上传路径；不改 `upload.mode` 字段、不新增 `upload.owner`。
- 更新 owner 测试、节点队列测试与文档；失败语义沿用现有 create/ambiguous/queue hold 守卫。
- 版本 patch bump，重新 bundle；不部署。

## Acceptance

- 受管 `rolling` 任务在节点队列出现真实 upload 行，不写 `skip-hub-owned`。
- 受管非 rolling 任务仍由 master 处理。
- 主控 rolling 收口不 pull；异常状态仍转人工。
- 全量测试、typecheck、web build、bundle 通过。

## 结果

PR [#776](https://github.com/fuyucn/douyin-rec/pull/776) 合并 `7c25e5e7`（2026-12-02），版本 0.0.453，未部署。

节点 rolling 使用 legacy 逐段上传；`rollingQueueMode` 仅保留给 master-owned skip 路径，rolling native receipt 未在本票实现。全量测试、typecheck、web build、bundle、xingchi GPT-6.1 ultra 审核与 CI 均通过。
