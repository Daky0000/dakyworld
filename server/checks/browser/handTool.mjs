/**
 * The editor dock and its hand tool, in a real browser against the real
 * editing frame (`previewDocument`, so the hand script is the one that ships).
 *
 * What it holds:
 *  - the dock carries Hand, Select, the Builder agent and Undo;
 *  - the hand opens an ARIA dropdown, switches tabs and moves a Swiper
 *    carousel — none of which the page's own scripts could do, since none run;
 *  - what the hand opened stays open after switching back to Select, and the
 *    opened part can then be selected;
 *  - Escape puts the page back exactly;
 *  - a control it cannot work says so instead of doing nothing;
 *  - text typed into an element holding something the hand opened is saved
 *    without the open state (the one way this could damage a page);
 *  - the agent's chat opens above the dock.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(process.env.PLAYWRIGHT_URL ?? "playwright");

const RAW = `<html><head><style>
.swiper{overflow:hidden;width:300px}.swiper-wrapper{display:flex}.swiper-slide{flex-shrink:0;width:300px;height:60px}
</style></head><body style="margin:0;font-family:Arial;padding:30px">
<h1 id="hero">Welcome</h1>
<nav><button id="dd" aria-expanded="false" aria-controls="ddm">Services</button>
<ul id="ddm" hidden><li><a id="item1" href="/plumbing">Plumbing</a></li></ul></nav>
<div role="tablist"><button role="tab" id="t1" aria-selected="true" aria-controls="p1">One</button><button role="tab" id="t2" aria-selected="false" aria-controls="p2">Two</button></div>
<div role="tabpanel" id="p1">Panel one</div><div role="tabpanel" id="p2" hidden><h2 id="t2h">Second panel</h2></div>
<div class="swiper"><div class="swiper-wrapper"><div class="swiper-slide swiper-slide-active">A</div><div class="swiper-slide">B</div></div><div class="swiper-button-next">next</div></div>
<style>.he-slides{position:relative;display:grid}.he-slide{grid-area:1/1;opacity:0;visibility:hidden;transition:opacity .2s}.he-slide.active{opacity:1;visibility:visible}</style>
<div class="hero"><div class="he-slides"><article class="he-slide active" aria-hidden="false"><h3>Event one</h3><p><span>Mon</span><span>Accra</span></p></article><article class="he-slide" aria-hidden="true"><h3>Event two</h3><p><span>Tue</span><span>Kumasi</span></p></article></div>
<div class="he-nav"><div class="he-dots"><button class="he-dot active"><i></i></button><button id="he-dot2" class="he-dot"><i></i></button></div><div class="he-arrows"><button data-he-prev aria-label="Previous event"><svg viewBox="0 0 16 16"><path d="M13 8H3"/></svg></button><button id="he-next" data-he-next aria-label="Next event"><svg viewBox="0 0 16 16" width="16" height="16"><path d="M3 8h10"/></svg></button></div></div></div>
<div class="carousel" style="overflow:hidden"><div class="carousel-viewport" style="overflow:hidden;width:400px"><div class="carousel-track" style="display:flex;gap:10px"><div class="card" style="flex:0 0 195px;height:40px">S1</div><div class="card" style="flex:0 0 195px;height:40px">S2</div><div class="card" style="flex:0 0 195px;height:40px">S3</div><div class="card" style="flex:0 0 195px;height:40px">S4</div></div></div>
<div class="carousel-nav"><button data-prev aria-label="Previous">p</button><button id="c-next" data-next aria-label="Next">n</button></div><div class="carousel-foot"><p>Footer line</p></div></div>
<div id="box"><p>Box text</p><button aria-expanded="false" aria-controls="boxm">More</button><ul id="boxm" hidden><li>Hidden item</li></ul></div>
<button id="custom" class="js-magic">Magic</button>
<div style="height:600px"></div>
</body></html>`;
const FIELDS = [
  ["hero.title", "text", "h1", '<h1 id="hero"', "Main heading"],
  ["menu.item", "link", "a", '<a id="item1"', "Plumbing link"],
  ["tab.heading", "text", "h2", '<h2 id="t2h"', "Second panel heading"],
  ["box", "richtext", "div", '<div id="box"', "Box"],
];
const PREVIEW = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
  import { readFileSync } from "node:fs";
  const { previewDocument } = await import("./src/services/website/site.ts");
  const html = readFileSync(0, "utf8");
  const fields = JSON.parse(process.env.FIELDS).map(([id, kind, tag, marker]) => ({ id, kind, tag, label: id, value: "", attrInsert: html.indexOf(marker) + tag.length + 1 }));
  process.stdout.write(previewDocument(html, "http://127.0.0.1:5199/", fields).html);
`], { cwd: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), input: RAW, encoding: "utf8", env: { ...process.env, FIELDS: JSON.stringify(FIELDS) } });

const capabilities = Object.fromEntries(["view", "edit", "review", "publish", "manage", "members", "source"].map((key) => [key, true]));
let passed = 0;
const check = (label, condition, detail = "") => { assert.ok(condition, `${label}${detail ? ` — ${detail}` : ""}`); passed += 1; console.log(`  ok  ${label}`); };

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const drafts = [];
const document = () => ({
  site: { id: "demo", name: "Demo website", publicUrl: "https://example.com", repo: "demo/site" }, links: [], readFrom: "imported file",
  page: { id: "one", title: "Home", path: "/", filePath: "index.html", status: "LIVE", url: "https://example.com", lastPublishedAt: null },
  sections: [{ id: "main", label: "Main", kind: "section", fields: FIELDS.map(([id, kind, tag, , label], order) => ({ id, kind, tag, value: "", preview: label, label, order, structure: { remove: true, duplicate: true, move: true, group: "main" } })) }],
  draft: { revision: drafts.length, savedAt: null, savedBy: null, values: {} }, problems: [],
});

await page.route("**/api/**", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname.endsWith("/presence")) return route.fulfill({ json: { editors: [] } });
  if (url.pathname.endsWith("/auth/me")) return route.fulfill({ json: { id: "tester", name: "Client", external: true, permissions: [], uiState: { tours: { editor: { status: "dismissed", at: "2026-10-07T00:00:00.000Z" } } } } });
  if (url.pathname.endsWith("/access")) return route.fulfill({ json: { capabilities } });
  if (url.pathname.endsWith("/assets")) return route.fulfill({ json: [] });
  if (url.pathname.endsWith("/design")) return route.fulfill({ json: { options: { colours: [], fonts: [], presets: [], aiEnabled: true } } });
  if (url.pathname.includes("/preview")) return route.fulfill({ contentType: "text/html", body: PREVIEW });
  if (url.pathname.endsWith("/pages/one/draft") && request.method() === "PUT") {
    const body = request.postDataJSON();
    drafts.push(body);
    return route.fulfill({ json: { revision: drafts.length, savedAt: new Date().toISOString(), changed: 1, problems: [], unknown: [] } });
  }
  if (url.pathname.endsWith("/draft")) return route.fulfill({ json: { revision: drafts.length } });
  return route.fulfill({ json: document() });
});

const shown = (selector) => page.frameLocator('iframe[title="Page"]').locator(selector).evaluate((el) => {
  const style = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  return style.display !== "none" && style.visibility !== "hidden" && box.height > 0;
});
const inFrame = (selector) => page.frameLocator('iframe[title="Page"]').locator(selector);
const pressed = (name) => page.getByRole("button", { name, exact: true }).getAttribute("aria-pressed");
// A key pressed in the page reaches the editor by message, a moment later.
const becomes = async (name) => {
  await page.waitForFunction((label) => document.querySelector('[aria-label="' + label + '"]')?.getAttribute("aria-pressed") === "true", name, { timeout: 3_000 }).catch(() => {});
  return pressed(name);
};

try {
  await page.goto("http://127.0.0.1:5199/builder-harness.html?editor");
  const dock = page.getByRole("toolbar", { name: "Editor tools" });
  await dock.waitFor({ timeout: 20_000 });
  await inFrame("#hero").waitFor({ timeout: 20_000 });
  const names = await dock.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
  check("the dock carries hand, select, agent and undo, in that order", JSON.stringify(names) === '["Hand","Select","Builder agent","Undo last change"]', JSON.stringify(names));
  check("the old floating agent button is gone", (await page.locator(".dx-ai").count()) === 0);
  check("select is the tool to start with", (await pressed("Select")) === "true");

  // A dropdown, opened by the hand and kept open for the mouse.
  await page.getByRole("button", { name: "Hand", exact: true }).click();
  check("the hand is chosen", (await pressed("Hand")) === "true");
  await page.getByRole("status").filter({ hasText: "click menus, tabs" }).waitFor({ timeout: 5_000 });
  check("the dropdown starts closed", !(await shown("#ddm")));
  const shots = process.env.SHOTS;
  if (shots) await page.screenshot({ path: join(shots, "hand-1-intro.png") });
  await inFrame("#dd").click();
  check("the hand opens a dropdown its own script would have", await shown("#ddm"));
  check("and says so to assistive technology", (await inFrame("#dd").getAttribute("aria-expanded")) === "true");
  check("a click with the hand selects nothing", (await inFrame("[data-dw-selected]").count()) === 0);
  await page.keyboard.press("v");
  check("V in the page switches back to select", (await becomes("Select")) === "true");
  check("the dropdown stays open for the mouse", await shown("#ddm"));
  if (shots) await page.screenshot({ path: join(shots, "hand-0-open.png") });
  await inFrame("#item1").click();
  check("what the hand opened can be selected", (await inFrame("#item1").getAttribute("data-dw-selected")) !== null);

  // Tabs and a carousel.
  await page.keyboard.press("h");
  check("H switches to the hand", (await becomes("Hand")) === "true");
  await inFrame("#t2").click();
  check("the hand switches tabs: the second panel shows", await shown("#p2"));
  check("and the first is hidden", !(await shown("#p1")));
  await inFrame(".swiper-button-next").click();
  check("the hand moves a carousel to its next slide", (await inFrame(".swiper-slide >> nth=1").getAttribute("class")).includes("swiper-slide-active"));
  await page.waitForTimeout(500);
  const moved = await inFrame(".swiper-wrapper").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m41);
  check("and the track slides across by one slide", Math.round(moved) === -300, String(moved));

  // Hand-built sliders, shaped as on the Africon site: a class that marks the
  // slide on show, and a strip clipped by its window, both with arrows that
  // say next only in an aria-label and a data attribute. The arrows sit beside
  // a row of dots, and the strip's box also holds a footer: the first version
  // moved the dots, and slid the whole box, and both said "handled".
  await inFrame("#he-next svg").click();
  check("a hand-built slider moves its active class to the next slide", (await inFrame(".he-slide >> nth=1").getAttribute("class")).includes("active") && !(await inFrame(".he-slide >> nth=0").getAttribute("class")).includes("active"));
  check("and swaps which slide is hidden from screen readers", (await inFrame(".he-slide >> nth=1").getAttribute("aria-hidden")) === "false");
  await page.waitForTimeout(300);
  check("and the second slide is the one showing", await shown(".he-slide >> nth=1"));
  check("and the dots follow the slide", (await inFrame("#he-dot2").getAttribute("class")).includes("active") && !(await inFrame(".he-dot >> nth=0").getAttribute("class")).includes("active"));
  await inFrame(".he-dot >> nth=0").click();
  check("a dot jumps to its own slide", (await inFrame(".he-slide >> nth=0").getAttribute("class")).includes("active") && !(await inFrame(".he-slide >> nth=1").getAttribute("class")).includes("active"));
  check("and the box around the strip is never the thing moved", await inFrame(".carousel").evaluate((el) => getComputedStyle(el).transform === "none"));
  const stripAt = () => inFrame(".carousel-track").evaluate((el) => Math.round(new DOMMatrix(getComputedStyle(el).transform).m41));
  await inFrame("#c-next").click();
  check("a clipped strip slides across by one card", (await stripAt()) === -205, String(await stripAt()));
  await inFrame("#c-next").click();
  check("and stops where the last card is in view", (await stripAt()) === -410, String(await stripAt()));
  await inFrame("#c-next").click();
  check("and goes back to the start after the end", (await stripAt()) === 0, String(await stripAt()));

  // A control nothing can work.
  await inFrame("#custom").click();
  await page.getByRole("status").filter({ hasText: "moved by your website" }).waitFor({ timeout: 5_000 });
  check("a control the hand cannot work says so and offers Preview", await page.getByRole("button", { name: "Try it in Preview" }).isVisible());

  // Escape puts it all back.
  await inFrame("#hero").click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check("Escape closes the dropdown again", !(await shown("#ddm")) && (await inFrame("#dd").getAttribute("aria-expanded")) === "false");
  check("and the first tab is back", (await shown("#p1")) && !(await shown("#p2")));
  check("and the carousel is on its first slide", (await inFrame(".swiper-slide >> nth=0").getAttribute("class")).includes("swiper-slide-active"));
  check("and none of the hand's marks are left", (await inFrame("[data-dw-open], [data-dw-hand-id]").count()) === 0);

  // Typing into an element that holds something the hand opened.
  await inFrame("#box button").click();
  check("the hand opens a list inside an editable block", await shown("#boxm"));
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await inFrame("#box p").dblclick();
  await page.keyboard.type(" plus");
  await page.waitForFunction(() => true);
  await page.waitForTimeout(2_500);
  const saved = drafts.map((draft) => draft.values?.box?.value).filter(Boolean).pop() ?? "";
  check("the words typed are saved", saved.includes("plus"), saved);
  // (The editor's own cleaning drops the <button> from rich text; the list is what shows the state.)
  check("but not the open state: the list is saved closed", /<ul id="boxm" hidden/.test(saved) && !saved.includes("data-dw-") && !saved.includes('aria-expanded="true"'), saved);
  check("and in the page it is still open", await shown("#boxm"));

  // The agent opens above the dock.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Builder agent", exact: true }).click();
  const chat = page.getByRole("dialog", { name: "Website Builder Agent Chat" });
  await chat.waitFor({ timeout: 10_000 });
  const chatBox = await chat.boundingBox();
  const dockBox = await dock.boundingBox();
  check("the agent's chat opens centred over the dock", Math.abs((chatBox.x + chatBox.width / 2) - (dockBox.x + dockBox.width / 2)) <= 4, JSON.stringify({ chatBox, dockBox }));
  check("and just above it", chatBox.y + chatBox.height <= dockBox.y && dockBox.y - (chatBox.y + chatBox.height) < 24, JSON.stringify({ chatBox, dockBox }));
  check("the agent button shows it is open", (await pressed("Builder agent")) === "true");
  if (shots) await page.screenshot({ path: join(shots, "hand-2-agent.png") });
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  console.error(`FAIL  ${error.message}`);
  await page.screenshot({ path: join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tmp", "handTool-fail.png") }).catch(() => {});
  await browser.close();
  process.exit(1);
}
await browser.close();
console.log(`\n${passed} passed`);
