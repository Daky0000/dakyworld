import { costControlState } from "./costControl.js";
import { CapacityError } from "../lib/capacity.js";
import type { Lead, LeadSource, Prisma, ScraperRun, ScraperRunStatus, ScraperRunTrigger, ScraperSource } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import {
  ApifyError,
  abortRun,
  getActorSchema,
  getDatasetItems,
  getMonthlyUsage,
  getRun,
  runCost,
  startRun,
  type ApifyRunStatus,
  type StartRunOptions,
} from "../lib/apify.js";
import { buildDedupeKey, describeShape, mapRow, scoreLead, type NormalizedLead, type Preset } from "./leadMapping.js";
import { estimateCost, suggestedCharge } from "./captureCost.js";
import { enrolNewLeads } from "./emailSequences.js";
import { captureTokens, proxyInput, readCaptureConfig, runOptions, type CaptureConfig } from "./captureConfig.js";
import { reportRun } from "./captureNotify.js";
import { registerTags } from "./leadTags.js";
import { REJECTED_LEADS_GROUP, resolveRejectedGroup } from "./leadLists.js";
import { scrapeContactsLocally } from "./scraping/providers/localContactScraper.js";
import { apifyConfigured } from "../lib/apify.js";
import { placesApiKey, readEngineConfig, type EngineCapability, type EngineConfig, type ScrapeProvider } from "./scraping/engineConfig.js";
import {
  chooseProvider,
  narrowInput,
  runContactsJob,
  runDiscoverJob,
  engineOnly,
  stripEngineKeys,
  type EngineJobResult,
  type TargetOutcome,
} from "./scraping/providerRouter.js";

/**
 * Runs a configured Apify actor and turns its dataset into leads.
 *
 * A scrape takes minutes, so nothing here blocks an HTTP request: `runSource`
 * starts the Apify run, records it, and returns. A detached poller then waits
 * for the run and ingests the results, updating the ScraperRun row as it goes
 * — which is what the UI watches.
 *
 * What a run is allowed to cost, where it searches and whether it proxies all
 * come from the shared capture configuration (services/captureConfig.ts)
 * rather than from the source, so those can be changed once for everything.
 */

const POLL_FAST_MS = 5_000;
const POLL_SLOW_MS = 20_000;
const POLL_FAST_WINDOW_MS = 60_000;
/** How long the poller stays interested. Apify's own timeout is set alongside it. */
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const POLL_GRACE_MS = 2 * 60_000;

/** Runs this process is already polling, so a restart-resume can't double-attach. */
const polling = new Set<string>();

// --- Input templating ------------------------------------------------------

/**
 * `{{today}}`, `{{yesterday}}` and `{{date}}` inside string values of the
 * actor input, so a daily schedule can scrape "restaurants opened since
 * {{yesterday}}" without the Owner editing the JSON every morning.
 *
 * `extra` carries the market tokens — `{{location}}`, `{{country}}`,
 * `{{countryCode}}`, `{{language}}` — from the capture configuration, so
 * every source follows one answer to "where do we sell".
 */
export function applyInputTemplate(input: unknown, now = new Date(), extra: Record<string, string> = {}): unknown {
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const yesterday = new Date(now.getTime() - 24 * 60 * 60_000);
  const replacements: Record<string, string> = {
    date: iso(now),
    today: iso(now),
    yesterday: iso(yesterday),
    timestamp: now.toISOString(),
    ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key.toLowerCase(), value])),
  };

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, token: string) => replacements[token.toLowerCase()] ?? match);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };

  return walk(input);
}

/**
 * The name of the list a source fills.
 *
 * `{{date}}` and `{{month}}` still work — an Owner who genuinely wants a list
 * per day can ask for one — but nothing ships with them any more, and the
 * default is the source's own name. A dated default meant a source could never
 * add to a list, only ever open one: see `resolveGroup`. Note that once a
 * source is pinned to a list, the pin wins and the tokens stop mattering.
 */
export function renderGroupName(template: string | null, source: ScraperSource, now = new Date()): string {
  const base = template?.trim() || source.name;
  return base
    .replace(/\{\{\s*name\s*\}\}/gi, source.name)
    .replace(/\{\{\s*date\s*\}\}/gi, now.toISOString().slice(0, 10))
    .replace(/\{\{\s*month\s*\}\}/gi, now.toISOString().slice(0, 7))
    .slice(0, 120);
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\da-z]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "group"
  );
}

// --- Status mapping --------------------------------------------------------

function toRunStatus(status: ApifyRunStatus): ScraperRunStatus {
  switch (status) {
    case "READY":
      return "QUEUED";
    case "RUNNING":
    case "ABORTING":
    case "TIMING-OUT":
      return "RUNNING";
    case "SUCCEEDED":
      return "SUCCEEDED";
    case "ABORTED":
      return "ABORTED";
    case "TIMED-OUT":
      return "TIMED_OUT";
    default:
      return "FAILED";
  }
}

const TERMINAL: ApifyRunStatus[] = ["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"];

// --- Starting a run --------------------------------------------------------

export class ScrapeInProgressError extends Error {
  constructor() {
    super("This source is already running. Wait for it to finish, or stop it first.");
  }
}

/** Too many scrapes at once. Configurable under Settings → Lead capture. */
export class CaptureBusyError extends Error {
  constructor(limit: number) {
    super(
      `${limit} scrape${limit === 1 ? "" : "s"} already running, which is the limit. ` +
        `Wait for one to finish, or raise the limit under Settings → Lead capture.`,
    );
  }
}

/** The month's Apify spend has reached the ceiling set in Settings. */
export class CaptureBudgetError extends Error {
  constructor(spent: number, budget: number) {
    super(
      `This month's Apify spend ($${spent.toFixed(2)}) has reached the $${budget.toFixed(2)} budget. ` +
        `Raise it under Settings → Lead capture, or wait for the billing month to roll over.`,
    );
  }
}

/**
 * What has to be true before spending money: this source isn't already
 * running, nothing else is over-running, and the month still has budget.
 *
 * The budget check fails *open* if Apify can't be reached — a monitoring blip
 * shouldn't stop lead generation, and the run itself will fail loudly enough
 * if Apify is genuinely down.
 */
export async function assertCanRun(config: CaptureConfig, sourceId?: string, options: { apifyBudget?: boolean } = {}) {
  await reapStalledEngineRuns();
  if (sourceId) {
    const active = await prisma.scraperRun.findFirst({ where: { sourceId, status: { in: ["QUEUED", "RUNNING"] } } });
    if (active) throw new ScrapeInProgressError();
  }

  const running = await prisma.scraperRun.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
  if (running >= config.maxConcurrentRuns) throw new CaptureBusyError(config.maxConcurrentRuns);

  // The Apify budget is Apify's: a run on the internal engine spends none of
  // it, so an exhausted budget stops Apify runs and fallbacks, not the engine.
  if (options.apifyBudget !== false && config.monthlyBudgetUsd != null) {
    try {
      const usage = await getMonthlyUsage();
      if (usage.spentUsd >= config.monthlyBudgetUsd) {
        throw new CaptureBudgetError(usage.spentUsd, config.monthlyBudgetUsd);
      }
    } catch (err) {
      if (err instanceof CaptureBudgetError) throw err;
      console.warn("[scraper] Could not read Apify usage, letting the run proceed:", (err as Error).message);
    }
  }
}

/**
 * Apify enforces cost two different ways and each applies to one pricing
 * model: `maxItems` stops a pay-per-result actor at N rows, `maxTotalChargeUsd`
 * stops a pay-per-event actor at N dollars. Sending the wrong one is at best
 * ignored and at worst rejected, so the actor's own pricing decides. When the
 * pricing can't be read, `maxItems` is the safer guess — it's the older
 * parameter and the one every actor tolerates.
 *
 * A pay-per-event actor with no ceiling at all is the hole this closes. Every
 * actor the app ships is pay-per-event, `maxItems` does nothing to them, and
 * until the Owner set a per-run cap by hand there was no number at which a run
 * stopped: one search string returning thousands of places spent whatever it
 * spent. Failing that, the ceiling is now derived from what the run was
 * estimated to cost (see captureCost.suggestedCharge), so an unattended
 * overnight schedule can overspend by about a factor of two rather than
 * without limit.
 */
async function costCeiling(
  source: ScraperSource,
  config: CaptureConfig,
  input: Record<string, unknown>,
  pricingModel: string | null | undefined,
  declaredKeys: string[] | null,
): Promise<{ options: StartRunOptions; estimateUsd: number | null }> {
  const estimate = await estimateCost(source.actorId, input, source.maxItems, declaredKeys).catch(() => null);
  const estimateUsd = estimate?.totalUsd ?? null;

  if (pricingModel !== "PAY_PER_EVENT") return { options: { maxItems: source.maxItems }, estimateUsd };
  if (config.maxRunChargeUsd != null) return { options: { maxTotalChargeUsd: config.maxRunChargeUsd }, estimateUsd };
  if (!estimate) return { options: {}, estimateUsd };

  // Apify refuses a ceiling below the actor's own floor, so a cheap run gets
  // the floor rather than a rejected start.
  const ceiling = suggestedCharge(estimate, estimate.minChargeUsd);
  return { options: ceiling != null ? { maxTotalChargeUsd: ceiling } : {}, estimateUsd };
}

export async function runSource(
  sourceId: string,
  trigger: ScraperRunTrigger = "MANUAL",
  options: { provider?: ScrapeProvider | null } = {},
) {
  if (costControlState().pauseBulk) throw new CapacityError("New scraping runs are paused by the hosting budget.", 429, 3600);
  const source = await prisma.scraperSource.findUnique({ where: { id: sourceId } });
  if (!source) throw new Error("Lead source not found");

  const config = await readCaptureConfig();
  const templated = applyInputTemplate(source.input ?? {}, new Date(), captureTokens(config)) as Record<string, unknown>;

  // Which provider runs this, decided once and centrally (providerRouter.ts):
  // the internal engine first for what it can do, Apify for everything else.
  const engine = await readEngineConfig();
  const placesKey = await placesApiKey();
  const choice = chooseProvider({
    actorId: source.actorId,
    input: templated,
    engine,
    placesKey: Boolean(placesKey),
    forced: options.provider ?? null,
  });

  if (choice.provider === "python" && choice.capability) {
    await assertCanRun(config, sourceId, { apifyBudget: false });
    const run = await prisma.scraperRun.create({
      data: {
        sourceId,
        trigger,
        status: "QUEUED",
        input: templated as Prisma.InputJsonValue,
        estimateUsd: 0,
        provider: "python",
      },
    });
    await prisma.scraperSource.update({ where: { id: sourceId }, data: { lastRunAt: new Date() } });
    void runOnEngine(run.id, source, templated, config, engine, choice.capability, placesKey).catch((err) =>
      failRun(run.id, `The internal engine stopped unexpectedly: ${(err as Error).message}`, source).catch(() => null),
    );
    return run;
  }

  if (engineOnly(templated)) {
    throw new Error(`This search runs on the Python engine only, and the engine cannot take it (${choice.reason}). Check Settings → Lead capture → engine.`);
  }
  await assertCanRun(config, sourceId);
  const run = await prisma.scraperRun.create({
    data: {
      sourceId,
      trigger,
      status: "QUEUED",
      input: templated as Prisma.InputJsonValue,
      provider: "apify",
      // Why Apify, when the engine could in principle have done it.
      fallbackReason: choice.capability ? choice.reason : null,
    },
  });
  await prisma.scraperSource.update({ where: { id: sourceId }, data: { lastRunAt: new Date() } });
  return startApifyForRun(run.id, source, templated, config, { recordInput: true });
}

/**
 * Starts the Apify half of a run: the whole run, or — after the engine — only
 * the targets it was allowed to hand over. The caps go to Apify rather than
 * being applied to the dataset after the fact, so the row limit saves money
 * instead of only saving pipeline noise.
 */
async function startApifyForRun(
  runId: string,
  source: ScraperSource,
  input: Record<string, unknown>,
  config: CaptureConfig,
  options: { recordInput?: boolean; engineFoundSome?: boolean } = {},
): Promise<ScraperRun> {
  try {
    // The OS's own routing markers mean nothing to an actor.
    input = stripEngineKeys(input);
    const schema = await getActorSchema(source.actorId);
    const proxy = proxyInput(config, schema, input);
    const proxyField = proxy?.field ?? null;
    const runInput = proxy ? { ...input, [proxy.field]: proxy.value } : input;
    const { options: ceiling, estimateUsd } = await costCeiling(source, config, runInput, schema?.pricingModel, schema?.properties ?? null);
    const apifyRun = await startWithProxyFallback(source.actorId, runInput, proxyField, { ...runOptions(config), ...ceiling });
    const updated = await prisma.scraperRun.update({
      where: { id: runId },
      data: {
        apifyRunId: apifyRun.id,
        datasetId: apifyRun.defaultDatasetId,
        status: toRunStatus(apifyRun.status),
        estimateUsd,
        ...(options.recordInput ? { input: runInput as Prisma.InputJsonValue } : {}),
      },
    });
    void pollUntilDone(runId).catch((err) => console.error(`[scraper] poll failed for run ${runId}:`, err));
    return updated;
  } catch (err) {
    const message = err instanceof ApifyError ? err.message : (err as Error).message;
    const failed = await prisma.scraperRun.update({
      where: { id: runId },
      // What the engine already filed stays filed, and the run says so.
      data: options.engineFoundSome
        ? { status: "SUCCEEDED", error: `Apify could not take over the rest: ${message}`, finishedAt: new Date() }
        : { status: "FAILED", error: message, finishedAt: new Date() },
    });
    await notify(failed, source);
    return failed;
  }
}

// --- The internal engine ----------------------------------------------------

/** Engine jobs this process is running, so a stop can kill the child process. */
const engineJobs = new Map<string, AbortController>();

/** An engine run older than this cannot still be going: every call is time-boxed well inside it. */
const ENGINE_STALE_MS = 45 * 60_000;

/**
 * A deploy kills the child process with the server, and an engine run has no
 * remote job to re-attach to the way an Apify run does. Left alone it would sit
 * RUNNING for ever and, worse, block its source ("already running"). Nothing
 * was charged for it, so it is closed with a reason and can simply be run again.
 */
async function reapStalledEngineRuns(): Promise<void> {
  const stale = await prisma.scraperRun.findMany({
    where: {
      provider: "python",
      apifyRunId: null,
      status: { in: ["QUEUED", "RUNNING"] },
      startedAt: { lt: new Date(Date.now() - ENGINE_STALE_MS) },
    },
    select: { id: true },
  });
  for (const run of stale) {
    if (engineJobs.has(run.id)) continue;
    await prisma.scraperRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        error: "Interrupted by a restart before the internal engine finished. Nothing was charged; run it again.",
      },
    });
  }
}

function describeOutcomes(outcomes: TargetOutcome[]): string | null {
  const notDone = outcomes.filter((o) => o.status !== "success" && o.status !== "partial");
  if (!notDone.length) return null;
  const shown = notDone.slice(0, 5).map((o) => `${o.target}: ${o.reason ?? o.status}`);
  const more = notDone.length > shown.length ? ` (+${notDone.length - shown.length} more)` : "";
  return `${notDone.length} of ${outcomes.length} not captured — ${shown.join("; ")}${more}`;
}

async function runOnEngine(
  runId: string,
  source: ScraperSource,
  input: Record<string, unknown>,
  config: CaptureConfig,
  engine: EngineConfig,
  capability: EngineCapability,
  placesKey: string | null,
): Promise<void> {
  const controller = new AbortController();
  engineJobs.set(runId, controller);
  try {
    await prisma.scraperRun.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const job: EngineJobResult =
      capability === "contacts"
        ? await runContactsJob(input, engine, { signal: controller.signal })
        : await runDiscoverJob(input, engine, { signal: controller.signal, placesKey: placesKey ?? "", maxResults: source.maxItems });

    const current = await prisma.scraperRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!current || current.status === "ABORTED") return;

    const succeeded = job.outcomes.filter((o) => o.status === "success" || o.status === "partial").length;
    const handOver = job.outcomes.filter((o) => o.fallback).map((o) => o.target);

    // Apify takes over only what the engine was allowed to hand over, and only
    // if Apify is there and inside its budget.
    let fallbackBlocked: string | null = null;
    if (handOver.length) {
      if (engineOnly(input)) fallbackBlocked = "this search is set to run on the Python engine only";
      else if (!(await apifyConfigured().catch(() => false))) fallbackBlocked = "no Apify token is saved";
      else {
        try {
          await assertCanRun(config, undefined);
        } catch (err) {
          // The engine run itself counts as one running job; the concurrency
          // limit is about starting new work, which this is not.
          if (err instanceof CaptureBudgetError) fallbackBlocked = err.message;
        }
      }
    }
    const fallingBack = handOver.length > 0 && !fallbackBlocked;
    // A technical failure's reason first: it is the one a switch or a missing
    // token changes. A refusal's reason never changes, so it comes last.
    const firstReason =
      job.outcomes.find((o) => o.fallbackReason && o.status !== "blocked")?.fallbackReason ??
      job.outcomes.find((o) => o.fallbackReason)?.fallbackReason ??
      null;
    const fallbackReason = fallingBack
      ? `${handOver.length} target(s) sent to Apify: ${firstReason}`
      : fallbackBlocked
        ? `Apify fallback not used: ${fallbackBlocked}.`
        : firstReason;

    await prisma.scraperRun.update({
      where: { id: runId },
      data: {
        providerDetail: job.outcomes as unknown as Prisma.InputJsonValue,
        fallbackReason,
        ...(fallingBack ? { provider: "python+apify" } : {}),
      },
    });
    console.log(
      `[scraper] ${source.name}: engine ${capability} in ${job.durationMs}ms — ${succeeded}/${job.outcomes.length} target(s), ` +
        `${job.items.length} row(s)${fallingBack ? `, ${handOver.length} handed to Apify` : ""}`,
    );

    const note = describeOutcomes(job.outcomes);
    if (fallingBack) {
      await recordIngest(runId, source, job.items.slice(0, source.maxItems), { final: false });
      await startApifyForRun(runId, source, narrowInput(capability, input, handOver), config, { engineFoundSome: succeeded > 0 });
      return;
    }
    await recordIngest(runId, source, job.items.slice(0, source.maxItems), {
      final: true,
      status: succeeded > 0 || job.outcomes.length === 0 ? "SUCCEEDED" : "FAILED",
      note,
      costUsd: 0,
    });
  } finally {
    engineJobs.delete(runId);
  }
}

/**
 * Actors publish input schemas that are sometimes out of date with the build
 * that runs, so a proxy field we read as valid can still be rejected. Rather
 * than lose the run to a field we added ourselves, drop it and go again once.
 */
async function startWithProxyFallback(
  actorId: string,
  input: Record<string, unknown>,
  proxyField: string | null,
  options: StartRunOptions,
) {
  try {
    return await startRun(actorId, input, options);
  } catch (err) {
    const rejectedOurProxy =
      proxyField != null && err instanceof ApifyError && err.status === 400 && err.message.includes(proxyField);
    if (!rejectedOurProxy) throw err;

    console.warn(`[scraper] ${actorId} rejected the injected "${proxyField}" — retrying without it.`);
    const { [proxyField]: _dropped, ...rest } = input;
    return startRun(actorId, rest, options);
  }
}

export async function stopRun(runId: string) {
  const run = await prisma.scraperRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error("Run not found");
  engineJobs.get(runId)?.abort();
  if (run.apifyRunId) await abortRun(run.apifyRunId).catch(() => null);
  return prisma.scraperRun.update({
    where: { id: runId },
    data: { status: "ABORTED", finishedAt: new Date() },
  });
}

// --- Polling ---------------------------------------------------------------

async function pollUntilDone(runId: string) {
  if (polling.has(runId)) return;
  polling.add(runId);
  const startedPollingAt = Date.now();

  // Stay interested a little longer than Apify's own timeout, so a run that
  // stops on its own is read properly instead of being written off here.
  const config = await readCaptureConfig().catch(() => null);
  const patience = (config?.runTimeoutSecs ? config.runTimeoutSecs * 1000 : DEFAULT_RUN_TIMEOUT_MS) + POLL_GRACE_MS;

  try {
    for (;;) {
      const run = await prisma.scraperRun.findUnique({ where: { id: runId }, include: { source: true } });
      if (!run?.apifyRunId) return;
      if (run.status === "ABORTED") return;

      let apifyRun;
      try {
        apifyRun = await getRun(run.apifyRunId);
      } catch (err) {
        // A transient Apify blip shouldn't abandon the run — retry on the slow cadence.
        if (Date.now() - startedPollingAt > patience) {
          await failRun(runId, `Lost contact with Apify: ${(err as Error).message}`, run.source);
          return;
        }
        await sleep(POLL_SLOW_MS);
        continue;
      }

      const status = toRunStatus(apifyRun.status);
      if (status !== run.status) {
        await prisma.scraperRun.update({
          where: { id: runId },
          data: { status, datasetId: apifyRun.defaultDatasetId ?? run.datasetId },
        });
      }

      if (TERMINAL.includes(apifyRun.status)) {
        const datasetId = apifyRun.defaultDatasetId ?? run.datasetId;
        const note =
          apifyRun.status === "SUCCEEDED"
            ? null
            : (apifyRun.statusMessage ?? `Apify run ${apifyRun.status.toLowerCase().replace("-", " ")}`);

        // What it actually cost, read once the run is over and the charges are
        // final. Never allowed to fail the ingest: a missing cost is a gap in
        // the record, not a reason to lose the leads.
        const cost = await runCost(apifyRun, run.source.actorId).catch(() => null);

        // A run that timed out or was stopped has still been paid for, and its
        // dataset holds everything found up to that point. Those rows are as
        // good as any others — file them, and keep the reason alongside.
        if (datasetId) await ingestRun(runId, datasetId, run.source, note, cost?.totalUsd ?? null);
        else await failRun(runId, note ?? "Apify run finished without a dataset", run.source, cost?.totalUsd ?? null);
        return;
      }

      if (Date.now() - startedPollingAt > patience) {
        await failRun(
          runId,
          `Gave up waiting after ${Math.round(patience / 60_000)} minutes — the Apify run may still be going.`,
          run.source,
        );
        return;
      }

      await sleep(Date.now() - startedPollingAt < POLL_FAST_WINDOW_MS ? POLL_FAST_MS : POLL_SLOW_MS);
    }
  } finally {
    polling.delete(runId);
  }
}

async function failRun(runId: string, error: string, source?: ScraperSource, costUsd: number | null = null) {
  const run = await prisma.scraperRun.update({
    where: { id: runId },
    // A failed run is often a *charged* run — Apify bills for what it did
    // before it fell over — so the cost is recorded even here.
    data: { status: "FAILED", error, finishedAt: new Date(), ...(costUsd != null ? { costUsd } : {}) },
  });
  if (source) await notify(run, source);
}

/** Never lets a reporting failure change the outcome of a run. */
async function notify(run: ScraperRun, source: ScraperSource) {
  await reportRun(run, source).catch((err) => console.error("[scraper] could not send run report:", (err as Error).message));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Re-attaches to runs left mid-flight by a deploy or a crash. Without this a
 * Railway restart would strand a scrape as RUNNING forever.
 */
export async function resumeInterruptedRuns() {
  await reapStalledEngineRuns().catch((err) => console.error("[scraper] could not close stalled engine runs:", (err as Error).message));
  const runs = await prisma.scraperRun.findMany({
    where: { status: { in: ["QUEUED", "RUNNING"] }, apifyRunId: { not: null } },
    select: { id: true },
  });
  for (const run of runs) {
    void pollUntilDone(run.id).catch((err) => console.error(`[scraper] resume failed for run ${run.id}:`, err));
  }
  if (runs.length) console.log(`  → Resumed ${runs.length} in-flight scraper run(s)`);
}

// --- Ingestion -------------------------------------------------------------

/**
 * `note` is set when the run didn't finish cleanly. Its rows are still read
 * and filed — Apify has already charged for them — and the note is kept as the
 * run's error so the UI can say what went wrong beside what was salvaged.
 */
export async function ingestRun(
  runId: string,
  datasetId: string | null,
  source: ScraperSource,
  note: string | null = null,
  costUsd: number | null = null,
) {
  if (!datasetId) {
    await failRun(runId, note ?? "Apify run finished without a dataset", source, costUsd);
    return;
  }

  let items: Record<string, unknown>[];
  try {
    items = await getDatasetItems(datasetId, Math.min(source.maxItems, 1000));
  } catch (err) {
    await failRun(runId, `Could not read the results: ${(err as Error).message}`, source, costUsd);
    return;
  }

  await recordIngest(runId, source, items.slice(0, source.maxItems), { final: true, note, costUsd });
}

/**
 * Files rows against a run and, when `final`, closes it: status, report and
 * sequence enrolment. Counters are *added*, not set, because one run can be
 * filed twice — the engine's rows, then Apify's for the targets it took over —
 * and the second must not erase the first. Diagnostics are merged the same way.
 */
async function recordIngest(
  runId: string,
  source: ScraperSource,
  items: Record<string, unknown>[],
  options: { final: boolean; note?: string | null; costUsd?: number | null; status?: ScraperRunStatus },
) {
  const { diagnostics, ...stats } = await ingestItems(items, source, runId);
  const previous = await prisma.scraperRun.findUnique({ where: { id: runId }, select: { diagnostics: true } });
  const merged = mergeDiagnostics(previous?.diagnostics as RunDiagnostics | null | undefined, diagnostics);
  const note = options.note ?? null;

  const finished = await prisma.scraperRun.update({
    where: { id: runId },
    // A note on an Apify run means the status is already the one Apify
    // reported (timed out, aborted); only a clean run gets promoted to
    // SUCCEEDED. An engine run states its own status.
    data: {
      itemsFetched: { increment: stats.itemsFetched },
      leadsCreated: { increment: stats.leadsCreated },
      leadsUpdated: { increment: stats.leadsUpdated },
      duplicates: { increment: stats.duplicates },
      filtered: { increment: stats.filtered },
      diagnostics: merged as unknown as Prisma.InputJsonValue,
      ...(options.final
        ? {
            status: options.status ?? (note ? undefined : "SUCCEEDED"),
            error: note,
            finishedAt: new Date(),
            ...(options.costUsd != null ? { costUsd: options.costUsd } : {}),
          }
        : {}),
    },
  });
  console.log(
    `[scraper] ${source.name}: ${stats.itemsFetched} items → ${stats.leadsCreated} new, ` +
      `${stats.leadsUpdated} updated, ${stats.duplicates} duplicate, ${stats.filtered} filtered out` +
      (note ? ` (${note})` : ""),
  );
  if (!options.final) return;
  await notify(finished, source);

  // Anything new goes to whichever email sequences are watching for it. Only
  // leads *created* by this run carry its id — a re-scrape that merely enriches
  // an existing lead leaves `scraperRunId` where it was, so nobody is enrolled
  // twice for having been found again.
  if (finished.leadsCreated > 0) {
    const created = await prisma.lead.findMany({
      where: { scraperRunId: runId, status: { notIn: ["DISQUALIFIED", "LOST"] } },
      select: { id: true },
    });
    await enrolNewLeads(created.map((lead) => lead.id));
  }
}

function mergeDiagnostics(previous: RunDiagnostics | null | undefined, next: RunDiagnostics): RunDiagnostics {
  if (!previous || typeof previous !== "object" || !Array.isArray(previous.dropped)) return next;
  const shapes = { ...(previous.shapes ?? {}) };
  for (const [shape, count] of Object.entries(next.shapes)) shapes[shape] = (shapes[shape] ?? 0) + count;
  const dropped = previous.dropped.map((entry) => ({ ...entry }));
  for (const entry of next.dropped) {
    const same = dropped.find((d) => d.reason === entry.reason);
    if (same) same.count += entry.count;
    else dropped.push(entry);
  }
  return { shapes, dropped };
}

export interface IngestStats {
  itemsFetched: number;
  leadsCreated: number;
  leadsUpdated: number;
  duplicates: number;
  filtered: number;
  /** Why rows were dropped, and what the actor's rows were read as. */
  diagnostics: RunDiagnostics;
}

/**
 * The account of what happened to rows that never became leads.
 *
 * "40 items fetched, 0 leads" was the whole story a run could tell, and it is
 * indistinguishable between an actor that returned rubbish, a score floor set
 * too high, a batch of businesses already in the pipeline, and a mapper that
 * couldn't read the shape at all — which is what it actually was. Each reason
 * carries a sample row so the cause is visible without opening Apify.
 */
export interface RunDiagnostics {
  /** What each row was recognised as: `{ "INSTAGRAM": 12 }`. */
  shapes: Record<string, number>;
  dropped: Array<{ reason: string; count: number; sample: Record<string, unknown> | null }>;
}

function emptyDiagnostics(): RunDiagnostics {
  return { shapes: {}, dropped: [] };
}

/** Records one dropped row against its reason, keeping the first as a sample. */
function noteDrop(diagnostics: RunDiagnostics, reason: string, item: Record<string, unknown>) {
  const existing = diagnostics.dropped.find((entry) => entry.reason === reason);
  if (existing) {
    existing.count += 1;
    return;
  }
  // One sample per reason, trimmed: a dataset row can be tens of kilobytes and
  // this is stored on the run.
  const sample = Object.fromEntries(
    Object.entries(item)
      .slice(0, 12)
      .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 200) : value]),
  );
  diagnostics.dropped.push({ reason, count: 1, sample });
}

/** Shared by the runner and by the manual-import endpoint. */
export async function ingestItems(
  items: Record<string, unknown>[],
  source: ScraperSource,
  runId: string | null,
): Promise<IngestStats> {
  const stats: IngestStats = {
    itemsFetched: items.length,
    leadsCreated: 0,
    leadsUpdated: 0,
    duplicates: 0,
    filtered: 0,
    diagnostics: emptyDiagnostics(),
  };

  const groupId = items.length ? await resolveGroup(source) : null;
  let rejectedGroupId: string | null = null;
  const fieldMap = (source.fieldMap ?? null) as Record<string, string> | null;

  for (const item of items) {
    const { lead: mapped, shape, reason } = mapRow(item, { preset: source.preset as Preset, fieldMap });
    stats.diagnostics.shapes[shape] = (stats.diagnostics.shapes[shape] ?? 0) + 1;

    if (!mapped) {
      stats.filtered += 1;
      noteDrop(stats.diagnostics, reason ?? "Could not be read as a lead.", item);
      continue;
    }

    if (mapped.closed) {
      stats.filtered += 1;
      const rejectionReason = `Marked permanently or temporarily closed (read as ${describeShape(shape)}).`;
      noteDrop(stats.diagnostics, `${rejectionReason} Stored in ${REJECTED_LEADS_GROUP.name}.`, item);
      rejectedGroupId ??= await resolveRejectedGroup();
      await upsertRejectedLead(mapped, scoreLead(mapped), source, runId, rejectedGroupId, rejectionReason, item);
      continue;
    }

    let score = scoreLead(mapped);
    // If the actor found no emails or phones and dropped below the threshold,
    // run a fast local sweep on the website to rescue the lead (e.g. when an actor misses emails)
    if (score < source.minScore && (mapped.website || (item.domain as string) || (item.originalStartUrl as string))) {
      const targetUrl = (mapped.website || (item.originalStartUrl as string) || (item.domain as string)) as string;
      try {
        const local = await scrapeContactsLocally(targetUrl, { maxPages: 2, timeoutMs: 5000 });
        if (local.emails.length > 0 || local.phones.length > 0) {
          if (!mapped.contactEmail && local.emails[0]) mapped.contactEmail = local.emails[0];
          if (!mapped.contactPhone && local.phones[0]) mapped.contactPhone = local.phones[0];
          if (!mapped.companyName || mapped.companyName.toLowerCase() === targetUrl.toLowerCase()) {
            mapped.companyName = local.companyName || local.title || mapped.companyName;
          }
          if (local.socialLinks && Object.keys(local.socialLinks).length > 0) {
            mapped.socialLinks = { ...(mapped.socialLinks ?? {}), ...local.socialLinks };
          }
          score = scoreLead(mapped);
        }
      } catch {
        // Fall through to normal score check
      }
    }

    if (score < source.minScore) {
      stats.filtered += 1;
      const rejectionReason = `Scored ${score}, below this source's minimum of ${source.minScore}.`;
      noteDrop(
        stats.diagnostics,
        `${rejectionReason} Usually means no email, no phone and no website came back — stored in ${REJECTED_LEADS_GROUP.name}.`,
        item,
      );
      rejectedGroupId ??= await resolveRejectedGroup();
      await upsertRejectedLead(mapped, score, source, runId, rejectedGroupId, rejectionReason, item);
      continue;
    }

    const outcome = await upsertLead(mapped, score, source, runId, groupId, item);
    if (outcome === "created") stats.leadsCreated += 1;
    else if (outcome === "updated") {
      stats.leadsUpdated += 1;
      stats.duplicates += 1;
    } else {
      stats.duplicates += 1;
      noteDrop(stats.diagnostics, "Already in the pipeline and nothing new to add — the existing lead was left as it was.", item);
    }
  }

  return stats;
}

/**
 * The list this run's leads go into: the one this source already fills, else
 * one that already carries the name, else a new one.
 *
 * A source used to open a *new* list on every run, because every shipped
 * template ended its group name in `{{date}}` — so running the healthcare
 * capture each morning produced "Healthcare · 2026-08-24", then
 * "Healthcare · 2026-08-25", and the leads page filled with dated slivers of
 * what is really one audience. Nobody wanted a list per run: which run a lead
 * came from is `Lead.scraperRunId`, and the leads page already filters by it.
 * What people want from a list is the audience — "everyone in Accra with no
 * website" — which only exists if the same list is added to.
 *
 * Three steps, in falling order of what the Owner has actually decided:
 *
 *   1. **The list this source is pinned to.** Set on the first run, and
 *      re-pointable from the Lead capture screen. It wins even if the source
 *      or the list has since been renamed, because a renamed list is still the
 *      list somebody has been working.
 *   2. **A list already carrying this name.** How a source adopts a list made
 *      by hand, or by an earlier version of itself — including a list an
 *      import created. Adoption, not creation: the leads already in it stay,
 *      and so do its columns.
 *   3. **A new list**, only when neither of those found one.
 *
 * The pin is written back on every run rather than only on the first, so a
 * source whose list was deleted quietly re-pins to whatever it lands in next
 * instead of resolving by name forever.
 */
export async function resolveGroup(source: ScraperSource): Promise<string> {
  if (source.leadGroupId) {
    const pinned = await prisma.leadGroup.findUnique({ where: { id: source.leadGroupId }, select: { id: true } });
    if (pinned) return pinned.id;
    // The list was deleted. Fall through and resolve a fresh one rather than
    // failing the run — the leads are already scraped and paid for.
  }

  const name = renderGroupName(source.groupName, source);
  const slug = slugify(name);
  const groupId = await adoptOrCreateGroup(name, slug, source);
  await pinGroup(source.id, groupId);
  return groupId;
}

async function adoptOrCreateGroup(name: string, slug: string, source: ScraperSource): Promise<string> {
  try {
    // `update: {}` is the adoption: a list that already carries this name is
    // used as it stands, name, description, tags and columns untouched.
    const group = await prisma.leadGroup.upsert({
      where: { slug },
      update: {},
      create: { name, slug, autoCreated: true, description: `Captured by “${source.name}”` },
    });
    return group.id;
  } catch (err) {
    // Two sources scheduled at the same minute can reach the same batch name
    // at once; upsert isn't atomic against that. Whoever lost just reads it.
    if (isUniqueViolation(err)) {
      const existing = await prisma.leadGroup.findUnique({ where: { slug } });
      if (existing) return existing.id;
    }
    throw err;
  }
}

/**
 * Remembers the list, so the next run adds to it rather than resolving again.
 *
 * Never allowed to fail a run. The leads are already written by the time this
 * matters, and a source that fails to remember its list is a source that opens
 * a second one next time — annoying, not lost work.
 */
async function pinGroup(sourceId: string, groupId: string): Promise<void> {
  try {
    await prisma.scraperSource.update({ where: { id: sourceId }, data: { leadGroupId: groupId } });
  } catch {
    /* An ad-hoc source deleted mid-run; the leads are still filed correctly. */
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

type UpsertOutcome = "created" | "updated" | "unchanged";

async function upsertLead(
  mapped: NormalizedLead,
  score: number,
  source: ScraperSource,
  runId: string | null,
  groupId: string | null,
  raw: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const dedupeKey = buildDedupeKey(mapped);
  const status = source.autoQualify && score >= source.qualifyScore ? "QUALIFYING" : "NEW";

  const base = {
    contactName: mapped.contactName,
    contactEmail: mapped.contactEmail,
    contactPhone: mapped.contactPhone,
    companyName: mapped.companyName,
    website: mapped.website,
    address: mapped.address,
    city: mapped.city,
    region: mapped.region,
    country: mapped.country,
    category: mapped.category,
    rating: mapped.rating,
    reviewsCount: mapped.reviewsCount,
    latitude: mapped.latitude,
    longitude: mapped.longitude,
    socialLinks: (mapped.socialLinks ?? undefined) as Prisma.InputJsonValue | undefined,
    externalId: mapped.externalId,
    discoveryNotes: mapped.discoveryNotes,
    tags: await registerTags(mapped.tags),
    enrichment: raw as Prisma.InputJsonValue,
    source: source.leadSource as LeadSource,
    captureMethod: "APIFY" as const,
    leadScore: score,
    scraperSourceId: source.id,
    scraperRunId: runId,
    groupId,
  };

  if (!dedupeKey) {
    await prisma.lead.create({ data: { ...base, status, dedupeKey: null } });
    return "created";
  }

  let existing = await prisma.lead.findUnique({ where: { dedupeKey } });
  if (!existing) {
    try {
      await prisma.lead.create({ data: { ...base, status, dedupeKey } });
      return "created";
    } catch (err) {
      // Another run created the same business between the read and the write.
      // Fall through and enrich it rather than failing the whole ingest.
      if (!isUniqueViolation(err)) throw err;
      existing = await prisma.lead.findUnique({ where: { dedupeKey } });
      if (!existing) throw err;
    }
  }

  // A lead already being worked belongs to whoever is working it. Re-scraping
  // may only fill blanks and refresh public facts — never overwrite an edit,
  // and never drag a QUALIFIED lead back to NEW.
  const enrichment: Prisma.LeadUncheckedUpdateInput = {
    contactEmail: existing.contactEmail ?? mapped.contactEmail,
    contactPhone: existing.contactPhone ?? mapped.contactPhone,
    companyName: existing.companyName ?? mapped.companyName,
    website: existing.website ?? mapped.website,
    address: existing.address ?? mapped.address,
    city: existing.city ?? mapped.city,
    region: existing.region ?? mapped.region,
    country: existing.country ?? mapped.country,
    category: existing.category ?? mapped.category,
    latitude: existing.latitude ?? mapped.latitude,
    longitude: existing.longitude ?? mapped.longitude,
    externalId: existing.externalId ?? mapped.externalId,
    discoveryNotes: existing.discoveryNotes ?? mapped.discoveryNotes,
    // Ratings and review counts move on their own; the newest reading wins.
    rating: mapped.rating ?? existing.rating,
    reviewsCount: mapped.reviewsCount ?? existing.reviewsCount,
    socialLinks: (mapped.socialLinks ?? existing.socialLinks ?? undefined) as Prisma.InputJsonValue | undefined,
    enrichment: raw as Prisma.InputJsonValue,
    tags: Array.from(new Set([...existing.tags, ...(await registerTags(mapped.tags))])),
    leadScore: Math.max(existing.leadScore, score),
    scraperSourceId: existing.scraperSourceId ?? source.id,
    groupId: existing.groupId ?? groupId,
  };

  const changed = didEnrich(existing, mapped);
  await prisma.lead.update({ where: { id: existing.id }, data: enrichment });
  return changed ? "updated" : "unchanged";
}

/**
 * Stores a lead rejected during Apify capture in the dedicated "Rejected leads"
 * category (`status: DISQUALIFIED`) instead of discarding it.
 *
 * If the business already exists in the pipeline as an active lead, we never
 * demote it or move it out of its working list.
 */
async function upsertRejectedLead(
  mapped: NormalizedLead,
  score: number,
  source: ScraperSource,
  runId: string | null,
  rejectedGroupId: string,
  rejectionReason: string,
  raw: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const dedupeKey = buildDedupeKey(mapped);
  const tags = await registerTags([...mapped.tags, REJECTED_LEADS_GROUP.tag]);

  const base = {
    contactName: mapped.contactName,
    contactEmail: mapped.contactEmail,
    contactPhone: mapped.contactPhone,
    companyName: mapped.companyName,
    website: mapped.website,
    address: mapped.address,
    city: mapped.city,
    region: mapped.region,
    country: mapped.country,
    category: mapped.category,
    rating: mapped.rating,
    reviewsCount: mapped.reviewsCount,
    latitude: mapped.latitude,
    longitude: mapped.longitude,
    socialLinks: (mapped.socialLinks ?? undefined) as Prisma.InputJsonValue | undefined,
    externalId: mapped.externalId,
    discoveryNotes: mapped.discoveryNotes,
    tags,
    enrichment: raw as Prisma.InputJsonValue,
    source: source.leadSource as LeadSource,
    captureMethod: "APIFY" as const,
    leadScore: score,
    scraperSourceId: source.id,
    scraperRunId: runId,
    groupId: rejectedGroupId,
    status: "DISQUALIFIED" as const,
    winLossReason: rejectionReason,
  };

  if (!dedupeKey) {
    await prisma.lead.create({ data: { ...base, dedupeKey: null } });
    return "created";
  }

  let existing = await prisma.lead.findUnique({ where: { dedupeKey } });
  if (!existing) {
    try {
      await prisma.lead.create({ data: { ...base, dedupeKey } });
      return "created";
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      existing = await prisma.lead.findUnique({ where: { dedupeKey } });
      if (!existing) throw err;
    }
  }

  // Never demote an existing active lead — leave its status and list untouched.
  if (existing.status !== "DISQUALIFIED") return "unchanged";

  const enrichment: Prisma.LeadUncheckedUpdateInput = {
    contactEmail: existing.contactEmail ?? mapped.contactEmail,
    contactPhone: existing.contactPhone ?? mapped.contactPhone,
    companyName: existing.companyName ?? mapped.companyName,
    website: existing.website ?? mapped.website,
    address: existing.address ?? mapped.address,
    city: existing.city ?? mapped.city,
    region: existing.region ?? mapped.region,
    country: existing.country ?? mapped.country,
    category: existing.category ?? mapped.category,
    latitude: existing.latitude ?? mapped.latitude,
    longitude: existing.longitude ?? mapped.longitude,
    externalId: existing.externalId ?? mapped.externalId,
    discoveryNotes: existing.discoveryNotes ?? mapped.discoveryNotes,
    rating: mapped.rating ?? existing.rating,
    reviewsCount: mapped.reviewsCount ?? existing.reviewsCount,
    socialLinks: (mapped.socialLinks ?? existing.socialLinks ?? undefined) as Prisma.InputJsonValue | undefined,
    enrichment: raw as Prisma.InputJsonValue,
    tags: Array.from(new Set([...existing.tags, ...tags])),
    leadScore: Math.max(existing.leadScore, score),
    scraperSourceId: existing.scraperSourceId ?? source.id,
    groupId: existing.groupId ?? rejectedGroupId,
    winLossReason: existing.winLossReason ?? rejectionReason,
  };

  const changed = didEnrich(existing, mapped);
  await prisma.lead.update({ where: { id: existing.id }, data: enrichment });
  return changed ? "updated" : "unchanged";
}

// --- Housekeeping ----------------------------------------------------------

/**
 * Drops run history past the configured retention window. Captured leads are
 * untouched — the foreign key is nullable, so a lead outlives the record of
 * the scrape that found it. A retention of 0 keeps everything for ever.
 */
export async function pruneRunHistory(retentionDays: number, now = new Date()): Promise<number> {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60_000);
  const { count } = await prisma.scraperRun.deleteMany({
    where: { startedAt: { lt: cutoff }, status: { notIn: ["QUEUED", "RUNNING"] } },
  });
  if (count) console.log(`[scraper] Pruned ${count} run record(s) older than ${retentionDays} days`);
  return count;
}

/** Did this re-scrape actually add anything the Owner didn't already have? */
function didEnrich(existing: Lead, mapped: NormalizedLead): boolean {
  const filled = (["contactEmail", "contactPhone", "website", "address", "city", "category"] as const).some(
    (field) => !existing[field] && mapped[field],
  );
  const reviewsMoved = mapped.reviewsCount != null && mapped.reviewsCount !== existing.reviewsCount;
  return filled || reviewsMoved;
}
