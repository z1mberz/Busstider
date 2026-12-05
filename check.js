// Самопроверка: `npm run check`
// Делает по одному настоящему запросу к каждому API Entur и показывает, что работает, а что нет.

import { search, stopsNear, departures } from './lib/entur.js';

async function step(title, fn) {
  try {
    console.log(`OK    ${title}: ${await fn()}`);
    return true;
  } catch (err) {
    console.log(`FAIL  ${title}: ${err.message}${err.status ? ` (код ${err.status})` : ''}`);
    return false;
  }
}

console.log('Проверяю связь с Entur...\n');

const results = [];

results.push(await step('Поиск «Drammen» (Geocoder /autocomplete)', async () => {
  const found = await search('Drammen');
  if (!found.length) throw new Error('пустой ответ');
  return `${found.length} результатов, первый: ${found[0].label} [${found[0].lat}, ${found[0].lon}]`;
}));

results.push(await step('Автобусные остановки рядом с центром Осло (Geocoder /reverse)', async () => {
  const stops = await stopsNear({ lat: 59.9111, lon: 10.7528, radiusKm: 0.5, busOnly: true });
  if (!stops.length) throw new Error('пустой ответ: проверьте значения stopPlaceTypes в lib/entur.js');
  return `${stops.length} остановок, ближайшая: ${stops[0].name} (${stops[0].id})`;
}));

results.push(await step('Все виды транспорта рядом с центром Осло (Geocoder /reverse)', async () => {
  const stops = await stopsNear({ lat: 59.9111, lon: 10.7528, radiusKm: 0.5, busOnly: false });
  if (!stops.length) throw new Error('пустой ответ');
  return `${stops.length} остановок`;
}));

results.push(await step('Отправления с Nationaltheatret (Journey Planner GraphQL)', async () => {
  const stop = await departures('NSR:StopPlace:337');
  if (!stop) throw new Error('остановка не найдена');
  if (!stop.departures.length) return `${stop.name}: рейсов в ближайшие 3 часа нет (возможно, ночь)`;
  const d = stop.departures[0];
  return `${stop.name}: ${stop.departures.length} рейсов, первый: ${d.line} → ${d.destination}, оператор ${d.authority}`;
}));

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `\nНе прошло проверок: ${failed} из ${results.length}. Скопируйте этот вывод целиком.` : '\nВсё работает. Запускайте `npm start`.');
process.exit(failed ? 1 : 0);
