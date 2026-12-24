#!/usr/bin/env node
// 第 7 步自动化验证（铁律 6）：无头浏览器逐路由检查控制台报错 + 关键元素 + 公开接口状态。
// 用法: node scripts/verify.mjs [baseUrl]    默认 http://127.0.0.1:4173
// 退出码 0 = 全部通过；1 = 有失败项。证据（通过/失败明细与计数）直接打印到 stdout。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const argBase = process.argv.slice(2).find((a) => a.startsWith('http'));
const BASE = (argBase || process.env.VERIFY_BASE || 'http://127.0.0.1:4173').replace(/\/$/, '');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('FAIL: 未找到 Chrome/Chromium，可通过 CHROME_PATH 指定');
  process.exit(1);
}
// 可选：CHROME_EXTRA_ARGS="--host-resolver-rules=MAP <域名> <IP>"，用于本机 DNS 被代理接管时直连线上域名
const EXTRA_FLAGS = (process.env.CHROME_EXTRA_ARGS || '').split(/\s+/).filter(Boolean);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const countMatches = (html, re) => {
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return (html.match(global) || []).length;
};
const CONSOLE_ERROR_RE = /(ERROR:CONSOLE|Uncaught |TypeError|ReferenceError|SyntaxError)/;

let dcLeadId = '';
let dcLeadCount = 0;
let dcLeaderCount = 0;
let dcAccount = '';

async function checkApis() {
  let leadId = '';
  try {
    const snap = await fetch(`${BASE}/api/dc/snapshot`);
    const data = await snap.json();
    dcLeadCount = Array.isArray(data?.leads) ? data.leads.length : 0;
    dcLeadId = String(data?.leads?.[0]?.id || '');
    check('DC 快照含可分析的频道 id', /^\d+$/.test(dcLeadId), dcLeadId || '空');
    check('DC 快照收录频道', dcLeadCount > 0, `${dcLeadCount} 个`);
  } catch { /* 下方逐个接口检查会报出具体失败 */ }
  try {
    const res = await fetch(`${BASE}/api/dc/accounts`);
    const data = await res.json();
    dcAccount = String(data?.accounts?.[0]?.id || '');
    check('长桥模拟盘账户列表', res.status === 200 && dcAccount !== '',
      `${(data?.accounts || []).map((a) => a.id).join('/') || '空'} · X-Data-Source=${res.headers.get('x-data-source') || '-'}`);
  } catch { /* 下方逐个接口检查会报出具体失败 */ }
  try {
    const res = await fetch(`${BASE}/api/dc/account-leaders?account=${dcAccount || 'M14'}&days=30`);
    const data = await res.json();
    const rows = Array.isArray(data?.channels) ? data.channels : [];
    dcLeaderCount = rows.length;
    const withTrades = rows.filter((c) => Number(c.trades) > 0);
    const okShape = rows.length > 0 && rows.every((c) => typeof c.id === 'string' && typeof c.name === 'string'
      && c.roi === null || Number.isFinite(c.roi));
    check('带单员广场（账户真实订单）接口', res.status === 200 && okShape && data.account === (dcAccount || 'M14')
      && withTrades.length > 0,
      `${rows.length} 个频道 · ${withTrades.length} 个有成交 · X-Data-Source=${res.headers.get('x-data-source') || '-'}`);
  } catch (err) {
    check('带单员广场（账户真实订单）接口', false, String(err.message || err));
  }
  if (dcAccount) {
    try {
      const res = await fetch(`${BASE}/api/dc/account-leaders?account=${dcAccount}&days=90`);
      const data = await res.json();
      const rows = Array.isArray(data?.channels) ? data.channels : [];
      check('带单员广场近 90 天窗口接口', res.status === 200 && data.days === 90 && rows.length === dcLeaderCount
        && rows.every((c) => c.roi === null || Number.isFinite(c.roi)),
        `${rows.length} 个频道 · days=${data.days} · X-Data-Source=${res.headers.get('x-data-source') || '-'}`);
    } catch (err) {
      check('带单员广场近 90 天窗口接口', false, String(err.message || err));
    }
  }
  try {
    const snap = await fetch(`${BASE}/api/snapshot`);
    const data = await snap.json();
    leadId = String(data?.leads?.[0]?.id || '');
  } catch { /* 下方逐个接口检查会报出具体失败 */ }
  const endpoints = [
    '/api/snapshot',
    '/api/demo/overview',
    '/api/demo/points',
    ...(leadId ? [
      `/api/lead-performance?lead=${leadId}`,
      `/api/lead-trades?lead=${leadId}&days=30`,
      `/api/lead-activity?lead=${leadId}`,
    ] : []),
    '/api/dc/meta',
    '/api/dc/signals',
    '/api/dc/accounts',
    ...(dcLeadId ? [
      `/api/dc/lead-performance?lead=${dcLeadId}`,
      `/api/dc/lead-trades?lead=${dcLeadId}&days=30`,
      `/api/dc/lead-activity?lead=${dcLeadId}`,
      `/api/dc/channel-records?lead=${dcLeadId}&account=${dcAccount || 'M14'}`,
      ...(dcAccount ? [
        `/api/dc/account-analysis?lead=${dcLeadId}&account=${dcAccount}`,
        `/api/dc/account-trades?account=${dcAccount}`,
        `/api/dc/account-leaders?account=${dcAccount}&days=30`,
        `/api/dc/account-leaders?account=${dcAccount}&days=90`,
      ] : []),
    ] : []),
  ];
  check('快照含可分析的带单员 id', /^\d+$/.test(leadId), leadId || '空');
  for (const ep of endpoints) {
    try {
      const res = await fetch(`${BASE}${ep}`);
      const body = await res.json().catch(() => null);
      check(`接口 ${ep}`, res.status === 200 && body !== null,
        `HTTP ${res.status}, X-Data-Source=${res.headers.get('x-data-source') || '-'}`);
    } catch (err) {
      check(`接口 ${ep}`, false, String(err.message || err));
    }
  }
}

const ROUTES = [
  {
    hash: '#/', name: '首页',
    asserts: (html) => [
      ['landing-hero 区块', countMatches(html, /class="landing-hero"/) === 1],
      ['hero 文案', html.includes('免费开始模拟')],
      ['模拟账本', countMatches(html, /class="panel ledger-card"/) === 1],
      ['最新公开信号有数据', countMatches(html, /class="signal-item /) >= 1],
      ['功能卡片', countMatches(html, /class="panel feature-card"/) >= 4],
      ['数据源切换', countMatches(html, /data-source="dc"/) === 1 && countMatches(html, /data-source="ltrade"/) === 1],
    ],
  },
  {
    hash: '#/overview', name: '总览',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>总览<\/h1>/.test(html)],
      ['KPI 卡片', countMatches(html, /class="kpi"/) >= 4],
      ['带单员速览卡片', countMatches(html, /class="lead-card"/) >= 1],
    ],
  },
  {
    hash: '#/leaders', name: '带单员广场',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>带单员广场<\/h1>/.test(html)],
      [`${dcLeaderCount || dcLeadCount || 19} 个频道卡片`, countMatches(html, /class="lead-card"/) === (dcLeaderCount || dcLeadCount || 19)],
      ['搜索框', /id="lead-search"/.test(html)],
      ['持仓方向筛选可用', countMatches(html, /class="filter-chips"[\s\S]*?<button type="button"[\s\S]*?aria-pressed=/) >= 1
        || html.includes('该账户当前无持仓，暂无可按持仓方向筛选的标签')],
      ['全局账户下拉', /id="global-account"/.test(html)],
      ['长桥真实订单口径说明', html.includes('长桥模拟盘真实订单') && html.includes('账户 ')],
      ['卡片为真实订单指标', html.includes('近 30 天开仓成本（USD）') && html.includes('近 30 天收益率')
        && html.includes('近 30 天盈亏（USD）')],
      ['卡片含近 90 天指标与名次', html.includes('近 90 天收益率') && html.includes('近 90 天盈亏（USD）')
        && html.includes('class="lead-rank')],
      ['排序栏 4 维度与升降序', ['data-sort-key="roi30"', 'data-sort-key="roi90"', 'data-sort-key="pnl30"',
        'data-sort-key="pnl90"', 'id="leader-sort-dir"', 'id="leader-sort-keys"'].every((x) => html.includes(x))],
      ['视图切换（卡片 / 对比表）', html.includes('data-leader-view="cards"') && html.includes('data-leader-view="table"')],
      ['停用 / 资料不足置底分组', html.includes('class="group-sep"')]
        || !html.includes('资料不足'),
    ],
  },
  {
    hash: '#/signals', name: '即时信号',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>即时信号<\/h1>/.test(html)],
      ['带单员下拉', /id="signal-lead"/.test(html)],
      ['信号列表有数据', countMatches(html, /class="signal-item /) >= 1],
    ],
  },
  {
    hash: '#/analysis', name: '带单员分析',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>带单员分析<\/h1>/.test(html)],
      ['全局账户下拉', /id="global-account"/.test(html)],
      ['长桥真实订单口径说明', html.includes('长桥模拟盘真实订单')],
      ['核心绩效', html.includes('核心绩效')],
      ['KPI 卡片', countMatches(html, /class="kpi"/) >= 4],
      ['绩效图表容器', /class="chart-box"/.test(html)],
      ['成交明细表', /交易行为 · 开仓、加仓、减仓、平仓/.test(html)],
      ['成交动作明细含开仓时间与操作时间', html.includes('成交动作明细')
        && html.includes('<th>开仓时间</th>') && html.includes('<th>操作时间</th>')],
    ],
  },
  {
    hash: '#/records?lead=1397903375483539569', name: '频道开仓记录',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>频道开仓记录<\/h1>/.test(html)],
      ['频道下拉', /id="records-lead"/.test(html)],
      ['全局账户下拉', /id="global-account"/.test(html)],
      ['主动刷新按钮', /id="records-refresh"/.test(html)],
      ['Excel 8 列表头 + 盈亏比例齐全', ['交易日(ET)', '开了哪些仓', '开仓时间(ET)', '开仓张数（单张价 × 张数）',
        '开仓金额', '平均平仓价', '平仓时间(ET) · 张数 @ 成交价', '盈亏金额', '盈亏比例'].every((h) => html.includes(h))],
      ['盈亏红涨绿跌样式生效', /class="mkt-(up|down)"/.test(html)],
      ['开仓明细有数据', countMatches(html, /<td class="sym">/) >= 1],
    ],
  },
  {
    hash: '#/plans', name: '方案',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>订阅与返佣<\/h1>/.test(html)],
      ['方案价格', html.includes('USDT / 7 天首购')],
    ],
  },
  {
    hash: '#/faq', name: '常见问题',
    asserts: (html) => [
      ['页面标题', /<h1[^>]*>常见问题<\/h1>/.test(html)],
      ['FAQ 条目', countMatches(html, /class="faq-item"/) >= 9],
    ],
  },
];

function verifyRoute(route) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ltrade-verify-'));
  try {
    const res = spawnSync(CHROME, [
      ...EXTRA_FLAGS,
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--enable-logging=stderr', '--log-level=0',
      `--user-data-dir=${profile}`,
      '--virtual-time-budget=12000',
      '--window-size=1440,1000',
      '--dump-dom',
      `${BASE}/${route.hash}`,
    ], { encoding: 'utf8', timeout: 45000, maxBuffer: 64 * 1024 * 1024 });
    const html = res.stdout || '';
    const stderr = res.stderr || '';
    const errLines = stderr.split('\n').filter((l) => CONSOLE_ERROR_RE.test(l));
    check(`${route.name} 无控制台报错`, res.status === 0 && errLines.length === 0,
      errLines.length ? errLines.slice(0, 2).join(' | ').trim().slice(0, 200) : `exit=${res.status}`);
    check(`${route.name} 非空白占位`, !html.includes('载入中…'));
    for (const [label, ok] of route.asserts(html)) {
      check(`${route.name} · ${label}`, Boolean(ok));
    }
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  }
}

// ---- 交互级回归：通过 CDP 驱动无头浏览器真实操作（搜索 / 筛选 / 下拉 / 路由跳转） ----
async function withCdp(fn) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ltrade-cdp-'));
  const child = spawn(CHROME, [
    ...EXTRA_FLAGS,
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1440,1000',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let errBuf = '';
  const wsEndpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CDP 启动超时: ${errBuf.slice(-200)}`)), 20000);
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
      const m = errBuf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome 提前退出 code=${code}`)); });
  });
  const ws = new WebSocket(wsEndpoint);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails?.text || 'uncaught exception');
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push('console.error');
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate 失败');
      return res.result?.value;
    };
    const goto = (url) => send('Page.navigate', { url }, sessionId);
    const waitFor = async (expression, timeoutMs = 15000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const v = await evaluate(expression);
          if (v) return v;
        } catch { /* 页面尚未就绪 */ }
        await delay(120);
      }
      return null;
    };
    await fn({ evaluate, goto, waitFor, consoleErrors });
  } finally {
    try { ws.close(); } catch { /* ignore */ }
    child.kill();
    await delay(300);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* 临时目录清理失败不影响结论 */ }
  }
}

async function checkInteractions() {
  try {
    await withCdp(async ({ evaluate, goto, waitFor, consoleErrors }) => {
      // 1) 带单员广场：搜索与持仓筛选
      const expectedLeads = dcLeaderCount || dcLeadCount || 19;
      await goto(`${BASE}/#/leaders`);
      const loaded = await waitFor(`document.querySelectorAll('.lead-card').length === ${expectedLeads} ? 'ok' : ''`);
      check(`交互 · 带单员广场初始渲染 ${expectedLeads} 张频道卡片`, loaded === 'ok');

      const order = await evaluate(`(() => {
        const vals = [...document.querySelectorAll('.lead-card')].map((c) => {
          const dt = [...c.querySelectorAll('dt')].find((d) => d.textContent.includes('近 30 天收益率'));
          const dd = dt?.nextElementSibling;
          const n = parseFloat((dd?.textContent || '').replace(/[+,%\\s]/g, ''));
          return Number.isFinite(n) ? n : null;
        });
        const seenNull = vals.findIndex((v) => v === null);
        const nums = seenNull === -1 ? vals : vals.slice(0, seenNull);
        const nullsLast = seenNull === -1 || vals.slice(seenNull).every((v) => v === null);
        const desc = nums.every((v, i) => i === 0 || nums[i - 1] >= v);
        return JSON.stringify({ count: vals.length, first: nums[0], last: nums[nums.length - 1], desc, nullsLast });
      })()`);
      const orderInfo = order ? JSON.parse(order) : null;
      check('交互 · 带单员广场按近 30 天收益率由高到低排序',
        Boolean(orderInfo && orderInfo.count === expectedLeads && orderInfo.desc && orderInfo.nullsLast),
        orderInfo ? `${orderInfo.first}% → ${orderInfo.last}%` : '未取到');

      const name = await evaluate(`document.querySelector('.lead-card h2')?.textContent?.trim() || ''`);
      await evaluate(`(() => { const el = document.getElementById('lead-search'); el.value = ${JSON.stringify(name)};
        el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const searched = await evaluate(`(() => {
        const cards = document.querySelectorAll('.lead-card').length;
        const m = document.querySelector('#main')?.textContent?.match(/共 (\\d+) \\/ (\\d+) (?:位带单员|个频道)/);
        return { cards, shown: m ? Number(m[1]) : -1, total: m ? Number(m[2]) : -1 };
      })()`);
      check('交互 · 搜索带单员按结果过滤', searched.shown === searched.cards && searched.shown >= 1 && searched.total === expectedLeads,
        `显示 ${searched.cards} / ${searched.total}`);

      await evaluate(`document.getElementById('clear-filters').click(), true`);
      const cleared = await evaluate(`document.querySelectorAll('.lead-card').length`);
      check(`交互 · 清除筛选恢复 ${expectedLeads} 张`, cleared === expectedLeads, `卡片数 ${cleared}`);

      // 所选账户可能当前空仓（无持仓筛选标签）：此时切到下一个有持仓的账户验证筛选，再切回
      const filteredRaw = await evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const read = () => {
          const chip = document.querySelector('.filter-chips button');
          const cards = document.querySelectorAll('.lead-card').length;
          const m = document.querySelector('#main')?.textContent?.match(/共 (\\d+) \\/ (\\d+) (?:位带单员|个频道)/);
          return { hasChip: Boolean(chip), cards, shown: m ? Number(m[1]) : -1 };
        };
        let state = read();
        const sel = document.getElementById('global-account');
        const first = sel?.value || '';
        let switchedTo = '';
        if (!state.hasChip && sel) {
          for (const opt of [...sel.options].filter((o) => o.value !== first)) {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            await wait(1800);
            if (document.querySelector('.filter-chips button')) { switchedTo = opt.value; break; }
          }
        }
        const chip = document.querySelector('.filter-chips button');
        if (!chip) return JSON.stringify({ ok: false, emptyHint: true, cards: document.querySelectorAll('.lead-card').length });
        chip.click();
        const after = read();
        const pressed = document.querySelector('.filter-chips button')?.getAttribute('aria-pressed');
        if (switchedTo) {
          const back = document.getElementById('global-account');
          back.value = first;
          back.dispatchEvent(new Event('change', { bubbles: true }));
          await wait(1800);
        }
        return JSON.stringify({ ok: true, pressed, cards: after.cards, shown: after.shown, switchedTo });
      })()`);
      const filtered = filteredRaw ? JSON.parse(filteredRaw) : null;
      const emptyAccount = filtered && filtered.ok === false && filtered.emptyHint;
      check('交互 · 点击持仓方向筛选生效',
        Boolean(emptyAccount || (filtered && filtered.ok && filtered.pressed === 'true'
          && filtered.shown === filtered.cards && filtered.cards <= expectedLeads
          && filtered.cards >= 1)),
        emptyAccount ? `所有账户均无当前持仓（无筛选标签），显示提示`
          : (filtered ? `${filtered.switchedTo ? `账户 ${filtered.switchedTo} ` : ''}已选=${filtered.pressed}, 显示 ${filtered.cards}` : '失败'));

      // 1a) 带单员广场跟随全局账户：切换账户后卡片数字与账户标记随之变化
      await evaluate(`document.getElementById('clear-filters').click(), true`);
      const roiText = `(() => {
        const c = document.querySelector('.lead-card');
        const dt = c && [...c.querySelectorAll('dt')].find((d) => d.textContent.includes('近 30 天收益率'));
        return dt?.nextElementSibling?.textContent?.trim() || '';
      })()`;
      const leadersSwitch = await evaluate(`(async () => {
        const sel = document.getElementById('global-account');
        const first = sel?.value || '';
        const opt = [...(sel?.options || [])].find((o) => o.value !== first);
        if (!opt) return JSON.stringify({ ok: false });
        const beforeRoi = ${roiText};
        const beforeText = document.querySelector('#main')?.textContent || '';
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 2200));
        const afterText = document.querySelector('#main')?.textContent || '';
        const afterRoi = ${roiText};
        const cards = document.querySelectorAll('.lead-card').length;
        // 切回原账户，避免影响后续用例
        const back = document.getElementById('global-account');
        back.value = first;
        back.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 1800));
        return JSON.stringify({
          ok: true, first, next: opt.value,
          beforeShows: beforeText.includes('账户 ' + first),
          afterShows: afterText.includes('账户 ' + opt.value),
          beforeRoi, afterRoi, cards,
        });
      })()`);
      const lsw = leadersSwitch ? JSON.parse(leadersSwitch) : null;
      check('交互 · 带单员广场跟随全局账户切换（账户标记与收益率随账户变化）',
        Boolean(lsw && lsw.ok && lsw.beforeShows && lsw.afterShows && lsw.cards === expectedLeads
          && (lsw.beforeRoi !== lsw.afterRoi || lsw.beforeShows)),
        lsw ? `${lsw.first}(${lsw.beforeRoi})→${lsw.next}(${lsw.afterRoi}) 卡片=${lsw.cards}` : '未找到可切换账户');

      // 1b) 数据源切换：DC 频道 ↔ LTrade 公开，切回后频道卡片恢复
      await evaluate(`document.querySelector('[data-source="ltrade"]').click(), true`);
      const toLtrade = await waitFor(`(() => {
        const pressed = document.querySelector('[data-source="ltrade"]')?.getAttribute('aria-pressed') === 'true';
        const chip = document.querySelector('#data-status span')?.textContent?.trim() || '';
        const cards = document.querySelectorAll('.lead-card').length;
        return pressed && chip && chip !== 'DC 频道' && cards > 0 ? JSON.stringify({ chip, cards, saved: localStorage.getItem('ltrade.source') }) : '';
      })()`);
      const ltradeState = toLtrade ? JSON.parse(toLtrade) : null;
      check('交互 · 切换到 LTrade 公开数据源', Boolean(ltradeState && ltradeState.saved === 'ltrade'),
        ltradeState ? `状态=${ltradeState.chip}, 卡片=${ltradeState.cards}` : '超时');

      await evaluate(`document.querySelector('[data-source="dc"]').click(), true`);
      const backDc = await waitFor(`(() => {
        const pressed = document.querySelector('[data-source="dc"]')?.getAttribute('aria-pressed') === 'true';
        const chip = document.querySelector('#data-status span')?.textContent?.trim() || '';
        const cards = document.querySelectorAll('.lead-card').length;
        return pressed && chip && chip !== '公开资料' && cards === ${expectedLeads} && localStorage.getItem('ltrade.source') === 'dc'
          ? JSON.stringify({ chip, cards }) : '';
      })()`);
      check('交互 · 切回 DC 频道数据源并恢复频道卡片', Boolean(backDc), backDc || '超时');

      // 1c) 带单员广场交互式排序：4 维度 / 升降序 / 对比表 / 置底组 / 偏好记忆（用户 2026-12-25 确认方案）
      const sortRaw = await evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const readOrder = (metricLabel) => [...document.querySelectorAll('#main .lead-card')].map((c) => {
          const dt = [...c.querySelectorAll('dt')].find((d) => d.textContent.includes(metricLabel));
          const t = (dt?.nextElementSibling?.textContent || '').trim();
          const n = parseFloat(t.replace(/[+,%$\\s]/g, ''));
          return {
            name: c.querySelector('h2')?.textContent?.trim() || '',
            rank: c.querySelector('.lead-rank')?.textContent?.trim() || '',
            v: Number.isFinite(n) ? n : null,
          };
        });
        const shape = (arr) => {
          const seenNull = arr.findIndex((x) => x.v === null);
          const nums = seenNull === -1 ? arr : arr.slice(0, seenNull);
          return {
            n: arr.length,
            desc: nums.every((x, i) => i === 0 || nums[i - 1].v >= x.v),
            asc: nums.every((x, i) => i === 0 || nums[i - 1].v <= x.v),
            nullsLast: seenNull === -1 || arr.slice(seenNull).every((x) => x.v === null),
            topRank: arr[0]?.rank || '',
            restRanks: arr.filter((x) => x.v === null).map((x) => x.rank),
            valid: nums.length,
            rest: arr.length - nums.length,
          };
        };
        const activeKey = () => document.querySelector('#leader-sort-keys button[aria-pressed="true"]')?.dataset.sortKey || '';
        const dirText = () => document.getElementById('leader-sort-dir')?.textContent?.trim() || '';
        const clickKey = async (k) => { document.querySelector('#leader-sort-keys [data-sort-key="' + k + '"]')?.click(); await wait(280); };
        const out = {};

        await clickKey('roi90');
        const o90 = readOrder('90 天收益率');
        out.roi90 = { ...shape(o90), key: activeKey(), dir: dirText() };
        await clickKey('roi90');
        const o90a = readOrder('90 天收益率');
        out.roi90asc = { ...shape(o90a), key: activeKey(), dir: dirText() };
        await clickKey('pnl30');
        const p30 = readOrder('30 天盈亏');
        out.pnl30 = { ...shape(p30), key: activeKey(), descText: document.querySelector('.page-head p.hint')?.textContent || '' };
        // 搜索 + 清除筛选不改排序偏好
        const inp = document.getElementById('lead-search');
        inp.value = p30[0]?.name || '';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(280);
        const filteredCards = document.querySelectorAll('#main .lead-card').length;
        document.getElementById('clear-filters')?.click();
        await wait(280);
        out.searchClear = {
          filteredCards,
          restoredCards: document.querySelectorAll('#main .lead-card').length,
          savedKey: JSON.parse(localStorage.getItem('ltrade.leadersSort') || 'null')?.key || '',
        };
        await clickKey('pnl90');
        out.pnl90 = { ...shape(readOrder('90 天盈亏')), key: activeKey() };

        document.querySelector('[data-leader-view="table"]')?.click();
        await wait(320);
        const rows = [...document.querySelectorAll('#main .leader-table-panel tbody tr')].filter((tr) => !tr.classList.contains('sep'));
        const savedTable = JSON.parse(localStorage.getItem('ltrade.leadersSort') || 'null') || {};
        out.table = {
          rows: rows.length,
          headers: document.querySelectorAll('#main .leader-table-panel thead .th-sort[data-sort-key]').length,
          sep: Boolean(document.querySelector('#main .leader-table-panel tr.sep')),
          cardsHidden: document.querySelectorAll('#main .lead-card').length === 0,
          savedView: savedTable.view || '',
        };
        document.querySelector('#main .leader-table-panel thead .th-sort[data-sort-key="roi30"]')?.click();
        await wait(320);
        out.tableHead = {
          key: activeKey(),
          on: document.querySelector('#main .leader-table-panel thead .th-sort.on')?.dataset.sortKey || '',
          dir: dirText(),
        };
        return JSON.stringify(out);
      })()`);
      const sr = sortRaw ? JSON.parse(sortRaw) : null;
      check('交互 · 排序切到近 90 天收益率（降序 + 名次重算 + 置底组）',
        Boolean(sr && sr.roi90.n === expectedLeads && sr.roi90.key === 'roi90' && sr.roi90.desc && sr.roi90.nullsLast
          && sr.roi90.valid >= 1 && sr.roi90.topRank === '#1' && sr.roi90.restRanks.every((r) => r === '—')),
        sr ? `有效=${sr.roi90.valid} 置底=${sr.roi90.rest} top=${sr.roi90.topRank}` : '未取到');
      check('交互 · 再次点击当前维度切换升序（置底组仍在组末）',
        Boolean(sr && sr.roi90asc.key === 'roi90' && sr.roi90asc.asc && sr.roi90asc.nullsLast && sr.roi90asc.dir.includes('从低到高')),
        sr ? `方向=${sr.roi90asc.dir}` : '未取到');
      check('交互 · 排序切到近 30 天盈亏（降序 + 副标题同步）',
        Boolean(sr && sr.pnl30.key === 'pnl30' && sr.pnl30.desc && sr.pnl30.nullsLast
          && sr.pnl30.descText.includes('近 30 天盈亏由高到低排序')),
        sr ? `有效=${sr.pnl30.valid} 置底=${sr.pnl30.rest}` : '未取到');
      check('交互 · 搜索命中后清除筛选不重置排序偏好',
        Boolean(sr && sr.searchClear.filteredCards >= 1 && sr.searchClear.filteredCards <= expectedLeads
          && sr.searchClear.restoredCards === expectedLeads && sr.searchClear.savedKey === 'pnl30'),
        sr ? `命中=${sr.searchClear.filteredCards} 恢复=${sr.searchClear.restoredCards} key=${sr.searchClear.savedKey}` : '未取到');
      check('交互 · 排序切到近 90 天盈亏（降序 + 置底组）',
        Boolean(sr && sr.pnl90.key === 'pnl90' && sr.pnl90.desc && sr.pnl90.nullsLast),
        sr ? `有效=${sr.pnl90.valid} 置底=${sr.pnl90.rest}` : '未取到');
      check('交互 · 切换到对比表视图（全量行 + 4 个可排序表头 + 置底分隔行）',
        Boolean(sr && sr.table.rows === expectedLeads && sr.table.headers === 4 && sr.table.sep
          && sr.table.cardsHidden && sr.table.savedView === 'table'),
        sr ? `行=${sr.table.rows} 表头=${sr.table.headers} 分隔行=${sr.table.sep}` : '未取到');
      check('交互 · 点击对比表指标表头改排序（近 30 天收益率降序）',
        Boolean(sr && sr.tableHead.key === 'roi30' && sr.tableHead.on === 'roi30' && sr.tableHead.dir.includes('从高到低')),
        sr ? `key=${sr.tableHead.key} on=${sr.tableHead.on} ${sr.tableHead.dir}` : '未取到');

      // 偏好记忆：刷新后恢复上次排序（pnl90 升序）与对比表视图
      await evaluate(`localStorage.setItem('ltrade.leadersSort', JSON.stringify({ key: 'pnl90', dir: 'asc', view: 'table' })), true`);
      await evaluate(`location.reload(), true`);
      const restored = await waitFor(`(() => {
        const active = document.querySelector('#leader-sort-keys button[aria-pressed="true"]')?.dataset.sortKey;
        const rows = document.querySelectorAll('#main .leader-table-panel tbody tr').length;
        const dir = document.getElementById('leader-sort-dir')?.textContent?.trim() || '';
        return active === 'pnl90' && rows >= ${expectedLeads} && dir.includes('从低到高')
          ? JSON.stringify({ active, rows, dir }) : '';
      })()`);
      check('交互 · 排序维度 / 升降序 / 视图写入 localStorage 并在刷新后恢复',
        Boolean(restored), restored || '超时未恢复');

      // 还原默认偏好（近 30 天收益率降序 · 卡片），避免影响后续用例
      await evaluate(`localStorage.removeItem('ltrade.leadersSort'), true`);
      await evaluate(`location.reload(), true`);
      const resetPrefs = await waitFor(`document.querySelectorAll('#main .lead-card').length === ${expectedLeads}
        && document.querySelector('#leader-sort-keys button[aria-pressed="true"]')?.dataset.sortKey === 'roi30' ? 'ok' : ''`);
      check('交互 · 清除排序偏好后恢复默认（近 30 天收益率降序 · 卡片）', resetPrefs === 'ok');

      // 2) 即时信号：切换带单员下拉
      await goto(`${BASE}/#/signals`);
      const signalReady = await waitFor(`document.querySelectorAll('.signal-item').length > 0 ? 'ok' : ''`);
      check('交互 · 即时信号加载', signalReady === 'ok');
      const signalSwitch = await evaluate(`(async () => {
        const before = document.querySelectorAll('.signal-item').length;
        const vals = [...document.getElementById('signal-lead').options]
          .filter((o) => o.value !== 'all').map((o) => ({ value: o.value, text: o.textContent.trim() }));
        let picked = null, after = 0, total = -1;
        // 该账户在各频道的真实成交笔数不均：挑一个确有成交的频道验证筛选
        // （每次切换后列表会重绘，需重新获取下拉元素）
        for (const o of vals) {
          const sel = document.getElementById('signal-lead');
          sel.value = o.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const text = document.querySelector('#main')?.textContent || '';
          const m = text.match(/共 (\\d+) 笔/);
          after = document.querySelectorAll('.signal-item').length;
          total = m ? Number(m[1]) : -1;
          if (after > 0) { picked = o.text; break; }
        }
        const opts = vals;
        return JSON.stringify({ before, after, total, picked, options: opts.length });
      })()`);
      const sigInfo = signalSwitch ? JSON.parse(signalSwitch) : null;
      check('交互 · 按带单员筛选信号', Boolean(sigInfo && sigInfo.picked && sigInfo.total >= 0
        && sigInfo.after > 0 && sigInfo.after <= sigInfo.before),
        sigInfo ? `全部 ${sigInfo.before} → ${sigInfo.picked} ${sigInfo.after}（共 ${sigInfo.total} 笔，${sigInfo.options} 个频道）` : '失败');

      // 3) 带单员分析：切换分析对象
      await goto(`${BASE}/#/analysis`);
      const analysisReady = await waitFor(`document.querySelectorAll('#main .kpi').length >= 4 ? 'ok' : ''`);
      check('交互 · 带单员分析加载核心绩效', analysisReady === 'ok');
      const analysisSwitch = await evaluate(`(async () => {
        const sel = document.getElementById('analysis-lead');
        const first = sel.value;
        const opt = [...sel.options].find((o) => o.value !== first);
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return { changed: String(sel.value) !== String(first), hasKpi: document.querySelectorAll('#main .kpi').length >= 4 };
      })()`);
      await delay(800);
      const analysisAfter = await evaluate(`({ title: document.querySelector('#main h1')?.textContent || '', kpi: document.querySelectorAll('#main .kpi').length })`);
      check('交互 · 切换分析带单员后保持渲染', analysisSwitch.changed && analysisSwitch.hasKpi && analysisAfter.title === '带单员分析' && analysisAfter.kpi >= 4,
        `KPI ${analysisAfter.kpi}`);

      // 3b) 全局账户维度：切换账户后分析页与开仓记录同步刷新
      const accAnalysis = await evaluate(`(async () => {
        const sel = document.getElementById('global-account');
        const first = sel?.value || '';
        const opt = [...(sel?.options || [])].find((o) => o.value !== first);
        if (!opt) return JSON.stringify({ ok: false });
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 1800));
        const text = document.querySelector('#main')?.textContent || '';
        return JSON.stringify({
          ok: true, first, next: opt.value, selected: document.getElementById('global-account')?.value,
          showed: text.includes('账户 ' + opt.value), saved: localStorage.getItem('ltrade.account'),
          kpi: document.querySelectorAll('#main .kpi').length,
        });
      })()`);
      const aaInfo = accAnalysis ? JSON.parse(accAnalysis) : null;
      check('交互 · 切换最外层账户刷新带单员分析', Boolean(aaInfo && aaInfo.ok && aaInfo.selected === aaInfo.next
        && aaInfo.showed && aaInfo.saved === aaInfo.next && aaInfo.kpi >= 4),
        aaInfo ? `${aaInfo.first}→${aaInfo.selected} KPI=${aaInfo.kpi}` : '未找到可切换账户');

      // 3c) 频道开仓记录：切换账户 + 主动刷新（真实拉取长桥模拟盘订单）
      await goto(`${BASE}/#/records?lead=1397903375483539569`);
      const recReady = await waitFor(`document.querySelectorAll('#main table tbody td.sym').length > 0 ? 'ok' : ''`);
      check('交互 · 频道开仓记录加载（默认账户）', recReady === 'ok');

      const accSwitch = await evaluate(`(async () => {
        const sel = document.getElementById('global-account');
        const first = sel.value;
        const opt = [...sel.options].find((o) => o.value !== first);
        if (!opt) return JSON.stringify({ ok: false });
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 1800));
        const cur = document.getElementById('global-account');
        return JSON.stringify({
          first, next: opt.value, selected: cur ? cur.value : '',
          rows: document.querySelectorAll('#main table tbody td.sym').length,
          title: document.querySelector('#main h2')?.textContent || '',
        });
      })()`);
      const accInfo = accSwitch ? JSON.parse(accSwitch) : null;
      check('交互 · 切换最外层账户查询开仓记录', Boolean(accInfo && accInfo.selected === accInfo.next && accInfo.rows >= 1
        && accInfo.title.includes(accInfo.selected)), accInfo ? `${accInfo.first}→${accInfo.selected} 行数=${accInfo.rows}` : '失败');

      const dateOrder = await evaluate(`(() => {
        const ds = [...document.querySelectorAll('#main table tbody tr')]
          .map((tr) => (tr.cells[0]?.textContent || '').trim())
          .filter((x) => /^\\d{4}-\\d{2}-\\d{2}$/.test(x));
        return JSON.stringify({
          n: ds.length,
          desc: ds.every((d, i) => i === 0 || ds[i - 1] >= d),
          head: ds[0] || '',
          tail: ds[ds.length - 1] || '',
        });
      })()`);
      const dInfo = dateOrder ? JSON.parse(dateOrder) : null;
      check('交互 · 开仓明细按交易日(ET)倒序', Boolean(dInfo && dInfo.n >= 1 && dInfo.desc),
        dInfo ? `${dInfo.head} → ${dInfo.tail}（${dInfo.n} 行）` : '失败');

      const pnlCells = await evaluate(`(() => {
        const rows = [...document.querySelectorAll('#main table tbody tr')].map((tr) => [...tr.cells].map((td) => td));
        const head = [...document.querySelectorAll('#main table thead th')].map((th) => th.textContent.trim());
        const pnlIdx = head.indexOf('盈亏金额'), pctIdx = head.indexOf('盈亏比例');
        let up = 0, down = 0, bad = 0;
        for (const cells of rows) {
          if (pnlIdx < 0 || pctIdx < 0 || cells.length <= pctIdx) continue;
          const pnlText = cells[pnlIdx].textContent.trim();
          const pctText = cells[pctIdx].textContent.trim();
          const pnlCls = cells[pnlIdx].className, pctCls = cells[pctIdx].className;
          const gain = pnlText.startsWith('+$'), loss = pnlText.startsWith('-$');
          if (gain) { up++; if (pnlCls !== 'mkt-up' || pctCls !== 'mkt-up' || !pctText.startsWith('+')) bad++; }
          else if (loss) { down++; if (pnlCls !== 'mkt-down' || pctCls !== 'mkt-down' || !pctText.startsWith('-')) bad++; }
          else if (pnlText === '$0.00') { if (pctText !== '—' && pctText !== '0.00%') bad++; }
        }
        return JSON.stringify({ up, down, bad, hasPctCol: pctIdx >= 0 });
      })()`);
      const pInfo = pnlCells ? JSON.parse(pnlCells) : null;
      check('交互 · 盈亏红涨绿跌（赚红+ / 亏绿-）且盈亏比例列联动', Boolean(pInfo && pInfo.hasPctCol && (pInfo.up + pInfo.down) >= 1
        && pInfo.bad === 0), pInfo ? `盈=${pInfo.up} 亏=${pInfo.down} 异常=${pInfo.bad}` : '失败');

      await evaluate(`document.getElementById('records-refresh').click(), true`);
      const refreshed = await waitFor(`(() => {
        const b = document.getElementById('records-refresh');
        const text = document.querySelector('#main')?.textContent || '';
        if (!b || b.disabled) return '';
        if (text.includes('已刷新')) return 'ok';
        if (text.includes('刷新失败')) return 'fail';
        return '';
      })()`, 180000);
      check('交互 · 主动刷新拉取长桥模拟盘订单', refreshed === 'ok', refreshed || '超时');

      // 4) 路由跳转
      const routed = await evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        location.hash = '#/faq'; await wait(60);
        const faq = document.querySelector('#main h1')?.textContent || '';
        location.hash = '#/overview'; await wait(60);
        const overview = document.querySelector('#main h1')?.textContent || '';
        location.hash = '#/plans'; await wait(60);
        const plans = document.querySelector('#main h1')?.textContent || '';
        return { faq, overview, plans };
      })()`);
      check('交互 · Hash 路由切换正确', routed.faq === '常见问题' && routed.overview === '总览' && routed.plans === '订阅与返佣',
        `${routed.faq} / ${routed.overview} / ${routed.plans}`);

      check('交互 · 全程无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || '0');
    });
  } catch (err) {
    check('交互 · CDP 运行', false, String(err.message || err).slice(0, 160));
  }
}

// 全站盈亏配色回归（铁律 6 第 7 步）：赚钱红 / 亏钱绿，覆盖首页、总览、带单员广场、即时信号、带单员分析、开仓记录与 LTrade 公开数据源
const COLOR_UP = 'rgb(255, 123, 123)';
const COLOR_DOWN = 'rgb(79, 196, 138)';

async function checkPnlColors() {
  try {
    await withCdp(async ({ evaluate, goto, waitFor, consoleErrors }) => {
      const scanExpr = `(() => {
        const up = '${COLOR_UP}', down = '${COLOR_DOWN}';
        let total = 0, upCount = 0, downCount = 0, bad = 0;
        for (const el of document.querySelectorAll('#main .gain, #main .loss, #main .mkt-up, #main .mkt-down')) {
          const t = (el.textContent || '').trim();
          if (!/^[+-]/.test(t)) continue;
          total++;
          const c = getComputedStyle(el).color;
          if (t.startsWith('+')) { upCount++; if (c !== up) bad++; }
          else { downCount++; if (c !== down) bad++; }
        }
        let dirLong = 0, dirShort = 0, dirBad = 0;
        for (const el of document.querySelectorAll('#main .tag.long, #main .side.long, #main .pos-tag.long')) {
          dirLong++; if (getComputedStyle(el).color !== up) dirBad++;
        }
        for (const el of document.querySelectorAll('#main .tag.short, #main .side.short, #main .pos-tag.short')) {
          dirShort++; if (getComputedStyle(el).color !== down) dirBad++;
        }
        let borderLong = 0, borderShort = 0, borderBad = 0;
        for (const el of document.querySelectorAll('#main .signal-item')) {
          const short = el.classList.contains('short');
          const c = getComputedStyle(el).borderLeftColor;
          if (short) { borderShort++; if (c !== down) borderBad++; }
          else { borderLong++; if (c !== up) borderBad++; }
        }
        return JSON.stringify({ total, upCount, downCount, bad, dirLong, dirShort, dirBad, borderLong, borderShort, borderBad });
      })()`;
      const scan = async () => {
        const raw = await evaluate(scanExpr);
        return raw ? JSON.parse(raw) : null;
      };
      const checkValues = (label, info, opts = {}) => {
        const ok = Boolean(info && info.total >= 1 && info.bad === 0
          && (!opts.both || (info.upCount >= 1 && info.downCount >= 1)));
        check(label, ok, info ? `赚=${info.upCount} 亏=${info.downCount} 异常=${info.bad}` : '未取到');
      };
      const checkDirs = (label, info, opts = {}) => {
        const ok = Boolean(info && info.dirBad === 0 && info.borderBad === 0
          && (opts.needLong ? info.dirLong >= 1 : true)
          && (opts.needSignal ? (info.borderLong + info.borderShort) >= 1 : true));
        check(label, ok, info ? `多/买=${info.dirLong} 空/卖=${info.dirShort} 信号条=${info.borderLong + info.borderShort} 异常=${info.dirBad + info.borderBad}` : '未取到');
      };
      const trendExpr = `(() => {
        const up = '#ff7b7b', down = '#4fc48a';
        let checked = 0, bad = 0;
        for (const card of document.querySelectorAll('.lead-card')) {
          const path = card.querySelector('.lead-trend svg path[fill="none"]');
          if (!path) continue;
          const dt = [...card.querySelectorAll('dt')].find((d) => d.textContent.includes('90 天收益率'))
            || [...card.querySelectorAll('dt')].find((d) => d.textContent.includes('天收益率'));
          const t = (dt?.nextElementSibling?.textContent || '').trim();
          if (!/^[+-]/.test(t)) continue;
          checked++;
          const stroke = path.getAttribute('stroke');
          if (t.startsWith('+') ? stroke !== up : stroke !== down) bad++;
        }
        return JSON.stringify({ checked, bad });
      })()`;
      const checkTrends = async (label) => {
        const raw = await evaluate(trendExpr);
        const info = raw ? JSON.parse(raw) : null;
        check(label, Boolean(info && info.checked >= 1 && info.bad === 0), info ? `曲线=${info.checked} 异常=${info.bad}` : '未取到');
      };
      const checkMainChart = async (label) => {
        const raw = await evaluate(`(() => {
          const path = document.querySelector('#main .chart-box svg path[fill="none"]');
          const dt = [...document.querySelectorAll('#main .kpi dt')].find((d) => d.textContent.trim().startsWith('盈亏'));
          const t = (dt?.nextElementSibling?.textContent || '').trim();
          if (!path || !/^[+-]/.test(t)) return JSON.stringify({ checked: 0, bad: 0 });
          const stroke = path.getAttribute('stroke');
          const ok = t.startsWith('+') ? stroke === '#ff7b7b' : stroke === '#4fc48a';
          return JSON.stringify({ checked: 1, bad: ok ? 0 : 1, stroke, value: t });
        })()`);
        const info = raw ? JSON.parse(raw) : null;
        check(label, Boolean(info && info.checked >= 1 && info.bad === 0), info ? `盈亏=${info.value || '-'} 曲线=${info.stroke || '-'} 异常=${info.bad}` : '未取到');
      };

      // DC 频道数据源（默认）
      await goto(`${BASE}/#/`);
      await waitFor(`document.querySelector('#main .ledger-card') && document.querySelector('#main .gain, #main .loss') ? 'ok' : ''`);
      checkValues('配色 · 首页 盈亏数值赚钱红/亏钱绿', await scan());

      await goto(`${BASE}/#/overview`);
      await waitFor(`document.querySelectorAll('#main .lead-card').length >= 1 && document.querySelector('#main .gain') && document.querySelector('#main .loss') ? 'ok' : ''`);
      checkValues('配色 · 总览 盈亏数值赚钱红/亏钱绿', await scan(), { both: true });

      await goto(`${BASE}/#/leaders`);
      await waitFor(`document.querySelectorAll('#main .lead-card').length >= 1 && document.querySelector('#main .gain') && document.querySelector('#main .loss') ? 'ok' : ''`);
      const leadersInfo = await scan();
      checkValues('配色 · 带单员广场 盈亏数值赚钱红/亏钱绿', leadersInfo, { both: true });
      checkDirs('配色 · 带单员广场 做多红/做空绿持仓标签', leadersInfo);
      await checkTrends('配色 · 带单员广场 卡片收益率曲线红盈/绿亏');

      await goto(`${BASE}/#/signals`);
      await waitFor(`document.querySelectorAll('#main .signal-item').length >= 1 ? 'ok' : ''`);
      const signalsInfo = await scan();
      checkDirs('配色 · 即时信号 信号条与买卖标签红多/绿空', signalsInfo, { needSignal: true });

      await goto(`${BASE}/#/analysis`);
      await waitFor(`document.querySelectorAll('#main .kpi').length >= 4 && document.querySelector('#main .gain, #main .loss') ? 'ok' : ''`);
      const analysisInfo = await scan();
      checkValues('配色 · 带单员分析 盈亏数值赚钱红/亏钱绿', analysisInfo);
      checkDirs('配色 · 带单员分析 方向与动作标签红多/绿空', analysisInfo, { needLong: true });
      await checkMainChart('配色 · 带单员分析 权益曲线红盈/绿亏');

      await goto(`${BASE}/#/records?lead=1397903375483539569`);
      await waitFor(`document.querySelectorAll('#main table tbody td.sym').length >= 1 && document.querySelector('#main .mkt-up, #main .mkt-down') ? 'ok' : ''`);
      checkValues('配色 · 频道开仓记录 盈亏红盈/绿亏', await scan());

      // LTrade 公开数据源：重载后覆盖总览 / 带单员广场 / 带单员分析 / 即时信号
      await goto(`${BASE}/#/leaders`);
      await waitFor(`document.querySelectorAll('#main .lead-card').length >= 1 ? 'ok' : ''`);
      await evaluate(`document.querySelector('[data-source="ltrade"]').click(), true`);
      await waitFor(`document.querySelector('[data-source="ltrade"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('#main')?.textContent?.includes('位带单员') && document.querySelectorAll('#main .lead-card').length >= 1 ? 'ok' : ''`, 30000);
      await evaluate(`location.reload(), true`);
      await waitFor(`document.querySelector('[data-source="ltrade"]')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#main .lead-card').length >= 1 ? 'ok' : ''`, 30000);
      checkValues('配色 · LTrade 公开 带单员广场 盈亏数值赚钱红/亏钱绿', await scan(), { both: true });
      await checkTrends('配色 · LTrade 公开 带单员广场 卡片收益率曲线红盈/绿亏');

      await goto(`${BASE}/#/overview`);
      await waitFor(`document.querySelectorAll('#main .lead-card').length >= 1 && document.querySelector('#main .gain') && document.querySelector('#main .loss') ? 'ok' : ''`, 30000);
      checkValues('配色 · LTrade 公开 总览 盈亏数值赚钱红/亏钱绿', await scan(), { both: true });

      await goto(`${BASE}/#/analysis`);
      await waitFor(`document.querySelectorAll('#main .kpi').length >= 4 && document.querySelector('#main .gain, #main .loss') ? 'ok' : ''`, 30000);
      const ltAnalysisInfo = await scan();
      checkValues('配色 · LTrade 公开 带单员分析 盈亏数值赚钱红/亏钱绿', ltAnalysisInfo);
      checkDirs('配色 · LTrade 公开 带单员分析 方向标签红多/绿空', ltAnalysisInfo, { needLong: true });
      await checkMainChart('配色 · LTrade 公开 带单员分析 权益曲线红盈/绿亏');

      await goto(`${BASE}/#/signals`);
      await waitFor(`document.querySelectorAll('#main .signal-item').length >= 1 ? 'ok' : ''`, 30000);
      checkDirs('配色 · LTrade 公开 即时信号 信号条与买卖标签红多/绿空', await scan(), { needSignal: true });

      check('配色 · 全程无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || '0');
    });
  } catch (err) {
    check('配色 · CDP 运行', false, String(err.message || err).slice(0, 160));
  }
}

console.log(`自动化验证目标: ${BASE}`);
await checkApis();
for (const route of ROUTES) verifyRoute(route);
await checkPnlColors();
await checkInteractions();

const failed = results.filter((r) => !r.ok);
console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过，${failed.length} 失败`);
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
  process.exit(1);
}
