# Worker 安装

worker 是 Linux 录制节点：运行 `task serve`，接收 master 下发的受管任务并录制。

## 边界

安装器只负责：

- 安装 `dist/douyin-rec.mjs` 和 `mesio`
- 生成 systemd service
- 可选安装 Tailscale 或 cloudflared 客户端

安装器不负责：

- 生成、复制或保存 SSH key
- 执行 `tailscale up`、`cloudflared login`
- 管理 Tailscale ACL、Cloudflare Access、防火墙或 VPN
- 在配置或数据库中保存 Secret

network 和认证由用户现有基础设施负责。drec master 只保存可达的 SSH endpoint。

## 前置条件

- Linux + systemd
- Node.js 24+
- `ffmpeg` / `ffprobe`
- worker 能被 master 通过 SSH 访问；可达方式可以是公网 SSH、LAN、WireGuard、Tailscale 或其他 tunnel

Debian / Ubuntu 示例：

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg
```

## 安装

发布版本：

```bash
curl -fsSL https://raw.githubusercontent.com/fuyucn/douyin-rec/main/scripts/install-worker.sh \
  | sudo sh
```

默认安装 GitHub 最新 Release。需要复现或固定版本时传
`--version x.y.z`。

默认安装位置是 `/srv/drec`，service 名为 `drec-worker`，只监听
`127.0.0.1:7860`。SSH 登录用户默认继承 `sudo` 调用者，确保 master 通过 SSH
执行隐藏命令时和 service 使用同一个数据根权限。

可选参数：

```text
--root <dir>            数据根与安装目录
--version <x.y.z>       固定发布版本（默认 latest）
--port <n>              监听端口
--host <host>           监听地址
--user <name>           service 运行用户
--service <name>        systemd service 名
--packages <list>       base,web,hub（默认 base,web）
--role <role>           worker|master（选择 hub 时自动为 master）
--tunnel <mode>         none|tailscale|cloudflared
--archive <path|url>    本地或私有镜像中的 worker tar.gz
--tz <name>             时区
--no-start              只安装，不启动
--dry-run               检查参数和归档，不写系统
```

## 版本与升级

- **stable**:`main` 上的版本发成正式 Release,安装脚本默认(`latest`)装它。
- **开发版**:其他分支只在需要部署时才发布,标为 prerelease,版本仍是 `x.y.z`,只能显式指定:
  `--version x.y.z`(或 `--archive`)。prerelease 不占用 `latest`;回到 stable = 不带 `--version` 重装。
- 版本已存在时发布流程直接失败,不覆盖已有 Release;开发分支部署前先 bump 到 main 上未用过的版本。
- 同一条命令重复运行即升级。**升级前**脚本检查节点没有录制、没有上传在途(`--check-busy` 可单独运行,
  退出码 1 = 忙);忙时拒绝重启,`--force` 才跳过。**升级后**核对节点 `/api/version` 以目标版本开头,
  不一致或 API 无响应则退出码非 0。
- 上传队列按 `biliup` / `upload-part` / `upload-prep` / `reconcile-part` 的运行中任务计数;旧节点没有队列端点
  (404)时只按录制判定。节点答复读不到(HTTP 错误、超时)按忙处理,只有连接被拒绝才视为服务没在运行。
  `--no-start` 不做忙检查且仍会覆盖文件,
  对忙节点慎用。
- 现有节点布局与默认值不同时,用 `--root`、`--service` 等参数适配,先 `--dry-run`。
- 部署开发版后要记录「节点、版本、分支、提交」,避免忘记回到 stable。

### 运行版本与安装标记

`GET /api/version` 是当前运行的 CLI/API 版本依据，返回值包含补丁版本和构建提交后缀。
节点根目录的 `VERSION` 与归档清单的 `version` 则记录最近一次完整安装所用的
worker 归档版本；发布归档中的版本号通常不含提交后缀。

安装器会从归档复制这两个标记。仅更新 bundle 的流程（包括 `auto-deploy.sh` 的
`update_node`）不更新归档标记，也不代表其他安装组件已一起升级，因此标记滞后本身不表示
旧服务仍在运行。不要为使数值相同而把归档清单改写成当前 bundle 版本。

升级验收应读取运行接口，并与目标产物的内嵌版本及校验值核对；归档标记仅用于追溯安装来源。
若运行接口与目标不一致，应排查部署路径及服务进程，不能仅凭 `VERSION` 判定升级成功。

## Packages 与角色

默认安装完整 worker package：

```text
base + web
```

其中：

- `base`：CLI/API、录制、弹幕、mesio、systemd 基础
- `web`：Web UI 静态资源，依赖 `base`
- `hub`：Hub 配置模板和 `--hub` 运行模式，依赖 `base + web`

安装无 Web UI 的 headless worker：

```bash
curl -fsSL https://raw.githubusercontent.com/fuyucn/douyin-rec/main/scripts/install-worker.sh \
  | sudo sh -s -- --packages base
```

安装单机 master：

```bash
curl -fsSL https://raw.githubusercontent.com/fuyucn/douyin-rec/main/scripts/install-worker.sh \
  | sudo sh -s -- --packages base,web,hub --role master
```

master 模式会生成：

```text
<root>/config/hub.config.example.json
```

实际运行前配置：

```text
<root>/config/hub.config.json
```

安装器不会自动安装 `biliup`、Playwright/Chromium、CJK 字体等 master
可选依赖；缺少时会在安装阶段给出 warning。

## Tunnel

`--tunnel none`

安装器不碰网络。适合公网 SSH、LAN、Tailscale/WireGuard 已由用户配置好的场景。

`--tunnel tailscale`

缺少 Tailscale 时安装客户端，但不会登录：

```bash
sudo tailscale up
sudo tailscale status
```

master 使用 tailnet 主机名：

```json
{
  "id": "vps1",
  "kind": "ssh",
  "host": "drec-vps",
  "dataRoot": "/srv/drec"
}
```

`--tunnel cloudflared`

缺少 cloudflared 时安装客户端，但不会创建或登录 tunnel：

```bash
cloudflared tunnel login
cloudflared tunnel run <tunnel-name>
```

master 侧通过用户自己的 `~/.ssh/config` 使用 tunnel：

```sshconfig
Host drec-vps
  HostName drec-vps.example.com
  User ubuntu
  ProxyCommand cloudflared access ssh --hostname %h
```

## Master 配置

drec 不知道 key/token，只调用 SSH alias：

```json
{
  "id": "vps1",
  "name": "香港 VPS",
  "kind": "ssh",
  "host": "drec-vps",
  "dataRoot": "/srv/drec"
}
```

在 master 的 `~/.ssh/config` 中配置认证：

```sshconfig
Host drec-vps
  HostName 203.0.113.10
  User ubuntu
  IdentityFile ~/.ssh/drec_vps
```

连通性检查：

```bash
ssh drec-vps -- node /srv/drec/dist/douyin-rec.mjs _tasks /srv/drec
```

## 运维

```bash
sudo systemctl status drec-worker
sudo journalctl -u drec-worker -f
curl -fsS http://127.0.0.1:7860/api/version
```

核对当前运行版本时使用上面的接口；启用访问鉴权时通过现有密钥机制访问，勿把密钥写入
日志或工单。`VERSION` 和归档清单只能回答「最近完整安装了哪个归档」，不能回答「当前
服务运行哪个 bundle」。仅检查接口版本也不等于完成行为验收。

升级时重新运行 install 命令即可。未显式传 `--packages` / `--role` 时，
安装器会保留已写入 `/etc/<service>.env` 的原组合。安装器只更新受管
package、systemd 配置和 env，不修改 SSH、Tailscale、Cloudflare、数据库、
录像目录或用户凭据。

### 上传登录态与直播直传

直播直传（0 落盘）由 service 用户读取 `<root>/config/biliup/cookies.json`。
安装与升级会把这个文件修正为 `root:<service 组> 0640`（root 与服务组可读，
不对其他用户开放）。手工部署或换节点后请自行确认：

```bash
sudo -u <service 用户> test -r <root>/config/biliup/cookies.json && echo readable
```

读不到时，0 落盘会在该节点被预检拒绝（`credential_unreadable`），且只留在节点日志里；
master 侧只表现为「任务开了直播直传但没有直传」。

## 发布

发布 tag `vX.Y.Z` 时，GitHub Actions 会构建：

```text
douyin-rec-worker-linux-amd64.tar.gz
douyin-rec-worker-linux-arm64.tar.gz
```

本地构建：

```bash
pnpm bundle
cd packages/web && pnpm build
cd ../..
scripts/build-worker-release.sh --version <x.y.z> --arch all
```
