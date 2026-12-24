// 单元测试：带单员广场按近 30 天收益率由高到低排序（离线确定性）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  roi30Of, sortLeadersByRoi, LEADER_SORT_KEYS, leaderMetricOf, sortLeadersByMetric, isLeaderDivergent, mergeLeaderWindows,
} from '../leader-sort.mjs';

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

// ---- 带单员广场交互式排序（DC 模式，4 维度 + 升降序 + 置底分组） ----
const sample = () => [
  { id: 'off', enabled: false, roi: null, pnl: 0, roi90: null, pnl90: 0 }, // 停用
  { id: 'a', enabled: true, roi: 0.1, pnl: 100, roi90: -0.05, pnl90: -20 },
  { id: 'b', enabled: true, roi: -0.1, pnl: -50, roi90: 0.2, pnl90: 300 },
  { id: 'thin30', enabled: true, roi: null, pnl: 0, roi90: 0.4, pnl90: 500 }, // 近 30 天资料不足
  { id: 'thin90', enabled: true, roi: 0.05, pnl: 20, roi90: null, pnl90: 0 }, // 近 90 天资料不足
];

test('4 个排序维度定义与取值（近 30/90 天收益率、近 30/90 天盈亏）', () => {
  assert.deepEqual(Object.keys(LEADER_SORT_KEYS), ['roi30', 'roi90', 'pnl30', 'pnl90']);
  assert.deepEqual(LEADER_SORT_KEYS.roi30, { label: '近 30 天收益率', kind: 'pct', days: 30, field: 'roi', roiField: 'roi' });
  assert.deepEqual(LEADER_SORT_KEYS.pnl90, { label: '近 90 天盈亏', kind: 'usd', days: 90, field: 'pnl90', roiField: 'roi90' });
  const [off, a, , thin30] = sample();
  assert.equal(leaderMetricOf(a, 'roi30'), 0.1);
  assert.equal(leaderMetricOf(a, 'roi90'), -0.05);
  assert.equal(leaderMetricOf(a, 'pnl30'), 100);
  assert.equal(leaderMetricOf(a, 'pnl90'), -20);
  // 停用频道不参与任何维度排序
  for (const k of Object.keys(LEADER_SORT_KEYS)) assert.equal(leaderMetricOf(off, k), null);
  // 所选窗口资料不足（roi 为空，即使 pnl=0）返回 null → 置底
  assert.equal(leaderMetricOf(thin30, 'roi30'), null);
  assert.equal(leaderMetricOf(thin30, 'pnl30'), null);
  assert.equal(leaderMetricOf(thin30, 'roi90'), 0.4);
  assert.equal(leaderMetricOf({ id: 'x', enabled: true, roi: 'oops', pnl: 1 }, 'roi30'), null);
});

test('按近 30 天收益率降序 / 升序排序并生成名次，停用 / 资料不足置底且组内稳定', () => {
  const desc = sortLeadersByMetric(sample(), 'roi30', 'desc');
  assert.deepEqual(desc.valid.map((r) => [r.lead.id, r.rank]), [['a', 1], ['thin90', 2], ['b', 3]]);
  assert.deepEqual(desc.rest.map((r) => [r.lead.id, r.rank]), [['off', null], ['thin30', null]]);
  const asc = sortLeadersByMetric(sample(), 'roi30', 'asc');
  // 升序仅翻转有效组，置底组仍在组末且保持原顺序
  assert.deepEqual(asc.valid.map((r) => r.lead.id), ['b', 'thin90', 'a']);
  assert.deepEqual(asc.rest.map((r) => r.lead.id), ['off', 'thin30']);
});

test('按近 90 天收益率、近 30/90 天盈亏排序（各自窗口资料不足独立置底）', () => {
  const r90 = sortLeadersByMetric(sample(), 'roi90', 'desc');
  assert.deepEqual(r90.valid.map((r) => [r.lead.id, r.rank]), [['thin30', 1], ['b', 2], ['a', 3]]);
  assert.deepEqual(r90.rest.map((r) => r.lead.id), ['off', 'thin90']);
  const p30 = sortLeadersByMetric(sample(), 'pnl30', 'desc');
  assert.deepEqual(p30.valid.map((r) => [r.lead.id, r.rank]), [['a', 1], ['thin90', 2], ['b', 3]]);
  assert.deepEqual(p30.rest.map((r) => r.lead.id), ['off', 'thin30']);
  const p90asc = sortLeadersByMetric(sample(), 'pnl90', 'asc');
  assert.deepEqual(p90asc.valid.map((r) => r.lead.id), ['a', 'b', 'thin30']);
  assert.deepEqual(p90asc.rest.map((r) => r.lead.id), ['off', 'thin90']);
});

test('同值保持原有相对顺序且不修改输入数组', () => {
  const leads = [
    { id: 'x', enabled: true, roi: 0.2, pnl: 10 },
    { id: 'y', enabled: true, roi: 0.5, pnl: 10 },
    { id: 'z', enabled: true, roi: 0.2, pnl: 10 },
  ];
  const before = leads.map((l) => l.id);
  assert.deepEqual(sortLeadersByMetric(leads, 'roi30', 'desc').valid.map((r) => r.lead.id), ['y', 'x', 'z']);
  assert.deepEqual(sortLeadersByMetric(leads, 'pnl30', 'desc').valid.map((r) => r.lead.id), ['x', 'y', 'z']);
  assert.deepEqual(leads.map((l) => l.id), before);
  assert.deepEqual(sortLeadersByMetric(null, 'roi30', 'desc'), { valid: [], rest: [] });
});

test('30/90 天收益率方向背离判定', () => {
  const [, a, b, thin30, thin90, off] = sample();
  assert.equal(isLeaderDivergent(a), true); // +10% vs -5%
  assert.equal(isLeaderDivergent(b), true); // -10% vs +20%
  assert.equal(isLeaderDivergent(thin30), false); // 30 天缺失
  assert.equal(isLeaderDivergent(thin90), false); // 90 天缺失
  assert.equal(isLeaderDivergent(off), false);
  assert.equal(isLeaderDivergent({ enabled: true, roi: 0.2, roi90: 0.3 }), false);
});

test('mergeLeaderWindows 合并 30/90 天两次接口返回并追加 90 天字段', () => {
  const d30 = {
    account: 'M2', days: 30, generatedAt: 1,
    channels: [
      { id: '1', name: 'A', enabled: true, roi: 0.1, pnl: 10, invested: 100, trades: 2, rounds: 1, winRate: 0.5 },
      { id: '2', name: 'B', enabled: true, roi: null, pnl: 0, invested: 0, trades: 0, rounds: 0, winRate: null },
    ],
  };
  const d90 = {
    account: 'M2', days: 90, generatedAt: 1,
    channels: [
      { id: '1', name: 'A', enabled: true, roi: 0.3, pnl: 30, invested: 200, trades: 5, rounds: 3, winRate: 0.6667 },
    ],
  };
  const merged = mergeLeaderWindows(d30, d90);
  assert.equal(merged.days, 30);
  assert.equal(merged.channels[0].roi, 0.1); // 原 30 天语义不变
  assert.equal(merged.channels[0].pnl, 10);
  assert.equal(merged.channels[0].roi90, 0.3);
  assert.equal(merged.channels[0].pnl90, 30);
  assert.equal(merged.channels[0].invested90, 200);
  assert.equal(merged.channels[0].trades90, 5);
  assert.equal(merged.channels[0].rounds90, 3);
  assert.equal(merged.channels[0].winRate90, 0.6667);
  // 90 天接口缺失的频道：90 天字段一律 null → 该窗口排序时置底，30 天数据不受影响
  assert.equal(merged.channels[1].roi90, null);
  assert.equal(merged.channels[1].pnl90, null);
  assert.equal(merged.channels[1].roi, null);
  assert.equal(mergeLeaderWindows(null, d90), null);
  // 不修改入参
  assert.equal('roi90' in d30.channels[0], false);
});
