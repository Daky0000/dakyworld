# Scraping engine: Python first, Apify as fallback

Status as of 7 Dec 2026. This document covers the hybrid provider model in
DakyXTech OS: how a job picks its provider, when Apify may take over, the
settings, deployment and rollback, the per-workload migration status, and what
is still open.

## 1. What changed, in one paragraph

Every lead-capture run already went through one function, `runSource` in
`src/services/scraperRunner.ts`. Scheduled sources, Quick capture, and the
agents' `capture.find`, `capture.read` and `capture.run` tools all call it.
That function now asks `providerRouter.chooseProvider()` which provider to use.
Website contact sweeps and Maps-style business searches run on the internal
Python engine (`server/engine/dakyx_engine.py`) first. Everything else runs on
Apify exactly as before. Apify was not removed: its token, actors, MCP route,
spend tracking and specialist capabilities are unchanged.

## 2. Components

| Piece | File | Role |
|---|---|---|
| Python engine | `server/engine/dakyx_engine.py` | Fetching, parsing and extraction. Standard library only. The commands are `health`, `contacts`, `discover`, `links`, `screenshot`, `seo` and `social`. |
| Engine tests | `server/engine/test_engine.py` | 14 unit tests against a fixture server on 127.0.0.1. |
| Process wrapper | `src/services/scraping/pythonEngine.ts` | Spawns the engine and enforces the time box, the stdout cap, the concurrency limit (2) and the environment allowlist. Never throws. |
| Settings | `src/services/scraping/engineConfig.ts` | Default provider, fallback switch, per-capability choice, Places key. |
| Router | `src/services/scraping/providerRouter.ts` | Provider choice, fallback policy, input translation, output translation. |
| Run lifecycle | `src/services/scraperRunner.ts` | `runSource`, `runOnEngine`, `startApifyForRun`, `recordIngest`, the reaper. |
| Screenshot policy | `src/services/scraping/hybridScreenshotService.ts` | Local Playwright first, Apify fallback; bot walls are never handed over. |
| Settings API | `src/routes/settings.ts` | The `/settings/capture/engine` endpoints: GET, PUT, `POST …/health` and `PUT …/places-key`. |
| Settings UI | `client/src/pages/Settings.tsx` | The `CaptureEngine` card, under Lead capture. |
| Checks | `checks/scrapingEngine.ts` (no DB, 21 checks), `checks/scrapingEngineRuns.ts` (DB) | Routing, fallback policy, SSRF, translation, and the full run lifecycle. |

### Why a subprocess and not a Python service

On the Railway bill, memory is about 93% of the cost. A Python web service
would stay in memory all day to do a few minutes of fetching. A child process
uses memory only while a job runs. It also needs no internal authentication,
no second deploy and no second queue: the `ScraperRun` row is the job record,
its id is the job id, and that id stays the same if the job moves from Python
to Apify. The spec allows a separate service only where it gives a clear
separation of concerns, and a separate service would not have given one here.

### Why the standard library only

The containers have Python but no pip step. The engine uses `http.client`,
`ssl`, `socket`, `ipaddress`, `html.parser`, `urllib.robotparser` and `zlib`.
Playwright is optional, and only the `screenshot` and `seo` commands need it.
The original `dakyx_engine.py` used `requests`. Its commands, flags, JSON shape
and statuses are preserved, and its CLI still writes a CSV for `discover`
unless `--no-csv` is passed.

## 3. Routing and fallback

**Provider choice**, made once per run in `chooseProvider()`:

1. If the operator chose Apify for this job, the job runs on Apify.
2. If the actor is not `vdrmota/contact-info-scraper` or
   `compass/crawler-google-places`, the job runs on Apify as a specialist.
3. If that capability, or the default provider, is set to `apify`, the job
   runs on Apify.
4. If the input cannot be translated faithfully, the job runs on Apify.
   Examples: a Maps source driven by `startUrls`, `placeIds` or
   `customGeolocation`.
5. If it is a Maps search and no Places API key is saved, the job runs on
   Apify.
6. Otherwise the job runs on the Python engine.

The reason is stored on the run (`fallbackReason`) whenever Apify was used for
a capability the engine supports.

**Fallback**, decided per target in `fallbackDecision()`:

| Engine outcome | Sent to Apify? |
|---|---|
| `blocked`: 401, 403, 429, bot challenge, robots.txt disallow, private address | **Never**, whatever the switch says |
| `unsupported_or_not_authorised` (social platforms) | No |
| `permanent_failure`: DNS failure, invalid URL | No |
| `retryable_failure`: timeout, crash, 5xx, connection error, TLS error | Yes, if the switch is on |
| `unsupported`: Python missing, engine missing | Yes, if the switch is on |
| `permanent_failure`: our own Places key missing or refused (401/403 from Google) | Yes, if the switch is on |

Apify receives **only the targets that may be handed over**, through
`narrowInput()`. Rows the engine already found are filed first. Counters on
the run are incremented rather than overwritten, and diagnostics are merged,
so one run shows the leads from both providers. The run's `provider` becomes
`python+apify`. A fallback also needs an Apify token and room in the monthly
Apify budget. If either is missing, the run says why and does not fall back.

The two providers never run at the same time. Each run falls back at most
once, so jobs cannot bounce between providers. The existing per-source
one-run-at-a-time rule (`ScrapeInProgressError`) and the 168-hour capture
reuse in `captureOnDemand` together act as idempotency.

**Screenshots** follow the same rule. A page that times out may go to Apify.
A page with a bot wall stays local and is reported as `BOT_BLOCKED`. Before
this change, a bot-walled page was sent to Apify's residential proxies, which
the spec prohibits. If the local browser cannot start at all, the whole batch
goes to Apify. That is the state of production today (see §7).

## 4. Safeguards in the engine

- SSRF protection. Only http and https are allowed. Every DNS answer must be a
  public address: loopback, RFC 1918, link-local (which includes 169.254.169.254),
  CGNAT, ULA, reserved addresses, IPv4-mapped forms of all of these, `.internal`,
  `.local` and `metadata.google.internal` are refused. **The connection goes to
  the IP address that was checked**, so a second DNS answer cannot replace it
  with an internal one (DNS rebinding). Every redirect hop is checked again, up
  to 5.
- robots.txt is fetched through the same guarded client. A 401 or 403 on
  robots.txt counts as disallow-all.
- A 1-second delay between requests to the same domain. Bounded retries (2
  attempts, exponential backoff with jitter) for connection errors and 5xx
  only.
- Responses are capped at 2 MB. The engine sends `Accept-Encoding: identity`,
  and if a server compresses anyway, decompression is capped at 2 MB, which
  stops a decompression bomb.
- TLS is always verified. The OS writes Node's Mozilla root list to a temp
  file and the engine trusts it in addition to the system store, because a Nix
  Python and a Windows Python can both start with an incomplete store.
- The environment is an **allowlist**. The engine never sees `DATABASE_URL`,
  `APP_SECRET` or any vendor key. The Places key is passed only to `discover`.
  The variables that open loopback for tests are forwarded only off Railway and
  outside production.
- `python -I` (isolated mode) is used, so a stray module in the working
  directory cannot be imported.
- No proxies, no CAPTCHA solving, no logins, and no arbitrary code: agents
  choose a capability and its targets, never a command line.

## 5. Settings

| Setting | Where | Default |
|---|---|---|
| Default provider | Settings → Lead capture → Scraping engine, or `SCRAPER_DEFAULT_PROVIDER=python\|apify` | `python` |
| Apify fallback | Same card, or `SCRAPER_APIFY_FALLBACK=true\|false` | on |
| Per capability (contacts, discover) | Same card | follows the default provider |
| Google Places API (New) key | Same card (stored encrypted), or `GOOGLE_MAPS_API_KEY` | none, so Maps searches stay on Apify |
| Screenshot provider | `SCRAPER_SCREENSHOT_PROVIDER=apify` | local first |
| Python binary | `PYTHON_BIN` | `python3` (`python` on Windows) |
| Engine concurrency per process | `SCRAPER_ENGINE_CONCURRENCY` | 2 |
| Engine User-Agent | `DAKYX_ENGINE_USER_AGENT` | `DakyXTechEngine/1.1 (+https://dakyx.com)` |

Environment variables take precedence over the UI, and the UI shows when one
does. Turning the fallback off **never turns Apify off**. It only stops Apify
from rescuing an engine job.

## 6. Deployment and rollback

- **API service** (`dakyworld`, Nixpacks): `nixpacks.toml` adds `python3`.
- **Worker** (`worker`, Railpack, which runs the scheduler and agent tasks):
  `server/railpack.json` installs Python 3.12 through mise.
- **Migration** `20261207120000_scraper_run_provider` adds three nullable
  columns to `ScraperRun`: `provider`, `fallbackReason` and `providerDetail`.
  Existing rows keep NULL, which means Apify. No data is changed. The rollback
  SQL is in the migration file.
- **How to tell it is live:** every boot prints
  `→ Scraping engine (api|scheduler): Python 3.x, engine 1.1.0 …`, or
  `… unavailable: <reason>. Supported jobs fall back to Apify.` Read it with
  `railway logs --service dakyworld` and `--service worker`.

**Rollback, from cheapest to most expensive:**

1. Set `SCRAPER_DEFAULT_PROVIDER=apify` on both services. Behaviour is then
   exactly what it was before this change, with no deploy.
2. In Settings, set a single capability to "Apify only".
3. Revert the commit. The migration is additive, so it can stay in place.

If Python is missing from a container, nothing breaks. Every job falls back to
Apify, and the boot line names the reason.

## 7. Migration matrix

| Apify workload | Status | Notes |
|---|---|---|
| `vdrmota/contact-info-scraper` | **Migrated to Python-first** | Fallback: technical failures only. Rows go out in the actor's own vocabulary, so the mapper and preset are unchanged. |
| `compass/crawler-google-places` | **Python-first once a Places API key is saved**, Apify until then | Uses the Google Places API (New), never Maps scraping. When the source asks for contacts (`scrapeContacts`), the engine also sweeps each place's own website for its email. Sources driven by place URLs or ids stay on Apify. |
| `harvestapi/linkedin-company` | **Retained as Apify specialist** | The engine's `social` command refuses (`unsupported_or_not_authorised`). Moving off Apify needs an authorised API or a licensed provider. |
| `apify/facebook-pages-scraper` | **Retained as Apify specialist** | Same as LinkedIn. The Meta Graph API would need an app review. |
| `apify/instagram-profile-scraper` | **Retained as Apify specialist** | Same as LinkedIn. |
| `daky_world/website-screenshot` | **Local Playwright implementation exists but is not live** | Production containers have no Chromium. The boot log shows `Executable doesn't exist at /root/.cache/ms-playwright/…` on every capture, so every screenshot still goes to Apify. The bot-wall rule was fixed (it no longer goes to Apify). Installing Chromium on Railway is a cost decision (see §9). |
| `smart-digital/complete-seo-audit-tool` | **Retained as Apify specialist** | The engine's `seo` command measures only load timings and needs Playwright. Replacing the actor needs Lighthouse in the container. |
| Apify MCP | **Retained, unchanged** | Not on the routine scraping path. |
| Run lifecycle and result processing | **Provider-independent** | The same `ScraperRun` row, ingest, notification and sequence enrolment for both providers. `capture.result` reads the run, not the provider. |
| Quick capture `/capture/instant` | **Unchanged** | Already local (the TypeScript cheerio scraper). It does not use Apify. |

## 8. Benchmark

The benchmark ran on 7 Dec 2026 from the development machine. It compares the
Python engine's `contacts` command with the existing TypeScript local scraper
on six public websites. **Apify was not benchmarked**: there is no Apify token
on this machine, and the live database, which has one, cannot be reached from
here. The Apify comparison has to be run on live (§9).

| Site | Python emails | Python tel: phones | Python text phones | Python socials | Python time | TS emails | TS phones | TS time |
|---|---|---|---|---|---|---|---|---|
| sqlite.org | 1 | 0 | 0 | 0 | 7.1 s | 1 | 6 | 2.9 s |
| gnu.org | 8 | 0 | 0 | 0 | 7.0 s | 5 | 3 | 1.3 s |
| eff.org | 6 | 0 | 3 | 3 | 8.1 s | 8 | 9 | 2.1 s |
| w3.org | 2 | 0 | 0 | 0 | 4.4 s | 0 | 0 | 0.2 s |
| apache.org | 3 | 0 | 0 | 3 | 4.7 s | 1 | 9 | 0.5 s |
| python.org | 0 | 0 | 0 | 3 | 4.4 s | 0 | 11 | 0.4 s |

What the benchmark shows:

- **Emails:** the Python engine found at least as many as the TypeScript
  scraper on 5 of the 6 sites.
- **Phones:** the TypeScript scraper's counts come from a loose regex over
  page text. On python.org its 11 "phones" are not phone numbers. The Python
  engine treats `tel:` links as certain and returns only two tight
  text patterns as `phonesUncertain`, which is the same split the Apify actor
  makes.
- **Time:** the Python engine is slower by design. It waits 1 second between
  requests to the same domain and reads robots.txt first.

Acceptance thresholds to apply on live, per workload, before calling the
engine as good as Apify:

- At least 90% of Apify's email yield on the same 20 business sites.
- A blocked rate under 10%.
- Median time under 30 s per site.

## 8a. Find businesses: the free search

Lead Sources → Quick capture opens with a **Find businesses** panel. It asks two
questions, what kind of business and where. Each can be answered in one of three
ways:

- **Type or pick.** A text box with a list of suggestions.
- **Let AI decide.** One `callModel` call (job `text`, low effort, a closed
  schema) told what DakyXTech sells and which searches have already been run.
- **Surprise me.** A random pick from a curated list, skipping ones already searched.

For the place, AI and Surprise me take a scope: a continent, a country found by
searching a list, or anywhere in the world. The list is in `services/worldPlaces.ts`:
about 130 countries, each with a few large cities. A random pick draws the
country first and then the city, so a country with many listed cities is not
favoured. If the AI names a place outside the scope, the choice falls back to
a random place inside it. Searches always target a city, never a whole country,
because the free map servers cannot answer a country-wide query.

If the AI cannot answer, the panel says so and the choice falls back to random.
**Show me the plan** displays the resolved search before anything runs, and
**Find businesses** runs exactly that plan.

How it runs:

- `POST /api/capture/business-search` (`services/businessSearch.ts`) creates an
  ad-hoc source. The source uses the Maps actor's id and input, plus one marker,
  `dakyxEngineSource: "auto"`.
- `chooseProvider` sees the marker and sends the source to the engine. It does
  this with or without a Places key, and even when Maps sources default to Apify.
  An explicit Apify choice still wins.
- The engine's `discover --source auto` uses Google Places when a key is saved
  and **OpenStreetMap** otherwise:
  - Nominatim turns the place name into an area, or into a 12 km radius for a
    town mapped as a single point.
  - Overpass finds the businesses. Common trades map to OSM tags; any other
    phrase is searched by name, with words like "agency" and "ltd" dropped.
  - Places with a website or phone come first.
- With **Read their websites** on, each website is then read for an email by the
  same guarded contacts fetch.
- On a technical failure the fallback goes to the Google Maps actor, with the
  marker removed by `stripEngineKeys`. A busy Overpass server is the usual
  technical failure.

**Overpass reliability.** The main instance (overpass-api.de) is often at
capacity. When it is, it returns 502 or 429, or hangs. The public mirrors
sometimes return 200 with an error page ("runtime error: open64"). For both
reasons the engine asks the main instance three times, with the two mirrors
in between and backoff between attempts. The router allows 7 minutes for an
OSM search. If every attempt fails, the run is `retryable_failure`, and the
panel tells the person to try again in a few minutes. Accra searches (an area)
were reliable in testing on 7 Dec 2026. Kumasi searches (a point) failed twice
that day because the main server was busy.

OSM data is ODbL. The panel shows the attribution.

## 8b. Target markets

The ten industries DakyXTech sells to, each with its six countries, live in
`src/services/targetMarkets.ts` (`TARGET_MARKETS`, with business cities per
country in `MARKET_CITIES`). The panel sits at the top of Capture Leads.

- **One search is one term in one city.** "Find leads" takes the market's next
  country in turn, or a chosen one, or all six. Each time it moves to the next
  city in that country and the next search term, so repeated presses cover new
  ground.
- **One list per market and country**, for example
  `Target markets · Construction & engineering · United Kingdom`. The counts
  on the panel are read from those lists.
- **Python only.** These sources carry `dakyxEngineOnly`. When a run fails it
  stays failed and is never handed to Apify. If the engine cannot take the
  search at all, `runSource` refuses rather than starting an Apify run.
- **A queue, not a burst.** Requests go into one app setting
  (`capture.targetMarkets`), written by compare-and-set because the API and
  the worker can both drain it. The scheduler tick starts jobs while the
  number running is under "runs at once". A busy refusal puts the job back at
  the front of the queue.
- **Every day.** A market on autopilot queues 1, 2, 3 or 6 countries once per
  local day after the daily time.
- **Every search term must land on an OSM tag.**
  `test_target_market_searches_land_on_tags` in `engine/test_engine.py`
  enforces this. Facility management is the one deliberate exception: no tag
  exists for it, so it is a name search.
- **A busy map server fails that one search.** The rotation has already moved
  on, so the next turn covers the next city; failed searches are not retried.

## 9. Open items and manual steps

1. **Places API key.** Until one is saved, scheduled Maps sources stay on Apify. Find businesses uses OpenStreetMap without one. The key
   comes from Google Cloud with the Places API (New) enabled, and is entered in
   Settings → Lead capture → Scraping engine.
2. **The Apify benchmark on live.** Run Quick capture on about 20 real lead
   websites with the contacts capability set to "Internal engine first", then
   again with "Apify only", and compare each run's leads and `providerDetail`.
3. **Screenshots on Railway.** Two choices:
   - Install Chromium in both containers. This adds about 300 MB of memory
     while a browser is open (it closes after 60 s idle) and a larger image.
   - Accept that Apify stays the provider for screenshots.

   This is a cost decision for the owner.
4. **SEO audit actor.** Replacing it needs Lighthouse and Chromium, so it
   waits on item 3.
5. **Authorised social sources.** The engine has no adapters for LinkedIn,
   Facebook or Instagram. Each needs an authorised API or a licensed provider
   before it can move off Apify.
6. **Not built, deliberately:**
   - A separate queue or worker pool. Runs already queue through the
     concurrency limit and the per-source lock.
   - Per-tenant budgets. The OS has one tenant.
   - A circuit breaker per domain. Runs are per-source and short.
   - Checkpoint/resume inside an engine run. A run interrupted by a deploy is
     closed as failed with no charge after 45 minutes, and can simply be run
     again.

   Revisit these if volume grows.
