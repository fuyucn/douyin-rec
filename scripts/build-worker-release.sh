#!/usr/bin/env bash
# build-worker-release.sh — 打包 Linux worker 发布物。
#
# 产物:
#   dist/releases/douyin-rec-worker-linux-amd64.tar.gz(.sha256)
#   dist/releases/douyin-rec-worker-linux-arm64.tar.gz(.sha256)
#
# 归档布局:
#   VERSION
#   manifest.json
#   packages/base/dist/douyin-rec.mjs
#   packages/base/bin/mesio
#   packages/web/dist/
#   packages/hub/config/hub.config.example.json
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION=""
OUT_DIR="${DREC_RELEASE_DIR:-$ROOT/dist/releases}"
ARCHES="all"
BUNDLE="${DREC_BUNDLE:-$ROOT/dist/douyin-rec.mjs}"
WEB_DIST="${DREC_WEB_DIST:-$ROOT/packages/web/dist}"
HUB_CONFIG="${DREC_HUB_CONFIG:-$ROOT/configs/hub.config.example.json}"
MESIO_VERSION="${MESIO_VERSION:-mesio-v0.4.1}"

usage() {
  cat <<'EOF'
用法:
  scripts/build-worker-release.sh --version <x.y.z> [--arch all|amd64|arm64]

环境变量:
  DREC_BUNDLE      指定 dist/douyin-rec.mjs（默认仓库 dist/）
  DREC_WEB_DIST    指定前端 dist（默认 packages/web/dist）
  DREC_HUB_CONFIG  指定 hub 配置模板（默认 configs/hub.config.example.json）
  DREC_RELEASE_DIR 输出目录（默认 dist/releases）
  MESIO_VERSION    mesio 版本（默认 mesio-v0.4.1）
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift 2 ;;
    --arch) ARCHES="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage; exit 1 ;;
  esac
done

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "--version 必须是 x.y.z" >&2; exit 1; }
case "$ARCHES" in all|amd64|arm64) ;; *) echo "--arch 只支持 all|amd64|arm64" >&2; exit 1 ;; esac
[ -f "$BUNDLE" ] || { echo "找不到 bundle: $BUNDLE；先运行 pnpm bundle" >&2; exit 1; }
[ -f "$WEB_DIST/index.html" ] || { echo "找不到前端: $WEB_DIST；先构建 packages/web" >&2; exit 1; }
[ -f "$HUB_CONFIG" ] || { echo "找不到 hub 配置模板: $HUB_CONFIG" >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "缺少 tar" >&2; exit 1; }
PROOF_CAPABILITIES="$(node -e '
  const fs = require("node:fs");
  const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).proofCompatibility;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Missing proof capabilities");
  console.log(JSON.stringify(value));
' "$ROOT/scripts/proof-reader-capabilities.json")"
PROOF_SCANNER="$ROOT/scripts/proof-compatibility.mjs"
node --check "$PROOF_SCANNER"
PROOF_INSTALL_GUARD="$ROOT/scripts/install-worker-proof.mjs"
node --check "$PROOF_INSTALL_GUARD"
PROOF_SCANNER_SHA256="$(node -e '
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$PROOF_SCANNER")"

download() {
  local url="$1" dst="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 15 "$url" -o "$dst"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$dst" "$url"
  else
    echo "需要 curl 或 wget" >&2
    exit 1
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

arch_asset() {
  case "$1" in
    amd64) echo "x86_64" ;;
    arm64) echo "aarch64" ;;
  esac
}

build_one() {
  local arch="$1" ra stage arch_tmp mesio_url archive digest
  ra="$(arch_asset "$arch")"
  stage="$(mktemp -d)"
  arch_tmp="$(mktemp -d)"
  trap 'rm -rf "$stage" "$arch_tmp"' RETURN

  mkdir -p \
    "$stage/packages/base/dist" \
    "$stage/packages/base/bin" \
    "$stage/packages/base/scripts" \
    "$stage/packages/web/dist" \
    "$stage/packages/hub/config"
  cp "$BUNDLE" "$stage/packages/base/dist/douyin-rec.mjs"
  cp "$PROOF_SCANNER" "$stage/packages/base/scripts/proof-compatibility.mjs"
  cp "$PROOF_INSTALL_GUARD" "$stage/packages/base/scripts/install-worker-proof.mjs"
  [ "$(sha256 "$stage/packages/base/scripts/proof-compatibility.mjs")" = "$PROOF_SCANNER_SHA256" ] || {
    echo "Proof scanner changed during packaging" >&2; exit 1;
  }
  cp -R "$WEB_DIST"/. "$stage/packages/web/dist/"
  cp "$HUB_CONFIG" "$stage/packages/hub/config/hub.config.example.json"
  printf '%s\n' "$VERSION" >"$stage/VERSION"
  cat >"$stage/manifest.json" <<EOF
{
  "version": "$VERSION",
  "proofCompatibility": $PROOF_CAPABILITIES,
  "proofScanner": { "schema": 1, "path": "packages/base/scripts/proof-compatibility.mjs", "sha256": "$PROOF_SCANNER_SHA256" },
  "packages": {
    "base": { "required": true },
    "web": { "requires": ["base"] },
    "hub": { "requires": ["base", "web"] }
  }
}
EOF

  # 用 **musl 静态链接版**,不用 gnu(动态链接)版。
  # 原因(线上踩坑):gnu 版依赖系统 glibc,实测需要 GLIBC 2.38/2.39,
  # 而目标机 Ubuntu 22.04 只有 2.35 → 二进制「存在且可执行」但一跑就报 GLIBC 缺失退出,
  # 录制反复失败(短命录制→退避到 300s),表现为「界面显示录制中、磁盘不涨」。
  # musl 版是静态链接,不挑系统 glibc,同架构机器通吃。
  mesio_url="https://github.com/hua0512/rust-srec/releases/download/${MESIO_VERSION}/mesio-${ra}-unknown-linux-musl"
  echo "==> 下载 mesio ($arch, musl 静态): $mesio_url"
  download "$mesio_url" "$arch_tmp/mesio"
  # 打包前**真的执行一次**:包里塞一个跑不起来的二进制是最难查的故障(装完不报错、用起来才炸)。
  if ! "$arch_tmp/mesio" --version >/dev/null 2>&1; then
    # 本机架构与目标架构不同时无法在此执行(交叉打包),此时跳过自检 —— 目标机上由
    # install-worker.sh 的 check_mesio_runs 兜底。能执行就必须能跑通。
    case "$(uname -m)" in
      x86_64|amd64) [ "$arch" = "x86_64" ] && { echo "✗ 打包的 mesio 无法运行(架构匹配却跑不起来)" >&2; exit 1; } ;;
      arm64|aarch64) [ "$arch" = "arm64" ] && { echo "✗ 打包的 mesio 无法运行(架构匹配却跑不起来)" >&2; exit 1; } ;;
    esac
    echo "  (交叉打包,跳过本机自检;目标机安装时会再校验)"
  fi
  install -m 0755 "$arch_tmp/mesio" "$stage/packages/base/bin/mesio"

  mkdir -p "$OUT_DIR"
  archive="$OUT_DIR/douyin-rec-worker-linux-${arch}.tar.gz"
  rm -f "$archive" "${archive}.sha256"
  COPYFILE_DISABLE=1 tar -C "$stage" -czf "$archive" .
  digest="$(sha256 "$archive")"
  printf '%s  %s\n' "$digest" "$(basename "$archive")" >"${archive}.sha256"
  echo "✓ $archive"
}

case "$ARCHES" in
  all) build_one amd64; build_one arm64 ;;
  *) build_one "$ARCHES" ;;
esac
