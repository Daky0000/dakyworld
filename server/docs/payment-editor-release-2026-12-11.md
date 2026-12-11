# Payment and editor reliability release — 11 December 2026

## Scope

This release contains the implementation work following the codebase audit. The user authorized deployment and explicitly authorized enabling live Paystack payments while preserving test history and excluding test purchases from production access and revenue.

## Changes

- Uploaded source builds are refused in deployed application processes, regardless of the optional disable flag. Prebuilt HTML and assets remain importable.
- Invoices, payment attempts, purchases, receipts, and provider event records store their payment environment. The migration classifies historical Paystack rows from the explicit stored test-mode setting before it is switched. It preserves those rows and removes their previously counted test amounts from client lifetime value.
- Production subscription access, site payer selection, customer billing totals, and revenue summaries exclude test payments. External users cannot obtain the staff tier through global permissions. Test orders remain visible to staff with a Test payment badge.
- Definite Paystack initialization refusals can retry the same durable reference. Uncertain outcomes remain blocked from blind replacement.
- Stripe checkout claims a durable attempt, uses a stable idempotency key, and stops blind retries before the provider's key-retention guarantee can expire. Manual payment checks dispatch to Stripe reconciliation when applicable.
- Payment settlement creates an activation outbox entry in the same transaction. The worker retries post-payment subscription/retainer activation and exposes unresolved activation errors in the orders alerts. Uncertain subscription creation still requires provider reconciliation, not another charge request.
- Paystack event leases now use owner tokens. A stale worker cannot complete an event reclaimed by a later worker.
- Orders collected totals include first-period paid invoices as well as renewal receipts without counting test collections.
- USD quoting and payment initialization share the enabled-currency policy. USD remains disabled in production until merchant approval and a separate end-to-end test.
- Publish requests and reviewer responses queue durable notification jobs. The interface distinguishes queued from delivered notification states. Delivery rechecks recipient access; revoked or unavailable recipients are cancelled rather than counted as delivered.
- Editor links and page switching wait for saving, and failed saves require a leave/stay decision. Same-tab recovery and the existing full-page unload warning remain available.
- Media dialogs use focus entry, keyboard containment, top-dialog ownership, and focus restoration. Touch toolbar hit areas are at least 44 CSS px in inspected tablet and phone layouts.
- Buffered JSON is limited to 48 MB, with imports limited to 32 MB compressed and 128 MB expanded. The existing chunked video upload path remains available. This intentionally replaces the unsafe multi-gigabyte buffered import limit; it is not a new streaming archive importer.
- Tar and React Router were upgraded, and the transitive unzipper version is overridden to a patched release. The dependency gate passes. The pre-existing Zod exception remains accepted until 15 December 2026; moderate server findings remain reported.
- CI now runs the maintained full browser suite. Stale image selectors and incomplete offline payment mocks were corrected.

## Verification

- Server typecheck, check-harness typecheck, server compilation, and client production build pass.
- All 30 existing browser checks pass. The additional editor release check passes failed-save navigation, retry, media focus, keyboard containment, focus restoration, 44 px touch toolbar controls, and layouts at 1440, 768, and 390 CSS px.
- A native PostgreSQL 17 test instance runs only on loopback under ignored temporary files. All 104 migrations apply. Production was never used as a regression-test fixture.
- Database-backed checks pass for payment callbacks, payment release isolation/concurrency, website access (120 checks), edit guards (61), plan scope (21), dunning (18), plan limits (43), publishing concurrency, and publish jobs (34).
- Additional relevant checks pass for products, entitlement, tier features, care-plan billing (61), package import (68), source builds (29), currency, grace periods, fetch isolation, checkout-token scope, spreadsheets (48), and geolocation updates.
- The offline Paystack suite passes all 21 scenarios. The new release suite verifies refusal to execute uploaded code in production, preservation and exclusion of test money, denial of paid access from test subscriptions, durable activation, Stripe idempotency, stable Paystack retry references, and notification deduplication.
- The configured working-tree secret scan and whitespace checks pass. The UI detector's four image warnings are matches inside comments or descriptive strings, not broken rendered images.

## Rollout and limits

The production preflight at 16:38 UTC verified the stored historical mode as test, all six subscription records as Paystack test subscriptions, and the stored live key as accepted. Deploy the API and worker with the migrations first. Then switch the stored Paystack mode to live and verify both service versions, readiness, source-build refusal, mode classification, and the public quote endpoint.

A successful live charge, refund, real renewal, provider dashboard webhook registration, and a new publish to a test website are separate operational checks. This release does not claim those transactions were performed. No live payment or email is created merely to prove deployment.

The original audit remains available as a historical record. Larger architectural recommendations, including isolated remote source-build infrastructure, streaming archive ingestion, splitting the editor component, and a broad compatibility/readiness redesign, remain future work.

## Observed production rollout

API and worker both successfully deployed commit `af6e565941d3f4e797cfcbd4c3302fd77cc99594` on 11 December 2026. All 104 migrations are applied. Paystack live mode was enabled at 16:46 UTC after verifying the live key and historical classification. A separate worker check at 16:47 UTC confirmed live mode and the production live-only payment filter after the settings-cache expiry window.

Six historical test purchases and eight test attempts remain preserved; there were zero live purchases at activation. Uploaded source execution is disabled in the deployed application. The public website, editor, and app returned HTTP 200. Database readiness, worker heartbeat, and the GHS public payment quote passed after activation.

GitHub CI passed typecheck/build, credentials, dependency policy, editor browser checks, and website metadata/link checks. The full database regression job was still running at the time of this rollout entry; the focused database checks described above passed locally. No real charge, refund, renewal, publish, or notification was created for rollout verification.
