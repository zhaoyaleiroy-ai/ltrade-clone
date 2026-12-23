// 单元测试：带单员广场按近 30 天收益率由高到低排序（离线确定性）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roi30Of, sortLeadersByRoi } from '../leader-sort.mjs';

const ids = (list) => list.map((l) => l.id);

test('按绩效接口 roi 由高到低排序', () => {
  const leads = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const perf = new Map([
    ['a', { roi: -0.1234 }],
    ['b', { roi: 0.838 }],
    ['c', { roi: 0.05 }],
    ['d', { roi: -0.3341 }],
  ]);
  assert.deepEqual(ids(sortLeadersByRoi(leads, perf)), ['b', 'c', 'a', 'd']);
});

test('无绩效数据时回退快照自带 roi（DC 频道）', () => {
  const leads = [
    { id: '1', roi: -0.274 },
    { id: '2', roi: 0.047 },
    { id: '3', roi: 0.512 },
  ];
  assert.deepEqual(ids(sortLeadersByRoi(leads)), ['3', '2', '1']);
});

test('绩效接口 roi 优先于快照 roi', () => {
  const leads = [
    { id: '1', roi: 0.9 },
    { id: '2', roi: -0.5 },
  ];
  const perf = new Map([
    ['1', { roi: 0.1 }],
    ['2', { roi: 0.2 }],
  ]);
  assert.deepEqual(ids(sortLeadersByRoi(leads, perf)), ['2', '1']);
});

test('数据不足（缺失/非数值）列于组末并保持相对顺序', () => {
  const leads = [
    { id: 'a' },
    { id: 'b', roi: 0.3 },
    { id: 'c', roi: null },
    { id: 'd', roi: 'oops' },
    { id: 'e', roi: -0.1 },
  ];
  assert.deepEqual(ids(sortLeadersByRoi(leads)), ['b', 'e', 'a', 'c', 'd']);
});

test('同值保持原有相对顺序且不修改输入数组', () => {
  const leads = [{ id: 'x', roi: 0.2 }, { id: 'y', roi: 0.5 }, { id: 'z', roi: 0.2 }];
  const snapshot = ids(leads);
  assert.deepEqual(ids(sortLeadersByRoi(leads)), ['y', 'x', 'z']);
  assert.deepEqual(ids(leads), snapshot);
});

test('roi30Of 处理空值与非数值', () => {
  assert.equal(roi30Of({ id: '1' }, new Map()), null);
  assert.equal(roi30Of({ id: '1', roi: '' }, new Map()), null);
  assert.equal(roi30Of({ id: '1', roi: 'NaN' }, new Map()), null);
  assert.equal(roi30Of({ id: '1', roi: '0.25' }, new Map()), 0.25);
  assert.equal(roi30Of(null, new Map()), null);
});
