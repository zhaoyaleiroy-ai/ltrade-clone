// LTrade Clone — 独立实现的 Hash 路由 SPA
// 仅读取同源代理的公开只读接口，按目标站页面的结构、术语与交互口径展示。
import {
  sortLeadersByRoi, LEADER_SORT_KEYS, leaderMetricOf, sortLeadersByMetric, isLeaderDivergent, mergeLeaderWindows,
} from './leader-sort.mjs';
import { withOpenedTime, operationTimeOf } from './action-times.mjs';

const SAMPLE = {
  '/api/snapshot': './data/sample/snapshot.json',
  '/api/demo/overview': './data/sample/demo-overview.json',
  '/api/demo/points': './data/sample/demo-points.json',
  '/api/lead-trades': './data/sample/lead-trades.json',
  '/api/lead-performance': './data/sample/lead-performance.json',
  '/api/lead-activity': './data/sample/lead-activity.json',
};

const initialMode = (() => {
  try { return localStorage.getItem('ltrade.source') === 'ltrade' ? 'ltrade' : 'dc'; } catch { return 'dc'; }
})();
const initialAccount = (() => {
  try { return localStorage.getItem('ltrade.account') || ''; } catch { return ''; }
})();
// 带单员广场（DC 模式）排序与视图偏好：记住上次选择（用户 2026-12-25 确认方案），清除筛选不影响它
const LEADER_SORT_STORAGE = 'ltrade.leadersSort';
const initialLeaderSort = (() => {
  const fallback = { key: 'roi30', dir: 'desc', view: 'cards' };
  try {
    const saved = JSON.parse(localStorage.getItem(LEADER_SORT_STORAGE) || 'null');
    if (!saved) return fallback;
    return {
      key: LEADER_SORT_KEYS[saved.key] ? saved.key : fallback.key,
      dir: saved.dir === 'asc' ? 'asc' : 'desc',
      view: saved.view === 'table' ? 'table' : 'cards',
    };
  } catch { return fallback; }
})();

const state = {
  mode: initialMode, // 'dc' = DC forward 频道（每频道一位带单员）；'ltrade' = 目标站公开数据
  snapshot: null,
  dcSignals: null,
  accounts: [], // 长桥模拟盘账户（来自 lb-records.json，新增账户自动出现）
  account: initialAccount, // 最外层账户维度：分析 / 开仓记录 / 即时信号 共用
  accountTrades: null,
  accountTradesLoading: false,
  accountLeaders: null, // 带单员广场（DC 模式）：所选账户 × 频道的长桥真实订单绩效
  demoOverview: null,
  demoPoints: null,
  perf: new Map(),
  search: '',
  holdingFilter: new Set(), // key: SYMBOL:LONG|SHORT
  leaderSort: initialLeaderSort, // 带单员广场（DC 模式）排序维度 / 升降序 / 视图
  signalLead: 'all',
  analysisLead: '',
  analysisDetail: null,
  loadingDetail: false,
  recordsLead: '',
  recordsDetail: null,
  recordsLoading: false,
  recordsRefreshing: false,
  recordsNotice: '',
  lastSync: 0,
  source: 'upstream',
};

const isDc = () => state.mode === 'dc';

function mapApiPath(path) {
  if (!isDc()) return path;
  const [base, query] = path.split('?');
  const mapped = {
    '/api/snapshot': '/api/dc/snapshot',
    '/api/lead-performance': '/api/dc/lead-performance',
    '/api/lead-trades': '/api/dc/lead-trades',
    '/api/lead-activity': '/api/dc/lead-activity',
    '/api/signals': '/api/dc/signals',
  }[base];
  if (!mapped) return path;
  return query ? `${mapped}?${query}` : mapped;
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const fmtNum = (v, d = 2) => Number.isFinite(Number(v))
  ? Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
  : '—';
const fmtInt = (v) => Number.isFinite(Number(v)) ? Math.round(Number(v)).toLocaleString('en-US') : '—';
const fmtPct = (v, d = 2) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)))
  ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;
const fmtCompact = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return fmtNum(n, 2);
};
const fmtTime = (ms) => {
  if (!Number.isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const coinOf = (sym) => String(sym || '').replace(/USDT$|FDUSD$|USDC$/, '');
// 全站盈亏配色（用户明确要求）：国内习惯「赚钱红 / 亏钱绿」
const pnlClass = (v) => Number(v) > 0 ? 'gain' : Number(v) < 0 ? 'loss' : '';
const mktPnlClass = (v) => Number(v) > 0 ? 'mkt-up' : Number(v) < 0 ? 'mkt-down' : '';
const CHART_UP = '#ff7b7b'; // 盈利/上涨红
const CHART_DOWN = '#4fc48a'; // 亏损/下跌绿
const trendColor = (v) => (Number(v) >= 0 ? CHART_UP : CHART_DOWN);
// 最大回撤按亏损幅度展示为负值（公开接口返回正幅度，如 0.728 -> -72.8%）
const fmtDrawdown = (v, d = 1) => {
  if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
  const n = Math.abs(Number(v));
  return n === 0 ? '0.00%' : `-${(n * 100).toFixed(d)}%`;
};
const fmtUsd = (v, d = 2) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)))
  ? '—' : `$${fmtNum(v, d)}`;
// 平均平仓价：最多 3 位小数，至少 2 位（$1.571 / $7.50 / $2.09）
const fmtAvgPx = (v) => {
  if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
  const s = Number(v).toFixed(3);
  return `$${s.endsWith('0') ? s.slice(0, -1) : s}`;
};
const fmtSignedUsd = (v) => {
  const n = Number(v) || 0;
  if (n > 0) return `+$${fmtNum(n)}`;
  if (n < 0) return `-$${fmtNum(Math.abs(n))}`;
  return '$0.00';
};
// 百分比（已是百分数，如 32.04 -> +32.04%）；未平仓无值显示 —
const fmtSignedPct = (v) => {
  if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (n > 0) return `+${fmtNum(n)}%`;
  if (n < 0) return `-${fmtNum(Math.abs(n))}%`;
  return '0.00%';
};
const sideClass = (s) => String(s).toLowerCase() === 'short' ? 'short' : 'long';
const actionLabel = (a) => ({ BUY: 'Buy', SELL: 'Sell' }[a] || a || '—');
const fmtSignedNum = (v) => `${Number(v) >= 0 ? '+' : ''}${fmtNum(v)}`;

function persistLeaderSort() {
  try { localStorage.setItem(LEADER_SORT_STORAGE, JSON.stringify(state.leaderSort)); } catch { /* ignore */ }
}

async function api(path) {
  let res;
  try {
    res = await fetch(mapApiPath(path), { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.source = res.headers.get('X-Data-Source') || (isDc() ? 'dc-live' : 'upstream');
    return await res.json();
  } catch (err) {
    if (isDc()) throw err;
    const sample = SAMPLE[path.split('?')[0]];
    if (sample) {
      state.source = 'sample';
      const fallback = await fetch(sample);
      return await fallback.json();
    }
    throw err;
  }
}

function leadById(id) {
  return (state.snapshot?.leads || []).find((l) => String(l.id) === String(id));
}

function holdingsPnl(lead) {
  return (lead.holdings || []).reduce((sum, h) => {
    const dir = String(h.side).toUpperCase() === 'SHORT' ? -1 : 1;
    return sum + (Number(h.mark) - Number(h.entry)) * Number(h.qty) * dir;
  }, 0);
}

function realized72h(lead) {
  const cut = Date.now() - 72 * 3600 * 1000;
  return (lead.recentRealized || []).reduce((s, r) => s + (Number(r.time) >= cut ? Number(r.pnl || 0) : 0), 0);
}

function estimate72hRoi(lead) {
  const bal = Number(lead.balance);
  if (!Number.isFinite(bal) || bal <= 0) return null;
  return (holdingsPnl(lead) + realized72h(lead)) / bal;
}

function allSignals() {
  if (isDc()) return [...(state.dcSignals || [])].sort((a, b) => Number(b.time) - Number(a.time));
  const rows = [];
  for (const lead of state.snapshot?.leads || []) {
    for (const t of lead.recent || []) {
      rows.push({ ...t, leadId: lead.id, leadName: lead.name });
    }
  }
  return rows.sort((a, b) => Number(b.time) - Number(a.time));
}

async function loadCore() {
  if (isDc()) {
    const [snapshot, signals, accountsRes] = await Promise.all([
      api('/api/snapshot'), api('/api/signals'), api('/api/dc/accounts').catch(() => null),
    ]);
    state.snapshot = snapshot;
    state.dcSignals = signals.signals || [];
    state.accounts = (accountsRes?.accounts || []).map((a) => ({
      id: String(a.id), label: String(a.label || a.id), memberId: a.memberId, aaid: a.aaid,
    }));
    if (!state.accounts.some((a) => a.id === state.account)) state.account = state.accounts[0]?.id || '';
    state.demoOverview = null;
    state.demoPoints = null;
    state.lastSync = Date.now();
    state.perf.clear();
    if (!state.analysisLead && snapshot.leads?.length) state.analysisLead = String(snapshot.leads[0].id);
    if (!state.recordsLead && snapshot.leads?.length) state.recordsLead = String(snapshot.leads[0].id);
    await Promise.all([loadPerformanceBatch(), loadAccountLeaders()]);
    return;
  }
  state.dcSignals = null;
  state.accounts = [];
  state.accountLeaders = null;
  state.accountTrades = null;
  const [snapshot, demoOverview, demoPoints] = await Promise.all([
    api('/api/snapshot'), api('/api/demo/overview'), api('/api/demo/points'),
  ]);
  state.snapshot = snapshot;
  state.demoOverview = demoOverview;
  state.demoPoints = demoPoints;
  state.lastSync = Date.now();
  state.perf.clear();
  if (!state.analysisLead && snapshot.leads?.length) state.analysisLead = String(snapshot.leads[0].id);
  await loadPerformanceBatch();
}

async function loadPerformanceBatch() {
  const leads = state.snapshot?.leads || [];
  const queue = [...leads];
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const lead = queue.shift();
      if (!lead) break;
      try {
        const d = await api(`/api/lead-performance?lead=${encodeURIComponent(lead.id)}`);
        if (d?.data) state.perf.set(String(lead.id), d.data);
      } catch { /* 单条绩效失败时留空 */ }
    }
  });
  await Promise.all(workers);
}

function svgLine(points, opts = {}) {
  const { width = 360, height = 96, pad = 6, color = '#d2f779', fill = true } = opts;
  const arr = (points || []).filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1])));
  if (arr.length < 2) return `<span class="hint">资料不足</span>`;
  const ys = arr.map((p) => Number(p[1]));
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const span = hi - lo || 1;
  const x = (i) => pad + (i / (arr.length - 1)) * (width - 2 * pad);
  const y = (v) => height - pad - ((Number(v) - lo) / span) * (height - 2 * pad);
  const d = arr.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const area = fill ? `<path d="${d} L${x(arr.length - 1).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z" fill="${color}" opacity=".12"/>` : '';
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="权益走势">
    <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="#343d32"/>
    ${area}<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
  </svg>`;
}

function leadCard(lead) {
  const dc = isDc();
  const pnl = dc
    ? (lead.holdings || []).reduce((s, h) => s + Number(h.pnl || 0), 0)
    : holdingsPnl(lead);
  const perf = state.perf.get(String(lead.id));
  const roi30 = perf?.roi;
  const est = estimate72hRoi(lead);
  const tone = (est ?? 0) > 0 ? 'ok' : '';
  const monogram = Array.from(lead.name || '?')[0] || '?';
  const holdings = lead.holdings || [];
  const syms = holdings.map((h) => {
    const s = String(h.side || '').toUpperCase();
    const key = `${h.symbol}:${s}`;
    const label = dc
      ? `${coinOf(h.symbol)}${h.strike != null ? ` ${Number(h.strike)}${h.cp || ''}` : ''}`
      : coinOf(h.symbol);
    return `<li><button type="button" class="pos-tag ${sideClass(s)}" data-holding="${esc(key)}"
      aria-pressed="${state.holdingFilter.has(key)}" title="${esc(dc ? (h.contract || h.symbol) : '筛选同方向持仓')}">
      <span>${s === 'SHORT' ? '↓' : '↑'}</span><span>${esc(label)}</span>
      <span class="pos-side">${s === 'SHORT' ? '空' : '多'}</span></button></li>`;
  }).join('');
  const trend = perf?.points?.length
    ? `<figure class="lead-trend">${svgLine(perf.points.map((p) => [p[0], p[1]]), { color: trendColor(perf.pnl ?? 0) })}
        <figcaption>近 ${state.snapshot?.windowDays || 30} 天收益率</figcaption></figure>`
    : '';
  const cur = dc ? 'USD' : 'USDT';
  return `<article class="lead-card" data-tone="${tone}">
    <header>
      <span class="lead-monogram" aria-hidden="true">${esc(monogram)}</span>
      <div>
        <div class="row" style="gap:.35rem"><h2>${esc(lead.name)}</h2>
          ${dc && lead.guild ? `<span class="chip">${esc(lead.guild)}</span>` : ''}
          ${lead.portfolioType === 'PUBLIC' ? '<span class="chip">公开</span>' : ''}</div>
        <p class="lead-card-id">${dc ? '频道 ' : 'ID '}${esc(lead.id)}</p>
        <span class="chip lead-status ok"><i class="status-dot"></i><span>${dc ? (lead.enabled === false ? '未启用' : '信号同步') : (lead.error ? '同步异常' : '同步正常')}</span></span>
      </div>
    </header>
    <div>
      <div class="lead-performance">
        <dl class="lead-open">
          <div><dt>持仓损益（${cur}）</dt><dd class="${pnlClass(pnl)}">${pnl >= 0 ? '+' : ''}${fmtNum(pnl)}</dd></div>
          <div><dt>近 ${state.snapshot?.windowDays || 30} 天收益率</dt><dd class="${pnlClass(roi30)}">${fmtPct(roi30)}</dd></div>
          <div><dt>近 72 小时估算</dt><dd class="${pnlClass(est)}">${fmtPct(est)}</dd></div>
        </dl>
        ${trend}
      </div>
      <dl class="lead-stats" style="margin-block-start:.45rem">
        <div><dt>${dc ? `模拟权益（${cur}）` : '带单余额（USDT）'}</dt><dd>${fmtCompact(lead.balance)}</dd></div>
        <div><dt>胜率</dt><dd>${Number.isFinite(perf?.winRate) ? fmtPct(perf.winRate, 1) : '—'}</dd></div>
        <div><dt>最大回撤</dt><dd class="loss">${fmtDrawdown(perf?.drawdown, 1)}</dd></div>
      </dl>
      <dl class="lead-meta">
        ${dc ? `<div><dt>信号</dt><dd>${fmtInt(lead.signalsCount)} 笔</dd></div>
        <div><dt>已平仓</dt><dd>${fmtInt(lead.tradesCount)} 笔</dd></div>` : ''}
        <div><dt>同步</dt><dd>${fmtTime(lead.up)}</dd></div>
      </dl>
      <div>
        <h3>目前持仓</h3>
        ${holdings.length ? `<ul class="lead-symbols">${syms}</ul>` : '<p class="hint">目前空仓</p>'}
      </div>
    </div>
    <footer class="lead-card-actions">
      <a class="lead-cta" href="#/analysis?lead=${encodeURIComponent(lead.id)}">查看分析 →</a>
      <a class="lead-cta" href="#/signals?lead=${encodeURIComponent(lead.id)}">查看信号 →</a>
    </footer>
  </article>`;
}

function signalItem(s, showLead = true) {
  if (isDc()) {
    const cls = String(s.positionSide).toUpperCase() === 'SHORT' ? 'short' : 'long';
    const badgeCls = s.action === 'TRIM' || s.action === 'CLOSE' ? 'short' : cls;
    return `<div class="signal-item ${cls}">
      <span class="side ${badgeCls}">${esc(s.actionLabel || s.action || '信号')}</span>
      <div>
        <div class="row" style="gap:.4rem">
          <span class="signal-sym">${esc(s.contract || s.symbol || '—')}</span>
          ${s.baseSymbol && s.contract && s.contract !== s.baseSymbol ? `<span class="tag ${cls}">${esc(s.baseSymbol)}</span>` : ''}
          <span class="tag ${cls}">${cls === 'short' ? '空' : '多'}</span>
        </div>
        <div class="signal-meta">${showLead ? `${esc(s.leadName || '')} · ` : ''}${fmtTime(s.time)}</div>
      </div>
      <div class="signal-price">${s.price != null ? fmtNum(s.price, 2) : '—'}<div class="signal-meta">${s.contract && s.contract !== s.baseSymbol ? '权利金' : '价格'}</div></div>
    </div>`;
  }
  const isBuy = String(s.side).toUpperCase() === 'BUY';
  const cls = sideClass(s.positionSide);
  return `<div class="signal-item ${cls}">
    <span class="side ${isBuy ? 'long' : 'short'}">${actionLabel(s.side)}</span>
    <div>
      <div class="row" style="gap:.4rem">
        <span class="signal-sym">${esc(s.symbol)}</span>
        <span class="tag ${cls}">${esc(s.positionSide || '')}</span>
        ${s.action ? `<span class="tag">${esc(s.action)}</span>` : ''}
      </div>
      <div class="signal-meta">${showLead ? `${esc(s.leadName || '')} · ` : ''}${fmtTime(s.time)}
        ${Number.isFinite(Number(s.qty)) ? ` · 数量 ${fmtNum(s.qty, 4)}` : ''}</div>
    </div>
    <div class="signal-price">${fmtNum(s.price, 4)}<div class="signal-meta">USDT</div></div>
  </div>`;
}

// DC 账户维度：长桥模拟盘真实成交订单（与开仓记录同源）
function realTradeItem(t) {
  const isSell = t.action === '减仓' || t.action === '平仓' || t.action === '到期';
  const cls = isSell ? 'short' : 'long';
  const px = Number(t.price) || 0;
  return `<div class="signal-item ${cls}">
    <span class="side ${cls}">${esc(t.action || '成交')}</span>
    <div>
      <div class="row" style="gap:.4rem">
        <span class="signal-sym">${esc(t.contract || t.symbol || '—')}</span>
        <span class="tag long">多</span>
        ${t.channelName ? `<span class="tag">${esc(t.channelName)}</span>` : ''}
      </div>
      <div class="signal-meta">${t.account ? `${esc(t.account)} · ` : ''}${fmtTime(t.time)}
        ${Number.isFinite(Number(t.qty)) ? ` · 数量 ${fmtNum(t.qty, 2)}` : ''}
        ${Number(t.realized) ? ` · 已实现 <span class="${pnlClass(t.realized)}">${Number(t.realized) > 0 ? '+' : ''}${fmtNum(t.realized)}</span>` : ''}</div>
    </div>
    <div class="signal-price">${fmtNum(px, px < 10 ? 4 : 2)}<div class="signal-meta">USD</div></div>
  </div>`;
}

function demoLedger() {
  const acc = (state.demoOverview?.accounts || [])[0];
  const points = (state.demoPoints?.accounts || [])[0]?.points || [];
  const paper = acc?.paper || {};
  return `<section class="panel ledger-card">
    <div class="row-between"><h2>模拟账本</h2><span class="chip">示意资料</span></div>
    <dl class="ledger-metric"><dt>模拟权益</dt>
      <dd class="${pnlClass((paper.equity || 0) - (paper.capital || 0))}">${fmtNum(paper.equity)} <small>USDT</small></dd></dl>
    <dl class="ledger-metric"><dt>起始本金</dt><dd>${fmtNum(paper.capital)}</dd></dl>
    <div>${svgLine(points.map((p) => [p[0], p[1]]), { color: trendColor((paper.equity || 0) - (paper.capital || 0)) })}</div>
    <p class="hint">模拟权益走势示意 · 仅供查看</p>
  </section>`;
}

function dcSummaryCard() {
  const leads = state.snapshot?.leads || [];
  const signals = state.dcSignals || [];
  const totalEquity = leads.reduce((s, l) => s + Number(l.balance || 0), 0);
  const totalPnl = leads.reduce((s, l) => s + Number(l.pnl || 0), 0);
  const active = leads.filter((l) => Number(l.signalsCount) > 0).length;
  const days = state.snapshot?.windowDays || 30;
  return `<section class="panel ledger-card">
    <div class="row-between"><h2>DC 频道信号概况</h2><span class="chip ok">频道即带单员</span></div>
    <dl class="kpi-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-block-start:.7rem">
      <div class="kpi"><dt>收录频道</dt><dd>${fmtInt(leads.length)}</dd></div>
      <div class="kpi"><dt>活跃频道</dt><dd>${fmtInt(active)}</dd></div>
      <div class="kpi"><dt>近 ${days} 天信号</dt><dd>${fmtInt(signals.length)}</dd></div>
      <div class="kpi"><dt>合计模拟盈亏（USD）</dt><dd class="${pnlClass(totalPnl)}">${totalPnl >= 0 ? '+' : ''}${fmtNum(totalPnl)}</dd></div>
    </dl>
    <p class="hint" style="margin-block-start:.7rem">每频道独立模拟：$${fmtInt(state.snapshot?.initialCash || 1000)} 起、$1000/笔、滑点 2%、最多 6 笔并发；合计权益 ${fmtNum(totalEquity)} USD。</p>
  </section>`;
}

const ledgerCard = () => (isDc() ? dcSummaryCard() : demoLedger());

function viewGuest() {
  const signals = allSignals().slice(0, 5);
  const dc = isDc();
  return `<div class="stack" style="gap:2rem">
    <section class="landing-hero">
      <div class="hero-copy">
        <p class="product-kicker">${dc ? 'DC Forward 频道信号 · 频道即带单员' : '币安 USDⓈ-M 永续合约跟单'}</p>
        <h1><span>看懂信号。</span><span>先用模拟跟一遍。</span></h1>
        <p class="hero-intro">${dc
    ? '每个 Discord 信号频道即一位带单员。追踪开仓、加减仓与平仓信号，用模拟账户复盘每个频道的表现。'
    : '选一位带单员，用模拟资金即时跟单。追踪即时信号，紧跟每一笔新信号。'}</p>
        <div class="row hero-actions">
          <a class="chip on" style="padding:.65rem 1.1rem;font-size:.9rem" href="#/leaders">免费开始模拟 ↗</a>
          <button type="button" data-nav="#/signals">查看公开信号</button>
        </div>
        <p class="hint" style="margin-block-start:.8rem">${dc ? '免登入 · 仅供查看 · 数据来源 DC forward 归档信号' : '免登入・仅供查看 · 免费模拟无须付款或绑定 Binance API。'}</p>
      </div>
      ${ledgerCard()}
    </section>
    <section class="panel">
      <div class="row-between" style="margin-block-end:.8rem"><h2>${dc ? '最新频道信号' : '最新公开信号'}</h2>
        <a href="#/signals">查看所有即时信号 →</a></div>
      <div class="signal-list">${signals.map((s) => signalItem(s)).join('') || '<p class="hint">正在读取公开信号…</p>'}</div>
    </section>
    <section class="grid-4">
      <div class="panel feature-card"><span class="feature-icon">◉</span><h3>挑选带单员</h3>
        <p>${dc ? '查看各频道模拟报酬、回撤、胜率和信号记录，再选择你想跟的频道。' : '查看报酬、回撤、胜率和公开成交，再选择你想跟的策略。'}</p><a href="#/leaders">浏览带单员 →</a></div>
      <div class="panel feature-card"><span class="feature-icon">⇄</span><h3>跑回测，再即时模拟</h3>
        <p>用自己的策略参数重跑历史信号，再用免费账本观察新信号的模拟成交。</p></div>
      <div class="panel feature-card"><span class="feature-icon">▥</span><h3>准备好再开通实盘</h3>
        <p>完成方案与 Binance API 绑定后，由你手动启用。跟单资金留在你自己的币安账户。</p></div>
      <div class="panel feature-card"><span class="feature-icon">≋</span><h3>用自己的规则管理进出场</h3>
        <p>开仓价差、自订止盈止损、移动止损与保本，依固定百分比或 ATR 波动倍数设定。</p></div>
    </section>
    <section class="panel row-between">
      <div><h2>实盘方案</h2><p class="hint">7 天首购 <s>10 USDT</s> <strong class="accent">3 USDT</strong> · 每位会员限一组享首购优惠</p></div>
      <a href="#/plans" class="chip on" style="padding:.55rem 1rem">比较方案 →</a>
    </section>
  </div>`;
}

function viewOverview() {
  const leads = [...(state.snapshot?.leads || [])].sort((a, b) => (estimate72hRoi(b) ?? -9) - (estimate72hRoi(a) ?? -9));
  const signals = allSignals().slice(0, 10);
  const totalHoldings = leads.reduce((s, l) => s + (l.holdings?.length || 0), 0);
  const days = state.snapshot?.windowDays || 30;
  const kpiRows = isDc()
    ? [
      ['收录频道', fmtInt(leads.length)],
      ['目前持仓数', fmtInt(totalHoldings)],
      [`近 ${days} 天信号`, fmtInt(allSignals().length)],
      ['活跃频道', fmtInt(leads.filter((l) => Number(l.signalsCount) > 0).length)],
    ]
    : [
      ['收录带单员', fmtInt(leads.length)],
      ['目前持仓数', fmtInt(totalHoldings)],
      ['近 72 小时成交', fmtInt(leads.reduce((s, l) => s + (l.recentRealized?.length || 0), 0))],
      ['公开信号', fmtInt(allSignals().length)],
    ];
  return `<div class="stack" style="gap:1.25rem">
    <header class="page-head"><h1>总览</h1>
      <p class="hint">${isDc()
    ? 'DC forward 频道维度 · 每个频道一位带单员 · 数据由归档信号聚合，时间依装置时区显示。'
    : '公开带单员资料、模拟账本与最新开平仓动态 · 时间依装置时区显示。'}</p></header>
    <div class="grid-3">
      ${ledgerCard()}
      <section class="panel">
        <h2>${isDc() ? '频道概况' : '带单员概况'}</h2>
        <dl class="kpi-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">
          ${kpiRows.map(([k, v]) => `<div class="kpi"><dt>${k}</dt><dd>${v}</dd></div>`).join('')}
        </dl>
        <p class="hint" style="margin-block-start:.8rem">${isDc() ? '持仓损益依模拟账本标记价估算，未计手续费；不同频道独立模拟。' : '持仓损益依目前标记价估算，未扣手续费及资金费。'}</p>
      </section>
      <section class="panel">
        <div class="row-between" style="margin-block-end:.6rem"><h2>${isDc() ? '最新频道信号' : '最新公开信号'}</h2><a href="#/signals">全部 →</a></div>
        <div class="signal-list">${signals.slice(0, 4).map((s) => signalItem(s)).join('')}</div>
      </section>
    </div>
    <section class="panel">
      <div class="row-between" style="margin-block-end:.8rem"><h2>${isDc() ? '频道速览' : '带单员速览'}</h2><a href="#/leaders">前往带单员广场 →</a></div>
      <div class="lead-grid">${leads.slice(0, 6).map(leadCard).join('')}</div>
    </section>
  </div>`;
}

// 合约简称：取标的与行权方向（如 SHOP 1/8 185C -> SHOP 185C）
const shortContract = (c) => {
  const parts = String(c || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1]}` : (parts[0] || '—');
};

// 带单员广场卡片（DC 模式）：所选长桥模拟盘账户 × 频道真实订单口径（与带单员分析同源）
// rank = 当前排序名次（置底组为 null）；sortKey / sortDir = 当前排序维度与方向（仅用于高亮对应指标标题 dt）
function realLeadCard(lead, rank, sortKey = 'roi30', sortDir = 'desc') {
  const days = lead.days || 30;
  const historyDays = lead.historyDays || 90;
  const pnl = (lead.holdings || []).reduce((sum, h) => sum + Number(h.pnl || 0), 0);
  const roi30 = leaderMetricOf(lead, 'roi30');
  const tone = (roi30 ?? 0) > 0 ? 'ok' : '';
  const monogram = Array.from(lead.name || '?')[0] || '?';
  const holdings = lead.holdings || [];
  const syms = holdings.map((h) => {
    const s = String(h.side || '').toUpperCase();
    const key = `${h.symbol}:${s}`;
    const label = shortContract(h.contract || h.symbol);
    return `<li><button type="button" class="pos-tag ${sideClass(s)}" data-holding="${esc(key)}"
      aria-pressed="${state.holdingFilter.has(key)}" title="${esc(h.contract || h.symbol)}">
      <span>${s === 'SHORT' ? '↓' : '↑'}</span><span>${esc(label)}</span>
      <span class="pos-side">${s === 'SHORT' ? '空' : '多'}</span></button></li>`;
  }).join('');
  const pts = (lead.points || []).map((p) => [p[0], p[1] * 100]);
  // 曲线展示「近 90 天权益曲线」，颜色按近 90 天收益率正负（缺失时回退 30 天 / 盈亏）
  const trend = pts.length >= 2
    ? `<figure class="lead-trend">${svgLine(pts, { color: trendColor(leaderMetricOf(lead, 'roi90') ?? roi30 ?? lead.pnl ?? 0) })}
        <figcaption>近 ${historyDays} 天权益曲线 · 累计收益率</figcaption></figure>`
    : '';
  const arrow = sortDir === 'asc' ? '↑' : '↓';
  const metricItem = (key, label) => {
    const v = leaderMetricOf(lead, key);
    const active = sortKey === key;
    const txt = v == null ? '—' : (LEADER_SORT_KEYS[key].kind === 'pct' ? fmtPct(v) : fmtSignedNum(v));
    return `<div><dt class="${active ? 'is-sorted' : ''}">${label}${active ? `<i class="sort-arrow" aria-hidden="true">${arrow}</i>` : ''}</dt><dd class="${v == null ? '' : pnlClass(v)}">${txt}</dd></div>`;
  };
  const off = lead.enabled === false;
  const insufficient = !off && roi30 == null && leaderMetricOf(lead, 'roi90') == null;
  const status = off
    ? '<span class="chip lead-status"><i class="status-dot" aria-hidden="true"></i><span>未启用</span></span>'
    : insufficient
      ? '<span class="chip warn lead-status"><i class="status-dot" aria-hidden="true"></i><span>资料不足</span></span>'
      : '<span class="chip lead-status ok"><i class="status-dot" aria-hidden="true"></i><span>信号同步</span></span>';
  const hasData = Number(lead.trades) > 0 && Number(lead.invested) > 0;
  const hasWin = hasData && lead.winRate !== null && lead.winRate !== undefined && Number.isFinite(Number(lead.winRate));
  const hasDd = hasData && lead.drawdown !== null && lead.drawdown !== undefined && Number.isFinite(Number(lead.drawdown));
  const dd = Number(lead.drawdown);
  return `<article class="lead-card" data-tone="${tone}">
    <header>
      <span class="lead-monogram" aria-hidden="true">${esc(monogram)}</span>
      <div>
        <div class="lead-title-row">
          <h2>${esc(lead.name)}</h2>
          ${lead.guild ? `<span class="chip">${esc(lead.guild)}</span>` : ''}
          ${lead.portfolioType === 'PUBLIC' ? '<span class="chip">公开</span>' : ''}
          <span class="lead-rank${rank && rank <= 3 ? ' top' : ''}" title="当前排序名次">${rank ? `#${rank}` : '—'}</span>
        </div>
        <p class="lead-card-id">频道 ${esc(lead.id)}</p>
        <div class="lead-status-row">
          ${status}
          ${isLeaderDivergent(lead) ? '<span class="chip warn" title="近 30 天与近 90 天收益率方向相反">30/90 天背离</span>' : ''}
        </div>
      </div>
    </header>
    <div>
      <div class="lead-performance">
        <dl class="lead-open">
          ${metricItem('roi30', `近 ${days} 天收益率`)}
          ${metricItem('pnl30', `近 ${days} 天盈亏（USD）`)}
          ${metricItem('roi90', '近 90 天收益率')}
          ${metricItem('pnl90', '近 90 天盈亏（USD）')}
          <div><dt>持仓损益（USD）</dt><dd class="${pnlClass(pnl)}">${pnl >= 0 ? '+' : ''}${fmtNum(pnl)}</dd></div>
        </dl>
        ${trend}
      </div>
      <dl class="lead-stats" style="margin-block-start:.45rem">
        <div><dt>近 ${days} 天开仓成本（USD）</dt><dd>${hasData ? fmtNum(lead.invested) : '—'}</dd></div>
        <div><dt>近 ${days} 天胜率</dt><dd>${hasWin ? fmtPct(lead.winRate, 1) : '—'}</dd></div>
        <div><dt>最大回撤（${historyDays} 天窗口）</dt><dd class="loss">${hasDd ? (dd < 0 ? fmtPct(dd, 1) : '0.00%') : '—'}</dd></div>
      </dl>
      <dl class="lead-meta">
        <div><dt>成交（近 ${days} 天）</dt><dd>${hasData ? `${fmtInt(lead.trades)} 笔` : '—'}</dd></div>
        <div><dt>已平仓回合（近 ${days} 天）</dt><dd>${hasData ? `${fmtInt(lead.rounds)} 笔` : '—'}</dd></div>
        <div><dt>最新成交</dt><dd>${hasData && lead.updatedAt ? fmtTime(lead.updatedAt) : '—'}</dd></div>
      </dl>
      <div>
        <h3>目前持仓</h3>
        ${holdings.length ? `<ul class="lead-symbols">${syms}</ul>` : '<p class="hint">目前空仓</p>'}
      </div>
    </div>
    <footer class="lead-card-actions">
      <a class="lead-cta" href="#/analysis?lead=${encodeURIComponent(lead.id)}">查看分析 →</a>
      <a class="lead-cta" href="#/signals?lead=${encodeURIComponent(lead.id)}">查看信号 →</a>
    </footer>
  </article>`;
}

// 对比表表头（4 个指标列可点击排序，沿用原版表格样式）
function leaderSortTh(key, sortKey, sortDir) {
  const active = sortKey === key;
  const arrow = active ? (sortDir === 'asc' ? '↑' : '↓') : '↕';
  return `<th><button type="button" class="th-sort${active ? ' on' : ''}" data-sort-key="${key}" aria-pressed="${active}"
    title="按${LEADER_SORT_KEYS[key].label}排序">${LEADER_SORT_KEYS[key].label}<span class="arrow" aria-hidden="true">${arrow}</span></button></th>`;
}

// 对比表行：4 个指标 + 回撤 / 胜率 / 成交（均为现有接口字段）+ 名次与背离/停用标记
function leaderTableRow({ lead, rank }, sortKey) {
  const off = lead.enabled === false;
  const roi30 = leaderMetricOf(lead, 'roi30');
  const insufficient = !off && roi30 == null && leaderMetricOf(lead, 'roi90') == null;
  const flags = [
    isLeaderDivergent(lead) ? '<span class="chip warn">30/90 天背离</span>' : '',
    off ? '<span class="chip">未启用</span>' : (insufficient ? '<span class="chip warn">资料不足</span>' : ''),
  ].filter(Boolean).join(' ');
  const cell = (key) => {
    const v = leaderMetricOf(lead, key);
    const txt = v == null ? '—' : (LEADER_SORT_KEYS[key].kind === 'pct' ? fmtPct(v) : fmtSignedNum(v));
    return `<td class="${v == null ? '' : pnlClass(v)}">${txt}</td>`;
  };
  const dd = lead.drawdown;
  const hasDd = dd !== null && dd !== undefined && Number.isFinite(Number(dd));
  const hasWin = lead.winRate !== null && lead.winRate !== undefined && Number.isFinite(Number(lead.winRate));
  const hasTrades = Number(lead.trades) > 0;
  return `<tr>
    <td class="rank-cell${rank && rank <= 3 ? ' top' : ''}">${rank ? `#${rank}` : '—'}</td>
    <td class="name-cell"><b>${esc(lead.name)}</b>${flags ? ` ${flags}` : ''}
      <div class="sub">${lead.guild ? `${esc(lead.guild)} · ` : ''}${esc(lead.id)}</div></td>
    ${cell('roi30')}${cell('roi90')}${cell('pnl30')}${cell('pnl90')}
    <td class="${hasDd ? 'loss' : ''}">${hasDd ? (Number(dd) < 0 ? fmtPct(Number(dd), 1) : '0.00%') : '—'}</td>
    <td>${hasTrades && hasWin ? fmtPct(lead.winRate, 1) : '—'}</td>
    <td>${hasTrades ? `${fmtInt(lead.trades)} 笔` : '—'}</td>
    <td>${(lead.holdings || []).length ? `${lead.holdings.length} 个` : '空仓'}</td>
    <td><a class="lead-cta tbl-cta" href="#/analysis?lead=${encodeURIComponent(lead.id)}">分析 →</a></td>
  </tr>`;
}

function leaderTableHtml(sorted, sortKey, sortDir) {
  const rows = sorted.valid.map((r) => leaderTableRow(r, sortKey)).join('');
  const sep = sorted.rest.length
    ? `<tr class="sep"><td colspan="11">停用 / 资料不足 · 不参与排序（置底）</td></tr>${sorted.rest.map((r) => leaderTableRow(r, sortKey)).join('')}`
    : '';
  return `<section class="panel leader-table-panel">
    <p class="hint">点击任意指标表头即按该指标排序，再点一次切换升降序。</p>
    <div class="table-wrap"><table>
      <thead><tr>
        <th>名次</th><th>频道</th>
        ${leaderSortTh('roi30', sortKey, sortDir)}${leaderSortTh('roi90', sortKey, sortDir)}${leaderSortTh('pnl30', sortKey, sortDir)}${leaderSortTh('pnl90', sortKey, sortDir)}
        <th>最大回撤（90 天窗口）</th><th>胜率（近 30 天）</th><th>成交（近 30 天）</th><th>持仓</th><th>操作</th>
      </tr></thead>
      <tbody>${rows}${sep}</tbody>
    </table></div>
  </section>`;
}

function viewLeadersDc() {
  const account = state.account || '';
  const cached = state.accountLeaders && String(state.accountLeaders.account) === String(account) ? state.accountLeaders : null;
  const data = cached?.data || null;
  const err = cached?.error || '';
  const all = data?.channels || [];
  const days = data?.days || 30;
  const historyDays = data?.historyDays || 0;
  const loading = !data && !err;
  const cfg = state.leaderSort || {};
  const sortKey = LEADER_SORT_KEYS[cfg.key] ? cfg.key : 'roi30';
  const sortDir = cfg.dir === 'asc' ? 'asc' : 'desc';
  const view = cfg.view === 'table' ? 'table' : 'cards';
  const sortMeta = LEADER_SORT_KEYS[sortKey];
  const filterKeys = new Map();
  for (const l of all) for (const h of l.holdings || []) {
    const key = `${h.symbol}:${String(h.side || '').toUpperCase()}`;
    if (!filterKeys.has(key)) filterKeys.set(key, { key, symbol: h.symbol, side: h.side, contract: h.contract || h.symbol });
  }
  const q = state.search.trim().toLowerCase();
  const filtered = all.filter((l) => {
    if (q && !String(l.name).toLowerCase().includes(q) && !String(l.id).includes(q)
      && !String(l.guild || '').toLowerCase().includes(q)) return false;
    if (state.holdingFilter.size) {
      const keys = new Set((l.holdings || []).map((h) => `${h.symbol}:${String(h.side || '').toUpperCase()}`));
      for (const k of state.holdingFilter) if (!keys.has(k)) return false;
    }
    return true;
  });
  // 停用 / 所选窗口资料不足的频道进置底组，不参与排序（升序也不会翻到顶部）
  const sorted = sortLeadersByMetric(filtered, sortKey, sortDir);
  const chips = [...filterKeys.values()].slice(0, 24).map((f) => `<button type="button"
    data-holding="${esc(f.key)}" aria-pressed="${state.holdingFilter.has(f.key)}">
    ${esc(shortContract(f.contract))} · ${String(f.side).toUpperCase() === 'SHORT' ? '空' : '多'}</button>`).join('');
  const sortButtons = Object.entries(LEADER_SORT_KEYS).map(([k, m]) =>
    `<button type="button" data-sort-key="${k}" aria-pressed="${sortKey === k}">${m.label}</button>`).join('');
  const dirTxt = sortDir === 'desc' ? '由高到低' : '由低到高';
  const emptyHint = loading ? '读取该账户真实订单绩效中…' : (all.length ? '没有符合条件的频道。' : '该账户暂无频道真实订单数据');
  const cardsHtml = sorted.valid.map((r) => realLeadCard(r.lead, r.rank, sortKey, sortDir)).join('')
    + (sorted.rest.length
      ? `<div class="group-sep">停用 / 资料不足 · 不参与排序</div>${sorted.rest.map((r) => realLeadCard(r.lead, null, sortKey, sortDir)).join('')}`
      : '');
  const listHtml = view === 'table'
    ? (filtered.length ? leaderTableHtml(sorted, sortKey, sortDir) : `<p class="hint">${emptyHint}</p>`)
    : `<div class="lead-grid">${cardsHtml || `<p class="hint">${emptyHint}</p>`}</div>`;
  return `<div class="stack">
    <header class="page-head"><h1>带单员广场</h1>
      <p class="hint">以 DC forward 频道为带单员维度，账户 ${esc(account || '—')} · 长桥模拟盘真实订单（与带单员分析 / 开仓记录同源）· 依${sortMeta.label}${dirTxt}排序，资料不足或停用频道列于组末。收益率 = 近 ${sortMeta.days} 天盈亏（已实现 + 窗口内开仓的当前持仓浮盈）÷ 近 ${sortMeta.days} 天开仓成本；持仓损益依平台实时行情标记价估算，未扣手续费。</p></header>
    <div class="sort-bar" role="region" aria-label="排序设置">
      <span class="sort-label">排序依据</span>
      <div class="filter-chips" id="leader-sort-keys" role="radiogroup" aria-label="排序维度">${sortButtons}</div>
      <button type="button" class="sort-dir" id="leader-sort-dir" aria-pressed="${sortDir === 'asc'}" aria-label="切换升降序">${sortDir === 'asc' ? '↑ 从低到高' : '↓ 从高到低'}</button>
      <span class="sort-spacer"></span>
      <div class="sort-view">
        <span class="hint">视图</span>
        <div class="source-switch" role="group" aria-label="视图切换">
          <button type="button" data-leader-view="cards" aria-pressed="${view === 'cards'}">卡片</button>
          <button type="button" data-leader-view="table" aria-pressed="${view === 'table'}">对比表</button>
        </div>
      </div>
    </div>
    <div class="filter-bar">
      <input type="search" id="lead-search" placeholder="搜索频道名称 / ID / 服务器" value="${esc(state.search)}" aria-label="搜索频道">
      <span class="hint">依目前持仓筛选（可复选）</span>
      <button type="button" class="secondary" id="clear-filters">清除筛选</button>
      <span class="chip">账户 ${esc(account || '—')}</span>
      <span class="hint">${data ? `数据时间 ${fmtTime(data.generatedAt)}${historyDays ? ` · 历史窗口 ${historyDays} 天` : ''}` : ''}</span>
    </div>
    <div class="filter-chips">${chips}</div>
    ${!loading && !chips ? '<p class="hint">该账户当前无持仓，暂无可按持仓方向筛选的标签。</p>' : ''}
    <p class="hint">共 ${filtered.length} / ${all.length} 个频道${loading ? ' · 读取该账户真实订单绩效…' : ''}${!loading && view === 'table' ? ' · 点击指标表头可改排序' : ''}</p>
    ${err ? `<section class="panel"><p class="hint error-text">读取账户真实订单绩效失败：${esc(err)}</p></section>` : ''}
    ${listHtml}
  </div>`;
}

function viewLeaders() {
  if (isDc()) return viewLeadersDc();
  const all = state.snapshot?.leads || [];
  const filterKeys = new Map();
  for (const l of all) for (const h of l.holdings || []) {
    const key = `${h.symbol}:${String(h.side || '').toUpperCase()}`;
    if (!filterKeys.has(key)) filterKeys.set(key, { key, symbol: h.symbol, side: h.side });
  }
  const q = state.search.trim().toLowerCase();
  const filtered = all.filter((l) => {
    if (q && !String(l.name).toLowerCase().includes(q) && !String(l.id).includes(q)
      && !(isDc() && String(l.guild || '').toLowerCase().includes(q))) return false;
    if (state.holdingFilter.size) {
      const keys = new Set((l.holdings || []).map((h) => `${h.symbol}:${String(h.side || '').toUpperCase()}`));
      for (const k of state.holdingFilter) if (!keys.has(k)) return false;
    }
    return true;
  });
  const sorted = sortLeadersByRoi(filtered, state.perf);
  const chips = [...filterKeys.values()].slice(0, 24).map((f) => `<button type="button"
    data-holding="${esc(f.key)}" aria-pressed="${state.holdingFilter.has(f.key)}">
    ${esc(coinOf(f.symbol))} · ${f.side === 'SHORT' ? '空' : '多'}</button>`).join('');
  const days = state.snapshot?.windowDays || 30;
  return `<div class="stack">
    <header class="page-head"><h1>带单员广场</h1>
      <p class="hint">${isDc()
    ? `以 DC forward 频道为带单员维度，依近 ${days} 天收益率由高到低排序，资料不足或停用频道列于组末。持仓损益依模拟账本标记价估算。`
    : `依近 ${days} 天收益率由高到低排序，资料不足者列于组末。持仓损益依目前标记价估算。`}</p></header>
    <div class="filter-bar">
      <input type="search" id="lead-search" placeholder="${isDc() ? '搜索频道名称 / ID / 服务器' : '搜寻带单员'}" value="${esc(state.search)}" aria-label="${isDc() ? '搜索频道' : '搜寻带单员'}">
      <span class="hint">依目前持仓筛选（可复选）</span>
      <button type="button" class="secondary" id="clear-filters">清除筛选</button>
    </div>
    <div class="filter-chips">${chips}</div>
    <p class="hint">共 ${filtered.length} / ${all.length} ${isDc() ? '个频道' : '位带单员'}</p>
    <div class="lead-grid">${sorted.map(leadCard).join('') || `<p class="hint">没有符合条件的${isDc() ? '频道' : '带单员'}。</p>`}</div>
  </div>`;
}

function viewSignals() {
  const dc = isDc();
  if (dc) {
    const account = state.account || '';
    const cached = state.accountTrades && String(state.accountTrades.account) === String(account) ? state.accountTrades : null;
    const data = cached?.data || null;
    const err = cached?.error || '';
    const channelList = state.snapshot?.leads?.length
      ? state.snapshot.leads.map((l) => ({ id: String(l.id), name: l.name }))
      : (data?.channels || []);
    let rows = data?.trades || [];
    if (state.signalLead !== 'all') rows = rows.filter((r) => String(r.channelId) === String(state.signalLead));
    const options = channelList.map((l) => `<option value="${esc(l.id)}"
      ${String(state.signalLead) === String(l.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
    return `<div class="stack">
      <header class="page-head"><h1>即时信号</h1>
        <p class="hint">按所选长桥模拟盘账户查看各 DC 频道的真实成交订单（开仓 / 加仓 / 减仓 / 平仓 / 到期，来源与开仓记录同源）· 每 30 秒自动更新 · 时间依装置时区显示。</p></header>
      <div class="filter-bar">
        <label class="hint" for="signal-lead">频道</label>
        <select id="signal-lead"><option value="all" ${state.signalLead === 'all' ? 'selected' : ''}>全部频道</option>${options}</select>
        <span class="chip">账户 ${esc(account || '—')}</span>
        <button type="button" id="refresh-signals">重新整理</button>
        <span class="hint">共 ${rows.length} 笔${data?.generatedAt ? ` · 数据时间 ${fmtTime(data.generatedAt)}` : ''}</span>
        ${state.accountTradesLoading ? '<span class="chip warn">读取该账户真实成交…</span>' : ''}
      </div>
      ${err ? `<section class="panel"><p class="hint error-text">读取账户真实成交失败：${esc(err)}</p></section>` : ''}
      <section class="panel"><h2>最新真实成交 · 账户 ${esc(account || '—')}</h2>
        <div class="signal-list">${rows.slice(0, 120).map(realTradeItem).join('')
          || `<p class="hint">${state.accountTradesLoading || (!data && !err) ? '读取该账户真实成交中…' : '该账户暂无真实成交记录'}</p>`}</div>
      </section>
    </div>`;
  }
  let rows = allSignals();
  if (state.signalLead !== 'all') rows = rows.filter((r) => String(r.leadId) === String(state.signalLead));
  const options = (state.snapshot?.leads || []).map((l) => `<option value="${esc(l.id)}"
    ${String(state.signalLead) === String(l.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  return `<div class="stack">
    <header class="page-head"><h1>即时信号</h1>
      <p class="hint">接收所有收录带单员的新信号 · 每 30 秒自动更新 · 时间依装置时区显示。</p></header>
    <div class="filter-bar">
      <label class="hint" for="signal-lead">带单员</label>
      <select id="signal-lead"><option value="all" ${state.signalLead === 'all' ? 'selected' : ''}>全部带单员</option>${options}</select>
      <button type="button" id="refresh-signals">重新整理</button>
      <span class="hint">共 ${rows.length} 笔</span>
    </div>
    <section class="panel"><h2>最新开平仓动态</h2>
      <div class="signal-list">${rows.slice(0, 120).map((s) => signalItem(s)).join('') || '<p class="hint">暂无信号</p>'}</div>
    </section>
  </div>`;
}

function viewAnalysisDc(lead, options) {
  const account = state.account || '';
  const same = state.analysisDetail && String(state.analysisDetail.lead) === String(lead.id)
    && String(state.analysisDetail.account || '') === String(account);
  const data = same ? (state.analysisDetail.data || null) : null;
  const err = same ? (state.analysisDetail.error || '') : '';
  const loading = state.loadingDetail || (!data && !err);
  const s = data?.summary || {};
  const days = data?.historyDays || state.snapshot?.windowDays || 90;
  const points = (data?.points || []).map((p) => [p[0], p[1] * 100]);
  const holdings = data?.holdings || [];
  const realizedRows = (data?.realized || []).slice(0, 20);
  const tradeRows = data?.trades || [];
  const recentTrades = tradeRows.slice(0, 20);
  const rounds = data?.rounds || [];
  const actionCounts = { 开仓: 0, 加仓: 0, 减仓: 0, 平仓: 0 };
  for (const [k, v] of Object.entries(data?.actions || {})) {
    if (actionCounts[k] != null) actionCounts[k] = Number(v) || 0;
  }
  const pnl = Number(s.pnl || 0);
  const holdingsTotal = holdings.reduce((x, h) => x + Number(h.pnl || 0), 0);
  const holdingsTable = holdings.length ? `<div class="table-wrap"><table>
    <thead><tr><th>合约</th><th>方向</th><th>数量</th><th>开仓均价</th><th>标记价</th><th>持仓损益（USD）</th></tr></thead>
    <tbody>${holdings.map((h) => `<tr><td class="sym">${esc(h.contract || h.symbol)}</td>
      <td><span class="tag long">${esc(h.side || 'LONG')}</span></td>
      <td>${fmtNum(h.qty, 2)}</td><td>${fmtNum(h.entry, 4)}</td><td>${fmtNum(h.mark, 4)}</td>
      <td class="${pnlClass(h.pnl)}">${Number(h.pnl) >= 0 ? '+' : ''}${fmtNum(h.pnl)}</td></tr>`).join('')}
    </tbody></table></div>` : `<p class="hint">${loading ? '读取长桥真实持仓中…' : '目前空仓（按长桥模拟盘真实持仓）'}</p>`;
  return `<div class="stack">
    <header class="page-head"><h1>带单员分析</h1>
      <p class="hint">以 DC forward 频道 × 长桥模拟盘账户为维度，依据长桥模拟盘真实订单查看持仓、成交、损益和历史绩效。时间依装置时区显示。</p></header>
    <div class="filter-bar">
      <label class="hint" for="analysis-lead">频道</label>
      <select id="analysis-lead">${options}</select>
      <span class="chip">账户 ${esc(account || '—')}</span>
      <span class="hint">${data ? `数据时间 ${fmtTime(data.generatedAt)}` : ''}</span>
      ${loading ? '<span class="chip warn">读取长桥真实订单分析…</span>' : ''}
    </div>
    ${err ? `<section class="panel"><p class="hint error-text">读取账户分析失败：${esc(err)}</p></section>` : ''}
    <section class="panel">
      <h2>核心绩效</h2>
      <p class="hint">账户 ${esc(account || '—')} × 频道 ${esc(lead.name)} · 长桥模拟盘真实订单（与开仓记录同源）· 近 ${days} 天 · 收益率 = 盈亏 ÷ 累计开仓成本 · 未扣手续费</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        <div class="kpi"><dt>近 ${days} 天收益率</dt><dd class="${pnlClass(s.roi)}">${fmtPct(s.roi)}</dd></div>
        <div class="kpi"><dt>盈亏（USD）</dt><dd class="${pnlClass(pnl)}">${data ? `${pnl >= 0 ? '+' : ''}${fmtNum(pnl)}` : '—'}</dd></div>
        <div class="kpi"><dt>胜率</dt><dd>${data ? fmtPct(s.winRate, 1) : '—'}</dd></div>
        <div class="kpi"><dt>最大回撤</dt><dd class="${Number(s.drawdown) < 0 ? 'loss' : ''}">${data ? (Number(s.drawdown) < 0 ? fmtPct(s.drawdown, 1) : '0.00%') : '—'}</dd></div>
      </dl>
      ${data ? `<dl class="lead-stats" style="margin-block-end:.8rem">
        <div><dt>已实现盈亏</dt><dd class="${pnlClass(s.realized)}">${Number(s.realized) >= 0 ? '+' : ''}${fmtNum(s.realized)}</dd></div>
        <div><dt>持仓浮盈</dt><dd class="${pnlClass(s.unrealized)}">${Number(s.unrealized) >= 0 ? '+' : ''}${fmtNum(s.unrealized)}</dd></div>
        <div><dt>累计开仓成本</dt><dd>${fmtNum(s.invested)}</dd></div>
        <div><dt>成交笔数</dt><dd>${fmtInt(s.trades)}</dd></div>
        <div><dt>已平仓回合</dt><dd>${fmtInt(s.rounds)}</dd></div>
        <div><dt>当前持仓</dt><dd>${fmtInt(s.openPositions)}</dd></div>
      </dl>` : ''}
      <h3>权益走势 · %</h3>
      <div class="chart-box" style="margin-block-start:.5rem">${points.length >= 2
        ? svgLine(points, { color: trendColor(s.roi ?? 0), height: 180 })
        : `<span class="hint">${loading ? '读取中…' : '暂无足够曲线数据'}</span>`}</div>
    </section>
    <section class="panel">
      <h2>当前持仓（长桥模拟盘真实持仓）</h2>
      <p class="hint">当前持仓损益合计 <strong class="${pnlClass(holdingsTotal)}">${holdingsTotal >= 0 ? '+' : ''}${fmtNum(holdingsTotal)} USD</strong> · 数量来自长桥真实持仓，归属按同账户同合约订单 FIFO；标记价取长桥最新行情，缺失时以最新成交价代替。</p>
      <div style="margin-block-start:.6rem">${holdingsTable}</div>
    </section>
    <section class="grid-2">
      <div class="panel">
        <h2>最近已实现损益</h2>
        <p class="hint">长桥真实订单按同账户同合约 FIFO 配对（含到期归零）· USD · 最多显示 20 笔</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead><tr><th>时间</th><th>合约</th><th>方向</th><th>已实现损益</th></tr></thead>
          <tbody>${realizedRows.length ? realizedRows.map((r) => `<tr><td>${fmtTime(r.time)}</td><td class="sym">${esc(r.contract || r.symbol)}</td>
            <td><span class="tag long">${esc(r.side || 'LONG')}</span></td>
            <td class="${pnlClass(r.pnl)}">${Number(r.pnl) >= 0 ? '+' : ''}${fmtNum(r.pnl)}</td></tr>`).join('')
            : `<tr><td colspan="4" class="hint">${loading ? '读取中…' : '暂无已实现损益'}</td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="panel">
        <h2>最近成交（长桥真实订单）</h2>
        <p class="hint">该账户在该频道的真实成交订单（开仓 / 加仓 / 减仓 / 平仓 / 到期）· 最多显示 20 笔</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead><tr><th>时间</th><th>合约</th><th>动作</th><th>价格</th><th>数量</th><th>已实现损益</th></tr></thead>
          <tbody>${recentTrades.length ? recentTrades.map((r) => `<tr><td>${fmtTime(r.time)}</td>
            <td class="sym">${esc(r.contract || r.symbol)}</td>
            <td><span class="tag ${r.action === '开仓' || r.action === '加仓' ? 'long' : 'short'}">${esc(r.action)}</span></td>
            <td>${fmtNum(r.price, 4)}</td><td>${fmtNum(r.qty, 2)}</td>
            <td class="${pnlClass(r.realized)}">${Number(r.realized) ? `${Number(r.realized) > 0 ? '+' : ''}${fmtNum(r.realized)}` : '—'}</td></tr>`).join('')
            : `<tr><td colspan="6" class="hint">${loading ? '读取中…' : '暂无成交记录'}</td></tr>`}</tbody>
        </table></div>
      </div>
    </section>
    <section class="panel">
      <h2>交易行为 · 开仓、加仓、减仓、平仓</h2>
      <p class="hint">该账户在该频道的长桥真实成交动作分布与已平仓回合（近 ${days} 天）</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        ${Object.entries(actionCounts).map(([k, v]) => `<div class="kpi"><dt>${k}</dt><dd>${data ? fmtInt(v) : '—'}</dd></div>`).join('')}
        <div class="kpi"><dt>已平仓回合</dt><dd>${data ? fmtInt(rounds.length) : '—'}</dd></div>
      </dl>
      <h3>成交动作明细 · 最近 20 条</h3>
      <p class="hint">开仓时间为该回合首次开仓时间；操作时间为该笔真实订单成交时间（到期归零按到期时刻计入）。</p>
      ${data ? `<div class="table-wrap" style="margin-block-start:.6rem"><table>
        <thead><tr><th>开仓时间</th><th>操作时间</th><th>合约</th><th>方向</th><th>动作</th><th>价格</th><th>数量</th><th>已实现损益</th></tr></thead>
        <tbody>${recentTrades.length ? recentTrades.map((r) => `<tr>
          <td>${fmtTime(r.opened)}</td><td>${fmtTime(r.time)}</td>
          <td class="sym">${esc(r.contract || r.symbol)}</td>
          <td><span class="tag long">${esc(r.side || 'LONG')}</span></td>
          <td>${esc(r.action)}</td>
          <td>${fmtNum(r.price, 4)}</td><td>${fmtNum(r.qty, 2)}</td>
          <td class="${pnlClass(r.realized)}">${Number(r.realized) > 0 ? '+' : ''}${fmtNum(r.realized)}</td>
        </tr>`).join('') : '<tr><td colspan="8" class="hint">暂无成交动作</td></tr>'}</tbody>
      </table></div>` : `<p class="hint">${loading ? '读取长桥真实成交中…' : '暂无成交动作'}</p>`}
      ${rounds.length ? `<div class="table-wrap" style="margin-block-start:.75rem"><table>
        <thead><tr><th>合约</th><th>方向</th><th>开仓</th><th>平仓</th><th>名目价值</th><th>已实现损益</th></tr></thead>
        <tbody>${rounds.slice(0, 20).map((r) => `<tr><td class="sym">${esc(r.contract || r.symbol)}</td>
          <td><span class="tag long">${esc(r.side || 'LONG')}</span></td>
          <td>${fmtNum(r.entry, 4)}</td><td>${fmtNum(r.exit, 4)}</td><td>${fmtCompact(r.cost)}</td>
          <td class="${pnlClass(r.realized)}">${Number(r.realized) >= 0 ? '+' : ''}${fmtNum(r.realized)}</td></tr>`).join('')}</tbody>
      </table></div>` : `<p class="hint">${loading ? '读取中…' : '暂无已平仓回合'}</p>`}
    </section>
  </div>`;
}

function viewAnalysis() {
  const lead = leadById(state.analysisLead);
  if (!lead) return `<section class="panel"><h1>带单员分析</h1><p class="hint">目前没有带单员可查看。</p></section>`;
  const dc = isDc();
  const options = (state.snapshot?.leads || []).map((l) => `<option value="${esc(l.id)}"
    ${String(l.id) === String(lead.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  if (dc) return viewAnalysisDc(lead, options);
  const cur = 'USDT';
  const days = state.snapshot?.windowDays || 30;
  const perf = state.perf.get(String(lead.id));
  const detail = String(state.analysisDetail?.lead) === String(lead.id) ? state.analysisDetail.data : null;
  const pnl = holdingsPnl(lead);
  const holdings = lead.holdings || [];
  const holdingsTable = holdings.length ? `<div class="table-wrap"><table>
    <thead><tr><th>合约</th><th>方向</th><th>数量</th><th>开仓均价</th><th>标记价</th><th>持仓损益（${cur}）</th></tr></thead>
    <tbody>${holdings.map((h) => {
    const dir = String(h.side).toUpperCase() === 'SHORT' ? -1 : 1;
    const hp = (Number(h.mark) - Number(h.entry)) * Number(h.qty) * dir;
    return `<tr><td class="sym">${esc(h.contract || h.symbol)}</td><td><span class="tag ${sideClass(h.side)}">${esc(h.side)}</span></td>
        <td>${fmtNum(h.qty, 4)}</td><td>${fmtNum(h.entry, 4)}</td><td>${fmtNum(h.mark, 4)}</td>
        <td class="${pnlClass(hp)}">${hp >= 0 ? '+' : ''}${fmtNum(hp)}</td></tr>`;
  }).join('')}</tbody></table></div>` : '<p class="hint">目前空仓</p>';
  const perfPoints = perf?.points?.map((p) => [p[0], p[1] * 100]) || [];
  const realizedRows = (lead.recentRealized || []).slice(0, 20);
  const recentRows = (lead.recent || []).slice(0, 20);
  const rounds = detail?.rounds || [];
  const actionRows = withOpenedTime(detail?.rows || []).slice(0, 20);
  const actionCounts = { 开仓: 0, 加仓: 0, 减仓: 0, 平仓: 0 };
  for (const r of detail?.rows || []) if (actionCounts[r.action] != null) actionCounts[r.action]++;
  const recentHead = '<tr><th>时间</th><th>合约</th><th>买卖</th><th>价格</th><th>数量</th></tr>';
  const recentBody = recentRows.map((r) => `<tr><td>${fmtTime(r.time)}</td><td class="sym">${esc(r.symbol)}</td>
      <td><span class="tag ${sideClass(r.positionSide)}">${actionLabel(r.side)}</span></td>
      <td>${fmtNum(r.price, 4)}</td><td>${fmtNum(r.qty, 4)}</td></tr>`).join('');
  return `<div class="stack">
    <header class="page-head"><h1>带单员分析</h1>
      <p class="hint">依带单员查看持仓、成交、损益和历史绩效。时间依装置时区显示。</p></header>
    <div class="filter-bar">
      <label class="hint" for="analysis-lead">带单员</label>
      <select id="analysis-lead">${options}</select>
      <span class="hint">同步 ${fmtTime(lead.up)}</span>
      ${state.loadingDetail ? '<span class="chip warn">读取成交明细…</span>' : ''}
    </div>
    <section class="panel">
      <h2>核心绩效</h2>
      <p class="hint">带单员原始统计 · 币安公开历史仓位 · 近期收益率与回撤</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        <div class="kpi"><dt>近 ${days} 天收益率</dt><dd class="${pnlClass(perf?.roi)}">${fmtPct(perf?.roi)}</dd></div>
        <div class="kpi"><dt>盈亏（${cur}）</dt><dd class="${pnlClass(perf?.pnl)}">${fmtNum(perf?.pnl)}</dd></div>
        <div class="kpi"><dt>胜率</dt><dd>${fmtPct(perf?.winRate, 1)}</dd></div>
        <div class="kpi"><dt>最大回撤</dt><dd class="loss">${fmtDrawdown(perf?.drawdown, 1)}</dd></div>
      </dl>
      <h3>权益走势 · %</h3>
      <div class="chart-box" style="margin-block-start:.5rem">${svgLine(perfPoints, { color: trendColor(perf?.pnl ?? 0), height: 180 })}</div>
    </section>
    <section class="panel">
      <h2>依公开成交推算的持仓</h2>
      <p class="hint">目前持仓损益合计 <strong class="${pnlClass(pnl)}">${pnl >= 0 ? '+' : ''}${fmtNum(pnl)} ${cur}</strong></p>
      <div style="margin-block-start:.6rem">${holdingsTable}</div>
    </section>
    <section class="grid-2">
      <div class="panel">
        <h2>最近已实现损益</h2>
        <p class="hint">显示纪录合计 · USDT · 最多显示 20 笔币安公开的 USDT 合约减仓、平仓损益，未扣手续费及资金费。</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead><tr><th>时间</th><th>合约</th><th>方向</th><th>已实现损益</th></tr></thead>
          <tbody>${realizedRows.map((r) => `<tr><td>${fmtTime(r.time)}</td><td class="sym">${esc(r.symbol)}</td>
            <td><span class="tag ${sideClass(r.positionSide)}">${esc(r.positionSide)}</span></td>
            <td class="${pnlClass(r.pnl)}">${Number(r.pnl) >= 0 ? '+' : ''}${fmtNum(r.pnl)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
      <div class="panel">
        <h2>最近成交信号</h2>
        <p class="hint">原因显示公开委托类型。成交损益来自币安公开纪录，未扣手续费及资金费。</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead>${recentHead}</thead>
          <tbody>${recentBody}</tbody>
        </table></div>
      </div>
    </section>
    <section class="panel">
      <h2>交易行为 · 开仓、加仓、减仓、平仓</h2>
      <p class="hint">依公开成交推算的最近 30 天动作分布与已平仓回合</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        ${Object.entries(actionCounts).map(([k, v]) => `<div class="kpi"><dt>${k}</dt><dd>${detail ? fmtInt(v) : '—'}</dd></div>`).join('')}
        <div class="kpi"><dt>已平仓回合</dt><dd>${detail ? fmtInt(rounds.length) : '—'}</dd></div>
      </dl>
      <h3>成交动作明细 · 最近 20 条</h3>
      <p class="hint">开仓时间为该回合首次开仓时间；操作时间在开仓时展示开仓时间，在平仓时展示平仓时间，加减仓时展示该次操作时间。</p>
      ${detail ? `<div class="table-wrap" style="margin-block-start:.6rem"><table>
        <thead><tr><th>开仓时间</th><th>操作时间</th><th>合约</th><th>方向</th><th>动作</th><th>价格</th><th>数量</th><th>已实现损益</th></tr></thead>
        <tbody>${actionRows.length ? actionRows.map((r) => `<tr>
          <td>${fmtTime(r.opened)}</td><td>${fmtTime(operationTimeOf(r))}</td>
          <td class="sym">${esc(r.contract || r.symbol)}</td>
          <td><span class="tag ${sideClass(r.side)}">${esc(r.side)}</span></td>
          <td>${esc(r.action)}</td>
          <td>${fmtNum(r.price, 4)}</td><td>${fmtNum(r.qty, 4)}</td>
          <td class="${pnlClass(r.realized)}">${Number(r.realized) > 0 ? '+' : ''}${fmtNum(r.realized)}</td>
        </tr>`).join('') : '<tr><td colspan="8" class="hint">暂无成交动作</td></tr>'}</tbody>
      </table></div>` : `<p class="hint">${state.loadingDetail ? '载入成交明细中…' : '暂无成交动作'}</p>`}
      ${rounds.length ? `<div class="table-wrap"><table>
        <thead><tr><th>合约</th><th>方向</th><th>开仓</th><th>平仓</th><th>名目价值</th><th>已实现损益</th></tr></thead>
        <tbody>${rounds.slice(0, 20).map((r) => `<tr><td class="sym">${esc(r.symbol)}</td>
          <td><span class="tag ${sideClass(r.side)}">${esc(r.side)}</span></td>
          <td>${fmtNum(r.entry, 4)}</td><td>${fmtNum(r.exit, 4)}</td><td>${fmtCompact(r.cost)}</td>
          <td class="${pnlClass(r.realized)}">${Number(r.realized) >= 0 ? '+' : ''}${fmtNum(r.realized)}</td></tr>`).join('')}</tbody>
      </table></div>` : `<p class="hint">${state.loadingDetail ? '载入成交明细中…' : '暂无已平仓回合'}</p>`}
    </section>
  </div>`;
}

function viewRecords() {
  const dc = isDc();
  if (!dc) {
    return `<div class="stack">
      <header class="page-head"><h1>频道开仓记录</h1>
        <p class="hint">本看板数据来自 dc-forwarder 长桥模拟盘真实订单，仅适用于「DC 频道」数据源。</p></header>
      <section class="panel">
        <p class="hint">当前正在查看 LTrade 公开数据源（币安合约带单员），没有长桥模拟盘开仓记录。</p>
        <button type="button" class="primary" data-source="dc" style="justify-self:start">切换到 DC 频道</button>
      </section>
    </div>`;
  }
  const leads = state.snapshot?.leads || [];
  if (!state.recordsLead && leads.length) state.recordsLead = String(leads[0].id);
  const detail = state.recordsDetail;
  const sameTarget = detail && String(detail.lead) === String(state.recordsLead)
    && String(detail.account || '') === String(state.account || detail?.account || '');
  const data = sameTarget ? (detail.data || null) : null;
  const loadError = sameTarget ? (detail.error || '') : '';
  const channelList = leads.length
    ? leads.map((l) => ({ id: String(l.id), name: l.name }))
    : (data?.channels || []);
  const channelOptions = channelList.map((c) => `<option value="${esc(c.id)}"${String(c.id) === String(state.recordsLead) ? ' selected' : ''}>${esc(c.name || c.id)}</option>`).join('');
  const account = state.account || data?.account || '';
  const rows = data?.rows || [];
  const summary = data?.summary || null;
  const errors = (data?.errors || []).filter(Boolean);
  const notice = state.recordsNotice
    ? `<span class="chip ${/失败/.test(state.recordsNotice) ? 'warn' : ''}">${esc(state.recordsNotice)}</span>` : '';
  const rowsHtml = rows.length ? rows.map((r) => `<tr>
      <td>${esc(r.date)}</td>
      <td class="sym">${esc(r.contract)}</td>
      <td>${esc(r.openTime)}</td>
      <td>${esc(r.qtyText)}</td>
      <td>${fmtUsd(r.openAmount)}</td>
      <td>${fmtAvgPx(r.avgClosePx)}</td>
      <td class="${r.closeDetail ? 'wrap' : 'wrap hint'}">${r.closeDetail ? esc(r.closeDetail) : esc(r.status || '未平仓')}</td>
      <td class="${mktPnlClass(r.pnl)}">${fmtSignedUsd(r.pnl)}</td>
      <td class="${mktPnlClass(r.pnlPct)}">${fmtSignedPct(r.pnlPct)}</td>
    </tr>`).join('')
    : `<tr><td colspan="9" class="hint">${state.recordsLoading || !data ? '读取长桥模拟盘订单中…' : '该账户在该频道暂无开仓记录'}</td></tr>`;
  const summaryLine = summary
    ? `共 <strong>${fmtInt(summary.count)}</strong> 笔开仓 · 已平 <strong>${fmtInt(summary.closed)}</strong> 笔 · 已实现盈亏 <strong class="${mktPnlClass(summary.pnl)}">${fmtSignedUsd(summary.pnl)}</strong>`
    : '';
  const meta = data?.generatedAt ? `数据时间 ${fmtTime(data.generatedAt)}` : '';
  return `<div class="stack">
    <header class="page-head"><h1>频道开仓记录</h1>
      <p class="hint">按频道查看长桥模拟盘真实成交的开仓/平仓明细（账户由右上角全局「账户」下拉选择）：与「期权跟单频道开仓明细」Excel 表格 8 列同口径，并额外计算一列「盈亏比例」（已实现盈亏 ÷ 已平仓部分对应的开仓成本，未平仓显示 —）；盈亏按国内习惯展示（盈利红 +、亏损绿 -）。
      长桥订单与账本 order_id 对齐归属频道；盈亏按同账户同合约真实成交价 FIFO 配对，未扣手续费；时间均为美东 ET，按美股交易日分天。</p></header>
    <div class="filter-bar">
      <label class="hint" for="records-lead">频道</label>
      <select id="records-lead">${channelOptions}</select>
      <span class="chip">账户 ${esc(account || '—')}</span>
      <button type="button" id="records-refresh" class="primary" ${state.recordsRefreshing ? 'disabled' : ''}>${state.recordsRefreshing ? '刷新中…' : '主动刷新'}</button>
      ${state.recordsLoading ? '<span class="chip warn">读取中…</span>' : ''}
      ${notice}
      <span class="hint">${esc(meta)}</span>
    </div>
    ${loadError ? `<section class="panel"><p class="hint error-text">读取开仓记录失败：${esc(loadError)}</p></section>` : ''}
    <section class="panel">
      <h2>开仓明细 · ${esc(data?.channel?.name || channelList.find((c) => String(c.id) === String(state.recordsLead))?.name || '')} · ${esc(account)}</h2>
      ${summaryLine ? `<p class="hint" style="margin-block:.35rem">${summaryLine}</p>` : ''}
      ${errors.length ? `<p class="hint warn">部分账户拉取异常：${esc(errors.map((e) => `${e.account || ''} ${e.error || ''}`.trim()).join('；'))}</p>` : ''}
      <div class="table-wrap" style="margin-block-start:.6rem"><table class="records-table">
        <thead><tr>
          <th>交易日(ET)</th>
          <th>开了哪些仓</th>
          <th>开仓时间(ET)</th>
          <th>开仓张数（单张价 × 张数）</th>
          <th>开仓金额</th>
          <th>平均平仓价</th>
          <th class="wrap">平仓时间(ET) · 张数 @ 成交价</th>
          <th>盈亏金额</th>
          <th>盈亏比例</th>
        </tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table></div>
    </section>
  </div>`;
}

function viewPlans() {
  return `<div class="stack">
    <header class="page-head"><h1>订阅与返佣</h1>
      <p class="hint">先免费模拟，再选实盘方案。注册后可免费跟随一位带单员进行即时模拟。</p></header>
    <div class="grid-3">
      <section class="panel stack-sm">
        <h2>付费订阅</h2>
        <p class="plan-price">3 <small>USDT / 7 天首购</small></p>
        <p class="hint">原价 10 USDT · 每位会员首次购买 7 天方案，限一组享优惠。使用 Binance Pay 付款，每组 API 跟随一位带单员，免带单员分润。</p>
        <dl class="lead-stats"><div><dt>7 天原价</dt><dd>10 USDT</dd></div>
          <div><dt>30 天</dt><dd>20 USDT</dd></div><div><dt>1 年（365 天）</dt><dd>200 USDT</dd></div></dl>
        <a class="chip on" style="padding:.55rem 1rem;justify-self:start" href="#/leaders">前往跟单设定 →</a>
      </section>
      <section class="panel stack-sm">
        <h2>先试用即时模拟</h2>
        <p class="hint">无须付款或绑定 Binance API，使用模拟资金马上开始跟单！</p>
        <a class="chip on" style="padding:.55rem 1rem;justify-self:start" href="#/leaders">开始设定 →</a>
        <h3 style="margin-block-start:.8rem">资金与 API 安全</h3>
        <p class="hint">跟单资金留在你自己的币安账户；订阅费与跟单本金分开；API Key 与 Secret 以 AES-256-GCM 加密保存；只开放读取与合约交易，并限制来源 IP。</p>
      </section>
      <section class="panel stack-sm">
        <h2>币安返佣方案</h2>
        <p class="plan-price">30 <small>天首期</small></p>
        <p class="hint">私讯管理员，提供本站会员名称、会员 UID 与 Binance UID，待核对返佣关系后开通。每期有效成交额达标后，自动续开 30 天。</p>
        <span class="chip">联络管理员 @LTrade_Admin</span>
      </section>
    </div>
  </div>`;
}

const FAQ = [
  ['从模拟到实盘，哪一步会动到真钱？', '只想练习，留在「模拟账户」就好。付款会扣款；绑定金钥或开通方案都不会自动开始跟单。已付款却无法启用，请先联络管理员核对 API 组别。'],
  ['币安的跟单名额满了，还能跟吗？', '可以。只要带单员已收录在本站且仍有公开信号，就能透过本站跟随。你的成交价格与数量可能因市场条件和风控设定而不同。'],
  ['为什么跟单成交价会和带单员不同？', '系统收到币安公开信号后才会尝试跟单。行情变动快时，进出场价可能差得较多，部分开仓信号也可能略过。可在账户设定调整「开仓价差上限」与「伫列等待」。'],
  ['带单员绩效和参数回测有什么差别？', '带单员绩效呈现对方在币安的公开历史交易。参数回测依照账户设定重跑过去的信号。模拟账户采用设定的模拟本金，回测不会下单。'],
  ['资金放在哪里？API 要开哪些权限？', '跟单资金留在你自己的币安账户，无须转入 LTrade。请只开启读取和合约交易权限，限制来源 IP，并关闭提领与划转。可随时在币安删除这组 API Key 来撤销授权。实盘交易仍有亏损风险。'],
  ['LTrade 如何保护我的 API Key 和 Secret？', 'LTrade 使用 AES-256-GCM 加密保存 API Key 与 Secret。储存后，画面只显示 API Key 末四码，不再显示 Secret。'],
  ['可以先试用或同时跟多位带单员吗？', '注册后可免费即时模拟，无须付款或绑定 Binance API，模拟期间不会送出真实订单。开通真实跟单后，每组 API 跟随一位带单员。'],
  ['怎么收费？需要付带单员分润吗？', '每组 API 透过 Binance Pay 付款。7 天 10 USDT、30 天 20 USDT、1 年（365 天）200 USDT。每位会员首次购买 7 天方案，第一组只要 3 USDT。本站跟单免带单员分润，币安交易手续费与资金费照常结算。'],
  ['到期未续订，持仓会怎么处理？', '到期前 7 天会显示提醒。到期未续，系统会暂停跟单并以市价处理系统管理的跟单部位，手动与锁定仓位会保留。'],
];

function viewFaq() {
  return `<div class="stack">
    <header class="page-head"><h1>常见问题</h1><p class="hint">了解公开信号、实盘权限与方案续期。</p></header>
    ${FAQ.map(([q, a]) => `<details class="faq-item"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}
  </div>`;
}

function currentRoute() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, query] = raw.split('?');
  return { path: path || '/', params: new URLSearchParams(query || '') };
}

function syncNav(route) {
  const key = route.path === '/' ? 'guest' : route.path.slice(1);
  document.querySelectorAll('.site-nav a').forEach((a) => {
    if (a.dataset.route === key) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.querySelectorAll('.source-switch button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.source === state.mode));
  });
  const picker = document.getElementById('account-picker');
  const accSel = document.getElementById('global-account');
  if (picker && accSel) {
    const show = isDc() && state.accounts.length > 0;
    picker.hidden = !show;
    if (show) {
      const html = state.accounts.map((a) => `<option value="${esc(a.id)}"${a.id === state.account ? ' selected' : ''}>${esc(a.label || a.id)}</option>`).join('');
      if (accSel.innerHTML !== html) accSel.innerHTML = html;
      accSel.value = state.account;
    }
  }
  const st = document.getElementById('data-status');
  const sample = state.source === 'sample' || state.source === 'dc-sample';
  st.className = `chip ${sample ? 'warn' : 'ok'}`;
  st.querySelector('span').textContent = sample ? '样本资料' : (isDc() ? 'DC 频道' : '公开资料');
  document.getElementById('sync-time').textContent = state.lastSync ? `同步 ${fmtTime(state.lastSync)}` : '';
}

function render() {
  const route = currentRoute();
  syncNav(route);
  const main = document.getElementById('main');
  const views = {
    '/': viewGuest,
    '/overview': viewOverview,
    '/leaders': viewLeaders,
    '/signals': viewSignals,
    '/analysis': viewAnalysis,
    '/records': viewRecords,
    '/plans': viewPlans,
    '/faq': viewFaq,
  };
  const renderFn = views[route.path] || viewGuest;
  main.innerHTML = renderFn();
}

async function loadAnalysisDetail() {
  const id = state.analysisLead;
  if (!id) return;
  if (isDc()) {
    const account = state.account || '';
    if (!account) {
      state.analysisDetail = { lead: id, account: '', data: null, error: '未选择长桥模拟盘账户' };
      if (currentRoute().path === '/analysis') render();
      return;
    }
    state.loadingDetail = true;
    if (currentRoute().path === '/analysis') render();
    try {
      const data = await api(`/api/dc/account-analysis?lead=${encodeURIComponent(id)}&account=${encodeURIComponent(account)}`);
      if (state.analysisLead !== id || state.account !== account) return;
      state.analysisDetail = { lead: id, account, data };
    } catch (err) {
      if (state.analysisLead !== id || state.account !== account) return;
      state.analysisDetail = { lead: id, account, data: null, error: String(err.message || err) };
    }
    state.loadingDetail = false;
    if (currentRoute().path === '/analysis') render();
    return;
  }
  state.loadingDetail = true;
  if (currentRoute().path === '/analysis') render();
  try {
    const data = await api(`/api/lead-trades?lead=${encodeURIComponent(id)}&days=30`);
    state.analysisDetail = { lead: id, data };
  } catch { state.analysisDetail = { lead: id, data: null }; }
  state.loadingDetail = false;
  if (currentRoute().path === '/analysis') render();
}

// DC 账户维度：读取所选账户在各频道的真实成交订单（即时信号页使用）
async function loadAccountTrades() {
  if (!isDc()) { state.accountTrades = null; return; }
  const account = state.account || '';
  if (!account) {
    state.accountTrades = { account: '', data: null, channels: [] };
    if (currentRoute().path === '/signals') render();
    return;
  }
  state.accountTradesLoading = true;
  if (currentRoute().path === '/signals') render();
  try {
    const data = await api(`/api/dc/account-trades?account=${encodeURIComponent(account)}`);
    if (state.account !== account) return;
    state.accountTrades = { account, data };
  } catch (err) {
    if (state.account !== account) return;
    state.accountTrades = { account, data: null, error: String(err.message || err) };
  }
  state.accountTradesLoading = false;
  if (currentRoute().path === '/signals') render();
}

// 带单员广场（DC 模式）：读取所选长桥模拟盘账户 × 各频道的真实订单绩效（按近 30 天收益率排序）
async function loadAccountLeaders() {
  if (!isDc()) { state.accountLeaders = null; return; }
  const account = state.account || '';
  if (!account) {
    state.accountLeaders = { account: '', data: null };
    if (currentRoute().path === '/leaders') render();
    return;
  }
  try {
    // 并行取近 30 天与近 90 天两个窗口（同一接口同一算法，仅窗口不同），供 4 个排序维度共用
    const qs = `account=${encodeURIComponent(account)}`;
    const [d30, d90] = await Promise.all([
      api(`/api/dc/account-leaders?${qs}&days=30`),
      api(`/api/dc/account-leaders?${qs}&days=90`),
    ]);
    if (!isDc() || state.account !== account) return;
    state.accountLeaders = { account, data: mergeLeaderWindows(d30, d90) };
  } catch (err) {
    if (!isDc() || state.account !== account) return;
    state.accountLeaders = { account, data: null, error: String(err.message || err) };
  }
  if (currentRoute().path === '/leaders') render();
}

// 频道开仓记录：读取长桥模拟盘真实订单 + 账本归属后的开平仓明细（账户来自顶部全局下拉）
async function loadRecordsDetail() {
  const lead = state.recordsLead;
  if (!lead || !isDc()) return;
  const account = state.account || '';
  if (!account) {
    state.recordsDetail = { lead, account: '', data: null, error: '未选择长桥模拟盘账户' };
    if (currentRoute().path === '/records') render();
    return;
  }
  state.recordsLoading = true;
  if (currentRoute().path === '/records') render();
  try {
    const qs = `lead=${encodeURIComponent(lead)}&account=${encodeURIComponent(account)}`;
    const data = await api(`/api/dc/channel-records?${qs}`);
    if (state.recordsLead !== lead || state.account !== account) return;
    state.recordsDetail = { lead, account: String(data.account || account), data };
  } catch (err) {
    if (state.recordsLead !== lead || state.account !== account) return;
    state.recordsDetail = { lead, account, data: null, error: String(err.message || err) };
  }
  state.recordsLoading = false;
  if (currentRoute().path === '/records') render();
}

async function refreshRecords() {
  if (state.recordsRefreshing) return;
  state.recordsRefreshing = true;
  state.recordsNotice = '正在向长桥拉取最新模拟盘订单…';
  if (currentRoute().path === '/records') render();
  try {
    const res = await fetch('/api/dc/records-refresh', {
      method: 'POST', headers: { Accept: 'application/json' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.success) throw new Error(body.error || `HTTP ${res.status}`);
    await loadRecordsDetail();
    state.recordsNotice = body.throttled ? '刚刚已刷新，已展示最新数据' : '长桥模拟盘订单已刷新';
  } catch (err) {
    state.recordsNotice = `刷新失败：${err.message || err}`;
  }
  state.recordsRefreshing = false;
  if (currentRoute().path === '/records') render();
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.sortKey) {
      const key = btn.dataset.sortKey;
      if (!LEADER_SORT_KEYS[key]) return;
      if (state.leaderSort.key === key) state.leaderSort.dir = state.leaderSort.dir === 'desc' ? 'asc' : 'desc';
      else { state.leaderSort.key = key; state.leaderSort.dir = 'desc'; }
      persistLeaderSort();
      render();
      return;
    }
    if (btn.dataset.leaderView) {
      state.leaderSort.view = btn.dataset.leaderView === 'table' ? 'table' : 'cards';
      persistLeaderSort();
      render();
      return;
    }
    if (btn.id === 'leader-sort-dir') {
      state.leaderSort.dir = state.leaderSort.dir === 'desc' ? 'asc' : 'desc';
      persistLeaderSort();
      render();
      return;
    }
    if (btn.dataset.source) {
      if (state.mode === btn.dataset.source) return;
      state.mode = btn.dataset.source;
      try { localStorage.setItem('ltrade.source', state.mode); } catch { /* ignore */ }
      state.perf.clear();
      state.analysisDetail = null;
      state.analysisLead = '';
      state.recordsDetail = null;
      state.recordsLead = '';
      state.recordsNotice = '';
      state.signalLead = 'all';
      state.holdingFilter.clear();
      state.search = '';
      state.dcSignals = null;
      state.accountTrades = null;
      state.accountLeaders = null;
      loadCore().then(() => {
        render();
        if (currentRoute().path === '/analysis') loadAnalysisDetail();
        if (currentRoute().path === '/records') loadRecordsDetail();
        if (currentRoute().path === '/signals' && isDc()) loadAccountTrades();
      }).catch(() => { render(); });
      return;
    }
    if (btn.dataset.nav) { location.hash = btn.dataset.nav; return; }
    if (btn.dataset.holding) {
      const k = btn.dataset.holding;
      if (state.holdingFilter.has(k)) state.holdingFilter.delete(k); else state.holdingFilter.add(k);
      render();
      return;
    }
    if (btn.id === 'clear-filters') { state.search = ''; state.holdingFilter.clear(); render(); return; }
    if (btn.id === 'refresh-signals') {
      if (isDc()) { loadCore().then(() => loadAccountTrades()).catch(() => {}); }
      else loadCore().then(render).catch(() => {});
      return;
    }
    if (btn.id === 'records-refresh') { refreshRecords(); }
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'lead-search') {
      state.search = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById('lead-search');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'global-account') {
      const val = e.target.value || '';
      if (!val || val === state.account) return;
      state.account = val;
      try { localStorage.setItem('ltrade.account', val); } catch { /* ignore */ }
      state.analysisDetail = null;
      state.recordsDetail = null;
      state.accountTrades = null;
      state.accountLeaders = null;
      state.loadingDetail = false;
      render();
      const path = currentRoute().path;
      if (path === '/leaders') loadAccountLeaders();
      if (path === '/analysis') loadAnalysisDetail();
      if (path === '/records') loadRecordsDetail();
      if (path === '/signals') loadAccountTrades();
      return;
    }
    if (e.target.id === 'signal-lead') { state.signalLead = e.target.value; render(); }
    if (e.target.id === 'analysis-lead') { state.analysisLead = e.target.value; loadAnalysisDetail(); }
    if (e.target.id === 'records-lead') {
      state.recordsLead = e.target.value;
      state.recordsNotice = '';
      loadRecordsDetail();
    }
  });
  window.addEventListener('hashchange', () => {
    const { path, params } = currentRoute();
    if (params.has('account')) {
      const acc = params.get('account') || '';
      if (acc && (!state.accounts.length || state.accounts.some((a) => a.id === acc))) {
        state.account = acc;
        try { localStorage.setItem('ltrade.account', acc); } catch { /* ignore */ }
      }
    }
    if (params.has('lead')) {
      if (path === '/analysis') state.analysisLead = params.get('lead');
      if (path === '/signals') state.signalLead = params.get('lead');
      if (path === '/records') state.recordsLead = params.get('lead');
    }
    render();
    if (path === '/analysis') {
      const wantAccount = isDc() ? String(state.account || '') : '';
      const has = state.analysisDetail && String(state.analysisDetail.lead) === String(state.analysisLead)
        && String(state.analysisDetail.account || '') === wantAccount;
      if (!has) loadAnalysisDetail();
    }
    if (path === '/records' && isDc() && (!state.recordsDetail
        || String(state.recordsDetail.lead) !== String(state.recordsLead)
        || String(state.recordsDetail.account || '') !== String(state.account || ''))) {
      loadRecordsDetail();
    }
    if (path === '/signals' && isDc() && (!state.accountTrades
        || String(state.accountTrades.account || '') !== String(state.account || ''))) {
      loadAccountTrades();
    }
    if (path === '/leaders' && isDc() && (!state.accountLeaders
        || String(state.accountLeaders.account || '') !== String(state.account || ''))) {
      loadAccountLeaders();
    }
  });
}

async function start() {
  bindEvents();
  try {
    const initRoute = currentRoute();
    if (initRoute.params.has('account')) {
      const acc = initRoute.params.get('account') || '';
      if (acc) {
        state.account = acc;
        try { localStorage.setItem('ltrade.account', acc); } catch { /* ignore */ }
      }
    }
    if (initRoute.path === '/records' && initRoute.params.has('lead')) state.recordsLead = initRoute.params.get('lead') || '';
    await loadCore();
    render();
    if (currentRoute().path === '/analysis') loadAnalysisDetail();
    if (currentRoute().path === '/records') loadRecordsDetail();
    if (currentRoute().path === '/signals' && isDc()) loadAccountTrades();
    setInterval(async () => {
      try {
        await loadCore();
        render();
        if (currentRoute().path === '/signals' && isDc()) loadAccountTrades();
      } catch { /* 保留上次资料 */ }
    }, 30000);
  } catch (err) {
    document.getElementById('main').innerHTML = `<section class="panel"><h1>载入失败</h1>
      <p class="hint">无法读取公开资料：${esc(err.message || err)}</p></section>`;
  }
}

start();
