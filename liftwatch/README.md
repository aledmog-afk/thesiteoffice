# LiftWatch (pilot)

LiftWatch helps an Appointed Person (AP) check a planned crane lift against the
wind forecast and record their decision.

**It is decision support. It is never an authorisation to lift.** Forecasts are
modelled estimates, not measurements. This assessment supports, and does not
replace, the lift plan, the Appointed Person's judgement, manufacturer data,
BS 7121 and on-site wind checks.

"LiftWatch" is a working name. Change it in one place: `APP_NAME` in
`src/config.ts` (and the `<title>` in `index.html`).

Pilot scope: timber frame panels, floor cassettes and similar flat loads lifted by
a mobile crane on a UK site. There are no logins, billing, alerts, lightning feeds
or crane library.

- How the numbers are worked out, with sources: [METHOD.md](METHOD.md). The app also shows it as a page at `/method`
  (built from the same file), and every PDF links to it.
- Build plan: [PLAN.md](PLAN.md)
- What gets in the way of lift planning, and what each feature is for: [docs/RESEARCH.md](docs/RESEARCH.md)
- Step-by-step test script: [TESTING.md](TESTING.md)
- Full explanation of the platform as a PDF, for research with other AI tools:
  [docs/LiftWatch-platform-explained.pdf](docs/LiftWatch-platform-explained.pdf). Rebuild it with
  `npm run docs:explainer` (Python 3 with reportlab) whenever the platform changes; a test fails until you do.

## What it does

1. **Set-up**: site (UK postcode or latitude/longitude) and terrain (open country,
   town, city), lift date, planned window, crane, the chart's in-service wind limit
   **and where that figure came from**, whether the limit is a gust or a mean,
   boom / jib head height, and the main load's size, mass, rigging (with hook block
   and rope) mass and drag coefficient. Other loads can be added or pasted from a
   panel schedule. The permitted wind speed and the working update as you type.
2. **Assessment**: status banner ("Below permitted speed (X % of limit) / Near
   permitted speed (X %) / Above permitted speed (X %) — forecast assessment against
   the limits you entered", in blue-grey, amber or red, always with the words), gust at height against
   the permitted speed, % of the limit, direction, weather flags, the forecast
   source and fetch time, an hourly chart and table, daylight periods within
   limits and a 7-day outlook. The periods and the outlook are labelled planning
   guidance only. With several loads, the most wind-sensitive one governs, and a
   table shows which loads are below the permitted speed hour by hour. Each hour is
   assessed on the higher of the two Open-Meteo gusts stamped at its start and end
   (METHOD.md, gust timing rule), so a rising wind is not shown late (planning
   guidance only).
3. **Checks**: LOLER examination dates and card expiry against the lift date, a
   pre-lift checklist and crew briefing sign-on. Saved with the record; never
   blocks a decision. The crane capacity, sling and outrigger bearing calculators
   are switched off ("Not available: awaiting review by a qualified Appointed
   Person") until reviewed; `VITE_ENABLE_CALCULATORS=true` turns them on for a
   review build.
4. **Decision**: the user's own decision ("Your decision: proceed", "postpone" or
   "proceed with conditions"; recorded in PDFs as "Decision recorded by <name>
   (<role>)", never as LiftWatch's), with name, role,
   notes and the two confirmations. Saving creates a timestamped record with an
   integrity check that detects accidental changes. It holds every input, the full
   calculation, the forecast values used, the forecast fetch time, the method
   version, the checks and a SHA-256 integrity check. The check has no key, so it
   is not tamper-proof: anyone who edits a record can recompute it.
5. **Records**: list, view, full PDF, one-page crew **briefing sheet**, JSON
   export/import, "Use as new set-up", and the **wind log** for the day: crane
   anemometer readings with the stop / 30-minute wait / reset pattern from CPA
   6.4.3, and a comparison with the forecast. On phones, **Share PDF…** and **Share
   briefing…** send either PDF straight to email, WhatsApp or Files.
6. **Lift plans**: save the set-up as a named plan (with its checks draft), keep
   many plans for different lifts, sites and days, and open, copy to the next day
   or delete them. The **plans board** checks every upcoming plan against its site's
   forecast with the same method as the Assessment screen, soonest first (planning
   guidance only; one forecast fetch per site). Plans are editable drafts; only the
   Decision screen creates a record.
7. **Send feedback** (footer of every screen): the user writes what happened; the
   app adds its version, the screen and the browser, shows the message, and the
   user emails it (if `VITE_FEEDBACK_EMAIL` is set), shares it or copies it.
   Nothing is sent automatically.

It works offline: the app is kept on the phone, and the last forecast for the site
is used, clearly labelled, when there is no signal. The method, privacy and terms
pages open offline too. It can be **installed** to the home screen (web manifest
and icons in `public/`), where it opens full screen like an app.

Every screen, both PDFs (on every page) and the method, privacy and terms pages carry
a neutral grey banner: "Test version – not for operational use. Feedback only."
(`TEST_VERSION_NOTICE` in `src/config.ts`). Every page has
`<meta name="robots" content="noindex, nofollow">`, `public/robots.txt` disallows
all crawling, and `public/_headers` sends `X-Robots-Tag: noindex, nofollow`.

On the Decision screen the **Role** field starts empty every time (hint "e.g.
Appointed Person, Lift Supervisor, Crane Operator") and must be filled in before a
record can be saved. Saved records keep the role they were saved with.

Every screen has a footer linking the method page, a **draft privacy notice**
(`public/privacy.html`) and **draft terms of use** (`public/terms.html`). Both are
marked DRAFT, with `CONFIG-CONTROLLER` and `CONFIG-CONTACT` placeholders, and with
"SOLICITOR" and "CONFIG" markers on everything that needs legal advice or a fact
filled in. They must be reviewed before the app is used outside the pilot.

## Run it locally

Needs Node 20.19+ or 22.12+.

```sh
cd liftwatch
npm install
npm test          # Vitest: wind maths, data parsing, Worker, records, PDF
npm run dev       # http://localhost:5173
```

With no `VITE_FORECAST_PROXY_URL` set, the browser calls Open-Meteo directly.
That is fine for local work.

To run the Worker locally as well:

```sh
cd liftwatch/worker
npx wrangler dev                     # http://localhost:8787/forecast?lat=53.48&lon=-2.24
# then, in liftwatch/.env.local:
# VITE_FORECAST_PROXY_URL=http://localhost:8787/forecast
```

Other scripts: `npm run build` (typecheck + production build into `dist/`),
`npm run preview`, `npm run typecheck` (app and Worker), and `npm run e2e`:
browser end-to-end tests (Playwright, `e2e/*.e2e.ts`) that build the app, serve it
and drive it in a phone-sized Chromium with a mocked forecast. Run
`npx playwright install chromium` once first. CI runs the unit tests, typecheck and
browser tests on every push.

## Configuration

Front end (build-time `VITE_*` variables, e.g. in `.env.local` or the Pages
project settings):

| Variable | Default | Purpose |
|---|---|---|
| `VITE_FORECAST_PROXY_URL` | empty | URL of the Worker's `/forecast` endpoint. Empty: call Open-Meteo directly. |
| `VITE_OPEN_METEO_BASE_URL` | `https://api.open-meteo.com/v1/forecast` | Endpoint for direct calls only. |
| `VITE_OPEN_METEO_API_KEY` | empty | Direct calls only. It ends up in the browser bundle, so put a commercial key in the Worker instead. |
| `VITE_FEEDBACK_EMAIL` | empty | Address the "Email feedback" button writes to. Empty: feedback can be shared or copied only. |
| `VITE_ENABLE_CALCULATORS` | empty (off) | `true` turns on the capacity, sling and ground-bearing calculators. Leave off until a qualified AP has reviewed them. |

Worker (`worker/wrangler.toml` `[vars]`, plus secrets):

| Variable | Default | Purpose |
|---|---|---|
| `OPEN_METEO_BASE_URL` | `https://api.open-meteo.com/v1/forecast` | Free endpoint (non-commercial). Commercial: `https://customer-api.open-meteo.com/v1/forecast`. |
| `OPEN_METEO_API_KEY` | unset | Commercial key: `npx wrangler secret put OPEN_METEO_API_KEY`. |
| `ALLOWED_ORIGIN` | `https://liftwatch.pages.dev` | The Pages site origin allowed to call the Worker (CORS). Preview deployments have their own origin. |

Company-rule settings: capacity bands in `src/checks/capacity.ts`
(`CAPACITY_REVIEW_UTILISATION` 0.75, `CAPACITY_HIGH_UTILISATION` 0.90), the wind
log's default wait and reset prompt in `src/windlog/log.ts`, and the checklist in
`src/checks/model.ts`.

Method constants live in `src/wind/constants.ts` and are re-exported from
`src/config.ts`: gust and mean-to-gust factor tables, the reference ratio
r0 = 1.2 m²/t, the default cw = 1.2, the status thresholds, the flag thresholds,
the optional 10 m mean-to-gust factor (unset by default) and `METHOD_VERSION`.
Change `METHOD_VERSION` and METHOD.md whenever any of these change.

## Deploy to Cloudflare

LiftWatch deploys separately from the Site Office pages in the repository root.

**1. Worker (forecast proxy and cache)**

```sh
cd liftwatch/worker
npx wrangler login
npx wrangler deploy
# note the URL, e.g. https://liftwatch-forecast.<account>.workers.dev
```

The Worker rounds latitude and longitude to 2 dp (about 1 km). It caches each
site's Open-Meteo response for 60 minutes with the Workers Cache API, so users at
the same site share one upstream call. Responses carry the time the Worker fetched
from Open-Meteo, and an `X-LiftWatch-Cache: HIT|MISS` header. Only UK and Ireland
coordinates are accepted.

**2. Pages (front end)**

Create a new Cloudflare Pages project connected to this repository with:

- Root directory: `liftwatch`
- Build command: `npm run build`
- Build output directory: `dist`
- Environment variable: `VITE_FORECAST_PROXY_URL = https://liftwatch-forecast.<account>.workers.dev/forecast`

Then set `ALLOWED_ORIGIN` in `worker/wrangler.toml` to the Pages URL and redeploy
the Worker.

## Records and storage

Records and wind log entries are kept in IndexedDB in the browser that saved them,
behind the `RecordStore` interface (`src/storage/types.ts`). The interface is
append-only: there is no update or delete. To move to Supabase later, write a
`SupabaseRecordStore` that implements `list`, `get`, `add`, `addLogEntry` and
`listLog`, and return it from `createDefaultStore()`. Drafts of the set-up and the
checks are kept in `localStorage` until a record is saved.

The app asks the browser for persistent storage (`navigator.storage.persist()`)
when it starts and shows the answer on the Records screen. If records have never
been exported from this browser, or the last export was 7 or more days ago, the
Records screen prompts an export (`src/storage/persistence.ts`).

Use **Records → Export all (JSON)** to back up or move records. Import skips
records that already exist and rejects any record whose content no longer matches
its integrity hash.

## Layout

```
src/wind/      pure wind maths (no UI, no network). Every formula cites its source.
src/data/      Open-Meteo request/parse (shared with the Worker), forecast fetch, postcodes.io
src/lift/      set-up validation, lift assessment, decision records, method summary
src/storage/   RecordStore interface, IndexedDB and memory stores, JSON export/import
src/pdf/       jsPDF record export (loaded on demand)
src/plans/     saved lift plans and the plans board (pure; storage passed in)
src/ui/        screens, chart, form helpers, sharing
worker/        Cloudflare Worker
tests/         Vitest (*.spec.ts)
e2e/           Playwright browser tests (*.e2e.ts) with a mocked forecast
```

Dependencies: Vite, TypeScript, Vitest and Playwright (dev only) and jsPDF. The Worker is deployed with
`npx wrangler`, which is not a project dependency.

## Known limitations

- **Forecast grid resolution.** Open-Meteo is a modelled forecast on a grid, a few
  km at best, and the Worker rounds the site to about 1 km. It does not resolve
  conditions at the exact crane position.
- **Terrain is a simple three-way choice.** Open country uses the published Liebherr
  factors; town and city use the EN 1991-1-4 gust profile for terrain categories III
  and IV (METHOD.md). Hills, escarpments and the UK National Annex's more detailed
  procedure are not modelled. The gust at height is an estimate.
- **Some rules are LiftWatch's own.** The formula and factors come from CPA/TCIG 2507
  and EN 13000, and reproduce the CPA guide's worked examples (METHOD.md). The 80 %
  "Near permitted speed" band and the weather flags are pilot choices, not from CPA or a
  standard. Wind direction is shown but not used to reduce the limit.
- **Local funnelling between buildings.** Wind accelerating between buildings,
  around structures, over ridges or at the edges of tall buildings is not
  modelled. On-site measurement with an anemometer or the crane's jib anemometer
  is essential.
- **Single-scenario method.** The method covers flat loads (panels, cassettes) on a
  mobile crane with a gust-based chart limit, at heights up to 150 m. It does not
  cover tower cranes, other load shapes, dynamic effects, out-of-service wind or
  the crane's own wind area. If the chart limit is a 10-minute mean, the app does
  not assess, and asks for the gust figure.
- **Records and plans stored on this device only.** Records live in one browser's
  IndexedDB and plans in its local storage; there is no sharing of plans between
  people or devices yet. Clearing site data, private browsing, or losing or changing the
  device loses them. Export to JSON regularly. There is no sync, no sign-in and no
  central audit trail in the pilot.
- **Open-Meteo free tier is non-commercial.** The default endpoint is for
  non-commercial use. Any commercial use needs an Open-Meteo commercial plan:
  set the endpoint and key in the Worker.
- **Model run time.** Open-Meteo's best-match forecast does not say which model
  run it used. LiftWatch shows and records the time the forecast was fetched from
  Open-Meteo. A cached response keeps its original fetch time, so what you see
  can be up to 60 minutes old. Use "Refresh forecast" to check the time.
- **The checks are simple calculations.** Capacity uses the chart figure you enter;
  the sling check assumes the hook is centred and the legs share the load; the
  bearing check assumes a stiff mat spreading the load evenly. Outrigger loads and
  allowable pressures must come from the manufacturer and the ground assessment.
- **Offline forecasts get old.** Offline, the last forecast saved on the phone is
  used for up to 48 hours, with a warning. Refresh as soon as there is signal.
- **Weather flags are indicators only.** CAPE is not a lightning detector, and
  there is no lightning feed in this build.
