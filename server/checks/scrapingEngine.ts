import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { parseEngineConfig, ENGINE_DEFAULTS, type EngineConfig } from "../src/services/scraping/engineConfig.js";
import {
  chooseProvider,
  companyFromTitle,
  contactItem,
  contactTargets,
  discoverTargets,
  engineCapabilityFor,
  fallbackDecision,
  narrowInput,
  placeItem,
  stripEngineKeys,
  engineOnly,
  ENGINE_ONLY_KEY,
  ENGINE_SOURCE_KEY,
} from "../src/services/scraping/providerRouter.js";
import { runEngine } from "../src/services/scraping/pythonEngine.js";
import { screenshotMayFallBack } from "../src/services/scraping/hybridScreenshotService.js";
import { mapRow } from "../src/services/leadMapping.js";
import { DEFAULT_STATE, MARKET_CITIES, TARGET_MARKETS, listName, listSlug, nextCountry, nextSearch } from "../src/services/targetMarkets.js";

/**
 * The Python-first / Apify-fallback router. Needs no database, no key and no
 * network beyond 127.0.0.1 — only a Python 3 on PATH (or PYTHON_BIN).
 *
 * Most of what is asserted here is negative, on purpose: the property that
 * matters is that a site which refused us is never handed to Apify, whatever
 * the switches say. The rest of the engine's own behaviour is covered by
 * engine/test_engine.py.
 */

const on: EngineConfig = { ...ENGINE_DEFAULTS, capabilities: {} };
const off: EngineConfig = { ...on, fallbackEnabled: false };
let passed = 0;
const ok = (label: string) => {
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// --- 1. Provider selection ------------------------------------------------------
{
  const site = { startUrls: [{ url: "https://acme.test" }] };
  const search = { searchStringsArray: ["plumbers"], locationQuery: "Accra, Ghana" };

  assert.equal(engineCapabilityFor("vdrmota/contact-info-scraper"), "contacts");
  assert.equal(engineCapabilityFor("compass~crawler-google-places"), "discover");
  assert.equal(engineCapabilityFor("harvestapi/linkedin-company"), null);
  ok("only the two actors the engine can stand in for are mapped");

  assert.equal(chooseProvider({ actorId: "vdrmota/contact-info-scraper", input: site, engine: on, placesKey: false }).provider, "python");
  assert.equal(chooseProvider({ actorId: "compass/crawler-google-places", input: search, engine: on, placesKey: true }).provider, "python");
  ok("Python is chosen first for both supported workloads");

  for (const actorId of ["harvestapi/linkedin-company", "apify/facebook-pages-scraper", "apify/instagram-profile-scraper"]) {
    const choice = chooseProvider({ actorId, input: site, engine: on, placesKey: true });
    assert.equal(choice.provider, "apify", actorId);
    assert.match(choice.reason, /specialist/);
  }
  ok("social actors stay on Apify as specialists; nothing is scraped by the engine for them");

  assert.equal(chooseProvider({ actorId: "compass/crawler-google-places", input: search, engine: on, placesKey: false }).provider, "apify");
  ok("no Places key keeps Maps search on Apify");

  const viaUrls = { ...search, startUrls: [{ url: "https://maps.google.com/?cid=1" }] };
  assert.equal(chooseProvider({ actorId: "compass/crawler-google-places", input: viaUrls, engine: on, placesKey: true }).provider, "apify");
  assert.equal(chooseProvider({ actorId: "compass/crawler-google-places", input: { startUrls: [] }, engine: on, placesKey: true }).provider, "apify");
  ok("a Maps source that is not a phrase search is not translated into one");

  const capApify: EngineConfig = { ...on, capabilities: { contacts: "apify" } };
  assert.equal(chooseProvider({ actorId: "vdrmota/contact-info-scraper", input: site, engine: capApify, placesKey: true }).provider, "apify");
  const allApify: EngineConfig = { ...on, defaultProvider: "apify" };
  assert.equal(chooseProvider({ actorId: "vdrmota/contact-info-scraper", input: site, engine: allApify, placesKey: true }).provider, "apify");
  assert.equal(chooseProvider({ actorId: "vdrmota/contact-info-scraper", input: site, engine: on, placesKey: true, forced: "apify" }).provider, "apify");
  ok("per-capability, default and per-job operator choices all route to Apify when asked");

  // The free business search: on the engine with no Places key (OpenStreetMap),
  // even when Maps sources default to Apify — but an explicit Apify still wins.
  const free = { searchStringsArray: ["dentists"], locationQuery: "Kumasi", [ENGINE_SOURCE_KEY]: "auto" };
  const maps = "compass/crawler-google-places";
  assert.equal(chooseProvider({ actorId: maps, input: free, engine: on, placesKey: false }).provider, "python");
  assert.equal(chooseProvider({ actorId: maps, input: free, engine: allApify, placesKey: false }).provider, "python");
  assert.equal(chooseProvider({ actorId: maps, input: free, engine: on, placesKey: false, forced: "apify" }).provider, "apify");
  assert.equal(chooseProvider({ actorId: maps, input: { ...free, placeIds: ["x"] }, engine: on, placesKey: false }).provider, "apify");
  assert.deepEqual(stripEngineKeys(free), { searchStringsArray: ["dentists"], locationQuery: "Kumasi" });
  assert.equal(stripEngineKeys(free)[ENGINE_SOURCE_KEY], undefined);
  ok("the free business search runs on the engine without a Places key, and its marker never reaches Apify");

  const only = { ...free, [ENGINE_ONLY_KEY]: true };
  assert.equal(engineOnly(only), true);
  assert.equal(engineOnly(free), false);
  assert.deepEqual(stripEngineKeys(only), { searchStringsArray: ["dentists"], locationQuery: "Kumasi" });
  ok("a Python-only search is marked as such, and neither marker reaches Apify");
}

// --- 1b. Target markets ------------------------------------------------------------
{
  assert.equal(TARGET_MARKETS.length, 10);
  for (const market of TARGET_MARKETS) {
    assert.equal(market.countries.length, 6, market.key);
    for (const country of market.countries) assert.ok(MARKET_CITIES[country]?.length, `${market.key}: no cities for ${country}`);
    assert.ok(listSlug(listName(market, "United Arab Emirates")).length < 80, `${market.key}: list slug would be cut`);
  }
  const market = TARGET_MARKETS[0];
  const state = structuredClone(DEFAULT_STATE);
  const seen = Array.from({ length: 7 }, () => nextCountry(market, state));
  assert.deepEqual(seen.slice(0, 6), market.countries);
  assert.equal(seen[6], market.countries[0]);
  const a = nextSearch(market, "Canada", state);
  const b = nextSearch(market, "Canada", state);
  assert.notEqual(a.city, b.city);
  assert.notEqual(a.search, b.search);
  ok("ten markets of six countries, each with cities; rotation walks countries, cities and searches in turn");
  assert.equal(DEFAULT_STATE.dailyAt, "06:00");
  assert.deepEqual(DEFAULT_STATE.daily, TARGET_MARKETS.map((m) => m.key));
  ok("every market runs by itself at 06:00 unless switched off");
}

// --- 2. Fallback policy -----------------------------------------------------------
{
  const blockedReasons = ["http_401", "http_403", "http_429", "challenge_detected", "robots_disallowed", "private_address_blocked"];
  for (const reason of blockedReasons) {
    assert.equal(fallbackDecision("blocked", [{ reason }], on).allowed, false, reason);
  }
  ok("a blocked target is never sent to Apify, with the fallback switched on");

  assert.equal(fallbackDecision("unsupported", [{ reason: "unsupported_or_not_authorised" }], on).allowed, false);
  assert.equal(fallbackDecision("permanent_failure", [{ reason: "dns_failed" }], on).allowed, false);
  assert.equal(fallbackDecision("permanent_failure", [{ reason: "invalid_url_scheme" }], on).allowed, false);
  ok("unauthorised sources, dead domains and invalid input do not fall back");

  assert.equal(fallbackDecision("retryable_failure", [{ reason: "engine_timeout" }], on).allowed, true);
  assert.equal(fallbackDecision("retryable_failure", [{ reason: "http_503" }], on).allowed, true);
  assert.equal(fallbackDecision("unsupported", [{ reason: "python_not_installed" }], on).allowed, true);
  assert.equal(fallbackDecision("permanent_failure", [{ reason: "missing_api_key" }], on).allowed, true);
  assert.equal(fallbackDecision("permanent_failure", [{ reason: "places_http_403" }], on).allowed, true);
  ok("technical failures and our own refused credential may fall back");

  assert.equal(fallbackDecision("retryable_failure", [{ reason: "engine_timeout" }], off).allowed, false);
  assert.equal(fallbackDecision("unsupported", [{ reason: "python_not_installed" }], off).allowed, false);
  ok("the operator switch stops every fallback");

  assert.equal(screenshotMayFallBack("BOT_BLOCKED", true), false);
  assert.equal(screenshotMayFallBack("INVALID_URL", true), false);
  assert.equal(screenshotMayFallBack("PAGE_TIMEOUT", true), true);
  assert.equal(screenshotMayFallBack("PAGE_TIMEOUT", false), false);
  ok("screenshots: a bot wall stays local, a timeout may go to Apify only with the switch on");
}

// --- 3. Configuration -------------------------------------------------------------
{
  assert.deepEqual(parseEngineConfig(null, {}), ENGINE_DEFAULTS);
  assert.deepEqual(parseEngineConfig("{not json", {}), ENGINE_DEFAULTS);
  const stored = JSON.stringify({ defaultProvider: "apify", fallbackEnabled: false, capabilities: { contacts: "python", bogus: "x" } });
  const read = parseEngineConfig(stored, {});
  assert.equal(read.defaultProvider, "apify");
  assert.equal(read.fallbackEnabled, false);
  assert.deepEqual(read.capabilities, { contacts: "python" });
  const pinned = parseEngineConfig(stored, { SCRAPER_DEFAULT_PROVIDER: "python", SCRAPER_APIFY_FALLBACK: "true" });
  assert.equal(pinned.defaultProvider, "python");
  assert.equal(pinned.fallbackEnabled, true);
  ok("bad settings read as the shipped answer, and the two variables pin it");
}

// --- 4. Translation in and out ------------------------------------------------------
{
  const input = { startUrls: [{ url: " https://a.test " }, "https://b.test", { url: "https://a.test" }, { nope: 1 }], maxRequestsPerStartUrl: 8 };
  assert.deepEqual(contactTargets(input), ["https://a.test", "https://b.test"]);
  assert.deepEqual((narrowInput("contacts", input, ["https://b.test"]).startUrls as unknown[]).length, 1);
  const search = { searchStringsArray: ["dentists", "plumbers", ""], locationQuery: "Kumasi", maxCrawledPlacesPerSearch: 500 };
  assert.deepEqual(discoverTargets(search), { queries: ["dentists", "plumbers"], location: "Kumasi", perSearch: 60 });
  assert.deepEqual(narrowInput("discover", search, ["plumbers"]).searchStringsArray, ["plumbers"]);
  ok("actor input becomes engine targets, and a fallback carries only the targets handed over");

  assert.equal(companyFromTitle("Home | Acme Plumbing Ltd"), "Acme Plumbing Ltd");
  assert.equal(companyFromTitle("Acme Plumbing – Accra"), "Acme Plumbing");
  assert.equal(companyFromTitle("Home"), null);

  const rawPlace = {
      name: "Acme Dental",
      address: "1 Ring Rd, Accra",
      city: "Accra",
      region: "Greater Accra",
      country_code: "GH",
      website: "https://acmedental.test",
      phone: "+233 24 000 0000",
      category: "Dentist",
      rating: 4.6,
      review_count: 31,
      status: "OPERATIONAL",
      permanently_closed: false,
      temporarily_closed: false,
      google_maps_url: "https://maps.google.com/?cid=1",
      place_id: "ChIJ123",
  };
  const place = placeItem(rawPlace, "dentists");
  const mappedPlace = mapRow(place, { preset: "GOOGLE_MAPS" });
  assert.equal(mappedPlace.lead?.contactName, "Acme Dental");
  assert.equal(mappedPlace.lead?.externalId, "ChIJ123");
  assert.equal(mappedPlace.lead?.closed, false);
  const closed = mapRow(placeItem({ ...rawPlace, name: "Gone", place_id: "x", status: "CLOSED_PERMANENTLY", permanently_closed: true }, "q"), {
    preset: "GOOGLE_MAPS",
  });
  assert.equal(closed.lead?.closed, true);
  ok("a Places row maps exactly as a Maps actor row does, closed businesses included");

  const osm = placeItem({ ...rawPlace, rating: "", review_count: "", place_id: "osm:way/2", email: "hello@acmedental.test" }, "dentists");
  assert.deepEqual(osm.emails, ["hello@acmedental.test"]);
  assert.equal(osm.source, "openstreetmap");
  const mappedOsm = mapRow(osm, { preset: "GOOGLE_MAPS" });
  assert.equal(mappedOsm.lead?.contactEmail, "hello@acmedental.test");
  assert.equal(mappedOsm.lead?.externalId, "osm:way/2");
  ok("an OpenStreetMap row keeps the email the business published on the map");

  const contact = contactItem({
    url: "https://acme.test",
    status: "success",
    domain: "acme.test",
    title: "Contact | Acme Ltd",
    emails: ["info@acme.test"],
    phones: ["+233 24 111 2222"],
    linkedIns: ["https://www.linkedin.com/company/acme"],
    pages_checked: ["https://acme.test"],
    errors: [],
  });
  const mappedContact = mapRow(contact, { preset: "GENERIC_CONTACT" });
  assert.equal(mappedContact.lead?.contactEmail, "info@acme.test");
  assert.equal(mappedContact.lead?.contactPhone, "+233 24 111 2222");
  ok("a contact row maps exactly as the contact actor's row does");
}

// --- 5. The engine itself, as the OS runs it ----------------------------------------
const app = express();
app.get("/robots.txt", (_req, res) => res.type("text/plain").send("User-agent: *\nAllow: /\n"));
app.get("/", (_req, res) =>
  res.send(`<html><head><title>Fixture Co | Home</title></head><body>
    <a href="mailto:hello@fixtureco.test">mail</a> <a href="tel:+233201234567">call</a>
    <a href="/contact">contact</a></body></html>`),
);
app.get("/contact", (_req, res) => res.send(`<html><body>sales@fixtureco.test</body></html>`));
app.get("/walled", (_req, res) => res.status(403).send("no"));
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const loopback = { DAKYX_ENGINE_ALLOW_LOOPBACK: "1", DAKYX_ENGINE_DOMAIN_DELAY: "0" };

try {
  const health = await runEngine<{ places_api_key?: boolean }>("health", [], { env: { GOOGLE_MAPS_API_KEY: "should-not-arrive" } });
  assert.equal(health.status, "success", JSON.stringify(health.errors));
  assert.equal(health.data.places_api_key, false);
  ok("the engine answers, and the Places key is withheld from every command but discover");

  const found = await runEngine<{ sites: Array<Record<string, unknown>> }>("contacts", [base, `${base}/walled`, "--max-pages", "3"], { env: loopback });
  assert.equal(found.status, "partial");
  const [good, walled] = found.data.sites as never[] as Array<{ status: string; emails: string[]; errors: Array<{ reason: string }> }>;
  assert.equal(good.status, "success");
  assert.deepEqual(good.emails.sort(), ["hello@fixtureco.test", "sales@fixtureco.test"]);
  assert.equal(walled.status, "blocked");
  assert.equal(fallbackDecision("blocked", walled.errors as never, on).allowed, false);
  ok("contacts: one site captured, the walled one blocked and kept from Apify");

  const unsafe = await runEngine("contacts", ["http://169.254.169.254/latest/meta-data/"]);
  assert.equal(unsafe.status, "blocked");
  assert.equal(unsafe.errors[0]?.reason, "private_address_blocked");
  const noLoopback = await runEngine("contacts", [base]);
  assert.equal(noLoopback.status, "blocked", "loopback must be closed unless the test switch is passed");
  ok("SSRF: the metadata address and loopback are refused through the OS's own call");

  const noKey = await runEngine("discover", ["plumbers", "Accra", "--no-csv", "--source", "places"]);
  assert.equal(noKey.status, "permanent_failure");
  assert.equal(fallbackDecision(noKey.status, noKey.errors, on).allowed, true);
  ok("discover without a key fails as a configuration fault Apify may cover");

  const previous = process.env.PYTHON_BIN;
  process.env.PYTHON_BIN = "definitely-not-a-python-binary";
  const missing = await runEngine("health", []);
  if (previous == null) delete process.env.PYTHON_BIN;
  else process.env.PYTHON_BIN = previous;
  assert.equal(missing.status, "unsupported");
  assert.equal(missing.errors[0]?.reason, "python_not_installed");
  assert.equal(fallbackDecision(missing.status, missing.errors, on).allowed, true);
  ok("no Python on the server is a provider outage: Apify covers it");

  const quick = await runEngine("contacts", [base], { env: loopback, timeoutMs: 1 });
  assert.equal(quick.status, "retryable_failure");
  assert.equal(quick.errors[0]?.reason, "engine_timeout");
  ok("a call past its time box is killed and reported as retryable");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log(`\n${passed} scraping-engine checks passed`);
