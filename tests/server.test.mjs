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
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', LTRADE_OFFLINE: '1' },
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
