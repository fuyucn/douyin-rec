# 065 上传方式命名与文档

Issue: [#772](https://github.com/fuyucn/douyin-rec/issues/772)

## Goal

统一用户可见命名，并把「是否需要 Hub 整场合并/烧录」写成唯一分界：

1. **Hub 合并上传**（`upload.mode=upload`）：需要整场合并/烧录，master 拉回分段后处理上传。
2. **节点分P上传**（`upload.mode=rolling`，旧称边录边传）：节点按分段上传，不拉回整场。
3. **直播直传**（任务级 `streamUpload`）：节点边收边传，分 P 续稿。

## Scope

- Web i18n、房间/规则表单、流程摘要、队列/状态文案改名；保留旧「边录边传」作为辅助说明。
- README 增加上传方式 feature 表；新增 `docs/upload-modes.md`。
- 同步 `docs/architecture.md`、`docs/multi-node-sync.md`、`docs/mode-icons.md`、`AGENTS.md`。
- 不改执行路径、配置字段、源保留/清理语义。

## Acceptance

- 三种名称在 UI、README、docs、AGENTS 一致。
- 文档明确：只有 Hub 合并上传会 pull；节点分P上传/直播直传由节点完成。
- 全量测试、typecheck、web build、bundle 通过；版本 patch bump。

## 结果

PR [#773](https://github.com/fuyucn/douyin-rec/pull/773) 合并 `f51180dc`（2026-12-02），版本 0.0.452；全量测试、typecheck、web build、bundle、浏览器回归与 xingchi GPT-6.1 ultra 审核均通过。未部署。
