# 上传方式

本仓库只有三种上传方式。正常路径的分界是 **是否需要 Hub 整场合并/烧录**；节点分P上传不满足条件时会回落 Hub 管线（会 pull，可能只合成存档）。

| 用户可见名称 | 执行位置 | 拉回 master | 配置 |
|---|---|---|---|
| **Hub 合并上传** | master：拉回分段 → 合并/烧录 → 上传 | **是**（rolling 条件不满足时也回落此处；回落可能只合成存档） | `pipeline.upload.mode = "upload"` |
| **节点分P上传**（rolling，旧称边录边传） | 录制节点：每个封口分段先入节点持久队列，runner 上传；逐 P 独立 `observed` 回执后才清理该 P 源 | 条件满足时否；不满足回落 Hub 管线，会 pull 且可能只合成存档 | `pipeline.upload.mode = "rolling"` |
| **直播直传**（live） | 录制节点：边收流边直传，分 P 续稿 | 否 | 任务级 `recording.streamUpload = true` |

## 选择规则

```text
需要整场合成一个视频，或需要烧弹幕/聊天版？
├─ 是 → Hub 合并上传
└─ 否 → 节点分P上传（录制中逐段上传）
         或 直播直传（边收边传，不落整场）
```

- **Hub 合并上传** 只负责“必须合并/烧录”的场次。它的 pull 是为了让 master 拿到合并/烧录输入，不是为了默认上传。
- **节点分P上传** 是普通直播的默认路径：分段留在录制节点，先入节点本地 `proc-queue`（`upload-part`），提交被接受不等于完成；只有该 P 的独立原生 `observed` 回执匹配账号、稿件、P 标识与源指纹后才由 `cleanup-part` 删除该 P 源视频。清理按 P 独立发生，不等待整场其他 P 完成，不把整场 rsync 回 master。
- **直播直传** 是节点分P上传的流式子模式：不产出整场文件，按字节或时长上限结算分 P，失败时保留本地回退文件。

## 约束

- 节点分P上传要求规则恰好选择 **1 个节点**、关闭弹幕/聊天烧录；不满足时回落 Hub 合并管线（防重复投稿）。回落会 pull 到 master，且可能只合成存档而不走 Hub 上传。
- 没有新旧上传路径开关：节点分P上传固定使用节点持久队列。`accepted`/BV/源文件消失都不构成完成证明；`unknown` 提交绝不自动重放，保留源并转人工。
- 直播直传与节点分P上传互斥；直播直传需要该节点支持 `_zero-disk-report` 与分 P 回执。
- Hub 合并上传的分段模式（`steps.mergeSegments=false`）仍由 master 处理；只有“需要合并”的场次才建议走 Hub。
- 三种方式都遵守：上传确认后才允许清理；`.xml` / `.ass` 不得删掉最后一份；结果不确定时保留源并转人工。

## 当前实现注意

rolling 的生效值由 master 从 `upload.mode` + 「关闭烧录 / 恰好 1 个节点」闸门派生后下发，节点只读；`managedBy=hub` 只表示任务/规则信息由主控管理，不决定上传位置。rolling 不满足条件时仍回落 Hub 管线（会 pull，可能只合成存档）；节点上传失败或状态不确定转人工，不自动建第二稿。Hub 只消费节点回执投影，`accepted` 不阻断后续 P，整场完成不是逐 P 清理的前置条件。

## 代码落点

- 选路：`packages/core/src/zero-disk-policy.ts`、`packages/app/src/rolling-upload.ts`、`packages/cli/src/record-run.ts`
- Hub 合并：`packages/orchestrator/src/pipeline.ts`、`master-upload.ts`
- 直播直传：`packages/zero-upload`、`packages/app/src/live-pump-*`
- 分P队列：`packages/app/src/rolling-queue.ts`、`packages/proc-queue`、`packages/bilibili-upload/src/upload-part.ts`、`packages/processors/src/cleanup-part.ts`
- Hub 回执投影：`packages/orchestrator/src/rolling-proof.ts`、`packages/orchestrator/src/rolling-reconcile.ts`
