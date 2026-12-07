import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { Badge, Button, Card, Toggle } from "./ui";
import type { ScraperRun } from "../lib/types";

/**
 * "Find businesses": the free search on the internal engine.
 *
 * Two questions — what kind of business, and where — and for each one three
 * ways to answer: type it (or pick from the list), let the AI choose, or
 * surprise me. The plan is shown in a sentence before anything runs, and the
 * run is followed here until its leads are filed.
 */

type PickMode = "typed" | "ai" | "random";

interface Resolved {
  business: string;
  location: string;
  how: { business: PickMode; location: PickMode };
  why: string | null;
  notes: string[];
}

interface Options {
  businesses: string[];
  locations: string[];
  homeMarket: string;
  world: Array<{ continent: string; countries: string[] }>;
}

/** Where an AI or random place may come from. */
interface Scope {
  continent: string | null;
  country: string | null;
}

/**
 * Continent first, then — optionally — one country in it, found by typing.
 * Picking a country while "Anywhere" is selected moves the continent to the
 * country's own, so the two can never disagree.
 */
function PlaceScope({
  world,
  scope,
  onScope,
}: {
  world: Options["world"];
  scope: Scope;
  onScope: (scope: Scope) => void;
}) {
  const [query, setQuery] = useState("");
  const countries = useMemo(() => {
    const pool = world
      .filter((w) => !scope.continent || w.continent === scope.continent)
      .flatMap((w) => w.countries.map((name) => ({ name, continent: w.continent })));
    const q = query.trim().toLowerCase();
    return (q ? pool.filter((c) => c.name.toLowerCase().includes(q)) : pool).sort((a, b) => a.name.localeCompare(b.name));
  }, [world, scope.continent, query]);

  const chip = (active: boolean) =>
    `rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
      active ? "border-ink bg-ink text-white" : "border-line bg-white text-muted hover:border-ink/40 hover:text-ink"
    }`;

  return (
    <div className="mt-3 space-y-3">
      <div>
        <span className="block text-[11px] font-medium uppercase tracking-[.06em] text-muted">Continent</span>
        <div className="mt-1.5 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Continent">
          <button type="button" role="radio" aria-checked={!scope.continent} className={chip(!scope.continent)} onClick={() => onScope({ continent: null, country: null })}>
            Anywhere
          </button>
          {world.map((w) => (
            <button
              key={w.continent}
              type="button"
              role="radio"
              aria-checked={scope.continent === w.continent}
              className={chip(scope.continent === w.continent)}
              onClick={() => onScope({ continent: w.continent, country: null })}
            >
              {w.continent}
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="block text-[11px] font-medium uppercase tracking-[.06em] text-muted">Country</span>
        {scope.country ? (
          <div className="mt-1.5 flex items-center gap-2">
            <span className="rounded-full border border-ink bg-ink px-2.5 py-1 text-[11px] font-medium text-white">{scope.country}</span>
            <button type="button" className="text-[11px] text-muted underline hover:text-ink" onClick={() => onScope({ ...scope, country: null })}>
              Any country instead
            </button>
          </div>
        ) : (
          <>
            <p className="mt-1 text-[11px] text-muted">
              Any country {scope.continent ? `in ${scope.continent}` : "in the world"} — or search to choose one:
            </p>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${scope.continent ? `${scope.continent} ` : ""}countries…`}
              className="input mt-1.5 text-sm"
              aria-label="Search countries"
            />
            <div className="mt-1.5 max-h-36 overflow-y-auto rounded-lg border border-line/70 bg-white p-1.5">
              {countries.length === 0 ? (
                <p className="px-1 py-1 text-[11px] text-muted">No country matches "{query}".</p>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {countries.map((c) => (
                    <button
                      key={c.name}
                      type="button"
                      className={chip(false)}
                      onClick={() => {
                        onScope({ continent: c.continent, country: c.name });
                        setQuery("");
                      }}
                    >
                      {c.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function scopeLabel(scope: Scope): string {
  return scope.country ?? scope.continent ?? "anywhere in the world";
}

const MODES: Array<{ mode: PickMode; label: string; hint: string }> = [
  { mode: "typed", label: "Type or pick", hint: "You decide" },
  { mode: "ai", label: "Let AI decide", hint: "Picks one likely to need a website" },
  { mode: "random", label: "Surprise me", hint: "A random pick you haven't searched yet" },
];

const HOW_LABEL: Record<PickMode, string> = { typed: "your choice", ai: "chosen by AI", random: "picked at random" };

function ModeChooser({
  title,
  step,
  mode,
  onMode,
  value,
  onValue,
  listId,
  options,
  chips,
  placeholder,
  children,
}: {
  title: string;
  step: string;
  mode: PickMode;
  onMode: (mode: PickMode) => void;
  value: string;
  onValue: (value: string) => void;
  listId: string;
  options: string[];
  /** Quick picks under the box; the first six options when not given. */
  chips?: string[];
  placeholder: string;
  /** Shown under the explanation when the mode is AI or random. */
  children?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line/70 bg-cream/10 p-4">
      <div className="flex items-baseline gap-2">
        <span className="font-mono text-[11px] text-muted">{step}</span>
        <span className="text-sm font-medium text-ink">{title}</span>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-1.5" role="radiogroup" aria-label={title}>
        {MODES.map((m) => (
          <button
            key={m.mode}
            type="button"
            role="radio"
            aria-checked={mode === m.mode}
            onClick={() => onMode(m.mode)}
            title={m.hint}
            className={`rounded-lg border px-2 py-2 text-xs font-medium transition ${
              mode === m.mode ? "border-ink bg-ink text-white" : "border-line bg-white text-muted hover:border-ink/40 hover:text-ink"
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>
      {mode === "typed" ? (
        <>
          <input
            type="text"
            list={listId}
            value={value}
            onChange={(e) => onValue(e.target.value)}
            placeholder={placeholder}
            className="input mt-3 text-sm"
            maxLength={80}
          />
          <datalist id={listId}>
            {options.map((o) => (
              <option key={o} value={o} />
            ))}
          </datalist>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(chips ?? options.slice(0, 6)).map((o) => (
              <button
                key={o}
                type="button"
                onClick={() => onValue(o)}
                className="rounded-full border border-line bg-white px-2.5 py-1 text-[11px] text-muted hover:border-ink/40 hover:text-ink"
              >
                {o}
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="mt-3 text-xs leading-relaxed text-muted">{MODES.find((m) => m.mode === mode)?.hint}. You'll see the choice before anything runs.</p>
          {children}
        </>
      )}
    </div>
  );
}

const ACTIVE: ScraperRun["status"][] = ["QUEUED", "RUNNING"];

export function BusinessSearch() {
  const qc = useQueryClient();
  const [businessMode, setBusinessMode] = useState<PickMode>("typed");
  const [locationMode, setLocationMode] = useState<PickMode>("typed");
  const [business, setBusiness] = useState("");
  const [location, setLocation] = useState("");
  const [scope, setScope] = useState<Scope>({ continent: null, country: null });
  const [maxResults, setMaxResults] = useState(20);
  const [readWebsites, setReadWebsites] = useState(true);
  const [plan, setPlan] = useState<Resolved | null>(null);
  const [runId, setRunId] = useState<string | null>(null);

  const { data: options } = useQuery({
    queryKey: ["business-search-options"],
    queryFn: ({ signal }) => api.get<Options>("/capture/business-search/options", signal),
    staleTime: 10 * 60_000,
  });

  // The home market is the sensible first answer to "where".
  useEffect(() => {
    if (options?.homeMarket && !location) setLocation(options.homeMarket);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options?.homeMarket]);

  // Any change to the choices makes an earlier plan stale.
  useEffect(() => setPlan(null), [businessMode, locationMode, business, location, scope]);

  const body = (extra: Record<string, unknown>) => ({
    business: { mode: businessMode, value: business },
    location: { mode: locationMode, value: location, continent: scope.continent, country: scope.country },
    maxResults,
    readWebsites,
    ...extra,
  });

  const preview = useMutation({
    mutationFn: () => api.post<{ search: Resolved }>("/capture/business-search", body({ preview: true })),
    onSuccess: (data) => setPlan(data.search),
  });

  const start = useMutation({
    mutationFn: () =>
      api.post<{ runId: string; search: Resolved }>(
        "/capture/business-search",
        body(plan ? { resolved: { business: plan.business, location: plan.location } } : {}),
      ),
    onSuccess: (data) => {
      setPlan(data.search);
      setRunId(data.runId);
      void qc.invalidateQueries({ queryKey: ["scraper-runs"] });
    },
  });

  const { data: run } = useQuery({
    queryKey: ["business-search-run", runId],
    queryFn: ({ signal }) => api.get<ScraperRun & { provider?: string | null; fallbackReason?: string | null }>(`/scrapers/runs/${runId}`, signal),
    enabled: Boolean(runId),
    refetchInterval: (q) => (q.state.data && !ACTIVE.includes(q.state.data.status) ? false : 3000),
  });

  const finished = run && !ACTIVE.includes(run.status);
  useEffect(() => {
    if (finished) {
      void qc.invalidateQueries({ queryKey: ["leads"] });
      void qc.invalidateQueries({ queryKey: ["scraper-overview"] });
    }
  }, [finished, qc]);

  const typedMissing =
    (businessMode === "typed" && !business.trim()) || (locationMode === "typed" && !location.trim());
  const allTyped = businessMode === "typed" && locationMode === "typed";
  const busy = preview.isPending || start.isPending || (runId != null && !finished);
  const error = (preview.error ?? start.error) as Error | null;

  const reset = () => {
    setRunId(null);
    setPlan(null);
    start.reset();
  };

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-medium text-ink">Find businesses</h2>
          <p className="mt-1 max-w-xl text-sm text-muted">
            Answer two questions — what kind of business, and where. Each can be typed, left to the AI, or picked at random.
            Runs on DakyXTech's own engine: free, no Apify credits.
          </p>
        </div>
        <Badge tone="positive">Free</Badge>
      </div>

      <div className="mt-5 grid gap-3 md:grid-cols-2">
        <ModeChooser
          step="1"
          title="What kind of business?"
          mode={businessMode}
          onMode={setBusinessMode}
          value={business}
          onValue={setBusiness}
          listId="business-search-trades"
          options={options?.businesses ?? []}
          placeholder="e.g. dentists, hotels, law firms"
        />
        <ModeChooser
          step="2"
          title="Where?"
          mode={locationMode}
          onMode={setLocationMode}
          value={location}
          onValue={setLocation}
          listId="business-search-places"
          options={options?.locations ?? []}
          placeholder="e.g. Kumasi, Ghana or Lisbon, Portugal"
          chips={[options?.homeMarket, "London, United Kingdom", "Dubai, United Arab Emirates", "Toronto, Canada", "Lagos, Nigeria", "Sydney, Australia"].filter(
            (x, i, all): x is string => Boolean(x) && all.indexOf(x) === i,
          ).slice(0, 6)}
        >
          {options?.world && <PlaceScope world={options.world} scope={scope} onScope={setScope} />}
        </ModeChooser>
      </div>

      <div className="mt-4 grid gap-4 rounded-xl border border-line/70 p-4 sm:grid-cols-2">
        <label className="block">
          <span className="flex items-baseline justify-between text-xs font-medium text-ink">
            How many businesses
            <span className="font-mono text-muted">{maxResults}</span>
          </span>
          <input
            type="range"
            min={5}
            max={60}
            step={5}
            value={maxResults}
            onChange={(e) => setMaxResults(Number(e.target.value))}
            className="mt-2 w-full accent-blue"
          />
          <span className="mt-1 block text-[11px] text-muted">More takes longer. 20 is a good start.</span>
        </label>
        <div>
          <Toggle checked={readWebsites} onChange={setReadWebsites} label="Read their websites for emails" />
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            Visits each business's own site (contact and about pages) to find an email. Sites that refuse visitors are skipped, never forced.
          </p>
        </div>
      </div>

      {/* The plan, in one sentence, before anything runs. */}
      <div className="mt-4 rounded-xl bg-sunken px-4 py-3 text-sm">
        {plan ? (
          <div>
            <p className="text-ink">
              We'll search <strong>{plan.business}</strong> in <strong>{plan.location}</strong>
              <span className="text-muted">
                {" "}
                — business {HOW_LABEL[plan.how.business]}, place {HOW_LABEL[plan.how.location]}.
              </span>
            </p>
            {plan.why && <p className="mt-1 text-xs text-muted">Why: {plan.why}</p>}
            {plan.notes.map((n) => (
              <p key={n} className="mt-1 text-xs text-warn-text">{n}</p>
            ))}
          </div>
        ) : allTyped && !typedMissing ? (
          <p className="text-ink">
            We'll search <strong>{business.trim()}</strong> in <strong>{location.trim()}</strong>, up to {maxResults} businesses.
          </p>
        ) : typedMissing ? (
          <p className="text-muted">Fill in the box{businessMode === "typed" && locationMode === "typed" ? "es" : ""} above, or switch it to "Let AI decide" or "Surprise me".</p>
        ) : (
          <p className="text-muted">
            Press "Show me the plan" to see what the AI or the random pick chose
            {locationMode !== "typed" ? <> (the place will be in <strong className="text-ink">{scopeLabel(scope)}</strong>)</> : null} — or just
            run it.
          </p>
        )}
      </div>

      {error && <p className="mt-3 text-sm text-danger-text">{error.message}</p>}

      {!runId && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="accent" onClick={() => start.mutate()} disabled={busy || typedMissing}>
            {start.isPending ? "Starting…" : "Find businesses"}
          </Button>
          {!allTyped && (
            <Button variant="secondary" onClick={() => preview.mutate()} disabled={busy || typedMissing}>
              {preview.isPending ? "Choosing…" : plan ? "Choose again" : "Show me the plan"}
            </Button>
          )}
        </div>
      )}

      {runId && (
        <div className="mt-4 rounded-xl border border-line p-4">
          {!run || ACTIVE.includes(run.status) ? (
            <div className="flex items-center gap-3 text-sm text-ink">
              <span className="h-2 w-2 animate-pulse rounded-full bg-blue" aria-hidden />
              Searching the map{readWebsites ? " and reading websites" : ""}… this usually takes under a minute, longer when the
              map servers are busy. You can leave this page; the leads are filed either way.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={run.status === "SUCCEEDED" ? "positive" : "danger"}>
                  {run.status === "SUCCEEDED" ? "Done" : "Did not finish"}
                </Badge>
                <span className="text-sm text-ink">
                  {run.itemsFetched} found · {run.leadsCreated} new lead{run.leadsCreated === 1 ? "" : "s"}
                  {run.duplicates ? ` · ${run.duplicates} already in your leads` : ""}
                </span>
                {run.provider && run.provider !== "python" && <Badge tone="info">Apify helped</Badge>}
              </div>
              {run.status !== "SUCCEEDED" && /overpass|request_failed|timeout|nominatim/i.test(run.error ?? "") && (
                <p className="text-sm text-ink">
                  The free map servers were too busy to answer. Nothing was charged — press "Search again" in a few minutes, or
                  try a bigger city nearby.
                </p>
              )}
              {run.status !== "SUCCEEDED" && /location_not_found/i.test(run.error ?? "") && (
                <p className="text-sm text-ink">That place couldn't be found on the map. Try adding the country, e.g. "Ho, Ghana".</p>
              )}
              {run.error && <p className="text-xs text-muted">Details: {run.error}</p>}
              {run.leads && run.leads.length > 0 && (
                <ul className="divide-y divide-line/60 rounded-lg border border-line/60">
                  {run.leads.slice(0, 8).map((lead) => (
                    <li key={lead.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                      <span className="font-medium text-ink">{lead.companyName ?? lead.contactName}</span>
                      <span className="text-muted">
                        {[lead.contactEmail, lead.contactPhone, lead.website?.replace(/^https?:\/\//, "")].filter(Boolean).join(" · ") ||
                          "no contact details published"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2">
                <Link to="/leads" className="text-sm font-medium text-blue underline">
                  Open Leads
                </Link>
                <button type="button" onClick={reset} className="text-sm text-muted hover:text-ink">
                  Search again
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <p className="mt-4 text-[11px] text-muted">
        Business listings from Google Places when a key is saved in Settings, otherwise from OpenStreetMap (© OpenStreetMap contributors).
      </p>
    </Card>
  );
}
