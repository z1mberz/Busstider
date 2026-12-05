# Busstider

[Norsk versjon](README.md)

![Screenshot of Busstider showing a map of Oslo with bus stops](docs/screenshot.png)

A website for Norway: find a stop on the map or search for a city, and see when the next bus leaves (with real-time data) and what the ticket costs. The interface is available in Norwegian, English and Russian.

The data comes from Entur's open APIs ([developer.entur.no](https://developer.entur.no), NLOD licence): Geocoder v3 for search and nearby stops, and Journey Planner v3 (GraphQL) for departures. The map uses OpenStreetMap and [Leaflet](https://leafletjs.com).

## Quick start

```bash
git clone https://github.com/z1mberz/busstider.git
cd busstider
npm start
```

Then open http://localhost:3000. You need Node.js 20 or newer.

## Running the project

You need Node.js 20 or newer. There are no dependencies, so there is no `npm install` step.

```bash
npm start        # the site at http://localhost:3000
npm run check    # tests the connection to the real Entur, one line per request
npm test         # API tests against a test stand-in for Entur, no internet needed
```

In Windows PowerShell, if `npm start` is blocked because script execution is disabled, use `npm.cmd start`.

Before publishing, set your own identifier. Entur asks for the format `company-application`:

```bash
ET_CLIENT_NAME=mycompany-busstider npm start
```

Without this header strict limits apply; with it they are much more generous (see [Rate limiting](https://developer.entur.no/docs/open-services/journey-planner/rate-limiting)). The port is set with the `PORT` environment variable.

## Features

- Search for a city, area or stop with suggestions as you type (arrow keys and Enter work).
- A map with stops and a "near me" button. If the browser already has location permission, the site opens where you are.
- A list of the nearest stops to the map centre, with distances.
- A departure board with real-time data: delays, cancellations and platforms. Departures of the same line in the same direction are merged into one row ("Then: 15 min, 12:05"). Filter by transport type.
- A "Ticket" tab: price by number of zones for adults and reduced fares, the price on board, and travel rules.
- A link to a stop (`#stop=NSR:StopPlace:...`) that you can share.
- Light and dark theme following the system setting, and it works on phones.

## How it is built

```
browser ── /api/* ──> server.js ──> lib/entur.js ──> api.entur.io
   │                      │
   │                      └── data/fares.json   operator prices (manual, ru/en/no)
   └── public/             app.js, i18n.js, style.css, Leaflet
```

| Method | What it does |
|---|---|
| `GET /api/search?q=` | Autocomplete: cities, areas and stops (Geocoder `/v3/autocomplete`) |
| `GET /api/stops?lat&lon&radius` | Stops around a point, radius up to 3 km (`/v3/reverse`) |
| `GET /api/departures?id=NSR:StopPlace:337` | Departures for the next 3 hours (GraphQL `stopPlace.estimatedCalls`) |
| `GET /api/fares?authority=` | The operator's fares from `data/fares.json` |

What the server does, rather than the browser:

- Validates all parameters (coordinate ranges and the format of the stop id).
- Caches Entur responses: search for 60 seconds, stops for 5 minutes, departures for 15 seconds.
- Limits requests to 120 per minute per address.
- Returns errors as codes (`rate_limited`, `upstream_failed`, ...), and the browser shows the text in the selected language.
- Serves files only from `public/` and sets security headers (CSP).

All text from the APIs is inserted into the page with `textContent`, not `innerHTML`, so strings coming from Entur cannot inject markup.

## The image

The bus on the start screen is in `public/img/bus.webp`. It is a cut-out with a transparent background (WebP, 65 KB). To replace it, put a file with the same name in its place. The background must be transparent and the bus must face right.

## Languages

The language is chosen from the browser setting and stored in `localStorage`. All strings live in `public/i18n.js`. To add a language, add it to `LANGS`, `FLAGS` and the `dict` dictionary, and add translations to `notes`, `zoneLabel` and `special` in `data/fares.json`.

## Prices

Entur has no open API for ticket prices, so the fares live in `data/fares.json` and were collected by hand from the operators' own websites. Each operator has a validity date and a link to the source, and both are shown on the site.

| Operator | What is included | Valid from |
|---|---|---|
| Brakar (Buskerud) | single ticket for 10 zones, adult and reduced, city ticket | 2026-01-27 |
| AKT (Agder) | single ticket for 6 zones, price in the app and cash on board | 2026-02-01 |
| Ruter (Oslo and Akershus) | single ticket for zone 1, 30-day pass for zone 1 | 2026-01-25 |

For other operators the site shows a link to their fares. Fares are normally updated once a year, usually in January, so check the file regularly. Ruter's prices for zones other than zone 1, and reduced prices for single tickets, are missing from the table because I did not find them in the available sources.

## Tests

`npm test` starts a stand-in for Entur (`test/fake-entur.mjs`) and the real server, which calls the stand-in instead of api.entur.io (through the environment variables `ENTUR_GEOCODER_URL` and `ENTUR_JOURNEY_PLANNER_URL`). The tests cover search, nearby stops, departures (delays, cancellations and operator), Entur errors, validation, consistency of the price tables and protection of static files. The data in the stand-in is made up and used only by the tests. The site never uses it when you run `npm start`.

## Ideas for later

- Disruption and cancellation messages (`situations` in GraphQL).
- Journey planning from point A to point B (the `trip` query).
- More operators in `data/fares.json`.
- Your own map tiles (MapTiler and similar) if the site becomes popular.

## Licences and terms

- Data: Entur, [NLOD](https://data.norge.no/nlod/en/2.0).
- Map: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. The standard tiles suit personal projects and low traffic ([policy](https://operations.osmfoundation.org/policies/tiles/)). A public site with heavy traffic needs another provider: change the address in `initMap` in `public/app.js`. In the dark theme the map is darkened with a CSS filter.
