import { prisma } from "../lib/prisma.js";
import { callModel } from "../lib/models/call.js";
import { runSource } from "./scraperRunner.js";
import { ENGINE_ONLY_KEY, ENGINE_SOURCE_KEY } from "./scraping/providerRouter.js";
import { CONTINENTS, WORLD, findCountry, placesIn, type Continent } from "./worldPlaces.js";

/**
 * "Find businesses": the free search on the internal engine, for a person who
 * wants leads without writing an actor input.
 *
 * Two things are asked for, a kind of business and a place, and each can be
 * typed (or picked from a list), left to the model, or drawn at random from a
 * curated list. Whatever is chosen becomes an ordinary Maps-shaped ad-hoc
 * source marked with `dakyxEngineSource`, so it runs through `runSource` like
 * every other capture: same scoring, same dedupe, same lists, and — if the
 * engine fails for a technical reason and the switch is on — the same Apify
 * fallback, to the Google Maps actor with the marker stripped.
 *
 * The engine searches Google Places when a key is saved and OpenStreetMap
 * otherwise, so this costs nothing either way.
 */

export type PickMode = "typed" | "ai" | "random";

/** Trades that need a website and usually lack a good one: who DakyXTech sells to. */
export const BUSINESS_IDEAS = [
  "dentists",
  "private clinics",
  "pharmacies",
  "hotels",
  "guest houses",
  "restaurants",
  "law firms",
  "accountants",
  "real estate agents",
  "architects",
  "private schools",
  "driving schools",
  "beauty salons",
  "spas",
  "gyms",
  "car repair shops",
  "car rental",
  "travel agencies",
  "logistics companies",
  "insurance agencies",
  "event venues",
  "construction companies",
  "bakeries",
  "furniture shops",
  "opticians",
  "veterinary clinics",
  "printing shops",
  "marketing agencies",
];

/** Suggestions for a typed place: every listed city, worldwide. */
export const LOCATION_IDEAS = placesIn({});

export interface PickInput {
  mode: PickMode;
  value?: string;
}

/**
 * Where an AI or random place may come from. Neither set means anywhere in the
 * world; a country narrows it further than a continent.
 */
export interface LocationScope {
  continent?: Continent | null;
  country?: string | null;
}

export interface BusinessSearchRequest {
  business: PickInput;
  location: PickInput & LocationScope;
  maxResults: number;
  readWebsites: boolean;
}

export interface ResolvedSearch {
  business: string;
  location: string;
  how: { business: PickMode; location: PickMode };
  /** Why the model chose it, when it did. */
  why: string | null;
  /** Anything the person should know, e.g. the model was unavailable. */
  notes: string[];
}

export class BusinessSearchError extends Error {}

const clean = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

/** "Anywhere", "Europe", or "Ghana (Africa)": how the scope reads in a sentence. */
export function describeScope(scope: LocationScope): string {
  if (scope.country) return scope.country;
  if (scope.continent) return scope.continent;
  return "anywhere in the world";
}

/**
 * A random city inside the scope. The country is drawn first and then the
 * city, so a country with ten listed cities is no likelier than one with one,
 * and places searched recently are skipped while any others remain.
 */
export function randomPlace(scope: LocationScope, used: Set<string>): string {
  if (scope.country) return pick(placesIn({ country: scope.country }), used);
  const continents = scope.continent ? [scope.continent] : [...CONTINENTS];
  const countries = continents.flatMap((c) => WORLD[c]);
  const fresh = countries.filter((country) => country.cities.some((city) => !used.has(`${city}, ${country.name}`.toLowerCase())));
  const country = pick(fresh.length ? fresh : countries);
  return pick(country.cities.map((city) => `${city}, ${country.name}`), used);
}

/** Does a place the model chose sit inside the scope it was given? */
export function insideScope(place: string, scope: LocationScope): boolean {
  if (!scope.country && !scope.continent) return true;
  const countryPart = place.split(",").pop()?.trim() ?? "";
  if (scope.country) return countryPart.toLowerCase() === scope.country.trim().toLowerCase() || place.toLowerCase().includes(scope.country.trim().toLowerCase());
  const found = findCountry(countryPart);
  return found ? found.continent === scope.continent : false;
}

function pick<T>(list: T[], avoid: Set<string> = new Set()): T {
  const fresh = list.filter((item) => !avoid.has(String(item).toLowerCase()));
  const pool = fresh.length ? fresh : list;
  return pool[Math.floor(Math.random() * pool.length)];
}

/** Searches already run here, so "random" and "AI" do not keep suggesting the same one. */
async function recentSearches(): Promise<Array<{ business: string; location: string }>> {
  const runs = await prisma.scraperRun.findMany({
    where: { provider: { in: ["python", "python+apify"] } },
    orderBy: { startedAt: "desc" },
    take: 60,
    select: { input: true },
  });
  const out: Array<{ business: string; location: string }> = [];
  for (const run of runs) {
    const input = (run.input ?? {}) as Record<string, unknown>;
    if (!input[ENGINE_SOURCE_KEY]) continue;
    const queries = Array.isArray(input.searchStringsArray) ? input.searchStringsArray : [];
    const business = typeof queries[0] === "string" ? queries[0] : "";
    const location = typeof input.locationQuery === "string" ? input.locationQuery : "";
    if (business) out.push({ business, location });
  }
  return out.slice(0, 20);
}

const AI_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["business", "location", "why"],
  properties: {
    business: { type: "string", description: "A kind of business, plural, 1-4 words, e.g. 'dental clinics'." },
    location: { type: "string", description: "A city or district with its country, e.g. 'Kumasi, Ghana'." },
    why: { type: "string", description: "One sentence: why this search is likely to find businesses that need a better website." },
  },
} as const;

async function askModel(
  fixed: { business?: string; location?: string },
  scope: LocationScope,
  recent: Array<{ business: string; location: string }>,
): Promise<{ business: string; location: string; why: string }> {
  const { data } = await callModel<{ business: string; location: string; why: string }>({
    purpose: "capture.business_search",
    job: "text",
    effort: "low",
    maxTokens: 400,
    system:
      "You choose one search for a lead finder. DakyXTech is a small technology team that builds and runs websites, " +
      "booking and payment flows and SEO for small and mid-sized businesses on a monthly retainer. Good searches are " +
      "trades whose customers look them up online before calling: clinics, hotels, schools, professional firms, " +
      "trades with showrooms. Avoid huge chains, government bodies and anything illegal. Prefer places where such " +
      "businesses are numerous. Answer with JSON only.",
    prompt: () =>
      [
        "DakyXTech is based in Ghana and works remotely, so clients can be anywhere.",
        !fixed.location
          ? scope.country
            ? `The place must be a city in ${scope.country}. Write it as "City, ${scope.country}".`
            : scope.continent
              ? `The place must be a city in a country in ${scope.continent}. Write it as "City, Country".`
              : "The place can be a city in any country. Vary the country; do not default to Africa."
          : "",
        fixed.business ? `The kind of business is fixed: "${fixed.business}". Choose only the place.` : "",
        fixed.location ? `The place is fixed: "${fixed.location}". Choose only the kind of business.` : "",
        recent.length
          ? `Searches already run (do not repeat these pairs):\n${recent.map((r) => `- ${r.business} in ${r.location}`).join("\n")}`
          : "",
        "Pick one search.",
      ]
        .filter(Boolean)
        .join("\n\n"),
    schema: AI_SCHEMA as unknown as Record<string, unknown>,
  });
  return { business: clean(data.business), location: clean(data.location), why: clean(data.why) || "" };
}

/** Turns the two choices into one concrete search, without running it. */
export async function resolveSearch(request: BusinessSearchRequest): Promise<ResolvedSearch> {
  const notes: string[] = [];
  const how = { business: request.business.mode, location: request.location.mode };
  let business = request.business.mode === "typed" ? clean(request.business.value) : "";
  let location = request.location.mode === "typed" ? clean(request.location.value) : "";
  if (request.business.mode === "typed" && !business) throw new BusinessSearchError("Type a kind of business, or pick one of the other options.");
  if (request.location.mode === "typed" && !location) throw new BusinessSearchError("Type a town or country, or pick one of the other options.");

  const recent = await recentSearches().catch(() => []);
  let why: string | null = null;

  const wantsAi = request.business.mode === "ai" || request.location.mode === "ai";
  if (wantsAi) {
    try {
      const answer = await askModel(
        { business: business || undefined, location: location || undefined },
        { continent: request.location.continent ?? null, country: request.location.country ?? null },
        recent,
      );
      if (request.business.mode === "ai" && answer.business) business = answer.business;
      if (request.location.mode === "ai" && answer.location) {
        if (insideScope(answer.location, request.location)) location = answer.location;
        else notes.push(`The AI suggested ${answer.location}, which is outside ${describeScope(request.location)}, so a place there was picked at random instead.`);
      }
      why = answer.why || null;
    } catch (err) {
      notes.push(`The AI could not choose (${(err as Error).message.slice(0, 140)}), so it was picked at random instead.`);
    }
  }

  // Random, and the fallback for an AI choice that did not come back.
  const usedBusinesses = new Set(recent.map((r) => r.business.toLowerCase()));
  const usedLocations = new Set(recent.map((r) => r.location.toLowerCase()));
  if (!business) {
    business = pick(BUSINESS_IDEAS, usedBusinesses);
    if (how.business === "ai") how.business = "random";
  }
  if (!location) {
    location = randomPlace(request.location, usedLocations);
    if (how.location === "ai") how.location = "random";
  }
  return { business, location, how, why, notes };
}

/** Resolves the search, creates a throwaway source for it and starts the run. */
export async function startBusinessSearch(
  request: BusinessSearchRequest,
  resolved?: ResolvedSearch,
  options: { name?: string; groupName?: string; trigger?: "MANUAL" | "SCHEDULED"; engineOnly?: boolean } = {},
) {
  const search = resolved ?? (await resolveSearch(request));
  const maxResults = Math.max(5, Math.min(60, Math.floor(request.maxResults || 20)));
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const source = await prisma.scraperSource.create({
    data: {
      name: `${options.name ?? "Find businesses"} · ${search.business} in ${search.location} · ${stamp}`,
      // The Maps actor's vocabulary, so the Apify fallback (if it is ever
      // needed) receives an input it already understands.
      actorId: "compass/crawler-google-places",
      input: {
        searchStringsArray: [search.business],
        locationQuery: search.location,
        maxCrawledPlacesPerSearch: maxResults,
        scrapeContacts: request.readWebsites,
        language: "en",
        [ENGINE_SOURCE_KEY]: "auto",
        ...(options.engineOnly ? { [ENGINE_ONLY_KEY]: true } : {}),
      },
      preset: "GOOGLE_MAPS",
      leadSource: "WEB_SCRAPE",
      groupName: options.groupName ?? `Find businesses · ${search.business} in ${search.location}`,
      adhoc: true,
      enabled: true,
      scheduleEnabled: false,
      maxItems: maxResults,
      // A person asked for exactly this, so a score floor would only hide rows.
      minScore: 0,
    },
  });
  try {
    const run = await runSource(source.id, options.trigger ?? "MANUAL", { provider: "python" });
    return { run, search, maxResults };
  } catch (err) {
    // Refused before it started (paused, a limit): leave no empty source behind.
    await prisma.scraperSource.delete({ where: { id: source.id } }).catch(() => null);
    throw err;
  }
}
