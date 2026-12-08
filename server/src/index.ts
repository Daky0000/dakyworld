import "./instrument.js"; // first, so error tracking is running before anything it should see
import { logEngineHealth } from "./services/scraping/pythonEngine.js";
import { placesApiKey } from "./services/scraping/engineConfig.js";
import { startGeoDatabaseMonitor, reloadCityDatabase } from "./lib/geoCity.js";
import { installShutdown } from "./lib/shutdown.js";
import { legacyPublishedAsset } from "./services/publishedAssets.js";
import { capacity } from "./lib/capacity.js";
import { requestCacheContext } from "./lib/requestCache.js";
import { startBackgroundRuntime } from "./services/backgroundRuntime.js";
import { isDown, startWorkerWatch, workerStatus } from "./services/workerWatch.js";
import { operationsRouter } from "./routes/operations.js";
import { requestAdmission } from "./middleware/requestAdmission.js";
import { startLocalInvalidations, invalidateAfterWrite } from "./services/cacheInvalidation.js";
import { measureRequests, performanceSnapshot } from "./middleware/performance.js";
import "dotenv/config";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { oauthRouter, partnerRouter } from "./routes/partner.js";
import { attachUser, bootstrapOwner, requireAuth, scopeExternal, DEV_NO_AUTH, DEV_NO_AUTH_REFUSED } from "./middleware/auth.js";
import { DEV_MODE, DEV_MODE_REFUSED } from "./services/tools/devMode.js";
import { ensureStarterRoles, ensureSystemRoles } from "./lib/accessRoles.js";
import { productsRouter, publicProductsRouter } from "./routes/products.js";
import { commerceRouter } from "./routes/commerce.js";
import { ensureProducts } from "./services/products.js";
import { authRouter } from "./routes/auth.js";
import { clientsRouter } from "./routes/clients.js";
import { leadsRouter } from "./routes/leads.js";
import { importsRouter } from "./routes/imports.js";
import { proposalsRouter } from "./routes/proposals.js";
import { projectsRouter } from "./routes/projects.js";
import { invoicesRouter } from "./routes/invoices.js";
import { carePlansRouter } from "./routes/carePlans.js";
import { emailsRouter, unsubscribeRouter } from "./routes/emails.js";
import { inboxRouter } from "./routes/inbox.js";
import { hubtelWebhook, paystackWebhook, stripeWebhook } from "./routes/paymentWebhooks.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { slackRouter } from "./routes/slack.js";
import { messagingRouter } from "./routes/messaging.js";
import { messagesRouter } from "./routes/messages.js";
import { usersRouter } from "./routes/users.js";
import { accessRouter } from "./routes/access.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { scrapersRouter } from "./routes/scrapers.js";
import { huntsRouter } from "./routes/hunts.js";
import { agentsRouter } from "./routes/agents.js";
import { rehearsalsRouter } from "./routes/rehearsals.js";
import { captureRouter } from "./routes/capture.js";
import { toolsRouter } from "./routes/tools.js";
import { costsRouter } from "./routes/costs.js";
import { agentRequestsRouter } from "./routes/agentRequests.js";
import { siteClonerRouter } from "./routes/siteCloner.js";
import { approvalsRouter } from "./routes/approvals.js";
import { slackHealth } from "./services/slackHealth.js";
import { screenshotActorReady } from "./services/apifyScreenshot.js";
import { deployScreenshotActorIfMissing } from "./services/screenshotActorDeploy.js";
import { readCaptureConfig, seedCaptureBudget } from "./services/captureConfig.js";
import { apifyConfigured } from "./lib/apify.js";
import { countPending } from "./services/approvals.js";
import { contextRouter } from "./routes/context.js";
import { mcpRouter } from "./routes/mcp.js";
import { websiteRouter } from "./routes/website.js";
import { registerWebsiteFreelancerWorkspaceRoutes } from "./services/websiteFreelancerWorkspace.js";
import { registerPublicReviewRoutes } from "./services/websiteReviewLinks.js";
import { apiRateLimit, forceHttps, isTrustedOrigin, publicReviewRateLimit, refuseForeignWrites, securityHeaders, webhookRateLimit } from "./middleware/security.js";
import { allowedRepos, bareEntries } from "./lib/github.js";
import { settingsRouter } from "./routes/settings.js";
import { prisma } from "./lib/prisma.js";
import { ensureStandingWork } from "./services/agents/standingWork.js";
import { SETTING } from "./lib/settings.js";
import { pruneFreeLadders } from "./lib/models/call.js";
import { demosRouter, demoPagesRouter } from "./routes/demos.js";
import { websitePagesRouter } from "./routes/websitePages.js";
import { auditsRouter } from "./routes/audits.js";
import { conceptsRouter } from "./routes/concepts.js";
import { startScheduler } from "./services/scheduler.js";
import { githubCallbackSignedOut, githubWebhookHandler } from "./services/githubAppRoutes.js";
import { ensureBuiltinTemplates } from "./services/emailTemplates.js";
import { ensureTheses } from "./services/hunt/theses.js";
import { agentMode, ensureOrchestrator } from "./services/agents/orchestrator.js";
import { AGENT_SEEDS, COMMISSIONED_AUTONOMY, activateWorkforce, applyColdEmailPlaybook, applyOutreachDoctrine, commissionWorkforce, ensureAgents, narrowSeededAgents, reconcileSeedToolkits, refreshUneditedSeedPrompts, surplusToolkits } from "./services/agentRegistry.js";
import { backfillTaskCosts, drainRunningTasks } from "./services/agents/runner.js";
import { backfillTags } from "./services/leadTags.js";
import { startWatcher, stopWatcher } from "./services/mailbox/watcher.js";
import { WebsiteError } from "./services/website/site.js";
import { ensureDakyworldSite } from "./services/website/ensureSite.js";
import { ensureWebsiteTierUsersAndPlans } from "./services/websiteTierPlans.js";
import { publicSiteHosting } from "./services/websiteHosting.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { appSurface, editorPublicSurfaceGate } from "./middleware/appSurface.js";
import { installCrashReporting } from "./services/opsAlert.js";

// An uncaught error still ends the process, as it always has, so Railway
// restarts it; the difference is that the Owner is now told. See opsAlert.ts.
installCrashReporting("API");

const app = express();
const surface = appSurface();
if (capacity.role === "worker") throw new Error("Use npm run start:worker for SERVICE_ROLE=worker");
const PORT = Number(process.env.PORT ?? 4000);

// The built React client, served by this same process in production so the
// UI and the API share one origin (and one Railway service, one domain).
// Empty during local development, where Vite serves the client on :5173.
//
// The client lives under server/ because Railway's Root Directory for this
// service is `server`, which is the whole build context — a sibling folder at
// the repo root is simply not present at build time. From server/dist/ that
// makes the built client ../client/dist.
const CLIENT_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/dist");
const hasBuiltClient = existsSync(path.join(CLIENT_DIST, "index.html"));

// Configure the verified proxy chain before deployment. Express uses this for
// visitor IPs, secure-request detection, and per-IP rate limiting.
// Direct connections are the safe default when no chain has been verified.
const proxySetting = process.env.TRUSTED_PROXY_CIDRS?.trim();
const proxyHops = process.env.TRUSTED_PROXY_HOPS?.trim();
if (proxyHops && !/^[1-8]$/.test(proxyHops)) throw new Error("TRUSTED_PROXY_HOPS must be between 1 and 8");
app.set("trust proxy", proxySetting ? proxySetting.split(",").map(value => value.trim()) : proxyHops ? Number(proxyHops) : false);
app.disable("x-powered-by");

app.use(measureRequests);
app.use(requestCacheContext);
app.use(forceHttps);
app.use("/api", (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
app.use(invalidateAfterWrite);

app.use(cors({
  origin(origin, callback) {
    callback(null, !origin || isTrustedOrigin(origin));
  },
  credentials: true,
  exposedHeaders: ["X-Next-Cursor"],
}));

// Hosted customer websites, ahead of everything else this app does.
//
// Ahead of `securityHeaders` on purpose. Those headers are written for the OS:
// a content policy naming this app's own sources, `X-Frame-Options: DENY`, and
// `X-Robots-Tag: noindex` because none of the office belongs in a search index.
// Applying them to a customer's marketing website would break its scripts,
// stop it being embedded anywhere, and — worst of the three — ask Google not
// to index the website they are paying us to host. It answers only for a
// hostname that belongs to a hosted site; everything else falls straight
// through to the app below.
app.use(publicSiteHosting());

app.use(securityHeaders);
app.use((req, res, next) => { res.set("X-DakyX-Surface", appSurface(req)); next(); });
// Enforce the product boundary before public webhooks or authenticated routers.
app.use(editorPublicSurfaceGate);

// Stripe webhook needs the raw request body for signature verification, so
// it's mounted before the global express.json() parser below.
app.post("/api/webhooks/stripe", webhookRateLimit, express.raw({ type: "application/json", limit: "256kb" }), stripeWebhook);

// Paystack and Hubtel, above the generic handler below because each verifies
// its own way — Paystack signs with HMAC-SHA512 over the raw body keyed by the
// secret key, and Hubtel signs nothing at all — and neither fits the shared
// secret the generic route uses. Registered as exact paths so they win over
// `/api/webhooks/:source`, which would otherwise swallow both.
// GitHub signs every delivery over the raw bytes, so this is mounted with the
// raw parser for the same reason Stripe's is. The signature is the whole of the
// authentication — GitHub is not a logged-in user — so it sits outside the
// session middleware and an unsigned delivery is dropped without being read.
app.post("/api/github/webhook", webhookRateLimit, express.raw({ type: "*/*", limit: "1mb" }), githubWebhookHandler());
app.post("/api/webhooks/paystack", webhookRateLimit, express.raw({ type: "*/*", limit: "256kb" }), paystackWebhook);
app.post("/api/webhooks/hubtel", webhookRateLimit, express.raw({ type: "*/*", limit: "256kb" }), hubtelWebhook);

// Everything that isn't Stripe comes in here, and for the same reason it sits
// above the JSON parser: the signature covers the exact bytes that were sent,
// so the body has to arrive raw. Public by design — a contact form on a static
// site cannot log in. routes/webhooks.ts explains what guards it instead.
app.use("/api/webhooks", webhookRateLimit, express.raw({ type: "*/*", limit: "256kb" }), webhooksRouter);

// Slack pressing a button, and the /dakyworld slash command. Above the JSON
// parser for the same reason as the two routes above it — Slack signs the
// exact bytes it sent, and a parsed-and-restringified body is not those bytes.
// Public, because Slack cannot log in; what guards it is the signing secret,
// and with none configured it refuses everything. See routes/slack.ts.
app.use("/api/slack", webhookRateLimit, express.raw({ type: "*/*", limit: "128kb" }), slackRouter);

// Replies on WhatsApp and SMS, and the delivery receipts for both. Above the
// JSON parser for the third time on this page and for the same reason: Meta
// signs the exact bytes it sent. Public, because neither Meta nor Hubtel can
// log in — what guards each is in routes/messaging.ts, and it matters more
// here than on the generic webhook route, because an unverified inbound would
// open a 24-hour free-form window or opt a live prospect out.
app.use("/api/messaging", webhookRateLimit, express.raw({ type: "*/*", limit: "128kb" }), messagingRouter);

// A prospect's demo page, to whoever holds the link. Mounted here for two
// reasons: it is public — the whole point is that it can be opened from an
// email — and it has to come before the SPA catch-all below, which would
// otherwise answer /demos/<slug> with the React app.
//
// `/demos` on its own has no route here and falls through to the app, which is
// deliberate: the individual pages are unlisted-but-public, and the list of
// every business DakyXTech is pitching to stays behind the login.
app.use("/demos", demoPagesRouter);
app.use("/proposals", demoPagesRouter);
app.use("/proposal", demoPagesRouter);
app.use("/website", websitePagesRouter);

const publicReviewRouter = express.Router();
publicReviewRouter.use(express.json());
registerPublicReviewRoutes(publicReviewRouter);
app.use("/api/public/review", publicReviewRateLimit);
app.use("/api/public", publicReviewRouter);

app.get("/assets/dw/:filename", legacyPublishedAsset);

// The client is served ahead of the auth middleware below: attachUser does a
// database round trip per request, and static assets have no business paying
// for one. The "/api/" guard keeps API routes falling through to their routers.
if (hasBuiltClient) {
  // Hashed asset filenames are safe to cache hard; index.html must not be,
  // or browsers keep serving the previous deploy's asset references.
  // express.static skips dot-folders, which is right for everything except the
  // one file a security researcher is told to look for.
  app.get("/.well-known/security.txt", (_req, res) => {
    res.type("text/plain").sendFile(path.join(CLIENT_DIST, ".well-known", "security.txt"), { headers: { "Cache-Control": "no-cache" } });
  });
  app.use(express.static(CLIENT_DIST, { index: false, maxAge: 0, setHeaders(res, file) {
    res.setHeader("Cache-Control", /[-.][A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|jpg|webp|svg)$/.test(file) ? "public, max-age=31536000, immutable" : "no-cache");
  } }));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    // A request for a file that is not here is a 404, not the app. No screen's
    // address has an extension, and answering /sitemap.xml or /wp-login.php
    // with the sign-in page and a 200 told crawlers and scanners it existed.
    if (path.extname(req.path)) return res.status(404).type("text/plain").send("Not found");
    res.sendFile(path.join(CLIENT_DIST, "index.html"), { headers: { "Cache-Control": "no-cache" } });
  });
}

// A spreadsheet, a logo and an email attachment all arrive base64-encoded
// inside the JSON body, so those routes need a far bigger ceiling than the
// rest of the API. Each mounts its own parser inside its router, behind
// requireAuth and a role check, so an anonymous request can't push 28 MB at
// us — which means the global parser has to leave those paths alone rather
// than rejecting them at 100 kB first.
const UPLOAD_PATHS = ["/api/website/sites", "/api/imports", "/api/settings/system/brand", "/api/emails/attachments", "/api/demos"];
const jsonParser = express.json();
app.use((req, res, next) =>
  UPLOAD_PATHS.some((prefix) => req.path.startsWith(prefix)) ? next() : jsonParser(req, res, next),
);

// Public: Railway's healthcheck runs before anyone has logged in.
app.get("/api/health", (_req, res) => res.json({ ok: true, time: new Date().toISOString() }));

/**
 * Readiness, for an uptime monitor to watch.
 *
 * `/api/health` answers as long as the process is alive, which is the wrong
 * question: the process is alive in exactly the outage where the database has
 * gone and every page is broken. This one asks the database a question and
 * fails with a 503 when it cannot answer, so an external monitor pointed here
 * finds out before a customer does. It says nothing about versions, hosts or
 * configuration — it is a public URL.
 */
app.get("/api/ready", async (_req, res) => {
  const started = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, database: "up", ms: Date.now() - started });
  } catch (error) {
    console.error("[ready] database unreachable:", (error as Error).message);
    res.status(503).json({ ok: false, database: "down", ms: Date.now() - started });
  }
});

/**
 * The worker's pulse, for the same monitor. The worker has no public address
 * of its own, and `/api/ready` stays green while it is dead — which is exactly
 * how a five-hour crash loop went unseen. Up or down and how long it has been
 * quiet, nothing else.
 */
app.get("/api/ready/worker", async (_req, res) => {
  try {
    const status = await workerStatus();
    const silentSeconds = status.silentMs === null ? null : Math.round(status.silentMs / 1000);
    res.status(isDown(status) ? 503 : 200).json({ ok: !isDown(status), silentSeconds });
  } catch {
    res.status(503).json({ ok: false, silentSeconds: null });
  }
});

// Also public, and deliberately so: an unsubscribe link that needs a login is
// not an unsubscribe link. Every cold email this app sends carries one.
app.use("/api/emails", unsubscribeRouter);

// Public, and it has to be: dakyx.com reads its own prices from here on
// every page load of a pricing block, and a price behind a login is a price
// somebody has to retype into the website by hand. Nothing here is secret —
// it is the number printed on a public page. Above `attachUser`, so it cannot
// see a session even if a browser sent one.
app.use("/api/public", publicProductsRouter);

// A ceiling on everything under /api. Above attachUser on purpose: a request
// that is going to be refused should be refused before it costs a database
// round trip.
app.use("/api", apiRateLimit);
app.use("/api", requestAdmission);
// Below the public routes and webhooks (other sites post to those on purpose),
// above the session: a write a browser sent from someone else's page never
// reaches a route that would act on the signed-in user's cookie.
app.use("/api", refuseForeignWrites);

// Resolves the session cookie but never rejects — /api/auth/login has to stay
// reachable without one. requireAuth below is what actually closes the door.
app.use(attachUser);
// GitHub sends the browser back after an install, sometimes to somebody not
// signed in here; they get a page saying what happened instead of a 401.
app.get("/api/website/github/callback", githubCallbackSignedOut());
app.use("/api/auth/oauth", oauthRouter);
app.use("/api/partner", partnerRouter);
app.use("/api/auth", authRouter);
app.use("/api", requireAuth);
// Signed in is not the same as "belongs in here" — see scopeExternal.
app.use("/api", scopeExternal);
app.get("/api/operations/performance", (req, res) => {
  if (!req.dbUser?.accessRole?.superAdmin) return res.status(403).json({ error: "Owner access required." });
  res.json(performanceSnapshot());
});
app.use("/api/operations", operationsRouter);

app.use("/api/products", productsRouter);
app.use("/api/commerce", commerceRouter);
app.use("/api/clients", clientsRouter);
app.use("/api/leads", leadsRouter);
app.use("/api/imports", importsRouter);
app.use("/api/proposals", proposalsRouter);
app.use("/api/projects", projectsRouter);
app.use("/api/invoices", invoicesRouter);
app.use("/api/care-plans", carePlansRouter);
app.use("/api/emails", emailsRouter);
// The other half of the door. Beside the outbox rather than inside it — see routes/inbox.ts.
app.use("/api/inbox", inboxRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/users", usersRouter);
app.use("/api/access", accessRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/scrapers", scrapersRouter);
app.use("/api/hunts", huntsRouter);
app.use("/api/agents", agentsRouter);
// One workflow, one real website, nothing able to leave the building. Beside
// the workforce rather than inside it: it is about all of them at once.
app.use("/api/rehearsals", rehearsalsRouter);
app.use("/api/capture", captureRouter);
app.use("/api/demos", demosRouter);
app.use("/api/audits", auditsRouter);
app.use("/api/concepts", conceptsRouter);
app.use("/api/tools", toolsRouter);
app.use("/api/costs", costsRouter);
app.use("/api/agent-requests", agentRequestsRouter);
app.use("/api/approvals", approvalsRouter);
app.use("/api/context", contextRouter);
app.use("/api/mcp", mcpRouter);
// The client-facing websites this system publishes. Beside the delivery
// modules rather than under Settings: editing a page is somebody's daily work,
// not a configuration screen.
// Owner-only Website cloner; ahead of the website router so none of its routes shadow it.
app.use("/api/website/cloner", siteClonerRouter);
app.use("/api/website", websiteRouter);
const freelancerWorkspaceRouter = Router();
registerWebsiteFreelancerWorkspaceRoutes(freelancerWorkspaceRouter);
app.use("/api", freelancerWorkspaceRouter);
app.use("/api/settings", settingsRouter);

if (!hasBuiltClient) {
  // No client build present (local API-only run) — show what's running.
  app.get("/", (_req, res) => {
    res.type("html").send(`<!doctype html>
<html><head><meta charset="utf-8"><title>DakyXTech OS API</title><link rel="icon" href="/brand/favicon-32.png" sizes="32x32" type="image/png">
<style>body{font-family:Outfit,"Segoe UI",system-ui,sans-serif;background:#091833;color:#FFFFFF;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{border:1px solid rgba(255,255,255,.10);padding:2.5rem 3rem;text-align:center}
h1{font-size:1.1rem;letter-spacing:.08em;text-transform:uppercase;margin:0 0 .5rem}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#8FB2FF;margin-right:8px}
a{color:#8FB2FF;text-decoration:none}</style></head>
<body><div class="card"><img src="/brand/lockup-on-dark.png" alt="DakyXTech" style="height:40px;display:block;margin:0 auto 1.25rem"><h1><span class="dot"></span>OS API — Running</h1>
<p><a href="/api/health">/api/health</a></p></div></body></html>`);
  });
}

// Central error handler. See middleware/errorHandler.ts.
app.use(errorHandler);

// Runs before the port opens, so the first request can't beat the Owner into
// existence. A failure here shouldn't take the whole API down — the rest of
// the app works, and the cause is on stdout.
// Roles first, and strictly first: `bootstrapOwner` pins the Owner account to
// the Owner *role*, and every permission check reads a role off the user row.
// A boot that opened the port before this would answer the first few requests
// as though nobody had any access at all — which fails closed, but reads to
// whoever is holding the browser as a system that has forgotten them.
ensureSystemRoles()
  .then(() => ensureStarterRoles())
  .catch((err) => console.error("Role seed failed:", err))
  .then(() => bootstrapOwner())
  .catch((err) => console.error("Owner bootstrap failed:", err))
  .finally(async () => {
    if (process.env.GEOIP_CITY_ENABLED === "true") await reloadCityDatabase();
    startGeoDatabaseMonitor();
    let stopLocalInvalidations: (() => void) | undefined;
    let stopBackground: (() => void | Promise<void>) | undefined;
    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`DakyXTech OS API listening on http://0.0.0.0:${PORT}`);
      console.log(hasBuiltClient ? "  → Serving the built client from client/dist" : "  → No client build found — API only");
      // Daily lead capture, monthly billing, and outbound email. Harmless with
      // nothing configured: it finds nothing due and goes back to sleep.
      stopLocalInvalidations = startLocalInvalidations();
      stopBackground = startBackgroundRuntime();
      // A split API watches the worker it no longer contains.
      if (capacity.role === "api") startWorkerWatch();
      // The letters that ship with the app, copied in once so they can be
      // edited. Failing here must not take the API down.
      void ensureBuiltinTemplates().catch((err) => console.error("Template seed failed:", err));
      // The product catalogue. Creates what is missing and never overwrites a
      // price — a seeder that reinstated the shipped number on every deploy
      // would quietly undo a commercial decision. See services/products.ts.
      void ensureProducts().catch((err) => console.error("Product seed failed:", err));
      // The company's own website, so the editor opens onto something. Pages are
      // discovered rather than seeded — see services/website/ensureSite.ts.
      void ensureDakyworldSite()
        .then((created) => created && console.log("  → Added dakyx.com to the website editor"))
        .then(() => ensureWebsiteTierUsersAndPlans())
        .then((seeded) => console.log(`  → Website tiers ready (${seeded.users.map((u) => `${u.email} [${u.priceDisplay}]`).join(", ")})`))
        .catch((err) => console.error("Website seed failed:", err));
      void import("./services/websiteManagement.js").then(({ adoptHostedAddresses }) => adoptHostedAddresses()).catch((err) => console.error("Hosted address fix-up failed:", err));
      // A writable-repository entry that names no owner used to match any
      // repository with that name, belonging to anybody. It now matches
      // nothing, which is right and is also silent: a site that published fine
      // yesterday would refuse today, at the moment somebody pressed Publish,
      // with the reason two screens away. Said here instead.
      void allowedRepos()
        .then((allowed) => {
          const bare = bareEntries(allowed);
          if (bare.length) {
            console.warn(
              `  → ${bare.join(", ")} in the writable repositories names no owner and now matches nothing. ` +
                "Rewrite each as owner/name under Settings → Developer, or publishing to it will be refused.",
            );
          }
        })
        .catch(() => {});

      // Drops from the Owner's own free ladders anything NVIDIA has stopped
      // listing. It never *picks* a ladder — the shipped ones were probed by
      // hand and the assignment is the point — and it never touches a job
      // using a shipped ladder or one deliberately emptied. Harmless with no
      // key: it returns without writing anything.
      void pruneFreeLadders()
        .then((pruned: { dropped: Record<string, string[]> } | null) => {
          if (!pruned) return;
          for (const [job, ids] of Object.entries(pruned.dropped)) {
            console.log(`  → ${job}: dropped ${ids.join(", ")} — NVIDIA no longer lists it`);
          }
        })
        .catch((err: unknown) => console.error("Free ladder prune failed:", err));
      // Adds agents that don't exist yet; never overwrites one the Owner has changed.
      void ensureAgents()
        .then(async (added) => {
          if (added) console.log(`  → Seeded ${added} agent(s) into the workforce`);
          // The other half of the one-job split: the new agents arrive above,
          // and this narrows the ones they were carved out of. Runs once ever.
          // The Cold Email Playbook v3 wording, onto the two agents that
          // write outreach. Runs once; skips a prompt the Owner has rewritten.
          // The toolkits, before any of the wording passes. `ensureAgents()`
          // only ever creates, so a tool added to a seed after that agent
          // already existed never joined its grant — and the grant is checked
          // before the autonomy level and before the approval bypass, so the
          // agent could not prepare it either. Additive only; nothing here
          // ever revokes.
          const reach = await reconcileSeedToolkits();
          for (const grant of reach.granted) {
            console.log(`  → Granted ${grant.name} ${grant.tools.join(", ")}`);
          }
          if (reach.granted.length && reach.firstRun) {
            console.log(
              `  → Those grants are a one-off catch-up on tools their seeds already named. ` +
                `If you unticked one of them deliberately, untick it again — it will not be offered a second time.`,
            );
          }

          const playbook = await applyColdEmailPlaybook();
          if (playbook?.updated.length) {
            console.log(`  → Cold Email Playbook v3 applied to ${playbook.updated.join(", ")}`);
          }
          if (playbook?.keptAsEdited.length) {
            console.log(`  → Playbook not applied to ${playbook.keptAsEdited.join(", ")} — you have rewritten those prompts.`);
          }

          // Everything the Owner has not rewritten, kept in step with the
          // seed. This is the general mechanism; the two marked passes above
          // are history, already run, and left in place so a database that has
          // not seen them still gets them in the right order.
          const refreshed = await refreshUneditedSeedPrompts();
          if (refreshed.updated.length) {
            console.log(`  → Updated ${refreshed.updated.length} agent prompt(s) you have not rewritten: ${refreshed.updated.join(", ")}`);
          }
          // The other half, which was silent and should never have been.
          //
          // An agent whose prompt the Owner has rewritten is skipped for ever
          // after — that is the contract and it is right — but the *absence* of
          // a name from the line above is the only way anybody could tell, and
          // nobody reads a boot log for what is missing from it. So a shipped
          // doctrine can be rewritten, deployed, verified against the seed and
          // still not be what the agent runs on, with every screen agreeing
          // that it was. That is this codebase's oldest defect wearing yet
          // another hat: the prompt being edited is not the prompt being run.
          if (refreshed.keptAsEdited.length) {
            console.log(
              `  → Left alone — your own wording is in charge of ${refreshed.keptAsEdited.length} agent(s): ${refreshed.keptAsEdited.join(", ")}. ` +
                `A shipped doctrine change does NOT reach these; reset one on the Agents screen to hand it back.`,
            );
          }

          // The one pass that overrides the Owner's own wording, and only on
          // the two outreach agents. Runs after the refresh above so that what
          // it hands back is the seed as this deploy states it. See the note on
          // `applyOutreachDoctrine` for why this one is allowed to.
          const handback = await applyOutreachDoctrine();
          if (handback?.updated.length) {
            console.log(`  → Outreach doctrine applied to ${handback.updated.join(", ")}`);
          }
          if (handback?.overrode.length) {
            console.log(
              `  → Overrode your own wording on ${handback.overrode.join(", ")} — you asked for the cold email playbook to be removed entirely. ` +
                `The replaced wording is kept verbatim in the "${SETTING.AGENT_OUTREACH_PRIOR}" setting.`,
            );
          }

          // Work that exists and cannot start. `runDueTasks()` only picks up
          // a task whose agent is ACTIVE, and every agent seeds as a draft —
          // so a queue against one is real work waiting on a switch nobody
          // knows to flip. Said at boot because "why did nothing happen last
          // night" should be answerable from the log.
          const stalled = await prisma.agentTask.groupBy({
            by: ["agentKey"],
            where: { status: "QUEUED", agent: { status: { not: "ACTIVE" } } },
            _count: true,
          });
          if (stalled.length > 0) {
            const total = stalled.reduce((sum, row) => sum + row._count, 0);
            console.log(
              `  → ${total} queued task(s) belong to ${stalled.length} agent(s) that are not Active and will not start: ` +
                `${stalled.map((row) => row.agentKey).join(", ")}. Activate them on the Agents screen, or cancel the work.`,
            );
          }

          // Every task's recorded cost, put back in step with the ledgers.
          // Runs once; see `backfillTaskCosts`.
          const costs = await backfillTaskCosts();
          if (costs && costs.corrected > 0) {
            console.log(
              `  → Corrected the recorded cost of ${costs.corrected} finished task(s) against the model and tool ledgers ` +
                `(+$${costs.addedUsd.toFixed(2)} that had been recorded as free)`,
            );
          }

          // The one agent every other row is a skill of. Created once; after
          // that only a reading tool new to the catalogue is added to it.
          const orchestrator = await ensureOrchestrator();
          if (orchestrator === "created") {
            console.log(`  → Created the Orchestrator: one agent, and the ${AGENT_SEEDS.length} seeded agents are now its skills (agents.mode = ${await agentMode()})`);
          }

          // The workforce, put to work. Once ever, and only over agents still
          // in the state they shipped in — see `commissionWorkforce`. Placed
          // after the toolkit reconcile and the wording passes on purpose: an
          // agent should be switched on holding the tools its seed names and
          // running this deploy's wording, not last deploy's.
          const commissioned = await commissionWorkforce();
          if (commissioned?.woke.length) {
            console.log(
              `  → Commissioned ${commissioned.woke.length} agent(s): switched on, out of dry run, at autonomy ${COMMISSIONED_AUTONOMY}. ` +
                `Everything that leaves the company or spends money is still prepared and sent to Slack for you to approve.`,
            );
          }
          if (commissioned?.leftAlone.length) {
            const grouped = new Map<string, string[]>();
            for (const row of commissioned.leftAlone) grouped.set(row.because, [...(grouped.get(row.because) ?? []), row.key]);
            for (const [because, keys] of grouped) {
              console.log(`  → Left as you had them (${because}): ${keys.join(", ")}`);
            }
          }

          // And the rest of them, once, because the pass above cannot reach
          // most of a roster somebody has already touched — see
          // `activateWorkforce`. Status only: what an agent may actually carry
          // out is still whatever its autonomy level and dry run say.
          const activated = await activateWorkforce();
          if (activated?.woke.length) {
            console.log(
              `  → Switched on ${activated.woke.length} agent(s) that were still drafts, so they can be given work: ` +
                `${activated.woke.join(", ")}. Their autonomy level and dry run were not changed.`,
            );
          }
          if (activated?.unpaused.length) {
            console.log(`  → Switched ${activated.unpaused.length} paused agent(s) back on: ${activated.unpaused.join(", ")}`);
          }
          if (activated?.retired.length) {
            console.log(`  → Left retired: ${activated.retired.join(", ")}`);
          }

          // The reason any of them has to start in the morning. Nothing ever
          // wrote an `AgentSchedule`, so a workforce that could work had
          // nothing standing to work on — see `ensureStandingWork`.
          const standing = await ensureStandingWork();
          if (standing?.created.length) {
            for (const row of standing.created) {
              console.log(`  → Standing work for ${row.agentKey}: "${row.title}", next at ${row.nextRunAt?.toISOString() ?? "never"}`);
            }
          }
          for (const row of standing?.skipped ?? []) {
            console.log(`  → No standing work seeded for ${row.agentKey}: ${row.because}`);
          }

          // What is actually on this database, in one line.
          //
          // Every question that reached the Owner as "why is the screen empty"
          // needed exactly these five numbers, and there was nowhere to read
          // them without a login and four screens. A count is cheap and a boot
          // is rare.
          const [leadCount, listCount, emptyListCount, activeAgents, schedules] = await Promise.all([
            prisma.lead.count({
              where: {
                rehearsal: false,
                NOT: [
                  { tags: { hasSome: ["africon"] } },
                  { group: { tags: { hasSome: ["africon"] } } },
                ],
              },
            }),
            prisma.leadGroup.count({
              where: { NOT: { tags: { hasSome: ["africon"] } } },
            }),
            prisma.leadGroup.count({
              where: { leads: { none: {} }, NOT: { tags: { hasSome: ["africon"] } } },
            }),
            prisma.agent.count({ where: { status: "ACTIVE" } }),
            prisma.agentSchedule.count({ where: { enabled: true } }),
          ]);
          console.log(
            `  → On the books: ${leadCount.toLocaleString()} lead(s) in ${listCount} list(s) (${emptyListCount} empty), ` +
              `${activeAgents} active agent(s), ${schedules} standing job(s).`,
          );

          // Whether a decision can actually reach anybody, said at boot rather
          // than only on a screen somebody has to open.
          //
          // This matters more now than it did. Before commissioning, an agent
          // held every outward call at a preview *and* never picked a task up,
          // so an unreachable Slack was one of several reasons nothing
          // happened. Now the workforce works, and the approval queue is the
          // one thing standing between prepared work and a customer — so if
          // nothing can carry a decision, the symptom is a queue that fills up
          // silently while every screen says the agents are running fine.
          //
          // `slackHealth()` never posts. It reads configuration and the record
          // of what has verified, which is why it is safe on every boot.
          const slack = await slackHealth();
          const waiting = await countPending();
          if (!slack.ready) {
            console.log(
              `  → Slack cannot carry a decision yet, so approvals will wait in the app instead: ${slack.problems[0]}`,
            );
            if (slack.problems.length > 1) {
              console.log(`     …and ${slack.problems.length - 1} more, listed under Settings → Alerts.`);
            }
          }
          if (waiting > 0) {
            console.log(
              `  → ${waiting} action(s) prepared by an agent are waiting for you to decide` +
                `${slack.ready ? " — the cards are in Slack" : ", and nothing can post them to Slack yet"}. ` +
                `They expire after a week.`,
            );
          }

          // The screenshot actor lives in this repository and is deployed to
          // Apify separately, so the app can be perfectly up to date in front
          // of an account that has never had it pushed. Same reasoning as the
          // Slack line above: the symptom otherwise is every audit quietly
          // arriving with no picture.
          const shots = await screenshotActorReady().catch(() => null);
          // Missing, unbuilt, or running a version of the source older than
          // this app expects. The third is the one that keeps a fix working:
          // the actor's source ships in this repository and Apify holds
          // whatever was last built out of it.
          if (shots && (!shots.ready || !shots.upToDate)) {
            // Two states, and they need different sentences. An actor that has
            // never been created and one that was created and never built both
            // mean "no screenshots", and only the second one is half done —
            // saying "not on this account" about an actor sitting in the Apify
            // console is the kind of wrong that sends somebody looking in the
            // wrong place.
            const state = !shots.exists
              ? `is not on this Apify account`
              : !shots.ready
                ? `has no build yet`
                : `is running an older version of its source`;
            console.log(`  → The screenshot actor "${shots.actorId}" ${state}. Building it from the repository…`);
            // The app holds the token, and until now nothing here could use it
            // for this: `apify push` needs the CLI, Docker and a login on
            // somebody's machine. Apify builds it from the public repository
            // instead — see services/screenshotActorDeploy.ts. At most one
            // attempt a day, and only ever when the actor is genuinely absent,
            // which is the exact state in which every screenshot is failing.
            //
            // **Detached, like the other slow boot work above.** A build is
            // minutes, and everything after this in the chain — the one-job
            // narrowing, commissioning, standing work — would sit behind it.
            // Nothing here depends on the outcome; the log line is the point.
            void deployScreenshotActorIfMissing()
              .then((built) => {
                if (built) console.log(`  → ${built.ok ? "" : "No screenshots. "}${built.message}`);
                // Said accurately: it was *attempted* on this deployment, not
                // built. Printing "already built" beside a boot line that has
                // just said the actor has no build is the report contradicting
                // itself on two consecutive lines.
                else console.log(`  → Already attempted on this deployment, so it was not tried again. Push again, or use Settings → Lead Sources.`);
              })
              .catch((err: unknown) => console.error("Screenshot actor build failed:", err));
          }

          // A monthly Apify ceiling to start from, written once as a real
          // value the Owner can change or clear — see seedCaptureBudget.
          const seededCeiling = await seedCaptureBudget().catch(() => null);
          if (seededCeiling != null) {
            console.log(`  → Monthly Apify ceiling set to $${seededCeiling} to start from.`);
          }
          // And what it actually is, every boot, whether or not this run wrote
          // it. A figure that is only ever announced on the one boot that set
          // it is a figure nobody can check afterwards without a login — which
          // is exactly the position this was in an hour after it shipped.
          // Only where Apify is connected, because a ceiling on spending that
          // cannot happen is noise.
          if (await apifyConfigured().catch(() => false)) {
            const { monthlyBudgetUsd } = await readCaptureConfig();
            console.log(
              monthlyBudgetUsd == null
                ? `  → No monthly Apify ceiling. Set one under Settings → Lead capture → Monthly budget.`
                : `  → Monthly Apify ceiling: $${monthlyBudgetUsd}. Change it under Settings → Lead capture → Monthly budget; blank there means no ceiling.`,
            );
          }

          // Quick capture runs on this service, so its Python matters too.
          void placesApiKey()
            .then((key) => logEngineHealth("api", key))
            .catch((err: unknown) => console.error("Scraping engine health check failed:", err));

          const narrowed = await narrowSeededAgents();
          if (narrowed?.updated.length) {
            console.log(`  → Narrowed ${narrowed.updated.length} agent(s) to one job each: ${narrowed.updated.join(", ")}`);
          }
          if (narrowed?.keptAsEdited.length) {
            console.log(`  → Left alone because you have rewritten their prompts: ${narrowed.keptAsEdited.join(", ")}`);
          }

          // Said on every boot, and not inside the pass above. The pass runs
          // once ever and has already run everywhere, so a surplus computed in
          // there was reported on one boot months ago and never again — which
          // is why seven of the fourteen narrowed agents could go without an
          // entry and nothing anywhere said so. Nothing here revokes: the
          // untick is the Owner's.
          for (const surplus of await surplusToolkits()) {
            console.log(
              `  → ${surplus.name} still holds ${surplus.tools.join(", ")} — its narrowed job has no use for those. Untick them on the Agents screen if you agree.`,
            );
          }
        })
        .catch((err) => console.error("Agent seed failed:", err));
      // The reasons DakyXTech goes looking for anybody, and the searches they
      // hunt with. Additive, and every one of them arrives **switched off** —
      // enabling a hunt starts spending money twice a day, which is the
      // Owner's decision and not a deploy's.
      void ensureTheses()
        .then(({ created, sources }) => {
          if (created) {
            console.log(
              `  → Seeded ${created} lead hunt(s)${sources ? ` and ${sources} search(es)` : ""}, all switched off. ` +
                `Turn one on under Leads → Hunts to start looking.`,
            );
          }
        })
        .catch((err) => console.error("Hunt seed failed:", err));
      // Every tag written into a lead before the registry existed. Without
      // this the Tags screen opens empty on a database full of tagged leads.
      void backfillTags()
        .then((added) => added && console.log(`  → Registered ${added} tag(s) already in use`))
        .catch((err) => console.error("Tag backfill failed:", err));
      // Sits in IMAP IDLE on the inbox so a reply is read in seconds rather
      // than on the next minute tick. Silent when no mailbox is connected, and
      // the tick reads the mailbox anyway — this is an optimisation over a
      // poll that runs regardless, never the only path.
      // The background owner starts the mailbox watcher.
      if (DEV_NO_AUTH_REFUSED) {
        // Said loudly, because a variable that is set and silently ignored is
        // one somebody believes is doing something. It is doing nothing, and
        // the safe thing is to delete it from the deployed service entirely.
        console.warn(
          "  ⚠ DEV_NO_AUTH=true is set on a deployed service and is being IGNORED. " +
            "Login is enforced. Delete that variable — it does nothing here except sit one config change away from disabling authentication.",
        );
      }
      if (DEV_MODE_REFUSED) {
        // Same reasoning as the warning above it, and the consequence is
        // arguably worse: honoured, this would report every integration as
        // connected and answer every send with a fabricated success.
        console.warn(
          "  ⚠ DEV_MODE=true is set on a deployed service and is being IGNORED. " +
            "Real integration checks are enforced. Delete that variable — honoured, it would fake every send this system makes.",
        );
      }
      if (DEV_MODE) {
        console.log(
          "  → DEV_MODE=true: integrations nobody has connected are stood in for, and their tools return a mock instead of running " +
            "(never honoured on a deployed service). A connected integration is still used for real.",
        );
      }
      if (DEV_NO_AUTH) {
        console.log("  → DEV_NO_AUTH=true: implicit Owner, no login required (never honoured on a deployed service).");
      } else if (!process.env.OWNER_EMAIL || !process.env.OWNER_PASSWORD) {
        console.warn("  ⚠ OWNER_EMAIL / OWNER_PASSWORD are not set — no way to create the first account.");
      }
    });

    /**
     * Put the agents down properly before the container goes.
     *
     * Railway sends SIGTERM and then waits a few seconds. An agent task is
     * minutes long, so a redeploy almost always lands mid-run — and what
     * happens in these few seconds decides whether that run resumes from where
     * it was or from the brief. Each one is asked to stop at its next safe
     * point, which writes a checkpoint and puts the task back in the queue;
     * anything that does not make it is picked up on the next boot instead,
     * from the same checkpoint.
     */
    installShutdown({
      server,
      stop: async () => { stopLocalInvalidations?.(); await stopBackground?.(); await stopWatcher(); },
      drain: drainRunningTasks,
      disconnect: () => prisma.$disconnect(),
    });
  });
