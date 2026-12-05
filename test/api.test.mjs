// Тесты API на фиктивном Entur: `npm test`. Интернет не нужен, зависимостей нет (встроенный node:test).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { startFakeEntur } from './fake-entur.mjs';

const FAKE_PORT = 4411;
const APP_PORT = 4412;
const BASE = `http://localhost:${APP_PORT}`;
let fake;
let app;

before(async () => {
  fake = await startFakeEntur(FAKE_PORT);
  app = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      ENTUR_GEOCODER_URL: `http://localhost:${FAKE_PORT}/geocoder/v3`,
      ENTUR_JOURNEY_PLANNER_URL: `http://localhost:${FAKE_PORT}/graphql`
    },
    stdio: 'ignore'
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch { /* сервер ещё поднимается */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => {
  app?.kill();
  fake?.close();
});

const get = async (path) => {
  const res = await fetch(BASE + path);
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};

test('поиск находит место и остановку', async () => {
  const { status, body } = await get('/api/search?q=test');
  assert.equal(status, 200);
  assert.ok(body.results.some((r) => r.layer === 'place' && r.name === 'Testby'));
  assert.ok(body.results.some((r) => r.layer === 'stopPlace' && r.id.startsWith('NSR:StopPlace:')));
});

test('поиск отклоняет слишком короткий запрос', async () => {
  const { status, body } = await get('/api/search?q=a');
  assert.equal(status, 400);
  assert.equal(body.code, 'bad_request');
});

test('остановки рядом: радиус и сортировка по расстоянию', async () => {
  const { status, body } = await get('/api/stops?lat=59.9111&lon=10.7528&radius=0.5&modes=bus');
  assert.equal(status, 200);
  assert.ok(body.stops.length >= 3);
  const d = body.stops.map((s) => s.distanceKm);
  assert.deepEqual(d, [...d].sort((a, b) => a - b));
  assert.ok(body.stops.every((s) => s.types.includes('onstreetBus')), 'только автобусные остановки');
});

test('остановки: режим «все виды» возвращает и железнодорожные', async () => {
  const { body } = await get('/api/stops?lat=59.9111&lon=10.7528&radius=1&modes=all');
  assert.ok(body.stops.some((s) => s.types.includes('railStation')));
});

test('остановки: неверные координаты дают 400', async () => {
  assert.equal((await get('/api/stops?lat=abc&lon=1&radius=1')).status, 400);
  assert.equal((await get('/api/stops?lat=59&lon=10&radius=50')).status, 400);
});

test('отправления: нормализация, задержка, отмена, оператор', async () => {
  const { status, body } = await get('/api/departures?id=NSR:StopPlace:9000');
  assert.equal(status, 200);
  assert.equal(body.name, 'Test stop 1');
  assert.deepEqual(body.authorities, ['Brakar']);
  assert.equal(body.departures.length, 6);
  const delayed = body.departures.find((d) => d.line === '31' && Date.parse(d.expected) > Date.parse(d.aimed));
  assert.ok(delayed, 'есть рейс с задержкой');
  assert.ok(body.departures.some((d) => d.cancelled), 'есть отменённый рейс');
  assert.ok(body.departures.some((d) => d.mode === 'tram' && d.realtime === false));
  assert.ok(Math.abs(body.serverTime - Date.now()) < 5000);
});

test('отправления: неизвестная остановка даёт 404, неверный id даёт 400', async () => {
  assert.equal((await get('/api/departures?id=NSR:StopPlace:1')).status, 404);
  assert.equal((await get('/api/departures?id=x')).status, 400);
  assert.equal((await get('/api/departures?id=NSR:StopPlace:1;drop')).status, 400);
});

test('лимит Entur превращается в 429 с кодом rate_limited', async () => {
  const { status, body } = await get('/api/search?q=ratelimit');
  assert.equal(status, 429);
  assert.equal(body.code, 'rate_limited');
});

test('тарифы: известный оператор, три языка, цены сходятся с таблицей', async () => {
  const { body } = await get('/api/fares?authority=Brakar');
  assert.equal(body.known, true);
  assert.equal(body.single.adult[0], 48);
  assert.equal(body.single.adult.length, body.single.reduced.length);
  for (const lang of ['ru', 'en', 'no']) {
    assert.ok(body.notes[lang].length > 0, `notes.${lang}`);
    assert.ok(body.zoneLabel[lang], `zoneLabel.${lang}`);
  }
});

test('тарифы: оператор Agder находится, неизвестный получает ссылку на сайт', async () => {
  assert.equal((await get('/api/fares?authority=Agder%20Kollektivtrafikk')).body.id, 'akt');
  const unknown = (await get('/api/fares?authority=Atb')).body;
  assert.equal(unknown.known, false);
  assert.match(unknown.site, /^https:\/\//);
});

test('каждая таблица цен согласована: одинаковое число зон у взрослых и льготных', async () => {
  for (const name of ['Brakar', 'Agder', 'Ruter']) {
    const { body } = await get(`/api/fares?authority=${name}`);
    assert.equal(body.single.adult.length, body.single.reduced.length, name);
    if (body.onboard) assert.equal(body.onboard.adult.length, body.single.adult.length, name);
  }
});

test('защита статики от выхода за папку public', async () => {
  const res = await fetch(`${BASE}/%2e%2e/server.js`);
  assert.ok([403, 404].includes(res.status));
  assert.equal((await fetch(`${BASE}/`)).status, 200);
});

test('метод кроме GET отклоняется', async () => {
  const res = await fetch(`${BASE}/api/search?q=test`, { method: 'POST' });
  assert.equal(res.status, 405);
});

test('заголовок Referrer-Policy пропускает Referer (иначе тайлы OpenStreetMap блокируются)', async () => {
  const res = await fetch(`${BASE}/`);
  const policy = res.headers.get('referrer-policy');
  assert.ok(policy && policy !== 'no-referrer' && policy !== 'same-origin', `policy=${policy}`);
});
