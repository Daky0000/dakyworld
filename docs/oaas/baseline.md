# OaaS website baseline

Inspected 16 December 2026. Branch: `content/oaas-reposition-2026-12-16`.

The public website is at the repository root. Existing internal editor and email changes are outside this rewrite. The JSON inventory records every root, blog and admin HTML page, link, form, redirect and dynamic price hook. Administrative and legacy internal HTML files are not marketing rewrite targets.

## Commercial sources

Foundation: GHS 3,150 introductory, GHS 4,500 standard. Growth: GHS 8,400 introductory, GHS 12,000 standard. Transformation: GHS 19,600 introductory, GHS 28,000 standard. These match shipped business constants and retainer checkout. Monthly introductions last three billed months; annual retainers prepay twelve introductory months and resume standard monthly billing from month thirteen. The stored business offer can override shipped constants; production stored retainer prices still need authenticated verification.

The public product catalogue returned HTTP 200. Only GHS is currently enabled. Website Builder products: website-builder, website-care, managed-website. Monthly introductory/standard prices: GHS 36/60, 120/192, 300/540. Product annual checkout bills ten monthly prices for twelve months, unlike the retainer annual rule. Preserve both calculations. Product tier display names differ between the catalogue and existing marketing cards. No tier identifiers, features or commercial terms will be changed in this positioning pass.

## Conversion paths

Pricing links to /retainer-checkout?plan=foundation|growth|transformation. The existing script submits to /api/public/retainer-purchases. Server creates a paused retainer and invoice; verified paid invoices activate access idempotently. Website Builder uses the existing compatibility check, quote and purchase flow, with /checkout as its dedicated checkout. Product customers sign in at editor.dakyx.com. Only active retainers confer product entitlements.

Contact currently offers an enquiry form, not a slot picker. assets/site.js submits to /api/webhooks/website-form. Preserve all fields, service option values, consent, honeypot and timing checks. Internal Google Calendar support exists, but public appointment availability and confirmation are not connected to this form. Use an enquiry CTA until confirmed scheduling exists. Newsletter remains explicitly unavailable.

## Evidence and release limits

Existing client names and the 30+, 30-hour, 70% and 48-hour claims require owner evidence and publication permission. Preserve their wording pending review; do not reuse them in new campaign assets. No production payment, booking or enquiry is created during baseline inspection. A successful catalogue response does not prove payment settlement or customer access. No deployment or publication is claimed. Legal files and commercial implementations are protected by recorded hashes.
