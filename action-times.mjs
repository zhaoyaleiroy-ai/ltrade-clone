// 成交动作时间口径：为逐条动作补齐「开仓时间」，供「成交动作明细」展示。
// 目标站 /api/lead-trades 的 rounds 带 opened/closed，rows 无 opened；
// DC 频道同步脚本在 rows 上直接产出 opened。这里统一在前端做兼容推导，
// 使两种数据源都能展示：开仓时间（所属回合首次开仓）+ 操作时间（本条动作发生时间）。

// 目标站公开接口返回繁体动作名（開倉/平倉），DC 频道为简体（开仓/平仓），两者都兼容
const OPEN_ACTIONS = new Set(['开仓', '開倉', 'OPEN', 'SHORT_OPEN']);
const CLOSE_ACTIONS = new Set(['平仓', '平倉', 'CLOSE']);

export function withOpenedTime(rows) {
  if (!Array.isArray(rows)) return [];
  // 按时间升序回放，维护每个合约当前回合的首次开仓时间
  const asc = rows
    .filter((r) => r && Number.isFinite(Number(r.time)))
    .sort((a, b) => Number(a.time) - Number(b.time));
  const openedByContract = new Map();
  const openedByRecord = new Map();
  for (const r of asc) {
    const contract = String(r.contract || r.symbol || '');
    const t = Number(r.time);
    const action = String(r.action || '');
    if (OPEN_ACTIONS.has(action)) {
      openedByContract.set(contract, t);
      openedByRecord.set(r, t);
    } else {
      openedByRecord.set(r, openedByContract.get(contract) ?? null);
      if (CLOSE_ACTIONS.has(action) && contract) openedByContract.delete(contract);
    }
  }
  return rows.map((r) => {
    if (!r) return r;
    // 同步脚本已产出准确的回合开仓时间时优先采用，避免与滚动回合推导产生偏差
    const produced = Number(r.opened);
    const opened = Number.isFinite(produced) ? produced : (openedByRecord.get(r) ?? null);
    return { ...r, opened };
  });
}

// 操作时间即本条动作发生时间：开仓行等于开仓时间，平仓行等于平仓时间，
// 加减仓行等于该次加减仓时间；时间缺失时返回 null。
export function operationTimeOf(row) {
  if (!row) return null;
  const t = Number(row.time);
  return Number.isFinite(t) ? t : null;
}
