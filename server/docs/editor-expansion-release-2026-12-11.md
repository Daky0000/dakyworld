# Editor expansion release — 11 December 2026

## Scope and feature coverage

This release follows the requested editor improvement list. Existing product features were extended rather than replaced. Publishing a customer's website remains a separate explicit action; deploying the editor does not publish customer drafts.

| Improvement | Shipped behavior |
| --- | --- |
| Version history | Existing published versions and rollback review remain available. History now also offers named unpublished checkpoints, automatic snapshots, static previews, and revision-checked restore to draft. Restoration first keeps the current draft as a checkpoint. |
| Save recovery | Unsaved work survives tab closure through browser-local recovery, for up to 30 days when storage is available. Router blocking protects Back, Forward, and programmatic navigation. The full-page unload warning remains. |
| Undo and redo | Existing unified content/structure history now survives revisiting a page in the same tab when its revision matches. Refetching an unchanged revision preserves history. Grouping, moving, AI content edits, and spacing controls use the existing history. |
| Responsive editing | Existing desktop base styles, tablet overrides at 1024 px and below, and phone overrides at 640 px and below now state their scope beside controls. New spacing handles write to the selected breakpoint. |
| Layers | Existing search, hierarchy, drag ordering and visibility controls gain personal names, personal locks with descendant protection, group wrapping, keyboard container selection, and dragging into eligible containers. |
| Reusable components | Existing linked shared components remain the supported workflow for headers, footers and repeated sections. Reparenting refuses linked shared instances until detached. Shared publishing remains atomic across linked pages. |
| Global design | Existing approved heading, button and spacing styles can be reviewed across pages from website settings, now linked directly from Theme. Page theme changes have a static preview and apply against the preview's revision and source hash. |
| Publish preflight | Publish links to the new Checks panel. Existing source, revision, branch and provider checks remain in full review. Blanket claims that all links, contrast and mobile layouts were verified were removed. |
| Accessibility | Checks reports heading jumps, H1 count, missing image alt attributes, missing control names/labels, and insufficient contrast on detectable solid backgrounds. Editable findings offer element selection. |
| Media | The site library gains search, persistent folders, file sizes and an on-demand page-reference map. Existing image optimization, crop/focal-point controls, previews, and deletion safeguards remain. |
| Layout tools | Parent bounds, padding handles, 4 px snapping, Alt for 1 px steps, keyboard spacing controls, and stack/row/grid/centering presets complement existing flex/grid controls. |
| Performance | Field flattening is memoized; history, assistant and quality panels load on demand. The editor chunk decreased from approximately 469 KB before splitting to approximately 444 KB in the inspected production build. |
| Collaboration | Presence moves from process memory to the database, works across API replicas, includes selected elements, expires after 45 seconds and keeps browser tabs separate. Optimistic revision checks continue to reject conflicting writes. |
| SEO and sharing | Existing titles, descriptions, canonical URLs, robots directives and social previews remain in SEO. Missing titles/descriptions are also reported in Checks. |
| Contextual AI | Existing selected-field/page proposals and before/after comparisons gain individually selectable structural actions, rejection of stale preview results, explicit application progress and failure handling. Local layer locks are respected. |

## Persistence and safety limits

- Each page retains 50 named checkpoints and 100 automatic snapshots. Successful nonempty saves create automatic snapshots at most every five minutes. A snapshot is limited to 8 MB; oversized drafts still save normally, but do not receive automatic snapshots. Structural undo/redo stacks are omitted from checkpoint copies to avoid multiplying storage.
- A page checkpoint restores that page's draft. Linked shared components retain their current state. A changed published source refuses restoration; users can still restore published versions or copy changes manually.
- Undo recovery is limited to the same browser tab, 60 steps and 2 MB of session storage. Larger histories remain in memory for the current visit. Browser recovery is not a cross-device backup.
- Layer names and locks are personal browser preferences, not server access controls. Global/inherited theme changes and edits made by another authorized person can still affect locked content.
- Cross-container moves are limited to eligible flow content and plain containers. Cycles, forms/tables/interactive destinations, stale drafts and linked shared instances are refused. Layout changes can alter CSS selectors or wrapping; preview before publishing.
- Quality checks inspect one rendered viewport at a time, up to 2,000 elements and 200 findings. The report shows width and timestamp. External URL availability, image/gradient contrast, and assistive-technology testing require separate review. These checks do not certify accessibility.
- AI previews are static and content previews do not simulate structural proposals. Paid model calls are not required for the regression suite.

## Other regression fixes

The broader regression run exposed a malformed regular expression inside generated demo analytics JavaScript. The generated script now parses and missing-image reports reach the local test server. A parse assertion protects that path. New hosted sites prefer the configured hosting domain; installations without one retain sandboxed path hosting. Hosting tests cover the actual fallback and verify the opaque sandbox. The monitoring check now expects malformed JSON to return HTTP 400, matching the earlier payment release's error-handler correction.

## Verification and deployment

The local PostgreSQL test instance is bound to loopback and contains test fixtures only. Migration `20261211170000_editor_checkpoints` creates draft checkpoint and presence tables and adds asset folders; all 105 migrations apply. Regression checks exercise checkpoint preview/restore races, stale-source refusal, permissions, page isolation, durable presence, asset metadata, theme previews, grouping, reparenting and undo/redo.

Browser checks cover failed-save Back navigation, browser-restart recovery, retained undo, layer naming/locking, keyboard spacing, quality findings, checkpoint focus and preview, media search/folders, and desktop/tablet/phone layouts. Typechecks, production builds, final full-suite results and observed deployment status are recorded below when completed.

### Completed local verification

Server typecheck, check-harness typecheck, server compilation and the client production build passed. The full local server run passed 219 of 222 check files; the three failures (hosting fallback expectation, route introspection and integration-fixture isolation) were corrected and each passed on rerun. The browser run passed 30 of 32 files; the two corrected paths passed on rerun, with the final editor expansion check also passing after the responsive-panel correction. Optional cache HTTP integration still requires its separate dedicated database/Redis fixture, as before.

The credential scan and whitespace check passed. Integration fixture failures no longer print Authorization values. No customer draft was published, no real charge was made, and no paid AI request was needed for these checks.

### Observed production rollout

API and worker successfully deployed `cd21ffce4435ab5a7c60997cbe897def8254666b`. At 22:15 UTC on 11 December 2026, the production check confirmed the new migration, checkpoint and presence tables, asset-folder column and separately loaded editor assets. Paystack remained live, all six historical test purchases remained preserved, the production live-only filter was active, and uploaded source execution remained disabled.

Post-deployment readiness returned HTTP 200 with the database up and a two-second worker heartbeat. Desktop (1440 px) and phone (390 px) sign-in smoke checks returned HTTP 200, fitted the viewport and reported zero browser runtime errors. The unauthenticated checkpoint endpoint returned HTTP 401. Public product copy was verified live. The local test PostgreSQL instance was shut down cleanly.

The release CI passed typecheck/build, the full browser job, dependency policy, credential scanning and website metadata/link checks. The full database CI job was still running when this entry was written; its final result is available in [the release CI run](https://github.com/Daky0000/dakyworld/actions/runs/48886597819).
