# douyin-rec (TS)

抖音 / Bilibili 直播录制 + 弹幕捕获 + 后处理 + 投稿的 TypeScript 实现。从直播流录制视频（`.ts`/`.flv` 分段）、捕获弹幕（biliLive 风格 `.xml`）、合并分段、烧录弹幕字幕、投稿 B 站,支持 sqlite 持久化任务 + Web 控制台 + 定时调度。平台与下载引擎**可插拔**;并支持**多节点同步编排(hub)**——通过控制台按房间分配 Docker 本地 worker 与 VPS worker，master 负责同步任务与选优；需要整场合并/烧录的房间走 Hub 合并上传；节点分P上传条件满足时由节点完成、不拉回，条件不满足（如多节点/烧录）则回落 Hub 管线，也会拉回并可能只合成存档。

> **这是一个私人自用项目。** 只为录制我自己关注的几位主播、把成品（仅自己可见）归档到 B 站，按我自己的工作流持续打磨；不面向公开发行、不提供支持或质量保证，文档与默认值都围绕个人使用习惯写死。代码公开仅供参考学习，请勿据此对第三方平台做任何违反其条款的事，自行承担风险。

## 状态

- **全流程完成**：录制 / 弹幕 / 合并 / 烧录(danmu + livechat) / 投稿 / Discord 通知 / sqlite 持久化任务 / 子进程化录制 / 定时调度(跨夜窗口) / Web 控制台(REST + SPA) / 终端 TUI。
- **引擎策略化录制**(通用 `record-engine` + 引擎 `ffmpeg`[默认,.ts] / `mesio`[rust-srec,.flv],任务字段 `engine` 选):取流靠平台 `getStream`(抖音 vendored a_bogus 签名,匿名不踢手机),引擎平台无关;已对真实直播 live 端到端验证。
- **Platform 抽象**：平台专属逻辑收口 `Platform` 接口 + 注册表(matchUrl/getStream/getLiving/connectDanmu/…),抖音与 bilibili **均完整实装**(取流 + 弹幕);接第二平台 = 写 `<平台>-live` 包 + 注册一行。
- **多节点 hub**(`orchestrator`):Docker `task serve --hub` 是控制器，也注册为可选的 `local` 录制 worker；VPS 运行普通 `task serve`。每个房间的 Hub 规则选择录制节点：仅 VPS 时 Docker 不会同时本地录制，选择 local+VPS 才会双录。master 按规则下发受管任务(远端只读)、收集录像并按覆盖度选优；Hub 合并上传规则（含节点分P上传条件不满足时的回落）会拉取后合并/烧录，并按规则的 upload 意图上传或仅存档；条件满足的节点分P上传或直播直传由节点完成;按房间文件化配置（全局 worker 列表 + 每房间规则）。详见 [多节点同步](#多节点同步hub)。
- `packages/` 共 20 个子包（含独立 Web；Web 不参与 pnpm workspace，workspace 成员 19 个），主线在 `main`。

## 上传方式

上传分界只有一条：**是否需要 Hub 整场合并/烧录**。

| 方式 | 谁执行 | 是否拉回 master | 适用 |
|---|---|---|---|
| **Hub 合并上传** | master 拉回分段 → 合并/烧录 → 上传 | **是**（rolling 不满足条件时回落此处；回落可能只合成存档） | 需要整场合成一个视频，或需要烧弹幕/聊天版 |
| **节点分P上传**（rolling / 边录边传） | 录制节点：每个封口分段进入节点持久队列（`proc-queue`），由该节点 serve/record 的 runner 上传；每 P 独立原生回执核验后才清理该 P 源文件 | 条件满足时否；不满足回落 Hub 管线，会 pull 且可能只合成存档 | 不需要整场合并；一个规则只选 1 个节点、关闭烧录 |
| **直播直传**（live） | 录制节点边收流边直传，分 P 续同一稿件 | 否 | 开了任务的「直播直传」；与节点分P上传互斥 |

- 不需要整场合并的房间应走**节点分P上传**；Hub 只负责「必须合并/烧录」的场次。
- 三种方式都保留源文件的确认后清理规则；`.xml`/`.ass` 仍遵守「不得删掉最后一份」。
- 配置字段不变：Hub 合并上传 = `upload.mode=upload`；节点分P上传 = `upload.mode=rolling`；直播直传 = 任务级 `streamUpload`。详见 **[docs/upload-modes.md](./docs/upload-modes.md)**。

> Hub 受管不等于上传归 master：rolling 生效时由录制节点上传；只有规则 `upload` 或 rolling 条件不满足（烧录/非单节点）才回到 Hub 管线。节点上传失败或状态不确定转人工，不自动建第二稿。**没有新旧路径开关**：节点分P上传固定走节点持久队列（`upload-part` → 独立 `observed` 回执 → `cleanup-part` 逐 P 清理），`accepted` 不等待回读、不阻塞下一 P；BV 或源文件消失都不是 Hub 的完成证明。

## 架构

`packages/` 共 20 个子包（含独立 Web；Web 不参与 pnpm workspace，workspace 成员 19 个），收敛成 **2 个可插拔接缝** + **1 个多节点编排层**:**平台轴**(各 `<平台>-live`,平台专属取流+弹幕)+ **引擎轴**(`record-engine`,平台无关下载)+ **多节点 hub**(`orchestrator`,master 管理任务分配、收集选中节点录像并后处理),其余全通用。依赖只能向下（`test/arch/layering.test.ts` 守护）。esbuild 把 `cli` 打成 `dist/douyin-rec.mjs`。

> 📐 **架构图(依赖分层 + 运行时数据流,mermaid)：[docs/architecture.md](./docs/architecture.md)**(GitHub 直接渲染);可交互版 [docs/architecture.html](./docs/architecture.html)。

> 以下是**核心目录节选**。完整架构图及图下说明覆盖全部子包（README 未逐项展开的目录和独立 Web 均可在图中查找）：[依赖分层图](./docs/architecture.md#依赖分层图) · [可交互架构图](./docs/architecture.html)。

```
packages/
├── core/                  # 契约 + 注册表:Platform 接口 + DownloadEngine 接口 + 注册表 + types/config/notify/api-types + log(scoped logger)
├── observability/         # 日志/通知实现:Notifier/EventCenter/TaskLogStore/FileLogger(接口在 core)
├── post-process/          # 后处理纯函数:concat / burn / ass(rolling·livechat·multi·emoji·render) / merge / ffmpeg / fonts
├── ffmpeg-recorder-extra/ # 附加:流信息 logStreamMeta + 设备检测 detectDevice
├── record-engine/         # 【引擎轴·平台无关】通用 PollingRecorder + 下载引擎 ffmpeg(.ts)/mesio(.flv);取流经 platform.getStream(url+headers)
├── douyin-live/           # 【平台轴】douyinPlatform:src/{stream(vendored a_bogus 取流)+ danmaku(自有 TS WS 客户端,仅签名/schema vendored)} + probe + index 装配
├── bilibili-live/         # 【平台轴】bilibiliPlatform:getStream(getRoomPlayInfo,headers 带 referer)/getLiving;connectDanmu 实装(WBI 签名 + 二进制 WS 协议)
├── manager/               # RecordingSession:会话编排 + onLive 经 platform.connectDanmu 连弹幕 + 健康告警 + 断流重连 + 会话级 xml + {base}.session.json sidecar(身份+缺口)
├── orchestrator/          # 【多节点 hub】Transport(local/ssh/tailscale-ssh) + identity(按 platform,roomSlug 聚类) + select(覆盖度选优) + reconciler + pipeline(选优→pull→merge→burn→穿插上传) + SyncLedger + 受管任务下发(task-sync)
├── app/                   # stateful:db/store(房间归一化+平台校验) / hub-store(文件版 hub 规则) / task-manager / daemon / web(api+server) / events / login / upload
├── cli/                   # 入口:record/merge/burn/probe + task(serve [--hub]) · providers-register(注册平台 douyin/bilibili + 引擎 ffmpeg/mesio)
└── web/                   # React19 + jotai + @base-ui/react + Tailwind v4 前端 → packages/web/dist,由 app/web/server 托管
```

> 详细:**[docs/cli.md](./docs/cli.md)**(完整 CLI) · **[docs/app.md](./docs/app.md)**(app / web 层)。

## 技术栈

Node 24（`node:sqlite` 内置）· TypeScript · pnpm workspace · vitest · commander · esbuild。取流靠 **vendored a_bogus 签名**（`packages/douyin-live/src/vendor`，源自 `@bililive-tools/douyin-recorder`，自维护副本）· 弹幕 WS = **自有 TS 客户端**（`packages/douyin-live/src/danmaku/client.ts`,参考 `douyin-danma-listener` 重写;仅 `webmssdk.js`/`proto.js` 作 vendored）· `fast-xml-parser` · `eastasianwidth` · `yaml`。系统依赖：`ffmpeg`/`ffprobe`（录制/合并/烧录），`biliup` CLI（投稿），可选 `mesio`（rust-srec,`bin/`,mesio 引擎用）。

可选：`playwright`（仅 Web 控制台「扫码登录」需要，见 [docs/app.md 扫码登录](./docs/app.md#扫码登录-qr-login)）。它无法打进单文件 bundle（自带原生浏览器），故在 esbuild 中标记 external、运行时懒加载。装法：

```bash
pnpm add playwright && npx playwright install chromium   # 仅扫码登录需要；不装则手动粘 cookie
```

## 安装 & 构建

```bash
pnpm install      # pnpm workspace（无 pnpm patch，取流/弹幕依赖均已 vendored，见下「依赖补丁」）
pnpm typecheck    # tsc --noEmit，0 错误
pnpm test         # vitest run
pnpm bundle       # esbuild → 单文件 dist/douyin-rec.mjs（带 shebang，推荐）
pnpm build        # （可选）tsc 逐文件转译到 dist/，供调试
```

For bounded test execution, memory diagnostics and the test-tooling typecheck,
see [Testing](./docs/testing.md).

Run `pnpm lint` for the pinned Oxlint correctness gate. See
[Linting](./docs/linting.md) for rule coverage and the exact existing-debt baseline.

`pnpm bundle` 把全部依赖 + 补丁内联成一个自包含文件 `dist/douyin-rec.mjs`（~2.9MB），拷到任何有 node + ffmpeg 的机器即可运行（无需 `node_modules`）。它顺便规避了 tsx 的 `development` 条件坑（见「已知限制」）。也可 `npm i -g .` 装成全局命令 `douyin-rec`。

## 快速开始

```bash
pnpm bundle

# 录制（默认 ffmpeg 引擎 + 弹幕；Ctrl-C 干净收尾）
node dist/douyin-rec.mjs record --room 36464127515 --quality origin --danmu 1

# 合并分段 → {base}.mp4
node dist/douyin-rec.mjs merge --in ./recordings

# 烧录弹幕（滚动）→ {base}_danmu.mp4
node dist/douyin-rec.mjs burn --video recordings/{base}.mp4 --xml recordings/{base}.xml

# 投稿 B 站（默认仅自己可见）
node dist/douyin-rec.mjs upload --video recordings/{base}_danmu.mp4 --title "标题"

# 全局抖音账号 cookie（所有任务共享；扫码登录走 Web 控制台）
node dist/douyin-rec.mjs cookie set --str "x=1; sessionid=abc"   # 或 --file ./cookies.txt
node dist/douyin-rec.mjs cookie show                            # 查看状态（不打印原始值）

# Web 控制台（http://localhost:7860；默认含定时调度，加 --no-schedule 可关）
node dist/douyin-rec.mjs task serve --port 7860
```

每个命令的全部选项与示例见 **[docs/cli.md](./docs/cli.md)**。

## 数据目录（`DOUYIN_REC_ROOT`）

db / recordings / stage / config（含 hub 规则、biliup cookies）全部收在**一个数据根**下，不散落在项目里：

```
<DOUYIN_REC_ROOT>/
├── db/drec.db
├── recordings/{主播}/…
├── stage/…                      # hub 合成暂存
└── config/
    ├── biliup/cookies.json
    ├── hub.config.json          # hub 全局配置
    └── hub/{platform}.{roomSlug}.json  # hub 每房间任务配置
```

- **未设 `DOUYIN_REC_ROOT`** → 默认 `./output-data`（相对启动 cwd）。裸跑 `node dist/douyin-rec.mjs record ...` 或 `task serve` 不再把文件散在项目根（旧默认 `./recordings`、`./douyin-rec.db`、`./stage` 平铺在 cwd；下一版库名是 `drec.db`）。
- **本地多实例约定**：本仓库用 `DOUYIN_REC_ROOT=./data-local` 跑 `pnpm serve:local`（独立于 docker 生产），互不干扰。
- **Docker** 固定 `DOUYIN_REC_ROOT=/output-data`（容器内路径，与代码默认根同名；compose 挂载卷映射到宿主机 `docker-data/`，见下）——不受上述默认值影响。
- 专用 env（`DOUYIN_REC_DB` / `DOUYIN_REC_OUTPUT` / `BILIUP_COOKIE`）可单独覆盖某一项，优先级最高。
- **裸跑支持 `.env`**：`node dist/douyin-rec.mjs ...` 启动会自动读 `<cwd>/.env`（Node 24 内置
  `process.loadEnvFile`，无 `.env` 静默跳过）。和 docker 用的是同一份格式，本地想固定
  `DOUYIN_REC_ROOT` 不想每次手动 `export`，抄一份 `.env.example` 改改即可。docker 不受影响
  （容器内没有这个文件，且它的根固定写死在 `docker-compose.yml`）。

## 时区（`settings.timezone`）

时区由 **config 决定，不看 host/容器的 `TZ` 环境变量**——`task serve` 启动时读数据库里的
`settings.timezone`（未设 → 默认 `Asia/Shanghai`，因为录的都是国内主播，排期按其北京时间开播习惯定），**覆盖** `process.env.TZ`，启动日志打一行
`[tz] 时区 = ...` 可查。改用 `GET`/`POST /api/timezone`，立即生效（daemon 下一次 tick 就用新值，不用重启）；
设非法 IANA 时区名会被拒绝（400），不会让打错的值悄悄让所有 schedule 窗口算错。

- **为什么不用 env 控制**：host/容器层的 `TZ` 很难从进程外部内省——`docker compose exec ... date` /
  `ssh <host> date` 看到的是那条临时 shell 自己的环境，不是目标服务进程实际用的（得挖
  `/proc/<pid>/environ` 才能确认），曾因此误判过一次生产节点的时区。config 驱动后唯一真理源就是
  这一个设置，启动日志/API 一眼可查，不用再猜。
- docker-compose.yml / systemd 里仍保留的 `TZ=` 只是**容器/服务启动前几毫秒的初始值**（外加给
  `date` 等诊断命令一个参考），我们自己的代码启动后会立刻覆盖它——不用去改那些文件。

### 「自动录制」是谁做的？

| | 跑录制? | 自动? |
|---|---|---|
| `task serve`（docker/本地） | ✅ 执行方（spawn `record` 子进程） | **默认开调度**：启用的任务**无窗口=24h 录 / 有窗口=窗口内录**；`--no-schedule` 退化为纯手动 |
| Web 控制台 | ❌ 只遥控/查看 | 只是发指令给 serve |

要让任务自动录：任务**已启用（enabled）**即可（serve 默认带调度）；设了定时窗口就窗口内录、没设就 24h。跟 Web 开不开**无关**。

## 同时跑两个实例（本地开发 + docker 生产）

两个 serve 各用一个端口 + **各自独立的 DB**就能并行、互不干扰（共用 DB 会让两个 TaskManager 抢着 spawn 录制 → 双录冲突）。

```bash
# 生产：docker，:7860（.env 的 PORT），DB 在 docker-data/db
docker compose up -d

# 开发：本地，:7861，独立数据根 data-local（db 在 data-local/db）
pnpm serve:local        # = DOUYIN_REC_ROOT=./data-local task serve --port 7861（默认含调度）

# Web UI 分别看：
#   docker :7860 / 本地 :7861
```

docker 宿主机端口由 `.env` 的 `PORT` 控制（容器内固定 7860），改完 `docker compose up -d` 生效。`.env` / `*.db` 均已 gitignore。

## Docker 部署（单容器：Web UI + 定时调度）

把录制服务跑成一个容器（`task serve`，默认含定时调度）。数据全在挂载卷上，重建不丢。

```bash
cp .env.example .env          # 改时区 / 宿主机路径 / 端口 / Discord
docker compose up -d --build  # 构建并启动（要部署最新版就再跑这条）
docker compose logs -f        # 看日志
docker compose down           # 停
```

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATA_ROOT` | `./docker-data` | 宿主机**单一数据根** → 容器 `/output-data`（内部固定：`db/` `recordings/` `config/`） |
| `TS_AUTHKEY` | 无（必填） | Tailscale 可复用 auth key（sidecar 用；docker 作 master 时经它够到 VPS） |
| `PORT` | `7860` | Web UI 宿主机端口 |
| `BIND` | 所有网卡 | 端口绑定网卡；非回环访问强制要求 `DREC_WEB_TOKEN`（留空则首启生成密钥文件） |
| `TZ` | `Asia/Shanghai` | 仅作容器启动前几毫秒 + `date` 等诊断命令的参考值；**调度实际用的时区由 config 决定**(`settings.timezone`,未设默认也是 `Asia/Shanghai`,启动时 `applyTimezone()` 覆盖 `process.env.TZ`,不看这个 env)。查/改走 `GET`/`POST /api/timezone`,或看启动日志 `[tz] 时区 = ...` |
| `DISCORD_WEBHOOK` | 空 | 可选通知 |

- 镜像基于 `node:24-bookworm-slim` + `ffmpeg`，运行自包含 bundle（无需 node_modules）。Linux 容器免疫 macOS 的 rc-11 fork 崩溃。
- 镜像**含 playwright + chromium**，容器内 Web 控制台「扫码登录」可用。
- cookie / 任务等设置都存在 DB 卷里，跨重建保留。

完整部署指南（环境变量、卷、时区、排查）见 **[docs/docker.md](./docs/docker.md)**。

## 多节点同步（hub）

由 **master** 控制台为各房间选择录制节点，再由 master 统一发现录像并选优。只有 **Hub 合并上传**规则（含节点分P上传条件不满足时的回落）需要拉取、合并/烧录，并按规则上传或仅存档；条件满足的节点分P上传与直播直传由选中节点完成。Docker master 也可以作为 `local` worker 录制，但不会自动参与每个房间:

```bash
node dist/douyin-rec.mjs task serve --port 7860 --hub   # master(如 docker):Web + 调度 + hub
node dist/douyin-rec.mjs task serve --port 7860         # worker(如 VPS):普通 serve,无 --hub
```

- **VPS worker 不需要 `--hub`**:master 经 **SSH** 主动连接——任务同步走 `_tasks`/`_apply-tasks` 对账(见下)，录制清单走 `_inventory`（扫 `recordings/` 输出 JSON 清单）；仅 Hub 合并上传（含 rolling 条件不满足的回落）才走 rsync；回落仍按规则上传或仅合成存档，清理另行判定。worker 只需 SSH 可达 + 有 `dist` 产物。
- **worker 安装**:Linux/systemd 节点可用 `scripts/install-worker.sh` 安装；脚本只处理 runtime/service/可选 tunnel 客户端，SSH key、Tailscale ACL、Cloudflare Access 等认证全部由用户配置。见 **[docs/worker-install.md](./docs/worker-install.md)**。
- **受管任务下发(2026-08)**:hub 规则绑定一个 master 本地任务(`recording.sourceTaskId`)并勾选参与节点(`workers`);master 按 `(platform, roomSlug)` 把任务定义下发到各节点(启动 + 周期 1min + 变更即同步),远端任务标 `managedBy='hub'`,Web 只读、禁止改删启停;本机 local worker `adopt=false`,源任务保持可编辑。cookies 只单向下发,节点本地 override(cookies/outDir/webhook)保留;不再期望的任务两阶段删除(先停、收播后删)。
- **节点分配与任务启停**:Hub 页将源任务绑定到房间规则并选择 `workers`;任务页的 enabled/启动状态代表该房间的录制意图，Hub 将其同步到选中 worker。只选 `vps2` 时 master 抑制该源任务的本机录制；选 `local` 与 `vps2` 才会双录。操作通过 Web 控制台进行，不需要在 VPS 后台单独创建/启停任务。
- **身份/选优**:录制端写会话边车(roomSlug + platform + 缺口);master 按 **(platform, roomSlug)** 聚成一场(douyin/bilibili 同房间号不撞)→ 覆盖度选优(**完整录全优先**;所有节点都断流 → 中断 + 通知 + 不删源)。**只有 Hub 合并上传的规则（含 rolling 条件不满足的回落）**才会拉取 → 合并/烧 danmu+livechat → **按规则上传或仅合成存档**；条件满足的节点分P上传与直播直传不拉回整场。
- **收播发现**:master 本机录制的 `recordEnd` 可即时触发处理；远端 worker 的收播事件不直接转发到 master，远端独录由周期 reconcile 扫描发现，master 离线时录制的文件也会在恢复后补处理。
- **主控录制状态**:master 任务列表和详情读取所选 worker 的活动录制房间，每 5 秒刷新；状态徽章显示实际录制节点名，worker 不可达时显示节点离线。
- **状态字段**:`GET /api/tasks` 的 `running`/`recording` 只代表 master 本机；远端录制看 `recordingWorkers`（`{workerId, workerName, state}`）。hub 未启用时该字段缺省。
- **旧规则兼容**:房间规则未写 `workers` 时，仍按兼容逻辑同步到全部已配置 worker；在控制台维护规则时应明确选择节点。
- **配置 = 文件**(对标 DLR,文件=唯一真理源):全局 `<root>/config/hub.config.json`(workers,旧名 tenants 兼容)+ 每房间 `<root>/config/hub/{platform}.{roomSlug}.json`(`{enabled, pipeline:{steps, upload:{mode:stage|upload, private}, cleanup}}`)。Web「Hub」页(master 才显示)增删改 = 建/写/删这些文件;现读不缓存 → UI 与手改文件天然同步。
- 设计与实测见 **[docs/multi-node-sync.md](./docs/multi-node-sync.md)** + **[docs/multi-node-sync-followups.md](./docs/multi-node-sync-followups.md)**。

## 依赖补丁（pnpm patch）

**当前无 pnpm patch**（`patches/` 为空，`pnpm-workspace.yaml` 无 `patchedDependencies`）。所有曾经的补丁都已通过 vendoring 消除:

- 抖音取流签名(a_bogus 等)+ FLV 重连 flags → vendored 进 `packages/douyin-live/src/vendor`(自维护副本,直接改源)；FLV `-reconnect` flags 由 `record-engine` 的 ffmpeg 引擎拼进 ffmpeg 参数。原 `@bililive-tools/douyin-recorder` 的 sm-crypto / ffmpeg patch 随之取消。
- 弹幕 WS → **我们自己的 TS 客户端 `packages/douyin-live/src/danmaku/client.ts`**(参考 `douyin-danma-listener` 重写,非复制;含 uid 稳定化防踢 + 按 payloadEncoding 解压);仅签名 `webmssdk.js`(a_bogus) + schema `proto.js` 作 vendored blob 保留。

## 已知限制 / 取舍

- **分段命名 `{name}_{开播时刻}_{NNN}`**：自研录制器用 `_NNN`（3 位补零）后缀；merge/burn 的分组规则识别 `-PARTNNN`、`_PARTNNN`、`_NNN`（mesio）、无后缀单文件,容器 `.ts`/`.flv` 均认。
- **不稳定流靠 FLV 重连缓解**：除 session 级断流指数退避重连外,`record-engine` 的 ffmpeg 引擎在 input 层拼了 `-reconnect*` 参数；另有卡死看门狗(无新输出超 60s 杀进程重连)。
- **livechat / 多段烧录排除 `member`（进场）**：对齐 VPS/Python 输出——5000+ 条进场会刷屏，Python 不收，故 TS 也排除。
- **录制必须 `node dist`、不能 `tsx`**：`packages/douyin-live` 的 vendored 取流依赖 `sm-crypto`/`protobufjs`（CJS），tsx/直 import 下 ESM interop 拿不到具名导出 → 签名/解码崩溃。打包后 `node dist/douyin-rec.mjs` 正常。也因此 recorder/douyin-live 无法在 vitest 里 import（零单测,靠 live + 假平台 `test/setup.ts`）。
- **生产用 Linux/VPS**：抖音取流(a_bogus/sm-crypto)在 macOS 下偶发 fork+Network.framework SIGSEGV（rc=-11），生产录制请在 Linux 上跑(docker 镜像免疫)。
- **Web 静态文件解析**：esbuild 只打包 JS，SPA `index.html` 在运行时从源码树读取；脱离源码树部署需设 `DOUYIN_REC_STATIC`（详见 [docs/app.md](./docs/app.md#spa-静态文件解析-static-htmlts)）。
- **cookie 两层模型**：(1) **全局账号 cookie**——登录一次（Web 扫码登录 / `cookie set` / Web 手动粘贴），所有任务共享 `settings.defaultCookies`；(2) **每任务 `useCookie` 开关**（默认开，CLI `task add --use-cookie <0|1>`，Web 创建表单有「使用 cookie 抓弹幕(礼物)」开关）——决定该任务是否把全局 cookie 传给录制器。解析规则（`resolveTaskCookies`，两条录制路径共用）：`useCookie=false` → 无 cookie（匿名）；`useCookie=true` → 任务专属 `task.cookies`（`task add --cookies-file` 可选覆盖）> 全局 `defaultCookies` > 无。`tasks` 表包含 `useCookie` 列（NOT NULL，默认 1）。详见 [docs/cli.md cookie](./docs/cli.md#cookie--全局账号-cookie)。
- **匿名 vs cookie 弹幕**：匿名 WS 即可拿大部分公开直播间的评论弹幕（实测可收 `<d>`）；礼物 `<gift>` 等需登录态 cookie；cookie 还能缓解长连接 session timeout，长录建议带上。把某任务 `useCookie` 设为关，可让它走匿名连接——例如另一个任务已用同一 cookie 录制时，避免第二个 WS 连接冲突。
- **弹幕 xml 写入**：录制 video-only，弹幕由独立 `DanmuSource` + 本项目 `XmlDanmuWriter` 落盘(biliLive 兼容格式,会话级 xml)。
- **未实现 `task start` / `task stop` CLI 子命令**：进程化启停只通过 Web API 或 daemon 自动调度暴露（见 [docs/app.md](./docs/app.md#已实现--未实现)）。
- **扫码登录需完整安装（playwright + chromium），单文件 bundle 不够用**：扫码登录靠 headless 真浏览器在抖音登录页里中继二维码到网页——因为抖音 qrcode 接口依赖浏览器 webmssdk 生成的 `msToken`/`s_v_web_id`，纯 server 端拿不到（实测结论，详见 [docs/app.md 扫码登录](./docs/app.md#扫码登录-qr-login)）。playwright 无法打进 bundle，需另装；不装时扫码登录报错降级，手动粘 cookie 照常可用。

## 致谢 / Credits

本项目是 TypeScript 重写的自用实现，思路与部分底层代码受以下开源项目启发，特此致谢：

- **[bililive-tools](https://github.com/renmu123/biliLive-tools)**（[@renmu123](https://github.com/renmu123)）——录制管线 / 取流 / 后处理思路的主要参考。抖音取流签名（a_bogus 等）的 vendored 副本（`packages/douyin-live/src/vendor`）源自其 `@bililive-tools/douyin-recorder`。
- **[DouyinLiveRecorder](https://github.com/ihmily/DouyinLiveRecorder)**（[@ihmily](https://github.com/ihmily)）——抖音直播录制的早期参考实现（本项目最初的 Python 版即基于它，现已全部用 TS 重写）。
- 弹幕 WS 客户端（`packages/douyin-live/src/danmaku/client.ts`）参考 **douyin-danma-listener** 重写（非复制），仅保留签名 `webmssdk.js` 与 schema `proto.js` 作 vendored blob。

上述项目各自的许可与版权归原作者所有。
