import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { Badge, Card, EmptyState, PageHeader, StatGrid, StatTile, Table } from "../components/ui";

/**
 * What people ask the Website Builder agent, in their own words
 * (`server/src/services/agentRequestLog.ts`).
 *
 * The question this page exists to answer is which requests a rule could
 * answer instead of a model. The "A rule could do this" panel is that list,
 * grouped by pattern with real examples; the table under it is the evidence.
 */

type Summary = {
  days: number;
  total: number;
  byRoute: Record<string, number>;
  applied: number;
  failed: number;
  costUsd: number;
  byKind: Array<{ kind: string; count: number }>;
  candidates: Array<{ candidate: string; label: string; count: number; examples: string[] }>;
};

type Item = {
  id: string;
  createdAt: string;
  site: { id: string; name: string };
  user: { name: string; email: string } | null;
  action: string;
  prompt: string;
  attachments: number;
  route: "rule" | "model" | "failed";
  actionKind: string | null;
  model: string | null;
  costUsd: number | null;
  durationMs: number;
  proposedChanges: number;
  affectedPages: number;
  structuralActions: number;
  findings: number;
  candidate: string | null;
  candidateLabel: string | null;
  explanation: string | null;
  error: string | null;
  outcome: "applied" | "failed" | null;
};

type Response = {
  summary: Summary;
  total: number;
  page: number;
  pageSize: number;
  sites: Array<{ id: string; name: string; count: number }>;
  items: Item[];
};

const WINDOWS = [7, 30, 90, 180] as const;

const usd = (amount: number) => (amount === 0 ? "$0" : amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`);
const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "—");

export function AgentRequests() {
  const [days, setDays] = useState<number>(30);
  const [route, setRoute] = useState("");
  const [candidate, setCandidate] = useState("");
  const [kind, setKind] = useState("");
  const [outcome, setOutcome] = useState("");
  const [siteId, setSiteId] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);

  const params = new URLSearchParams({ days: String(days), page: String(page) });
  if (route) params.set("route", route);
  if (candidate) params.set("candidate", candidate);
  if (kind) params.set("kind", kind);
  if (outcome) params.set("outcome", outcome);
  if (siteId) params.set("siteId", siteId);
  if (q.trim()) params.set("q", q.trim());

  const { data, isLoading, error } = useQuery({
    queryKey: ["agent-requests", params.toString()],
    queryFn: () => api.get<Response>(`/agent-requests?${params.toString()}`),
  });

  const reset = (apply: () => void) => { apply(); setPage(1); };
  const summary = data?.summary;
  const model = summary?.byRoute.model ?? 0;
  const ruleCould = summary?.candidates.reduce((sum, row) => sum + row.count, 0) ?? 0;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const select = "rounded-lg border border-line bg-white px-2.5 py-1.5 text-sm text-ink";

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Workforce"
        title="Agent requests"
        subtitle="What people ask the Website Builder agent, in their own words, and how each was answered. Kept 180 days. Customer messages: do not share outside DakyXTech."
        action={
          <div className="flex flex-wrap gap-2">
            {WINDOWS.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => reset(() => setDays(option))}
                aria-pressed={days === option}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold uppercase tracking-wider transition ${
                  days === option ? "bg-ink text-cream shadow-sm" : "border border-line bg-white text-muted hover:text-ink"
                }`}
              >
                {option} days
              </button>
            ))}
          </div>
        }
      />

      {error ? (
        <Card><p className="text-sm text-danger-text">{error instanceof Error ? error.message : "Could not load the requests."}</p></Card>
      ) : isLoading || !summary || !data ? (
        <div className="text-sm text-muted" role="status">Loading…</div>
      ) : (
        <>
          <StatGrid columns={5}>
            <StatTile label={`Requests · ${summary.days} days`} value={summary.total.toLocaleString()} sub={`${data.sites.length} website${data.sites.length === 1 ? "" : "s"}`} />
            <StatTile label="Answered by a model" value={pct(model, summary.total)} sub={`${model} model · ${summary.byRoute.rule ?? 0} rule`} />
            <StatTile label="A rule could do it" value={pct(ruleCould, model)} sub={`${ruleCould} of the model's answers`} />
            <StatTile label="Plans kept" value={pct(summary.applied, summary.total - (summary.byRoute.failed ?? 0))} sub={`${summary.applied} applied`} />
            <StatTile label="Failed · model spend" value={String(summary.byRoute.failed ?? 0)} sub={usd(summary.costUsd)} />
          </StatGrid>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <h2 className="text-base font-semibold text-ink">A rule could do this</h2>
              <p className="mt-1 text-sm text-muted">Model answers that were one mechanical change. The biggest group is the next rule to write.</p>
              {summary.candidates.length === 0 ? (
                <p className="mt-4 text-sm text-muted">None in this window.</p>
              ) : (
                <ul className="mt-4 space-y-3">
                  {summary.candidates.map((row) => (
                    <li key={row.candidate}>
                      <button type="button" onClick={() => reset(() => setCandidate(row.candidate))} className="flex w-full items-baseline justify-between gap-3 text-left text-sm font-semibold text-ink hover:text-blue">
                        <span>{row.label}</span><span className="tabular-nums">{row.count}</span>
                      </button>
                      {row.examples.slice(0, 3).map((example, index) => (
                        <p key={index} className="mt-0.5 truncate text-xs text-muted" title={example}>“{example}”</p>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card>
              <h2 className="text-base font-semibold text-ink">What kind of request</h2>
              <p className="mt-1 text-sm text-muted">The agent's own reading of each request.</p>
              <ul className="mt-4 space-y-2">
                {summary.byKind.map((row) => (
                  <li key={row.kind}>
                    <button type="button" onClick={() => reset(() => setKind(row.kind === "failed before a plan" ? "" : row.kind))} className="flex w-full items-baseline justify-between gap-3 text-left text-sm text-ink hover:text-blue">
                      <span>{row.kind}</span><span className="tabular-nums text-muted">{row.count}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          <Card flush>
            <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
              <label className="sr-only" htmlFor="ar-q">Search the requests</label>
              <input id="ar-q" type="search" value={q} onChange={(event) => reset(() => setQ(event.target.value))} placeholder="Search the words…" className={`${select} min-w-[12rem] flex-1`} />
              <label className="sr-only" htmlFor="ar-route">Answered by</label>
              <select id="ar-route" value={route} onChange={(event) => reset(() => setRoute(event.target.value))} className={select}>
                <option value="">Rule or model</option><option value="model">Model</option><option value="rule">Rule</option><option value="failed">Failed</option>
              </select>
              <label className="sr-only" htmlFor="ar-candidate">A rule could do it</label>
              <select id="ar-candidate" value={candidate} onChange={(event) => reset(() => setCandidate(event.target.value))} className={select}>
                <option value="">Any request</option><option value="any">A rule could do it</option>
                {summary.candidates.map((row) => <option key={row.candidate} value={row.candidate}>{row.label}</option>)}
              </select>
              <label className="sr-only" htmlFor="ar-outcome">Outcome</label>
              <select id="ar-outcome" value={outcome} onChange={(event) => reset(() => setOutcome(event.target.value))} className={select}>
                <option value="">Kept or not</option><option value="applied">Kept</option><option value="none">Not kept</option><option value="failed">Keeping failed</option>
              </select>
              <label className="sr-only" htmlFor="ar-site">Website</label>
              <select id="ar-site" value={siteId} onChange={(event) => reset(() => setSiteId(event.target.value))} className={select}>
                <option value="">Every website</option>
                {data.sites.map((site) => <option key={site.id} value={site.id}>{site.name} ({site.count})</option>)}
              </select>
              {kind && <button type="button" onClick={() => reset(() => setKind(""))} className="text-sm text-muted underline">Kind: {kind} ×</button>}
            </div>
            {data.items.length === 0 ? (
              <div className="p-6"><EmptyState message="No requests match. Requests are recorded from 7 December 2026." /></div>
            ) : (
              <Table>
                <thead>
                  <tr className="border-b border-line font-sans text-[11px] uppercase tracking-[.06em] text-muted">
                    <th className="px-4 py-3 font-normal">When · who</th>
                    <th className="px-4 py-3 font-normal">Asked</th>
                    <th className="px-4 py-3 font-normal">Answered</th>
                    <th className="px-4 py-3 text-right font-normal">Changes</th>
                    <th className="px-4 py-3 font-normal">Kept</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id} className="border-b border-line/60 align-top last:border-0">
                      <td className="px-4 py-3 text-xs text-muted">
                        <div className="text-ink">{new Date(item.createdAt).toLocaleString()}</div>
                        <div>{item.site.name}</div>
                        <div>{item.user?.name ?? "—"}</div>
                      </td>
                      <td className="max-w-[28rem] px-4 py-3 text-sm text-ink">
                        <p className="whitespace-pre-wrap break-words">{item.prompt || <span className="text-muted">(no words)</span>}</p>
                        {item.attachments > 0 && <p className="mt-1 text-xs text-muted">{item.attachments} file{item.attachments === 1 ? "" : "s"} attached</p>}
                        {item.explanation && <p className="mt-1 text-xs text-muted">Agent: {item.explanation}</p>}
                        {item.error && <p className="mt-1 text-xs text-danger-text">{item.error}</p>}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <Badge tone={item.route === "failed" ? "danger" : item.route === "rule" ? "positive" : "info"}>{item.route}</Badge>
                        {item.actionKind && <div className="mt-1 text-muted">{item.actionKind}</div>}
                        {item.model && <div className="text-muted">{item.model}</div>}
                        <div className="text-muted">{(item.durationMs / 1000).toFixed(1)}s{item.costUsd ? ` · ${usd(item.costUsd)}` : ""}</div>
                        {item.candidateLabel && <div className="mt-1"><Badge tone="warn">Rule could: {item.candidateLabel}</Badge></div>}
                      </td>
                      <td className="px-4 py-3 text-right text-sm tabular-nums text-ink">
                        {item.proposedChanges + item.structuralActions}
                        {item.findings > 0 && <div className="text-xs text-muted">{item.findings} finding{item.findings === 1 ? "" : "s"}</div>}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {item.outcome === "applied" ? <Badge tone="positive">kept</Badge> : item.outcome === "failed" ? <Badge tone="danger">failed</Badge> : <span className="text-muted">no</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {pages > 1 && (
              <div className="flex items-center justify-between border-t border-line p-4 text-sm">
                <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="text-ink disabled:text-muted">← Newer</button>
                <span className="text-muted">Page {page} of {pages} · {data.total} requests</span>
                <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)} className="text-ink disabled:text-muted">Older →</button>
              </div>
            )}
          </Card>

          <OptOuts />
        </>
      )}
    </div>
  );
}

/**
 * The privacy notice promises that anybody can ask us to stop keeping their
 * requests. This is where that is done: their requests are deleted and no
 * new ones are kept.
 */
function OptOuts() {
  const client = useQueryClient();
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const list = useQuery({ queryKey: ["agent-requests", "opt-outs"], queryFn: () => api.get<{ items: Array<{ id: string; name: string; email: string }> }>("/agent-requests/opt-outs") });
  const refresh = () => client.invalidateQueries({ queryKey: ["agent-requests"] });
  const add = useMutation({
    mutationFn: () => api.post<{ user: { name: string }; deleted: number }>("/agent-requests/opt-outs", { email }),
    onSuccess: (result) => { setEmail(""); setNotice(`${result.user.name}: ${result.deleted} request${result.deleted === 1 ? "" : "s"} deleted, and no new ones will be kept.`); void refresh(); },
    onError: (err) => setNotice(err instanceof Error ? err.message : "Could not do that."),
  });
  const resume = useMutation({
    mutationFn: (userId: string) => api.delete(`/agent-requests/opt-outs/${encodeURIComponent(userId)}`),
    onSuccess: () => { setNotice(null); void refresh(); },
  });

  return (
    <Card>
      <h2 className="text-base font-semibold text-ink">Stop keeping someone's requests</h2>
      <p className="mt-1 text-sm text-muted">When a person asks, as the privacy notice allows: their requests are deleted now and none are kept from then on.</p>
      <form className="mt-4 flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); if (email.trim()) add.mutate(); }}>
        <label className="sr-only" htmlFor="ar-optout">Their account email</label>
        <input id="ar-optout" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="their account email"
          className="min-w-[14rem] flex-1 rounded-lg border border-line bg-white px-2.5 py-1.5 text-sm text-ink" />
        <button type="submit" disabled={add.isPending} className="rounded-lg bg-ink px-3.5 py-1.5 text-sm font-semibold text-cream disabled:opacity-50">
          {add.isPending ? "Deleting…" : "Delete and stop keeping"}
        </button>
      </form>
      {notice && <p className="mt-2 text-sm text-ink" role="status">{notice}</p>}
      {list.data && list.data.items.length > 0 && (
        <ul className="mt-4 space-y-1.5 text-sm">
          {list.data.items.map((user) => (
            <li key={user.id} className="flex items-center justify-between gap-3">
              <span className="text-ink">{user.name} <span className="text-muted">{user.email}</span></span>
              <button type="button" onClick={() => resume.mutate(user.id)} className="text-xs text-muted underline hover:text-ink">Keep again (only if they ask)</button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
