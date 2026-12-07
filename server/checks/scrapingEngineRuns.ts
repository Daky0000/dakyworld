/**
 * The Python-first router through a real run: `runSource` → the engine →
 * ingest → (maybe) Apify → ingest again, against a real database, a fixture
 * website on 127.0.0.1 and a fake Apify. Needs Python 3 and a database; no key.
 *
 * What it holds:
 *  - **A supported source runs on the engine** and files its leads with
 *    provider "python" and no Apify run.
 *  - **Only a technical failure is handed to Apify, and only that target.** One
 *    run carries a good site, a site that answers 403 and a port nothing
 *    listens on. Apify must be started with the dead one alone — never the
 *    walled one — and both providers' leads must be counted on the one run.
 *  - **The switch stops the fallback**: the same failures with it off start no
 *    Apify run at all and close the run as failed with the reasons.
 *  - **A run stranded by a restart is closed**, not left blocking its source.
 */
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

let bad = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  console.log(ok ? `  ok    ${label}` : `  FAIL  ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  if (!ok) bad += 1;
}

async function listen(app: express.Express): Promise<{ server: Server; base: string }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// --- A website, in three states -------------------------------------------------
const site = express();
site.get("/robots.txt", (_req, res) => res.type("text/plain").send("User-agent: *\nAllow: /\n"));
site.get("/", (_req, res) =>
  res.send(`<html><head><title>Engine Check Plumbing | Home</title></head><body>
    <a href="mailto:office@enginecheck.test">mail</a> <a href="tel:+233209999999">call</a></body></html>`),
);
site.get("/walled", (_req, res) => res.status(403).send("no"));
const fixture = await listen(site);
const good = `${fixture.base}/`;
const walled = `${fixture.base}/walled`;
// A port that was listening a moment ago and is not now: connection refused.
const deadServer = await listen(express());
const dead = `${deadServer.base}/`;
await new Promise<void>((resolve) => deadServer.server.close(() => resolve()));

// --- A fake Apify -----------------------------------------------------------------
const startedRuns: Array<{ actor: string; body: Record<string, unknown> }> = [];
const apify = express();
apify.use(express.json());
apify.get("/v2/acts/:actor", (_req, res) =>
  res.json({
    data: {
      id: "stub-actor",
      name: "stub",
      username: "stub",
      defaultRunOptions: { memoryMbytes: 1024, timeoutSecs: 300 },
      pricingInfos: [{ pricingModel: "PAY_PER_EVENT", startedAt: "2020-01-01T00:00:00.000Z", pricingPerEvent: { actorChargeEvents: {} } }],
      taggedBuilds: {},
    },
  }),
);
apify.post("/v2/acts/:actor/runs", (req, res) => {
  startedRuns.push({ actor: req.params.actor, body: req.body });
  res.json({ data: { id: `run-${startedRuns.length}`, status: "RUNNING", defaultDatasetId: "ds-1", startedAt: new Date().toISOString() } });
});
apify.get("/v2/actor-runs/:id", (req, res) =>
  res.json({ data: { id: req.params.id, status: "SUCCEEDED", defaultDatasetId: "ds-1", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() } }),
);
apify.get("/v2/datasets/:id/items", (_req, res) =>
  res.json([{ domain: "rescued.enginecheck.test", originalStartUrl: dead, emails: ["hello@rescued.enginecheck.test"], phones: [], scrapedUrls: [dead] }]),
);
apify.get("/v2/users/me/usage/monthly", (_req, res) => res.json({ data: { totalUsageCreditsUsdAfterVolumeDiscount: 0.1, usageCycle: {} } }));
apify.get("/v2/users/me", (_req, res) => res.json({ data: { id: "u1", username: "stub", plan: {} } }));
const fakeApify = await listen(apify);

process.env.APIFY_BASE_URL = `${fakeApify.base}/v2`;
process.env.APIFY_TOKEN = "stub-token";
process.env.DAKYX_ENGINE_ALLOW_LOOPBACK = "1";
process.env.DAKYX_ENGINE_DOMAIN_DELAY = "0";
process.env.SCRAPER_DEFAULT_PROVIDER = "python";
process.env.SCRAPER_APIFY_FALLBACK = "true";

const { prisma } = await import("../src/lib/prisma.js");
const { runSource, resumeInterruptedRuns } = await import("../src/services/scraperRunner.js");

const sourceIds: string[] = [];
async function makeSource(name: string, urls: string[]) {
  const source = await prisma.scraperSource.create({
    data: {
      name,
      actorId: "vdrmota/contact-info-scraper",
      input: { startUrls: urls.map((url) => ({ url })), maxRequestsPerStartUrl: 2 },
      preset: "GENERIC_CONTACT",
      leadSource: "WEB_SCRAPE",
      groupName: `Engine check ${name}`,
      adhoc: true,
      maxItems: 50,
    },
  });
  sourceIds.push(source.id);
  return source;
}

async function settle(runId: string) {
  for (let i = 0; i < 120; i += 1) {
    const run = await prisma.scraperRun.findUnique({ where: { id: runId } });
    if (run && ["SUCCEEDED", "FAILED", "ABORTED", "TIMED_OUT"].includes(run.status) && run.finishedAt) return run;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return prisma.scraperRun.findUnique({ where: { id: runId } });
}

try {
  // 1. Engine only.
  {
    const source = await makeSource("engine only", [good]);
    const started = await runSource(source.id);
    check("a contact source starts on the engine", started.provider === "python" && started.apifyRunId == null, started.provider);
    const run = await settle(started.id);
    check("and succeeds there", run?.status === "SUCCEEDED", run?.status);
    check("with its lead filed", run?.leadsCreated === 1, run?.leadsCreated);
    check("and no Apify run", startedRuns.length === 0 && run?.provider === "python" && run?.apifyRunId == null);
    check("at no Apify cost", run?.costUsd === 0, run?.costUsd);
    const lead = await prisma.lead.findFirst({ where: { scraperRunId: started.id } });
    check("the email the site publishes is on the lead", lead?.contactEmail === "office@enginecheck.test", lead?.contactEmail);
  }

  // 2. Mixed: one captured, one refused, one technical failure.
  {
    const source = await makeSource("mixed", [good, walled, dead]);
    const started = await runSource(source.id);
    const run = await settle(started.id);
    check("a mixed run finishes as succeeded", run?.status === "SUCCEEDED", { status: run?.status, error: run?.error });
    check("Apify was started once", startedRuns.length === 1, startedRuns.length);
    const handed = ((startedRuns[0]?.body.startUrls as Array<{ url: string }>) ?? []).map((entry) => entry.url);
    check("with the dead target only", handed.length === 1 && handed[0] === dead, handed);
    check("and never the site that refused us", !handed.includes(walled), handed);
    check("the run records both providers", run?.provider === "python+apify", run?.provider);
    // The good site was filed by the first scenario, so here it is a
    // duplicate; what matters is that Apify's ingest added to the engine's
    // counters instead of replacing them.
    check("both providers' rows are counted on the one run", run?.itemsFetched === 2 && run?.duplicates === 1 && run?.leadsCreated === 1, {
      items: run?.itemsFetched,
      duplicates: run?.duplicates,
      created: run?.leadsCreated,
    });
    const detail = (run?.providerDetail as Array<{ target: string; status: string; fallback: boolean }>) ?? [];
    const walledOutcome = detail.find((o) => o.target === walled);
    check("the refusal is recorded as blocked, not handed over", walledOutcome?.status === "blocked" && walledOutcome.fallback === false, walledOutcome);
    check("the fallback reason is on the run", /1 target\(s\) sent to Apify/.test(run?.fallbackReason ?? ""), run?.fallbackReason);
  }

  // 3. The switch off.
  {
    process.env.SCRAPER_APIFY_FALLBACK = "false";
    const before = startedRuns.length;
    const source = await makeSource("switch off", [walled, dead]);
    const started = await runSource(source.id);
    const run = await settle(started.id);
    check("with the fallback off no Apify run is started", startedRuns.length === before, startedRuns.length - before);
    check("and the run fails with its reasons", run?.status === "FAILED" && /2 of 2 not captured/.test(run?.error ?? ""), {
      status: run?.status,
      error: run?.error,
    });
    check("saying the switch stopped it", /switched off/.test(run?.fallbackReason ?? ""), run?.fallbackReason);
    process.env.SCRAPER_APIFY_FALLBACK = "true";
  }

  // 4. A run stranded by a restart.
  {
    const source = await makeSource("stranded", [good]);
    const stranded = await prisma.scraperRun.create({
      data: { sourceId: source.id, status: "RUNNING", provider: "python", startedAt: new Date(Date.now() - 2 * 60 * 60_000) },
    });
    await resumeInterruptedRuns();
    const after = await prisma.scraperRun.findUnique({ where: { id: stranded.id } });
    check("a stranded engine run is closed on boot", after?.status === "FAILED" && /restart/.test(after?.error ?? ""), after?.status);
  }
} finally {
  const runs = await prisma.scraperRun.findMany({ where: { sourceId: { in: sourceIds } }, select: { id: true } });
  const runIds = runs.map((run) => run.id);
  await prisma.lead.deleteMany({ where: { scraperRunId: { in: runIds } } });
  const groups = await prisma.scraperSource.findMany({ where: { id: { in: sourceIds } }, select: { leadGroupId: true } });
  await prisma.scraperRun.deleteMany({ where: { id: { in: runIds } } });
  await prisma.scraperSource.deleteMany({ where: { id: { in: sourceIds } } });
  const groupIds = groups.map((g) => g.leadGroupId).filter((id): id is string => Boolean(id));
  await prisma.leadGroup.deleteMany({ where: { id: { in: groupIds }, leads: { none: {} } } }).catch(() => null);
  await prisma.$disconnect();
  fixture.server.close();
  fakeApify.server.close();
}

console.log(bad === 0 ? "\nAll engine-run checks passed" : `\n${bad} engine-run check(s) failed`);
process.exit(bad === 0 ? 0 : 1);
