// 独立静态服务 + 公开只读接口同源代理
// 只转发目标站白名单内的免登录公开接口，带缓存与请求合并，不转发任何鉴权信息。
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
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
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method Not Allowed');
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
