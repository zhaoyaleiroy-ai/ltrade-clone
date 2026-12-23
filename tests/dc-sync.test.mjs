// 单元测试（第 3 步门禁）：把 Python 同步脚本单测挂进 node --test 统一入口。
// 覆盖：生产解析结果→模拟层字段映射、只读回放上下文、归档静默等待、源码不变量。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('dc_forward_sync.py 单元测试（Python unittest）', () => {
  const py = process.env.PYTHON || 'python3';
  const r = spawnSync(py, ['tests/dc_sync_test.py'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (r.error) assert.fail(`无法启动 python3: ${r.error.message}`);
  assert.equal(r.status, 0, `python 单测失败:\n${r.stdout}\n${r.stderr}`);
});
