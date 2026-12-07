import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { Lead, LeadGroup } from "../lib/types";
import { Button, Modal } from "./ui";
import { LeadDrawer } from "./LeadDrawer";
import { EmailComposer, type ComposerTarget } from "./EmailComposer";
import { MessageComposer, type MessageTarget } from "./MessageComposer";

/**
 * One target-market list, opened in place from its country chip, so the
 * Owner can read it and start writing without leaving Capture Leads. A row
 * opens the same lead drawer the Leads page uses; Email and WhatsApp open the
 * same composers. Only one layer is open at a time: the list closes while a
 * lead or a composer is up, and comes back when it closes.
 */

const PAGE = 50;

export function TargetListModal({
  list,
  onClose,
}: {
  list: { id: string; title: string; subtitle: string } | null;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [take, setTake] = useState(PAGE);
  const [leadId, setLeadId] = useState<string | null>(null);
  const [emailing, setEmailing] = useState<ComposerTarget | null>(null);
  const [messaging, setMessaging] = useState<MessageTarget | null>(null);

  // A new list starts from the top with no search.
  useEffect(() => {
    setSearch("");
    setQuery("");
    setTake(PAGE);
  }, [list?.id]);

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim());
      setTake(PAGE);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const params = new URLSearchParams({ groupId: list?.id ?? "", take: String(take), sort: "score" });
  if (query) params.set("q", query);
  const { data, isLoading, error } = useQuery({
    queryKey: ["target-list", list?.id, query, take],
    queryFn: ({ signal }) => api.get<{ items: Lead[]; total: number }>(`/leads?${params.toString()}`, signal),
    enabled: Boolean(list),
    placeholderData: (previous) => previous,
  });

  const { data: groups } = useQuery({
    queryKey: ["lead-groups"],
    queryFn: ({ signal }) => api.get<LeadGroup[]>("/leads/groups", signal),
    enabled: Boolean(list),
    staleTime: 60_000,
  });

  const overlayOpen = leadId !== null || emailing !== null || messaging !== null;
  const items = data?.items ?? [];
  const withEmail = items.filter((l) => l.contactEmail).length;

  const email = (lead: Lead) => setEmailing({ leadId: lead.id, purpose: "COLD_OUTREACH" });
  const message = (lead: Lead) => setMessaging({ leadId: lead.id, channel: "WHATSAPP", purpose: "COLD_OUTREACH" });

  return (
    <>
      <Modal
        open={list !== null && !overlayOpen}
        onClose={onClose}
        title={list?.title ?? ""}
        subtitle={
          data ? (
            <span>
              {list?.subtitle} · {data.total.toLocaleString()} lead{data.total === 1 ? "" : "s"}
              {items.length ? ` · ${withEmail} of the ${items.length} shown have an email` : ""}
            </span>
          ) : (
            list?.subtitle
          )
        }
        footer={
          data && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[11px] uppercase tracking-[.06em] text-muted">
                {items.length < data.total ? `Showing ${items.length} of ${data.total}` : `All ${data.total} shown`}
              </span>
              <span className="flex gap-2">
                {items.length < data.total && (
                  <Button variant="secondary" size="sm" onClick={() => setTake((t) => t + PAGE)}>
                    Show more
                  </Button>
                )}
                <Button size="sm" onClick={onClose}>
                  Close
                </Button>
              </span>
            </div>
          )
        }
      >
        <div className="space-y-3">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search this list — name, email, city…"
            className="input text-sm"
            aria-label="Search this list"
          />

          {error && <p className="text-sm text-danger-text">{(error as Error).message}</p>}
          {isLoading && <p className="text-sm text-muted">Loading the list…</p>}
          {data && items.length === 0 && (
            <p className="text-sm text-muted">{query ? `Nothing in this list matches "${query}".` : "This list is empty so far."}</p>
          )}

          {items.length > 0 && (
            <ul className="divide-y divide-line/60 rounded-lg border border-line/60">
              {items.map((lead) => (
                <li key={lead.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                  <button type="button" onClick={() => setLeadId(lead.id)} className="min-w-0 flex-1 text-left" title="Open this lead">
                    <span className="block truncate text-sm font-medium text-ink hover:underline">
                      {lead.companyName || lead.contactName}
                    </span>
                    <span className="block truncate text-[11px] text-muted">
                      {[lead.category, lead.city, lead.website?.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")]
                        .filter(Boolean)
                        .join(" · ") || "No details published"}
                    </span>
                    <span className="block truncate text-[11px] text-ink/80">
                      {[lead.contactEmail, lead.contactPhone].filter(Boolean).join(" · ") || (
                        <span className="text-muted">No email or phone found</span>
                      )}
                    </span>
                  </button>
                  <span className="font-mono text-[11px] text-muted" title="Lead score">
                    {lead.leadScore}
                  </span>
                  <span className="text-[10px] uppercase tracking-[.06em] text-muted">{lead.status.toLowerCase().replaceAll("_", " ")}</span>
                  <span className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="accent"
                      onClick={() => email(lead)}
                      disabled={!lead.contactEmail}
                      title={lead.contactEmail ? `Write to ${lead.contactEmail}` : "No email address for this lead"}
                    >
                      Email
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => message(lead)}
                      disabled={!lead.contactPhone}
                      title={lead.contactPhone ? `Message ${lead.contactPhone}` : "No phone number for this lead"}
                    >
                      WhatsApp
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>

      <LeadDrawer
        leadId={leadId}
        groups={groups ?? []}
        onClose={() => setLeadId(null)}
        onEmail={(id) => {
          setLeadId(null);
          setEmailing({ leadId: id, purpose: "COLD_OUTREACH" });
        }}
        onMessage={(id) => {
          setLeadId(null);
          setMessaging({ leadId: id, channel: "WHATSAPP", purpose: "COLD_OUTREACH" });
        }}
      />
      <EmailComposer target={emailing} open={emailing !== null} onClose={() => setEmailing(null)} />
      <MessageComposer target={messaging} open={messaging !== null} onClose={() => setMessaging(null)} />
    </>
  );
}
