import type { EngineCapability, EngineConfig, ScrapeProvider } from "./engineConfig.js";
import { runEngine, type EngineError, type EngineResult, type EngineStatus } from "./pythonEngine.js";

/**
 * The one place that decides which provider runs a scraping job, and whether a
 * failed Python job may be handed to Apify.
 *
 * Every lead-capture run goes through `runSource` (scraperRunner.ts) — a
 * scheduled source, Quick capture, and the agents' `capture.find` /
 * `capture.read` / `capture.run` alike — so routing there, through this file,
 * is routing everything without a second path for any caller.
 *
 * **The rule this file exists to hold:** a site that refused us is answered
 * with that refusal. A 401, 403 or 429, a bot challenge, a robots.txt
 * disallow or a private address is `blocked`, and a blocked target is never
 * sent to Apify — Apify's residential proxies would be a way round the
 * refusal, which is precisely what is not allowed. Only a technical failure
 * on our side (no interpreter, a crash, a timeout, a 5xx, our own API key
 * refused) may fall back, and only while the fallback switch is on.
 */

/** Actor ids the engine can stand in for. Any other pairing stays on Apify, as chosen. */
const ENGINE_ACTORS: Record<string, EngineCapability> = {
  "vdrmota/contact-info-scraper": "contacts",
  "compass/crawler-google-places": "discover",
};

export function engineCapabilityFor(actorId: string): EngineCapability | null {
  return ENGINE_ACTORS[actorId.trim().toLowerCase().replace("~", "/")] ?? null;
}

/**
 * An input key the OS adds to a Maps-shaped source to say "the free business
 * search, on the internal engine". Its value is the engine's discovery source:
 * "auto" (Google Places when a key is saved, OpenStreetMap otherwise),
 * "places" or "osm". It is never sent to Apify — `stripEngineKeys` removes it.
 */
export const ENGINE_SOURCE_KEY = "dakyxEngineSource";
export type DiscoverySource = "auto" | "places" | "osm";

/**
 * Set on a search that must run on the internal engine and nowhere else (the
 * target markets): no Apify fallback, and a refusal rather than a quiet
 * hand-over when the engine cannot take it.
 */
export const ENGINE_ONLY_KEY = "dakyxEngineOnly";

export function engineOnly(input: Record<string, unknown>): boolean {
  return input[ENGINE_ONLY_KEY] === true;
}

export function engineSourceOf(input: Record<string, unknown>): DiscoverySource | null {
  const value = input[ENGINE_SOURCE_KEY];
  return value === "auto" || value === "places" || value === "osm" ? value : null;
}

/** The input as an Apify actor should see it: without the OS's own markers. */
export function stripEngineKeys(input: Record<string, unknown>): Record<string, unknown> {
  if (!(ENGINE_SOURCE_KEY in input) && !(ENGINE_ONLY_KEY in input)) return input;
  const { [ENGINE_SOURCE_KEY]: _drop, [ENGINE_ONLY_KEY]: _only, ...rest } = input;
  return rest;
}

export interface ProviderChoice {
  provider: ScrapeProvider;
  capability: EngineCapability | null;
  /** Why, in a sentence that can be stored on the run and shown to the Owner. */
  reason: string;
}

/**
 * Inputs the engine cannot honour, per capability. A Maps source driven by
 * place URLs, a custom polygon or a list of place ids is not a text search,
 * and translating it into one would quietly search for something else.
 */
function inputSupported(capability: EngineCapability, input: Record<string, unknown>): string | null {
  if (capability === "contacts") {
    return contactTargets(input).length > 0 ? null : "the source has no start URLs the engine can read";
  }
  const searches = input.searchStringsArray;
  if (!Array.isArray(searches) || !searches.some((s) => typeof s === "string" && s.trim())) {
    return "the source searches by something other than a phrase";
  }
  for (const key of ["startUrls", "placeIds", "customGeolocation", "allPlacesNoSearchAction"]) {
    const value = input[key];
    if (value != null && value !== "" && !(Array.isArray(value) && value.length === 0)) {
      return `the source uses "${key}", which only the Apify actor understands`;
    }
  }
  return null;
}

export function chooseProvider(args: {
  actorId: string;
  input: Record<string, unknown>;
  engine: EngineConfig;
  placesKey: boolean;
  /** An operator's explicit choice for this one job. */
  forced?: ScrapeProvider | null;
}): ProviderChoice {
  const capability = engineCapabilityFor(args.actorId);
  if (args.forced === "apify") return { provider: "apify", capability, reason: "Apify was chosen for this run." };
  if (!capability) {
    return { provider: "apify", capability: null, reason: `${args.actorId} is an Apify specialist with no internal equivalent.` };
  }
  // The free business search was asked for by name: it runs on the engine,
  // with or without a Places key, whatever the default for Maps sources is.
  const explicit = capability === "discover" ? engineSourceOf(args.input) : null;
  if (explicit) {
    const unsupportedExplicit = inputSupported(capability, args.input);
    if (unsupportedExplicit) return { provider: "apify", capability, reason: `Apify, because ${unsupportedExplicit}.` };
    if (explicit === "places" && !args.placesKey) {
      return { provider: "python", capability, reason: "Internal engine; no Places key, so OpenStreetMap is used." };
    }
    return { provider: "python", capability, reason: "Internal engine: the free business search." };
  }
  const configured = args.engine.capabilities[capability] ?? args.engine.defaultProvider;
  if (configured === "apify" && args.forced !== "python") {
    return { provider: "apify", capability, reason: `Lead capture settings send ${capability} to Apify.` };
  }
  const unsupported = inputSupported(capability, args.input);
  if (unsupported) return { provider: "apify", capability, reason: `Apify, because ${unsupported}.` };
  if (capability === "discover" && !args.placesKey) {
    return { provider: "apify", capability, reason: "Apify, because no Google Places API key is saved for the internal engine." };
  }
  return { provider: "python", capability, reason: "Internal engine first." };
}

/** Engine failures that are ours to fix, not the source's decision. */
const TECHNICAL_UNSUPPORTED = new Set(["python_not_installed", "engine_missing", "playwright_not_installed"]);
/** A credential of ours refused or absent: another provider can legitimately do it. */
const OWN_CREDENTIAL = /^(missing_api_key|places_http_(401|403))$/;

export interface FallbackDecision {
  allowed: boolean;
  reason: string;
}

export function fallbackDecision(status: EngineStatus, errors: EngineError[], engine: EngineConfig): FallbackDecision {
  const reason = errors[0]?.reason ?? status;
  if (status === "success" || status === "partial") return { allowed: false, reason: "Nothing to rescue." };
  if (status === "blocked") {
    return { allowed: false, reason: `Refused by the site (${reason}); a refusal is reported, never routed round.` };
  }
  let technical = false;
  if (status === "retryable_failure") technical = true;
  else if (status === "unsupported") technical = errors.some((e) => TECHNICAL_UNSUPPORTED.has(e.reason));
  else if (status === "permanent_failure") technical = errors.some((e) => OWN_CREDENTIAL.test(e.reason));
  if (!technical) return { allowed: false, reason: `Not a technical failure (${reason}); another provider cannot fix it.` };
  if (!engine.fallbackEnabled) return { allowed: false, reason: `Apify fallback is switched off (${reason}).` };
  return { allowed: true, reason: `Internal engine failed (${reason}).` };
}

// --- Translating actor input into engine targets ------------------------------

export function contactTargets(input: Record<string, unknown>): string[] {
  const raw = Array.isArray(input.startUrls) ? input.startUrls : [];
  const urls = raw
    .map((entry) => (typeof entry === "string" ? entry : (entry as { url?: unknown })?.url))
    .filter((url): url is string => typeof url === "string" && url.trim().length > 0)
    .map((url) => url.trim());
  return [...new Set(urls)];
}

export function discoverTargets(input: Record<string, unknown>): { queries: string[]; location: string; perSearch: number } {
  const queries = (Array.isArray(input.searchStringsArray) ? input.searchStringsArray : [])
    .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    .map((q) => q.trim());
  const perSearch = Number(input.maxCrawledPlacesPerSearch);
  return {
    queries: [...new Set(queries)],
    location: typeof input.locationQuery === "string" ? input.locationQuery.trim() : "",
    perSearch: Number.isFinite(perSearch) && perSearch > 0 ? Math.min(60, Math.floor(perSearch)) : 20,
  };
}

/** The same input with only these targets, for an Apify fallback of what Python could not do. */
export function narrowInput(capability: EngineCapability, input: Record<string, unknown>, targets: string[]): Record<string, unknown> {
  const keep = new Set(targets);
  if (capability === "contacts") {
    const startUrls = (Array.isArray(input.startUrls) ? input.startUrls : []).filter((entry) => {
      const url = typeof entry === "string" ? entry : (entry as { url?: unknown })?.url;
      return typeof url === "string" && keep.has(url.trim());
    });
    return { ...input, startUrls };
  }
  const searchStringsArray = (Array.isArray(input.searchStringsArray) ? input.searchStringsArray : []).filter(
    (q) => typeof q === "string" && keep.has(q.trim()),
  );
  return { ...input, searchStringsArray };
}

// --- Translating engine output into the rows the mapper already reads --------

interface EngineSite {
  url: string;
  status: EngineStatus;
  domain: string;
  title: string;
  emails: string[];
  phones: string[];
  phones_uncertain?: string[];
  linkedIns?: string[];
  facebooks?: string[];
  instagrams?: string[];
  twitters?: string[];
  youtubes?: string[];
  pages_checked: string[];
  errors: EngineError[];
}

interface EnginePlace {
  name: string;
  address: string;
  city: string;
  region: string;
  country_code: string;
  website: string;
  phone: string;
  category: string;
  rating: number | "";
  review_count: number | "";
  status: string;
  permanently_closed: boolean;
  temporarily_closed: boolean;
  google_maps_url: string;
  place_id: string;
  /** OpenStreetMap only: the address a business published on the map. */
  email?: string;
}

/** "Home | Acme Plumbing Ltd" → "Acme Plumbing Ltd". Null rather than a guess like "Home". */
export function companyFromTitle(title: string): string | null {
  const parts = title
    .split(/\s[|\-–—•:]\s|\s?\|\s?/)
    .map((p) => p.trim())
    .filter((p) => p.length > 1 && !/^(home|homepage|welcome|index|official (web)?site|contact( us)?)$/i.test(p));
  return parts[0]?.slice(0, 120) || null;
}

/** One row per site, in the vdrmota/contact-info-scraper vocabulary the mapper reads. */
export function contactItem(site: EngineSite): Record<string, unknown> {
  const company = companyFromTitle(site.title ?? "");
  return {
    domain: site.domain,
    originalStartUrl: site.url,
    ...(company ? { companyName: company } : {}),
    emails: site.emails ?? [],
    phones: site.phones ?? [],
    phonesUncertain: site.phones_uncertain ?? [],
    linkedIns: site.linkedIns ?? [],
    facebooks: site.facebooks ?? [],
    instagrams: site.instagrams ?? [],
    twitters: site.twitters ?? [],
    youtubes: site.youtubes ?? [],
    scrapedUrls: site.pages_checked ?? [],
    emailVerified: false,
    provider: "python",
  };
}

/** One row per place, in the compass/crawler-google-places vocabulary. */
export function placeItem(place: EnginePlace, query: string): Record<string, unknown> {
  return {
    title: place.name,
    address: place.address || undefined,
    city: place.city || undefined,
    state: place.region || undefined,
    countryCode: place.country_code || undefined,
    website: place.website || undefined,
    phone: place.phone || undefined,
    categoryName: place.category || undefined,
    totalScore: typeof place.rating === "number" ? place.rating : undefined,
    reviewsCount: typeof place.review_count === "number" ? place.review_count : undefined,
    permanentlyClosed: place.permanently_closed,
    temporarilyClosed: place.temporarily_closed,
    url: place.google_maps_url || undefined,
    placeId: place.place_id,
    searchString: query,
    emails: place.email ? [place.email] : undefined,
    provider: "python",
    source: place.place_id.startsWith("osm:") ? "openstreetmap" : "google_places_api",
  };
}

// --- Running a job on the engine -----------------------------------------------

export interface TargetOutcome {
  target: string;
  status: EngineStatus;
  reason: string | null;
  rows: number;
  /** True when this target may be retried on Apify. */
  fallback: boolean;
  fallbackReason: string | null;
}

export interface EngineJobResult {
  capability: EngineCapability;
  items: Record<string, unknown>[];
  outcomes: TargetOutcome[];
  durationMs: number;
  engineVersion: string | null;
}

function outcomeFor(target: string, res: Pick<EngineResult, "status" | "errors">, rows: number, engine: EngineConfig): TargetOutcome {
  const decision = fallbackDecision(res.status, res.errors, engine);
  return {
    target,
    status: res.status,
    reason: res.errors[0]?.reason ?? null,
    rows,
    fallback: decision.allowed,
    fallbackReason: res.status === "success" || res.status === "partial" ? null : decision.reason,
  };
}

/** Seconds a contacts call may take: the engine waits a second between pages of one site. */
function contactsTimeout(sites: number, pages: number): number {
  return Math.min(14 * 60_000, 60_000 + sites * pages * 5_000);
}

export async function runContactsJob(
  input: Record<string, unknown>,
  engine: EngineConfig,
  options: { signal?: AbortSignal; maxSites?: number } = {},
): Promise<EngineJobResult> {
  const startedAt = Date.now();
  const targets = contactTargets(input).slice(0, options.maxSites ?? 20);
  const perSite = Number(input.maxRequestsPerStartUrl);
  const pages = Number.isFinite(perSite) && perSite > 0 ? Math.min(5, Math.floor(perSite)) : 5;
  const res = await runEngine<{ sites?: EngineSite[] }>("contacts", [...targets, "--max-pages", String(pages)], {
    timeoutMs: contactsTimeout(targets.length, pages),
    signal: options.signal,
  });
  const sites = res.data.sites ?? [];
  const items: Record<string, unknown>[] = [];
  const outcomes: TargetOutcome[] = [];
  if (sites.length === 0) {
    // The engine as a whole failed (crash, timeout, no interpreter): every
    // target shares that one outcome.
    for (const target of targets) outcomes.push(outcomeFor(target, res, 0, engine));
  } else {
    targets.forEach((target, i) => {
      const site = sites[i];
      if (!site) {
        outcomes.push(outcomeFor(target, { status: "retryable_failure", errors: [{ reason: "missing_from_output" }] }, 0, engine));
        return;
      }
      const ok = site.status === "success" || site.status === "partial";
      if (ok) items.push(contactItem(site));
      outcomes.push(outcomeFor(target, site, ok ? 1 : 0, engine));
    });
  }
  return { capability: "contacts", items, outcomes, durationMs: Date.now() - startedAt, engineVersion: res.engine_version ?? null };
}

export async function runDiscoverJob(
  input: Record<string, unknown>,
  engine: EngineConfig,
  options: { signal?: AbortSignal; placesKey: string; maxResults?: number },
): Promise<EngineJobResult> {
  const startedAt = Date.now();
  // A Maps source routed here by the default always has a key ("places"); the
  // free business search says which source it wants.
  const asked = engineSourceOf(input);
  const source: DiscoverySource = asked === "places" && !options.placesKey ? "osm" : (asked ?? "places");
  const { queries, location, perSearch } = discoverTargets(input);
  const items: Record<string, unknown>[] = [];
  const outcomes: TargetOutcome[] = [];
  let engineVersion: string | null = null;
  let budget = options.maxResults ?? Infinity;

  for (const query of queries) {
    if (options.signal?.aborted) break;
    const want = Math.max(1, Math.min(perSearch, budget));
    const res = await runEngine<{ places?: EnginePlace[] }>(
      "discover",
      [query, location, "--max-results", String(want), "--no-csv", "--source", source],
      // OpenStreetMap's public servers queue under load, and the engine waits
      // and retries across mirrors rather than failing the first busy answer.
      { timeoutMs: source === "places" ? 90_000 : 7 * 60_000, signal: options.signal, env: { GOOGLE_MAPS_API_KEY: options.placesKey } },
    );
    engineVersion ??= res.engine_version ?? null;
    const places = res.data.places ?? [];
    for (const place of places) items.push(placeItem(place, query));
    budget -= places.length;
    outcomes.push(outcomeFor(query, res, places.length, engine));
  }

  // The Maps actor is asked for the emails each business publishes
  // (`scrapeContacts`), and a list with no addresses cannot be written to. The
  // Places API has no emails, so the engine reads each place's own site — the
  // same public pages, by the same guarded fetch.
  if (input.scrapeContacts === true && !options.signal?.aborted) {
    const withSite = items.filter((item) => typeof item.website === "string" && item.website).slice(0, 40);
    if (withSite.length) {
      const sites = await runContactsJob(
        { startUrls: withSite.map((item) => ({ url: item.website })), maxRequestsPerStartUrl: 3 },
        engine,
        { signal: options.signal, maxSites: 40 },
      );
      const byUrl = new Map(sites.items.map((row) => [String(row.originalStartUrl), row]));
      for (const item of withSite) {
        const found = byUrl.get(String(item.website).trim());
        if (!found) continue;
        item.emails = found.emails;
        item.phones = found.phones;
        for (const key of ["linkedIns", "facebooks", "instagrams", "twitters", "youtubes"]) item[key] = found[key];
      }
    }
  }

  return { capability: "discover", items, outcomes, durationMs: Date.now() - startedAt, engineVersion };
}
