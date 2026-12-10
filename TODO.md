# TODO — Agent 工作台账

> 本文件是本仓库 **agent 工作的唯一待办台账**。管理规则见 `AGENTS.md`「任务与 TODO 管理」。
> 编号 `T-N` 稳定不变（引用/提交信息里用它指代条目）。
> 最后更新：2026-11-29

## 状态约定

- `[ ]` **待办** — 已明确、尚未开始
- `[~]` **进行中** — 同时最多 1–2 项；开始做才标
- `[!]` **阻塞** — 必须在该行写明阻塞原因与解除条件
- `[x]` **完成** — 完成后移到「已完成」，行尾补完成日期

每条至少写清：**做什么 + 为什么 + 验收标准**；有计划的挂 `plans/NNN_*.md` 链接。

## 进行中

- [~] **T-279 Unknown node queues stay open and sustained polling failures become visible (issue [#484](https://github.com/fuyucn/douyin-rec/issues/484), PR [#821](https://github.com/fuyucn/douyin-rec/pull/821))** — **What/why**: missing database or legacy authority stays unknown; only queryable processing tables and valid receipts grant authority. Track failures per affected broadcast, deduplicate alerts per node after five minutes, and retry failed notification callbacks without blocking healthy targets. A failed query ends only on validated recovery or durable terminal retirement; another active query retains its original time and node dedup. No upload replay, source deletion or new database. **Retirement rework evidence (2026-12-06)**: code 3126dbd40755a4071d0dac9b280b79d4af7f13bb; frozen runtime 19d220d reproduced 7 failures / 2 passing controls; final focused 3 files / 60 passed; local full 414 passed files / 5,187 passed tests / 42 skipped; typecheck, architecture, bundle and diff passed. Exact clean-source candidate lint: 922 files / zero diagnostics (preserved generated validation bundles are excluded by using the committed source snapshot, without changing lint rules). CLI/SSH authority sources are unchanged; previous real 14-case CLI and 14-case loopback evidence remains scoped to those unchanged surfaces, also exercised by the new full suite. Version remains 0.0.472 for this PR. **Status**: independent review BLOCK on 19d220d; retirement fix awaits the same reviewer on the new head and new-head CI. Known RISK is not a new approval request. Durable checkpoint, raw commands, SHA stamps and logs are retained in the owning worktree.

- [~] **T-261 Single-day manuscripts for every upload mode (issue [#774](https://github.com/fuyucn/douyin-rec/issues/774), reopened 2026-12-04)** — **What/why**: user (2026-12-04) extended the default-off daily manuscript feature to **every** upload mode (post-broadcast, rolling, live-direct): resolve the same-day target by account/platform/room/start-date in the configured time zone before any create, append when it exists, freeze one broadcast's date at its start (midnight included). **Acceptance**: frozen broadcast date/account, durable cross-session accepted prefix, restart without duplicate creation, nonblocking observation with source retention, fail-closed owner/capability gates. Development and isolated tests only; no deployment, automatic activation or real publication. [Plan](plans/065_single_day_drafts.md#live-direct-extension-2026-12-04).
  - Foundation: 77b427e8 adds the unwired daily ledger and opt-in accepted-prefix transport; 5,076 tests passed and independent foundation review passed.
  - 2026-12-04: node `DailyTargetStore` (P0 bind/adopt/rebind), live-direct wiring (`broadcastStartMs`, append/adopt/rebind, fail-closed), delivery flag, API/UI gates (post-broadcast + live-direct; plain rolling stays rejected → #788). 5,088 tests / typecheck / web build / bundle green on the branch; independent review raised four blockers (cross-session prefix, pre-create intent claim, cross-executor ownership, old-node capability), so the PR stays draft and nothing is deployed or enabled.

- [~] **T-264 Fast Oxlint and same-budget test feedback (issue [#785](https://github.com/fuyucn/douyin-rec/issues/785), 2026-12-03)** — **What/why**: add a correctness-focused lint command and reduce test overhead beyond the CPU-only speedup in #765. **Acceptance**: executable lint diagnostics, unchanged complete test discovery and isolation, single-worker before/after measurements toward 10x, full regression/typecheck/architecture checks and independent review. No CI edits, production policy changes or deployment.
- [~] **T-263 节点持久队列成为唯一分 P 路径（issue [#779](https://github.com/fuyucn/douyin-rec/issues/779)，2026-12-03）** — 移除新旧开关，封口分 P 进入现有节点队列；accepted 不阻断下一 P，逐 P observed 后独立清理；旧历史保留、不部署。计划：[plans/067](plans/067_rolling_queue_default.md)。

- [~] **T-256 增加本机可选快速全量测试入口（issue [#765](https://github.com/fuyucn/douyin-rec/issues/765)，2026-12-02）** — **做什么/为什么**：默认 `pnpm test` 保留 #756 的 1–2 worker 资源预算；新增 `pnpm test:fast`（75% CPU、最少 1 worker）供多核开发机跑全量。**验收**：默认 2 worker 141.58s、fast 51.54s（5,179 passed / 42 skipped，2.75x），类型/工具链类型/arch/bundle 通过；版本 0.0.448→0.0.449。**残余**：fast 的峰值 RSS 未采样，默认与 CI 不变。

- [~] **T-253 Bound Vitest resources and consolidate test execution (issue [#756](https://github.com/fuyucn/douyin-rec/issues/756), 2026-11-27)** — 默认测试入口改为 1–2 个隔离 fork（低核 1，其余最多 2），每个 fork 显式限制 `--max-old-space-size=512` 与 `--max-semi-space-size=16`；保留完整文件发现、隔离和现有断言。新增资源边界测试与独立 tooling typecheck（已接入 CI），并补 `docs/testing.md`/README 说明。已 rebase 到当前 main（含 T-254 的 worker scaling），按 #756 把上限重新收回到 2；无生产代码、版本或 bundle 改动。验证记录见 PR #757。


- [~] **T-254 Per-case regression contribution audit before further test pruning (issue [#758](https://github.com/fuyucn/douyin-rec/issues/758), audit completed 2026-12-08; integration pending)** — **What/why**: measure evidence-backed distinct historical catches for every current case before choosing cleanup candidates, including T-255 renames/consolidations and old-to-current scenarios; unavailable history is UNKNOWN, not zero. **Result**: reproducible inventory covers 5,229 cases; historical catch credit is UNKNOWN for all cases, so no safe deletion candidate is established. Present-day execution timing and token lineage are not regression credit. **Acceptance status**: inventory, evidence limits, full same-budget tests/types, architecture and zero-diagnostic lint pass; independent Standards and Spec reviews pass; no unique safety-coverage deletion, hidden failure, runtime change or deployment. **Write-back**: [Phase A results and retained-candidate shortlist](https://github.com/fuyucn/douyin-rec/issues/758). **Next**: draft [PR #822](https://github.com/fuyucn/douyin-rec/pull/822) is published; correct its initial privacy-gate evidence packaging failure and verify the new checks, then await integration. Publication and correction receipts belong in the issue; no automatic follow-up, merge or deployment. **Plan/evidence**: [plans/061](plans/061_test_prune_audit.md) and plans/evidence/t254-case-audit/. Accepted and claimed by this Agent.

  **Prior completed rounds (historical snapshot):** **T-254 精简重复与无业务意义的测试（issue [#758](https://github.com/fuyucn/douyin-rec/issues/758)，2026-11-29）** — **做什么/为什么**：按用户要求清理测试噪音，只删除有等价保留覆盖或明确不测业务的用例，不删失败换绿。**已验证补丁**：三轮累计删除 10 个通过用例（含 1 个重复文件，并非 10 种独立行为），第三轮只删同 describe 动态绑定测试已保留的 1 个初始 mkv 断言用例；保留测试体、断言、hook、skip、timeout 与发现规则不变，恢复/并发/证据/防重复上传/保源回归保留。完整基线 6060/0/42、394 文件、362.84 秒；首轮 6053/0/42、393 文件、434.82 秒；第二轮 6051/0/42、393 文件、316.27 秒；第三轮 6050/0/42、393 文件、326.46 秒（通过/失败/原有跳过）。类型、架构、输入冻结、差异检查及独立 Standards/Spec 复审通过。**限制/后续**：尚未证明提速或其原因；原 T-251 未完成改动及当时 100 个失败的保全记录不变，不用清理掩盖失败。测试提交 `444ee49f`、`deb1619d`、`f2b994cd` 已独立推送并核对远端 SHA，待集成，未合并或部署；无新证据不继续扩大删除。**计划与逐项保留依据**：[plans/060](plans/060_test_suite_cleanup.md)。

  **第四轮（2026-12-01，用户选「严格 + 策略/实现一起清」）**：在 `plans/061_test_prune_audit.md` 的逐文件清单上删除 295 个静态用例（318 个测试，5.3%）：严格 prune 82 个（文案/资产/类型/注释/源码接线/私有字段），策略与实现 213 个（`test/docs` 8、`test/scripts` 150、除 `layering` 外的 `test/arch` 41、CSS/i18n 守卫 8、proc-queue 源码守卫 2）。保留 `test/arch/layering`（`arch:check` 依赖它）；恢复/并发/证据/防重复上传/保源/兼容/安全重试回归全部保留。预合并结果 5732 passed / 42 skipped / 369 文件，v8 statements/lines 85.84%、branches 85.77%、functions 90.66%。合并当前 main（T-251，7224 tests）后：6909 passed / 42 skipped / 410 文件（净减 315，4.4%），v8 86.80% lines / 85.88% branches / 89.99% functions（main 加了代码与测试，不能与预合并基线直接比较）。把 main 扩展后的 live-pump 测试（249 静态 / 266 运行时）按 describe 拆成 8 个文件，用例不变；`vitest.config.ts` 从固定 1 worker 改为 max(1, min(4, 可用 CPU-1))，2 核 CI 仍为 1。合并后同机 1-worker 271.82 秒、4-worker 76.40 秒（3.56x）；100x 不可能，文件导入与真实子进程已有数十秒成本。类型、`arch:check` 通过；`pr-risk-scan` 因 `packages/**` 下的测试文件 路径命中敏感清单报 RISK，属于纯测试改动的误报，需 review 时说明。残余风险：门禁脚本自身的回归测试被删；架构只剩 layering 守卫；部分不可导入接线的源文本守卫被删（sync-receipt 的 7 条保留）。**证据**：`/tmp/t254b-full-final3.log`、两份覆盖率证据。未合并、未部署、无版本 bump/bundle。

  **合并（2026-12-02）**：PR #761 已合并（merge `0b3d0a44`），issue #758 已关闭；合并后 6,909 passed / 42 skipped / 410 文件，1-worker 271.82s、4-worker 76.40s。第四轮收口完成。

- [x] **T-255 测试跨层去重与同行为合并（issue [#762](https://github.com/fuyucn/douyin-rec/issues/762)，2026-12-02）** — **做什么/为什么**：跨层逐文件比对只找到 11 个同输入/同结果重复，删除其中 8 个非安全回归；为达到用户选定的减量区间，把 341 个 `it.each` 合并为循环、940 对相邻独立 `it` 合并为一个用例，断言全部保留。**验收**：6,951 → 5,203（−25.1%），5,161 passed / 42 skipped 不变；覆盖行 39,707 不变（86.77%）、branches 85.88%、functions 89.97%；typecheck / arch:check 通过。**残余风险**：失败会阻断同组后续用例；53 个带 hook 的文件仍有表驱动合并；timeout 取较大值。纯测试/文档，无版本 bump/bundle。**计划**：[plans/062](plans/062_test_dedupe.md)。（2026-12-02，PR #763）

- [~] **T-251 Node upload receipts and safe completion (issue [#755](https://github.com/fuyucn/douyin-rec/issues/755), 2026-12-01)** — Native node execution, durable receipt recovery and exact Hub completion are implemented. Candidate v3 GC passes 7,203 full-suite cases plus 126 focused retention/migration cases; bundle, typecheck and architecture checks pass with all 963 captured inputs unchanged. Five native findings and the legacy GC/tombstone P2 are cleared by bounded independent review; no actionable P1/P2 remains in that reviewed repair slice. Runtime candidate version is 0.0.445 (schema 8). Exact source snapshot, tested bundle and receipts are retained locally. Delivery remains blocked on the required Web artifact, supported Linux archive/image and real process/storage isolation; an upgrade is not proven upload-inactive merely by disabling observation. PR #759 is a merged baseline, not feature completion. Keep all sources; cleanup and real platform activation remain unqualified. Plan and acceptance: [plans/059](plans/059_node_upload_receipts.md). Stability review found 3×P2 + 1×P3 in the observation path; all four are fixed in `9bfd01bc` (version 0.0.447), and a GPT-6.2 independence review closed them with no new P1/P2/P3. No production rollout or remote CI run has started.
  **真机 canary（2026-12-02，隔离节点）**: 在 VPS1 隔离数据根用候选 bundle 走完整场原生队列：4 个分 P 实际媒体时长 171.46 / 169.69 / 171.46 / 121.81s（均 ≤180s），节点回执 4/4 为 submitted+accepted+observed（认证成员端点），同一账号同一稿件，P1 create、P2–P4 append，源文件 SHA256 与回执 transferSha256 一致；Hub 台账镜像全部观察并收口 done，私稿引用保留在本地证据。发现并修：整场队列生产者此前把观察策略写死为 null，新增 `hub.config.json#nodeUpload.observationPolicy` 显式选项（缺省仍为 null，旧行为不变）。修复后定向 105/105、全量 433 文件 / 7224 passed / 42 skipped、typecheck/arch/bundle 全过（修复后 bundle `623a0979…`；真机 canary 跑的是 `a12c7a27…`，之后又加了「已停止订单仅观察 + 原子 touch」增量，仅本地验证）。独立复审两轮：首轮 1×P2 + 3×P3 全部修复，终轮无遗留。发布准备：修复稳定性问题后版本 bump 到 0.0.447，`9bfd01bc` 本地提交（未推送、未部署）；重建 worker 包与 arm64 v7 镜像并从提交源码完成本地 Docker worker/master 资格（各 2 容器、`network none`、schema 8 命名卷、优雅退出、零租约、重建持久化、测试分配原样恢复）。


补充状态（2026-11-26，覆盖 T-250 上述旧 SHA/计数）：复审发现 `retryNode` 可绕过同一场上传证据判定；已在 master submit 入口拒绝无 BV 的节点上传历史，并加“禁止调用 create”回归，代码提交 `84e90adb`（本地，尚未推送），版本 `0.0.415`。定向 `master-upload.test.ts` 56/56；类型、架构、bundle、diff 与隐私门禁通过。最近一次完整本地 `pnpm test` 退出 1（终端未保留失败用例），不能视作全量通过；旧远端 SHA `3569e0a` 的 CI 也在未改的 `test/app/task-secrets.test.ts` 报 JSON 截断错误，尚未对新 SHA 或 base 复核。风险扫描仍为 RISK，人工 force 语义待 owner 决定，故不合并。未部署，master 与目标节点空闲状态尚未实测。PR 跟进调度 `ed69afab-3760-408a-a5f1-fb4f684edde8` 仍 active，但旧 hook 需用户在 Automation 中仅替换 command 并保留 180 秒超时。

- [~] **T-250 主控单文件限流安全回队（issue [#752](https://github.com/fuyucn/douyin-rec/issues/752)，PR2，2026-11-25）** — **做什么/为什么**: 仅对持久证据明确拒绝的单文件限流请求使用退避回队；未知回执、部分成功、非限流上传失败和历史无证据任务不自动重传。复用现有上传闸与冷却，停止/终态不复活。用户已在 #752 明确批准此限定行为。**验收（本地）**: 当前补丁定向 `master-upload.test.ts` 56/56；类型检查、架构检查、bundle `0.0.415`、diff-check 与隐私门禁通过。最近全量 `pnpm test` 退出 1，失败用例未保留；远端旧 SHA `3569e0a` 也有未改测试 `task-secrets` 的 JSON 截断失败，新 SHA 尚无 CI。**当前阻塞**: `84e90adb` 已本地提交但尚未推送；须取得新 SHA 的 CI 与独立复审。风险扫描仍为 RISK，且人工 force 对 legacy/无证明历史的边界需 owner 决定。未知结果继续 fail-closed，不自动重传。未合并或部署；部署须实测 master 与目标节点均无录制、无上传，且由人执行。PR 跟进调度 `ed69afab-3760-408a-a5f1-fb4f684edde8` 仍 active，但旧 hook 需用户在 Automation 中仅替换 command 并保留 180 秒超时。**计划**: [plans/058](plans/058_master_upload_retry.md)。PR3–5 与历史任务迁移不在本步范围。

- [~] **T-249 四库收口为「控制库 + 处理队列库」并把库放进 named volume（issue [#750](https://github.com/fuyucn/douyin-rec/issues/750)，2026-11-25）** — **做什么**: `db/drec-control.db` 一个文件装 tasks/settings/merge_jobs/hub_rules + hub 台账 `sync_*`(7 表) + `room_sessions` + `upload_limits`；`proc-queue.db` 保持独立（多进程 claim/租约独占 WAL）。`compose` 把 `db/` 改挂 named volume `drec-db`，新增一次性 `db-seed`（拷完跑 `integrity_check` 才落 `.seed-complete`）。**为什么**: #747 的 522 是 SQLite `-wal`/`-shm` 经宿主 bind mount 转发时视图分叉，只能重启容器恢复；顺带把「4 份 WAL/4 个连接/4 个备份点」收成一份。**验收**: 主控已部署 `0.0.406`，控制库 12 表 `integrity ok`、tasks 23 / sync_jobs 570 / room_sessions 192 / upload_limits 1 与迁移前一致；宿主侧对 bind 目录改名→改回，`/api/tasks`、`/api/hub/jobs`、`/api/stats` 仍 200（注入验证）。**剩余**: 两台节点当前都在录制（`recording:1`），按部署 guard 等收播后再升级，升级时旧库自动并入并保留原文件。

- [~] **T-247 生产默认数据根改为「家目录下的 drec/」（issue [#748](https://github.com/fuyucn/douyin-rec/issues/748)，2026-11-24）** — **做什么**: `DEFAULT_ROOT` 从「相对 cwd 的 `./output-data`」改成「家目录下的 drec/」（macOS/Linux/Windows 同一规则，由 `os.homedir()` 给出）；`DOUYIN_REC_ROOT` 及其专用 env 覆盖顺序不变；容器内不受影响（compose 显式 `/output-data`）；**dev 入口显式走本地**：`serve:local` 与 `dev` 都用仓库内 `./data-local`。同步更新 CLI `--help`、paths 注释、AGENTS.md 与 docs/cli.md 的过时说法。**为什么**: 主控数据根已搬出仓库到用户主目录下的 drec/，「相对 cwd」的默认值只会把裸跑/换目录的场景指偏（历史上出现过节点侧落错目录、限流库父目录缺失打不开）。**顺手修**: 三处测试依赖「默认根 = 仓库内空目录」，改成显式临时根（node-pipeline / web-api 的 worker 保护、db-path 的默认用例）——否则会打开真实节点库或读到真实房间规则。**验收**: 新默认值单测（纯值，不碰目录）、env 覆盖用例、全套 5700 passed / 42 skipped、typecheck 干净、版本 0.0.405 + bundle。

- [~] **T-246 主控 SQLite I/O 故障时接口永久 500，只能重启容器（issue [#742](https://github.com/fuyucn/douyin-rec/issues/742)，2026-11-21）** — **做什么**: 新增 core `classifySqliteError` / `isSqliteIoError`（按 `errcode` 主码 + 文案兜底，区分 io/locked/corrupt）；web 分发层把 I/O 故障映射成 **503 + 挂载/重启提示**（SQLite 原文同时进文案与日志）；`/api/hub/jobs`、`/api/hub/queue` 复用同一判定；队列 `doneCount` 不再把「读不到」报成 `done=0`（台账文件不存在仍按 #561 空态返回 0）。**为什么**: 2026-11-21 17:16 前后主控 `/api/tasks`、`/api/hub/jobs`、`/api/hub/queue` 同时失败（`disk I/O error`），只有 `docker restart` 才恢复；宿主机 `pragma integrity_check` = ok、容器内新进程新连接可读 → 不是数据损坏，是 WAL 的 `-wal/-shm` 在绑定挂载上视图分叉。**验收**: 注入 `errcode=10` 与真实 CANTOPEN → 503；非 IO 错误仍 500；健康空台账仍 200；`pnpm test` 全绿、`pnpm typecheck` 干净；版本 0.0.404 + `pnpm bundle`。**顺手修**: `test/docs/workflow-baseline.test.ts` 的 pin 是文档两次改写前的旧句面（main 上本已红），已跟上现行文案。**明确不做（另票需人拍板）**: 把 `<root>/db` 挪 named volume 或主控库停 WAL、compose healthcheck 自动重启——都改变运维/并发口径。
  **进度（2026-11-21）**: PR #743 已合并（两轮独立审查：首轮 BLOCK 7 条 → 返工 → 复审 APPROVE；CI 两个 job 通过、隐私闸门干净）。版本 0.0.404。issue #742 已转 `待验证`：还差部署后实跑（挑两节点无录制的窗口重建主控，确认同类故障回 503 + 挂载提示而不是笼统 500）。



- [~] **T-237 2026-11-20 全项目架构审查与改进批次（epic [#720](https://github.com/fuyucn/douyin-rec/issues/720) / sub #721–#728，2026-11-20）** — **做什么**: 由 xingchiapi/gpt-6.1-sol xhigh 做全项目架构审查，拆 6 个小审查；把确认的 8 个可独立项拆成 sub issue 并实现：配置坏文件 fail-closed、配置 RMW 事务、Hub 重试 UI/分段状态、台账读错误/DTO、平台注册/URL 匹配、直播直传 DB 路径、文档校准。**为什么**: 审查发现多处“看似成功/静默为空/前后端能力漂移”，且不能与既有 #419/#420/#484/#49/plans 049/051/052 重复。**验收**: 每项先补失败测试；集成分支通过全量 test/typecheck/arch/web build/bundle；PR 过 pr-gate/pr-risk-scan 与独立 review；不部署、不改上传投稿/删源/hub 规则。**计划**: [plans/056](plans/056_architecture_review_2026-11.md)。


- [~] **T-234 Offline dev archive readback (issue [#714](https://github.com/fuyucn/douyin-rec/issues/714), 2026-11-19)** — **Scope**: provide a dev-only view of simulated archive operations and update S3 to the current fail-closed readback contract. **Why**: the offline fixture has no matching view response, blocking S2 recovery and both pending PRs. **Acceptance**: recognized fake archives reflect actual part counts; unknown, malformed and mismatched observations preserve sources; no fake hook in real-interaction mode; focused and full regression, isolated S2/S3 evidence and independent review. No production runtime or policy changes and no deployment.
  **Progress (2026-11-19)**: 21 focused regressions pass, including four real-shell-phase timing checks. Latest full recheck: 5492 passed / 42 skipped, 118.17s; type, architecture, privacy and risk checks pass. The initial full run timed out in one unchanged queue test; its focused 32 tests and unchanged full recheck pass without raising a timeout or adding a skip. Warning-timing mutation: two failures; restored: four passes. Internal doctor/smoke pass and unknown archives are rejected. Corrected S3 passed 42/42. Final corrected S2 passed 28/28: both stop and pause preserve disconnected-node safety, recover to done with both candidates, retain sources and submit once. Earlier runs each failed one premature warning deadline; the patch checks both warnings within existing alert windows, preserves every budget and captures its baseline before the fault. The accepted scenario and image fixture hashes match the source; all three dedicated containers are running and unpaused. Independent review remains outstanding. Follow-up edits are uncommitted; no push, merge or deployment.
  **Replay handoff (2026-11-19)**: the fixture document now includes an internal-only replay procedure with a fresh data root, collision refusal and retained revision/image/log evidence. Command syntax, whitespace and document privacy checks pass; the new example was not executed and supplies no new scenario result. Publication still needs user approval. Dependent candidates must consume the reviewed shared revision and establish their own head-specific acceptance; alternate dirty-fixture results are not transferable.
  **Publication authorization (2026-11-19)**: the user approved committing, pushing and opening the PR through the publication card. This supersedes the earlier uncommitted and approval-pending notes. The implementation and ledger are committed separately; independent review and merge remain outstanding. No deployment is authorized by this action.
  **Follow review (2026-11-19, PR #715)**: exact published-head CI and the independent local full recheck pass (5492 passed / 42 skipped, 112.13s); an earlier clean-checkout run had six extra CLI skips before building the bundle and is not counted as complete coverage. Fresh-context auxiliary review found ambiguous duplicate credentials on disk: map conversion silently kept the last value. Six regressions reproduce four failures before the correction; requiring each sensitive credential exactly once passes all 27 focused tests, including startup and per-request revalidation. Corrected full regression: 5498 passed / 42 skipped, 111.32s. The guard correction and contract note are local follow-up work. Fresh isolated S2/S3 and final independent Opus review remain required before merge; prior accepted-stack evidence is not claimed for the changed preload. The published PR has an explicit merge hold and the issue is back in-progress while the correction is verified. No production operations or deployment.
  **Replay guard follow-up (2026-11-19)**: PR #715 is published. A shell-only reproduction found that the replay example did not refuse occupied dev image tags. Both tags are now guarded before startup; six tests execute the actual documented block with command shims, covering collisions, a dirty checkout, internal-mode isolation and failure propagation. The old example yields two failures; the corrected example passes all six. Latest focused result: 27/27; full regression: 5498 passed / 42 skipped, 123.41s; typecheck, architecture, privacy, risk and shell syntax pass. These shim checks are not another Docker scenario run. Existing startup isolation teardown is unchanged and its evidence-retention limit is documented. Review and merge remain outstanding.
  **Combined acceptance (2026-11-19)**: the two independent follow-ups are preserved in published candidate 57ac386d. All 33 focused regressions and the complete suite pass (5504 passed / 42 skipped, 117.63s); typecheck, architecture, privacy, risk and whitespace pass. A fresh, exclusively owned internal stack passes collision checks, doctor, smoke, S2 28/28 and S3 42/42; both stop/pause recovery and both retention branches complete. Running preload and entrypoint hashes match the candidate; final scenario hashes are unchanged, and all three containers are running and unpaused. The earlier fresh-stack build failed before container startup and is not counted as acceptance; the succeeding attempt uses the same approved context with per-command legacy/no-bake build settings, without changing scripts or gates. Prior stacks were not reused or cleaned. This note supersedes the earlier local/unverified follow-up status. Exact final-head CI and independent Opus review remain required; the merge hold stays until both pass. No production changes, real submissions or deployment.

- [~] **T-229 零落盘 CPU 热点阶段记录（issue [#352](https://github.com/fuyucn/douyin-rec/issues/352)，2026-11-18）** — **做什么**:整理现有 50 秒 CPU profile 并记录其环境限制。**为什么**:区分实际程序热点与 CPU steal / swap 的环境放大，同时不把单一受限节点的 CPU 结果外推为整体通过。**已得结果**:每次读取的 Buffer.from(data) 占 wall 32% / busy 约 54%；GC 为 0.8%，独立 Buffer.concat 热点未证实；结论只适用于当时 CPU steal 约 78%、swap 在用的小节点，不能外推健康节点。阶段报告见 [docs/perf/2026-11-zero-disk-cpu-profile.md](docs/perf/2026-11-zero-disk-cpu-profile.md)。**验收**:当前仅 CPU 阶段记录完成；补齐可复核的 heap / 内存 profile 结论、健康节点 profile、同码率 zero-disk 开/关比较后，才能评估开销并关闭 #352。#352 保持未完成。

- [x] **T-223 移除直播直传驱动 rollout gate（issue [#676](https://github.com/fuyucn/douyin-rec/issues/676)，2026-11-15）** — **做什么**: 依次修复旧 aid-only 状态兼容、拆分 CLI 编排并补可执行选路测试、完成当前产物稳定性验收，再移除 DREC_LIVE_PUMP_DRIVER；保留任务级上传选项和安全配置。**为什么**: 两套实现长期并存会漂移，但历史 0.0.388 canary 不代表当前草稿验收通过。**计划与验收**: [plans/055_live_pump_driver_permanent.md](plans/055_live_pump_driver_permanent.md)。全量回归、结构门禁、独立复审及真实运行证据缺一不可；本轮仅本地实现，不提交、不部署，线上观察票仍开放。
  **Live acceptance (2026-11-17, 一个公开直播间)**: 隔离验收主体完成——`queue-capture`（182.0s/110.5MiB 未确认，exit 1）→ `queue-handoff`（`queueManaged=true`、1 个 pending `upload-part`、exit 75）→ `queue-publish`（测试私稿别名 Q，upload-part/cleanup-part 均 done，确认日志 + 同步 before/after 删除证据）→ `recover-capture`（182.0s/110.9MiB，exit 1）→ `recover-publish`（整文件恢复 116.3MB 确认到测试私稿别名 R、exit 0、spool 已删）。共 6 个真实分 P（此前 4 个 + 本轮 2 个），生产未变、未停任何房间。**两处证据缺口**: ① 直接恢复删除走 `rmSync`，测试钩子只包 `unlinkSync`，缺同步 before/after；inotify 顺序显示确认态 rename 早于唯一 unlink 约 13µs，最终 state `confirmed:true`，记为测试钩子缺口；② 真实限流/退避未主动触发。**待人工删私稿**: 别名 Q、R（原值仅留在本地未跟踪验收记录）。
  **合并与部署（2026-11-17）**: PR #703 经独立 gpt-6.1-sol 复审 **APPROVE**（1 个 P2：fresh session 的并发 `submitPart` 在 pending 检查与 intent 写入之间的 await 后可双建稿；生产 finalization 现为串行，留跟踪）→ merge `0f9368ac`。三端升 **0.0.390**（master API `0.0.390-9368ac`；VPS1/VPS2 API `0.0.390-4fc287`），部署前均 0 录制/0 上传；worker 旧 bundle 备份、master 回滚镜像 `douyin-rec:rollback-0.0.389-10616b` 保留，worker fleet 已重连。issue #676 由 PR 自动关闭。**残余**: 限流未主动触发；直接恢复同步删除钩子缺口（见上）；P2 并发提交已由 T-224 修复。

  **Local checkpoint (2026-11-16)**: Local restructuring and whole-candidate readiness are complete; live stability acceptance is not. The candidate is 0.0.390-4fc287, exactly one patch above verified remote main 0.0.389; other uncommitted drafts do not reserve versions. All 60 touched production files pass strict structure (max function 60 lines; nesting 4), and all 66 pump exports are preserved. Final full regression: 5432 passed, 42 existing skips, 128.18s; typecheck, architecture, bundle, isolated HTTP smoke and whitespace pass. Full tracked-plus-untracked privacy scan now passes after anonymizing a copied help example and mapping local evidence; no rule relaxation or added skips. Independent Standards and Spec reviews found no actionable issues within their stated scope. Upload/cleanup RISK and authorized exact-artifact real acceptance remain open. Plan 055 contains the bounded private canary proposal and exact-artifact evidence map. No commit, push, deployment or production mutation.



- [x] **T-235 append 返回成功但分 P 未落地（2026-11 线上事故，issue [#716](https://github.com/fuyucn/douyin-rec/issues/716) → PR [#717](https://github.com/fuyucn/douyin-rec/pull/717)）** — **做什么**: `appendGroup` 在 rc=0 后按 `countParts` 确认服务端分 P 数真的增加 `files.length`；整窗稳定不符 → `[append-ambiguous]` 不换线重发（会重复分 P）；整窗读不到 → 回落 rc=0（删源前 10 分钟回读仍兜底）。**为什么**: 某场分段上传中某段的 append 返回成功、B站少一个分 P（后续段标题跳号），台账把全部段记成 done，直到删源前回读才转人工。**验收**: 成功路径新增 +N / 刷新后到位 / 整窗未变 / 多文件部分落地 / null 回落用例；e2e 新增「rc=0 但服务端未落地」故障场景；全量 5506 passed / 48 skipped，typecheck 通过。**现状（2026-11-20）**: 代码已提交并开 PR #717（0.0.394，已 bundle）；本地 stage 与节点源已按用户要求删除；线上稿件已补传缺失段并重排为 P1..P6（无需再处理）。**残余**: `before` 读不到时仍回落 rc=0（仅靠删源前回读兜底）；部署未做。**合并（2026-11-20）**: PR #717 merge `a279f87a`；bundle `0.0.394-76afa4` 已重建；未部署；issue #716 仍开（待验证）。

- [~] **T-236 直播直传整文件回退重试窗口 + fetch cause（issue [#718](https://github.com/fuyucn/douyin-rec/issues/718)，2026-11-20）** — **做什么**: 已封口后的整文件回退/未确认补传改用 6 次 2/5/10/20/30/30s 的有界重试；`putChunk` 保留 `error.cause`；直播路径保持 3 次 1/2/3s 快速降级。**为什么**: 线上日志显示短时 `fetch failed` 使首次回退在 36s 后即可恢复的窗口内误判失败，且错误只有 `fetch failed` 无法定位网络层原因。**验收**: 单测覆盖短抖动后成功、重试耗尽、cause 保留；全量 test/typecheck/bundle；issue #718，PR [#719](https://github.com/fuyucn/douyin-rec/pull/719)。

- [x] **T-227 plans/051 管线步骤注册表设计评审（2026-11-18）**
  — 评审 [plans/051](plans/051_pipeline_step_registry.md)，结论方向成立但不能按原稿直接 P1：分段模式不是单张 DAG、执行器 `PipelineDeps` 依赖边界未落地、上传驱动与低层包互相矛盾、步骤数写成 14（实际 13）、`select`/`pull` 不是执行器节点、清理失败语义未定。修订阶段为 P0 execution-trace 对拍 → P1 纯数据注册表 → P2 merge/node 执行器 → P3 分段模型 → P4 上传 port；评审见 [051_review_2026-11-18.md](plans/051_review_2026-11-18.md)。
- [x] **T-199 部署守卫带 Web 凭据并覆盖在途上传（issue [#645](https://github.com/fuyucn/douyin-rec/issues/645) → PR [#647](https://github.com/fuyucn/douyin-rec/pull/647)，2026-11-12）**
  — **做什么**: `deploy-precheck.sh/.py` 读取各节点 `config/web-token` 并带 `Authorization`；200 分支统计 `biliup / upload-part / upload-prep / reconcile-part / remux` 与新鲜 `phase=uploading` 结果文件；新增 `--node` 单节点模式；`auto-deploy.sh` 的 `wait_idle` 改为逐节点调用 precheck；`install-worker.sh --check-busy` 同样带 token 并把 `remux` 计入忙。
  **为什么**: 启用 Web 鉴权后守卫全部 401 → fail-closed 永远等待；同时 precheck 只数 `running.biliup`，auto-deploy 又完全不调用 precheck，重启可能打断不可逆的上传分P链。
  **验收**: 两处 guard 测试新增 200 分支上传 kind/结果文件用例并全绿；本机实跑 precheck 三节点判定正确；节点实跑 `--check-busy` 正确；全量 test/typecheck；部署后实跑带 token 判定。
  **现状（2026-11-12）**: PR [#647](https://github.com/fuyucn/douyin-rec/pull/647) 已合并（merge `28380b45`，版本 0.0.366）；三节点均已部署 0.0.366，实跑 precheck 带 token 判定正确，在录节点正确 BLOCK。

- [x] **T-200 分P上传别名在清洗后去重（issue [#646](https://github.com/fuyucn/douyin-rec/issues/646) → PR [#647](https://github.com/fuyucn/douyin-rec/pull/647)，2026-11-12）**
  — **做什么**: `@drec/core` 新增 `resolvePartAliasStem(title, index, used)`：先 `partTitleToFilename` 清洗/截断，再在清洗后的 stem 上去重并补 `-P{idx}`；节点侧、分段侧、rolling 侧三处上传别名统一调用。
  **为什么**: 分段侧与节点侧曾各自在原始标题上去重、之后才清洗；两个不同标题（或 60 字符截断后）会落到同一 `.upload/<stem>.mp4`，第二次硬链接覆盖第一次 → 重复上传同一段、丢一个分P。
  **验收**: core 用例覆盖清洗后同名与不可清洗标题；节点侧两分P模板不含 `{part}` 得到 `stem` 与 `stem-P2`；撤修复单测 FAIL；全量 test/typecheck/bundle；版本 0.0.365→0.0.366。
  **现状（2026-11-12）**: PR [#647](https://github.com/fuyucn/douyin-rec/pull/647) 已合并；全量 5231 passed；三节点均已部署 0.0.366。

[x] **T-201 抽出 hub 组装层 @drec/hub-compose（audit 2026-11-10 C / plans/045 P1-3，第一刀，2026-11-12）**
[x] **T-202 台账历史删除改由 orchestrator 拥有（audit 2026-11-10 C / P1-3 第二刀，2026-11-12）**
  — **做什么**: 把 deleteHubJobHistory 从 packages/app/src/hub-jobs.ts（写连接删五表 + job.log）搬到 @drec/orchestrator 的 ledger-history.ts；web 侧改由 deps.deleteHubHistory(syncDbPath, roomKey) 注入调用，serve 与 cli 负责接线；app 只保留只读访问。
  **为什么**: 台账 schema 属 orchestrator（SyncLedger 写），app 另开一条可写连接删表 = 一份 schema 两个所有者（audit 明确点名的分层缺陷）。
  **验收**: 事务与等锁语义逐行等价（BEGIN IMMEDIATE + busy_timeout=3000 + 缺表跳过）；删除用例（五表 + 双位置日志 + 回滚触发）全绿；全量 pnpm test / typecheck / bundle；部署后线上删房间/删规则实跑一次。
  **现状（2026-11-12）**: issue [#650](https://github.com/fuyucn/douyin-rec/issues/650) → PR [#651](https://github.com/fuyucn/douyin-rec/pull/651) 已合并（merge `ff94dd2c`，0.0.368）；三节点已部署 0.0.370。线上删除路径已实跑：合成台账行 + 真实日志文件 → 删除返回 deletedHistory: 1，行、规则、日志同时消失（接线缺陷由 #653 修掉）。
  — **做什么**: 新建 `@drec/hub-compose`（rank 4.75，介于 orchestrator 4.5 与 cli 5）；把 `cli.ts` 里 web 读 hub 状态的访问器（录制/零落盘/滚动/资源池快照）与 hub 动作代理（retry/stop/ack/runNow/排空探测/日志代查/发件箱）、`SyncGate` 一起搬进去，改由具名 setter 注入；`cli.ts` 只保留 hubStarter 本体与接线（2778 → 2600 行）。
  **为什么**: `cli.ts` 承担了本该属于组装层的跨包接线（web ↔ orchestrator ↔ app），web 只能读 cli 内部变量拿 hub 状态；这是 045 P1-3 的第一刀，为把 `hubStarter`（约 1060 行）整体下沉做容器。
  **验收**: 纯搬迁、行为不变——`pnpm typecheck` 0 错、全量 `pnpm test` 343 文件全绿、`arch:check` 通过（README 包数/AGENTS 目录树/RANKS/架构文档同步）、`pnpm bundle` 生成 0.0.367。
  **现状（2026-11-12）**: issue [#648](https://github.com/fuyucn/douyin-rec/issues/648) → PR [#649](https://github.com/fuyucn/douyin-rec/pull/649) 已合并（merge `97c71864`，0.0.367）；三节点已部署 0.0.367-b8ff9a，fleet 两个节点回报同版本、任务同步 applied=4/8/15、web 200。

[x] **T-203 hub 启动编排迁入组装层（audit C / plans/050 第 1 步，2026-11-12）**
  — **做什么**: 把 `cli.ts` 里约 1043 行的 hub 启动编排整体搬进 `@drec/hub-compose`，导出 `createHubStarter(deps)`；CLI 只留装配调用与两处仍属它的注入（本机房间探针、上传账号分键）；搬迁后 CLI 1526 行（2603 → 1526）。
  **为什么**: 这团编排占 CLI 四成篇幅，混着跨包接线与启动细节，继续动上传轴/节点侧时边界不可读；下沉后组装层成为单一 hub 装配点。
  **验收**: 逐行归一化对比零差异（除两处注入改名与两行注释）；HubStarter 19 个成员全保留；源码守护测试改为读 CLI + 组装层且断言不改；`pnpm typecheck` 0 错、全量 `pnpm test` 5232 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.369→0.0.370。
  **现状（2026-11-12）**: issue [#654](https://github.com/fuyucn/douyin-rec/issues/654) → PR [#655](https://github.com/fuyucn/douyin-rec/pull/655) 已合并（merge 1f0a8be6，0.0.370）；三端部署同版本 0.0.370-8431d9，fleet 两节点回报同版本、任务同步 applied=4/8/15、零落盘回执正常。独立 review 结论 PASS（P2 缺依赖已修）。
[x] **T-204 平台登录态下发拆成 cookie-sync（plans/050 第 2 步，2026-11-12）**
  — **做什么**: 把 hub 同步 tick 里内联的平台登录态下发（issue #563）搬进 `packages/hub-compose/src/cookie-sync.ts`，导出 `createCookieSync({ store, warn, log })`：`beginRound()` 取本轮快照（读失败只告警一次、不抛）、`pushTo(worker, transport, round)` 负责 `shouldPushCookies` 闸门、按 worker 的告警去重与 verdict 判定；tick 只留一行调用，仍保持在任务同步之前。
  **为什么**: 这团二十多行的静默失败高发区（指纹只有真到位才记）混在 500 行的任务同步循环里，改任务侧时看不清边界；独立成模块后失败语义可单测，不必启动整个 hub。
  **验收**: 逐行等价搬迁（闸门、四个去重结构、告警文案、旧 bundle 与未送达的区分全部不变）；新增 5 条用例（本机跳过/空登录态、复核窗口内不重推、旧 bundle 只告警一次、rejected 不记指纹且下轮重试、读失败不 reject tick）；接线守护测试改读新模块并钉住 tick 调用；撤修复三处（指纹写进 `!verdict.ok` 分支、去掉 local 守卫、删掉 tick 调用）分别变红；`pnpm typecheck` 0 错、全量 `pnpm test` 344 文件 5238 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.370→0.0.371。
  **现状（2026-11-12）**: issue [#656](https://github.com/fuyucn/douyin-rec/issues/656) → PR [#657](https://github.com/fuyucn/douyin-rec/pull/657) 已合并（merge ee0d8ae2，0.0.371）；master 与 vps2 已 0.0.371-22a265（fleet 重连、任务同步 applied=4/8/15、零落盘回执照常；无 `登录态下发` 行 = 指纹命中后按闸门跳过，属预期），vps1 仍为 0.0.370-8431d9（`--stage vps1` 等满 12 分钟仍未空录：8 任务里 1 个在录，按 guard 跳过不改动），下次空录后重跑同一条命令即可。本轮三次独立 review 派发均因模型侧 502/超时未返回结论，改由逐行比对 + 三处变异验证替代，CI 绿。

[x] **T-205 任务同步循环拆成 task-sync（plans/050 第 3 步，2026-11-12）**
  — **做什么**: 把 hub 每轮的任务对账循环（约 145 行）从 `createHubStarter.start` 搬进 `packages/hub-compose/src/task-sync.ts`，导出 `createTaskSync(deps)`；零落盘能力门控与回执轮询留在 starter，以 `beginRound` / `finishRound` 注入。轮次顺序不变：边录边传重算 → 零落盘门控 → 平台登录态下发 → 逐节点下发 → 回执轮询。
  **为什么**: 这轮循环握着 force 累积、回执写入、本机硬停与 drain 例外、坏配置告警去重四处易错语义，混在 900 行的启动编排里既没法单测也看不清边界；独立后 starter 只剩装配与零落盘胶水。
  **验收**: 逐行等价搬迁（SyncGate force 与补跑递归、期望版本/同步失败回执、本机 pending 硬停 + `enabled=false && drain=true` 跳过、跳过原因去重与告警文案全部不变）；新增 4 条用例（force 透传、drain 例外、apply 抛错写 syncError 且不外抛、跳过原因只告警一次）；撤修复两处（关掉 drain 判断、关掉 syncError 写入）分别变红；接线守护与零落盘顺序守护改用跨模块断言；`pnpm typecheck` 0 错、全量 `pnpm test` 346 文件 5243 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.371→0.0.372。
  **现状（2026-11-12）**: issue [#658](https://github.com/fuyucn/douyin-rec/issues/658) → PR [#659](https://github.com/fuyucn/douyin-rec/pull/659) 已合并（merge 5586af8b，0.0.372）；master 与 vps2 已 0.0.372-cdccfa（fleet 重连、任务同步 applied=4/8/15 与搬迁前逐项一致、零落盘回执照常），vps1 仍为 0.0.370-8431d9（任务 #34 `347071634383` 一直在录，两次 `--stage vps1` 各等满 10/12 分钟后按 guard 跳过），等它收播后重跑同一条命令。独立 review 仍因模型侧无响应未返回结论，本轮以逐行比对 + 两处变异验证 + CI 兜底。
  — **插曲**: 新用例最初误用了已存在的 `test/app/task-sync.test.ts`（53 条 `applyRemoteTasks` 用例），导致全量测试少 48 条；已改名为 `test/app/hub-task-sync.test.ts` 并恢复原文件。

[x] **T-206 零落盘编排拆成 zero-disk-sync（plans/050 第 4 步，2026-11-12）**
  — **做什么**: 把 master 侧零落盘编排（`ZeroDiskFleet` 构造、目标清单、每轮能力门控、回执轮询、控制台快照、投递账本）从 `createHubStarter.start` 搬进 `packages/hub-compose/src/zero-disk-sync.ts`，导出 `createZeroDiskSync(deps)`：`allowsPush` / `liveRooms` / `targets` / `beginRound` / `finishRound` / `delivery` / `clearSnapshot`；starter 只装配并把它交给 spec builder、task-sync 与 stop 路径。
  **为什么**: 门控 + 轮询 + 快照是「节点自报、master 记账」这条链的边界，散在启动编排里既没法单测，也让 task-sync 的注入面含糊；独立后 050.5 只剩动作代理。
  **验收**: 逐行等价搬迁（fleet 选项与 TTL、目标清单规则、blocked 重置与 last-good 清理、告警文案、stop 清快照全部不变）；新增 3 条用例（目标清单只认「源任务开零落盘 + 节点被勾选」、门控只探测目标节点并驱动 `allowsPush`、被拦房间在轮末快照里可见）；撤修复两处（去掉 streamUpload 过滤、快照不带 blocked）分别变红；接线与顺序守护改用跨模块断言；`pnpm typecheck` 0 错、全量 `pnpm test` 347 文件 5246 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.372→0.0.373。
  **现状（2026-11-12）**: issue [#660](https://github.com/fuyucn/douyin-rec/issues/660) → PR [#661](https://github.com/fuyucn/douyin-rec/pull/661) 已合并（merge 85d09071，0.0.373）；master 与 vps2 已 0.0.373-d6806f（fleet 重连、任务同步 applied=4/8/15、零落盘回执照常），vps1 仍为 0.0.370-8431d9（任务 #34 一直在录，`--stage vps1` 按 guard 跳过）。独立 review 依旧无响应，本轮以逐行比对 + 两处变异验证 + CI 兜底。

[x] **T-207 动作代理拆成 hub-actions（plans/050 第 5 步，2026-11-12）**
  — **做什么**: 把「单节点重跑、stop/ack/runNow 接线、远端排空探测、队列池 provider」四块从 `createHubStarter.start` 搬进 `packages/hub-compose/src/hub-actions.ts`，导出 `createHubActions(deps)`：`retryNode` / `probeDrainSupport` / `install(reconciler)` / `uninstall()`；starter 只装配并调用 `install`，`stop` 走 `uninstall` 清空全部注入。
  **为什么**: 这四块是 web API 直接调用的判定点（400/409 文案、流锁、P1 重复投稿、旧 bundle 排空），混在启动编排里既没法单测，也最容易在搬迁中被顺手改掉；独立后 hub-starter 只剩装配（893→762 行）。
  **验收**: 逐行等价搬迁（白名单与 force 闸门、非法 streamKey、live job / 流锁 409、P1-after-BV 409、在途重跑 409、retrying→done/failed/needs_manual 迁移、USER_STOP、探测跳过 local 与幽灵 worker、旧 bundle 与不可达判失败、发布与清理顺序全部不变）；新增 11 条用例；撤两处（去掉 `install(reconciler)`、去掉 live/流锁判定）分别变红；接线守护与 `closeStageReady` 调用点守护改口径；`pnpm typecheck` 0 错、全量 `pnpm test` 348 文件 5258 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.373→0.0.374。
  **现状（2026-11-12）**: issue [#662](https://github.com/fuyucn/douyin-rec/issues/662) → PR [#663](https://github.com/fuyucn/douyin-rec/pull/663) 已合并（merge c0c0b4d5，0.0.374）；master 与 vps2 已 0.0.374-57df7e（fleet 重连、任务同步 applied=4/8/15、零落盘回执照常、`/api/hub/queue` 的 pool 读数正常），vps1 仍为 0.0.370-8431d9（任务 #34 一直在录，`--stage vps1` 等满 6 分钟后按 guard 跳过，退出码 1 只表示该步未执行）。独立 review 无响应，本轮以逐行比对 + 两处变异验证 + CI 兜底。plans/050 五步至此全部落地。

[x] **T-208 proc-queue 存不透明目标状态（plans/049 阶段 3，2026-11-12）**
  — **做什么**: `proc_jobs` 增加加列式 `targetState`（schema v5→v6，JSON 形如 `{"targetId":"bilibili","archiveId":"<id>","parts":2,"season":"pending"}`）；`setBv` / `setBvAndSeasonState` / `setSeasonState` 双写 `bv` / `seasonState`，读取优先 checkpoint、缺失或损坏回退旧列；`importConfirmedPart` 也写 checkpoint。
  **为什么**: 队列是「上传轴」的持久层，旧实现把 B 站字段（`bv` / `seasonState`）写死在行里；先加不可变 checkpoint 列并保留一发布周期的旧列，才能在不破坏旧 bundle 的前提下把目标状态变成不透明载荷（回滚只需退回旧 bundle）。
  **验收**: `ALTER` 失败只告警不阻塞（`user_version` 停在 5，下次开库重试，`migrate` 可注入以便测试）；新建 `test/proc-queue/target-state.test.ts` 8 条（新库版本/列、双写一致、parts 跨 season 更新保留、无稿件时 season 只落旧列、坏 JSON 与空 targetId 回退不抛、v5 库就地升级可读、迁移失败告警且旧列可写、回滚演练）；三处撤改分别变红（强制旧列分支、记录里 targetState 恒空、去掉空 targetId 守卫）；`pnpm typecheck` 0 错、全量 `pnpm test` 349 文件 5266 passed、`arch:check` 通过、`pnpm bundle` 可运行；版本 0.0.374→0.0.375。
  **现状（2026-11-12）**: issue [#664](https://github.com/fuyucn/douyin-rec/issues/664) → PR [#665](https://github.com/fuyucn/douyin-rec/pull/665) 已合并（merge 3542759c，0.0.375）；三端全部 0.0.375-1755b9（vps1 在任务 #34 收播后补上），master / vps2 / vps1 的 `proc-queue.db` 均已 `user_version=6` 且含 `targetState` 列（行数 1 / 43 / 10），fleet 三节点重连、任务同步 applied=4/8/15、vps1 的零落盘回执（`room=347071634383 parts=3`）照常入库。独立 review 仍无响应，本轮以逐行比对 + 三处变异验证 + CI 兜底。
  **现状补（2026-11-12）**: 上一版只落了「列 + 双写」，**没有任何生产调用点**，`parts` 写不进去——checkpoint 只是被推导出来。issue [#666](https://github.com/fuyucn/douyin-rec/issues/666) → PR [#667](https://github.com/fuyucn/douyin-rec/pull/667) 已合并（merge e5529350，0.0.376）：`ProcessContext.setState` 增加 `targetState` 载荷，`runner` 的 `ctxFor().setState` 优先走 `store.setTargetState`（行不存在直接抛 `[proc] target checkpoint write missed its row`），`biliup`（3 处）与 `upload-part`（2 处）改为发 checkpoint（后者带 `parts: 1`）；上传行为不变，只是同一批值多写一列。三端已 0.0.376-063584，fleet 重连 `connected (0.0.376-063584)`、任务同步 applied=4/8/15、master 库 `user_version=6` 且 `targetState` 列在（部署后尚无上传任务，非空行为 0）。


[x] **T-209 进程内 UPOS 传输作为上传目标（plans/049 阶段 2a，2026-11-12）**
  — **做什么**: `@drec/bilibili-upload` 新增 `upos-target.ts`（`id=bilibili-upos`）：建稿/追 P 走进程内 UPOS（preupload → 分块 PUT → complete → member web 提交），只做契约映射，协议仍由 `@drec/zero-upload` 拥有；`UploadFile` 增加可选 `source`（内存字节按块读取），零落盘路径不必落盘也能用同一契约；`credential.ts` 抽出凭据定位/账号键，biliup 与 UPOS 两个目标共用一份实现；biliup 目标显式拒绝 `source`（外部子进程读不到内存字节）。
  **为什么**: 零落盘直播直传没有可读文件，biliup 目标服务不了它；两套传输此前各写一遍建稿/追加/重试。阶段 2 先把第二种传输变成契约实现，live-pump / rolling-upload 接线是 2b。
  **验收**: 17 条新用例（提交的是 `complete()` 的 stem 而不是声明名、`is_only_self` 只由显式 public 打开、ok 但无 bvid → unknown 且不重试、限流码 → rate-limited、分块失败不进提交、内存字节不读盘、追 P 合并旧列表/幂等/传输失败 unknown/已落地后拒稿 unknown、inspect 与 findRecent 的 none/one/many/unknown、凭据优先级与账号键）；两处变异分别变红（stem→声明名 3 红、强制走文件读取 1 红）；`pnpm typecheck` 0 错、`arch:check` 通过、`pnpm bundle` 0.0.377-d97083；版本 0.0.376→0.0.377。
  **现状（2026-11-12）**: issue [#668](https://github.com/fuyucn/douyin-rec/issues/668) → PR [#669](https://github.com/fuyucn/douyin-rec/pull/669) 已合并（merge 83b3927b，0.0.377，CI 全绿：typecheck + 全量 vitest + bundle + web build）；零生产接入——未注册到 cli 的目标表，`forPlatform("bilibili")` 仍只命中 biliup 目标，线上行为无变化，尚未部署。2b（live-pump / rolling-upload 改走驱动）未开始。

[x] **T-210 上传驱动实现（plans/049 阶段 2b-1，2026-11-12）**
  — **做什么**: `@drec/upload-runtime` 的 `driver.ts` 从「只有类型」变成实现：`ensureArchive`（先 `findRecent` 去重再建稿，proof unknown 直接转人工）、`appendParts`（只有 observed 才落 checkpoint，proof unknown 绝不重试，`confirmed-not-submitted` 才允许重试）、`verify`（`inspect` 对账）；限流/瞬时错误按分类退避（限流用 `retryAfterMs`，所有等待 300s 封顶），永久失败零等待；失败原因集中在 `UploadDriverError.failure`（needs-manual / retry-exhausted / fatal）。
  **为什么**: 「不确定就转人工」这条判定不能由每个调用方各写一遍——写错一次就是重复投稿。阶段 2b 的接线必须先有唯一的判定点。
  **验收**: 15 条新用例（去重命中不建稿、去重读取失败不建稿、proof unknown 只调一次、瞬时失败按 1s/2s 退避、限流用 `retryAfterMs`、永久失败零等待、重试预算耗尽、追加序号从 checkpoint 续、unknown 不落盘、`confirmed-not-submitted` 才重试、ambiguous 一次即停、verify 三态、proof unknown 但有可读稿件号）；两处变异分别变红（去掉去重 unknown 守卫、接受有 ref 的 unknown）；`pnpm typecheck` 0 错、`pnpm bundle` 0.0.378-d176de、`arch:check` 通过；版本 0.0.377→0.0.378。
  **现状（2026-11-12）**: issue [#670](https://github.com/fuyucn/douyin-rec/issues/670) → PR [#671](https://github.com/fuyucn/douyin-rec/pull/671) 已合并（merge 956998ba，0.0.378，CI 全绿：typecheck + 全量 vitest + bundle + web build）；仍零生产接入（driver 尚无调用方，`forPlatform("bilibili")` 仍只命中 biliup），live-pump / rolling-upload 接线是 2b-2（needs-decision）。

[x] **T-211 直播直传上传接缝（plans/049 阶段 2b-2a，2026-11-12）**
  — **做什么**: `@drec/core` 新增 `PartSubmitter` 接口（`ensureArchive` / `appendParts` / `verify`，凭据在装配层绑定，runner 无法按分 P 换账号）；`LivePumpSession` 接受注入的 `submitter`，`submitPart` 在它存在时改走驱动判定，未注入时走原路径；确认落盘抽成 `recordConfirmed`，两条路径共用同一份 WAL 写法；驱动 `needs-manual` 时返回 `needsManual: true`，分 P 保持未确认、spool 不删。
  **为什么**: `@drec/zero-upload`（L0.35）不能依赖 `@drec/upload-runtime`（L0.5），分层不允许向上依赖；接缝放 core、实现由装配层注入，流式迁移才不会反向污染录制主干。
  **验收**: 4 条新用例（P1 走 ensureArchive 并记下返回的稿件号、P2 用同一稿件号 append、needs-manual 保留 spool 且分 P 不确认、被拒一次不再重试）；live-pump 既有 224 条全绿；`pnpm typecheck` 0 错、`arch:check` 通过、`pnpm bundle` 0.0.379-50c314；版本 0.0.378→0.0.379。
  **现状（2026-11-12）**: issue [#672](https://github.com/fuyucn/douyin-rec/issues/672) → PR [#673](https://github.com/fuyucn/douyin-rec/pull/673) 已合并（merge 10d9edd4，0.0.379，CI 全绿：typecheck + 全量 vitest + bundle + web build）；仍零接入——cli 尚未注入 submitter，线上仍走原路径；把装配接上并观察一场零落盘直播是 2b-2b（needs-decision）。

[x] **T-212 流式发布契约（plans/049 阶段 2b-2b，2026-11-12）**
  — **做什么**: `UploadTarget` 增加可选 `publishStreamed` 与 `capabilities.streamPublish`：只提交元数据，不再上传字节；UPOS 目标实现它（建稿走 `add/v3`、追 P 走 `edit`，全程没有 preupload/PUT）；驱动增加 `ensureStreamedArchive` / `appendStreamedPart`，复用建稿前去重、unknown → needs-manual、只有 `confirmed-not-submitted` 才重试这套判定；目标缺 `publishStreamed` 时驱动直接 fatal，不回落成「再传一遍」。
  **为什么**: live-pump 是「先传字节、再交元数据」（`complete` 在 2517/2715，`submitPart` 在 3597），而 `create/append` 会把字节再传一次；零落盘模式下字节不在磁盘上，重传必然失败。契约缺的就是「已上传分段的发布」。
  **验收**: 9 条驱动用例 + 3 条 UPOS 用例（复用命中不发布、列表不可读不建稿、无稿件号只发一次、追加续号、只有 `confirmed-not-submitted` 重试、无能力目标 fatal；UPOS 侧断言整条链没有 preupload/PUT）；`pnpm typecheck` 0 错、`arch:check` 一致、`pnpm bundle` 0.0.380-bc00fa；版本 0.0.379→0.0.380。
  **现状（2026-11-12）**: issue [#674](https://github.com/fuyucn/douyin-rec/issues/674) → PR [#675](https://github.com/fuyucn/douyin-rec/pull/675) 已合并（merge 17d4b589，0.0.380，CI 全绿）；仍未接入 live-pump——PartSubmitter 还没暴露这两个方法，cli 也没注入；翻转线上行为是 2b-2c。

[x] **T-213 直播直传改走流式发布（plans/049 阶段 2b-2c，2026-11-12）**
  — **做什么**: `PartSubmitter` 只剩流式语义（`ensureStreamedArchive` / `appendStreamedPart` / `verify`），文件型 `ensureArchive` / `appendParts` 从接缝里删掉；live-pump 的 `submitPart` 注入时传 stem 与分 P 标题，不再构造 `UploadFile`；新增 `packages/cli/src/live-pump-submitter.ts`，用 UPOS 目标 + 驱动 + 以 pump state 文件为底稿的 checkpoint 装配，**默认关闭**（`DREC_LIVE_PUMP_DRIVER=1` 才生效）。
  **为什么**: 字节在分段录制时就传完了，接缝必须是「只发布元数据」；保留文件型入口等于留了一条会重传的路径，装配层迟早会踩。默认关闭是因为翻转后「拿不到稿件号」从重试第二个稿变成 needs-manual，必须先在一场真实直播上验证。
  **验收**: 4 条接缝用例改为断言 stem 与 archive 元数据（含 private 与 tid）、needs-manual 仍保留 spool 且分 P 不确认、被拒只调一次；新增 2 条装配用例（开关关闭返回 null、打开只暴露三个操作）；live-pump 既有 224 条全绿；`pnpm typecheck` 0 错、`arch:check` 一致、`pnpm bundle` 0.0.381-39e9b1；版本 0.0.380→0.0.381。
  **现状（2026-11-12）**: issue [#676](https://github.com/fuyucn/douyin-rec/issues/676) → PR [#677](https://github.com/fuyucn/douyin-rec/pull/677) 已合并（merge 55fa9188，0.0.381，CI 全绿）；默认走原路径，线上行为不变；打开开关 + 一场真实直播验证后才能部署。

[x] **T-214 直播直传验证夹具的两处补齐（plans/049 阶段 2b 收尾，2026-11-12）**
  — **做什么**: ① `_live-pump` 夹具在 `DREC_LIVE_PUMP_DRIVER=1` 时真的注入 submitter；② 夹具把 cli 归一后的 `pumpRoom` 传下去，不再透传原始房间号。
  **为什么**: 夹具不覆盖新路径，「夹具能跑」就等于「老路径能跑」，验证是假的；原始长房间号会被抖音当非法，每段 `code 10011`，让人以为「流拿不到」和「接口报错」是同一个故障。
  **验收**: 夹具用例与全量 vitest 绿；`pnpm bundle` 0.0.382 / 0.0.383。
  **现状（2026-11-12）**: PR [#678](https://github.com/fuyucn/douyin-rec/pull/678)（0.0.382，merge 585499c4）与 PR [#679](https://github.com/fuyucn/douyin-rec/pull/679)（0.0.383，merge 99167d68）已合并，CI 全绿；`code 10011` 在实机复现后由 #679 修掉。

[x] **T-215 阶段 2b 实机验证（2026-11-12）**
  — **做什么**: 用 0.0.383 的 bundle 在生产镜像里跑一场真实直播的零落盘直传，核对阶段 2 的四条验收：分 P 数、文件名、可见性、字节只传一次。
  **为什么**: 阶段 2 的验收是「对拍一致」，纸上用例只证明判定逻辑，证明不了 B 站真的接受「只发元数据」。
  **验收**: `ok:true`，`BV1xx`（aid <aid>）两个分 P；分 P 标题 = 封口分段 stem；`is_only_self=1`、`copyright=1`、`tid=21`；两段日志均 `confirmed part N, removed spool`；建稿 `add/v3`、追 P `edit`，全程没有第二次上传字节。详见 plans/049 §8.3。
  **现状（2026-11-12）**: 通过。附带确认宿主机 ffmpeg 的 `libx265` ABI 对不上（4.2 vs 4.3），本机跑 `_live-pump` 必须走容器；测试稿件 `BV1xx` 是私有的，等人工删。开关仍默认关闭。**已部署 master 与一台节点（`0.0.383-bd1d55`，bundle md5 `eef4b6effdc5` 一致）；另一台因任务 #30 在录按 guard 跳过，仍是 `0.0.376-063584`。**

[x] **T-216 core 去 B 站化：新增 `@drec/bilibili-api` 叶子包（plans/049 阶段 4，2026-11-13）**
  — **做什么**: 新建叶子包 `@drec/bilibili-api`（rank 0.1，无内包依赖），把 `core` 里只属于 B 站的三块搬进去：`upload-gate.ts` 的账号键 / Cookie 头 / CSRF（`credential.ts`）、core 里原有的合集与小节解析两个模块；六个调用包（app / cli / orchestrator / zero-upload / bilibili-upload / hub-compose）改从新包导入；tsconfig / vitest 别名、layering RANKS、gen-architecture 与生成文档、README 包数（19 → 20）同步；测试的 mock 目标从 core 内部函数改为新模块。
  **为什么**: 审计 P1-6「通用层里的 B 站代码」——`core` 是全体共用的契约层，B 站的账号键与合集语义塞在里面，等于让平台知识渗进所有包；搬成叶子包后，「B 站知识只在 `bilibili-api` 与传输包」这条边界可以被 grep 与层守护测试验证。
  **验收**: 纯搬迁、行为不变——`rg -ni "bili|biliup|upos" packages/core/src` 只剩注释、测试夹具字符串与两类登记例外（能力字符串 `BILIUP_*_CAPABILITY`、标题清洗 `formatBiliTitle`）；`pnpm test` 5319 passed / 0 failed、`pnpm typecheck` 0 错、`arch:check` 20 包一致、`pnpm bundle` 0.0.384；兼容壳（`orchestrator/src/upload-limits.ts`、`bilibili-upload/src/run-biliup.ts`）保留一个发布周期。
  **现状（2026-11-13）**: issue [#682](https://github.com/fuyucn/douyin-rec/issues/682) → PR [#683](https://github.com/fuyucn/douyin-rec/pull/683) 已合并（merge dca7cfa2，0.0.384，CI 全绿：全量 5319 passed；首跑红在 `ledger-wal` 的 5s 超时用例，本机连跑 3 次全绿、重跑 job 通过）。代码与文档见 plans/049 §8.4。

[x] **T-217 部署 0.0.384 到三端并清理测试残留（2026-11-13）**
  — **做什么**: 用 `scripts/auto-deploy.sh --stage all` 把 0.0.384（阶段 4 合并后的 main，HEAD `5ee2af32`）推到 master 与两台节点；清理 staging 阶段建的测试任务与测试录像目录。
  **为什么**: 阶段 4 是纯搬迁但动了包的依赖图与产物结构，三端要同版本才能排除「新旧混搭」的干扰；测试房间的任务与目录留着会被下一次同步误当成真实房间。
  **验收**: 三端 `api/version` 同一版本、bundle md5 一致、systemd active；录制 0、上传 0；台账里 `TEST-` 任务 0 条。
  **现状（2026-11-13）**: 三端均为 `0.0.384-e1206d`（本地 bundle 的 md5 前缀 `e2acbbef`，两台节点与之相同）；任务同步 applied=4/6/12；删掉 4 条 `TEST-` 任务，录像目录移到节点上的回收目录(`.trash-` 以日期为名)（未删除，可回收）。

[x] **T-218 直播直传驱动路径对齐旧路径（plans/049 阶段 2b-2d，0.0.385，2026-11-13）**
  — **做什么**: ① `UploadRuntimeDeps.accounting`（可选）+ `buildLivePumpSubmitter` 透传 `submitGate`，clients 在受管节点上装配；② 流式路径显式 `retry: attempts 5 / 60s 起 / 封顶 300s`；③ `PartSubmitter.ensureStreamedArchive` 加可选 `skipFindRecent`，首建一律带上。独立审查后又补 4 处：`RunLivePumpOptions` 缺少 `submitter` 字段（flag 一直空转）、`publishStreamed` 折掉限流码、分类判定收到包装对象、建稿传输错误当 transient 可能重复建稿；并收紧限流等待为指数增长、`signal` 贯通、首建 checkpoint 记 P1、未知码转 unknown；第三轮复核再修 4 处（建稿非 ok 只认限流、追加传输错误转 unknown、取消按码重试、冷却可中断，见 `plans/049` §8.5.1）。
  **为什么**: flag 一旦默认开启，执行体就在节点上。对拍旧路径后确认这些差异都会改变「一场直播能不能收尾」——直传不记账号配额、限流预算 5→3、每次建稿都按标题复用旧稿（标题模板可能同日重名）、以及**接缝缺失导致新路径根本没跑过**。
  **验收**: 三轮累计 34 条新用例（22 + 12）；逐项撤回修复对应用例必红；第三轮后全量 `pnpm test` 5353 passed / 42 skipped / 0 failed、`pnpm typecheck` 0 错、`arch:check` 一致、`pnpm bundle` 0.0.385。
  **现状（2026-11-13）**: 第三轮复核的 4 处（建稿按文本分类、追加传输错误重试、校验类拒绝重试、冷却等待不可中断）与非流式 `create` 的同类缺陷已修复，新增 34 条回归用例；PR [#689](https://github.com/fuyucn/douyin-rec/pull/689) 已合并（merge `7640c7a1`，0.0.385）。合并后全量 5353 passed / 42 skipped、typecheck／arch／bundle 通过，PR 与 main 的 CI 均全绿。
  **真实直播间实跑（2026-11-13，flag=1）**: 用网页推荐里的一个公开直播间跑 `_live-pump --segments 3 --max-sec 30 --size 30MiB --submit`（0.0.385 bundle，容器内 ffmpeg，`DREC_LIVE_PUMP_DRIVER=1`）：同一私稿 `BV1xx`，服务端回读 **3 个分 P、cid 各不相同**、`is_only_self=1`、stem 与三段一致、无分 P 数告警、确认后 spool 清空；state 里没有 `aid`（driver 建稿只回 bvid），据此确认走的是 driver 路径。**续跑验证**：同一 spool/room 再跑两轮（6 段 ×6s、再 12 段 ×3s），都续到同一私稿，累计 12 个已确认分 P、cid 全不同，证明 driver checkpoint 从 live state 续号、没有重复建稿或重复分 P。
  **限流观察**：3s 分段 ×12 的压力轮命中 **preupload 601**，退避按 30/60/120/240/300s 走（最坏约 48 分钟）；停止时 12 个已确认分 P 已在稿件里，剩余 9 个未确认分 P 与 spool 全部保留，未丢数据（测试目录随后手工清理，恢复路径未验证）。3s 分段只是压力配置，不代表生产分段。测试私稿（12 个分 P）按约定留待人工删除。
  **节点金丝雀（2026-11-13，一台空闲 worker）**: 另一台节点当时在录（precheck BLOCK），选空闲的那台；确认 0 在录后把 0.0.385 bundle 推过去（保留 `dist.prev` 回滚），临时在 `/etc/video-screenshot.env` 打开 `DREC_LIVE_PUMP_DRIVER=1` 并重启。① 先建本机任务（id 48，非 hub 受管）跑 9 个分 P：同一私稿、cid 全不同、确认后 spool 清空。② 再用 `--zero-disk-managed 1` + `DREC_ZERO_DISK_DELIVERY` 手工跑受管分支：`节点预检通过`、`makeNodeSubmitGate` 真的记账（`upload_limits` 该账号 row `claims=1`、时间 00:27:57Z）、driver 建私稿 `BV1xx`、回执写入（bvid + parts=1）；SIGTERM 后 2s 退出并保留未确认分 P 的 spool。随后移除 flag、重启服务、删测试任务/目录/回执；该节点留在 0.0.385（flag 关）。
  **真实 21540 冷却重试（2026-11-14 UTC）**：在私稿 `BV1xx` 上先真实 edit 删掉最后一个分 P，再用 driver `appendStreamedPart` 在 1s 内追回同一 stem；追加命中真实 `code:21540 请求过于频繁` → `noteRateLimited` 被调用、driver 打出 `waiting 60s before retry (rate-limited)`、60s 后重试并 `confirmed=[1]`；紧接着的下一次 edit 同样返回 21540，证明限流真实存在而不是探针伪造。稿件随后恢复 9 个分 P、私有（`is_only_self=1`）。**受管 append + 节点 gate 落库（2026-11-14 UTC）**：同一台节点开 flag，受管跑 1s 分段（任务 id 9997）：9 个分 P 进同一私稿 `BV1xx`（cid 全不同、私有），回执 parts=9；途中真实命中 21540，driver 打出 `waiting 60s before retry (rate-limited)`，60s 后重试继续确认。`douyin-rec.db` 的 `upload_limits` 该账号行被真实改写：`updatedAt` 与 `blockedUntil` 正好相差 30 分钟（1,800,000ms），`times` 记下 5 次 claim；日志同时出现 `account upload window is busy or cooling; submitting anyway`（gate 已冷却、直播提交不等）。跑完后 flag 关闭、测试任务/目录/回执清理；gate 冷却按真实限流保留到期。

[~] **T-198 直播直传同场判定以真实进度为准（issue [#642](https://github.com/fuyucn/douyin-rec/issues/642)，2026-11-12）**
  — **做什么**: `rolloverStaleState` 的最后活动取 `max(state.updatedAt, 未确认分 P 的 spool mtime, 恢复进度标记)`；新增 `<state>.activity` 标记，只在恢复重传的**真实块进度**上写（每分钟节流，重试/定时心跳不写）；启动恢复把 `o.signal` 传入 `resubmitAllUnconfirmed`，取消后不再发起新的不可逆请求；重传按 10% 输出进度日志；归档时删掉标记。
  **为什么**: 长分 P 录制或大文件重传期间没有状态写入，`updatedAt` 停在 54 分钟前；重启被误判为“换场”，把仍可恢复的分 P 与 archive 身份拆到归档（#642 现场证据：chunk 98 三次 PUT 重试耗尽，下一次启动归档了未确认状态）。
  **验收**: 5 条新用例（长分 P 的 spool mtime、恢复进度标记、无进度仍正常老化、取消后不提交、进度日志+标记）；撤修复 4/5 红；全量 `pnpm test` + `pnpm typecheck` + `pnpm bundle`；版本 0.0.364→0.0.365。

- [x] **T-197 内部节点命令自动带节点本地 Web 凭据（issue [#641](https://github.com/fuyucn/douyin-rec/issues/641)，2026-11-12）**
  — **做什么**: `web/auth.ts` 新增 `readWebToken(root)`（环境变量优先、其次 `<root>/config/web-token`；从不生成、读失败按无凭据处理）；`node-commands.ts` 的 apply-tasks 硬停/排空、anchor 刷新、`task-logs` 统一加 `Authorization: Bearer`；无凭据时零 header（旧服务行为不变）。关联/配对沿用现有自动流程，不再需要人工复制 token。
  **为什么**: 启用 Web 鉴权后 master 读节点日志返回 `serve HTTP 401`，节点 apply-tasks 的 stop/drain 也被拒——这些内部回环调用原来完全不带头。
  **验收**: 新增 4 条用例（key file、环境变量优先、无凭据零 header、stop/drain/anchor 全覆盖）；撤修复 4 条全红；全量 `pnpm test` + `pnpm typecheck` + `pnpm bundle`；版本 0.0.363→0.0.364。
  **现状（2026-11-12）**: 已部署 0.0.366；生产实跑节点 `_task-logs` 返回日志（无 `serve HTTP 401`）。stop/drain 的内部鉴权由同一 helper 覆盖，未主动打断生产录制做破坏性验证。

- [x] **T-173 直播直传 full 模式「当前分 P」崩溃后不进 WAL、被当孤儿清扫（issue [#581](https://github.com/fuyucn/douyin-rec/issues/581)，2026-11-10）**
  — **做什么**: 按独立只读 review 的 F12 最小修法——仅 `spoolMode==="full" && submit!==false` 时在 `openPart` 同步写一条 `confirmed:false` 的 `parts` 行（`noteUnconfirmedPart`，bytes/durationSec 先给 0，可选 `sealed:false` 兼容老 state）；不升 `schemaVersion`（保持 1）、不改 spool 文件名、不动 `pending` WAL / `rolloverStaleState` / `spoolSweepSafe` / CLI 命名。配套 4 项：`discard()`/discardedTail/negligibleTail 要 `dropPart`；`resubmitUnconfirmedPart` 对 0 字节/仅 PAT-PMT 孤儿 `dropPart` 不 fail；写失败时同步把 `spoolIncomplete` 刷进该行（守 #579）；核对 `keepOrLose` 不再因行已存在漏写 probe 后 duration。启动 `dropUnrecoverableUnsealed()` 作 F7 安全网。
  **为什么**: SIGKILL/OOM/断电/未捕获 exit 绕过 JS handler，当前正在录的分 P 在封口前从未进 state；`openSession()` 的 `session.recover()`+`resubmitAllUnconfirmed()` 无目录扫描→不收养；孤儿清扫在下次启动且 mtime>10min 时删→稿件永远缺这一 P（plans/039 B14 实测自证）。SIGTERM/SIGINT/SIGUSR2 会封口写行，正常停止不丢。
  **验收**: 真子进程 SIGKILL 确定性复现（撤修复 FAIL/复原 PASS）；open 后 0 字节 / 仅 PAT-PMT / 正常半段 / 写失败后崩溃 / 旧 state 无新字段 / SIGTERM 正常停 / 已确认 index 顺序 / keep-set 用例；全量 `pnpm test` + `pnpm typecheck` + `pnpm bundle` + 本地 `task serve` 冒烟；base main、版本 0.0.347→0.0.348、PR `Part of #581`。
  **现状（2026-11-10）**: PR [#584](https://github.com/fuyucn/douyin-rec/pull/584) 复审代码 APPROVE；RISK 由人拍板放行；**已合并（merge `d42187ac`，版本 0.0.348），待部署实跑收口**；残余另票：F10（`rolloverStaleState` 用 `updatedAt`，长 part 被杀后孤儿挂新稿件）与 active-writer 锁（plans/047 G1）。
- [x] **T-171 直播直传背压截断 guard（issue [#574](https://github.com/fuyucn/douyin-rec/issues/574) → PR [#580](https://github.com/fuyucn/douyin-rec/pull/580)，2026-11-09）**
  — **做什么**: full 模式 queue overflow（`feed()` 与 `pushTail()` 两条入口）即置 `uploadError`，收尾跳过 `complete`、走整文件回退；段报告/投稿统一字节口径；保留半截会话事实。
  **为什么**: 上传器可能正好停在已入队块数上干净收尾，`uploadError` 为空 → `complete` 一个少传分 P（静默截断）。
  **验收**: 截断 + `pushTail()` 两条确定性用例、变异验证；全量 test/typecheck/bundle；部署后真实链路/上传验证。
  **现状（2026-11-09）**: **已合并（merge `54cb1665`，版本 0.0.346），待部署验证**（部署后真实链路/上传验证后收口）。
- [x] **T-172 直播直传 spool 写失败/短写不得当完整分 P（issue [#579](https://github.com/fuyucn/douyin-rec/issues/579)，2026-11-09）**
  — **做什么**: `PartSink.write` 使用 `writeSync` 返回值,短写续写、无法推进/抛错时标 `spoolIncomplete`（typed error,不落 `readError` 通用路径）,`spooled` 只记实际落盘字节;收尾时截断段不 `complete`、不整文件回退,标失败并保留（部分）spool;恢复状态带 `spoolIncomplete`,重启拒绝自动整文件重传（需人工处理）。
  **为什么**: 磁盘写失败（ENOSPC/EIO,含 POSIX 短写）时,截断 spool 可能被当完整分 P 回退上传并确认（F3）或完全静默（F2 短写/S2 childClosed 后抛错）,线上稿件比实际录制短且无任何字段可见。
  **验收**: 注入用例（F2 短写/F3 抛错/S2 childClosed 后抛错/S3 流层面丢字节）先复现（撤修复必红）后修复;全量 test/typecheck/bundle;复用 #574 的「截断 ⇒ 不得 complete」判定入口,零落盘硬失败语义不动。
  **现状（2026-11-09）**: rework-1（P2-1..P2-4）复审代码 APPROVE；RISK 由人拍板放行；**已合并（merge `a7395f01`，版本 0.0.347），待部署实跑收口**；P3 观察项（retryUnconfirmed 同因告警无上限、零字节截断不写恢复行、onSpoolWriteFailed 主循环未消费、SpoolWriteError 注释措辞）随部署验证观察，必要时另开小票。
- [~] **T-170 房间级「录完这场再停」支持远端独录节点（issue [#569](https://github.com/fuyucn/douyin-rec/issues/569)，2026-11-09）**
  — **做什么**: 把 drain 从「只认 master 本机 TaskManager」改成房间级意图：源任务持久化 `drainRequested`；`drainTask` 在本机没跑但规则把房间派给远端时，先探测目标节点的 `drain` 能力（`_node-capabilities`），全部支持才置停用 + 触发同步；`RemoteTaskSpec.drain` 下发，节点 apply-tasks 对 `enabled=false + drain` 走 `/drain`（SIGUSR2 优雅停）而不是 `/stop`，本地 worker 的 pending 同样不硬停；任务视图带 `drainRequested`，远端仍在录时徽标显示「排空中」；start/stop 清除意图。
  **为什么**: 房间页按 `recordingWorkers` 显示「录制中」，drain 却只查本机 `manager.isRunning` → 远端独录房间点「录完这场再停」必然 409；同步停用是硬停，会截断当前分段。
  **验收**: 远端独录房间排空返回 200，节点下一轮同步进入 draining，收播后 stopped 且本场完整；本机+远端双录两边都排空；旧节点/不可达节点拒绝并保持录制（绝不再回退硬停）；start/stop 清除意图；全量 test/typecheck/web build/bundle/pr-gate 绿。
  **现状（2026-11-09）**: PR [#572](https://github.com/fuyucn/douyin-rec/pull/572) 复审 APPROVE；第一轮 P2（残留 worker id / 快照窗口 / 跨 seam 用例）与复审 P3（目标节点与 `--hub-config` 来源漂移、非 hub 模式残留规则、节点 unavailable 时徽标可被 ▶ 撤销排空）已修复；RISK 由人工豁免（用户明确「重新 review 再合并」）。**已合并（merge `1b4ecd1b`，2026-11-09），待部署三节点实跑收口；部署 guard 当前被一个录制任务挡住。**
- [~] **T-154 节点页与管理节点合并为一页（issue [#549](https://github.com/fuyucn/douyin-rec/issues/549) → PR [#550](https://github.com/fuyucn/douyin-rec/pull/550)，已合并 0c3ed335，版本 0.0.317，2026-11-07）** — **待部署验证**：节点卡 host/管理操作/拖拽、受管只读、i18n 实跑核对后收口。
- [~] **T-156 房间列表与处理队列减法 pass（issue [#552](https://github.com/fuyucn/douyin-rec/issues/552) → PR [#554](https://github.com/fuyucn/douyin-rec/pull/554)，已合并 049f626a，版本 0.0.318，2026-11-07）** — **待部署验证**。独立 review APPROVE（红线逐项核实 + 门禁补跑全绿；RISK 为文案误报）。followup：筛选「需处理」为空时 idle 条与「无匹配」不可区分（一行修，下个小 PR）。残余：640-1023px 平板断点未动（留 #553 票）。
- [~] **T-157 房间详情页重排（issue [#553](https://github.com/fuyucn/douyin-rec/issues/553) → PR [#556](https://github.com/fuyucn/douyin-rec/pull/556)，已合并 ecff51f2，版本 0.0.319，2026-11-07）** — **待部署验证**。review 打回一轮（P1 cfg CSS 漏移植等）返工后 APPROVE。核对项：详情页首屏、配置四域、图标操作、受管只读。
- [~] **T-163 Queue 页信息架构重做（已由 PR [#551](https://github.com/fuyucn/douyin-rec/pull/551) 合并，2026-11-07 实际收口）**
  — 与 T-156 的 queue 部分重叠：#552 实现时基于 #551 产物只做视觉走查残余差异（docs/design-archive/queue-visual-review.html 的 9 条修订）。
- [~] **T-167 hy4 推迟项收口(①⑤⑧⑨ + F4/F9)（分支 `codex/design-hy4-followup`，2026-11-08）**
  — **做什么**: 把上一轮 T-166 推迟出去的五项一次做完。**①停止方块语义**: `enabled` 只说明按钮将做什么,颜色改由「正在录」决定——判定收敛成 `startStopVisual()`(room-status.ts),列表页与详情页共用(此前两页各写一份「enabled 就画橙色实心」,正是这轮要消灭的分歧);非录制行=中性描边方块/描边 Play,只有 `roomStatus.kind === "recording"` 才 saturated+fill,并带 `data-state`(排障/后续断言用,当前仅由源码守卫钉住)。**⑤Stats 卡片**: `Breakdown` 单类别不再画 100% 满条(占比恒为 1),改一行 label · count;`breakdownShape()` 纯函数 + 3 条用例。**⑧表格**: 实测 1024 视口 Stats 9 列表溢出 64px(1038 vs 974)→ 固定列宽合计 940(扩到 974 仍不滚),EN 徽标换行不再被 shell 裁;Rooms 六列表实测 1024 无溢出(仅 nodes 列按设计截断+title),**不改断点**(避免把 1024–1119 降级成紧凑行)。**⑨Upload 列补词**: 三纯图标读不出意思 → 交付方式那枚改为位置上的短词(直传/边传/合并/分P/节点/存档 ×中英),另两枚仍是图标;列预算 156px→内容 124px,实测组宽 98(zh)/110(en)。**F4**: `--r-pill` 全仓未定义、靠 999px 回落 → 4 处调用改用 `--r-btn`,并加「无 fallback 的 `var(--x)` 必须已定义」守卫用例。**F9 死 CSS**: 新增 `scripts/check-css-classes.mjs`(静态引用 + 动态前缀白名单 + 第三方命名空间)接入 CI,按族删除旧 run-tree/metric/attention/live-flow 等 426 行,`index.css` 2545→2119。
  **验收**: `vitest 4884 全绿`、`check-i18n 1478 key 通过`、`packages/web typecheck + vite build 通过`、`mode-indicators.browser.mjs` 连跑 3 次 PASS(契约有意变更:交付标记从图标改为短词,320px 行无溢出;顺带预热 optimizeDeps 修掉它原有的随机 flake)、playwright 实测 1024/1280 六页后代元素不越列、Stats 表 1024 不再横向滚动。
  **未验证**: 暗色主题(新描边方块/中性色短词的对比度)、Windows 经典滚动条下的 940px 列预算。
  **部署注意**: 改动落在 `packages/web`(CSS+TSX),只换 `dist/douyin-rec.mjs` 不会生效——必须同时重建并原子替换 `packages/web/dist`(T-166 已踩过)。
- [~] **T-166 hy4 评审修复(F1-F12 采纳项)（0.0.331-b89fa233，已部署三节点，2026-11-08）**
  — hy4(group/plan) 读码评审:两类确定性缺陷 + 四类一致性,全部采纳并上线。
  **F1** 队列页头数字打两遍(<b>{n}</b> 与文案 {n} 同值,实测「00 running」)——删 b 包装,CSS 删 .queue-overview-count b,回归测试反转断言。
  **F2** field-label margin 覆盖残留(2374 行 margin:0 压过新声部,表单标签贴住输入框)——删旧定义。
  **F5/F6** 禁用态透明度三档统一 0.5;主按钮禁用掉回中性(修好全部弹窗禁用键);节点卡 disabled 点从 hairline 改 muted。
  **F8** 5 处 10.5px 清完。**F10** 详情页历史全 done(≥6)折叠摘要行+最近日期锚;节点队列全零折叠「N 个执行器全部空闲」。**F12** 数据空值统一 ASCII「-」。
  **部署发现**:VPS web/dist 是 0.0.327 时代的旧产物(biliup bundle 只带 APP_VERSION 不带新 UI)——已 scp 新 web/dist 原子替换,两台录制节点的 UI 现为 0.0.331。
  **推迟单独开票**:①停止方块语义(enabled≠recording)、⑤Stats breakdown 纵向留白、⑧1024-1100 表格挤、⑨Upload 列补词、F4 --r-pill 未定义、F9 死 CSS 80 行。→ **已由 T-167 收口(2026-11-08)**
  **验收**:typecheck/test 4870 全绿、check-i18n 绿、线上实测 F1「0 running」/F2 marginBottom 6px/F10 两处折叠(凌晴页「Last 20 runs all succeeded」)。

- [~] **T-165 全局 design 统一 pass(用户反馈「每个页面每个组件风格不统一」+ edit 等表单也统一)**
  — 顾问卡点 1 过审(reviewer group/plan):四轮页面迭代留下代差;两 PR 落地。
  **PR1(0.0.328-6965ca89)**:标签声部唯一插入点(field-label 双定义合并——2371 行无作用域覆盖 386 行的 font-size/margin 是「标签贴输入框」根因;telemetry/metric/section/form/field 五份重复声明合一);散文标签去 uppercase(CSS 14 处 + tsx 4 处,机器标记大写交给数据);字号下限 10px→11px(CSS 6 + tsx 7,rt-pill/tr-pill height→min-height 防溢出);H1 统一 .page-h1 28→32px(7 处)。
  **PR2(0.0.329-ae426e70 + 0.0.330-b64ac4e6)**:队列页头三层收敛为一行(删重复 needsYou 计数、counts.done;7 天健康收行尾注脚;「已核对 N」保留;死键清理 queue.health.*/queue.flow.count.done/queue.summary.*)。
  **验收**:typecheck/test 4870 全绿、check-i18n 绿、5 页 + 表单弹窗截图核对(句首大写/32px H1/单行页头);master 已部署 0.0.330-881618。
  **残余**:Stats 页 OUTPUT FORMAT 条留白与 Node load 表格留待后续;两台录制节点仍 0.0.321(UI 改动不急)。

- [~] **T-126 worker 按 Release 部署:main 为 stable,开发分支按需 prerelease（issue [#392](https://github.com/fuyucn/douyin-rec/issues/392)）**（2026-10-29）
  - 2026-11-11 20:34 PST: The owner ended regression recording and requested test-video cleanup. Master test tasks 104-107 and their worker copies are disabled; all six test-room recording/stage directories are now free of video files across the three nodes. This turn additionally deleted 41 older test videos (1,431,101,252 bytes, permanent deletion); retained companion files passed before/after SHA256 checks. Danmaku, state, receipts and diagnostic logs remain. No production recording was stopped, no deployment/rollback was performed, and no Bilibili test draft was touched (the owner will delete drafts). Three test jobs remain parked in needs_manual; cleanup is complete but deployment-test sign-off remains withheld.
  - Verification resumed on 2026-11-11: The owner unlocked the computer and the existing Hub browser page is now signed in. Configure temporary rooms through the UI and collect new-worker execution/upload evidence before sign-off.
  - 2026-11-11 18:51 PST: Auth-fix candidate 0.0.364-25dfe1 is running on the master and both workers; all three Hub health checks pass. Live-resume verification did not pass: an unconfirmed P3 remains in an archived WAL and its 1,077,559,036-byte spool still exists. Rollback has NOT occurred. The verified 0.0.348-fdc55d image and worker archive are ready, but worker 1 has two production recordings (tasks 35 and 56); do not interrupt them without the owner's explicit confirmation. No deployment sign-off; preserve current data and state rather than restoring an older database snapshot.
  - 2026-11-11: All three nodes now run 0.0.363-25dfe1. Both workers passed installer prechecks, runtime/Web SHA256 comparisons against the running master, and post-upgrade service/Hub health checks. Original worker environment/unit files are byte-preserved; 0.0.348-fdc55d runtime/database/config rollback snapshots are retained. One deployment-script validation failure automatically rolled back before a corrected retry passed. Real-live path verification is pending the owner's Hub access-key sign-in; no new temporary test rooms/rules were created. Configure tests only through the Hub UI and do not sign off until the new worker paths have real execution evidence.
  — worker 升级靠手动换文件,流程不在仓库里;已有安装脚本和发布流程但从未发过 Release。
  **做什么**: 发布流程按 tag 所指提交是否在 main 区分正式版/prerelease,且不覆盖已有 Release;安装脚本升级前检查无录制/上传、升级后核对版本;文档与 AGENTS 写明流程。
  **验收**: 忙时拒绝、空闲放行、API 不可达视为空闲、答复不可读按忙;版本不一致非 0 退出;全量测试通过;空闲时在一台现有 worker 上 dry-run 与升级各验证一次。

- [~] **T-153 直播直传断流等待期时间线显示「提交分 P 中」而非「等待开播」（issue [#492](https://github.com/fuyucn/douyin-rec/issues/492) → PR [#493](https://github.com/fuyucn/douyin-rec/pull/493)，分支 `codex/issue-492-live-waiting-timeline`，2026-11-05）** — **做什么**:回到取流等待前(本场已录过分 P)补发 `waiting` 事件,停滞恢复窗口里时间线显示「等待开播」而非最后一段的 `submitting`;首个连接不发。**为什么**:最后一段确认上传后进入 20 分钟停滞恢复窗口,state 停在 `submitting`,房间页误显示「提交分 P 中」。**验收**:停滞封口后状态为等待开播;回归测试断言 `part_confirmed` 后、下个连接 `live` 前有 `waiting`,撤修复即失败。**现状**:`pr-risk-scan` 命中上传类 RISK(改动落在 `live-pump` 上传模块),已由人拍板放行合并(2026-11-05);待部署后实跑验证停滞场景。
- [~] **T-138 直播直传边录边传静默降级可观测（issue [#461](https://github.com/fuyucn/douyin-rec/issues/461)，分支 `fix/live-pump-degrade-visibility`，2026-11-04）** — **做什么**:第一步只做可观测:降级当下(块失败/背压/会话迟到)即时日志 + 告警并写明原因,整文件回退成功后保留原因;续传与会话提前就绪待验证 UPOS 后再做。**为什么**:11-04 测试直播分 P1 在第 88 块后静默停传,封口后静默整文件重传,原因被清空无从定位;0 落盘模式下同情形即丢数据。**验收**:三种降级各有即时原因日志的回归测试;一场真实直播不再出现无原因降级。
- [~] **T-139 直播直传录像大量缺失（issue [#464](https://github.com/fuyucn/douyin-rec/issues/464)，2026-11-04）** — **做什么**:先只读定位 7 场低比值直传稿件的缺失位置与成因;再把直传无写入看门狗从 300s 对齐到约 60s,并在每个分段结束时记录首/末 PTS、媒体/墙钟时长与空洞,比值过低告警。**为什么**:11-04 多场直传媒体/墙钟只有 0.37–0.76(正常 0.94–0.98),断流后 5 分钟才封口,分段内空洞事后无从定位。**验收**:逐场成因结论带证据;看门狗与空洞统计各有回归测试。
- [~] **T-135 Worker 轻量化：节点 agent 长连接 + 按需录制进程（issue [#448](https://github.com/fuyucn/douyin-rec/issues/448)，分支 `perf/worker-footprint`，2026-11-03）**
  — E2.1.Micro worker 被 master 控制面每分钟 ~28 次 ssh 拉起 node 进程（≈0.4 vCPU，steal 75%），等开播子进程每个 ~45MB 常驻导致 swap。
  **做什么**: 隐藏命令注册表 → 节点出站 WebSocket 长连接（心跳/事件/请求应答，ssh 回落）→ inventory 增量 → 录制进程内存实测 → 判活闸门。
  **验收**: 见 plan「预期效果」表（控制面 node 进程 0/分、繁忙 worker steal < 20%、待命内存 ~60MB），上线后同方法复测。
  — 见 plans/042_worker_footprint.md
- [x] **T-134 直播统计 tab（issue [#443](https://github.com/fuyucn/douyin-rec/issues/443) → PR [#444](https://github.com/fuyucn/douyin-rec/pull/444)，2026-11-03；已关闭 2026-11-18）**
  — master 对账旁路采集各节点会话落 `room-stats.db`，新增 /stats 页展示热力图/节点负载/配置总览。
  **做什么**: 库 + 聚合 + API（/api/stats）+ 前端页；契约在 core。
  **验收**: 全量门禁通过（typecheck / test 4067 / pr-gate 444 / risk-scan 命中但为关键词误判(见 PR)，待 review 心跳按门禁决定）。
  — 见 plans/041_stats_tab.md

- [x] **T-134 hub 同步只下发启用且分配的房间，未勾选点名删除（issue [#442](https://github.com/fuyucn/douyin-rec/issues/442)）**（2026-11-03；已关闭 2026-11-18）
  — 未分配/停用的房间也全量下发到所有节点，节点上长期积压隐藏的未分配受管任务，审计快照还明文存未启用房间的凭据。
  **做什么**: `desiredFor` 只对「规则启用但未勾选本节点」的房间下发 `deleted:true` 点名删除（节点两阶段删除，点名缩容不被空期望/骤减守卫拦）；规则停用/能力不满足仍下发 `enabled:false` 停用保留（本机源任务停用靠这条写回，review F1）；deleted 条目不带凭据。
  **为什么**: 节点只保留「启用且分配给它」的房间；master 误读保护（desired 为空仍拒发）不交化。
  **验收**: 点名删除两阶段生效且保留房间不动；空期望守卫不变；规则停用仍停本机；source-grep + 节点侧回归测试钉住；全量门禁通过。
- [~] **T-132 节点通知发件箱容量上限（issue [#409](https://github.com/fuyucn/douyin-rec/issues/409)）**（2026-10-30）
  — 通知改由主控拉取后，节点发件箱在主控长期不可用时会无限增长。
  **做什么**: 保留期从「只删已确认」改为「超期一律删」，再加总行数上限（默认 1 万），超出时从最旧开始删；节点每写 200 条自动清理一次。
  **为什么**: 主控停机或节点被移出 hub 时，磁盘占用必须有界。
  **验收**: 超期未确认行会被清理；超过上限时最旧的行被清理；正常量级不误删；全量门禁通过。

- [~] **T-131 通知统一由主控发送（issue [#405](https://github.com/fuyucn/douyin-rec/issues/405)）**（2026-10-30）
  — 开播/收播已由主控代发，但节点上的错误告警仍在本地发；worker 需要持有推送地址才能报错。
  **做什么**: 节点新增通知发件箱（sqlite）；受管节点（`DREC_NOTIFY_RELAY=1`）把事件写入发件箱且子进程与本站中枢都不发送；新增隐藏命令读取/确认；主控每 10 秒按游标拉取、去重后统一发送；独立部署无 hub 时行为不变。
  **为什么**: 用户要求全部通知走主控，节点不再持有推送凭据，主控宕机期间事件也不丢。
  **验收**: 四类事件都只收到一条；主控停机后恢复能补齐且不重复；节点上没有推送地址；全量门禁通过。


- [~] **T-130 主控统一代发开播/收播通知（issue [#403](https://github.com/fuyucn/douyin-rec/issues/403)）**（2026-10-30）
  — 直播直传不创建录制会话，从来不发开播/收播；hub 托管的房间在 worker 上录，worker 没有推送地址或开关未开，用户因此收不到通知。
  **做什么**: 主控观察器把本机录制状态与 hub 节点状态合并判定在播；本机直播直传与节点录制房间由主控代发，本机文件录制仍由录制子进程自己发；收播归属按「刚结束的那场」判定，节点探测不可用时保留上一轮判定。
  **为什么**: 用户在 19 个房间迁到直播直传后就再没收到过通知，而 worker 不该承担通知职责。
  **验收**: 直播直传与节点录制房间开播/收播各一条且不重复；本机文件录制仍只有一条；全量门禁通过。

- [~] **T-129 房间页按场次的运行树，替换处理 runs 面板（issue [#401](https://github.com/fuyucn/douyin-rec/issues/401)）**（2026-10-29）
  — #398 预览页只显示当前一场，且把直播直传画成整场三步、固定画 hub 分支，与实际的分 P 流程不符。
  **做什么**: 房间页 run 列表每行展开为横向运行树：直播直传/边录边传 = 场次→节点→分 P；拉回主控/存档 = 场次→各节点分段→hub 选优→hub 处理链；节点直传处理链在 winner 节点内。历史场次数据取自 hub 任务接口已有的候选、步骤、事件；直播直传与边录边传只显示当前场。验证后替换旧面板与预览页。
  **为什么**: 用户要回看每场录制各自的节点与阶段，并且流程要按真实顺序表达。
  **验收**: 历史 run 展开与台账一致；无历史显示「无历史」不伪造；单节点不画分叉；桌面与手机无横向溢出；旧面板替换前保持可用；全量门禁通过。

- [~] **T-128 房间运行责任树页面（issue [#398](https://github.com/fuyucn/douyin-rec/issues/398)）**（2026-10-29）
  — 多节点房间页只有散开的录制 / 直播直传 / 边录边传状态，看不到「谁在录、现在哪个阶段、其他节点什么角色」。
  **做什么**: 新增只读 `/rooms/:key/runtime` 页面，保留现有房间详情页；从既有任务、节点、规则数据派生运行责任树（run → winner/candidate/standby/hub → 各自阶段链）；事件流只取直播直传真实快照；手机转纵向布局。
  **为什么**: 用户先试新视图，确认后再完整替换详情页；避免一次改动就删掉现有页面。
  **验收**: 现有详情页不变且可一键进入新页；单节点 / 多节点 / 直播直传 / 边录边传 / 拉回主控阶段归属正确；无数据不伪造；桌面与手机无横向溢出；全量测试、类型、Web 构建、i18n、bundle 通过。

- [~] **T-127 直播直传运行时间线与分 P 事件流（issue [#394](https://github.com/fuyucn/douyin-rec/issues/394)）**（2026-10-29）
  — 直播直传没有 workflow，房间页/队列页看不到当前分 P、逐 P 阶段和事件时间线。
  **做什么**: core 合同 + 纯 tracker；live-pump/session 在真实状态点发事件；每房间单写者当前/上一场快照（pid、终端 flush、24h/30d 保留）；zero-disk report 携带上限快照；本机与受管详情接口；房间页时间线；队列从 tasks 生成独立 lane。
  **为什么**: 用户需要知道现在第几个分 P、传到哪、失败/恢复发生了什么，不能靠翻日志。
  **验收**: 本机 hub on/off 与受管节点均显示；进程被杀显示 stopped、正常结束显示 finished；旧节点显示未知；列表 payload 有上限；全量门禁、7871 冒烟和真实直播核对通过。

- [~] **T-125 直播直传每 P 大小按房间配置（issue [#389](https://github.com/fuyucn/douyin-rec/issues/389)）**（2026-10-29）
  — 默认上界之外，用户要求每个房间可单独设置，且走规则/配置而不是命令行参数。
  **做什么**: 房间规则上传配置新增可选「每 P 大小(MiB)」；本机经规则解析、受管侧节点经 master 下发对象取值；房间编辑器上传步骤加输入框并校验范围；留空 = 内置默认。
  **验收**: 留空行为不变；设置后新进程按所设上界(10MiB 对齐)结算；越界被 API 拒绝、下发对象里越界值回落默认；全量测试 / 类型 / Web 构建 / i18n / bundle 通过。

- [~] **T-124 直播直传默认分 P 字节上界 1GiB → 1.5GiB（issue [#387](https://github.com/fuyucn/douyin-rec/issues/387)）**（2026-10-28）
  — 用户直接指派：默认分段上界从 1GiB 提高到 1.5GiB。
  **做什么**: `DEFAULT_SEGMENT_CAP` 由 `alignFileSize(1024**3)` 改为 `alignFileSize(1.5 * 1024**3)`（= 1540MiB，保持 10MiB 对齐）；同步 CLI `--stream-upload-size` / `_live-pump --size` 说明和 Web 中英文「默认 1.5GB」；单测钉住新对齐值。
  **为什么**: 单 P 默认上限更大，减少长直播的分 P 数量与上传落后窗口；只影响兜底上限，不改变分 P 结算策略。
  **验收**: `DEFAULT_SEGMENT_CAP` 等于 `alignFileSize(1.5 * 1024**3)` 且为 10MiB 整数倍；CLI/Web 文案无「默认 1GB」残留；全量测试 / 类型 / Web 构建 / i18n / bundle 通过。

- [~] **T-123 直播直传日志与新 `.live` 文件命名（issue [#385](https://github.com/fuyucn/douyin-rec/issues/385)）**（2026-10-28）
  — UI 名称已统一，但日志仍暴露内部实现名，生产 spool 仍使用旧前缀；用户要求回退文件开关标推荐开启，并改用更清晰的文件名格式。
  **做什么**: 用户可见日志前缀统一为「直播直传」；新 session 的 spool/XML 改为日期时间序号加 `.live` 后缀；orphan 清扫同时兼容旧格式和新格式；状态 sidecar 命名保持兼容；UI 文案标注推荐开启。
  **为什么**: 避免用户看到内部实现名，并让临时回退文件按时间自然排序，不与普通录像文件混淆。
  **验收**: 新 session 使用新文件名；旧 spool 可继续清理；held-gap 永不匹配清扫；旧状态可继续恢复；全量测试 / 类型 / Web 构建 / i18n / bundle 通过。

- [~] **T-122 UI 将零落盘直传统一命名为「直播直传」（issue [#383](https://github.com/fuyucn/douyin-rec/issues/383)）**（2026-10-28）
  — 当前界面混用「0 落盘流式直传」「0 落盘」「0落盘」等内部称呼，且放在 rolling 子选项下，容易和「边录边传」混淆。
  **做什么**: 只改 user-facing 文案和英文词典，统一使用「直播直传」；需要解释时补充「不写本地视频」。覆盖任务编辑、房间编辑器、实验功能说明、Queue 场次标签和 Nodes 状态。内部 `streamUpload` 字段、隐藏命令、状态文件和 spool 文件命名保持不变。
  **为什么**: 用户不需要看到内部 pump 实现名；「直播直传」直接表达边录边传 B 站、视频不落本地，和文件型「边录边传」有清晰区分。
  **验收**: 中文/英文词典完整；旧任务显示不依赖字段改名；Web typecheck/build、i18n、全量测试和 bundle 通过。

- [~] **T-121 0 落盘 live-pump 无写入自动封口并追稿（issue [#381](https://github.com/fuyucn/douyin-rec/issues/381)）**（2026-10-28）
  — 两个 0 落盘任务在源流停滞约 13 小时后仍显示录制中；ffmpeg 卡在 `ppoll`，spool 不再增长，但 stdout 读取循环永远不会醒来。
  **做什么**: 在 live-pump 增加独立无写入看门狗（默认 5 分钟、可配置），超时只终止 ffmpeg 子进程并自动封口当前 spool；已录分 P 走现有 `complete`/追稿链路追加到当前稿件，网络恢复后自动重新取流继续录制。补齐失败分 P 的 WAL 持久化、空分 P/小于 1MiB 分支、恢复窗口、上传接口超时、非阻塞队列和真实子进程 EOF 测试。
  **为什么**: 用户要求全自动恢复，不转人工；长时间静默不能继续伪装成录制中，也不能丢失可恢复的 spool。
  **验收**: 静默达到阈值后自动封口并追到同一稿件；零字节不投稿且继续等待；网络中断有界重试；失败分 P 不会被孤儿清扫删除；abort 优先级不变；真实 ffmpeg 子进程测试覆盖 kill 后 EOF/继续取流；全量测试 / 类型 / bundle 通过。

- [~] **T-119 Queue 改为实时运行态，并新增 Nodes 拓扑页（issue [#376](https://github.com/fuyucn/douyin-rec/issues/376)）**（2026-10-26）
  — Queue 当前把节点、资源池、边录边传、告警和历史堆成一张长表；实测 38 行时 0 个 pipeline 在跑，主要信息被历史淹没。
  **做什么**: Queue 拆成 NOW / ATTENTION / HISTORY；活动场次显示节点候选、胜出节点、当前步骤、后续步骤、真实计时和上传进度；告警按原因聚合；历史默认折叠；顶部节点卡改为紧凑健康摘要。新增 master-only `/nodes`，显示 master→worker 拓扑、在线/版本/磁盘/同步、承载房间与会话，并保留节点管理和日志。
  **为什么**: 日常要快速回答「现在跑什么、什么要人处理、哪个节点在做什么」；节点健康与房间配置不应混在队列主视图里。
  **验收**: 真实数据不隐藏、不伪造；筛选/搜索/日志/标记已核对/房间链接保持可用；stage 正常收档不混入紧急故障；桌面和手机无横向溢出；新增纯函数回归、全量测试、类型、Web 构建、i18n、bundle、pr-gate 与 risk scan 通过。

- [~] **T-118 master 导航撤下 Tasks/Hub，保留旧路由兼容（issue [#374](https://github.com/fuyucn/douyin-rec/issues/374)）**（2026-10-26）
  — 分阶段退役旧页的第一步。Rooms 已覆盖录制、日志、合成、节点管理、workflow 与重跑，master 无需再把 Tasks/Hub 暴露为日常入口。
  **做什么**: master 的 Advanced 菜单只保留 Queue；Tasks/Hub 旧路由继续可访问；worker 仍以 Tasks 为首页并保留 Tasks 导航。
  **为什么**: 先撤导航验证实际使用无缺口，再决定重定向与删组件，避免一次性移除造成回退困难。
  **验收**: master/worker 导航分组正确；旧路由直达仍可用；导航测试、类型、Web 构建、i18n、全量测试与 bundle 通过；桌面/手机无溢出。

- [~] **T-117 Rooms 首页化并把 Tasks/Hub/Queue 收进高级导航（issue [#372](https://github.com/fuyucn/douyin-rec/issues/372)）**（2026-10-26）
  — `plans/037` 的首页切换步骤。Rooms 已具备统一管理能力，但 `/` 仍指向 Tasks，旧入口继续平铺。
  **做什么**: master 的 `/` 显示 Rooms，主导航只保留 Rooms，Tasks/Hub/Queue 收进可展开的高级入口；worker 仍以 Tasks 为首页；旧路由全部保留。
  **验收**: master/worker 首页分流正确；高级入口可键盘和触控操作；桌面/手机无溢出；类型、Web 构建、i18n、全量测试与 bundle 通过。

- [~] **T-116 Rooms 编辑器补齐 B站合集小节 ID（issue [#370](https://github.com/fuyucn/douyin-rec/issues/370)）**（2026-10-26）
  — #364 已支持后端与旧 Hub 规则弹窗，但统一房间编辑器第 3 步漏了输入框，用户无法在 Rooms 中配置。
  **做什么**: 在 Rooms 上传步骤显示正整数合集小节 ID；留空关闭，已有值回显，清空已存值保存为 null，并加 UI 漂移守卫。
  **验收**: 表单映射三种语义继续通过；Rooms 输入可见；typecheck、Web 构建、i18n、全量测试与 bundle 通过；桌面和手机实看无溢出。

- [~] **T-115 统一房间页补齐节点管理、自定义重跑与录制会话合成（issue [#362](https://github.com/fuyucn/douyin-rec/issues/362)）**
  — 2026-10-24 认领,分支 `codex/issue-362-rooms-parity`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：把节点管理搬进统一房间列表页;把按日期/节点的自定义重跑搬进统一房间详情页;把录制会话合成搬进统一房间详情页。旧 Tasks/Hub 页面与路由保留。
  **为什么**：统一房间页已覆盖主要路径,但上述三项仍只在旧页面里,现在还不能安全退役旧入口。
  **验收**：节点增删改/排序与健康、版本、磁盘信息可用;自定义重跑的新投稿序号规则与旧页一致;合成面板可列出会话并提交;旧页面仍可用;桌面与手机实看无横向溢出;全量测试 / 类型 / web 构建 / 文案检查通过。

- [~] **T-114 Rooms roomName 名称兜底补直接回归用例（issue [#368](https://github.com/fuyucn/douyin-rec/issues/368)）**（2026-10-26）
  — PR #367 的独立 review 非阻断项。`roomName` 已被列表、详情、提醒条和确认框共用，但现有用例只覆盖底层 `roomDisplayId`。
  **做什么**: 新增 `roomName` 直接用例，锁住“无任务名/主播名时回退到紧凑房间标识”；将纯名称兜底下沉到无 UI 依赖的展示 helper，UI 模块保留兼容导出，避免根测试拉起 React 与弹窗依赖图。
  **验收**: 目标用例通过；撤掉兜底逻辑后用例必须失败；typecheck、Web build、全量测试与 bundle（0.0.230）通过。

- [~] **T-112 Rooms 列表「名称 / 房间」列压缩为平台徽标 + 房间 slug（issue [#366](https://github.com/fuyucn/douyin-rec/issues/366)）**（2026-10-26）
  — 用户直接指派的前端微调。长 Bilibili/快手 URL 与交付方式拼在同一副标题里,把该列撑得难读。
  **做什么**:优先取服务端归一化 `roomSlug`(缺失才回落 `roomId(room)`),桌面与窄屏统一为「平台徽标 + 房间标识」;交付方式/公开状态移到行 tooltip,名称列只保留身份信息。新增 `roomDisplayId` 纯函数与用例。
  **验收**:`pnpm typecheck`、`packages/web` 的 `pnpm build`、`pnpm bundle`(0.0.229)、新用例通过;全量 `pnpm test` 全绿。

- [~] **T-113 投稿成功后自动加入 B 站合集小节（issue [#364](https://github.com/fuyucn/douyin-rec/issues/364)）**
  — 2026-10-25 认领,分支 `codex/issue-364-season-section-id`,base `feat/hub-optimization`（**未合并 / 未部署**;动上传路径,RISK,用户已明确要求实现）。
  **做什么**：新增可选 `seasonSectionId`;投稿成功后调用创作中心 `episodes/add`;取 cid 走 UP 主视角接口;只在 P1 建稿后调用;失败只告警。
  **为什么**：B 站普通合集不能在投稿请求里提交,只能投稿后关联;现在每场都要人工去创作中心加入合集。
  **验收**：两条上传路径共用同一实现;审核中的稿件也能加入;未配置时零行为变化;全量测试 / 类型 / Web 构建 / i18n / bundle 通过。

- [~] **T-111 0 落盘 spool/状态/弹幕迁入房间目录并带主播名（issue [#360](https://github.com/fuyucn/douyin-rec/issues/360)）**
  — 2026-10-24 认领,分支 `codex/issue-360-zero-disk-room-files`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**;动 0 落盘落盘路径与清扫,RISK,需人拍板）。
  **做什么**：房间布局开启时,spool/状态/弹幕落在 `主播名_平台_房间号` 目录;spool 与弹幕文件名带主播名与开播时间;旧根目录状态与其引用 spool 原子迁入并改写路径;孤儿清扫同时认新旧两代名字,永不删 held-gap。
  **为什么**：0 落盘三件套散落在录像根目录,文件名看不出房间与场次,和已上线的房间目录不一致。
  **验收**：新会话三件套都在房间目录;旧状态窗口内可迁入续稿;旧格式 spool 仍可清扫与恢复;全量测试 / 类型 / bundle 通过。

- [~] **T-110 同场等待窗口由 60 分钟缩短为 30 分钟（issue [#358](https://github.com/fuyucn/douyin-rec/issues/358)）**
  — 2026-10-23 认领,分支 `codex/issue-gap30-reconnect-window`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**;动同场口径与 hub 规则,RISK,需人拍板;人已指定 30 分钟）。
  **做什么**：core 同场间隔常量由 60 改为 30 分钟,重连等待、聚类容差、手动重跑守卫、边录边传续稿共用;示例配置、文档、测试同步。
  **为什么**：收播后固定等 60 分钟才建 job,上传晚一小时。
  **验收**：间隔 30 分钟算同一场、31 分钟算新场;配置低于 30 分钟被抬到 30 并告警;全量测试 / 类型 / bundle 通过。

- [~] **T-109 零落盘 FLV 源按单一偏移处理时间戳跳变（issue [#356](https://github.com/fuyucn/douyin-rec/issues/356)）**
  — 2026-10-22 认领,分支 `codex/issue-356-live-flv-timestamps`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**;上传路径,RISK,需人拍板;人已批准实现）。
  **做什么**：live-pump 的 ffmpeg 对 FLV 源加 `live_flv` 输入格式并提高日志级别,按分 P 统计时间戳不连续行;`complete` 前对 spool 做轻量 dts 间隔扫描,发现间隔则不 complete、保留 spool 并告警(数量封顶);HLS 回落不加该选项。
  **为什么**：B 站以「时间戳跳变」拒收部分分 P;现有参数只修段首,段中途归零或前跳原样透传,且 pipe 会把倒退钳平后无法事后修复。
  **验收**：合成「归零 + 前跳」流输出单调且音视频不错位;HLS 不受影响;无 spool 时仍有计数日志;全量测试 / 类型 / bundle 通过。

- [~] **T-108 零落盘台账键不再吞同房同日的真实录像（issue [#324](https://github.com/fuyucn/douyin-rec/issues/324)）**
  — 2026-10-22 基于当前 base 重做(原 PR #326 过期),分支 `codex/issue-324-zero-disk-ledger-key`（**未合并 / 未部署 / 未 close**;动台账键,RISK,需人拍板）。
  **做什么**：零落盘台账键改为独立的 `-zd` 命名空间并带开播时间;master 本机路径与副节点回执路径都用同一个函数;旧节点的回执在 master 侧重新取键;对账器遇到 done 键上未被认领的边录边传会话时告警一次。
  **为什么**：旧键是裸 UTC 日期,同房同日的真实录像被认作「已 done」而静默跳过,不上传也不报警。
  **验收**：两条路径键一致且不与常规键相撞;旧回执不再用裸键;回归测试;全量测试 / 类型通过。

- [~] **T-107 待人工记录可「标记已核对」+ 队列显示待人工总数（issue [#312](https://github.com/fuyucn/douyin-rec/issues/312)）**
  — 2026-10-22 重新基于当前 base 提交(原 PR #323 过期),分支 `codex/issue-312-manual-verified`（**未合并 / 未部署 / 未 close**;动台账,RISK,需人拍板）。
  **做什么**：台账 `sync_jobs` 加 `ackedAt/ackNote`,`POST /api/hub/jobs/:key/ack` 标记/撤销,状态不变;状态变化或换了转人工原因时自动作废;队列只列未核对的待人工并返回 `manualTotal/manualAcked`。
  **为什么**：队列按 20 条截断且不报总数,也没有不删记录的「已处理」出口。
  **验收**：已核对行离开待人工列表但台账/日志保留;迁移失败不静默;已核对的 stage 收口行也计入已核对总数;全量测试 / 类型 / web 构建通过。

- [~] **T-106 零落盘整文件重传改为分片读取（issue [#354](https://github.com/fuyucn/douyin-rec/issues/354)）**
  — 2026-10-22 认领,分支 `codex/issue-354-reupload-slices`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**;上传路径,RISK,需人拍板;方案 A 已批准）。
  **做什么**：`reuploadSpoolFile` 由一次性整文件读入改为按块用文件句柄定位读取。
  **为什么**：分段最大约 1GiB,小节点上回退路径会内存不足。
  **验收**：内存不随文件大小增长(实测 1GiB 文件约 +226MB,旧 +1064MB);结果与原文件逐字节一致;判定语义不变;句柄在 finally 关闭。

- [~] **T-105 房间详情页日志块改为点标题栏展开收起（issue [#348](https://github.com/fuyucn/douyin-rec/issues/348)）**
  — 2026-10-21 认领,分支 `codex/issue-348-logs-title-toggle`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：去掉「查看 / 收起日志」按钮,日志块常驻,点标题栏展开收起。
  **为什么**：多一个按钮且与日志块分离,操作绕。
  **验收**：收起不轮询;列表 ?logs=1 进入仍展开;全量测试 / 类型 / web 构建 / 文案检查通过。

- [~] **T-104 房间编辑器投稿 B站开关移到第 3 步（issue [#346](https://github.com/fuyucn/douyin-rec/issues/346)）**
  — 2026-10-21 认领,分支 `codex/issue-346-upload-toggle-step3`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：「归档 / 投稿 B站」开关从第 2 步挪到第 3 步顶部,第 3 步始终可点;选投稿才显示投稿字段。
  **为什么**：原来要先回第 2 步选投稿才能解锁第 3 步,顺序绕。
  **验收**：不改表单状态与保存内容;第 2 步依赖开关的项仍按值显示;全量测试 / 类型 / web 构建 / 文案检查通过。

- [~] **T-103 房间编辑器标题模板预填统一默认值（issue [#344](https://github.com/fuyucn/douyin-rec/issues/344)）**
  — 2026-10-21 认领,分支 `codex/issue-344-title-defaults`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：房间没存标题模板时,编辑弹窗三个模板输入框预填统一默认值;清空保存仍走原回落。
  **为什么**：空输入框看不出当前生效的标题方案,各房间设置容易不一致。
  **验收**：已存模板优先;清空后 payload 不下发;全量测试 / 类型 / web 构建通过。

- [~] **T-102 房间编辑弹窗改为分步骤标签页（issue [#342](https://github.com/fuyucn/douyin-rec/issues/342)）**
  — 2026-10-21 认领,分支 `codex/issue-room-editor-steps`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：房间编辑弹窗拆成 录制 / 处理 / 上传 / 清理与通知 四个可自由跳转的标签页;没选投稿时「上传」置灰;弹窗固定高度,切步骤不跳动;手机全屏可用。
  **为什么**：原来录制、处理、上传、清理全挤在一个滚动区与「更多设置」折叠区里,层级不清。
  **验收**：不改字段含义与保存逻辑;桌面与手机宽度实看通过;web build / 类型 / 文案检查 / 全量测试通过。新建房间、任务、hub 规则弹窗不在范围。

- [~] **T-101 录像与 stage 改用「主播名_平台_房间号」房间目录(新会话)（issue [#336](https://github.com/fuyucn/douyin-rec/issues/336)）**
  — 2026-10-21 认领,分支 `codex/issue-336-room-dir-layout`,**叠在 T-100（#335,PR #340）之上**,base 为该分支（**未合并 / 未部署 / 未 close**;RISK,不自动合并;#337 仍阻塞不做）。
  **做什么**：每个节点用本地开关文件(数据根 `config/` 下的 output-layout 文件)启用房间目录布局;录制器、master 管线、节点管线、合并页、维护页保护、清单扫描统一走 core 解析函数。录像新会话进 `<名>_<平台>_<房间号>/`(按后缀查找,主播改名不换目录;旧名字目录只读不迁移);stage 为 `<名>_<平台>_<房间号>/<日期[_HHMM]>/`,已存在的场次目录(任一布局)一律沿用。清单扫描对无边车的录像从目录后缀解析房间号,新旧目录同房间仍聚成一场。
  **为什么**：一眼认出直播间;日志已移出 stage(T-99)、空目录已清(T-100)。节点侧只拿得到 streamKey,故查找只靠后缀、名字只在创建时用、拿不到用房间号兜底。
  **验收**：开关关闭时行为与路径完全不变;开关开启后新会话落房间目录、旧目录不动;节点结果读写 / 中止 / 续跑在新布局下正常,且开关中途关闭仍能找到;维护页保护同时命中新旧目录;合并页新旧会话都可见;全量门禁 + web 构建通过。
  **文档**：`docs/output-layout.md`(布局、开关、规则、回滚、上线顺序)。

- [~] **T-100 完成后清 stage:清理后删除空场次目录(master 侧)（issue [#335](https://github.com/fuyucn/douyin-rec/issues/335)）**
  — 2026-10-21 认领,分支 `codex/issue-335-empty-stage-dir`,**叠在 T-99（#334,PR #339）之上**,base 为该分支（**未合并 / 未部署 / 未 close**;RISK,不自动合并）。
  **做什么**：master 侧 `stageAfterDone` 清理成功后,对场次目录做**非递归** rmdir(只删已知文件,目录里还有东西就保留并写日志告警);只在「上传已确认 + 有稿件号 + 清理无失败」的分支里调用;只允许 stage 根目录内的真目录(不删根、不跟符号链接);从不外抛。
  **为什么**：#5 空壳目录堆积;日志已由 T-99 移出 stage,这里删的只是空目录。
  **验收**：done 且勾选清理 → 目录消失、日志仍在;目录不空 / 未上传(stage 交付)/ 无稿件号 / needs_manual → 不动;节点侧 stage 与节点结果文件不动(架构守护);变异验证(五处调用点逐个撤、非递归改强删均红);全量门禁通过。
  **注意**：已堆积的旧空壳目录不在本条范围(旧目录里有旧日志,保留);仅对之后完成的场次生效。

- [~] **T-99 场次日志移出 stage 到独立日志目录,永久保留（issue [#334](https://github.com/fuyucn/douyin-rec/issues/334)）**
  — 2026-10-21 认领,分支 `codex/issue-334-job-log-relocation`,**叠在 `codex/issue-333-path-resolver`（T-98,PR #338,RISK 待 owner 拍板）之上**,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：新场次日志写 `<root>/logs/hub/<平台>_<房间号>/<场次>.log`（经 T-98 解析函数,不做跨盘搬迁）;读日志 / hasLog / 删除场次历史三处同时兼容新旧路径;旧场次若 stage 内已有 job.log 则继续写旧路径（sticky）。
  **为什么**：stage 清理后只剩 job.log 导致空壳目录堆积（#5）;且清理之后管线仍会写日志,目录被删则写入被 FileLogger 静默吞掉。
  **验收**：清理后写的日志仍完整可见;旧场次日志在 UI 仍可查;删除历史时新旧两处日志都处理;回归用例 + 变异验证;全量门禁通过。运维脚本按目录名统计残留的逻辑核对结论见 PR。

- [~] **T-98 输出路径统一解析函数(stage / 录像 / 场次日志),行为不变（issue [#333](https://github.com/fuyucn/douyin-rec/issues/333)）**
  — 2026-10-21 认领,分支 `codex/issue-333-path-resolver`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。目录布局改造 #333→#334→#335→#336 的第 1 步,#337 阻塞不做。
  **做什么**：core 新增 `output-paths.ts`(stage 场次目录 / 录像房间目录 / 场次日志的唯一解析 + 目录名清洗唯一规则),替换 11 处手写拼接与三份清洗副本;默认仍输出旧路径,新布局只在显式 `layout: "room"` 时生效。
  **为什么**：后续布局调整都依赖单一入口,否则写入方与读取方路径不一致、维护页活动保护静默失效。
  **验收**：按 `_<平台>_<房间号>` 后缀查找、仅创建时用名字(无名字用房间号兜底);旧目录 sticky;同后缀多目录取最早并告警;core 外无手写拼接(架构守护 + 变异);全量测试 / typecheck / arch:check / bundle 通过,对外路径不变。

- [~] **T-95 合并内存准入:内存不足改为排队等待,不再超时转人工（issue [#311](https://github.com/fuyucn/douyin-rec/issues/311)）**
  — 2026-10-20 认领,分支 `codex/issue-311-merge-mem-wait`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：内存闸门超时不再抛错,只告警一次（含需求/可用量）并继续等;新增 `minMergeFreeMemMB`（默认 512,实测 concat-copy 峰值约 60 MB）,merge 取 `min(merge, burn)`;烧录默认阈值 2048 → 1024。
  **为什么**：master 所在 VM 约 3.9 GB,`MemAvailable` 常态约 1.9 GB,永远达不到 2048,合并必超时转人工。
  **验收**：先低后高 → 最终执行;超时只告警一次;`minBurnFreeMemMB=0` 仍整体关闭闸门;全量测试 / typecheck / bundle 通过。
  **复审**：发现内存等待持锁 → 一个等不到内存的烧录会卡死全部合并 → 改为锁外等待、持锁复核。
  **决定**：owner 选择烧录默认阈值降为 1024（实测烧录峰值约 600 MB,约 1.7 倍余量;0 仍关闭整个闸门）。
  **残余**：复审 Low —— 内存回升后告警计时 `shortSince` 未清零,极端时序下可能提前告警一次(只影响告警时机,不影响排队/执行),后续顺手修。

- [~] **T-94 对账日志去重:「仍在录制 / 重连窗内等待」每轮刷屏（issue [#313](https://github.com/fuyucn/douyin-rec/issues/313)）**
  — 2026-10-20 认领,分支 `codex/issue-313-settle-log-dedupe`,base `feat/hub-optimization`（**未合并 / 未部署 / 未 close**）。
  **做什么**：按 (场次, 节点集合) 去重,状态变化 / 条件清除后再现 / 30 分钟后才再打;文案去掉「超时」。**为什么**：生产 8 小时约 350 条,淹没真实错误。
  **验收**：重复轮次只出一条;状态变化再出;对账行为不变（pipeline 仍不跑）;全量测试 / typecheck / bundle 通过。

- [~] **T-88 任务敏感字段接口脱敏 + 回调地址不进 argv(issue [#47](https://github.com/fuyucn/douyin-rec/issues/47))**
  **做什么**：任务/房间 DTO 的 登录态、回调地址经 core `redactTaskSecrets` 脱敏(只给 是否已设置标记);编辑表单留空=不改;子进程 回调地址走 0600 文件传入。**为什么**：接口明文返回敏感字段、`ps` 可见回调地址。**验收**：list/detail/create/update/room 响应无明文;PATCH 缺省保留;argv 不含回调地址;变异检查 FAIL→PASS。
- [~] **T-90 边录边传:槽忙时不留建稿/追加意图,避免被误判为「建稿中断」转人工（issue [#309](https://github.com/fuyucn/douyin-rec/issues/309)）**
  — 2026-10-20 认领(用户授权),分支 `codex/issue-309-rolling-slot-busy-intent`。**做什么**：上传槽等待超时(biliup 未启动)时清掉已落盘的 create/append 意图。**为什么**：意图先于抢槽落盘,槽忙只 break 不清,下一个进程读到 create 意图即转人工、无稿件号。**验收**：槽忙后 sidecar 无 `uploading`;重启后的 uploader 不记 ambiguous 并正常建稿;变异检查 FAIL→PASS。不改「绝不自动重建稿」规则。
- [~] **T-92 「同一场」判定改用平台 liveId,60 分钟间隔只作兜底（issue [#320](https://github.com/fuyucn/douyin-rec/issues/320)）**
  — 2026-10-20 认领(用户授权),分支 `codex/issue-320-live-id-broadcast`(叠在 T-90 之上)。**做什么**：录制端把 `liveSessionId` 写进会话 sidecar;core `isSameBroadcast` 两边都有 id 时只比 id,否则按 60 分钟;节点续稿(#148)与 master 聚类共用。**为什么**：实测 26 分钟内两次开播 liveId 不同(按 #148 会被并进一个稿件,不可逆),而 84 分钟空窗可能仍是同一场。**验收**：不同 id 不续稿不聚类、相同 id 跨 60 分钟续稿聚类、缺 id 行为不变;变异检查 FAIL→PASS。
- [~] **T-91 边录边传:append 失败后分P数读不到时延迟复核（issue [#310](https://github.com/fuyucn/douyin-rec/issues/310)）**
  — 2026-10-20 认领(用户授权),分支 `codex/issue-310-rolling-confirm-retry`(叠在 T-90 之上)。**做什么**：append 失败后分P数读不到(null)先延迟重读等接口恢复,恢复后仍须在 #66 的完整窗口内保持不变才算未提交;窗口内任一次 null 或读数低于基线都判 ambiguous。**为什么**：单次读不到即转人工;反过来,恢复后只读一次就换线会重复追加。**验收**：恢复且变多 → 已提交;恢复不变 → 走完整窗口才换线;混合/低于基线 → ambiguous;变异检查 FAIL→PASS。收尾槽忙的有界重试未做(证据不足,见 #310 评论)。
  **残余(未做)**：崩溃恢复路径的分P数读取仍是单次读;失败路径的延迟重读(最长约 40s)期间仍持有节点上传槽。
- [~] **T-89 边录边传:后继会话接管前序会话的未确认分段（issue [#46](https://github.com/fuyucn/douyin-rec/issues/46)，#57 R2 的接管部分）**
  — 2026-10-20 认领(用户授权),分支 `codex/issue-46-rolling-takeover`,PR 待开(base `feat/hub-optimization`)。
  **做什么**：重启/断流重连后,后继会话先结算前序会话悬空的 `uploading` 意图(分P数回读),再把前序剩余封口段按段号 append 并确认后删源,最后才传自己的段;sidecar 记 owner pid + 心跳,owner 存活则等待(规避 PR #72 的接管竞态)。
  **验收**：重启后 A 残段 → B 先传 A 残段再传 B;悬空意图落地/未落地/不可知三态;owner 存活等待;A 模糊 → B 转人工;e2e 的 `it.fails`(#46)转真实通过;变异验证。
  **不做**：前序有稿件号残段但无后继会话 → 仍由主控 needs_manual 处理。

- [~] **T-87 rolling 上传拦截 0 字节封口段(issue [#177](https://github.com/fuyucn/douyin-rec/issues/177))**
  **做什么**：rolling 上传读段真实大小,0 字节段不上传、保留源、记日志、不阻塞后续段(不依赖前段 mtime)。**为什么**：0 字节段致 B 站 duration=0 → 稿件 -16 不可逆。**验收**：前段源已删/仍在两种 0 字节用例不上传;既有碎片/崩溃恢复用例绿。
- [~] **T-86 起录时记录平台本场 id 与拉流路径(诊断日志)(issue [#294](https://github.com/fuyucn/douyin-rec/issues/294))**
  **做什么**：每次起录/重连打 `[session-id]` 日志(抖音 id_str / B站 live_time + 去签名的拉流 host+path)。**为什么**：#148/#292 要定「同一场」口径,先跑两天验证重连前后 id 是否一致。**验收**：单测 + 全量绿;部署后两天数据回填 #148。
- [!] **T-79 队列页「上传」视图:每节点 biliup 实时进度(issue [#44](https://github.com/fuyucn/douyin-rec/issues/44))** — 计划 [`plans/039_upload_view.md`](plans/039_upload_view.md)
  — 2026-10-18 计划经三轮独立设计审查,PR [#263](https://github.com/fuyucn/douyin-rec/pull/263) 已合并(计划入库)。**仍 `[!]`**:确认计划 + T0(镜像补 `ss`)是否做。
  **做什么**：节点状态命令旁路扫描 biliup 进程(只读),master 算速率/剩余/卡住/重试换线/最近结果,队列页按节点展示。**验收**：见计划 T1a–T4。
- [!] **T-80 派生分P弹幕 xml 回收与总 xml 区分(issue [#84](https://github.com/fuyucn/douyin-rec/issues/84))** — 计划 [`plans/040_derived_part_xml_recycle.md`](plans/040_derived_part_xml_recycle.md)
  — 2026-10-18 计划经三轮独立设计审查,PR [#264](https://github.com/fuyucn/douyin-rec/pull/264) 已合并(计划入库;T0 改为空 xml 永不凭副本证据删除,emptyXml 类别停止删除)。**仍 `[!]`**:改名(R)还是保持同名(M)、T0 是否先行。
  **做什么**：T0 修既有风险(不删文件)→ T1 清单 → T2 维护页回收(dryRun + 审计)。**验收**：见计划。

- [~] **T-78 追加后回读分P数遇B站列表刷新延迟:先间隔重读再换线（issue [#66](https://github.com/fuyucn/douyin-rec/issues/66)）**
  — 2026-10-18 PR [#261](https://github.com/fuyucn/douyin-rec/pull/261)(仅测试/文档,独立审查 APPROVE):假B站支持回读延迟,已知缺陷场景复现「重复追加一次」。**风险扫描按路径名判 RISK + 修复改追加成功判定 → `needs-decision`**,issue 已写决定三行。
  **做什么**：读到「没变」先退避重读(约 10 秒)再换线,主控/边录边传/节点侧共用。**验收**：#261 场景转真实用例;退避时长有单测;不改上传硬标准。

- [~] **T-77 主控止血跟进:保留成员回归用例、混合稿件号情形、回读计数（issue [#70](https://github.com/fuyucn/douyin-rec/issues/70)）**
  — 2026-10-18 第 1 项完成:PR [#259](https://github.com/fuyucn/douyin-rec/pull/259) 已合并(仅测试,独立审查 APPROVE),改回旧剔除逻辑两例变红。**第 2、3 项改上传完成/转人工判定 → `needs-decision`**,issue 已写决定三行。
  **做什么**：①剔除阶段保留成员的回归用例(已完成) ②台账有稿件号 + 另一成员建稿中被杀的判定 ③回读计数口径。**验收**：各项有测试;不改上传硬标准。

- [~] **T-76 节点失联三态的跟进:脚手架双节点、失联超阈值、立即执行拦截（issue [#69](https://github.com/fuyucn/douyin-rec/issues/69)）**
  — 2026-10-18 第 3 项完成:PR [#257](https://github.com/fuyucn/douyin-rec/pull/257) 已合并(仅测试/文档,独立审查 APPROVE),e2e 脚手架支持多节点,双节点失联场景对「失联当成空」有区分力。**第 1、2 项改收口/上传触发条件 → `needs-decision`**,issue 已写决定三行。
  **做什么**：①选中节点失联超阈值转待人工或界面提示 ②立即执行遇选中节点失联返回冲突 ③脚手架双节点(已完成)。**验收**：三项各有测试;变异「失联当成空」时第三项场景变红(已满足)。

- [~] **T-67 主播名含 emoji/全角符号/点号时收口失败:stem 清洗、稿件标题保留原始字符（issue [#171](https://github.com/fuyucn/douyin-rec/issues/171)）**
  — 2026-10-18 认领。PR [#236](https://github.com/fuyucn/douyin-rec/pull/236) 已合并(0.0.186,独立审查两轮 APPROVE)。审查发现稿件查重按标题精确比较,emoji/全角标题若被B站改写会被判「无稿件」而重传 → 已改为宽松匹配命中时返回「无法确认」(各调用方转人工,不重传),回归用例撤修复即红。**待部署实跑**。2026-10-19 用户要求「emoji 部分自动忽略」:文件名 stem 改为直接删除 emoji(不再替换成 `-`),稿件标题仍保留原始字符(0.0.189)。
  **做什么**：stem 渲染遇非法文件名字符改为清洗(已合法名原样不变);稿件标题四处(master / 节点 / 队列 / 边录边传)收口为 core 单一函数,未配稿件模板时保留原始字符。
  **验收**：三种以上非法字符形态回归用例;已合法名 stem 与标题不变;部署后此类房间收口不再需要人工改名。

- [~] **T-70 租约交接预留落库:兄弟 record 进程不再在让出瞬间抢走租约（issue [#241](https://github.com/fuyucn/douyin-rec/issues/241)）**
  — 2026-10-18 PR [#242](https://github.com/fuyucn/douyin-rec/pull/242) 已合并(0.0.177,schema v4 单向迁移,独立审查 APPROVE),issue `待验证`。取代 T-69 的进程内冷却。
  **做什么**：让出与预留同事务;预留期内只有请求方可取得租约;墙钟回拨与让出写库失败均有兜底。**验收**：多 runner 用例 + 迁移用例;部署后多房间同录时 serve 接管一次完成。

- [~] **T-68 房间 PUT 回滚字段不全 / 源任务校验晚于录制写入（issue [#200](https://github.com/fuyucn/douyin-rec/issues/200)）**
  — 2026-10-18 PR [#237](https://github.com/fuyucn/douyin-rec/pull/237) 已合并(0.0.175,三轮独立审查,CI 绿),issue `待验证`,随下次部署收口。
  **做什么**：回滚从写入前原始任务快照恢复,回滚键由正向 patch 推导(含派生列);源任务校验失败同样回滚;回滚自身失败明确报出。
  **验收**：8 条房间用例 + 5 组变异均被抓到;部署后关闭。

- [~] **T-71 录制凭证文件遗留项:启动清扫、同步抛错回滚、启动失败告警去重（issue [#41](https://github.com/fuyucn/douyin-rec/issues/41)）**
  — 2026-10-18 PR [#244](https://github.com/fuyucn/douyin-rec/pull/244) 已合并(0.0.184,独立审查两轮 APPROVE;删除仅限 run 目录本模块凭证临时文件)。**待部署实跑**。
  **做什么**：serve 启动清扫残留凭证文件;子进程同步抛错时清理进程表与凭证文件;启动失败告警按任务去重、成功后重置。**验收**：各分支 vitest + 变异验证;部署后 run 目录无残留。

- [~] **T-83 Rooms 切换房间残留旧进度/旧时间 + 提示名称优先级统一（issue [#275](https://github.com/fuyucn/douyin-rec/issues/275)）**
  — 2026-10-18 PR [#276](https://github.com/fuyucn/douyin-rec/pull/276) 已合并(0.0.188,审查 APPROVE)。过期响应按当前房间作废、taskId 变化清空详情;提示统一「解析名 > 主播名 > 兜底名」,兜底名不加错误前缀。**部署后**在两个在录房间间切换核对。

- [~] **T-73 账号开关文案与按平台登录判定（issue [#85](https://github.com/fuyucn/douyin-rec/issues/85)）**
  — 2026-10-18 PR [#246](https://github.com/fuyucn/douyin-rec/pull/246) 已合并(0.0.178,两轮独立审查,CI 绿),issue `待验证`,部署后浏览器核对收口。
  **做什么**：开关文案改为功能语义(抖音抓礼物/入场、B站取流+礼物、快手取流);登录判定按房间所属平台;锁定原因与弹幕开关同名。**验收**：表单规则与文案用例;部署后三类表单逐项核对。

- [~] **T-74 通知与日志统一带直播间名称等上下文（issue [#53](https://github.com/fuyucn/douyin-rec/issues/53)）**
  — 2026-10-18 认领,按 issue 内调查方案 N1–N8 分步。N1 契约随 PR [#248](https://github.com/fuyucn/douyin-rec/pull/248) 合并(0.0.179);N2 名称链路收口 + hub 事件附上下文随 PR [#249](https://github.com/fuyucn/douyin-rec/pull/249) 合并(0.0.180,两轮独立审查)。均未部署。
  **做什么**：唯一名称链路(任务名 → 运行时主播名 → 缓存名 → 台账快照 → 会话基名 → 平台+房间号)+ 事件结构化上下文;后续 N3 台账快照列与编排层发送点、N4 录制子进程通知、N5 级别/去重/下一步、N6 前端渲染(含节点页两处主播名优先)、N7 日志前缀、N8 仓库假名扫描。
  **验收**：每步独立 PR + 用例;旧事件文案除名称优先级外不变;部署后通知能看出是哪个直播间。

- [~] **T-62 节点侧上传队列:biliup 作为 proc-queue 处理器,按进度停滞判死（计划 [plans/038_node_upload_queue.md](plans/038_node_upload_queue.md)）**
  — 2026-10-16 立项,承接 plan 036 第二期 T14/T15,取代 plan 033 W1-2 与 issue #25 ①。issue [#202](https://github.com/fuyucn/douyin-rec/issues/202)（PR0 #203 已合并、PR1 #205 已合并,**均待部署实跑**;`待验证`）。
  **做什么**：①止血：节点侧上传预算按胜出方全部会话字节求和并下调保守带宽,超时报错带 stderr、不覆盖原始错误；②biliup 处理器进每节点 proc-queue（阶段 gate_wait/transfer/submit;预处理先由独立 kind=upload-prep job 完成（不删源）,默认并发 1,字节停滞才判死,transfer 失败按退避重试、submit 不确定转 `uncertain`）；③master 改入队 + 轮询（钉住节点、不 abort、sweep 豁免、原 key 409、部署 guard 加 `running.biliup`）；④边录边传共用并发槽；⑤队列页与归并工具。
  **为什么**：一次 743MB 的节点侧上传因预算只算第一会话 + 同节点并发抢带宽被总时长误杀（事后人工 5MB/s 约 2.5 分钟传完）；总时长判死与重启误 abort 都会把「没建稿」变成人工事故。
  **验收**：PR0 回归用例钉住多会话求和与错误不覆盖；队列模式下重启 / SSH 断开不产生第二次 upload；停滞判死只看字节、submit 永不 kill；全量 vitest / typecheck / arch:check / bundle 绿。
  **进度（2026-10-17）**：T01–T13c 随 PR [#209](https://github.com/fuyucn/douyin-rec/pull/209) 合并（审查中修了 biliup 续传会重复追加 P1 的缺陷）;T16 部署 guard 三态随 PR [#210](https://github.com/fuyucn/douyin-rec/pull/210) 合并;T17 `-N`/runNow 409 + force 随 PR [#211](https://github.com/fuyucn/douyin-rec/pull/211) 合并（均为用户批准的计划默认口径,**均未部署**）。队列模式仍默认关闭,节点不广播 `biliup-queue` 前不会启用。T14 实测（`tcp.acked` 为进度信号,`stallMs` 默认 300 秒）+ T15 字节停滞判死随 PR [#214](https://github.com/fuyucn/douyin-rec/pull/214) 合并（0.0.168,节点开始广播 `biliup-queue`）;T15b master 入队入口 + biliup 处理器补限流闸门/节点本机凭证/分 P 标题随 PR [#215](https://github.com/fuyucn/douyin-rec/pull/215) 合并（0.0.169）;PR5 队列页节点上传状态/心跳/实测 ETA 随 PR [#217](https://github.com/fuyucn/douyin-rec/pull/217) 合并（0.0.170）;PR4 边录边传与队列上传共用节点上传槽（方案 B,用户选定）随 PR [#219](https://github.com/fuyucn/douyin-rec/pull/219) 合并（0.0.171）。**均未部署**。
  **剩余（2026-10-17）**：①启用队列模式 = 在 master hub 配置写 `nodeUpload.mode=queue`（`needs-decision`）,且需先部署 0.0.171 到 master + 两个 worker;队列完成不删源（T13c 设计）,启用前需决定磁盘回收口径。②PR7/PR8 Phase 2（`needs-decision`）。③部署后实跑验证 #202/#204/#207（目前 `待验证`）。PR6 恢复工具（`recover-order`）**代码已在 #209**,此前误记为待交付;2026-10-17 两台节点 dry-run 验证可跑通(队列为空,只验证到拒绝未知订单)。

- [~] **T-54 分段续跑补齐烧录轨:续跑不重烧也不补烧录轨分 P（issue [#142](https://github.com/fuyucn/douyin-rec/issues/142)）**
  — 2026-10-15 认领,分支 `codex/issue-142-resume-burn`(**未合并 / 未部署 / 未 close**)。#140 复审期间发现（不在 #140 范围，单独开票）：续跑路径拿到的烧录产物字段恒为空
  （赋值在主流程烧录循环里，而该循环在续跑分叉之后）→ `appendSegmentGroup(files=[])` 直接把该步骤标
  `skipped` → `markDone` ⇒ **台账 done 但稿件缺烧录轨分 P，全程无告警**。
  **做什么**：续跑按分 P 规范名重新发现已存在的烧录产物并继续 append；缺失/坏 → 重烧或转 `needs_manual`。
  **验收**：续跑「产物在盘」→ 追加成功且分 P 数正确；「产物缺失」→ 不标 done；烧录产物同过提交前自检。

- [~] **T-53 产物落盘原子化 + 复用/提交前自检（issue [#140](https://github.com/fuyucn/douyin-rec/issues/140)）**
  — 2026-10-15 认领，dev-loop run 模式（人直接指派），分支 `codex/issue-140-atomic-part-write`，PR [#141](https://github.com/fuyucn/douyin-rec/pull/141)，base `feat/hub-optimization`。
  **状态 = needs-decision**（4 轮独立审查收敛：代码与用例 PASS、CI 绿、dev e2e 留证；唯一阻塞 = `pr-risk-scan` RISK ⇒ 合并需人拍板）。
  **未合并 / 未部署 / 未 close**。
  **做什么**：产物一律先写 `.part` 再 rename（存在 ⟹ 完整）；`linkOrCopy` 改原子替换（同 inode 幂等）；
  分段管线（master + 节点侧）续跑判定由「存在」改为「存在且探得出时长」；提交前对分 P 自检，读不出即拒投。
  **为什么**：被强杀留下的半成品大小正常却读不出时长，旧逻辑当成品复用 → 静默投稿坏分 P（B站转码 `-16`）。
  **验收**：三条路径（remux / merge / burn）原子落盘有回归用例；半成品必重做；坏产物拒投；全量测试 / typecheck / bundle 通过；
  dev 三节点 e2e（S1/S2/S3 + 真 ffmpeg 端到端）留证；独立审查 PASS。

- [~] **T-41 边录边传硬化：崩溃恢复 + 头阻塞 + 原子写 + 末段封口（issue [#3](https://github.com/fuyucn/douyin-rec/issues/3)，T-33 后续）**
  — 2026-10-13 认领，PR [#18](https://github.com/fuyucn/douyin-rec/pull/18)（分支
  `codex/issue-3-rolling-upload-harden`，base `feat/hub-optimization`，独立 worktree 实现，
  **未合并 / 未部署 / 未 close**）。
  **做什么**：对已部署的 T-33 骨架补容错：①sidecar 原子写（openSync→fsync→rename，WAL 意图标记
  `uploading`），写失败即 `stateUntrusted` 停上传/删源转人工；②崩溃恢复 `recoverDanglingUpload`
  （create 无 BV → 人工绝不重建稿；append 用分 P 数核对补确认/安全重试）；③头阻塞
  `headOfLineFilter`（段 k 不确定则 >k 一律不外发，防不可逆分 P 空洞）；④收尾封口 `sealGraceMs=0`
  回归修复（旧 3s 宽限 × 一次性收尾 = 末段永不上传、源永残留，e2e 实测复现）；⑤`minSegmentSec`
  碎片段过滤；⑥append 强制 `countParts` 幂等核对；⑦确认后未删源的重启补删；⑧建稿时刻 `startMs`
  持久化（重启后投稿标题不漂到尾段时间）。
  **为什么**：dev 隔离环境 e2e（5 分钟段真实直播间）暴露：a) 末段宽限 bug（整场残段、master 转人工）；
  b) 手动停止与在途 append 竞态：父进程 10s SIGKILL 兜底腰斩 biliup → sidecar 悬空 `uploading`。
  **验收**：上述不变量各有 vitest（封口才传/ack 才删/头阻塞/恢复三分支/原子写失败停摆/末段收尾）；
  `pnpm test` + `typecheck` + `bundle` 绿。**边界**：不改多节点闸门与 hub 短路语义；不删 `.xml`/`.ass`。
  **遗留（本 PR 不做，已在 PR 正文记为残余风险）**：①「孤儿 sidecar 无人接管」——恢复逻辑只在活跃会话内跑，
  会话中断后无扫描者重新认领补传（待用户拍板 Q-2：自动补传 vs 仅上报）；②停录 SIGKILL 10s 超时 vs
  在途上传（待拍板 Q-1/Q-B：解耦方案）；③`runBiliup` 无超时是有意为之（上传中日志静默数分钟=正常态，
  固定超时会误杀），风险由 WAL + ambiguous 转人工兜底。

- [~] **T-37 分段模式派生 per-分P 弹幕 xml（issue [#7](https://github.com/fuyucn/douyin-rec/issues/7)）**
  — 2026-10-12 认领（用户拍板选 **A「同时存在」**：会话级单 xml 保持完整，per-分P xml 作为附加产物并存，
  通过后再谈迁移）。实现由 sub-agent 独立会话 / 独立 worktree 完成，分支
  `codex/issue-7-per-part-danmu-xml`，base `feat/hub-optimization`，**未合并 / 未部署 / 未 close**。
  **做什么**：在分段流水线里由会话级 xml **派生**每个分 P 的 xml —— 复用既有「窗口累计（按会话分开）
  + 窗口切片 + 时间重定基到 0」逻辑，条目集合与烧录切出的窗口一致，命名沿用下游已识别的约定。
  **为什么**：分段模式下分 P 与弹幕没有一一对应的可交付文件，外部工具想按分 P 校对/二次渲染只能自己切窗口；
  合并模式已有对齐的整片 xml，两种模式能力不对称。**验收**：派生 xml 与合并模式算出的绝对时间一致（回归测试钉住）；
  会话级 xml 行为与清理不变量不变；`pnpm test` + `typecheck` + `bundle` 绿。
  **边界**：不改上传/交付口径、不改 hub 规则、不删任何 `.xml`/`.ass`；派生文件不参与「最后一份」不变量判定。
  **待确认（不阻塞）**：这份 per-分P xml 最终是交付物还是仅中间产物，迁移阶段再定。

- [!] **T-5 部署未上线改动** — **阻塞原因**：部署 guard 要求两节点 `recording===true` 为 0，
  当前 VPS1 正在录「yyoo」、VPS2 正在录「凌晴」（2026-10-07 实测）。**解除条件**：两节点都收播
  （周期性 `curl /api/tasks` 复查）。**内容**：弹幕重连熔断、`resolveDouyinLiveId` 三级回落、
  `updateTask` 变更即同步、`anchorName` 比对、web 移动端 nav、T-1 能力门控、T-3 弹幕选优、
  **T-24 快手取流修复(页面优先 + 递进退避,`0.0.38`)**。
  **验收**：重建 docker master + 更新 VPS worker 后，`pnpm test` / `typecheck` 全绿且线上生效；
  快手任务在干净出口能真正取到流（不再「等待开播」）。
- [~] **T-17 分区录制 A/B 对比（VPS1 vs VPS2）** — 2026-10-08 10:21 起：cookie 已复制到 VPS2；
  5 个房间（呆呆蒽/什么鱼/潘潘不困/yyoo/忘忧时枫）分到 VPS2 且**全开弹幕**，VPS1 保留 7 个（含任务 1）。
  每天 10:30 cron 自动分析 → `logs/split-analysis-YYYYMMDD.log`（`scripts/daily-split-analysis.sh`）。
  **验收**：明天对比两侧 .ts 数量/大小 + xml 空/满比例 + API blocked 频率 → 得出「哪台适合录视频、
  哪台能拿弹幕」的结论，据此决定弹幕是否必须收回家宽节点。

### T-17 明日检查清单（2026-10-09 10:30 分析时逐条核对）

- [ ] **两侧是否真在录**：`/api/tasks` 的 `recording` 有非空；`recordings/` 下 `.ts` mtime 是今天。
- [ ] **VPS2 视频**：`ts` 数与总字节较 12.5GB 基线是否增长（说明新分配的房间真在录）。
- [ ] **VPS1 视频**：是否仍为 `ts=0`。**若仍 0 → 新部署的均衡模式没解决它的取流问题**（P1 待查）。
- [ ] **弹幕成败**：两侧 `emptyXml` vs `fullXml`。预期 VPS2 视频有但 xml 全空 → 印证「出口 IP 被风控 →
  拿不到 liveId」。若 VPS2 也能拿到 full xml，说明 cookie 复制 + 均衡模式已解决弹幕（P0 结论反转）。
- [ ] **API 被禁频率**：`journalctl -u video-screenshot | grep -c "blocked"`。频繁 = 端点持续被风控。
- [ ] **liveId 是否拿到**：`grep "解析 liveId 失败\|拿不到本场 liveId"` 日志计数。
- [ ] **资源**：`free -h` 的 swap 使用量（持续接近满 = 956MB 内存不够）；`dmesg | grep -i oom`。
- [ ] **VPS2 稳定性**：`tailscale ping 100.115.69.88` 是否仍抖（公网 22 不稳但 tailscale 稳，属云侧问题）。
- [ ] **master 视角**：`/api/hub/workers/status` 三节点全 ok；`journalctl` 无「没有对应成员」幽灵 id 告警。
- [~] **T-12 抖音取流/弹幕切「均衡模式」（自动挑 api type）** — 见下。代码完成 + 本机/VPS1 实测通过；
  **待 VPS2 复测**（公网 SSH 超时，暂不可达）后并入 T-5 部署。
  - 自审发现①（真缺陷）：`getStream` 走 balance 时把 `webHTML` 留在候选里 → 它**恒返回 streams:0**
    （实测家宽/VPS 一致），选中必失败、白试一次。已修为取流 `exclude:["webHTML","userHTML"]`
    （与上游 `stream.ts` 强制 `webHTML→web` 同理）。**注意弹幕 liveId 路径相反**：那里 webHTML 可用
    （只要 id_str），故保留 —— 两处 exclude 不同是有意的。
  - 自审发现②（真缺陷）：均衡器把「不抛错但返回不可用结果」当成功 → VPS2 取流失败（`未找到对应的流`）。
    已加 `validate` 钩子（返回 falsy 即按失败处理、换下一个端点）。
  - 自审发现③（真缺陷）：上游 `getNextEndpoint()` 无参 → 单次调用可能重复选中同一失败端点。
    已加单次调用内去重（`tried` 并入 exclude）。
  - 自审发现④（认知修正）：`priority` **不影响选择概率**（weight 全 1 → 均匀随机；模拟 20000 次验证
    50/50，家宽实测 web7/webHTML3 印证）。真正影响概率的是 `weight`。所以「调 priority 让 web 优先」
    是无效操作 —— 要改概率得调 weight。本轮未改 priority。

## 待办（Next）

  **Progress (2026-11-21)**: 实现与本地验收通过：5646 tests passed / 42 skipped、typecheck、web build、bundle、CI、issue-guard 与 PR gate。PR [#736](https://github.com/fuyucn/douyin-rec/pull/736) 已开；两个独立 reviewer 均 PASS、findings 为 none。risk scan 仍为 `RISK`（路径及上下文命中，reviewer 确认未改上传行为），issue 已转 `needs-decision` 等待合并拍板；未部署。
- [~] **T-162 Queue 页同时展示主控场次与本机节点队列（2026-11-06）** — **做什么**:`/queue` 移入 master/worker 主导航;master 保留场次管线并在场次表格后新增本机 `/api/proc/active` 聚合区块,worker 只显示本节点队列与说明;节点卡片独立,后续可换行级数据源;中英词典、nav 纯函数测试、版本 patch+1。 **为什么**:worker 没有 Queue 入口,而 master 的 Queue 只显示主控 `sync_jobs` 台账,每台节点自己的上传/清理/转换队列不可见。 **验收**:master/worker 两分支导航断言、root typecheck、web build/typecheck、nav 与 i18n 测试、bundle、issue-guard 与 risk-scan 通过;worker 不请求 master-only 接口,master 原有各区块不退化。 **现状**:实现已推 origin 并开 PR [#545](https://github.com/fuyucn/douyin-rec/pull/545);首轮评审 4 个 P2(轮询重入守卫、陈旧数据冒充实时、kind 列表漏 `biliup`/`upload-prep` 且多 `cleanup-spool`、卡片位置跑到 Attention 之后)已返工并复审通过。**编号说明**:此前两次撞号(T-159 已被 #535 占用,T-160 已被节点本地交付开关设计占用),改为 T-162。

- [ ] **T-160 边录边传的节点本地设计（直传已落地，节点可配 task 字段；T-161 偏离记录，2026-11-06）** — **做什么**:设计不依赖主控派生 `rollingEffective` 的节点本地边录边传配置（候选：规则随任务下发一份只读快照 + 节点侧任务字段写回、或把 rolling 判定所需的规则子集落进任务）。**为什么**:直播直传已作为 task 字段在节点 UI 落地、可配；边录边传仍只读主控派生值，节点没有本地设计，节点运营要改边录边传必须回主控。**验收**:给出一个不产生"看起来配了但不生效"假配置的设计（含哪一侧是唯一真理源、冲突时谁赢、与现有 `streamUpload` 互斥语义）；若结论是维持现状，就在 plan 047 §3.5 写下理由并删掉本条。**前置**:无（但需先确认用户是否真的要在节点上改边录边传）。
- [ ] **T-156 重试状态持久化与账号暂停接线（PR #514 评审遗留，plan [046](plans/046_part_chain_queue.md) §5.5，2026-11-05）** — **做什么**:① 把通用重试的 `notBefore` / 首次失败时间 / 失败次数 / 告警去重计数写进 proc-queue 的 DB 行（当前只在 runner 内存 `failureRuns`，重启、租约接管、第二实例都会丢退避与计数，可能立刻重认领刚失败的行）；② 把 `pauseUploadAccount` 接进生产装配点的账号闸门，并让暂停状态可恢复、可持久化。**为什么**:plan §5.5 明确写 `notBefore` 持久化在 DB；评审实测当前实现只在内存，且账号暂停回调生产未接线。行本身仍 pending 不会丢，但退避与告警去重语义不达预期。**验收**:重启 / 接管场景测试证明退避与告警计数不丢；确定性错误能暂停该账号后续上传且恢复后自动放开；撤修复即红。**前置**:PR3 独占 `store.ts` 期间不动，等其合并后开工。
- [~] **T-97 0 落盘支持单个 side node,由 master 统一管理(issue [#331](https://github.com/fuyucn/douyin-rec/issues/331))** — 2026-10-20。**做什么**:策略放开为「恰好一个节点」;master 随任务下发上传元数据/账号键/凭证路径;节点写回执、master 轮询后写台账(幂等);节点能力位 `zero-disk:v1` 作闸门;master 控制台可见状态/拒绝原因。**为什么**:0 落盘只能占 master 本机带宽;节点规则目录为空会静默退回默认(私稿/默认标题),节点自写台账 master 看不到。**验收**:单 worker 可保存、多节点/烧录仍拒;节点稿件元数据与 master 规则一致(变异验证);回执在 master 台账出现且离线重连不丢不重;账号不一致/旧节点/元数据缺失明确失败;local 行为不变;全量测试/类型/打包通过。
- [~] **T-96 0 落盘弹幕 xml 每次启动覆盖上一份(issue [#329](https://github.com/fuyucn/douyin-rec/issues/329))** — 2026-10-20。**做什么**:xml 按每次运行独立命名,writer 打开时不截断已有非空文件(改名留存)。**为什么**:0 落盘 xml 是唯一落盘产物,覆盖不可恢复。**验收**:同房间连续两次运行两份弹幕都在;回归测试 + 变异验证;上线后实测两场两份 xml。
- [~] **T-89 0 落盘稿件状态按同场口径切分(issue [#293](https://github.com/fuyucn/douyin-rec/issues/293))** — 2026-10-20。状态只按房间键,同房间下一场会追加到上一场稿件。**做什么**:启动时按最后活动距今与 `SAME_BROADCAST_GAP_MS` 比较,超过则归档旧状态并新建稿件,不确定则拒绝并报错。**验收**:同房间间隔 61 分钟起新稿件、59/60 分钟续用、归档含未确认分 P 时保留并报错、状态损坏拒绝启动;有变异验证。
- [x] **T-85 0 落盘作为 rolling 子选项(issue [#285](https://github.com/fuyucn/douyin-rec/issues/285))**
  — 2026-10-19 完成。PR [#287](https://github.com/fuyucn/douyin-rec/pull/287)(三轮 review,末轮通过;`pr-risk-scan` = RISK,用户拍板合并)合并 `c888f334`;PR [#289](https://github.com/fuyucn/douyin-rec/pull/289) 恢复丢失的 CLI 接线合并 `d7c50582`,已部署 `0.0.192-7dc6a6`。
  **做了什么**:0 落盘从任务页独立开关迁到房间编辑的 rolling 子选项;core 唯一判定 `zeroDiskRuleError`「rolling + 无烧录 + 仅 local」;房间 / 任务 / hub 规则三条写入口共用,按生效房间与房间内全部 0 落盘任务校验;hub 同步下带 `streamUpload`,不再每个 tick 清掉;默认稿件标题带开播时分秒;新增 `test/arch/zero-disk-wiring-guard.test.ts` 守住 CLI 接线。
  **实测**:生产任务 85(测试直播间)rolling + local + 无烧录 + 真 0 落盘,`[状态] 录制中`,分块持续上传到 60MiB+;dispatch 前旧的 `10011` 消失。
  **遗留**:state 文件命名改为数字房间号,升级瞬间若有进行中的 0 落盘会话会起新稿件(本次部署时未开录,无影响);两个 worker 仍是 `0.0.189-dev`。
- [ ] **T-63 UPOS 直传 + 边录边传 PoC(T-63,计划 [plans/039_zero_disk_upload.md](plans/039_zero_disk_upload.md) 附录 A/B)**
  — 2026-10-17 起，分支 `codex/research-zero-disk-upload`（**未合并 / 未部署 / 未开 PR**）。
  **做了什么**：`packages/processors/src/upos-stream.ts`（自研 UPOS 直传：preupload/chunk/complete/submitStudio，不依赖 biliup CLI）+ `live-pump.ts`（每段一个 ffmpeg 管道，边录边传）+ 隐藏命令 `_live-pump <room>`。29 + 16 单测。
  **为什么**：用户目标「直播间直接出稿件，减少仅上传不需备份的空间占用」。
  **关键实测**：①容器必须用 **mpegts** —— matroska 写 stdout 带不了音轨、被 `-fs` 强杀不写 trailer → 缺 duration → B站拒（`62002`）；TS 每包自带 PTS，全过。②`complete` 接受**少传**（声明 N 块实传 M<N 个连续 part → `OK:1`），所以 `size` 是上界、分 P 大小=实际字节，「谁先到算一 P」（字节兜底 / 时长阈值）成立。③UPOS 单 P ≤ 2GiB，「一稿一 P」不可能。④preupload 有 **601「上传过快」限流**，是建会话频率问题：8×8MiB 触发 5 次退避、10 块连续 0 次。
  **修掉的真 bug**（均实测，变异验证）：①时长结算尾块被静默丢弃（3 段各丢 ~3 秒视频，日志只看块数毫无异常）；②`maxMs` 从未从 `pumpSegment` 下发；③缺 ffprobe 自检导致 `62002`；④四处文档承诺「回退文件上传」而代码没有（已补 `reuploadSpoolFile`）。
  **验收**：`pnpm test` **2935 passed / 42 skipped**、`typecheck`/`bundle`/`arch:check` 绿。真实直播间：单段 1P、多段 5P、断流 4P 均回读 `code=0`。
  **直播复核（2026-10-18）**：真实直播间完成 1P 与 2P 两轮私稿。1P：`streamedBytes == spooledBytes == 8771328`，22.071s，`usedFileFallback=false`；2P：两段分别 5,603,340 / 4,883,300 字节，14.002s / 12.370s，均无回退，服务端回读 2 个 cid。取流失败后的指数退避已补（5s/10s/20s…，上限 5 次重试）。
  **2026-10-18 单稿状态机**：新增 `LivePumpSession`：P1 完成即建稿、后续 P 完成即读取完整稿件后 `edit` 追加；每次不可逆请求前 fsync WAL，崩溃后按 `archive/view` 的 stem 核对，绝不再建第二稿；未确认 P 头阻塞；确认后才删 spool。单测覆盖建稿、连续追加、失败保留 spool、建稿/追加恢复、标题歧义、网络不可达与写盘失败。
  **真实单稿多分 P（2026-10-18，房间 <房间>）**：一次在线跑通 **同一稿件 5 个分 P**（`BV1xx`，aid `<aid>`，私稿）：P1 建稿后每段确认即追加，服务端回读 `partCount=5` 且 cid 各不相同；每段 2 块、约 16MB、时长 41~47s，`usedFileFallback=false`、`sessionLeaked=false`、`backpressured=false`；确认过的 spool 全部已删。
  **修掉的真 bug（真实跑出来的）**：续跑/恢复后 CLI 仍用本地段号 `index=seg` 提交 → 复用已确认索引、覆盖分 P 记录、新段 spool 泄漏（实测第 3 段未入稿且文件残留）。改为按会话已确认最大索引续号，并补回归用例。
  **互斥修复**：`record --stream-upload` 原本与普通录制会话并行（同一流被拉两次 + 可能重复建稿）。改为**替换**落盘录制器，且与 `--rolling-upload` 同开时直接 exit 2 拒绝。
  **断流验证（2026-10-18，房间 <房间>）**：强杀 ffmpeg 3 次，段1/段2 仍进**同一稿件** `BV1xx`（服务端回读 2 个 cid），证明断流后自动重取流并续同一稿件。
  **修掉的真 bug（断流跑出来的）**：web `edit` 连续追 P 命中 `code:21540 请求过于频繁` → 之前按「永久失败」处理，整个分 P 判失败并头阻塞后续分 P。已把 `21540` 纳入 core `isUploadRateLimited`，并给 `submitPart` 加指数退避重试（默认 60s 起、5 次、封顶 300s）。
  **断流 + 限流双重验证（同房间，修复后）**：强杀 ffmpeg 1 次，5 个分 P 全部进入同一稿件 `BV1xx`（`partCount=5`，5 个 cid），全部 `usedFileFallback=false` / `sessionLeaked=false` / `backpressured=false`，spool 全部清理。
  **未确认分 P 的恢复**：单条未确认且 spool 仍在时，按整文件重传再追加（`resubmitUnconfirmedPart`）；多条未确认或 spool 已丢仍转人工。实测遇到 B 站 `10010 稿件已锁定`（审核锁定）时**正确停手不丢数据**，spool 保留待人工。
  **接成任务开关（2026-10-18，`cc2c54f`）**：`streamUpload` 升为一等任务字段（DB/store/hub 同步/argv/Web 表单/API 门禁全链路打通），不再只能跑隐藏命令。互斥判定收敛到 core `streamUploadConflicts`（唯一一份，API + 表单 + argv 兜底共用）；`OutputFormatLock` 新增 `stream-upload`（0 落盘不产文件 → 格式无对象可作用）；登记实验性徽标（layer=task，观察 168h）。门禁：test **2944 passed / 42 skipped** + typecheck/arch:check/bundle/web build 全绿。
  **接开关后的真实实跑**：①`_live-pump --size 25MiB --segments 8` → 同一稿件 `BV1xx`，服务端回读 **8 个分 P**、cid 各不同，8/8 `usedFileFallback=false`/`sessionLeaked=false`/`backpressured=false`，spool 逐段删除。②走任务 argv 的 `record --stream-upload 1 --size 25MiB --sec 45` → 稿件 `BV1xx`，每段 ~17MiB/45s 证明**时长上限先到即结算**（字节未到 cap），与设计一致。
  **更正归因（2026-10-18，`221bfa4`）**：B11 把「第 1 段后静默停住」归因为「取流无超时」并不完整。真正根因是超时定时器 `unref()` —— fetch 永不返回时它是事件循环里唯一句柄，unref 后 Node 空转，`Promise.race` 永不 resolve，表现为进程存活/CPU 0/无 socket/无日志。已去掉 unref，并用**真子进程**回归（esbuild 打包后 spawn；vitest 自己持句柄测不出）+ 变异验证（加回 unref 即失败）。修后实测私稿 `BV1xx`（8.2MiB / 22.4s，无回退）。
  **弹幕 + 取流超时（2026-10-18，`2c70271`）**：0 落盘路径现在自己连平台弹幕，用同一个 `XmlDanmuWriter` 写会话级 `.xml`（唯一落盘产物；连接失败不阻断视频，`finally` 保证停源）。同时修掉本轮跑出的**真事故**：`acquireStreamWithBackoff` 直接 await `platform.getStream`，该调用可永久挂起（无超时）→ 第 1 段确认后静默停录、无重试日志、弹幕还在涨；现每次取流 30s 上限，超时/抛错都按失败退避。实测房间 <房间> 私稿 `BV1xx`：**5 个分 P 同一稿件**（5 个不同 cid，duration 190s，每段 ~45s 时长先到），spool 逐段删除，xml 含锚点与 `<d>/<member>`；修前同场景第 1 段后卡死，修后连跑 5 段。`pnpm test` **2948 passed / 42 skipped** + typecheck/arch:check/bundle 全绿。
  **生产路径验证（2026-10-18，`f532296`）**：隔离数据根起 `task serve`，走 API 建任务 + 启动，确认真实 spawn 的 argv 含 `--stream-upload 1`（非手工命令）；同次运行验证取流失败退避（抖音 `10011` → 5/10/20/40/80s，5 次后收尾）与弹幕 xml 落盘。另加 hub 边界 guard：0 落盘不产可扫描录像，绑成规则源会让 hub 永远选不到 winner → 房间编辑与任务改开关两个方向都回 400。
  **重启续录 + 孤儿 spool（2026-10-18，`793e433`）**：真实私稿 `BV1xx` 三次启动同目录，part 0→3 连续进**同一稿件**；kill 在段中途会留下永不清扫的孤儿 spool（实测 1.07MB），已在 app 层加启动清扫（processors 禁止列目录），删除条件 = 本模块命名 + 不在 state + 超 10 分钟宽限 + unlink 成功，任何异常不阻断启动。真实 CLI 日志确认孤儿被删、state 引用的 spool 全保留。
  **真 0 落盘（2026-10-18，`a71bff4`）**：审计发现此前「0 落盘」仍把每个字节 writeSync 到 spool（峰值占用=一个分 P），只是确认后删。现在 spool 可关：`full`（默认，可整文件回退 + 本地自检）/ `none`（真 0 落盘，失败无本地回退、必须显式报错）。接线到 core/DB/store/hub 同步/argv/API/任务弹窗；单测覆盖 none 模式不创建任何文件、字节仍全部上传、失败必须报错；真实 daemon spawn 已确认 argv 含 `--stream-upload-spool none`。另修：分 P 时长此前不读任务的 `segmentSec`，现在 `maxMs = --stream-upload-sec ?? --segment`（0/缺失 = 只用字节兜底）。
  **真实容器跑出的第二个 bug：0 落盘自行收尾被判崩溃（2026-10-19，B27，已修）**：容器实测 —— 6 次取不到流后 pump 正常收尾（`{"ok":true,"segments":[]}`，`exit 0`），但 TaskManager 判 `异常退出 (code=0 signal=null)` 并立即重启，每轮又烧 6 次取流尝试，形成 tight loop。根因：`expected` 只在 SIGTERM/SIGUSR2 时置位（`recorder-process.ts:199/208`），而 0 落盘**替换了落盘录制器、自己拥有进程**，自然退出时没有任何人置位。修：`code===0 && !expected && task.streamUpload` → 正常停止，日志 `0 落盘直传已自行收尾(exit 0)`。**刻意不放宽到全部任务**（普通录制进程只在停止信号时退出，其 exit code 不是它自己的结论；已加对照组用例）。门禁 test 3310/42 + typecheck 绿，变异验证过。
  **daemon→SIGUSR2 链路证据闭合（2026-10-19，B27）**：三段各有证据 —— ① daemon 窗口结束 → `manager.stopGraceful` → `status=draining`（`test/app/daemon.test.ts` 的 graceful drain 用例）；② `ChildRecorderProcess.stopGraceful` → `child.kill("SIGUSR2")`（`test/app/recorder-process.test.ts`）；③ record 进程收 SIGUSR2 → 不被杀、当前段传完（B26 容器实测：分 P 在传时发信号，进程 ALIVE）。唯一缺「同一次运行三层串起来」的观测：容器出口 IP 被抖音限流（`10011`，同容器手工跑也一样，宿主机 probe 正常）→ 取不到流就没有在录段，环境限制，非代码问题。
  **拆包 + 真实环境验证（2026-10-19，B26）**：0 落盘拆为独立叶子包 `@drec/zero-upload`（rank 0.35，只依赖 core + post-process），processors 仅 re-export；`biliupCookieHeader` 下沉 core 以免新包反向依赖 processors。容器内真实验证：真 0 落盘上传成功（`BV1xx`，盘上零视频文件）、多分 P 同稿（`BV1xx`）、serve 真实 spawn 参数正确、同房间 guard 生效、SIGTERM 正常。**SIGUSR2 排空**：分 P 在传时发信号 → 进程 ALIVE 未被杀（对照无 handler 时 exit 159）。验证中发现并修掉：排空不打日志（排空后可能等数分钟，与卡死无法区分）→ 补一次性留痕 + 断言。门禁 test 3308/42 + typecheck/arch:check/bundle 绿。**未覆盖**：daemon→serve→子进程链路的真实 SIGUSR2 端到端。
  **窗口结束排空 P1 修复（2026-10-18，B25）**：0 落盘分支此前只注册 SIGINT/SIGTERM，daemon 窗口结束发 SIGUSR2 → Node 默认动作杀掉进程（实测 exit 159）→ 在录的那段被腰斩（`spool=none` 下无本地副本，视频永久丢失），且 `stopGraceful` 发信号前已置 `expected=true`，task 日志反而打印「直播自然收播，排空完成」—— 与事实相反。修：`RunLivePumpOptions.drainSignal`（与 `signal`(= 腰斩) 职责分开，语义同 `record-engine.drain()`）+ cli 在 `runLivePump()` 前注册 `process.on("SIGUSR2")`。回归 9 条（4 排空行为 + 2 真子进程 + 3 grep 守护），三条变异验证都真的跑失败过。门禁：test 2987/42 + typecheck/arch:check/bundle 绿。**未覆盖**：排空落在取流退避 sleep 里会多录一分 P；未做 daemon→serve→子进程真实端到端。
  **审计收尾（2026-10-18）**：旧库迁移已补测试覆盖 `streamUpload`/`streamUploadSpool` 补列与默认值（旧库读出「关」+「保留 spool」，行为不变）。
  **真 0 落盘端到端（2026-10-18，`83ac51d`）**：缺口 1 已补 —— 容器内真实 ffmpeg + 假 B 站跑 `runLivePump(spoolMode:"none")` 2 段：同一稿件 `BV1xx`、`create`+`append` 各一次、**盘上视频文件 0 个**。顺带修两个真 bug：①`runLivePump` 没把 `fetchImpl` 传给 `LivePumpSession`，假传输在建稿处静默回落真实网络（拿到 -400），已贯通 + 回归用例 + 变异验证；②none 模式亚秒分 P 被 `Math.round` 舍成 0 → 判「缺 duration」判死，改为保留两位小数。
  **多房间并发（2026-10-18，`7a28ebc`）**：两个房间并发跑 `spoolMode:"none"`，各自 2 个分 P 进**各自稿件**（两个不同假 BV 号），state 按房间名分离，盘上零视频文件；回归用例做了变异验证（同 BV 即失败）。
  **hub 守卫补洞（2026-10-18，`d07a97c`）**：真漏洞 —— `createHubRule` 自己内联查任务存在性、没调 `ctx.recordingError`，于是 `POST /api/hub/rules` 能把 streamUpload 任务绑成规则源，造出永远选不到 winner 且无报错的规则。已改为复用唯一判定；三条写入路径（房间编辑 / 规则 PATCH / 规则新建）现在全部拒绝，无绕过入口。
  **录制相位标记（2026-10-18，`17435af8`）**：真缺口 —— 0 落盘路径不打 `[状态] 录制中/等待开播`，TaskManager 解析不到 → 任务永远显示「进程在跑但没在录」。已补标记（拿到流后打一次「录制中」）+ 回归 + 变异验证。另自查并否决一个疑似问题（`--output-format` 与 stream-upload 同给不会 exit 2，因流式路径先 return），改动已回退。
  **停止不留孤儿 ffmpeg（2026-10-18，`725a506f`）**：真缺口 —— 0 落盘路径在共享 SIGINT/SIGTERM handler 安装前就 return，停止任务时正在录的 ffmpeg 没人杀。已让 CLI 自装 handler 并 abort、AbortSignal 贯通到 runSegment，另对**已** aborted 的信号补显式 kill（addEventListener 对已中止信号永不触发）。实测 abort 后 `ffmpeg_procs=0`。
  **真 0 落盘在线验证（2026-10-18，房间 <房间>）**：缺口 1 已补。真实直播间 + 真实 B 站，`--stream-upload-spool none`：首次 10 个分 P → SIGKILL → 重启后续 6 个分 P，全部进**同一稿件** `BV1xx`；服务端回读 **16 个分 P**、16 个不同 cid、duration 356s、审核中；磁盘上只有 state + xml，**视频文件 0 个**。
  **hub 台账回流 + 停止不作废（2026-10-18，`61d2d72e`/`2f79acfc`）**：①新增 `recordStreamUpload`，0 落盘上传结果直接写台账终态（pending→done+BV），房间不再永远空转；修掉 `markDone` 覆盖已有 BV 的问题（B 站无删稿，覆盖会让台账指向无法撤下的稿件）。②在线 SIGTERM 实测 bug：停止切断末段时整个 run 报 `ok:false`，即使此前 4 个分 P 已入稿 → 退出码非 0 + 台账不写。已修（abort 归类 + 已入稿即成功）。在线验证 `BV1xx` 4 分 P/152s，`ok:true` + `台账已记录`。
  **多房间在线并发 + 21186 限流（2026-10-18，`<sha>`）**：两个直播间同时在线各跑 `none` 模式 → 两个不同稿件（`BV1xx` 3P/119s、`BV1xx` 3P/100s），各 3 个不同 cid，盘上零视频文件。同场暴露两个真问题：①`21186 投稿的频率过快` 未被识别为限流 → 第二个房间建稿被拒、已上传 6.3MB 直接丢弃、整场零产出（已纳入 `isUploadRateLimited`）；②preupload 限流退避完全静默（可超 40 分钟），形态与卡死无异，现已每次退避打日志。
  **同房间双 0 落盘 guard（2026-10-18，`<sha>`）**：实测风险 —— 同一房间两个任务各录一次，state 按 outDir 隔离互不知情 → 产出两个重复稿件（`BV1xx`/`BV1xx`），B 站无删稿 API 撤不下来。已在 `TaskManager.start` 挡掉（按平台+房间判；普通录制不受影响）。变异验证过。
  **同房间 guard 真实 serve 验证（2026-10-18）**：真实 `task serve` 进程里两个同房间 0 落盘任务，任务 1 `running=true`、任务 2 被拒停在 `stopped`，serve 日志打出「拒绝启动 id=2:同一房间已有 0 落盘任务 id=1(g1)在录,同时录会产出两个重复稿件且无法删除」—— 原因对用户可见。
  **下一步（接生产前必做）**：①`RollingUploader` 契约从 `path` 扩到 `bytes`（现 0 落盘完全绕过它）。②**接 hub 规则**需要先设计「上传结果如何回流 SyncLedger」（当前 streamUpload 只能当单机/手动任务，guard 已明确拒绝绑规则）。③`record --stream-upload` 目前不写 `会话状态边车` 边车（hub 按它聚场/选优），接 hub 前必须补。
  **纪律教训**：PoC 为二分调试新建 6 条测试稿件（本可全部 append 到一条），B站无删稿 API，清理代价由用户承担；并曾把「上传路径打通」误述为「链路打通」。

- [~] **T-61 全自动流水线 + fleet 式房间管理（计划 [plans/037_autopilot_fleet.md](plans/037_autopilot_fleet.md)）**
  — 2026-10-16 认领，2026-10-16 落 plan + 开工 step 1。主流程收敛为「监听 → 录制 → 投稿」，存档/烧录/多格式为默认关的增强开关。
  **拆分**：①人工收件箱去噪（issue [#188](https://github.com/fuyucn/douyin-rec/issues/188) → PR [#189](https://github.com/fuyucn/douyin-rec/pull/189)，已实现待审；顺带修了「所有节点断流」漏写 error 曾被显示成「待上传」）②通知带该场直链 + 收件箱按「真事故/增强」分组 ③`/rooms` 首页化 + 内联日志 + 任务/Hub/队列收进「高级」④配置模板（改一次应用到多房间）⑤新增房间自动选节点（已在录房间绝不自动迁移）。
  **进度（2026-10-16）**：①已合并（#189/#191，`needs_manual` 必带原因 + 房间列表不把正常收口判成需处理）；③除「`/rooms` 设为首页 / 导航瘦身 / `/hub/:key` 跳转」外已合并（#187/#193/#195，房间页功能 + 视觉 + 移动端 + 术语）；隔离 master 真实浏览器 UAT 已跑，发现项已修（#196→#198 编辑保存先校验后写入 + `workers:null`；#197→#199 添加即启动 / 立即刷新 / 状态行 / 链接 / 窄屏日志）。**待做**：设为首页 + 导航瘦身（用户暂缓）、②通知直链、④配置模板、⑤新增房间自动选节点；UAT 遗留：#200（回滚字段不全）、#199 review 的三处接线守卫 / 任务列表旧响应覆盖 / 状态行与交付列对「需人工且带 BV」口径不一（落点 `room-status` 与 `last-delivery`）、队列页与房间页同一房间名称口径不同。
  **验收**：默认口径为「录完就投、投完就删」；`needs_manual` 只剩真事故且必带原因；模板批量写回逐房间可见；全量 vitest / typecheck / web build 绿。

- [ ] **T-58 后处理插件化第一期复审遗留（PR #152/#154/#159/#169 的非阻塞项，2026-10-16 从 T-55 抽出）**
  — 第二期开工前须处理;逐条落点如下。
  - T1 复审遗留（PR [#152](https://github.com/fuyucn/douyin-rec/pull/152)）:符号链接逃逸 → 已在 plan T9a 落地（节点侧 realpath,已合并);`finish(cancelled)` 先经 `cancelOutcome` → 落点 plan 第二期 T15。
  - T1/T3 契约结论:`recover()=done` 不带 outputs → **T6 已决定不改契约**(入队时显式带 `outputs=[目标路径]`),无需后续动作。
  - T3 N3（PR [#154](https://github.com/fuyucn/douyin-rec/pull/154) 第二轮）:活动快照读取把所有异常吞成空快照,权限/只读异常时运行计数静默归零 → **第二期把 `running.biliup > 0` 接入部署 guard 前**必须改为只把「库/表不存在」当空,其余带 `error` 返回或抛给 `_node-status`;落点 `packages/proc-queue` 的 runner。
  - T3 N4（同上）:认领路径对已认领过的待执行取消行直接落终态,未经状态机 `canTransition` → 在 core 状态机补显式 reason(`cancel-before-rerun`)并让该路径断言;落点 `packages/core` 状态机 + `packages/proc-queue` store。
  - T3 遗留:存疑确认 / 重排目前只有 store 方法,**尚无 HTTP/CLI 入口** → 落点 `_proc-*` 隐藏命令或队列页;第二期补。
  - T6 审查遗留（PR [#159](https://github.com/fuyucn/douyin-rec/pull/159)）:第 1/2/4 项已由 issue [#160](https://github.com/fuyucn/douyin-rec/issues/160) 的 PR [#170](https://github.com/fuyucn/douyin-rec/pull/170) 修复并随 0.0.149 部署验收（**#160 本身仍 open,待其独立复核后再 close**）;第 3 项（回落进程内串行链不受通道限额约束,节点转封装并发可到 2）与第 5 项（前台运行仍走旧进程内链、无接管）**明确推迟到第二期**（PR #170 正文已写明）。
  - T9b ①（PR [#169](https://github.com/fuyucn/douyin-rec/pull/169) 第一轮）:低码率体积比误判（`MIN_SIZE_RATIO` 0.5 对纯音频/静态画面可能误报;原文件保留、有告警,行为安全）→ 落点 `packages/processors` 的校验函数,评估改绝对差或放宽比例。
  - T9b ②:hub 任务页不展示留存转格式标注（跳过/拒绝/回滚/缺边车/入队耗尽只在台账与 job 日志）→ 落点 `packages/web` 的 hub 任务页 + `GET /api/hub/queue` DTO 带出摘要。
  - T9b ③:转换失败后会话边车仍写着已转换容器标记（转换前就写;当前无害）→ 落点 `packages/processors` remux 失败路径回写,或改为转换成功后才写(须保持崩溃接管可判定)。
  - T9b ④:stage 交付模式 + 清 stage 开关时留存判定与实际不符（该模式从不执行清 stage）→ 落点 `packages/core` 的留存判定按交付模式取口径,并与清理共用同一判定。



- [ ] **T-50 水位配置注入的跟进项(#97 审查 LOW,不阻塞)** — 2026-10-15。三项:
  ① `serve.ts` 注入环境变量的分支只有源码文本断言 → 抽 `hubConfigEnvFor(src)` 纯函数并补行为测试;
  ② 不经 serve 直接跑 `task run`/`record` 时读不到 settings 表(会回落根文件)→ `buildSessionForTask` 手里有 store,可改调 `resolveHubConfig(undefined, store)`;
  ③ **hub 配置 JSON 若含 `cookies` 字段,经 settings/inline 来源会整份进环境变量,被子进程(ffmpeg/mesio/ssh)继承,同用户可从 `/proc/<pid>/environ` 读到** → 改为只传水位相关字段(如仅 `diskMinGB`)。③ 建议优先做。

- [ ] **T-38 CI 架构文档漂移守护恒红（issue [#11](https://github.com/fuyucn/douyin-rec/issues/11)）**
  — 2026-10-12 开票（incident）。**做什么**：让 CI 的架构文档守护能变绿。**根因**：CI 工作流用
  `actions/checkout@v4` 默认浅克隆（`fetch-depth: 1`），而架构文档生成脚本用 `git log --since="90 days ago"`
  统计每包近 90 天提交数当热图数据 → 浅克隆里每包只剩 1 条提交 → `--check` 恒 exit 1（全历史下通过）。
  **影响**：任何分支 CI 都无法变绿，门禁形同虚设，每次开 PR 都是红叉（#8 实现会话为此多花一轮定位）。
  **验收**：CI `Unit tests` 步骤全绿；不改生成物语义。**路线**：①（首选）checkout 加 `fetch-depth: 0`；
  ②生成脚本检测浅克隆时跳过热图维度并补测试。**归属**：改 CI 工作流属基础设施改动 → 按规则走
  `needs-decision` 等人拍板，agent 不自动 accept。

- [~] **T-32 分P 核验假 mismatch → 13 个 job 卡 needs_manual + 源不删(磁盘持续涨)** — 2026-10-10 实测发现。
  **根因(台账时间戳 + B站实查双向取证)**:`finalizeAfterUpload` 在**最后一个 append 成功后 0.5~0.6 秒**
  就去查 `view?bvid=`,而 B站 `pages` 列表此刻**还没同步** → 只看到 P1 → 判「期望3/实际1」→
  永久 `needs_manual` + 保留全部源。**上传其实全对**:实查 `BV1xx`=3 分P、`BV1xx`=2 分P。
  **影响**:13/61 个 job(21%)卡人工待办;每场源几个 GB 不删 → 磁盘持续涨;reconciler **不重跑
  `needs_manual`**(设计如此,防重传重复稿)→ 不会自愈。
  **修**:①核验前等 B站数据可见并重查(`verify.ts` 加带重试的最终一致:mismatch 不立刻转人工,
  间隔重查,稳定不一致才判 mismatch);②重试耗尽 → 判 `unknown`(软,可被 reconciler 补跑)**而非**
  `mismatch`(不污染待人工列表);③一次性重核工具,把假 mismatch 翻回 done 并正常删源。
  **验收**:复现竞态的测试(append 成功但 view 少一个分P → 必须重查到一致,不转人工);
  工具跑一遍后 13 个里「B站分P 实际够」的翻回 done、真故障(如 `68133201791` `rsync rc=12`)
  保持 needs_manual 不被误伤;`pnpm test`/`typecheck`/`bundle` 绿。
  **进行中**:2026-10-10 已定位根因,开始写复现测试。
  **已修**(`0.0.72`,**未部署**):①`verify.ts` 加一致性重查(5 次 × 3s 退避,稳定不一致才判 mismatch);
  ②**核验降级为非阻塞**(`DEFAULT_VERIFY_BLOCKING=false`):mismatch 只记录(台账 `clean_verify` + job.log
  + 一条「观察期仅记录」通知),**不再**转 needs_manual、**不再**阻止删源;`unknown` 不放宽(仍保留源)。
  开关单一(`verifyBlocksOnMismatch()`),传 `blocking:true` 即恢复旧行为。
  ③新增 `finalize-verify.test.ts`:核验真正的收口闸门 `finalizeAfterUpload` **此前无任何测试**
  (「核验阻塞删源」一直裸奔);新增 4 例,已验证改回 true → 2 例失败。
  ④一次性重核工具 `hub recheck-verify`(默认 dry-run):识别出 **2 个**可翻转
  (`347071634383:2026-10-11`、`63171491268:2026-10-11`),跳过 11 个非核验失败者。
  **观察期要攒的数据** = 「biliup 退出码 0 但 B站分P 最终不符」的真实发生率 + 重查耗时分布,
  攒够后用**真实分布**回答「要等多久」,再决定是否升回硬验收。
  **已查清(24h 内,无未处理真故障)**:`kuaishou:myhx123456789:2026-10-10` 与
  `douyin:391647909803:2026-10-10` 两个「error 为空」的 needs_manual = **`upload.mode=stage`**
  (只合成不上传,按设计如此;job.log 写明「stage 模式:合成完毕待人工上传」,`bv=null` 是正确结果)。
  → 我此前误判成「合并成功但没上传的故障」,已纠正。
  ⚠️ 附带发现(非故障,供知情):这两房 `burnDanmu/burnLivechat=false` —— 什么鱼 danmuCount=5637
  条**录到了但没烧进画面**,只落 `.xml`。若预期是「视频里有弹幕」,配置需改。
  **排查口径(2026-10-10 用户定)**:只查**最近 24 小时**;更早的一律不追(环境已变、价值低)。
  据此 `rsync rc=12`(`68133201791:2026-10-08_1157`,10/8,真故障)划到线外不再追 ——
  且该房间 10/09、10/10 均已正常 done(已自愈)。

- [~] **T-31 `/rooms` 完整替代 Tasks + Hub**(2026-10-10 用户定调:「新的 room 是为了替换掉 tasks 和 hub,
  必须做到完整更改时有效,如果没有提升就没有意义」)。**做什么**:把 `/rooms` 从「并存实验页」推进到
  「可替代」—— ①录/处理两半的**每个字段都能配**(对齐 CreateEditTaskDialog + HubRuleDialog);
  ②列表页具备**日常操作**(启停/排空/删除/新建),不只是看;③任何保存都**真的落库**(不得静默丢弃)。
  **为什么**:此前 `/rooms` 配不全(缺定时窗口/webhook/清理开关/标题模板/能力门控)、也没有启停入口,
  替代旧页会让用户「改不了、存不住」。
  **验收**:两旧页的每个字段在 `/rooms` 都能读能写;改任一字段保存后 `/api/rooms/:key` 读回一致;
  行内可完成启停/排空/删除/新建;`pnpm test`/`typecheck`/web build 绿。
  **进度**(`0.0.69`):审计出并修掉三处 —— ①**P0 静默数据丢失**:`hub-store` 整体替换 pipeline,
  改一个步骤会抹掉 cleanup/标题模板(已改深合并 `mergePipeline` + 2 个回归用例,验证「还原旧实现即失败」);
  ②**P1 静默丢失**:`PUT /api/rooms` 漏读 schedule,房间页改窗口存不进去(已成对写入/成对清空/半窗 400 +
  回归用例);③**P1 能力缺口**:面板补齐定时窗口/webhook/三清理开关/三标题模板/能力门控 requires,
  列表页加行内动作(启停/排空/详情/编辑/删除)+ 新建房间。真实浏览器验证保存往返 + 未提交字段不被抹掉。
  **剩余**:是否把 `/rooms` 设为主入口、旧页降为只读/重定向(**待用户拍板**,即原 T20 的 ①②③④)。
  **追加**(`0.0.71`,用户反馈「看不到 hub 的 workflows、队列进程」):补 **Hub 运行态半边** ——
  `RoomRunsPanel`/`RoomRunsDrawer`(**复用 Hub 的 `RunCard`**,不重写流程图)→ workflow DAG +
  运行记录 + job 日志 + 单节点重试 + 失败重跑 + 停止,行内时钟图标入口,推送驱动刷新。
  至此 `/rooms` = Tasks(录)+ Hub(配)+ Hub(看)。**仍未做**:跨房间的处理队列视图
  (现 `/queue` 页独有,「队列的进程」要并进来需再评估是否同页共存或合并)。
  **追加**(`0.0.183`,#265 / PR #266,2026-10-18):Rooms 补齐 Tasks 的只读展示项 —— 顶栏「已连接 · 时间」
  (共享 `ConnStatus`,房间拉取与任务轮询分别记录,任一失败即显示连接失败)、房间详情的账号开关/输出目录/
  开始与创建时间、边录边传会话进度(共享 `RollingProgress`)。**故意不做**:「显示未分配」仅 worker 节点有意义;
  Rooms 状态栏是房间级模型。待部署后实跑验证。

- [~] **T-30 hub/tasks 协作 + 编排/队列/多节点优化**(分支 `feat/hub-optimization`;M1 进行中) — 计划 `plans/030_hub_tasks_optimization.md`
  (结构化任务 `plans/030_tasks.json`,唯一执行源;20 任务 / 8 组件,plan-loop 校验 ok)。
  **来源**:2026-10-09 用户三轮提问(队列/workflow 不实时、hub 与 tasks 是否融合、编排/队列/多节点优化)
  + **7 轮独立 principal-engineer 评审**(score 55 → 56 → 58 → 72 → 70;循环 11 次、blocking 6 项 / major 21 项
  逐条修完,末轮 file-level 自检 0 blocking 0 major)。评审台账:`/tmp/opt-plan/ledger.tsv`(过程记录,不入库)。
  **做什么**:①控制面安全阀(审计快照 + 骤减守卫 + force + 禁用≠删除);②SSE 实时状态(替换 3s 轮询,
  去竞态、本地计时、过期提示);③跨房间非阻塞派发(同房间串行、不重复建稿);④上传冷却跨重启持久化
  (master + 节点侧共用);⑤统一房间入口 `/api/rooms`(低风险版:既有 Hub 页内联 + 房间级动作,不新建页/不退役旧入口);⑥按**实际提交段数**
  核验分 P 再删源 + 清理可重试;⑦孤儿/空壳维护清理;⑧短命录制熔断;⑨并行度可配。
  **为什么**:近期实况已暴露数据丢失(节点任务被清空)、产物丢失(什么鱼 livechat 分 P)、
  状态失真(队列卡顿)、节点重连风暴(1650 次)四类问题。
  **验收**:master 配置不可读 → 节点任务一条不减;SSE 1s 内同步;后一场收播的 job 行立即可见;
  冷却跨重启保留;`PUT /api/rooms/:key` 一次改两半;分 P 不符不删源;短命录制退避递增。
  全程 `pnpm test`/`typecheck`/`bundle`/web build 绿 + 架构图一致 + 每个 `feat|fix` bump version。
  **取代** `plans/029` 的 P0/P2/C 工作(029 保留为历史;D4 内存决策仍未决)。
  **进度**:**M1 全部完成**(`0.0.50`,待部署验证):T1 节点审计快照 / T2 期望骤减安全阀 + force 通道 /
  T3 删除语义收敛(禁用≠删除)/ T11 产物完整性核验 + 延迟删源 / T12 清理独立化(可重试、失败不影响终态)/
  T13 孤儿与中间产物维护清理(可预览可审计)/ T14 录制健康(有效落盘判成功 + 短命录制熔断)。
  **M2 进行中**:`0.0.52` 已完成 T4(SSE 端点)、T5(队列读取批量化)、T6(前端推送驱动 + 过期提示 + 本地计时)、
  T7(非阻塞派发)、T8(上传冷却/滑动窗口跨重启持久化)、T9(统一房间 API)、T10(Hub 弹窗内联录制配置)。
  **用户最初报的「队列/workflow 卡卡的、不实时」到此闭环**:推送服务端(T4)+ 前端消费(T6)两侧都到位。
  `0.0.53` 追加 T17(录制侧状态实时化:状态变更主动推 SSE + 远端状态带「N 秒前核对」+ 探测周期自适应 2s/10s)、
  T19(节点侧上传共用持久化 601 冷却,判定下沉到 @drec/core 单一实现)。
  `0.0.54` 追加 T15(资源并行度可配 + **立即生效**:新增设置页「资源」页签,写回 master **实际在用的那份**
  hub 配置,内联 JSON 时明确 400 而不是假装保存成功)。
  `0.0.55` 追加 T18(房间级动作:排空 / 立即停止(二次确认) / 立即处理 / 重试清理,全在既有 Hub 房间详情)。
  **M1–M3 全部完成**;仅剩 T16(已 defer)、T20(需你确认需求反转后才立项)。
  其余任务见 plans/030_tasks.json 的 status 字段。
  跨任务审计抓到:子 agent 全局字符串替换导致 `openLedger` 自调用无限递归(局部测试全绿、全量崩 2 例)——
  教训:**局部跑通 ≠ 全量通过**,跨 agent 改同一批文件时必须以仓库根全量为口径。
  T19 落地后的跨任务审计又抓到:`UPLOAD_FAILCLOSED_MS` 的 30min 在 core 与 ResourcePool 各写一份,
  改一处不会报错、只会让两条路径的 fail-closed 悄悄分叉 → 已改为单一引用。
  M1 跨任务审计:核验接缝 `countParts` 由 cli 注入(orchestrator 不 import app,分层测试过);
  `clean_verify` 在 core/web/前端文案三处都已接上;xml「不得删最后一份」判据落在 orphan-cleanup 的
  非空副本索引上;T13 只动了 server.ts 的路由段,未覆盖 T2 的 `POST /api/hub/apply`。
  T2 自审修复记录:①TDZ(守卫引用未初始化的 upsert/writeSnapshot)→ 移到 upsert 之后、快照抽 `writeSnapshot`;
  ②空期望分支曾先跑「只停用」→ 「一个没删却全被停用」,比原 bug 更隐蔽 → 判定/执行按分支隔离;
  ③force 在同步在途时被合并丢失(用户点「强制应用」没反应且 master 侧无痕)→ 抽 `SyncGate` 累积标志 + 6 用例;
  ④`SyncGate` 化后 stop 未 unbind → 停机后请求打到旧 runner → 补 `unbind()`;⑤骤减阈值曾用严格小于,与 plans/030
  定稿(≤ floor(n/2))不一致 → 回归计划口径并加「下一轮真删」的收敛用例(证明不卡死)。
  **分四个里程碑发版**(避免大爆炸):M1 止血(T1-T3/T11-T14)→ M2 实时与吞吐(T4-T8/T15/T19)
  → M3 房间入口**低风险版**(T9/T10/T18:在既有 Hub 页一处配完 + 房间级动作,**不新建页/不退役旧入口**)
  → M4 可选/需确认(T16 运维可见性按需;**T20 完整单页合并属需求反转,需你确认后才立项**)。
  评审中据实下调了两处预期:T7 只交付「job 行立即可见 + net/upload 与 CPU 重叠」(`maxCpuParallel` 仍 1,
  merge/burn 依旧串行,真并行需 D4);房间入口改为在既有 Hub 页内联,风险与返工显著降低。

- [!] **T-26 节点韧性 + 房间配置统一 + 队列并行度** — 计划 `plans/029_room_config_and_resilience.md`(实施计划)。
  **来源**:2026-10-09 三轮审计 + 用户讨论。结论均以真实台账 + 实测验证(plan §9 附复现命令)。
  **三组工作(按优先级)**:
  - **P0 节点韧性(🔴 数据丢失)**:master `config/hub/` 丢失/不可读 → `listHubRules` 把「读不到」当「没有」
    → `desired=[]` → `applyRemoteTasks` **两阶段删除** → **所有节点受管任务被清空**(实测复现:第1轮停用、
    第2轮删除、剩余 0);节点**零规则副本**。**修**:① 期望状态副本(`config/managed/rooms.json`)
    ② 期望骤减安全阀(空期望拒绝 / 骤减只停不删)③ 删除改**显式意图**(缺席只停用)。
  - **P1/P2 配置统一(🟡)**:房间配置分两处(task + hub 规则)。历史 `6636952`(2026-06-29)显示是
    **按当时用户要求**拆的 → 需求反转,非设计事故。**目标**:一个房间一份配置(record/process/place),
    一个入口配完。分 Phase 1(清死代码 + 弹窗内联录制配置)→ 2(统一 `/api/rooms`)→ 3(合并存储,可选)。
  - **C 并行度(🟡)**:实测**单次 burn 只用 5.3/11 核(48%)**;`maxCpuParallel` 默认 1 且 **UI 改不了**;
    内存闸门 2048MB 卡住第 3 位(容器仅 4GB)。**注意**:7 天 burn 仅 5.6h → 提并行度**削峰不提吞吐**。
  **明确不做**:worker claim/lease 队列(Fleet 54 个 `.rs` 中 queue/claim/job/task **零命中**;
  房间是常驻监控,非一次性 job)。
  **⚠️ 阻塞原因**:4 个决策待裁决(plan §2 D1~D4)。**推荐**:D1=是(韧性最先)、D2=显式删除、
  D3=先做 Phase 1+2、D4=需你提供 master VM 配额能否调大。
  **解除条件**:用户答复 D1~D4 → 按 P0 → P1 → P2 →(可选 P3)+ C 组推进。

- [~] **T-18 节点侧上传（experimental:不烧录房间跳过 rsync 回传）** — 计划 `plans/027_node_side_upload.md`。
  **本轮施工（2026-10-11）**：用户要求「把分P 无烧录的全改成节点上传,然后测试」。范围 = 9 个
  `mergeSegments=false` + 不烧录 + `mode=upload` 的房间全开 `steps.nodeSideUpload`。
  开做前先修节点侧既有缺陷：**删最后一份 .xml**、`{title}` 渲染空、`partTitleTemplate` 被忽略、
  失败不落 `sync_node_states`（会无限重试 → 重复投稿风险）、缺 `minSegmentSec` 碎片过滤、
  `startMs` 用节点当下时间（命名漂移）、能力探测对 `DOUYIN_REC_ROOT` 未生效导致 cookie/cookies 判定错误。
  **2026-10-11 实测（真实直播 task 79 = douyin/249293641318，VPS1+VPS2 双录）**：
  首跑**卡住**——节点侧产物落到 `<cwd>/output-data/stage`（错根）而非 `<root>/stage`，
  `限流库 <cwd>/output-data/db/douyin-rec.db` 父目录不存在 → `openUploadLimitStore` 打不开 →
  UploadGate **fail-closed 静默冷却 30 分钟**。**根因**：`applyNodeDataRoot` 曾写
  `process.env.DOUYIN_REC_ROOT = drecRoot()`，而 ssh 会话 env 为空时 `drecRoot()` 回落默认根
  `./output-data`，把数据根错设。**修复**（0.0.76）：入参 `dataRoot` 才是权威，直接绝对化写进 env；
  另 `openUploadLimitStore` 主动 `mkdirSync` 父目录（消除同类静默失败）。两处均补测试。
  修复后自审另发现**渲染上下文静默丢失**：`NodeSideUploadArgs.earliest` 声明成
  `{ rec: { n?: string } }` 却读 `o.earliest?.rec.n`，真实字段是 `NodeRecording.sessionBase` ——
  因 `n?` 可选故 TS 不报错，`sessionBase` **永远不下发**，节点侧退回按文件名推 base，
  `{title}` / `{HH}-{mm}-{ss}` 与 master 常规路径**漂移**。**修复**（0.0.77）：改用
  `rec.sessionBase`；`pipeline.ts` 两处重复的 `earliest` reduce 合并为一份口径；新增
  `test/orchestrator/node-side-upload.test.ts` 钉死三个渲染字段。
  **修复后复测（VPS2 节点本地实跑 `_node-pipeline`）**：产物落**正确根** → 建稿
  `BV1xx`（「Lilt_2026-10-12 直播回放」）→ 逐条 append P2/P3/P4 → 源 `.ts` 清理、
  **`.xml` 保留**（最后一份）、`.upload` 别名清理。**全链路通过**。
  **2026-10-12 复核（线上台账 + 两节点实测）—— 自动化路径仍全败 + 发现删源/清 stage 漏网**：
  ① **两次自动跑全失败**（`sync_node_states` 两条 `upload_plain=failed`）：test room/Lilt 那次是
  **VPS2 跑的是 pre-0.0.76 旧 bundle** → `applyNodeDataRoot` 错根 → 限流库 `output-data/db/…`
  打不开 → ssh rc=255；`douyin:347071634383:2026-10-12_0523` 那次 winner 是 **VPS1 0.0.75**
  （同样错根）→ 产物落 `~/output-data/stage/…`、`ssh rc=1`。**根因都是没部署到 0.0.76+**。
  唯一成功的仍是**手动** `_node-pipeline`（某个 worker，`BV1xx`，private 4 分 P）。
  ② **删源漏网（本轮修复）**：节点侧路径**提前 return**，`runPipelineInner` 走不到常规
  `cleanupSources()` ⇒ `transport.cleanup` 永不调用 ⇒ 节点 `recordings/` 的 `.ts` 永远不删。
  实测残留：VPS1 `~/output-data/` 5.8G（错根 stage + db）、VPS1 `~/drec/stage/douyin_32353809778_2026-10-11/`
  434M、VPS2 `~/drec/stage/douyin_249293641318_2026-10-12/` 3.4G（mp4 + `.work/` 双份）。
  **修复**：`node-side-upload.ts` 在 `markDone` 后调 `cleanupSourcesShared`（与 master 常规路径
  **同一份删源实现**，按**全部在场成员**含落败节点，`keepNodeXml:true`）；失败写
  `sync_node_states(upload_plain)=failed` → reconciler 走 `UNSAFE_RETRY_NODES` 转人工，**绝不自动重传**。
  ③ **自审发现（删最后一份 .xml）**：`xmlKeepRule("node", stageAfterDone=false)=true` 的前提是
  「stage 里有 pull 来的 xml 副本」，而节点侧**从不 pull xml** ⇒ 照搬会删掉**唯一一份**弹幕。
  已在 3 处按「节点源 xml 恒为最后一份」收紧：`keepNodeXml:true`、`nodeStageCleanupTargets` 不带
  `deleteXml`、`app/node-pipeline.ts` 源清理只删 `.ts`。新增 `test/orchestrator/node-side-upload.test.ts`（5 例）
  + `nodeStageCleanupTargets` 3 例 + `pipeline.test.ts` 2 例钉死。
  **待办**：部署 0.0.78 到 **master/VPS1**（VPS2 已部署，2026-10-12；master 有 task 74、VPS1 有 task 35 在录，
  受部署 guard 阻塞，等空闲），再实跑一场验证「自动建稿 + 删源 + 清 stage」。
  **手工清理已完成（2026-10-12，用户授权）**：VPS1 `~/output-data/`（错根 stage+db，5.8G）+
  VPS1 `~/drec/stage/douyin_32353809778_2026-10-11`（434M）+ VPS2 `~/drec/stage/douyin_249293641318_2026-10-12`（3.4G）；
  删前确认这些路径内 `.xml`/`.ass`/`.ts` 为 0（只剩 mp4 + `.work` + db）→ 不触「最后一份弹幕」口径。
  **本轮施工（2026-10-12，0.0.79）—— 修「假失败」+ 删源漏网的另一半**：
  **缺陷**：`_node-pipeline` 是**长命令**，ssh 可能在节点**跑完上传之后**才断开/超时。实测两条台账
  全是**假失败**：`douyin:249293641318:2026-10-12`（`rc=255`，VPS2，稿件其实已建好 private/4 分 P）、
  `douyin:347071634383:2026-10-12_0523`（`rc=1`，VPS1）。旧实现只在 catch / `!result.ok` 里**无条件**
  `markFailed` → ① 台账/UI 误报；② **收尾删源永不执行** ⇒ 落败/winner 节点源 `.ts` 永久泄漏
  （实测 VPS1 `~/drec/recordings/Lilt/` 4 个 `.ts` 约 1.8G 残留）。
  **修复**：节点侧把结果**落盘** `<root>/stage/<sanitizeStreamKey>/.drec-node-result.json`
  （`phase`=uploading→done→failed，上传**前**先落 `uploading`）；master 失败时经隐藏命令
  `_node-result <dataRoot> <streamKey>` **回读权威结果**，统一收口 `handleNodeFailure`：
  - `done`+bv → **其实已成功** → `markDone` + 与成功路径**共用** `finalizeNodeSuccess`（`cleanupSourcesShared` 删源）→ `done`；
  - `uploading` / `done` 无 bv / `failed` 带 bv → **结果不确定** → `needs_manual` + 写 `sync_node_states(upload_plain)=failed`，**绝不自动重传**（重复投稿不可逆）；
  - `failed` / `null`（确认没成）→ 原失败路径。
  另加**幂等护栏**：`ledger.bv` 已存在 → 直接 `needs_manual`，节点侧绝不重复建稿。
  收尾实现收敛为单一 `finalizeNodeSuccess`（成功路径与假失败回读共用），消除「一条分支删源、另一条忘了删」的漂移。
  **测试**：`test/orchestrator/node-side-upload.test.ts` +7 例（假失败回读四态 + 两条失败分支共用收口 + 回读抛错保守）；
  `test/app/node-pipeline.test.ts` +6 例（结果文件往返/损坏/空态/上传前 uploading/failed 带 bv）；
  `test/cli/node-pipeline-commands.test.ts` +1 例。全量 `pnpm test` 1219 通过、`pnpm typecheck` 通过、`pnpm bundle` 出 0.0.79。
  **2026-10-12 收尾复核（本机 master 0.0.76 + VPS1 0.0.75，均为 pre-0.0.79）——「播种假录像 + jobs/run」实测全链路**：
  用 `runNow` 跳过 settle/断连窗，对**已在盘录像**直接点火后处理，无需等真收播：
  `POST /api/hub/jobs/run {streamKey}`。本次对 test room 249293641318 的**真实残留**（VPS1 Lilt 1.8G
  4×`.ts`，即缺陷 A 的现场）点火 → 节点侧 remux 4 分 P → 上传成功 → 台账 `done` + **`BV1xx`**（private）。
  **证实「节点侧上传」功能本身 OK，但 pre-0.0.79 的 master 不跑收尾清理** ⇒
  ① VPS1 `recordings/Lilt/*.ts`（1.8G）**未删**、节点 stage mp4 4 个（1.8G）**未清**；
  ② `sync_node_states` 行**陈旧**（仍 `upload_plain=failed`，与新 `done` 不一致）；
  ③ 节点 stage 落 `~/output-data/stage/…`（master 绝对 `stageDir:/output-data/stage` 被原样下发，
  节点上不存在 → 相对 HOME 落错根）。**三项均已含在 0.0.79 未部署的 diff 里**
  （`finalizeNodeSuccess`→`cleanupSourcesShared` 删源；`node-pipeline.ts:395` 节点本地 stage 回落）。
  **结论**：无需再等真收播验证 —— 用「播种假录像/复用残留 + `jobs/run`」即可随时回归节点侧上传；
  部署 0.0.79 后再跑一次同一场，预期 ①②③ 全部消失。
  **streamKey 口径备忘**：`streamKey = {platform}:{roomSlug}:{yyy-MM-dd}`（同日同房间多簇加 `_HHMM`），
  日期用 **config timezone（Asia/Shanghai，已覆盖 host env，启动日志有 `[tz]` 行）**，**不是 host TZ**；
  `jobs/run` 传**裸 base key** 会按同日前缀匹配多个簇并取 startMs 最新者，故点错场不报错要当心 ——
  精确点火请用 reconciler 日志里那串**带 `_HHMM` 的完整 key**。
  **做什么**：hub 规则加 `pipeline.steps.nodeSideUpload`（缺省 false）。为 true 且**该房间不烧录**时，
  winner 节点本地 remux → 节点 biliup 直接上传，master 只收 BV 号，**省掉整场录像 rsync 回传**。
  **⚠️ 2026-10-09 收益复核（真实台账 + 实测带宽，见 plan 文末「收益复核」）—— 原估算偏高**：
  ① T-18 只覆盖**总 pull 字节的 30%**（48GB/157.5GB，7 天）；② pull **不占端到端关键路径**
  （`maxNetParallel=1` 但实测净闸门并发度仅 **0.10x**，几乎不排队）→ 省 8h ≠ 快 8h；
  ③ 实测 master **下行 26Mbps / 上行仅 12Mbps** → 省的是「上行那一半」（约 24GB），不是全部；
  ④ **发现更大更便宜的目标**：local winner 的 pull 是**同盘 `copyFileSync`（7 天 51GB > 48GB）**，
  修法只是硬链接/跳过拷贝，零协议改动。
  **建议**：先做「local winner 硬链接」；T-18 若要做得**只做最小版**（就地 remux+上传，不做
  `_node-capabilities`/节点侧状态机）并只开 1 个房间；完整版暂缓。**待用户决策**。
  **验收**：见 plan 验收清单（flag off 零回归 / flag on 不烧录实测无 pull 步 / 缺能力回落不静默）。
- [~] **T-19 worker 安装脚本补 rsync 硬依赖** — ② **已完成(2026-10-08)**:`transport-ssh.ts` 的
  rsync 失败现带 stderr 尾部(新纯函数 `summarizeRsyncStderr` 丢弃进度行、留真错误、限长),错误形如
  `rsync rc=12: rsync: command not found(host:remote)`;+4 测试。① **待办**:合并 T-5 部署后
  **重建/重装 VPS** 验证 `install-worker.sh` 的 rsync 硬依赖 fail 行为。
  **背景**:2026-10-08 vps2 缺 rsync → 每场 pull `rc=12` → 后处理全卡 needs_manual,
  错误只报退出码无 stderr,排查成本极高。
- [x] **T-22 app 解耦 1–4 步(api.ts 拆域 / 修反向依赖 / tui 归位 / serve 归位)** — 2026-10-08 起。
  **背景**:T-21 原计划「先拆 web/ 成独立包」经复核**是错的** —— `web/api.ts` 值导入 12 个 app 模块
  (hub-store/hub-jobs/worker-store/store/scheduler/task-input/timezone/paths/version/upload/biliup/
  task-manager/merge-jobs),拆包必成 `@drec/app ↔ @drec/web-server` 循环,layering 测试必红。
  故改为**先拆文件、修反向依赖**,拆包(T-21 第 5 步)留到最后且可能不必做。
  **四步**(每步独立提交 + 全量验证):
  1. `app/src/web/api.ts`(1321 行,`makeApi` 单函数 909 行、51 方法)→ 按域拆 `web/api/*.ts`:
     tasks / hub-rules / hub-jobs / workers / cookies / settings / login / merge / events。`makeApi` 只做组装。
  2. `parseCookieExpiry` 从 `web/api.ts` 下沉(命令层 `cli-task.ts:674` 反向 import 了它)→ 消除反向依赖。
  3. tui 启动从 `app/cli-task.ts:813` 挪到 `cli` → 断掉 `app`(L4) → `@drec/tui`(L0) 的怪依赖。
  4. `serve` 命令从 `app/cli-task.ts`(508..805, 298 行)挪到 `cli` → 命令定义回归 cli。
  **验收**:`pnpm test`(现 119 个 web-api 用例 + 16 个 web-server 用例必须全绿)/ `typecheck` / `bundle`;
  `test/arch/layering.test.ts` 通过;`pnpm arch:gen` 重新生成架构图。**纯重构,行为零变更**。
  **完成(2026-10-08)**:
  - 步 1:`web/api.ts` 1321→45 行(纯组装),拆出 `web/api/{types,context,tasks,cookies,hub-rules,hub-jobs,workers,settings,merge,login}.ts`
  - 步 2:`parseCookieExpiry` 下沉 `app/cookie-utils.ts`,断掉 命令层→web 反向依赖
  - 步 3:`task tui` 挪到 cli,app 移除 `@drec/tui` 依赖(依赖边 27→26)
  - 步 4:`task serve` 命令定义回归 cli,运行时装配抽到 `app/serve.ts` 的 `runServe()`;
    `app/cli-task.ts` 878→约 560 行
  - 自审修复:重复常量 `DEFAULT_COOKIES_KEY` 去重(删新 consts.ts,统一从 login-manager 导入);
    删除 types.ts 残留死代码 `sanitizeSeg`
  - 验证:`pnpm test` 869 passed / typecheck / bundle / `task serve` 实测起服务 / `task tui` 在
  - **审计(2026-10-08,逐项实测,非自述)**:53 handler 函数体逐字节一致 / 域间零互相 import /
    serve 装配体与拆分前一致(仅多一行注入)/ tui·serve 命令定义一致 / 命令树完整 /
    app 对外导出仅 +3 行无删除。审计发现并修复:`sanitizeSeg` 多余暴露在 ApiCtx → 改私有。
- [ ] **T-21 拆分 app「上帝包」**(架构/认知税) — **问题**:`packages/app` 是 7215 LOC / 30 文件的
  单一包,同时承担 ≥8 个不相干职责:sqlite store、任务调度 daemon、子进程生命周期、hub 规则文件 CRUD、
  hub 台账读取、扫码登录(3 平台)、**web HTTP API(api.ts 1321 行,单个对象 51 个方法)**、biliup 上传、
  TUI 启动、时区、路径。它还是全仓依赖最宽的包(7 个 @drec + 5 个第三方)。
  **证据(2026-10-08 实测)**:见 `docs/architecture.html` 热图 —— app 与 web 并列改动热点(各 34 次/90 天);
  `app/src/web/` = 2005 行、`app/src/login/` = 686 行,均为**内聚、可独立**的子域。
  **另**:`app`(L4)依赖 `@drec/tui`(L0)只为 `cli-task.ts:813` 一处动态 import;
  `app` 里还有 `new Command("task")`(命令定义本应属 cli)—— 两个跨层味道。
  **建议顺序**(每步独立可验证):① 拆 `web/` → `@drec/web-server`(api+server+static);② 拆 `login/` →
  `@drec/login`;③ hub 领域(`hub-store`/`hub-jobs`/`worker-store`)考虑挪到 orchestrator 或独立包;
  ④ `cli-task.ts` 的命令定义回归 `cli`。**验收**:每拆一个包 `test/arch/layering.test.ts` 的 RANKS 登记 +
  `pnpm test`/`typecheck`/`bundle` 全绿 + 架构图重新生成。**注意**:纯重构,行为零变更。
- [ ] **T-16 节点「主动加入」+ ticket 机制**（架构级，暂不做） — 现状：master 主动 SSH 拨 worker，
  加节点要手填 host/dataRoot（id 现由 T-15 改为节点自报）。**要做的是 biliup Fleet 那套**：worker 侧
  `task join <ticket>` + master 签发一次性票据（+ 节点私钥）+ 节点主动连 master（可穿 NAT）+ ticket
  校验/撤销。**为什么暂不做**：需引入 master↔worker 常连控制通道（新协议 + 新状态），架构级改动；
  当前 tailscale 组网下 SSH 方案可用。**触发条件**：① 要频繁加节点；② worker 在 NAT 后 SSH 不可达；
  ③ 需要在线态/心跳实时性。**参考**：biliup Fleet（控制面/节点/relay,ticket 加入,私钥鉴权）。

- [ ] **T-6 docker tailscale 版本升级** — sidecar `1.98.4`（落后 5 个月），其他节点 `1.104.1`。
  `docker compose up -d --build` 不会拉新镜像，需 `docker compose pull && docker compose up -d --build`。
- [ ] **T-7 清理 VPS1 exit node 残留** — VPS1 曾 `advertise-routes 0.0.0.0/0`，健康检查报
  `IP forwarding is disabled`；Mac 侧已恢复家宽。**验收**：撤销 VPS1 的 advertise（`--advertise-exit-node=false`）。
- [ ] **T-8 轮换/清理 tailscale auth key** — 用户先后贴过两个 key，`kbnba6Qh4…`（带 tag）已弃用，
  `k6mrGoiS…` 在用。**验收**：旧 key 在 tailscale 后台撤销。
- [ ] **T-9 VPS2 弹幕 0 条深挖** — 干净 IP 仍 0 条，非纯 IP 因素（docker 同代码同 cookie 有 9109B/25 消息，
  VPS 首帧 286B/0 消息/`needAck=false`）。**验收**：定位 wss 层被拦的判定条件。

## 未来 / Backlog

- [ ] **T-31 角色模型重构：standalone / controller / node 三态**(2026-10-10 记录,待用户确认后立项)
  **问题**:现在只有一个 `--hub` 开关(hubEnabled),把「有没有控制台」和「本机是否录制节点」耦合在一起。
  导致单机用户也会看到「Worker 列表里只有一个 local」这种无意义概念 —— 单机场景根本不该有「节点」这个说法。
  **现状三种真实场景**:①**单机**(录+处理+上传全在本机,不需要节点) ②**controller**(只管编排,自己不录)
  ③**node**(纯录制,等下发)。目前 ①③ 都能跑,但 ① 的 UI 被迫显示节点概念。
  **期望**:引入 `role: standalone | controller | node`。standalone 的 UI **完全不显示节点/Worker 概念**;
  controller 显示节点管理/队列/选优;node 保持现状(无 Hub 页)。
  **触发条件**:/rooms 页(T20 第 1 步)稳定后,用户确认要做。
  **关联**:T-30 的 c5(hub/tasks 协作)。**不排期**。
- [ ] **T-2 负载分摊（placement / 按负载自动选点）** — 计划：`plans/026_worker_load_placement.md`。
  **注意**：与现有「多节点冗余录制 + coverage 选优」模型**二选一**（分摊=每房间派 1 台），
  属模型取舍，不是可顺手加的功能。**为什么**：冗余模型把轮询量乘了 N，是 VPS 被限流的根因之一。

## 已完成


- [x] **T-278 会话时序文案与指标修正（issue [#808](https://github.com/fuyucn/douyin-rec/issues/808)，2026-12-07）** — **做什么**: 区分「会话建好（promise 兑现）」与「预取提前（attach 使用）」；日志改「会话建好 Xs(预取提前 Ys)」，把「上传会话未及时就绪」改成事实描述「首块到达时尚未 attach」。**为什么**: 配对日志证明 37.9s 是预取提前量，不是会话延迟；旧文案把正常时序说成故障。**验收**: 5 条描述用例 + 全量通过；部署后日志不再出现误导性「会话就绪 37.9s」。 → 已合并 PR [#820](https://github.com/fuyucn/douyin-rec/pull/820)：0.0.471、5 条用例、全量 5149 passed | 42 skipped、复审 APPROVE（2026-12-07）。

- [x] **T-277 preupload 与分 P 配对追踪（issue [#808](https://github.com/fuyucn/douyin-rec/issues/808)，2026-12-06）** — **做什么**: 三条路径（首段 / 复用预取 / 现场发起）各打 `part N + file` 日志，preupload 兑现/失败也打同一 file 的自发起耗时，用于核对 `sessionRequestedMs` 与真实请求的配对。**为什么**: 阶段日志显示请求 0.25–0.6s，但「会话就绪」报 38s/128s，两者对不上；没有配对信息就无法判断是预取未被使用还是上报时刻错配。**验收**: 部署后复跑一场，日志能逐段对上「发起 → 就绪 → 使用」；据此定修法（Part of #808）。 → 已合并 PR [#819](https://github.com/fuyucn/douyin-rec/pull/819)：0.0.470、配对日志证明「就绪 37.9s」是预取提前量而非会话延迟；#808 据此关闭（2026-12-06）。

- [x] **T-275 preupload 阶段耗时观测（issue [#808](https://github.com/fuyucn/douyin-rec/issues/808)，2026-12-06）** — **做什么**: `preupload()` 输出「登录态 / 请求 / 解析 / 总」毫秒（可选 log，不改变请求与判定），backoff 路径透传。**为什么**: 预取比例实验显示会话就绪总在封口后，但现有日志没有分阶段耗时，无法判断是请求发不出去还是响应慢。**验收**: 用例覆盖日志格式；部署后跑一场看阶段耗时（Part of #808）。 → 已合并 PR [#817](https://github.com/fuyucn/douyin-rec/pull/817)：0.0.469、阶段耗时日志上线；实测 preupload 仅 0.29–0.49s（2026-12-06）。

- [x] **T-274 直播直传预取比例可调（issue [#808](https://github.com/fuyucn/douyin-rec/issues/808)，2026-12-06）** — **做什么**: 把分段预取触发比例从固定 0.8 改为可配（`DREC_LIVE_PREFETCH_RATIO`，0.1–0.95，默认 0.8），plumb 到 runStream；4 条解析用例。**为什么**: 实测会话就绪耗时 38s，0.8 的预取点落在切段后 2 秒，导致每段都「未及时就绪」；提前预取可验证是否能让会话在切段前就绪。**验收**: 部署到空闲节点后用 0.3 跑真实场次，若段内出现流式上传即证明修法有效（Part of #808）。 → 已合并 PR [#816](https://github.com/fuyucn/douyin-rec/pull/816)：0.0.468、4 条用例、全量 5148 passed | 42 skipped、复审 APPROVE；真实实验显示提前预取只把等待拉长、就绪点仍在封口后（结论已回帖 #808，2026-12-06）。

- [x] **T-273 直播直传会话就绪耗时观测（issue [#808](https://github.com/fuyucn/douyin-rec/issues/808)，2026-12-06）** — **做什么**: 每个分 P 记录 `sessionRequestedMs`（preupload 发起）、`sessionReadyMs`（会话可用）、`sessionLateMs`（等待缓冲超时），分段结束日志输出「会话就绪/迟到 Xs」，分 P 报告随结果带出。**为什么**: 20 分钟实测 6/6 分段都「会话未及时就绪」，但没有任何耗时数据，无法判断是预上传慢还是等待阈值太短。**验收**: 用例覆盖迟到/就绪字段；typecheck 0 错；全量通过；部署到空闲节点跑真实场次后用数据定修法（Part of #808）。 → 已合并 PR [#815](https://github.com/fuyucn/douyin-rec/pull/815)：0.0.467、508+ 用例、全量 5144 passed | 42 skipped、复审 APPROVE；观测字段已随分 P 报告带出（2026-12-06）。

- [x] **T-272 删除 hub 规则前提示历史条数并可先导出（issue [#810](https://github.com/fuyucn/douyin-rec/issues/810)，2026-12-06）** — **做什么**: 删除规则确认框先查该房间历史条数（`/api/hub/jobs?room=<key>` 的 `total`），文案写明「将同时删除 N 条历史记录、不可恢复」，并提供「先导出历史」按钮下载 JSON（前端实现，无后端改动）。**为什么**: 删规则会连带清台账历史，原来确认框没有提示，用户只能靠停用保留规则，导致列表堆积。**验收**: web build/tsc 通过；全量 5139 passed；bump 0.0.466 + bundle；手机端确认框能显示条数并导出。 → 已合并 PR [#814](https://github.com/fuyucn/douyin-rec/pull/814)：0.0.466、web build + typecheck + 全量 5139 passed | 42 skipped、复审 APPROVE；确认框真实点击待部署后补验（2026-12-06）。

- [x] **T-271 直播直传水位配置缺失不再告警（issue [#809](https://github.com/fuyucn/douyin-rec/issues/809)，2026-12-06）** — **做什么**: `streamUploadDiskMinGB` 区分「无全局配置（默认水位、不打告警）」与「配置存在但读不出/解析失败（保留告警并回落默认）」，两者都写出实际生效水位与来源；4 条用例覆盖。**为什么**: worker 按设计没有 master 的全局 hub 配置，旧实现把 ENOENT 当异常，每个节点每次起 pump 都打一条误导性的「读取失败」。**验收**: 用例通过；typecheck 0 错；全量 5139 passed；bump 0.0.465 + bundle。 → 已合并 PR [#813](https://github.com/fuyucn/douyin-rec/pull/813)：0.0.465、用例 4/4、全量 5139 passed | 42 skipped、复审 APPROVE（2026-12-06）。

- [x] **T-270 手动停止时封口并上传末段（issue [#811](https://github.com/fuyucn/douyin-rec/issues/811)，2026-12-06）** — **做什么**: 优雅停止只停录制（`spoolMode=full` 时不再中止在途末段），直播直传收尾预算 7s→120s，`resolveKillTimeoutMs` 把 `streamUpload` 纳入 10 分钟长宽限；`none` 模式保持立即中止。**为什么**: 20 分钟实测手动停止后末段 229MiB 未上传、spool+state 残留，根因是停止信号同时 abort 上传、7 秒预算不足以整文件上传、10 秒 SIGKILL 宽限。**验收**: 4 条新用例 + 既有用例通过；typecheck 0 错；全量 5133 passed；bump 0.0.464 + bundle；真实「录几分钟→手动停止」验证末段入稿后关闭。 → 已合并 PR [#812](https://github.com/fuyucn/douyin-rec/pull/812)：0.0.464、5 条新用例、全量 5135 passed | 42 skipped、复审 APPROVE；真实「手动停止→末段入稿」待部署后复验（2026-12-06）。

- [x] **T-269 worker 升级修正上传登录态权限，直播直传不再被静默拒绝（issue [#806](https://github.com/fuyucn/douyin-rec/issues/806)，2026-12-06）** — **做什么**: `scripts/install-worker.sh` 收尾把 `config/biliup/cookies.json` 收成 `root:<服务组> 0640`（文件存在才改），`docs/worker-install.md` 补手工部署自检命令，新增 4 条守护用例。**为什么**: 两个 worker 的登录态都是 `root:root 0600`，服务用户读不到，0 落盘预检直接 `credential_unreadable` 拒绝，只有节点日志有痕迹；每次升级都会重新埋回这个坑。**验收**: 用例通过；typecheck 0 错；全量测试通过；bump 0.0.463 + bundle。 → 已合并 PR [#807](https://github.com/fuyucn/douyin-rec/pull/807)：0.0.463、用例 4/4、typecheck 0 错、全量 5130 passed | 42 skipped、risk PASS、复审 APPROVE（2026-12-06）。

- [x] **T-268 fresh-DB 迁移后任务表字段逐列比对（issue [#804](https://github.com/fuyucn/douyin-rec/issues/804)，2026-12-06）** — **做什么**: 新增只读脚本 `scripts/compare-db-tasks.mjs`，按任务 id 比对旧库与新库的上传模式与行为列（`streamUpload`/`streamUploadSpool`/`rollingUpload`/`zeroDiskDelivery`/`outputFormat`/`danmu`/`useCookie`/`enabled`/`segmentSec`/`scheduleStart`/`scheduleEnd`），有差异退出 1 并只报任务 id + 列名；`plans/063` 把它写成导入后必跑步骤。**为什么**: 换到第一代 schema 时手工导入漏了 `streamUpload` 一列，14 个任务的直播直传被静默清零，12-05 起多分 P 场次全部退回合并上传且无任何报错。**验收**: 一致→0、列被清零→1（含 `task N streamUpload`）、列缺失→2；对真实旧库 `/output-data/db/drec.db.pre-063` 与新库实跑能报出差异；新增 8 条脚本用例通过；typecheck/全量测试通过。 → 已合并 PR [#805](https://github.com/fuyucn/douyin-rec/pull/805)：11 条脚本用例、typecheck 0 错、全量 5126 passed | 42 skipped、risk scan PASS、独立复审 APPROVE；issue #804 已关闭（2026-12-06）。

- [x] **T-267 补齐门禁缺口：CI 跑 check-i18n、risk-scan 归位词典模块（issue [#796](https://github.com/fuyucn/douyin-rec/issues/796)，2026-12-04）** — **做什么**：`check` job 在 lint 之后执行 `pnpm exec tsx scripts/check-i18n.ts`；`pr-risk-scan.sh` 的 `DISPLAY_ONLY` 补上 `i18n-dict.ts`；新增脚本级回归 `test/dev/pr-risk-scan.test.ts`。**证据**：PR #797 的 CI 步骤列表中出现 `i18n dictionary check (中英对称 + 缺失 key)` 且 success；回归先在未修状态下复现为红（词典文案改动被判 RISK），补 DISPLAY_ONLY 后转绿；`pnpm lint` 902 文件 0 诊断，typecheck / arch 通过，`test/dev` 125 项通过。**版本**：无需 bump。**残余**：本地全量 `pnpm test` 在本机高负载（load ~54、13 个 vitest 进程）下出现 12 文件超时性失败，未拿到干净的本机全量证据；以 CI 上的全量 vitest 通过为准。

- [x] **T-265 CI 增加 Oxlint 门禁（issue [#791](https://github.com/fuyucn/douyin-rec/issues/791)，2026-12-04）** — **做什么**：`check` job 在 `pnpm install` 之后执行 `pnpm lint`，让 T-264 清空的基线在每次 PR / 分支推送时强制执行（此前只在本机手动跑时才生效）。**证据**：PR #793 merges `06d9b36e`；main 该提交的 CI 成功，且 run 里能看到 `Lint (Oxlint, 零诊断门禁)` 步骤；本地用临时 `no-self-compare` 文件验证过门禁会红、删掉后恢复 0 诊断。**版本**：无需 bump（`.github/` 与 `docs/` 不在 RUNTIME_PATHS）。**残余**：`scripts/check-i18n.ts` 仍不在 CI 里，建议后续单独补一步（它能提前挡住 T-266 这类缺文案）。
- [x] **T-266 补中文缺失的上传时机文案（issue [#792](https://github.com/fuyucn/douyin-rec/issues/792)，2026-12-04）** — **做什么**：`room.editor.timingAfter` / `timingRolling` 只有英文，中文「上传时机」下拉直接显示 key 名；补「Hub 合并上传」/「节点分P上传」（与既有规范名对齐），并把两条 key 钉进 `test/web/upload-method-naming.test.ts` 的 expected map。**证据**：PR #794 merges `06e5843e`；`scripts/check-i18n.ts` 退出码 0（103 文件 / 1228 key、中英对称，改前在 main 上失败）；lint 901 文件 0 诊断；test/web 230 项通过；版本 0.0.458→0.0.459。**RISK**：pr-risk-scan 因词典上下文词与测试文件名含 upload 判 RISK，经用户确认按误命中合并。**残余**：`pr-risk-scan.sh` 的 `DISPLAY_ONLY` 清单缺 `i18n-dict.ts`（与脚本自身注释矛盾），以后改文案都会判 RISK，需要单独工具票根治。
- [x] **T-264 Fast Oxlint and same-budget test feedback（issue [#785](https://github.com/fuyucn/douyin-rec/issues/785)，2026-12-04）** — **做什么**：接入 Oxlint 1.96（`pnpm lint` + 版本钉基线 + fail-closed 指纹比对），并清掉全部存量诊断。**结果**：23 条 reviewed debt 按根因修掉、lint 基线置空，`pnpm lint` 实测 901 文件 / 0 诊断；词典从 `i18n.tsx` 搬到纯数据模块 `i18n-dict.ts`，check-i18n 与 6 个 web 测试改为 import 常量，仓库里不再对词典源码文本求值；隐藏潜在的 C1/emoji 边界回归。**证据**：PR #786（接入 + 增量测试入口）与 PR #787（债务清零，merges `3b00ba1c`）均合并；CI 两个 check 在 c5ec5766 上 pass；全量 402 文件 / 5015 passed / 42 skipped；typecheck、arch、web build、bundle 通过；版本 0.0.456→0.0.458（未部署）。**残余**：（1）10× 全量提速未达成（实测 63.40s→62.24s，属噪声），需要单独的成本剖析票。CI lint 门禁已由 T-265 补上，i18n 不对称已由 T-266 修掉。
- [x] **T-262 直播直传按平台直播身份隔离场次，解除旧状态对新场的阻断（issue [#293](https://github.com/fuyucn/douyin-rec/issues/293)，2026-12-04）** — **做什么/为什么**：状态只按房间复用，旧场未确认分 P 使 `recheckBroadcast` 直接返回、`queueOwnership` 进入 protected-hold，新场整场只落盘不建稿；现场两台节点 24 份旧状态全部没有直播身份。**修复**：持久化 `PlatformStream.liveSessionId`（抖音 liveId / B 站 liveTime）；新场身份与旧状态不同时原样归档旧状态/确认日志/暂存文件（不删源、不重传旧分 P），同身份继续续传；取流缺身份且有旧身份时 fail closed。归档改为状态先行，崩溃遗留的活路径边车由新会话清理。**验收**：定向 573 passed（44 文件）、全量 4928 passed / 42 skipped（400 文件）、typecheck/arch/bundle 通过，版本 0.0.455。**部署**：master 与两台 worker 均运行 `0.0.455-0965e3`（bundle sha256 前缀 `b1f2ce7d…`），发布 `v0.0.455`，旧 bundle 备份保留；部署后两台节点均记录「历史状态缺少直播身份，本场身份已确认」并归档旧状态、开新稿；其中一台首分 P 已确认到新稿件，新稿号不属于任何归档旧稿，proof=`observed`。旧源与回执保留，未重传旧分 P、未删源。
- [x] **T-260 上传归属与 Hub 管理解耦（issue [#744](https://github.com/fuyucn/douyin-rec/issues/744)）** — rolling 生效时由录制节点 legacy 上传，`managedBy=hub` 不再短路成 master；规则 upload 或 rolling 条件不满足才由 Hub pull。PR #776 merges `7c25e5e7`，版本 0.0.453（2026-12-02）；未部署。
- [x] **T-259 统一上传方式命名与文档（issue [#772](https://github.com/fuyucn/douyin-rec/issues/772)）** — 三种名称统一为 Hub 合并上传 / 节点分P上传（rolling/边录边传）/ 直播直传；README 上传方式表 + `docs/upload-modes.md`，架构/多节点/CLI/Docker/AGENTS 同步；PR #773 merges `f51180dc`，版本 0.0.452（2026-12-02）。
- [x] **T-258 移除 nodeSide 上传与 nodeUpload whole-order 队列（issue [#769](https://github.com/fuyucn/douyin-rec/issues/769)，2026-12-02）** — **做什么/为什么**：只保留 Hub 处理 / rolling / live 三种上传方式；删除 nodeSide 的 UI、规则投影、节点执行体与隐藏命令，删除 nodeUpload whole-order 队列的派发/poll/complete/status/config/恢复命令；rolling 的分 P 队列与 T-251 native receipt 原语保持不变。**验收**：UI 无 nodeSide 选项；后端无节点侧执行或队列派发；全量测试、typecheck、arch、web build、bundle 通过；版本 0.0.451。**计划**：[plans/064](plans/064_remove_node_side.md)。**残余**：`sync_jobs.uploadPlan`/`uploadStatus` 与 `node_upload` 步骤名保留用于旧台账证据；`_enqueue` 不再受理 upload-prep/biliup；生产唯一开启过 nodeSide 的规则在部署后按 `upload.mode=upload` 走 Hub。**状态**：`pr-risk-scan` 为 RISK；xingchi 复审的 F1/F2/F3 已修复（whole-order 提交入口删除、legacy plan 家庭冲突、共享收尾回归恢复）。PR #770 复审已 APPROVE；仍待 RISK 人工决定合并；不部署。（2026-12-02：PR #770 merged `5fbee65b`；未部署。）

- [x] **T-257 删除数据库迁移，下一版从第一代 schema 开始（issue [#767](https://github.com/fuyucn/douyin-rec/issues/767)，2026-12-02）** — **做什么/为什么**：程序不再迁移旧库：`drec.db` 首次打开直接建当前 `tasks/settings/merge_jobs`、处理队列、台账、统计和上传限额表并标记 `user_version=1`；旧版本或旧表结构 fail-closed，不自动 ALTER/补列/并库/删库。删除 `db-merge`、`migrateNodeDatabase`、旧 hub 全局配置文件回退、compose `db-seed` 和 worker-id 迁移脚本；数据由 agent 按 [plans/063](plans/063_fresh_database.md) 停服、备份、导出/导入。**验收**：新库直接 version 1；旧 `user_version`/旧表结构被明确拒绝且不被改写；全量测试、typecheck、arch、bundle 通过；不部署。**阻塞**：PR #768 已通过审查、CI 全绿，但 RISK 扫描命中 ledger/队列/上传初始化路径；用户 2026-12-02 选择保留 PR，等合并拍板后解除。（2026-12-02：PR #768 merged `2d38dfae`；master/VPS1/VPS2 部署 `0.0.450-5a6246` 并完成数据迁移。）

- [x] **T-244 Non-blocking append visibility (issue [#737](https://github.com/fuyucn/douyin-rec/issues/737), 2026-11-21)** — **What/why**: accepted master-pipeline appends no longer block later uploads while public visibility lags. **Acceptance/results**: accepted remains distinct from observed; final reader plus plain baseline required; default queue/rolling behavior, unknown-submission handling and final source retention remain intact. Merged/segmented/resume paths covered; 137 focused tests pass, mutation yields 4 expected failures, restored full regression passes 5660 tests / 42 skipped; root typecheck, web build/typecheck, bundle 0.0.402 and two independent reviews pass. **Publication**: the user explicitly authorized commit, push and PR publication on 2026-11-21; this supersedes the earlier publication hold. Published-head CI, merge and later runtime verification remain required. No deployment, source deletion or automatic recovery of existing manual jobs. Rules are documented in docs/append-verification.md. **结果（2026-11-21）**: PR #738 merge `95c45031`；issue #737 按「完成即 close」关闭；部署 0.0.403，真实投稿场景未单独留证，复发时 reopen 原票并补证据。
- [x] **T-243 直播直传错误通知补房间上下文（issue [#734](https://github.com/fuyucn/douyin-rec/issues/734)，2026-11-20）** — **做什么**:沿直播直传告警全链路补齐用户可见的直播间显示名、平台和来源；复用既有通知上下文契约，覆盖站内、外部通知、本机/受管节点及主控中继，并保留分段、分块、重试和原始错误。**为什么**:线上事件确认告警正文缺房间身份，多房间并行时无法定位问题。**验收**:旧事件兼容、缺名安全回退、并发房间归属测试；全量测试和类型检查通过，按涉及文件完成构建/打包与自审。仅改通知上下文，不改上传/重试/投稿/清理，不部署。**状态**:已认领，范围限定为通知上下文与回归测试。 **结果（2026-11-21）**: PR #736 merge `0c20ee99`；issue #734 按「完成即 close」关闭；真实通知场景未单独留证，复发时 reopen 原票并补证据。
- [x] **T-245 上传别名只剩一份时的续跑可恢复（issue [#740](https://github.com/fuyucn/douyin-rec/issues/740) → PR [#741](https://github.com/fuyucn/douyin-rec/pull/741)，2026-11-21）** — **做什么**：建别名时同写一份别名清单（放在 `.upload` 目录内：别名 → 规范名 basename / 大小）；`restoreProductFromAlias` / `repairStageProductsByAlias`（`packages/orchestrator/src/session-plan.ts`）在续跑 append 前**只按清单命中 + 大小一致**用同目录 rename 把别名改回规范名（原子、零拷贝、不回落复制、不与 ffmpeg 原子写临时名撞）；**不按文件名后缀猜类型**（模板正文含 `_danmu` / 标题去尾标点都会让 plain 与 danmu 别名撞名，猜就会把 plain 当弹幕分P 传上去）。清单缺失 / 多候选 / 大小不符 → 不恢复、保持转人工。恢复后写 job 日志并发一条告警（不静默推翻用户的删除意图）。分段路径 5 个交接点走 `partsForUpload`：能恢复的先恢复，仍缺失则由调用方 fail-closed 转 `needs_manual`（续跑过滤会与 `doneParts` checkpoint 下标错位，等于跳过一段、其余段错位）。**为什么**：别名是硬链接，手删规范名不释放空间、数据只剩 `.upload` 里的分P标题别名；续跑一律以 `existsSync(规范名)` 判产物在不在 → 「数据还在、只是名字没了」被误判成「产物缺失」白转人工（2026-11-21 某 upload 模式房间真实发生：4.84GB 只剩 `.upload` 里的一份弹幕分P别名、nlink=1）。**验收**：单元（清单写入 / 只留最新一条、rename 恢复、无清单不猜、大小不符、别名已丢、plain 标题以 `_danmu` 结尾不误当弹幕、全缺时 `outputStem` 兜底、`partsForUpload` 恢复/缺失/空路径三态）+ 合并路径续跑集成（删规范名后仍补完 P2、P3 并 done，撤修复即红）；`pnpm test`、`pnpm typecheck`、`pnpm bundle`。**边界**：不动上传参数、不重试未知结果、不改清理口径、不碰节点删源；存量 needs_manual 场次不自动补传。**合并**：PR #741 merge `59b3a27f`；issue #740 按「完成即 close」关闭。**现实**：已部署（三端 0.0.403-4993ca，部署前后预检通过）；真实 upload 场景未单独复现，复发时 reopen 原票并补证据；节点侧上传无此清单/恢复、续跑 append 仍以规范名上传，均属既知范围外。
- [x] **T-239 断流重连不等待 rolling 收尾（issue [#322](https://github.com/fuyucn/douyin-rec/issues/322) → PR [#731](https://github.com/fuyucn/douyin-rec/pull/731)，2026-11-21）**
  — **做什么**: 断流时 `onSessionEnd` 转后台并立即重连；`setUploadGate` 让新会话分段即时登记/持久化、只延后上传；stop/drain 共享唯一 teardown Promise，排空被硬停打断后 drainDone 仍 settle。**为什么**: 上传槽忙时收尾可阻塞重连 30 分钟，直播仍在继续但没录。**验收**: 定向 143 passed；全量 5597 passed / 42 skipped；typecheck、bundle、CI 通过；relay-xingchiapi 6.1 sol 复审 APPROVE。**合并**: PR #731 merge `f3a1ca55`；未部署。
- [x] **T-238 骤减守卫只统计活跃受管房间（issue [#501](https://github.com/fuyucn/douyin-rec/issues/501) → PR [#730](https://github.com/fuyucn/douyin-rec/pull/730)，2026-11-21）**
  — **做什么**: `decideGuard` 的 `expectedSize` 中，`protectedKeys` 只与本机「已启用或在播（running/pending/draining）」的受管任务求交；补「一个启用 + 一个停用房间，坏条目只指向停用房间」回归。**为什么**: 停用房间被保护集合计入后，空期望守卫被绕过，另一个已启用任务被误停用。**验收**: 新用例撤修复即红；定向 64 passed；全量 5590 passed / 42 skipped；typecheck、bundle、risk-scan 通过。**合并**: PR #730 merge `2538b92f`；未部署。
- [x] **T-240 房间多来源日志（issue [#399](https://github.com/fuyucn/douyin-rec/issues/399) → PR [#732](https://github.com/fuyucn/douyin-rec/pull/732)，2026-11-21）** — 独立 RoomLogPanel 复用现有接口与 LogTerminal：按平台＋roomSlug 匹配参与节点自己的 taskId，拒绝歧义；各来源独立读取/失败，区分旧节点、空日志、无任务及不可达；支持来源过滤、全局行数上限；仅完整含时区时间戳跨来源排序，其余按来源分组；切房销毁会话并丢弃旧结果。**验收**: test/web 473 用例通过（含新增 32 用例）；全量 5629 passed / 42 skipped；前端 build（含 tsc）、typecheck、bundle 0.0.399-a15ea5 通过；relay-xingchiapi 6.1 sol 复审 APPROVE。**合并**: PR #732 merge `96e45095`；未部署。**未覆盖**: 浏览器窄屏实测与真实节点连接未做。 （2026-11-21）
- [x] **T-241 直播直传在播无地址告警与重臂（issue [#496](https://github.com/fuyucn/douyin-rec/issues/496) → PR [#733](https://github.com/fuyucn/douyin-rec/pull/733)，2026-11-21）** — **做什么**: `StreamAcquirer` 携带 `unplayableReason`；生产适配器透传；`waitForBroadcast` 在 living 但无 url 时每场告警一次，正常 cadence 轮询；可用 url 或确认下播后重臂；超时/异常的失败探测不重臂；停止发生在途探测不再告警；core 注释写明与 throttledReason 互斥。**为什么**: 直播直传原先把「在播无地址」当未开播，静默等到整场漏录。**验收**: 定向 3 passed；全量 5632 passed / 42 skipped（retry=2）；typecheck、bundle 0.0.400-126419 通过；relay-xingchiapi 6.1 sol 复审 APPROVE。**合并**: PR #733；未部署。
- [x] **T-242 #49 总索引与 P0 轨迹基线（issue [#49](https://github.com/fuyucn/douyin-rec/issues/49) → PR [#735](https://github.com/fuyucn/douyin-rec/pull/735)，2026-11-21）** — **做什么**：逐项对账 U0–U12，复用现有 pipeline 假依赖冻结 merge / node-side / segments 的步骤、事件与 skipped/detail。**为什么**：防止旧总票与 plans/032、034、049、051、052 重复推进或误报完成。**验收**：索引列明实现、测试、替代票与剩余验收；仅文档/测试，不改运行时。**结果**：13 项对账 + 3 路正常轨迹与 1 条边车 skipped 轨迹；定向 4 passed / 146 skipped；全量 5635 passed / 42 skipped（仅 1 条无关 CLI 鉴权 flake，隔离复跑 4/4 通过）；`pnpm typecheck` 通过。**合并**：PR #735 merge `00195ac4`；#49 总票保持开放，后续风险步骤逐项批准；未部署。

- [x] **T-231 Read-callback copy acceptance (issue [#353](https://github.com/fuyucn/douyin-rec/issues/353))** （2026-11-19）
  — **What/why**: pin the existing Buffer-reuse reader with identity and byte-exact regressions, plus a reproducible same-machine CPU control comparison. Preserve per-chunk detach copies; no preallocation or runtime changes.
  **Acceptance**: three reader regressions cover buffer identity, exact unaligned abort prefixes and backpressure spool contents; the copy-restored mutation fails and restoration passes. Independent full regression: 5465 passed / 48 skipped; typecheck, architecture, privacy and risk gates pass. Five paired synthetic replays produce identical hashes with 13.316% lower median process CPU for reuse; this is not a new production performance claim. See [the acceptance report](docs/perf/2026-11-read-copy-acceptance.md).
  **Closeout**: independent review approved [PR #711](https://github.com/fuyucn/douyin-rec/pull/711); both push and pull-request CI passed on the reviewed head. Merged as `f08f6826`; issue #353 auto-closed on 2026-11-19. No deployment or real submission was needed. Issues #352 and #462 remain incomplete.

- [x] **T-228 Worker archive marker semantics (issue [#587](https://github.com/fuyucn/douyin-rec/issues/587))** （2026-11-18）
  — **What/why**: distinguish the running API version from the last full-install archive markers so bundle-only updates cannot mislead operations.
  **Acceptance**: verify both workers against their live API and bundle; document marker provenance and the authoritative runtime query; documentation-only PR, no version bump or restart.
  **Status (2026-11-18)**: both runtime APIs report 0.0.393-fa1229 while archive markers remain 0.0.364; the documentation alternative explicitly accepted by the issue and its acceptance evidence are delivered by PR #708; merge automatically closes #587. No runtime update or marker rewrite.

- [x] **T-225 Room history deletion isolation (issue [#701](https://github.com/fuyucn/douyin-rec/issues/701); plan [053](plans/053_room_history_isolation.md))** （2026-11-18）
  — **What/why**: use one literal case-sensitive room prefix in ledger discovery/deletion to prevent cross-room history/log removal.
  **Acceptance**: independent regression FAIL/PASS; all tables/log roots preserve other rooms; legacy/rollback compatibility; full tests, types, architecture, bundle, strict quality and independent review.
  **Status (2026-11-18)**: PR #706 merged (8dcb3138) and deployed within 0.0.393-fa1229 on all three nodes; bundle hashes match. Current full regression: 5468 passed / 42 skipped; types and architecture pass. Exact deployed-image HTTP verification passes six-table/two-log isolation using temporary fixtures. No real production room was deleted; see [closeout evidence](docs/verification/2026-11-18-room-deletion.md). Issue #701 closed on 2026-11-18; consolidated verification and ledger delivered by PR #708.

- [x] **T-226 Fail-closed hub history deletion (issue [#702](https://github.com/fuyucn/douyin-rec/issues/702); plan [054](plans/054_fail_closed_deletion.md))** （2026-11-18）
  — **What/why**: an unreadable ledger, malformed schema, null/unknown state, or a run that becomes active after the first guard must refuse deletion; the writer rechecks inside the deleting transaction, and both routes clear history before removing task/rule configuration.
  **Acceptance**: refusal preserves task, rule, ledger rows and logs; absent DB and absent legacy table stay idle-compatible; focused module split keeps exports stable; full gates and independent review.
  **Status (2026-11-18)**: PR #707 merged (`009d8d94`) and deployed as 0.0.393-fa1229 on all three nodes. Independent review approved after schema/lock-race fixes. Current full regression: 5468 passed / 42 skipped; types and architecture pass. Exact deployed-image HTTP verification confirms both routes refuse active/unknown jobs and malformed ledger schemas while retaining fixture data; healthy retry succeeds. Configuration removal after committed history can report an explicit partial-result error; no cross-store atomicity claim. See [closeout evidence](docs/verification/2026-11-18-room-deletion.md). Issue #702 closed on 2026-11-18; consolidated verification and ledger delivered by PR #708.

- [x] **T-133 删除房间同时删掉录制任务与 hub 规则（issue [#439](https://github.com/fuyucn/douyin-rec/issues/439)）**（2026-11-18）
  — 房间页「删除房间」只删录制任务，hub 规则残留；列表是「规则 ∪ 任务」，房间删完仍在 `/rooms`，且残留的「仅规则」房间在房间页上没有删除入口。
  **做什么**: 新增 `DELETE /api/rooms/:key` 一次删两半（带受管 403 / 启用或录制中 409 / 进行中 hub job 409 守卫，先全量校验再动数据）；房间编辑器删除改走该端点；仅规则房间也可删。
  **为什么**: 删除房间必须真的把房间删掉，不能留下看不见的半边。
  **验收**: 三种形态（任务+规则 / 仅任务 / 仅规则）都删干净；守卫触发时两半都不动；全量门禁通过。
  **Status (2026-11-18)**: original endpoint/editor fix is PR #441; #707 subsequently hardened its guards. All three nodes run 0.0.393-fa1229. Exact deployed-image HTTP verification removes combined, task-only, and rule-only fixtures from storage and the rooms list; guard cases retain both halves. See [closeout evidence](docs/verification/2026-11-18-room-deletion.md). Issue #439 closed on 2026-11-18; consolidated verification and ledger delivered by PR #708.

- [x] **T-224 直播直传并发提交串行化（issue [#704](https://github.com/fuyucn/douyin-rec/issues/704) → PR [#705](https://github.com/fuyucn/douyin-rec/pull/705)，2026-11-17）** — **做什么**: 按 session 串行化 `submitPart`：后一个调用等前一个完成后重新读取 pending/confirmed 状态；新增同一 fresh part 的并发回归测试；版本 0.0.390 → 0.0.391。**为什么**: PR #703 复审 P2——pending 检查与 intent 写入之间的 await 可让两个并发调用各自建稿；生产 finalization 此前串行，未观察到线上重复，但合并代码需消除潜在竞态。**验收**: 无锁变异新用例 FAIL（`ensureAttempts` 2→1）、复原 PASS；全量 362 文件 5427 passed | 48 skipped；typecheck、arch:check、`git diff --check` 全绿；独立复审 `xingchiapi/gpt-6-astra`（magpie-0129cb6f）**APPROVE**，其 P2 文档措辞已修正。**部署（2026-11-17）**: 三端 **0.0.391-640450**；部署前 0 录制 / 0 上传；worker 保留 `0.0.390-4fc287` bundle 备份，master 回滚镜像 `douyin-rec:rollback-0.0.390-9368ac`；fleet 已重连。issue #704 已关闭。

- [x] **T-192 上传契约补子进程进度钩子（阶段 1b 前置，issue [#633](https://github.com/fuyucn/douyin-rec/issues/633) → PR [#634](https://github.com/fuyucn/douyin-rec/pull/634)，2026-11-11）** — **做什么**:`UploadChildHooks`（`onSpawn`/`onLine`/`onClose`）进 `CreateArchiveInput` 与 `AppendPartsInput`，`biliup-target` 透传给底层；`upload-call` 从 orchestrator 移到 core（`app`(4) 不能依赖 `orchestrator`(4.5)）。**为什么**:滚动上传靠这三个钩子判断 biliup 子进程是否还活着（「已确认但子进程活着 46 分钟」= 卡住 → 触发收尾），契约里没有位置就只能继续直连旧函数。**验收**:hooks 透传用例（变异：删透传 → 红）；typecheck 0、全量 5208 passed；group/review APPROVE。**版本**:0.0.360 → 0.0.361。（2026-11-11 合并）

- [x] **T-193 上传实现纯搬迁进 bilibili-upload（阶段 1b 搬迁，issue [#629](https://github.com/fuyucn/douyin-rec/issues/629) → PR [#630](https://github.com/fuyucn/douyin-rec/pull/630)，2026-11-11）** — **做什么**:`run-biliup` / `biliup-progress` / `biliup` / `upload-part` 从 processors 搬进 `@drec/bilibili-upload`，函数体逐字不动；`archive-lookup` 留在 processors（reconcile 与 cli 在用）；删除点守护改扫两个包。**为什么**:processors 排 0.4 无法被 0.5 反向依赖，实现归属必须先正确，否则会出现两套并行路径。**验收**:`arch:gen` 18 包/44 边、typecheck 0、全量 5200 passed；变异（只扫 processors）红。**版本**:0.0.358 → 0.0.359。（2026-11-11 合并）

- [x] **T-194 编排层接 UploadTarget（阶段 1b 步 2，issue [#631](https://github.com/fuyucn/douyin-rec/issues/631) → PR [#632](https://github.com/fuyucn/douyin-rec/pull/632)，2026-11-11）** — **做什么**:`PipelineDeps` 的 `uploadPlain`/`uploadPlainRaw`/`appendGroup` 换成 `upload: UploadTarget`，workflow / 分段 / 合并续跑 7 处调用点改走 `createArchive`/`appendArchive`；target 把不确定性表达成 `proof`（不抛），调用层还原成 `[plain-no-bv]` / `[append-ambiguous]` 结构化错误，让上层 `shouldRetry` 口径一字不变。**为什么**:不还原成错误会让「建稿结果不确定」变成静默成功（会建第二份稿）。**验收**:`upload-call.test.ts` 6 条；64 处测试断言迁移；`no-bare-upload-fields` 守护；review 抓出 `tag` 切分不等价（`"a, b"`→`"a,b"`）后改为原样透传。**版本**:0.0.359 → 0.0.360。（2026-11-11 合并）

- [x] **T-195 滚动上传接 UploadTarget（阶段 1b 步 3，issue [#635](https://github.com/fuyucn/douyin-rec/issues/635) → PR [#636](https://github.com/fuyucn/douyin-rec/pull/636)，2026-11-11）** — **做什么**:`RollingUploaderOpts` 的 `uploadPlainRaw`/`appendGroupRaw` 换成 `upload?: UploadTarget`；两处等价性细节——`hooks` 一路透传到子进程、append 仍用 rolling 自己的 `countPartsInner`（`AppendPartsInput` 新增可选 `countParts`）。**为什么**:hooks 丢了会让「正在传」被误判成「卡住」并触发收尾；分 P 回读换成 target 默认实现会改变崩溃恢复的判定。**验收**:65 处测试注入迁移；变异（去掉 hooks）红；`no-bare-upload-fields` 扫描面加上 `app/`。**版本**:0.0.361 → 0.0.362。（2026-11-11 合并）

- [x] **T-196 节点侧执行体接 UploadTarget（阶段 1b 步 4，issue [#637](https://github.com/fuyucn/douyin-rec/issues/637) → PR [#638](https://github.com/fuyucn/douyin-rec/pull/638)，2026-11-11）** — **做什么**:`node-pipeline.ts` 删掉自拼的 `runBiliup(argv,{onSpawn,onLine})`，改 `uploadHooks` + `createArchive`/`appendArchive`；新增 `test/arch/upload-single-path.test.ts` 断言「除所有者包外不得调用旧函数」（含金丝雀）。**为什么**:1b-3 之后以为接线已完，实测这里还有第六条路径；它和 target 是同一套重试判定的两份实现，任一侧改动都会分叉。**验收**:`[plain-no-bv]` 不被限流正则命中的判定由 gpt-6.1-sol 复核；全量 5211 passed；变异（写回直接调用）红。**版本**:0.0.362 → 0.0.363。（2026-11-11 合并）

- [x] **T-191 门禁基线漂移 + 票被 `Fixes` 自动关闭（issue [#585](https://github.com/fuyucn/douyin-rec/issues/585) → PR [#626](https://github.com/fuyucn/douyin-rec/pull/626)，2026-11-11）** — **做什么**:CI 隐私闸门与 `pr-risk-scan` 的 diff 基线改为跟随 PR base；文档六处 base 口径统一到 `main`；改写「`Fixes #N` 不会自动关票」为「在默认分支上会自动关票，所以有实跑项的票必须写 `Part of #N`」；分步票改为「除最后一步之外都写 `Part of #N`」；review 永不 close；`pr-risk-scan` 输出区分「改动行」与「仅上下文命中」（判定未变）；roadmap 删掉已失效的 draft 陈述。**为什么**:base 早已是 `main` 而基线写死在一条分叉一百多个提交的开发分支上，闸门把历史内容当新增行重扫（#615 的假稿件号就是这么被拦的）；更严重的是 `Fixes` 会自动关票，实测 #614/#618/#620/#622/#624 合并后全部 CLOSED，跳过待验证。**验收**:新增 `test/docs/workflow-baseline.test.ts` 四条断言（分句判定）；六条变异全红（CI 基线/脚本基线/文档 base/最后一步旧写法/第 8 条/分步票旧说法）；`test/scripts`+`test/docs` 150 passed，全量 5198 passed。**版本**:无需 bump + 理由（只动 CI 配置、审查脚本、文档与测试；`scripts/` 里只有两个 install 脚本在运行时路径）。gpt-6.1-sol 四轮审查后合并。（2026-11-11 合并）

- [x] **T-190 live-pump 收尾超时断言贴着理论值，慢机必翻（issue [#622](https://github.com/fuyucn/douyin-rec/issues/622) → PR [#623](https://github.com/fuyucn/douyin-rec/pull/623)，2026-11-11）** — **做什么**:把「收尾忽略 abort」用例的对照值 2500 → 5000、阈值 2000 → 3000、尾部等待改为对照值 + 200。**为什么**:理论值 200(预算)+1500(grace)≈1780，阈值 2000 只剩 220ms 余量；本地全量 5 轮红 4 轮、CI 也红过一条（2161ms）。**验收**:该文件 219 passed;变异（阈值收回 1000）两个模式都红在 1788/1783ms。**版本**:无需 bump + 理由（只改测试文件，不进 dist）。（2026-11-11 合并）

- [x] **T-189 README 包数量与实际不符（issue [#620](https://github.com/fuyucn/douyin-rec/issues/620) → PR [#621](https://github.com/fuyucn/douyin-rec/pull/621)，2026-11-11）** — **做什么**:README 两处包数量改为 18;`test/arch/layering.test.ts` 加断言「README 包数 == `packages/` 子包总数(含 web)」。**为什么**:三处口径各自为政(workspace 成员 17、目录 18、@drec 命名 17)，人记的数字合并三个包后必过期。**验收**:6 passed;变异(README 写回 13)报出「实际 18」。**版本**:无需 bump + 理由（文档 + 既有守护文件）。（2026-11-11 合并）

- [x] **T-188 上传开关未知取值静默开启（H-972…H-976 收敛，issue [#618](https://github.com/fuyucn/douyin-rec/issues/618) → PR [#619](https://github.com/fuyucn/douyin-rec/pull/619)，2026-11-11）** — **做什么**:core 新增 `parseStrictBoolFlag`(未知值返回 `{ok:false,error}`)，`record` 两个上传开关与 `task add/edit` 全部接严格解析并在副作用前 `exit 2`；`rollingQueueMode` 未知值回退关闭;五张堆叠卡(基线→解析→接线→注释→翻转)收敛成一个 PR。**为什么**:宽松解析把任何未知词都当「开启」，一个笔误就能打开上传路径。**验收**:`test/cli` 195 passed;变异(未知即开启)多条红;gpt-6.1-sol APPROVE。**版本**:0.0.357 → 0.0.358。（2026-11-11 合并，待部署实跑确认 `record --rolling-upload nope` 不上传）

- [x] **T-187 biliup 上传目标包装与 argv 对拍（审计 P1-1 阶段 1a，issue [#614](https://github.com/fuyucn/douyin-rec/issues/614) → PR [#615](https://github.com/fuyucn/douyin-rec/pull/615)，2026-11-11）** — **做什么**:新包 `@drec/bilibili-upload`（rank 0.5）把既有 biliup 链包装成 `UploadTarget`：建稿走 `uploadPlain`（线路重试）、append 走 `appendGroup`（分 P 数回读 + 不确定标记），本包只做契约输入映射与 proof 翻译；argv 用写死的 golden 数组对拍（不再拿同一个 builder 自证）；core 新增 `PLAIN_NO_BV_MARKER` 结构化标记 + 守护测试扫全部抛错点；架构登记四处同步（18 包）。**为什么**:上传目标抽象停在契约层，10 条上传路径各自重写建稿/追加/重试；阶段 1b 接线前必须先有一个「行为等价」的真实目标。**验收**:argv 与旧链逐字一致（4 处变异全红）、零生产接入（orchestrator/app 无 import）、18 条用例 + 全量 test/typecheck/arch check 绿；gpt-6.1-sol 三轮复核后 APPROVE。（2026-11-11 合并，version 0.0.357，待部署确认无感）

- [x] **T-186 roadmap 与台账失真：Phase 0 全做完没打勾，进行中 85 项（issue [#612](https://github.com/fuyucn/douyin-rec/issues/612)，2026-11-11）** — **做什么**:新增 `docs/roadmap.md` 作为唯一进度入口（合并 plans/045 的 Phase 0–4 与 11-10 架构审计的 P0/P1/P2）；把本轮合并的 7 条从「进行中」移入已完成、补登记 4 条新票，不碰未核实的 78 条历史条目。**为什么**:plans/045 的 Phase 0 已全部 CLOSED 却一条没打勾；TODO.md「进行中」85 项（规则最多 1–2 项）；问「下一步做什么」时两份文档都答不出来。**验收**:roadmap 能回答「现在在哪、下一步做哪几项」；进行中条目不再含已合并票；纯文档不影响 test/typecheck。（2026-11-11，无 bump）

- [x] **T-185 上传目标契约与注册表 + upload-runtime 骨架（审计 P1-1 阶段 0，issue [#602](https://github.com/fuyucn/douyin-rec/issues/602) → PR [#605](https://github.com/fuyucn/douyin-rec/pull/605)，2026-11-11）** — **做什么**:core 新增 `UploadTarget` 契约与 `createUploadTargetRegistry()`（重复 id / 空 id / 同平台多目标直接抛错），新包 `@drec/upload-runtime`（rank 0.5）只放状态存储注入接口与驱动类型边界；架构登记四处同步。**为什么**:上传目标完全没有抽象，10 条上传路径、两套栈、建稿→append→重试写 5 遍。**验收**:假 target 一行注册即被找到；重复 id 抛错（撤检查即红）；全量 test/typecheck/arch check 绿；行为零变化。（2026-11-11 合并，version 0.0.356，待部署确认无感）

- [x] **T-184 分层守护只扫依赖声明，源码 import 可绕过（issue [#610](https://github.com/fuyucn/douyin-rec/issues/610) → PR [#611](https://github.com/fuyucn/douyin-rec/pull/611)，2026-11-11）** — **做什么**:分层守护新增源码 import 扫描（`from` / 动态 `import()` / 副作用 `import`），被依赖包 rank 必须严格小于本包；未登记层级的引用显式报错。**为什么**:原来只读 `package.json` 依赖声明，漏写一行依赖就能跨层 import。**验收**:当前 17 包实测 0 违规；核心包加一行跨层引用即红；全量 test/typecheck 绿。（2026-11-11 合并，无 bump）

- [x] **T-183 文档与配置漂移：幽灵 tui 包、包数注释、Node 编译目标（issue [#608](https://github.com/fuyucn/douyin-rec/issues/608) → PR [#609](https://github.com/fuyucn/douyin-rec/pull/609)，2026-11-11）** — **做什么**:删 `AGENTS.md` 的幽灵 `tui` 包与 `dist/tui.mjs`（4 处）、根 `tsconfig` 的 `@drec/tui` 映射、CI 注释的「13 packages」；`esbuild` target 由 node20 改为 node24 对齐引擎与 CI；新增「文档列了不存在的包即红」的守护断言。**为什么**:审计 P2 已核实这些漂移，rank 清单同样缺项。**验收**:幽灵条目加回即红、复原即绿；bundle/arch check/typecheck/全量 test 绿。（2026-11-11 合并，version 0.0.350）

- [x] **T-182 隐私闸门把文档里的登录会话术语判成泄漏（issue [#606](https://github.com/fuyucn/douyin-rec/issues/606) → PR [#607](https://github.com/fuyucn/douyin-rec/pull/607)，2026-11-11）** — **做什么**:「凭证类」裸词收窄；登录会话词只在键值/头部/JSON 带值/Bearer 长串形态命中；保留地址（`0.0.0.0`/`127.0.0.1`/广播）不再当节点 IP；通用凭据文件名放行。**为什么**:#593 的审计文档被拦 6 处，全是技术写作里的正常术语。**验收**:文档术语放行、带值写法照拦；57→58 条闸门用例全绿。（2026-11-11 合并，无 bump）

- [x] **T-181 隐私闸门把 PR 新增文件当成录像文件名（issue [#603](https://github.com/fuyucn/douyin-rec/issues/603) → PR [#604](https://github.com/fuyucn/douyin-rec/pull/604)，2026-11-11）** — **做什么**:已知文件名集合改为「`git ls-files` + 工作区未跟踪 + `--known-files`（PR 改动清单）」，pr-gate 自动传入 PR 文件列表。**为什么**:#599 与 #605 的正文引用自己的新文件被拦，只能改写措辞绕过。**验收**:新增三条回归用例；变异验 2 红→57 绿。（2026-11-11 合并，无 bump）

- [x] **T-180 Web 访问强制共享密钥 + 默认回环（审计 P0-1，issue [#600](https://github.com/fuyucn/douyin-rec/issues/600) → PR [#601](https://github.com/fuyucn/douyin-rec/pull/601)，2026-11-10→11）** — **做什么**:`serve` 默认监听回环（`--host all` 才开所有网卡）；非回环必须有共享密钥（环境变量优先，否则数据根 0600 密钥文件，缺失时首启生成）；新增 `/api/session` 登录（HttpOnly + SameSite=Strict 会话票据，API 支持 Bearer/自定义头）；除 `/api/version` 与 `/api/session` 外一律鉴权；Host 白名单去掉任意 IP；前端登录页；Docker/env/README 同步。**为什么**:Web API 完全无鉴权且默认绑所有网卡，同网段可删任务、停录制、写登录态。**验收**:回环无密钥行为不变；非回环无密钥强制鉴权；错密钥 401、正确票据 200；局域网默认 403、加入允许列表后放行。（2026-11-11 合并，version 0.0.351，待部署实跑）

- [x] **T-179 手动 upload / _upos-upload 绕过上传闸门与冷却（审计 P0-5，issue [#596](https://github.com/fuyucn/douyin-rec/issues/596) → PR [#599](https://github.com/fuyucn/douyin-rec/pull/599)，2026-11-10→11）** — **做什么**:手动上传与节点上传共用同一上传闸门与槽位（`runWithUploadQuota`）。**为什么**:CLI 的手动上传命令绕过限流与配额，可与节点上传并发打满账号。**验收**:并发手动+节点上传时槽位排队生效；全量 test/typecheck/bundle 绿。（2026-11-11 合并，version 0.0.354，待部署实跑）

- [x] **T-178 上传目标契约设计（审计 P1-1，issue [#597](https://github.com/fuyucn/douyin-rec/issues/597) → PR [#598](https://github.com/fuyucn/douyin-rec/pull/598)，2026-11-10→11）** — **做什么**:`plans/049_upload_target_contract.md`：core 的 `UploadTarget` 契约/注册表、`upload-runtime` 通用驱动、`bilibili-upload` 目标实现与两套传输、硬策略/凭据/账号键收敛、`proc-queue` 迁移与回滚、五阶段落地与未决问题。**为什么**:上传目标无抽象；建稿→append→重试写 5 遍；B 站硬常量两份、可见性极性相反、凭据路径二十余处。**验收**:设计评审通过后拆实现 PR；阶段 0 验收为「一个包 + 一行注册，app/web/orchestrator 零改动」。（2026-11-11 合并，无 bump；阶段 0 实现见 T-185）

- [x] **T-177 直传限流码 601 的 JSON 形态匹配不上（审计 P0-4，issue [#592](https://github.com/fuyucn/douyin-rec/issues/592) → PR [#595](https://github.com/fuyucn/douyin-rec/pull/595)，2026-11-10→11）** — **做什么**:`isUploadRateLimited` 放行 JSON 引号键（`"code":601` / `'code':21566` / 键值间空格），中文文案保留兜底；补四种码单测。**为什么**:直传把 `JSON.stringify(raw)` 交给判定，旧正则只认裸 `code:`，文案一改即永久失败。**验收**:撤修复双红、复原双绿；直传撞 21540 仍冷却重试。（2026-11-11 合并，version 0.0.353，待部署实跑）

- [x] **T-176 多文件 append 组整体重试 3 次（审计 P0-3，issue [#591](https://github.com/fuyucn/douyin-rec/issues/591) → PR [#594](https://github.com/fuyucn/douyin-rec/pull/594)，2026-11-10→11）** — **做什么**:`appendGroupSafe` 多文件组 `tries` 由 3 改为 1（与分段路径一致），单文件组仍 5 次 + `shouldRetry` 排除 ambiguous。**为什么**:多文件组无 per-part checkpoint，整体重试会重复分 P。**验收**:撤修复时被调 3 次、复原后 1 次；全量 test/typecheck/bundle 绿。（2026-11-11 合并，version 0.0.349，待部署实跑）

- [x] **T-175 续跑 append 遇到结果不确定错误仍重试（审计 P0-2，issue [#590](https://github.com/fuyucn/douyin-rec/issues/590) → PR [#593](https://github.com/fuyucn/douyin-rec/pull/593)，2026-11-10→11）** — **做什么**:续跑单文件组 append 的 `retry` 补 `shouldRetry`：`isAppendAmbiguous` 不重试、601 限流仍按冷却重试；补两条回归。**为什么**:续跑是唯一漏掉 `shouldRetry` 的 append 路径，ambiguous 后重试可能重复分 P 且按数量核验发现不了。**验收**:撤修复时 5 次且红、复原 1 次；reconciler 对 append 类失败转 needs_manual。（2026-11-11 合并，version 0.0.352，待部署实跑）

- [x] **T-174 Discord 通知里的房间链接被全角标点吞并（issue [#588](https://github.com/fuyucn/douyin-rec/issues/588) → PR [#589](https://github.com/fuyucn/douyin-rec/pull/589)，2026-11-10→11）** — **做什么**:新增 `formatRoomUrl`，通知里的房间链接用尖括号包住，Discord 客户端按边界解析。**为什么**:全角标点与链接相邻时被吞进链接，点击跳到错误地址。**验收**:带全角标点的链接整段可点、后续文字保留；通知单测绿。（2026-11-11 合并，version 0.0.355，待部署实跑）

- [x] **T-169 main CI 门禁回绿（PR [#568](https://github.com/fuyucn/douyin-rec/pull/568)，2026-11-09）** — `issue-guard --diff` 的基线仍是已与 main 分叉 138 个提交的 `feat/hub-optimization`，每轮把历史内容当「新增行」重扫；本次清掉全部 25 条命中（含 T-168 引入的 7 条），只改文档/测试夹具/静态原型/CSS 注释，运行态语义不变，版本 0.0.344（未部署）。PR CI 与 main push CI 均绿。**残余**：建议另开一票把基线改为「PR base / push 前一提交」。

- [x] **T-168 master 登录态下发到录制节点（issue [#563](https://github.com/fuyucn/douyin-rec/issues/563)，分支 `feat/563-login-sync` + 返工分支（临期告警跨重启去重），2026-11-09）** — **做什么**:平台级会话串新增 `_apply-cookies` 单向下发（空值不删、旧节点告警一次）；`spec.cookies` 只发 master 显式 override，受管任务更新白名单纳入该字段（节点残留旧串/占位串自动清空回落）；看门狗改读实际生效的平台串并带平台名；登录/设置成功后立即触发一轮同步。**为什么**:master 重新登录不传导到节点，节点告警报的是本地旧串，且部分房间任务级串是测试占位值（弹幕匿名）。**验收**:新增/更新单测 + `pnpm test`/`typecheck` 全绿 + bundle + 版本 patch；线上两台节点串与 master 一致、临期告警消失。**部署实测补充**：临期告警跨重启去重（settings `cookieWarned`，同一到期时刻不重报；跨入「已过期」再报一次）。（2026-11-09 完成：PR [#564](https://github.com/fuyucn/douyin-rec/pull/564) + [#565](https://github.com/fuyucn/douyin-rec/pull/565)，版本 0.0.342/0.0.343，master 与两台节点已部署验证）
- [x] **T-159 Final mode SVG assets and accessible icon-only room indicators (issue [#531](https://github.com/fuyucn/douyin-rec/issues/531) → PR [#535](https://github.com/fuyucn/douyin-rec/pull/535))** — 完成于 2026-11-06。八枚 SVG 模式图标与纯图标房间标识落地；复审补齐几何宽高守卫、合并/分段/节点语义、真实 320px 房间行、严格 API 隔离和 CI 浏览器门禁，并兼容旧 stage-only 存档值。分支已同步 main 与强制本地回退策略；version 0.0.312。全量 4772 passed、42 skipped；typecheck、web build、bundle、真实浏览器回归与 CI 通过；零高度变异按预期失败。无部署。
- [x] **T-161 统一房间入口：节点也走 Rooms，能力按角色裁剪，新增/编辑合成一个弹窗（计划 [047](plans/047_rooms_unified_ui.md)，分支 `feat/tasks-unified-ui`，2026-11-06）** — **做什么**:① 所有节点首页与导航统一为 `/rooms`，`/tasks`、`/task/:id` 退化为跳转，删除 `TaskList`/`TaskDetail`/`CreateEditTaskDialog`/`AddRoomDialog`；② 新增 `nodeCaps(hubEnabled)` 能力矩阵，worker 只留录制 + 存档格式（直播直传/边录边传的生效前提是主控的 rolling 规则，节点上只读提示"由主控配置"，见 plan §3.5 偏离记录），隐藏处理/上传/收尾的 hub 编排与节点/队列/统计页；③ `managedBy='hub'` 房间只读（无编辑/启停/删除/合并面板）；④ `RoomEditor` 双模（create 与 edit 共用同一份表单与校验），新增走新端点 `POST /api/rooms` 一次写两半、默认暂停，worker 拒绝写 `processing`。**为什么**:master 用 rooms、节点用 tasks 是两套并发维护的页面，同一房间的状态/交付/受管口径会漂移；新增弹窗只是编辑面板的最小残缺版，字段与校验都不一致（连带「建任务后再反查 key 写规则」的半成功风险）。**验收**:四期 PR 各自有回归测试（能力矩阵、`POST /api/rooms` 回滚、create 表单映射、受管只读 source-grep）；worker 页面零 master 端点请求；受管房间无任何写操作；新建房间创建即暂停；全量 test / typecheck / web build / bundle 通过。（2026-11-06，PR #536，已合入 main；version 0.0.310）
- [x] **T-155 按分 P 的任务链:封口→上传→清理,节点队列驱动、自动重试与对账(issue [#508](https://github.com/fuyucn/douyin-rec/issues/508),计划 [046](plans/046_part_chain_queue.md),2026-11-05)** — **做什么**:每个分 P 封口入队 `upload-part`,确认后同一事务入队 `cleanup-part`;失败自动重试(退避封顶 1 小时);「不确定」进入 `reconciling` 定时对账,不再等人;边录边传迁成录制进程只入队。 **为什么**:上传环节的 `uncertain / needs_manual / order-blocked / ambiguous` 都要人处理,重试 3 次即停;实测对账解析器与真实 `biliup list` 输出不符(恒 `unknown`),旁证从未生效。 **验收**:分期 PR0–PR8 逐期有回归测试(撤修复即红);PR3 之前不改线上行为;数据验证口径见计划 §12。 **子项**:PR0 对账解析器修复([#507](https://github.com/fuyucn/douyin-rec/issues/507));biliup 固定版本升 v1.3.4([#509](https://github.com/fuyucn/douyin-rec/issues/509))。（2026-11-06，全部 9 个分期 PR0–PR8 已合并：#513/#512/#515/#516/#514/#519/#529/#520/#523；PR6 经 7 轮返工、合并前 2 份独立终审 PASS）
- [x] **T-158 rooms 交付方式 SVG logo 与更清晰的编辑面板（2026-11-06）** — **做什么**:新增 `ModeLogo`/`ModeChoices`，用不同的 SVG 标记区分存档、投稿 B站(Bilibili 电视标)、直播直传、边录边传、收播后合并上传、节点直传与按分段产出;房间列表的上传方式 chip 带图标，移动端去掉重复的存档/投稿 chip;添加房间与房间编辑的产出形态/上传方式/上传时机改为带说明的卡片。 **为什么**:原有纯文字选项堆叠，分 P/合并/直传/存档在列表和编辑里都不好扫读。 **验收**:图标均 `aria-hidden`、标签仍完整表达含义;模式卡在 390px 宽单列不溢出;`roomMethodKind` 纯函数用例 + 图标文案中英词典存在性用例;全量 4600 passed，typecheck / web build / bundle 通过;version 0.0.307→0.0.308。 **边界**:仓库 `live-direct-name` 门禁不允许 UI 暴露「0 落盘」旧实现措辞，故直播直传沿用产品名，图标表达含义，不新增该文案。
- [x] **T-157 新建房间默认暂停，不再自动启动录制（2026-11-06）** — **做什么**:`/rooms` 的「添加房间」只建任务 + hub 规则，不调用 `startTask`;弹窗副标题与成功提示写明「默认暂停、需手动启用」。 **为什么**:建房间不应顺带开始取流/录制,启动必须是用户显式动作。 **验收**:`planNewRoomFinish` 用例钉住不启动与提示文案;source-grep 钉住弹窗无 `api.startTask(`;新建 payload 不带 `enabled`(store 默认 false);中英词典都有 `addedPaused`;全量 4596 test、typecheck、web build、bundle 通过;version 0.0.306→0.0.307。
- [x] **T-156 直播直传预检把「登录文件读不了」从「没登录」里拆出来，读不了时回退到可读的下发路径（用户现场要求的快速修复，2026-11-06）** — **做什么**:新增拒绝码 `credential_unreadable`（`credential_missing` 只表示「无文件」），预检读不了选中登录时按优先序回退到可读的下发 `credentialPath`/节点默认路径，都不行才拒绝；UI（zh/en）与令 `REFUSALS` 白名单同步。 **为什么**:11-06 video-rec-2 的 B 站上传登录文件被 root 重写、服务账号读不了，预检误报「节点上没有 B 站上传登录」，排查被带偏；读不了的文件还挡住了本可用的回退。 **验收**:不可读且无可读回退 → `credential_unreadable`；不可读 + 下发路径可读 → 用下发路径；回归测试三条，全量 4467 过，version 0.0.297→0.0.298 + bundle。（现场用 `chown ubuntu:ubuntu` 已先行恢复录制）
- [x] **T-154 直播直传媒体/墙钟告警把「无写入等待」算成内容缺失（issue [#504](https://github.com/fuyucn/douyin-rec/issues/504)，分支 `fix/504-ratio-stall-wait`，2026-11-05）** — **做什么**:比例分母只用 `sealedMs`(有数据的时间),不再加 `stalledMs`;卡死封口时日志与告警分别标注「无写入等待 Ns(不计入墙钟)」与「不计入比例」。 **为什么**:近 24h 两台节点 6 次误报「直播内容疑似缺失」(比例 0.46–0.79),差值恰好等于前一行「源流已约 120s 无写入」,下一行就是未开播;无 PTS 空洞。 **验收**:卡死封口且媒体与 `sealedMs` 相符 → 不告警;数据窗口内媒体/墙钟仍低于阈值(含 PTS 空洞)→ 仍告警且文案不归因于等待;冷却逻辑不变。（2026-11-05，PR #505）
- [x] **T-152 fix(hub): 规则身份由房间地址或文件名推导,两者可能分歧（issue [#481](https://github.com/fuyucn/douyin-rec/issues/481)，计划 [045](plans/045_codebase_optimization.md) B12，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-05，PR #502）
- [x] **T-151 fix(node): 下发任务批次里一条坏配置使整个节点全部不应用（issue [#480](https://github.com/fuyucn/douyin-rec/issues/480)，计划 [045](plans/045_codebase_optimization.md) B11，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-05，PR #500）
- [x] **T-150 fix(app): 判活闸门临时改 process.env,正确性依赖「await 前同步读取」（issue [#479](https://github.com/fuyucn/douyin-rec/issues/479)，计划 [045](plans/045_codebase_optimization.md) B10，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #499）
- [x] **T-149 fix(hub): 台账迁移吞掉所有 ALTER 错误,只校验 3 列（issue [#478](https://github.com/fuyucn/douyin-rec/issues/478)，计划 [045](plans/045_codebase_optimization.md) B9，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #498）
- [x] **T-148 fix(manager): 会话边车写入失败被吞,无日志无告警（issue [#477](https://github.com/fuyucn/douyin-rec/issues/477)，计划 [045](plans/045_codebase_optimization.md) B8，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #497）
- [x] **T-147 fix(bilibili): 显示开播却拿不到播放地址时静默当作未开播（issue [#476](https://github.com/fuyucn/douyin-rec/issues/476)，计划 [045](plans/045_codebase_optimization.md) B7，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #495）
- [x] **T-146 fix(manager): 同场窗口 10 分钟与 core 权威 30 分钟不一致（issue [#475](https://github.com/fuyucn/douyin-rec/issues/475)，计划 [045](plans/045_codebase_optimization.md) B6，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #494）
- [x] **T-145 fix(recorder): mesio 卡死看门狗统计目录内所有 .flv,会被同目录其他写入骗过（issue [#474](https://github.com/fuyucn/douyin-rec/issues/474)，计划 [045](plans/045_codebase_optimization.md) B5，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #491）
- [x] **T-144 fix(web): GET /api/hub/resources 忽略内联/设置来源的 hub 配置（issue [#473](https://github.com/fuyucn/douyin-rec/issues/473)，计划 [045](plans/045_codebase_optimization.md) B4，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #489）
- [x] **T-143 fix(cli): --danmu no 反而开启弹幕;布尔参数词表有 4 份且不一致（issue [#472](https://github.com/fuyucn/douyin-rec/issues/472)，计划 [045](plans/045_codebase_optimization.md) B3，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #488）
- [x] **T-142 fix(hub): 节点输出格式锁手抄「节点侧上传」判定,漏掉全局总开关（issue [#471](https://github.com/fuyucn/douyin-rec/issues/471)，计划 [045](plans/045_codebase_optimization.md) B2，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #486）
- [x] **T-141 fix(hub): _proc-status 把数据库错误当成「任务不存在」,可致收尾转格式静默终结与重复投稿（issue [#470](https://github.com/fuyucn/douyin-rec/issues/470)，计划 [045](plans/045_codebase_optimization.md) B1，2026-11-04）** — 证据/改法/验收见 issue。（2026-11-04，PR #483）
- [x] **T-140 合集 ID(seasonSectionId 直接填合集 ID)（issue [#460](https://github.com/fuyucn/douyin-rec/issues/460)，分支 `feat/460-season-id-v3`，2026-11-04）** — **做什么**:沿用 `upload.seasonSectionId`/`uploadDefaults.seasonSectionId` 两个既有配置项(值现在表示「合集 ID」,旧的小节 ID 仍可用),全部逻辑收在 core 的 `addArchiveToSeasonIfConfigured` 里,调用点零改动:用上传账号的登录态分页查 `GET /x2/creative/web/seasons`,N 是本账号合集→取唯一小节(多小节→不可重试「合集有多个小节,需指定」);否则 N 是本账号某合集里的小节→按旧语义直接用;都不是→不可重试并提示「请确认填写的是本账号的合集 ID」;网络/超时→可重试。结果按 (账号, N) 缓存到登录文件同目录的一份合集缓存(临时文件+改名、写前重读合并、坏文件按空处理、无账号 ID 不缓存)。缓存小节被明确拒绝时清缓存、重解析一次,仅当新小节不同才重试;解析+加入+重试共用一个总预算。**为什么**:创作中心只给 SEASON id,用户填进 seasonSectionId 会让 episodes/add 返回 -404 → 判定明确拒绝、seasonState=failed 且日志难懂。**验收**:单小节合集→加入且第二次零查询;旧小节 ID 原样可用;多小节/非本账号→一次查询零 POST 且文案清楚;网络错→pending;缓存小节被拒→清缓存重解析、新小节才重试;两账号缓存互不影响;坏缓存文件不抛;无账号 ID 不落缓存;`pnpm test`/`typecheck`/web build/bundle 通过。（2026-11-04，PR #468）
- [x] **T-137 录制进程统一状态文件 + hub 不再误收直播直传临时分 P（issue [#456](https://github.com/fuyucn/douyin-rec/issues/456)，计划 [plans/044_session_state_handover.md](plans/044_session_state_handover.md)，分支 `feat/recorder-state`，2026-11-04）** — **做什么**:会话分组跳过临时分 P;每个 record 子进程写独立状态文件(模式/阶段/owner/退出码),is-done 与 recording-status 改用节点侧唯一判定。**为什么**:直播直传收尾期被判已收播,hub 拉 0 字节临时分 P → needs_manual 误报(3 次);三种模式「是否仍在工作」口径分散。**验收**:直播直传整场无误报;收尾期 is-done=false;旧节点回落行为不变。第二期(部署不打断录制)推迟。（2026-11-04）
- [x] **T-136 直播直传切分 P 丢一段直播 + 误发开播/收播（issue [#452](https://github.com/fuyucn/douyin-rec/issues/452)，计划 [plans/043_live_pump_seamless.md](plans/043_live_pump_seamless.md)，分支 `fix/live-pump-seamless`，2026-11-04）** — **做什么**:一场一个 ffmpeg,关键帧处切 TS 分 P,旧分 P 后台收尾;落 spool / 不落 spool 都改。**为什么**:每个分 P 重起 ffmpeg,切换空档实测 ≥58s,且空档内被判不在录。**验收**:分 P 字节拼接守恒;各分 P 时长和 ≈ 直播时长;整场 recording 恒 true;B 站转码可播。（2026-11-04）
- [x] **T-131 运行树画法修正（issue [#407](https://github.com/fuyucn/douyin-rec/issues/407)）**（2026-10-30）
  — 新运行树三处与真实流程不符：candidate 清理节点被画进 hub 链末尾而非回连各成员；hub 处理链竖排与整图横向不一致；直播直传无历史场次（口径待定）。
  **做什么**: 清理步改为回连各 candidate 节点；`.tr-hub` 改横向；历史场次口径先在 issue 评论给建议等人拍板，不自行扩到后端。
  **为什么**: 图要如实表达「选优后按全部在场成员删源」与 T-129 的横向展开验收。
  **验收**: 单测钉住新边/新布局；画法与台账实际 steps 一致；全量门禁通过。
- [x] **T-132 直播直传未开播显示「当前场次·进行中」（issue [#408](https://github.com/fuyucn/douyin-rec/issues/408)）**（2026-10-30）
  — CurrentRunTree 根状态写死 running，且 waiting 快照也渲染整棵树，未开播时常驻「进行中」。
  **做什么**: 根状态从快照 state 派生；waiting 不渲染整棵树或显示「等待开播」，与 runtime 页 idle 口径对齐。
  **为什么**: 用户无法区分等开播与正在直播。
  **验收**: 未开播不显示进行中；streaming/finished/stopped/failed 各态正确；vitest 钉住；全量门禁通过。（完成于 2026-11-01，PR #412/#410，已部署 0.0.251+）

- [x] **T-120 节点健康状态区分加载中与无状态（issue [#378](https://github.com/fuyucn/douyin-rec/issues/378)）**（2026-10-27）
  — PR [#379](https://github.com/fuyucn/douyin-rec/pull/379) 已合并并部署（0.0.236-bace9f，controller 与两个 worker 全部升级且健康）。Nodes/Queue 现在区分 loading、探测失败、无状态、在线、离线；空 200 和 HTTP 失败不会覆盖上一次健康快照。回归覆盖 loading/failed/ready、初始空响应、HTTP 失败和 empty-after-good-snapshot；全量 3804 tests、typecheck、Web build、i18n、bundle 与线上 `/nodes` HTTP 200 均通过，issue 已关闭。
- [x] **T-93 0 落盘下播后进程不再 code=1 退出重启循环(issue [#308](https://github.com/fuyucn/douyin-rec/issues/308))**（2026-10-20）
  — PR [#319](https://github.com/fuyucn/douyin-rec/pull/319) 已合并(0.0.207,独立 Opus 审查 2 轮:第 1 轮 FAIL 已修,第 2 轮 PASS;CI 绿;`pr-risk-scan` = RISK,owner 预授权合并)。未部署,生产确认待下次部署。
  **做了什么**:0 落盘 `waitForBroadcast` 在打开稿件会话前留在进程内每 30s 探测,停止/排空才结束(`idle` exit 0);同场判定移到开播时刻;有可补传的未确认分 P 时等待前先恢复;弹幕开播后才连;TaskManager 重启耗尽后 daemon 冷却 10 分钟不自动拉起(手动启停清除)。经验回写 AGENTS.md「任务系统」段。
  **遗留**:冷却日志在「手动启动后再次放弃」时可能少打一条;开播后的退避睡眠不响应停止信号(既有);0 落盘同场判定未接入 #320 的平台 liveId。
- [x] **T-69 remux 租约交接竞态:让出者自己抢回租约,用例间歇失败（issue [#238](https://github.com/fuyucn/douyin-rec/issues/238)）**（2026-10-20）
  — 2026-10-18 PR [#240](https://github.com/fuyucn/douyin-rec/pull/240) 已合并(0.0.176,独立审查 APPROVE,CI 绿),issue `待验证`。
  **做什么**：让出后不立即抢回;修用例里永不求值的等待条件。**验收**：全量负载下租约用例不再间歇失败;部署后 serve 接管不乒乓。
  — 2026-10-20 四不 close 收口,issue #238 已关闭。
- [x] **T-72 隐私闸门与风险扫描加固（issue [#74](https://github.com/fuyucn/douyin-rec/issues/74)）**（2026-10-20）
  — 2026-10-18 PR [#245](https://github.com/fuyucn/douyin-rec/pull/245) 已合并(仅脚本/测试/文档,不 bump)。用户按建议选 A:接受更严的风险扫描,函数签名启发式与「仅改 value 行」的凭证漏检另开 [#269](https://github.com/fuyucn/douyin-rec/issues/269) 跟进。
  **做什么**：json/生成物豁免收窄、登录凭证键值规则、allow 标记仅测试夹具;风险扫描敏感文件清单、改名/权限/二进制路径、按 hunk + 函数签名匹配、异常 diff fail closed;文档同步。**验收**：37 条正反用例 + 变异验证。
  — 2026-10-20 四不 close 收口,issue #74 已关闭。
- [x] **T-84 风险扫描对纯展示模块只列提示（issue [#254](https://github.com/fuyucn/douyin-rec/issues/254)）**（2026-10-20）
  — 2026-10-18 PR [#277](https://github.com/fuyucn/douyin-rec/pull/277) 已合并(仅脚本/测试/文档,三轮审查末轮 APPROVE)。`DISPLAY_ONLY`(词典、提示文案、步骤标签)内容命中只列提示;hunk 含网络调用或导入即按完整规则。「导入行不匹配」会漏判换模块,未采纳。回放 40 提交 RISK 8→7。issue `待验证`。
  — 2026-10-20 四不 close 收口,issue #254 已关闭。

- [x] **T-82 node-upload-poll 用例 CI 偶发失败:派发等待不确定（issue [#271](https://github.com/fuyucn/douyin-rec/issues/271)）**
  — 2026-10-18 PR [#272](https://github.com/fuyucn/douyin-rec/pull/272):假录像终点在 2026-06,默认 10 分钟重连窗会按宿主时钟跳过该场 → 显式关闭重连窗、等待放宽到 5 秒,断言消息带派发次数与台账状态。已合并(0.0.187),issue `待验证`:后续 CI 轮次不再复现即收口。
  — 2026-10-19 完成:#271 关闭,#272 合并后 CI 连续 29 次通过、0 失败。
- [x] **T-81 风险扫描函数签名启发式补全 + 仅改 value 行的凭证漏检（issue [#269](https://github.com/fuyucn/douyin-rec/issues/269)）**
  — 2026-10-18 认领并实现(#74 选 A 的跟进),纯脚本与测试。**做什么**:收集 hunk 内全部签名行、补属性箭头与多行方法签名;`name` 在上下文、`value` 为新增行时命中凭证规则。**验收**:每类正反样例 + 现有 review-gates 套件不回退。
  PR [#273](https://github.com/fuyucn/douyin-rec/pull/273) 已合并(五轮审查,末轮 APPROVE;回放 40 提交 RISK 7→7)。
  — 2026-10-19 完成:#269 关闭,新扫描已在 #274/#276/#277/#278 实际运行。
- [x] **T-75 PR 门禁与状态机支持分步实现的票(Part of #N)（issue [#253](https://github.com/fuyucn/douyin-rec/issues/253)）**
  — 2026-10-18 完成。PR [#255](https://github.com/fuyucn/douyin-rec/pull/255) 已合并(仅脚本/文档/测试,两轮独立审查),issue 已 close。门禁接受 `Part of #N`;`in-review → in-progress` 须写原因;review 合并口径与指标脚本同步。T-74(#53)后续步骤改用此写法。

- [x] **T-60 会话 sidecar 写权威起止时间戳:远端隐藏命令按 UTC 运行导致跨天错日（issue [#87](https://github.com/fuyucn/douyin-rec/issues/87)）**
  — 2026-10-18 完成。PR [#179](https://github.com/fuyucn/douyin-rec/pull/179) 已合并并随 0.0.174 部署；worker 主机为 UTC,而无分段会话的 `startMs` 全部与文件名时间在 Asia/Shanghai 对齐(毫秒级),旧边车回退文件名有回归用例。issue #87 已 close。
- [x] **T-46 dev 多节点 e2e 环境（issue [#82](https://github.com/fuyucn/douyin-rec/issues/82)，P0+P1+P4）**
  — 2026-10-18 完成。PR [#86](https://github.com/fuyucn/douyin-rec/pull/86) 与场景 PR [#125](https://github.com/fuyucn/douyin-rec/pull/125) 已合并；用该环境在 0.0.174 上重跑 S1 19/19、S2 28/28、S3 40/40，隔离断言与反例自检全过。issue #82 已 close。
- [x] **T-45 节点只显示归属自己的任务（issue [#73](https://github.com/fuyucn/douyin-rec/issues/73)，低风险部分）**
  — 2026-10-18 完成。PR [#76](https://github.com/fuyucn/douyin-rec/pull/76) 已合并并随 0.0.174 部署；S1 覆盖 `assigned=false` 停用保留、worker 默认隐藏、受管任务只读 403。真删未分配残留仍另票（#75）。issue #73 已 close。
- [x] **T-49 磁盘水位闸门补全:常驻任务「新一场开播」与「手动启动」也过闸门（issue [#96](https://github.com/fuyucn/douyin-rec/issues/96)）**
  — 2026-10-18 完成。PR [#97](https://github.com/fuyucn/douyin-rec/pull/97) 已合并并随 0.0.174 部署；新一场拒绝/热改恢复/同场重连放行/手动启动 409 均由回归用例与 dev 实跑覆盖。issue #96 已 close。
- [x] **T-52b 状态机脚本收尾（issue [#81](https://github.com/fuyucn/douyin-rec/issues/81)）**
  — 2026-10-18 完成。PR [#233](https://github.com/fuyucn/douyin-rec/pull/233) 已合并（独立审查两轮，第二轮 MERGE）；`--from` 必须匹配当前标签、旧口径 closeout 文档化、PR 模板提示。issue #81 已 close。
- [x] **T-59 收口:扫描与拉取之间会话边车消失导致 job 失败（issue [#146](https://github.com/fuyucn/douyin-rec/issues/146)）**
  — 2026-10-18 完成。PR [#174](https://github.com/fuyucn/douyin-rec/pull/174) 已合并并随 0.0.174 部署；边车消失的确认缺失 / 无法确认 / 混合轮由 orchestrator 回归套件覆盖，隔离多节点 e2e S1 19/19、S2 28/28、S3 40/40 全绿。issue #146 已 close。
  残余(#176):PR [#222](https://github.com/fuyucn/douyin-rec/pull/222) 处理 —— 成员剔除只在确认缺失时删除,探测失败保留成员;跳过写独立 `skipped` phase,前端不再显示为 `pull/done`。
- [x] **T-42 节点清单三态：失联/超时不再当「无录像」（issue [#27](https://github.com/fuyucn/douyin-rec/issues/27)）**
  — 2026-10-18 完成。PR [#67](https://github.com/fuyucn/douyin-rec/pull/67) 已合并并随 0.0.174 部署；在干净隔离多节点集群（真 sshd、internal 网络、假 biliup）跑 S2：`docker stop` 拒绝路径与 `docker pause` 超时路径均判定 unreachable，28/28 通过；失联期间不建 job/不选优/不删源，恢复后补收口且无重复上传。issue #27 已 close。
- [x] **T-63 会话边车并发写入导致 nodeFormat 丢失（issue [#224](https://github.com/fuyucn/douyin-rec/issues/224)，#223 v4 PR0）**
  — 2026-10-18 完成。PR [#227](https://github.com/fuyucn/douyin-rec/pull/227) 已合并并随 0.0.174 部署到 master 与两个 worker；`appliedVersion=1`、`appVersion=0.0.174-*` 三台一致。issue #224 已 close。
- [x] **T-64 节点清单上报未认领的已转换分段（issue [#225](https://github.com/fuyucn/douyin-rec/issues/225)，#223 v4 PR1）**
  — 2026-10-18 完成。PR [#228](https://github.com/fuyucn/douyin-rec/pull/228) 已合并并随 0.0.174 部署；两个 worker 的 `_inventory` 均返回 `unclaimedSegments` / `unclaimedTruncated`，master 日志由「unknown」变为「0 in 0 sessions」。issue #225 已 close。
- [x] **T-66 节点应用回执端到端接通期望版本与 bundle 版本（issue [#230](https://github.com/fuyucn/douyin-rec/issues/230)）**
  — 2026-10-18 完成。PR [#231](https://github.com/fuyucn/douyin-rec/pull/231) 已合并并随 0.0.174 部署；三节点 `expectedVersion=1`、`appliedVersion=1`、`appVersion` 一致，`_node-status` 回吐真实 `appVersionAtApply`。issue #230 已 close。
- [x] **T-65 孤儿分段重叠时对账跳过并禁止删源（issue [#226](https://github.com/fuyucn/douyin-rec/issues/226)，#223 v4 PR2）**
  — 2026-10-18 主动放弃（not planned）：孤儿分段按丢失接受，不再加保护规则。依据是 audit agent 的口径——根因 #224 与观测 #225 上线后，两节点孤儿统计均为 0（`0 in 0 sessions`），保护规则对当前不发生的场景只会增加旧 worker 的磁盘占用。PR [#229](https://github.com/fuyucn/douyin-rec/pull/229) 未合并已关闭，分支 `codex/issue-226-orphan-guard` 保留；若将来重现孤儿，重开 #226 并以当时 base 重建。

- [x] **T-57 时区口径遗留三处（issue [#158](https://github.com/fuyucn/douyin-rec/issues/158)，#155 审查遗留）**
  — 2026-10-16 完成。PR [#162](https://github.com/fuyucn/douyin-rec/pull/162) 已合并并随 0.0.149 部署；三种宿主时区全量结果一致。issue #158 已 close。
  **做什么**：① 带 `<dataRoot>` 的隐藏命令按该数据根的库读时区；② 库不存在时保留继承的有效 TZ；③ 节点侧管线 spec 缺 `timeZone` 回落进程生效时区。
  **为什么**：非默认时区节点上「段被删空」兜底日期与文件名对不上；自定义库路径下子进程被覆盖成默认时区；节点侧与边录边传口径不一致。
  **验收**：三处各有回归用例；全量 test / typecheck / arch:check 通过。

- [x] **T-56 标题/产物名/场次键/默认日期统一按设置时区（issue [#155](https://github.com/fuyucn/douyin-rec/issues/155)）**
  — 2026-10-16 完成。PR [#157](https://github.com/fuyucn/douyin-rec/pull/157) 已合并并随 0.0.149 部署；实测录制节点系统时区为 UTC、分段文件名与场次键均为北京时间。issue #155 已 close。
  **做什么**：审计全部生成日期的入口并统一为 `settings.timezone`（缺省北京）：分段文件名、streamKey、会话名还原、
  独立 CLI 入口、前端默认日期。**为什么**：宿主机/浏览器为美西时晚间（北京次日）场次日期错一天。
  **验收**：美西宿主机/浏览器下日期均为北京日期；每个入口有回归用例；全量 test / typecheck / web build 通过。

- [x] **T-52 收口混合容器目录缺段修复（issue [#143](https://github.com/fuyucn/douyin-rec/issues/143)，最小修复）**
  — 2026-10-16 完成。PR [#144](https://github.com/fuyucn/douyin-rec/pull/144) 已合并进开发分支并随 0.0.149 部署；隔离 dev 集群用真实直播间录像复现混合容器目录：拉取 4 个文件、两段都进合并、成品时长 189.865s = 177.832 + 12.023（修复前成品约为各段合计六成）。issue #143 已 close。
  **做什么**：①pull 带会话边车（`NodeRecording.sessionJsonPath`，缺失则不带，旧 bundle 兼容）；
  ②CLI `merge`/`burn` 与 scan/web 合并共用 `groupSessionsInDir`，读边车认节点侧已转换的 mkv/mp4 分段；
  ③合并前兜底：拉进 stage 的视频分段有未被会话认领的 → 本场 `needs_manual` + 告警，不合并、不上传、不删源。
  **为什么**：节点侧原地替换（T-51）后混合容器目录收口会静默丢整场会话，成品缺段且 job 照常往下走。
  **验收**：混合容器全部会话进合并；边车缺失转人工且不删源；旧 bundle 无 sessionJsonPath 行为不变；CLI merge 认 mkv；
  全量 vitest + typecheck + bundle 通过。不改输出格式作用位置/终态转换/锁定口径（属 `plans/036`）。

- [x] **T-51 输出格式选项:按产出形态原地替换容器（issue [#137](https://github.com/fuyucn/douyin-rec/issues/137)）**
  — 2026-10-16 完成。两个 stacked PR（存档侧 [#138] → 节点侧原地替换 [#139]）已合并;后续 [#143] 修复了收口丢失已转换会话的缺口(混合容器成品时长 = 各段合计)。
  输出格式语义在第一期收敛为「只作用于清理后存活、用户最终拿到的文件」:无后处理任务封口转换走每节点任务表;有规则任务处理中途不转、收尾后转存活源分段;上传固定 mp4;本地无留存时锁定格式选项;合成所选跟随输出格式。
  **验收(部署 0.0.149 后 dev 集群真实场次)**:节点侧替换生效、控制组锁定符合预期、存档侧容器正确、混合容器合并无丢段、收尾转格式后修改时间不变且无重复上传。issue #137 已 close。
- [x] **T-55 后处理插件化第一期:Processor 契约 + 每节点持久任务表 + 留存文件转所选输出格式（计划 [plans/036_processor-plugins.md](plans/036_processor-plugins.md)）**
  — 2026-10-16。切片 T1 [#151] → T3 [#153] → T6 [#156] → T8 [#161] → T9a [#164] → T9b [#168] → T11 [#165] 全部经独立审查合并;另含 #143 收口丢段最小修复、#155/#158 时区口径、#160 封口队列遗留、#137 输出格式交付。部署 0.0.149 后在隔离 dev 镜像集群用真实直播间录像逐项验收(混合容器合并时长=各段合计、封口转换走任务表、收尾转格式且修改时间不变/无重复上传、远端入队越权全拒、合成所选跟随输出格式、标题按北京时间),除 issue [#160](https://github.com/fuyucn/douyin-rec/issues/160)(其 1/2/4 项已修并验收,票本身待独立复核后 close)外均已 close。第二期(merge/burn/上传迁表 + 队列页)待第一期稳定 ≥2 周后细化。

- [x] **T-48 界面把 stage 统一称「存档」,不投稿时锁定清理存档开关（issue [#135](https://github.com/fuyucn/douyin-rec/issues/135)，2026-10-15）**
  — 2026-10-15 认领，swe-loop 执行，分支 `codex/issue-135-archive-wording`（PR #136），base `feat/hub-optimization`，已合并并部署（`0.0.136`）。
  **做什么**：用户可见的 stage / 只合成 文案统一改为「存档」；不投稿时锁定「清理存档」并写回关（后端只合成路径本就不执行该清理）；清理开关改正向「投稿后保留存档」。存储与配置字段名不动。
  **验收**：锁定与取反往返有 vitest + 变异；中英文案无用户可见 stage 残留；全量测试 / typecheck / web build / i18n 检查通过。
  **验证（2026-10-15，dev 多节点镜像档实跑）**：界面切简体中文核对 —— 流程摘要显示 `plain → 存档`、上传区显示「只存档,不投稿(留存档待人工)」、
  产出形态徽标显示「存档」，无 stage 残留；「投稿后保留存档」开关为禁用态（可访问性属性 aria-disabled 为真、底层输入 disabled），
  强制点击不翻转（回读仍为开），提示「不投稿时存档就是成品,不会被清理;开关已锁定为保留」。
  **收口**：已 close（2026-10-15），依据写在该票评论。

- [x] **T-47 房间 / Hub 规则 / 任务三处表单按依赖重排（issue [#126](https://github.com/fuyucn/douyin-rec/issues/126)，2026-10-15）**
  — 2026-10-15 认领，swe-loop 执行，stacked PR [#127](https://github.com/fuyucn/douyin-rec/pull/127)→[#128](https://github.com/fuyucn/douyin-rec/pull/128)→[#129](https://github.com/fuyucn/douyin-rec/pull/129)→[#130](https://github.com/fuyucn/douyin-rec/pull/130)→[#131](https://github.com/fuyucn/douyin-rec/pull/131)→[#132](https://github.com/fuyucn/douyin-rec/pull/132)，最底层 base `feat/hub-optimization`，已合并并部署（`0.0.136`）。
  **做什么**：前端字段依赖收口到一个纯模块（边录边传可用性直接复用 core `resolveRollingPolicy`）；三处表单共用「录制→节点→处理→上传→清理→通知」分区，上传区「上传方式」三选一（收播后 / 节点侧 / 边录边传），不可用项给原因、失效自动回落；顶部流程摘要。
  **顺带修**（均浏览器实测复现）：Hub 规则弹窗定时窗口静默丢失；新建规则把表单默认值写到源任务；规则开关文案称「录制不受影响」实为全房间暂停；任务弹窗未登录保存会改写登录态开关。
  **验收**：依赖矩阵 vitest 覆盖；三处表单保存往返不丢字段；`pnpm test`/`typecheck`/web build 绿。
  **验证（2026-10-15，dev 多节点镜像档实跑）**：三条表单逐条保存并回读 —— 任务弹窗（分段 1800→300、窗口 10:00-12:00、输出格式 原始→MKV）、
  Hub 规则弹窗（分段 120、窗口 00:00-00:01，写入源任务并回读一致，确认定时窗口不再静默丢失）、统一房间面板（分段 240、窗口 08:00-09:00）
  均与后端存储一致；三处均为分区布局 + 顶部流程摘要，输出格式锁与原因按后端下发的锁定原因显示。
  **收口**：已 close（2026-10-15），依据写在该票评论。
  **待决（另议）**：「只关处理、录制照常」现有规则模型无法表达，是否拆独立处理开关。

- [x] **T-36 节点侧上传补磁盘水位闸门（issue [#8](https://github.com/fuyucn/douyin-rec/issues/8)，已 close 2026-10-13）**
  — 2026-10-12 认领，PR [#10](https://github.com/fuyucn/douyin-rec/pull/10)（分支
  `codex/issue-8-node-upload-disk-gate`，base `feat/hub-optimization`，sub-agent 独立 worktree 实现，
  **已由 review agent 合并（2026-10-13，merge commit `<sha>`），0.0.87 已部署，issue 已 close**）。
  **做什么**：`shouldUseNodeSideUpload` 或其 executor 增加一道磁盘水位闸门 —— 节点剩余空间低于阈值时不选
  节点侧、回落 pull 回 master，并记明回落原因。**为什么**：节点盘满时仍走节点侧 → remux 写盘 ENOSPC →
  ssh rc≠0 → 保守转人工（2026-10-12 多场即该簇）。**验收**：阈值与 reconciler `diskMinGB` 同源；
  vitest 覆盖「低于阈值回落 / 等于高于阈值照常 / 阈值未配置向后兼容」；`pnpm test` + `typecheck` + `bundle` 绿。
  **边界**：不自动重传、不删源、不改 hub 规则 —— 仅新增一道「不选节点侧」的判定。
  **实现完成**：纯判定 `diskWatermarkGate` + 执行器插入闸门 + 组合根两处注入 `resources.diskMinGB ?? 10`
  （与 reconciler 同表达式同源）；自审修 2 项（读数缺失展示串、执行器层覆盖缺口），另核查边界 / 一致性 / 分层。
  验证 101 文件 / 1283 用例通过、typecheck exit 0、bundle `0.0.82`、架构文档 check 一致。
  **rebase 收敛**：与已合并的 #6（`0.0.81`）在架构文档与版本号撞车 → 重放到最新 base，架构文档重新生成、
  测试文件两边用例都保留、版本推进到 `0.0.82`；分支现为单提交 `73dfaf6`，PR `mergeable=MERGEABLE`。
  **收口**：已 close（2026-10-13）。线上实跑：master job.log 出现 `剩余磁盘 4.4GB < 阈值 10GB → 回落 pull 回 master`
  （16:12Z/16:39Z/16:49Z 三次），该场改走 master 拉取后正常 done；高于阈值（12.1–21.7GB）照常节点侧。（2026-10-13）

- [x] **T-39 流程补 review 环节：PR 独立审查通过后由 agent 自动合并（issue [#14](https://github.com/fuyucn/douyin-rec/issues/14)，2026-10-13）**
  — 2026-10-12 用户要求（「流程中增加一个 review agent，他 review 完提交的 PR 之后通过了，就可以合并了，
  不需要我来操作」）。**做什么**：在自动流程里加「PR 自动 review + 合并」heartbeat —— 对每个 open PR
  派 `fork_context:false` 的**新会话**只读审查，按「review 门禁」逐条核；**门禁全过 → review agent 直接
  `gh pr merge --merge`**（base 保持 `feat/hub-optimization`，不删分支）；不通过 → 打回并列缺口，保持
  `in-progress`。合并后按「四不 close」收口 issue。**为什么**：实现 heartbeat 只开 PR，合并一直留给人，
  闭环断在环 4 入口，且实现与审查同会话 = 自我审查不可信。**验收**：三份文档口径一致
  （实现只开 PR / review 通过即合并 / **部署仍由人做**）；review heartbeat 配置落盘并 ACTIVE；
  首个样本 PR 走通「审查 → 合并」。**边界**：review agent 不改实现代码、不部署、不跳过门禁；
  不删任何 `.xml`/`.ass`；不碰 `recording===true` 的任务。

- [x] **T-35 中间产物→规范上传名改同盘硬链接（issue [#6](https://github.com/fuyucn/douyin-rec/issues/6)，已 close 2026-10-12）**
  — 2026-10-12 认领，PR [#9](https://github.com/fuyucn/douyin-rec/pull/9)（分支 `codex/issue-6-stage-hardlink`，
  base `feat/hub-optimization`），**已由人合并**（merge commit `<sha>`，版本 `0.0.81`），issue 已按
  「四不 close」门禁收口 close。
  **做什么**：节点侧分段管线 + master 分段管线的「中间产物 → 规范上传名」由真拷贝改同盘硬链接优先、
  失败回落复制（`linkOrCopySync`），降低上传期 stage 峰值占用。**为什么**：真拷贝使峰值翻倍，
  盘满时 remux ENOSPC 转人工。**验收**：同 inode 断言 + 硬链接失败回落 + 续跑不重复 remux 的回归用例；
  `pnpm test` / `typecheck` / `bundle` 绿。
  **实现完成**：sub-agent 独立 worktree（`fork_context: false`），自审修 3 项（架构文档漂移、账本句柄泄漏、
  排除就地写入风险）；验证 101 文件 / 1276 用例通过、typecheck exit 0、bundle `0.0.81`。
  **仍未部署**：部署后需人工实跑一场（不烧录 + 节点侧上传的房间）核对上传期 inode 与整场峰值。

- [x] **T-34 自强化循环开发落地** — 完成 2026-10-12（issue [#4](https://github.com/fuyucn/douyin-rec/issues/4) 已 close） — 提案 issue [#4](https://github.com/fuyucn/douyin-rec/issues/4)。
  文档部分已完成：`docs/self-reinforcing-dev.md`（五环闭环 + 每环门禁 + 指标口径）、
  `docs/agent-workflow.md`（五环总览 + 四不 close + 指标与闭环回写）。
  **本轮补齐剩余**：①新增只读指标脚本 `scripts/reinforce-metrics.py`（默认不写文件，
  `--write` 落 `docs/metrics/<date>.md`），聚合 done/needs_manual/failed、疑似假失败率、
  master stage 与（可选）节点卡死残留、近 30 天已关闭 issue 的开单→收口时长；②首个基线
  报告 `docs/metrics/2026-10-12.md` + 文档「指标记录」表；③`.github/ISSUE_TEMPLATE/`
  的 enhancement/incident 模板在「验收标准」默认写入「部署核对版本 + 实跑验证 + 至少一项回写资产」。
  **验收**：指标能自动计算并写入文档（已跑通）；新增修复类 issue 的验收标准默认含「验证 + 回写」。
  本轮只改文档 / 脚本 / 模板，未改任何录制、上传、删除、部署行为，未部署、未 commit。
  **自动化已注册（2026-10-12）**：环 5「指标回写」heartbeat（`FREQ=DAILY;INTERVAL=2`，9:00）
  跑 `--days 7 --write` 并追加「指标记录」，退步/复发才通知；环 1 值班 Audit（120min）与
  环 2 issue 监听（5min）、环 4 部署 guard 由既有部署 heartbeat 承担。
  **自动 gate 升级（2026-10-12，用户拍板方案 1）**：环 2 改为**自动 triage**（危险类 → `needs-decision`
  等人；证据充分 + 低风险 + 可测试 → 自动 `accept`；证据不足 → 自动 `decline` 写原因）；
  环 3 新增**自动实现** heartbeat（10min，消费 `accept` 且无 `in-progress` 的票 → 打 `in-progress` +
  留言认领 → 分支 + **开 PR**，串行一次一条）。**人只做三件事：合并 PR、部署、危险类拍板。**
  边界写进 `docs/agent-workflow.md`「自动 gate」与 `docs/self-reinforcing-dev.md` 环 2/3 + §5。
  **闭环现状**：1/2/3/5 自动；4 拆开——合并 PR 与部署由人做，**close 由实现 agent 按「四不 close」门禁执行**。
  issue [#4](https://github.com/fuyucn/douyin-rec/issues/4) 已按新门禁收口 **close（2026-10-12）**。

- [x] **T-33 边录边传：已封口分段确认上传后再删源** — 2026-10-12 认领（GitHub #3）。计划 `plans/031_rolling_segment_upload.md`。
  评论约束：做成任务配置里的开关，类似节点侧上传，默认关闭。可以不照单全收，但要在 PR / issue 里写理由。
  **为什么**：整场录完才上传，多房间同时在录时节点盘会先满（某 worker 49G 写满，两场 `needs_manual` 无 BV）。
  **做什么**：任务配置加 `rollingUpload`（默认 false）；只处理已封口分段；winner 段确认（BV / 分 P ack）
  后才删该段视频；落败节点同一段在 winner 封口胜出后删；不碰正在写的文件；低水位拒绝新开录、
  不删未确认源腾空间；`.xml`/`.ass` 留到整场结束。
  **验收**：计划里的不变量有对应测试；实现前不改线上行为；与 `plans/024`（产出形态）开关独立。
  **实现完成（2026-10-12）**：分支 `codex/issue-3-rolling-upload`（worktree）。
  core 纯判定 `packages/core/src/rolling.ts`；录制端执行体 `packages/app/src/rolling-upload.ts`（每会话一实例，
  封口才传、ack 才删、失败转人工不重传、sidecar 重启幂等 + 段号单调续号）；manager 加 `makeRolling` 工厂接缝；
  master 识别短路（scan 读 `.rolling.json`、pipeline 见 `rolling.bv` 直接 done 绝不重复建稿）；
  daemon 磁盘水位闸门（拒绝新开录、不截断当前）；CLI/`record`/web 开关 + `Task`/`RemoteTaskSpec`/DTO 全链路透传。
  **不采纳**原文「落败节点同段立刻删」（理由见 plan：边录边传在选优前发生，跨节点删会丢唯一副本；
  单节点闸门下不存在落败节点、多节点不启用）。
  **验证**：`pnpm test` 1230 passed（仅 2 个与本次无关的基线固有失败：`architecture-docs` 生成物漂移、
  pipeline 分段核验观察期用例——均在基线 `4dbbaec` 上同样失败）；`pnpm typecheck` 通过；web `pnpm build` 通过；
  `pnpm bundle` 出 `0.0.75`。**版本**：本 worktree 基线 0.0.74 → bump 0.0.75；与主工作区未提交的 0.0.76–0.0.79
  合并后统一为 **0.0.80**（合并提交里改的，见 package.json）。
  **合并完成（2026-10-12）**：合并进 `feat/hub-optimization`（merge commit `<sha>`，与主工作区 0.0.76–0.0.79 汇合，版本统一 **0.0.80**）；合并后整树 `pnpm test` **1270 passed**、`pnpm typecheck` 通过、`pnpm bundle` 出 0.0.80。**未部署、未 push**（远程无 `feat/hub-optimization`，是否 push 待用户决定）。
  **部署完成（2026-10-12）**：三节点均升到 **0.0.80**（local `0.0.80-66feff`、两台 VPS `0.0.80-88d10e`），
  经 `scripts/auto-deploy.sh`（stage first → vps1 → migrate）在部署 guard 全空闲时执行；worker id → nodeId 迁移完成（无改动，已备份）。
  **部署后无回归**：`/api/hub/workers/status` 三节点全 `ok`、`/api/tasks` 16 任务正常、`/api/hub/queue` 正常；
  部署产物内含本次 `rollingUpload`（grep 12 处）与 0.0.76–0.0.79 节点侧修复（`_node-result`）。
  **仍待办**：边录边传的**真实链路**验证需一场开了该开关的录制（未做——需用户指定一个房间开开关）。
  **仍未 push**（远程无 `feat/hub-optimization`）。

- [x] **T-29 分段模式下多会话(断流重连)的烧录分 P 丢失(真缺陷)** — 2026-10-09 用户发现
  `douyin.63171491268`(什么鱼)稿件 P1-P6 齐全但 livechat 只有 P7-P9(会话1 的 3 段),会话2 的 3 段
  livechat 全丢。
  **根因(读源码 + 真实 xml 复现)**:`segment-pipeline.ts` 的弹幕窗口用**整场单一 `globalOffset`** 累计,
  而窗口是相对**该段所属会话**的 xml 切的(`video_start_time` = 该会话起点)。断流重连产生**新会话 + 新 xml**
  (时间轴从 0 重起),沿用整场 offset → 新会话各段窗口整体错位到该会话时长之外 → 窗口内 0 条弹幕 →
  `窗口内无弹幕,跳过` → 这些分 P 的 livechat 全不产出。实测复现:会话1 三段 10128s、会话2 三段;
  旧代码给会话2 的窗口是 [10128,13729]/[13729,17330]/[17330,20178],而会话2 xml 只覆盖 ~10050s → 0 命中;
  按会话累计后 [0,3601]/[3601,7202]/[7202,10050] → 命中 140/302/307 条。
  **同类风险(一并修)**:分组计划可能把**跨会话**的段合进同一个分 P(只有一份 xml,窗口并集却用其中一个 xml)
  → 同样错位。已按会话边界切开分组。
  **修**:抽两个纯函数 `sessionWindowOffsets()`(按 xml 路径分桶累计)与 `splitGroupsBySession()`(按会话切组),
  pipeline 接入;删除整场 `globalOffset`。
  **验收**:新增 `packages/orchestrator/src/segment-pipeline.test.ts`(7 用例;已验证「还原旧实现即 2 例失败」);
  `pnpm test` **902 全过**、`tsc --noEmit`、`pnpm bundle`(`0.0.47`,产物已无 `globalOffset`)。
  **部署**:`0.0.47` 已上线 master + VPS1 + VPS2(三节点 ok)。
  **受影响的历史稿件**:`<房间>` 10-07 与 10-09 两场(10-07 稿件 `BV1xx` 3 个 livechat 全丢)。
  源 `.ts` 已被 cleanup 删除 → **无法补烧**,只能保留现状(弹幕 xml 仍在节点,但视频已删)。
  **另一类同症状但不同根因**:`68133201791`(凌晴)10-09 两场 `danmuCount:0`(xml 全空,取不到弹幕)
  → livechat 也无产物;那是弹幕采集问题(见 T-9),非本 bug。（2026-10-09）
- [x] **T-27 hub 上传撞 `21566 投稿过于频繁` → 整场转人工（真缺陷）** — 2026-10-09 实况:
  `douyin.76601480575`（汪汪想不到）hub 建稿两次均报 `code: 21566`,重试 1 次后转 `needs_manual`,
  白等一场;人工补传成功（`BV1xx`,3 分 P）。
  **根因(读源码 + 实测双向确认)**:`packages/app/src/upload/biliup.ts` 调 `biliup upload` **未指定
  `--submit`** → biliup CLI **默认走 app 提交接口**(`entry.rs`:`submit.unwrap_or(SubmitOption::App)`),
  而 app 接口(`member.bilibili.com/x/vu/app/add`)**更易触发 21566 风控**(biliup 自己的 server 端因此
  在 `server/common/upload.rs` 把默认改成 web;issue biliup#1609 / #1762)。叠加第二处缺陷:
  `core/src/upload-contract.ts` 的 `isUploadRateLimited` 只认 `601`,**不认 21566** → 命中后只退避
  60s 重试(仍处风控窗)→ 二次失败 → 转人工。
  **修**:①`buildUploadArgs`/`buildAppendArgs` 显式 `--submit web`(env `BILIUP_SUBMIT` 可覆盖,
  非法值回落 web);②`isUploadRateLimited` 加认 `code: 21566`/`投稿过于频繁`;③compose/.env.example
  加 `BILIUP_SUBMIT` 透传;④`upload-recording-today` skill 同步加 `--submit web`(唯一权威)。
  **验收**:`pnpm test` 894 全过(+6 用例:submit 默认/覆盖/非法回落 + 21566/601/普通错误识别)、
  `tsc --noEmit` 通过、`pnpm bundle` 产物含 `BILIUP_SUBMIT` 与 21566;本机实测
  `biliup ... --submit web upload P1 P2 P3` 建稿成功拿 `BV1xx`(水印 `state:0` 已确认)。（2026-10-09）

- [x] **T-28 `{title}` 渲染为空的真凶 = 录制节点跑的是**旧 bundle**(非代码缺陷)+ 跨场标题串台(真缺陷)**
  — 2026-10-09 实况:`BV1xx` 稿件名 `汪汪想不到_2026-10-09_ 直播回放`(双下划线 = `{title}` 空),
  当天 12 场 hub 上传**全部**如此。
  **根因 ①(部署滞后,非代码 bug)**:T-20 的侧car `title` 修复(`f8e7543`,10-08 23:00 PDT)**只存在于
  master 容器 + VPS 源码**,而该场由 VPS2 录制;VPS2 当时跑的进程 `PID 465892` **启动于 10-08 20:09 UTC**
  (早于修复),直到 10-09 15:59 UTC 才重启换新 bundle。该场(UTC 12:36:30→15:32:31)整段落在旧进程上 →
  `session.json` 无 `title`。**证据**:同一 VPS2 重启后新录的场(如 15:59 之后的 session)已带 title;
  VPS1 当前录制中(新 bundle)`不想卷了` 的 session.json `title:"天蝎"` 与抖音 API 一致。
  **根因 ②(真缺陷,已修)**:同一录制进程**跨场**(下播 → 主播重新开播)时,`RecordingSession.liveTitle`
  不清空 → 第二场的 `session.json` 沿用**第一场**的标题。**复现**:`video-rec-2 task 11` 20:36 那场收播后
  进程继续轮询等下一场(日志 15:32:50「主播已下播…等待下次开播」),若第二场开播即张冠李戴。
  **修**:`packages/manager/src/index.ts` 的 `onLive` 里,`offlineNotified`(onOffline 已查权威
  `getLiving=false` 确认下播)时清空 `liveTitle`;抖动断流(仍在播)不清,保留同场首值。
  同时删掉 onLive 里的 sidecar 补写(onLive 恒先于 onSegment,补写会误用 `lastXmlPath` 覆盖**上一场**
  的 sidecar —— 实测踩到)。
  **验收**:`pnpm test` **895 全过**(+1 用例 `T-20b`:下播→第二场用第二场标题;已验证「移除修复即失败」)、
  `tsc --noEmit` 通过、`pnpm bundle`(`0.0.46`,产物含 `offlineNotified&&(this.liveTitle="")`)。
  **线上修复**:`BV1xx` 稿件名经 web edit 接口改为
  `汪汪想不到_2026-10-09_养着不烧心 直播回放`(`{title}=养着不烧心`,与抖音 API 一致;水印仍 `state:0`,
  仅自己可见未变)。
  **遗留**:其余 11 场当天上传(10-09)同样 `{title}` 空,均系旧 bundle 所致 → 待 `0.0.46` 部署后不再复现;
  **已完成(2026-10-09)**:① 11 场标题全部修正(`{title}` 用抖音 API 当场标题填充);② `0.0.46`
  已部署到 master + VPS1 + VPS2(三节点 `0.0.46`,hub worker status 全 ok)。批量改标题的实现注意点:
  `x/vupre/web/archive/view` 对本机 IP 返 **412 风控** → 改走 biliup 同款 **app 接口**
  (`x/client/archive/view` 读 + `x/vu/app/edit/full` 写,access_key 签名);payload 只传 Studio 字段
  且必须带 `aid`(否则 21001/-400)。水印 `state:0` 逐稿复核未被 edit 改动。（2026-10-09）

- [x] **T-10 本机抑制也要走能力门控** — `localSuppressedSourceTaskIds` 原只看 `workers` 勾选,不看
  `requires`:若远端缺能力(reconciler 会排除它)而本机又被抑制 → **两头都不录**的静默漏录。
  **修复**:能力门控纯函数(`satisfiesCapabilities` 等)**从 orchestrator 下沉 @drec/core**(app L4 不能依赖
  orchestrator L4.5,且两处判定必须同一真理源;orchestrator 保留 re-export);本机抑制改为「远端存在 +
  能力 ⊇ requires」才算有人接;拿不到能力信息时**不抑制**(安全默认)。
  **验收**:hub-store +2 用例 / `pnpm test` 886 全过 / typecheck / bundle(`0.0.43`);layering 通过。(2026-10-08)

- [x] **T-20 直播间标题未采集 → 稿件 `{title}` 渲染为空**（bug） — **根因(2026-10-08 实测)**:
  ① 录制侧 `session.start` 只传 anchorName(平台 `getStream` 只在 living 时才有 title,开播前无从得知);
  ② manager 的 `onLive` 收到 `ev.onLive({title})` 但**不更新 `liveTitle`** → `<recordings>/*.session.json`
  永远无 `title` 字段;③ `scan.ts` 读不到 → pipeline `titleCtx.liveTitle` 空 → `{title}` 渲染为空。
  **修复**:manager `onLive` 里接收 `i.title`,首个非空值写入 `liveTitle` 并**立刻刷新 sidecar**;
  保留首值(重连不被空值清掉)。全链路 `getStream().title → probe.title → onLive({title}) → sidecar` 打通。
  **验收**:`test/session.test.ts` +2(开播时才拿到标题 / start 时已知标题 → sidecar 均有 title);
  `pnpm test` 884 全过 / typecheck / bundle(`0.0.42`)。(2026-10-08)

- [x] **T-23 仓库状态对齐(HEAD 断裂 / 生产跑未提交代码)** — 计划 `plans/028_repo_state_reconciliation.md`。
  **实测确认**:HEAD 单独 checkout 有 7 个真实类型错误(`requires`/`capabilities`/`ensureNodeIdentity`/
  `douyinApiMode` 定义侧全在 WIP);生产 `0.0.32-661663` 跑的是仓库里不存在的构建。
  **做法(按 plan 的「定义侧→消费侧」切分,实测每个 commit 都 typecheck 绿)**:
  ① `dfc659e` 定义侧(能力门控/节点身份/API 模式类型与实现 + 新模块);
  ② `552d792` 消费侧(reconciler/cli/web/danmu 引用 + 测试);
  ③ `f10e25b` 归档(审计文档/plans/026/运维脚本/架构图再生成/AGENTS.md 可提交)。
  **用户裁决 3 个未决问题**:脚本提交(非 gitignore)、`plans/026` 提交、T-17 脚本现在提交 —— 均按「提交」处理。
  **验收**:干净 worktree(真实 `pnpm install`)`tsc` ✅ / `pnpm test` **869 全过** ✅ / `pnpm bundle` ✅;
  工作区干净(`git status` 空);TODO 每个 `[x]` 可追溯。(2026-10-08)

- [x] **T-24 快手「无法获取直播」根因修复(取流改回页面优先 + 递进退避)** — **真凶与 IP 无关**:
  `livedetail` API **已被平台下线**(2026-10-08 实测:对真房间号/主播 id/乱码/空参数都返回同一 634 字节桩,
  `result:2`+`living:false`+`playUrls` 全空)→ 旧「API 优先且说没在播就不回退页面」让**任何节点**
  (含 IP 干净的 VPS1/VPS2)都报 `living:false`、永不回退页面 → 任务 75 一直「等待开播」。
  **修复**(`9db3d31`):`getStream`/`getLiving` 改回**页面优先、API 仅兜底**;API 只认「拿到可播流 URL」,
  拿不到一律 `null`(绝不 `{living:false}`);页面失败+API 桩 → **抛错**(未知,不静默);HTML 含限流文案 → `throttledReason`;
  持续风控探测间隔**递进退避** 5→10→20→30 分钟封顶(record-engine)。
  **实测**:同一在播房间,旧代码在 VPS1/VPS2 = `{living:false}` → 新代码 `{living:true, url:hw-origin...flv}`;
  本机(被限流)= `{living:false, throttledReason:"请求过快，请稍后重试"}`。
  **验收**:`pnpm test` 876 全过 / typecheck / bundle(`APP_VERSION 0.0.38`);文档 `docs/kuaishou-rate-limit.md` 补「修复 3」。(2026-10-08)

- [x] **T-25 快手限流:对照外部同类问题 + 补全浏览器请求头** — 参考 48tools#128(症状与我们 task 75
  一致,作者判定风控/被拉黑、建议国内 IP + 不要频繁刷新)、48tools v4.17.0(称「浏览器 fetch 替代 got
  解决请求过快」)、ordinaryroad live-chat-client(`livedetail` 的 `result:2`=请求过快、`400002`=需要验证,
  仅 1 正常 / 671·677 未开播,其余抛异常)。
  **我们的 A/B 实测(同一被限流出口,证伪)**:浏览器 fetch 的收益**不可复现**(第 2/3 轮 Node 与浏览器
  均被限流)→ 决定性变量是**请求速率**(48tools 是点击时请求一次,不轮询;我们已用 5 分钟 + 递进退避覆盖)。
  **采纳**:补全真实 Chrome 请求头(`Accept`/`Accept-Language`/`sec-ch-ua`/`sec-fetch-*`/
  `Upgrade-Insecure-Requests`,不手写 `Accept-Encoding`)。**未采纳**:浏览器 fetch 兜底(收益不可复现 + 成本高)。
  **验收**:`pnpm test` 878 全过 / typecheck / bundle(`0.0.40`);文档补「外部同类问题与解法对照」。(2026-10-08)

- [x] **T-15 节点自报稳定身份（nodeId）** — worker 首次 `serve`/`_node-id` 时生成并持久化
  `<root>/config/node.json`（**nodeId = 16 字符 hex 短 hash**（8 字节随机）+ hostname + createdAt），
  **此后永久不变**（跨重启/换 master/迁移）。短 hash 而非 uuid v4：36 字符在 UI/日志/URL 偏长；
  8 字节 hex 碰撞概率 2^-64 量级足够，且只含 `[0-9a-f]` 满足 worker id 路由字符集。
  master 经隐藏命令 `_node-id` 读它，UI「添加节点」的**测试连接**顺带返回 nodeId → 新建 worker 用它
  作 id（不再自分配 `worker-N`）。**为什么**：旧 id 由 master 按 seq 分配 → 删了重建就换号，规则里引用的
  id 变幽灵、身份丢失。**验收**：`pnpm test` 854 全过（+节点身份 4 用例、显式 id 3 用例）；真机 VPS1
  实测生成 `node.json` 且幂等（复跑同一 nodeId）。（2026-10-08）
  - 自审发现：`process.env.HOSTNAME` 在 ssh 非登录 shell 里为空 → 改用 `os.hostname()` 兜底;
    并给 `ensureNodeIdentity(root?)` 加可选 root（master 探测 local worker 时 dataRoot 可能 ≠ 自身 drecRoot）。
  - 兼容：旧 bundle 无 `_node-id` → `nodeId()` 返回 null,UI 回落旧的自分配行为(不阻断)。

- [x] **T-14 对照上游 1.17.4 查漏补缺（vendored 副本）** — 把上游 1.17.4 的 TS 逐个转译后与我们的
  vendored JS 做归一化 diff，补齐缺失的上游修复。**补入**：① 电台判活（`room_status===1` /
  `enter_mode==1`）；② `isLiveRadio` 全链路透传（`douyin_api.js` 4 处 + `stream.js` `getInfo` +
  `index.d.ts`）；③ 电台优先 `mobile` 取流；④ `userHTML` 的 `stream_url` 构造（`flv_pull_url` 重建、
  `or4`→`origin`）；⑤ `getFormatPriorities`（`preferAlternativeStream`）。**顺带修掉我们的历史 bug**：
  `getRoomInfoByUserWeb` 误标 `api:"webHTML"`（应为 `userHTML`），会让 `getRoomInfo` 的返回分支错判。
  **为什么**：这些缺失会导致**电台直播判活失败 → 漏录**、`userHTML` 路径取不到流。
  **验收**：`pnpm test` 847 全过；实测普通直播间取流/弹幕仍正常、`isLiveRadio` 正确透传；
  对照清单写进 `packages/douyin-live/src/stream/SOURCE.md`「上游修复对照」。（2026-10-07）
  - 自审发现：`isLiveRadio` 是**主播属性**而非「正在播」——实测未开播电台房间 `isLiveRadio:true` 且
    `living:false`。上游把 `room_status===1` 当 living 是「宁可多判也不漏录电台」的取舍，照抄并记入
    SOURCE.md 备忘。
  - 仍未同步（不影响我们路径，已在 SOURCE.md 记录）：`getRoomInfoByUserWeb` 的早退结构差异（功能等价）。

- [x] **T-13 抖音 API 模式加入 UI 设置（可选）** — 全局设置 `settings.douyinApiMode`，UI「设置 → 引擎」
  下拉可选 `balance`(默认)/`web`/`webHTML`/`mobile`/`random`。链路：设置 → `GET/POST /api/douyin-api-mode`
  → spawner 读 getter 注入子进程 `DOUYIN_REC_API_MODE` → `douyin-live` 的 `resolveApiMode()` 消费（取流/
  判活/主播名/弹幕 liveId 全走它）。契约常量在 `core`（`DOUYIN_API_MODES`/`normalizeDouyinApiMode`）。
  **为什么走 env 而非 Platform 参数**：`getStream(channelId,quality,cookies)` 是三方平台契约，不该加抖音
  专属参数；且这是全局设置、非 per-task。**验收**：`pnpm test` 847 全过（+4 API 用例）；真子进程实测
  `DOUYIN_REC_API_MODE=web node dist/douyin-rec.mjs probe` 取到流；非法值回落 balance。（2026-10-07）
  - 自审发现①（真缺陷）：UI 可选 `webHTML` 但取流用它**恒失败**（streams=0）。已补上游 1.17.1 修复
    —— `stream.js` 把 `webHTML` 与 `userHTML` 一并改回 `web`（取流路径），弹幕 liveId 路径不受影响。
  - 自审发现②：`setDouyinApiMode` 应存**归一后**的值（而非原样），否则设置里留非法串、UI 回显与生效值
    不一致。已改。
  - 自审发现③：`server.ts` 的路由名联合类型需同步加 `getDouyinApiMode`/`setDouyinApiMode`（typecheck 抓到）。

- [x] **T-11 单一真相源：`AGENTS.md` 为准，`CLAUDE.md` 变 `@AGENTS.md` 指针** — 把 `CLAUDE.md` 独有且
  仍有效的实质内容并入 `AGENTS.md`（弹幕健康监控/onLive 契约、数据根 `DOUYIN_REC_ROOT`、时区
  `applyTimezone`、hub 角色/数据流/选优/pipeline/SyncLedger/硬标准常量、`_recording-status`、
  `DownloadEngine`、ffmpeg `Opening` 解析、`patches/`+`bin/` 布局）；修掉失效引用（`plans/030` 不存在 →
  指向 `packages/core/src/platform.ts`；`Platform` 字段更正为 `defaultQuality/defaultEngine`）；
  修掉署名矛盾（实况：全仓 87 提交均用 `Co-Authored-By: Codex Opus 4.8`）。`CLAUDE.md` 压成 10 行指针
  （含 `@AGENTS.md`）；**取消 `.gitignore` 对 `AGENTS.md` 的忽略**，使规则可被提交。（2026-10-07）
  - 自审发现：反向 diff 出 24 个旧文档独有标识符，逐一核实 → 13 个确为过时项（`merge-recording-today`
    技能已不存在、`danmuProvider`/`live_poll` 字段已删、`Claude-Session` 废弃），其余全部补入。
- [x] **T-1 能力门控（capability gating）** — worker `capabilities` + 规则 `requires`，reconciler 与任务同步
  按「能力 ⊇ 要求」硬过滤（与 `workers` 取交集，不改冗余语义）；`explainRejections` 给排除理由；
  UI：WorkerDialog 能力标签输入 + WorkersPanel 展示 + HubRuleDialog 门控多选（含「会被排除」预警）。
  新增 `packages/orchestrator/src/capabilities.ts`（+8 测试）、reconciler 3 个门控场景。（2026-10-07）
  - 自审发现①：`gateWorkers` 未按 worker 去重 → 同一 worker 多会话（断流重连）会让 `rejected` 重复，
    警告文案刷 N 遍。已修（按 id 去重）+ 2 用例；修时一度引入 `requires` 为 undefined 时 `filter` 崩，
    随即修正并加回归用例（无要求也要去重）。
  - 自审发现②：`localSuppressedSourceTaskIds` 未走门控（本机可能白跑）→ 记为 `T-10`。
- [x] **T-3 选优补「弹幕完整度」维度** — `scan.ts` 统计 xml 条目数（`danmuCount`，仅表头空 xml=0）；
  `selectWinner(..., requireDanmu)` 在「要烧弹幕」时让有弹幕者优先（`clean` 仍是第一优先级）；
  落库 `sync_candidates.danmuCount` + UI 候选 tooltip 显示。7+3 测试。（2026-10-07）
  - 自审发现①：正则误命中风险 → 实测 `RECORDER_XML_STYLE` 里 `<d `/`<gift `/`<member ` 均 0 命中（`<d`
    无空格的 3 次不会命中带空格正则），真实 1MB xml 数出 13074 条正确。
  - 自审发现②：分段模式（`mergeSegments=false`）是否也受益 → 核对 `segment-pipeline.ts:206` 取的正是
    `winnerMembers` 自己的 xml，选优同点覆盖，无需另改。
- [x] **清理 10 月前台账** — master `douyin-rec-sync.db` 删 7–9 月 30 场（备份 `/tmp/douyin-rec-sync.before-2026-10.db`）。（2026-10-07）
- [x] **清理 VPS1 历史 xml** — 删 1444 个空 xml + 1444 个孤儿 session.json（~4.27MB），保留活跃会话「潘潘不困」。（2026-10-07）
- [x] **hub 上传模板统一** — 12 条 `mode:upload` 规则改为分段不合并 + `{name}_{date}_{HH}-{mm}-{ss}` 等模板（备份 `/tmp/hub-backup-20261007-200148/`）。（2026-10-07）
- [x] **VPS2 部署** — `video-rec-2` 装 worker + tailscale，master→VPS2 同步通。（2026-10-07）
- [x] **Dockerfile SSH 通配化** — `Host 100.97.21.80` → `Host 100.* *.ts.net`，修新 worker 走 `root@` 的 Permission denied。（2026-10-07）
- [x] **Web UI 移动端 nav** — 窄屏第二行显示「录制任务 / Hub / 处理队列」。（2026-10-07）

- [x] **T-221 队列接管期间继续录制（2026-11-14）** — **做什么**: 修复 T-220 已知差距「exit 75 后队列上传完成前不拉流」。三件套：① **确认日志** `<state>.confirmed`（JSONL，队列 `confirmLivePumpPart` 只追加日志不再写 state 文件，pump 是 state 唯一写者；条目带 `createdAt` 会话隔离（跨场日志绝不认领新场分 P，rollover 归档时日志随行）；写后 fsync；`reconcileConfirmedJournal` 把日志收编进 state，只清除 `queueManaged`/`deliveryDeferred` 从不发明它们）；② **spool 模式**（`submitMode:"spool"`）：重启的 pump 发现 `queueManaged`/`deliveryDeferred` + 日志感知仍有未确认 → 拉流续录但零 B 站接触，封口分 P 走与直传相同的本地产物校门（probe+DTS，`finalizeRecordedPart(submit:false)`：传输类 uploadError 不算文件损坏）后只落盘，`part_deferred` 事件；needs-manual 行（截断/自检不过/跳变）按序阻断队列；收播/水位/停止一次性返回 `uploadPending` → CLI 幂等按索引入队（顺序空洞阻断：pending/未封口/未过校验/失败行之后的分 P 暂缓）→ exit 75 → TaskManager 独立退避循环，全部确认后回直接模式；中途提交失败 → 消歧后当场切换并持久化 `deliveryDeferred`（跨轮不丢意图）；崩溃遗留的未封口/未过校验行启动时本地补验（可读→提升，截断→保持 needs-manual）；零落盘组合直接拒绝；③ **磁盘水位硬闸**：hub 配置同源（含文件来源），低于水位不开新分 P；开录前已破且无待交付 → 硬停，有待交付 → 走 pending 交接；runner 对 `estimate===0` 的任务（upload-part/cleanup）低水位放行，未知/NaN 估算拒绝。**为什么**: 上传限流期间直播不能出现录制空档；队列确认与 pump 写 state 无锁并发会互相覆盖，追加日志 + 单写者是唯一安全解。**验收**: 两轮顾问审查（15 项发现 + 复核 7 项新 P1）逐条闭环；新增 T-221 用例（live-pump 的 spool-mode 描述块 13 条 + queue helper 新增 4 条、改写 2 条）（406 中途切换、纯 spool 零接触、水位启动/中途、日志收编/会话隔离、崩溃提升/截断保持、deliveryDeferred 跨轮、水位交接、combo 拒绝、submit:false 本地/传输区分、pending 空洞、journal already）；typecheck 0 错；全量 5385 passed | 42 skipped。**遗留（部署后跟进）**: 旧格式日志迁移（未部署故无生产数据，重新启用旧房间前需人工核对）；upload-prep 估算契约；队列终态失败分 P 需人工。**已部署并验证**（0.0.388 合并、0.0.391 三端运行；真机队列投递、SIGKILL 恢复与 T-223 分 P 验收均通过，见下方条目）。**版本**: 0.0.388。相关: T-220/plans/052。
- [x] **T-221 独立复审（agentrouter/gpt-6.1-sol）BLOCK → 3 个 P1 已修（2026-11-14）** — **为什么**: PR #698 指定模型独立复审结论 BLOCK（3 个 P1、无 P0），合并被卡；逐条核实后按顾问确认方向修复。① **P1-1 本地校验与传输错误交集**：`finalizeRecordedPart` 新增显式 `localValidationFailed`（probe 抛错/返回 0、DTS 扫描抛错、`spoolIncomplete`、`sizeOverflow`），`PartSinkResult`/`SegmentRunResult` 新增 `sizeOverflow` 显式标记且 `feed()` 用追加而非 `??=` 写原因；`submit:false` 不再靠错误字符串嗅探；`finalizeOne` spool 成功分支额外要求 `spoolDurationSec > 0`。② **P1-2 正向 `validated` 默认拒绝**：state 行只有完整 probe+DTS 通过才带 `validated:true`（`markValidated` 原地打标保留 stem/title，写失败按 F3 红线立即停录）；`noteSealed`/`keepOrLose` 天然不带标记，SIGKILL 落在封口与校验之间不会让坏文件看似可投；启动补验改为 `!validated && !confirmed`（并对 DTS 扫描抛错 fail-closed），`enqueueLivePumpPending` 默认拒绝缺标记的行；保留 `needsValidation` 作为旧格式额外阻断。③ **P1-3 队列接管期间离线/排空不丢分 P**：`RunLivePumpOptions.onHandoff` 在 `openSession()` 完成 rollover/journal 收编/补验后、`waitForBroadcast()` 之前一次性把存量 backlog 交给 CLI 的 `enqueueLivePumpPending`；pump `adoptQueueManaged()` 把队列所有权标记收进内存快照，避免后续 `persist()` 抹掉；等待被 stop/drain 结束且仍有未确认时返回 `uploadPending` 而非裸 `ok:true,outcome:"idle"`；`rolloverStaleState` 对 `deliveryDeferred` 也拒绝归档。补齐非阻塞缺口：`runner.diskDenied()` 对 `estimate===0/NaN/负数/正数` 的直接回归、`upload-prep` stat 失败返回 NaN 契约钉死。**验收**: typecheck 0 错；全量 **5393 passed | 42 skipped**（357 passed | 1 skipped 文件）；`pnpm arch:check` 一致；`pnpm bundle` `APP_VERSION=0.0.388-5e11cb`；本地 dev 实跑（7861）`/`、`/api/version`、`/api/tasks` 全 200、四任务全 stopped、六类 proc 租约齐、12 行日志无 fatal/uncaught。**（当时未部署；后续随 0.0.391 部署）**；合并前仍需重新拿指定模型 APPROVE、补门禁（本地 dev 实跑记录写入 PR 正文、issue #688 状态标签合法链、RISK 决定三行 + 人拍板）。
- [x] **T-221 第二轮独立复审（agentrouter/gpt-6.1-sol）BLOCK → 4 个 P1 已修（2026-11-14）** — **为什么**: 修完第一轮 3 个 P1 后同一指定模型复审仍给 BLOCK（4 个 P1、无 P0）；顾问（group/think）核实四条全部成立、判断根因是「测试替身过于乐观 + 缺生产失败模式清单」，建议共用回执、不新增 pump 内重试循环。① **P1-1 DTS 扫描返回 `undefined` 也算通过**：生产 `ffprobeDtsGap()` 是 `null`=干净 / `undefined`=无法判定（超时、非零退出、无包）；改为队列交付校门只接受 `gap === null`，`undefined` 与抛错都置 `localGapScanFailed`，`finalizeRecordedPart` 与启动补验两条路径一致，直传兼容行为不变。② **P1-2 确认日志残缺无换行尾行吞掉下一次确认**：`appendConfirmedJournal` 在单写者约束下先读最后一字节，非换行则补写换行把残缺尾部隔成独立行，再追加新记录并 fsync；完整但缺换行的合法记录也保留。③ **P1-3 先补验后消歧导致有效 backlog 卡死**：`openSession()` spool 分支把 `session.recover()` 移到补验之前（`recover()` 只查稿件不提交），消歧清掉 `pending` 后再对未打标行补验写 `validated:true`；新增跨包集成测试驱动真实 pump + 真实 `enqueueLivePumpPending`，断言进入离线等待前真实 proc-queue 已有该行。④ **P1-4 提前交接失败被吞且 `handoffDone` 前置为 true**：新增 `LivePumpHandoffReceipt`（owned / retryable / blocked）与 `packages/cli/src/live-pump-handoff.ts` 纯判定；CLI 不再吞 `queued.error` / 异常 / 零行；pump 只在 `owned` 时 `adoptQueueManaged()`，`retryable` 立即返回结构化 `uploadPending` 复用 exit 75 + TaskManager 退避，`blocked` 保留 spool/意图、继续录制等待但不冒充已交付。**补齐非阻塞测试缺口**: runner 低水位（9GB < 10GB）下零估算仍排空；真实 `PartSink` 触发 `sizeOverflow` 并经验证的 `segmentResultOf` 传播；`noteUnconfirmedPart` 写路径默认不带正向标记。**验收**: `pnpm typecheck` 0 错；全量 **5408 passed | 42 skipped**（359 passed | 1 skipped 文件）；`pnpm arch:check` 一致；`pnpm bundle` `APP_VERSION=0.0.388-86fc7d`；本地 dev 实跑（7861）`/`、`/api/version`、`/api/tasks` 全 200、`{"version":"0.0.388-86fc7d"}`、四任务全 stopped、六类 proc 租约齐、12 行日志无 fatal/uncaught；M7–M11 撤修复全部 FAIL、复原 8 个目标用例 PASS；`git diff --check 572d4319...HEAD` rc=0。**（当时未部署；后续随 0.0.391 部署）**；合并前还需指定模型复审 APPROVE、CI 全绿、RISK 人拍板。
- [x] **T-221 第三轮独立复审（agentrouter/gpt-6.1-sol）BLOCK → 3 个 P1 已修（2026-11-14）** — **为什么**: 修完第二轮 4 个 P1 后同一指定模型复审仍给 BLOCK（3 个 P1、无 P0；本轮审查者无命令执行工具，结论仅基于代码阅读）；顾问（group/think）上轮已判定根因是「测试替身过于乐观 + 缺生产失败模式清单」。① **P1-1 日志尾部检查失败仍假定已有换行（fail-open）**：抽出导出纯函数 `needsConfirmedJournalSeparator(probe)`——只有「非空且尾字节确为 `\n`」才跳过分隔符，`fstat/open/read` 任一失败或短读一律写分隔符（reader 跳过空行，多余分隔符无害）；补纯函数用例。② **P1-2 journal-only 幂等命中绕过 fsync**：state 行未 confirmed、仅日志命中时（首次 append 已返回失败但记录已可读），重试不得直接返回成功；改为重新 append 同一 entry（reader 取每索引最后一行）并 fsync，失败继续返回失败；补「journal-only 命中会重新持久化、state 已 confirmed 不重复写」用例。③ **P1-4 全为需人工行被误判 retryable，导致永久 exit 75 不录制**：`EnqueueLivePumpResult` 新增 `needsManual` / `deferred` 计数，`enqueueLivePumpPending` 按原因分类（截断/缺失 spool、终态失败队列行 = needsManual；未封口、缺 `validated`、pending 意图、被前序阻断 = deferred）；`livePumpHandoffReceipt` 改为 `needsManual>0` ⇒ blocked，不再用 `queued+already` 推断可重试；补队列计数用例、分类器用例，以及真实 pump + 真实 helper + 真实分类器的集成用例（断言进入离线等待前 `polls>0`，即 continue recording）。**验收**: `pnpm typecheck` 0 错；全量 **5414 passed | 42 skipped**（359 passed | 1 skipped 文件）；`pnpm arch:check` 一致；M12–M16 撤修复全部 FAIL、复原 6 个目标用例 PASS；`git diff --check 572d4319...HEAD` rc=0；隐私闸门 `--diff origin/main` 通过。**（当时未部署；后续随 0.0.391 部署）**；合并前还需指定模型复审 APPROVE、CI 全绿、RISK 人拍板。
- [x] **T-221 第四轮独立复审（agentrouter/gpt-6.1-sol）BLOCK → 1 个 P1 已修（2026-11-14）** — **为什么**: 修完第三轮 3 个 P1 后同一指定模型复审仍给 BLOCK（1 个 P1、无 P0；仅代码阅读）。**P1 问题**: `recover()` 已判为需人工消歧的 pending create（同名多候选、首 P 缺失、无 bvid/aid），交接处队列 helper 仍当 deferred；首 P 无已接管行时分类器返回 retryable，pump 在等待/拉流前即返回 uploadPending → exit 75；TaskManager 退避次数无上限 → 同名歧义永不自行消失，任务永不录制。**修复**: `recover()` 返回值新增 `needsManual`，四条“needs manual verification”分支置 true；`openSession` spool 分支记录 `pendingNeedsManual`，交接回执为 retryable 时强制改为 blocked（保留 pending、不自动重投、继续 spool 录制/等待）。补真实 pump + 真实 helper + 真实分类器集成用例（稿件列表返回两个同名候选 → 断言 `polls>0`、`submits===0`、pending 保留）。同时修正 `/tmp/pr698-mutate3.sh` 的 M13 匹配串（前导空格 6→4）。**验收**: typecheck 0 错；全量 **5415 passed | 42 skipped**（359 passed | 1 skipped 文件）；`pnpm arch:check` 一致；M12–M17 撤修复全部 FAIL、复原目标用例 PASS；`git diff --check 572d4319...HEAD` rc=0；隐私闸门 --diff 通过。**（当时未部署；后续随 0.0.391 部署）**；合并前还需指定模型复审 APPROVE、CI 全绿、RISK 人拍板。
- [x] **T-221 0.0.388 VPS1 单节点 canary 真机验证（2026-11-15）** — **做什么**: 合入 main（merge `3ef76155`）后用 `pnpm bundle` 从 main 出 `0.0.388-60dce0`（md5 `5b3011ec…`），在 VPS1 独立路径 `dist-canary/` 跑手动 `record`，独立 `DOUYIN_REC_ROOT=data-canary` + `BILIUP_COOKIE` 指向节点真实 `config/biliup/cookies.json`，`DREC_LIVE_PUMP_DRIVER=1`、`--stream-upload 1 --stream-upload-sec 180`、测试房间 `518304171020`（在播、无生产节点在录）、`--tid 21`、私稿。**不重启 serve、不改生产 dist、不停任何房间**。**结果**: ① 直接路径——段0（194.2MiB/媒 180s）、段1（196.5MiB/媒 182s）真实上传确认到同一私稿 `BV1G7sj6AENe`，确认后 spool 清理；② SIGINT 收尾——在传段中止、已入稿分 P 按成功收尾（exit 0），未确认段保留 spool（41.5MiB），台账已记；③ **T-221 队列接管**——把 state 标 `queueManaged=true` 重启，pump 在等待开播前即把存量分 P 交给队列（日志「未确认分 P 由节点队列补传;本场继续录制但不再直传」「[live-queue] 已入队 1 个直传分 P」「新入队 1,已在队 2,不可入队 0」）并**继续录制**；随后 SIGINT → 封口落盘（76.7MiB）→ `uploadPending:true`「queued uploads pending」→ 幂等重入队（已在队 3）→ exit 75；④ `data-canary/db/proc-queue.db` 确认写入真实作业（`upload-part` + `partWorkflow:"live-pump"` + `liveStatePath` + 房间号）。**生产影响**: 全程 VPS1 serve（3032650）与录制器 task 35（3036606）存活、`dist` 仍 `0.0.386-71e301`；测试残留 `data-canary`（119M）已删，`dist-canary`（2.2M）保留备用。**待人工删私稿**: `BV1G7sj6AENe`。**未覆盖**: 队列**投递**（canary root 无 serve/runner，只验证到入队与续录）；崩溃恢复/水位未在真机跑。**未部署**（生产仍 0.0.386）；0.0.387/0.0.388 已后续部署；T-223 已移除 driver gate。**版本**: 0.0.388。
- [x] **T-221 0.0.388 VPS2 正式部署（2026-11-15）** — 用户选先部署空闲节点：VPS2 当时无在录（task 30/34 均为「等待开播」判活闸门态，无 ffmpeg 流）。备份 `dist/douyin-rec.mjs.bak-0.0.386-71e301` → 换入 0.0.388-60dce0（md5 `5b3011ec…`）→ `systemctl restart video-screenshot`（serve PID 318329 → 328367）。验证：`/`、`/api/version` 200（`{"version":"0.0.388-60dce0"}`）、`/api/tasks` 401（需 web token，属正常）、proc 租约与 10GB 水位正常、调度把 8 个任务以「判活闸门(不占用录制进程)」拉起、fleet 已连 master、启动日志无 error；**未切断任何在录流**。**VPS1 仍 0.0.386**（task 35 云念在录，重启会切断，按红线等空闲窗口）。**版本**: 0.0.388。
- [x] **T-221 0.0.388 master 正式部署（2026-11-15）** — master 是这台 Mac 上的 hub 主控（compose 服务 `douyin-rec`，`task serve --hub`）。部署前 `scripts/deploy-precheck.sh --node local` → OK（20 任务仅 2 个等开播、0 在录、0 上传）。回滚标签 `douyin-rec:rollback-0.0.386-71e301` → `GIT_SHA=735623ad… docker compose build douyin-rec`（镜像 `sha256:d35d5fa0…`）→ `docker compose up -d douyin-rec` 重建容器。验证：主机侧 `/`、`/api/version` 200 → `{"version":"0.0.388-024a05"}`；hub 启用、3 worker、6 类 proc 租约、任务同步、zero-disk 回执正常；fleet 见 VPS2 `0.0.388-60dce0` 已连；无 error/fatal。启动 21 条 reconciler 告警均为 10 月老场次（规则 workers 与实际录制节点不相交），非本次升级引入，待观察。**注**: 当前 VPS1 运行中的 serve 实为 `0.0.384-e1206d`（dist 文件是 0.0.386，未重启），部署 VPS1 会一并升到 0.0.388。**版本**: 0.0.388。
- [x] **T-221 队列投递闭环真机验证（2026-11-15，master 容器内隔离 root）** — **环境**: master 容器 Linux ffmpeg（macOS 本机 ffmpeg 拉抖音流 0 字节不可用）、隔离 root `/output-data/canary-loop`（宿主 `docker-data/canary-loop`）、容器内另起 `task serve --port 7861` 提供 proc-queue runner、房间 `518304171020`、`DREC_LIVE_PUMP_DRIVER=1`、180s/分 P。**已验证（真机）**: ① 直传两段确认到新私稿 `BV14GsJ6AEfn`；② SIGINT 留下未确认分 P（96s，`validated:true`）；③ `queueManaged=true` 重启 → 提前交接入队 → runner `upload-part` **done**（109MB，32.6MB/s）+ `cleanup-part` **done** → `.confirmed` 写入且带 `createdAt`；④ 收播 SIGINT → 一次性入队 3 个分 P → runner 依次投递完成（206MB/52s、204MB/57s）；⑤ **日志收编**: state 分 P 2/3/4 从 `uV` 变 `CV`；⑥ **needs-manual 顺序阻断**: 人为杀死 biliup 让分 P 5 成为终态失败行 → 日志「分 P 5 已有终态失败行(failed),不再入队;后续分 P 暂缓以保分 P 顺序」→ 回执 `blocked` + `@@DREC_ALERT@@` 告警 → **继续录制**（不 exit 75）；SIGINT 后 `uploadPending` → exit 75。**发现（非 T-221 代码）**: 连续 4 次追 P 后第 4 个（142MB）`biliup append` 卡在 `doneBytes=0` 12+ 分钟（前三个 52–370s 完成），疑似账号级限流；该路径是 legacy `biliup` 子进程（队列 `upload-part` 处理器），不在 T-221 范围。**未验证**: SIGKILL 崩溃恢复、磁盘水位、T-218 默认开启。**清理**: 测试数据已删、临时 serve/recorder 已停、生产 master 未受影响。**待人工删私稿**: `BV14GsJ6AEfn`、`BV1G7sj6AENe`。
- [x] **T-221 SIGKILL 崩溃恢复真机验证（2026-11-15，master 容器内隔离 root）** — **环境**: 同投递闭环（容器 Linux ffmpeg、隔离 root `/output-data/crash-test`、容器内 `task serve --port 7863` 提供 runner）、房间 `45649367368`（石逸11）、180s/分 P。**结果**: ① 段0 直传确认到 `BV1zbsJ6HEt5`（44.7MiB/181s）；② **SIGKILL -9** 时 state 已含段1 占位行（`sealed:false`、bytes 0）——**当前分 P 已进 WAL**，spool 27.8MB 被引用、不会被当孤儿清扫（T-173 场景未复现）；③ 重启后 resumed(2 parts) → 「分 P 1 未确认,按整文件重传补齐」→ 27.8MB 传完确认 → spool 删除 → 继续录制新分 P；④ SIGINT 收尾：当前段计入恢复状态、outcome idle、台账已记。**发现（P2，非阻塞）**: 整文件重传确认后 state 行仍保留陈旧的 `sealed:false`；`dropUnrecoverableUnsealed`/`dropUnsealedOrphan` 都跳过 `confirmed` 行，故无害，建议确认时清掉该标记。**未验证**: 封口↔入队之间的纳秒级窗口（需注入）；磁盘水位（用户指出零落盘场景罕见，已放弃）。**清理**: 测试数据已删、临时 serve/recorder 已停、master 未受影响。**待人工删私稿**: `BV1zbsJ6HEt5`。
- [~] **T-222 队列 `upload-part` 的 `biliup` 子进程在无 `ss` 环境可挂死 24 小时并阻塞整单分 P（issue [#699](https://github.com/fuyucn/douyin-rec/issues/699)，2026-11-15）** — **现象**: T-221 真机验证中，同一稿件连续追 3 个分 P 均正常（206MB/52s、204MB/57s），第 4 个（约 140MB）的 `biliup append` 在 `doneBytes=0` 上挂住 12 分钟以上、进程状态 S，不退出不报错；该 `proc_jobs` 行长期 `running`，`proc_order_cursor` 停住，后续分 P 全被顺序阻断，pump 仍继续录制、spool 持续上涨。**根因**: `packages/bilibili-upload/src/biliup-progress.ts` 的 `TransferWatch.observe()` 在 `sample === null` 时走「无证据不杀」分支（`stall detection paused for this job`，重置 `lastProgress` 永不判 stall），唯一兜底是 `maxWallMs` 默认 24 小时；而 hub/master 容器镜像的 `apt-get install` 列表没有 `iproute2`，实测容器内 `ss`/`netstat` 均 MISSING，worker 节点则有 `/usr/bin/ss` 故行为正常。**建议修法（待拍板）**: A 镜像两个变体加 `iproute2`；C `upload-part` 的 `maxWallMs` 收紧到 30 分钟级并转 needs-manual；B（后补纵深）无证据超 `stallMs` 时用 stdout 进度 + 墙钟判定。**状态**: 已实现并合并：PR #700（Dockerfile 两个变体补 `iproute2` + 新增 `test/arch/docker-ss-guard.test.ts` 钉住「采样命令 = ss」+ 版本 0.0.389）；独立复审 APPROVE（gpt-6.1-sol，91token-codex 通道，agentrouter 当日额度满经人同意切换）；issue #699 已转 `待验证`。**部署（2026-11-15，2026-11-17 升 0.0.390）**: 三端均运行 0.0.390（master API `0.0.390-9368ac`；VPS1/VPS2 API `0.0.390-4fc287`），两个 worker systemd active、fleet 已重连；三节点部署前后检查均为 0 录制 / 0 上传，worker bundle SHA-256 与本机构建一致，旧 bundle 已备份。master 容器内 `ss=/usr/bin/ss`（iproute2-6.1.0）。**真实队列上传复验（2026-11-17）**: 已在 master 容器 `0.0.391-640450` 用授权公开直播间完成一次真实 180.0s / 116.7MB 的 `biliup append`（`upload-part` 处理器），按 500ms 采样共 **69 次** `ss` 读数，`bytes_acked` 持续增长；无 `stall detection paused`、无 stall 告警，append 确认成功。边界 `ackedBytes=null` 仍会出现（完成行时数据 socket 已关闭，只剩控制 socket），属 #532 的边界证据限制，不是无 `ss`；C/B 兜底仍留后续评审。issue #699 已关闭。**待人工删**: 本次测试私稿（别名 S）。**复审 P2 建议（未采纳，留待单独评估）**: 守护测试可被注释/别名/单引号写法绕过；`maxWallMs` 在 transfer 阶段只设标志不杀进程，修改超时阈值前需另行修复终止路径。**未确认**: 4 次连续追 P 是否触发账号级限流（未抓到服务端响应体）。
- [x] **T-220 直播直传上传失败不再杀录制：exit 75 + 节点队列接管已封口分 P（2026-11-14）** — **做什么**: 上传/提交/整文件回退失败时 pump 只置 `uploadPending`（结构化，不靠错误文本），spool 保留；CLI 把已封口未确认分 P 以原子批入 `proc-queue` 的 `upload-part`（`partWorkflow:"live-pump"`、首行创建/后续继承 bv、`liveStatePath`），队列确认后才链出 `cleanup-part`；`queueManaged` 在入队前落盘，重启的 pump 不再整文件重传、也不跑 `recover()` 去查稿；TaskManager 对 exit 75 用独立退避（默认 5 分钟起、封顶 60 分钟），不消耗录制重启预算，停用任务落 `stopped`。**为什么**: 406/601 等上传失败曾让 pump 非零退出，TaskManager 重启 5 次后报「录制中断」，源片其实完好。**验收**: 新增 queue helper/live-state/upload-part/exit-75 回归用例；`pnpm typecheck` 绿；全量 5370 passed；未部署、未改生产配置、未停任何房间。**已知差距**: exit 75 后泵退出，队列上传完成前不继续拉流；若直播仍在进行会有录制空档，顾问建议的「持续录制」尚未实现；队列行进入非限流终态失败时任务停在 pending 等人工。**版本**: 0.0.387（PR #697）；已部署至 0.0.391（2026-11-17 三端）。相关: `plans/046`/`047`/`052`。
- [x] **T-219 B 站 preupload 406 被当成普通失败，收尾上传打崩录制任务（2026-11-14）** — **做什么**: `isRateLimitedBody` 只认 `code:601`；实测 406 返回同文案但 `code:406`，`preupload` 抛「缺少字段」，收尾整文件重传不退避；pump 非零退出，TaskManager 重启 5 次后报「录制中断/放弃」。**修复**: 406 也归 `UposRateLimited`，复用 48 分钟退避；单测覆盖 601/406 双码。**验收**: 撤 406 分支新测红、复原绿；全量 5354 passed。**部署与真实验证（2026-11-14）**: master 已升 0.0.386-71e301（冒烟通过，回滚镜像 `douyin-rec:rollback-0.0.384-e1206d`）；VPS1 仅替换 dist（serve 未重启，备份 `douyin-rec.mjs.bak-0.0.384-e1206d`），driver 模式真实录 yyoo 180s×段全部走通：连续 3 段上传确认、SIGINT 收尾保留未确认 spool、重启后整文件重传补齐确认（即事故中被打崩的路径）、SIGUSR2 排空收尾，稿件 BV1SRsG6nEpF（私稿，待人工删）；VPS2 仍是 0.0.384。**后续**: 406 退避的真实行为仍待生产自然触发（task 56 下一场即验）；VPS2 已统一到 0.0.391。**版本**: 0.0.386。
