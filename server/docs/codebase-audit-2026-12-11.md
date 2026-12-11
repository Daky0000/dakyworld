# Codebase, payment readiness, and website editor audit

This document preserves the original audit snapshot. The remediation and deployment record is [payment-editor-release-2026-12-11.md](payment-editor-release-2026-12-11.md).

Audited on 11 December 2026, approximately 14:25–14:30 UTC (Africa/Accra).

## Decision

The public website, editor, API, database, and background worker are running. **Real payment collection is not live: production is using Paystack test mode.** The live Paystack key is stored and accepted by Paystack, but it is not selected. Stripe and Hubtel are not configured.

**Do not open paid onboarding until the source-build execution issue is contained and the payment environment is separated from test data.** Uploaded framework source can currently reach npm execution inside the production API environment. This is the most serious code finding.

This was an audit. No application source, production configuration, subscriptions, invoices, customer records, or deployment was changed. Production inspection used read-only queries and provider verification requests. No payment, refund, publish, email, or exploit was executed in production.

## Scope and confidence

The selected checkout is `C:/Users/ASUS/Pictures/Dakyworld/repo`. Its HEAD was `6ae46a1`, dated 11 December. The API and worker both report successful deployments of `c1ada826d2d60f8d6d03f542b40e409947e9a01e`, dated 8 December. The newer commit changes the public site's Google Business verification metadata, so the API commit difference is not evidence of a failed application deployment. The deployed editor JS and CSS filenames match the local production build.

The inventory contains 446 server source files, 189 client source files, and 257 files under checks. Inspection concentrated on payments, public checkout, subscription lifecycle, editor state, permissions, package imports, publishing, deployment, and security gates. This is not a claim that every line or every integration was exercised.

Evidence levels used below:

- **Production verified:** a current public response, redacted runtime setting, database aggregate, or provider read request.
- **Reproduced locally:** actual application components exercised in Chromium with mocked APIs, or an executed check.
- **Code verified:** a traced implementation path; its failure was not induced on production.

## What is live

| Surface | Result | What the result establishes |
|---|---|---|
| `https://dakyx.com` | HTTP 200 | The public website is served. |
| `https://editor.dakyx.com` | HTTP 200 | The editor login/application shell is served. |
| `https://app.dakyx.com` | HTTP 200 | The customer application shell is served. |
| Editor `/api/ready` | HTTP 200; database up | The API can query its database. |
| OS `/api/ready` | HTTP 200; database up | The OS API can query its database. |
| Editor and OS `/api/ready/worker` | HTTP 200; heartbeat 3–4 seconds old | A recent worker heartbeat is present. |
| Public product catalogue | HTTP 200 | Current GHS plans are published. |
| Public monthly Starter quote | GHS 36 upfront; GHS 60 standard | The production quote endpoint responds with the intended current price. |
| Requesting a USD quote | Returns GHS | USD is disabled in the running environment. |
| Paystack | **Test mode** | The active test key is accepted. A separately stored live key is also accepted. |
| Stripe | Unconfigured | Neither a secret key nor webhook secret is available through application settings. |
| Hubtel payments | Unconfigured | The required payment credentials are not complete. |
| Payment webhook inboxes | 0 pending; 0 errors | There was no backlog at inspection time. This does not prove future callback delivery. |
| Website subscriptions | 6 active; all 6 verified as test subscriptions | These records must not be described as real paid customers or real revenue. |
| Payment attempts | 6 paid; 2 pending, all Paystack | The attempt table has historical activity; counts alone do not establish live money. |
| Recurring receipt rows | 2 | Recorded renewals exist; the associated environment is currently test. |
| Paid purchases without a subscription | 0 | No current purchase was stranded in that particular state. |
| Publish jobs | 1 completed | A historical job completed. No fresh end-to-end production publish was performed. |

The production API returns CSP and HSTS headers. Readiness only establishes process/database/heartbeat health; it does not establish payment mode, email delivery, host permissions, callback registration, or a successful new customer journey.

## Findings by priority

There are 17 prioritized findings: 2 P0 launch/security blockers, 6 P1 findings, and 9 P2 findings. Latent Stripe issues are explicitly identified because that provider is currently disabled.

### F01 — P0: Customer source imports can execute code with production privileges

**Evidence:** Code verified; production configuration verified.

`src/services/websiteManagement.ts:852` accepts package imports and defaults `autoBuild` to true. Creating a site with package data and the older import route also enter package analysis. `src/services/websitePackageImport.ts:473` defaults automatic builds on and calls `buildSourceProject` at line 577. `src/services/website/sourceBuild.ts:297` copies the entire API environment into child processes. Lines 306 and 327 run `npm install` and `npm run build` from the uploaded project.

`DISABLE_SOURCE_BUILD` is absent in production; the runtime check reports that source builds are not disabled. `canRunLocalBuild` only checks whether Node is available. A paid external customer can create their own site, and site management permissions permit package import. These checks establish authorization to import a website, not trust to run arbitrary operating-system commands.

An uploaded build or npm lifecycle script can use the API service's credentials, filesystem access, and network access. A temporary directory is not a security boundary. Synchronous installation/build also blocks the API event loop for potentially minutes. No exploit was run to prove secret access.

**Action:** Immediately disable local source builds on the production API and worker. Continue accepting already-built HTML/assets. Run source builds only in a separate disposable sandbox with no application secrets, restricted network access, filesystem containment, CPU/memory/time limits, and bounded output. Removing npm install scripts alone is insufficient because the build script is itself executable code.

**Acceptance:** Importing a source-only archive on the API never starts npm or a shell. Isolated builds cannot read application secrets, reach the production database, or write outside their workspace.

### F02 — P0 for paid launch: Production checkout is in Paystack test mode

**Evidence:** Production verified at 14:26:53 UTC.

The runtime reports `mode: test`, with both live and test keys present. Paystack accepts the active test key and the stored live key. All six existing subscription codes were fetched through Paystack and reported `domain: test`.

Customers can traverse a hosted payment flow without establishing real revenue. A healthy database, a PAID invoice, an ACTIVE subscription, or a completed test webhook does not change that fact.

**Action:** Separate test and production purchases before selecting live mode. Retain audit history, identify test accounts and subscriptions, and prevent test entitlements from being counted as paid production access. Then select the verified live key, confirm the production callback URL in the Paystack dashboard, and perform an explicitly authorized small live transaction and its reconciliation.

**Acceptance:** The live environment reports live mode, a verified live transaction settles the matching invoice once, a live subscription is created, and its customer receives access. A test callback cannot settle a live invoice.

### F03 — P1: Failed checkout initialization can permanently strand an invoice

**Evidence:** Code verified.

`src/services/payments.ts:96` creates the unique payment attempt before calling the provider. If initialization fails before a URL is saved, the row remains INITIALIZING with no URL. On retry, lines 87–92 find that row and refuse another checkout. The scheduled reconciliation in `src/services/paystackEvents.ts:126` only verifies payment; it does not recover an unpaid checkout URL or resolve a provider-confirmed nonexistent reference. Searches found no normal application route that safely resets such an attempt.

Keeping uncertain attempts is correct for avoiding duplicate charges. The missing piece is a safe recovery path for a known failed initialization, including validation or credential failures.

**Action:** Validate prerequisites before claiming the attempt. Distinguish definite failure from uncertain provider outcome. Add a support/reconciliation flow that recovers the original checkout where possible and only replaces an attempt after authoritative confirmation that the earlier one cannot be paid.

**Acceptance:** Provider refusal, timeout, invalid callback, and server restart each lead to a recoverable state without duplicate payable checkouts.

### F04 — P1, latent while Stripe is disabled: Stripe checkout is not durably claimed or idempotent

**Evidence:** Code verified.

`src/routes/invoices.ts:161` checks for an existing attempt/reference, then line 163 calls Stripe and line 181 stores the session. There is no unique attempt claim before the provider call and no Stripe idempotency key. Two requests can both pass the initial check, create two payable sessions, and overwrite the invoice reference. A timeout after Stripe creates a session has the same recovery problem.

**Action:** Use a durable, uniquely claimed attempt and a stable Stripe idempotency key. Reconcile provider sessions after uncertain outcomes. Do this before enabling Stripe.

**Acceptance:** Concurrent requests create one session. A response loss reuses the same session. Every successful charge remains reconcilable.

### F05 — P1: Post-payment activation is best effort, without a durable retry

**Evidence:** Code verified; no currently stranded paid website purchase was found.

`src/services/payments.ts:190` starts website recurring billing and activates retainers only after the invoice transaction commits. Errors are caught and logged at lines 209 and 218. Later callbacks return early for an already-paid invoice, so they do not retry these actions. The scheduler processes payments and invoices but contains no equivalent retry for these first-payment activation failures.

A brief failure can leave money recorded as paid while recurring billing never starts, or a purchased retainer remains paused. Website purchases in billing state NONE can still grant access after the first payment, increasing the revenue impact.

**Action:** Write an activation/outbox job in the payment transaction. Retry it idempotently, expose unresolved jobs to operations, and reconcile the paid invoice independently of subscription creation.

**Acceptance:** Crash or provider failure immediately after settlement recovers automatically, with one subscription and one retainer activation.

### F06 — P1: The shipped-dependency security gate fails

**Evidence:** Executed `node scripts/audit.mjs` against the current registry.

The server audit reports 30 affected package entries: 5 high and 25 moderate. The client reports 2 high entries. These are package counts, not the number of distinct advisories: several advisories affect the same package. No critical entry was reported.

The failing advisory roots include tar, unzipper, ws, and react-router. Locked examples are tar 7.5.22, unzipper 0.10.14, ws 8.22.0, and client react-router 7.18.4. The existing accepted Zod advisory remains allowed only until 15 December 2026.

Reachability must be assessed before describing a scanner result as an exploitable production vulnerability. For example, tar is used by the MaxMind updater against a fixed upstream and filters extraction to a database file. Some React Router advisories concern SSR or deserialization paths that may not execute in this Vite SPA. That limits particular attack paths; it does not make the current security gate pass.

**Action:** Apply compatible security updates with regression checks. Trace each remaining advisory to a reachable entry point; document narrowly scoped, expiring exceptions only where justified. Review the Zod exception before its deadline.

Advisory examples: [tar archive path handling](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4), [unzipper path validation](https://github.com/advisories/GHSA-2756-j7rr-9464), [ws memory exhaustion](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), [React Router deserialization](https://github.com/advisories/GHSA-qhgm-jj2j-75wj).

### F07 — P1: Upload ceilings permit API memory exhaustion

**Evidence:** Code verified; no load attack performed.

`src/routes/website.ts:97` parses write requests with a 3 GB JSON body ceiling. `src/services/websitePackageImport.ts:32` allows 2 GB compressed and 4 GB uncompressed. The body, parsed base64 string, decoded buffer, inflated files, and transformed assets can coexist in memory. A nominal file-size limit therefore understates peak memory by several multiples. Authorization precedes this parser, which reduces exposure to authenticated users but does not protect availability from an authorized or compromised customer account.

**Action:** Stream uploads to bounded object storage, use upload tickets, and process imports in an isolated worker with per-account concurrency and memory budgets. Keep normal JSON request limits small. Size limits must reflect the service's actual memory allocation.

### F08 — P1 accessibility: Media dialogs do not move or contain keyboard focus

**Evidence:** Reproduced locally and code verified.

`client/src/components/WebsiteAssetLibrary.tsx:1183` renders the Media Library dialog with `aria-modal`, but does not use the existing dialog focus helper or equivalent focus management. The image-preview and replacement dialogs have similar independent implementations. The Chromium probe opened the actual picker and found `focusMovedInside: false`. Escape did close the picker through current handlers; absence of Escape handling is therefore not reported as a failure.

The application already has a reusable implementation in `client/src/components/ConfirmDialog.tsx:14` and uses it for publish confirmation. Apply it consistently and handle stacked dialogs so only the top dialog owns focus.

**Impact:** Keyboard and screen-reader users can remain on background controls while the visible modal is open. Relevant requirements include WCAG 2.4.3 and modal-dialog focus behavior.

**Acceptance:** Focus enters the dialog, Tab and Shift+Tab stay inside it, nested previews have one active focus owner, and closing restores the opener. Suggested refinement: `$impeccable harden`.

### F09 — P2: Internal navigation leaves failed or unsaved edits behind without a decision

**Evidence:** Reproduced locally.

After a simulated save failure, clicking Back to Pages removed the editor with zero navigation confirmations and zero additional save attempts. `client/src/pages/WebsiteEditor.tsx:3301` uses a direct Link. The page switcher at line 1758 starts a save but navigates immediately, without awaiting success. `beforeunload` at line 1414 guards full page exits, not normal React Router navigation.

The probe confirmed that sessionStorage retained recovery data. This is a mitigation: do not describe the result as immediate irreversible loss. It still leaves work uncommitted, and recovery is tied to the same tab and storage availability.

**Action:** Add one navigation guard covering Back, page switching, route changes, and keyboard shortcuts. Await pending writes; on failure offer Retry, Stay, or Leave with a precise recovery message. Suggested refinement: `$impeccable harden`.

### F10 — P2: Payment records do not preserve their provider mode

**Evidence:** Code verified; current test subscriptions production verified.

Payment attempts and website subscriptions store provider identifiers but no immutable test/live mode. `lib/paystack.ts` verifies transactions and callbacks using the currently selected mode. Switching the global setting changes how historical records are verified. The current six test subscriptions would remain in the production database after a simple mode toggle, and test callbacks would be refused under the live key while their ACTIVE rows still exist.

**Action:** Store mode/account identity on attempts, subscriptions, receipts, and webhook events. Separate test data from production entitlement and revenue queries. Treat this as part of F02's migration, not a reason to silently toggle modes.

### F11 — P2: Enabling USD quotes still cannot produce a Paystack checkout

**Evidence:** Code verified; production currently avoids the path by disabling USD.

`src/services/websitePricing.ts` enables USD through `WEBSITE_USD_ENABLED`. The quote service can then create USD invoices, but `src/services/payments.ts:86` unconditionally rejects every Paystack invoice whose currency is not GHS.

**Action:** Use one processor-capability check for both quoting and charging. Keep USD unavailable until merchant approval and an end-to-end test exist. Changing the environment flag alone is insufficient.

### F12 — P2, latent while Stripe is disabled: Check Payment cannot reconcile Stripe

**Evidence:** Code verified.

`src/routes/invoices.ts:203` always calls `settleFromProvider`, which accepts Paystack and Hubtel only. A Stripe invoice therefore fails the manual check even though `reconcileStripeSession` exists in `src/services/paymentWebhookEvents.ts`.

**Action:** Dispatch verification by the attempt's recorded provider and use the same reconciliation implementation as callbacks.

### F13 — P2: The orders collected total omits initial payments

**Evidence:** Code verified.

`src/routes/commerce.ts:80` builds the collected summary exclusively from PaymentReceipt. The first invoice settlement updates the invoice and lifetime value but does not create that receipt. Renewal handling does create receipts. The summary therefore counts renewals while omitting setup or first-period collections.

**Action:** Use a single immutable payment ledger for initial and recurring collections, or clearly label the existing metric as renewal collections. Filter test-mode records out of production revenue. Avoid adding paid invoices and receipts without deduplicating the same payment.

### F14 — P2: Publish requests can appear delivered when no email was sent

**Evidence:** Code verified.

`src/services/websitePublishRequests.ts:85` returns zero notifications if mail is not configured and catches individual send failures. The API returns both `notified` and `publishers`. `client/src/pages/WebsiteEditor.tsx:645` only checks publisher count and the repeated flag. It can clear the error when publishers exist but none was notified; on repeat it says people have been told. The ten-minute repeat window also suppresses immediate notification retries after failure.

**Action:** Distinguish request recorded, notification queued, sent, and failed. Use a durable delivery job and retry independently of duplicate-request protection. Include eligible internal publishers in recipient policy where appropriate. Suggested refinement: `$impeccable clarify`, then `$impeccable harden`.

### F15 — P2: Mobile toolbar targets remain small

**Evidence:** Measured in Chromium at actual editor viewport widths.

At 390 CSS px, 11 of 19 visible controls were below a 44×44 CSS px touch target. Examples include Back 32×32, Publish 73×32, more publish options 30×32, and account 30×30. At 768 px, 21 of 29 controls were below that target. CSS sources include `index.css:523`, 547, and 552.

There was no document-wide horizontal overflow at 390, 768, or 1440 px. The 44 px recommendation is an ergonomic target and WCAG 2.5.5 enhanced target guidance; these measurements alone do not prove a WCAG 2.5.8 AA violation, whose threshold and exceptions differ.

**Action:** Use 44 px hit areas on touch layouts while preserving compact icon artwork. Keep a short, visible save-state label on small screens instead of relying mainly on a colored dot. Suggested refinement: `$impeccable adapt`.

### F16 — P2: Most browser regressions are excluded from CI

**Evidence:** Configuration and executed suite.

`.github/workflows/security.yml` runs only `builderUsability.mjs` and `paystack-checkout.mjs`. The local runner discovers 30 browser checks. The full run passed 29 and failed the image check on a stale selector. Publish requests, publish verification, editor frame isolation, video uploads, and many inspector checks are currently outside that CI browser job.

**Action:** Refresh the image test and run the maintained full suite in CI, or explicitly shard it. Do not weaken assertions or silently skip browser setup failures.

### F17 — P2: The offline payment harness has stale dependency mocks

**Evidence:** Reproduced locally.

The committed `checks/paystackSafety.ts` passes its first nine scenarios, then reaches the real `aiCreditPurchase.findUnique` through invoice settlement and fails because local Postgres is unavailable. It describes itself as having no database writes or real Paystack calls but no longer stubs all database dependencies.

A temporary diagnostic copy added only `aiCreditPurchase.findUnique => null` and `websitePurchase.findFirst => null`; all 21 scenarios then passed. The committed check was not changed. This shows that the original failure is harness drift, while leaving the actual database-backed settlement checks unverified in this session.

**Action:** Make offline dependencies explicit and fail on unexpected database access. Keep separate database-backed concurrency checks for actual transaction semantics.

## Editor quality and improvement direction

The editor has a coherent task-oriented structure: canvas, layers, inspector, save status, and publishing. Its strengths are functional rather than decorative. Retain the existing product structure while fixing reliability and accessibility.

Other strengths worth preserving are raw-body webhook signature verification, durable callback insertion before acknowledgement, amount/currency/customer checks before Paystack settlement, atomic invoice transitions, encrypted reusable card authorization, explicit external site membership, default-deny route classification, SSRF defenses, conflict-aware drafts, same-tab recovery, and distinct saved/committed/live publish states. The executed checks provide evidence for several of these boundaries; the remaining database-backed paths still need the verification described below.

The following scores are provisional implementation ratings for the inspected editor and local fixtures, not a WCAG certification or a production performance benchmark.

| Dimension | Score / 4 | Evidence |
|---|---:|---|
| Accessibility | 2 | Publish confirmation has focus management; media dialogs do not. Controls generally have labels. |
| Performance | 2 | Screens are lazy loaded, but the editor chunk is 446.67 kB raw / 129.47 kB gzip, alongside shared bundles. Imports can block the API. |
| Responsive behavior | 3 | No outer overflow in three inspected widths; small touch targets remain. Per-device typography checks pass. |
| Theming | 3 | The editor uses semantic CSS variables and light/dark rules; several shared media dialogs still use fixed white surfaces. |
| Implementation integrity | 3 | Product-specific tools and real state feedback; notification and readiness wording need stronger evidence. |
| **Total** | **13 / 20** | **Significant targeted work remains.** |

The mechanical Impeccable detector reported four apparent broken images. All four were false positives: it matched literal `<img>` text in comments or labels at editor lines 2051, 2144, 2731, and 2752. They are not missing rendered image sources.

After F08, F09, F14, and F15, prioritize these improvements:

1. Separate canvas editing, draft persistence, navigation, and publish tracking out of the approximately 4,600-line editor component. Preserve behavior through the existing browser suite before optimizing render boundaries.
2. Make readiness specific: page exists, editable fields discovered, assets resolved, connection verified, and publish destination available. `WebsiteWelcomeFlow.tsx:554` currently derives “ready to edit” primarily from a page ID, not a full compatibility report. Provide actionable limitations for framework or script-dependent pages.
3. Add an informative/decorative image choice and an alt-text nudge. The current image panel has an editable alt field but does not require users to consider the distinction. Do not force descriptive text on decorative images.
4. Keep approval semantics explicit. A reviewer response currently records advice; it is not a hard publishing gate. Implement mandatory approval only as a deliberate workflow setting, bound to a draft revision.
5. Keep explicit proposal/apply behavior as the safe customer default for AI changes. Display which page and fields will change, retain undo, and continue checking both role and plan permissions on the server.

Suggested refinement sequence: `$impeccable harden`, `$impeccable adapt`, `$impeccable clarify`, `$impeccable optimize`, then `$impeccable polish` after functional acceptance checks.

## Verification performed

| Check | Result |
|---|---|
| Server `npm run typecheck` | Passed. |
| Check harness `npm run checks:types` | Passed. |
| Client `npm run build` | Passed after running outside the filesystem sandbox. |
| Full browser runner | 29 of 30 passed. The original image test uses an obsolete control. |
| Temporary image test with current Preview → Use Image flow | Passed, including replacement sizing, upload preview, autosave, background replacement, mode switching, reopening, and focus preservation in the framing controls. |
| Original Paystack offline harness | Failed after nine passing scenarios on an unexpected database call. |
| Temporary Paystack harness with missing dependencies stubbed | All 21 scenarios passed. |
| Selected independent checks | 11 passed: appSurface, websiteRouterTable, websiteFetch, websiteGrace, websiteCurrency, websiteResponsive, websitePreviewRuntime, websiteSourceStructure, websitePropertyAudit, originGuard, websiteClientWorkspace. |
| Database-dependent edit guard | Refused because an isolated local test/editor database was unavailable. |
| Secret scan of working tree | Passed; no credential finding from the configured patterns. Not an exhaustive entropy scan or a new history audit. |
| Dependency security gate | Failed; details in F06. |
| Production settings and aggregates | Read-only verification completed; no raw secrets or customer details printed. |

The selected checks include 32 grace-period checks, 32 currency checks, 90 responsive checks, 33 source-structure checks, and 969 property-inventory assertions. Many inventory checks verify structure or declarations; they are not 969 separate end-to-end user journeys.

Local diagnostic scripts are in ignored `server/tmp/audit-*-20261211.*` files. Screenshots are in ignored `server/checks/artifacts/audit-20261211/`, with 390, 768, and 1440 px captures. Test copies deliberately leave committed application and test source untouched.

## What remains unverified

- A new live charge, real settlement, refund, chargeback, renewal, and cancellation after a live payment. The active production mode was test.
- Paystack dashboard webhook registration and delivery history. Empty local inboxes do not prove dashboard configuration.
- Database-backed regression and transaction-race checks against a disposable database. No production regression fixtures were created.
- A new publish to a test website, live host propagation, rollback, and replace-same-key cache behavior in production.
- Delivery of welcome, password, dunning, and publish-request emails. No messages were sent by the audit.
- Full screen-reader coverage, contrast measurement across every theme, real mobile hardware testing, and load/performance benchmarking.
- Reachability and fixes for every dependency advisory. The audit reports the current security gate accurately without equating every transitive advisory with a demonstrated exploit.

## Recommended execution order

1. Contain F01 by disabling source execution on production services. Review import activity and service logs for unexpected builds; absence of an audit record does not prove absence of execution, because analysis occurs before the import is committed.
2. Separate the six verified test subscriptions and test entitlement/revenue records from production. Do not erase their history or blindly reuse them under live mode.
3. Correct checkout recovery, durable payment activation, and enabled-provider verification. Patch and assess the dependency findings.
4. Fix editor navigation and dialog focus, then refresh the image and payment harnesses. Enable the maintained full browser suite in CI.
5. Run database-backed checks on a disposable database. Verify production callback configuration, then complete a deliberately authorized live payment and a publish to a test site.
6. Finish mobile target sizes, honest notification/readiness messages, and focused performance improvements. Apply visual polish only after these paths are dependable.

The service is online. The payment system is currently a functioning test environment inside the production deployment, and the source import path needs containment before broader customer access.
