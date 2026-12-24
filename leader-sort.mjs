// 带单员广场排序纯函数（供浏览器端 app.js 与离线单元测试共用）
// 口径：按近 30 天收益率（绩效接口 data.roi；DC 快照亦直接带 roi）由高到低排序，
// 数据不足（缺失/非数值）的带单员列于组末，同值保持原有相对顺序。

export function roi30Of(lead, perfMap) {
  const perf = perfMap?.get(String(lead?.id));
  const raw = perf?.roi ?? lead?.roi;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function sortLeadersByRoi(leads, perfMap) {
  return (Array.isArray(leads) ? leads : [])
    .map((lead, index) => ({ lead, index, roi: roi30Of(lead, perfMap) }))
    .sort((a, b) => {
      if (a.roi == null && b.roi == null) return a.index - b.index;
      if (a.roi == null) return 1;
      if (b.roi == null) return -1;
      if (b.roi !== a.roi) return b.roi - a.roi;
      return a.index - b.index;
    })
    .map((item) => item.lead);
}

// ---- 带单员广场交互式排序（DC 模式，用户 2026-12-25 确认方案） ----
// 4 个维度：近 30 / 90 天收益率（%）与近 30 / 90 天盈亏（USD），均来自 /api/dc/account-leaders 的 days 窗口；
// 支持升降序；停用频道与所选窗口资料不足（该窗口 roi 为空，即无开仓成本/无成交）不参与排序、固定置底且组内保持原顺序。
export const LEADER_SORT_KEYS = {
  roi30: { label: '近 30 天收益率', kind: 'pct', days: 30, field: 'roi', roiField: 'roi' },
  roi90: { label: '近 90 天收益率', kind: 'pct', days: 90, field: 'roi90', roiField: 'roi90' },
  pnl30: { label: '近 30 天盈亏', kind: 'usd', days: 30, field: 'pnl', roiField: 'roi' },
  pnl90: { label: '近 90 天盈亏', kind: 'usd', days: 90, field: 'pnl90', roiField: 'roi90' },
};

// 取某维度排序值：停用频道或该窗口资料不足返回 null（→ 置底分组）
export function leaderMetricOf(lead, key) {
  const meta = LEADER_SORT_KEYS[key];
  if (!meta || lead?.enabled === false) return null;
  const base = lead?.[meta.roiField];
  if (base === null || base === undefined || base === '' || !Number.isFinite(Number(base))) return null;
  const raw = lead?.[meta.field];
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// 排序并生成名次：有效组按所选维度与方向排序（同值保持原顺序），其余进置底组（名次为 null）
export function sortLeadersByMetric(leads, key = 'roi30', dir = 'desc') {
  const list = Array.isArray(leads) ? leads : [];
  const valid = [];
  const rest = [];
  list.forEach((lead, index) => {
    const value = leaderMetricOf(lead, key);
    (value == null ? rest : valid).push({ lead, index, value });
  });
  valid.sort((a, b) => {
    const diff = a.value - b.value;
    if (diff !== 0) return dir === 'asc' ? diff : -diff;
    return a.index - b.index;
  });
  rest.sort((a, b) => a.index - b.index);
  return {
    valid: valid.map((item, i) => ({ lead: item.lead, rank: i + 1 })),
    rest: rest.map((item) => ({ lead: item.lead, rank: null })),
  };
}

// 近 30 天与近 90 天收益率一正一负 → 背离提示
export function isLeaderDivergent(lead) {
  if (lead?.enabled === false) return false;
  const a = leaderMetricOf(lead, 'roi30');
  const b = leaderMetricOf(lead, 'roi90');
  return a != null && b != null && a * b < 0;
}

// 合并 days=30 与 days=90 两次接口返回：保留 30 天字段语义不变，追加 90 天窗口字段
export function mergeLeaderWindows(data30, data90) {
  if (!data30) return null;
  const by90 = new Map((data90?.channels || []).map((c) => [String(c.id), c]));
  const channels = (data30.channels || []).map((c) => {
    const w = by90.get(String(c.id));
    return {
      ...c,
      roi90: w?.roi ?? null,
      pnl90: w?.pnl ?? null,
      invested90: w?.invested ?? null,
      trades90: w?.trades ?? null,
      rounds90: w?.rounds ?? null,
      winRate90: w?.winRate ?? null,
    };
  });
  return { ...data30, channels };
}
