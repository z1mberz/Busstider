// Сервер: отдаёт сайт и маленькое API-прокси к Entur.
// Зависимостей нет, нужен только Node 20+.
//   npm start      запуск на http://localhost:3000
//   npm test       тесты API на фиктивном Entur (без интернета)
//   npm run check  проверка связи с настоящим Entur

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as entur from './lib/entur.js';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');

const fares = JSON.parse(await readFile(join(ROOT, 'data', 'fares.json'), 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // Не no-referrer: тайлы OpenStreetMap без Referer блокируются ("Access blocked").
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data: https://tile.openstreetmap.org",
    "connect-src 'self'"
  ].join('; ')
};

// Ограничение частоты: 120 запросов в минуту с одного адреса.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.start > 60_000) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > 120;
}
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [ip, e] of hits) if (e.start < cutoff) hits.delete(ip);
}, 60_000).unref();

// Все ошибки API: { code, detail? }. Текст на нужном языке подставляет браузер.
function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders });
  res.end(JSON.stringify(body));
}

class BadRequest extends Error {}

function num(value, name, min, max) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n) || n < min || n > max) {
    throw new BadRequest(`${name} must be a number between ${min} and ${max}`);
  }
  return n;
}

function findFares(authority) {
  const name = authority.toLowerCase();
  const operator = fares.operators.find((o) => new RegExp(o.match, 'i').test(name));
  if (operator) return { known: true, ...operator };
  const other = fares.others.find((o) => new RegExp(o.match, 'i').test(name));
  return { known: false, name: other?.name || authority, site: other?.site || fares.fallback.site };
}

async function handleApi(url, res) {
  const q = url.searchParams;

  if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true });

  if (url.pathname === '/api/search') {
    const text = (q.get('q') || '').trim();
    if (text.length < 2 || text.length > 80) throw new BadRequest('q must be 2 to 80 characters');
    const focus = q.has('lat') ? { lat: num(q.get('lat'), 'lat', -90, 90), lon: num(q.get('lon'), 'lon', -180, 180) } : null;
    return sendJson(res, 200, { results: await entur.search(text, focus) });
  }

  if (url.pathname === '/api/stops') {
    const params = {
      lat: num(q.get('lat'), 'lat', -90, 90),
      lon: num(q.get('lon'), 'lon', -180, 180),
      radiusKm: num(q.get('radius'), 'radius', 0.05, 3),
      busOnly: q.get('modes') !== 'all'
    };
    return sendJson(res, 200, { stops: await entur.stopsNear(params) });
  }

  if (url.pathname === '/api/departures') {
    const id = q.get('id') || '';
    if (!/^NSR:StopPlace:\d+$/.test(id)) throw new BadRequest('id must look like NSR:StopPlace:123');
    const stop = await entur.departures(id);
    if (!stop) return sendJson(res, 404, { code: 'not_found' });
    return sendJson(res, 200, { serverTime: Date.now(), ...stop });
  }

  if (url.pathname === '/api/fares') {
    const authority = (q.get('authority') || '').trim().slice(0, 80);
    if (!authority) throw new BadRequest('authority is required');
    return sendJson(res, 200, findFares(authority));
  }

  return sendJson(res, 404, { code: 'not_found' });
}

async function serveStatic(url, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    return res.end();
  }
  if (pathname === '/') pathname = '/index.html';
  const file = resolve(PUBLIC_DIR, '.' + normalize('/' + pathname));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    return res.end('Forbidden');
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache',
      ...SECURITY_HEADERS
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET', ...SECURITY_HEADERS });
      return res.end();
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      if (rateLimited(req.socket.remoteAddress)) {
        return sendJson(res, 429, { code: 'rate_limited' }, { 'Retry-After': '60' });
      }
      return await handleApi(url, res);
    }
    return await serveStatic(url, res);
  } catch (err) {
    if (err instanceof BadRequest) return sendJson(res, 400, { code: 'bad_request', detail: err.message });
    if (err instanceof entur.UpstreamError) {
      console.error(`[entur] ${err.code}: ${err.message}`);
      return sendJson(res, err.status === 429 ? 429 : err.status, { code: err.code, retryAt: err.retryAt });
    }
    console.error(err);
    return sendJson(res, 500, { code: 'internal' });
  }
});

server.listen(PORT, () => {
  console.log(`Busstider: http://localhost:${PORT}`);
});
