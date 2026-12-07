import { prisma } from "./prisma.js";
import { decryptSecret, encryptSecret } from "./secrets.js";

/**
 * Settings the Owner edits from the app, stored in AppSetting. Anything here
 * can also be supplied as an environment variable — the env wins, so a value
 * baked into Railway can't be silently overridden through the UI.
 */
export const SETTING = {
  APIFY_TOKEN: "apify.token",
  DEFAULT_TIMEZONE: "scrapers.timezone",

  // Lead capture. Everything an Apify run needs that isn't the actor itself:
  // what a new source starts out as, what a run is allowed to cost, where it
  // searches, and who hears about it. See services/captureConfig.ts.
  CAPTURE_MAX_ITEMS: "capture.maxItems",
  CAPTURE_MIN_SCORE: "capture.minScore",
  CAPTURE_AUTO_QUALIFY: "capture.autoQualify",
  CAPTURE_QUALIFY_SCORE: "capture.qualifyScore",
  CAPTURE_RUN_TIMEOUT: "capture.runTimeoutSecs",
  CAPTURE_MEMORY: "capture.memoryMbytes",
  CAPTURE_PROXY_MODE: "capture.proxyMode",
  CAPTURE_PROXY_COUNTRY: "capture.proxyCountry",
  CAPTURE_MONTHLY_BUDGET: "capture.monthlyBudgetUsd",
  /**
   * Set once, when the starting monthly Apify ceiling was written. A marker
   * rather than a null check on the ceiling itself: clearing the ceiling to
   * "no limit" is a decision, and a boot pass must not overrule it every
   * morning. See services/captureConfig.seedCaptureBudget.
   */
  CAPTURE_BUDGET_SEEDED: "capture.budgetSeeded",
  CAPTURE_MAX_RUN_CHARGE: "capture.maxRunChargeUsd",
  CAPTURE_MAX_CONCURRENT: "capture.maxConcurrentRuns",
  CAPTURE_LOCATION: "capture.location",
  CAPTURE_COUNTRY_CODE: "capture.countryCode",
  CAPTURE_LANGUAGE: "capture.language",
  CAPTURE_NOTIFY: "capture.notify",
  CAPTURE_NOTIFY_EMAIL: "capture.notifyEmail",
  CAPTURE_RETENTION_DAYS: "capture.retentionDays",
  /**
   * Which Apify actor runs which kind of capture, as JSON, holding only what
   * has been changed from the shipped pairing: `{"WEBSITE":{"actorId":"…"}}`.
   * See services/captureActors.ts.
   */
  CAPTURE_ACTORS: "capture.actors",
  /**
   * What an agent is allowed to do with those actors, as JSON, holding only
   * what has been changed from the shipped limits:
   * `{"MAPS_SEARCH":{"enabled":false}}`.
   *
   * Separate from `CAPTURE_ACTORS` because the two answer different
   * questions and are owned by different decisions. That one says *which*
   * actor runs a task — a swap for a cheaper or better one, which changes
   * nothing about who may run it. This one says whether an agent may start
   * that task on its own, how many targets and rows one call may ask for, and
   * how long it may wait. See services/actorCapabilities.ts.
   */
  CAPTURE_CAPABILITIES: "capture.capabilities",
  /**
   * How many actor runs one agent task may start. Blank uses the shipped
   * ceiling. This is the per-workflow limit: the monthly budget and the
   * per-run charge cap both stop *spend*, and neither stops a loop — an agent
   * that starts a run, reads a disappointing result and tries again with a
   * different phrase can do that all night inside every other guard.
   */
  CAPTURE_MAX_RUNS_PER_TASK: "capture.maxRunsPerTask",
  /**
   * Which provider does the supported scraping work, and whether Apify is
   * allowed to take over when it fails. JSON, see
   * services/scraping/engineConfig.ts. Blank means Python first with the
   * Apify fallback on.
   */
  CAPTURE_ENGINE: "capture.engine",
  /**
   * Google Places API (New) key, used by the Python engine's business search.
   * Stored encrypted. Without one, Maps searches stay on the Apify actor.
   */
  GOOGLE_PLACES_KEY: "capture.googlePlacesKey",
  /**
   * Which Apify actor takes the homepage screenshots. Blank uses the shipped
   * default (`dakyworld/website-screenshot` — the account this company's token
   * belongs to — the actor whose source is in `apify/dakyworld-screenshot/`).
   *
   * Still a setting rather than a constant, for a narrower reason than before:
   * the username half of an actor id is the Apify account it was pushed to, so
   * a deployment whose account is not `dakyworld` needs to say so, and a
   * staging copy of the actor should be reachable without a deploy. It is no
   * longer a choice between vendors — see services/apifyScreenshot.ts.
   */
  SCREENSHOT_ACTOR: "capture.screenshotActor",
  /**
   * The date the app last tried to build the screenshot actor itself, as
   * YYYY-MM-DD. See services/screenshotActorDeploy.ts: the boot pass deploys a
   * missing actor at most once a day, and this is what makes that "once".
   */
  SCREENSHOT_ACTOR_BUILD: "capture.screenshotActorBuild",
  /**
   * The actor source version last built successfully, as `<version>:<actorId>`.
   *
   * The difference between *deployed* and *up to date*. The actor's source
   * lives in this repository and changes with it; Apify holds whatever was last
   * built, and nothing about an actor's record says which version of our source
   * that was. Without this a fixed actor stays broken on Apify for ever,
   * because the boot pass only ever built a *missing* one.
   */
  SCREENSHOT_ACTOR_BUILT: "capture.screenshotActorBuilt",

  /**
   * Which Apify actor opens the page in a real browser for the speed and SEO
   * review. Blank uses the shipped default
   * (`smart-digital/complete-seo-audit-tool`). Same reasoning as the
   * screenshot actor, and the same trap: it is billed per page analysed, so a
   * replacement has to be re-priced rather than assumed — see
   * services/seoAudit.ts.
   */
  SEO_AUDIT_ACTOR: "capture.seoAuditActor",

  /** Powers the spreadsheet analyst — see lib/anthropic.ts. */
  ANTHROPIC_KEY: "anthropic.apiKey",
  /** Which model every Claude call uses unless it names another. */
  ANTHROPIC_MODEL: "anthropic.model",
  /**
   * The model an agent runs on when its work does not need the expensive one.
   *
   * An agent loop is the costliest thing this app does — a dozen turns, each
   * re-sending the ones before it — and most of those turns are a sub-agent
   * reading a record, filling a field or checking a link. Paying Opus rates
   * for that was never a decision anybody made; it was `defaultModel()` being
   * the only answer the loop knew.
   *
   * The split follows `effortFor()` in the agent runner: whoever writes to
   * somebody outside the company, and whoever sits on the board, stays on the
   * headline model. Everybody else runs here. Set this to the same value as
   * `ANTHROPIC_MODEL` to put the whole workforce back on one model.
   */
  ANTHROPIC_MODEL_ECONOMY: "anthropic.model.economy",
  /** Concurrency ceiling for agent task executions across the process. Defaults to 6. */
  AGENT_CONCURRENCY_LIMIT: "agents.maxConcurrentTasks",
  /**
   * Per-model rate overrides as JSON, so a price change doesn't need a
   * redeploy: `{"claude-opus-5":{"inputPerMTok":5,"outputPerMTok":25}}`.
   * See lib/claudePricing.ts.
   */
  ANTHROPIC_PRICING: "anthropic.pricing",
  // The other four model vendors. One key each is the whole configuration:
  // which job goes to which vendor has a shipped default, and every job falls
  // back through the chain while its key is missing. See lib/models/registry.ts.
  /** ChatGPT — images and complete web pages. */
  OPENAI_KEY: "openai.apiKey",
  OPENAI_MODEL: "openai.model",
  /** The image model, which is a different model from the same vendor. */
  OPENAI_IMAGE_MODEL: "openai.imageModel",
  /** Gemini — everything the system writes. */
  GEMINI_KEY: "gemini.apiKey",
  GEMINI_MODEL: "gemini.model",
  /** Perplexity — fact-checking against live sources, and plain-English rewrites. */
  PERPLEXITY_KEY: "perplexity.apiKey",
  PERPLEXITY_MODEL: "perplexity.model",
  /**
   * NVIDIA — one key that reaches every model in its build catalogue, and the
   * default for every job it can do. When it is not connected, or a call
   * through it fails, the job moves down the same chain as ever. See
   * lib/models/registry.ts.
   *
   * **One key, every model.** NVIDIA issues a key per model page in its
   * console, which makes it look as though each model needs its own; it does
   * not — a key issued against one model authenticates every model on the
   * account, and the free allowance is counted per *account*, so a second key
   * buys nothing but a second thing to keep secret.
   */
  NVIDIA_KEY: "nvidia.apiKey",
  NVIDIA_MODEL: "nvidia.model",
  /**
   * The free NVIDIA models to try for each job, in order, as JSON:
   * `{"vision":["meta/llama-3.2-90b-vision-instruct", …],"agent":[…]}`.
   *
   * Every model NVIDIA serves here costs nothing per token. They are real
   * models and they are also the least reliable thing in this system: a free
   * endpoint is shared, so it queues, it rate-limits, and some of the time it
   * simply does not answer. One of them as *the* model would be a system that
   * stops working at busy times. Three of them in a row, with the paid floor
   * behind them, is a system that costs nothing most days and never stops.
   *
   * So this is a ladder, not a choice: while it holds anything, NVIDIA work
   * goes down it — first rung, then the next when that one does not answer —
   * and when the whole ladder is exhausted the job carries on to the next
   * vendor. The difference from what came before is that the ladder is **per
   * job**: a spreadsheet gets the 1M-context model, a screenshot gets one that
   * can see, and the mailbox gets the fastest small one.
   *
   * Holds only what has been changed. A job absent from this object uses the
   * shipped ladder in `FREE_LADDER_BY_JOB`; a job present with an empty array
   * has free models switched off deliberately, and a deploy must not switch
   * them back on.
   */
  NVIDIA_FREE_MODELS: "nvidia.freeModels",
  /**
   * Which vendor serves which job, as JSON, holding only what has been changed
   * from the shipped routing: `{"text":"anthropic"}`.
   */
  MODEL_ROUTES: "models.routes",
  /**
   * Which *model* serves which job, as JSON, holding only what has been changed
   * from the shipped tier: `{"triage":"claude-haiku-5-5"}`.
   *
   * Separate from the four per-provider model settings because those answer
   * "which Gemini" and this answers "how much is this particular job worth
   * paying for". Reading the post runs once per arriving message and sorting a
   * pasted prompt has a right answer; neither is worth the rate that writing a
   * letter to a stranger is. Only what has been changed is stored, for the same
   * reason as `models.routes` — a stored copy of a default is a default that
   * silently stops tracking the code.
   */
  MODEL_JOB_MODELS: "models.jobModels",
  /**
   * Per-model rate overrides for the non-Claude vendors, same shape and same
   * reasoning as `anthropic.pricing`.
   */
  MODEL_PRICING: "models.pricing",
  /**
   * Which model each paid vendor uses at each task level, as JSON holding only
   * what has been changed: `{"openai":{"simple":"gpt-5.4-mini"}}`.
   *
   * The agent loop's answer to "which Claude" used to be one of two models
   * picked by who the agent was. It is now one of three, picked by how hard the
   * task is — see `TIER_MODELS` and `services/agents/complexity.ts`. An id with
   * no published rate is ignored rather than honoured, for the same reason as
   * `models.jobModels`.
   */
  MODEL_TIER_MODELS: "models.tierModels",
  /**
   * How an agent task's level is decided: `off`, `rules` or `full`. Unset is
   * `full`.
   *
   * - `off` — the old behaviour exactly: the agent's rank decides the model,
   *   whatever the task. The rollback that needs no deploy.
   * - `rules` — a free scoring function judges every task.
   * - `full` — the same, plus one quick check on a free model for the tasks
   *   that score on a boundary.
   */
  AGENT_ROUTING: "agents.routing",

  /**
   * `orchestrator` (unset) or `roster`.
   *
   * In orchestrator mode there is one agent and every other row in the Agent
   * table is one of its skills — see `services/agents/orchestrator.ts`.
   * `roster` is the workforce as it was before Nov 2026, and the rollback that
   * needs no deploy. `AGENTS_MODE` in the environment wins, which is how the
   * check suite keeps exercising the roster path.
   */
  AGENT_MODE: "agents.mode",
  /**
   * How many tasks one skill may work at once — never two about the same
   * record. Unset is three in orchestrator mode and one on the roster; see
   * `services/agents/parallel.ts`. `AGENTS_PER_SKILL` in the environment wins.
   */
  AGENT_PER_SKILL: "agents.perSkillTasks",
  /** The reading tools the orchestrator's own row has been offered, so an unticked one stays unticked. */
  AGENT_ORCHESTRATOR_OFFERED: "agents.orchestratorOffered",

  GOOGLE_CLIENT_ID: "google.clientId",
  GOOGLE_CLIENT_SECRET: "google.clientSecret",
  /** Written by the OAuth callback; the only Google credential that persists. */
  GOOGLE_REFRESH_TOKEN: "google.refreshToken",
  GOOGLE_ACCOUNT: "google.account",
  STRIPE_SECRET_KEY: "stripe.secretKey",
  STRIPE_WEBHOOK_SECRET: "stripe.webhookSecret",

  // The two Ghanaian rails. Stripe does not acquire in Ghana, so an invoice in
  // GHS — which every invoice, proposal and care plan in this system is — had
  // no way to be paid at all until these.
  //
  // Paystack is the hosted page: one link that takes a card, mobile money or a
  // bank transfer, which is what goes in an email. Hubtel is the prompt that
  // arrives on somebody's phone, which is what a client who has never paid for
  // anything on the web will actually complete. They are kept as separate
  // integrations rather than one "payments" setting because a business will
  // commonly have one and not the other.
  /** Secret key, `sk_live_…` or `sk_test_…`. Paystack signs webhooks with this same key. */
  PAYSTACK_SECRET_KEY: "paystack.secretKey",
  /** The `sk_test_…` key, kept beside the live one so the two can be swapped without re-pasting. */
  PAYSTACK_TEST_SECRET_KEY: "paystack.testSecretKey",
  /** "live" or "test": which of the two keys every Paystack call uses. */
  PAYSTACK_MODE: "paystack.mode",
  /** Public keys, `pk_live_…` / `pk_test_…`. Not secret; for Paystack's inline checkout. */
  PAYSTACK_LIVE_PUBLIC_KEY: "paystack.livePublicKey",
  PAYSTACK_TEST_PUBLIC_KEY: "paystack.testPublicKey",
  /** Where Paystack sends the payer back when a payment doesn't name its own page. */
  PAYSTACK_CALLBACK_URL: "paystack.callbackUrl",
  /** Hubtel Merchant Account number — the one the money lands in. */
  HUBTEL_MERCHANT_ID: "hubtel.merchantId",
  /** Basic-auth pair from the Hubtel dashboard, used for checkout and receive-money. */
  HUBTEL_CLIENT_ID: "hubtel.clientId",
  HUBTEL_CLIENT_SECRET: "hubtel.clientSecret",
  /**
   * SMS is a *different* Hubtel credential pair from payments, and using one
   * for the other returns a 401 that says nothing about which. Kept apart so
   * the Settings screen can ask for them separately and say why.
   */
  HUBTEL_SMS_ID: "hubtel.smsId",
  HUBTEL_SMS_SECRET: "hubtel.smsSecret",
  /** What a text appears to come from. Alphanumeric sender ids must be registered with Hubtel first. */
  HUBTEL_SMS_SENDER: "hubtel.smsSender",

  // WhatsApp, through Meta's Cloud API. The other half of reaching a lead who
  // has a number and no email — see lib/whatsapp.ts for why this is not simply
  // "email with a phone number" and why the wa.me path exists beside it.
  //
  // Five values rather than one because they come from three different places
  // in Meta's dashboard and mean three different things. Pasting the App
  // Secret into the token field is the commonest mistake and produces a 190
  // that reads as an expired token.
  /** A permanent System User access token. A temporary one expires in 24 hours. */
  WHATSAPP_TOKEN: "whatsapp.token",
  /** The sending number's id — *not* the number itself, which Meta will not accept here. */
  WHATSAPP_PHONE_NUMBER_ID: "whatsapp.phoneNumberId",
  /** The WhatsApp Business Account id. Only templates need it; sending does not. */
  WHATSAPP_BUSINESS_ID: "whatsapp.businessId",
  /**
   * A string we invent, echoed back during Meta's one-time GET handshake when
   * the webhook URL is saved. It proves the URL belongs to whoever configured
   * it and is never used again afterwards.
   */
  WHATSAPP_VERIFY_TOKEN: "whatsapp.verifyToken",
  /**
   * The Meta **app** secret, which is what every webhook delivery is signed
   * with. Without it inbound messages are stored and not acted on: an
   * unverified inbound could open a 24-hour free-form window or opt somebody
   * out, and neither should be reachable by guessing a URL.
   */
  WHATSAPP_APP_SECRET: "whatsapp.appSecret",

  /**
   * A secret in the SMS callback URL, because Hubtel signs nothing.
   *
   * WhatsApp has an app secret and a real HMAC; Hubtel's SMS callbacks arrive
   * with no signature of any kind, so the only thing that can distinguish a
   * real delivery report from anybody who guessed the URL is a token in the
   * query string. Blank means the SMS callbacks are refused entirely, which is
   * the right default — a forged inbound could opt a live prospect out.
   */
  SMS_INBOUND_TOKEN: "messaging.smsInboundToken",

  /**
   * The country a bare local number is read as — `233` for Ghana.
   *
   * The assumption is the whole risk: `0241234567` read as Ghanaian is right,
   * read as British sends the message to a different continent. See lib/phone.ts.
   */
  PHONE_COUNTRY_CODE: "messaging.countryCode",

  CLOUDINARY_CLOUD_NAME: "cloudinary.cloudName",
  CLOUDINARY_API_KEY: "cloudinary.apiKey",
  CLOUDINARY_API_SECRET: "cloudinary.apiSecret",
  /** The app's own public URL — what Google's redirect URI is built from. */
  APP_URL: "app.url",

  // Outbound email. SMTP works with every mailbox DakyXTech might send from —
  // Google Workspace, Hostinger, Zoho — and none of them need a new account
  // opening to start. Hostinger's own mailbox has a second, shorter route: an
  // MCP server that takes one API token instead of five SMTP fields.
  /** "SMTP", "HOSTINGER" or "MAILFLARE" — which of the paths below actually sends. */
  MAIL_TRANSPORT: "mail.transport",
  SMTP_HOST: "smtp.host",
  SMTP_PORT: "smtp.port",
  SMTP_SECURE: "smtp.secure",
  SMTP_USER: "smtp.user",
  SMTP_PASSWORD: "smtp.password",
  MAIL_FROM_NAME: "mail.fromName",
  MAIL_FROM_EMAIL: "mail.fromEmail",
  MAIL_REPLY_TO: "mail.replyTo",
  /** Appended to every outbound email — address, unsubscribe line, sign-off. */
  MAIL_SIGNATURE: "mail.signature",

  // Inbound email — the mail room. See services/mailbox/.
  //
  // IMAP rather than a provider API, because IMAP is the one thing every
  // mailbox this company might ever use already speaks: Hostinger, Google
  // Workspace, Zoho, a cPanel address. The host and port are usually the SMTP
  // ones with `smtp` swapped for `imap`, and the password is very often the
  // same app password already pasted in above — which is why the Settings
  // screen offers to fill all five in from the SMTP block rather than asking
  // for them twice.
  /** Master switch. Off means nothing connects and nothing is read. */
  IMAP_ENABLED: "imap.enabled",
  IMAP_HOST: "imap.host",
  IMAP_PORT: "imap.port",
  /** Implicit TLS on 993. Off means STARTTLS on 143, which is rarer and worse. */
  IMAP_SECURE: "imap.secure",
  IMAP_USER: "imap.user",
  IMAP_PASSWORD: "imap.password",
  /**
   * What this provider calls the Sent folder — `Sent`, `INBOX.Sent`,
   * `[Gmail]/Sent Mail`. Blank means look for it, which works on every server
   * that advertises the `\Sent` special-use flag and on most that do not.
   */
  IMAP_SENT_FOLDER: "imap.sentFolder",
  /**
   * How many days of mail the very first pass reads. Blank means 14.
   *
   * A brand-new connection to a mailbox with nine years in it would otherwise
   * classify nine years of post, at one model call each, before it read
   * anything that arrived today.
   */
  MAIL_BACKFILL_DAYS: "mail.backfillDays",
  /**
   * Whether a model reads inbound mail at all. Off still files everything,
   * still stops sequences and still suppresses bounces — those are code, not
   * judgement — it simply routes nothing.
   */
  MAIL_TRIAGE: "mail.triage",
  /**
   * Whether triage may hand work to agents, or only label it for a person.
   *
   * Separate from the switch above because they are different decisions: "read
   * my post" is one, "and give it to somebody" is another, and a new
   * deployment should be able to have the first without the second.
   */
  MAIL_AUTOROUTE: "mail.autoRoute",
  /**
   * The domains and addresses that are *us*, comma-separated. Blank derives
   * them from the sending address.
   *
   * This is the loop guard. Without it a message from the company's own
   * accounts address is a stranger writing in, and the mail room would file
   * its own notifications as new enquiries and give them to an agent.
   */
  MAIL_OWN_DOMAINS: "mail.ownDomains",

  // Hostinger Agentic Mail. The token is the whole configuration: the mailbox
  // it may send from is read back from Hostinger rather than typed in, so
  // connecting is one paste. See lib/hostingerMail.ts.
  HOSTINGER_MAIL_TOKEN: "hostinger.mailToken",
  HOSTINGER_MAILBOX_ID: "hostinger.mailboxId",
  HOSTINGER_MAILBOX_ADDRESS: "hostinger.mailboxAddress",

  // Mailflare, the mail app on DakyXTech's own Cloudflare account. A third
  // transport, chosen with MAIL_TRANSPORT = "MAILFLARE". See lib/mailflareMail.ts.
  MAILFLARE_URL: "mailflare.url",
  MAILFLARE_API_KEY: "mailflare.apiKey",
  MAILFLARE_MAILBOX_ID: "mailflare.mailboxId",
  MAILFLARE_MAILBOX_ADDRESS: "mailflare.mailboxAddress",
  /** A key with the `jmap` and `read` scopes: how the mail room reads the mailbox. */
  MAILFLARE_READ_KEY: "mailflare.readKey",

  // Slack, for internal alerts and escalation. Either route works and the
  // token wins when both are set — see lib/slack.ts.
  SLACK_WEBHOOK_URL: "slack.webhookUrl",
  SLACK_BOT_TOKEN: "slack.botToken",
  SLACK_DEFAULT_CHANNEL: "slack.defaultChannel",
  /**
   * Slack's signing secret — the only thing that makes an *inbound* Slack
   * request trustworthy.
   *
   * The two settings above are outbound: they prove we are allowed to post.
   * This one proves a request that says it is Slack actually is, which is what
   * an Approve button on a hiring card depends on. Without it the interactivity
   * endpoint refuses everything rather than trusting a payload's word for who
   * sent it — see lib/slack.ts and routes/slackActions.ts.
   */
  SLACK_SIGNING_SECRET: "slack.signingSecret",
  /**
   * Slack user ids allowed to decide a hire, comma-separated (`U012ABCDEF`).
   *
   * Blank means anybody who can see the message can click the button, which is
   * the right default for a one-person company and the wrong one the day a
   * channel gets a second member. The Slack payload carries the clicking user's
   * id, verified by the signature, so this is a real check rather than a
   * cosmetic one.
   */
  SLACK_APPROVERS: "slack.approverIds",
  /**
   * The last inbound Slack request that verified, and the last one that did not.
   *
   * Written by `verifySlackRequest`, read only by the health panel, and here
   * rather than in a table because the useful question is not "how many" — it
   * is "has Slack *ever* reached this app, and if the last one bounced, why".
   *
   * Without these the whole inbound half is unobservable from inside the app.
   * A signing secret pasted from the wrong field, an Interactivity switch
   * nobody turned on, a request URL pointing at the old host and an app that
   * was never created all present identically: a button that does nothing, and
   * a `console.warn` in a log the Owner is not reading. This is the difference
   * between "Slack is broken" and "that signature did not match, so the secret
   * is the wrong one".
   */
  SLACK_INBOUND_OK_AT: "slack.inbound.lastOkAt",
  SLACK_INBOUND_OK_KIND: "slack.inbound.lastOkKind",
  SLACK_INBOUND_REFUSED_AT: "slack.inbound.lastRefusedAt",
  SLACK_INBOUND_REFUSED_REASON: "slack.inbound.lastRefusedReason",

  // GitHub, read-mostly, for the technical agents. See lib/github.ts.
  GITHUB_TOKEN: "github.token",
  /** Lets a repository be named `os` rather than `dakyworld/os`. */
  GITHUB_OWNER: "github.owner",
  /**
   * Repositories agents may *write* to — branch, commit, open a pull request.
   *
   * Empty by default and deny-by-default, which is the point: reading a
   * codebase is a research capability and writing to one changes the software
   * running the company. Naming this repository here is a deliberate act.
   * `*` opens everything the token can see.
   */
  GITHUB_ALLOWED_REPOS: "github.allowedRepos",

  /**
   * The DakyXTech GitHub App — the per-customer alternative to the shared token
   * above. See services/githubApp.ts for why it is the better shape.
   *
   * The private key is the one secret here that must never move: it
   * authenticates the app across *every* installation, so it is stored
   * encrypted, is never returned by a route, and belongs in a deployment secret
   * rather than in the settings screen wherever that is possible.
   */
  GITHUB_APP_ID: "github.app.id",
  /** The `dakyworld-website-editor` in github.com/apps/<slug>, for the install link. */
  GITHUB_APP_SLUG: "github.app.slug",
  GITHUB_APP_PRIVATE_KEY: "github.app.privateKey",
  /** Signs every webhook delivery. Without it, deliveries are dropped unread. */
  GITHUB_APP_WEBHOOK_SECRET: "github.app.webhookSecret",
  /**
   * The app's OAuth pair, used for one thing: proving that the person who
   * installed the app is the person signed in here. An installation id arrives
   * in a redirect anybody can type, so on its own it proves nothing — the
   * customer signs in to GitHub during the install and GitHub says which
   * installations and repositories *they* can reach. The client id is optional:
   * without it, it is read from GitHub with the app's own key.
   */
  GITHUB_APP_CLIENT_ID: "github.app.clientId",
  GITHUB_APP_CLIENT_SECRET: "github.app.clientSecret",

  /**
   * The second, opt-in GitHub App: *DakyX Pages*. It alone holds Workflows,
   * Pages and Actions write, so the main app's standing approval stays a
   * read-mostly one and only a customer who turns on Route P (GitHub Pages
   * fast deploy) is ever asked for more. GitHub asks every installation to
   * approve a permission added to an app, so this could not be one app.
   */
  GITHUB_PAGES_APP_ID: "github.pagesApp.id",
  GITHUB_PAGES_APP_SLUG: "github.pagesApp.slug",
  GITHUB_PAGES_APP_PRIVATE_KEY: "github.pagesApp.privateKey",

  /**
   * Route A: publishing straight to the host, through the host's own sign-in.
   * Netlify is an OAuth application; Vercel is an Integration, whose slug is
   * the install link. Without these the Connect buttons say so.
   */
  NETLIFY_CLIENT_ID: "netlify.clientId",
  NETLIFY_CLIENT_SECRET: "netlify.clientSecret",
  VERCEL_CLIENT_ID: "vercel.clientId",
  VERCEL_CLIENT_SECRET: "vercel.clientSecret",
  VERCEL_INTEGRATION_SLUG: "vercel.integrationSlug",

  /**
   * The global off switch for the faster publish routes: a comma-separated list
   * of `direct`, `pages`, `hook`. Following the host's own deploy is
   * never switched off; it is what every route falls back to.
   */
  PUBLISH_ROUTES_DISABLED: "publishRoutes.disabled",

  /**
   * Which calendar bookings land in. Blank means the connected account's own.
   * Calendar rides on the Google connection above rather than its own OAuth —
   * see lib/calendar.ts.
   */
  GOOGLE_CALENDAR_ID: "google.calendarId",
  /** What Google actually granted, so a connection missing a scope is visible. */
  GOOGLE_SCOPES: "google.scopes",

  /** Shared secret for inbound and outbound webhooks. See lib/webhooks.ts. */
  WEBHOOK_SECRET: "webhooks.secret",
  /**
   * Where a lead created by an inbound webhook is filed, as a LeadSource.
   * Defaults to OTHER, which is right for a form on the website.
   */
  WEBHOOK_LEAD_SOURCE: "webhooks.leadSource",

  /**
   * Which agents may call which tools, as JSON, holding only what has been
   * changed from each agent's seeded toolkit. See services/tools/grants.ts.
   */
  AGENT_TOOL_GRANTS: "agents.toolGrants",
  /**
   * The date the one-job pass ran, or blank if it has not.
   *
   * `ensureAgents()` only ever creates, so splitting an agent that was doing
   * three jobs would otherwise change nothing on a database that already has
   * the old wording in it. This marker makes that a one-off migration rather
   * than a policy of overwriting the Owner's agents on every deploy — see
   * narrowSeededAgents() in services/agentRegistry.ts.
   */
  /**
   * The date the starter roles were seeded, or blank if they have not been.
   *
   * Same mechanism as the two agent passes below, for the same reason and with
   * one extra: a starter role is an ordinary editable row, so it can be
   * renamed, narrowed or deleted. Without this marker, deleting one would be
   * undone by the next boot — the seeder would find it absent and helpfully put
   * it back, for ever, with nothing on any screen to explain the resurrection.
   */
  ACCESS_STARTER_ROLES: "access.starterRoles",
  AGENT_ONE_JOB_PASS: "agents.oneJobPass",
  /**
   * The date the Cold Email Playbook v3 wording was pushed to the two outreach
   * agents, or blank if it has not been. Same mechanism and same reason as the
   * one-job pass above: `ensureAgents()` only ever creates, so re-wording a
   * seed changes nothing on a database that already holds the old text.
   */
  AGENT_COLD_EMAIL_V3: "agents.coldEmailPlaybookV3",
  /**
   * The date the outreach doctrine replaced Cold Email Playbook v3 on the two
   * outreach agents, or blank if it has not been.
   *
   * **This is the one pass that deliberately overrides a prompt the Owner has
   * rewritten**, which every other pass here refuses to do. It exists because
   * the founder's instruction on 22 Aug 2026 was precisely that: take the
   * playbook out of the cold email agent, and have the result owe nothing to
   * it. `outreach.writer` was carrying a hand-edited prompt, so `resolveBrief`
   * was still writing every cold email from that wording — the new doctrine
   * would have shipped, deployed and verified while changing nothing at all.
   */
  AGENT_OUTREACH_DOCTRINE: "agents.outreachDoctrine",
  /**
   * Whatever wording the override above replaced, kept verbatim.
   *
   * Overwriting the Owner's own words without keeping them is not a thing this
   * system should be able to do, even once and even when asked. It is a
   * setting rather than a file because Railway's filesystem is ephemeral.
   */
  AGENT_OUTREACH_PRIOR: "agents.outreachDoctrine.replaced",
  /**
   * The date every task's recorded cost was put back in step with the ledgers,
   * or blank if it has not been.
   *
   * `AgentTask.costUsd` used to be written from whatever the caller passed
   * `finishTask` — a literal zero on both failure paths, and the agent loop's
   * own tally on the success ones, which never counted a model call made inside
   * a tool handler. It is read from `LlmCall` and `ToolCall` now, but only for
   * runs that have ended since; every row already on the database still carries
   * the understated number, and the Agents screen totals thirty days of them.
   * One pass, marked here, so a fixed number does not take a month to arrive.
   */
  AGENT_COST_BACKFILL: "agents.costBackfill",

  /**
   * Whether the retention sweep may actually delete, or only report.
   *
   * Off unless explicitly "true". The privacy policy publishes a twelve-month
   * period for business contact details we found ourselves, and
   * services/retention.ts is what makes that true — but deleting rows from
   * somebody's lead database on a schedule they did not ask for is their
   * decision, not a default. Until it is on, the housekeeping tick reports the
   * number it would have removed.
   */
  RETENTION_ENFORCED: "privacy.retentionEnforced",
  /**
   * Every tool that has ever been offered to an agent, as {agentKey: [toolKey]}.
   *
   * `ensureAgents()` only ever creates, so a tool added to a seed after that
   * agent already exists never joins its grant — which is how eleven tools,
   * `email.send` among them, came to sit in nobody's toolkit while every
   * screen listed them.
   *
   * This is the record that lets `reconcileSeedToolkits()` fix that without
   * becoming the thing it replaces. Deliberately not another one-off marker:
   * a marker per improvement only lands if somebody remembers to add one, and
   * the ones nobody remembers are invisible. An offered-set maintains itself —
   * a tool added to a seed next month arrives on the next deploy, and a grant
   * the Owner unticks after being offered it is never offered again.
   */
  AGENT_TOOLKIT_OFFERED: "agents.toolkitOffered",
  /**
   * The one-off pass that puts the workforce to work.
   *
   * Every agent ships DRAFT at autonomy 1 with dry run on, which is three
   * separate ways of doing nothing: a draft picks no task up, autonomy 1 holds
   * every outward and spending call at a preview, and dry run holds every
   * internal write there too. A deployment nobody clicked through was a roster
   * of fifty-six agents and an empty timeline.
   *
   * Marked so it runs once ever, like the one-job split: commissioning is a
   * decision about how the business runs, and a pass that reasserted it on
   * every boot would undo the Owner pausing an agent.
   */
  AGENT_COMMISSIONED: "agents.commissioned",
  /**
   * The one-off pass that switches every remaining agent on.
   *
   * Separate from `AGENT_COMMISSIONED` above, and needed because that pass is
   * deliberately unable to reach most of the roster. Commissioning only ever
   * touches an agent still in *exactly* the state it shipped in — DRAFT, level
   * 1, dry run on — so that it can never overrule a decision. On the live
   * service that guard held on fifty-four of fifty-six agents: something had
   * moved one of the other two columns on each of them, and the pass reported
   * "left as you had them" and left the whole workforce asleep. The reason it
   * gave was accurate and the outcome was a floor of drafts.
   *
   * So this pass answers the Owner asking for the workforce to be on, and it
   * is the narrowest thing that can: it writes `status` and nothing else. What
   * an agent may do once it is awake — its autonomy level and its dry run —
   * stays exactly as found, so nothing here widens what can leave the company
   * or spend money.
   *
   * Marked so it runs once ever, for the same reason commissioning is: pausing
   * an agent has to survive the next deploy.
   */
  AGENT_WORKFORCE_ACTIVE: "agents.workforceActive",
  /**
   * The one-off pass that gives the lead chain its standing work.
   *
   * `AgentSchedule` is what turns a workforce that *can* act into one that
   * does, and nothing ever seeded a row into it — so a live database could
   * hold fifty-six willing agents, tens of thousands of captured leads, and no
   * reason for any of them to begin. "Run agents now" looped over zero
   * schedules and honestly reported zero.
   *
   * Additive and marked: a schedule the Owner has since edited, disabled or
   * deleted is never written back.
   */
  AGENT_STANDING_WORK: "agents.standingWork",
  /**
   * Hard ceiling on what one tool call may spend, in USD. The tool layer
   * refuses anything above it rather than trusting an agent's arithmetic.
   */
  /**
   * Whether an agent's brief names the tools most likely to be useful on it.
   *
   * On by default. The ranking never filters or reorders the tool array — a
   * model that cannot see a granted tool cannot use it, so a bad ranking would
   * be a silent loss of capability rather than a worse suggestion. Turning
   * this off removes a sentence from the brief and nothing else.
   */
  ENABLE_TOOL_RELEVANCE: "agents.toolRelevance",
  /**
   * How many colleagues one task may ask, by the task's own priority.
   *
   * JSON keyed on `AgentTask.priority` — 1 urgent, 2 normal, 3 whenever — as
   * `{"1": 5, "2": 3, "3": 2}`, which is the default and leaves the normal
   * case exactly where it has always been. An urgent task is the one where a
   * fourth opinion is most likely to be worth its model call, and a
   * whenever-task is the one where canvassing the building is least defensible.
   *
   * **Zero is a limit, not an absence.** Setting a priority to 0 means no
   * consults at all on those tasks; the usual `> 0` guard would read it as
   * unset and silently restore the default, which is the trap
   * `Rehearsal.budgetUsd` carries a comment about.
   */
  CONSULT_PRIORITY_LIMITS: "agents.consultLimits",
  /**
   * Whether the weekly summary of unanswered agent questions is posted.
   *
   * On unless set to "false". It says nothing in a week with nothing waiting —
   * a digest that arrives every week reporting no news is one people stop
   * opening, and the week it matters is the week it is ignored.
   */
  /**
   * Whether raising an agent's autonomy is held up by work already waiting.
   *
   * On unless set to "false". It never blocks outright — the same request with
   * `acknowledgePending: true` goes through — so this is a "look at these
   * first", not a lock. Off skips the read entirely.
   */
  ENABLE_PENDING_REVIEW: "agents.pendingReview",
  WEEKLY_DIGEST: "agents.weeklyDigest",
  /** When the last digest went out, as an ISO week. The tick's own guard. */
  WEEKLY_DIGEST_SENT: "agents.weeklyDigest.sentWeek",
  /**
   * When the last skill-gap notice went out, as an ISO week.
   *
   * Its own marker rather than sharing `WEEKLY_DIGEST_SENT`: the two notices
   * are silent in different weeks — a week with questions and no gaps would
   * mark the gap notice sent — and one marker for two messages means whichever
   * runs first silences the other for the week.
   */
  GAP_NOTICE_SENT: "agents.gapNotice.sentWeek",
  /** When the last Website Builder agent request digest went out, as an ISO week (`services/agentRequestLog.ts`). */
  AGENT_REQUEST_DIGEST_SENT: "website.agentRequests.digestWeek",
  /** People who asked not to have their agent requests kept: a JSON array of user ids. The privacy notice promises this. */
  AGENT_REQUEST_OPT_OUT: "website.agentRequests.optOut",

  /**
   * What happens when the Agent Creator proposes a new agent: `ASK` or `AUTO`.
   *
   * ASK posts the design to Slack with Approve and Decline on it and waits.
   * AUTO creates it there and then, and posts the same card with an Undo on it
   * instead. Defaults to ASK, and it is meant to be flipped from Slack —
   * `/dakyworld hiring auto` — because the moment somebody wants to change it
   * is the moment they are reading a hiring card, not the moment they are
   * looking at a Settings screen.
   *
   * **Sits under dry run, not beside it.** An agent in dry run decides nothing
   * at all, so the policy only comes into play once the Owner has taken the
   * Agent Creator out of dry run. AUTO then decides *who exists*; it never
   * decides what they may do, because every hire lands at autonomy 1 with dry
   * run on whichever way it was approved.
   */
  AGENT_HIRE_POLICY: "agents.hirePolicy",
  /**
   * The most custom agents the roster may hold. Beyond it the Agent Creator is
   * refused and told to escalate — a workforce that can grow without limit
   * grows to the size of every task that ever confused somebody.
   */
  AGENT_MAX_CUSTOM: "agents.maxCustomAgents",
  /**
   * The most agents that may be hired in one rolling day. A runaway loop —
   * agent asks for a craft, gets one, that one asks for another — is cheap to
   * start and expensive to unpick, and this is what stops it at three rather
   * than at thirty.
   */
  AGENT_MAX_HIRES_PER_DAY: "agents.maxHiresPerDay",

  /**
   * The capability switches.
   *
   * Each fronts a path that changes how work already in flight behaves, so
   * each reads off unless something switches it on, and each can be pinned
   * from the deploy — see the env map below. That pinning is the whole point:
   * turning a misbehaving capability off should not require a build.
   */
  FLAG_SLACK_QUEUE: "flags.slackQueue",
  FLAG_REQUEST_BUDGETS: "flags.requestBudgets",
  FLAG_SLACK_CONVERSATIONS: "flags.slackConversations",
  FLAG_WORKFLOWS: "flags.workflows",
  FLAG_DELIVERABLES: "flags.deliverables",
  FLAG_PROMPT_VERSIONS: "flags.promptVersions",
  FLAG_AGENT_DASHBOARD: "flags.agentDashboard",
} as const;

/** Env fallbacks, checked before the database. */
const ENV_FALLBACK: Record<string, string | undefined> = {
  [SETTING.APIFY_TOKEN]: "APIFY_TOKEN",
  [SETTING.DEFAULT_TIMEZONE]: "SCRAPER_TIMEZONE",
  // The two capture limits worth pinning from the deploy: they're the ones
  // that stop a mistake in the UI from costing money.
  [SETTING.CAPTURE_MONTHLY_BUDGET]: "APIFY_MONTHLY_BUDGET_USD",
  [SETTING.CAPTURE_MAX_CONCURRENT]: "APIFY_MAX_CONCURRENT_RUNS",
  [SETTING.GOOGLE_PLACES_KEY]: "GOOGLE_MAPS_API_KEY",
  [SETTING.ANTHROPIC_KEY]: "ANTHROPIC_API_KEY",
  // Worth pinning from the deploy for the same reason as the capture budget:
  // the model decides what a call costs. Pricing overrides are deliberately
  // database-only — they're a correction to a published rate, not a knob.
  [SETTING.ANTHROPIC_MODEL]: "ANTHROPIC_MODEL",
  [SETTING.ANTHROPIC_MODEL_ECONOMY]: "ANTHROPIC_MODEL_ECONOMY",
  // Pinnable from the deploy for the same reason as the Anthropic key: the
  // model decides what a call costs, and a key baked into Railway shouldn't be
  // silently replaceable through the UI.
  [SETTING.OPENAI_KEY]: "OPENAI_API_KEY",
  [SETTING.OPENAI_MODEL]: "OPENAI_MODEL",
  [SETTING.GEMINI_KEY]: "GEMINI_API_KEY",
  [SETTING.GEMINI_MODEL]: "GEMINI_MODEL",
  [SETTING.PERPLEXITY_KEY]: "PERPLEXITY_API_KEY",
  [SETTING.PERPLEXITY_MODEL]: "PERPLEXITY_MODEL",
  [SETTING.NVIDIA_KEY]: "NVIDIA_API_KEY",
  [SETTING.NVIDIA_MODEL]: "NVIDIA_MODEL",
  [SETTING.GOOGLE_CLIENT_ID]: "GOOGLE_CLIENT_ID",
  [SETTING.GOOGLE_CLIENT_SECRET]: "GOOGLE_CLIENT_SECRET",
  [SETTING.GOOGLE_REFRESH_TOKEN]: "GOOGLE_REFRESH_TOKEN",
  [SETTING.STRIPE_SECRET_KEY]: "STRIPE_SECRET_KEY",
  [SETTING.STRIPE_WEBHOOK_SECRET]: "STRIPE_WEBHOOK_SECRET",
  [SETTING.PAYSTACK_SECRET_KEY]: "PAYSTACK_SECRET_KEY",
  [SETTING.PAYSTACK_TEST_SECRET_KEY]: "PAYSTACK_TEST_SECRET_KEY",
  [SETTING.PAYSTACK_MODE]: "PAYSTACK_MODE",
  [SETTING.PAYSTACK_LIVE_PUBLIC_KEY]: "PAYSTACK_LIVE_PUBLIC_KEY",
  [SETTING.PAYSTACK_TEST_PUBLIC_KEY]: "PAYSTACK_TEST_PUBLIC_KEY",
  [SETTING.PAYSTACK_CALLBACK_URL]: "PAYSTACK_CALLBACK_URL",
  [SETTING.HUBTEL_MERCHANT_ID]: "HUBTEL_MERCHANT_ID",
  [SETTING.HUBTEL_CLIENT_ID]: "HUBTEL_CLIENT_ID",
  [SETTING.HUBTEL_CLIENT_SECRET]: "HUBTEL_CLIENT_SECRET",
  [SETTING.HUBTEL_SMS_ID]: "HUBTEL_SMS_ID",
  [SETTING.HUBTEL_SMS_SECRET]: "HUBTEL_SMS_SECRET",
  [SETTING.HUBTEL_SMS_SENDER]: "HUBTEL_SMS_SENDER",
  [SETTING.WHATSAPP_TOKEN]: "WHATSAPP_TOKEN",
  [SETTING.WHATSAPP_PHONE_NUMBER_ID]: "WHATSAPP_PHONE_NUMBER_ID",
  [SETTING.WHATSAPP_BUSINESS_ID]: "WHATSAPP_BUSINESS_ID",
  [SETTING.WHATSAPP_VERIFY_TOKEN]: "WHATSAPP_VERIFY_TOKEN",
  [SETTING.WHATSAPP_APP_SECRET]: "WHATSAPP_APP_SECRET",
  [SETTING.SMS_INBOUND_TOKEN]: "SMS_INBOUND_TOKEN",
  [SETTING.PHONE_COUNTRY_CODE]: "PHONE_COUNTRY_CODE",
  [SETTING.CLOUDINARY_CLOUD_NAME]: "CLOUDINARY_CLOUD_NAME",
  [SETTING.CLOUDINARY_API_KEY]: "CLOUDINARY_API_KEY",
  [SETTING.CLOUDINARY_API_SECRET]: "CLOUDINARY_API_SECRET",
  [SETTING.APP_URL]: "APP_URL",
  [SETTING.MAIL_TRANSPORT]: "MAIL_TRANSPORT",
  [SETTING.HOSTINGER_MAIL_TOKEN]: "HOSTINGER_MAIL_TOKEN",
  [SETTING.HOSTINGER_MAILBOX_ID]: "HOSTINGER_MAILBOX_ID",
  [SETTING.HOSTINGER_MAILBOX_ADDRESS]: "HOSTINGER_MAILBOX_ADDRESS",
  [SETTING.MAILFLARE_URL]: "MAILFLARE_URL",
  [SETTING.MAILFLARE_API_KEY]: "MAILFLARE_API_KEY",
  [SETTING.MAILFLARE_MAILBOX_ID]: "MAILFLARE_MAILBOX_ID",
  [SETTING.MAILFLARE_MAILBOX_ADDRESS]: "MAILFLARE_MAILBOX_ADDRESS",
  [SETTING.MAILFLARE_READ_KEY]: "MAILFLARE_READ_API_KEY",
  [SETTING.SMTP_HOST]: "SMTP_HOST",
  [SETTING.SMTP_PORT]: "SMTP_PORT",
  [SETTING.SMTP_SECURE]: "SMTP_SECURE",
  [SETTING.SMTP_USER]: "SMTP_USER",
  [SETTING.SMTP_PASSWORD]: "SMTP_PASSWORD",
  [SETTING.MAIL_FROM_NAME]: "MAIL_FROM_NAME",
  [SETTING.MAIL_FROM_EMAIL]: "MAIL_FROM_EMAIL",
  [SETTING.MAIL_REPLY_TO]: "MAIL_REPLY_TO",
  // Inbound. Pinnable from the deploy for the same reason as SMTP: a mailbox
  // password baked into Railway should not be silently replaceable through a
  // screen.
  [SETTING.IMAP_ENABLED]: "IMAP_ENABLED",
  [SETTING.IMAP_HOST]: "IMAP_HOST",
  [SETTING.IMAP_PORT]: "IMAP_PORT",
  [SETTING.IMAP_SECURE]: "IMAP_SECURE",
  [SETTING.IMAP_USER]: "IMAP_USER",
  [SETTING.IMAP_PASSWORD]: "IMAP_PASSWORD",
  [SETTING.IMAP_SENT_FOLDER]: "IMAP_SENT_FOLDER",
  [SETTING.MAIL_OWN_DOMAINS]: "MAIL_OWN_DOMAINS",
  // Alerting and the developer tools follow the same rule as the rest: the
  // deploy can pin them, the Settings screen can set them, env wins.
  [SETTING.SLACK_WEBHOOK_URL]: "SLACK_WEBHOOK_URL",
  [SETTING.SLACK_BOT_TOKEN]: "SLACK_BOT_TOKEN",
  [SETTING.SLACK_DEFAULT_CHANNEL]: "SLACK_DEFAULT_CHANNEL",
  // Pinnable for the same reason as the webhook secret below: it is what
  // authenticates every inbound Slack request, and rotating it in the UI
  // should not be the same action as breaking every button already posted.
  [SETTING.SLACK_SIGNING_SECRET]: "SLACK_SIGNING_SECRET",
  [SETTING.GITHUB_TOKEN]: "GITHUB_TOKEN",
  [SETTING.GITHUB_OWNER]: "GITHUB_OWNER",
  [SETTING.GITHUB_ALLOWED_REPOS]: "GITHUB_ALLOWED_REPOS",
  [SETTING.GITHUB_APP_ID]: "GITHUB_APP_ID",
  [SETTING.GITHUB_APP_SLUG]: "GITHUB_APP_SLUG",
  // Pinned from the deploy for preference. A key that authenticates the app
  // across every customer installation should not be pasteable into a screen.
  [SETTING.GITHUB_APP_PRIVATE_KEY]: "GITHUB_APP_PRIVATE_KEY",
  [SETTING.GITHUB_APP_WEBHOOK_SECRET]: "GITHUB_APP_WEBHOOK_SECRET",
  [SETTING.GITHUB_APP_CLIENT_ID]: "GITHUB_APP_CLIENT_ID",
  [SETTING.GITHUB_APP_CLIENT_SECRET]: "GITHUB_APP_CLIENT_SECRET",
  [SETTING.GITHUB_PAGES_APP_ID]: "GITHUB_PAGES_APP_ID",
  [SETTING.GITHUB_PAGES_APP_SLUG]: "GITHUB_PAGES_APP_SLUG",
  [SETTING.GITHUB_PAGES_APP_PRIVATE_KEY]: "GITHUB_PAGES_APP_PRIVATE_KEY",
  [SETTING.NETLIFY_CLIENT_ID]: "NETLIFY_CLIENT_ID",
  [SETTING.NETLIFY_CLIENT_SECRET]: "NETLIFY_CLIENT_SECRET",
  [SETTING.VERCEL_CLIENT_ID]: "VERCEL_CLIENT_ID",
  [SETTING.VERCEL_CLIENT_SECRET]: "VERCEL_CLIENT_SECRET",
  [SETTING.VERCEL_INTEGRATION_SLUG]: "VERCEL_INTEGRATION_SLUG",
  [SETTING.PUBLISH_ROUTES_DISABLED]: "PUBLISH_ROUTES_DISABLED",
  [SETTING.GOOGLE_CALENDAR_ID]: "GOOGLE_CALENDAR_ID",
  // Pinning this one from the deploy is the difference between rotating the
  // secret in the UI and having every sender break on the next restart.
  [SETTING.WEBHOOK_SECRET]: "WEBHOOK_SECRET",
  // A capability that is misbehaving in production has to be switchable off by
  // somebody who is not waiting on a build.
  [SETTING.FLAG_SLACK_QUEUE]: "FLAG_SLACK_QUEUE",
  [SETTING.FLAG_REQUEST_BUDGETS]: "FLAG_REQUEST_BUDGETS",
  [SETTING.FLAG_SLACK_CONVERSATIONS]: "FLAG_SLACK_CONVERSATIONS",
  [SETTING.FLAG_WORKFLOWS]: "FLAG_WORKFLOWS",
  [SETTING.FLAG_DELIVERABLES]: "FLAG_DELIVERABLES",
  [SETTING.FLAG_PROMPT_VERSIONS]: "FLAG_PROMPT_VERSIONS",
  [SETTING.FLAG_AGENT_DASHBOARD]: "FLAG_AGENT_DASHBOARD",
  [SETTING.AGENT_MODE]: "AGENTS_MODE",
  [SETTING.AGENT_PER_SKILL]: "AGENTS_PER_SKILL",
};

// One process, one cache. Writes go through setSetting, which clears it.
const cache = new Map<string, string | null>();
let expiresAt = 0;
let cacheGeneration = 0;

export function clearSettingsCache() {
  cacheGeneration++;
  cache.clear();
}

export async function getSetting(key: string): Promise<string | null> {
  if (Date.now() >= expiresAt) { cacheGeneration++; cache.clear(); expiresAt = Date.now() + 60_000; }
  if (cache.has(key)) return cache.get(key) ?? null;

  const generation = cacheGeneration;
  const envKey = ENV_FALLBACK[key];
  const fromEnv = envKey ? process.env[envKey]?.trim() : undefined;
  if (fromEnv) {
    cache.set(key, fromEnv);
    return fromEnv;
  }

  const row = await prisma.appSetting.findUnique({ where: { key } });
  const value = row ? (row.secret ? decryptSecret(row.value) : row.value) : null;
  if (generation === cacheGeneration) cache.set(key, value);
  return value;
}

export async function setSetting(key: string, value: string, options: { secret?: boolean } = {}) {
  const secret = options.secret ?? false;
  const stored = secret ? encryptSecret(value) : value;
  await prisma.appSetting.upsert({
    where: { key },
    update: { value: stored, secret },
    create: { key, value: stored, secret },
  });
  cacheGeneration++;
  cache.delete(key);
}

export async function deleteSetting(key: string) {
  await prisma.appSetting.deleteMany({ where: { key } });
  cacheGeneration++;
  cache.delete(key);
}

/** True when the value is pinned by an environment variable and the UI shouldn't offer to edit it. */
export function isEnvManaged(key: string): boolean {
  const envKey = ENV_FALLBACK[key];
  return Boolean(envKey && process.env[envKey]?.trim());
}
