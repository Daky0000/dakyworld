export { handleGoogleCallback } from "../services/googleCallback.js";
import express, { Router, type Request } from "express";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { describeNumber, verifyWhatsAppKeys } from "../lib/whatsapp.js";
import { SETTING, deleteSetting, getSetting, isEnvManaged, setSetting } from "../lib/settings.js";
import { maskSecret } from "../lib/secrets.js";
import { ImapError, imapConfigured, readImapConfig, suggestFromSmtp, verifyImap } from "../lib/imap.js";
import { restartWatcher, watcherStatus } from "../services/mailbox/watcher.js";
import { nvidiaCooldown } from "../lib/claudeAgent.js";
import { ApifyError, clearApifyCaches, getAccount, getActorPricing, getActorSchema, getMonthlyUsage } from "../lib/apify.js";
import { DEFAULT_SCREENSHOT_ACTOR, screenshotActorId } from "../services/apifyScreenshot.js";
import { deployScreenshotActor } from "../services/screenshotActorDeploy.js";
import { DEFAULT_SEO_ACTOR, seoActorId } from "../services/seoAudit.js";
import { CAPTURE_DEFAULTS, captureEnvManaged, readCaptureConfig, writeCaptureConfig } from "../services/captureConfig.js";
import { TASK_KINDS, describeTasks, writeActorOverride, type CaptureTask } from "../services/captureActors.js";
import { describeCapabilities, maxRunsPerTask, writeCapabilityOverride } from "../services/actorCapabilities.js";
import { isValidTimezone } from "../services/scheduler.js";
import { ENGINE_DEFAULTS, engineEnvManaged, placesApiKey, readEngineConfig, writeEngineConfig } from "../services/scraping/engineConfig.js";
import { engineHealth } from "../services/scraping/pythonEngine.js";
import { AnalystError, verifyKey } from "../lib/anthropic.js";
import { JOBS, MODEL_JOBS, FREE_LADDER_MAX, PROVIDERS, describeProviders, describeRouting, IMAGE_MODELS, LADDER_KEYS, freeLadderFor, freeLadderSource, isLadderKey, needsSight, isModelJob, isProviderKey, isShippedPricedModel, providerKey, ladderLabel, readFreeLadders, readJobModels, readRoutes, routeFor, type LadderKey, type ModelJob, type ProviderKey } from "../lib/models/registry.js";
import { listNvidiaModels, verifyProviderKey, type NvidiaModel } from "../lib/models/call.js";
import { PAID_AGENT_CHAIN, TASK_LEVELS, TIER_MODELS, describeTierModels, isPaidProvider, isTaskLevel, readTierModels, whyNotChoosable } from "../lib/models/registry.js";
import { declaredRates, readOverrides } from "../lib/claudePricing.js";
import { ROUTING_MODES, routingMode, type RoutingMode } from "../services/agents/complexity.js";
import { GoogleError, buildAuthUrl, clearGoogleTokenCache, googleConfigured, googleConnected, redirectUri, rememberState } from "../lib/google.js";
import { verifyStripeKey } from "../lib/stripe.js";
import { paystackKeys, paystackMode, verifyPaystackKey, type PaystackMode } from "../lib/paystack.js";
import { verifyHubtelKeys } from "../lib/hubtel.js";
import { MailerError, activeTransport, mailerConfigured, readMailerConfig, sendMail, verifySmtp } from "../lib/mailer.js";
import { HostingerMailError, clearHostingerSession, fetchMailboxes, probeMcp, type HostingerMailbox, type McpProbe } from "../lib/hostingerMail.js";
import { logoSources, signature, toHtml, toText } from "../services/emailRender.js";
import { SlackError, sendSlack, slackTransport, verifySlack } from "../lib/slack.js";
import type { SlackDeliveryStatus } from "@prisma/client";
import { DeliveryNotRetryable, deliveryHistory, retrySlackDelivery } from "../services/slack/queue.js";
import { slackHealth } from "../services/slackHealth.js";
import { GitHubError, allowedRepos, bareEntries, verifyGitHubToken } from "../lib/github.js";
import { calendarReady, listCalendars } from "../lib/calendar.js";
import { rotateWebhookSecret, webhookSecret } from "../lib/webhooks.js";
import { clearReadinessCache } from "../services/tools/readiness.js";
import { assertImageBytes, FileTypeError } from "../lib/fileType.js";
import { BRAND_SLOTS, DEFAULT_PROFILE, brandImages, companyProfile, deleteBrandImage, saveBrandImage, saveCompanyProfile, type BrandSlot } from "../services/systemProfile.js";
import { gateBy } from "../middleware/permissionGate.js";
import { businessContextStatus, syncBusinessOffer } from "../services/context/business.js";
import { PublishingInputError, clearPublishingGroup, describePublishing, forgetAppIdentities, isPublishingGroup, saveDisabledRoutes, savePublishingGroup } from "../services/publishingSettings.js";

/**
 * Everything the Owner configures at runtime, in one place.
 *
 * Every credential here is stored in `AppSetting` — encrypted when it's a
 * secret — rather than in an environment variable, so a key can be added or
 * rotated from the Settings screen without a redeploy. An environment variable
 * still wins where one is set: the screen then shows the value as
 * env-managed and refuses to edit it, so the deploy stays the source of truth
 * wherever someone chose to make it one.
 */
export const settingsRouter = Router();

settingsRouter.use(
  gateBy({
    view: "settings.view",
    create: "settings.integrations",
    edit: "settings.integrations",
    remove: "settings.integrations",
    routes: [
      // Order matters here: /hubtel-sms is the SMS provider and /hubtel is the
      // payment one, so both are anchored rather than left as prefixes.
      { path: /^\/hubtel-sms$/, permission: "messages.settings" },
      { path: /^\/(paystack|paystack\/mode|stripe|hubtel)$/, permission: "settings.payments" },
      { path: /^\/(whatsapp|sms-callback-token)$/, permission: "messages.settings" },
      { path: /^\/messaging\//, permission: "messages.settings" },
      { path: /^\/system\/brand\//, permission: "settings.templates" },
      { path: /^\/(system|general)$/, permission: "settings.company" },
      { path: /^\/business/, permission: "settings.company" },
      { path: /^\/(models|anthropic)/, permission: "settings.models" },
      { path: /^\/(apify|capture)/, permission: "leads.sources" },
    ],
  }),
);

// These credentials spend real money and reach outside the company.

// A logo rides in the JSON body as a data URL, so this one path parses bodies
// larger than the 100 kB the rest of the API allows. Deliberately after the
// role check, and scoped to the one route: see index.ts → UPLOAD_PATHS.
settingsRouter.use("/system/brand", express.json({ limit: "2mb" }));

// --- Apify -----------------------------------------------------------------

// The account lookup is a network round trip; the settings page polls, so a
// short cache keeps it from hammering Apify on every render.
const ACCOUNT_CACHE_MS = 60_000;
let accountCache: { at: number; token: string; account: unknown | null; error: string | null } | null = null;

async function describeApify() {
  const token = await getSetting(SETTING.APIFY_TOKEN);
  if (!token) {
    return { connected: false, envManaged: isEnvManaged(SETTING.APIFY_TOKEN), token: null, account: null, error: null };
  }

  if (!accountCache || accountCache.token !== token || Date.now() - accountCache.at > ACCOUNT_CACHE_MS) {
    try {
      const account = await getAccount(token);
      accountCache = { at: Date.now(), token, account, error: null };
    } catch (err) {
      accountCache = { at: Date.now(), token, account: null, error: (err as Error).message };
    }
  }

  return {
    connected: Boolean(accountCache.account),
    envManaged: isEnvManaged(SETTING.APIFY_TOKEN),
    token: maskSecret(token),
    account: accountCache.account,
    error: accountCache.error,
    // What the month has cost so far, next to the ceiling it's measured
    // against. Apify itself caches this for a minute.
    usage: accountCache.account ? await getMonthlyUsage(token).catch(() => null) : null,
  };
}

/**
 * How lead capture behaves for every source — see services/captureConfig.ts.
 * Shipped with the settings snapshot so the Lead capture panel is one request.
 */
async function describeCapture() {
  return {
    config: await readCaptureConfig(),
    defaults: CAPTURE_DEFAULTS,
    envManaged: captureEnvManaged(),
    /** Which pre-defined actor runs which kind of capture — see captureActors.ts. */
    tasks: await describeTasks(),
    /**
     * What an agent may start on its own, and how far it may go — see
     * services/actorCapabilities.ts. Beside the pairings rather than in place
     * of them: the two answer different questions, and the screen has to be
     * able to say "this task runs on that actor, and an agent may not start
     * it" without the second sentence looking like a fault in the first.
     */
    capabilities: await describeCapabilities(),
    /** Python first, Apify fallback — see services/scraping/engineConfig.ts. */
    engine: await describeEngine(),
    maxRunsPerTask: await maxRunsPerTask(),
  };
}

// --- The whole picture -----------------------------------------------------

/** The app's public URL: the setting, else the env var, else this request's own host. */
function origin(req: Request, configured: string | null): string {
  return (configured || `${req.protocol}://${req.get("host") ?? "localhost"}`).replace(/\/$/, "");
}

async function describeAll(req: Request) {
  const [
    apify, anthropicKey, googleClientId, googleAccount, stripeKey, stripeHook, cloudName, cloudKey, cloudSecret, appUrl, timezone,
    paystackKey, hubtelClientId, hubtelMerchant, hubtelSmsId, hubtelSender, githubRepos,
  ] =
    await Promise.all([
      describeApify(),
      getSetting(SETTING.ANTHROPIC_KEY),
      getSetting(SETTING.GOOGLE_CLIENT_ID),
      getSetting(SETTING.GOOGLE_ACCOUNT),
      getSetting(SETTING.STRIPE_SECRET_KEY),
      getSetting(SETTING.STRIPE_WEBHOOK_SECRET),
      getSetting(SETTING.CLOUDINARY_CLOUD_NAME),
      getSetting(SETTING.CLOUDINARY_API_KEY),
      getSetting(SETTING.CLOUDINARY_API_SECRET),
      getSetting(SETTING.APP_URL),
      getSetting(SETTING.DEFAULT_TIMEZONE),
      paystackKeys(),
      getSetting(SETTING.HUBTEL_CLIENT_ID),
      getSetting(SETTING.HUBTEL_MERCHANT_ID),
      getSetting(SETTING.HUBTEL_SMS_ID),
      getSetting(SETTING.HUBTEL_SMS_SENDER),
      getSetting(SETTING.GITHUB_ALLOWED_REPOS),
    ]);

  return {
    apify,
    capture: await describeCapture(),
    analyst: {
      configured: Boolean(anthropicKey),
      envManaged: isEnvManaged(SETTING.ANTHROPIC_KEY),
      key: anthropicKey ? maskSecret(anthropicKey) : null,
      // Who reads an imported sheet right now: NVIDIA by default, Claude
      // standing in behind it, both changeable under AI models like every
      // other job. Sent whole so the panel can name the model actually doing
      // the reading and say why, when it is a stand-in.
      reading: await routeFor("spreadsheet"),
    },
    google: {
      configured: await googleConfigured(),
      connected: await googleConnected(),
      envManaged: isEnvManaged(SETTING.GOOGLE_CLIENT_ID),
      clientId: googleClientId ? `${googleClientId.slice(0, 16)}…` : null,
      account: googleAccount,
      /** Register this on the OAuth client, exactly as shown. */
      redirectUri: redirectUri(origin(req, appUrl)),
    },
    stripe: {
      configured: Boolean(stripeKey),
      envManaged: isEnvManaged(SETTING.STRIPE_SECRET_KEY),
      key: stripeKey ? maskSecret(stripeKey) : null,
      livemode: stripeKey ? !stripeKey.startsWith("sk_test_") : null,
      webhookConfigured: Boolean(stripeHook),
      webhookUrl: `${origin(req, appUrl)}/api/webhooks/stripe`,
    },
    // The two Ghanaian rails. Each carries the webhook address to paste into
    // the provider's dashboard, because that is the step most likely to be
    // missed — a key with no webhook takes money and never marks an invoice
    // paid, which looks like the integration not working at all.
    // Live and test keys are held side by side; `mode` says which one every
    // call uses, and can be flipped without re-pasting either.
    paystack: await (async () => {
      const mode = await paystackMode();
      return {
        configured: mode !== null,
        mode,
        modeEnvManaged: isEnvManaged(SETTING.PAYSTACK_MODE),
        livemode: mode === null ? null : mode === "live",
        keys: {
          live: paystackKey.live ? maskSecret(paystackKey.live) : null,
          test: paystackKey.test ? maskSecret(paystackKey.test) : null,
        },
        envManaged: {
          live: isEnvManaged(SETTING.PAYSTACK_SECRET_KEY),
          test: isEnvManaged(SETTING.PAYSTACK_TEST_SECRET_KEY),
        },
        // Public keys are not secret, so they are shown whole.
        publicKeys: {
          live: await getSetting(SETTING.PAYSTACK_LIVE_PUBLIC_KEY),
          test: await getSetting(SETTING.PAYSTACK_TEST_PUBLIC_KEY),
        },
        // A payment that names its own return page uses that; this is the rest.
        callbackUrl: (await getSetting(SETTING.PAYSTACK_CALLBACK_URL)) ?? `${origin(req, appUrl)}/invoices`,
        callbackCustom: Boolean(await getSetting(SETTING.PAYSTACK_CALLBACK_URL)),
        callbackEnvManaged: isEnvManaged(SETTING.PAYSTACK_CALLBACK_URL),
        webhookUrl: `${origin(req, appUrl)}/api/webhooks/paystack`,
      };
    })(),
    hubtel: {
      configured: Boolean(hubtelClientId && hubtelMerchant),
      envManaged: isEnvManaged(SETTING.HUBTEL_CLIENT_ID),
      clientId: hubtelClientId ? maskSecret(hubtelClientId) : null,
      merchantId: hubtelMerchant,
      callbackUrl: `${origin(req, appUrl)}/api/webhooks/hubtel`,
      sms: {
        configured: Boolean(hubtelSmsId),
        envManaged: isEnvManaged(SETTING.HUBTEL_SMS_ID),
        smsId: hubtelSmsId ? maskSecret(hubtelSmsId) : null,
        sender: hubtelSender || null,
      },
    },
    messaging: await describeMessaging(req, appUrl),
    /**
     * Which repositories agents may write to. Deliberately reported even when
     * empty, because empty is a meaningful state — it is what stops an agent
     * changing the software that runs the company — and a panel that hid itself
     * until configured would never explain that.
     */
    agentRepos: {
      envManaged: isEnvManaged(SETTING.GITHUB_ALLOWED_REPOS),
      repos: githubRepos ?? "",
      writable: Boolean(githubRepos?.trim()),
      /**
       * Entries that name no owner, and so now match nothing.
       *
       * A bare `laluxury` used to match a repository of that name belonging to
       * anybody, which is not a fence — a repository name is not unique in the
       * world, and a fork is the proof. Narrowing it was right and is also
       * silent: a site that published perfectly yesterday refuses today, at the
       * moment somebody presses Publish, with the reason two screens away.
       *
       * Boot writes a line about it to the log. That is the same answer
       * `slackHealth.ts` exists to argue against — a warning nobody reads is
       * not a warning — so it is said here as well, on the screen carrying the
       * field somebody has to edit.
       *
       * Parsed by `allowedRepos()` rather than re-split here. The splitting
       * rule belongs to the enforcement, and a second copy of it would agree
       * with the first until the day somebody changed one — the same fault
       * `safeStyle` was just consolidated to end.
       */
      bare: bareEntries(await allowedRepos()),
    },
    cloudinary: {
      configured: Boolean(cloudName && cloudKey && cloudSecret),
      envManaged: isEnvManaged(SETTING.CLOUDINARY_CLOUD_NAME),
      cloudName,
      apiKey: cloudKey ? maskSecret(cloudKey) : null,
    },
    models: await describeModels(),
    email: await describeEmail(),
    alerts: await describeSlack(),
    developer: await describeGitHub(),
    publishing: await describePublishing(),
    calendar: await describeCalendar(),
    webhooks: await describeWebhooks(req, appUrl),
    system: await describeSystem(),
    general: {
      appUrl,
      appUrlEnvManaged: isEnvManaged(SETTING.APP_URL),
      resolvedAppUrl: origin(req, appUrl),
      timezone: timezone ?? "Africa/Accra",
    },
  };
}

/**
 * The company's own details and artwork.
 *
 * Sent whole rather than as a diff against the defaults: the form needs to
 * show what is currently printed on a letterhead, and "blank, meaning it falls
 * back to DakyXTech" is a distinction the screen makes with placeholder text
 * rather than with an empty field.
 */
async function describeSystem() {
  const [profile, images] = await Promise.all([companyProfile(), brandImages()]);
  return {
    profile,
    defaults: DEFAULT_PROFILE,
    /** Which slots have artwork uploaded. The bytes go out only on request. */
    brand: BRAND_SLOTS.map((entry) => ({ ...entry, uploaded: Boolean(images[entry.slot]) })),
    images,
  };
}

/**
 * The four model vendors and what each is doing.
 *
 * The routing is sent whole rather than as a diff against the defaults, for
 * the same reason the company profile is: the screen has to show what is
 * happening now, and "unset, meaning it falls back" is a distinction the UI
 * makes with a note rather than with an empty field.
 *
 * Keys are masked here and nowhere unmasked — a settings snapshot is a
 * response body, and a response body is a place a credential must never be.
 */
async function describeModels() {
  const [providers, routing] = await Promise.all([describeProviders(), describeRouting()]);

  const withKeys = await Promise.all(
    providers.map(async (provider) => {
      const value = await getSetting(PROVIDERS[provider.key].keySetting);
      return { ...provider, keyPreview: value ? maskSecret(value) : null };
    }),
  );

  return {
    providers: withKeys,
    routing,
    /** What each job is, so the screen doesn't have to hold its own copy. */
    jobs: MODEL_JOBS.map((job) => JOBS[job]),
    taskLevels: await describeTaskLevels(),
    declaredRates: await describeDeclaredRates(),
  };
}

/**
 * The rates the Owner has declared, from `models.pricing` and the older
 * `anthropic.pricing` alike, so the screen can show what a model will be
 * billed at and take a declaration back.
 *
 * `shipped` tells the two kinds apart: a correction to a rate the code already
 * holds, or the only rate there is for an id the code has never heard of. The
 * second is what lets that id be chosen for a job or a level, and taking it
 * back puts any job or level using it back on what ships.
 */
async function describeDeclaredRates() {
  return Object.entries(await declaredRates())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, rate]) => ({ model, inputPerMTok: rate.inputPerMTok, outputPerMTok: rate.outputPerMTok, shipped: isShippedPricedModel(model) }));
}

/**
 * How agent tasks are sized, and which model each paid vendor uses at each
 * level. See `services/agents/complexity.ts`.
 *
 * `offered` is each vendor's own list plus every priced model with that
 * vendor's name on it — a dropdown offering a model this app cannot price
 * would be offering a save that is then refused.
 */
async function describeTaskLevels() {
  const [mode, slots] = await Promise.all([routingMode(), describeTierModels()]);
  const offered = Object.fromEntries(
    PAID_AGENT_CHAIN.map((vendor) => {
      const listed = PROVIDERS[vendor].models.filter((model) => isShippedPricedModel(model));
      const shipped = TASK_LEVELS.map((level) => TIER_MODELS[vendor][level]);
      return [vendor, [...new Set([...shipped, ...listed])]];
    }),
  );
  return { mode, modes: ROUTING_MODES, levels: TASK_LEVELS, slots, offered };
}

/** Slack: which route is live, where messages land, and whether it can talk back. */
async function describeSlack() {
  const [transport, webhook, token, channel, signing, approvers] = await Promise.all([
    slackTransport(),
    getSetting(SETTING.SLACK_WEBHOOK_URL),
    getSetting(SETTING.SLACK_BOT_TOKEN),
    getSetting(SETTING.SLACK_DEFAULT_CHANNEL),
    getSetting(SETTING.SLACK_SIGNING_SECRET),
    getSetting(SETTING.SLACK_APPROVERS),
  ]);
  return {
    configured: transport !== "NONE",
    transport,
    envManaged: isEnvManaged(SETTING.SLACK_WEBHOOK_URL) || isEnvManaged(SETTING.SLACK_BOT_TOKEN),
    // Only the tail of a webhook URL: the whole thing is a credential — anyone
    // holding it can post into the channel.
    webhookUrl: webhook ? maskSecret(webhook) : null,
    botToken: token ? maskSecret(token) : null,
    defaultChannel: channel,
    // The inbound half. Reported separately from `configured` because they are
    // genuinely different states: Slack can be perfectly able to receive alerts
    // and completely unable to send a decision back, and the symptom of that is
    // a hiring card whose buttons do nothing.
    signingSecret: signing ? maskSecret(signing) : null,
    canReceive: Boolean(signing),
    approvers: (approvers ?? "").split(/[,\s]+/).filter(Boolean),
    signingSecretEnvManaged: isEnvManaged(SETTING.SLACK_SIGNING_SECRET),
  };
}

/** GitHub: whether the token is there, and what a bare repo name means. */
async function describeGitHub() {
  const [token, owner] = await Promise.all([getSetting(SETTING.GITHUB_TOKEN), getSetting(SETTING.GITHUB_OWNER)]);
  return {
    configured: Boolean(token),
    envManaged: isEnvManaged(SETTING.GITHUB_TOKEN),
    token: token ? maskSecret(token) : null,
    owner,
  };
}

/**
 * Calendar rides on the Google connection, so the thing worth saying here is
 * whether that connection actually carries the calendar scope — one made
 * before Calendar was added does not, and reconnecting is the fix.
 */
async function describeCalendar() {
  const ready = await calendarReady();
  return {
    ...ready,
    configured: ready.connected && ready.scoped,
    // Listing calendars is a Google round trip that fails for exactly the
    // reason above, so an empty list here is information rather than an error.
    calendars: ready.connected && ready.scoped ? await listCalendars().catch(() => []) : [],
  };
}

/** Webhooks: the URL to hand a sender, and the secret they sign with. */
async function describeWebhooks(req: Request, appUrl: string | null) {
  const secret = await webhookSecret();
  return {
    configured: true,
    envManaged: isEnvManaged(SETTING.WEBHOOK_SECRET),
    secret: maskSecret(secret),
    /** What the website contact form should post to. */
    formUrl: `${origin(req, appUrl)}/api/webhooks/website-form`,
    baseUrl: `${origin(req, appUrl)}/api/webhooks/`,
    leadSource: (await getSetting(SETTING.WEBHOOK_LEAD_SOURCE)) ?? "OTHER",
  };
}

/**
 * What Hostinger says about the token: which mailboxes it may send from, and
 * whether the MCP server answers. Both are network round trips and the Settings
 * page polls, so they are cached for a minute the same way Apify's account is.
 */
const HOSTINGER_CACHE_MS = 60_000;
let hostingerCache: { at: number; token: string; mailboxes: HostingerMailbox[]; error: string | null; mcp: McpProbe } | null = null;

async function describeHostinger() {
  const token = await getSetting(SETTING.HOSTINGER_MAIL_TOKEN);
  const [mailboxId, address] = await Promise.all([
    getSetting(SETTING.HOSTINGER_MAILBOX_ID),
    getSetting(SETTING.HOSTINGER_MAILBOX_ADDRESS),
  ]);

  if (!token) {
    return {
      configured: false,
      envManaged: isEnvManaged(SETTING.HOSTINGER_MAIL_TOKEN),
      token: null,
      mailboxId: null,
      mailboxAddress: null,
      mailboxes: [] as HostingerMailbox[],
      error: null as string | null,
      mcp: null as McpProbe | null,
    };
  }

  if (!hostingerCache || hostingerCache.token !== token || Date.now() - hostingerCache.at > HOSTINGER_CACHE_MS) {
    const [mailboxes, mcp] = await Promise.all([
      fetchMailboxes(token).then(
        (list) => ({ list, error: null as string | null }),
        (err: Error) => ({ list: [] as HostingerMailbox[], error: err.message }),
      ),
      probeMcp(token),
    ]);
    hostingerCache = { at: Date.now(), token, mailboxes: mailboxes.list, error: mailboxes.error, mcp };
  }

  return {
    configured: Boolean(mailboxId && address),
    envManaged: isEnvManaged(SETTING.HOSTINGER_MAIL_TOKEN),
    token: maskSecret(token),
    mailboxId,
    mailboxAddress: address,
    mailboxes: hostingerCache.mailboxes,
    error: hostingerCache.error,
    mcp: hostingerCache.mcp,
  };
}

/** The mailbox the app sends from. No credential is ever returned, only its shape. */
async function describeEmail() {
  const config = await readMailerConfig();
  const [transport, hostinger, host, port, user, fromName, fromEmail, replyTo, sign] = await Promise.all([
    activeTransport(),
    describeHostinger(),
    getSetting(SETTING.SMTP_HOST),
    getSetting(SETTING.SMTP_PORT),
    getSetting(SETTING.SMTP_USER),
    getSetting(SETTING.MAIL_FROM_NAME),
    getSetting(SETTING.MAIL_FROM_EMAIL),
    getSetting(SETTING.MAIL_REPLY_TO),
    getSetting(SETTING.MAIL_SIGNATURE),
  ]);
  return {
    transport,
    /** Whether the transport that is actually live can send. */
    configured: transport === "MAILFLARE" ? await mailerConfigured() : transport === "HOSTINGER" ? hostinger.configured : config !== null,
    envManaged: isEnvManaged(SETTING.SMTP_HOST),
    transportEnvManaged: isEnvManaged(SETTING.MAIL_TRANSPORT),
    host,
    port: port ? Number(port) : 587,
    secure: config?.secure ?? false,
    user,
    smtpConfigured: config !== null,
    hostinger,
    fromName,
    fromEmail,
    replyTo,
    signature: sign ?? (await signature()),
    inbox: await describeInbox(),
  };
}

/**
 * Whether the mailbox can be *read*, which is a different question from
 * whether it can be written to.
 *
 * Reported beside sending rather than under it: a provider with IMAP switched
 * off, or an App Password scoped to SMTP alone, sends perfectly and reads
 * nothing — and one "email is connected" covering both is what would hide that.
 */
async function describeInbox() {
  const [config, connected, enabled, sentFolder, backfill, triage, autoRoute, ownDomains, cursors] = await Promise.all([
    readImapConfig(),
    imapConfigured(),
    getSetting(SETTING.IMAP_ENABLED),
    getSetting(SETTING.IMAP_SENT_FOLDER),
    getSetting(SETTING.MAIL_BACKFILL_DAYS),
    getSetting(SETTING.MAIL_TRIAGE),
    getSetting(SETTING.MAIL_AUTOROUTE),
    getSetting(SETTING.MAIL_OWN_DOMAINS),
    prisma.mailSyncState.findMany({ orderBy: { folder: "asc" } }),
  ]);

  return {
    configured: connected,
    /** Credentials stored but switched off — not the same as never connected. */
    paused: enabled === "false",
    envManaged: isEnvManaged(SETTING.IMAP_HOST),
    host: config?.host ?? (await getSetting(SETTING.IMAP_HOST)),
    port: config?.port ?? Number((await getSetting(SETTING.IMAP_PORT)) ?? 993),
    secure: config?.secure ?? true,
    user: config?.user ?? (await getSetting(SETTING.IMAP_USER)),
    sentFolder,
    backfillDays: backfill ? Number(backfill) : 14,
    triage: triage !== "false",
    autoRoute: autoRoute !== "false",
    ownDomains,
    watcher: watcherStatus(),
    folders: cursors.map((cursor) => ({
      folder: cursor.folder,
      lastSyncAt: cursor.lastSyncAt,
      lastError: cursor.lastError,
      messagesSeen: cursor.messagesSeen,
    })),
  };
}

export type SettingsSnapshot = Awaited<ReturnType<typeof describeAll>>;

settingsRouter.get("/", async (req, res, next) => {
  try {
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/** Rejects a write to something the deploy has pinned, rather than saving a value that will never be read. */
function guardEnv(key: string, label: string, res: { status: (code: number) => { json: (body: unknown) => unknown } }): boolean {
  if (!isEnvManaged(key)) return false;
  res.status(409).json({ error: `${label} is set by an environment variable. Change it in Railway instead.` });
  return true;
}

// --- Apify -----------------------------------------------------------------

// The token is verified against Apify before it is stored, so a typo fails
// here rather than silently at 6am.
settingsRouter.put("/apify", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.APIFY_TOKEN, "The Apify token", res)) return;
    const { token } = z.object({ token: z.string().min(10, "That doesn't look like an Apify token") }).parse(req.body);

    try {
      await getAccount(token.trim());
    } catch (err) {
      const status = err instanceof ApifyError ? err.status : 400;
      return res.status(status === 401 || status === 403 ? 400 : status).json({
        error: err instanceof ApifyError ? err.message : "Could not verify the token with Apify",
      });
    }

    await setSetting(SETTING.APIFY_TOKEN, token.trim(), { secret: true });
    accountCache = null;
    clearApifyCaches();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// Disconnecting leaves sources and captured leads alone; scheduled runs simply stop firing.
settingsRouter.delete("/apify", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.APIFY_TOKEN, "The Apify token", res)) return;
    await deleteSetting(SETTING.APIFY_TOKEN);
    accountCache = null;
    clearApifyCaches();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Lead capture behaviour ------------------------------------------------

/**
 * Everything about how scrapes run that isn't the token: what a new source
 * starts as, what a run may cost, where it searches, and who is told about it.
 *
 * Each field is optional — the panel saves one card at a time — and an empty
 * string clears a value back to its default rather than storing a blank.
 */
settingsRouter.put("/capture", async (req, res, next) => {
  try {
    const input = z
      .object({
        maxItems: z.number().int().min(1).max(1000),
        minScore: z.number().int().min(0).max(100),
        autoQualify: z.boolean(),
        qualifyScore: z.number().int().min(0).max(100),
        timezone: z.string().refine(isValidTimezone, { message: "Unknown timezone" }),
        runTimeoutSecs: z.number().int().min(60, "Give a run at least a minute").max(21_600, "Six hours is the ceiling"),
        memoryMbytes: z.union([z.literal(0), z.literal(1024), z.literal(2048), z.literal(4096), z.literal(8192)]),
        proxyMode: z.enum(["NONE", "AUTO", "DATACENTER", "RESIDENTIAL"]),
        proxyCountry: z
          .string()
          .regex(/^[A-Za-z]{2}$/, "Use a two-letter country code, e.g. GH")
          .or(z.literal(""))
          .nullable(),
        monthlyBudgetUsd: z.number().min(0).max(100_000).nullable(),
        maxRunChargeUsd: z.number().min(0).max(10_000).nullable(),
        maxConcurrentRuns: z.number().int().min(1).max(10),
        location: z.string().min(2).max(120),
        countryCode: z.string().regex(/^[A-Za-z]{2}$/, "Use a two-letter country code, e.g. gh"),
        language: z.string().min(2).max(10),
        notify: z.enum(["OFF", "FAILURES", "ALL"]),
        notifyEmail: z.string().email().or(z.literal("")).nullable(),
        retentionDays: z.number().int().min(0).max(3650),
        /**
         * Not part of `CaptureConfig` — it governs agents rather than runs, and
         * lives in its own setting. Accepted here so the Lead capture screen
         * saves in one request rather than two, and split back out below.
         */
        maxRunsPerTask: z.number().int().min(1).max(50),
      })
      .partial()
      .parse(req.body);

    const { maxRunsPerTask: perTask, ...config } = input;
    if (perTask !== undefined) await setSetting(SETTING.CAPTURE_MAX_RUNS_PER_TASK, String(perTask));

    await writeCaptureConfig(config);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Points one capture task at a different actor, or puts it back to the one the
 * app ships with. Nothing is validated against Apify here: an actor id that
 * does not exist fails loudly on the first run with Apify's own message, and
 * checking it at save time would mean a network round trip on a screen that is
 * usually just being read.
 */
settingsRouter.put("/capture/actors/:kind", async (req, res, next) => {
  try {
    const kind = req.params.kind as CaptureTask;
    if (!TASK_KINDS.includes(kind)) return res.status(404).json({ error: `There is no capture task called ${req.params.kind}.` });

    const { actorId, input } = z
      .object({
        // Written `username/actor-name` in Apify's UI; the runner normalises it.
        actorId: z.string().max(120).optional(),
        input: z.record(z.unknown()).optional(),
      })
      .parse(req.body);

    await writeActorOverride(kind, { actorId, input });
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Which actor takes the homepage screenshots, and what each candidate costs
 * right now.
 *
 * The prices come from Apify at read time rather than from a constant, for the
 * reason the capture actors already follow: they change, and a stale number is
 * the wrong basis for a decision that is meant to save money. Compute-priced
 * actors report no per-event price at all, which is itself the answer — those
 * cost platform compute, and batching is what makes them cheap.
 */
async function describeActorChoice(current: string, shipped: string, known: string[]) {
  const candidates = await Promise.all(
    [...new Set([current, ...known])].map(async (actorId) => {
      const [pricing, schema] = await Promise.all([
        getActorPricing(actorId).catch(() => null),
        getActorSchema(actorId).catch(() => null),
      ]);
      return {
        actorId,
        current: actorId === current,
        shipped: actorId === shipped,
        title: schema?.title ?? null,
        pricingModel: pricing?.model ?? schema?.pricingModel ?? null,
        /** Per-event prices, when it charges per event rather than for compute. */
        events: pricing?.events ?? [],
        perResultUsd: pricing?.perResultUsd ?? null,
        memoryMbytes: schema?.defaultRunOptions?.memoryMbytes ?? null,
        readable: Boolean(schema),
      };
    }),
  );
  return { current, shipped, candidates };
}

/**
 * Which actor takes the homepage screenshots.
 *
 * One candidate now rather than four. This used to be a comparison of every
 * screenshot actor on the store, because the app spoke all of their input
 * schemas and a cheaper one was a dropdown away; since DakyXTech owns the
 * actor, the answer is that actor, and this endpoint exists to report whether
 * the account can actually see it and what it is being billed.
 */
settingsRouter.get("/capture/screenshot-actor", async (_req, res, next) => {
  try {
    res.json(await describeActorChoice(await screenshotActorId(), DEFAULT_SCREENSHOT_ACTOR, [DEFAULT_SCREENSHOT_ACTOR]));
  } catch (err) {
    next(err);
  }
});

/**
 * Which actor opens the page in a real browser for the speed and SEO review.
 *
 * Priced per page analysed rather than per picture, so the number that matters
 * here is what one audit costs — the audit team asks for exactly one page.
 */
settingsRouter.get("/capture/seo-actor", async (_req, res, next) => {
  try {
    res.json(await describeActorChoice(await seoActorId(), DEFAULT_SEO_ACTOR, [DEFAULT_SEO_ACTOR]));
  } catch (err) {
    next(err);
  }
});

/** Points the speed and SEO measurements at a different actor, or back at the shipped one. */
settingsRouter.put("/capture/seo-actor", async (req, res, next) => {
  try {
    const { actorId } = z.object({ actorId: z.string().max(120).nullish() }).parse(req.body);
    const wanted = actorId?.trim();
    if (wanted) await setSetting(SETTING.SEO_AUDIT_ACTOR, wanted);
    else await deleteSetting(SETTING.SEO_AUDIT_ACTOR);
    res.json({ current: await seoActorId() });
  } catch (err) {
    next(err);
  }
});

/**
 * Puts the screenshot actor onto this Apify account, using the token already
 * saved here.
 *
 * The actor's source is in this repository and the documented way to deploy it
 * is `apify push`, which needs the Apify CLI, Docker and a login on whatever
 * machine runs it. This app has the token and nothing else reliably does, so
 * without this a deployment could sit in front of an account that had never had
 * the actor pushed — every screenshot failing, and no way to fix it from
 * inside the product. Apify builds it from the public repository instead.
 *
 * Slow on purpose: it waits for the build rather than reporting that one has
 * started, because the only question worth answering is whether screenshots
 * work now.
 */
settingsRouter.post("/capture/screenshot-actor/deploy", async (_req, res, next) => {
  try {
    const result = await deployScreenshotActor();
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    next(err);
  }
});

/** Points the screenshots at a different actor, or back at the shipped one. */
settingsRouter.put("/capture/screenshot-actor", async (req, res, next) => {
  try {
    const { actorId } = z.object({ actorId: z.string().max(120).nullish() }).parse(req.body);
    const wanted = actorId?.trim();
    // Clearing it is how you go back to the shipped default, so an empty value
    // deletes the row rather than storing an empty string that reads as a
    // deliberate choice of nothing.
    if (wanted) await setSetting(SETTING.SCREENSHOT_ACTOR, wanted);
    else await deleteSetting(SETTING.SCREENSHOT_ACTOR);
    res.json({ current: await screenshotActorId() });
  } catch (err) {
    next(err);
  }
});

/**
 * The scraping provider router: which provider does the supported workloads,
 * and whether Apify may rescue a job the internal engine failed for a
 * technical reason. Never shows the Places key, only whether there is one.
 */
async function describeEngine(options: { fresh?: boolean } = {}) {
  const placesKey = await placesApiKey();
  return {
    config: await readEngineConfig(),
    defaults: ENGINE_DEFAULTS,
    envManaged: engineEnvManaged(),
    placesKeySaved: Boolean(placesKey),
    placesKeyHint: placesKey ? maskSecret(placesKey) : null,
    health: await engineHealth({ fresh: options.fresh, placesKey }).catch(() => null),
  };
}

const providerChoice = z.enum(["python", "apify"]);

settingsRouter.get("/capture/engine", async (_req, res, next) => {
  try {
    res.json(await describeEngine());
  } catch (err) {
    next(err);
  }
});

settingsRouter.post("/capture/engine/health", async (req, res, next) => {
  try {
    await describeEngine({ fresh: true });
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.put("/capture/engine", async (req, res, next) => {
  try {
    const body = z
      .object({
        defaultProvider: providerChoice.optional(),
        fallbackEnabled: z.boolean().optional(),
        capabilities: z.object({ contacts: providerChoice.nullable().optional(), discover: providerChoice.nullable().optional() }).optional(),
      })
      .parse(req.body);
    await writeEngineConfig(body as Parameters<typeof writeEngineConfig>[0]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/** The Google Places API (New) key the engine's business search uses. Null clears it. */
settingsRouter.put("/capture/engine/places-key", async (req, res, next) => {
  try {
    if (isEnvManaged(SETTING.GOOGLE_PLACES_KEY)) {
      return res.status(409).json({ error: "The Places key is set by GOOGLE_MAPS_API_KEY on the server, so it is changed there." });
    }
    const { key } = z.object({ key: z.string().trim().min(20).max(200).nullable() }).parse(req.body);
    if (key) await setSetting(SETTING.GOOGLE_PLACES_KEY, key, { secret: true });
    else await deleteSetting(SETTING.GOOGLE_PLACES_KEY);
    await describeEngine({ fresh: true });
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * What an agent may do with one capture task: whether it may start it at all,
 * how many targets and rows one call may ask for, how long a call waits, and
 * how recent a capture has to be to be reused instead of paid for again.
 *
 * A separate endpoint from the actor pairing above because the two are
 * separate decisions with separate consequences. Moving Google Maps onto a
 * cheaper actor changes what a run costs; switching the capability off stops
 * the workforce searching without touching Quick capture, which a person
 * drives and which was never the thing anybody wanted stopped.
 *
 * Nothing here is validated against Apify. The numbers are clamped in
 * `actorCapabilities.clean()` rather than rejected, because a ceiling stored
 * as zero is a capability that refuses everything under a message about the
 * input — a shape nobody would recognise as a bad setting.
 */
settingsRouter.put("/capture/capabilities/:kind", async (req, res, next) => {
  try {
    const kind = req.params.kind as CaptureTask;
    if (!TASK_KINDS.includes(kind)) return res.status(404).json({ error: `There is no capture task called ${req.params.kind}.` });

    const patch = z
      .object({
        enabled: z.boolean().optional(),
        maxTargets: z.number().int().optional(),
        maxResults: z.number().int().optional(),
        waitSecs: z.number().int().optional(),
        cacheHours: z.number().int().optional(),
      })
      .parse(req.body ?? {});

    await writeCapabilityOverride(kind, patch);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/** Puts one capability back to the limits the app ships with. */
settingsRouter.delete("/capture/capabilities/:kind", async (req, res, next) => {
  try {
    const kind = req.params.kind as CaptureTask;
    if (!TASK_KINDS.includes(kind)) return res.status(404).json({ error: `There is no capture task called ${req.params.kind}.` });
    await writeCapabilityOverride(kind, null);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/capture/actors/:kind", async (req, res, next) => {
  try {
    const kind = req.params.kind as CaptureTask;
    if (!TASK_KINDS.includes(kind)) return res.status(404).json({ error: `There is no capture task called ${req.params.kind}.` });
    await writeActorOverride(kind, null);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Anthropic -------------------------------------------------------------

settingsRouter.put("/anthropic", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.ANTHROPIC_KEY, "The Anthropic API key", res)) return;
    const { key } = z.object({ key: z.string().min(10, "That doesn't look like an Anthropic API key") }).parse(req.body);
    await verifyKey(key.trim());
    await setSetting(SETTING.ANTHROPIC_KEY, key.trim(), { secret: true });
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof AnalystError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

settingsRouter.delete("/anthropic", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.ANTHROPIC_KEY, "The Anthropic API key", res)) return;
    await deleteSetting(SETTING.ANTHROPIC_KEY);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- AI models -------------------------------------------------------------

/**
 * One key per vendor, and one dropdown per job.
 *
 * There is deliberately no route that takes all four keys at once: a key is
 * verified against its vendor before it is stored, and a form that saves four
 * would have to decide what to do when two of them work and two do not.
 */
settingsRouter.put("/models/:provider", async (req, res, next) => {
  try {
    const provider = req.params.provider;
    if (!isProviderKey(provider)) return res.status(404).json({ error: "No such model provider." });

    const definition = PROVIDERS[provider];
    const input = z
      .object({
        key: z.string().min(8).optional(),
        /** The model this vendor uses. Blank restores the shipped default. */
        model: z.string().max(80).nullish(),
        /** ChatGPT only: the image model, which is a different model. */
        imageModel: z.string().max(80).nullish(),
      })
      .parse(req.body);

    // Everything that can refuse this request is asked before anything is
    // written. A key and a model sent together used to save the key and then
    // refuse the model, so the caller was told it failed about a request that
    // had half happened — and the readiness cache the key changed was never
    // cleared.
    const model = input.model?.trim();
    if (input.key !== undefined && guardEnv(definition.keySetting, `The ${definition.vendor} API key`, res)) return;
    if (input.model !== undefined) {
      if (guardEnv(definition.modelSetting, `The ${definition.vendor} model`, res)) return;
      // Claude's model is the one every unsized turn and `callClaude` read, and
      // the complex level falls back to it: held to the same test as a model
      // chosen for a job or a level, or a model that refuses every request
      // shape this app sends gets in through the one door left open.
      if (model && provider === "anthropic") {
        const refused = await whyNotChoosable(model);
        if (refused) return res.status(400).json({ error: refused });
      }
    }

    if (input.key !== undefined) {
      // Checked against the vendor before it is stored, the same way the Apify
      // token and the Anthropic key are: a key that fails on first use is a
      // support conversation, and one refused at the moment it is pasted is a
      // typo fixed in ten seconds. The model field rides along when the form
      // sent one — NVIDIA verifies its id against its own catalogue, and
      // checking the stored value instead would miss a slug corrected in this
      // same submit.
      await verifyProviderKey(provider, input.key.trim(), input.model?.trim() ?? undefined);
      await setSetting(definition.keySetting, input.key.trim(), { secret: true });
    }

    if (input.model !== undefined) {
      if (model) await setSetting(definition.modelSetting, model);
      else await deleteSetting(definition.modelSetting);
    }

    if (input.imageModel !== undefined && provider === "openai") {
      const model = input.imageModel?.trim();
      if (model) await setSetting(SETTING.OPENAI_IMAGE_MODEL, model);
      else await deleteSetting(SETTING.OPENAI_IMAGE_MODEL);
    }

    // A new key changes what every model tool can do, and readiness is cached.
    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof AnalystError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * The free models NVIDIA will serve this account, and the ladder each job is
 * using.
 *
 * A picker rather than a text box, because the ids are long, exact and change
 * — `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` typed from memory is a 404
 * three days later inside a sequence. Pasting is still allowed on the way in;
 * this is what makes pasting unnecessary.
 *
 * **The rungs already saved are re-checked against this same listing**, so a
 * model NVIDIA no longer lists is named on the screen instead of quietly
 * becoming a rung that always 404s. That is the one thing this endpoint does
 * that a static list could not.
 *
 * **Eleven ladders rather than one**, which is the whole difference from the
 * vendor this replaced. One free model served every job in the system before,
 * so every job was as good as that model was at the worst thing it was asked
 * to do. Now a spreadsheet gets the 1M-context model, a screenshot gets one
 * that can see, and the mailbox gets the fastest small one — and each of those
 * is a row the Owner can change.
 */
settingsRouter.get("/models/nvidia/free", async (_req, res, next) => {
  try {
    const apiKey = await providerKey("nvidia");
    // Whether the free vendor is in the chain **right now**, which is a
    // different question from whether it is configured and is the one somebody
    // is actually asking when they say the free models are not kicking in. A
    // key-level refusal takes NVIDIA out for fifteen minutes and nothing said
    // so — see `nvidiaCooldown`.
    const cooldown = nvidiaCooldown();

    const ladderFor = async (key: LadderKey, byId: Map<string, NvidiaModel> | null) => {
      const ladder = await freeLadderFor(key);
      const label = ladderLabel(key);
      return {
        key,
        name: label.name,
        phrase: label.phrase,
        blurb: label.blurb,
        ladder,
        // Three states, not two. See `LadderSource`: "three rungs" reads the
        // same whether they are ours or the Owner's, and an empty ladder reads
        // as unconfigured when it means switched off.
        source: await freeLadderSource(key),
        // Images are checked against their own catalogue. Checked against the
        // chat one they would every single one read as "NVIDIA no longer lists
        // this model", which is the most alarming possible way to say that two
        // lists are different lists.
        stale:
          key === "image"
            ? ladder
                .map((id) => {
                  const found = IMAGE_MODELS.find((model) => model.id === id);
                  if (!found) return { id, why: "This app has no endpoint for that image model — pick one from the list." };
                  if (found.down) return { id, why: found.down };
                  return null;
                })
                .filter((entry): entry is { id: string; why: string } => entry !== null)
            : byId
              ? ladder
                  .map((id) => {
                    const found = byId.get(id);
                    if (!found) return { id, why: "NVIDIA no longer lists this model." };
                    if (found.down) return { id, why: found.down };
                    return null;
                  })
                  .filter((entry): entry is { id: string; why: string } => entry !== null)
              : [],
      };
    };

    if (!apiKey) {
      return res.json({
        connected: false,
        cooldown,
        max: FREE_LADDER_MAX,
        models: [],
        imageModels: IMAGE_MODELS,
        ladders: await Promise.all(LADDER_KEYS.map((key) => ladderFor(key, null))),
        note: "Connect an NVIDIA key first — whether a model is still listed is read from your own account. The ladders below are the shipped ones and are what will be used until then.",
      });
    }

    const models = await listNvidiaModels(apiKey);
    const byId = new Map(models.map((model) => [model.id, model]));

    res.json({
      connected: true,
      cooldown,
      note: cooldown.cooling
        ? `NVIDIA rejected its key recently, so the free models are out of the chain until ${cooldown.until?.slice(11, 16)} UTC and agent runs are starting on a paid vendor. Check the key below; a restart also clears it.`
        : null,
      max: FREE_LADDER_MAX,
      // Verified first, then still-listed, then everything else. A model this
      // app has probed is worth putting in front of one it has only seen the
      // id of, because the capability columns beside it are the reason to pick
      // one row over another.
      models,
      // A separate list, because they are separate models on a separate host
      // and neither can do the other's job. NVIDIA's chat catalogue does not
      // list them at all — they are Cloud Functions — so this is what this app
      // has verified rather than what the account returns.
      imageModels: IMAGE_MODELS,
      ladders: await Promise.all(LADDER_KEYS.map((key) => ladderFor(key, byId))),
    });
  } catch (err) {
    if (err instanceof AnalystError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * Sets one job's ladder — the free models to try for it, in order.
 *
 * Every id is checked against NVIDIA's own catalogue, which is the one thing
 * that catalogue can prove: is this still listed. It cannot say whether a
 * model takes tools, honours a schema or reads pictures — it returns `id`,
 * `object`, `created` and `owned_by` and nothing else — so those come from
 * `FREE_MODELS`, where each was proved against the endpoint by hand.
 *
 * **A rung that will not work for this job is said, not refused.** A model
 * that cannot call tools is a fine writer and a dead agent rung; one that
 * cannot see is useless for reading a screenshot and perfectly good at prose.
 * Which of those matters is the Owner's call, not this route's — except for
 * vision, where a model that cannot see cannot do the job at all and saving it
 * would mean paying Apify for a screenshot that nothing then looks at.
 */
settingsRouter.put("/models/nvidia/free", async (req, res, next) => {
  try {
    // `null` and `[]` are deliberately different, and conflating them is how a
    // deploy would switch free models back on for somebody who turned them off.
    // Null means *use whatever ships*; an empty array means *no free models,
    // I mean it*.
    const input = z
      .object({
        job: z.string().max(40),
        models: z.array(z.string().max(160)).max(FREE_LADDER_MAX).nullable(),
      })
      .parse(req.body ?? {});

    if (!isLadderKey(input.job)) return res.status(400).json({ error: "No such job." });
    const job = input.job;
    const label = ladderLabel(job);

    // Stored one object, edited one key at a time. Read-modify-write rather
    // than a whole-object PUT, because the alternative is a screen that has to
    // send eleven ladders to change one and silently reverts anything another
    // tab changed in between.
    const stored = await readFreeLadders();

    if (input.models === null) {
      delete stored[job];
      await writeLadders(stored);
      const shipped = await freeLadderFor(job);
      return res.json({
        job,
        ladder: shipped,
        source: await freeLadderSource(job),
        note:
          shipped.length > 0
            ? `Back to the shipped ladder for ${label.phrase}: ${shipped.join(" → ")}, then the paid floor.`
            : `${label.name} has no free ladder — it is not a job NVIDIA serves here.`,
      });
    }

    const wanted = [...new Set(input.models.map((id) => id.trim()).filter(Boolean))];

    if (wanted.length === 0) {
      // Stored, not deleted. A deleted key means "never decided" and would be
      // filled with the shipped ladder on the next read.
      stored[job] = [];
      await writeLadders(stored);
      return res.json({
        job,
        ladder: [],
        source: await freeLadderSource(job),
        note: `Free models off for ${label.phrase}. NVIDIA uses its own model for it, and the paid floor takes over when that fails.`,
      });
    }

    const apiKey = await providerKey("nvidia");
    if (!apiKey) return res.status(400).json({ error: "Connect an NVIDIA key first — a model can only be checked against your own account." });

    // Images are their own catalogue, and an id outside it has no address at
    // all: these are Cloud Functions, and the endpoint is a UUID this app
    // holds rather than a slug anybody can type. So this one is refused rather
    // than saved with a warning — unlike a chat model, there is nothing to try.
    if (job === "image") {
      for (const id of wanted) {
        const found = IMAGE_MODELS.find((model) => model.id === id);
        if (!found) {
          return res.status(400).json({ error: `“${id}” is not an image model this app can reach. Pick one from the list — NVIDIA serves these as Cloud Functions, so the endpoint has to be one this app already holds.` });
        }
      }
      stored[job] = wanted;
      await writeLadders(stored);
      const notServing = wanted.filter((id) => IMAGE_MODELS.find((model) => model.id === id)?.down);
      return res.json({
        job,
        ladder: wanted,
        source: await freeLadderSource(job),
        note:
          notServing.length > 0
            ? `Saved. ${notServing.join(", ")} would not serve when this app last checked, so ${notServing.length === 1 ? "that rung" : "those rungs"} may cost a wasted attempt before the next one is asked.`
            : "Saved. Pictures are drawn free on NVIDIA, and ChatGPT draws anything all of these refuse.",
      });
    }

    const models = await listNvidiaModels(apiKey);
    const byId = new Map(models.map((model) => [model.id, model]));
    for (const id of wanted) {
      const found = byId.get(id);
      if (!found) return res.status(400).json({ error: `NVIDIA has no model called “${id}”. Pick one from the list, or check the id at build.nvidia.com.` });
      // The one hard refusal. Everything else below is a warning, because
      // everything else is a judgement the Owner is allowed to make; this one
      // is not a judgement, it is a job the model cannot do. A blind model in
      // a picture ladder means an Apify screenshot bought and never read —
      // and that is true of the redesign call as much as of the looking, which
      // is why this asks `needsSight` rather than naming one job.
      if (needsSight(job) && found.known && !found.vision) {
        return res.status(400).json({ error: `“${id}” cannot look at a picture, so it cannot do ${label.phrase}. Pick one of the models marked as reading images.` });
      }
    }

    stored[job] = wanted;
    await writeLadders(stored);

    // Said rather than refused. Which of these matters is the Owner's call.
    const warnings: string[] = [];
    const noTools = wanted.filter((id) => byId.get(id)?.known && !byId.get(id)?.tools);
    if (job === "agent" && noTools.length > 0) {
      warnings.push(
        `${noTools.join(", ")} ${noTools.length === 1 ? "does" : "do"} not call tools, so ${noTools.length === 1 ? "it" : "they"} will fail an agent turn and be skipped to the next rung — fine for writing, wasted on an agent.`,
      );
    }
    const down = wanted.filter((id) => byId.get(id)?.down);
    if (down.length > 0) {
      warnings.push(`${down.join(", ")} would not serve when this app last checked, so ${down.length === 1 ? "that rung" : "those rungs"} may cost a wasted attempt.`);
    }
    const unknown = wanted.filter((id) => !byId.get(id)?.known);
    if (unknown.length > 0) {
      warnings.push(
        `${unknown.join(", ")} ${unknown.length === 1 ? "has" : "have"} not been checked by this app, so ${unknown.length === 1 ? "it is" : "they are"} asked cautiously — the answer's shape stated in words, and no reasoning effort on the wire.`,
      );
    }

    res.json({
      job,
      ladder: wanted,
      source: await freeLadderSource(job),
      note:
        warnings.length > 0
          ? `Saved. ${warnings.join(" ")}`
          : `Saved. ${label.name} goes down this ladder, and the paid floor — Claude, then ChatGPT, then Gemini — finishes anything all three refuse, carrying on from wherever the last one stopped.`,
    });
  } catch (err) {
    if (err instanceof AnalystError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * Writes the ladders back, or deletes the row when nothing is left in it.
 *
 * An object with no keys is not "every job switched off" — it is *no job
 * configured*, which is what an absent row already means. Storing `{}` would
 * be a row that reads as a decision and is not one, and the next person to
 * look at `nvidia.freeModels` would find an empty object where they expected
 * either a list or nothing at all.
 */
async function writeLadders(ladders: Partial<Record<LadderKey, string[]>>): Promise<void> {
  if (Object.keys(ladders).length === 0) {
    await deleteSetting(SETTING.NVIDIA_FREE_MODELS);
    return;
  }
  await setSetting(SETTING.NVIDIA_FREE_MODELS, JSON.stringify(ladders));
}

settingsRouter.delete("/models/:provider", async (req, res, next) => {
  try {
    const provider = req.params.provider;
    if (!isProviderKey(provider)) return res.status(404).json({ error: "No such model provider." });
    const definition = PROVIDERS[provider];
    if (guardEnv(definition.keySetting, `The ${definition.vendor} API key`, res)) return;

    await deleteSetting(definition.keySetting);
    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Which vendor does which job.
 *
 * Stored as only what differs from the shipped routing, so a default that
 * changes in a later deploy is picked up rather than frozen by a saved copy of
 * itself. A route to a vendor that cannot do the job is refused here rather
 * than dropped silently on read — the Owner should find out at the moment they
 * choose it, not by noticing months later that nothing changed.
 */
settingsRouter.put("/models/routes/:job", async (req, res, next) => {
  try {
    const job = req.params.job;
    if (!isModelJob(job)) return res.status(404).json({ error: "No such job." });

    const { provider } = z.object({ provider: z.string().max(40).nullable() }).parse(req.body);

    const routes: Partial<Record<ModelJob, ProviderKey>> = { ...(await readRoutes()) };
    if (provider === null) {
      delete routes[job];
    } else {
      if (!isProviderKey(provider)) return res.status(400).json({ error: "No such model provider." });
      if (!PROVIDERS[provider].jobs.includes(job)) {
        return res.status(400).json({ error: `${PROVIDERS[provider].name} can't do that job, so it can't be routed there.` });
      }
      routes[job] = provider;
    }

    if (Object.keys(routes).length === 0) await deleteSetting(SETTING.MODEL_ROUTES);
    else await setSetting(SETTING.MODEL_ROUTES, JSON.stringify(routes));

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Which *model* does which job.
 *
 * The sibling of the route above, and the answer to a different question: that
 * one picks the vendor, this one picks how much the job is worth paying for.
 * Reading the post runs once per arriving message and sorting a pasted prompt
 * has a right answer — neither is worth the rate a letter to a stranger is —
 * so both ship on the economy tier and this is how the Owner overrules that.
 *
 * A model with no published rate is refused here rather than dropped on read,
 * for the same reason a bad route is: an unpriced model prices at the most
 * expensive rate we know of, which is the safe direction for a budget and a
 * terrible place to discover a typo. A rate the Owner declared under
 * `models.pricing` (PUT /models/pricing/:model) counts as published.
 */
settingsRouter.put("/models/jobs/:job", async (req, res, next) => {
  try {
    const job = req.params.job;
    if (!isModelJob(job)) return res.status(404).json({ error: "No such job." });

    const { model } = z.object({ model: z.string().max(80).nullable() }).parse(req.body);

    const chosen: Partial<Record<ModelJob, string>> = { ...(await readJobModels()) };
    const trimmed = model?.trim();
    // Blank and null both mean "put it back on the shipped tier". A form that
    // sends an empty string when somebody clears a field is the normal case,
    // and storing "" would be a model name nothing can serve.
    if (!trimmed) {
      delete chosen[job];
    } else {
      const refused = await whyNotChoosable(trimmed);
      if (refused) return res.status(400).json({ error: refused });
      chosen[job] = trimmed;
    }

    if (Object.keys(chosen).length === 0) await deleteSetting(SETTING.MODEL_JOB_MODELS);
    else await setSetting(SETTING.MODEL_JOB_MODELS, JSON.stringify(chosen));

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * How agent tasks are sized: `off`, `rules` or `full`.
 *
 * `off` is the rollback that needs no deploy — every model goes back to being
 * chosen by the agent's rank. Stored even when it is the default, because
 * somebody who chose `full` on purpose has made a decision a later default
 * change should not quietly undo.
 */
settingsRouter.put("/models/levels/mode", async (req, res, next) => {
  try {
    const { mode } = z.object({ mode: z.enum(ROUTING_MODES as [RoutingMode, ...RoutingMode[]]) }).parse(req.body);
    await setSetting(SETTING.AGENT_ROUTING, mode);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Which model one paid vendor uses at one task level.
 *
 * The same rules as the per-job model above: blank or null puts the slot back
 * on what ships, and a model with no published rate is refused at the moment it
 * is chosen rather than dropped quietly on read.
 */
settingsRouter.put("/models/levels/:vendor/:level", async (req, res, next) => {
  try {
    const { vendor, level } = req.params;
    if (!isPaidProvider(vendor)) return res.status(404).json({ error: "Task levels apply to Claude, ChatGPT and Gemini only." });
    if (!isTaskLevel(level)) return res.status(404).json({ error: "No such task level." });

    const { model } = z.object({ model: z.string().max(80).nullable() }).parse(req.body);
    const trimmed = model?.trim();

    const chosen = { ...(await readTierModels()) };
    const levels = { ...(chosen[vendor] ?? {}) };
    if (!trimmed) {
      delete levels[level];
    } else {
      const refused = await whyNotChoosable(trimmed);
      if (refused) return res.status(400).json({ error: refused });
      levels[level] = trimmed;
    }
    if (Object.keys(levels).length === 0) delete chosen[vendor];
    else chosen[vendor] = levels;

    if (Object.keys(chosen).length === 0) await deleteSetting(SETTING.MODEL_TIER_MODELS);
    else await setSetting(SETTING.MODEL_TIER_MODELS, JSON.stringify(chosen));

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * The dearest rate a person may declare, in dollars per million tokens, on
 * either half. The dearest model any vendor here sells is $50 for output, so
 * a thousand is a decimal point in the wrong place rather than a price — and
 * stored, it would trip every ceiling the first time that model answered.
 */
const MAX_DECLARED_RATE = 1_000;

/** A model id as vendors spell them: `claude-opus-5-5`, `gpt-5.6-sol`, `moonshotai/kimi-k3`. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

const declaredRate = z.number().finite().min(0).max(MAX_DECLARED_RATE);

/**
 * Declares what one model costs, in `models.pricing`.
 *
 * The two refusals above have always told the Owner to "add one under
 * models.pricing first", and until Oct 2026 that could not be done: nothing
 * wrote the setting, and the guard did not read it. So a model released after
 * the price tables were written could not be chosen for a job or a level
 * without a deploy — the one thing an override setting exists to avoid. A rate
 * declared here is what `rateForModel` bills at, and what `isPricedModelAsync`
 * admits on, so the bill and the guard read the same number.
 *
 * Checked harder than the reader checks, because this is where a typo arrives:
 * a number, finite, not negative and under `MAX_DECLARED_RATE`. The reader
 * still drops a negative or non-numeric value that got in some other way. A
 * row that was not valid JSON is replaced rather than merged into — nothing
 * could read it anyway.
 */
settingsRouter.put("/models/pricing/:model", async (req, res, next) => {
  try {
    const model = req.params.model.trim();
    if (!model || model.length > 80 || !MODEL_ID.test(model)) {
      return res.status(400).json({ error: "That doesn't look like a model id." });
    }
    const parsed = z.object({ inputPerMTok: declaredRate, outputPerMTok: declaredRate }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: `A rate is dollars per million tokens: a number from 0 to ${MAX_DECLARED_RATE.toLocaleString("en-GB")}, for input and for output.`,
      });
    }

    const stored = readOverrides(await getSetting(SETTING.MODEL_PRICING), SETTING.MODEL_PRICING);
    stored[model] = { inputPerMTok: parsed.data.inputPerMTok, outputPerMTok: parsed.data.outputPerMTok };
    await setSetting(SETTING.MODEL_PRICING, JSON.stringify(stored));

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Takes a declared rate back, from whichever of the two settings holds it.
 *
 * A model the code prices goes back to its shipped rate. One it does not is
 * unpriced again: a job or a level that chose it falls back to what ships on
 * the next call, with a line in the log, rather than being billed at a guess.
 */
settingsRouter.delete("/models/pricing/:model", async (req, res, next) => {
  try {
    const model = req.params.model.trim();
    let found = false;
    for (const setting of [SETTING.MODEL_PRICING, SETTING.ANTHROPIC_PRICING]) {
      const stored = readOverrides(await getSetting(setting), setting);
      if (!Object.hasOwn(stored, model)) continue;
      found = true;
      delete stored[model];
      if (Object.keys(stored).length === 0) await deleteSetting(setting);
      else await setSetting(setting, JSON.stringify(stored));
    }
    if (!found) return res.status(404).json({ error: `No rate is declared here for ${model}.` });

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Google ----------------------------------------------------------------

settingsRouter.put("/google", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.GOOGLE_CLIENT_ID, "The Google OAuth client", res)) return;
    const { clientId, clientSecret } = z
      .object({
        clientId: z.string().min(10, "That doesn't look like a Google client ID"),
        clientSecret: z.string().min(10, "That doesn't look like a Google client secret"),
      })
      .parse(req.body);

    await setSetting(SETTING.GOOGLE_CLIENT_ID, clientId.trim());
    await setSetting(SETTING.GOOGLE_CLIENT_SECRET, clientSecret.trim(), { secret: true });
    clearGoogleTokenCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.get("/google/auth-url", async (req, res, next) => {
  try {
    // Only a path within this app, never an absolute URL — an open redirect is
    // not a feature worth having.
    const requested = typeof req.query.return === "string" ? req.query.return : "/settings";
    const returnTo = requested.startsWith("/") && !requested.startsWith("//") ? requested : "/settings";
    const appUrl = await getSetting(SETTING.APP_URL);
    res.json({ url: await buildAuthUrl(origin(req, appUrl), rememberState(returnTo)) });
  } catch (err) {
    if (err instanceof GoogleError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * Completes the consent redirect. Exported rather than mounted here because
 * Google sends the browser to the URI registered on the OAuth client, which
 * lives under /api/imports (see lib/google.ts → redirectUri) — moving the path
 * would mean re-registering it. It is a page navigation, not an API call, so
 * it answers with a redirect either way and carries the outcome in the query
 * string.
 */


settingsRouter.post("/google/disconnect", async (req, res, next) => {
  try {
    await deleteSetting(SETTING.GOOGLE_REFRESH_TOKEN);
    await deleteSetting(SETTING.GOOGLE_ACCOUNT);
    clearGoogleTokenCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// Removes the client itself, which implies disconnecting the account.
settingsRouter.delete("/google", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.GOOGLE_CLIENT_ID, "The Google OAuth client", res)) return;
    await Promise.all([
      deleteSetting(SETTING.GOOGLE_CLIENT_ID),
      deleteSetting(SETTING.GOOGLE_CLIENT_SECRET),
      deleteSetting(SETTING.GOOGLE_REFRESH_TOKEN),
      deleteSetting(SETTING.GOOGLE_ACCOUNT),
    ]);
    clearGoogleTokenCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Stripe ----------------------------------------------------------------

settingsRouter.put("/stripe", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.STRIPE_SECRET_KEY, "The Stripe secret key", res)) return;
    const { secretKey, webhookSecret } = z
      .object({
        secretKey: z.string().min(10, "That doesn't look like a Stripe secret key"),
        webhookSecret: z.string().optional(),
      })
      .parse(req.body);

    try {
      await verifyStripeKey(secretKey.trim());
    } catch (err) {
      return res.status(400).json({ error: `Stripe rejected that key: ${(err as Error).message}` });
    }

    await setSetting(SETTING.STRIPE_SECRET_KEY, secretKey.trim(), { secret: true });
    if (webhookSecret?.trim()) await setSetting(SETTING.STRIPE_WEBHOOK_SECRET, webhookSecret.trim(), { secret: true });
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/stripe", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.STRIPE_SECRET_KEY, "The Stripe secret key", res)) return;
    await Promise.all([deleteSetting(SETTING.STRIPE_SECRET_KEY), deleteSetting(SETTING.STRIPE_WEBHOOK_SECRET)]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Cloudinary ------------------------------------------------------------

settingsRouter.put("/cloudinary", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.CLOUDINARY_CLOUD_NAME, "The Cloudinary credentials", res)) return;
    const { cloudName, apiKey, apiSecret } = z
      .object({
        cloudName: z.string().min(2),
        apiKey: z.string().min(4),
        apiSecret: z.string().min(4),
      })
      .parse(req.body);

    await setSetting(SETTING.CLOUDINARY_CLOUD_NAME, cloudName.trim());
    await setSetting(SETTING.CLOUDINARY_API_KEY, apiKey.trim());
    await setSetting(SETTING.CLOUDINARY_API_SECRET, apiSecret.trim(), { secret: true });
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/cloudinary", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.CLOUDINARY_CLOUD_NAME, "The Cloudinary credentials", res)) return;
    await Promise.all([
      deleteSetting(SETTING.CLOUDINARY_CLOUD_NAME),
      deleteSetting(SETTING.CLOUDINARY_API_KEY),
      deleteSetting(SETTING.CLOUDINARY_API_SECRET),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Publishing --------------------------------------------------------------
//
// The publish router's outside credentials: see services/publishingSettings.ts.

settingsRouter.put("/publishing/routes", async (req, res, next) => {
  try {
    const { disabled } = z.object({ disabled: z.array(z.string()) }).parse(req.body);
    await saveDisabledRoutes(disabled);
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof PublishingInputError) return res.status(409).json({ error: err.message });
    next(err);
  }
});

settingsRouter.post("/publishing/recheck", async (req, res, next) => {
  try {
    forgetAppIdentities();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.put("/publishing/:group", async (req, res, next) => {
  try {
    const group = String(req.params.group);
    if (!isPublishingGroup(group)) return res.status(404).json({ error: "No such publishing connection." });
    const { values } = z.object({ values: z.record(z.string().max(10_000)) }).parse(req.body);
    await savePublishingGroup(group, values);
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof PublishingInputError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

settingsRouter.delete("/publishing/:group", async (req, res, next) => {
  try {
    const group = String(req.params.group);
    if (!isPublishingGroup(group)) return res.status(404).json({ error: "No such publishing connection." });
    await clearPublishingGroup(group);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Email -----------------------------------------------------------------

settingsRouter.put("/email", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.SMTP_HOST, "The mail server settings", res)) return;
    const input = z
      .object({
        host: z.string().min(3),
        port: z.number().int().min(1).max(65535).default(587),
        secure: z.boolean().optional(),
        user: z.string().min(3),
        password: z.string().min(1),
        fromName: z.string().min(1).default("DakyXTech"),
        fromEmail: z.string().email(),
        replyTo: z.string().email().or(z.literal("")).optional(),
        signature: z.string().max(600).optional(),
      })
      .parse(req.body);

    // Checked against the server before it is stored, so a wrong password
    // fails on this screen rather than silently at 8am inside a sequence.
    await verifySmtp({
      host: input.host.trim(),
      port: input.port,
      secure: input.secure ?? input.port === 465,
      user: input.user.trim(),
      password: input.password,
      fromName: input.fromName,
      fromEmail: input.fromEmail,
      replyTo: input.replyTo || null,
    });

    await setSetting(SETTING.SMTP_HOST, input.host.trim());
    await setSetting(SETTING.SMTP_PORT, String(input.port));
    await setSetting(SETTING.SMTP_SECURE, String(input.secure ?? input.port === 465));
    await setSetting(SETTING.SMTP_USER, input.user.trim());
    await setSetting(SETTING.SMTP_PASSWORD, input.password, { secret: true });
    await setSetting(SETTING.MAIL_FROM_NAME, input.fromName.trim());
    await setSetting(SETTING.MAIL_FROM_EMAIL, input.fromEmail.trim());
    if (input.replyTo !== undefined) {
      if (input.replyTo) await setSetting(SETTING.MAIL_REPLY_TO, input.replyTo.trim());
      else await deleteSetting(SETTING.MAIL_REPLY_TO);
    }
    if (input.signature !== undefined) await setSetting(SETTING.MAIL_SIGNATURE, input.signature);
    // Connecting a mailbox is also choosing it: whatever was sending before,
    // this is what sends now.
    await setSetting(SETTING.MAIL_TRANSPORT, "SMTP");

    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof MailerError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// --- Reading the inbox ------------------------------------------------------
//
// The other half of the mailbox. Kept in its own block rather than folded into
// the SMTP one above because the two fail independently: a mailbox that sends
// perfectly can be unreadable (a provider with IMAP switched off, an App
// Password scoped to sending), and saying "email is connected" for both would
// hide exactly that.

/**
 * What connecting the reader would look like, filled in from what is already
 * stored.
 *
 * Offered rather than demanded. The host is the SMTP host with `smtp` swapped
 * for `imap` on every provider this company is likely to meet, the port is
 * 993, and the password is usually the same App Password already pasted in for
 * sending — so the form arrives filled in and the Owner confirms it, which is
 * the difference between connecting mail in a minute and connecting it in an
 * evening.
 */
settingsRouter.get("/inbox/suggestion", async (_req, res, next) => {
  try {
    const [smtpHost, smtpUser] = await Promise.all([getSetting(SETTING.SMTP_HOST), getSetting(SETTING.SMTP_USER)]);
    const suggestion = suggestFromSmtp(smtpHost);
    res.json({
      ...(suggestion ?? { host: "", port: 993, secure: true }),
      user: smtpUser ?? "",
      /** True when there is an SMTP password stored that this could reuse. */
      canReusePassword: Boolean(await getSetting(SETTING.SMTP_PASSWORD)),
      from: smtpHost ? "smtp" : null,
    });
  } catch (err) {
    next(err);
  }
});

settingsRouter.put("/inbox", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.IMAP_HOST, "The inbox settings", res)) return;
    const input = z
      .object({
        host: z.string().min(3),
        port: z.number().int().min(1).max(65535).default(993),
        secure: z.boolean().optional(),
        user: z.string().min(3),
        /** Blank means "use the SMTP password", which is the usual answer. */
        password: z.string().optional(),
        sentFolder: z.string().max(120).optional(),
        backfillDays: z.number().int().min(1).max(365).optional(),
        triage: z.boolean().optional(),
        autoRoute: z.boolean().optional(),
        ownDomains: z.string().max(400).optional(),
      })
      .parse(req.body);

    const password = input.password?.trim() || (await getSetting(SETTING.SMTP_PASSWORD));
    if (!password) {
      return res.status(400).json({ error: "No password for the mailbox, and none stored for sending to borrow." });
    }

    // Proved against the real server before it is stored, exactly as SMTP is.
    // The folder list that comes back is what the Sent-folder dropdown is
    // built from, so the Owner picks a name the server actually has.
    const verification = await verifyImap({
      host: input.host.trim(),
      port: input.port,
      secure: input.secure ?? input.port === 993,
      user: input.user.trim(),
      password,
      sentFolder: input.sentFolder?.trim() || null,
    });

    await setSetting(SETTING.IMAP_HOST, input.host.trim());
    await setSetting(SETTING.IMAP_PORT, String(input.port));
    await setSetting(SETTING.IMAP_SECURE, String(input.secure ?? input.port === 993));
    await setSetting(SETTING.IMAP_USER, input.user.trim());
    await setSetting(SETTING.IMAP_PASSWORD, password, { secret: true });
    await setSetting(SETTING.IMAP_ENABLED, "true");
    // Stored as the server spells it, not as it was typed. A name that differs
    // by a case or a delimiter opens nothing, and the failure is silent.
    if (verification.sentFolder) await setSetting(SETTING.IMAP_SENT_FOLDER, verification.sentFolder);
    else await deleteSetting(SETTING.IMAP_SENT_FOLDER);
    if (input.backfillDays !== undefined) await setSetting(SETTING.MAIL_BACKFILL_DAYS, String(input.backfillDays));
    if (input.triage !== undefined) await setSetting(SETTING.MAIL_TRIAGE, String(input.triage));
    if (input.autoRoute !== undefined) await setSetting(SETTING.MAIL_AUTOROUTE, String(input.autoRoute));
    if (input.ownDomains !== undefined) await setSetting(SETTING.MAIL_OWN_DOMAINS, input.ownDomains.trim());

    // Reconnect now rather than on a timer, so pasting a password visibly does
    // something: the watcher comes up and the first read starts before the
    // person has looked away from the screen.
    await restartWatcher();

    res.json({ ...(await describeAll(req)), verification });
  } catch (err) {
    if (err instanceof ImapError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/** Switches reading off without throwing the credentials away. */
settingsRouter.post("/inbox/pause", async (req, res, next) => {
  try {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    await setSetting(SETTING.IMAP_ENABLED, String(enabled));
    await restartWatcher();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/inbox", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.IMAP_HOST, "The inbox settings", res)) return;
    for (const key of [
      SETTING.IMAP_HOST,
      SETTING.IMAP_PORT,
      SETTING.IMAP_SECURE,
      SETTING.IMAP_USER,
      SETTING.IMAP_PASSWORD,
      SETTING.IMAP_SENT_FOLDER,
      SETTING.IMAP_ENABLED,
    ]) {
      await deleteSetting(key);
    }
    // The cursors go too. Reconnecting a different mailbox and resuming from
    // another one's UID would silently skip everything below that number.
    await prisma.mailSyncState.deleteMany({});
    await restartWatcher();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Hostinger Agentic Mail ------------------------------------------------

/**
 * The one-field path. A token is all that is asked for: the mailbox it may send
 * from is read back from Hostinger and stored, rather than typed in and got
 * wrong. Sending afterwards goes through the MCP server — see
 * lib/hostingerMail.ts for what happens when that server can't be reached.
 *
 * Re-postable without the token, which is how the mailbox is switched on an
 * account that has more than one.
 */
settingsRouter.put("/email/hostinger", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HOSTINGER_MAIL_TOKEN, "The Hostinger mail token", res)) return;
    // Saving a token that a pinned transport would then ignore is worse than
    // refusing: mail would look connected and still go out the other way.
    if (isEnvManaged(SETTING.MAIL_TRANSPORT) && (await getSetting(SETTING.MAIL_TRANSPORT)) !== "HOSTINGER") {
      return res.status(409).json({ error: "MAIL_TRANSPORT is pinned to SMTP by an environment variable. Change it in Railway first." });
    }
    const input = z
      .object({
        token: z.string().min(10, "That doesn't look like a Hostinger API token").optional(),
        /** Only needed when the token can reach more than one mailbox. */
        mailboxId: z.string().min(1).optional(),
        fromName: z.string().min(1).max(120).optional(),
        replyTo: z.string().email().or(z.literal("")).optional(),
        signature: z.string().max(600).optional(),
      })
      .parse(req.body);

    const token = input.token?.trim() || (await getSetting(SETTING.HOSTINGER_MAIL_TOKEN));
    if (!token) return res.status(400).json({ error: "Paste the Hostinger API token first." });

    // Verified before anything is stored, so a bad paste fails on this screen
    // rather than at 8am inside a sequence.
    const mailboxes = await fetchMailboxes(token);
    const current = await getSetting(SETTING.HOSTINGER_MAILBOX_ID);
    const chosen =
      mailboxes.find((box) => box.resourceId === input.mailboxId) ??
      mailboxes.find((box) => box.resourceId === current) ??
      mailboxes[0];

    await setSetting(SETTING.HOSTINGER_MAIL_TOKEN, token, { secret: true });
    await setSetting(SETTING.HOSTINGER_MAILBOX_ID, chosen.resourceId);
    await setSetting(SETTING.HOSTINGER_MAILBOX_ADDRESS, chosen.address);
    // The rest of the app reads the from-address from one place, whichever
    // transport put it there.
    await setSetting(SETTING.MAIL_FROM_EMAIL, chosen.address);
    if (input.fromName?.trim()) await setSetting(SETTING.MAIL_FROM_NAME, input.fromName.trim());
    else if (!(await getSetting(SETTING.MAIL_FROM_NAME))) await setSetting(SETTING.MAIL_FROM_NAME, "DakyXTech");
    if (input.replyTo !== undefined) {
      if (input.replyTo) await setSetting(SETTING.MAIL_REPLY_TO, input.replyTo.trim());
      else await deleteSetting(SETTING.MAIL_REPLY_TO);
    }
    if (input.signature !== undefined) await setSetting(SETTING.MAIL_SIGNATURE, input.signature);
    await setSetting(SETTING.MAIL_TRANSPORT, "HOSTINGER");

    hostingerCache = null;
    clearHostingerSession();
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof HostingerMailError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/** Hands sending back to SMTP, if that is connected; otherwise nothing sends. */
settingsRouter.delete("/email/hostinger", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HOSTINGER_MAIL_TOKEN, "The Hostinger mail token", res)) return;
    await Promise.all([
      deleteSetting(SETTING.HOSTINGER_MAIL_TOKEN),
      deleteSetting(SETTING.HOSTINGER_MAILBOX_ID),
      deleteSetting(SETTING.HOSTINGER_MAILBOX_ADDRESS),
    ]);
    await setSetting(SETTING.MAIL_TRANSPORT, "SMTP");
    hostingerCache = null;
    clearHostingerSession();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * What the server has tried to send lately, and whether the mail server took
 * each one (MailDelivery, written by lib/mailer.ts on every send).
 */
settingsRouter.get("/email/deliveries", async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 7 * 86_400_000);
    const [recent, sent, failed] = await Promise.all([
      prisma.mailDelivery.findMany({
        orderBy: { createdAt: "desc" },
        take: 25,
        select: { id: true, toEmail: true, subject: true, category: true, status: true, attempts: true, error: true, createdAt: true },
      }),
      prisma.mailDelivery.count({ where: { status: "SENT", createdAt: { gte: since } } }),
      prisma.mailDelivery.count({ where: { status: "FAILED", createdAt: { gte: since } } }),
    ]);
    res.json({ recent, lastWeek: { sent, failed } });
  } catch (err) {
    next(err);
  }
});

/** Proves the whole path works, end to end, by sending one real email. */
settingsRouter.post("/email/test", async (req, res, next) => {
  try {
    const { to } = z.object({ to: z.string().email() }).parse(req.body);
    // On the live identity, not the shipped defaults: a test whose letterhead
    // says something different from a real email is not a test of anything.
    const [sign, profile, shell] = await Promise.all([signature(), companyProfile(), logoSources(false)]);
    const body = `This is a test from ${profile.displayName} OS.\n\nIf you are reading it, the mailbox is connected and the app can send on your behalf — proposals, invoices, deliverables and sequences will all go out through this address.`;
    await sendMail({
      to,
      subject: `${profile.displayName} OS — mail is working`,
      html: toHtml(body, sign, null, { profile, ...shell }),
      text: toText(body, sign, null, profile),
      category: "settings:test",
    });
    res.json({ ok: true, to });
  } catch (err) {
    if (err instanceof MailerError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

settingsRouter.delete("/email", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.SMTP_HOST, "The mail server settings", res)) return;
    await Promise.all([
      deleteSetting(SETTING.SMTP_HOST),
      deleteSetting(SETTING.SMTP_PORT),
      deleteSetting(SETTING.SMTP_SECURE),
      deleteSetting(SETTING.SMTP_USER),
      deleteSetting(SETTING.SMTP_PASSWORD),
      deleteSetting(SETTING.MAIL_FROM_NAME),
      deleteSetting(SETTING.MAIL_FROM_EMAIL),
      deleteSetting(SETTING.MAIL_REPLY_TO),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- General ---------------------------------------------------------------

settingsRouter.put("/general", async (req, res, next) => {
  try {
    const { appUrl, timezone } = z
      .object({
        appUrl: z.string().url("That isn't a valid URL").or(z.literal("")).optional(),
        timezone: z.string().min(1).optional(),
      })
      .parse(req.body);

    if (appUrl !== undefined && !isEnvManaged(SETTING.APP_URL)) {
      if (appUrl) await setSetting(SETTING.APP_URL, appUrl.replace(/\/$/, ""));
      else await deleteSetting(SETTING.APP_URL);
    }
    if (timezone) await setSetting(SETTING.DEFAULT_TIMEZONE, timezone);

    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});


// --- Alerts (Slack) --------------------------------------------------------

settingsRouter.put("/slack", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.SLACK_WEBHOOK_URL, "The Slack connection", res)) return;
    const { webhookUrl, botToken, defaultChannel, signingSecret, approvers } = z
      .object({
        webhookUrl: z.string().optional(),
        botToken: z.string().optional(),
        defaultChannel: z.string().max(80).optional(),
        /** Slack app → Basic Information → Signing Secret. Lets Slack talk back. */
        signingSecret: z.string().max(200).optional(),
        /** Slack user ids allowed to decide a hire. Empty means anyone in the channel. */
        approvers: z.array(z.string().max(32)).max(20).optional(),
      })
      .parse(req.body);

    // Verified before it is stored, so a typo is caught here rather than the
    // first time an alert silently fails to arrive.
    if (botToken?.trim()) {
      try {
        await verifySlack({ token: botToken.trim() });
      } catch (err) {
        return res.status(400).json({ error: (err as SlackError).message });
      }
      await setSetting(SETTING.SLACK_BOT_TOKEN, botToken.trim(), { secret: true });
    }

    if (webhookUrl?.trim()) {
      try {
        await verifySlack({ webhookUrl: webhookUrl.trim() });
      } catch (err) {
        return res.status(400).json({ error: (err as SlackError).message });
      }
      await setSetting(SETTING.SLACK_WEBHOOK_URL, webhookUrl.trim(), { secret: true });
    }

    if (defaultChannel !== undefined) {
      if (defaultChannel.trim()) await setSetting(SETTING.SLACK_DEFAULT_CHANNEL, defaultChannel.trim());
      else await deleteSetting(SETTING.SLACK_DEFAULT_CHANNEL);
    }

    // Not verified against Slack, because there is nothing to verify it
    // against — a signing secret is only ever proved by a request arriving and
    // matching. What *is* checked is the shape, since the commonest mistake is
    // pasting the app's Verification Token or Client Secret instead.
    if (signingSecret !== undefined) {
      if (guardEnv(SETTING.SLACK_SIGNING_SECRET, "The Slack signing secret", res)) return;
      const value = signingSecret.trim();
      if (value) {
        if (!/^[0-9a-f]{16,}$/i.test(value)) {
          return res.status(400).json({
            error: "That doesn't look like a Slack signing secret — they're a long string of hex. Find it under your Slack app → Basic Information → App Credentials → Signing Secret.",
          });
        }
        await setSetting(SETTING.SLACK_SIGNING_SECRET, value, { secret: true });
      } else {
        await deleteSetting(SETTING.SLACK_SIGNING_SECRET);
      }
    }

    if (approvers !== undefined) {
      const ids = approvers.map((id) => id.trim().toUpperCase()).filter(Boolean);
      if (ids.length > 0) await setSetting(SETTING.SLACK_APPROVERS, ids.join(","));
      else await deleteSetting(SETTING.SLACK_APPROVERS);
    }

    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * What is actually wrong with Slack, in the words that name the fix.
 *
 * Written because *"when I decide, nothing happens in Slack"* is the one
 * symptom that five unrelated faults all produce, four of which leave no trace
 * anywhere the Owner can see — a bot token with no default channel, a bot
 * never invited to the channel, a missing signing secret, Interactivity never
 * switched on. `services/slackHealth.ts` argues each of them out.
 *
 * A read, and only a read: it never posts, because a check that puts a message
 * in the channel every time somebody opens Settings is a check that gets
 * turned off. The test message and `/dakyworld ping` are the deliberate acts.
 */
settingsRouter.get("/slack/health", async (_req, res, next) => {
  try {
    res.json(await slackHealth());
  } catch (err) {
    next(err);
  }
});

/** Puts a real message in the channel — the only honest test of a webhook URL. */
settingsRouter.post("/slack/test", async (req, res, next) => {
  try {
    const { channel } = z.object({ channel: z.string().max(80).optional() }).parse(req.body ?? {});
    const result = await sendSlack({
      title: "DakyXTech OS",
      text: "Slack is connected. Alerts about captures, sequences and escalations will arrive here.",
      channel: channel ?? null,
    });
    if (!result.delivered) return res.status(400).json({ error: "Slack isn't connected yet." });
    res.json(result);
  } catch (err) {
    if (err instanceof SlackError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/**
 * What the queue has tried to send, and what became of it.
 *
 * The point of the whole delivery queue is that a message nobody received is
 * visible from inside the app rather than only in a log, and this is the route
 * that makes that true.
 */
settingsRouter.get("/slack/deliveries", async (req, res, next) => {
  try {
    const query = z
      .object({
        status: z.string().optional(),
        subjectType: z.string().max(40).optional(),
        subjectId: z.string().max(60).optional(),
        sinceDays: z.coerce.number().int().min(1).max(90).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query ?? {});

    const statuses = (query.status ?? "")
      .split(",")
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean) as SlackDeliveryStatus[];

    res.json(
      await deliveryHistory({
        status: statuses.length ? statuses : undefined,
        subjectType: query.subjectType,
        subjectId: query.subjectId,
        since: query.sinceDays ? new Date(Date.now() - query.sinceDays * 86_400_000) : undefined,
        limit: query.limit,
      }),
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Sends a given-up message again, because somebody fixed what was wrong.
 *
 * Refuses anything the queue will get to on its own, and refuses a delivered
 * message outright: the button exists to rescue a message, not to post a
 * second copy of one that arrived.
 */
settingsRouter.post("/slack/deliveries/:id/retry", async (req, res, next) => {
  try {
    const delivery = await retrySlackDelivery(req.params.id, req.dbUser?.id ?? null);
    res.json(delivery);
  } catch (err) {
    if (err instanceof DeliveryNotRetryable) return res.status(409).json({ error: err.message });
    next(err);
  }
});

settingsRouter.delete("/slack", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.SLACK_WEBHOOK_URL, "The Slack connection", res)) return;
    await Promise.all([
      deleteSetting(SETTING.SLACK_WEBHOOK_URL),
      deleteSetting(SETTING.SLACK_BOT_TOKEN),
      deleteSetting(SETTING.SLACK_DEFAULT_CHANNEL),
      deleteSetting(SETTING.SLACK_SIGNING_SECRET),
      deleteSetting(SETTING.SLACK_APPROVERS),
    ]);
    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Developer (GitHub) ----------------------------------------------------

settingsRouter.put("/github", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.GITHUB_TOKEN, "The GitHub token", res)) return;
    const { token, owner } = z
      .object({ token: z.string().min(8, "That doesn't look like a GitHub token").optional(), owner: z.string().max(80).optional() })
      .parse(req.body);

    if (token?.trim()) {
      try {
        await verifyGitHubToken(token.trim());
      } catch (err) {
        return res.status(400).json({ error: `GitHub rejected that token: ${(err as GitHubError).message}` });
      }
      await setSetting(SETTING.GITHUB_TOKEN, token.trim(), { secret: true });
    }

    if (owner !== undefined) {
      if (owner.trim()) await setSetting(SETTING.GITHUB_OWNER, owner.trim());
      else await deleteSetting(SETTING.GITHUB_OWNER);
    }

    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/github", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.GITHUB_TOKEN, "The GitHub token", res)) return;
    await Promise.all([deleteSetting(SETTING.GITHUB_TOKEN), deleteSetting(SETTING.GITHUB_OWNER)]);
    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Calendar --------------------------------------------------------------

settingsRouter.put("/calendar", async (req, res, next) => {
  try {
    const { calendarId } = z.object({ calendarId: z.string().max(200) }).parse(req.body);
    if (calendarId.trim() && calendarId.trim() !== "primary") await setSetting(SETTING.GOOGLE_CALENDAR_ID, calendarId.trim());
    else await deleteSetting(SETTING.GOOGLE_CALENDAR_ID);
    clearReadinessCache();
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Webhooks --------------------------------------------------------------

settingsRouter.put("/webhooks", async (req, res, next) => {
  try {
    const { leadSource } = z.object({ leadSource: z.string().max(40) }).parse(req.body);
    if (leadSource.trim()) await setSetting(SETTING.WEBHOOK_LEAD_SOURCE, leadSource.trim().toUpperCase());
    else await deleteSetting(SETTING.WEBHOOK_LEAD_SOURCE);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Mints a new shared secret. Every sender has to be updated afterwards, which
 * the UI says before it lets this happen — a rotation nobody follows up looks
 * exactly like an endpoint that has stopped working.
 */
settingsRouter.post("/webhooks/rotate", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.WEBHOOK_SECRET, "The webhook secret", res)) return;
    const secret = await rotateWebhookSecret();
    // Returned in full exactly once — it is not readable again afterwards.
    res.json({ secret, snapshot: await describeAll(req) });
  } catch (err) {
    next(err);
  }
});

// --- System (the company's own details) ------------------------------------

/**
 * One address, one phone number, one logo.
 *
 * Everything the company says about itself used to be a constant in
 * `services/dakyworld.ts`: correct, single-sourced, and only changeable by a
 * developer with a deploy. This is the same single source made editable —
 * see services/systemProfile.ts for what reads it.
 *
 * There is no env-managed guard here, unlike every credential above. These are
 * not secrets and there is no deployment reason to pin them; the reason the
 * screen exists is that the Owner changes them.
 */
const profileInput = z.object({
  name: z.string().max(80).optional(),
  displayName: z.string().max(80).optional(),
  legalName: z.string().max(120).optional(),
  tagline: z.string().max(160).optional(),
  footerLine: z.string().max(120).optional(),
  promise: z.string().max(160).optional(),
  positioning: z.string().max(300).optional(),
  location: z.string().max(120).optional(),
  addressLines: z.array(z.string().max(120)).max(6).optional(),
  email: z.string().email("That isn't a valid email address").or(z.literal("")).optional(),
  phone: z.string().max(40).optional(),
  phoneAlt: z.string().max(40).optional(),
  whatsapp: z.string().max(40).optional(),
  web: z.string().max(120).optional(),
  social: z
    .object({
      linkedin: z.string().max(200).optional(),
      x: z.string().max(200).optional(),
      instagram: z.string().max(200).optional(),
      facebook: z.string().max(200).optional(),
      youtube: z.string().max(200).optional(),
    })
    .optional(),
  currency: z.string().max(6).optional(),
  registrationNumber: z.string().max(60).optional(),
  vatNumber: z.string().max(60).optional(),
});

/**
 * The business context: what this company sells, read from its own website.
 *
 * Two routes and no form. There is nothing here for a person to type — the
 * website is the source, and a field somebody could edit here would be a
 * second answer to a question the site already answers, which is how the
 * catalogue came to be a year out of date in the first place. What the screen
 * shows is what every agent is currently told, when it was last read, and a
 * button to read it again.
 */
settingsRouter.get("/business", async (_req, res, next) => {
  try {
    res.json(await businessContextStatus());
  } catch (err) {
    next(err);
  }
});

settingsRouter.post("/business/sync", async (req, res, next) => {
  try {
    // `force` re-reads even when the site has not changed since the last sync —
    // which is what somebody pressing the button after fixing a wrong price
    // actually wants, and the fingerprint check would otherwise refuse.
    const force = req.body?.force === true;
    const result = await syncBusinessOffer({ force });
    res.json({ ...result, ...(await businessContextStatus()) });
  } catch (err) {
    next(err);
  }
});

settingsRouter.put("/system", async (req, res, next) => {
  try {
    const input = profileInput.parse(req.body);
    await saveCompanyProfile(input);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * A logo, as a data URL in the JSON body.
 *
 * The same shape `/api/imports` uses for a workbook, and for the same reason:
 * nothing else in this API takes multipart, and one upload path is easier to
 * reason about than two. 1 MB is a generous ceiling for a lock-up that rides
 * along on every email — a master export belongs in `assets/brand/`, not here.
 */
const MAX_LOGO_BYTES = 1_000_000;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp", "image/gif"];

settingsRouter.put("/system/brand/:slot", async (req, res, next) => {
  try {
    const slot = req.params.slot as BrandSlot;
    if (!BRAND_SLOTS.some((entry) => entry.slot === slot)) {
      return res.status(404).json({ error: `There is no brand slot called ${req.params.slot}.` });
    }
    const { dataUrl } = z.object({ dataUrl: z.string().min(20) }).parse(req.body);

    const match = /^data:([\w/+.-]+);base64,(.+)$/s.exec(dataUrl.trim());
    if (!match) return res.status(400).json({ error: "That doesn't look like an image — re-pick the file." });
    if (!LOGO_TYPES.includes(match[1])) {
      return res.status(400).json({ error: `${match[1]} isn't an image type email clients render. Use PNG, JPEG, SVG, WebP or GIF.` });
    }
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length > MAX_LOGO_BYTES) {
      return res.status(400).json({ error: "That file is over 1 MB. Export a smaller cut — this rides along on every email." });
    }
    // The type above is whatever the caller typed into the front of the data
    // URL, not a fact about the bytes. This checks the bytes, which matters
    // most for SVG: it is markup, it can carry a script, and this artwork is
    // rendered into the OS UI, into email and onto every generated document.
    assertImageBytes(bytes, match[1]);

    await saveBrandImage(slot, dataUrl.trim());
    res.json(await describeAll(req));
  } catch (err) {
    if (err instanceof FileTypeError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

/** Removes an upload, which falls the slot back to the artwork shipped on disk. */
settingsRouter.delete("/system/brand/:slot", async (req, res, next) => {
  try {
    const slot = req.params.slot as BrandSlot;
    if (!BRAND_SLOTS.some((entry) => entry.slot === slot)) {
      return res.status(404).json({ error: `There is no brand slot called ${req.params.slot}.` });
    }
    await deleteBrandImage(slot);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// --- Paystack and Hubtel ---------------------------------------------------
//
// Stripe does not acquire in Ghana, and every invoice this system produces is
// in GHS. Two rails rather than one because a business here commonly has one
// and not the other, and because they answer different questions: a hosted page
// for somebody comfortable paying on the web, a prompt on the handset for
// somebody who is not.

/** The slot each mode's key lives in. The original slot is the live one. */
const PAYSTACK_SLOT: Record<PaystackMode, string> = {
  live: SETTING.PAYSTACK_SECRET_KEY,
  test: SETTING.PAYSTACK_TEST_SECRET_KEY,
};
const PAYSTACK_PUBLIC_SLOT: Record<PaystackMode, string> = {
  live: SETTING.PAYSTACK_LIVE_PUBLIC_KEY,
  test: SETTING.PAYSTACK_TEST_PUBLIC_KEY,
};

// The key's own prefix decides which slot it goes in, so there is nothing to
// pick and no way to file a live key as the test one.
settingsRouter.put("/paystack", async (req, res, next) => {
  try {
    // Any of the three may be sent alone: a secret key, a public key, the
    // default callback URL. Each is checked before anything is stored.
    const body = z.object({
      secretKey: z.string().trim().optional(),
      publicKey: z.string().trim().optional(),
      callbackUrl: z.string().trim().optional(),
    }).parse(req.body);
    const publicKey = body.publicKey || null;
    if (publicKey && !/^pk_(test|live)_[A-Za-z0-9]+$/.test(publicKey)) {
      return res.status(400).json({ error: "A Paystack public key starts with pk_test_ or pk_live_." });
    }
    const publicMode: PaystackMode | null = publicKey ? (publicKey.startsWith("pk_live_") ? "live" : "test") : null;
    if (body.secretKey && publicMode && !body.secretKey.startsWith(`sk_${publicMode}_`)) {
      return res.status(400).json({ error: "The secret and public keys are from different modes. Paste both from the same tab of the Paystack dashboard." });
    }
    if (body.callbackUrl !== undefined && body.callbackUrl !== "") {
      let parsed: URL;
      try { parsed = new URL(body.callbackUrl); } catch { return res.status(400).json({ error: "The callback URL isn't a valid address." }); }
      if (parsed.protocol !== "https:" && process.env.NODE_ENV === "production") return res.status(400).json({ error: "The callback URL must use https." });
    }
    if (publicMode && guardEnv(PAYSTACK_PUBLIC_SLOT[publicMode], `The Paystack ${publicMode} public key`, res)) return;
    if (body.callbackUrl !== undefined && guardEnv(SETTING.PAYSTACK_CALLBACK_URL, "The Paystack callback URL", res)) return;

    if (!body.secretKey) {
      if (!publicKey && body.callbackUrl === undefined) return res.status(400).json({ error: "Nothing to save." });
      if (publicMode && publicKey) await setSetting(PAYSTACK_PUBLIC_SLOT[publicMode], publicKey);
      if (body.callbackUrl !== undefined) {
        if (body.callbackUrl) await setSetting(SETTING.PAYSTACK_CALLBACK_URL, body.callbackUrl);
        else await deleteSetting(SETTING.PAYSTACK_CALLBACK_URL);
      }
      return res.json(await describeAll(req));
    }

    const key = body.secretKey;
    if (key.length < 10) return res.status(400).json({ error: "That doesn't look like a Paystack secret key" });
    const mode: PaystackMode = key.startsWith("sk_live_") ? "live" : "test";
    if (guardEnv(PAYSTACK_SLOT[mode], `The Paystack ${mode} key`, res)) return;

    try {
      await verifyPaystackKey(key);
    } catch (err) {
      return res.status(400).json({ error: `Paystack rejected that key: ${(err as Error).message}` });
    }

    // Before the switch there was one slot, and it may hold a test key. Move
    // that out of the way rather than overwrite it or leave a second copy.
    const legacy = await getSetting(SETTING.PAYSTACK_SECRET_KEY);
    if (legacy?.startsWith("sk_test_") && !isEnvManaged(SETTING.PAYSTACK_SECRET_KEY)) {
      if (mode === "live" && !(await getSetting(SETTING.PAYSTACK_TEST_SECRET_KEY))) {
        await setSetting(SETTING.PAYSTACK_TEST_SECRET_KEY, legacy, { secret: true });
      }
      await deleteSetting(SETTING.PAYSTACK_SECRET_KEY);
    }

    await setSetting(PAYSTACK_SLOT[mode], key, { secret: true });
    if (publicKey) await setSetting(PAYSTACK_PUBLIC_SLOT[mode], publicKey);
    if (body.callbackUrl !== undefined) {
      if (body.callbackUrl) await setSetting(SETTING.PAYSTACK_CALLBACK_URL, body.callbackUrl);
      else await deleteSetting(SETTING.PAYSTACK_CALLBACK_URL);
    }
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

// Flip between the two stored keys. Refused when the chosen one isn't there,
// rather than quietly staying on the other mode.
settingsRouter.put("/paystack/mode", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.PAYSTACK_MODE, "The Paystack mode", res)) return;
    const { mode } = z.object({ mode: z.enum(["live", "test"]) }).parse(req.body);
    if (!(await paystackKeys())[mode]) {
      return res.status(400).json({ error: `Add a Paystack ${mode} key before switching to ${mode} mode.` });
    }
    await setSetting(SETTING.PAYSTACK_MODE, mode);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/paystack", async (req, res, next) => {
  try {
    const mode = z.enum(["live", "test"]).parse(req.query.mode ?? "live");
    const target = await getSetting(PAYSTACK_SLOT[mode]) ? PAYSTACK_SLOT[mode] : SETTING.PAYSTACK_SECRET_KEY;
    if (!(await getSetting(target))?.startsWith(`sk_${mode}_`)) return res.json(await describeAll(req));
    if (guardEnv(target, `The Paystack ${mode} key`, res)) return;
    await deleteSetting(target);
    if (!isEnvManaged(PAYSTACK_PUBLIC_SLOT[mode])) await deleteSetting(PAYSTACK_PUBLIC_SLOT[mode]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Hubtel's payment credentials.
 *
 * Verified before they are stored, the same as every other key here. A 404 from
 * the status endpoint counts as success: it means the credentials were accepted
 * and the reference simply does not exist, which is exactly what a connection
 * check wants to see.
 */
settingsRouter.put("/hubtel", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HUBTEL_CLIENT_ID, "The Hubtel credentials", res)) return;
    const { clientId, clientSecret, merchantId } = z
      .object({
        clientId: z.string().min(4),
        clientSecret: z.string().min(4),
        merchantId: z.string().min(4, "That is the Merchant Account number from the Hubtel dashboard"),
      })
      .parse(req.body);

    try {
      await verifyHubtelKeys(clientId.trim(), clientSecret.trim(), merchantId.trim());
    } catch (err) {
      return res.status(400).json({ error: `Hubtel rejected those: ${(err as Error).message}` });
    }

    await Promise.all([
      setSetting(SETTING.HUBTEL_CLIENT_ID, clientId.trim(), { secret: true }),
      setSetting(SETTING.HUBTEL_CLIENT_SECRET, clientSecret.trim(), { secret: true }),
      setSetting(SETTING.HUBTEL_MERCHANT_ID, merchantId.trim()),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/hubtel", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HUBTEL_CLIENT_ID, "The Hubtel credentials", res)) return;
    await Promise.all([
      deleteSetting(SETTING.HUBTEL_CLIENT_ID),
      deleteSetting(SETTING.HUBTEL_CLIENT_SECRET),
      deleteSetting(SETTING.HUBTEL_MERCHANT_ID),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Hubtel SMS, which is a different credential pair from Hubtel payments.
 *
 * Not verified on save: Hubtel has no free probe for the SMS API, and the only
 * way to check is to send a message, which is not something a Settings screen
 * should do to somebody's phone without being asked.
 */
settingsRouter.put("/hubtel-sms", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HUBTEL_SMS_ID, "The Hubtel SMS credentials", res)) return;
    const { smsId, smsSecret, sender } = z
      .object({ smsId: z.string().min(4), smsSecret: z.string().min(4), sender: z.string().max(11).optional() })
      .parse(req.body);

    await Promise.all([
      setSetting(SETTING.HUBTEL_SMS_ID, smsId.trim(), { secret: true }),
      setSetting(SETTING.HUBTEL_SMS_SECRET, smsSecret.trim(), { secret: true }),
      setSetting(SETTING.HUBTEL_SMS_SENDER, sender?.trim() ?? ""),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/hubtel-sms", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.HUBTEL_SMS_ID, "The Hubtel SMS credentials", res)) return;
    await Promise.all([
      deleteSetting(SETTING.HUBTEL_SMS_ID),
      deleteSetting(SETTING.HUBTEL_SMS_SECRET),
      deleteSetting(SETTING.HUBTEL_SMS_SENDER),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Which repositories agents may write to.
 *
 * Separate from the GitHub token on purpose. The token decides what the app can
 * see; this decides what an *agent* may change, and the two are different
 * decisions — reading a codebase is research, writing to one changes the
 * software running the company. Empty means none, which is where it starts.
 */
settingsRouter.put("/github-repos", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.GITHUB_ALLOWED_REPOS, "The writable repositories", res)) return;
    const { repos } = z.object({ repos: z.string().max(2000) }).parse(req.body);
    await setSetting(SETTING.GITHUB_ALLOWED_REPOS, repos.trim());
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});


// ---------------------------------------------------------------------------
// Messaging — WhatsApp and SMS
// ---------------------------------------------------------------------------
//
// The panel for reaching a lead who has a phone number and no email, which is
// most of a scraped list. Two integrations behind one heading because from the
// Owner's point of view they are one job, and because the app chooses between
// them per lead — see services/messageSender.ts.
//
// **Both callback URLs are reported whether or not anything is connected.**
// Pasting the URL into the provider's dashboard is the step most likely to be
// missed, and missing it does not look like a missing setting: WhatsApp simply
// never delivers a reply, so a prospect who answered appears not to have.

/**
 * What is connected, and the two addresses that have to be pasted elsewhere.
 *
 * The verify token and the SMS callback token are **shown in full, once
 * generated**, because they are not credentials that grant anything — they are
 * shared strings that have to be typed into somebody else's dashboard, and a
 * masked one cannot be. The Meta app secret and the access token are masked
 * like every other credential here.
 */
async function describeMessaging(req: Request, appUrl: string | null) {
  const [token, phoneId, businessId, verifyToken, appSecret, smsToken, countryCode] = await Promise.all([
    getSetting(SETTING.WHATSAPP_TOKEN),
    getSetting(SETTING.WHATSAPP_PHONE_NUMBER_ID),
    getSetting(SETTING.WHATSAPP_BUSINESS_ID),
    getSetting(SETTING.WHATSAPP_VERIFY_TOKEN),
    getSetting(SETTING.WHATSAPP_APP_SECRET),
    getSetting(SETTING.SMS_INBOUND_TOKEN),
    getSetting(SETTING.PHONE_COUNTRY_CODE),
  ]);

  const base = origin(req, appUrl);

  // Meta's own read on how recipients are reacting to us. Fetched live because
  // it changes without anybody doing anything: a number whose quality reaches
  // RED has its sending limit cut and then loses the ability to start
  // conversations at all, and there is nowhere else in this app to see it.
  let number: Awaited<ReturnType<typeof describeNumber>> | null = null;
  let numberError: string | null = null;
  if (token && phoneId) {
    try {
      number = await describeNumber();
    } catch (err) {
      numberError = (err as Error).message;
    }
  }

  const approvedTemplates = await prisma.whatsAppTemplate.count({ where: { status: "APPROVED" } });

  return {
    whatsapp: {
      configured: Boolean(token && phoneId),
      envManaged: isEnvManaged(SETTING.WHATSAPP_TOKEN),
      token: token ? maskSecret(token) : null,
      phoneNumberId: phoneId,
      businessId,
      appSecret: appSecret ? maskSecret(appSecret) : null,
      /** Shown in full: it has to be typed into Meta's dashboard to mean anything. */
      verifyToken: verifyToken || null,
      /** What goes in the Callback URL field of the WhatsApp product's Configuration tab. */
      callbackUrl: `${base}/api/messaging/whatsapp`,
      /** Without the app secret, inbound replies are stored and never acted on. */
      inboundTrusted: Boolean(appSecret),
      number,
      numberError,
      approvedTemplates,
    },
    sms: {
      /** The credentials themselves live under Payments — Hubtel issues one pair for both. */
      inboundToken: smsToken || null,
      inboundUrl: smsToken ? `${base}/api/messaging/sms/inbound?token=${encodeURIComponent(smsToken)}` : null,
      statusUrl: smsToken ? `${base}/api/messaging/sms/status?token=${encodeURIComponent(smsToken)}` : null,
      inboundTrusted: Boolean(smsToken),
    },
    countryCode: countryCode || "233",
  };
}

/**
 * Connects WhatsApp.
 *
 * **Verified against Meta before anything is stored.** The commonest mistake
 * here is pasting the App Secret into the token field, which produces a 190
 * that reads as an expired token — and the second commonest is a *temporary*
 * token, which works perfectly for 24 hours and then stops. Neither is visible
 * from a Settings screen that only writes what it is given, and both surface
 * as "WhatsApp stopped working" days later.
 */
settingsRouter.put("/whatsapp", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.WHATSAPP_TOKEN, "The WhatsApp credentials", res)) return;
    const input = z
      .object({
        token: z.string().min(20),
        phoneNumberId: z.string().min(5).max(40),
        businessId: z.string().max(40).optional(),
        appSecret: z.string().max(120).optional(),
      })
      .parse(req.body);

    const number = await verifyWhatsAppKeys(input.token.trim(), input.phoneNumberId.trim());

    // Minted here rather than asked for. It is a string we choose and echo back
    // during Meta's handshake, so making somebody invent one is a field they
    // will fill with "test".
    const existingVerify = await getSetting(SETTING.WHATSAPP_VERIFY_TOKEN);

    await Promise.all([
      setSetting(SETTING.WHATSAPP_TOKEN, input.token.trim(), { secret: true }),
      setSetting(SETTING.WHATSAPP_PHONE_NUMBER_ID, input.phoneNumberId.trim()),
      setSetting(SETTING.WHATSAPP_BUSINESS_ID, input.businessId?.trim() ?? ""),
      input.appSecret?.trim()
        ? setSetting(SETTING.WHATSAPP_APP_SECRET, input.appSecret.trim(), { secret: true })
        : Promise.resolve(),
      existingVerify ? Promise.resolve() : setSetting(SETTING.WHATSAPP_VERIFY_TOKEN, randomBytes(18).toString("hex")),
    ]);

    res.json({ number, ...(await describeAll(req)) });
  } catch (err) {
    next(err);
  }
});

settingsRouter.delete("/whatsapp", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.WHATSAPP_TOKEN, "The WhatsApp credentials", res)) return;
    await Promise.all([
      deleteSetting(SETTING.WHATSAPP_TOKEN),
      deleteSetting(SETTING.WHATSAPP_PHONE_NUMBER_ID),
      deleteSetting(SETTING.WHATSAPP_BUSINESS_ID),
      deleteSetting(SETTING.WHATSAPP_APP_SECRET),
      deleteSetting(SETTING.WHATSAPP_VERIFY_TOKEN),
    ]);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});

/**
 * Mints the secret that goes in Hubtel's SMS callback URL.
 *
 * Hubtel signs nothing, so this string is the only thing separating a real
 * delivery report from anybody who guessed the address — and a forged inbound
 * could opt a live prospect out of everything. Regenerating it invalidates the
 * URL already in Hubtel's dashboard, which is said plainly in the response
 * rather than discovered when replies quietly stop being acted on.
 */
settingsRouter.post("/sms-callback-token", async (req, res, next) => {
  try {
    if (guardEnv(SETTING.SMS_INBOUND_TOKEN, "The SMS callback token", res)) return;
    await setSetting(SETTING.SMS_INBOUND_TOKEN, randomBytes(18).toString("hex"));
    res.json({
      note: "Paste the two URLs below into Hubtel's dashboard. Any URL you had there before this will no longer be accepted.",
      ...(await describeAll(req)),
    });
  } catch (err) {
    next(err);
  }
});

/** The country a bare local number is read as. See lib/phone.ts for why it matters. */
settingsRouter.put("/messaging/country", async (req, res, next) => {
  try {
    const { countryCode } = z.object({ countryCode: z.string().regex(/^\d{1,4}$/) }).parse(req.body);
    await setSetting(SETTING.PHONE_COUNTRY_CODE, countryCode);
    res.json(await describeAll(req));
  } catch (err) {
    next(err);
  }
});
