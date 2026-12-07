import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { interpret } from "../services/captureIntent.js";
import type { QuickActorKind } from "../services/scraperTemplates.js";
import {
  TASK_KINDS,
  actorInput,
  checkForTask,
  describeTasks,
  readActorOverrides,
  resolveActor,
} from "../services/captureActors.js";
import { runSource } from "../services/scraperRunner.js";
import { readCaptureConfig } from "../services/captureConfig.js";
import { estimateCost } from "../services/captureCost.js";
import { getActorSchema } from "../lib/apify.js";
import { gateBy } from "../middleware/permissionGate.js";
import type { Prisma } from "@prisma/client";
import { scrapeContactsLocally } from "../services/scraping/providers/localContactScraper.js";
import { buildDedupeKey, mapRow, scoreLead } from "../services/leadMapping.js";
import { registerTags } from "../services/leadTags.js";
import {
  BUSINESS_IDEAS,
  BusinessSearchError,
  LOCATION_IDEAS,
  resolveSearch,
  startBusinessSearch,
  type ResolvedSearch,
} from "../services/businessSearch.js";
import { CONTINENTS, WORLD } from "../services/worldPlaces.js";
import {
  MARKET_CITIES,
  TARGET_MARKETS,
  TargetMarketError,
  clearQueue,
  drainQueue,
  enqueue,
  marketCounts,
  mutateMarketState,
  readMarketState,
} from "../services/targetMarkets.js";

/**
 * Quick capture: paste a link or say what you want, then confirm.
 *
 * Two steps on purpose. `/interpret` reads the request and costs nothing when
 * it is already a link; `/run` spends money. Five pay-per-event actors sit
 * behind this, so the plan is shown before it runs rather than after.
 */
export const captureRouter = Router();

captureRouter.use(gateBy({ view: "leads.sources", create: "leads.sources", edit: "leads.sources", remove: "leads.sources" }));

// Same gate as the scrapers router: starting a run spends real money.

captureRouter.post("/interpret", async (req, res, next) => {
  try {
    const { text } = z.object({ text: z.string().max(4000) }).parse(req.body);
    res.json(await interpret(text));
  } catch (err) {
    next(err);
  }
});

/**
 * Fast direct website capture: crawls the site immediately, extracts contact
 * info (emails, phones, social links, meta title) in ~1-2 seconds, and upserts
 * the lead directly into the CRM pipeline without waiting for an Apify worker.
 */
captureRouter.post("/instant", async (req, res, next) => {
  try {
    const { url } = z
      .object({
        url: z.string().min(1).max(1000),
        label: z.string().max(120).optional(),
      })
      .parse(req.body);

    let cleanUrl = url
      .trim()
      .replace(/^[<("'[]+/, "")
      .replace(/[>)"'\]]+$/, "")
      .replace(/[,;:!?]+$/, "")
      .trim();

    if (!/^https?:\/\//i.test(cleanUrl)) {
      cleanUrl = `https://${cleanUrl.replace(/^\/+/, "")}`;
    }

    // Crawl homepage & contact pages locally with resilient retry
    const extracted = await scrapeContactsLocally(cleanUrl, { maxPages: 4, timeoutMs: 8000 });

    const rawItem = {
      domain: extracted.domain,
      originalStartUrl: extracted.originalStartUrl || cleanUrl,
      emails: extracted.emails,
      phones: extracted.phones,
      socialLinks: extracted.socialLinks,
      title: extracted.title || extracted.companyName,
      companyName: extracted.companyName,
      description: extracted.description,
    };

    const { lead: mapped } = mapRow(rawItem, { preset: "GENERIC_CONTACT" });
    const company = mapped?.companyName || extracted.companyName || extracted.domain;
    const dedupeKey = mapped ? buildDedupeKey(mapped) : `domain:${extracted.domain.toLowerCase()}`;
    const score = mapped ? scoreLead(mapped) : 40;

    const notes = [
      extracted.description ? `Description: ${extracted.description}` : "",
      extracted.emails.length > 1 ? `All emails: ${extracted.emails.join(", ")}` : "",
      extracted.phones.length > 1 ? `All phones: ${extracted.phones.join(", ")}` : "",
      `Instant capture (${extracted.provenance.provider}) in ${extracted.provenance.durationMs ?? 0}ms`,
    ]
      .filter(Boolean)
      .join("\n");

    const baseData = {
      contactName: mapped?.contactName || company,
      companyName: company,
      contactEmail: mapped?.contactEmail || extracted.emails[0] || null,
      contactPhone: mapped?.contactPhone || extracted.phones[0] || null,
      website: mapped?.website || cleanUrl,
      socialLinks: (extracted.socialLinks ?? undefined) as Prisma.InputJsonValue | undefined,
      discoveryNotes: notes,
      tags: await registerTags(["quick-capture"]),
      source: "WEB_SCRAPE" as const,
      captureMethod: "MANUAL" as const,
      leadScore: score,
      status: "NEW" as const,
      enrichment: rawItem as Prisma.InputJsonValue,
    };

    let lead;
    if (dedupeKey) {
      lead = await prisma.lead.upsert({
        where: { dedupeKey },
        update: {
          ...baseData,
          contactEmail: baseData.contactEmail || undefined,
          contactPhone: baseData.contactPhone || undefined,
        },
        create: {
          ...baseData,
          dedupeKey,
        },
      });
    } else {
      lead = await prisma.lead.create({
        data: baseData,
      });
    }

    res.json({
      success: true,
      lead,
      extracted: {
        companyName: company,
        domain: extracted.domain,
        website: cleanUrl,
        emails: extracted.emails,
        phones: extracted.phones,
        socialLinks: extracted.socialLinks,
        description: extracted.description,
        durationMs: extracted.provenance.durationMs,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * The tasks that can be run and the actor behind each. Quick capture offers
 * these when it wants a target's task corrected, or when the words could not be
 * read at all and the person names the task themselves.
 */
captureRouter.get("/tasks", async (_req, res, next) => {
  try {
    res.json({ tasks: await describeTasks() });
  } catch (err) {
    next(err);
  }
});

/**
 * Reads one value against one task without running anything, so the UI can say
 * "that is an Instagram link" while somebody is still typing.
 */
captureRouter.post("/check", async (req, res, next) => {
  try {
    const { kind, value } = z
      .object({ kind: z.enum(TASK_KINDS as [QuickActorKind, ...QuickActorKind[]]), value: z.string().max(500) })
      .parse(req.body);
    res.json(checkForTask(kind, value));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/capture/estimate — what running these targets will cost.
 *
 * The confirmation step already said what would be captured; it could not say
 * what it would cost, which is the other half of the decision when five
 * pay-per-event actors sit behind the button. Grouped exactly the way `/run`
 * groups them, so the number shown is the number billed.
 */
captureRouter.post("/estimate", async (req, res, next) => {
  try {
    const { targets } = z
      .object({
        targets: z
          .array(z.object({ kind: z.enum(TASK_KINDS as [QuickActorKind, ...QuickActorKind[]]), value: z.string().max(500) }))
          .max(50),
      })
      .parse(req.body ?? {});

    const config = await readCaptureConfig();
    const overrides = await readActorOverrides();

    const grouped = new Map<QuickActorKind, string[]>();
    for (const target of targets) {
      const checked = checkForTask(target.kind, target.value);
      if (checked.problem) continue;
      grouped.set(target.kind, [...(grouped.get(target.kind) ?? []), checked.value]);
    }

    const perTask = await Promise.all(
      [...grouped].map(async ([kind, values]) => {
        const actor = await resolveActor(kind, overrides);
        const input = actorInput(actor, values);
        const schema = await getActorSchema(actor.actorId).catch(() => null);
        const estimate = await estimateCost(actor.actorId, input, config.maxItems, schema?.properties ?? null);
        return { kind, label: actor.label, actorId: actor.actorId, count: values.length, estimate };
      }),
    );

    const priced = perTask.filter((task) => task.estimate.totalUsd != null);
    res.json({
      tasks: perTask,
      totalUsd: priced.length ? Number(priced.reduce((sum, task) => sum + (task.estimate.totalUsd ?? 0), 0).toFixed(4)) : null,
      // True when at least one actor couldn't be priced, so the total is a
      // partial figure rather than the whole bill.
      partial: priced.length !== perTask.length,
    });
  } catch (err) {
    next(err);
  }
});

const runInput = z.object({
  targets: z
    .array(
      z.object({
        kind: z.enum(TASK_KINDS as [QuickActorKind, ...QuickActorKind[]]),
        value: z.string().min(1).max(500),
      }),
    )
    .min(1)
    .max(50),
  /** Names the batch on the Leads screen. */
  label: z.string().max(120).optional(),
});

captureRouter.post("/run", async (req, res, next) => {
  try {
    const { targets, label } = runInput.parse(req.body);
    const config = await readCaptureConfig();
    const overrides = await readActorOverrides();
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");

    const started: Array<{ kind: string; runId: string; count: number }> = [];
    const failed: Array<{ kind: string; reason: string }> = [];

    // Every value is checked against the task it was given before a single run
    // starts. These actors bill per event: an Instagram handle sent to the
    // Facebook actor is money spent on nothing, and the person can only be
    // asked which task they meant while it is still free to ask.
    const grouped = new Map<QuickActorKind, string[]>();
    for (const target of targets) {
      const checked = checkForTask(target.kind, target.value);
      if (checked.problem) {
        failed.push({ kind: target.kind, reason: `${target.value} — ${checked.problem}` });
        continue;
      }
      grouped.set(target.kind, [...(grouped.get(target.kind) ?? []), checked.value]);
    }

    for (const [kind, values] of grouped) {
      const actor = await resolveActor(kind, overrides);
      try {
        // A throwaway source per paste: two people capturing at once must not
        // overwrite each other's input between the write and the run.
        const source = await prisma.scraperSource.create({
          data: {
            name: `${label ?? "Quick capture"} · ${actor.label} · ${stamp}`,
            actorId: actor.actorId,
            input: actorInput(actor, values) as object,
            preset: actor.preset,
            leadSource: actor.leadSource,
            // No date in it: a paste labelled the same way tomorrow belongs in
            // the same list as today's, and an ad-hoc source is thrown away
            // after the run so it can never pin one of its own.
            groupName: `${label ?? "Quick capture"}`,
            adhoc: true,
            enabled: true,
            scheduleEnabled: false,
            maxItems: config.maxItems,
            // Quick capture is a person asking for specific things, so the
            // score floor that filters a bulk scrape would just hide them.
            minScore: 0,
          },
        });
        const run = await runSource(source.id, "MANUAL");
        started.push({ kind, runId: run.id, count: values.length });
      } catch (err) {
        // A budget or concurrency guard doing its job is not a server error —
        // it is a sentence the person needs to read.
        failed.push({ kind, reason: (err as Error).message });
      }
    }

    if (started.length === 0 && failed.length > 0) {
      return res.status(409).json({ error: failed[0].reason, failed });
    }
    res.json({ started, failed });
  } catch (err) {
    next(err);
  }
});

// --- Find businesses: the free search on the internal engine -------------------

const pick = z.object({
  mode: z.enum(["typed", "ai", "random"]),
  value: z.string().max(120).optional(),
});
const businessSearchInput = z.object({
  business: pick,
  location: pick.extend({
    /** For an AI or random place: keep it inside this continent, or this country. */
    continent: z.enum(CONTINENTS).nullish(),
    country: z.string().max(80).nullish(),
  }),
  maxResults: z.number().int().min(5).max(60).default(20),
  readWebsites: z.boolean().default(true),
  /** Resolve the choices and say what would be searched, without running it. */
  preview: z.boolean().default(false),
  /** A preview the person already saw, so "Run" searches exactly that. */
  resolved: z.object({ business: z.string().min(1).max(80), location: z.string().min(1).max(80) }).optional(),
});

captureRouter.get("/business-search/options", async (_req, res, next) => {
  try {
    const config = await readCaptureConfig();
    const locations = config.location && !LOCATION_IDEAS.includes(config.location) ? [config.location, ...LOCATION_IDEAS] : LOCATION_IDEAS;
    const world = CONTINENTS.map((continent) => ({ continent, countries: WORLD[continent].map((c) => c.name) }));
    res.json({ businesses: BUSINESS_IDEAS, locations, homeMarket: config.location, world });
  } catch (err) {
    next(err);
  }
});

captureRouter.post("/business-search", async (req, res, next) => {
  try {
    const body = businessSearchInput.parse(req.body);
    const request = { business: body.business, location: body.location, maxResults: body.maxResults, readWebsites: body.readWebsites };
    const resolved: ResolvedSearch = body.resolved
      ? { business: body.resolved.business.trim(), location: body.resolved.location.trim(), how: { business: body.business.mode, location: body.location.mode }, why: null, notes: [] }
      : await resolveSearch(request);
    if (body.preview) return res.json({ search: resolved });
    const { run, search, maxResults } = await startBusinessSearch(request, resolved);
    res.json({ runId: run.id, status: run.status, search, maxResults });
  } catch (err) {
    if (err instanceof BusinessSearchError) return res.status(400).json({ error: err.message });
    // A budget or concurrency guard is a sentence for the person, not a 500.
    if (err instanceof Error && /paused|already running|limit|budget/i.test(err.message)) {
      return res.status(409).json({ error: err.message });
    }
    next(err);
  }
});

// --- Target markets ----------------------------------------------------------
// The ten industries and their countries, captured on the free engine. See
// services/targetMarkets.ts.

captureRouter.get("/target-markets", async (_req, res, next) => {
  try {
    const [state, counts, running] = await Promise.all([
      readMarketState(),
      marketCounts(),
      prisma.scraperRun.findMany({
        where: { status: { in: ["QUEUED", "RUNNING"] }, source: { name: { startsWith: "Target markets · " } } },
        select: { id: true, source: { select: { name: true } } },
      }),
    ]);
    res.json({
      markets: TARGET_MARKETS.map((m) => ({ ...m, cities: Object.fromEntries(m.countries.map((c) => [c, MARKET_CITIES[c] ?? []])) })),
      counts,
      settings: {
        daily: state.daily,
        dailyAt: state.dailyAt,
        dailyCountries: state.dailyCountries,
        perSearch: state.perSearch,
        readWebsites: state.readWebsites,
      },
      queue: state.queue,
      running: running.map((r) => ({ id: r.id, name: r.source.name })),
      history: state.history,
    });
  } catch (err) {
    next(err);
  }
});

const targetRunInput = z.object({
  market: z.string().min(1).max(40),
  /** A country name, "next" for the next in rotation, or "all". */
  country: z.string().min(1).max(80).default("next"),
});

/** Run now on every card at once: the next country of each market. */
captureRouter.post("/target-markets/run-all", async (_req, res, next) => {
  try {
    const queued = [];
    for (const market of TARGET_MARKETS) queued.push(...(await enqueue(market.key, "next", "MANUAL")));
    const started = await drainQueue();
    res.json({ queued, started });
  } catch (err) {
    next(err);
  }
});

captureRouter.post("/target-markets/run", async (req, res, next) => {
  try {
    const body = targetRunInput.parse(req.body);
    const queued = await enqueue(body.market, body.country, "MANUAL");
    // Start what fits now; the scheduler starts the rest as slots free up.
    const started = await drainQueue();
    res.json({ queued, started });
  } catch (err) {
    if (err instanceof TargetMarketError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

const targetSettingsInput = z.object({
  daily: z.array(z.string().max(40)).max(TARGET_MARKETS.length).optional(),
  dailyAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  dailyCountries: z.number().int().min(1).max(6).optional(),
  perSearch: z.number().int().min(5).max(60).optional(),
  readWebsites: z.boolean().optional(),
});

captureRouter.put("/target-markets/settings", async (req, res, next) => {
  try {
    const body = targetSettingsInput.parse(req.body);
    const known = new Set(TARGET_MARKETS.map((m) => m.key));
    const settings = await mutateMarketState((state) => {
      if (body.daily) state.daily = body.daily.filter((k) => known.has(k));
      if (body.dailyAt) state.dailyAt = body.dailyAt;
      if (body.dailyCountries) state.dailyCountries = body.dailyCountries;
      if (body.perSearch) state.perSearch = body.perSearch;
      if (body.readWebsites != null) state.readWebsites = body.readWebsites;
      return { state, result: { daily: state.daily, dailyAt: state.dailyAt, dailyCountries: state.dailyCountries, perSearch: state.perSearch, readWebsites: state.readWebsites } };
    });
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});

captureRouter.delete("/target-markets/queue", async (_req, res, next) => {
  try {
    res.json({ cleared: await clearQueue() });
  } catch (err) {
    next(err);
  }
});
