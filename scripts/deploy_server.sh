#!/bin/bash
# 发版脚本（在服务器上以 root 执行）：把指定的 GitHub 提交部署到 /opt/ltrade-clone 并重启服务。
# 只允许部署「已推送的提交」，禁止在服务器上直接改代码或部署未推送内容（AGENTS.md 铁律 6 第 5 步）。
# 用法: sudo bash /opt/ltrade-clone/deploy.sh <commit-sha>
set -euo pipefail

SHA="${1:?用法: deploy.sh <commit-sha>}"
REPO="https://github.com/zhaoyaleiroy-ai/ltrade-clone"
ROOT=/opt/ltrade-clone
REL="$ROOT/releases/$SHA"
SERVICE=ltrade-clone
HEALTH_URL=http://127.0.0.1:4190/

PREV="$(readlink -f "$ROOT/current" 2>/dev/null || true)"

mkdir -p "$ROOT/releases"
if [ ! -d "$REL" ]; then
  echo "[deploy] 下载提交 $SHA ..."
  mkdir -p "$REL"
  curl -fsSL "$REPO/archive/$SHA.tar.gz" | tar -xz --strip-components=1 -C "$REL"
fi
chown -R ubuntu:ubuntu "$ROOT"

ln -sfn "$REL" "$ROOT/current"
systemctl restart "$SERVICE"

ok=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS -m 3 -o /dev/null "$HEALTH_URL"; then ok=1; break; fi
  sleep 1
done

if [ "$ok" != "1" ]; then
  echo "ERROR: [deploy] 健康检查失败，回滚到上一版本: ${PREV:-<无>}" >&2
  if [ -n "$PREV" ] && [ -d "$PREV" ]; then
    ln -sfn "$PREV" "$ROOT/current"
    systemctl restart "$SERVICE"
  fi
  exit 1
fi

echo "[deploy] 已部署 $SHA 并通过健康检查"
if [ -n "$PREV" ] && [ "$PREV" != "$REL" ]; then
  echo "[deploy] 回滚命令: ln -sfn $PREV $ROOT/current && systemctl restart $SERVICE"
fi
systemctl is-active "$SERVICE"
