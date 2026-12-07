import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_URL ?? "playwright");

/**
 * "Ask to publish" (services/websitePublishRequests.ts, 7 Dec 2026), as each
 * role sees it.
 *
 * An EDITOR used to finish a change and find no Publish button and nowhere to
 * send it. Now: the editor gets "Ask to publish", which confirms first and
 * then records the request; a PUBLISHER sees who asked and opens the usual
 * publish confirmation from the banner; a REVIEWER (who until now held a
 * capability no screen used) can approve. Nothing here publishes on its own.
 */
const ORIGIN = "http://127.0.0.1:5199";
const browser = await chromium.launch({ headless: true });
const errors = [];
let passed = 0;
const check = (label, condition, detail = "") => { assert.ok(condition, `${label}${detail ? ` — ${detail}` : ""}`); passed += 1; };

const ROLE = {
  EDITOR: ["view", "edit"],
  PUBLISHER: ["view", "review", "publish"],
  REVIEWER: ["view", "review"],
};
const PREVIEW = '<html><body style="margin:0;padding:60px;font-family:Arial"><h1 data-dw-field="hero.title" style="font-size:64px">Welcome to our home</h1></body></html>';

async function open(role, request) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const capabilities = Object.fromEntries(["view", "edit", "review", "publish", "manage", "members", "source"].map((key) => [key, ROLE[role].includes(key)]));
  const document = {
    site: { id: "demo", name: "Demo website", publicUrl: "https://example.com", repo: "demo/site" }, links: [], readFrom: "repository", drawnByScript: false,
    page: { id: "one", title: "Home", path: "/", filePath: "index.html", status: "LIVE", url: "https://example.com", lastPublishedAt: "2026-12-01T00:00:00.000Z" },
    sections: [{ id: "hero", label: "Hero", kind: "section", fields: [{ id: "hero.title", kind: "text", tag: "h1", value: "Welcome home", preview: "Welcome home", label: "Main heading", order: 0 }] }],
    draft: { revision: 3, savedAt: "2026-12-07T10:00:00.000Z", savedBy: null, values: { "hero.title": { value: "Welcome to our home" } } }, problems: [],
  };
  const calls = { ask: 0, answer: [], publish: 0 };
  let current = request;
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname.endsWith("/presence")) return route.fulfill({ json: { editors: [] } });
    if (url.pathname.endsWith("/publish-request/answer")) {
      const body = route.request().postDataJSON();
      calls.answer.push(body.decision);
      current = { ...current, answer: { decision: body.decision, by: "Rita Reviewer", at: new Date().toISOString(), note: null } };
      return route.fulfill({ json: { request: current } });
    }
    if (url.pathname.endsWith("/publish-request")) {
      if (method === "POST") {
        calls.ask += 1;
        current = { id: "req-1", by: "Eddie Editor", byId: "tester", at: new Date().toISOString(), note: null, answer: null };
        return route.fulfill({ status: 201, json: { request: current, notified: 2, publishers: 2 } });
      }
      return route.fulfill({ json: { request: current } });
    }
    if (url.pathname.endsWith("/draft")) return route.fulfill({ json: { revision: 3, problems: [], unknown: [] } });
    if (url.pathname.endsWith("/publish")) { calls.publish += 1; return route.fulfill({ status: 500, json: { error: "not in this check" } }); }
    if (url.pathname.endsWith("/auth/me")) {
      const dismissed = { status: "dismissed", at: "2026-10-07T00:00:00.000Z" };
      return route.fulfill({ json: { id: "tester", name: "Tester", external: true, permissions: [], uiState: { tours: { editor: dismissed, "publish-delay-notice": dismissed } } } });
    }
    if (url.pathname.endsWith("/access")) return route.fulfill({ json: { capabilities } });
    if (url.pathname.endsWith("/assets")) return route.fulfill({ json: [] });
    if (url.pathname.endsWith("/design")) return route.fulfill({ json: { options: { colours: [], fonts: [], presets: [], aiEnabled: false } } });
    if (url.pathname.includes("/preview")) return route.fulfill({ contentType: "text/html", body: PREVIEW });
    return route.fulfill({ json: document });
  });
  await page.goto(`${ORIGIN}/builder-harness.html?editor`);
  await page.frameLocator('iframe[title="Page"]').locator("h1").waitFor();
  return { context, page, calls };
}

try {
  /* ---------------------------------------------------------------- editor */
  {
    const { context, page, calls } = await open("EDITOR", null);
    const ask = page.getByRole("button", { name: "Ask to publish", exact: true });
    await ask.waitFor();
    check("an editor is offered Ask to publish", await ask.isEnabled());
    check("and no Publish button", (await page.getByRole("button", { name: /^Publish( \(\d+\))?$/ }).count()) === 0);
    await ask.click();
    const dialog = page.getByRole("dialog", { name: "Ask to publish these changes?" });
    await dialog.waitFor();
    check("asking is confirmed first, and nothing is sent before", calls.ask === 0);
    await dialog.getByRole("button", { name: "Send the request", exact: true }).click();
    await page.getByText("You asked for this page to be published.").waitFor();
    check("one request is recorded", calls.ask === 1);
    check("asking never publishes", calls.publish === 0);
    await context.close();
  }

  /* ------------------------------------------------------------- publisher */
  {
    const request = { id: "req-1", by: "Eddie Editor", byId: "someone-else", at: new Date().toISOString(), note: "New opening line", answer: null };
    const { context, page, calls } = await open("PUBLISHER", request);
    await page.getByText("Eddie Editor asked for this page to be published.", { exact: false }).waitFor();
    check("a publisher sees who asked, and their note", (await page.getByText("“New opening line”", { exact: false }).count()) > 0);
    await page.getByRole("button", { name: "Check and publish", exact: true }).click();
    await page.getByRole("heading", { name: /^Publish changes to Home\?/ }).waitFor();
    check("Check and publish opens the publish confirmation, not a publish", calls.publish === 0);
    await page.getByRole("button", { name: "Not yet", exact: true }).click();
    check("a publisher is not offered the reviewer's buttons", (await page.getByRole("button", { name: "Approve", exact: true }).count()) === 0);
    await context.close();
  }

  /* -------------------------------------------------------------- reviewer */
  {
    const request = { id: "req-1", by: "Eddie Editor", byId: "someone-else", at: new Date().toISOString(), note: null, answer: null };
    const { context, page, calls } = await open("REVIEWER", request);
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByText("Rita Reviewer approved it", { exact: false }).waitFor();
    check("a reviewer's approval is sent as an answer", calls.answer.join() === "approved");
    check("a reviewer cannot publish from the banner", (await page.getByRole("button", { name: "Check and publish", exact: true }).count()) === 0);
    await context.close();
  }

  check("no page errors", errors.length === 0, errors.join(" | "));
  console.log(`publishRequest: ${passed} checks — an editor asks (confirmed, recorded, never published), a publisher is sent to the usual confirmation, a reviewer approves.`);
} finally {
  await browser.close();
}
