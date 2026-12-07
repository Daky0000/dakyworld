import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { AgentReposPanel, HubtelPanel, PaystackPanel } from "../components/GhanaPayments";
import { SmsCallbackPanel, WhatsAppPanel } from "../components/MessagingSettings";
import { PublishingPanels } from "../components/PublishingSettings";
import type {
  ActorHealthReport,
  AppSettings,
  BrandSlot,
  BusinessContext,
  CaptureConfig,
  CompanyProfile,
  ModelJob,
  ModelJobInfo,
  ModelProvider,
  ModelRoute,
  PaidProvider,
  RoutingMode,
  TaskLevel,
  TaskLevelSettings,
  InboxSuggestion,
} from "../lib/types";
import { Badge, Button, Field, PageHeader, StatusDot, Toggle } from "../components/ui";
import { TwoFactorControls, useTwoFactorState } from "../components/TwoFactorControls";

/**
 * Everything the Owner configures, in one place.
 *
 * Each panel is the same shape on purpose: what the integration unlocks, what
 * state it's in, where to get the credential, and one form to paste it into.
 * Keys go straight into the database (encrypted, see server/src/lib/secrets.ts)
 * rather than into an environment variable, so adding or rotating one never
 * needs a redeploy. Where a deploy *has* pinned a value with an env var, the
 * panel says so and refuses to edit it — the deploy stays the source of truth
 * wherever someone chose to make it one.
 */

type SectionId =
  | "security"
  | "system"
  | "email"
  | "messaging"
  | "analyst"
  | "models"
  | "google"
  | "capture"
  | "payments"
  | "storage"
  | "alerts"
  | "developer"
  | "publishing"
  | "webhooks"
  | "general";

const SECTIONS: { id: SectionId; label: string; blurb: string }[] = [
  { id: "security", label: "Security", blurb: "Your password and two-factor" },
  { id: "system", label: "System", blurb: "Your name, address, phone and logo" },
  { id: "email", label: "Email", blurb: "The mailbox everything sends from, and is read from" },
  { id: "messaging", label: "Messaging", blurb: "WhatsApp and SMS, for leads with no email" },
  { id: "analyst", label: "AI analyst", blurb: "Reads sheets, runs the agents" },
  { id: "models", label: "AI models", blurb: "Who writes, draws and checks facts" },
  { id: "google", label: "Google", blurb: "Drive imports and the calendar" },
  { id: "capture", label: "Lead capture", blurb: "Apify scrapers and their schedule" },
  { id: "payments", label: "Payments", blurb: "Paystack, Hubtel mobile money, Stripe" },
  { id: "storage", label: "File storage", blurb: "Where generated PDFs are kept" },
  { id: "alerts", label: "Alerts", blurb: "Slack, for anything worth interrupting you" },
  { id: "developer", label: "Developer", blurb: "GitHub, for the technical agents" },
  { id: "publishing", label: "Publishing", blurb: "Keys for faster Website Builder publishes" },
  { id: "webhooks", label: "Webhooks", blurb: "Events in from the website and partners" },
  { id: "general", label: "General", blurb: "Public URL and default timezone" },
];

export function Settings() {
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedSection = searchParams.get("tab");
  const [section, setSection] = useState<SectionId>(SECTIONS.some(entry => entry.id === requestedSection) ? requestedSection as SectionId : "system");
  useEffect(() => {
    if (SECTIONS.some(entry => entry.id === requestedSection)) setSection(requestedSection as SectionId);
  }, [requestedSection]);

  const { data, isLoading } = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => api.get<AppSettings>("/settings", signal),
  });

  // Google's consent redirect lands back here with its outcome in the URL.
  const googleResult = searchParams.get("google");
  useEffect(() => {
    if (!googleResult) return;
    setSection("google");
    void qc.invalidateQueries({ queryKey: ["settings"] });
    const timer = setTimeout(() => {
      setSearchParams(
        (params) => {
          params.delete("google");
          params.delete("message");
          params.delete("account");
          return params;
        },
        { replace: true },
      );
    }, 8000);
    return () => clearTimeout(timer);
  }, [googleResult, qc, setSearchParams]);

  const choose = (id: SectionId) => {
    setSection(id);
    setSearchParams((params) => {
      params.set("tab", id);
      return params;
    }, { replace: true });
  };

  const status = (id: SectionId): "ok" | "warn" | "idle" => {
    if (!data) return "idle";
    switch (id) {
      case "analyst":
        // Green when something can actually read sheets right now; amber when
        // a stand-in is covering because the chosen vendor isn't connected; idle when
        // no model can do it at all.
        return data.analyst.reading.ready ? "ok" : data.analyst.reading.serving !== data.analyst.reading.chosen ? "warn" : "idle";
      // Green only when every job is served by the vendor chosen for it.
      // Amber while something is falling back — the work still happens, but not
      // where the Owner asked for it.
      case "models":
        return data.models.routing.every((route) => route.ready)
          ? "ok"
          : data.models.providers.some((provider) => provider.key !== "anthropic" && provider.configured)
            ? "warn"
            : "idle";
      case "google":
        return data.google.connected ? "ok" : data.google.configured ? "warn" : "idle";
      case "capture":
        return data.apify.connected ? "ok" : data.apify.token ? "warn" : "idle";
      case "payments":
        return data.stripe.configured ? (data.stripe.webhookConfigured ? "ok" : "warn") : "idle";
      case "storage":
        return data.cloudinary.configured ? "ok" : "idle";
      case "email":
        return data.email.configured ? "ok" : "idle";
      // Amber for a connected WhatsApp whose webhook is not verified: it can
      // send perfectly well and cannot hear a word back, which is the state
      // most likely to be mistaken for working.
      case "messaging":
        return data.messaging.whatsapp.configured
          ? data.messaging.whatsapp.inboundTrusted
            ? "ok"
            : "warn"
          : "idle";
      case "alerts":
        return data.alerts.configured ? "ok" : "idle";
      case "developer":
        return data.developer.configured ? "ok" : "idle";
      // Green once the GitHub App works with every read permission; amber for
      // anything saved short of that, since a half-set app fails at Connect.
      case "publishing": {
        const app = data.publishing.githubApp;
        if (app.identity?.ok && app.permissions.every((entry) => entry.ok)) return "ok";
        const anySet = [app, data.publishing.pagesApp, data.publishing.netlify, data.publishing.vercel].some((group) => group.fields.some((field) => field.set));
        return anySet ? "warn" : "idle";
      }
      // Always available — the secret mints itself, so there is nothing to
      // wait on and a warning dot here would be permanent noise.
      case "webhooks":
        return "ok";
      default:
        return "ok";
    }
  };

  return (
    <div>
      <PageHeader
        title="Settings"
        subtitle="Keys and configuration for the whole system. Everything here is saved to the database — no redeploy needed."
      />

      <div className="os-settings-layout">
        <nav className="os-settings-nav" aria-label="Settings categories">
          <label className="os-settings-select"><span>Settings category</span><select className="input" value={section} onChange={event => choose(event.target.value as SectionId)}>{SECTIONS.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
          <div className="os-settings-links">
          {[{label:"Workspace", ids:["system", "general", "security"]}, {label:"Connections", ids:["email", "messaging", "google", "payments", "storage", "alerts"]}, {label:"Automation & development", ids:["analyst", "models", "capture", "developer", "publishing", "webhooks"]}].map(group => <section key={group.label}>
            <h2>{group.label}</h2>
            {SECTIONS.filter(entry => group.ids.includes(entry.id)).map(entry => <button key={entry.id} type="button" aria-current={section === entry.id ? "page" : undefined} onClick={() => choose(entry.id)} title={entry.blurb}>
              <span>{entry.label}</span><span className={`os-connection-state state-${status(entry.id)}`} aria-label={status(entry.id) === "warn" ? "Needs attention" : status(entry.id) === "idle" ? "Not connected" : "Available"} />
            </button>)}
          </section>)}
          </div>
        </nav>
        <div>
          {isLoading || !data ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : (
            <>
              {section === "security" && <SecurityPanel />}
              {section === "system" && <SystemPanel settings={data} />}
              {section === "email" && (
                <>
                  <EmailPanel settings={data} />
                  <InboxPanel settings={data} />
                </>
              )}
              {section === "analyst" && <AnalystPanel settings={data} />}
              {section === "models" && <ModelsPanel settings={data} />}
              {section === "google" && <GooglePanel settings={data} result={googleResult} params={searchParams} />}
              {section === "capture" && <CapturePanel settings={data} />}
              {section === "payments" && (
                <div className="space-y-6">
                  {/* The Ghanaian rails first: they are the ones that make a GHS
                      invoice payable, and Stripe is here for anything abroad. */}
                  <PaystackPanel settings={data} />
                  <HubtelPanel settings={data} />
                  <PaymentsPanel settings={data} />
                </div>
              )}
              {section === "messaging" && (
                <div className="space-y-6">
                  <WhatsAppPanel settings={data} />
                  <SmsCallbackPanel settings={data} />
                </div>
              )}
              {section === "storage" && <StoragePanel settings={data} />}
              {section === "alerts" && <AlertsPanel settings={data} />}
              {section === "developer" && (
                <div className="space-y-6">
                  <DeveloperPanel settings={data} />
                  <AgentReposPanel settings={data} />
                </div>
              )}
              {section === "publishing" && <PublishingPanels settings={data} />}
              {section === "webhooks" && <WebhooksPanel settings={data} />}
              {section === "general" && <GeneralPanel settings={data} />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// --- System ----------------------------------------------------------------

/**
 * The company's own details, in the one place they are held.
 *
 * These used to be constants in the server's `services/dakyworld.ts` — correct
 * and single-sourced, and changeable only by a developer with a deploy. This
 * is the same single source, made editable. What is typed here is what appears
 * on the email letterhead, on every PDF, in the Word cut of a proposal, in the
 * plain-text footer, on the unsubscribe page, and in the brief the AI drafter
 * and the proposal writer are given. Nothing has a second copy.
 *
 * **Blank is not empty.** A field left blank falls back to the shipped default
 * rather than printing nothing, which is why every input shows that default as
 * placeholder text. The genuinely optional details — a second phone line, a
 * VAT number — have no default, so blank there means what it looks like.
 */
function SystemPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [form, setForm] = useState<CompanyProfile>(settings.system.profile);
  const [address, setAddress] = useState(settings.system.profile.addressLines.join("\n"));

  // Reload the form when the snapshot changes underneath it — an upload
  // returns a fresh snapshot, and the fields must not revert to a stale copy.
  const [loadedFor, setLoadedFor] = useState(settings.system.profile);
  useEffect(() => {
    if (loadedFor === settings.system.profile) return;
    setLoadedFor(settings.system.profile);
    setForm(settings.system.profile);
    setAddress(settings.system.profile.addressLines.join("\n"));
  }, [settings.system.profile, loadedFor]);

  const update = useMutation({
    mutationFn: () =>
      api.put<AppSettings>("/settings/system", {
        ...form,
        addressLines: address.split("\n").map((line) => line.trim()).filter(Boolean),
      }),
    onSuccess: save,
  });

  const set = <K extends keyof CompanyProfile>(key: K, value: CompanyProfile[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const defaults = settings.system.defaults;
  const dirty =
    JSON.stringify({ ...form, addressLines: address.split("\n").map((l) => l.trim()).filter(Boolean) }) !==
    JSON.stringify(settings.system.profile);

  return (
    <div className="space-y-6">
      <Panel
        title="System"
        what="Who the business is, everywhere it says so. Change a detail here and it changes on every email, every PDF, every proposal and everything the AI writes — there is no second copy to keep in step."
        state={
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted">
            <span className="font-display text-lg tracking-[-.02em] text-ink">{settings.system.profile.displayName}</span>
            <span>{settings.system.profile.location}</span>
            <span>{settings.system.profile.email}</span>
            <span>{settings.system.profile.phone}</span>
          </div>
        }
      >
        <div className="mt-6 space-y-6">
          <Band title="Identity">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name in a sentence" hint="How the company is written in prose, and how emails sign off.">
                <input className="input" value={form.displayName} placeholder={defaults.displayName} onChange={(e) => set("displayName", e.target.value)} />
              </Field>
              <Field label="Printed name" hint="The letterspaced form on a letterhead. Usually the name in capitals.">
                <input className="input" value={form.name} placeholder={defaults.name} onChange={(e) => set("name", e.target.value)} />
              </Field>
              <Field label="Registered name" hint="The legal entity, for invoices and terms. Leave blank to use the name above.">
                <input className="input" value={form.legalName} placeholder={defaults.legalName} onChange={(e) => set("legalName", e.target.value)} />
              </Field>
              <Field label="Default currency" hint="What money is quoted in unless a record says otherwise.">
                <input className="input" value={form.currency} placeholder={defaults.currency} onChange={(e) => set("currency", e.target.value)} />
              </Field>
            </div>
          </Band>

          <Band title="What you say about yourself">
            <div className="space-y-4">
              <Field label="Positioning" full hint="The one sentence in the footer of every email and on the website.">
                <input className="input" value={form.positioning} placeholder={defaults.positioning} onChange={(e) => set("positioning", e.target.value)} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Tagline" hint="Set small and letterspaced under the logo on documents. Capitals.">
                  <input className="input" value={form.tagline} placeholder={defaults.tagline} onChange={(e) => set("tagline", e.target.value)} />
                </Field>
                <Field label="Footer line" hint="The short promise across the bottom of a page. Capitals.">
                  <input className="input" value={form.footerLine} placeholder={defaults.footerLine} onChange={(e) => set("footerLine", e.target.value)} />
                </Field>
              </div>
              <Field label="The same promise, in sentence case" full hint="Used in plain-text email, where capitals read as shouting.">
                <input className="input" value={form.promise} placeholder={defaults.promise} onChange={(e) => set("promise", e.target.value)} />
              </Field>
            </div>
          </Band>

          <Band title="How to reach you">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Email" hint="Shown on the letterhead and in the footer of every email.">
                <input className="input" value={form.email} placeholder={defaults.email} onChange={(e) => set("email", e.target.value)} />
              </Field>
              <Field label="Website" hint="Without https:// — it is added where a link is needed.">
                <input className="input" value={form.web} placeholder={defaults.web} onChange={(e) => set("web", e.target.value)} />
              </Field>
              <Field label="Phone" hint="The main line.">
                <input className="input" value={form.phone} placeholder={defaults.phone} onChange={(e) => set("phone", e.target.value)} />
              </Field>
              <Field label="Second line" hint="WhatsApp, a landline. Left blank it simply isn't printed.">
                <input className="input" value={form.phoneAlt} placeholder="optional" onChange={(e) => set("phoneAlt", e.target.value)} />
              </Field>
              <Field label="WhatsApp for customer help" hint="With the country code. Customers see a WhatsApp button in the editor's Help only once this is set — check the number is on WhatsApp first.">
                <input className="input" value={form.whatsapp ?? ""} placeholder="+233 …" onChange={(e) => set("whatsapp", e.target.value)} />
              </Field>
              <Field label="City and country" hint="The short location line beside the logo.">
                <input className="input" value={form.location} placeholder={defaults.location} onChange={(e) => set("location", e.target.value)} />
              </Field>
              <Field label="Postal address" hint="One line per line. Only used where a full address is needed.">
                <textarea rows={3} className="input" value={address} placeholder="optional" onChange={(e) => setAddress(e.target.value)} />
              </Field>
            </div>
          </Band>

          <Band title="Where you can be found">
            <div className="grid gap-4 sm:grid-cols-2">
              {(["linkedin", "x", "instagram", "facebook", "youtube"] as const).map((network) => (
                <Field key={network} label={SOCIAL_LABEL[network]} hint="A full URL. Blank ones are not shown.">
                  <input
                    className="input"
                    value={form.social[network]}
                    placeholder="optional"
                    onChange={(e) => set("social", { ...form.social, [network]: e.target.value })}
                  />
                </Field>
              ))}
            </div>
          </Band>

          <Band title="Registration">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Company number" hint="Printed in the legal line at the foot of an email.">
                <input className="input" value={form.registrationNumber} placeholder="optional" onChange={(e) => set("registrationNumber", e.target.value)} />
              </Field>
              <Field label="VAT number" hint="Printed on invoices where one exists.">
                <input className="input" value={form.vatNumber} placeholder="optional" onChange={(e) => set("vatNumber", e.target.value)} />
              </Field>
            </div>
          </Band>
        </div>

        <div className="mt-6 flex items-center gap-3">
          <Button onClick={() => update.mutate()} disabled={!dirty || update.isPending}>
            {update.isPending ? "Saving…" : dirty ? "Save changes" : "Saved"}
          </Button>
          {dirty && <span className="text-xs text-muted">This changes every email, PDF and proposal from the next one onward.</span>}
        </div>
        <ErrorNote error={update.error} />
      </Panel>

      <BrandPanel settings={settings} />
      <BusinessContextPanel />
    </div>
  );
}

/**
 * What the workforce is told this company sells.
 *
 * Deliberately not a form. The website is the source — every agent describing
 * the offer should be describing the same thing the prospect is reading — and a
 * field somebody could type into here would be a second answer to a question
 * dakyx.com already answers. That is exactly how the catalogue came to be a
 * year out of date: eight services and last year's prices lived in a constant
 * while the site had moved to four and published a discount.
 *
 * So there are two things on this panel: what the agents are currently told,
 * and a button to read the site again. The daily tick does the same thing on
 * its own, and so does publishing a change to any page that describes the offer.
 */
function BusinessContextPanel() {
  const context = useQuery({ queryKey: ["business-context"], queryFn: ({ signal }) => api.get<BusinessContext>("/settings/business", signal) });
  const qc = useQueryClient();
  const sync = useMutation({
    mutationFn: () => api.post<BusinessContext & { changed: boolean; notes: string[] }>("/settings/business/sync", { force: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["business-context"] }),
  });

  const data = sync.data ?? context.data;
  const [open, setOpen] = useState(false);

  return (
    <Panel
      title="Business context"
      what="What every agent is told this company sells, read from dakyx.com. Change a price, a plan or a service on the website and the workforce says the new thing — there is nothing to retype here."
      state={
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted">
          {!data ? (
            <span>Reading…</span>
          ) : (
            <>
              <span className="font-display text-lg tracking-[-.02em] text-ink">{data.offer.services.length} services</span>
              <span>{data.offer.plans.length} monthly tiers</span>
              <span>{data.offer.offers.length > 0 ? `${data.offer.offers.length} offers running` : "no offers running"}</span>
              <span>
                {data.from === "website"
                  ? `read from the site${data.syncedAt ? ` ${new Date(data.syncedAt).toLocaleDateString()}` : ""}`
                  : "never read — using the shipped catalogue"}
              </span>
            </>
          )}
        </div>
      }
    >
      {data && (
        <div className="mt-5 space-y-4">
          <div className="rounded-xl border border-line bg-cream/40 p-4">
            <div className="mb-2 font-sans text-[11px] uppercase tracking-[.06em] text-muted">What is on offer</div>
            <ul className="space-y-1 text-sm text-ink">
              {data.offer.services.map((service) => (
                <li key={service.id}>
                  <span className="font-medium text-ink">{service.name}</span>
                  {service.anchorPrice ? ` — from GHS ${service.anchorPrice.toLocaleString("en-GB")}` : " — priced on scope"}
                </li>
              ))}
              {data.offer.plans.map((plan) => (
                <li key={plan.tier}>
                  <span className="font-medium text-ink">{plan.tier}</span>
                  {plan.monthly ? ` — GHS ${plan.monthly.toLocaleString("en-GB")}/month` : " — priced on scope"}
                  {plan.discountedMonthly ? ` · GHS ${plan.discountedMonthly.toLocaleString("en-GB")} on offer now` : ""}
                </li>
              ))}
            </ul>
          </div>
          {data.offer.doesNotDo.length > 0 && (
            <div className="rounded-xl border border-line p-4">
              <div className="mb-2 font-sans text-[11px] uppercase tracking-[.06em] text-muted">Never offered</div>
              <p className="text-sm text-ink">{data.offer.doesNotDo.join(" ")}</p>
            </div>
          )}
          {sync.data?.notes?.length ? (
            <div className="rounded-xl border border-warn-line bg-warn-surface p-4 text-sm text-warn-text">{sync.data.notes.join(" ")}</div>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? "Reading the site…" : "Read the website again"}
            </Button>
            <button type="button" className="text-xs text-muted underline underline-offset-2" onClick={() => setOpen((was) => !was)}>
              {open ? "Hide" : "Show"} what the agents are actually told
            </button>
            {data.readBy && <span className="text-xs text-muted">Last read by {data.readBy}.</span>}
          </div>
          {open && (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-cream/40 p-4 text-xs leading-relaxed text-ink">
              {data.brand}
              {"\n\n"}
              {data.catalogue}
            </pre>
          )}
          <ErrorNote error={sync.error} />
        </div>
      )}
    </Panel>
  );
}

/** A titled band inside the System form, which is long enough to need them. */
function Band({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-3 border-b border-line pb-1.5 font-sans text-[11px] uppercase tracking-[.06em] text-muted">{title}</h3>
      {children}
    </section>
  );
}

const SOCIAL_LABEL: Record<string, string> = {
  linkedin: "LinkedIn",
  x: "X",
  instagram: "Instagram",
  facebook: "Facebook",
  youtube: "YouTube",
};

/**
 * The artwork.
 *
 * Uploaded logos are held in the database rather than written to disk, because
 * Railway's filesystem is ephemeral — a file written at runtime survives until
 * the next deploy and then silently reverts, which is worse than not working
 * at all because it looks like it worked. Removing an upload falls the slot
 * back to the artwork shipped in `server/assets/`.
 */
function BrandPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [busy, setBusy] = useState<BrandSlot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const upload = useMutation({
    mutationFn: ({ slot, dataUrl }: { slot: BrandSlot; dataUrl: string }) =>
      api.put<AppSettings>(`/settings/system/brand/${slot}`, { dataUrl }),
    onSuccess: save,
    onError: (err: Error) => setError(err.message),
    onSettled: () => setBusy(null),
  });

  const remove = useMutation({
    mutationFn: (slot: BrandSlot) => api.delete<AppSettings>(`/settings/system/brand/${slot}`),
    onSuccess: save,
    onError: (err: Error) => setError(err.message),
    onSettled: () => setBusy(null),
  });

  const pick = (slot: BrandSlot, file: File) => {
    setError(null);
    setBusy(slot);
    const reader = new FileReader();
    reader.onerror = () => {
      setError("That file could not be read.");
      setBusy(null);
    };
    reader.onload = () => upload.mutate({ slot, dataUrl: String(reader.result) });
    reader.readAsDataURL(file);
  };

  return (
    <Panel
      title="Logo and artwork"
      what="What is stamped on a document and embedded in an email. Logos are attached to the message itself rather than linked, so they show even in Outlook with images blocked."
      where="Under 1 MB each, PNG with a transparent background for preference. Anything left empty falls back to the artwork shipped with the app."
      state={
        <div className="text-sm text-muted">
          {settings.system.brand.filter((entry) => entry.uploaded).length} of {settings.system.brand.length} uploaded
        </div>
      }
    >
      {error && <p className="mt-4 rounded-xl border border-danger-line bg-danger-surface px-3.5 py-2.5 text-sm text-danger-text">{error}</p>}

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        {settings.system.brand.map((entry) => {
          const image = settings.system.images[entry.slot];
          const onDark = entry.slot === "logoDark";
          return (
            <div key={entry.slot} className="rounded-2xl border border-line bg-white p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">{entry.label}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted">{entry.what}</p>
                </div>
                {entry.uploaded ? <Badge tone="positive">uploaded</Badge> : <Badge tone="muted">shipped</Badge>}
              </div>

              <div
                className={`mt-3 flex h-24 items-center justify-center rounded-xl border border-dashed border-line-strong px-4 ${
                  onDark ? "bg-ink" : "bg-cream"
                }`}
              >
                {image ? (
                  <img src={image} alt={entry.label} className="max-h-16 max-w-full object-contain" />
                ) : (
                  <span className={`font-sans text-[11px] uppercase tracking-[.06em] ${onDark ? "text-cream/40" : "text-muted"}`}>
                    nothing uploaded
                  </span>
                )}
              </div>

              <div className="mt-3 flex items-center gap-2">
                <label className="rounded-full cursor-pointer border border-line-strong px-2.5 py-1 font-sans text-[11px] uppercase tracking-[.06em] text-muted transition hover:border-ink hover:text-ink">
                  {busy === entry.slot ? "Uploading…" : entry.uploaded ? "Replace" : "Upload"}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/svg+xml,image/webp,image/gif"
                    className="hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) pick(entry.slot, file);
                      event.target.value = "";
                    }}
                  />
                </label>
                {entry.uploaded && (
                  <button
                    type="button"
                    onClick={() => {
                      setBusy(entry.slot);
                      remove.mutate(entry.slot);
                    }}
                    className="font-sans text-[11px] uppercase tracking-[.06em] text-muted transition hover:text-ink"
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

// --- Email -----------------------------------------------------------------

/**
 * The mailbox, two ways.
 *
 * **Hostinger is one field.** The mailbox on the domain is Hostinger's, and
 * Hostinger gives it an MCP server, so connecting it needs an API token and
 * nothing else — the address it sends from is read back from Hostinger rather
 * than typed in. That is the difference between connecting mail in a minute and
 * hunting a wrong port for an evening, so it is the first chip.
 *
 * **Everything else is SMTP**, which every other mailbox already speaks.
 */
function EmailPanel({ settings }: { settings: AppSettings }) {
  const email = settings.email;
  const save = useSaveSettings();
  // Tools links straight here with ?provider=hostinger, so arriving from that
  // card lands on the token field rather than on a form of SMTP boxes.
  const [params] = useSearchParams();
  const [provider, setProvider] = useState<"hostinger" | "smtp">(
    params.get("provider") === "hostinger" || email.transport === "HOSTINGER" ? "hostinger" : "smtp",
  );
  const [host, setHost] = useState(email.host ?? "");
  const [port, setPort] = useState(email.port || 587);
  const [user, setUser] = useState(email.user ?? "");
  const [password, setPassword] = useState("");
  const [fromName, setFromName] = useState(email.fromName ?? "DakyXTech");
  const [fromEmail, setFromEmail] = useState(email.fromEmail ?? "");
  const [replyTo, setReplyTo] = useState(email.replyTo ?? "");
  const [sign, setSign] = useState(email.signature ?? "");
  const [testTo, setTestTo] = useState("");
  const [testResult, setTestResult] = useState<string | null>(null);

  const connect = useMutation({
    mutationFn: () =>
      api.put<AppSettings>("/settings/email", {
        host: host.trim(),
        port: Number(port),
        user: user.trim(),
        password,
        fromName: fromName.trim(),
        fromEmail: fromEmail.trim(),
        replyTo: replyTo.trim(),
        signature: sign,
      }),
    onSuccess: (result) => {
      save(result);
      setPassword("");
    },
  });
  // Disconnecting means the live transport, not both — dropping the Hostinger
  // token should not also wipe an SMTP mailbox that is sitting there configured.
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>(email.transport === "HOSTINGER" ? "/settings/email/hostinger" : "/settings/email"),
    onSuccess: save,
  });
  const test = useMutation({
    mutationFn: () => api.post<{ ok: boolean; to: string }>("/settings/email/test", { to: testTo.trim() }),
    onSuccess: (result) => setTestResult(`Sent to ${result.to}. If it doesn't arrive, check the spam folder before anything else.`),
    onError: (err: Error) => setTestResult(err.message),
  });

  /** The mailboxes DakyXTech realistically sends from. Hostinger is not an SMTP preset — it has its own form. */
  const presets = [
    { label: "Google Workspace", host: "smtp.gmail.com", port: 587, note: "Use an App Password, not the account password." },
    { label: "Zoho Mail", host: "smtp.zoho.com", port: 465, note: "An app-specific password if 2FA is on." },
  ];

  return (
    <Panel
      title="Email"
      what={
        <>
          The address the whole system sends from — proposals, invoices, deliverables, cold outreach and every follow-up sequence.
          Nothing leaves the app until this is connected.
        </>
      }
      where={
        !email.configured &&
        (provider === "hostinger" ? (
          <>
            The token is made in hPanel, under{" "}
            <a className="text-blue hover:underline" href="https://hpanel.hostinger.com/emails" target="_blank" rel="noreferrer">
              Emails
            </a>{" "}
            → your domain → Agentic mail → API → Create API token. Scope it to the mailbox you send from. It is shown once, so
            copy it as it appears.
          </>
        ) : (
          <>
            Any mailbox with SMTP works. On Google Workspace you need an{" "}
            <a
              className="text-blue hover:underline"
              href="https://myaccount.google.com/apppasswords"
              target="_blank"
              rel="noreferrer"
            >
              App Password
            </a>{" "}
            rather than the account password — Google refuses plain logins from applications.
          </>
        ))
      }
      state={
        email.configured ? (
          <Connected>
            <span>
              {email.fromName} &lt;{email.fromEmail}&gt;
            </span>
            <span className="font-mono text-xs text-muted">
              {email.transport === "MAILFLARE"
                ? "mailflare"
                : email.transport === "HOSTINGER"
                ? email.hostinger.mcp?.ok
                  ? `hostinger mcp · ${email.hostinger.mcp.tool}`
                  : "hostinger mail api"
                : `${email.host}:${email.port}`}
            </span>
            {!(email.transport === "MAILFLARE" || (email.transport === "HOSTINGER" ? email.hostinger.envManaged : email.envManaged)) && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Disconnect
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>Emails can be written and queued, but none will send.</NotConnected>
        )
      }
    >
      <div className="mt-4 flex flex-wrap gap-2">
        <Chip
          selected={provider === "hostinger"}
          title="One API token. Sends through Hostinger's MCP server."
          onClick={() => setProvider("hostinger")}
        >
          Hostinger · MCP
        </Chip>
        {presets.map((preset) => (
          <Chip
            key={preset.label}
            selected={provider === "smtp" && host === preset.host}
            title={preset.note}
            onClick={() => {
              setProvider("smtp");
              setHost(preset.host);
              setPort(preset.port);
            }}
          >
            {preset.label}
          </Chip>
        ))}
        <Chip
          selected={provider === "smtp" && !presets.some((preset) => preset.host === host)}
          title="Any other mailbox, by SMTP."
          onClick={() => setProvider("smtp")}
        >
          Other · SMTP
        </Chip>
      </div>

      {provider === "hostinger" ? (
        <HostingerForm settings={settings} />
      ) : email.envManaged ? (
        <EnvNote variable="SMTP_HOST" />
      ) : (
        <>
          <form
            className="mt-4 grid gap-3 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (host.trim() && user.trim() && password && fromEmail.trim()) connect.mutate();
            }}
          >
            <Field label="SMTP host">
              <input value={host} onChange={(event) => setHost(event.target.value)} placeholder="smtp.gmail.com" className="input" />
            </Field>
            <Field label="Port" hint="587 for STARTTLS, 465 for implicit TLS.">
              <input type="number" value={port} onChange={(event) => setPort(Number(event.target.value))} className="input" />
            </Field>
            <Field label="Username">
              <input value={user} onChange={(event) => setUser(event.target.value)} placeholder="info@dakyx.com" className="input" />
            </Field>
            <Field label="Password" hint="Stored encrypted. Never shown again.">
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={email.configured ? "•••••••• (unchanged)" : "App password"}
                className="input"
              />
            </Field>
            <Field label="From name">
              <input value={fromName} onChange={(event) => setFromName(event.target.value)} className="input" />
            </Field>
            <Field label="From address">
              <input value={fromEmail} onChange={(event) => setFromEmail(event.target.value)} placeholder="info@dakyx.com" className="input" />
            </Field>
            <Field label="Reply-to" hint="Optional — where replies should land, if not the from address." full>
              <input value={replyTo} onChange={(event) => setReplyTo(event.target.value)} className="input" />
            </Field>
            <Field label="Signature" hint="Appended to every email the app sends." full>
              <textarea rows={3} value={sign} onChange={(event) => setSign(event.target.value)} className="input" />
            </Field>

            <div className="sm:col-span-2 flex items-center gap-3">
              <Button type="submit" disabled={connect.isPending || !host.trim() || !user.trim() || !password || !fromEmail.trim()}>
                {connect.isPending ? "Checking with the server…" : email.configured ? "Save" : "Connect"}
              </Button>
              <span className="text-xs text-muted">Checked against the mail server before it's saved.</span>
            </div>
          </form>
          <ErrorNote error={connect.error} />
        </>
      )}

      {email.configured && (
        <div className="mt-6 border-t border-line pt-4">
          <div className="mb-2 font-sans text-[11px] uppercase tracking-[.06em] text-muted">Send a test</div>
          <div className="flex flex-wrap gap-2">
            <input
              className="input max-w-xs"
              placeholder="your@address.com"
              value={testTo}
              onChange={(event) => setTestTo(event.target.value)}
            />
            <Button variant="secondary" onClick={() => test.mutate()} disabled={test.isPending || !/^\S+@\S+\.\S+$/.test(testTo)}>
              {test.isPending ? "Sending…" : "Send test"}
            </Button>
          </div>
          {testResult && <p className="mt-2 text-sm text-muted">{testResult}</p>}
        </div>
      )}
      {email.configured && <RecentDeliveries />}
    </Panel>
  );
}

type Delivery = { id: string; toEmail: string; subject: string; category: string | null; status: "SENT" | "FAILED"; attempts: number; error: string | null; createdAt: string };

/**
 * Every email the server tried to send, newest first, and whether the mail
 * server took it. "Did the customer get their link?" is answered here rather
 * than in a deploy log. Accepted by the mail server is as far as anyone can
 * see from here — whether it then reached an inbox is the receiving side's.
 */
function RecentDeliveries() {
  const deliveries = useQuery({
    queryKey: ["settings", "email", "deliveries"],
    queryFn: ({ signal }) => api.get<{ recent: Delivery[]; lastWeek: { sent: number; failed: number } }>("/settings/email/deliveries", signal),
    refetchInterval: 60_000,
  });
  if (!deliveries.data) return null;
  const { recent, lastWeek } = deliveries.data;
  return (
    <div className="mt-6 border-t border-line pt-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Recent deliveries</span>
        <span className="text-xs text-muted">
          Last 7 days: {lastWeek.sent} sent{lastWeek.failed ? <b className="ml-1 font-medium text-danger-text">· {lastWeek.failed} failed</b> : " · none failed"}
        </span>
      </div>
      {recent.length === 0 ? (
        <p className="text-sm text-muted">Nothing sent since this log began. The next email the system sends will appear here.</p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {recent.map((row) => (
            <li key={row.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
              <Badge tone={row.status === "SENT" ? "positive" : "danger"}>{row.status === "SENT" ? "Sent" : "Failed"}</Badge>
              <div className="min-w-0 flex-1">
                <div className="truncate text-ink">{row.subject}</div>
                <div className="truncate text-xs text-muted">
                  {row.toEmail} · {new Date(row.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                  {row.category ? ` · ${row.category}` : ""}
                  {row.attempts > 1 ? ` · ${row.attempts} tries` : ""}
                </div>
                {row.error && <div className="mt-1 text-xs text-danger-text">{row.error}</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}


/**
 * Reading the same mailbox.
 *
 * A second panel rather than four more fields on the one above, because the two
 * genuinely fail apart: a provider with IMAP switched off, or an App Password
 * scoped to sending, sends perfectly and reads nothing. One "email is
 * connected" covering both is what would hide exactly that.
 *
 * **It arrives filled in.** The host is the SMTP host with `smtp` swapped for
 * `imap`, the port is 993, the username is the same, and the password is
 * usually the same App Password already stored — so the normal path through
 * this form is to read it and press Connect.
 */
function InboxPanel({ settings }: { settings: AppSettings }) {
  const inbox = settings.email.inbox;
  const save = useSaveSettings();
  const qc = useQueryClient();

  const { data: suggestion } = useQuery({
    queryKey: ["inbox-suggestion"],
    queryFn: ({ signal }) => api.get<InboxSuggestion>("/settings/inbox/suggestion", signal),
    enabled: !inbox.configured,
  });

  const [host, setHost] = useState(inbox.host ?? "");
  const [port, setPort] = useState(String(inbox.port ?? 993));
  const [user, setUser] = useState(inbox.user ?? "");
  const [password, setPassword] = useState("");
  const [triage, setTriage] = useState(inbox.triage);
  const [autoRoute, setAutoRoute] = useState(inbox.autoRoute);
  const [backfillDays, setBackfillDays] = useState(String(inbox.backfillDays ?? 14));

  // Only ever fills blanks. A value typed into this form is a decision and has
  // to survive the suggestion arriving a moment after the screen opened.
  useEffect(() => {
    if (!suggestion) return;
    setHost((current) => current || suggestion.host);
    setUser((current) => current || suggestion.user);
  }, [suggestion]);

  const connect = useMutation({
    mutationFn: () =>
      api.put<AppSettings>("/settings/inbox", {
        host: host.trim(),
        port: Number(port) || 993,
        secure: (Number(port) || 993) === 993,
        user: user.trim(),
        password: password || undefined,
        triage,
        autoRoute,
        backfillDays: Number(backfillDays) || 14,
      }),
    onSuccess: (result) => {
      save(result);
      setPassword("");
      void qc.invalidateQueries({ queryKey: ["inbox-status"] });
    },
  });

  const pause = useMutation({
    mutationFn: (enabled: boolean) => api.post<AppSettings>("/settings/inbox/pause", { enabled }),
    onSuccess: save,
  });

  const disconnect = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/inbox"),
    onSuccess: (result) => {
      save(result);
      setPassword("");
    },
  });

  const canSubmit = host.trim().length > 2 && user.trim().length > 2 && (password.length > 0 || suggestion?.canReusePassword || inbox.configured);

  return (
    <Panel
      title="Reading the inbox"
      what={
        <>
          Replies, enquiries and bounces — read as they arrive, matched to the lead or client they belong to, and handed to the agent
          whose job it is. Reading the Sent folder too is what stops a sequence chasing somebody you already answered from your phone.
        </>
      }
      where={
        inbox.envManaged
          ? "Pinned by environment variables on this deployment. Change them in Railway."
          : "The same mailbox as above, over IMAP. Google Workspace and most hosts need an App Password, which is usually the one already stored for sending."
      }
      state={
        inbox.configured ? (
          <Connected>
            <span className="text-ink">
              {inbox.user} at {inbox.host}
            </span>
            <span className="text-muted">
              {inbox.watcher.connected ? "live connection open" : "reading on the minute"}
              {inbox.sentFolder ? ` · Sent: ${inbox.sentFolder}` : " · no Sent folder found"}
            </span>
          </Connected>
        ) : inbox.paused ? (
          <NotConnected>Reading is switched off. The credentials are still stored.</NotConnected>
        ) : (
          <NotConnected>Nothing reads the mailbox, so a reply only exists in your own webmail.</NotConnected>
        )
      }
    >
      {inbox.folders.some((folder) => folder.lastError) && (
        <div className="mt-4 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5 text-sm text-warn-text">
          {inbox.folders
            .filter((folder) => folder.lastError)
            .map((folder) => (
              <p key={folder.folder}>
                {folder.folder}: {folder.lastError}
              </p>
            ))}
        </div>
      )}

      {!inbox.envManaged && (
        <>
          <form
            className="mt-6 grid gap-4 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmit) connect.mutate();
            }}
          >
            <Field label="IMAP server">
              <input value={host} onChange={(event) => setHost(event.target.value)} placeholder="imap.hostinger.com" className="input" />
            </Field>
            <Field label="Port" hint="993 with TLS. 143 is the older, worse pair.">
              <input value={port} onChange={(event) => setPort(event.target.value)} className="input" />
            </Field>
            <Field label="Username">
              <input value={user} onChange={(event) => setUser(event.target.value)} placeholder="info@dakyx.com" className="input" />
            </Field>
            <Field
              label="Password"
              hint={
                inbox.configured
                  ? "Stored encrypted. Leave blank to keep it."
                  : suggestion?.canReusePassword
                    ? "Leave blank to reuse the one already stored for sending."
                    : "An App Password where the mailbox has two-factor authentication on."
              }
            >
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="••••••••"
                className="input"
              />
            </Field>
            <Field label="Read the last" hint="How far back the very first pass reaches, in days.">
              <input value={backfillDays} onChange={(event) => setBackfillDays(event.target.value)} className="input" />
            </Field>
            <div className="sm:col-span-2 space-y-3">
              <Toggle
                checked={triage}
                onChange={setTriage}
                label="Read each message with a model, to say what it is"
              />
              <Toggle
                checked={autoRoute}
                onChange={setAutoRoute}
                label="Hand messages to the agent whose job it is"
              />
              <p className="text-xs text-muted">
                With both off, mail is still filed, sequences still stop when somebody replies and bounces are still suppressed — those
                are code, not judgement. Nothing here ever sends: a reply an agent writes is a draft you send.
              </p>
            </div>
            <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={connect.isPending || !canSubmit}>
                {connect.isPending ? "Checking with the server…" : inbox.configured ? "Save" : "Connect"}
              </Button>
              <span className="text-xs text-muted">Checked against the mail server before it's saved.</span>
              {inbox.configured && (
                <Button variant="ghost" onClick={() => pause.mutate(inbox.paused)} disabled={pause.isPending}>
                  {inbox.paused ? "Start reading again" : "Pause reading"}
                </Button>
              )}
              {inbox.configured && (
                <Button variant="ghost" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
                  Disconnect
                </Button>
              )}
            </div>
          </form>
          <ErrorNote error={connect.error} />
        </>
      )}
    </Panel>
  );
}

/**
 * Hostinger, in one field.
 *
 * The token is the whole configuration. The mailbox it may send from comes back
 * from Hostinger and is stored, so nothing else is asked for — and when the
 * token reaches more than one mailbox, the choice appears only then, already
 * answered with the first.
 */
function HostingerForm({ settings }: { settings: AppSettings }) {
  const email = settings.email;
  const hostinger = email.hostinger;
  const save = useSaveSettings();
  const [token, setToken] = useState("");
  const [fromName, setFromName] = useState(email.fromName ?? "DakyXTech");
  const [sign, setSign] = useState(email.signature ?? "");

  const connect = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put<AppSettings>("/settings/email/hostinger", body),
    onSuccess: (result) => {
      save(result);
      setToken("");
    },
  });

  if (hostinger.envManaged) return <EnvNote variable="HOSTINGER_MAIL_TOKEN" />;

  const live = email.transport === "HOSTINGER" && hostinger.configured;

  return (
    <>
      <form
        className="mt-4 grid gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (token.trim() || live) connect.mutate({ ...(token.trim() ? { token: token.trim() } : {}), fromName, signature: sign });
        }}
      >
        <Field
          label="API token"
          hint={live ? "Stored encrypted. Paste a new one to rotate it." : "hPanel → Emails → Agentic mail → API. Shown once."}
          full
        >
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={live ? `${hostinger.token} (unchanged)` : "Paste the token — that's all this needs"}
            className="input"
          />
        </Field>

        {/* Only worth a question when there is actually a choice to make. */}
        {hostinger.mailboxes.length > 1 && (
          <Field label="Send from" hint="Every mailbox this token can reach." full>
            <select
              className="input"
              value={hostinger.mailboxId ?? ""}
              onChange={(event) => connect.mutate({ mailboxId: event.target.value })}
            >
              {hostinger.mailboxes.map((mailbox) => (
                <option key={mailbox.resourceId} value={mailbox.resourceId}>
                  {mailbox.address}
                </option>
              ))}
            </select>
          </Field>
        )}

        <Field label="From name" full={!hostinger.mailboxAddress}>
          <input value={fromName} onChange={(event) => setFromName(event.target.value)} className="input" />
        </Field>
        {/* Nothing to show until a token has said what the address is. */}
        {hostinger.mailboxAddress && (
          <Field label="From address" hint="Read back from Hostinger — the token decides this.">
            <input value={hostinger.mailboxAddress} readOnly disabled className="input" />
          </Field>
        )}
        <Field label="Signature" hint="Appended to every email the app sends." full>
          <textarea rows={3} value={sign} onChange={(event) => setSign(event.target.value)} className="input" />
        </Field>

        <div className="sm:col-span-2 flex items-center gap-3">
          <Button type="submit" disabled={connect.isPending || (!token.trim() && !live)}>
            {connect.isPending ? "Checking with Hostinger…" : live ? "Save" : "Connect"}
          </Button>
          <span className="text-xs text-muted">Checked against Hostinger before it's saved.</span>
        </div>
      </form>

      <ErrorNote error={connect.error} />
      {hostinger.error && <p className="mt-3 rounded-xl border border-danger-line bg-danger-surface px-3.5 py-2.5 text-sm text-danger-text">{hostinger.error}</p>}

      {/* Which path a send will actually take. Worth stating plainly: the MCP
          server and the plain Mail API fail in different ways. */}
      {hostinger.mcp && (
        <p
          className={`mt-3 px-3 py-2 text-sm ${
            hostinger.mcp.ok ? "border border-line bg-sunken text-muted" : "rounded-xl border border-warn-line bg-warn-surface text-warn-text"
          }`}
        >
          {hostinger.mcp.ok ? (
            <>
              MCP connected — sending through <code className="font-mono text-xs">{hostinger.mcp.tool}</code>, one of{" "}
              {hostinger.mcp.tools.length} tools the mailbox offers.
            </>
          ) : (
            <>
              The MCP server didn't answer ({hostinger.mcp.error}). Mail still sends, through Hostinger's Mail API with the same
              token.
            </>
          )}
        </p>
      )}

      {live && (
        <p className="mt-3 text-xs text-muted">
          Two things SMTP does that this path can't: a reply-to address different from the mailbox, and the one-click unsubscribe
          header. The unsubscribe link inside every cold email is unaffected.
        </p>
      )}
    </>
  );
}

// --- Shared shell ----------------------------------------------------------

/** A one-click choice that stays visibly chosen. */
function Chip({
  children,
  selected,
  title,
  onClick,
}: {
  children: ReactNode;
  selected: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`border px-2.5 py-1 font-sans text-[11px] uppercase tracking-[.06em] transition ${
        selected ? "border-ink bg-ink text-cream" : "border-line-strong text-muted hover:border-ink hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}

function Panel({
  title,
  what,
  where,
  state,
  children,
}: {
  title: string;
  /** What this unlocks — the reason to bother filling it in. */
  what: ReactNode;
  /** Where the credential comes from. */
  where?: ReactNode;
  state: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-line bg-white p-6">
      <h2 className="font-display text-2xl">{title}</h2>
      <p className="mt-1 max-w-2xl text-sm text-muted">{what}</p>
      <div className="mt-4 border-y border-line py-4">{state}</div>
      {where && <p className="mt-4 max-w-2xl text-sm text-muted">{where}</p>}
      {children}
    </section>
  );
}

function EnvNote({ variable }: { variable: string }) {
  return (
    <p className="mt-3 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5 text-xs text-warn-text">
      Pinned by the <code className="font-mono">{variable}</code> environment variable, so it can't be edited here. Change it in
      Railway, or remove the variable to manage it from this screen.
    </p>
  );
}

function ErrorNote({ error }: { error: unknown }) {
  if (!(error instanceof Error)) return null;
  return <p className="mt-3 rounded-xl border border-danger-line bg-danger-surface px-3.5 py-2.5 text-sm text-danger-text">{error.message}</p>;
}

/** Saving any panel returns the whole settings snapshot, so one cache key covers everything. */
function useSaveSettings() {
  const qc = useQueryClient();
  return (result: AppSettings) => qc.setQueryData(["settings"], result);
}

function Connected({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <Badge tone="positive">connected</Badge>
      {children}
    </div>
  );
}

function NotConnected({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
      <Badge tone="muted">not set up</Badge>
      {children}
    </div>
  );
}

// --- AI analyst ------------------------------------------------------------

function AnalystPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [key, setKey] = useState("");

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/anthropic", { key }),
    onSuccess: (result) => {
      setKey("");
      save(result);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/anthropic"),
    onSuccess: save,
  });

  const analyst = settings.analyst;
  /** What the Owner calls whoever serves a job — "NVIDIA", not "nvidia". */
  const providerName = (key: string) => settings.models.providers.find((provider) => provider.key === key)?.name ?? key;

  return (
    <Panel
      title="AI analyst"
      what={
        <>
          Reads an imported spreadsheet and works out where each table starts, what every column means, and which columns don't fit
          the built-in lead fields. Without it, imports still work — the file is mapped by pattern rules instead, which need a
          reasonably tidy sheet.
        </>
      }
      where={
        !analyst.configured && (
          <>
            Create a key at{" "}
            <a className="text-blue hover:underline" href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">
              console.anthropic.com → API keys
            </a>
            , and make sure the account has credit. The key is checked against Anthropic before it's saved.
          </>
        )
      }
      state={
        analyst.reading.ready ? (
          <Connected>
            <span className="font-mono text-xs text-muted">{analyst.key}</span>
            <span className="text-xs text-muted">
              Sheets read by {providerName(analyst.reading.serving)} · {analyst.reading.model}
            </span>
            {!analyst.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove key
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>No model can read sheets yet — imports are mapped by pattern rules.</NotConnected>
        )
      }
    >
      {analyst.envManaged ? (
        <EnvNote variable="ANTHROPIC_API_KEY" />
      ) : (
        !analyst.configured && (
          <form
            className="mt-4 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (key.trim()) connect.mutate();
            }}
          >
            <div className="min-w-[22rem] flex-1">
              <Field label="Anthropic API key">
                <input
                  type="password"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  placeholder="sk-ant-…"
                  autoComplete="off"
                  className="input font-mono text-xs"
                />
              </Field>
            </div>
            <Button type="submit" disabled={connect.isPending || key.trim().length < 10}>
              {connect.isPending ? "Checking…" : "Save key"}
            </Button>
          </form>
        )
      )}
      {/* Who reads sheets is a routing decision like any other now, owned on
          the AI models screen alongside every other job. This names where the
          choice lives rather than keeping a second control for it. */}
      {analyst.reading.note && (
        <p className="mt-4 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5 text-xs text-warn-text">{analyst.reading.note}</p>
      )}
      <p className="mt-4 max-w-2xl text-xs text-muted">
        Who reads sheets, and on which model, is chosen under <span className="font-mono text-[11px]">Settings → AI models → Reading sheets</span>.
        This key stays as the floor everything falls back to.
      </p>
      <ErrorNote error={connect.error ?? remove.error} />
    </Panel>
  );
}

// --- AI models -------------------------------------------------------------

/**
 * Four vendors, five jobs.
 *
 * The screen is built around the *job* rather than the vendor, because that is
 * the decision: "who writes our proposals" is a question with consequences,
 * and "is the OpenAI key set" is a detail. So the routing table comes first and
 * the keys come second.
 *
 * **Nothing here has to be filled in for the system to work.** Every job falls
 * back to Claude, which is already connected, and each key the Owner pastes
 * moves one job onto the model chosen for it. The panel says which jobs are
 * falling back rather than pretending they are configured.
 */
function ModelsPanel({ settings }: { settings: AppSettings }) {
  const { providers, routing, jobs } = settings.models;
  const byKey = new Map(providers.map((provider) => [provider.key, provider]));
  const jobInfo = new Map(jobs.map((job) => [job.job, job]));
  const fallingBack = routing.filter((route) => !route.ready);

  return (
    <div className="space-y-6">
      <Panel
        title="Who does what"
        what={
          <>
            Each job goes to the model picked for it. Gemini writes, ChatGPT draws and builds pages, Perplexity checks facts against
            live sources and rewrites drafts into plain English. Anything whose model isn't connected yet falls back to Claude, so
            nothing waits on a key.
          </>
        }
        state={
          fallingBack.length === 0 ? (
            <Connected>Every job is going to the model chosen for it.</Connected>
          ) : (
            <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
              <Badge tone="muted">
                {fallingBack.length} of {routing.length} falling back
              </Badge>
              <span>Claude is covering {fallingBack.map((route) => jobInfo.get(route.job)?.phrase).join(", ")}.</span>
            </div>
          )
        }
      >
        <div className="mt-5 space-y-3">
          {routing.map((route) => (
            <RouteRow key={route.job} route={route} info={jobInfo.get(route.job)} providers={providers} />
          ))}
        </div>
      </Panel>

      <TaskLevelsPanel levels={settings.models.taskLevels} providers={providers} />

      <FreeModelsPanel connected={Boolean(byKey.get("nvidia")?.configured)} />

      {providers
        .filter((provider) => provider.key !== "anthropic")
        .map((provider) => (
          <ProviderPanel key={provider.key} provider={provider} jobInfo={jobInfo} />
        ))}

      <Panel
        title="Claude"
        what={
          <>
            Reads imported spreadsheets, runs the agent workforce, and stands in for any job above whose own model isn't connected.
            Its key lives under <span className="font-mono text-xs">AI analyst</span>.
          </>
        }
        state={
          byKey.get("anthropic")?.configured ? (
            <Connected>
              <span className="text-xs text-muted">{byKey.get("anthropic")?.model}</span>
              <span className="text-xs text-muted">
                Covering {routing.filter((route) => route.serving === "anthropic").length} of {routing.length} jobs.
              </span>
            </Connected>
          ) : (
            <NotConnected>
              Nothing can fall back until this one is connected — add the key under AI analyst.
            </NotConnected>
          )
        }
      />
    </div>
  );
}

interface FreeModelRow {
  id: string;
  name: string;
  house: string;
  blurb: string;
  listed: boolean;
  free: boolean;
  tools: boolean;
  vision: boolean;
  /** How it takes a JSON schema, or null for a model nobody has checked. */
  schema: "enforced" | "accepted" | "object" | null;
  /** Set when this app probed the endpoint and it would not serve. */
  down: string | null;
  /** False for a model NVIDIA lists that this app has never called. */
  known: boolean;
}

interface JobLadder {
  key: string;
  name: string;
  phrase: string;
  blurb: string;
  ladder: string[];
  /**
   * Where this job's ladder came from. "shipped" is the assignment nobody has
   * touched, "owner" is a list picked here, "off" is free models deliberately
   * switched off — three different sentences, and the screen used to say the
   * same one for the first and the third.
   */
  source: "shipped" | "owner" | "off";
  stale: Array<{ id: string; why: string }>;
}

interface ImageModelRow {
  id: string;
  name: string;
  house: string;
  blurb: string;
  /** Set when this app probed the endpoint and it would not serve. */
  down: string | null;
}

interface FreeLadderReport {
  connected: boolean;
  cooldown: { cooling: boolean; until: string | null };
  max: number;
  models: FreeModelRow[];
  /**
   * The free image models, which are a separate catalogue on a separate host.
   *
   * Not merged into `models`: neither list can do the other's job, and one
   * dropdown holding both is how somebody picks FLUX for reading the post.
   */
  imageModels: ImageModelRow[];
  ladders: JobLadder[];
  note?: string | null;
}

/**
 * Free AI models: which free model does which job, and in what order.
 *
 * Every model here is served free by NVIDIA, and there is a **different one
 * per kind of work** — which is the whole reason this replaced what came
 * before. One free model used to serve every job in the system, so every job
 * was only as good as that model was at the worst thing it was asked to do,
 * and when that endpoint was busy everything stopped together.
 *
 * Now each job has up to three, tried in order. When one doesn't answer —
 * busy, rate-limited, or simply silent — the next is asked straight away, and
 * when all three have been tried the paid floor finishes the work, **carrying
 * on from whatever the last one managed to write** rather than starting again.
 *
 * The job dropdown is what makes eleven ladders fit on one screen. The
 * alternative — eleven panels — buries the one row somebody came here to
 * change, and the summary underneath is what stops a dropdown from hiding the
 * assignment it is editing.
 */
function FreeModelsPanel({ connected }: { connected: boolean }) {
  const qc = useQueryClient();
  const report = useQuery({
    queryKey: ["settings", "nvidia", "free"],
    queryFn: ({ signal }) => api.get<FreeLadderReport>("/settings/models/nvidia/free", signal),
  });

  const ladders = report.data?.ladders ?? [];
  const max = report.data?.max ?? 3;
  const chatModels = report.data?.models ?? [];
  // Images are drawn by a different set of models on a different host, so the
  // picker changes with the job rather than showing one list that is wrong for
  // one of the rows.
  const imageModels: FreeModelRow[] = (report.data?.imageModels ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    house: model.house,
    blurb: model.blurb,
    listed: true,
    free: true,
    tools: false,
    vision: false,
    schema: null,
    down: model.down,
    known: true,
  }));
  const byId = new Map([...chatModels, ...imageModels].map((model) => [model.id, model]));

  // Which job is being edited. Defaults to the loop that runs the workforce,
  // because it is the one that runs most often and the one somebody opening
  // this panel is usually here about.
  const [job, setJob] = useState<string>("agent");
  const current = ladders.find((entry) => entry.key === job) ?? null;
  const models = job === "image" ? imageModels : chatModels;

  // The edit in progress, or null when what is shown is what is saved. Reset
  // on every job change, because carrying a half-made edit from one job's
  // ladder onto another is how the wrong list gets saved.
  const [draft, setDraft] = useState<string[] | null>(null);
  const ladder = draft ?? current?.ladder ?? [];

  // `null` is "use whatever ships", `[]` is "no free models, deliberately".
  const save = useMutation({
    mutationFn: (next: string[] | null) =>
      api.put<{ job: string; ladder: string[]; note?: string }>("/settings/models/nvidia/free", { job, models: next }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["settings", "nvidia", "free"] });
    },
  });

  const pickJob = (next: string) => {
    setDraft(null);
    save.reset();
    setJob(next);
  };

  const toggle = (id: string) => {
    setDraft(ladder.includes(id) ? ladder.filter((entry) => entry !== id) : ladder.length >= max ? ladder : [...ladder, id]);
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= ladder.length) return;
    const next = [...ladder];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    setDraft(next);
  };

  const source = current?.source ?? "shipped";
  const servable = current !== null;
  const onShipped = ladders.filter((entry) => entry.source === "shipped").length;

  return (
    <Panel
      title="Free AI models"
      what={
        <>
          Every model here is free, and each job gets the {max} picked for it — the biggest models write, the one with a million
          tokens of context reads spreadsheets, the ones that can see look at screenshots, and the fastest small one reads the post.
          When a model doesn't answer — busy, rate-limited, or simply silent — the next is asked straight away, and when all {max}{" "}
          have been tried the paid floor finishes the work: Claude, then ChatGPT, then Gemini, whichever you have connected. It
          carries on from whatever the last model managed to write rather than starting again, so nothing is redone and the only
          difference is the bill.
        </>
      }
      state={
        <Connected>
          <span>
            {ladders.filter((entry) => entry.ladder.length > 0).length} job
            {ladders.filter((entry) => entry.ladder.length > 0).length === 1 ? "" : "s"} on free models
            {onShipped > 0 ? `, ${onShipped} on the shipped picks` : ""}
          </span>
          <span className="font-mono text-xs text-muted">{models.filter((model) => model.known && !model.down).length} models verified</span>
        </Connected>
      }
    >
      {!connected && (
        <p className="rounded-xl mt-4 border border-line bg-sunken px-3 py-2 text-sm text-muted">
          Connect an NVIDIA key below first. The ladders here are the shipped ones and are exactly what will be used once a key is
          in — one key reaches every model, and the console issues it from a model's own page even though it is not tied to that
          model.
        </p>
      )}

      {/* The free vendor sitting out its cooldown is the best available
          explanation for "I believed the free models were on and they are not
          kicking in", and nothing used to say it anywhere. */}
      {report.data?.cooldown?.cooling && (
        <p className="mt-3 rounded-xl border border-warn-line bg-warn-surface/50 px-3.5 py-2.5 text-sm text-ink">{report.data.note}</p>
      )}

      {/* The whole assignment on one screen. A dropdown that edits one row at a
          time needs this underneath it, or the thing being configured is only
          ever visible one eleventh at a time. */}
      <div className="mt-4 overflow-x-auto border border-line">
        <table className="w-full min-w-[38rem] border-collapse text-sm">
          <tbody>
            {ladders.map((entry) => (
              <tr
                key={entry.key}
                className={`border-b border-line last:border-b-0 ${entry.key === job ? "bg-blue/[.06]" : ""}`}
              >
                <th scope="row" className="whitespace-nowrap px-3 py-2 text-left align-top font-sans text-[11px] uppercase tracking-[.06em] text-muted">
                  <button type="button" onClick={() => pickJob(entry.key)} className="hover:text-ink">
                    {entry.name}
                  </button>
                </th>
                <td className="px-3 py-2 align-top">
                  {entry.ladder.length === 0 ? (
                    <span className="text-muted">
                      {entry.source === "off" ? "free models off — goes straight to the paid floor" : "no free model serves this"}
                    </span>
                  ) : (
                    <span className="font-mono text-[11px] text-muted">
                      {entry.ladder.map((id) => byId.get(id)?.name ?? id).join(" → ")}
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top">
                  {entry.source === "owner" && <Badge tone="positive">yours</Badge>}
                  {entry.stale.length > 0 && <Badge tone="muted">{entry.stale.length} to check</Badge>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-5 border-t border-line pt-5">
        <label className="block font-sans text-[11px] uppercase tracking-[.06em] text-muted" htmlFor="free-models-job">
          Free AI models for
        </label>
        <select id="free-models-job" value={job} onChange={(event) => pickJob(event.target.value)} className="input mt-1 w-full sm:w-80">
          {ladders.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.name} — {entry.ladder.length === 0 ? "none" : `${entry.ladder.length} of ${max}`}
            </option>
          ))}
        </select>
        {current && <p className="mt-2 text-sm text-muted">{current.blurb}</p>}
      </div>

      {source === "off" && (
        <p className="rounded-xl mt-3 border border-line bg-sunken px-3 py-2 text-sm text-muted">
          Free models are off for {current?.phrase}. It goes straight to NVIDIA's own model, and to the paid floor when that fails.
        </p>
      )}

      {/* A rung the vendor has stopped listing, or one this app has watched
          fail, is the one thing a saved list cannot tell you about itself. */}
      {(current?.stale ?? []).map((entry) => (
        <p key={entry.id} className="mt-3 rounded-xl border border-warn-line bg-warn-surface/50 px-3.5 py-2.5 text-sm text-ink">
          <span className="font-mono text-xs">{entry.id}</span> — {entry.why}
        </p>
      ))}

      {ladder.length > 0 && (
        <ol className="mt-4 space-y-2">
          {ladder.map((id, index) => {
            const model = byId.get(id);
            return (
              <li key={id} className="rounded-xl flex items-center gap-3 border border-line bg-white px-3 py-2">
                <span className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">{index + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-ink">{model?.name ?? id}</span>
                  <span className="block truncate font-mono text-[11px] text-muted">{id}</span>
                </span>
                {job === "agent" && model?.known && !model.tools && <Badge tone="muted">no tools — agents skip it</Badge>}
                {job === "vision" && model?.known && !model.vision && <Badge tone="muted">cannot see</Badge>}
                {model?.down && <Badge tone="muted">not serving</Badge>}
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => move(index, index - 1)} disabled={index === 0}>
                    ↑
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => move(index, index + 1)} disabled={index === ladder.length - 1}>
                    ↓
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => toggle(id)}>
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {servable && models.length > 0 && (
        <div className="mt-4">
          <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">
            Free on your account ({models.length}) — pick up to {max} for {current?.phrase}
          </p>
          <div className="mt-2 max-h-80 overflow-y-auto border border-line">
            {models.map((model) => {
              const picked = ladder.includes(model.id);
              return (
                <button
                  key={model.id}
                  type="button"
                  onClick={() => toggle(model.id)}
                  disabled={!picked && ladder.length >= max}
                  className={`flex w-full items-start gap-3 border-b border-line px-3 py-2 text-left last:border-b-0 ${
                    picked ? "bg-blue/[.06]" : "hover:bg-sunken"
                  } disabled:opacity-40`}
                >
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${picked ? "bg-blue" : "bg-line-strong"}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-ink">
                      {model.name} <span className="text-muted">· {model.house}</span>
                    </span>
                    <span className="block truncate font-mono text-[11px] text-muted">{model.id}</span>
                    <span className="mt-0.5 block text-xs text-muted">{model.blurb}</span>
                  </span>
                  {/* What a model can actually do, beside the model, because
                      these are the reason to pick one row over another and
                      NVIDIA's own catalogue does not publish any of them —
                      every flag here was proved against the endpoint. */}
                  <span className="flex shrink-0 flex-wrap justify-end gap-1">
                    {model.down && <Badge tone="muted">not serving</Badge>}
                    {job === "image" ? (
                      <Badge tone="positive">draws</Badge>
                    ) : (
                      <>
                        {!model.known && <Badge tone="muted">unchecked</Badge>}
                        {model.vision && <Badge tone="positive">sees images</Badge>}
                        {model.known && (model.tools ? <Badge tone="positive">tools</Badge> : <Badge tone="muted">no tools</Badge>)}
                        {model.known && model.schema !== "enforced" && <Badge tone="muted">loose schema</Badge>}
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button onClick={() => save.mutate(ladder)} disabled={save.isPending || draft === null}>
          {save.isPending ? "Checking…" : `Save the ${current?.name.toLowerCase() ?? ""} ladder`}
        </Button>
        {draft !== null && (
          <Button variant="ghost" onClick={() => setDraft(null)}>
            Cancel
          </Button>
        )}
        {/* The two states that are not "a list I picked", each reachable in one
            click, because the difference between them is money. */}
        {source !== "shipped" && (
          <Button variant="ghost" size="sm" onClick={() => save.mutate(null)} disabled={save.isPending}>
            Use the models picked for this job
          </Button>
        )}
        {source !== "off" && ladder.length > 0 && (
          <Button variant="ghost" size="sm" onClick={() => save.mutate([])} disabled={save.isPending}>
            Turn free models off for this job
          </Button>
        )}
        {save.data?.note && <span className="text-sm text-muted">{save.data.note}</span>}
      </div>
      <ErrorNote error={save.error ?? report.error} />
    </Panel>
  );
}

const MODE_LABEL: Record<RoutingMode, string> = {
  full: "Rules, plus a free model for close calls",
  rules: "Rules only",
  off: "Off — the agent's rank decides, as before",
};

const LEVEL_HEADING: Record<TaskLevel, string> = {
  simple: "Low strength",
  standard: "Medium strength",
  complex: "High strength",
};

/**
 * How agent tasks are sized, and which model each paid vendor uses at each size.
 *
 * Every task is judged simple, standard or complex before it starts, and the
 * level picks which of a vendor's three models takes over when the free ones
 * cannot finish it. The mode switch is the rollback: `off` puts every model back
 * where it was, chosen by the agent's rank, without a deploy.
 */
function TaskLevelsPanel({ levels, providers }: { levels?: TaskLevelSettings; providers: ModelProvider[] }) {
  const save = useSaveSettings();
  const setMode = useMutation({
    mutationFn: (mode: RoutingMode) => api.put<AppSettings>(`/settings/models/levels/mode`, { mode }),
    onSuccess: save,
  });
  const setSlot = useMutation({
    mutationFn: ({ vendor, level, model }: { vendor: PaidProvider; level: TaskLevel; model: string }) =>
      api.put<AppSettings>(`/settings/models/levels/${vendor}/${level}`, { model: model || null }),
    onSuccess: save,
  });
  if (!levels) return null;

  const names = new Map(providers.map((provider) => [provider.key, provider]));
  const vendors: PaidProvider[] = ["anthropic", "openai", "gemini"];

  return (
    <Panel
      title="Task levels"
      what={
        <>
          Every task is graded before it starts — low, medium or high strength — from its brief, the agent and the tools it
          looks like it needs. Free models still try it first. The size decides which paid model takes over if they cannot finish
          it: each vendor's small model, its workhorse, or its flagship.
        </>
      }
      state={
        levels.mode === "off" ? (
          <NotConnected>Sizing is off. Each agent's rank decides its model, as before.</NotConnected>
        ) : (
          <Connected>{MODE_LABEL[levels.mode]}.</Connected>
        )
      }
    >
      <div className="mt-5 space-y-4">
        <div>
          <label className="block font-sans text-[11px] uppercase tracking-[.06em] text-muted">How tasks are sized</label>
          <select
            value={levels.mode}
            onChange={(event) => setMode.mutate(event.target.value as RoutingMode)}
            disabled={setMode.isPending}
            className="input mt-1 w-80 max-w-full"
          >
            {levels.modes.map((mode) => (
              <option key={mode} value={mode}>
                {MODE_LABEL[mode]}
              </option>
            ))}
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-sm">
            <thead>
              <tr className="text-left font-sans text-[11px] uppercase tracking-[.06em] text-muted">
                <th className="py-2 pr-3 font-normal">Vendor</th>
                {levels.levels.map((level) => (
                  <th key={level} className="py-2 pr-3 font-normal">
                    {LEVEL_HEADING[level]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {vendors.map((vendor) => (
                <tr key={vendor} className="border-t border-line">
                  <td className="py-2 pr-3">
                    {names.get(vendor)?.name ?? vendor}
                    {names.get(vendor)?.configured ? "" : <span className="ml-1 text-xs text-muted">(no key yet)</span>}
                  </td>
                  {levels.levels.map((level) => {
                    const slot = levels.slots.find((entry) => entry.vendor === vendor && entry.level === level);
                    const offered = [...new Set([...(levels.offered[vendor] ?? []), ...(slot ? [slot.model] : [])])];
                    return (
                      <td key={level} className="py-2 pr-3 align-top">
                        <select
                          value={slot?.source === "owner" ? slot.model : ""}
                          onChange={(event) => setSlot.mutate({ vendor, level, model: event.target.value })}
                          disabled={setSlot.isPending}
                          className="input w-48"
                          aria-label={`${names.get(vendor)?.name ?? vendor} ${level} model`}
                        >
                          <option value="">
                            {slot?.source === "vendor-setting" ? `Your ${names.get(vendor)?.name ?? vendor} model` : "Shipped"} —{" "}
                            {slot?.source === "owner" ? slot.shipped : slot?.model}
                          </option>
                          {offered.map((model) => (
                            <option key={model} value={model}>
                              {model}
                            </option>
                          ))}
                        </select>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted">
          A task's own drawer shows the size it was given and why, and lets you overrule it for that task. The Costs screen splits
          agent spend by size.
        </p>
        <ErrorNote error={setMode.error} />
        <ErrorNote error={setSlot.error} />
      </div>
    </Panel>
  );
}

/** One job, and the dropdown that decides who does it. */
function RouteRow({
  route,
  info,
  providers,
}: {
  route: ModelRoute;
  info?: ModelJobInfo;
  providers: ModelProvider[];
}) {
  const save = useSaveSettings();
  const eligible = providers.filter((provider) => provider.jobs.includes(route.job));

  const choose = useMutation({
    mutationFn: (provider: string) => api.put<AppSettings>(`/settings/models/routes/${route.job}`, { provider }),
    onSuccess: save,
  });
  const setModel = useMutation({
    mutationFn: (model: string) => api.put<AppSettings>(`/settings/models/jobs/${route.job}`, { model: model || null }),
    onSuccess: save,
  });

  // The models the vendor actually serving this job offers, plus whatever the
  // Owner has already typed. A stored choice that is not on the vendor's list
  // is a deliberate one — the list is "worth offering in a dropdown", never the
  // set of models that exist — so it must not vanish from its own control.
  const serving = providers.find((provider) => provider.key === route.serving);
  const offered = [...new Set([...(serving?.models ?? []), ...(route.modelOverride ? [route.modelOverride] : [])])];
  const tierModel = route.tier === "economy" ? serving?.economyModel : serving?.model;

  return (
    <div className="rounded-xl border border-line px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <StatusDot tone={route.ready ? "ok" : "warn"} />
            <span className="font-sans text-[11px] uppercase tracking-[.06em]">{info?.name ?? route.job}</span>
          </div>
          <p className="mt-1 text-sm text-muted">{info?.blurb}</p>
        </div>

        <div className="flex shrink-0 flex-wrap gap-3">
          <div>
            <label className="block font-sans text-[11px] uppercase tracking-[.06em] text-muted">Handled by</label>
            <select
              value={route.chosen}
              onChange={(event) => choose.mutate(event.target.value)}
              disabled={choose.isPending}
              className="input mt-1 w-48"
            >
              {eligible.map((provider) => (
                <option key={provider.key} value={provider.key}>
                  {provider.name}
                  {provider.configured ? "" : " (no key yet)"}
                </option>
              ))}
            </select>
          </div>

          {/* What the job is worth paying for, which is a different question
              from who does it. Blank is the shipped tier and says which model
              that is, so choosing nothing is an informed choice rather than a
              blank box. */}
          <div>
            <label className="block font-sans text-[11px] uppercase tracking-[.06em] text-muted">On model</label>
            <select
              value={route.modelOverride ?? ""}
              onChange={(event) => setModel.mutate(event.target.value)}
              disabled={setModel.isPending}
              className="input mt-1 w-52"
            >
              <option value="">
                {route.tier === "economy" ? "Economy" : "Standard"}
                {tierModel ? ` — ${tierModel}` : ""}
              </option>
              {offered.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {route.note && <p className="mt-3 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5 text-xs text-warn-text">{route.note}</p>}
      {route.ready && (
        <p className="mt-2 font-mono text-[11px] text-muted">
          {route.model}
          {route.tier === "economy" && !route.modelOverride && <span className="ml-2 not-italic text-muted">economy tier</span>}
        </p>
      )}
      <ErrorNote error={choose.error} />
      <ErrorNote error={setModel.error} />
    </div>
  );
}

/** One vendor: the key, the model, and what it is currently doing. */
function ProviderPanel({
  provider,
  jobInfo,
}: {
  provider: ModelProvider;
  jobInfo: Map<ModelJob, ModelJobInfo>;
}) {
  const save = useSaveSettings();
  const [key, setKey] = useState("");
  const [model, setModel] = useState(provider.model);

  // Reload when the snapshot changes underneath — saving a key returns a fresh
  // one, and the model field must not revert to a stale copy.
  const [loadedFor, setLoadedFor] = useState(provider.model);
  useEffect(() => {
    if (loadedFor === provider.model) return;
    setLoadedFor(provider.model);
    setModel(provider.model);
  }, [provider.model, loadedFor]);

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>(`/settings/models/${provider.key}`, { key: key.trim() }),
    onSuccess: (result) => {
      setKey("");
      save(result);
    },
  });
  const setModelFor = useMutation({
    mutationFn: () => api.put<AppSettings>(`/settings/models/${provider.key}`, { model: model.trim() || null }),
    onSuccess: save,
  });
  const setImageModel = useMutation({
    mutationFn: (next: string) => api.put<AppSettings>(`/settings/models/${provider.key}`, { imageModel: next.trim() || null }),
    onSuccess: save,
  });
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>(`/settings/models/${provider.key}`),
    onSuccess: save,
  });

  const doing = provider.serving.map((job) => jobInfo.get(job)?.phrase ?? job);

  return (
    <Panel
      title={provider.name}
      what={<>{provider.purpose}</>}
      where={
        !provider.configured && (
          <>
            Create a key at{" "}
            <a className="text-blue hover:underline" href={provider.console} target="_blank" rel="noreferrer">
              {new URL(provider.console).host}
            </a>
            . It is checked against {provider.vendor} before it is saved, so a typo is caught here rather than on the first draft.
          </>
        )
      }
      state={
        provider.configured ? (
          <Connected>
            <span className="font-mono text-xs text-muted">{provider.keyPreview}</span>
            <span className="text-xs text-muted">{provider.model}</span>
            <span className="text-xs text-muted">{doing.length > 0 ? `Doing: ${doing.join(", ")}.` : "Nothing routed to it."}</span>
            {!provider.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove key
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>
            {provider.jobs.length > 0
              ? `${provider.jobs.map((job) => jobInfo.get(job)?.phrase ?? job).join(", ")} would come here.`
              : "Nothing is routed here yet."}
          </NotConnected>
        )
      }
    >
      {provider.envManaged ? (
        <EnvNote variable={`${provider.key.toUpperCase()}_API_KEY`} />
      ) : (
        !provider.configured && (
          <form
            className="mt-4 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (key.trim()) connect.mutate();
            }}
          >
            <div className="min-w-[22rem] flex-1">
              <Field label={`${provider.vendor} API key`}>
                <input
                  type="password"
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  placeholder={provider.keyHint}
                  autoComplete="off"
                  className="input font-mono text-xs"
                />
              </Field>
            </div>
            <Button type="submit" disabled={connect.isPending || key.trim().length < 8}>
              {connect.isPending ? "Checking…" : "Save key"}
            </Button>
          </form>
        )
      )}

      {provider.configured && (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setModelFor.mutate();
          }}
        >
          <div className="min-w-[18rem] flex-1">
            <Field label="Model" hint={`Blank uses ${provider.defaultModel}.`}>
              <input
                list={`${provider.key}-models`}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder={provider.defaultModel}
                className="input font-mono text-xs"
              />
              <datalist id={`${provider.key}-models`}>
                {provider.models.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
            </Field>
          </div>
          <Button type="submit" variant="secondary" disabled={setModelFor.isPending || model === provider.model}>
            {setModelFor.isPending ? "Saving…" : "Use this model"}
          </Button>
        </form>
      )}

      {/* ChatGPT draws with a different model from the one it writes with, so the
          box that matters most for it is this one rather than the one above. */}
      {provider.configured && provider.jobs.includes("image") && (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("imageModel");
            setImageModel.mutate(String(value ?? ""));
          }}
        >
          <div className="min-w-[18rem] flex-1">
            <Field label="Image model" hint="Blank uses gpt-image-1.5.">
              <input
                name="imageModel"
                list={`${provider.key}-image-models`}
                defaultValue=""
                placeholder="gpt-image-1.5"
                className="input font-mono text-xs"
              />
              <datalist id={`${provider.key}-image-models`}>
                <option value="gpt-image-1.5" />
                <option value="gpt-image-2" />
                <option value="gpt-image-1-mini" />
              </datalist>
            </Field>
          </div>
          <Button type="submit" variant="secondary" disabled={setImageModel.isPending}>
            {setImageModel.isPending ? "Saving…" : "Use this one"}
          </Button>
        </form>
      )}

      <ErrorNote error={connect.error ?? setModelFor.error ?? setImageModel.error ?? remove.error} />
    </Panel>
  );
}

// --- Google Drive ----------------------------------------------------------

function GooglePanel({
  settings,
  result,
  params,
}: {
  settings: AppSettings;
  result: string | null;
  params: URLSearchParams;
}) {
  const save = useSaveSettings();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [copied, setCopied] = useState(false);

  const saveClient = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/google", { clientId, clientSecret }),
    onSuccess: (next) => {
      setClientSecret("");
      save(next);
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api.post<AppSettings>("/settings/google/disconnect"),
    onSuccess: save,
  });
  const removeClient = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/google"),
    onSuccess: save,
  });
  const connect = useMutation({
    mutationFn: () => api.get<{ url: string }>("/settings/google/auth-url?return=/settings"),
    onSuccess: (response) => {
      window.location.href = response.url;
    },
  });

  const google = settings.google;

  return (
    <Panel
      title="Google Drive"
      what={
        <>
          Lets you pick a spreadsheet straight out of Drive instead of downloading and re-uploading it. Read-only: the app can list
          and read sheets, and nothing else. Uploading a file works without this.
        </>
      }
      state={
        google.connected ? (
          <Connected>
            <span>{google.account ?? "Google account"}</span>
            <Button variant="ghost" size="sm" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
              Disconnect account
            </Button>
          </Connected>
        ) : google.configured ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Badge tone="muted">client saved</Badge>
            <span className="text-muted">Not signed in yet.</span>
            <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending}>
              {connect.isPending ? "Redirecting…" : "Connect Google Drive"}
            </Button>
          </div>
        ) : (
          <NotConnected>Add an OAuth client below to enable it.</NotConnected>
        )
      }
    >
      {result === "connected" && (
        <p className="mt-4 rounded-xl border border-positive-line bg-positive-surface px-3.5 py-2.5 text-sm text-positive-text">
          Connected{params.get("account") ? ` as ${params.get("account")}` : ""}.
        </p>
      )}
      {result === "error" && (
        <p className="mt-4 rounded-xl border border-danger-line bg-danger-surface px-3.5 py-2.5 text-sm text-danger-text">
          {params.get("message") ?? "The Google sign-in didn't complete."}
        </p>
      )}

      <div className="mt-5">
        <Field
          label="Authorised redirect URI"
          hint="Add this to the OAuth client in Google Cloud, exactly as shown — Google matches it character for character."
        >
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded-xl border border-line bg-cream px-2 py-1.5 text-xs">{google.redirectUri}</code>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(google.redirectUri);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </Field>
      </div>

      {google.envManaged ? (
        <EnvNote variable="GOOGLE_CLIENT_ID" />
      ) : (
        <>
          <form
            className="mt-4 grid gap-3 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (clientId.trim() && clientSecret.trim()) saveClient.mutate();
            }}
          >
            <Field label={google.configured ? "Replace client ID" : "Client ID"}>
              <input
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
                placeholder={google.clientId ?? "…apps.googleusercontent.com"}
                autoComplete="off"
                className="input font-mono text-xs"
              />
            </Field>
            <Field label={google.configured ? "Replace client secret" : "Client secret"}>
              <input
                type="password"
                value={clientSecret}
                onChange={(event) => setClientSecret(event.target.value)}
                placeholder="GOCSPX-…"
                autoComplete="off"
                className="input font-mono text-xs"
              />
            </Field>
            <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={saveClient.isPending || !clientId.trim() || !clientSecret.trim()}>
                {saveClient.isPending ? "Saving…" : "Save client"}
              </Button>
              {google.configured && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (confirm("Remove the Google client? The connected account is signed out too.")) removeClient.mutate();
                  }}
                  disabled={removeClient.isPending}
                >
                  Remove client
                </Button>
              )}
            </div>
          </form>

          <details className="mt-5 rounded-2xl border border-line bg-cream">
            <summary className="cursor-pointer px-4 py-3 font-sans text-[11px] uppercase tracking-[.06em] text-muted">
              How to create the OAuth client
            </summary>
            <ol className="list-decimal space-y-2 px-8 py-4 text-sm text-muted">
              <li>
                In{" "}
                <a className="text-blue hover:underline" href="https://console.cloud.google.com" target="_blank" rel="noreferrer">
                  console.cloud.google.com
                </a>
                , create a project.
              </li>
              <li>
                <strong>APIs &amp; Services → Library</strong>: enable the <strong>Google Drive API</strong>, the{" "}
                <strong>Google Sheets API</strong> and the <strong>Google Calendar API</strong>. All three.
              </li>
              <li>
                <strong>OAuth consent screen</strong>: User type <em>External</em>, add yourself as a test user, then{" "}
                <strong>Publish app</strong> — while it stays in Testing, Google expires the connection every 7 days.
              </li>
              <li>
                <strong>Credentials → Create credentials → OAuth client ID → Web application</strong>, and add the redirect URI
                above.
              </li>
              <li>Paste the client ID and secret here, save, then Connect.</li>
            </ol>
            <p className="border-t border-line px-4 py-3 text-xs text-muted">
              On first sign-in Google shows “Google hasn't verified this app” — that's expected for an unverified app asking for
              read access to Drive. Choose <strong>Advanced → Go to DakyXTech OS</strong>.
            </p>
          </details>
        </>
      )}
      <CalendarSection settings={settings} onReconnect={() => connect.mutate()} />
      <ErrorNote error={saveClient.error ?? connect.error ?? disconnect.error ?? removeClient.error} />
    </Panel>
  );
}

/**
 * Which calendar the agents book into.
 *
 * Calendar rides on the same Google connection as Drive rather than asking for
 * a second one, and the price of that is visible here: an account connected
 * before calendar access was added holds a token that calendar calls are
 * refused on. Saying so with a reconnect button beats discovering it at the
 * moment somebody tries to book a consultation.
 */
function CalendarSection({ settings, onReconnect }: { settings: AppSettings; onReconnect: () => void }) {
  const save = useSaveSettings();
  const calendar = settings.calendar;
  const [chosen, setChosen] = useState(calendar.calendarId);

  const choose = useMutation({
    mutationFn: (calendarId: string) => api.put<AppSettings>("/settings/calendar", { calendarId }),
    onSuccess: save,
  });

  if (!settings.google.connected) return null;

  return (
    <div className="mt-6 border-t border-line pt-5">
      <h3 className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Calendar</h3>

      {!calendar.scoped ? (
        <div className="mt-2 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5">
          <p className="text-sm text-warn-text">
            This account was connected before calendar access existed, so booking is off. Reconnecting grants it — nothing else
            changes.
          </p>
          <Button className="mt-2" size="sm" onClick={onReconnect}>
            Reconnect Google
          </Button>
        </div>
      ) : (
        <>
          <p className="mt-1 text-sm text-muted">
            Where an agent books a consultation. A shared calendar the team can see beats the account's own once more than one
            person needs to know what was booked.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <Field label="Book into">
              <select
                value={chosen}
                onChange={(event) => setChosen(event.target.value)}
                className="input"
              >
                <option value="primary">The connected account's own calendar</option>
                {calendar.calendars
                  .filter((entry) => !entry.primary)
                  .map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
              </select>
            </Field>
            {chosen !== calendar.calendarId && (
              <Button size="sm" onClick={() => choose.mutate(chosen)} disabled={choose.isPending}>
                {choose.isPending ? "Saving…" : "Save"}
              </Button>
            )}
          </div>
          <ErrorNote error={choose.error} />
        </>
      )}
    </div>
  );
}

// --- Lead capture ----------------------------------------------------------

function CapturePanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const qc = useQueryClient();
  const [token, setToken] = useState("");

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/apify", { token }),
    onSuccess: (result) => {
      setToken("");
      save(result);
      void qc.invalidateQueries({ queryKey: ["scraper-overview"] });
    },
  });
  const disconnect = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/apify"),
    onSuccess: (result) => {
      save(result);
      void qc.invalidateQueries({ queryKey: ["scraper-overview"] });
    },
  });

  const apify = settings.apify;

  return (
    <Panel
      title="Lead capture"
      what={
        <>
          Runs Apify actors on a schedule and files what they find into the pipeline. Actor runs cost money on your Apify account,
          so every source caps how many rows it will take.
        </>
      }
      where={
        !apify.token && (
          <>
            Get a token at{" "}
            <a
              className="text-blue hover:underline"
              href="https://console.apify.com/settings/integrations"
              target="_blank"
              rel="noreferrer"
            >
              console.apify.com → Settings → API &amp; Integrations
            </a>
            . It's verified against Apify before it's saved.
          </>
        )
      }
      state={
        apify.connected ? (
          <Connected>
            <span>
              {apify.account?.username ?? "your account"}
              {apify.account?.plan?.id && <span className="text-muted"> · {apify.account.plan.id} plan</span>}
            </span>
            <span className="font-mono text-xs text-muted">{apify.token}</span>
            {!apify.envManaged && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (confirm("Disconnect Apify? Scheduled runs stop until a token is added again.")) disconnect.mutate();
                }}
                disabled={disconnect.isPending}
              >
                Disconnect
              </Button>
            )}
          </Connected>
        ) : apify.error ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Badge tone="muted">error</Badge>
            <span className="text-danger-text">{apify.error}</span>
          </div>
        ) : (
          <NotConnected>Scrapers can't run until a token is added.</NotConnected>
        )
      }
    >
      {apify.envManaged ? (
        <EnvNote variable="APIFY_TOKEN" />
      ) : (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (token.trim()) connect.mutate();
          }}
        >
          <div className="min-w-[22rem] flex-1">
            <Field label={apify.token ? "Replace token" : "Apify API token"}>
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="apify_api_…"
                autoComplete="off"
                className="input font-mono text-xs"
              />
            </Field>
          </div>
          <Button type="submit" disabled={connect.isPending || token.trim().length < 10}>
            {connect.isPending ? "Checking…" : "Save token"}
          </Button>
        </form>
      )}
      <ErrorNote error={connect.error ?? disconnect.error} />

      <CaptureTasks settings={settings} />
      <CaptureEngine settings={settings} />
      <CaptureCapabilities settings={settings} />
      <CaptureBehaviour settings={settings} />
      <ActorHealthList />
    </Panel>
  );
}

/**
 * Which pre-defined actor runs which kind of capture.
 *
 * Quick capture works out what you typed — a site, a search phrase, a
 * Facebook Page — and runs the actor paired with it here. The pairing shipped
 * with the app and is worth changing exactly twice: when a better actor turns
 * up, and when the one in use starts failing. Nothing else needs an actor id.
 */
function CaptureTasks({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const tasks = settings.capture.tasks ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const [actorId, setActorId] = useState("");

  const point = useMutation({
    mutationFn: (task: { kind: string; actorId: string }) =>
      api.put<AppSettings>(`/settings/capture/actors/${task.kind}`, { actorId: task.actorId }),
    onSuccess: (result) => {
      save(result);
      setEditing(null);
    },
  });
  const reset = useMutation({
    mutationFn: (kind: string) => api.delete<AppSettings>(`/settings/capture/actors/${kind}`),
    onSuccess: save,
  });

  if (!tasks.length) return null;

  return (
    <div className="mt-8 border-t border-line pt-5">
      <div className="mb-1 font-sans text-[11px] uppercase tracking-[.06em] text-muted">What runs what</div>
      <p className="mb-4 max-w-2xl text-sm text-muted">
        Type a link or a phrase into Quick capture and it works out which of these it is, then runs the actor paired with it. The
        pairings below are the ones the app ships with — change one only to move a task onto a different actor.
      </p>

      <div className="divide-y divide-ink/5 border border-line">
        {tasks.map((task) => (
          <div key={task.kind} className="grid gap-3 px-4 py-3 sm:grid-cols-[13rem_1fr]">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-ink">{task.label}</span>
                {task.overridden && <Badge>changed</Badge>}
              </div>
              <p className="mt-0.5 text-xs text-muted">{task.takes}</p>
              <p className="mt-1 font-mono text-[11px] text-muted">e.g. {task.example}</p>
            </div>

            {editing === task.kind ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  point.mutate({ kind: task.kind, actorId: actorId.trim() });
                }}
              >
                <input
                  className="input max-w-sm flex-1 font-mono text-xs"
                  value={actorId}
                  onChange={(event) => setActorId(event.target.value)}
                  placeholder={task.defaultActorId}
                  autoFocus
                />
                <Button type="submit" size="sm" disabled={point.isPending || !actorId.trim()}>
                  {point.isPending ? "Saving…" : "Save"}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <code className="font-mono text-xs text-ink">{task.actorId}</code>
                <button
                  type="button"
                  onClick={() => {
                    setEditing(task.kind);
                    setActorId(task.actorId);
                  }}
                  className="font-sans text-[11px] uppercase tracking-[.06em] text-blue hover:underline"
                >
                  Change
                </button>
                {task.overridden && (
                  <button
                    type="button"
                    onClick={() => reset.mutate(task.kind)}
                    disabled={reset.isPending}
                    className="font-sans text-[11px] uppercase tracking-[.06em] text-muted hover:text-ink hover:underline"
                  >
                    Put back
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      <ErrorNote error={point.error ?? reset.error} />
    </div>
  );
}

/**
 * What the workforce may capture on its own.
 *
 * The pairings above answer "which actor runs a Google Maps search". This
 * answers a different question that used to have no answer at all: whether an
 * agent may start one, how big a call it may make, and how long it may wait.
 *
 * Switching one off stops the agents and leaves Quick capture alone, which is
 * the distinction worth having a screen for — a task that is failing, or an
 * actor whose price has moved, is a reason to stop the unattended runs long
 * before it is a reason to stop a person capturing a lead they are looking at.
 */
/**
 * Which provider does the scraping. The internal engine
 * (server/engine/dakyx_engine.py) does website contact sweeps and Maps-style
 * searches at no Apify cost; Apify stays connected for everything else and as
 * the rescue for an engine job that failed for a technical reason. A site that
 * refused access is never handed to Apify — that rule has no switch.
 */
function CaptureEngine({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const engine = settings.capture.engine;
  const [placesKey, setPlacesKey] = useState("");

  const change = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.put<AppSettings>("/settings/capture/engine", patch),
    onSuccess: save,
  });
  const saveKey = useMutation({
    mutationFn: (key: string | null) => api.put<AppSettings>("/settings/capture/engine/places-key", { key }),
    onSuccess: (result) => {
      setPlacesKey("");
      save(result);
    },
  });
  const recheck = useMutation({
    mutationFn: () => api.post<AppSettings>("/settings/capture/engine/health", {}),
    onSuccess: save,
  });

  if (!engine) return null;
  const { config, envManaged, health } = engine;
  const providerFor = (cap: "contacts" | "discover") => config.capabilities[cap] ?? config.defaultProvider;
  const rows: Array<{ cap: "contacts" | "discover"; label: string; note: string }> = [
    { cap: "contacts", label: "Website contact sweep", note: "Emails, phones and social links a business publishes on its own site." },
    {
      cap: "discover",
      label: "Business search (Google Maps)",
      note: engine.placesKeySaved
        ? "Through the Google Places API, with each business's own site read for its email."
        : "Needs a Google Places API key below; until then it stays on Apify.",
    },
  ];

  return (
    <div className="mt-8 border-t border-line pt-5">
      <div className="mb-1 font-sans text-[11px] uppercase tracking-[.06em] text-muted">Scraping engine</div>
      <p className="mb-4 max-w-2xl text-sm text-muted">
        The internal engine runs first for the work it can do, at no Apify cost. Apify stays connected: LinkedIn, Facebook,
        Instagram, screenshots and the SEO audit run there, and it takes over an engine job that failed for a technical reason. A
        site that refuses access is reported as refused and never sent to Apify.
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        {health ? (
          health.available ? (
            <>
              <Badge tone="positive">engine ready</Badge>
              <span className="text-muted">
                Python {health.python} · engine {health.engineVersion}
              </span>
            </>
          ) : (
            <>
              <Badge tone="muted">engine unavailable</Badge>
              <span className="text-danger-text">{health.reason}</span>
              <span className="text-muted">Jobs go to Apify while this lasts.</span>
            </>
          )
        ) : (
          <Badge tone="muted">not checked</Badge>
        )}
        <Button size="sm" variant="ghost" onClick={() => recheck.mutate()} disabled={recheck.isPending}>
          {recheck.isPending ? "Checking…" : "Check again"}
        </Button>
      </div>

      <div className="divide-y divide-ink/5 border border-line">
        {rows.map((row) => (
          <div key={row.cap} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-ink">{row.label}</div>
              <div className="text-xs text-muted">{row.note}</div>
            </div>
            <select
              className="input w-48"
              value={providerFor(row.cap)}
              disabled={change.isPending}
              onChange={(event) => change.mutate({ capabilities: { [row.cap]: event.target.value } })}
            >
              <option value="python">Internal engine first</option>
              <option value="apify">Apify only</option>
            </select>
          </div>
        ))}
      </div>

      <div className="mt-4">
        {envManaged.fallbackEnabled ? (
          <EnvNote variable="SCRAPER_APIFY_FALLBACK" />
        ) : (
          <Toggle
            checked={config.fallbackEnabled}
            onChange={(next) => change.mutate({ fallbackEnabled: next })}
            label="Let Apify take over an engine job that failed for a technical reason"
          />
        )}
      </div>

      {envManaged.placesKey ? (
        <div className="mt-4">
          <EnvNote variable="GOOGLE_MAPS_API_KEY" />
        </div>
      ) : (
        <form
          className="mt-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (placesKey.trim()) saveKey.mutate(placesKey.trim());
          }}
        >
          <div className="min-w-[22rem] flex-1">
            <Field
              label={engine.placesKeySaved ? `Google Places API key (saved: ${engine.placesKeyHint})` : "Google Places API key"}
              hint="Google Cloud → APIs & Services → Credentials, with the Places API (New) enabled. Stored encrypted."
            >
              <input
                type="password"
                value={placesKey}
                onChange={(event) => setPlacesKey(event.target.value)}
                placeholder="AIza…"
                autoComplete="off"
                className="input font-mono text-xs"
              />
            </Field>
          </div>
          <Button type="submit" disabled={saveKey.isPending || placesKey.trim().length < 20}>
            {saveKey.isPending ? "Saving…" : "Save key"}
          </Button>
          {engine.placesKeySaved && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                if (confirm("Remove the Places key? Business searches go back to Apify.")) saveKey.mutate(null);
              }}
            >
              Remove
            </Button>
          )}
        </form>
      )}
      <ErrorNote error={change.error ?? saveKey.error ?? recheck.error} />
    </div>
  );
}

function CaptureCapabilities({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const capabilities = settings.capture.capabilities ?? [];
  const [open, setOpen] = useState<string | null>(null);

  const change = useMutation({
    mutationFn: ({ kind, patch }: { kind: string; patch: Record<string, number | boolean> }) =>
      api.put<AppSettings>(`/settings/capture/capabilities/${kind}`, patch),
    onSuccess: save,
  });
  const reset = useMutation({
    mutationFn: (kind: string) => api.delete<AppSettings>(`/settings/capture/capabilities/${kind}`),
    onSuccess: (result) => {
      save(result);
      setOpen(null);
    },
  });

  if (!capabilities.length) return null;

  return (
    <div className="mt-8 border-t border-line pt-5">
      <div className="mb-1 font-sans text-[11px] uppercase tracking-[.06em] text-muted">What the agents may run</div>
      <p className="mb-4 max-w-2xl text-sm text-muted">
        An agent can start these itself when a job needs businesses nobody here has heard of. Each one has a ceiling on how much a
        single call may ask for, because the numbers an agent passes are generated rather than typed. Switching one off stops the
        agents using it — Quick capture, which you drive, carries on working either way.
      </p>

      <div className="divide-y divide-ink/5 border border-line">
        {capabilities.map((capability) => (
          <div key={capability.kind} className="px-4 py-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-ink">{capability.label}</span>
                  {capability.overridden && <Badge>changed</Badge>}
                  {!capability.enabled && <Badge>off</Badge>}
                </div>
                <p className="mt-0.5 max-w-xl text-xs text-muted">{capability.purpose}</p>
                <p className="mt-1 font-mono text-[11px] text-muted">
                  up to {capability.maxTargets} target(s) · {capability.maxResults} result(s) · waits {capability.waitSecs}s
                  {capability.cacheable && capability.cacheHours > 0 ? ` · reuses a capture under ${capability.cacheHours}h old` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <Toggle
                  checked={capability.enabled}
                  onChange={(value) => change.mutate({ kind: capability.kind, patch: { enabled: value } })}
                  label={capability.enabled ? "On" : "Off"}
                />
                <button
                  type="button"
                  onClick={() => setOpen(open === capability.kind ? null : capability.kind)}
                  className="font-sans text-[11px] uppercase tracking-[.06em] text-blue hover:underline"
                >
                  {open === capability.kind ? "Done" : "Limits"}
                </button>
              </div>
            </div>

            {open === capability.kind && (
              <form
                className="mt-4 grid gap-3 border-t border-line pt-4 sm:grid-cols-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  change.mutate({
                    kind: capability.kind,
                    patch: {
                      maxTargets: Number(form.get("maxTargets")),
                      maxResults: Number(form.get("maxResults")),
                      waitSecs: Number(form.get("waitSecs")),
                      // A task whose targets are not named can never be reused,
                      // whatever is typed here — the server clamps it to zero
                      // rather than storing a number that does nothing.
                      cacheHours: capability.cacheable ? Number(form.get("cacheHours")) : 0,
                    },
                  });
                }}
              >
                <Field label="Targets per call">
                  <input name="maxTargets" type="number" min={1} max={50} defaultValue={capability.maxTargets} className="input" />
                </Field>
                <Field label="Results per call">
                  <input name="maxResults" type="number" min={1} max={1000} defaultValue={capability.maxResults} className="input" />
                </Field>
                <Field label="Waits (seconds)">
                  <input name="waitSecs" type="number" min={30} max={900} defaultValue={capability.waitSecs} className="input" />
                </Field>
                <Field label={capability.cacheable ? "Reuse under (hours)" : "Never reused"}>
                  <input
                    name="cacheHours"
                    type="number"
                    min={0}
                    max={2160}
                    defaultValue={capability.cacheHours}
                    disabled={!capability.cacheable}
                    className="input disabled:opacity-40"
                  />
                </Field>
                <div className="flex items-center gap-3 sm:col-span-4">
                  <Button type="submit" size="sm" disabled={change.isPending}>
                    {change.isPending ? "Saving…" : "Save limits"}
                  </Button>
                  {capability.overridden && (
                    <button
                      type="button"
                      onClick={() => reset.mutate(capability.kind)}
                      disabled={reset.isPending}
                      className="font-sans text-[11px] uppercase tracking-[.06em] text-muted hover:text-ink hover:underline"
                    >
                      Put back
                    </button>
                  )}
                  <p className="text-xs text-muted">Not for: {capability.notFor}</p>
                </div>
              </form>
            )}
          </div>
        ))}
      </div>

      <RunsPerTask settings={settings} />
      <ErrorNote error={change.error ?? reset.error} />
    </div>
  );
}

/**
 * How many capture runs one agent task may start.
 *
 * The monthly budget and the per-run charge cap both stop spend and neither
 * stops a loop: an agent that starts a run, reads a disappointing result and
 * tries again with a different phrase can do that all night inside every other
 * guard. This is the number that ends it, and it is counted off the audit
 * trail so a restart mid-task does not reset it.
 */
function RunsPerTask({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [value, setValue] = useState(String(settings.capture.maxRunsPerTask ?? 6));
  useEffect(() => setValue(String(settings.capture.maxRunsPerTask ?? 6)), [settings.capture.maxRunsPerTask]);

  const write = useMutation({
    mutationFn: (runs: number) => api.put<AppSettings>("/settings/capture", { maxRunsPerTask: runs }),
    onSuccess: save,
  });

  return (
    <form
      className="mt-4 flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        write.mutate(Number(value));
      }}
    >
      <Field label="Capture runs one task may start" hint="A ceiling on the loop, not on the spend. The budget stops the money; this stops the retrying.">
        <input type="number" min={1} max={50} value={value} onChange={(event) => setValue(event.target.value)} className="input w-28" />
      </Field>
      <Button type="submit" size="sm" variant="ghost" disabled={write.isPending || value === String(settings.capture.maxRunsPerTask)}>
        {write.isPending ? "Saving…" : "Save"}
      </Button>
      <ErrorNote error={write.error} />
    </form>
  );
}

/** This month's Apify spend against whatever ceiling it has. */
function SpendMeter({ settings }: { settings: AppSettings }) {
  const usage = settings.apify.usage;
  if (!usage) return null;

  const budget = settings.capture.config.monthlyBudgetUsd;
  const ceiling = budget ?? usage.includedUsd;
  const fraction = ceiling && ceiling > 0 ? Math.min(1, usage.spentUsd / ceiling) : null;
  const blocked = budget != null && usage.spentUsd >= budget;

  return (
    <div className="w-full">
      <div className="flex flex-wrap items-baseline gap-2 text-sm">
        <span className="font-medium">${usage.spentUsd.toFixed(2)}</span>
        <span className="text-muted">
          this billing month
          {ceiling ? ` of $${ceiling.toFixed(2)} ${budget != null ? "budget" : "included"}` : ""}
        </span>
        {blocked && <Badge tone="muted">runs paused</Badge>}
      </div>
      {fraction != null && (
        <div className="mt-1.5 h-1 w-full max-w-sm bg-line">
          <div
            className={`h-1 ${blocked ? "bg-danger" : fraction > 0.8 ? "bg-warn" : "bg-ink"}`}
            style={{ width: `${Math.max(2, fraction * 100)}%` }}
          />
        </div>
      )}
    </div>
  );
}

// --- Capture behaviour -----------------------------------------------------

const CAPTURE_TIMEZONES = [
  "Africa/Accra",
  "Africa/Lagos",
  "Africa/Nairobi",
  "Africa/Johannesburg",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Zurich",
  "Europe/Amsterdam",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Australia/Melbourne",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "UTC",
];

const PROXY_LABELS: Record<CaptureConfig["proxyMode"], string> = {
  NONE: "No proxy — cheapest, blocked most often",
  AUTO: "Apify proxy, automatic group (recommended)",
  DATACENTER: "Datacenter — fast and cheap",
  RESIDENTIAL: "Residential — dearest, hardest to block",
};

const NOTIFY_LABELS: Record<CaptureConfig["notify"], string> = {
  OFF: "Never email me",
  FAILURES: "Only when something goes wrong or a run finds nothing",
  ALL: "After every run",
};

/**
 * The half of lead capture that isn't the token: the market being searched,
 * what a run may cost, what a new source starts as, and who hears about it.
 *
 * One form, one save. Each of these is a global default rather than a
 * per-source setting precisely because keeping ten sources in step by hand is
 * how they end up out of step.
 */
function CaptureBehaviour({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const qc = useQueryClient();
  const saved = settings.capture.config;
  const env = settings.capture.envManaged;
  const [form, setForm] = useState<CaptureConfig>(saved);

  // Reset the draft when the *saved values* change, not when the settings
  // object is merely re-fetched — a background refetch on window focus would
  // otherwise throw away whatever was being typed.
  const savedKey = JSON.stringify(saved);
  useEffect(() => setForm(JSON.parse(savedKey) as CaptureConfig), [savedKey]);

  const update = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/capture", form),
    onSuccess: (result) => {
      save(result);
      void qc.invalidateQueries({ queryKey: ["scraper-overview"] });
      void qc.invalidateQueries({ queryKey: ["scraper-sources"] });
    },
  });

  const set = <K extends keyof CaptureConfig>(key: K, value: CaptureConfig[K]) => setForm({ ...form, [key]: value });
  const dirty = JSON.stringify(form) !== JSON.stringify(saved);

  return (
    <div className="mt-8 border-t border-line pt-6">
      <SpendMeter settings={settings} />

      <div className="mt-6 space-y-6">
        <Group
          title="The market"
          blurb={
            <>
              Where the searches look. Any source whose actor input contains{" "}
              <code className="font-mono text-xs">{"{{location}}"}</code>,{" "}
              <code className="font-mono text-xs">{"{{country}}"}</code> or{" "}
              <code className="font-mono text-xs">{"{{language}}"}</code> follows this — so widening the market is one
              change here, not ten edits across sources.
            </>
          }
        >
          <Field label="Search location" hint="Exactly as you'd type it into Google Maps.">
            <input value={form.location} onChange={(event) => set("location", event.target.value)} className="input" />
          </Field>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="mr-1 font-sans text-[11px] uppercase tracking-[.06em] text-muted">Presets:</span>
            {[
              { label: "Accra", location: "Accra, Ghana", countryCode: "gh", language: "en" },
              { label: "Lagos", location: "Lagos, Nigeria", countryCode: "ng", language: "en" },
              { label: "London", location: "London, United Kingdom", countryCode: "gb", language: "en" },
              { label: "New York", location: "New York, NY, United States", countryCode: "us", language: "en" },
              { label: "Los Angeles", location: "Los Angeles, CA, United States", countryCode: "us", language: "en" },
              { label: "Toronto", location: "Toronto, Canada", countryCode: "ca", language: "en" },
              { label: "Sydney", location: "Sydney, Australia", countryCode: "au", language: "en" },
              { label: "Dubai", location: "Dubai, United Arab Emirates", countryCode: "ae", language: "en" },
              { label: "Singapore", location: "Singapore", countryCode: "sg", language: "en" },
              { label: "Zurich", location: "Zurich, Switzerland", countryCode: "ch", language: "de" },
              { label: "Paris", location: "Paris, France", countryCode: "fr", language: "fr" },
              { label: "Tokyo", location: "Tokyo, Japan", countryCode: "jp", language: "ja" },
            ].map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() =>
                  setForm({
                    ...form,
                    location: preset.location,
                    countryCode: preset.countryCode,
                    language: preset.language,
                  })
                }
                className={`rounded-full border px-2.5 py-1 font-sans text-[11px] uppercase tracking-[.06em] transition active:scale-[0.96] ${
                  form.location === preset.location
                    ? "border-ink bg-ink text-cream shadow-xs"
                    : "border-line bg-white text-muted hover:border-ink/30 hover:text-ink"
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <Field label="Country code" hint="Two letters, e.g. gh.">
            <input
              value={form.countryCode}
              onChange={(event) => set("countryCode", event.target.value.toLowerCase())}
              maxLength={2}
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Results language">
            <input value={form.language} onChange={(event) => set("language", event.target.value)} className="input" />
          </Field>
        </Group>

        <Group
          title="What a run may cost"
          blurb="Apify bills per run. These are the limits that stop one bad input JSON spending a month's credits overnight — a run refused here costs nothing."
        >
          <Field
            label="Monthly budget (USD)"
            hint={env.monthlyBudgetUsd ? "Pinned by the deploy." : "Blank means no ceiling. Runs are refused once the month's spend reaches it."}
          >
            <input
              type="number"
              min={0}
              step="0.01"
              value={form.monthlyBudgetUsd ?? ""}
              disabled={env.monthlyBudgetUsd}
              onChange={(event) => set("monthlyBudgetUsd", event.target.value === "" ? null : Number(event.target.value))}
              placeholder="No ceiling"
              className="input disabled:opacity-40"
            />
          </Field>
          <Field
            label="Max charge per run (USD)"
            hint="Apify stops a pay-per-event actor once a run reaches this. Blank means only the monthly budget applies."
          >
            <input
              type="number"
              min={0}
              step="0.01"
              value={form.maxRunChargeUsd ?? ""}
              onChange={(event) => set("maxRunChargeUsd", event.target.value === "" ? null : Number(event.target.value))}
              placeholder="No cap"
              className="input"
            />
          </Field>
          <Field label="Runs at once" hint={env.maxConcurrentRuns ? "Pinned by the deploy." : "Scrapes are slow; more at once mostly means more spent at once."}>
            <input
              type="number"
              min={1}
              max={10}
              value={form.maxConcurrentRuns}
              disabled={env.maxConcurrentRuns}
              onChange={(event) => set("maxConcurrentRuns", Number(event.target.value))}
              className="input disabled:opacity-40"
            />
          </Field>
          <Field label="Run timeout (minutes)" hint="Actors ship defaults measured in days. This is the one that matters.">
            <input
              type="number"
              min={1}
              max={360}
              value={Math.round(form.runTimeoutSecs / 60)}
              onChange={(event) => set("runTimeoutSecs", Math.max(60, Number(event.target.value) * 60))}
              className="input"
            />
          </Field>
          <Field label="Memory per run" hint="Leave on the actor's own default unless a run reports running out.">
            <select
              value={form.memoryMbytes}
              onChange={(event) => set("memoryMbytes", Number(event.target.value))}
              className="input"
            >
              <option value={0}>Actor's default</option>
              <option value={1024}>1 GB</option>
              <option value={2048}>2 GB</option>
              <option value={4096}>4 GB</option>
              <option value={8192}>8 GB</option>
            </select>
          </Field>
          <Field
            label="Proxy"
            hint="Only used by actors that take one — the Google Maps actors handle their own."
            full
          >
            <select
              value={form.proxyMode}
              onChange={(event) => set("proxyMode", event.target.value as CaptureConfig["proxyMode"])}
              className="input"
            >
              {(Object.keys(PROXY_LABELS) as CaptureConfig["proxyMode"][]).map((mode) => (
                <option key={mode} value={mode}>
                  {PROXY_LABELS[mode]}
                </option>
              ))}
            </select>
          </Field>
          {form.proxyMode === "RESIDENTIAL" && (
            <Field label="Proxy country" hint="Two letters, e.g. GH. Blank lets Apify choose.">
              <input
                value={form.proxyCountry ?? ""}
                onChange={(event) => set("proxyCountry", event.target.value.toUpperCase() || null)}
                maxLength={2}
                className="input font-mono text-xs"
              />
            </Field>
          )}
        </Group>

        <Group
          title="What a new source starts as"
          blurb="Filled in when a source is added, and editable per source afterwards. Changing these doesn't touch sources that already exist."
        >
          <Field label="Max leads per run">
            <input
              type="number"
              min={1}
              max={1000}
              value={form.maxItems}
              onChange={(event) => set("maxItems", Number(event.target.value))}
              className="input"
            />
          </Field>
          <Field label="Minimum score to keep" hint="Below this a row is dropped rather than filed.">
            <input
              type="number"
              min={0}
              max={100}
              value={form.minScore}
              onChange={(event) => set("minScore", Number(event.target.value))}
              className="input"
            />
          </Field>
          <Field label="Auto-qualify above" hint="Straight to QUALIFYING instead of NEW.">
            <input
              type="number"
              min={0}
              max={100}
              value={form.qualifyScore}
              disabled={!form.autoQualify}
              onChange={(event) => set("qualifyScore", Number(event.target.value))}
              className="input disabled:opacity-40"
            />
          </Field>
          <Field label="Schedule timezone" hint={env.timezone ? "Pinned by the deploy." : undefined}>
            <select
              value={form.timezone}
              disabled={env.timezone}
              onChange={(event) => set("timezone", event.target.value)}
              className="input disabled:opacity-40"
            >
              {[...new Set([form.timezone, ...CAPTURE_TIMEZONES])].map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </Field>
          <div className="sm:col-span-2">
            <Toggle
              checked={form.autoQualify}
              onChange={(next) => set("autoQualify", next)}
              label="Auto-qualify strong leads"
            />
          </div>
        </Group>

        <Group
          title="Being told about it"
          blurb="Scrapes run at whatever hour the schedule says. A run that fails and a run that quietly files nothing look identical from the Leads page — an empty morning."
        >
          <Field label="Email me" full>
            <select
              value={form.notify}
              onChange={(event) => set("notify", event.target.value as CaptureConfig["notify"])}
              className="input"
            >
              {(Object.keys(NOTIFY_LABELS) as CaptureConfig["notify"][]).map((mode) => (
                <option key={mode} value={mode}>
                  {NOTIFY_LABELS[mode]}
                </option>
              ))}
            </select>
          </Field>
          {form.notify !== "OFF" && (
            <Field label="Send reports to" hint={`Blank uses ${settings.email.fromEmail ?? "the address the app sends from"}.`}>
              <input
                type="email"
                value={form.notifyEmail ?? ""}
                onChange={(event) => set("notifyEmail", event.target.value || null)}
                placeholder={settings.email.fromEmail ?? "you@dakyx.com"}
                className="input"
              />
            </Field>
          )}
          <Field label="Keep run history for (days)" hint="0 keeps everything. Captured leads are never deleted.">
            <input
              type="number"
              min={0}
              max={3650}
              value={form.retentionDays}
              onChange={(event) => set("retentionDays", Number(event.target.value))}
              className="input"
            />
          </Field>
        </Group>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button onClick={() => update.mutate()} disabled={!dirty || update.isPending}>
          {update.isPending ? "Saving…" : dirty ? "Save capture settings" : "Saved"}
        </Button>
        {dirty && (
          <button type="button" onClick={() => setForm(saved)} className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">
            Discard
          </button>
        )}
        {!dirty && (
          <button
            type="button"
            onClick={() => setForm(settings.capture.defaults)}
            className="font-sans text-[11px] uppercase tracking-[.06em] text-muted"
          >
            Reset to defaults
          </button>
        )}
      </div>
      <ErrorNote error={update.error} />
    </div>
  );
}

function Group({ title, blurb, children }: { title: string; blurb: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-cream/40 p-4">
      <h3 className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">{title}</h3>
      <p className="mt-1 max-w-2xl text-xs text-muted">{blurb}</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">{children}</div>
    </section>
  );
}

// --- Actor health ----------------------------------------------------------

const PRICING_LABELS: Record<string, string> = {
  FREE: "free",
  FLAT_PRICE_PER_MONTH: "monthly rental",
  PRICE_PER_DATASET_ITEM: "per result",
  PAY_PER_EVENT: "per event",
};

/**
 * An actor is someone else's code on someone else's account: it gets renamed,
 * made private or repriced, and the first sign is a scheduled run failing at
 * 06:00. This asks Apify now instead.
 */
function ActorHealthList() {
  // Bumping this changes the query key, which is what re-runs the check —
  // and past zero it also tells the server to ignore its schema cache.
  const [refreshed, setRefreshed] = useState(0);
  const { data, isFetching } = useQuery({
    queryKey: ["actor-health", refreshed],
    queryFn: ({ signal }) => api.get<ActorHealthReport>(`/scrapers/actors${refreshed ? "?refresh=1" : ""}`, signal),
  });

  return (
    <div className="mt-8 border-t border-line pt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Actors in use</h3>
          <p className="mt-1 max-w-2xl text-xs text-muted">
            Every actor the templates and your sources point at, checked against Apify.
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => setRefreshed((n) => n + 1)} disabled={isFetching}>
          {isFetching ? "Checking…" : "Re-check"}
        </Button>
      </div>

      <div className="mt-4 grid gap-2">
        {data?.actors.map((actor) => {
          const problems = actor.usedBy.filter((source) => source.unknownKeys.length > 0);
          return (
            <div key={actor.actorId} className="rounded-xl border border-line bg-white px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <StatusDot tone={!actor.reachable ? "bad" : problems.length ? "warn" : "ok"} />
                <a
                  href={`https://apify.com/${actor.actorId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-xs hover:text-blue hover:underline"
                >
                  {actor.actorId}
                </a>
                {actor.pricingModel && <Badge tone="muted">{PRICING_LABELS[actor.pricingModel] ?? actor.pricingModel}</Badge>}
                {actor.proxyRequired && <Badge tone="muted">needs a proxy</Badge>}
                {actor.inTemplates && actor.usedBy.length === 0 && <span className="text-xs text-muted">template only</span>}
                {actor.usedBy.length > 0 && (
                  <span className="text-xs text-muted">
                    used by {actor.usedBy.map((source) => source.name).join(", ")}
                  </span>
                )}
              </div>
              {!actor.reachable && (
                <p className="mt-1.5 text-xs text-danger-text">
                  Apify wouldn't return this actor — it may have been renamed, made private, or removed. Any source pointing at
                  it will fail on its next run.
                </p>
              )}
              {problems.map((source) => (
                <p key={source.id} className="mt-1.5 text-xs text-warn-text">
                  <strong>{source.name}</strong> sends {source.unknownKeys.map((key) => `“${key}”`).join(", ")}, which this
                  actor doesn't accept — Apify ignores those silently, so the setting isn't doing anything.
                </p>
              ))}
            </div>
          );
        })}
        {data?.actors.length === 0 && <p className="text-sm text-muted">No actors configured yet.</p>}
      </div>
    </div>
  );
}

// --- Payments --------------------------------------------------------------

function PaymentsPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [secretKey, setSecretKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [copied, setCopied] = useState(false);

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/stripe", { secretKey, webhookSecret: webhookSecret || undefined }),
    onSuccess: (result) => {
      setSecretKey("");
      setWebhookSecret("");
      save(result);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/stripe"),
    onSuccess: save,
  });

  const stripe = settings.stripe;

  return (
    <Panel
      title="Payments"
      what={
        <>
          Turns “Create payment link” on an invoice into a real Stripe Checkout session, and marks the invoice paid when Stripe says
          it was. Without it, that button returns a clear error instead of failing quietly.
        </>
      }
      where={
        !stripe.configured && (
          <>
            Secret key from{" "}
            <a className="text-blue hover:underline" href="https://dashboard.stripe.com/apikeys" target="_blank" rel="noreferrer">
              dashboard.stripe.com → Developers → API keys
            </a>
            . Use a <code className="font-mono text-xs">sk_test_…</code> key until you're ready to take real money.
          </>
        )
      }
      state={
        stripe.configured ? (
          <Connected>
            <span className="font-mono text-xs text-muted">{stripe.key}</span>
            <Badge tone={stripe.livemode ? "positive" : "muted"}>{stripe.livemode ? "live mode" : "test mode"}</Badge>
            {!stripe.webhookConfigured && <span className="text-xs text-warn-text">No webhook secret — invoices won't self-mark paid</span>}
            {!stripe.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove keys
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>Payment links are disabled.</NotConnected>
        )
      }
    >
      <div className="mt-5">
        <Field
          label="Webhook endpoint"
          hint="In Stripe: Developers → Webhooks → Add endpoint, listening for checkout.session.completed. Then paste its signing secret below."
        >
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded-xl border border-line bg-cream px-2 py-1.5 text-xs">{stripe.webhookUrl}</code>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(stripe.webhookUrl);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </Field>
      </div>

      {stripe.envManaged ? (
        <EnvNote variable="STRIPE_SECRET_KEY" />
      ) : (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (secretKey.trim()) connect.mutate();
          }}
        >
          <Field label={stripe.configured ? "Replace secret key" : "Secret key"}>
            <input
              type="password"
              value={secretKey}
              onChange={(event) => setSecretKey(event.target.value)}
              placeholder="sk_test_…"
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Webhook signing secret" hint="Optional, but invoices won't mark themselves paid without it.">
            <input
              type="password"
              value={webhookSecret}
              onChange={(event) => setWebhookSecret(event.target.value)}
              placeholder="whsec_…"
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={connect.isPending || secretKey.trim().length < 10}>
              {connect.isPending ? "Checking…" : "Save keys"}
            </Button>
          </div>
        </form>
      )}
      <ErrorNote error={connect.error ?? remove.error} />
    </Panel>
  );
}

// --- File storage ----------------------------------------------------------

function StoragePanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [cloudName, setCloudName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/cloudinary", { cloudName, apiKey, apiSecret }),
    onSuccess: (result) => {
      setApiSecret("");
      save(result);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/cloudinary"),
    onSuccess: save,
  });

  const cloudinary = settings.cloudinary;

  return (
    <Panel
      title="File storage"
      what={
        <>
          Where generated proposal and invoice PDFs are stored, so they get a permanent link that can be sent to a client. Without
          it, “Generate PDF” still works — it streams the PDF straight to your browser instead of saving a URL.
        </>
      }
      where={
        !cloudinary.configured && (
          <>
            All three values are on the{" "}
            <a className="text-blue hover:underline" href="https://console.cloudinary.com" target="_blank" rel="noreferrer">
              Cloudinary dashboard
            </a>{" "}
            under Product Environment Credentials.
          </>
        )
      }
      state={
        cloudinary.configured ? (
          <Connected>
            <span>{cloudinary.cloudName}</span>
            <span className="font-mono text-xs text-muted">{cloudinary.apiKey}</span>
            {!cloudinary.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>PDFs download instead of being stored.</NotConnected>
        )
      }
    >
      {cloudinary.envManaged ? (
        <EnvNote variable="CLOUDINARY_CLOUD_NAME" />
      ) : (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (cloudName.trim() && apiKey.trim() && apiSecret.trim()) connect.mutate();
          }}
        >
          <Field label="Cloud name">
            <input
              value={cloudName}
              onChange={(event) => setCloudName(event.target.value)}
              placeholder={cloudinary.cloudName ?? "dakyxtech"}
              className="input"
            />
          </Field>
          <Field label="API key">
            <input
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="API secret">
            <input
              type="password"
              value={apiSecret}
              onChange={(event) => setApiSecret(event.target.value)}
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <div className="sm:col-span-3">
            <Button type="submit" disabled={connect.isPending}>
              {connect.isPending ? "Saving…" : "Save credentials"}
            </Button>
          </div>
        </form>
      )}
      <ErrorNote error={connect.error ?? remove.error} />
    </Panel>
  );
}


// --- Alerts (Slack) --------------------------------------------------------

/**
 * Slack, two ways in, and the cheap one is usually right.
 *
 * A webhook URL is one paste and no app review; it posts to the single channel
 * it was created for, which is all "tell me when a capture fails" needs. A bot
 * token is only worth the setup once escalations should land somewhere
 * different from run reports — that is the one thing a webhook cannot do.
 */
/**
 * What Slack's health looks like from here.
 *
 * Written because "when I decide, nothing happens in Slack" is the one symptom
 * that a handful of unrelated faults all produce, and four of them left no
 * trace anywhere on this screen: a bot token with no default channel, a bot
 * never invited to the channel, a missing signing secret, and Interactivity
 * never switched on in the Slack app. See services/slackHealth.ts on the
 * server, which is where each of them is argued out.
 */
interface SlackHealth {
  outbound: { transport: "TOKEN" | "WEBHOOK" | "NONE"; channel: string | null; ready: boolean };
  inbound: {
    signingSecret: boolean;
    approvers: string[];
    openToAnyone: boolean;
    everVerified: boolean;
    lastOkAt: string | null;
    lastOkKind: string | null;
    lastRefusedAt: string | null;
    lastRefusedReason: string | null;
  };
  queue: {
    pending: number;
    retrying: number;
    failed: number;
    uncertain: number;
    lastSuccessAt: string | null;
    oldestPendingAt: string | null;
  };
  requestUrls: { actions: string; commands: string };
  problems: string[];
  ready: boolean;
}

interface SlackDelivery {
  id: string;
  status: "PENDING" | "SENDING" | "DELIVERED" | "RETRYING" | "FAILED" | "SUPERSEDED" | "UNCERTAIN";
  kind: "POST" | "UPDATE" | "SETTLE";
  text: string;
  attempts: number;
  permanent: boolean;
  lastError: string | null;
  subjectType: string | null;
  subjectId: string | null;
  createdAt: string;
  deliveredAt: string | null;
  nextAttemptAt: string;
}

function SlackHealthNote() {
  const { data } = useQuery({ queryKey: ["slack", "health"], queryFn: ({ signal }) => api.get<SlackHealth>("/settings/slack/health", signal) });
  if (!data) return null;

  return (
    <div className="mt-4 border border-line">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2">
        <span className={`h-2 w-2 rounded-full ${data.ready ? "bg-lime" : data.problems.length > 0 ? "bg-warn" : "bg-line-strong"}`} />
        <span className="text-sm text-ink">
          {data.ready
            ? "Slack works in both directions — cards go out, and buttons come back."
            : data.outbound.ready
              ? "Cards can be posted. Nothing has come back from Slack yet."
              : "Nothing can be posted to Slack yet."}
        </span>
      </div>

      {/* Each problem names its own fix. A list of things that are wrong with no
          remedy beside them is a list somebody reads once. */}
      {data.problems.length > 0 && (
        <ul className="space-y-2 px-3 py-3 text-sm text-muted">
          {data.problems.map((problem) => (
            <li key={problem} className="flex gap-2">
              <span aria-hidden className="text-warn-text">
                !
              </span>
              <span>{problem}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="border-t border-line px-3 py-3 text-xs text-muted">
        {/* The proof, or the absence of it. A verified request is the only thing
            that distinguishes a correct setup from a plausible-looking one. */}
        {data.inbound.everVerified ? (
          <p>
            Slack last reached this app on <span className="text-ink">{new Date(data.inbound.lastOkAt ?? "").toLocaleString()}</span>
            {data.inbound.lastOkKind ? ` (${data.inbound.lastOkKind})` : ""}.
          </p>
        ) : (
          <p>
            No request from Slack has ever arrived here. Run <code className="font-mono">/dakyxtech ping</code> in the channel — it proves
            the signing secret, the request URL and the app install in one go.
          </p>
        )}
        {data.inbound.lastRefusedReason && (
          <p className="mt-1">
            Last refused {data.inbound.lastRefusedAt ? new Date(data.inbound.lastRefusedAt).toLocaleString() : ""} —{" "}
            <span className="text-ink">{data.inbound.lastRefusedReason}</span>
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * What has been said to Slack lately, and what became of it.
 *
 * The sixth fault, and the one the diagnostic above could never have named:
 * every setting correct, and a message that still never arrived because Slack
 * was rate-limiting for the ninety seconds it was sent in. Before the delivery
 * queue that left no trace anywhere — so this table is not a nicety, it is the
 * only place a lost message is visible at all.
 *
 * Deliberately shows the failures first and hides the ordinary traffic. A
 * table of four hundred delivered notifications is a table nobody scrolls, and
 * the two rows that matter would be somewhere in the middle of it.
 */
function SlackDeliveries() {
  const qc = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deliveries = useQuery({
    queryKey: ["slack", "deliveries", showAll],
    queryFn: ({ signal }) =>
      api.get<SlackDelivery[]>(`/settings/slack/deliveries?sinceDays=7&limit=50${showAll ? "" : "&status=FAILED,UNCERTAIN,RETRYING,PENDING"}`, signal),
  });

  const retry = useMutation({
    mutationFn: (id: string) => api.post<SlackDelivery>(`/settings/slack/deliveries/${id}/retry`),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ["slack"] });
    },
    onError: (err: Error) => setError(err.message),
  });

  const rows = deliveries.data ?? [];
  if (!showAll && rows.length === 0) {
    return (
      <p className="mt-3 text-xs text-muted">
        Nothing is waiting or has been given up on in the last week.{" "}
        <button type="button" className="underline" onClick={() => setShowAll(true)}>
          Show everything sent
        </button>
      </p>
    );
  }

  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center justify-between">
        <h4 className="text-sm text-ink">{showAll ? "Everything sent to Slack" : "Slack messages waiting or given up on"}</h4>
        <button type="button" className="text-xs text-muted underline" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Only what needs attention" : "Show everything sent"}
        </button>
      </div>

      {error && <p className="mb-2 rounded-xl border border-danger-line bg-danger-surface px-3.5 py-2.5 text-sm text-danger-text">{error}</p>}

      <div className="overflow-x-auto border border-line">
        <table className="w-full min-w-[40rem] text-left text-xs">
          <thead className="border-b border-line text-muted">
            <tr>
              <th className="px-3 py-2 font-normal">Message</th>
              <th className="px-3 py-2 font-normal">State</th>
              <th className="px-3 py-2 font-normal">Tries</th>
              <th className="px-3 py-2 font-normal">When</th>
              <th className="px-3 py-2 font-normal" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-line last:border-0 align-top">
                <td className="px-3 py-2 text-ink">
                  <span className="line-clamp-2">{row.text.replace(/[*_`]/g, "").slice(0, 160)}</span>
                  {/* The sentence naming the fix, not the code. A row that says
                      FAILED and nothing else sends somebody to the server log. */}
                  {row.lastError && <span className="mt-1 block text-muted">{row.lastError}</span>}
                </td>
                <td className="px-3 py-2">
                  <span
                    className={
                      row.status === "DELIVERED"
                        ? "text-muted"
                        : row.status === "FAILED"
                          ? "text-danger-text"
                          : row.status === "UNCERTAIN"
                            ? "text-warn-text"
                            : "text-ink"
                    }
                  >
                    {row.status === "UNCERTAIN" ? "Unknown" : row.status.charAt(0) + row.status.slice(1).toLowerCase()}
                  </span>
                  {row.permanent && <span className="mt-0.5 block text-muted">Needs a setting changed</span>}
                </td>
                <td className="px-3 py-2 text-muted">{row.attempts}</td>
                <td className="px-3 py-2 text-muted">{new Date(row.deliveredAt ?? row.createdAt).toLocaleString()}</td>
                <td className="px-3 py-2">
                  {/* Only the two that will never move on their own. Offering a
                      Retry on a message the queue is about to send anyway is how
                      somebody posts the same card twice. */}
                  {(row.status === "FAILED" || row.status === "UNCERTAIN") && (
                    <button
                      type="button"
                      className="whitespace-nowrap text-xs underline disabled:opacity-50"
                      disabled={retry.isPending}
                      onClick={() => retry.mutate(row.id)}
                    >
                      Send again
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {rows.some((row) => row.status === "UNCERTAIN") && (
        <p className="mt-2 text-xs text-muted">
          An unknown message left this app without Slack confirming it. Look in the channel before sending it again — it may already be
          there.
        </p>
      )}
    </div>
  );
}

function AlertsPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const qc = useQueryClient();
  // Every write here changes the verdict above it, and a panel that keeps
  // telling somebody to paste the secret they have just pasted is the thing
  // that makes a diagnostic get ignored.
  const refreshHealth = () => qc.invalidateQueries({ queryKey: ["slack", "health"] });
  const [webhookUrl, setWebhookUrl] = useState("");
  const [botToken, setBotToken] = useState("");
  const [channel, setChannel] = useState(settings.alerts.defaultChannel ?? "");
  const [signingSecret, setSigningSecret] = useState("");
  // Defaulted rather than assumed: a whole Settings screen going blank because
  // one field arrived undefined is a bad trade for one character saved.
  const [approvers, setApprovers] = useState((settings.alerts.approvers ?? []).join(", "));

  const connect = useMutation({
    mutationFn: () =>
      api.put<AppSettings>("/settings/slack", {
        webhookUrl,
        botToken,
        defaultChannel: channel,
        ...(signingSecret.trim() ? { signingSecret } : {}),
        approvers: approvers.split(/[,\s]+/).filter(Boolean),
      }),
    onSuccess: (result) => {
      setWebhookUrl("");
      setBotToken("");
      setSigningSecret("");
      save(result);
      refreshHealth();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete<AppSettings>("/settings/slack"),
    onSuccess: (result) => {
      save(result);
      refreshHealth();
    },
  });
  const test = useMutation({
    mutationFn: () => api.post<{ delivered: boolean; channel: string | null }>("/settings/slack/test", {}),
    onSuccess: refreshHealth,
  });

  const alerts = settings.alerts;

  return (
    <Panel
      title="Alerts"
      what={
        <>
          Where the system interrupts you: a scheduled capture that failed at 06:00, a lead worth stopping for, an agent that
          escalated. Without it those arrive by email, which works — this is for the ones you want to see immediately.
        </>
      }
      where={
        !alerts.configured && (
          <>
            The quickest route is an{" "}
            <a className="text-blue hover:underline" href="https://api.slack.com/messaging/webhooks" target="_blank" rel="noreferrer">
              incoming webhook
            </a>{" "}
            — create one against a channel and paste the URL. A bot token (<code className="font-mono">xoxb-…</code> with{" "}
            <code className="font-mono">chat:write</code>) is only needed if agents should choose the channel per message.
          </>
        )
      }
      state={
        alerts.configured ? (
          <Connected>
            <span>{alerts.transport === "TOKEN" ? "Bot token" : "Incoming webhook"}</span>
            <span className="font-mono text-xs text-muted">{alerts.botToken ?? alerts.webhookUrl}</span>
            {alerts.defaultChannel && <span className="text-muted">→ {alerts.defaultChannel}</span>}
            <Button variant="ghost" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
              {test.isPending ? "Sending…" : "Send a test"}
            </Button>
            {!alerts.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>Alerts arrive by email only.</NotConnected>
        )
      }
    >
      {test.isSuccess && (
        <p className="rounded-xl mt-3 border border-line bg-sunken px-3 py-2 text-sm text-muted">
          Sent. If nothing arrived, the bot probably isn't in that channel yet.
        </p>
      )}

      <SlackHealthNote />
      <SlackDeliveries />

      {/* What an agent will actually interrupt you about, said plainly. The
          feature is worth nothing if nobody knows a question ever arrives. */}
      <p className="mt-3 text-sm text-muted">
        What lands here: an agent that stopped and asked something (with its own choices as buttons), an action prepared and waiting on a
        decision, a run that failed, and a proposal to employ a new agent. Every one of them can also be answered on the Agents screen —
        Slack is the fast road, never the only one.
      </p>

      {alerts.envManaged ? (
        <EnvNote variable="SLACK_WEBHOOK_URL" />
      ) : (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            connect.mutate();
          }}
        >
          <Field label="Incoming webhook URL">
            <input
              value={webhookUrl}
              onChange={(event) => setWebhookUrl(event.target.value)}
              placeholder="https://hooks.slack.com/services/…"
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Bot token (optional)">
            <input
              type="password"
              value={botToken}
              onChange={(event) => setBotToken(event.target.value)}
              placeholder="xoxb-…"
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Default channel">
            <input
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
              placeholder="#alerts"
              className="input"
            />
          </Field>

          {/* The inbound half. Separated by a rule because everything above is
              "can we post to Slack" and everything below is "can Slack decide
              something here", which is a much bigger permission. */}
          <div className="sm:col-span-2 border-t border-line pt-4">
            <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Letting Slack answer back</p>
            <p className="mt-1 text-sm text-muted">
              Needed for the Approve and Decline buttons on a hiring card, and for <code className="font-mono">/dakyxtech</code>. Create a
              Slack app, switch on Interactivity with the request URL{" "}
              <code className="font-mono text-xs">{`${window.location.origin}/api/slack/actions`}</code>, add a slash command pointing at{" "}
              <code className="font-mono text-xs">{`${window.location.origin}/api/slack/commands`}</code>, and paste the signing secret from
              Basic Information. Without it every inbound Slack request is refused.
            </p>
          </div>
          <Field label="Signing secret" hint={alerts.canReceive ? `Set — ${alerts.signingSecret}` : "Not set, so the buttons do nothing"}>
            <input
              type="password"
              value={signingSecret}
              onChange={(event) => setSigningSecret(event.target.value)}
              placeholder={alerts.canReceive ? "•••• (leave blank to keep)" : "a long hex string"}
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Who may approve" hint="Slack user ids, comma separated. Blank means anyone in the channel.">
            <input
              value={approvers}
              onChange={(event) => setApprovers(event.target.value)}
              placeholder="U01ABCDEF"
              className="input font-mono text-xs"
            />
          </Field>

          <div className="sm:col-span-2">
            <Button type="submit" disabled={connect.isPending}>
              {connect.isPending ? "Checking…" : "Save"}
            </Button>
          </div>
        </form>
      )}
      <ErrorNote error={connect.error ?? remove.error ?? test.error} />
    </Panel>
  );
}

// --- Developer (GitHub) ----------------------------------------------------

function DeveloperPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [token, setToken] = useState("");
  const [owner, setOwner] = useState(settings.developer.owner ?? "");

  const connect = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/github", { token, owner }),
    onSuccess: (result) => {
      setToken("");
      save(result);
    },
  });
  const remove = useMutation({ mutationFn: () => api.delete<AppSettings>("/settings/github"), onSuccess: save });

  const developer = settings.developer;

  return (
    <Panel
      title="Developer"
      what={
        <>
          What the technical agents read to answer "what shipped this week" and "what is open against this client" — repositories,
          recent commits and issues — and what the Website Builder publishes through, on any website that is not connected
          with the GitHub app. The agents can raise an issue; they cannot touch code.
        </>
      }
      where={
        !developer.configured && (
          <>
            A{" "}
            <a
              className="text-blue hover:underline"
              href="https://github.com/settings/personal-access-tokens"
              target="_blank"
              rel="noreferrer"
            >
              fine-grained token
            </a>{" "}
            with <strong>Contents: read and write</strong>, <strong>Pull requests: read and write</strong>,{" "}
            <strong>Issues: read and write</strong> and <strong>Metadata: read</strong> on the repositories that matter, including
            every website repository you publish to. Publishing a page is a commit, so <strong>Contents: read</strong> alone lets
            the editor open a page but not publish it. A classic token with <code className="font-mono">repo</code> also works and
            is broader than needed.
          </>
        )
      }
      state={
        developer.configured ? (
          <Connected>
            <span className="font-mono text-xs text-muted">{developer.token}</span>
            {developer.owner && <span className="text-muted">default owner: {developer.owner}</span>}
            {!developer.envManaged && (
              <Button variant="ghost" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove
              </Button>
            )}
          </Connected>
        ) : (
          <NotConnected>The technical agents have no repository context.</NotConnected>
        )
      }
    >
      {developer.envManaged ? (
        <EnvNote variable="GITHUB_TOKEN" />
      ) : (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (token.trim() || owner !== (developer.owner ?? "")) connect.mutate();
          }}
        >
          <Field label="Personal access token">
            <input
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="github_pat_…"
              autoComplete="off"
              className="input font-mono text-xs"
            />
          </Field>
          <Field label="Default owner">
            <input
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
              placeholder="dakyxtech"
              className="input"
            />
          </Field>
          <p className="text-xs text-muted sm:col-span-2">
            With a default owner set, a repository can be named <code className="font-mono">os</code> rather than{" "}
            <code className="font-mono">dakyxtech/os</code>.
          </p>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={connect.isPending}>
              {connect.isPending ? "Checking…" : "Save"}
            </Button>
          </div>
        </form>
      )}
      <ErrorNote error={connect.error ?? remove.error} />
    </Panel>
  );
}

// --- Webhooks --------------------------------------------------------------

/**
 * The URL to give the website's contact form, and the secret anything else
 * signs with.
 *
 * The form is deliberately allowed to post unsigned: dakyx.com is a static
 * site on GitHub Pages with nowhere to keep a secret, and losing a real enquiry
 * to a configuration mismatch is worse than accepting an unsigned post that can
 * only ever create a lead. Everything else must sign, and an unsigned event
 * from anywhere else is recorded and ignored rather than acted on.
 */
function WebhooksPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [revealed, setRevealed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const rotate = useMutation({
    mutationFn: () => api.post<{ secret: string; snapshot: AppSettings }>("/settings/webhooks/rotate", {}),
    onSuccess: (result) => {
      setRevealed(result.secret);
      setConfirming(false);
      save(result.snapshot);
    },
  });

  const webhooks = settings.webhooks;

  return (
    <Panel
      title="Webhooks"
      what={
        <>
          Events in from other systems. The contact form on dakyx.com posting here creates a scored, de-duplicated lead in the
          pipeline instead of an email somebody retypes on Monday.
        </>
      }
      state={
        <div className="space-y-3 text-sm">
          <div>
            <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Contact form posts to</p>
            <code className="mt-1 block break-all font-mono text-xs text-ink">{webhooks.formUrl}</code>
          </div>
          <div>
            <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Anything else</p>
            <code className="mt-1 block break-all font-mono text-xs text-ink">{webhooks.baseUrl}&lt;source&gt;</code>
          </div>
        </div>
      }
    >
      <div className="mt-4 space-y-4">
        <div>
          <p className="font-sans text-[11px] uppercase tracking-[.06em] text-muted">Signing secret</p>
          <p className="mt-1 text-sm text-muted">
            Senders other than the website form must sign: an{" "}
            <code className="font-mono">x-dakyworld-signature</code> header holding the HMAC-SHA256 of{" "}
            <code className="font-mono">{"`${timestamp}.${body}`"}</code>, with the timestamp in{" "}
            <code className="font-mono">x-dakyworld-timestamp</code>. Requests more than five minutes old are refused.
          </p>
          <p className="mt-2 font-mono text-xs text-muted">{webhooks.secret}</p>

          {revealed && (
            <p className="mt-2 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5 text-xs text-warn-text">
              New secret — copy it now, it is not shown again:
              <code className="mt-1 block break-all font-mono">{revealed}</code>
            </p>
          )}

          {webhooks.envManaged ? (
            <EnvNote variable="WEBHOOK_SECRET" />
          ) : confirming ? (
            <div className="mt-3 rounded-xl border border-warn-line bg-warn-surface px-3.5 py-2.5">
              <p className="text-sm text-warn-text">
                Every sender already using the old secret will start being rejected until you update it. Only the website form,
                which posts unsigned, keeps working.
              </p>
              <div className="mt-2 flex gap-2">
                <Button size="sm" onClick={() => rotate.mutate()} disabled={rotate.isPending}>
                  {rotate.isPending ? "Rotating…" : "Rotate anyway"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button className="mt-3" size="sm" variant="secondary" onClick={() => setConfirming(true)}>
              Rotate secret
            </Button>
          )}
        </div>
      </div>
      <ErrorNote error={rotate.error} />
    </Panel>
  );
}

// --- General ---------------------------------------------------------------

const TIMEZONES = [
  "Africa/Accra",
  "Africa/Lagos",
  "Africa/Nairobi",
  "Africa/Johannesburg",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Zurich",
  "Europe/Amsterdam",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Australia/Melbourne",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "UTC",
];

function GeneralPanel({ settings }: { settings: AppSettings }) {
  const save = useSaveSettings();
  const [appUrl, setAppUrl] = useState(settings.general.appUrl ?? "");
  const [timezone, setTimezone] = useState(settings.general.timezone);

  const update = useMutation({
    mutationFn: () => api.put<AppSettings>("/settings/general", { appUrl, timezone }),
    onSuccess: save,
  });

  const dirty = appUrl !== (settings.general.appUrl ?? "") || timezone !== settings.general.timezone;

  return (
    <Panel
      title="General"
      what="How the app describes itself to the outside world, and the defaults it starts new things with."
      state={
        <div className="text-sm text-muted">
          Currently answering as <code className="font-mono text-xs">{settings.general.resolvedAppUrl}</code>
        </div>
      }
    >
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field
          label="Public app URL"
          hint="Used to build the Google redirect URI and the Stripe webhook URL. Leave blank to use whatever host the request arrived on."
        >
          <input
            value={appUrl}
            onChange={(event) => setAppUrl(event.target.value)}
            placeholder="https://os.dakyx.com"
            disabled={settings.general.appUrlEnvManaged}
            className="input"
          />
        </Field>
        <Field label="Default timezone" hint="Offered when scheduling a new scraper.">
          <select value={timezone} onChange={(event) => setTimezone(event.target.value)} className="input">
            {[...new Set([timezone, ...TIMEZONES])].map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {settings.general.appUrlEnvManaged && <EnvNote variable="APP_URL" />}
      <div className="mt-4">
        <Button onClick={() => update.mutate()} disabled={!dirty || update.isPending}>
          {update.isPending ? "Saving…" : dirty ? "Save changes" : "Saved"}
        </Button>
      </div>
      <ErrorNote error={update.error} />
    </Panel>
  );
}

/**
 * The account's own security, rather than an integration's. The forms are
 * `TwoFactorControls`, shared with a customer's account page.
 */
function SecurityPanel() {
  const { data } = useTwoFactorState();
  return (
    <Panel
      title="Security"
      what={
        <>
          A password is one secret, and a password is the thing that leaks. With two-factor on, whoever has yours still cannot
          reach the leads, the invoices or the mailbox without your phone.
        </>
      }
      state={
        <div className="flex items-center gap-2.5 text-sm">
          <StatusDot tone={data?.enabled ? "ok" : "warn"} />
          {data?.enabled ? (
            <span>
              Two-factor is on. <span className="text-muted">{data.recoveryCodesRemaining} recovery codes unused.</span>
            </span>
          ) : (
            <span>Two-factor is off — your password is the only thing between an attacker and this system.</span>
          )}
        </div>
      }
    >
      <TwoFactorControls data={data} />
    </Panel>
  );
}
