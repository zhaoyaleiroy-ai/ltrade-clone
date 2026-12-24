// 单元测试：成交动作明细的开仓时间与操作时间口径（离线确定性）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withOpenedTime, operationTimeOf } from '../action-times.mjs';

test('开仓行开仓时间=操作时间，加减仓与平仓行归属同一回合首次开仓时间', () => {
  const rows = [
    { time: 5000, contract: 'AAPL 12/25 200C', action: '平仓', side: 'LONG', price: 2.5 },
    { time: 4000, contract: 'AAPL 12/25 200C', action: '减仓', side: 'LONG', price: 2.2 },
    { time: 3000, contract: 'AAPL 12/25 200C', action: '加仓', side: 'LONG', price: 2.1 },
    { time: 1000, contract: 'AAPL 12/25 200C', action: '开仓', side: 'LONG', price: 2.0 },
  ];
  const out = withOpenedTime(rows);
  assert.deepEqual(out.map((r) => [r.opened, operationTimeOf(r)]), [
    [1000, 5000], [1000, 4000], [1000, 3000], [1000, 1000],
  ]);
  // 不修改输入数组与原对象
  assert.equal('opened' in rows[0], false);
});

test('同合约滚动多回合时按各自回合归属开仓时间，不同合约互不干扰', () => {
  const rows = [
    { time: 8000, contract: 'SPY', action: '平仓' },
    { time: 7000, contract: 'SPY', action: '开仓' },
    { time: 6000, contract: 'QQQ', action: '平仓' },
    { time: 5000, contract: 'SPY', action: '平仓' },
    { time: 2000, contract: 'SPY', action: '开仓' },
    { time: 1000, contract: 'QQQ', action: '开仓' },
  ];
  const out = withOpenedTime(rows);
  assert.deepEqual(out.map((r) => r.opened), [7000, 7000, 1000, 2000, 2000, 1000]);
});

test('兼容目标站公开数据的繁体动作名（開倉/平倉）', () => {
  const rows = [
    { time: 9000, symbol: 'ETHUSDT', action: '平倉' },
    { time: 3000, symbol: 'ETHUSDT', action: '減倉' },
    { time: 1000, symbol: 'ETHUSDT', action: '開倉' },
  ];
  assert.deepEqual(withOpenedTime(rows).map((r) => r.opened), [1000, 1000, 1000]);
});

test('同步脚本已产出 opened 时优先采用', () => {
  const rows = [
    { time: 9000, opened: 1111, contract: 'SPY', action: '平仓' },
    { time: 1000, opened: 1000, contract: 'SPY', action: '开仓' },
  ];
  assert.deepEqual(withOpenedTime(rows).map((r) => r.opened), [1111, 1000]);
});

test('无匹配开仓或非法输入时降级为 null / 空数组', () => {
  assert.deepEqual(withOpenedTime(null), []);
  assert.deepEqual(withOpenedTime([{ time: 1000, action: '平仓' }]).map((r) => r.opened), [null]);
  assert.equal(operationTimeOf(null), null);
  assert.equal(operationTimeOf({ time: 'oops' }), null);
});
