/* global L */
import { LANGS, FLAGS, t, setLang, getLang, detectLang, locale, pick } from './i18n.js';

const MIN_STOP_ZOOM = 15;
const REFRESH_MS = 20_000;
const START_VIEW = [59.9111, 10.7528]; // Осло, площадь у вокзала
const STOP_ID = /^NSR:StopPlace:\d+$/;

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Oslo' });

const state = {
  map: null,
  markers: new Map(),
  selected: null, // { id, name, lat, lon, types }
  allModes: false,
  stopsAbort: null,
  nearby: null, // null: карта слишком далеко, иначе список остановок
  nearbyState: 'idle', // idle | loading | ready | error
  nearbyError: null,
  dep: null,
  serverOffset: 0,
  modeFilter: 'bus',
  tab: 'board',
  refreshTimer: null,
  tickTimer: null,
  fare: { authority: null, zones: 1, category: 'adult' },
  fareCache: new Map(),
  meMarker: null
};

const $ = (sel) => document.querySelector(sel);
const view = $('#view');

/* ---------- помощники ---------- */

// Собирает DOM без innerHTML, чтобы строки из API не могли внедрить разметку.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, signal) {
  let res;
  try {
    res = await fetch(path, { signal });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw Object.assign(new Error('network'), { code: 'network' });
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.code || 'internal'), { code: body.code || 'internal', status: res.status });
  return body;
}

function errText(err) {
  const key = `err.${err.code || 'internal'}`;
  const text = t(key);
  return text === key ? t('err.internal') : text;
}

const debounce = (fn, ms) => {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
};

const now = () => Date.now() + state.serverOffset;

function formatDistance(km) {
  if (km == null) return '';
  return km < 1 ? t('dist.m', { n: Math.max(10, Math.round((km * 1000) / 10) * 10) }) : t('dist.km', { n: new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(km) });
}

/* ---------- язык ---------- */

function applyStatic() {
  document.title = t('app.title');
  document.querySelector('meta[name="description"]').setAttribute('content', t('app.description'));
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(',')) {
      const [attr, key] = pair.split(':');
      el.setAttribute(attr, t(key));
    }
  }
}

function renderLangs() {
  const box = $('#langs');
  box.replaceChildren(
    ...LANGS.map((lang) => {
      const button = h('button', {
        type: 'button',
        class: 'lang',
        lang: lang.code === 'no' ? 'nb' : lang.code,
        title: lang.name,
        'aria-label': lang.name,
        'aria-pressed': String(getLang() === lang.code),
        onclick: () => changeLanguage(lang.code)
      });
      button.innerHTML = FLAGS[lang.code] + `<span>${lang.code.toUpperCase()}</span>`;
      return button;
    })
  );
}

function changeLanguage(code) {
  setLang(code);
  applyStatic();
  renderLangs();
  $('#searchInput').dispatchEvent(new Event('input'));
  rerender();
}

function rerender() {
  if (state.selected && state.dep) renderStop();
  else if (!state.selected) renderEmpty();
}

/* ---------- карта ---------- */

function initMap() {
  const map = L.map('map', { zoomControl: false }).setView(START_VIEW, 16);
  L.control.zoom({ position: 'topright' }).addTo(map);
  state.map = map;

  // Стандартные тайлы OpenStreetMap (ключ не нужен). Тёмная тема делается CSS-фильтром, см. .osm-tiles.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className: 'osm-tiles',
    referrerPolicy: 'strict-origin-when-cross-origin', // OSM требует Referer, иначе отдаёт 403
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>. Entur (NLOD)'
  }).addTo(map);

  map.on('moveend', () => {
    updateZoomHint();
    scheduleStops();
  });
}

function updateZoomHint() {
  $('#zoomHint').hidden = state.map.getZoom() >= MIN_STOP_ZOOM;
}

const scheduleStops = debounce(loadStops, 300);

async function loadStops() {
  const map = state.map;
  state.stopsAbort?.abort();
  if (map.getZoom() < MIN_STOP_ZOOM) {
    clearMarkers();
    state.nearby = null;
    state.nearbyState = 'idle';
    if (!state.selected) renderEmpty();
    return null;
  }
  state.stopsAbort = new AbortController();
  if (!state.nearby) {
    state.nearbyState = 'loading';
    if (!state.selected) renderEmpty();
  }
  const center = map.getCenter();
  const radiusKm = Math.min(1.5, Math.max(0.2, center.distanceTo(map.getBounds().getNorthEast()) / 1000));
  const params = new URLSearchParams({
    lat: center.lat.toFixed(5),
    lon: center.lng.toFixed(5),
    radius: radiusKm.toFixed(2),
    modes: state.allModes ? 'all' : 'bus'
  });
  try {
    const { stops } = await api(`/api/stops?${params}`, state.stopsAbort.signal);
    state.nearby = stops;
    state.nearbyState = 'ready';
    state.nearbyError = null;
    syncMarkers(stops);
    if (!state.selected) renderEmpty();
    return stops;
  } catch (err) {
    if (err.name === 'AbortError') return null;
    state.nearbyState = 'error';
    state.nearbyError = errText(err);
    if (!state.selected) renderEmpty();
    return null;
  }
}

const BUS_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-1 1.7V19a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H8v1a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-2.3A2 2 0 0 1 4 15V6a2 2 0 0 1 1-2Zm0 3v4h14V7H5Zm2.5 7.5a1.2 1.2 0 1 0 0 .01Zm9 0a1.2 1.2 0 1 0 0 .01Z"/></svg>';

function clearMarkers() {
  for (const marker of state.markers.values()) marker.remove();
  state.markers.clear();
}

function addMarker(stop) {
  const isRail = (stop.types || []).some((x) => /rail|metro|tram/i.test(x)) && !(stop.types || []).some((x) => /bus/i.test(x));
  const selected = stop.id === state.selected?.id;
  const icon = L.divIcon({
    className: '',
    html: `<div class="stop-pin${isRail ? ' is-rail' : ''}${selected ? ' is-selected' : ''}">${BUS_SVG}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14]
  });
  const marker = L.marker([stop.lat, stop.lon], { icon, title: stop.name, keyboard: true, riseOnHover: true });
  marker.bindTooltip(stop.name, { direction: 'top', offset: [0, -16], className: 'stop-tip' });
  marker.on('click', () => openStop(stop));
  marker.addTo(state.map);
  state.markers.set(stop.id, marker);
}

function syncMarkers(stops) {
  const ids = new Set(stops.map((s) => s.id));
  for (const [id, marker] of state.markers) {
    if (!ids.has(id) && id !== state.selected?.id) {
      marker.remove();
      state.markers.delete(id);
    }
  }
  for (const stop of stops) if (!state.markers.has(stop.id)) addMarker(stop);
}

function markSelected(id) {
  for (const [markerId, marker] of state.markers) {
    marker.getElement()?.querySelector('.stop-pin')?.classList.toggle('is-selected', markerId === id);
  }
}

/* ---------- поиск ---------- */

const input = $('#searchInput');
const suggest = $('#suggest');
let suggestItems = [];
let activeIndex = -1;
let searchAbort = null;

function hideSuggest() {
  suggest.hidden = true;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  activeIndex = -1;
}

function renderSuggest(items, text) {
  suggestItems = items;
  activeIndex = -1;
  suggest.replaceChildren();
  if (!items.length) suggest.append(h('li', { class: 's-empty' }, t('search.none', { q: text })));
  items.forEach((item, i) => {
    suggest.append(
      h('li',
        { role: 'option', id: `opt-${i}`, 'aria-selected': 'false', onmousedown: (e) => { e.preventDefault(); choose(item); } },
        h('span', {}, item.label),
        h('span', { class: 's-kind' }, item.layer === 'stopPlace' ? t('search.kindStop') : t('search.kindPlace'))
      )
    );
  });
  suggest.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

function highlight(index) {
  const options = suggest.querySelectorAll('[role="option"]');
  options.forEach((el, i) => el.setAttribute('aria-selected', String(i === index)));
  activeIndex = index;
  if (options[index]) {
    input.setAttribute('aria-activedescendant', options[index].id);
    options[index].scrollIntoView({ block: 'nearest' });
  }
}

const runSearch = debounce(async () => {
  const text = input.value.trim();
  if (text.length < 2) return hideSuggest();
  searchAbort?.abort();
  searchAbort = new AbortController();
  try {
    const c = state.map.getCenter();
    const params = new URLSearchParams({ q: text, lat: c.lat.toFixed(3), lon: c.lng.toFixed(3) });
    const { results } = await api(`/api/search?${params}`, searchAbort.signal);
    renderSuggest(results, text);
  } catch (err) {
    if (err.name !== 'AbortError') renderSuggest([], text);
  }
}, 220);

input.addEventListener('input', runSearch);
input.addEventListener('blur', () => setTimeout(hideSuggest, 120));
input.addEventListener('keydown', (e) => {
  if (suggest.hidden) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); highlight(Math.min(activeIndex + 1, suggestItems.length - 1)); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(Math.max(activeIndex - 1, 0)); }
  else if (e.key === 'Escape') hideSuggest();
});
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const item = suggestItems[Math.max(activeIndex, 0)];
  if (item) choose(item);
  else runSearch();
});

function choose(item) {
  hideSuggest();
  input.value = item.name;
  input.blur();
  if (item.layer === 'stopPlace') focusStop(item);
  else state.map.setView([item.lat, item.lon], 16);
}

function focusStop(stop) {
  state.map.setView([stop.lat, stop.lon], Math.max(state.map.getZoom(), 16));
  openStop(stop);
}

async function searchAndGo(name) {
  try {
    const { results } = await api(`/api/search?q=${encodeURIComponent(name)}`);
    const place = results.find((r) => r.layer === 'place') || results[0];
    if (place) choose(place);
  } catch (err) {
    showError(err);
  }
}

/* ---------- «рядом со мной» ---------- */

function locate({ silent = false } = {}) {
  if (!navigator.geolocation) return silent || showError(Object.assign(new Error(), { code: 'geoUnsupported' }));
  navigator.geolocation.getCurrentPosition(
    async ({ coords }) => {
      const here = [coords.latitude, coords.longitude];
      state.meMarker?.remove();
      state.meMarker = L.marker(here, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16] }), interactive: false, keyboard: false }).addTo(state.map);
      state.map.setView(here, 16, { animate: false });
      const stops = await loadStops();
      if (!silent && stops?.length) openStop(stops[0]);
      else if (!silent && stops) showMessage(t('err.noNearby'), t('err.noNearbyText'));
    },
    () => silent || showError(Object.assign(new Error(), { code: 'geoDenied' })),
    { enableHighAccuracy: true, timeout: 10_000 }
  );
}

$('#locateBtn').addEventListener('click', () => locate());

$('#allModes').addEventListener('change', (e) => {
  state.allModes = e.target.checked;
  clearMarkers();
  state.nearby = null;
  loadStops();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.selected && document.activeElement?.tagName !== 'INPUT') showEmpty();
});

/* ---------- панель ---------- */

function showEmpty() {
  stopTimers();
  state.selected = null;
  state.dep = null;
  markSelected(null);
  history.replaceState(null, '', location.pathname);
  renderEmpty();
}

const STOP_SIGN_SVG = '<svg class="scene-sign" viewBox="0 0 44 110"><rect x="20" y="36" width="4" height="74" rx="2" fill="#9fb3c7"/><rect x="2" y="2" width="40" height="40" rx="10" fill="#0e2238" stroke="#fff" stroke-width="2.5"/><rect x="10" y="10" width="24" height="18" rx="4" fill="#ffc83d"/><rect x="10" y="17" width="24" height="2.5" fill="#0e2238"/><circle cx="16" cy="34" r="2.4" fill="#ffc83d"/><circle cx="28" cy="34" r="2.4" fill="#ffc83d"/></svg>';

function renderEmpty() {
  const quick = h('div', { class: 'quick' },
    ['Oslo', 'Bergen', 'Trondheim', 'Kristiansand', 'Drammen', 'Tromsø'].map((city) =>
      h('button', { type: 'button', onclick: () => searchAndGo(city) }, city)
    )
  );

  let nearby;
  if (state.nearbyState === 'error') {
    nearby = h('div', { class: 'notice error', role: 'alert' }, h('p', {}, state.nearbyError), h('button', { type: 'button', onclick: () => loadStops() }, t('err.retry')));
  } else if (state.nearby === null && state.nearbyState !== 'loading') {
    nearby = h('p', { class: 'hint' }, t('empty.zoomIn'));
  } else if (state.nearbyState === 'loading') {
    nearby = h('p', { class: 'hint' }, t('empty.loading'));
  } else if (!state.nearby.length) {
    nearby = h('p', { class: 'hint' }, t('empty.none'));
  } else {
    nearby = h('ul', { class: 'nearby-list' },
      state.nearby.slice(0, 12).map((stop) =>
        h('li', {},
          h('button', { type: 'button', class: 'nearby-item', onclick: () => focusStop(stop) },
            h('span', { class: 'nearby-pin', 'aria-hidden': 'true' }),
            h('span', { class: 'nearby-name' }, stop.name, stop.locality && h('small', {}, stop.locality)),
            h('span', { class: 'nearby-dist' }, formatDistance(stop.distanceKm))
          )
        )
      )
    );
  }

  // Сцена: автобус подъезжает к остановке. Всё декоративное (aria-hidden), смысл несёт заголовок под сценой.
  const scene = h('div', { class: 'scene', 'aria-hidden': 'true' });
  scene.innerHTML = STOP_SIGN_SVG;
  const img = h('img', { src: '/img/bus.webp', alt: '', width: 953, height: 481, decoding: 'async' });
  img.addEventListener('load', () => img.classList.add('is-loaded'));
  scene.append(img);
  if (img.complete) img.classList.add('is-loaded');

  view.replaceChildren(
    scene,
    h('div', { class: 'empty' }, h('h2', {}, t('empty.title')), h('p', {}, t('empty.text')), quick),
    h('section', { class: 'nearby' }, h('h3', {}, t('empty.nearby')), nearby)
  );
}

function showMessage(title, text) {
  view.replaceChildren(h('div', { class: 'notice' }, h('p', {}, h('b', {}, title)), h('p', {}, text)));
}

function showError(err, retry) {
  view.replaceChildren(
    h('div', { class: 'notice error', role: 'alert' },
      h('p', {}, h('b', {}, t('err.title'))),
      h('p', {}, errText(err)),
      retry && h('button', { type: 'button', onclick: retry }, t('err.retry'))
    )
  );
}

function stopTimers() {
  clearInterval(state.refreshTimer);
  clearInterval(state.tickTimer);
  state.refreshTimer = state.tickTimer = null;
}

async function openStop(stop) {
  stopTimers();
  state.selected = { id: stop.id, name: stop.name, lat: stop.lat, lon: stop.lon, types: stop.types || [] };
  state.dep = null;
  state.tab = 'board';
  state.fare = { authority: null, zones: 1, category: 'adult' };
  history.replaceState(null, '', `#stop=${encodeURIComponent(stop.id)}`);
  if (!state.markers.has(stop.id) && stop.lat != null) addMarker(state.selected);
  markSelected(stop.id);

  view.replaceChildren(stopTop(stop.name || ''), h('div', { class: 'skeleton', 'aria-hidden': 'true' }));
  await refreshDepartures(true);
  state.refreshTimer = setInterval(() => !document.hidden && refreshDepartures(false), REFRESH_MS);
  state.tickTimer = setInterval(() => state.dep && state.tab === 'board' && renderStop(), 15_000);
}

async function refreshDepartures(first) {
  const id = state.selected?.id;
  if (!id) return;
  try {
    const data = await api(`/api/departures?id=${encodeURIComponent(id)}`);
    if (id !== state.selected?.id) return;
    state.serverOffset = data.serverTime - Date.now();
    state.dep = data;
    if (first) state.modeFilter = presentModes().includes('bus') ? 'bus' : 'all';
    renderStop();
  } catch (err) {
    if (id !== state.selected?.id) return;
    if (first || !state.dep) showError(err, () => openStop(state.selected));
    else renderStop(errText(err));
  }
}

const presentModes = () => [...new Set(state.dep.departures.map((d) => d.mode))];

// Верхняя часть карточки остановки. Липкая: название и вкладки остаются на месте при прокрутке.
const BACK_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function stopTop(name, authorities = []) {
  const back = h('button', { type: 'button', class: 'back', onclick: showEmpty });
  back.innerHTML = BACK_SVG;
  back.append(t('stop.back'));
  return h('div', { class: 'stop-top' },
    back,
    h('h2', { class: 'stop-name' }, name),
    authorities.length > 0 && h('p', { class: 'sub' }, authorities.join(', ')),
    h('div', { class: 'tabs', role: 'tablist' }, tabButton('board', t('tab.board')), tabButton('fare', t('tab.fare')))
  );
}

function tabButton(id, label) {
  return h('button', {
    class: 'tab', role: 'tab', type: 'button',
    'aria-selected': String(state.tab === id),
    onclick: () => { state.tab = id; renderStop(); }
  }, label);
}

function renderStop(staleMessage) {
  const dep = state.dep;
  const scrollTop = view.scrollTop;
  view.replaceChildren(stopTop(dep.name, dep.authorities), state.tab === 'board' ? boardView(staleMessage) : fareView(dep.authorities));
  view.scrollTop = scrollTop;
}

/* ---------- табло ---------- */

// Рейсы одной линии в одном направлении сливаются в одну строку: ближайший крупно, следующие мелко.
function groupDepartures(list) {
  const groups = new Map();
  for (const d of list) {
    const key = [d.mode, d.line, d.destination, d.platform || ''].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  return [...groups.values()]
    .map((items) => {
      const live = items.filter((i) => !i.cancelled);
      const main = live[0] || items[0];
      return {
        line: main.line, mode: main.mode, destination: main.destination, platform: main.platform,
        main,
        next: live.slice(1, 4),
        cancelled: items.filter((i) => i.cancelled && i !== main)
      };
    })
    .sort((a, b) => Date.parse(a.main.expected) - Date.parse(b.main.expected));
}

function formatWhen(iso) {
  const minutes = Math.floor((Date.parse(iso) - now()) / 60_000);
  if (minutes < 1) return t('board.now');
  if (minutes < 20) return `${minutes} ${t('board.min')}`;
  return clock.format(Date.parse(iso));
}

function boardView(staleMessage) {
  const dep = state.dep;
  const modes = presentModes();
  const wrap = h('div', {});

  if (modes.length > 1) {
    wrap.append(h('div', { class: 'chips' },
      ['all', ...modes].map((m) =>
        h('button', {
          class: 'chip', type: 'button', 'aria-pressed': String(state.modeFilter === m),
          onclick: () => { state.modeFilter = m; renderStop(); }
        }, m === 'all' ? t('board.all') : t(`mode.${m}`) === `mode.${m}` ? m : t(`mode.${m}`))
      )
    ));
  }

  if (staleMessage) wrap.append(h('div', { class: 'notice error', role: 'status' }, h('p', {}, t('err.stale', { msg: staleMessage }))));

  const rows = dep.departures
    .filter((d) => state.modeFilter === 'all' || d.mode === state.modeFilter)
    .filter((d) => Date.parse(d.expected) > now() - 30_000);
  const groups = groupDepartures(rows);

  if (!groups.length) {
    wrap.append(h('div', { class: 'notice' },
      h('p', {}, h('b', {}, t('board.noneTitle'))),
      h('p', {}, state.modeFilter !== 'all' ? t('board.noneFiltered') : t('board.noneNight'))
    ));
  } else {
    wrap.append(h('ul', { class: 'board' }, groups.slice(0, 14).map(departureRow)));
  }

  wrap.append(h('p', { class: 'foot' }, t('board.updated', { time: clock.format(now()) })));
  return wrap;
}

function departureRow(g) {
  const d = g.main;
  const expected = Date.parse(d.expected);
  const aimed = Date.parse(d.aimed);
  const minutes = Math.floor((expected - now()) / 60_000);
  const delay = Math.round((expected - aimed) / 60_000);

  let big;
  if (d.cancelled) big = h('span', { class: 'big' }, clock.format(aimed));
  else if (minutes < 1) big = h('span', { class: 'big' }, t('board.now'));
  else if (minutes < 20) big = h('span', { class: 'big' }, String(minutes), h('small', {}, t('board.min')));
  else big = h('span', { class: 'big' }, clock.format(expected));

  let meta;
  if (d.cancelled) meta = h('span', { class: 'meta late' }, t('board.cancelled'));
  else if (delay >= 1) meta = h('span', { class: 'meta late' }, t('board.late', { n: delay, time: clock.format(aimed) }));
  else if (d.realtime) meta = h('span', { class: 'meta' }, h('i', { class: 'live-dot' }), t('board.live'));
  else meta = h('span', { class: 'meta' }, t('board.scheduled'));

  const sub = [];
  if (g.platform) sub.push(t('board.platform', { p: g.platform }));
  if (g.next.length) sub.push(`${t('board.next')} ${g.next.map((n) => formatWhen(n.expected)).join(', ')}`);

  return h('li', { class: `dep${d.cancelled ? ' is-cancelled' : ''}` },
    h('span', { class: `badge mode-${d.mode}`, title: t(`mode.${d.mode}`) }, g.line),
    h('span', { class: 'dest' },
      h('b', {}, g.destination),
      sub.length > 0 && h('small', {}, sub.join(' · ')),
      g.cancelled.length > 0 && h('small', { class: 'cancel-note' }, g.cancelled.map((c) => t('board.cancelledAt', { time: clock.format(Date.parse(c.aimed)) })).join(', '))
    ),
    h('span', { class: 'when' }, big, meta)
  );
}

/* ---------- билеты ---------- */

function fareView(authorities) {
  const wrap = h('div', { class: 'fare' });
  if (!authorities.length) {
    wrap.append(h('p', {}, t('fare.noOperator')), h('a', { href: 'https://entur.no', target: '_blank', rel: 'noopener' }, 'entur.no'));
    return wrap;
  }
  if (!state.fare.authority || !authorities.includes(state.fare.authority)) state.fare.authority = authorities[0];

  if (authorities.length > 1) {
    wrap.append(h('div', { class: 'seg', role: 'group', 'aria-label': t('fare.operator') },
      authorities.map((a) => h('button', {
        type: 'button', 'aria-pressed': String(state.fare.authority === a),
        onclick: () => { state.fare.authority = a; state.fare.zones = 1; renderStop(); }
      }, a))
    ));
  }

  const authority = state.fare.authority;
  const cached = state.fareCache.get(authority);
  if (!cached) {
    wrap.append(h('p', {}, t('fare.loading')));
    api(`/api/fares?authority=${encodeURIComponent(authority)}`)
      .then((f) => { state.fareCache.set(authority, f); if (state.tab === 'fare' && state.dep) renderStop(); })
      .catch((e) => wrap.replaceChildren(h('p', {}, errText(e))));
    return wrap;
  }
  wrap.append(...fareBody(cached));
  return wrap;
}

function fareBody(f) {
  const money = new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 });
  const fmt = (n) => (n == null ? '—' : money.format(n));

  if (!f.known) {
    return [
      h('h3', {}, f.name),
      h('p', {}, t('fare.unknown')),
      h('p', {}, h('a', { href: f.site, target: '_blank', rel: 'noopener' }, t('fare.unknownLink')))
    ];
  }

  const adult = f.single.adult;
  const zoneCount = adult.length;
  if (state.fare.zones > zoneCount) state.fare.zones = 1;
  const i = state.fare.zones - 1;
  const cat = state.fare.category;
  const base = f.single[cat][i];

  let onboard = null;
  if (f.onboard) onboard = f.onboard[cat][i];
  else if (f.onboardSurcharge && base != null) onboard = base + f.onboardSurcharge[cat];

  const out = [h('h3', {}, t('fare.heading', { name: f.name }))];

  if (zoneCount > 1) {
    const select = h('select', { id: 'zones', onchange: (e) => { state.fare.zones = Number(e.target.value); renderStop(); } },
      adult.map((_, k) => h('option', { value: k + 1, selected: k === i }, f.zoneMaxIsOpen && k === zoneCount - 1 ? t('fare.zonesAndMore', { n: k + 1 }) : String(k + 1)))
    );
    out.push(h('label', { for: 'zones' }, pick(f.zoneLabel)), select);
  }

  out.push(h('div', { class: 'seg', role: 'group', 'aria-label': t('fare.category') },
    [['adult', t('fare.adult')], ['reduced', t('fare.reduced')]].map(([key, label]) =>
      h('button', { type: 'button', 'aria-pressed': String(cat === key), onclick: () => { state.fare.category = key; renderStop(); } }, label)
    )
  ));

  out.push(h('div', { class: 'price' },
    h('div', { class: 'amount' }, base == null ? t('fare.noPrice') : fmt(base), base != null && h('small', {}, 'kr')),
    h('div', { class: 'row' }, base == null ? t('fare.priceOnSite') : t('fare.inApp')),
    onboard != null && h('div', { class: 'row' }, t('fare.onboard', { price: fmt(onboard) }))
  ));

  if (f.special?.length) {
    out.push(h('ul', { class: 'special' }, f.special.map((s) =>
      h('li', {}, h('span', {}, pick(s.label)), h('b', {}, `${fmt(cat === 'adult' ? s.adult : s.reduced)} kr`))
    )));
  }

  out.push(h('ul', {}, (pick(f.notes) || []).map((n) => h('li', {}, n))));
  const date = new Date(f.validFrom).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' });
  out.push(h('p', { class: 'meta' },
    `${t('fare.validFrom', { date })}. `,
    h('a', { href: f.source, target: '_blank', rel: 'noopener' }, t('fare.source')), ' · ',
    h('a', { href: f.site, target: '_blank', rel: 'noopener' }, t('fare.site'))
  ));
  return out;
}

/* ---------- запуск ---------- */

async function start() {
  setLang(detectLang());
  applyStatic();
  renderLangs();
  initMap();
  updateZoomHint();

  const id = new URLSearchParams(location.hash.slice(1)).get('stop');
  if (id && STOP_ID.test(id)) {
    try {
      const data = await api(`/api/departures?id=${encodeURIComponent(id)}`);
      state.map.setView([data.lat, data.lon], 16);
      openStop({ id, name: data.name, lat: data.lat, lon: data.lon, types: [] });
      return;
    } catch { /* ссылка устарела: показываем обычный стартовый экран */ }
  }

  renderEmpty();
  loadStops();
  // Если местоположение уже разрешено, молча переходим к нему, ничего не спрашивая.
  navigator.permissions?.query({ name: 'geolocation' }).then((p) => p.state === 'granted' && locate({ silent: true })).catch(() => {});
}

start();
