// 独立静态服务 + 公开只读接口同源代理
// 只转发目标站白名单内的免登录公开接口，带缓存与请求合并，不转发任何鉴权信息。
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM = 'https://ltrade.letsacme.net';
const UPSTREAM_TIMEOUT_MS = 12000;
const CACHE_TTL_MS = 20000;
// 离线模式（LTRADE_OFFLINE=1）：不发上游请求，直接回退样本数据，供单元测试/离线演示使用
const OFFLINE = process.env.LTRADE_OFFLINE === '1';

// 只暴露公开只读接口（与 README 接口表一致）
const PUBLIC_ENDPOINTS = new Set([
  '/api/snapshot',
  '/api/lead-trades',
  '/api/lead-performance',
  '/api/lead-activity',
  '/api/demo/overview',
  '/api/demo/points',
]);

const SAMPLE_FILES = {
  '/api/snapshot': 'snapshot.json',
  '/api/demo/overview': 'demo-overview.json',
  '/api/demo/points': 'demo-points.json',
  '/api/lead-trades': 'lead-trades.json',
  '/api/lead-performance': 'lead-performance.json',
  '/api/lead-activity': 'lead-activity.json',
};

// DC forward 频道数据源：服务器上由 dc_forward_sync.py 定时产出到 shared 目录；
// 本地/离线场景回退到随仓库提交的样本 data/dc/leads.json。
const DC_LIVE_FILE = process.env.DC_DATA_FILE || '/opt/ltrade-clone/shared/dc-leads.json';
const DC_SAMPLE_FILE = path.join(ROOT, 'data', 'dc', 'leads.json');
let dcCache = { file: '', mtimeMs: 0, data: null, source: '' };

// 频道开仓记录看板：长桥模拟盘真实订单（scripts/longbridge_records_sync.py 产出）。
// 页面展示数据表头与「期权跟单频道开仓明细」Excel 完全一致；数据按频道 × 账户分组。
const LB_RECORDS_FILE = process.env.LB_RECORDS_FILE || '/opt/ltrade-clone/shared/lb-records.json';
const LB_RECORDS_SAMPLE = path.join(ROOT, 'data', 'dc', 'records-sample.json');
const LB_SYNC_PYTHON = process.env.LB_SYNC_PYTHON || '/opt/dc-forwarder/.venv/bin/python';
const LB_SYNC_SCRIPT = process.env.LB_SYNC_SCRIPT || path.join(ROOT, 'scripts', 'longbridge_records_sync.py');
const LB_DC_ROOT = process.env.LB_DC_ROOT || '/opt/dc-forwarder';
const LB_SYNC_DAYS = Number(process.env.LB_SYNC_DAYS || 90);
const LB_SYNC_TIMEOUT_MS = Number(process.env.LB_SYNC_TIMEOUT_MS || 120000);
const LB_SYNC_COOLDOWN_MS = Number(process.env.LB_SYNC_COOLDOWN_MS || 10000);
let lbCache = { file: '', mtimeMs: 0, data: null, source: '' };
let refreshInFlight = null;
let lastRefreshAt = 0;

async function loadRecordsDataset() {
  const candidates = [
    { file: LB_RECORDS_FILE, source: 'longbridge-live' },
    { file: LB_RECORDS_SAMPLE, source: 'dc-sample' },
  ];
  for (const { file, source } of candidates) {
    try {
      const st = await fs.stat(file);
      if (lbCache.file === file && lbCache.mtimeMs === st.mtimeMs && lbCache.data) return lbCache;
      const raw = await fs.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      lbCache = { file, mtimeMs: st.mtimeMs, data, source };
      return lbCache;
    } catch { /* 尝试下一个候选文件 */ }
  }
  return null;
}

// 主动刷新：调用长桥订单同步脚本（只读查询模拟盘订单），完成后重读数据文件。
function runRecordsSync() {
  return new Promise((resolve) => {
    if (OFFLINE) { resolve({ ok: false, detail: '离线模式不触发长桥同步' }); return; }
    let child;
    try {
      child = spawn(LB_SYNC_PYTHON, [
        LB_SYNC_SCRIPT, '--dc-root', LB_DC_ROOT, '--out', LB_RECORDS_FILE, '--days', String(LB_SYNC_DAYS),
      ], {
        env: { ...process.env, DCF_DB_BACKEND: 'pg', PYTHONDONTWRITEBYTECODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, detail: String(err.message || err) });
      return;
    }
    let out = '';
    let errOut = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, detail: `同步超时（${LB_SYNC_TIMEOUT_MS} ms）` });
    }, LB_SYNC_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
    child.stderr.on('data', (d) => { errOut = (errOut + d).slice(-2000); });
    child.on('error', (e) => finish({ ok: false, detail: String(e.message || e) }));
    child.on('close', (code) => finish(code === 0
      ? { ok: true, log: out.trim().slice(-500) }
      : { ok: false, detail: ((errOut || out).trim().slice(-500)) || `exit ${code}` }));
  });
}

async function handleRecordsRefresh(res) {
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  if (refreshInFlight) { send(409, { success: false, error: '正在刷新中，请稍候' }); return; }
  if (lastRefreshAt && Date.now() - lastRefreshAt < LB_SYNC_COOLDOWN_MS) {
    const rec = await loadRecordsDataset().catch(() => null);
    send(200, { success: true, throttled: true, generatedAt: rec?.data?.generatedAt || 0,
      message: '刚刚已刷新，已展示最新数据' });
    return;
  }
  refreshInFlight = runRecordsSync();
  let r;
  try { r = await refreshInFlight; } finally { refreshInFlight = null; }
  if (!r.ok) {
    send(502, { success: false, error: '长桥订单同步失败', detail: r.detail || '' });
    return;
  }
  lastRefreshAt = Date.now();
  lbCache = { file: '', mtimeMs: 0, data: null, source: '' };
  const rec = await loadRecordsDataset();
  send(200, {
    success: true, throttled: false, generatedAt: rec?.data?.generatedAt || 0,
    generatedAtIso: rec?.data?.generatedAtIso || '', source: rec?.source || '',
    stats: rec?.data?.stats || {}, errors: rec?.data?.errors || [],
  });
}

async function loadDcDataset() {
  const candidates = [DC_LIVE_FILE, DC_SAMPLE_FILE];
  for (const file of candidates) {
    try {
      const st = await fs.stat(file);
      if (dcCache.file === file && dcCache.mtimeMs === st.mtimeMs && dcCache.data) return dcCache;
      const raw = await fs.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      dcCache = {
        file, mtimeMs: st.mtimeMs, data,
        source: file === DC_SAMPLE_FILE ? 'dc-sample' : 'dc-live',
      };
      return dcCache;
    } catch { /* 尝试下一个候选文件 */ }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const cache = new Map();
const inflight = new Map();

function buildUpstreamUrl(url) {
  if (!PUBLIC_ENDPOINTS.has(url.pathname)) return null;
  const q = url.searchParams;
  const out = new URL(url.pathname, UPSTREAM);
  for (const key of q.keys()) {
    if (key !== 'lead' && key !== 'days') return null;
  }
  if (q.has('lead')) {
    if (!/^\d{1,25}$/.test(q.get('lead'))) return null;
    out.searchParams.set('lead', q.get('lead'));
  }
  if (q.has('days')) {
    const days = Number(q.get('days'));
    if (!Number.isInteger(days) || days < 1 || days > 365) return null;
    out.searchParams.set('days', String(days));
  }
  return out.toString();
}

async function fetchUpstream(target) {
  if (OFFLINE) throw new Error('offline mode');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      signal: ctl.signal,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ltrade-clone/1.0 (public read-only mirror)',
      },
    });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function getPublicData(reqUrl) {
  const target = buildUpstreamUrl(reqUrl);
  if (!target) return null;
  const key = target;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { body: hit.body, source: 'upstream-cache' };
  }
  if (inflight.has(key)) {
    return await inflight.get(key);
  }
  const task = (async () => {
    try {
      const body = await fetchUpstream(target);
      cache.set(key, { body, at: Date.now() });
      return { body, source: 'upstream' };
    } catch (err) {
      // 公开接口不可达时回退到随仓库保存的样本数据，保证界面可离线演示
      const file = SAMPLE_FILES[reqUrl.pathname];
      if (file) {
        try {
          const body = await fs.readFile(path.join(ROOT, 'data', 'sample', file), 'utf8');
          console.warn(`[api] fallback sample for ${reqUrl.pathname}: ${err.message}`);
          return { body, source: 'sample' };
        } catch {}
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return await task;
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

// 每日权益曲线（[ms, 累计收益率]）按时间窗口切片：保留窗口前最后一个点作为基准 + 窗口内各点
function clipPointsByCutoff(points, cutoff) {
  const arr = Array.isArray(points) ? points.filter((p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) : [];
  if (!cutoff) return arr;
  const kept = arr.filter((p) => Number(p[0]) >= cutoff);
  const before = arr.filter((p) => Number(p[0]) < cutoff);
  return before.length ? [before[before.length - 1], ...kept] : kept;
}

// 区间收益率：窗口起点收益率与最新收益率的比值 (1+期末)/(1+期初)-1；
// 窗口内无基准点时以期初 0 为基准。资料不足（无曲线）返回 null。
function roiOverCutoff(points, cutoff) {
  const arr = Array.isArray(points) ? points.filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1]))) : [];
  if (!arr.length) return null;
  const last = Number(arr[arr.length - 1][1]);
  let base = 0;
  if (cutoff) {
    const before = arr.filter((p) => Number(p[0]) < cutoff);
    if (before.length) base = Number(before[before.length - 1][1]);
  }
  const denom = 1 + base;
  if (!Number.isFinite(last) || !Number.isFinite(base) || denom <= 0) return null;
  return round6((1 + last) / denom - 1);
}

async function handleDc(reqUrl, res, method) {
  const sendJson = (status, obj, source = '') => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (source) headers['X-Data-Source'] = source;
    res.writeHead(status, headers);
    res.end(method === 'HEAD' ? undefined : JSON.stringify(obj));
  };
  const p = reqUrl.pathname;
  if (p === '/api/dc/channel-records') {
    const rec = await loadRecordsDataset();
    if (!rec) {
      sendJson(503, { error: 'records dataset unavailable' });
      return;
    }
    const rdata = rec.data;
    const leadId = reqUrl.searchParams.get('lead') || '';
    if (!/^\d{1,25}$/.test(leadId)) {
      sendJson(400, { error: 'invalid lead' });
      return;
    }
    const accounts = (rdata.accounts || []).map((a) => ({
      id: String(a.id || a.label || ''), label: String(a.label || a.id || ''),
      memberId: a.memberId, aaid: String(a.aaid || ''),
    })).filter((a) => a.id);
    let account = reqUrl.searchParams.get('account') || '';
    if (!account) account = accounts[0]?.id || '';
    if (!accounts.some((a) => a.id === account)) {
      sendJson(400, { error: 'invalid account' });
      return;
    }
    const ch = (rdata.channels || []).find((c) => String(c.id) === leadId);
    if (!ch) {
      sendJson(404, { error: 'channel not found' });
      return;
    }
    // 交易日(ET)倒序：最新交易日在前，同日内按开仓时间倒序（与 Excel 导出脚本保持同一口径，兼容旧数据文件）
    const rows = [...(rdata.rows?.[leadId]?.[account] || [])].sort((a, b) => {
      const ka = `${a.date || ''} ${a.openTime || ''}`;
      const kb = `${b.date || ''} ${b.openTime || ''}`;
      return ka < kb ? 1 : ka > kb ? -1 : 0;
    });
    // 盈亏率(%)：优先用数据文件里已算好的 pnlPct；旧数据文件缺失时按 盈亏/已平仓部分开仓成本 现场补齐
    const withPnlPct = (r) => {
      if (r.pnlPct !== undefined) return r;
      const amt = Number(r.openAmount) || 0;
      if (r.status === '未平仓' || amt <= 0) return { ...r, pnlPct: null };
      const qty = Number(r.qty) || 0;
      const cq = Number(r.closedQty) || 0;
      const cost = (qty > 0 && cq > 0) ? amt * (cq / qty) : amt;
      return { ...r, pnlPct: Math.round(((Number(r.pnl) || 0) / cost) * 10000) / 100 };
    };
    const outRows = rows.map(withPnlPct);
    const closed = rows.filter((r) => r.status !== '未平仓');
    const summary = {
      count: rows.length,
      closed: closed.length,
      pnl: Number(rows.reduce((s, r) => s + (Number(r.pnl) || 0), 0).toFixed(2)),
    };
    sendJson(200, {
      generatedAt: rdata.generatedAt || 0,
      generatedAtIso: rdata.generatedAtIso || '',
      historyDays: rdata.historyDays || 0,
      channel: { id: String(ch.id), name: ch.name },
      account,
      accounts,
      channels: rdata.channels || [],
      rows: outRows,
      summary,
      stats: rdata.stats || {},
      errors: rdata.errors || [],
    }, rec.source);
    return;
  }
  // 长桥模拟盘账户维度：账户列表 / 账户 × 频道分析 / 账户真实成交明细
  if (p === '/api/dc/accounts' || p === '/api/dc/account-analysis' || p === '/api/dc/account-trades' || p === '/api/dc/account-leaders') {
    const rec = await loadRecordsDataset();
    if (!rec) {
      sendJson(503, { error: 'records dataset unavailable' });
      return;
    }
    const rdata = rec.data;
    const accounts = (rdata.accounts || []).map((a) => ({
      id: String(a.id || a.label || ''), label: String(a.label || a.id || ''),
      memberId: a.memberId, aaid: String(a.aaid || ''),
    })).filter((a) => a.id);
    const meta = {
      generatedAt: rdata.generatedAt || 0,
      generatedAtIso: rdata.generatedAtIso || '',
      historyDays: rdata.historyDays || 0,
    };
    const channelList = rdata.channels || [];
    if (p === '/api/dc/accounts') {
      if (!accounts.length) {
        sendJson(503, { error: 'no paper account available' });
        return;
      }
      sendJson(200, {
        ...meta, accounts, channels: channelList,
        stats: rdata.stats || {}, errors: rdata.errors || [],
      }, rec.source);
      return;
    }
    let account = reqUrl.searchParams.get('account') || '';
    if (!account) account = accounts[0]?.id || '';
    if (!accounts.some((a) => a.id === account)) {
      sendJson(400, { error: 'invalid account' });
      return;
    }
    const acctAnalysis = (rdata.analysis || {})[account] || {};
    if (p === '/api/dc/account-leaders') {
      // 带单员广场（DC 模式）：所选长桥模拟盘账户 × 各频道的真实订单绩效，按近 days 天收益率由高到低排序
      let days = 30;
      if (reqUrl.searchParams.has('days')) {
        days = Number(reqUrl.searchParams.get('days'));
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          sendJson(400, { error: 'invalid days' });
          return;
        }
      }
      const cut = Number(meta.generatedAt) - days * 86400000;
      let snapLeads = [];
      try {
        const dcMeta = await loadDcDataset();
        snapLeads = dcMeta?.data?.leads || [];
      } catch { /* 快照不可用时仅缺频道分组/启停标记 */ }
      const snapById = new Map(snapLeads.map((l) => [String(l.id), l]));
      const channels = channelList.map((ch) => {
        const cid = String(ch.id);
        const a = acctAnalysis[cid] || null;
        const summary = a?.summary || {};
        const metaLead = snapById.get(cid) || {};
        const trades = Number(summary.trades) || 0;
        const points = clipPointsByCutoff(a?.points || [], cut);
        const enabled = metaLead.enabled === undefined ? true : Boolean(metaLead.enabled);
        const rawRoi = trades > 0 ? roiOverCutoff(a?.points || [], cut) : null;
        const holdings = a?.holdings || [];
        const lastTrade = (a?.trades || []).reduce((m, t) => Math.max(m, Number(t.time) || 0), 0);
        return {
          id: cid,
          name: String(metaLead.name || metaLead.discordName || ch.name || cid),
          guild: String(metaLead.guild || ''),
          enabled,
          portfolioType: enabled ? 'PUBLIC' : 'PRIVATE',
          days,
          historyDays: Number(summary.windowDays || rdata.historyDays) || 0,
          // 资料不足（该账户下无成交或曲线缺失）与停用频道：收益率置空，前端列于组末
          roi: enabled ? rawRoi : null,
          roiAll: summary.roi ?? null,
          pnl: Number(summary.pnl) || 0,
          realized: Number(summary.realized) || 0,
          unrealized: Number(summary.unrealized) || 0,
          winRate: summary.winRate ?? null,
          drawdown: summary.drawdown ?? null,
          invested: Number(summary.invested) || 0,
          trades,
          rounds: Number(summary.rounds) || 0,
          wins: Number(summary.wins) || 0,
          openPositions: holdings.length,
          holdings,
          points,
          updatedAt: lastTrade || Number(meta.generatedAt) || 0,
        };
      });
      sendJson(200, {
        ...meta, account, accounts, days, channels,
      }, rec.source);
      return;
    }
    if (p === '/api/dc/account-analysis') {
      const leadId = reqUrl.searchParams.get('lead') || '';
      if (!/^\d{1,25}$/.test(leadId)) {
        sendJson(400, { error: 'invalid lead' });
        return;
      }
      const ch = channelList.find((c) => String(c.id) === leadId);
      if (!ch) {
        sendJson(404, { error: 'channel not found' });
        return;
      }
      const a = acctAnalysis[leadId] || {
        summary: {
          realized: 0, unrealized: 0, pnl: 0, roi: null, winRate: null, drawdown: 0,
          invested: 0, trades: 0, rounds: 0, wins: 0, openPositions: 0,
          windowDays: rdata.historyDays || 0,
        },
        points: [], holdings: [], realized: [], trades: [], rounds: [], actions: {},
      };
      sendJson(200, {
        ...meta, account, accounts,
        channel: { id: String(ch.id), name: ch.name },
        summary: a.summary || {},
        points: a.points || [],
        holdings: a.holdings || [],
        realized: a.realized || [],
        trades: a.trades || [],
        rounds: a.rounds || [],
        actions: a.actions || {},
      }, rec.source);
      return;
    }
    // /api/dc/account-trades?account=M14&lead=<可选频道>
    const leadParam = reqUrl.searchParams.get('lead') || '';
    if (leadParam && !/^\d{1,25}$/.test(leadParam)) {
      sendJson(400, { error: 'invalid lead' });
      return;
    }
    if (leadParam && !channelList.some((c) => String(c.id) === leadParam)) {
      sendJson(404, { error: 'channel not found' });
      return;
    }
    const nameOf = (cid) => String(channelList.find((c) => String(c.id) === cid)?.name || cid);
    const trades = [];
    for (const [cid, a] of Object.entries(acctAnalysis)) {
      if (leadParam && cid !== leadParam) continue;
      for (const t of (a.trades || [])) {
        trades.push({
          ...t,
          channelId: t.channelId || cid,
          channelName: t.channelName || nameOf(cid),
          account: t.account || account,
        });
      }
    }
    trades.sort((x, y) => (Number(y.time) || 0) - (Number(x.time) || 0));
    sendJson(200, {
      ...meta, account, accounts, channels: channelList,
      total: trades.length, trades,
    }, rec.source);
    return;
  }
  const dc = await loadDcDataset();
  if (!dc) {
    sendJson(503, { error: 'dc dataset unavailable' });
    return;
  }
  const { data, source } = dc;
  if (p === '/api/dc/meta') {
    sendJson(200, {
      generatedAt: data.generatedAt,
      generatedAtIso: data.generatedAtIso,
      windowDays: data.windowDays,
      source: data.source,
      channelsTotal: data.channelsTotal,
      activeChannels: data.activeChannels,
      leads: (data.leads || []).length,
      signals: (data.signals || []).length,
    }, source);
    return;
  }
  if (p === '/api/dc/snapshot') {
    const signals = data.signals || [];
    const byLead = new Map();
    for (const s of signals) {
      const k = String(s.leadId);
      if (!byLead.has(k)) byLead.set(k, []);
      const arr = byLead.get(k);
      if (arr.length < 60) arr.push(s);
    }
    sendJson(200, {
      me: { role: 'guest' },
      generatedAt: data.generatedAt,
      windowDays: data.windowDays,
      leads: (data.leads || []).map((l) => ({
        ...l,
        up: l.up || data.generatedAt,
        holdings: data.holdings?.[l.id] || [],
        recent: byLead.get(String(l.id)) || [],
        recentRealized: data.recentRealized?.[l.id] || [],
      })),
    }, source);
    return;
  }
  if (p === '/api/dc/signals') {
    sendJson(200, {
      generatedAt: data.generatedAt,
      signals: data.signals || [],
      total: (data.signals || []).length,
    }, source);
    return;
  }
  const dcLeadApis = new Set([
    '/api/dc/lead-performance', '/api/dc/lead-trades', '/api/dc/lead-activity',
  ]);
  if (!dcLeadApis.has(p)) {
    sendJson(404, { error: 'endpoint not allowed' });
    return;
  }
  const leadId = reqUrl.searchParams.get('lead') || '';
  if (!/^\d{1,25}$/.test(leadId)) {
    sendJson(400, { error: 'invalid lead' });
    return;
  }
  let days = null;
  if (reqUrl.searchParams.has('days')) {
    days = Number(reqUrl.searchParams.get('days'));
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      sendJson(400, { error: 'invalid days' });
      return;
    }
  }
  const lead = (data.leads || []).find((l) => String(l.id) === leadId);
  if (!lead) {
    sendJson(404, { error: 'lead not found' });
    return;
  }
  // 按 days 裁剪时间序列（数据集本身已按同步窗口聚合；未传 days 时返回全部）
  const cutoff = days ? Number(data.generatedAt) - days * 86400000 : -Infinity;
  const clipPoints = (pts) => {
    const arr = Array.isArray(pts) ? pts : [];
    if (!days) return arr;
    const kept = arr.filter((p) => Number(p?.[0]) >= cutoff);
    if (kept.length >= 2) return kept;
    const before = arr.filter((p) => Number(p?.[0]) < cutoff);
    return before.length ? [before[before.length - 1], ...kept].slice(-Math.max(2, kept.length + 1)) : kept;
  };
  if (p === '/api/dc/lead-performance') {
    sendJson(200, {
      data: {
        roi: lead.roi,
        pnl: lead.pnl,
        winRate: lead.winRate,
        drawdown: lead.drawdown,
        points: clipPoints(data.points?.[leadId]),
      },
    }, source);
    return;
  }
  if (p === '/api/dc/lead-trades') {
    const rows = (data.trades?.[leadId] || []).filter((r) => !days || Number(r.time) >= cutoff);
    const rounds = (data.rounds?.[leadId] || []).filter((r) => !days || Number(r.time) >= cutoff);
    sendJson(200, { ready: true, rows, rounds, more: false }, source);
    return;
  }
  const points = clipPoints(data.points?.[leadId]);
  const act = data.activity?.[leadId] || {};
  sendJson(200, {
    start: points.length ? points[0][0] : data.generatedAt,
    end: points.length ? points[points.length - 1][0] : data.generatedAt,
    core: act.core || {},
    drawdown: lead.drawdown,
    points,
    drawdowns: [],
    actions: act.actions || {},
    updatedAt: data.generatedAt,
    curve: { points },
  }, source);
}

async function serveStatic(reqUrl, res) {
  let rel = decodeURIComponent(reqUrl.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.resolve(ROOT, '.' + rel);
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw new Error('not file');
    const body = await fs.readFile(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    // Hash 路由 SPA：未知路径回退首页
    const body = await fs.readFile(path.join(ROOT, 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
    res.end(body);
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${HOST}:${PORT}`);
  if (reqUrl.pathname === '/api/dc/records-refresh') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' })
        .end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    try {
      await handleRecordsRefresh(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ success: false, error: 'refresh error', detail: String(err.message || err) }));
    }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method Not Allowed');
    return;
  }
  if (reqUrl.pathname.startsWith('/api/dc/')) {
    try {
      await handleDc(reqUrl, res, req.method);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: 'dc data error', detail: String(err.message || err) }));
    }
    return;
  }
  if (reqUrl.pathname.startsWith('/api/')) {
    try {
      const data = await getPublicData(reqUrl);
      if (!data) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: 'endpoint not allowed' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Data-Source': data.source,
      });
      res.end(req.method === 'HEAD' ? undefined : data.body);
      return;
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: 'public upstream unavailable', detail: String(err.message || err) }));
      return;
    }
  }
  await serveStatic(reqUrl, res);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`ltrade-clone running at http://${HOST}:${port}`);
});
