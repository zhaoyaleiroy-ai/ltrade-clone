// LTrade Clone — 独立实现的 Hash 路由 SPA
// 仅读取同源代理的公开只读接口，按目标站页面的结构、术语与交互口径展示。

const SAMPLE = {
  '/api/snapshot': './data/sample/snapshot.json',
  '/api/demo/overview': './data/sample/demo-overview.json',
  '/api/demo/points': './data/sample/demo-points.json',
  '/api/lead-trades': './data/sample/lead-trades.json',
  '/api/lead-performance': './data/sample/lead-performance.json',
  '/api/lead-activity': './data/sample/lead-activity.json',
};

const state = {
  snapshot: null,
  demoOverview: null,
  demoPoints: null,
  perf: new Map(),
  search: '',
  holdingFilter: new Set(), // key: SYMBOL:LONG|SHORT
  signalLead: 'all',
  analysisLead: '',
  analysisDetail: null,
  loadingDetail: false,
  lastSync: 0,
  source: 'upstream',
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const fmtNum = (v, d = 2) => Number.isFinite(Number(v))
  ? Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
  : '—';
const fmtInt = (v) => Number.isFinite(Number(v)) ? Math.round(Number(v)).toLocaleString('en-US') : '—';
const fmtPct = (v, d = 2) => Number.isFinite(Number(v))
  ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : '—';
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
const pnlClass = (v) => Number(v) > 0 ? 'gain' : Number(v) < 0 ? 'loss' : '';
const sideClass = (s) => String(s).toLowerCase() === 'short' ? 'short' : 'long';
const actionLabel = (a) => ({ BUY: 'Buy', SELL: 'Sell' }[a] || a || '—');

async function api(path) {
  let res;
  try {
    res = await fetch(path, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.source = res.headers.get('X-Data-Source') || 'upstream';
    return await res.json();
  } catch (err) {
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
  const rows = [];
  for (const lead of state.snapshot?.leads || []) {
    for (const t of lead.recent || []) {
      rows.push({ ...t, leadId: lead.id, leadName: lead.name });
    }
  }
  return rows.sort((a, b) => Number(b.time) - Number(a.time));
}

async function loadCore() {
  const [snapshot, demoOverview, demoPoints] = await Promise.all([
    api('/api/snapshot'), api('/api/demo/overview'), api('/api/demo/points'),
  ]);
  state.snapshot = snapshot;
  state.demoOverview = demoOverview;
  state.demoPoints = demoPoints;
  state.lastSync = Date.now();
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
  if (arr.length < 2) return `<span class="hint">資料不足</span>`;
  const ys = arr.map((p) => Number(p[1]));
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const span = hi - lo || 1;
  const x = (i) => pad + (i / (arr.length - 1)) * (width - 2 * pad);
  const y = (v) => height - pad - ((Number(v) - lo) / span) * (height - 2 * pad);
  const d = arr.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const area = fill ? `<path d="${d} L${x(arr.length - 1).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z" fill="${color}" opacity=".12"/>` : '';
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="權益走勢">
    <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="#343d32"/>
    ${area}<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
  </svg>`;
}

function leadCard(lead) {
  const pnl = holdingsPnl(lead);
  const perf = state.perf.get(String(lead.id));
  const roi30 = perf?.roi;
  const est = estimate72hRoi(lead);
  const tone = (est ?? 0) > 0 ? 'ok' : '';
  const monogram = Array.from(lead.name || '?')[0] || '?';
  const holdings = lead.holdings || [];
  const syms = holdings.map((h) => {
    const s = String(h.side || '').toUpperCase();
    const key = `${h.symbol}:${s}`;
    return `<li><button type="button" class="pos-tag ${sideClass(s)}" data-holding="${esc(key)}"
      aria-pressed="${state.holdingFilter.has(key)}" title="篩選同方向持倉">
      <span>${s === 'SHORT' ? '↓' : '↑'}</span><span>${esc(coinOf(h.symbol))}</span>
      <span class="pos-side">${s === 'SHORT' ? '空' : '多'}</span></button></li>`;
  }).join('');
  const trend = perf?.points?.length
    ? `<figure class="lead-trend">${svgLine(perf.points.map((p) => [p[0], p[1]]), { color: (perf.pnl ?? 0) >= 0 ? '#82d8b8' : '#f17b83' })}
        <figcaption>近 30 天收益率</figcaption></figure>`
    : '';
  return `<article class="lead-card" data-tone="${tone}">
    <header>
      <span class="lead-monogram" aria-hidden="true">${esc(monogram)}</span>
      <div>
        <div class="row" style="gap:.35rem"><h2>${esc(lead.name)}</h2>
          ${lead.portfolioType === 'PUBLIC' ? '<span class="chip">公開</span>' : ''}</div>
        <p class="lead-card-id">ID ${esc(lead.id)}</p>
        <span class="chip lead-status ok"><i class="status-dot"></i><span>${lead.error ? '同步異常' : '同步正常'}</span></span>
      </div>
    </header>
    <div>
      <div class="lead-performance">
        <dl class="lead-open">
          <div><dt>持倉損益（USDT）</dt><dd class="${pnlClass(pnl)}">${pnl >= 0 ? '+' : ''}${fmtNum(pnl)}</dd></div>
          <div><dt>近 30 天收益率</dt><dd class="${pnlClass(roi30)}">${fmtPct(roi30)}</dd></div>
          <div><dt>近 72 小時估算</dt><dd class="${pnlClass(est)}">${fmtPct(est)}</dd></div>
        </dl>
        ${trend}
      </div>
      <dl class="lead-stats" style="margin-block-start:.45rem">
        <div><dt>帶單餘額（USDT）</dt><dd>${fmtCompact(lead.balance)}</dd></div>
        <div><dt>勝率</dt><dd>${Number.isFinite(perf?.winRate) ? fmtPct(perf.winRate, 1) : '—'}</dd></div>
        <div><dt>最大回撤</dt><dd class="loss">${Number.isFinite(perf?.drawdown) ? fmtPct(perf.drawdown, 1) : '—'}</dd></div>
      </dl>
      <dl class="lead-meta">
        <div><dt>同步</dt><dd>${fmtTime(lead.up)}</dd></div>
      </dl>
      <div>
        <h3>目前持倉</h3>
        ${holdings.length ? `<ul class="lead-symbols">${syms}</ul>` : '<p class="hint">目前空倉</p>'}
      </div>
    </div>
    <footer class="lead-card-actions">
      <a class="lead-cta" href="#/analysis?lead=${encodeURIComponent(lead.id)}">查看分析 →</a>
      <a class="lead-cta" href="#/signals?lead=${encodeURIComponent(lead.id)}">查看訊號 →</a>
    </footer>
  </article>`;
}

function signalItem(s, showLead = true) {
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
        ${Number.isFinite(Number(s.qty)) ? ` · 數量 ${fmtNum(s.qty, 4)}` : ''}</div>
    </div>
    <div class="signal-price">${fmtNum(s.price, 4)}<div class="signal-meta">USDT</div></div>
  </div>`;
}

function demoLedger() {
  const acc = (state.demoOverview?.accounts || [])[0];
  const points = (state.demoPoints?.accounts || [])[0]?.points || [];
  const paper = acc?.paper || {};
  return `<section class="panel ledger-card">
    <div class="row-between"><h2>模擬帳本</h2><span class="chip">示意資料</span></div>
    <dl class="ledger-metric"><dt>模擬權益</dt>
      <dd class="${pnlClass((paper.equity || 0) - (paper.capital || 0))}">${fmtNum(paper.equity)} <small>USDT</small></dd></dl>
    <dl class="ledger-metric"><dt>起始本金</dt><dd>${fmtNum(paper.capital)}</dd></dl>
    <div>${svgLine(points.map((p) => [p[0], p[1]]), { color: '#d2f779' })}</div>
    <p class="hint">模擬權益走勢示意 · 僅供查看</p>
  </section>`;
}

function viewGuest() {
  const signals = allSignals().slice(0, 5);
  return `<div class="stack" style="gap:2rem">
    <section class="landing-hero">
      <div class="hero-copy">
        <p class="product-kicker">幣安 USDⓈ-M 永續合約跟單</p>
        <h1><span>看懂訊號。</span><span>先用模擬跟一遍。</span></h1>
        <p class="hero-intro">選一位帶單員，用模擬資金即時跟單。追蹤即時訊號，緊跟每一筆新訊號。</p>
        <div class="row hero-actions">
          <a class="chip on" style="padding:.65rem 1.1rem;font-size:.9rem" href="#/leaders">免費開始模擬 ↗</a>
          <button type="button" data-nav="#/signals">查看公開訊號</button>
        </div>
        <p class="hint" style="margin-block-start:.8rem">免登入・僅供查看 · 免費模擬無須付款或綁定 Binance API。</p>
      </div>
      ${demoLedger()}
    </section>
    <section class="panel">
      <div class="row-between" style="margin-block-end:.8rem"><h2>最新公開訊號</h2>
        <a href="#/signals">查看所有即時訊號 →</a></div>
      <div class="signal-list">${signals.map((s) => signalItem(s)).join('') || '<p class="hint">正在讀取公開訊號…</p>'}</div>
    </section>
    <section class="grid-4">
      <div class="panel feature-card"><span class="feature-icon">◉</span><h3>挑選帶單員</h3>
        <p>查看報酬、回撤、勝率和公開成交，再選擇你想跟的策略。</p><a href="#/leaders">瀏覽帶單員 →</a></div>
      <div class="panel feature-card"><span class="feature-icon">⇄</span><h3>跑回測，再即時模擬</h3>
        <p>用自己的策略參數重跑歷史訊號，再用免費帳本觀察新訊號的模擬成交。</p></div>
      <div class="panel feature-card"><span class="feature-icon">▥</span><h3>準備好再開通實盤</h3>
        <p>完成方案與 Binance API 綁定後，由你手動啟用。跟單資金留在你自己的幣安帳戶。</p></div>
      <div class="panel feature-card"><span class="feature-icon">≋</span><h3>用自己的規則管理進出場</h3>
        <p>開倉價差、自訂止盈止損、移動止損與保本，依固定百分比或 ATR 波動倍數設定。</p></div>
    </section>
    <section class="panel row-between">
      <div><h2>實盤方案</h2><p class="hint">7 天首購 <s>10 USDT</s> <strong class="accent">3 USDT</strong> · 每位會員限一組享首購優惠</p></div>
      <a href="#/plans" class="chip on" style="padding:.55rem 1rem">比較方案 →</a>
    </section>
  </div>`;
}

function viewOverview() {
  const leads = [...(state.snapshot?.leads || [])].sort((a, b) => (estimate72hRoi(b) ?? -9) - (estimate72hRoi(a) ?? -9));
  const signals = allSignals().slice(0, 10);
  const totalHoldings = leads.reduce((s, l) => s + (l.holdings?.length || 0), 0);
  return `<div class="stack" style="gap:1.25rem">
    <header class="page-head"><h1>總覽</h1>
      <p class="hint">公開帶單員資料、模擬帳本與最新開平倉動態 · 時間依裝置時區顯示。</p></header>
    <div class="grid-3">
      ${demoLedger()}
      <section class="panel">
        <h2>帶單員概況</h2>
        <dl class="kpi-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">
          <div class="kpi"><dt>收錄帶單員</dt><dd>${fmtInt(leads.length)}</dd></div>
          <div class="kpi"><dt>目前持倉數</dt><dd>${fmtInt(totalHoldings)}</dd></div>
          <div class="kpi"><dt>近 72 小時成交</dt><dd>${fmtInt(leads.reduce((s, l) => s + (l.recentRealized?.length || 0), 0))}</dd></div>
          <div class="kpi"><dt>公開訊號</dt><dd>${fmtInt(allSignals().length)}</dd></div>
        </dl>
        <p class="hint" style="margin-block-start:.8rem">持倉損益依目前標記價估算，未扣手續費及資金費。</p>
      </section>
      <section class="panel">
        <div class="row-between" style="margin-block-end:.6rem"><h2>最新公開訊號</h2><a href="#/signals">全部 →</a></div>
        <div class="signal-list">${signals.slice(0, 4).map((s) => signalItem(s)).join('')}</div>
      </section>
    </div>
    <section class="panel">
      <div class="row-between" style="margin-block-end:.8rem"><h2>帶單員速覽</h2><a href="#/leaders">前往帶單員廣場 →</a></div>
      <div class="lead-grid">${leads.slice(0, 6).map(leadCard).join('')}</div>
    </section>
  </div>`;
}

function viewLeaders() {
  const all = state.snapshot?.leads || [];
  const filterKeys = new Map();
  for (const l of all) for (const h of l.holdings || []) {
    const key = `${h.symbol}:${String(h.side || '').toUpperCase()}`;
    if (!filterKeys.has(key)) filterKeys.set(key, { key, symbol: h.symbol, side: h.side });
  }
  const q = state.search.trim().toLowerCase();
  const filtered = all.filter((l) => {
    if (q && !String(l.name).toLowerCase().includes(q) && !String(l.id).includes(q)) return false;
    if (state.holdingFilter.size) {
      const keys = new Set((l.holdings || []).map((h) => `${h.symbol}:${String(h.side || '').toUpperCase()}`));
      for (const k of state.holdingFilter) if (!keys.has(k)) return false;
    }
    return true;
  }).sort((a, b) => (estimate72hRoi(b) ?? -9) - (estimate72hRoi(a) ?? -9));
  const chips = [...filterKeys.values()].slice(0, 24).map((f) => `<button type="button"
    data-holding="${esc(f.key)}" aria-pressed="${state.holdingFilter.has(f.key)}">
    ${esc(coinOf(f.symbol))} · ${f.side === 'SHORT' ? '空' : '多'}</button>`).join('');
  return `<div class="stack">
    <header class="page-head"><h1>帶單員廣場</h1>
      <p class="hint">依近 72 小時估算收益率由高到低排序，資料不足或過期者列於組末。持倉損益依目前標記價估算。</p></header>
    <div class="filter-bar">
      <input type="search" id="lead-search" placeholder="搜尋帶單員" value="${esc(state.search)}" aria-label="搜尋帶單員">
      <span class="hint">依目前持倉篩選（可複選）</span>
      <button type="button" class="secondary" id="clear-filters">清除篩選</button>
    </div>
    <div class="filter-chips">${chips}</div>
    <p class="hint">共 ${filtered.length} / ${all.length} 位帶單員</p>
    <div class="lead-grid">${filtered.map(leadCard).join('') || '<p class="hint">沒有符合條件的帶單員。</p>'}</div>
  </div>`;
}

function viewSignals() {
  let rows = allSignals();
  if (state.signalLead !== 'all') rows = rows.filter((r) => String(r.leadId) === String(state.signalLead));
  const options = (state.snapshot?.leads || []).map((l) => `<option value="${esc(l.id)}"
    ${String(state.signalLead) === String(l.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  return `<div class="stack">
    <header class="page-head"><h1>即時訊號</h1>
      <p class="hint">接收所有收錄帶單員的新訊號 · 每 30 秒自動更新 · 時間依裝置時區顯示。</p></header>
    <div class="filter-bar">
      <label class="hint" for="signal-lead">帶單員</label>
      <select id="signal-lead"><option value="all" ${state.signalLead === 'all' ? 'selected' : ''}>全部帶單員</option>${options}</select>
      <button type="button" id="refresh-signals">重新整理</button>
      <span class="hint">共 ${rows.length} 筆</span>
    </div>
    <section class="panel"><h2>最新開平倉動態</h2>
      <div class="signal-list">${rows.slice(0, 120).map((s) => signalItem(s)).join('') || '<p class="hint">暫無訊號</p>'}</div>
    </section>
  </div>`;
}

function viewAnalysis() {
  const lead = leadById(state.analysisLead);
  if (!lead) return `<section class="panel"><h1>帶單員分析</h1><p class="hint">目前沒有帶單員可查看。</p></section>`;
  const perf = state.perf.get(String(lead.id));
  const detail = String(state.analysisDetail?.lead) === String(lead.id) ? state.analysisDetail.data : null;
  const options = (state.snapshot?.leads || []).map((l) => `<option value="${esc(l.id)}"
    ${String(l.id) === String(lead.id) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  const pnl = holdingsPnl(lead);
  const holdings = lead.holdings || [];
  const holdingsTable = holdings.length ? `<div class="table-wrap"><table>
    <thead><tr><th>合約</th><th>方向</th><th>數量</th><th>開倉均價</th><th>標記價</th><th>持倉損益（USDT）</th></tr></thead>
    <tbody>${holdings.map((h) => {
      const dir = String(h.side).toUpperCase() === 'SHORT' ? -1 : 1;
      const hp = (Number(h.mark) - Number(h.entry)) * Number(h.qty) * dir;
      return `<tr><td class="sym">${esc(h.symbol)}</td><td><span class="tag ${sideClass(h.side)}">${esc(h.side)}</span></td>
        <td>${fmtNum(h.qty, 4)}</td><td>${fmtNum(h.entry, 4)}</td><td>${fmtNum(h.mark, 4)}</td>
        <td class="${pnlClass(hp)}">${hp >= 0 ? '+' : ''}${fmtNum(hp)}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<p class="hint">目前空倉</p>';
  const perfPoints = perf?.points?.map((p) => [p[0], p[1] * 100]) || [];
  const realizedRows = (lead.recentRealized || []).slice(0, 20);
  const recentRows = (lead.recent || []).slice(0, 20);
  const rounds = detail?.rounds || [];
  const actionCounts = { 開倉: 0, 加倉: 0, 減倉: 0, 平倉: 0 };
  for (const r of detail?.rows || []) if (actionCounts[r.action] != null) actionCounts[r.action]++;
  return `<div class="stack">
    <header class="page-head"><h1>帶單員分析</h1>
      <p class="hint">依帶單員查看持倉、成交、損益和歷史績效。時間依裝置時區顯示。</p></header>
    <div class="filter-bar">
      <label class="hint" for="analysis-lead">帶單員</label>
      <select id="analysis-lead">${options}</select>
      <span class="hint">同步 ${fmtTime(lead.up)}</span>
      ${state.loadingDetail ? '<span class="chip warn">讀取成交明细…</span>' : ''}
    </div>
    <section class="panel">
      <h2>核心績效</h2>
      <p class="hint">帶單員原始統計 · 幣安公開歷史倉位 · 近期收益率與回撤</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        <div class="kpi"><dt>近 30 天收益率</dt><dd class="${pnlClass(perf?.roi)}">${fmtPct(perf?.roi)}</dd></div>
        <div class="kpi"><dt>盈虧（USDT）</dt><dd class="${pnlClass(perf?.pnl)}">${fmtNum(perf?.pnl)}</dd></div>
        <div class="kpi"><dt>勝率</dt><dd>${fmtPct(perf?.winRate, 1)}</dd></div>
        <div class="kpi"><dt>最大回撤</dt><dd class="loss">${fmtPct(perf?.drawdown, 1)}</dd></div>
      </dl>
      <h3>權益走勢 · %</h3>
      <div class="chart-box" style="margin-block-start:.5rem">${svgLine(perfPoints, { color: (perf?.pnl ?? 0) >= 0 ? '#82d8b8' : '#f17b83', height: 180 })}</div>
    </section>
    <section class="panel">
      <h2>依公開成交推算的持倉</h2>
      <p class="hint">目前持倉損益合計 <strong class="${pnlClass(pnl)}">${pnl >= 0 ? '+' : ''}${fmtNum(pnl)} USDT</strong></p>
      <div style="margin-block-start:.6rem">${holdingsTable}</div>
    </section>
    <section class="grid-2">
      <div class="panel">
        <h2>最近已實現損益</h2>
        <p class="hint">顯示紀錄合計 · USDT · 最多顯示 20 筆幣安公開的 USDT 合約減倉、平倉損益，未扣手續費及資金費。</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead><tr><th>時間</th><th>合約</th><th>方向</th><th>已實現損益</th></tr></thead>
          <tbody>${realizedRows.map((r) => `<tr><td>${fmtTime(r.time)}</td><td class="sym">${esc(r.symbol)}</td>
            <td><span class="tag ${sideClass(r.positionSide)}">${esc(r.positionSide)}</span></td>
            <td class="${pnlClass(r.pnl)}">${Number(r.pnl) >= 0 ? '+' : ''}${fmtNum(r.pnl)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
      <div class="panel">
        <h2>最近成交訊號</h2>
        <p class="hint">原因顯示公開委託類型。成交損益來自幣安公開紀錄，未扣手續費及資金費。</p>
        <div class="table-wrap" style="margin-block-start:.6rem"><table>
          <thead><tr><th>時間</th><th>合約</th><th>買賣</th><th>價格</th><th>數量</th></tr></thead>
          <tbody>${recentRows.map((r) => `<tr><td>${fmtTime(r.time)}</td><td class="sym">${esc(r.symbol)}</td>
            <td><span class="tag ${sideClass(r.positionSide)}">${actionLabel(r.side)}</span></td>
            <td>${fmtNum(r.price, 4)}</td><td>${fmtNum(r.qty, 4)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
    </section>
    <section class="panel">
      <h2>交易行為 · 開倉、加倉、減倉、平倉</h2>
      <p class="hint">依公開成交推算的最近 30 天動作分佈與已平倉回合</p>
      <dl class="kpi-grid" style="margin-block:.8rem">
        ${Object.entries(actionCounts).map(([k, v]) => `<div class="kpi"><dt>${k}</dt><dd>${detail ? fmtInt(v) : '—'}</dd></div>`).join('')}
        <div class="kpi"><dt>已平倉回合</dt><dd>${detail ? fmtInt(rounds.length) : '—'}</dd></div>
      </dl>
      ${rounds.length ? `<div class="table-wrap"><table>
        <thead><tr><th>合約</th><th>方向</th><th>開倉</th><th>平倉</th><th>名目價值</th><th>已實現損益</th></tr></thead>
        <tbody>${rounds.slice(0, 20).map((r) => `<tr><td class="sym">${esc(r.symbol)}</td>
          <td><span class="tag ${sideClass(r.side)}">${esc(r.side)}</span></td>
          <td>${fmtNum(r.entry, 4)}</td><td>${fmtNum(r.exit, 4)}</td><td>${fmtCompact(r.cost)}</td>
          <td class="${pnlClass(r.realized)}">${Number(r.realized) >= 0 ? '+' : ''}${fmtNum(r.realized)}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="hint">載入成交明細中…</p>'}
    </section>
  </div>`;
}

function viewPlans() {
  return `<div class="stack">
    <header class="page-head"><h1>訂閱與返佣</h1>
      <p class="hint">先免費模擬，再選實盤方案。註冊後可免費跟隨一位帶單員進行即時模擬。</p></header>
    <div class="grid-3">
      <section class="panel stack-sm">
        <h2>付費訂閱</h2>
        <p class="plan-price">3 <small>USDT / 7 天首購</small></p>
        <p class="hint">原價 10 USDT · 每位會員首次購買 7 天方案，限一組享優惠。使用 Binance Pay 付款，每組 API 跟隨一位帶單員，免帶單員分潤。</p>
        <dl class="lead-stats"><div><dt>7 天原價</dt><dd>10 USDT</dd></div>
          <div><dt>30 天</dt><dd>20 USDT</dd></div><div><dt>1 年（365 天）</dt><dd>200 USDT</dd></div></dl>
        <a class="chip on" style="padding:.55rem 1rem;justify-self:start" href="#/leaders">前往跟單設定 →</a>
      </section>
      <section class="panel stack-sm">
        <h2>先試用即時模擬</h2>
        <p class="hint">無須付款或綁定 Binance API，使用模擬資金馬上開始跟單！</p>
        <a class="chip on" style="padding:.55rem 1rem;justify-self:start" href="#/leaders">開始設定 →</a>
        <h3 style="margin-block-start:.8rem">資金與 API 安全</h3>
        <p class="hint">跟單資金留在你自己的幣安帳戶；訂閱費與跟單本金分開；API Key 與 Secret 以 AES-256-GCM 加密保存；只開放讀取與合約交易，並限制來源 IP。</p>
      </section>
      <section class="panel stack-sm">
        <h2>幣安返佣方案</h2>
        <p class="plan-price">30 <small>天首期</small></p>
        <p class="hint">私訊管理員，提供本站會員名稱、會員 UID 與 Binance UID，待核對返佣關係後開通。每期有效成交額達標後，自動續開 30 天。</p>
        <span class="chip">聯絡管理員 @LTrade_Admin</span>
      </section>
    </div>
  </div>`;
}

const FAQ = [
  ['從模擬到實盤，哪一步會動到真錢？', '只想練習，留在「模擬帳戶」就好。付款會扣款；綁定金鑰或開通方案都不會自動開始跟單。已付款卻無法啟用，請先聯絡管理員核對 API 組別。'],
  ['幣安的跟單名額滿了，還能跟嗎？', '可以。只要帶單員已收錄在本站且仍有公開訊號，就能透過本站跟隨。你的成交價格與數量可能因市場條件和風控設定而不同。'],
  ['為什麼跟單成交價會和帶單員不同？', '系統收到幣安公開訊號後才會嘗試跟單。行情變動快時，進出場價可能差得較多，部分開倉訊號也可能略過。可在帳戶設定調整「開倉價差上限」與「佇列等待」。'],
  ['帶單員績效和參數回測有什麼差別？', '帶單員績效呈現對方在幣安的公開歷史交易。參數回測依照帳戶設定重跑過去的訊號。模擬帳戶採用設定的模擬本金，回測不會下單。'],
  ['資金放在哪裡？API 要開哪些權限？', '跟單資金留在你自己的幣安帳戶，無須轉入 LTrade。請只開啟讀取和合約交易權限，限制來源 IP，並關閉提領與劃轉。可隨時在幣安刪除這組 API Key 來撤銷授權。實盤交易仍有虧損風險。'],
  ['LTrade 如何保護我的 API Key 和 Secret？', 'LTrade 使用 AES-256-GCM 加密保存 API Key 與 Secret。儲存後，畫面只顯示 API Key 末四碼，不再顯示 Secret。'],
  ['可以先試用或同時跟多位帶單員嗎？', '註冊後可免費即時模擬，無須付款或綁定 Binance API，模擬期間不會送出真實訂單。開通真實跟單後，每組 API 跟隨一位帶單員。'],
  ['怎麼收費？需要付帶單員分潤嗎？', '每組 API 透過 Binance Pay 付款。7 天 10 USDT、30 天 20 USDT、1 年（365 天）200 USDT。每位會員首次購買 7 天方案，第一組只要 3 USDT。本站跟單免帶單員分潤，幣安交易手續費與資金費照常結算。'],
  ['到期未續訂，持倉會怎麼處理？', '到期前 7 天會顯示提醒。到期未續，系統會暫停跟單並以市價處理系統管理的跟單部位，手動與鎖定倉位會保留。'],
];

function viewFaq() {
  return `<div class="stack">
    <header class="page-head"><h1>常見問題</h1><p class="hint">了解公開訊號、實盤權限與方案續期。</p></header>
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
  const st = document.getElementById('data-status');
  st.className = `chip ${state.source === 'sample' ? 'warn' : 'ok'}`;
  st.querySelector('span').textContent = state.source === 'sample' ? '樣本資料' : '公開資料';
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
    '/plans': viewPlans,
    '/faq': viewFaq,
  };
  const renderFn = views[route.path] || viewGuest;
  main.innerHTML = renderFn();
}

async function loadAnalysisDetail() {
  const id = state.analysisLead;
  if (!id) return;
  state.loadingDetail = true;
  if (currentRoute().path === '/analysis') render();
  try {
    const data = await api(`/api/lead-trades?lead=${encodeURIComponent(id)}&days=30`);
    state.analysisDetail = { lead: id, data };
  } catch { state.analysisDetail = { lead: id, data: null }; }
  state.loadingDetail = false;
  if (currentRoute().path === '/analysis') render();
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.nav) { location.hash = btn.dataset.nav; return; }
    if (btn.dataset.holding) {
      const k = btn.dataset.holding;
      if (state.holdingFilter.has(k)) state.holdingFilter.delete(k); else state.holdingFilter.add(k);
      render();
      return;
    }
    if (btn.id === 'clear-filters') { state.search = ''; state.holdingFilter.clear(); render(); return; }
    if (btn.id === 'refresh-signals') { loadCore().then(render).catch(() => {}); }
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
    if (e.target.id === 'signal-lead') { state.signalLead = e.target.value; render(); }
    if (e.target.id === 'analysis-lead') { state.analysisLead = e.target.value; loadAnalysisDetail(); }
  });
  window.addEventListener('hashchange', () => {
    const { path, params } = currentRoute();
    if (params.has('lead')) {
      if (path === '/analysis') state.analysisLead = params.get('lead');
      if (path === '/signals') state.signalLead = params.get('lead');
    }
    render();
    if (path === '/analysis' && (!state.analysisDetail || String(state.analysisDetail.lead) !== String(state.analysisLead))) {
      loadAnalysisDetail();
    }
  });
}

async function start() {
  bindEvents();
  try {
    await loadCore();
    render();
    if (currentRoute().path === '/analysis') loadAnalysisDetail();
    setInterval(async () => {
      try { await loadCore(); render(); } catch { /* 保留上次資料 */ }
    }, 30000);
  } catch (err) {
    document.getElementById('main').innerHTML = `<section class="panel"><h1>載入失敗</h1>
      <p class="hint">無法讀取公開資料：${esc(err.message || err)}</p></section>`;
  }
}

start();
