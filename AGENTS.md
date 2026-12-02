# AGENTS.md — 项目上下文

## 项目概述

抖音/B站直播流录制 + 弹幕捕获 + 后处理（合并/烧录/上传）工具，TypeScript 重写版（原 Python 版已移除）。
提供 CLI 子命令与 Web UI（React）。支持 **master + worker 多节点架构**：master 通过 hub 编排把录制任务
同步下发到选定节点，收播后在 master 侧做合并/烧录/上传。

**技术栈**：Node 24（ESM，`.js` import 后缀）、pnpm workspace（18 个包）、TypeScript、vitest、
commander、esbuild 打包（`dist/douyin-rec.mjs`）、`node:sqlite`（内置）。
录制自研：`record-engine` 提供通用轮询基类 + 可插拔 ffmpeg/mesio 引擎；取流靠 vendored a_bogus 签名
（`packages/douyin-live/src/vendor`）；弹幕 WS 客户端自研（参考 `douyin-danma-listener` 重写，
仅 vendored `webmssdk.js` 签名 + `proto.js` schema，无 pnpm patch）。

## Lightweight-first engineering

- This is a lightweight recorder/uploader for a standalone host or VPS, with an optional Hub. A standalone node must not require a Hub or an additional service to record and upload.
- Keep storage lightweight: one local SQLite database named `drec.db` (`<dataRoot>/db/drec.db` by default) per independently deployed instance plus the existing configs files. Queue state, receipts and the control ledger belong in tables in that instance's database, not additional database files or services. Each node and Hub instance owns its local database; never share a SQLite file across hosts. Legacy filenames are migration inputs only, not additional runtime databases.
- Reuse existing configuration files and settings instead of adding a parallel queue configuration system. Consolidating existing separate databases must preserve queued work, receipts, migrations and transaction guarantees; this target does not mean legacy installations already use a single database.
- The node processing queue owns upload execution, ordering, progress and recovery; the Hub stores factual node receipts in its existing control ledger. Do not introduce a second upload queue or move node execution into the Hub.
- The queue smooths upload bursts and respects platform limits. Prefer one upload at a time per node and reuse existing retry/backoff rules. Queueing does not remove account-wide limits across nodes and must not be presented as a way to bypass platform restrictions.
- Persist receipts and protect concurrent updates with existing SQLite transactions and conditional updates. Journal/CAS describe these local implementation details, not a requirement for a new journal service, database, broker, distributed lock or coordination platform.
- Implement the smallest complete user path first: enqueue locally, execute serially, persist the result, resume safely after restart, and optionally report to the Hub. Avoid speculative adapters, generic frameworks, new daemons and configuration switches unless a concrete supported use case cannot work without them.
- Lightweight does not mean unsafe: preserve source files and uncertain submissions, never turn a missing ACK into permission to re-upload, and never treat an accepted request as confirmed per-part completion. Keep the existing safety authority rather than adding a parallel one.
- Bound each increment to a demonstrated defect or acceptance requirement. Test ordering, platform-limit delays, restart without duplicate submission, receipt replay/stale updates and source retention. Prefer real SQLite integration coverage over redundant mocks or assertion-count targets; do not delete unique safety coverage to make tests pass.
- Use one local Vitest invocation and one worker for this task, with a 1 GiB V8 old-space setting. This is not a hard 1 GiB process-RSS cap. Reuse unchanged verified gates; run the repository-required final gates on the final candidate, not repeatedly for documentation-only changes.
- Deployment validation must use the existing supported entry points and real process/container evidence. Do not replace missing evidence with a mock, or expand the product into a general distributed isolation system. State a concrete unsupported deployment condition instead of inventing new infrastructure.

## 任务与 TODO 管理（agent 必读）

**GitHub issue 是本仓库任务与开发记录的唯一真相；`TODO.md` 只是本地索引/进度快照。** 所有跨会话/多步工作必须有 issue，并在 TODO 用 `T-N` 链到它；没有 issue 的先查历史再开票。规则：

- **开工前先查重**：先搜 open + closed issue 和 PR。同一问题已在 open 票 → 直接在该票留言继续；已关闭 → `gh issue reopen` 并补「复现证据 / 原修复为何没覆盖 / 本次验收」，不要另开重复票；只有根因或范围不同才开新票，并写 `Refs #N`。
- **开始任何任务前先读该 issue 与 `TODO.md`**，确认它是否已在台账里；是则用其编号 `T-N` 指代，不要另起一份。
- **新任务**：先开 GitHub issue（写清 **做什么 + 为什么 + 验收标准**），再在「待办（Next）」加一条链到该 issue；有正式计划的挂 `plans/NNN_*.md`。
- **开始做**：把 `[ ]` 改成 `[~]`（进行中）。**同时最多 1–2 项进行中。**
- **完成**：`[x]` 并从「进行中/待办」**移到「已完成」**，行尾补完成日期 `（YYYY-MM-DD）`。
- **删除/放弃**：直接删该行，并把对应 issue 以 `gh issue close --reason not_planned` 关闭并写明原因；若是被取代，在 plan 里写明替代关系与新票链接。
- **阻塞**：标 `[!]` 并在该行写明**阻塞原因 + 解除条件**；不要用沉默代替。
- **编号 `T-N` 稳定不变**（不复用、不重排）；引用、commit 正文、计划文件都用它指代条目。
- **大计划**：需要多任务拆分时写 `plans/NNN_*.md`（现有约定：checkbox 任务、Goal/Architecture/
  Global Constraints），并**在 `TODO.md` 里挂链接**；plan 与 TODO 双向引用。
- **提交**：`TODO.md` 与 plan 文件按仓库提交规范单独 commit（见「提交规范」），代码变更分开。

**不要在这里维护台账速览**——它会过期（曾长期写着已完成的 T-1/T-3）。`TODO.md` 的「进行中」段只作本地索引，最终状态以 GitHub issue 为准；要指代某项，直接引用它的 `T-N`。

## Agent 开发流程（agent 必读）

线上问题和优化走 GitHub issue：**issue 是任务记录、评论和验收的唯一入口**，不在对话里直接开做。细则见 `docs/agent-workflow.md`。

- **发现新问题先查历史票。** 搜 open + closed issue 与 PR；相同问题已有票就在原票留言/引用，已关闭则 `gh issue reopen` 并补新证据，不另开重复票。
- **值班 Audit 只读。** 可以查三节点录制、`/api/hub/queue`、`sync_jobs`、磁盘和日志。没有命令输出不算 issue。不改代码、不删文件、不重启、不另开上传。
- **issue 不写隐私。** 禁止主播名、房间号、streamKey、文件名、BV、IP、主机名、路径、cookie、webhook。
  开票**和发评论前**都先跑 `python3 scripts/issue-guard.py <file>`（评论也过一遍），命中就脱敏。细节留在本地台账。
- **优化建议单独开 `enhancement`。** 不和故障混在一条 issue 里。
- **Triage 只打标签：** `accept` / `decline` / `needs-decision`。上传、删源、部署、改 hub 规则一律 `needs-decision`，不能自行 accept。
  `needs-decision` 的评论必须写「决定三行」：要决定什么 / 不做会怎样 / 建议选项。
- **只有 `accept` 的 issue 才能改代码。** 一个 issue 一个分支；完成开 PR，PR 链到 issue（分步实现的票中间各步写 `Part of #N`、最后一步写 `Fixes #N`；若最后一步必须部署后才能验，可仍用 `Part of #N`，部署验证后立即 close，不长期挂 open）。**不合并 PR（合并归 review 会话）、不部署。** `accept` 之后再在 `TODO.md` 记一条 `T-N`，并写上 issue 链接。
- **issue 评论也算输入。** 实现前读完评论。可以不采纳，但 PR 里要写出理由。
- **`accept` ≠ 有人在做。** 实现 heartbeat 自动认领：扫到 `accept` 且无 `in-progress` 的票即打 `in-progress` 并评论「哪个 agent、何时开始」；人只在想指定别的会话做时手动接管。
- **验证或完成后直接 close。** 先在 issue 留言总结结果、未采纳理由和证据；适用证据（回归测试 / CI / 独立 review / 合并 / 部署后验证）齐了就直接 `gh issue close --reason completed`。**不要为了等未来线上偶发场景长期挂 open**：真实场景尚未出现但部署已完成时，写清残余风险后关闭；后续同一问题复现，先 reopen 原票并补证据，再继续修。
- **PR 由自动 review 会话审查，门禁全过即由 agent 合并**（`gh pr merge --merge`，base 保持 `main`）——不必等人手动合并；review 只打回、不代改代码。合并后由实现侧按上一条直接收口。
- **RISK 门禁：** 合并前跑 `scripts/pr-risk-scan.sh`；输出 `RISK`（上传 / 清理删除 / 保留规则 / ledger、
  或改了敏感文件清单）→ 不自动合并，票转 `needs-decision` 并写「决定三行」，等人拍板。
- **打回回路：** review 不过 → PR 保持 open、票转 `rework-1`（再不过 `rework-2`），实现会话在原分支返工后
  转回 `in-review` 重审；第 3 次仍不过转 `needs-decision`。细则见 `docs/agent-workflow.md`「review 门禁」。
- **部署仍由人做（部署不变）。** master 与 VPS1 任一 `recording===true` 就等；用户明确 override 除外。

## 自审循环（agent 必读：写完 ≠ 完成）

**本仓库不接受「凭印象宣布完成」。** 每个任务在标记 `[x]` 前，必须走完一轮
**实现 → 自审 → 修复 → 复审**，以「完美程序员」的标准交付：结论要有证据，边界要有测试。

1. **实现**：按验收标准写代码；改动尽量小、单一插入点；遵循既有分层与约定。
2. **自审（不写代码，先找错）**：通读自己的 diff，主动找真实缺陷，而不是复述做了什么。
   - **边界**：空值/空数组/undefined、单元素、重复项、首次运行、老数据/老配置（向后兼容）。
   - **并发/时序**：重入、竞态、缓存失效、长任务、跨进程/跨节点不一致。
   - **静默失败**：出错路径是否吞异常？是否留下「看起来成功其实没做」的状态？必须不静默。
   - **一致性**：新字段/新分支是否在所有消费点都接上（DTO、API、UI、store、迁移、文档）？
     是否有一处改了、另一处没改（例如判定逻辑在两个地方各写一份）？
   - **正确性对照**：对照既有权威（单一真理源）确认没写错语义，别自造第二套。
   - **分层/风格**：`test/arch/layering.test.ts` 是否仍通过？命名/注释是否与周边一致？
3. **修复**：把自审发现的**每一项**都修掉或显式记为 TODO（`TODO.md`），不允许「知道但不处理」。
4. **复审**：修复后重跑完整验证（见下），并**再读一遍最终 diff** 确认修复没引入新问题。

**验证门（每次改动必过，命令见「常用命令」）**：

- `pnpm test`（全量，不允许「只跑相关文件」就宣布完成）、`pnpm typecheck`。
- 动到前端：`cd packages/web && pnpm build` + `tsc`（web 无 vitest，只能 build + 类型 + 手动核对）。
- 动到运行时产物：`pnpm bundle`，并确认 `dist/douyin-rec.mjs` 已更新。
- **行为变更必须有测试**：新分支/新边界/修 bug → 补或改 vitest 用例（含向后兼容用例）。
- **不凭印象下结论**：涉及线上状态（录制、VPS、限流、文件）的断言，必须用命令实测取数后再写。

**自审产出**：完成后在回复里给出「自审发现 → 修复」的清单（发现了什么、怎么修的、验证命令与结果）。
若无发现，明确写「自审未发现问题」+ 残余风险/未覆盖项。禁止只报「已完成」。

**审计他人/既有代码**：用户要求「审计」「review」时，先列 findings（按严重度 + 文件:行），
再给结论；不要先总结。

## 快速部署

> **库目录已迁到 named volume（issue #750 / #747）**：`db/` 走 `drec-db` 卷，`recordings/stage/config` 仍 bind mount。
> 下一版从**空库**开始，compose 不再灌旧库；升级前按 `plans/063_fresh_database.md` 由 agent 备份并导出/导入选定行。
> 备份：`docker run --rm -v drec-db:/db -v "$DATA_ROOT/backup":/bk node:24-bookworm-slim sh -c 'cp -a /db /bk'`；
> 回滚：停容器 → `docker run --rm -v drec-db:/db node:24-bookworm-slim rm -rf /db/*` → 从备份还原 → 起容器。

### Docker master（推荐）

```bash
cp .env.example .env   # 改 TZ / PORT / BIND / DATA_ROOT / TS_AUTHKEY / DISCORD_WEBHOOK
```

`.env` 关键项：`TS_AUTHKEY`（Tailscale Reusable auth key，**必填**）、`DATA_ROOT`（默认
`./docker-data`，容器挂载为 `/output-data`）、`BIND`/`PORT`（Web UI 端口）。然后：

```bash
GIT_SHA=$(git rev-parse HEAD) docker compose up -d --build
```

compose 固定跑 `task serve --port 7860 --hub`，即 **master 模式**：自动读取
`<DATA_ROOT>/config/hub.config.json` 编排 worker；Web UI 端口绑在 tailscale sidecar 上
（默认 `0.0.0.0:7860`）。VPS ssh key 挂载自 `./remote/vps.key`（只读）。

### worker 的部署与升级（统一入口 = 安装脚本）

worker 用 `scripts/install-worker.sh` 安装和升级,详见 `docs/worker-install.md`「版本与升级」:
默认装 stable(main 的正式 Release),`--version x.y.z` 装指定版本。要部署非 main 的提交时,先给该分支发
prerelease(版本须是 main 上未用过的 `x.y.z`),再 `--version` 安装,部署后报告「节点、版本、分支、提交」。
升级前脚本会检查节点无录制/上传(与部署预检同口径),不要用 `--force` 绕过,除非用户明确 override。

### Docker worker（VPS / 额外节点）

worker **不要带 `--hub`**：`node dist/douyin-rec.mjs task serve --port 7860`。数据根
`DOUYIN_REC_ROOT` 指向本机持久目录（同 master 布局），无需 tailscale sidecar。

### 裸跑（本地开发）

```bash
pnpm install && pnpm bundle
node dist/douyin-rec.mjs task serve --port 7860            # 本地 worker / 单机
node dist/douyin-rec.mjs task serve --port 7860 --hub      # 本地 master（自动读 hub.config.json）
pnpm serve:local                                           # 本地开发（port 7861，数据根 ./data-local）
```

### hub 配置

- 全局 worker 列表：`<root>/config` 下的当前约定配置文件（模板在仓库配置示例），字段含 `platform/workerSeq/workers/cookies/stageDir/...`
  `syncIntervalMs`（默认 60s）、`settleMs/pollMs/reconcileIntervalMs` 等。
- 每个房间一条 hub 规则：`<root>/config/hub/{platform}.{roomSlug}.json`，可在 Web UI
  「hub 房间」页维护：绑定 master 上的源 task（`sourceTaskId`）→ 勾选参与的 workers →
  自动把录制任务同步到所选节点，并在收播后执行 merge/burn/upload 管线。

## 仓库布局（pnpm workspace monorepo，`packages/*`）

分层由 `test/arch/layering.test.ts` 守护：依赖只能向下，**新增包必须在该测试 `RANKS` 登记**。
当前 rank：core=0、observability=0.5、upload-runtime=0.5、bilibili-upload=0.5、post-process=0.2、ffmpeg-recorder-extra=0、
proc-queue=0.3、processors=0.4、record-engine=1、douyin-live/bilibili-live/kuaishou-live=1.5、manager=3、app=4、orchestrator=4.5、hub-compose=4.75、cli=5。

```
packages/
├── core/                     # L0 共享契约:types(Recorder/DanmuSource/RecorderEvents/DanmuMessage)
│                             #   + config(AppConfig/DEFAULT_CONFIG) + providers(recorder/danmu 注册表)
│                             #   + platform(Platform 接口 + 注册表) + notify + api-types
├── observability/            # L0.5 logs + notification 实现(端口在 core;app/cli 依赖,manager/orchestrator 不依赖)
├── upload-runtime/            # L0.5 上传目标通用驱动(plans/049):阶段 0 只有契约与注入接口,未被生产路径引用
├── bilibili-upload/           # L0.5 B 站上传目标实现:包装既有 biliup 链(argv 对拍),由 cli 注册
├── post-process/             # L0 后处理(纯函数):concat 多会话拼接 / burn 烧字幕 / ass / merge / ffmpeg spawn / fonts
├── proc-queue/               # L0.3 每节点持久任务表(node:sqlite)+ ProcRunner 租约/心跳/fencing/关停;只经 core 注册表找处理器
├── processors/               # L0.4 后处理处理器实现:remux(校验/原地转换/recover);加处理器 = 一个模块 + providers-register 一行
├── ffmpeg-recorder-extra/    # L0 附加插件:logStreamMeta(流信息) + detectDevice(ffprobe encoder)
├── record-engine/            # L1 通用 PollingRecorder(平台无关 + 引擎无关)+ 引擎策略 DownloadEngine:
│                             #   ffmpegEngine(-c copy → .ts)/ mesioEngine(rust-srec --fix -d → .flv)
├── douyin-live/              # L1.5 抖音平台核心:vendored a_bogus 签名 + getStream/getInfo/resolveShortURL
│                             #   + extractRoomSlug/roomToUrl/resolveDouyinLiveId + douyinPlatform
│                             #   + 自研弹幕 WS client(connectDanmu,参考 douyin-danma-listener 重写)
├── bilibili-live/            # L1.5 B站平台核心(实现 Platform 契约 + connectDanmu)
├── kuaishou-live/            # L1.5 快手平台核心(取流=直播页 __INITIAL_STATE__ 解析;无弹幕)
├── manager/                  # L3 RecordingSession:会话编排(重连指数退避 / drain 排空 / 弹幕落盘 / 会话级 xml)
├── app/                      # L4 有状态层:db(node:sqlite+第一代 schema) / store(TaskStore) / worker-store / hub-store
│                             #   / hub-jobs / task-manager(子进程生命周期) / daemon(定时启停) / scheduler
│                             #   / process / login(扫码) / web(server+api+static) / events / anchor / notify / upload
├── hub-compose/              # L4.75 hub 组装层:web 读 hub 状态的访问器 + hub 动作代理(由 hubStarter.start 注入)
├── orchestrator/             # L4.5 hub 编排:startHub + Reconciler + SyncLedger + pipeline/workflow
│                             #   + LocalTransport / SshTransport
├── cli/                      # L5 入口:cli.ts(record/merge/burn/probe + task 命令组 + --hub 隐藏命令)
└── web/                      # 前端(独立 Vite:React19 + react-router 7 + jotai + @base-ui/react + Tailwind v4
                              #   + lucide + sonner + Geist)→ packages/web/dist,由 app/web/server 托管
test/                         # vitest(镜像 packages;arch/layering.test.ts 守护分层;setup.ts 注册假平台,
│                             #   因 vitest 不能 import 部分平台包)
configs/                      # hub.config.example.json(hub 配置模板,启动时复制到数据根)
patches/                      # 空(无 pnpm patch;取流签名/弹幕 WS 均已 vendored 进各自包源码)
bin/                          # mesio / biliup 二进制(install-*.sh 下载,不提交)
docs/ plans/                  # 设计文档 / 实现计划 NNN_*.md
remote/                       # ⚠️历史留存:VPS 旧 Python merge 管线 + deploy/setup_vps(当前 VPS 走 TS CLI + hub)
tools/ scripts/rename assets/fonts   # 保留:合并辅助 / 重命名 / 烧字幕字体
```

> 平台抽象（唯一真理 = `packages/core/src/platform.ts` 的 `Platform` 接口）：
> `matchUrl`/`urlPattern`/`roomToUrl`/`extractRoomSlug`/`resolveShortUrl?`/`fetchAnchorName`/
> **`getStream`/`getLiving`/`connectDanmu?`/`probe?`** + `defaultQuality`/`defaultEngine`/`qualities`/`engines`
> 收口平台专属逻辑。**平台专属的一切都在 `<平台>-live` 里**：取流（`getStream` 返
> `PlatformStream{living,url?,headers?,owner?,title?,raw?,throttledReason?}`）+ 弹幕
> （`connectDanmu` 返未 start 的 `DanmuSource`，无能力返 null）。抖音/B站完整实装（含弹幕），
> 快手实装取流（无弹幕）。**录制下载是平台无关的 `record-engine`**（`PollingRecorder` + 引擎策略）。
> `Task.platform` 区分平台、`Task.engine`="ffmpeg"/"mesio"。**接新平台 = 写一个 `<平台>-live`
> 实现 Platform + `registerPlatform` 一行**（引擎白嫖）；加新引擎 = `record-engine` 加策略 + `registerEngine`。
> engine/quality 校验唯一真理 = `platform.{engines,qualities}`。

## 关键设计

### 录制引擎（record-engine，自研）
- `PollingRecorder`（平台无关 + 引擎无关）：每 30s 轮询开播 → living 才 spawn → 进程退出查权威
  `getInfo().living` 判别下播/断流 → onOffline；卡死看门狗（ffmpeg `time=` 进度 / mesio 文件增长
  喂 markProgress，停滞超 60s 杀进程重连）；`stop()`=SIGINT+8s SIGKILL，`drain()`=停开播轮询不腰斩当前。
- `ffmpegEngine`（默认，`-c copy` 匿名取流，video-only）与 `mesioEngine`（rust-srec，输出 `.flv`，
  自带 FLV/HLS 修复 + 分段）可插拔。ffmpeg 引擎解析 stderr：`Opening '…ts' for writing` → 上报新分段、
  `time=HH:MM:SS.xx` → `markProgress`（喂卡死看门狗）。
- 弹幕（独立 provider）：`connectDanmu` 在平台 core 内实现，经 `resolveLiveId`→`resolveDouyinLiveId`
  拿本场 liveId 连 WS，`XmlDanmuWriter` 写 biliLive 格式 `.xml`。

### 处理任务表（@drec/proc-queue，plans/036 T3）
- 每节点持久任务表 `<root>/db/proc-queue.db`（`node:sqlite` WAL）：`ProcQueueStore`（第一代 schema / enqueue / `BEGIN IMMEDIATE` claim /
  租约 / finish）+ `ProcRunner`（租约心跳 / fencing / 限额 / 磁盘准入 / 接管 recover / `stop()`）。首次切 WAL 带退避重试，
  多进程并发首开安全（真多进程测试 `test/proc-queue/store-multiproc.test.ts`）。`tick()` 永不抛；fence 后同一持有者重获租约时，
  被 abort 的行按孤儿经 `recover()` 处理，不停在 running。已认领过的 pending 行被取消 → 下次 claim 直接落 `cancelled`。
- 接口：`GET /api/proc/active`（`ProcActiveDTO`：`host` / `running` / `pending` / `leaseAlive` 按 kind；runner 未起 → 503）；
  `POST /api/proc/purge {purgeFailed:true}` 人工清 failed；隐藏命令 `_proc-gc <dataRoot> [--purge-failed]`；
  `_node-status` 附 `procActive`。**远端入队通道（T9a，无派发方）**：隐藏命令 `_enqueue <dataRoot> <base64>`（只受理 remux；
  路径经 `allowedRoots`（数据根 `recordings/`+`stage/`、各任务输出目录、本机 hub `stageDir`）+ **realpath 校验**拒符号链接逃逸；回执 `stale` 附
  节点 store 的 `nextGeneration`，remux done 后原输入 stat 失败 → `rejected`）、`_proc-status <dataRoot> <base64-jobIds>`（`{receipts}`，未知 jobId 缺席）；
  `_node-capabilities` 附 `processors`；Transport `enqueue?/procStatus?`（ssh + local），旧节点未知命令 → `ProcUnsupported`。**部署 guard 补充**：`running.biliup > 0` 同样视为在忙（第二期上传落地后生效，见 plans/036 §2.3）。
- 保留：done/cancelled 7 天 GC（runner 每小时）；failed/uncertain 不自动删，uncertain 须先 `ackUncertain` 再 purge。

### 录制会话（RecordingSession，@drec/manager）
- 弹幕归属：录制器 video-only → 总是用独立 DanmuSource + XmlDanmuWriter 落盘。
- **弹幕在 `onLive` 才启动**（不是会话开始）：`danmuStarted` 守卫每个 `_startInner` 只连一次。**根因**：
  开播前连弹幕会解析到陈旧 liveId → WS 连上却整场 0 条（定时窗口起的任务尤甚）。recorder 确认开播
  才 fire onLive → 此刻解析 liveId 必为当场。fire-and-forget，不阻塞录制。
- **弹幕健康监控**：`DanmuSource.start(…, onAlert?)`，`ListenerDanmuSource` 三种告警
  ① liveId 解析失败 ② WS error ③ 连上 3 分钟仍 0 条（陈旧 liveId/风控的静默失败信号）→
  session `notify({kind:"error",stage:"弹幕"})` → webhook + `@@DREC_ALERT@@` + UI。
  与视频卡死看门狗对等，弹幕静默失败当场报警。
- 断流重连：`onOffline → _handleOffline`，指数退避（`reconnectDelaySec * 2^fails` 封顶 300s）后重连。
  重连前先 stop 弹幕、新场重新拿 liveId；客户端重连熔断见 `client.ts`（存活满 `STABLE_CONNECTION_MS`
  才清零计数、上限 5 次、耗尽发 `exhausted`，防无限重连刷风控）。
- 会话级 xml：同会话所有分段共享 `{base}.xml`（剥 `-PART###`/`_###` 后缀；容器 `.ts`/`.flv` 均认）。

### 窗口结束「优雅排空」(drain) — 见 plans/022
- 定时窗口结束**不腰斩**正在进行的直播：`recorder.drain()` 停开播轮询（不再录下一场），当前录制录到自然收播再停。
- 收播判定双信号：`recorder.isLive()`（`getInfo().living` 权威 API，连续 2 次 false）**或** `RecordStop` 事件。
- 信号区分：**SIGUSR2**=排空（daemon 窗口结束发），**SIGTERM**=硬停（手动「停止」/重启）。drain 无 SIGKILL 超时。
- 状态 `draining`（UI badge「⏳ 超窗录制中」）；P0 超长直播跨入新窗口 → 老录制优先 + 告警，收播后自动接管。

### 任务系统（app 层，子进程模型）
- `TaskManager` 持有 `Map<taskId, RecorderProcess>`，每任务 = 一个 `node dist/douyin-rec.mjs record ...` 子进程。
- `TaskDaemon` 每 60s tick，按 `scheduler.inWindow`（本地时区，跨夜）决定 start / stopGraceful。
  **时区由 config 决定，不看 host/容器的 `TZ` env**：`task serve` 启动时 `applyTimezone()`
  （`packages/app/src/timezone.ts`）读 `settings.timezone`（未设 → 默认 `Asia/Shanghai`）并**覆盖**
  `process.env.TZ`，启动日志打一行 `[tz] 时区 = ...` 可查；`GET/POST /api/timezone` 可查/改，改了立即生效
  （daemon 下一次 tick 就用新时区，不用重启）。踩过的坑：host 层 `TZ` 难从进程外内省
  （`ssh vps date` 是 ssh 会话自己的环境，不是服务进程的，得挖 `/proc/<pid>/environ`）—— 这条彻底绕开。
  **所有「日期」入口共用这一口径**（issue #155）：分段文件名 `stamp`（record-engine）、streamKey 日期（orchestrator
  `identity`，Reconciler 注入 `timeZone` getter）、会话名还原 startMs（`scan`）、标题 / 产物名（core `zonedStamp`）、
  前端默认日期（`todayYmdInTz(serverTz)`）都走 core 的 `resolveTimeZone`/`processTimeZone`（env 未设 → 北京，**不回落宿主机
  本地时区**）。不经 `serve` 的独立 CLI 命令由 cli `preAction` 钩子调 `applyTimezoneFromDb()` 读同一设置。
- 状态恢复、崩溃自动重启、每任务日志环形缓冲（web 实时 tail）。
- **未开播 ≠ 失败（issue #308）**：录制进程未开播时必须**留在进程内**按 ~30s 轮询（PollingRecorder 与 0 落盘
  `waitForBroadcast` 同口径），绝不能以非 0 退出交给调度重试——每次重启都会重新请求取流与弹幕 liveId，放大风控。
  0 落盘的「同一场」判定（打开稿件状态）放在**开播那一刻**，不在进程启动时；弹幕只在开播后连接（未开播时解析的
  liveId 是上一场的）。TaskManager 重启耗尽后记放弃时间，daemon 冷却 10 分钟内不自动拉起（手动启停清除），
  否则「放弃」约 20s 后就被 daemon 当作进入窗口重启，形成无限循环。
- **判活闸门**（plans/042 Task 6，`task-manager.ts` 的 `gates` + `live-gate.ts`）：`start()` 在 `trySpawn` 前唯一插入点；
  `settings.liveGate !== "false"`（默认开）时，未开播的任务**不起 `record` 子进程**，serve 内按 `getLiving` 轮询
  （首次 0–5s 抖动，之后 `platform.pollIntervalMs ?? 30s`；判活抛错指数退避 30s→5min，永不报错/不耗重启预算，#308），开播才走原 `trySpawn`。
  闸门中 `isRunning=true / isRecording=false / status=running`，`TaskDTO.gated=true`；所有停止路径（stop/requestStop/stopWithin/stopGraceful/hub 抑制）
  立即取消，在途判活结果不会再 spawn。含边录边传与直播直传；唯一例外是直播直传有未确认分 P（状态文件含未确认/pending，或读不出来）→ 立即 spawn，
  判定与子进程共用 `resolveZeroDiskPumpDirs` + `livePumpHasUnconfirmed`。崩溃重启直接 spawn、不经闸门；收播后子进程不退回闸门（推迟）。
  判活按 `settings.douyinApiMode` 在**同步调用期间**临时设 `DOUYIN_REC_API_MODE`、返回前还原（不泄漏到 serve 其它路径）。
  关开关：`POST /api/live-gate {enabled:false}` 立即释放全部闸门中任务。
- **输出格式·节点侧原地替换**（issue #137，`app/node-remux.ts` 薄封装 + `@drec/processors` 的 remux 模块，plans/036 T6）：任务字段 `outputFormat`（original/mp4/mkv）。仅**无后处理**
  的任务生效 —— `TaskManager.spawnFor` 经唯一判定点 `resolveNodeOutputFormat` 决定是否给子进程传 `--output-format`
  （hub 受管 / 有 **enabled** 规则绑定 / 边录边传 → original 不传；`enabled=false` 的规则视同未绑定、走封口转换；规则之后才绑定则下一次 spawn 起生效；判定唯一输入 `shouldConvertAtSeal`；**有 enabled 规则绑定的任务封口时仍不转（处理中途从不转换），但自 T9b 起改由收尾后转换，不再锁**，见下）。子进程经 manager 的
  封口钩子（与边录边传同一接缝、互斥）在每个分段**封口后**先写会话边车 `nodeFormat`、再**入队为 `remux` 处理任务**（每节点任务表 `<root>/db/proc-queue.db`，
  jobId=`jobIdOf("remux", task…@fileTag, g)`）；执行体 `remuxProcessor`（cpu / lane=copy / retryable / interruptible）串行 `-c copy` 到 `*.drec-remux` 临时文件 → 校验
  → fsync + 原子 rename → **最后**才删原文件；任一步失败保留原文件并走告警通道。校验是**唯一函数**
  `verifyRemuxed`（正常路径与崩溃接管共用）：ffprobe 可读 / 有视频流与视频包 / 头部时长在容差内 / **扫全部视频包 pts 的
  跨度（post-process `ffprobeVideoSpan`）与原文件在容差内** / 新文件体积 ≥ 原文件 × `MIN_SIZE_RATIO`。扫包是关键：
  mkv 与 faststart mp4 的时长写在文件头，截断后头部时长仍完整，只看头部会放过坏文件。同一函数还比**视频包数**（新 ≥ 原 − min(一个 GOP, 0.5%)）、**音频**（原有音频则新文件必须有音轨且音频包数在容差内）、**全包扫描的 ffprobe 告警行数**（新不得多于原，挡索引完好但数据被补零的 mp4）。所有 ffprobe 探测走统一运行器（post-process `runFfprobe`）：消费 stderr 只留尾部、有超时并杀进程，超时/异常一律「无法判定」→ 两份都留。**执行宿主按租约规则（plans/036 §2.3）**：每 kind 本机至多一个存活持有者；`task serve` 先持有，`record` 子进程只入队；独立 `record`
  仅在无存活持有者时持有（serve 起来后置 `handoverRequested`，持有者跑完当前 job 让出）。会话收尾（`onSessionEnd`）**保留 3 分钟总时限**等待本进程
  入队的行：本进程持有则等、他人（serve）持有或等待中被接管则立即结束且不告警；超时告警文案不变，未完成行留在表中由持有者续跑。
  **任务表打不开 → 回落进程内串行链 + 告警**（稳定版兜底；入队失败 / 因契约·stat 失败被拒的单段同样回落）。**同段已有终态行（failed/uncertain/cancelled）被拒 → 不回落、只告警一次**（`EnqueueResult.existingState`；须人工 ack/requeue，不得被进程内重转绕过，#160）。`record` 带 `--task-id`（仅 outputFormat 生效时）→ 入队行归属任务、serve 侧失败告警按任务显示；remux 的 ffmpeg 带 `-hide_banner`，失败文案里是真因而非版本横幅。表内 job 的崩溃续跑走 `recover`
  （只碰该 job 的 src / 目标 / tmp，不扫目录：只有 tmp → 删 tmp → 重跑；目标在且校验通过 → done 并删原文件；存疑 → `uncertain` + 新文件 `.drec-suspect`
  隔离、两份都留）；关停回 `pending`（attempts 不加、tmp 清、原文件不动）。不可逆动作（rename / 删原文件）前 `assertLease`。
  契约层（`assertJobInvariants`）拒绝 xml / ass / 会话边车进 `replaceInputs`；处理器与 proc-queue 包内禁止 `readdirSync` / `groupSessions` / 目录推导（grep 守护）。
  崩溃接管**后台执行、不挡开录**并有总时限。临时文件名带任务标识 + pid：接管时本任务残留且进程已死 → 立即清并告警，别的任务的新鲜残留不碰；校验失败而原文件已不存在（对方任务刚转完）→ 跳过、不隔离新文件。任何「无法判定」一律按失败处理。
  会话 sidecar 记 `nodeFormat`（老文件缺字段=未转换），录制目录扫描据此识别无段号单文件；`groupSessions` 不传
  `nodeFormats` 时一个 mp4/mkv 都不收（stage / 合并模式不会把分 P 产物当源）。`record` 启动时 `recoverNodeRemux`
  （目录级，保留一个版本只兜底「不在任务表里」的旧 tmp / 配对）接管崩溃遗留：孤儿临时文件只删 mtime 早于 `STALE_TMP_MIN_AGE_MS` 的（扫的是共享输出根，新鲜的可能是别的任务在写）；
  配对新文件通过同一校验才删原文件，**存疑（不通过 / 无法判定）→ 两份都留**（新文件改名加 `.drec-suspect` 隔离，避免重复计入），
  永不删到最后一份；接管的每个动作都发告警（「上次中断、该段保持原容器」）。任务视图（TaskDTO）下发 `outputFormatLock`
  （`nodeOutputFormatLock`，原因 `hub-managed` / `hub-rule` / `rolling` / `no-survivors`：`hub-rule` = enabled 规则仅按房间键命中、本任务不是规则源任务（`sourceTaskId` 缺省或指向别的任务，收尾只认源任务的格式 → 所选格式永不生效）；`no-survivors` 只对规则源任务算，按 Hub 处理路径的 stage 副本口径判定。不变量是单向的「锁 ⇒ 封口不转」，**不再是**「锁 ⇔ 封口不转」），
  前端据此锁定下拉，不自判 hub 状态（参数类型 = core `OutputFormatLock`，switch 带 `never` 穷举，后端加原因漏分支会编译报错）；旧后端缺字段按不锁降级。
- **输出格式·收尾后留存转格式**（issue #168，plans/036 T9b，orchestrator `finalize-format`）：有 enabled 规则绑定的任务，**job `done` 且清理完成之后**
  （`runPipeline` 唯一出口，合并 / 分段 / 各续跑共用；fire-and-forget，**不阻塞 done、不碰上传路径**，上传仍固定 mp4），`planSurvivorRemux()` 按 core `survivingArtifacts`
  （与清理同一判定）+ 磁盘实际存在算留存清单，对**容器 ≠ 所选格式的源录像分段**（节点 `recordings` 里的派到该节点；stage 拉回的源段副本派到本机，
  `stageDir` 可在数据根外）经 `_enqueue` / 本机通道入队 `remux`。**不转三分 P 成品（D6）、xml/ass、边车**；会话边车只作 `params.sidecar`、
  **绝不进 `inputs`**（remux 处理器转换前写 `nodeFormat`）。缺会话边车（stage 副本 / 旧节点）→ 跳过并标注；**stage 交付模式**的正常终点（stage 就绪、清理之后；管线返回 `stageReady` 标记）同样派发，失败 / 不确定 / 用户停止的 `needs_manual` 不派发。
  每场只派发一次（`sync_jobs.followups` JSON 列，`claimFollowups` 为唯一闸门；NULL = 未派发）。对账每轮轮询 `_proc-status`：
  `pending` 且无存活执行者持续 ≥ 60s → 告警一次（每节点一条，不回落、不重派）；入队回执 `stale` → 以 `nextGeneration` 重发**恰一次**；`rejected` 只标注；**入队本身失败**（非「不支持」，如 ssh 抖动）→ 每节点告警一次，条目留在 open 集合（`enqueue-failed`），对账轮询指数退避重入队至多 3 次，耗尽 → 终结并再告警一次；
  `_proc-status` 未知命令（节点已回滚）→ 标注「节点已回滚，留存转格式未执行」、停止轮询、**不进 needs_manual**；回执缺席 → 终结并标注。
  所有失败路径只标注 / 告警，**绝不改 job 终态、绝不删文件**。`no-survivors`：规则使节点与 stage 都不留源视频时才锁格式下拉。
  **残余说明**：禁用规则期间（`enabled=false`）封口转换成 mp4/mkv 的录像，规则重新启用后 `groupSessions` 不收未声明容器的会话 → 对 hub 不可见（也不会被删）；
  这是 plans/036 F3 的明确决定（与「规则之后才绑定」同口径）。

### hub 多节点编排（orchestrator + app 的 hub-store/task-sync）
- **角色与节点分配**：Docker `task serve --hub` 同时是控制台/master 和一个可选的 `local` 录制 worker；
  VPS 跑普通 `task serve`（不带 `--hub`）。Web「Hub」页把规则绑定到任务并选择每个房间的 `workers`；
  任务页的 enabled/启动状态表达录制意图并同步给选中节点。只选 VPS 时本机 daemon 抑制源任务的录制进程
  （`localSuppressedSourceTaskIds`）；选 `local` + VPS 才会双录。远端受管任务只读，所有任务与节点分配
  通过 master 控制台操作。
- **数据流**：选中的节点各自录制；master 主动读清单（local scan / SSH `_inventory`），按房间聚类并选优。
  只有 **Hub 合并上传**（`upload.mode=upload`，需要整场合并/烧录；含 rolling 条件不满足时的回落）才把胜出录像经 rsync 拉到 master 的 stage
  执行 merge/burn，并按规则 upload 或仅存 stage；**节点分P上传**（`upload.mode=rolling`）和**直播直传**（`streamUpload`）在条件满足时由节点上传，不拉回整场。master 本机 `recordEnd` 可即时触发
  对账；远端收播事件不直接转发，远端独录由周期 `reconcileAll` 扫描发现。
- 全局配置 `hub.config.json` 定义 `workers` 列表；每个房间一条规则存
  `<root>/config/hub/{platform}.{roomSlug}.json`（字段：`room/enabled/pipeline/sourceTaskId/workers`，
  sourceTaskId 非空 → hub 把该 task 同步到勾选的 worker 节点）。
- **身份/聚类**：录制端写 `{base}.session.json`（roomSlug=web_rid + platform + gaps）。`identity`
  按 **(platform, roomSlug)** 聚成一场（streamKey=`{platform}:{roomSlug}:{date}`）→ douyin/bilibili
  同房间号不撞、跨节点一致（不靠主播名）。
  **同场口径（issue #292）**：相邻会话间隔 ≤ 30 分钟 = 同一场，> 30 分钟 = 新场次，唯一常量 core `SAME_BROADCAST_GAP_MS`
  （聚类 / `reconnectWindowMs` 缺省共用）；边录边传删段后扫描起点取会话边车 `startMs`，不随剩余分段漂移；同日 `_HHMM`
  派生 job 与已有稿件无法证明相隔 > 30 分钟 → 自动路径 `needs_manual`、重跑 409（`run-now-guard`）。
- **选优**（`select.ts`）：覆盖度优先（coverage=1−gap/span）→ **完整录全（单会话无断流）优先**，
  多个完整取最长；**所有节点都断流（没人录全）→ 中断 + 通知 + 绝不删源**（留人工）。
  要烧弹幕时另加「有弹幕优先」（见 `selectWinner` 的 `requireDanmu`）。
- **pipeline**（`pipeline.ts`，复用 post-process + biliup）：选优 winner → pull 到 stage → merge plain →
  burn danmu/livechat → **穿插上传**（merge 完即后台 fire P1 上传、与烧录并行，await BV 后串行 append；
  append 也带关水印 + 仅自己可见，防重置）。
- **配置 = 文件**（文件是唯一真理源，现读不缓存 → UI ↔ 手改文件天然同步）：全局
  `<root>/config/hub.config.json`（workers，旧名 tenants 兼容；stageDir/时序 + uploadDefaults）+
  每房间 `<root>/config/hub/{platform}.{roomSlug}.json`（`{room,enabled,pipeline:{steps,upload,cleanup},
  workers,requires}`）。`upload.mode`=stage（只合成）| upload（Hub 合并上传）| rolling（节点分P上传）；`private` 布尔（默认仅自己可见）。
  **hub 规则不在 DB**（hub-store 文件版 CRUD）；日常从 Web Hub 页维护规则、从任务页维护任务/启停。
- **SyncLedger**（`<db>-sync.db`）幂等台账：sync_jobs（状态机 pending→syncing→merging→uploading→
  done/needs_manual/failed）+ sync_candidates（选优明细，含 `danmuCount`）。reconciler：本机 `recordEnd`
  可即时触发 + 周期 `reconcileAll`（默认 30min；远端收播由扫描发现；in-flight 守卫 + settle 等收播，
  仍在录的场跳过）。`SyncLedger` 记录步骤时间线/ETA（Web「hub 任务」页展示）。
- **硬标准代码常量**（`packages/app/src/upload/biliup.ts`，不可配、绝不漏）：关水印 `--extra-fields watermark.state=0`、
  copyright=1、`--is-only-self`（private 时）。可配的只有 tag/tid/desc（主播专属，写任务文件）。
- 受管任务同步：`managedBy='hub'` 的远端任务**只读**（Web/API 禁止编辑删除）；local worker
  `adopt=false` 时源任务保持可编辑；per-node override（输出目录 / 通知地址）保留，受管任务的 `cookies`/`useCookie` 以 master 为准（issue #563）；
  两阶段删除；身份按 `(platform, roomSlug)`。
- **状态回传**：master 每 5s 经 Transport 查所选 worker 的活动录制房间（SSH `_recording-status`，
  旧 bundle 回退 `_tasks` + `_is-done`），缓存后随 `GET /api/tasks` 的 `recordingWorkers` 返回；
  只探测被绑定规则选中的 worker（`recordingStatusWorkerIds`）。
- 同步触发：启动即跑 + 周期 `syncIntervalMs`（默认 60s）+ 变更即触发。远端隐藏命令
  `_tasks <dataRoot>` / `_apply-tasks <dataRoot> <base64>`（输出不含 cookies）。
  详见 `docs/multi-node-sync.md` + `docs/multi-node-sync-followups.md`（实测记录 + followup）。

### Cookie 模型
- **平台 cookie**：`settings.platformCookies` 按平台独立保存；`defaultCookies` 作为抖音兼容键。
- **每任务开关** `useCookie`：true → 用本平台 cookie；false → 匿名连接。
  `resolveTaskCookies(task, global)` 统一解析；hub 受管任务的 `cookies` 与 `useCookie` 由 master 拥有（worker 本地那份会被下发值覆盖，见 issue #563）。
- **录制取流 Cookie 按平台解析**：`resolveTaskStreamCookies` 优先任务覆盖 /
  `settings.platformCookies[platform]`；B 站无显式配置时复用 biliup `cookies.json`。
- **master 是唯一登录源（issue #563）**：平台串经隐藏命令 `_apply-cookies` 单向下发到录制节点（按指纹比对：变化才推 + **同一内容每 6h 复核一次**；
  旧节点未知命令 → 告警一次、不记已应用；节点没注册的平台记 `unsupported` 不重推）。**空值永不删除节点登录态**。
  受管任务的 `cookies` 归 master 所有（下发 null 且**节点有平台串可回落**时才清空节点残留串、回落平台串）；`outDir`/通知地址仍是节点本地 override，`useCookie` 随 master 同步。
  因此 master 登录一次全节点生效，节点无需逐节点扫码；下发成功/登录成功会立即触发一轮同步。
- 登录态过期时间从 `sid_guard` 解析（`parseCookieExpiry`），UI 顶栏/弹窗显示剩余天数；
  serve 的临期看门狗读**实际生效**的平台串（`getPlatformCookies`），告警文案带平台名。

### Web UI（React）
- `web/`：Vite + React 19 + react-router 7 + jotai（tasksAtom/cookieStatusAtom/toastsAtom）+
  @base-ui/react + Tailwind v4 + lucide + sonner，字体 **Geist**（`@fontsource/geist`）。
- `app/web/server.ts`：http server + REST api + SPA fallback，托管 `web/dist`。
- 页面：任务列表/详情/日志（SSE）、处理队列、hub 房间、hub 任务（时间线 + ETA）。
  任务列表页 + 任务详情/日志页（状态、录制时长、SSE 日志）+ Hub 页（master 才显示；worker 显示
  child node 提示）。
- **处理队列**（`/queue`，仅 master）：跨房间一屏显示「做了什么 / 正在做什么 / 下面做什么」。
  `GET /api/hub/queue` 聚合进行中 job(`buildQueueView`)+ 资源池快照；`ResourcePool.snapshot()`
  暴露 cpu/net/upload 占用与 `waiting`（正在等锁的场）→ 队列页区分「执行中」与「排队等锁(第 N 位)」，
  解决「状态=merging 但其实在等 CPU 闸门、UI 却显示已运行 X 分钟」的失真。DAG 拓扑在
  `core/src/hub-flow.ts`（`HUB_FLOW_ORDER`/`readyNodes`），后端推导 `nextSteps`，前端只渲染。

## 常用命令

```bash
pnpm install                  # 装依赖
pnpm typecheck                # tsc --noEmit
pnpm test                     # vitest run
pnpm bundle                   # esbuild 打包 → dist/douyin-rec.mjs
pnpm dev -- record --room URL # tsx 直跑（注意录制必须 node dist，不能 tsx）
pnpm serve:local              # 本地 Web UI（port 7861，数据根 ./data-local，无 --hub）
cd packages/web && pnpm build # 构建前端 → packages/web/dist（独立 Vite 工程,自带 lockfile）

# 运行
node dist/douyin-rec.mjs record --room URL --segment 1800   # 单次录制
node dist/douyin-rec.mjs task serve --port 7860             # Web UI / worker（端口 7860）
node dist/douyin-rec.mjs task serve --port 7860 --hub       # master（hub 编排 + 后处理管线）
node dist/douyin-rec.mjs task add URL                       # CLI 加任务
node dist/douyin-rec.mjs _tasks <dataRoot>                  # 远端任务清单（隐藏命令,无 cookies）
node dist/douyin-rec.mjs _apply-tasks <dataRoot> <base64>   # 远端应用 master 期望任务（隐藏命令）
```

⚠️ **库 interop**：录制必须跑打包后的 `node dist/douyin-rec.mjs`，不能 `tsx`/直 import
（douyin-live 的 vendored 签名 / sm-crypto / protobufjs ESM 坑；esbuild 把 cli 打成
`dist/douyin-rec.mjs`）。vitest 无法 import 这些包 → 平台实例**零单测**，
靠 store/hub/orchestrator 测 + `test/setup.ts` 注册假平台 + 真实录制覆盖。

📁 **数据目录**：db / recordings / stage / logs（hub 场次日志，永久保留，不在 stage 内）/ config（含 hub 规则、biliup cookies）全收在**一个数据根**。
**库里只有一个库**：`<root>/db/drec.db`（tasks/settings/merge_jobs + hub 台账 `sync_*` + `room_sessions` + `upload_limits` + 处理队列 `proc_*`）。
下一版是**第一代 schema**：程序只建当前表，旧库（`drec-control.db`、`douyin-rec*.db`、`room-stats.db`、旧 `proc-queue.db`）会 fail-closed，不再自动并入或补列；数据由 agent 按 `plans/063_fresh_database.md` 迁移。
**容器里 `db/` 必须挂 named volume（`drec-db`），不能走宿主 bind mount**：SQLite 的 `-wal`/`-shm` 经 macOS bind mount 转发时宿主侧看不到 `-shm`，
会周期性报 `disk I/O error [ERR_SQLITE_ERROR/errcode=522]` → `/api/tasks` 503 且不自愈（#747）。

📂 **房间目录布局**（`<名>_<平台>_<房间号>/`，节点本地开关，默认关）：规则、开关文件、回滚与上线顺序见 `docs/output-layout.md`；路径只经 core 的输出路径解析模块，不要手拼。
`DOUYIN_REC_ROOT` 下（见 `packages/app/src/paths.ts`），不散落项目里。**未设时默认「用户主目录下的 `drec/`」**
（跨平台同一规则：macOS/Linux 取 `$HOME`、Windows 取 `%USERPROFILE%`；由 `os.homedir()` 给出）。**开发入口不吃这个默认**：
`pnpm serve:local` 与 `pnpm dev` 都显式把根设成仓库内的 `./data-local`，避免开发误触生产数据。
（裸跑不再把文件平铺进 cwd）。本仓库约定：`pnpm serve:local` 用 `DOUYIN_REC_ROOT=./data-local`；
docker 固定 `/output-data`（映射宿主机 `docker-data/`）。专用 env（`DOUYIN_REC_DB`/`DOUYIN_REC_OUTPUT`/
`BILIUP_COOKIE`）可单独覆盖某一项。

## B站上传规则（biliup）

**永远用 `upload-recording-today` skill 上传，不要手搓 biliup 命令。** skill 脚本
（`~/Developer/skills/upload-recording-today/scripts/upload-recording-today`）是设置的**唯一权威**——
里面写死了正确的 tag / 简介 / 关水印 / 仅自己可见。手搓极易漏 `--desc`、用错 `--tag`、漏关水印（踩过坑）。

- **一稿三分P**：plain + danmu + livechat 作为同一稿件三个分 P，顺序 **P1=plain → P2=danmu → P3=livechat**。
  skill 用**单次多文件 `upload a b c`**（不是 append；多文件 upload 是正常的，历史 06-11 等都这么传成功）。
- **关水印是硬性**：skill 默认带 `--extra-fields '{"watermark":{"state":0}}'` 关昵称水印。
  **水印在投稿后无法修改**（用户确认）→ 必须上传时就关，漏了只能删稿重传。
- **可见性默认「仅自己可见」**（`--is-only-self 1`）；用户明确要公开才传 `--public`。
  tid 21、copyright 1、title `{name}_{date}`。tag/简介是主播专属，**以 skill 脚本里的值为准**。
- **本地胜出时**（`docker-data/output/{主播名}/`）：skill 只扫 `remote/recordings/{主播名}/`，
  故把本地三文件 **symlink** 进临时 root（`/tmp/upload_stage/remote/recordings/{主播名}/`）再
  `--repo /tmp/upload_stage --cookies <repo>/cookies.json` 跑 skill。biliup 跟随 symlink 读真实大小
  （skill 显示 0.00GB 是 stat 符号链接的 cosmetic 假象，不影响）。
- **上传日志「正常态」**：biliup 在 `pre_upload` 后**日志静默数分钟**（分块进度走 stderr 进度条不写日志）、
  `ps` 也可能看不到——**这是正常上传中，不是死了，别杀**。靠后台完成通知判断。
- **auth**：`cookies.json`（仓库根 / `~/.config/biliup/` / `~/`，biliup CLI auth，**别删别提交**）。
- **删稿**：`biliup` 无删稿命令；B站删稿 API（`POST member.bilibili.com/x/web/archive/delete`，aid+csrf）
  **已加人机验证**（`340022 验证码错误`），headless 删不了 → **让用户在创作中心手动删**。
  重传前先删旧稿（B站不支持改稿件视频内容）。

## 硬性约束

- **部署安全 guard（长期规则,除非用户明确 override)：任何重新部署(本地 docker / VPS worker)前,
  必须先确认没有正在录制的任务;有则等待。**
  - 判定依据:`GET /api/tasks` 里 `recording === true`(真正在录)。`running: true` 只表示任务已启用/在等开播,
    不代表正在录 —— 等开播的状态下重启是安全的;`recording: true` 才是不能打断的。
  - 部署前查**两个节点**(任一在录就等):
    - 本地:`curl -s http://127.0.0.1:7860/api/tasks`
    - VPS:`ssh ubuntu@100.97.21.80 'curl -s http://127.0.0.1:7860/api/tasks'`
  - **上传也算在途（`scripts/deploy-precheck.sh` 为唯一实现，三态口径）**：`GET /api/proc/active` 的
    `running.biliup>0` → 等待；端点 404（旧 bundle，无 proc-queue）→ blocking 路径的上传不在队列里，
    改查节点 `<dataRoot>/stage/*/.drec-node-result.json` 有无**未陈旧**（默认 6h 内）的 `phase=uploading`：有 → 等待，
    无 → 记录「该节点无法确认」后放行，读不到 stage 目录 → 当未知；不可达 / 超时 / 503 / 响应看不懂 → fail-closed 等待。
    检查范围 = master + VPS1 + VPS2，部署前直接跑该脚本（退出码 0 放行 / 1 在录或在传 / 2 状态未知）。
  - 有录制 → **不要重启**;等录制结束(可周期性轮询)或先告诉用户什么时候可以部署。
  - 只有用户**明确要求**(如"强制部署""现在就部署""override")才可无视此 guard。
  - 原因:重启会杀掉录制子进程 → 当前分段被截断,可能丢流且 hub 侧留下不完整产物。
- **`.xml` / `.ass` 的保护口径 = 「不得删掉最后一份」**（不可再生），不是「任何位置都永不删」：
  - **源录像目录**（`recordings/`，唯一弹幕源）默认禁删 —— hook 会拦。
  - **stage 目录内**（副本/成品）可删；清理逻辑按 `xmlKeepRule`：保留 stage → 删节点源 .xml（副本在 stage）；
    清空 stage（`stageAfterDone`）→ 保留节点源 .xml、删 stage 的 .xml/.ass。**两处永不同时删光**。
  - 视频（`.ts`/`.mp4`/`.flv`）总删。
  - hook（`.Codex/hooks/block_xml_ass_delete.py`）已按此口径放宽：只动 `stage/` 的删除放行，触及 `recordings/` 仍拦。
- **不要破坏 VPS 生产录制**：VPS 只读检查，不杀进程/不删文件。
- 测试录制只用 VPS，本地仅验证 TS（本地 macOS 有 rc-11 fork 污染）。
- `cookies.json`（biliup B站上传 auth）、`config.yaml`、本地 `.db` 库文件、`.env` 已 gitignore，勿提交。

## 版本规则（package.json `version`）

**按路径判定，不按提交类型：任何改动触及运行时路径（清单见下）的 PR 都必须 bump 一次 version，
与是否部署、与 type 是 feat/fix/refactor/chore 无关。** 版本号是产物变更的标记，不是部署的标记——
一个版本可以只 commit/push 而不部署；也可以攒几个版本后一起部署。

- 触及运行时路径（通常是 `feat` / `fix`，也包括改依赖锁文件的 `chore`、改源码的 `refactor`）→ 在 commit **之前** 把根目录
  `package.json` 的 `version` patch +1（`0.0.X` → `0.0.X+1`），并重新执行 `pnpm bundle`
  使 `dist/douyin-rec.mjs` 内嵌的 `APP_VERSION` 同步更新。
- version bump 与代码变更合入**同一个 commit**（`chore: bump version` 写进该 commit 的正文，
  或作为紧随其后的独立 chore commit 均可）。
- **部署不是强制的**：不需要每次 bump 都部署；部署时只需用 bundle 产物
  （`dist/douyin-rec.mjs`）的 `APP_VERSION` 确认节点上跑的是哪个版本。
- **非运行时豁免（工具类 PR）**：改动只落在工具类目录（`docs/`、`test/`、`.github/`、`plans/`、`dev/`、
  `remote/`、`scripts/` 里除两个 install 脚本外的文件 等）或 vitest 收集的用例文件(以 vitest.config 的 include 为准)时，**不 bump、不 bundle**；
  PR 的「版本」段写「无需 bump + 理由」。
  判定是**黑名单**语义：只要改动触及下列运行时路径之一，就必须 bump 并重新 bundle——
  `packages/`、`package.json`、`Dockerfile`、`docker-compose`、`dist/`、`configs/`、`assets/`、
  `esbuild.config.mjs`、`tsconfig.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.dockerignore`、
  `scripts/install-mesio.sh`、`scripts/install-biliup.sh`。
  其中 `configs/` 会经 bundle 内联进产物；`assets/`、两个 install 脚本会进镜像；`.dockerignore` 决定镜像构建上下文。
  这份清单是 `scripts/pr-gate.py` 的 `RUNTIME_PATHS` 的逐字副本——两边任何一处改动都必须同步另一处
  （有回归测试钉住），否则「人写的规则」和「机器检查」会分头漂移（这正是本条要消灭的问题）。

## 提交规范（约定式提交 / Conventional Commits）

- **格式**：`<type>(<scope>): <简短中文描述>`，正文用 bullet points 展开细节（为什么 + 改了什么）。
  - 常用 `type`：`feat`（新功能）、`fix`（修 bug）、`chore`（杂务/配置）、`docs`（文档）、`refactor`、`test`。
  - `scope` 用模块名：`danmu` / `recorder` / `task` / `hub` / `post` / `web` 等（可多个：`fix(danmu,recorder): …`）。
  - 例：`fix(recorder): 预建主播子目录，消除「开播首段 ffmpeg 失败一次」`、`feat(hub): 受管任务按房间同步到选中 workers`。
- **不要用** 旧的 `v0.0.X: 描述` 格式（已废弃，与现有 git 历史不一致）。
- 计划文件 `plans/NNN_*.md` 单独 commit，代码变更单独 commit。
- **不要加任何 AI 署名 trailer**（`Co-Authored-By: …` / `Claude-Session` / 类似行）—— commit 只写变更本身。
- 只 `git add` 本次相关文件，别带上无关的未跟踪文件；仅在用户要求时才 commit/push。

## 保留的 Python 部分

`remote/` 是 VPS 旧 Python merge 管线历史留存（`merge.py` + `deploy.sh` + `setup_vps.sh` 等），
本地保留仅供排查/迁移参考。**当前 VPS 部署/合并/上传已走 TS CLI + hub 管线**：VPS worker 跑普通
`task serve`（无 `--hub`），merge/burn/upload 由 master 侧 orchestrator 自动执行；`remote/merge*` 可清理。
