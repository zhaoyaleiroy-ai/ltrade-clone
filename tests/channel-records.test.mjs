// 频道开仓记录看板测试（第 3 步门禁）：
// 覆盖长桥订单同步脚本离线自检、记录接口参数校验/账户切换、主动刷新（成功 / 冷却 / 失败）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sortLeadersByRoi } from '../leader-sort.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_LEAD = '1397903375483539569'; // bi-期权-日内（样本数据含 M2/M14/M21）
const CHILDREN = [];

function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env, PORT: '0', HOST: '127.0.0.1', LTRADE_OFFLINE: '1',
        DC_DATA_FILE: path.join(ROOT, 'data', 'dc', '__missing_for_test__.json'),
        LB_RECORDS_FILE: path.join(ROOT, 'data', 'dc', '__missing_records_for_test__.json'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`服务启动超时: ${out}`)); }, 8000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/running at (http:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve({ child, url: m[1] }); }
    });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务提前退出 code=${code}: ${out}`)); });
    CHILDREN.push(child);
  });
}

let base;
before(async () => {
  const started = await startServer();
  base = started.url;
});

after(() => {
  for (const c of CHILDREN) c?.kill();
});

test('长桥订单同步脚本离线自检（FIFO / 金额 / 状态 / 格式 / 账户分析口径）通过', () => {
  const py = process.env.PYTHON_BIN || 'python3';
  const r = spawnSync(py, [path.join(ROOT, 'scripts', 'longbridge_records_sync.py'), '--self-test'], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /\[self-test\] (\d+)\/\1 passed/, r.stdout);
});

test('按频道 + 账户查询开仓记录（样本源）', async () => {
  const res = await fetch(`${base}/api/dc/channel-records?lead=${SAMPLE_LEAD}&account=M14`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-data-source'), 'dc-sample');
  const body = await res.json();
  assert.equal(body.channel.id, SAMPLE_LEAD);
  assert.equal(body.channel.name, 'bi-期权-日内');
  assert.equal(body.account, 'M14');
  assert.deepEqual(body.accounts.map((a) => a.id), ['M2', 'M14', 'M21']);
  assert.equal(body.rows.length, 9);
  // 交易日(ET)倒序：最新交易日在前，同日内开仓时间倒序
  const keys = body.rows.map((r) => `${r.date} ${r.openTime}`);
  const sortedDesc = [...keys].sort().reverse();
  assert.deepEqual(keys, sortedDesc, '应按交易日(ET)倒序返回');
  const first = body.rows[0];
  for (const k of ['date', 'contract', 'openTime', 'qtyText', 'openAmount', 'avgClosePx', 'closeDetail', 'pnl', 'pnlPct', 'status']) {
    assert.ok(k in first, `行缺少字段 ${k}`);
  }
  assert.equal(first.date, '2026-12-23');
  assert.equal(first.contract, 'AMD 12/28 502.5C');
  assert.equal(first.openTime, '15:58:34');
  assert.equal(first.status, '未平仓');
  assert.equal(first.pnl, 0);
  assert.equal(first.pnlPct, null, '未平仓无盈亏率');
  // 最早一笔（2026-11-17 MSFT）排在最后
  const last = body.rows[body.rows.length - 1];
  assert.equal(last.date, '2026-11-17');
  assert.equal(last.contract, 'MSFT NA 505P');
  assert.equal(last.openTime, '10:22:29');
  assert.equal(last.qtyText, '$7.34 × 2张');
  assert.equal(last.openAmount, 1468);
  assert.equal(last.pnl, 32);
  assert.equal(last.pnlPct, 2.18, '盈亏率 = 32 / 1468 × 100');
  // 盈利单盈亏率：305 / 952 = +32.04%
  const win = body.rows.find((r) => r.contract === 'SPY 12/4 741C');
  assert.ok(win, '缺少 SPY 12/4 741C');
  assert.equal(win.pnl, 305);
  assert.equal(win.pnlPct, 32.04);
  // 亏损单盈亏率：-48 / 884 = -5.43%
  const lose = body.rows.find((r) => r.contract === 'SPY 12/28 731C');
  assert.equal(lose.pnl, -48);
  assert.equal(lose.pnlPct, -5.43);
  assert.equal(body.summary.count, 9);
  assert.equal(body.summary.pnl, 713);
});

test('未传账户时默认首个账户（M2）', async () => {
  const res = await fetch(`${base}/api/dc/channel-records?lead=${SAMPLE_LEAD}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.account, 'M2');
  assert.equal(body.rows.length, 6);
});

test('长桥模拟盘账户列表（样本源）', async () => {
  const res = await fetch(`${base}/api/dc/accounts`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-data-source'), 'dc-sample');
  const body = await res.json();
  assert.deepEqual(body.accounts.map((a) => a.id), ['M2', 'M14', 'M21']);
  assert.ok(body.generatedAt > 0 && body.historyDays > 0);
  assert.ok(Array.isArray(body.channels) && body.channels.length >= 4);
});

test('账户 × 频道分析：真实订单聚合、持仓与曲线（样本源）', async () => {
  const res = await fetch(`${base}/api/dc/account-analysis?lead=${SAMPLE_LEAD}&account=M14`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-data-source'), 'dc-sample');
  const b = await res.json();
  assert.equal(b.account, 'M14');
  assert.equal(b.channel.id, SAMPLE_LEAD);
  assert.equal(b.channel.name, 'bi-期权-日内');
  assert.equal(b.summary.pnl, 713);
  assert.ok(b.summary.invested > 0);
  assert.ok(Math.abs(b.summary.roi - 713 / b.summary.invested) < 1e-4);
  assert.equal(b.holdings.length, 2);
  assert.equal(b.trades.length, 16);
  assert.equal(b.rounds.length, 7);
  assert.ok(b.realized.length >= 1);
  assert.ok(b.points.length >= 2);
  const times = b.trades.map((t) => t.time);
  assert.deepEqual(times, [...times].sort((x, y) => y - x), '成交明细应按时间倒序');
  assert.ok(b.trades.every((t) => t.channelId === SAMPLE_LEAD && t.account === 'M14'));
  // 账户维度：M2 与 M14 数据不同
  const m2 = await (await fetch(`${base}/api/dc/account-analysis?lead=${SAMPLE_LEAD}&account=M2`)).json();
  assert.equal(m2.account, 'M2');
  assert.equal(m2.summary.pnl, 728);
  assert.notEqual(m2.summary.pnl, b.summary.pnl);
  // 无成交记录的频道 × 账户返回空结构而非报错
  const empty = await (await fetch(`${base}/api/dc/account-analysis?lead=999999999999&account=M14`)).status;
  assert.equal(empty, 404);
});

test('账户真实成交明细：按账户聚合并按时间倒序（样本源）', async () => {
  const res = await fetch(`${base}/api/dc/account-trades?account=M14`);
  assert.equal(res.status, 200);
  const b = await res.json();
  assert.equal(b.account, 'M14');
  assert.ok(b.trades.length >= 20);
  assert.ok(b.trades.every((t) => t.account === 'M14' && t.channelName && t.contract && t.action));
  const times = b.trades.map((t) => t.time);
  assert.deepEqual(times, [...times].sort((x, y) => y - x));
  const one = await (await fetch(`${base}/api/dc/account-trades?account=M14&lead=${SAMPLE_LEAD}`)).json();
  assert.ok(one.trades.length >= 1 && one.trades.every((t) => String(t.channelId) === SAMPLE_LEAD));
  assert.ok(one.trades.length < b.trades.length);
});

test('带单员广场（DC 模式）：所选账户真实订单口径、30 天收益率与组末排序（样本源）', async () => {
  const res = await fetch(`${base}/api/dc/account-leaders?account=M14&days=30`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-data-source'), 'dc-sample');
  const b = await res.json();
  assert.equal(b.account, 'M14');
  assert.equal(b.days, 30);
  assert.ok(b.generatedAt > 0 && b.historyDays > 0);
  assert.equal(b.channels.length, 4, '全部频道都应出现（含该账户无成交的频道）');
  const byId = Object.fromEntries(b.channels.map((c) => [c.id, c]));
  const lead = byId[SAMPLE_LEAD];
  assert.equal(lead.name, 'bi-期权-日内');
  // 与带单员分析同一套真实订单数据，按近 30 天窗口重算：
  // 收益率 = (窗口内已实现盈亏 + 窗口内开仓的当前持仓浮盈) ÷ 窗口内开仓成本（期权 ×100、正股 ×1）
  const ana = await (await fetch(`${base}/api/dc/account-analysis?lead=${SAMPLE_LEAD}&account=M14`)).json();
  const cut = b.generatedAt - 30 * 86400000;
  const optRe = /^[A-Z0-9.]{1,6}\d{6}[CP]\d{4,7}\.US$/i;
  let costW = 0;
  let realizedW = 0;
  let tradesW = 0;
  for (const t of ana.trades) {
    if (Number(t.time) < cut) continue;
    tradesW += 1;
    if (t.action === '开仓' || t.action === '加仓') costW += t.price * t.qty * (optRe.test(String(t.lpSymbol || '')) ? 100 : 1);
    else realizedW += t.realized;
  }
  const openPnlW = ana.holdings.filter((h) => Number(h.opened) >= cut).reduce((s, h) => s + h.pnl, 0);
  const roundsW = ana.rounds.filter((r) => Number(r.closed) >= cut);
  assert.ok(tradesW > 0 && costW > 0);
  assert.equal(lead.trades, tradesW);
  assert.equal(lead.invested, Math.round(costW * 100) / 100);
  assert.equal(lead.pnl, Math.round((realizedW + openPnlW) * 100) / 100);
  assert.equal(lead.realized, Math.round(realizedW * 100) / 100);
  assert.equal(lead.unrealized, Math.round(openPnlW * 100) / 100);
  assert.ok(Math.abs(lead.roi - (realizedW + openPnlW) / costW) < 1e-5);
  assert.equal(lead.rounds, roundsW.length);
  assert.equal(lead.wins, roundsW.filter((r) => r.realized > 0).length);
  assert.equal(lead.winRate, roundsW.length ? Math.round((lead.wins / roundsW.length) * 10000) / 10000 : null);
  assert.equal(lead.drawdown, ana.summary.drawdown, '最大回撤取历史窗口口径');
  assert.equal(lead.roiAll, ana.summary.roi, '全窗口收益率保留供对照');
  assert.deepEqual(lead.holdings, ana.holdings, '当前持仓仍为全部真实持仓（不限开仓时间）');
  assert.ok(lead.points.length >= 2 && lead.points.length === ana.points.length);
  assert.notEqual(lead.pnl, ana.summary.pnl, '窗口盈亏与全窗口累计盈亏口径不同');
  // 该账户无成交的频道视为资料不足：收益率置空，排序位于组末
  const missing = b.channels.filter((c) => c.trades === 0);
  assert.ok(missing.length >= 2);
  assert.ok(missing.every((c) => c.roi === null));
  const sorted = sortLeadersByRoi(b.channels, new Map());
  const firstNull = sorted.findIndex((c) => c.roi === null);
  assert.ok(firstNull > 0, '有数据的频道应排在资料不足频道之前');
  assert.ok(sorted.slice(firstNull).every((c) => c.roi === null));
  for (let i = 1; i < firstNull; i++) assert.ok(sorted[i - 1].roi >= sorted[i].roi, '应按近 30 天收益率由高到低');
  // 切换账户：同一频道数字随账户变化
  const m2 = await (await fetch(`${base}/api/dc/account-leaders?account=M2&days=30`)).json();
  assert.equal(m2.account, 'M2');
  const leadM2 = m2.channels.find((c) => c.id === SAMPLE_LEAD);
  assert.ok(leadM2.trades > 0);
  assert.notEqual(leadM2.pnl, lead.pnl);
  // 未传 account 默认首个账户；参数校验
  const def = await (await fetch(`${base}/api/dc/account-leaders`)).json();
  assert.equal(def.account, 'M2');
  assert.equal((await fetch(`${base}/api/dc/account-leaders?account=M99`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-leaders?account=M14&days=0`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-leaders?account=M14&days=abc`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-leaders?account=M14&days=366`)).status, 400);
});

test('账户分析接口参数校验', async () => {
  assert.equal((await fetch(`${base}/api/dc/account-analysis?lead=abc&account=M14`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-analysis?lead=${SAMPLE_LEAD}&account=M99`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-analysis?lead=999999999999999999&account=M14`)).status, 404);
  assert.equal((await fetch(`${base}/api/dc/account-trades?account=M99`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-trades?account=M14&lead=abc`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/account-trades?account=M14&lead=999999999999999999`)).status, 404);
});

test('参数校验：非法 lead / 账户 / 未知频道', async () => {
  assert.equal((await fetch(`${base}/api/dc/channel-records?lead=abc`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/channel-records`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/channel-records?lead=${SAMPLE_LEAD}&account=M99`)).status, 400);
  assert.equal((await fetch(`${base}/api/dc/channel-records?lead=999999999999999999`)).status, 404);
});

test('主动刷新接口只允许 POST；GET 返回 405', async () => {
  const res = await fetch(`${base}/api/dc/records-refresh`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
});

test('主动刷新：调用同步脚本并重读数据；冷却期内不重复执行；失败返回 502', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ltrade-records-'));
  const outFile = path.join(tmp, 'lb-records.json');
  const okScript = path.join(tmp, 'fake_sync_ok.mjs');
  const failScript = path.join(tmp, 'fake_sync_fail.mjs');
  const marker = path.join(tmp, 'runs.log');
  fs.writeFileSync(okScript, `
    import fs from 'node:fs';
    const argv = process.argv.slice(2);
    const i = argv.indexOf('--out');
    const out = argv[i + 1];
    fs.appendFileSync(${JSON.stringify(marker)}, 'ok\\n');
    fs.writeFileSync(out, JSON.stringify({
      generatedAt: Date.now(), generatedAtIso: new Date().toISOString(), historyDays: 90, source: 'sample',
      accounts: [{ id: 'M2', label: 'M2', memberId: 2, aaid: '1' }],
      channels: [{ id: '1397903375483539569', name: 'bi-期权-日内' }],
      rows: { '1397903375483539569': { M2: [{ date: '2026-12-25', contract: 'SPY 12/24 700C', openTime: '09:30:00',
        qtyText: '$1.00 × 1张', openAmount: 100, avgClosePx: 1.5, closeDetail: '09:31:00 1张@$1.50', pnl: 50, status: '已平' }] } },
      errors: [], stats: { orders: 1, filled: 1, matchedOpen: 1, skippedNoFill: 0 },
    }));
  `);
  fs.writeFileSync(failScript, 'console.error("模拟长桥连接失败"); process.exit(2);');
  try {
    const srv = await startServer({
      LTRADE_OFFLINE: '0',
      LB_RECORDS_FILE: outFile, LB_SYNC_PYTHON: process.execPath, LB_SYNC_SCRIPT: okScript,
      LB_SYNC_COOLDOWN_MS: '60000',
    });
    const r1 = await fetch(`${srv.url}/api/dc/records-refresh`, { method: 'POST' });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.success, true);
    assert.equal(b1.throttled, false);
    assert.ok(b1.generatedAt > 0);
    const listed = fs.readFileSync(marker, 'utf8').trim().split('\n');
    assert.equal(listed.length, 1);
    // 刷新后 GET 能读到新数据
    const g = await (await fetch(`${srv.url}/api/dc/channel-records?lead=${SAMPLE_LEAD}&account=M2`)).json();
    assert.equal(g.rows.length, 1);
    assert.equal(g.rows[0].contract, 'SPY 12/24 700C');
    assert.equal(g.rows[0].pnlPct, 50, '旧数据无 pnlPct 时服务端按 盈亏/开仓成本 补齐');
    assert.equal(g.summary.pnl, 50);
    // 冷却期内再次刷新：不再执行脚本
    const r2 = await fetch(`${srv.url}/api/dc/records-refresh`, { method: 'POST' });
    const b2 = await r2.json();
    assert.equal(b2.success, true);
    assert.equal(b2.throttled, true);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1);

    // 失败分支
    const failSrv = await startServer({
      LTRADE_OFFLINE: '0',
      LB_RECORDS_FILE: path.join(tmp, 'never.json'), LB_SYNC_PYTHON: process.execPath,
      LB_SYNC_SCRIPT: failScript, LB_SYNC_COOLDOWN_MS: '0',
    });
    const rf = await fetch(`${failSrv.url}/api/dc/records-refresh`, { method: 'POST' });
    assert.equal(rf.status, 502);
    const bf = await rf.json();
    assert.equal(bf.success, false);
    assert.match(String(bf.detail), /模拟长桥连接失败/);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
