/**
 * Website cloner (services/siteCloner.ts): the export's address rewriting, and
 * (with CLONER_LIVE=1, network needed, no database) one real run of the
 * Python redesigner through the job runner, up to the point it is added to
 * the editor. Run: npx tsx checks/siteCloner.ts
 */
import assert from "node:assert/strict";
import { localiseHtml } from "../src/services/siteCloner.js";

const pageFiles = new Map([
  ["home", "index.html"],
  ["about", "about/index.html"],
  ["work-alpha", "work/alpha.html"],
]);

// From the home page.
let out = localiseHtml(
  `<img src="/website/clone-x/assets/dw/a1.webp"><a href="/website/clone-x-about">About</a><a href="/website/clone-x-work-alpha#top">A</a><a href="https://editor.dakyx.com/website/clone-x/">Home</a><a href="/website/clone-xy-about">Other site</a>`,
  { slug: "clone-x", filePath: "index.html", pageFiles },
);
assert.match(out, /src="assets\/dw\/a1\.webp"/);
assert.match(out, /href="about\/index\.html"/);
assert.match(out, /href="work\/alpha\.html#top"/);
assert.match(out, /href="index\.html"/);
assert.match(out, /href="\/website\/clone-xy-about"/, "another site's address is left alone");

// From a page one folder down.
out = localiseHtml(
  `<link href="/website/clone-x/assets/dw/s.css"><a href="/website/clone-x-home">Home</a><a href="/website/clone-x-work-alpha">A</a><a href="/website/clone-x-missing">?</a>`,
  { slug: "clone-x", filePath: "about/index.html", pageFiles },
);
assert.match(out, /href="\.\.\/assets\/dw\/s\.css"/);
assert.match(out, /href="\.\.\/index\.html"/);
assert.match(out, /href="\.\.\/work\/alpha\.html"/);
assert.match(out, /href="\/website\/clone-x-missing"/, "an address with no page is left alone");
console.log("localiseHtml: 9 checks passed");

if (process.env.CLONER_LIVE === "1") {
  const { clonerReadiness, startCloneJob, getJob, jobZipPath } = await import("../src/services/siteCloner.js");
  const ready = await clonerReadiness();
  console.log("readiness:", ready);
  assert.ok(ready.ready, ready.detail);
  const job = await startCloneJob({ designUrl: "https://heritage-template.webflow.io", contentUrl: "http://info.cern.ch", maxPages: 4, userId: "nobody" });
  let current = getJob(job.id)!;
  while (current.status === "running") {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    current = getJob(job.id)!;
  }
  // Wait for the import step to give up on the missing database.
  while (current.status === "importing") {
    await new Promise((resolve) => setTimeout(resolve, 500));
    current = getJob(job.id)!;
  }
  console.log(current.log.slice(-6).join("\n"));
  console.log("status:", current.status, "zip bytes:", current.zipBytes, "error:", current.error);
  assert.ok(current.zipBytes && current.zipBytes > 10_000, "the script wrote its ZIP");
  assert.ok(jobZipPath(job.id), "the ZIP stays downloadable");
  console.log("live run: the redesigner ran through the job runner");
  process.exit(0);
}
