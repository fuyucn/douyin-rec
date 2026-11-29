#!/usr/bin/env sh
# install-worker.sh - Linux worker installer.
#
# Design boundaries:
#   - Installs the drec worker runtime, systemd service, and optional tunnel client.
#   - Does not create or store SSH keys, Tailscale auth keys, Cloudflare tokens, or secrets.
#   - Does not perform ssh-copy-id, tailscale up, cloudflared login, or other auth actions.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/fuyucn/douyin-rec/main/scripts/install-worker.sh \
#     | sudo sh
#
# Downloads from the GitHub Release by default:
#   douyin-rec-worker-linux-amd64.tar.gz
#   douyin-rec-worker-linux-arm64.tar.gz
#
# For local development, pass --archive <local tar.gz or URL>.
set -eu

REPO="${DREC_REPO:-fuyucn/douyin-rec}"
# 从 GitHub raw 拉辅助脚本(install-biliup.sh)用的 ref;默认 main(与本脚本自身的文档 URL 同源)。
RELEASE_REF="${DREC_REF:-main}"
VERSION="${DREC_VERSION:-latest}"
ROOT="${DREC_ROOT:-/srv/drec}"
PORT="${DREC_PORT:-7860}"
HOST="${DREC_HOST:-127.0.0.1}"
SERVICE="${DREC_SERVICE:-drec-worker}"
SERVICE_USER="${DREC_USER:-${SUDO_USER:-root}}"
TUNNEL="${DREC_TUNNEL:-none}"
ARCHIVE="${DREC_ARCHIVE:-}"
TIMEZONE="${DREC_TZ:-Asia/Shanghai}"
PACKAGES="${DREC_PACKAGES:-}"
ROLE="${DREC_ROLE:-}"
PACKAGES_EXPLICIT=0
ROLE_EXPLICIT=0
DRY_RUN=0
START=1
FORCE=0
CHECK_BUSY=0
# 节点侧上传(experimental,见 plans/027):装 biliup 二进制到 <root>/bin。默认关(worker 保持轻量)。
WITH_UPLOAD="${DREC_WITH_UPLOAD:-0}"

usage() {
  cat <<'EOF'
Usage:
  install-worker.sh [options]

Options:
  --version <x.y.z>       Pin a release version (default: latest)
  --root <dir>            Data root and install directory (default: /srv/drec)
  --port <n>              Worker listen port (default: 7860)
  --host <host>           Listen address (default: 127.0.0.1; not public)
  --service <name>        systemd service name (default: drec-worker)
  --user <name>           Service user (default: sudo caller or root)
  --packages <list>       Comma-separated packages: base,web,hub (default: base,web)
  --role <role>           worker|master (default: worker; hub selection implies master)
  --tunnel <mode>         none|tailscale|cloudflared (default: none; client only)
  --archive <path|url>    Custom worker tar.gz (development/private mirror)
  --tz <name>             Timezone (default: Asia/Shanghai)
  --no-start              Install without starting the service
  --with-upload           Also install biliup (needed for node-side upload, experimental)
  --dry-run               Validate arguments and archive without writing to the system
  --check-busy            Only check whether the running node is recording/uploading (exit 1 = busy)
  --verify-version <a> <b> Internal: exit 0 if reported version <b> matches installed <a>
  --force                 Install even if the running node is recording or uploading
  -h, --help              Show help
EOF
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}
# mesio 可运行性校验:**文件存在 + 可执行位**并不等于「跑得起来」。
# 实测踩坑:发布包里的 mesio 是 linux-gnu(动态链接 glibc),需要 GLIBC 2.38/2.39,
# 而 Ubuntu 22.04 只有 2.35 → 二进制存在、权限正确,但一执行就报 GLIBC 缺失并退出。
# 只检查文件属性会放它过去,后果是录制反复失败(短命录制 → 退避到 300s),
# 表现为「界面显示录制中、磁盘一个字节不涨」,用户很久才发现。
# 故安装时**真的执行一次**;不通过则警告(不 fail:ffmpeg 是默认引擎,mesio 属可选能力,
# 装不上不该让整个 worker 安装失败)。同时给出可执行的修复建议。
check_mesio_runs() {
  _bin="$1"
  if out="$("$_bin" --version 2>&1)"; then
    printf 'mesio 自检通过: %s\n' "$out"
    return 0
  fi
  warn "mesio 无法运行(安装继续,录制会回落到 ffmpeg):"
  warn "  $out"
  warn "  常见原因:该二进制是 linux-gnu 动态链接版,系统 GLIBC 过旧(需 2.38+)。"
  warn "  修复:用静态 musl 版重建发布包(MESIO_LIBC=musl sh scripts/install-mesio.sh <dir>)。"
  return 0
}


warn() {
  printf 'Warning: %s\n' "$*" >&2
}

need_value() {
  [ "$#" -ge 2 ] || fail "$1 requires a value"
}

# The API reports "<x.y.z>-<6 hex sha>" (a bundle built without git says "-dev" and is rejected).
# Succeeds only for exactly the installed version, bare or with that sha suffix.
version_ok() {
  _want="$1"; _got="$2"
  [ "$_got" = "$_want" ] && return 0
  case "$_got" in "$_want"-*) ;; *) return 1 ;; esac
  printf '%s' "${_got#"$_want"-}" | grep -Eq '^[0-9a-f]{6}$'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) need_value "$@"; VERSION="$2"; shift 2 ;;
    --root) need_value "$@"; ROOT="$2"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --host) need_value "$@"; HOST="$2"; shift 2 ;;
    --service) need_value "$@"; SERVICE="$2"; shift 2 ;;
    --user) need_value "$@"; SERVICE_USER="$2"; shift 2 ;;
    --packages) need_value "$@"; PACKAGES="$2"; PACKAGES_EXPLICIT=1; shift 2 ;;
    --role) need_value "$@"; ROLE="$2"; ROLE_EXPLICIT=1; shift 2 ;;
    --tunnel) need_value "$@"; TUNNEL="$2"; shift 2 ;;
    --archive) need_value "$@"; ARCHIVE="$2"; shift 2 ;;
    --tz) need_value "$@"; TIMEZONE="$2"; shift 2 ;;
    --with-upload) WITH_UPLOAD=1; shift ;;
    --no-start) START=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --check-busy) CHECK_BUSY=1; shift ;;
    --force) FORCE=1; shift ;;
    --verify-version) [ "$#" -ge 3 ] || fail "--verify-version needs <installed> <reported>"; version_ok "$2" "$3"; exit $? ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) fail "Port must be numeric: $PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail "Port out of range: $PORT"

case "$TUNNEL" in
  none|tailscale|cloudflared) ;;
  *) fail "--tunnel supports only none|tailscale|cloudflared; got: $TUNNEL" ;;
esac

case "$SERVICE" in
  ''|*[!A-Za-z0-9_.@-]*) fail "Service name contains invalid characters: $SERVICE" ;;
esac

case "$HOST" in
  ''|*[[:space:]]*) fail "Host cannot be empty or contain whitespace: $HOST" ;;
esac
case "$TIMEZONE" in
  ''|*[[:space:]]*) fail "Timezone cannot be empty or contain whitespace: $TIMEZONE" ;;
esac

case "$ROOT" in
  /*) ;;
  *) fail "--root must be an absolute path: $ROOT" ;;
esac
case "$ROOT" in
  *[[:space:]]*) fail "--root does not support spaces: $ROOT" ;;
esac

ENV_FILE="/etc/${SERVICE}.env"

read_env_value() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

if [ -z "$PACKAGES" ]; then
  PACKAGES="$(read_env_value "$ENV_FILE" DREC_PACKAGES)"
fi
if [ -z "$ROLE" ]; then
  ROLE="$(read_env_value "$ENV_FILE" DREC_ROLE)"
fi
[ -n "$PACKAGES" ] || PACKAGES="base,web"
[ -n "$ROLE" ] || ROLE="worker"

PKG_BASE=0
PKG_WEB=0
PKG_HUB=0
OLD_IFS="$IFS"
IFS=,
for pkg in $PACKAGES; do
  case "$pkg" in
    base) PKG_BASE=1 ;;
    web) PKG_WEB=1 ;;
    hub) PKG_HUB=1 ;;
    '') ;;
    *) IFS="$OLD_IFS"; fail "Unknown package: $pkg (supported: base,web,hub)" ;;
  esac
done
IFS="$OLD_IFS"

case "$ROLE" in
  worker|master) ;;
  *) fail "--role must be worker or master; got: $ROLE" ;;
esac

if [ "$PKG_HUB" -eq 1 ] && [ "$ROLE_EXPLICIT" -eq 1 ] && [ "$ROLE" = "worker" ]; then
  fail "Package hub requires --role master"
fi
if [ "$PKG_HUB" -eq 1 ] && [ "$ROLE_EXPLICIT" -eq 0 ]; then
  ROLE="master"
fi
if [ "$ROLE" = "master" ]; then
  PKG_BASE=1
  PKG_WEB=1
  PKG_HUB=1
fi
[ "$PKG_BASE" -eq 1 ] || fail "Package base is required"

PACKAGES="base"
[ "$PKG_WEB" -eq 1 ] && PACKAGES="${PACKAGES},web"
[ "$PKG_HUB" -eq 1 ] && PACKAGES="${PACKAGES},hub"

if [ -z "$VERSION" ]; then
  VERSION="latest"
fi
case "$VERSION" in
  latest) ;;
  dev)
    [ -n "$ARCHIVE" ] || fail "Version dev requires --archive"
    ;;
  *)
    printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
      || fail "Version must be x.y.z or latest; got: $VERSION"
    ;;
esac

OS="$(uname -s)"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) fail "Unsupported architecture: $RAW_ARCH (supported: amd64 / arm64)" ;;
esac

if [ "$DRY_RUN" -eq 0 ] && [ "$CHECK_BUSY" -eq 0 ]; then
  [ "$OS" = "Linux" ] || fail "install-worker.sh currently supports Linux only"
  [ "$(id -u)" -eq 0 ] || fail "Root privileges required; run with sudo sh -s -- ..."
  command -v systemctl >/dev/null 2>&1 || fail "systemctl not found"
  command -v tar >/dev/null 2>&1 || fail "tar not found"

  NODE_BIN="$(command -v node || true)"
  [ -n "$NODE_BIN" ] || fail "Node 24+ not found; install Node and run again"
  NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
  [ "$NODE_MAJOR" -ge 24 ] || fail "Node version too old: $("$NODE_BIN" -v); Node 24+ required"

  command -v ffmpeg >/dev/null 2>&1 || fail "ffmpeg not found; install ffmpeg first"
  command -v ffprobe >/dev/null 2>&1 || fail "ffprobe not found; install a complete ffmpeg package"
  id "$SERVICE_USER" >/dev/null 2>&1 || fail "User does not exist: $SERVICE_USER"

  # rsync 是**两种角色都必需**的硬依赖(不是可选):
  #   - worker:master 拉录像时,远端要跑 `rsync --server`。缺它 → 每场 pull 都 rc=12,
  #     整个后处理管线卡在 needs_manual(2026-10-08 VPS2 实测踩到,排查成本极高)。
  #   - master:本机要跑 `rsync` 客户端。
  # 故这里 fail 而不是 warn —— 缺了它 worker 装了也是白装。
  if ! command -v rsync >/dev/null 2>&1; then
    fail "rsync not found; it is required for recording transfer (master pulls via rsync over ssh). Install it first: apt-get install -y rsync"
  fi

  if [ "$ROLE" = "master" ]; then
    command -v ssh >/dev/null 2>&1 || warn "ssh not found; SSH workers will be unavailable"
    command -v biliup >/dev/null 2>&1 || warn "biliup not found; upload nodes will fail"
    command -v fc-list >/dev/null 2>&1 || warn "fontconfig not found; subtitle burning may fail"
  fi
else
  NODE_BIN="${DREC_NODE_BIN:-node}"
fi

case "$HOST" in
  0.0.0.0|::|::0) API_HOST="127.0.0.1" ;;
  *) API_HOST="$HOST" ;;
esac
case "$API_HOST" in
  *:*) API_URL="http://[${API_HOST}]:${PORT}" ;;
  *) API_URL="http://${API_HOST}:${PORT}" ;;
esac

# Upgrade guard: restarting the service kills a recording in progress, so refuse while the
# node reports a task recording or an upload job running. An unreachable API means the node
# is not running (fresh install / stopped service) and is not busy. Unknown answers are busy.
# The helper writes only the final reason on stdout; diagnostics are never mistaken for a reason.
node_busy_reason() {
  # Resolve to an absolute path first. NODE_BIN may be the bare name "node" (that is what the
  # systemd unit needs), and a bare name is not findable under `env -i` or when the caller
  # deliberately strips node from PATH — both must mean "cannot check", not "idle".
  _n="${NODE_BIN:-node}"
  case "$_n" in
    /*) ;;
    *) _n="$(command -v "$_n" || true)" ;;
  esac
  [ -n "$_n" ] || { printf 'node missing, cannot check\n'; return 0; }
  _token_file="$ROOT/config/web-token"
  if [ ! -r "$_token_file" ]; then
    _token_file="$(systemctl show -p WorkingDirectory --value video-screenshot 2>/dev/null || true)/config/web-token"
  fi
  DREC_WEB_TOKEN="$(cat "$_token_file" 2>/dev/null || true)"
  export DREC_WEB_TOKEN
  _out="$("$_n" -e '
    const http = require("node:http");
    const api = process.argv[1];
    const timeoutMs = Number(process.env.DREC_BUSY_TIMEOUT_MS) || 10000;
    const token = process.env.DREC_WEB_TOKEN || "";
    const headers = token ? { Authorization: "Bearer " + token } : {};
    const uploadKinds = ["biliup", "upload-part", "upload-prep", "reconcile-part", "remux"];
    const request = (path) => new Promise((resolve) => {
      const req = http.get(api + path, { timeout: timeoutMs, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", (err) => resolve({ status: 0, error: err.code || err.message }));
    });
    const failClosed = (reason) => { console.log(reason); process.exit(0); };
    const parseQueue = (answer) => {
      if (answer.status === 404) return 0;
      if (answer.status !== 200) return failClosed("upload queue unavailable (HTTP " + answer.status + ")");
      let running;
      try { running = JSON.parse(answer.body).running; } catch { return failClosed("unreadable upload queue"); }
      if (!running || typeof running !== "object") return failClosed("unreadable upload queue");
      let total = 0;
      for (const kind of uploadKinds) {
        const count = running[kind] ?? 0;
        if (!Number.isInteger(count) || count < 0) return failClosed("unreadable upload queue");
        total += count;
      }
      return total;
    };
    (async () => {
      const tasks = await request("/api/tasks");
      if (tasks.error === "ECONNREFUSED") process.exit(1);
      if (tasks.status !== 200) return failClosed("task list unavailable (HTTP " + tasks.status + ")");
      let recording = 0;
      try {
        const parsed = JSON.parse(tasks.body);
        if (!Array.isArray(parsed)) throw new Error("not an array");
        recording = parsed.filter((task) => task && task.recording === true).length;
      } catch { return failClosed("unreadable task list"); }
      const uploads = parseQueue(await request("/api/proc/active"));
      if (recording > 0) return failClosed(recording + " task(s) recording");
      if (uploads > 0) return failClosed(uploads + " upload job(s) running");
      process.exit(1);
    })();
  ' "$API_URL")"
  # 0 = busy (the helper printed a reason), 1 = explicitly idle. Anything else (127 for a
  # missing interpreter, 137 for a killed process, ...) is "cannot check" and must fail closed.
  _rc=$?
  case "$_rc" in
    0) printf '%s\n' "$_out"; return 0 ;;
    1) return 1 ;;
    *) printf 'node check failed (exit %s)\n' "$_rc"; return 0 ;;
  esac
}

if [ "$CHECK_BUSY" -eq 1 ]; then
  if reason="$(node_busy_reason)"; then
    printf 'busy: %s\n' "$reason" >&2
    exit 1
  fi
  printf 'idle\n'
  exit 0
fi

if [ -z "$ARCHIVE" ]; then
  case "$VERSION" in
    latest)
      ARCHIVE="https://github.com/${REPO}/releases/latest/download/douyin-rec-worker-linux-${ARCH}.tar.gz"
      ;;
    *)
      ARCHIVE="https://github.com/${REPO}/releases/download/v${VERSION}/douyin-rec-worker-linux-${ARCH}.tar.gz"
      ;;
  esac
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
ARCHIVE_FILE="$TMP/worker.tar.gz"

download() {
  src="$1"
  dst="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 15 "$src" -o "$dst"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$dst" "$src"
  else
    fail "curl or wget is required to download the archive"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  fi
}

verify_checksum() {
  expected="$(awk 'NR == 1 { print $1 }' "$2")"
  actual="$(sha256_of "$1")"
  [ -n "$expected" ] || fail "Checksum file is empty: $2"
  [ "$expected" = "$actual" ] || fail "SHA256 mismatch: $1"
}

printf '==> Fetching worker archive\n'
case "$ARCHIVE" in
  http://*|https://*)
    download "$ARCHIVE" "$ARCHIVE_FILE"
    if download "${ARCHIVE}.sha256" "$TMP/worker.tar.gz.sha256" 2>/dev/null; then
      verify_checksum "$ARCHIVE_FILE" "$TMP/worker.tar.gz.sha256"
    else
      printf 'Note: %s.sha256 not found; skipping checksum verification\n' "$ARCHIVE" >&2
    fi
    ;;
  *)
    [ -f "$ARCHIVE" ] || fail "Archive does not exist: $ARCHIVE"
    cp "$ARCHIVE" "$ARCHIVE_FILE"
    if [ -f "${ARCHIVE}.sha256" ]; then
      cp "${ARCHIVE}.sha256" "$TMP/worker.tar.gz.sha256"
      verify_checksum "$ARCHIVE_FILE" "$TMP/worker.tar.gz.sha256"
    fi
    ;;
esac

tar -tzf "$ARCHIVE_FILE" >/dev/null 2>&1 || fail "Archive is not a valid tar.gz: $ARCHIVE"
if tar -tzf "$ARCHIVE_FILE" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  fail "Archive contains unsafe paths: $ARCHIVE"
fi
tar -xzf "$ARCHIVE_FILE" -C "$TMP"
LAYOUT="legacy"
if [ -f "$TMP/manifest.json" ] && [ -d "$TMP/packages/base" ]; then
  LAYOUT="packages"
fi

if [ "$LAYOUT" = "packages" ]; then
  [ -f "$TMP/packages/base/dist/douyin-rec.mjs" ] || fail "Package base is missing dist/douyin-rec.mjs"
  [ -x "$TMP/packages/base/bin/mesio" ] || fail "Package base is missing executable bin/mesio"
  check_mesio_runs "$TMP/packages/base/bin/mesio"
  if [ "$PKG_WEB" -eq 1 ] && [ ! -f "$TMP/packages/web/dist/index.html" ]; then
    fail "Package web is requested but archive is missing packages/web/dist/index.html"
  fi
  if [ "$PKG_HUB" -eq 1 ] && [ ! -f "$TMP/packages/hub/config/hub.config.example.json" ]; then
    fail "Package hub is requested but archive is missing packages/hub/config/hub.config.example.json"
  fi
else
  [ -f "$TMP/dist/douyin-rec.mjs" ] || fail "Archive is missing dist/douyin-rec.mjs"
  [ -x "$TMP/bin/mesio" ] || fail "Archive is missing executable bin/mesio"
  check_mesio_runs "$TMP/bin/mesio"
  if [ "$PKG_WEB" -eq 1 ] && [ ! -f "$TMP/web/dist/index.html" ] && [ ! -f "$ROOT/web/dist/index.html" ]; then
    fail "Package web is requested but archive has no web/dist/index.html"
  fi
  if [ "$PKG_HUB" -eq 1 ]; then
    fail "Package hub is not available in legacy archives; use a newer release"
  fi
fi
INSTALLED_VERSION="$(cat "$TMP/VERSION" 2>/dev/null || printf '%s' "$VERSION")"

if [ "$START" -eq 1 ]; then
  case "$INSTALLED_VERSION" in
    latest)
      _resolved="$(basename "$(curl -fsSL -o /dev/null -w '%{url_effective}' -m 10 "https://github.com/${REPO}/releases/latest" 2>/dev/null)")"
      case "$_resolved" in v*) VERSION="${_resolved#v}" ;; *) VERSION="" ;; esac
      ;;
    dev) VERSION="" ;;
    *) VERSION="$INSTALLED_VERSION" ;;
  esac
fi

if [ "$DRY_RUN" -eq 1 ]; then
  printf '✓ Dry run passed\n'
  printf '  version: %s\n' "$INSTALLED_VERSION"
  printf '  root:    %s\n' "$ROOT"
  printf '  listen:  %s:%s\n' "$HOST" "$PORT"
  printf '  user:    %s\n' "$SERVICE_USER"
  printf '  packages: %s\n' "$PACKAGES"
  printf '  role:     %s\n' "$ROLE"
  printf '  tunnel:  %s (authentication must be configured separately)\n' "$TUNNEL"
  exit 0
fi

if [ "$START" -eq 1 ] && [ "$FORCE" -eq 0 ]; then
  if reason="$(node_busy_reason)"; then
    fail "Node is busy ($reason); not restarting. Retry when idle or pass --force"
  fi
fi

SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
UNIT_FILE="/etc/systemd/system/${SERVICE}.service"

[ ! -e "$TMP/proposed.env" ] && [ ! -L "$TMP/proposed.env" ] \
  && [ ! -e "$TMP/proposed.service" ] && [ ! -L "$TMP/proposed.service" ] \
  || fail "Archive contains reserved installer paths"
HUB_FLAG=""
if [ "$ROLE" = "master" ]; then
  HUB_FLAG=" --hub"
fi
cat >"$TMP/proposed.env" <<EOF
DOUYIN_REC_ROOT=${ROOT}
DREC_SERVE_API=${API_URL}
MESIO_PATH=${ROOT}/bin/mesio
TZ=${TIMEZONE}
DREC_PACKAGES=${PACKAGES}
DREC_ROLE=${ROLE}
EOF
cat >"$TMP/proposed.service" <<EOF
[Unit]
Description=drec ${ROLE}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${ROOT}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${ROOT}/dist/douyin-rec.mjs task serve --port ${PORT} --host ${HOST}${HUB_FLAG}
Restart=always
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

PROOF_SCANNER_REF="b4a61e78794b43a862a6""f7b53238fcae5970""122a"
PROOF_SCANNER_SHA256="482aa592""709146cd""887db214""69528d86""bf86c40f""c0951aab""56ad59bc""1094""3824"
PROOF_HELPER_SHA256="89ef42d4c9a4052d4c8d027402bcd8f5787ad5b04988fe8f6594b28533db3764"
PROOF_SCANNER="$TMP/trusted-proof-scanner.mjs"
PROOF_HELPER="$TMP/packages/base/scripts/install-worker-proof.mjs"
[ "$LAYOUT" = "packages" ] && [ -f "$TMP/manifest.json" ] \
  || fail "Proof compatibility requires a qualified packaged release"
[ "$WITH_UPLOAD" -eq 0 ] && [ "$TUNNEL" = "none" ] \
  || fail "Proof compatibility does not yet support optional installers in this transaction"
[ -f "$PROOF_HELPER" ] && [ "$(sha256_of "$PROOF_HELPER")" = "$PROOF_HELPER_SHA256" ] \
  || fail "Missing or untrusted managed proof guard"
download "https://raw.githubusercontent.com/fuyucn/douyin-rec/${PROOF_SCANNER_REF}/scripts/proof-compatibility.mjs" "$PROOF_SCANNER"

guard_proofs() {
  _proof_phase="$1"
  [ "$(sha256_of "$PROOF_SCANNER")" = "$PROOF_SCANNER_SHA256" ] \
    && [ "$(sha256_of "$PROOF_HELPER")" = "$PROOF_HELPER_SHA256" ] \
    || fail "Proof guard identity changed"
  _proof_status=0
  _proof_out="$(env -i PATH="$PATH" "$NODE_BIN" "$PROOF_HELPER" "$_proof_phase" \
    "$ROOT" "$SERVICE" "$TMP" "$PROOF_SCANNER" "$TMP/proof-receipt.json" \
    "$PACKAGES" "$ROLE" "$ENV_FILE" "$UNIT_FILE")" || _proof_status="$?"
  [ "$_proof_status" -eq 0 ] || fail "Proof compatibility refused $_proof_phase: $_proof_out"
  env -i PATH="$PATH" "$NODE_BIN" -e '
    try {
      const r = JSON.parse(process.argv[1]);
      if (Object.keys(r).sort().join(",") !== "code,phase,reasons,schema,status" || r.schema !== 1
        || r.code !== 0 || r.status !== "compatible" || r.phase !== process.argv[2]
        || !Array.isArray(r.reasons) || r.reasons.length) process.exit(2);
    } catch { process.exit(2); }
  ' "$_proof_out" "$_proof_phase" || fail "Unknown proof guard report"
}

guard_proofs before
printf '==> Installing to %s\n' "$ROOT"
mkdir -p "$ROOT"
mkdir -p "$ROOT/config" "$ROOT/db" "$ROOT/recordings" "$ROOT/stage"
guard_proofs created

rm -rf "$ROOT/dist" "$ROOT/bin"
mkdir -p "$ROOT/dist" "$ROOT/bin"
if [ "$LAYOUT" = "packages" ]; then
  cp -R "$TMP/packages/base/dist"/. "$ROOT/dist/"
  cp -R "$TMP/packages/base/bin"/. "$ROOT/bin/"
else
  cp -R "$TMP/dist"/. "$ROOT/dist/"
  cp -R "$TMP/bin"/. "$ROOT/bin/"
fi

if [ "$PKG_WEB" -eq 1 ]; then
  mkdir -p "$ROOT/web"
  rm -rf "$ROOT/web/dist"
  if [ "$LAYOUT" = "packages" ]; then
    cp -R "$TMP/packages/web/dist" "$ROOT/web/dist"
  else
    if [ -f "$TMP/web/dist/index.html" ]; then
      cp -R "$TMP/web/dist" "$ROOT/web/dist"
    else
      printf 'Warning: archive has no web package; keeping existing Web UI\n' >&2
    fi
  fi
fi

if [ "$PKG_HUB" -eq 1 ]; then
  mkdir -p "$ROOT/config"
  if [ ! -f "$ROOT/config/hub.config.example.json" ]; then
    cp "$TMP/packages/hub/config/hub.config.example.json" "$ROOT/config/hub.config.example.json"
  fi
fi

if [ "$LAYOUT" = "packages" ]; then
  cp "$TMP/manifest.json" "$ROOT/manifest.json"
fi
cp "$TMP/VERSION" "$ROOT/VERSION" 2>/dev/null || true

chown -R "$SERVICE_USER:$SERVICE_GROUP" "$ROOT/dist" "$ROOT/bin"
[ ! -e "$ROOT/scripts" ] || chown -R "$SERVICE_USER:$SERVICE_GROUP" "$ROOT/scripts"
[ ! -e "$ROOT/web" ] || chown -R "$SERVICE_USER:$SERVICE_GROUP" "$ROOT/web"
[ ! -e "$ROOT/manifest.json" ] || chown "$SERVICE_USER:$SERVICE_GROUP" "$ROOT/manifest.json"
[ ! -e "$ROOT/VERSION" ] || chown "$SERVICE_USER:$SERVICE_GROUP" "$ROOT/VERSION"
chown "$SERVICE_USER:$SERVICE_GROUP" "$ROOT" "$ROOT/config" "$ROOT/db" "$ROOT/recordings" "$ROOT/stage"
chmod 0750 "$ROOT"
chmod 0755 "$ROOT/dist/douyin-rec.mjs" "$ROOT/bin/mesio"

cp "$TMP/proposed.env" "$ENV_FILE"
chown root:"$SERVICE_GROUP" "$ENV_FILE"
chmod 0640 "$ENV_FILE"

cp "$TMP/proposed.service" "$UNIT_FILE"

# 节点侧上传(experimental):装 biliup 到 <root>/bin。失败只 warn(不阻断安装;缺 biliup 时
# master 的能力探测会判定不支持 → 自动回落「pull 回 master」,不会静默丢场)。
if [ "$WITH_UPLOAD" -eq 1 ]; then
  if [ -x "$ROOT/bin/biliup" ]; then
    printf '==> biliup already present at %s/bin/biliup\n' "$ROOT"
  elif [ -f "$TMP/packages/base/bin/biliup" ]; then
    install -m 0755 "$TMP/packages/base/bin/biliup" "$ROOT/bin/biliup"
    printf '==> Installed biliup from archive\n'
  else
    printf '==> Installing biliup (node-side upload)\n'
    # 归档里没有 install-biliup.sh → 从 GitHub 拉(与 install-worker.sh 自身同源)。
    BILIUP_INSTALLER="$TMP/install-biliup.sh"
    if [ -n "${DREC_INSTALL_BILIUP_SH:-}" ] && [ -f "$DREC_INSTALL_BILIUP_SH" ]; then
      cp "$DREC_INSTALL_BILIUP_SH" "$BILIUP_INSTALLER"
    else
      download "https://raw.githubusercontent.com/${REPO}/${RELEASE_REF}/scripts/install-biliup.sh" "$BILIUP_INSTALLER" 2>/dev/null || true
    fi
    if [ -f "$BILIUP_INSTALLER" ]; then
      BILIUP_DEST="$ROOT/bin" sh "$BILIUP_INSTALLER" "$ROOT/bin" \
        || warn "biliup install failed; node-side upload will be unavailable on this node"
    else
      warn "could not fetch install-biliup.sh; node-side upload will be unavailable on this node"
    fi
  fi
fi

if [ "$TUNNEL" = "tailscale" ] && ! command -v tailscale >/dev/null 2>&1; then
  printf '==> Installing Tailscale client (does not run tailscale up)\n'
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL https://tailscale.com/install.sh | sh
  else
    fail "Installing Tailscale requires curl"
  fi
elif [ "$TUNNEL" = "cloudflared" ] && ! command -v cloudflared >/dev/null 2>&1; then
  printf '==> Installing cloudflared (does not run tunnel login/run)\n'
  CLOUDFLARED_URL="${CLOUDFLARED_URL:-https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}}"
  download "$CLOUDFLARED_URL" "$TMP/cloudflared"
  install -m 0755 "$TMP/cloudflared" /usr/local/bin/cloudflared
fi

systemctl daemon-reload
guard_proofs after
if [ "$START" -eq 1 ]; then
  systemctl enable "$SERVICE"
  systemctl restart "$SERVICE"
fi

printf '\n✓ drec %s installed\n' "$ROLE"
printf '  version: %s\n' "$INSTALLED_VERSION"
printf '  service: %s\n' "$SERVICE"
printf '  root:    %s\n' "$ROOT"
printf '  listen:  %s:%s\n' "$HOST" "$PORT"
printf '  user:    %s\n' "$SERVICE_USER"
printf '  packages: %s\n' "$PACKAGES"
printf '  role:     %s\n' "$ROLE"

case "$TUNNEL" in
  tailscale)
    printf '\nConfigure tunnel authentication separately. The installer did not run tailscale up:\n'
    printf '  sudo tailscale up\n'
    printf '  sudo tailscale status\n'
    ;;
  cloudflared)
    printf '\nConfigure tunnel authentication separately. The installer did not run cloudflared login/run:\n'
    printf '  cloudflared tunnel login\n'
    printf '  cloudflared tunnel run <tunnel-name>\n'
    ;;
  none)
    printf '\nConfigure connectivity and authentication separately (public SSH, LAN, WireGuard, Tailscale, or another tunnel).\n'
    ;;
esac

if [ "$ROLE" = "master" ]; then
  printf '\nHub configuration:\n'
  printf '  %s/config/hub.config.json\n' "$ROOT"
  printf '  Example: %s/config/hub.config.example.json\n' "$ROOT"
else
  printf '\nOn the master, configure only the endpoint, not keys or tokens:\n'
  printf '  { "id": "vps1", "kind": "ssh", "host": "<ssh-alias>", "dataRoot": "%s" }\n' "$ROOT"
fi
printf '\nLocal self-check:\n'
printf '  node %s/dist/douyin-rec.mjs _tasks %s\n' "$ROOT" "$ROOT"

if [ "$START" -eq 1 ] && command -v curl >/dev/null 2>&1; then
  # The API reports "<x.y.z>-<sha>"; released versions must match exactly. Development
  # archives (VERSION=dev / latest with no VERSION file) only require the API to respond.
  _got=""
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 2
    _got="$(curl -fsS -m 5 "${API_URL}/api/version" 2>/dev/null | sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p')"
    [ -n "$_got" ] && break
  done
  if [ -z "$_got" ]; then
    printf '%s started but the API has not responded; check journalctl -u %s\n' "$ROLE" "$SERVICE" >&2
    exit 1
  fi
  if [ -z "$VERSION" ]; then
    printf '✓ %s running %s at %s\n' "$ROLE" "$_got" "$API_URL"
  elif version_ok "$VERSION" "$_got"; then
    printf '✓ %s running %s at %s\n' "$ROLE" "$_got" "$API_URL"
  else
    printf 'Version mismatch: installed %s but the node reports %s\n' "$VERSION" "$_got" >&2
    exit 1
  fi
fi
