import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TargetListModal } from "./TargetListModal";
import { api } from "../lib/api";
import { Badge, Button, Card, Toggle } from "./ui";

/**
 * Target markets: the ten industries DakyXTech sells to, each with its six
 * countries. One press finds leads in the next country of the rotation (or a
 * chosen one, or all six); "Every day" keeps a market filling by itself. Each
 * market and country has its own list, and the counts here are read from it.
 * Searches queue and start as capture slots free up — see targetMarkets.ts.
 */

interface Market {
  key: string;
  label: string;
  searches: string[];
  countries: string[];
  cities: Record<string, string[]>;
}

interface Settings {
  daily: string[];
  dailyAt: string;
  dailyCountries: number;
  perSearch: number;
  readWebsites: boolean;
}

interface HistoryEntry {
  market: string;
  country: string;
  city: string;
  search: string;
  at: string;
  runId: string | null;
  error: string | null;
  trigger: "MANUAL" | "SCHEDULED";
}

interface Overview {
  markets: Market[];
  counts: Record<string, Record<string, { leads: number; listId: string | null }>>;
  settings: Settings;
  queue: Array<{ market: string; country: string }>;
  running: Array<{ id: string; name: string }>;
  history: HistoryEntry[];
}

const SHORT: Record<string, string> = {
  "United Kingdom": "UK",
  "United States": "US",
  "United Arab Emirates": "UAE",
  "New Zealand": "NZ",
  "South Africa": "S. Africa",
};
const short = (country: string) => SHORT[country] ?? country;

function ago(iso: string): string {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function MarketCard({
  market,
  counts,
  daily,
  dailyAt,
  waiting,
  running,
  last,
  onRun,
  onDaily,
  onOpenList,
  pending,
}: {
  market: Market;
  counts: Record<string, { leads: number; listId: string | null }>;
  daily: boolean;
  dailyAt: string;
  waiting: string[];
  running: boolean;
  last: HistoryEntry | undefined;
  onRun: (country: string) => void;
  onDaily: (on: boolean) => void;
  onOpenList: (country: string, listId: string) => void;
  pending: boolean;
}) {
  const [country, setCountry] = useState("next");
  const total = market.countries.reduce((sum, c) => sum + (counts[c]?.leads ?? 0), 0);

  return (
    <div className="flex flex-col rounded-xl border border-line/70 bg-white p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-ink">{market.label}</h3>
          <p className="mt-0.5 text-[11px] text-muted">{market.searches.join(" · ")}</p>
        </div>
        <span className="whitespace-nowrap font-mono text-xs text-ink" title="Leads across all six countries">
          {total.toLocaleString()} leads
        </span>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {market.countries.map((c) => {
          const info = counts[c];
          const isWaiting = waiting.includes(c);
          const label = (
            <>
              {short(c)} <span className="font-mono opacity-70">{info?.leads ?? 0}</span>
              {isWaiting && <span aria-label="waiting" className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-blue" />}
            </>
          );
          const cls = "rounded-full border border-line px-2.5 py-1 text-[11px] font-medium text-ink";
          return info?.listId ? (
            <button
              key={c}
              type="button"
              onClick={() => onOpenList(c, info.listId!)}
              title={`Show the ${c} leads`}
              className={`${cls} hover:border-ink/40 hover:bg-sunken`}
            >
              {label}
            </button>
          ) : (
            <span key={c} title={`No leads from ${c} yet`} className={`${cls} text-muted`}>
              {label}
            </span>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select
          value={country}
          onChange={(e) => setCountry(e.target.value)}
          className="input h-8 w-auto py-0 text-xs"
          aria-label={`Where to search for ${market.label}`}
        >
          <option value="next">Next country in turn</option>
          {market.countries.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
          <option value="all">All {market.countries.length} countries</option>
        </select>
        <Button variant="accent" onClick={() => onRun(country)} disabled={pending}>
          Run now
        </Button>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line/60 pt-3">
        <Toggle checked={daily} onChange={onDaily} label={`Every day at ${dailyAt}`} />
        <span className="text-right text-[11px] text-muted">
          {running ? (
            <span className="text-ink">Searching now…</span>
          ) : waiting.length ? (
            `${waiting.length} waiting`
          ) : last ? (
            last.error ? (
              <span className="text-danger-text" title={last.error}>
                Last try failed · {ago(last.at)}
              </span>
            ) : (
              `Last: ${last.search} in ${last.city} · ${ago(last.at)}`
            )
          ) : (
            "Not searched yet"
          )}
        </span>
      </div>
    </div>
  );
}

export function TargetMarkets() {
  const qc = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [openList, setOpenList] = useState<{ id: string; title: string; subtitle: string } | null>(null);

  const { data, error } = useQuery({
    queryKey: ["target-markets"],
    queryFn: ({ signal }) => api.get<Overview>("/capture/target-markets", signal),
    refetchInterval: (q) => (q.state.data && (q.state.data.queue.length || q.state.data.running.length) ? 5000 : 30_000),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["target-markets"] });
    void qc.invalidateQueries({ queryKey: ["scraper-runs"] });
    void qc.invalidateQueries({ queryKey: ["leads"] });
  };

  const run = useMutation({
    mutationFn: (body: { market: string; country: string } | "all") =>
      body === "all"
        ? api.post<{ queued: Array<{ country: string }>; started: HistoryEntry[] }>("/capture/target-markets/run-all")
        : api.post<{ queued: Array<{ country: string }>; started: HistoryEntry[] }>("/capture/target-markets/run", body),
    onSuccess: (res) => {
      const started = res.started.map((s) => `${s.search} in ${s.city}, ${short(s.country)}`);
      const waiting = res.queued.length - res.started.length;
      setMessage(
        res.queued.length === 0
          ? "Already waiting their turn — they'll start as soon as a slot is free."
          : [
              started.length ? `Started: ${started.join("; ")}.` : "",
              waiting > 0 ? `${waiting} more will start as soon as a capture slot is free.` : "",
            ]
              .filter(Boolean)
              .join(" "),
      );
      refresh();
    },
  });

  const save = useMutation({
    mutationFn: (patch: Partial<Settings>) => api.put<{ settings: Settings }>("/capture/target-markets/settings", patch),
    onSuccess: refresh,
  });

  const clear = useMutation({
    mutationFn: () => api.delete<{ cleared: number }>("/capture/target-markets/queue"),
    onSuccess: (res) => {
      setMessage(`Cleared ${res.cleared} waiting search${res.cleared === 1 ? "" : "es"}.`);
      refresh();
    },
  });

  if (error) {
    return (
      <Card>
        <h2 className="font-display text-lg font-medium text-ink">Target markets</h2>
        <p className="mt-2 text-sm text-danger-text">{(error as Error).message}</p>
      </Card>
    );
  }
  if (!data) {
    return (
      <Card>
        <h2 className="font-display text-lg font-medium text-ink">Target markets</h2>
        <p className="mt-2 text-sm text-muted">Loading…</p>
      </Card>
    );
  }

  const { settings } = data;
  const totalLeads = Object.values(data.counts).reduce((sum, byCountry) => sum + Object.values(byCountry).reduce((s, c) => s + c.leads, 0), 0);
  const runError = (run.error ?? save.error ?? clear.error) as Error | null;

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-medium text-ink">Target markets</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted">
            The ten industries we sell to, each in its six countries. Every card runs by itself each day at {settings.dailyAt};
            press "Run now" on any card to search straight away — the next country in turn, a new city and a new search each
            time, or the country you choose. Every market and country fills its own list.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-ink">{totalLeads.toLocaleString()} leads</span>
          <Badge tone="positive">Free</Badge>
          <Button variant="accent" onClick={() => run.mutate("all")} disabled={run.isPending}>
            {run.isPending ? "Starting…" : "Run all now"}
          </Button>
        </div>
      </div>

      {(data.running.length > 0 || data.queue.length > 0) && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-sunken px-4 py-2.5 text-sm">
          <span className="h-2 w-2 animate-pulse rounded-full bg-blue" aria-hidden />
          <span className="text-ink">
            {data.running.length} searching now · {data.queue.length} waiting
          </span>
          {data.queue.length > 0 && (
            <button type="button" className="text-xs text-muted underline hover:text-ink" onClick={() => clear.mutate()} disabled={clear.isPending}>
              Clear waiting
            </button>
          )}
        </div>
      )}

      {message && <p className="mt-3 text-sm text-ink">{message}</p>}
      {runError && <p className="mt-3 text-sm text-danger-text">{runError.message}</p>}

      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {data.markets.map((market) => (
          <MarketCard
            key={market.key}
            market={market}
            counts={data.counts[market.key] ?? {}}
            daily={settings.daily.includes(market.key)}
            dailyAt={settings.dailyAt}
            waiting={data.queue.filter((q) => q.market === market.key).map((q) => q.country)}
            running={data.running.some((r) => r.name.startsWith(`Target markets · ${market.label} · `))}
            last={data.history.find((h) => h.market === market.key)}
            pending={run.isPending}
            onOpenList={(country, listId) => setOpenList({ id: listId, title: `${market.label} · ${country}`, subtitle: "Target markets" })}
            onRun={(country) => run.mutate({ market: market.key, country })}
            onDaily={(on) =>
              save.mutate({ daily: on ? [...settings.daily, market.key] : settings.daily.filter((k) => k !== market.key) })
            }
          />
        ))}
      </div>

      <div className="mt-4 grid gap-4 rounded-xl border border-line/70 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <label className="block">
          <span className="text-xs font-medium text-ink">Daily run time</span>
          <input
            type="time"
            defaultValue={settings.dailyAt}
            onBlur={(e) => e.target.value && e.target.value !== settings.dailyAt && save.mutate({ dailyAt: e.target.value })}
            className="input mt-1.5 text-sm"
          />
          <span className="mt-1 block text-[11px] text-muted">For markets set to "Every day", in your capture time zone.</span>
        </label>
        <label className="block">
          <span className="text-xs font-medium text-ink">Countries per day</span>
          <select
            value={settings.dailyCountries}
            onChange={(e) => save.mutate({ dailyCountries: Number(e.target.value) })}
            className="input mt-1.5 text-sm"
          >
            {[1, 2, 3, 6].map((n) => (
              <option key={n} value={n}>
                {n === 6 ? "All six" : `${n} (rotating)`}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-[11px] text-muted">How many countries each daily market searches.</span>
        </label>
        <label className="block">
          <span className="flex items-baseline justify-between text-xs font-medium text-ink">
            Businesses per search
            <span className="font-mono text-muted">{settings.perSearch}</span>
          </span>
          <input
            type="range"
            min={5}
            max={60}
            step={5}
            defaultValue={settings.perSearch}
            onMouseUp={(e) => save.mutate({ perSearch: Number((e.target as HTMLInputElement).value) })}
            onKeyUp={(e) => save.mutate({ perSearch: Number((e.target as HTMLInputElement).value) })}
            onTouchEnd={(e) => save.mutate({ perSearch: Number((e.target as HTMLInputElement).value) })}
            className="mt-2 w-full accent-blue"
          />
        </label>
        <div>
          <Toggle checked={settings.readWebsites} onChange={(on) => save.mutate({ readWebsites: on })} label="Read websites for emails" />
          <p className="mt-2 text-[11px] text-muted">Slower, but most leads then arrive with an email.</p>
        </div>
      </div>

      {data.history.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-medium text-ink">Recent searches</summary>
          <ul className="mt-2 divide-y divide-line/60 rounded-lg border border-line/60">
            {data.history.slice(0, 12).map((h) => {
              const market = data.markets.find((m) => m.key === h.market);
              return (
                <li key={`${h.at}-${h.market}-${h.country}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="text-ink">
                    <strong className="font-medium">{h.search}</strong> in {h.city}, {h.country}
                    <span className="text-muted"> · {market?.label}</span>
                  </span>
                  <span className={h.error ? "text-danger-text" : "text-muted"} title={h.error ?? undefined}>
                    {h.error ? "could not start" : h.trigger === "SCHEDULED" ? "daily" : "by hand"} · {ago(h.at)}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      )}

      <p className="mt-4 text-[11px] text-muted">
        Listings from Google Places when a key is saved in Settings, otherwise OpenStreetMap (© OpenStreetMap contributors). Searches
        run a few at a time, up to the "runs at once" limit in Settings → Lead capture.
      </p>
      <TargetListModal list={openList} onClose={() => setOpenList(null)} />
    </Card>
  );
}
