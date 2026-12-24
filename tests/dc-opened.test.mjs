// 单元测试：dc_forward_sync 为每条动作归属回合首次开仓时间（纯函数，离线确定性）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SYNC = fileURLToPath(new URL('../scripts/dc_forward_sync.py', import.meta.url));

const PY = `
import importlib.util
spec = importlib.util.spec_from_file_location("dc_forward_sync", ${JSON.stringify(SYNC)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

# 乱序输入，按时间升序回放，同合约滚动多回合
records = [
    {"action": "CLOSE", "ts": "2026-12-24T10:00:00Z", "contract": "SPY 12/25 200C"},
    {"action": "TRIM", "ts": "2026-12-24T09:00:00Z", "contract": "SPY 12/25 200C"},
    {"action": "OPEN", "ts": "2026-12-24T08:00:00Z", "contract": "SPY 12/25 200C"},
    {"action": "CLOSE", "ts": "2026-12-24T07:00:00Z", "contract": "SPY 12/25 200C"},
    {"action": "OPEN", "ts": "2026-12-24T06:00:00Z", "contract": "SPY 12/25 200C"},
    {"action": "TRIM", "ts": "2026-12-24T09:30:00Z", "contract": "QQQ"},
    {"action": "SHORT_OPEN", "ts": "2026-12-24T08:30:00Z", "contract": "QQQ"},
    {"action": "MARK", "ts": "2026-12-24T07:30:00Z", "contract": "QQQ"},
]
opened = m.attach_opened_times(records)
assert opened[id(records[0])] == opened[id(records[2])]
assert opened[id(records[1])] == opened[id(records[2])]
assert opened[id(records[3])] == opened[id(records[4])]
assert opened[id(records[3])] < opened[id(records[2])]
assert opened[id(records[4])] == m.ts_to_ms("2026-12-24T06:00:00Z")
assert opened[id(records[5])] == opened[id(records[6])] == m.ts_to_ms("2026-12-24T08:30:00Z")
assert id(records[7]) not in opened
print("OK")
`;

test('attach_opened_times 按合约回合归属首次开仓时间', () => {
  const res = spawnSync('python3', ['-c', PY], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /OK/);
});
