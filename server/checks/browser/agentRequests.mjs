/**
 * The owner's Agent requests screen, against a mocked API: the summary reads
 * as numbers a person can act on, the "a rule could do this" group filters
 * the table, and stopping somebody's requests sends their email and says what
 * was deleted.
 */
import assert from "node:assert/strict";

const { chromium } = await import(process.env.PLAYWRIGHT_URL ?? "playwright");
let passed = 0;
const check = (label, condition, detail = "") => { assert.ok(condition, `${label}${detail ? ` — ${detail}` : ""}`); passed += 1; console.log(`  ok  ${label}`); };

const summary = {
  days: 30, total: 10, byRoute: { model: 8, rule: 1, failed: 1 }, applied: 6, failed: 0, costUsd: 0.0421,
  byKind: [{ kind: "content", count: 5 }, { kind: "color", count: 3 }],
  candidates: [{ candidate: "same-color-on-many", label: "Same color set on several elements", count: 4, examples: ["make all buttons gold"] }],
};
const item = (id, prompt, extra = {}) => ({ id, createdAt: "2026-12-07T10:00:00.000Z", site: { id: "s1", name: "Kofi Dental" }, user: { name: "Kofi", email: "kofi@example.com" },
  action: "instruction", prompt, attachments: 0, route: "model", actionKind: "content", model: "free-model", costUsd: 0.001, durationMs: 2400,
  proposedChanges: 2, affectedPages: 1, structuralActions: 0, findings: 0, candidate: null, candidateLabel: null, explanation: null, error: null, outcome: null, ...extra });

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const seen = { queries: [], optOuts: [] };
await page.route("**/api/**", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname.endsWith("/agent-requests/opt-outs") && request.method() === "POST") {
    seen.optOuts.push(request.postDataJSON());
    return route.fulfill({ json: { user: { name: "Kofi" }, deleted: 3 } });
  }
  if (url.pathname.endsWith("/agent-requests/opt-outs")) return route.fulfill({ json: { items: [] } });
  if (url.pathname.endsWith("/agent-requests")) {
    seen.queries.push(url.search);
    const filtered = url.searchParams.get("candidate") === "same-color-on-many";
    const items = filtered
      ? [item("r2", "make all buttons gold", { candidate: "same-color-on-many", candidateLabel: "Same color set on several elements", outcome: "applied" })]
      : [item("r1", "rewrite the hero so it sounds friendlier"), item("r2", "make all buttons gold", { candidate: "same-color-on-many", candidateLabel: "Same color set on several elements", outcome: "applied" })];
    return route.fulfill({ json: { summary, total: items.length, page: 1, pageSize: 50, sites: [{ id: "s1", name: "Kofi Dental", count: 10 }], items } });
  }
  return route.fulfill({ json: {} });
});

try {
  await page.goto("http://127.0.0.1:5199/builder-harness.html?agentRequests=1");
  await page.getByRole("heading", { name: "Agent requests" }).waitFor({ timeout: 20_000 });
  const text = await page.locator("main").innerText();
  check("the share a model answered is shown", text.includes("80%"), text.slice(0, 400));
  check("the share a rule could do is out of the model's answers", text.includes("50%") && text.includes("4 of the model's answers"));
  check("the pattern is named with a real example", text.includes("Same color set on several elements") && text.includes("make all buttons gold"));
  check("the customer's own words are in the table", text.includes("rewrite the hero so it sounds friendlier"));

  await page.getByRole("button", { name: /Same color set on several elements/ }).first().click();
  await page.waitForFunction(() => !document.body.innerText.includes("rewrite the hero so it sounds friendlier"), null, { timeout: 10_000 });
  check("choosing a pattern filters the table to it", seen.queries.some((q) => q.includes("candidate=same-color-on-many")), seen.queries.join(" | "));

  await page.getByLabel("Their account email").fill("kofi@example.com");
  await page.getByRole("button", { name: "Delete and stop keeping" }).click();
  await page.getByText("3 requests deleted, and no new ones will be kept.").waitFor({ timeout: 10_000 });
  check("stopping someone sends only their email", JSON.stringify(seen.optOuts) === '[{"email":"kofi@example.com"}]', JSON.stringify(seen.optOuts));
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  console.error(`FAIL  ${error.message}`);
  await browser.close();
  process.exit(1);
}
await browser.close();
console.log(`\n${passed} passed`);
