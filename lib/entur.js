// Клиент Entur: Geocoder v3 (поиск и остановки рядом) и Journey Planner v3 (отправления).
// Документация: https://developer.entur.no/docs/open-services/geocoder
//               https://developer.entur.no/docs/open-services/journey-planner

// Адреса можно подменить переменными окружения (так тесты ходят в фиктивный Entur).
const GEOCODER = process.env.ENTUR_GEOCODER_URL || 'https://api.entur.io/geocoder/v3';
const JOURNEY_PLANNER = process.env.ENTUR_JOURNEY_PLANNER_URL || 'https://api.entur.io/journey-planner/v3/graphql';

// Entur требует заголовок ET-Client-Name вида "компания-приложение".
// Без него жёсткие лимиты (30 запросов в минуту на поиск маршрутов, 60 на остальное).
const CLIENT_NAME = process.env.ET_CLIENT_NAME || 'busstider-local';

// code: rate_limited | upstream_timeout | upstream_failed. Клиент переводит код на язык интерфейса,
// message нужен только для логов и отладки.
export class UpstreamError extends Error {
  constructor(status, code, message, retryAt = null) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.retryAt = retryAt;
  }
}

// Небольшой кэш с временем жизни. Чтобы не долбить Entur одинаковыми запросами.
export class TtlCache {
  constructor(maxSize = 500) {
    this.maxSize = maxSize;
    this.map = new Map();
  }
  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key, value, ttlMs) {
    if (this.map.size >= this.maxSize) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { value, expires: Date.now() + ttlMs });
  }
}

const cache = new TtlCache();

async function request(url, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: {
        Accept: 'application/json',
        'ET-Client-Name': CLIENT_NAME,
        ...options.headers
      },
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new UpstreamError(504, 'upstream_timeout', 'Entur did not answer within 8 seconds');
    throw new UpstreamError(502, 'upstream_failed', `Could not reach Entur: ${err.cause?.code || err.message}`);
  }
  if (res.status === 429) {
    throw new UpstreamError(429, 'rate_limited', 'Entur rate limit hit', res.headers.get('Rate-Limit-Expiry-Time'));
  }
  if (!res.ok) throw new UpstreamError(502, 'upstream_failed', `Entur answered with status ${res.status}`);
  return res.json();
}

async function cached(key, ttlMs, load) {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = await load();
  cache.set(key, value, ttlMs);
  return value;
}

function toPlace(feature) {
  const p = feature.properties || {};
  const [lon, lat] = feature.geometry?.coordinates || [];
  return {
    id: p.id,
    name: p.names?.default || p.names?.display || '',
    label: p.names?.display || p.names?.default || '',
    layer: p.layer,
    locality: p.address?.locality || null,
    types: p.stopPlaceTypes || [],
    modes: (p.transportModes || []).map((m) => m.mode),
    distanceKm: typeof p.distance === 'number' ? p.distance : null,
    lat,
    lon
  };
}

// Поиск города, района или остановки по тексту.
export function search(q, focus) {
  const params = new URLSearchParams({ q, limit: '8', lang: 'no', layers: 'stopPlace,place' });
  if (focus) {
    params.set('lat', String(focus.lat));
    params.set('lon', String(focus.lon));
  }
  const url = `${GEOCODER}/autocomplete?${params}`;
  return cached(url, 60_000, async () => {
    const data = await request(url);
    return (data.features || []).map(toPlace).filter((p) => p.id && p.lat != null);
  });
}

// Остановки вокруг точки. radiusKm — в километрах (десятичные допустимы).
export function stopsNear({ lat, lon, radiusKm, busOnly }) {
  const params = new URLSearchParams({
    lat: lat.toFixed(4),
    lon: lon.toFixed(4),
    radius: radiusKm.toFixed(2),
    limit: '100',
    lang: 'no'
  });
  // Сам по себе stopPlaceTypes оставляет только остановки этих типов.
  if (busOnly) params.set('stopPlaceTypes', 'onstreetBus,busStation');
  else params.set('layers', 'stopPlace');
  const url = `${GEOCODER}/reverse?${params}`;
  return cached(url, 5 * 60_000, async () => {
    const data = await request(url);
    return (data.features || []).map(toPlace).filter((p) => p.id && p.lat != null);
  });
}

const DEPARTURES_QUERY = `
query Departures($id: String!, $count: Int!, $range: Int!) {
  stopPlace(id: $id) {
    id
    name
    latitude
    longitude
    estimatedCalls(numberOfDepartures: $count, timeRange: $range) {
      realtime
      cancellation
      aimedDepartureTime
      expectedDepartureTime
      destinationDisplay { frontText }
      quay { id publicCode name }
      serviceJourney {
        line {
          id
          publicCode
          name
          transportMode
          authority { id name }
        }
      }
    }
  }
}`;

// Ближайшие отправления с остановки (с учётом реального времени).
export function departures(stopId) {
  const key = `dep:${stopId}`;
  return cached(key, 15_000, async () => {
    const data = await request(JOURNEY_PLANNER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: DEPARTURES_QUERY,
        variables: { id: stopId, count: 40, range: 3 * 60 * 60 }
      })
    });
    if (data.errors?.length) {
      throw new UpstreamError(502, 'upstream_failed', `Entur GraphQL error: ${data.errors[0].message}`);
    }
    const stop = data.data?.stopPlace;
    if (!stop) return null;

    const calls = (stop.estimatedCalls || []).map((c) => {
      const line = c.serviceJourney?.line || {};
      return {
        line: line.publicCode || line.name || '?',
        mode: line.transportMode || 'unknown',
        destination: c.destinationDisplay?.frontText || line.name || '',
        platform: c.quay?.publicCode || null,
        authority: line.authority?.name || null,
        aimed: c.aimedDepartureTime,
        expected: c.expectedDepartureTime || c.aimedDepartureTime,
        realtime: Boolean(c.realtime),
        cancelled: Boolean(c.cancellation)
      };
    });

    const authorities = [...new Set(calls.map((c) => c.authority).filter(Boolean))];
    return { id: stop.id, name: stop.name, lat: stop.latitude, lon: stop.longitude, authorities, departures: calls };
  });
}
