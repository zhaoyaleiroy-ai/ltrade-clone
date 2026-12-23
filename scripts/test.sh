#!/bin/sh
# 第 3 步单元测试入口（铁律 6）：离线确定性运行，不访问目标站。
set -e
cd "$(dirname "$0")/.."
exec node --test tests/*.test.mjs
