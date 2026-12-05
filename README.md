# Busstider

[English version](README.en.md)

![Skjermbilde av Busstider med kart over Oslo og holdeplasser](docs/screenshot.png)

Nettside for Norge: finn en holdeplass på kartet eller søk etter en by, og se når neste buss går (med sanntid) og hva billetten koster. Grensesnittet finnes på norsk, engelsk og russisk.

Dataene kommer fra Entur sine åpne API-er ([developer.entur.no](https://developer.entur.no), lisens NLOD): Geocoder v3 til søk og holdeplasser i nærheten, og Journey Planner v3 (GraphQL) til avganger. Kartet bruker OpenStreetMap og [Leaflet](https://leafletjs.com).

## Kom i gang

```bash
git clone https://github.com/z1mberz/busstider.git
cd busstider
npm start
```

Åpne deretter http://localhost:3000. Du trenger Node.js 20 eller nyere.

## Kjør prosjektet

Du trenger Node.js 20 eller nyere. Det er ingen avhengigheter, så du slipper `npm install`.

```bash
npm start        # nettsiden på http://localhost:3000
npm run check    # tester kontakten med det ekte Entur, én linje per forespørsel
npm test         # API-tester mot et testoppsett av Entur, ingen internett nødvendig
```

I Windows PowerShell, hvis `npm start` blokkeres fordi skriptkjøring er deaktivert, bruk `npm.cmd start`.

Før du publiserer, sett din egen identifikator. Entur ber om formatet `selskap-applikasjon`:

```bash
ET_CLIENT_NAME=mittselskap-busstider npm start
```

Uten denne headeren gjelder strenge grenser, med den er de mye romsligere (se [Rate limiting](https://developer.entur.no/docs/open-services/journey-planner/rate-limiting)). Porten endres med miljøvariabelen `PORT`.

## Funksjoner

- Søk etter by, område eller holdeplass med forslag mens du skriver (piltaster og Enter fungerer).
- Kart med holdeplasser og en «nær meg»-knapp. Hvis nettleseren allerede har tilgang til posisjonen din, åpner siden der du er.
- Liste over de nærmeste holdeplassene fra kartets midtpunkt, med avstand.
- Avgangstavle med sanntid: forsinkelser, innstilte avganger og plattform. Avganger på samme linje og i samme retning slås sammen til én rad («Deretter: 15 min, 12:05»). Filter på transportmiddel.
- Fanen «Billett»: pris per antall soner for voksne og honnør, pris om bord og regler for reisen.
- Lenke til en holdeplass (`#stop=NSR:StopPlace:...`) som du kan sende videre.
- Lys og mørk drakt etter systeminnstillingen, og fungerer på mobil.

## Slik er det bygget

```
nettleser ── /api/* ──> server.js ──> lib/entur.js ──> api.entur.io
    │                       │
    │                       └── data/fares.json   operatørenes priser (manuelt, ru/en/no)
    └── public/             app.js, i18n.js, style.css, Leaflet
```

| Metode | Hva den gjør |
|---|---|
| `GET /api/search?q=` | Autofullføring: byer, områder og holdeplasser (Geocoder `/v3/autocomplete`) |
| `GET /api/stops?lat&lon&radius` | Holdeplasser rundt et punkt, radius opptil 3 km (`/v3/reverse`) |
| `GET /api/departures?id=NSR:StopPlace:337` | Avganger de neste 3 timene (GraphQL `stopPlace.estimatedCalls`) |
| `GET /api/fares?authority=` | Operatørens takster fra `data/fares.json` |

Dette gjør serveren, ikke nettleseren:

- Validerer alle parametere (koordinatområder og formatet på holdeplass-id).
- Mellomlagrer svar fra Entur: søk i 60 sekunder, holdeplasser i 5 minutter og avganger i 15 sekunder.
- Begrenser antall forespørsler til 120 per minutt per adresse.
- Returnerer feil som koder (`rate_limited`, `upstream_failed`, ...), og nettleseren viser teksten på valgt språk.
- Serverer bare filer fra `public/` og setter sikkerhetsheadere (CSP).

All tekst fra API-ene settes inn på siden med `textContent`, ikke `innerHTML`, slik at strenger fra Entur ikke kan injisere HTML.

## Bildet

Bussen på startskjermen ligger i `public/img/bus.webp`. Det er et utklipp med gjennomsiktig bakgrunn (WebP, 65 KB). For å bytte det, legg en fil med samme navn på plassen. Bakgrunnen må være gjennomsiktig, og bussen må peke mot høyre.

## Språk

Språket velges etter nettleserens innstilling og lagres i `localStorage`. Alle tekster ligger i `public/i18n.js`. For å legge til et språk, føy det til i `LANGS`, `FLAGS` og ordboken `dict`, og legg til oversettelser i `notes`, `zoneLabel` og `special` i `data/fares.json`.

## Priser

Entur har ikke noe åpent API for billettpriser, så takstene ligger i `data/fares.json` og er hentet manuelt fra operatørenes egne nettsider. Hver operatør har en gyldighetsdato og en lenke til kilden, og begge vises på siden.

| Operatør | Innhold | Gjelder fra |
|---|---|---|
| Brakar (Buskerud) | enkeltbillett for 10 soner, voksen og honnør, bybillett | 27.01.2026 |
| AKT (Agder) | enkeltbillett for 6 soner, pris i appen og kontant om bord | 01.02.2026 |
| Ruter (Oslo og Akershus) | enkeltbillett for sone 1, 30-dagersbillett for sone 1 | 25.01.2026 |

For andre operatører viser siden en lenke til deres takster. Takstene oppdateres normalt én gang i året, vanligvis i januar, så sjekk filen jevnlig. Ruters priser for andre soner enn sone 1, og honnørpriser på enkeltbillett, mangler i tabellen fordi jeg ikke fant dem i tilgjengelige kilder.

## Tester

`npm test` starter et testoppsett av Entur (`test/fake-entur.mjs`) og den ekte serveren, som kaller testoppsettet i stedet for api.entur.io (via miljøvariablene `ENTUR_GEOCODER_URL` og `ENTUR_JOURNEY_PLANNER_URL`). Testene dekker søk, holdeplasser i nærheten, avganger (forsinkelser, innstillinger og operatør), feil fra Entur, validering, konsistens i pristabellene og beskyttelse av statiske filer. Dataene i testoppsettet er oppdiktet og brukes bare av testene. Nettsiden bruker dem aldri når du kjører `npm start`.

## Ideer videre

- Driftsmeldinger og innstillinger (`situations` i GraphQL).
- Reiseforslag fra punkt A til punkt B (spørringen `trip`).
- Flere operatører i `data/fares.json`.
- Egne kartfliser (MapTiler og lignende) hvis siden blir populær.

## Lisenser og vilkår

- Data: Entur, [NLOD](https://data.norge.no/nlod/en/2.0).
- Kart: © bidragsytere til [OpenStreetMap](https://www.openstreetmap.org/copyright). Standardflisene passer for personlige prosjekter og lav belastning ([retningslinjer](https://operations.osmfoundation.org/policies/tiles/)). For en offentlig side med mye trafikk trengs en annen leverandør: bytt adressen i `initMap` i `public/app.js`. I mørk drakt mørklegges kartet med et CSS-filter.
