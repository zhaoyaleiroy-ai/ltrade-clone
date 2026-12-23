#!/bin/sh
# 安装「分支开发 + 及时推送 + 单测门禁」铁律钩子（幂等）。每次 clone 后执行一次：
#   sh scripts/install_hooks.sh
# 1) 本仓库：core.hooksPath -> scripts/hooks（立即生效）
# 2) 全局模板：播种 ~/.git-template/hooks，此后本机所有新 clone 自动带上保护
set -e
cd "$(dirname "$0")/.."

HOOKS="pre-commit post-commit pre-push"
for h in $HOOKS; do chmod +x "scripts/hooks/$h"; done
git config core.hooksPath scripts/hooks
echo "OK: core.hooksPath -> scripts/hooks（main 直接 commit 被拦截；commit 后自动 push；push 前强制跑单元测试）"

TEMPLATE_DIR="$(git config --global init.templateDir || true)"
if [ -z "$TEMPLATE_DIR" ]; then
  TEMPLATE_DIR="$HOME/.git-template"
  git config --global init.templateDir "$TEMPLATE_DIR"
  echo "OK: init.templateDir -> $TEMPLATE_DIR"
fi
mkdir -p "$TEMPLATE_DIR/hooks"
for h in $HOOKS; do
  cp "scripts/hooks/$h" "$TEMPLATE_DIR/hooks/$h"
  chmod +x "$TEMPLATE_DIR/hooks/$h"
done
echo "OK: 全局模板钩子已刷新（新 clone 自动生效；仅在含 scripts/hooks/ 的仓库起作用）"
