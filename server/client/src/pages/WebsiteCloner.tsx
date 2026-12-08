import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiUrl } from "../lib/api";
import { Badge, Button, Card, EmptyState, Field, Notice, PageHeader, RelativeTime } from "../components/ui";

type Job = {
  id: string;
  designUrl: string;
  contentUrl: string;
  maxPages: number;
  name: string;
  status: "running" | "importing" | "done" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  log: string[];
  error: string | null;
  zipBytes: number | null;
  siteId: string | null;
  siteSlug: string | null;
  pageId: string | null;
  pagesCount: number | null;
  notes: string[];
};

type ClonedSite = {
  id: string;
  name: string;
  slug: string;
  publicUrl: string;
  designUrl: string | null;
  contentUrl: string | null;
  clonedAt: string;
  pages: number;
  homePageId: string | null;
};

type Overview = { readiness: { ready: boolean; detail: string }; jobs: Job[]; sites: ClonedSite[] };

const STATUS: Record<Job["status"], { label: string; tone: "info" | "positive" | "danger" | "warn" }> = {
  running: { label: "Redesigning", tone: "info" },
  importing: { label: "Adding to editor", tone: "info" },
  done: { label: "Done", tone: "positive" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "warn" },
};

const active = (job: Job) => job.status === "running" || job.status === "importing";

/** Links that download a file from the API, with the session cookie. */
function DownloadLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={apiUrl(href)} className="os-button inline-flex items-center justify-center gap-2 rounded-[10px] border border-line px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-ink/40 hover:bg-sunken" download>
      {children}
    </a>
  );
}

/**
 * Website cloner. Owner only (server: routes/siteCloner.ts). Takes the look of
 * one site and every page of another, through engine/redesigner/layoutclone.py —
 * no agent, no model — and adds the result to the editor as a website.
 */
export function WebsiteCloner() {
  const client = useQueryClient();
  const [designUrl, setDesignUrl] = useState("");
  const [contentUrl, setContentUrl] = useState("");
  const [maxPages, setMaxPages] = useState(60);

  const overview = useQuery({
    queryKey: ["website-cloner"],
    queryFn: ({ signal }) => api.get<Overview>("/website/cloner", signal),
    refetchInterval: (query) => (query.state.data?.jobs.some(active) ? 2500 : false),
  });

  const start = useMutation({
    mutationFn: () => api.post<{ job: Job }>("/website/cloner/jobs", { designUrl, contentUrl, maxPages }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["website-cloner"] }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.post<{ job: Job }>(`/website/cloner/jobs/${id}/cancel`),
    onSuccess: () => client.invalidateQueries({ queryKey: ["website-cloner"] }),
  });

  const data = overview.data;
  const running = data?.jobs.find(active);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    start.mutate();
  };

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Owner only"
        title="Website cloner"
        subtitle="Copies one website's layout, design system, fonts and pictures, and rebuilds every page of another website inside it, section by section. There is no built-in template: the site you give is the only layout used. A Python script does the work, so no agent or model is used. The result opens in the editor as a website of its own, and you can export it as a ZIP."
      />

      {data && !data.readiness.ready && (
        <Notice tone="warn" title="The cloner cannot run on this server yet">{data.readiness.detail}</Notice>
      )}

      <Card className="p-6">
        <form onSubmit={submit} className="grid gap-5 sm:grid-cols-2">
          <Field label="Site to clone the design from" hint="Its home page is copied: layout, header, footer, styles, fonts and pictures. None of its words are kept.">
            <input className="input w-full" value={designUrl} onChange={(event) => setDesignUrl(event.target.value)} placeholder="https://stille.framer.website" required inputMode="url" />
          </Field>
          <Field label="Site to redesign" hint="Its pages, text, pictures, videos and links are kept.">
            <input className="input w-full" value={contentUrl} onChange={(event) => setContentUrl(event.target.value)} placeholder="https://www.example.com" required inputMode="url" />
          </Field>
          <Field label="Most pages to take" hint="Larger sites take longer: about a minute per 50 pages, plus their pictures.">
            <input className="input w-32" type="number" min={1} max={500} value={maxPages} onChange={(event) => setMaxPages(Math.max(1, Math.min(500, Number(event.target.value) || 1)))} />
          </Field>
          <div className="flex items-end justify-end gap-3">
            <Button type="submit" variant="accent" disabled={start.isPending || Boolean(running) || data?.readiness.ready === false}>
              {start.isPending ? "Starting…" : running ? "A clone is running" : "Clone and redesign"}
            </Button>
          </div>
          {start.error && <p className="text-sm text-danger-text sm:col-span-2">{start.error instanceof Error ? start.error.message : "Could not start."}</p>}
        </form>
        <p className="mt-4 text-xs text-muted">Only redesign sites whose content you have the right to use. Sites that build their pages with JavaScript, and sites with expired certificates, cannot be read. Reference sites whose sections only appear through scroll animations (some Framer templates) come out with gaps.</p>
      </Card>

      {overview.error && <Notice tone="danger">{overview.error instanceof Error ? overview.error.message : "Could not load the cloner."}</Notice>}

      {data?.jobs.length ? (
        <section className="space-y-4">
          <h2 className="font-display text-lg font-medium">Runs</h2>
          {data.jobs.map((job) => (
            <Card key={job.id} className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={STATUS[job.status].tone}>{STATUS[job.status].label}</Badge>
                    <span className="truncate font-medium">{job.name}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    Started <RelativeTime value={job.startedAt} /> · up to {job.maxPages} pages
                    {job.pagesCount != null ? ` · ${job.pagesCount} pages made` : ""}
                    {job.zipBytes != null ? ` · ${(job.zipBytes / 1024 / 1024).toFixed(1)} MB` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {job.status === "running" && <Button size="sm" variant="danger" onClick={() => cancel.mutate(job.id)} disabled={cancel.isPending}>Cancel</Button>}
                  {job.status === "done" && job.pageId && <Link to={`/website/pages/${job.pageId}`} className="os-button inline-flex items-center rounded-[10px] bg-ink px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E2A44]">Open in editor</Link>}
                  {job.status === "done" && job.siteSlug && <a href={`/website/${job.siteSlug}/`} target="_blank" rel="noreferrer" className="os-button inline-flex items-center rounded-[10px] border border-line px-3.5 py-2 text-xs font-medium text-ink hover:bg-sunken">View site</a>}
                  {job.zipBytes != null && <DownloadLink href={`/website/cloner/jobs/${job.id}/zip`}>Download original ZIP</DownloadLink>}
                </div>
              </div>
              {job.error && <p className="mt-3 text-sm text-danger-text">{job.error}</p>}
              {job.notes.length > 0 && (
                <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-muted">
                  {job.notes.map((note) => <li key={note}>{note}</li>)}
                </ul>
              )}
              <details className="mt-3" open={active(job)}>
                <summary className="cursor-pointer text-xs font-medium text-muted">Log ({job.log.length} lines)</summary>
                <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-sunken p-3 font-mono text-[11px] leading-relaxed text-ink">{job.log.slice(-120).join("\n")}</pre>
              </details>
            </Card>
          ))}
        </section>
      ) : null}

      <section className="space-y-4">
        <h2 className="font-display text-lg font-medium">Cloned websites</h2>
        {!data ? (
          <p className="text-sm text-muted" role="status">Loading…</p>
        ) : data.sites.length === 0 ? (
          <EmptyState message="No cloned websites yet. Start one above." />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {data.sites.map((site) => (
              <Card key={site.id} className="p-5">
                <div className="font-medium">{site.name}</div>
                <p className="mt-1 text-xs text-muted">
                  {site.pages} pages · cloned <RelativeTime value={site.clonedAt} />
                </p>
                <p className="mt-1 truncate text-xs text-muted">Design: {site.designUrl ?? "–"}</p>
                <p className="truncate text-xs text-muted">Content: {site.contentUrl ?? "–"}</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  {site.homePageId && <Link to={`/website/pages/${site.homePageId}`} className="os-button inline-flex items-center rounded-[10px] bg-ink px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1E2A44]">Open in editor</Link>}
                  <a href={`/website/${site.slug}/`} target="_blank" rel="noreferrer" className="os-button inline-flex items-center rounded-[10px] border border-line px-3.5 py-2 text-xs font-medium text-ink hover:bg-sunken">View site</a>
                  <DownloadLink href={`/website/cloner/sites/${site.id}/export`}>Export as ZIP</DownloadLink>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
