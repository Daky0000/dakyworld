import { prisma } from "../lib/prisma.js";
import { safeZone } from "../lib/timezone.js";
import { readCaptureConfig } from "./captureConfig.js";
import { CaptureBudgetError, CaptureBusyError } from "./scraperRunner.js";
import { startBusinessSearch } from "./businessSearch.js";

/**
 * Target markets: the ten industries DakyXTech sells to, each with the six
 * countries it is sold to in, captured on the free engine.
 *
 * Every market has a few search terms and every country a list of business
 * cities, and a capture is one (term, city) pair: a country-wide map query is
 * too large for the free map servers, and a city is how a list is worked. Each
 * market keeps rotation counters, so pressing "Find leads" again — or the
 * daily run — moves to the next country, the next city and the next search
 * instead of repeating the last one.
 *
 * Leads land in one list per market and country ("Target markets ·
 * Construction & engineering · United Kingdom"), so a list is an audience and
 * keeps growing rather than a new sliver per run.
 *
 * Every search runs on the Python engine only (`dakyxEngineOnly`): if the map
 * servers fail, the run fails and the next turn tries again; Apify is never
 * called for these.
 *
 * Searches are not started all at once. Everything asked for goes on a queue
 * kept in one app setting, and the scheduler starts from it whenever a capture
 * slot is free (Settings → Lead capture → runs at once). The queue is written
 * by compare-and-set, because the API and the worker can both be draining it.
 */

export interface TargetMarket {
  key: string;
  label: string;
  /** Plural map searches. Each must land on an OSM tag (checked in test_engine.py). */
  searches: string[];
  countries: string[];
}

export const TARGET_MARKETS: TargetMarket[] = [
  {
    key: "construction",
    label: "Construction & engineering",
    searches: ["construction companies", "civil engineering firms", "building contractors"],
    countries: ["United Kingdom", "Australia", "United Arab Emirates", "Canada", "Ireland", "South Africa"],
  },
  {
    key: "accounting",
    label: "Accounting & professional services",
    searches: ["accounting firms", "accountants", "tax advisors", "bookkeeping services"],
    countries: ["United Kingdom", "Australia", "Canada", "Ireland", "New Zealand", "United States"],
  },
  {
    key: "manufacturing",
    label: "Manufacturing & industrial",
    searches: ["manufacturers", "fabrication workshops"],
    countries: ["United Kingdom", "Germany", "Netherlands", "Australia", "Canada", "South Africa"],
  },
  {
    key: "logistics",
    label: "Logistics & transportation",
    searches: ["logistics companies", "freight forwarders", "haulage companies", "trucking companies"],
    countries: ["United Kingdom", "United Arab Emirates", "Australia", "Canada", "South Africa", "United States"],
  },
  {
    key: "wholesale",
    label: "Wholesale & distribution",
    searches: ["wholesalers", "distributors", "builders merchants"],
    countries: ["United Kingdom", "Australia", "United Arab Emirates", "Canada", "South Africa", "Netherlands"],
  },
  {
    key: "real-estate",
    label: "Real estate & property management",
    searches: ["real estate agents", "property management companies", "letting agents"],
    countries: ["United Kingdom", "Australia", "United Arab Emirates", "Canada", "Ireland", "United States"],
  },
  {
    key: "healthcare",
    label: "Healthcare & medical clinics",
    searches: ["medical clinics", "dental clinics", "physiotherapy clinics"],
    countries: ["United Kingdom", "Australia", "Canada", "Ireland", "United States", "South Africa"],
  },
  {
    key: "recruitment",
    label: "Recruitment & HR",
    searches: ["recruitment agencies", "staffing agencies", "employment agencies"],
    countries: ["United Kingdom", "Australia", "Canada", "Ireland", "United States", "Netherlands"],
  },
  {
    key: "education",
    label: "Education & training",
    searches: ["training providers", "private schools", "colleges", "language schools"],
    countries: ["United Kingdom", "Australia", "Canada", "Ghana", "South Africa", "Ireland"],
  },
  {
    key: "facilities",
    label: "Facility management & maintenance",
    // No map tag says "facility management", so these are name searches:
    // they find firms that carry the trade in their name, which most do.
    searches: ["facilities management", "facility management", "cleaning", "maintenance"],
    countries: ["United Kingdom", "Australia", "United Arab Emirates", "Canada", "Ireland", "South Africa"],
  },
];

/** Business cities per country, biggest first. Rotation walks them in order. */
export const MARKET_CITIES: Record<string, string[]> = {
  "United Kingdom": ["London", "Manchester", "Birmingham", "Leeds", "Glasgow", "Bristol", "Edinburgh", "Liverpool", "Sheffield", "Newcastle upon Tyne", "Nottingham", "Cardiff", "Leicester", "Southampton", "Reading", "Milton Keynes", "Belfast", "Aberdeen"],
  Australia: ["Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide", "Gold Coast", "Canberra", "Newcastle", "Hobart", "Geelong", "Townsville", "Darwin"],
  "United Arab Emirates": ["Dubai", "Abu Dhabi", "Sharjah", "Ajman", "Ras Al Khaimah", "Al Ain", "Fujairah"],
  Canada: ["Toronto", "Vancouver", "Calgary", "Montreal", "Edmonton", "Ottawa", "Mississauga", "Winnipeg", "Hamilton", "Halifax", "Quebec City", "Surrey", "Saskatoon", "Victoria"],
  Ireland: ["Dublin", "Cork", "Galway", "Limerick", "Waterford", "Kilkenny", "Drogheda", "Athlone", "Sligo", "Dundalk"],
  "South Africa": ["Johannesburg", "Cape Town", "Durban", "Pretoria", "Sandton", "Gqeberha", "Bloemfontein", "East London", "Centurion", "Stellenbosch"],
  "New Zealand": ["Auckland", "Wellington", "Christchurch", "Hamilton", "Tauranga", "Dunedin", "Napier", "Nelson"],
  "United States": ["Houston", "Dallas", "Atlanta", "Chicago", "Phoenix", "Denver", "Charlotte", "Austin", "Miami", "Seattle", "Boston", "Nashville", "Tampa", "San Diego", "Minneapolis", "Columbus", "Indianapolis", "Salt Lake City"],
  Germany: ["Berlin", "Hamburg", "Munich", "Frankfurt", "Stuttgart", "Düsseldorf", "Cologne", "Hanover", "Nuremberg", "Leipzig", "Dortmund", "Essen", "Bremen", "Dresden"],
  Netherlands: ["Amsterdam", "Rotterdam", "The Hague", "Utrecht", "Eindhoven", "Groningen", "Tilburg", "Breda", "Venlo", "Arnhem", "Nijmegen", "Zwolle"],
  Ghana: ["Accra", "Kumasi", "Tema", "Takoradi", "Cape Coast", "Tamale", "Koforidua", "Ho"],
};

export const STATE_KEY = "capture.targetMarkets";
const HISTORY_LIMIT = 60;

export interface MarketJob {
  market: string;
  country: string;
}

export interface MarketHistoryEntry extends MarketJob {
  city: string;
  search: string;
  at: string;
  runId: string | null;
  error: string | null;
  trigger: "MANUAL" | "SCHEDULED";
}

export interface MarketState {
  /** Markets that run by themselves once a day. */
  daily: string[];
  /** "HH:mm" in the capture timezone. */
  dailyAt: string;
  /** Countries each daily market covers per day (1 = one country a day, rotating). */
  dailyCountries: number;
  /** Businesses per search. */
  perSearch: number;
  readWebsites: boolean;
  queue: Array<MarketJob & { trigger: "MANUAL" | "SCHEDULED" }>;
  /** Rotation counters: `market` → country, `market|country` → city, `market#` → search. */
  cursor: Record<string, number>;
  /** market → local date of its last daily run. */
  lastDaily: Record<string, string>;
  history: MarketHistoryEntry[];
  /** Which defaults this state has had applied; see `parseState`. */
  version?: number;
}

/**
 * Version 2 (8 Dec 2026): the Owner asked for every market to run by itself
 * at 06:00, with Run now on each card for any other time.
 */
const STATE_VERSION = 2;

export const DEFAULT_STATE: MarketState = {
  daily: TARGET_MARKETS.map((m) => m.key),
  dailyAt: "06:00",
  dailyCountries: 1,
  perSearch: 25,
  readWebsites: true,
  queue: [],
  cursor: {},
  lastDaily: {},
  history: [],
  version: STATE_VERSION,
};

export class TargetMarketError extends Error {}

export function findMarket(key: string): TargetMarket {
  const market = TARGET_MARKETS.find((m) => m.key === key);
  if (!market) throw new TargetMarketError(`No target market called "${key}".`);
  return market;
}

/** The list a market's leads in one country land in. */
export function listName(market: TargetMarket, country: string): string {
  return `Target markets · ${market.label} · ${country}`;
}

/** Same rule as the capture runner's, so a list can be found by its name. */
export function listSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\da-z]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

function parseState(raw: string | null | undefined): MarketState {
  if (!raw) return { ...DEFAULT_STATE };
  try {
    const parsed = JSON.parse(raw) as Partial<MarketState>;
    const state = { ...DEFAULT_STATE, ...parsed };
    // A state saved before version 2 had every market off and 07:00. Move it
    // to the new defaults once; after that the Owner's switches are kept.
    if ((parsed.version ?? 1) < 2) {
      state.daily = TARGET_MARKETS.map((m) => m.key);
      state.dailyAt = "06:00";
      state.version = STATE_VERSION;
    }
    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

/** Read straight from the table: the settings cache is a minute stale, the queue cannot be. */
export async function readMarketState(): Promise<MarketState> {
  const row = await prisma.appSetting.findUnique({ where: { key: STATE_KEY } });
  return parseState(row?.value);
}

/**
 * Change the state by compare-and-set: the write only lands if nobody wrote in
 * between, and is retried on the fresh value otherwise. `change` may return a
 * value alongside the new state.
 */
export async function mutateMarketState<T>(change: (state: MarketState) => { state: MarketState; result: T }): Promise<T> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await prisma.appSetting.findUnique({ where: { key: STATE_KEY } });
    const { state, result } = change(parseState(row?.value));
    const value = JSON.stringify(state);
    if (!row) {
      try {
        await prisma.appSetting.create({ data: { key: STATE_KEY, value, secret: false } });
        return result;
      } catch {
        continue; // Someone created it first; go again on theirs.
      }
    }
    const written = await prisma.appSetting.updateMany({ where: { key: STATE_KEY, value: row.value }, data: { value } });
    if (written.count === 1) return result;
  }
  throw new Error("The target-market queue is busy; try again in a moment.");
}

/** The next country in a market's rotation, advancing the counter. */
export function nextCountry(market: TargetMarket, state: MarketState): string {
  const n = state.cursor[market.key] ?? 0;
  state.cursor[market.key] = n + 1;
  return market.countries[n % market.countries.length];
}

/** The next city and search for a market in a country, advancing both counters. */
export function nextSearch(market: TargetMarket, country: string, state: MarketState): { city: string; search: string } {
  const cities = MARKET_CITIES[country] ?? [country];
  const cityKey = `${market.key}|${country}`;
  const c = state.cursor[cityKey] ?? 0;
  state.cursor[cityKey] = c + 1;
  const s = state.cursor[`${market.key}#`] ?? 0;
  state.cursor[`${market.key}#`] = s + 1;
  return { city: cities[c % cities.length], search: market.searches[s % market.searches.length] };
}

/**
 * Put searches on the queue. `country` is a country name, "next" (the next in
 * the market's rotation) or "all" (every country of the market).
 */
export async function enqueue(marketKey: string, country: string, trigger: "MANUAL" | "SCHEDULED" = "MANUAL"): Promise<MarketJob[]> {
  const market = findMarket(marketKey);
  if (country !== "next" && country !== "all" && !market.countries.includes(country)) {
    throw new TargetMarketError(`${market.label} does not target ${country}.`);
  }
  return mutateMarketState((state) => {
    const countries = country === "all" ? market.countries : [country === "next" ? nextCountry(market, state) : country];
    const jobs = countries
      // A search for the same market and country already waiting is enough.
      .filter((c) => !state.queue.some((q) => q.market === market.key && q.country === c))
      .map((c) => ({ market: market.key, country: c, trigger }));
    state.queue = [...state.queue, ...jobs];
    return { state, result: jobs };
  });
}

export async function clearQueue(): Promise<number> {
  return mutateMarketState((state) => {
    const n = state.queue.length;
    state.queue = [];
    return { state, result: n };
  });
}

function localClock(now: Date, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: safeZone(timeZone),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Queue the day's searches for every market on autopilot, once per local day. */
export async function queueDailyMarkets(now: Date, timeZone: string): Promise<number> {
  const { date, time } = localClock(now, timeZone);
  return mutateMarketState((state) => {
    if (time < state.dailyAt) return { state, result: 0 };
    let added = 0;
    for (const key of state.daily) {
      const market = TARGET_MARKETS.find((m) => m.key === key);
      if (!market || state.lastDaily[key] === date) continue;
      state.lastDaily[key] = date;
      const count = Math.max(1, Math.min(market.countries.length, state.dailyCountries));
      for (let i = 0; i < count; i++) {
        const country = nextCountry(market, state);
        if (state.queue.some((q) => q.market === key && q.country === country)) continue;
        state.queue.push({ market: key, country, trigger: "SCHEDULED" });
        added++;
      }
    }
    return { state, result: added };
  });
}

/**
 * Start queued searches while capture slots are free. Returns what started.
 * A busy or over-budget refusal puts the job back at the front and stops;
 * any other failure is recorded against the job and the queue moves on.
 */
export async function drainQueue(): Promise<MarketHistoryEntry[]> {
  const config = await readCaptureConfig();
  const started: MarketHistoryEntry[] = [];
  for (let guard = 0; guard < 20; guard++) {
    const running = await prisma.scraperRun.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
    if (running >= config.maxConcurrentRuns) break;

    const taken = await mutateMarketState((state) => {
      const job = state.queue.shift();
      if (!job) return { state, result: null };
      const market = TARGET_MARKETS.find((m) => m.key === job.market);
      if (!market) return { state, result: null };
      const { city, search } = nextSearch(market, job.country, state);
      return { state, result: { job, market, city, search, perSearch: state.perSearch, readWebsites: state.readWebsites } };
    });
    if (!taken) break;

    const { job, market, city, search } = taken;
    const location = `${city}, ${job.country}`;
    const entry: MarketHistoryEntry = { ...job, city, search, at: new Date().toISOString(), runId: null, error: null };
    try {
      const { run } = await startBusinessSearch(
        { business: { mode: "typed", value: search }, location: { mode: "typed", value: location }, maxResults: taken.perSearch, readWebsites: taken.readWebsites },
        { business: search, location, how: { business: "typed", location: "typed" }, why: null, notes: [] },
        { name: `Target markets · ${market.label}`, groupName: listName(market, job.country), trigger: job.trigger, engineOnly: true },
      );
      entry.runId = run.id;
      started.push(entry);
    } catch (err) {
      if (err instanceof CaptureBusyError || err instanceof CaptureBudgetError) {
        // Not a fault: the slot went to something else. Put it back and wait.
        await mutateMarketState((state) => {
          state.queue.unshift({ market: job.market, country: job.country, trigger: job.trigger });
          return { state, result: null };
        });
        break;
      }
      entry.error = (err as Error).message.slice(0, 300);
      console.warn(`[target-markets] Could not start ${market.label} in ${location}:`, entry.error);
    }
    await mutateMarketState((state) => {
      state.history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
      return { state, result: null };
    });
  }
  return started;
}

/** The scheduler's turn: queue today's markets, then start what fits. */
export async function targetMarketsTick(now: Date): Promise<void> {
  const config = await readCaptureConfig();
  await queueDailyMarkets(now, config.timezone);
  const state = await readMarketState();
  if (state.queue.length) await drainQueue();
}

/** Lead counts per market and country, from the lists the searches fill. */
export async function marketCounts(): Promise<Record<string, Record<string, { leads: number; listId: string | null }>>> {
  const wanted = TARGET_MARKETS.flatMap((m) => m.countries.map((c) => ({ m, c, slug: listSlug(listName(m, c)) })));
  const groups = await prisma.leadGroup.findMany({
    where: { slug: { in: wanted.map((w) => w.slug) } },
    select: { id: true, slug: true, _count: { select: { leads: true } } },
  });
  const bySlug = new Map(groups.map((g) => [g.slug, g]));
  const out: Record<string, Record<string, { leads: number; listId: string | null }>> = {};
  for (const { m, c, slug } of wanted) {
    const g = bySlug.get(slug);
    (out[m.key] ??= {})[c] = { leads: g?._count.leads ?? 0, listId: g?.id ?? null };
  }
  return out;
}
