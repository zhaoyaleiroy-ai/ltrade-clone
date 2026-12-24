// 单元测试（第 3 步门禁）：node:test 内置运行，离线确定性，不访问目标站。
// 覆盖：静态服务、SPA 回退、路径穿越防护、公开接口白名单与参数校验、样本回退与来源标识、方法限制。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let proc;
let base;
let host;
let port;

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env, PORT: '0', HOST: '127.0.0.1', LTRADE_OFFLINE: '1',
        DC_DATA_FILE: path.join(ROOT, 'data', 'dc', '__missing_for_test__.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`服务启动超时: ${out}`));
    }, 8000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/running at (http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, url: m[1] });
      }
    });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务提前退出 code=${code}: ${out}`));
    });
  });
}

before(async () => {
  const started = await startServer();
  proc = started.child;
  base = started.url;
  const u = new URL(base);
  host = u.hostname;
  port = Number(u.port);
});

after(() => {
  proc?.kill();
});

test('首页返回简体中文 SPA 壳', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const html = await res.text();
  assert.match(html, /lang="zh-Hans-CN"/);
  assert.match(html, /LTrade · 合约跟单/);
});

test('静态资源正常返回且类型正确', async () => {
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /text\/javascript/);
});

test('全站盈亏配色为国内习惯：赚钱红 / 亏钱绿', async () => {
  const css = await (await fetch(`${base}/styles.css`)).text();
  const js = await (await fetch(`${base}/app.js`)).text();
  assert.match(css, /--mkt-up:\s*#ff7b7b/);
  assert.match(css, /--mkt-down:\s*#4fc48a/);
  assert.match(css, /\.gain,\s*\.mkt-up\s*\{\s*color:\s*var\(--mkt-up\)/);
  assert.match(css, /\.loss,\s*\.mkt-down\s*\{\s*color:\s*var\(--mkt-down\)/);
  assert.match(css, /\.error-text\s*\{\s*color:\s*var\(--bad\)/);
  assert.doesNotMatch(js, /#82d8b8|#f17b83/);
  assert.match(js, /const CHART_UP = '#ff7b7b'/);
  assert.match(js, /const CHART_DOWN = '#4fc48a'/);
  assert.match(js, /const trendColor = \(v\) => \(Number\(v\) >= 0 \? CHART_UP : CHART_DOWN\)/);
  assert.match(js, /const fmtDrawdown = \(v, d = 1\) =>/);
  assert.match(js, /fmtDrawdown\(perf\?\.drawdown, 1\)/);
  assert.match(js, /class="hint error-text"/);
  assert.doesNotMatch(js, /class="hint loss"/);
});

test('带单员广场交互式排序：4 维度 / 升降序 / 对比表 / 偏好记忆（静态契约）', async () => {
  const js = await (await fetch(`${base}/app.js`)).text();
  const css = await (await fetch(`${base}/styles.css`)).text();
  assert.match(js, /LEADER_SORT_KEYS, leaderMetricOf, sortLeadersByMetric, isLeaderDivergent, mergeLeaderWindows/);
  assert.match(js, /const LEADER_SORT_STORAGE = 'ltrade\.leadersSort'/);
  assert.ok(js.includes('/api/dc/account-leaders?${qs}&days=30') && js.includes('/api/dc/account-leaders?${qs}&days=90'));
  assert.ok(js.includes('sortLeadersByMetric(filtered, sortKey, sortDir)'));
  assert.ok(js.includes('data-leader-view="cards"') && js.includes('data-leader-view="table"'));
  assert.ok(js.includes('id="leader-sort-dir"') && js.includes('id="leader-sort-keys"'));
  assert.ok(js.includes('class="group-sep"') && js.includes('class="lead-rank'));
  assert.ok(js.includes('30/90 天背离') && js.includes('panel leader-table-panel'));
  assert.ok(js.includes("state.leaderSort.dir = 'desc'") && js.includes('persistLeaderSort()'));
  // 切换排序 / 视图不影响搜索与持仓筛选；清除筛选不重置排序偏好
  assert.ok(js.includes("if (btn.dataset.sortKey)") && js.includes("if (btn.dataset.leaderView)"));
  assert.match(css, /\.sort-bar\s*\{[^}]*position:\s*sticky/);
  assert.match(css, /\.lead-trend\s*\{[^}]*inline-size:\s*7rem/);
  assert.match(css, /\.lead-rank\.top\s*\{\s*color:\s*var\(--accent\)/);
  assert.match(css, /\.group-sep\s*\{[^}]*grid-column:\s*1 \/ -1/);
  assert.match(css, /\.th-sort\.on\s*\{\s*color:\s*var\(--accent\)/);
  assert.ok(css.includes('.leader-table-panel') && css.includes('.name-cell'));
});

test('未知路径回退首页（Hash 路由 SPA）', async () => {
  const res = await fetch(`${base}/leaders`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<main id="main"/);
});

test('路径穿越请求被拒绝', async () => {
  const status = await new Promise((resolve, reject) => {
    http.get({ host, port, path: '/..%2f..%2fetc%2fpasswd' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('非白名单接口与非法参数一律 404 且不触达上游', async () => {
  for (const p of [
    '/api/leads',
    '/api/events',
    '/api/snapshot?token=1',
    '/api/lead-trades?lead=abc',
    '/api/lead-trades?lead=123&days=999',
    '/api/unknown',
  ]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 404, `${p} 应返回 404`);
    const body = await res.json();
    assert.equal(body.error, 'endpoint not allowed');
  }
});

test('白名单接口离线回退样本数据并标识来源', async () => {
  const res = await fetch(`${base}/api/snapshot`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-data-source'), 'sample');
  assert.match(res.headers.get('content-type'), /application\/json/);
  const data = await res.json();
  assert.ok(Array.isArray(data.leads) && data.leads.length > 0);
  assert.ok(data.leads[0].id && data.leads[0].name);
});

test('带参白名单接口可用（lead + days）', async () => {
  const res = await fetch(`${base}/api/lead-trades?lead=5075281354358777856&days=30`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(Array.isArray(data.rows));
});

test('非 GET/HEAD 方法返回 405 并带 Allow 头', async () => {
  const res = await fetch(`${base}/api/snapshot`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');
});

test('HEAD 请求返回空体', async () => {
  const res = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text, '');
});

test('DC 频道数据源接口：meta / snapshot / signals 结构与内容', async () => {
  const metaRes = await fetch(`${base}/api/dc/meta`);
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.source, 'dc-forwarder');
  assert.ok(meta.channelsTotal >= 19, `channelsTotal=${meta.channelsTotal}`);
  assert.ok(meta.signals > 0);

  const snapRes = await fetch(`${base}/api/dc/snapshot`);
  assert.equal(snapRes.status, 200);
  assert.match(snapRes.headers.get('x-data-source'), /^dc-(sample|live)$/);
  const snap = await snapRes.json();
  assert.equal(snap.leads.length, meta.leads);
  const lead = snap.leads[0];
  assert.match(String(lead.id), /^\d+$/);
  assert.ok(lead.name && Number.isFinite(lead.balance) && Number.isFinite(lead.roi));
  assert.ok(Array.isArray(lead.holdings));
  assert.ok(Array.isArray(lead.recent));

  const sigRes = await fetch(`${base}/api/dc/signals`);
  assert.equal(sigRes.status, 200);
  const sigs = await sigRes.json();
  assert.ok(sigs.signals.length > 0);
  assert.ok(sigs.signals[0].leadId && sigs.signals[0].actionLabel && sigs.signals[0].time);
});

test('DC 频道数据源接口：单频道绩效 / 成交 / 活动', async () => {
  const snap = await (await fetch(`${base}/api/dc/snapshot`)).json();
  const leadId = String(snap.leads[0].id);
  const perf = await fetch(`${base}/api/dc/lead-performance?lead=${leadId}`);
  assert.equal(perf.status, 200);
  const perfData = (await perf.json()).data;
  assert.ok(Number.isFinite(perfData.roi) && Number.isFinite(perfData.drawdown));
  assert.ok(Array.isArray(perfData.points) && perfData.points.length >= 2);

  const tradesRes = await fetch(`${base}/api/dc/lead-trades?lead=${leadId}&days=30`);
  assert.equal(tradesRes.status, 200);
  const trades = await tradesRes.json();
  assert.equal(trades.ready, true);
  assert.ok(Array.isArray(trades.rows) && Array.isArray(trades.rounds));

  // days 参数参与过滤：1 天窗口的记录数不超过 365 天，且时间都在窗口内
  const meta = await (await fetch(`${base}/api/dc/meta`)).json();
  const day1 = await (await fetch(`${base}/api/dc/lead-trades?lead=${leadId}&days=1`)).json();
  const year1 = await (await fetch(`${base}/api/dc/lead-trades?lead=${leadId}&days=365`)).json();
  assert.ok(day1.rows.length <= year1.rows.length);
  const cutoff = meta.generatedAt - 86400000;
  assert.ok(day1.rows.every((r) => Number(r.time) >= cutoff));
  const day1Perf = await (await fetch(`${base}/api/dc/lead-performance?lead=${leadId}&days=1`)).json();
  assert.ok(day1Perf.data.points.length >= 2);
  assert.ok(Number(day1Perf.data.points[day1Perf.data.points.length - 1][0]) >= cutoff);

  const actRes = await fetch(`${base}/api/dc/lead-activity?lead=${leadId}`);
  assert.equal(actRes.status, 200);
  const act = await actRes.json();
  assert.ok(act.core && Array.isArray(act.points));
});

test('DC 接口参数校验与未知路径拒绝', async () => {
  const invalidLead = await fetch(`${base}/api/dc/lead-trades?lead=abc`);
  assert.equal(invalidLead.status, 400);
  const badDays = await fetch(`${base}/api/dc/lead-trades?lead=1461252227502051350&days=999`);
  assert.equal(badDays.status, 400);
  const missing = await fetch(`${base}/api/dc/lead-performance?lead=999999999`);
  assert.equal(missing.status, 404);
  for (const p of ['/api/dc/unknown', '/api/dc/admin']) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 404, `${p} 应返回 404`);
    const body = await res.json();
    assert.equal(body.error, 'endpoint not allowed');
  }
});
