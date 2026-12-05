// Фиктивный Entur ТОЛЬКО для автоматических тестов (`npm test`).
// Отвечает в том же формате, что настоящие Geocoder v3 и Journey Planner v3,
// но данные тут тестовые: названия вида "Test stop", координаты рядом с центром Осло.
// Сайт в обычном режиме (`npm start`) к этому серверу не обращается.

import http from 'node:http';

export const PLACES = [
  { id: 'KVE:PlaceName:1', name: 'Testby', label: 'Testby, Testfylke', lat: 59.9111, lon: 10.7528 }
];

export const STOPS = Array.from({ length: 6 }, (_, i) => ({
  id: `NSR:StopPlace:${9000 + i}`,
  name: `Test stop ${i + 1}`,
  lat: 59.9111 + (i - 2) * 0.0012,
  lon: 10.7528 + (i % 3) * 0.0015,
  types: i === 5 ? ['railStation'] : ['onstreetBus']
}));

const feature = (p, extra = {}) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
  properties: {
    id: p.id,
    names: { default: p.name, display: p.label || p.name },
    layer: p.types ? 'stopPlace' : 'place',
    address: { locality: 'Testby' },
    stopPlaceTypes: p.types || [],
    transportModes: [{ mode: 'bus' }],
    source: p.types ? 'nsr' : 'kartverket-stedsnavn',
    ...extra
  }
});

function distanceKm(aLat, aLon, bLat, bLon) {
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(x));
}

function departuresFor(stopId) {
  const base = Date.now();
  const mk = (line, mode, dest, minutes, extra = {}) => ({
    realtime: true,
    cancellation: false,
    aimedDepartureTime: new Date(base + minutes * 60_000).toISOString(),
    expectedDepartureTime: new Date(base + minutes * 60_000).toISOString(),
    destinationDisplay: { frontText: dest },
    quay: { id: `${stopId}-1`, publicCode: 'A', name: 'Test stop' },
    serviceJourney: { line: { id: `T:Line:${line}`, publicCode: line, name: dest, transportMode: mode, authority: { id: 'BRA:Authority:BRA', name: 'Brakar' } } },
    ...extra
  });
  return [
    mk('31', 'bus', 'Testsentrum', 3),
    mk('31', 'bus', 'Testsentrum', 13, { expectedDepartureTime: new Date(base + 16 * 60_000).toISOString() }),
    mk('31', 'bus', 'Testsentrum', 23, { cancellation: true }),
    mk('31', 'bus', 'Testsentrum', 33),
    mk('250', 'bus', 'Testflyplass', 7),
    mk('11', 'tram', 'Testhavn', 9, { realtime: false })
  ];
}

export function startFakeEntur(port) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (!req.headers['et-client-name']) return json(403, { error: 'ET-Client-Name missing' });

    if (url.pathname === '/geocoder/v3/autocomplete') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      if (q === 'ratelimit') return json(429, {}, { 'Rate-Limit-Expiry-Time': 'soon' });
      const hits = [...PLACES, ...STOPS].filter((p) => p.name.toLowerCase().includes(q));
      return json(200, { type: 'FeatureCollection', features: hits.map((p) => feature(p)) });
    }

    if (url.pathname === '/geocoder/v3/reverse') {
      const lat = Number(url.searchParams.get('lat'));
      const lon = Number(url.searchParams.get('lon'));
      const radius = Number(url.searchParams.get('radius'));
      const types = (url.searchParams.get('stopPlaceTypes') || '').split(',').filter(Boolean);
      const found = STOPS
        .map((s) => ({ s, d: distanceKm(lat, lon, s.lat, s.lon) }))
        .filter(({ s, d }) => d <= radius && (!types.length || s.types.some((t) => types.includes(t))))
        .sort((a, b) => a.d - b.d);
      return json(200, { type: 'FeatureCollection', features: found.map(({ s, d }) => feature(s, { distance: Math.round(d * 1000) / 1000 })) });
    }

    if (url.pathname === '/graphql' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { variables } = JSON.parse(body);
        const stop = STOPS.find((s) => s.id === variables.id);
        if (!stop) return json(200, { data: { stopPlace: null } });
        json(200, { data: { stopPlace: { id: stop.id, name: stop.name, latitude: stop.lat, longitude: stop.lon, estimatedCalls: departuresFor(stop.id) } } });
      });
      return;
    }

    json(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

// Запуск отдельно: node test/fake-entur.mjs 4010
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2]) || 4010;
  await startFakeEntur(port);
  console.log(`Fake Entur (test data) on http://localhost:${port}`);
}
