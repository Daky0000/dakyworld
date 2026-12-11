import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_URL ?? 'playwright');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
let page = await context.newPage();
let failSave = true;
const capabilities = Object.fromEntries(['view', 'edit', 'review', 'publish', 'manage', 'members', 'source'].map(key => [key, true]));
const fixture = {
  site: { id: 'demo', name: 'Editor expansion', publicUrl: 'https://example.invalid', repo: 'demo/site' }, links: [], readFrom: 'imported file',
  page: { id: 'one', title: 'Home', path: '/', filePath: 'index.html', status: 'LIVE', url: 'https://example.invalid', lastPublishedAt: null },
  sections: [{ id: 'hero', label: 'Hero', kind: 'section', fields: [{ id: 'hero.title', kind: 'text', tag: 'h1', value: 'Welcome home', preview: 'Welcome home', label: 'Main heading', order: 0 }, { id: 'hero.image', kind: 'image', tag: 'img', value: '/fixture.svg', alt: 'Fixture', label: 'Hero image', preview: 'Fixture', order: 1 }] }],
  draft: { revision: 0, savedAt: null, savedBy: null, values: {} }, problems: [],
};
const checkpoints = [{ id: 'checkpoint-one', name: 'Before redesign', automatic: false, revision: 0, actorName: 'Client', createdAt: '2026-12-11T16:00:00Z' }];
const assets = [{ id: 'photo', filename: 'fixture.svg', url: '/fixture.svg', preview: '/fixture.svg', alt: 'Fixture', folder: 'Brand', byteSize: 1000, contentType: 'image/svg+xml' }];
await context.route('**/api/**', async route => {
  const request = route.request(), path = new URL(request.url()).pathname;
  if (path.endsWith('/auth/me')) return route.fulfill({ json: { id: 'tester', name: 'Client', external: true, permissions: [], uiState: { tours: { editor: { status: 'dismissed', at: '2026-12-01T00:00:00Z' } } } } });
  if (path.endsWith('/presence')) return route.fulfill({ json: { editors: [] } });
  if (path.endsWith('/access')) return route.fulfill({ json: { capabilities } });
  if (path.endsWith('/design')) return route.fulfill({ json: { options: { colours: [], fonts: [], presets: [], aiEnabled: false } } });
  if (path.endsWith('/tier-status')) return route.fulfill({ status: 404, json: { error: 'No tier fixture' } });
  if (path.endsWith('/versions')) return route.fulfill({ json: [] });
  if (path.endsWith('/checkpoints/checkpoint-one')) return route.fulfill({ json: { id: 'checkpoint-one', name: 'Before redesign', html: '<h1>Checkpoint preview</h1>', compatible: true, changes: 1, note: 'Nothing is published.' } });
  if (path.endsWith('/checkpoints')) return route.fulfill({ json: checkpoints });
  if (path.endsWith('/assets')) return route.fulfill({ json: assets });
  if (path.endsWith('/metadata')) { assets[0].folder = request.postDataJSON().folder; return route.fulfill({ json: { ok: true } }); }
  if (path.endsWith('/usage-map')) return route.fulfill({ json: { usageMap: { photo: { count: 1, pages: [{ id: 'one', title: 'Homepage', path: '/' }] } } } });
  if (path.endsWith('/draft')) {
    if (failSave) return route.fulfill({ status: 503, json: { error: 'Simulated offline save' } });
    fixture.draft = { ...fixture.draft, values: request.postDataJSON().values, revision: fixture.draft.revision + 1, savedAt: new Date().toISOString() };
    return route.fulfill({ json: { revision: fixture.draft.revision, problems: [], unknown: [] } });
  }
  if (path.includes('/preview')) return route.fulfill({ contentType: 'text/html', body: '<html><head><title>Fixture</title></head><body><h1 data-dw-field="hero.title">Welcome home</h1><h3>Skipped heading</h3><img data-dw-field="hero.image" src="/fixture.svg"><a href="#missing">Missing target</a><div style="width:2000px">Overflow</div></body></html>' });
  return route.fulfill({ json: fixture });
});
await context.route('**/fixture.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="blue"/></svg>' }));
const openHeading = async () => {
  await page.getByRole('button', { name: 'Layers', exact: true }).click();
  await page.getByRole('treeitem').filter({ hasText: 'Welcome home' }).first().click();
};
try {
  await page.goto('http://127.0.0.1:5199/builder-harness.html?editor&browserHistory');
  await page.getByRole('link', { name: 'Open editor', exact: true }).click();
  await openHeading();
  await page.getByRole('textbox', { name: 'Main heading', exact: true }).fill('Protected draft');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Simulated offline save', { exact: false }).first().waitFor();
  assert.ok(await page.evaluate(() => localStorage.getItem('website-draft:tester:one')));
  await page.goBack();
  await page.getByRole('alertdialog').waitFor();
  await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Main heading', exact: true }).textContent(), 'Protected draft', 'Back keeps failed draft visible');
  failSave = false;
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText(/Draft saved.*unpublished change/).waitFor();
  await page.goto('http://127.0.0.1:5199/builder-harness.html?editor');
  await page.getByRole('navigation', { name: 'Tools', exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.getAttribute('aria-label') === 'Undo' && !button.disabled));
  assert.equal(await page.getByRole('button', { name: 'Undo', exact: true }).isEnabled(), true, 'undo survives revisiting the page');
  await openHeading();
  failSave = true;
  await page.getByRole('textbox', { name: 'Main heading', exact: true }).fill('Restart recovery');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Simulated offline save', { exact: false }).first().waitFor();
  await page.close();
  page = await context.newPage();
  await page.goto('http://127.0.0.1:5199/builder-harness.html?editor');
  await page.getByText('Recovered unsaved changes from this browser.', { exact: false }).first().waitFor();
  await openHeading();
  assert.equal(await page.getByRole('textbox', { name: 'Main heading', exact: true }).textContent(), 'Restart recovery', 'persistent copy recovers in a new tab');
  failSave = false; await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText(/Draft saved.*unpublished change/).waitFor();
  await page.getByRole('textbox', { name: 'Selected layer name' }).fill('Hero headline');
  await page.getByRole('button', { name: 'Lock selected layer', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Main heading', exact: true }).getAttribute('aria-readonly'), 'true');
  await page.getByRole('button', { name: 'Unlock selected layer', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Main heading', exact: true }).getAttribute('aria-readonly'), 'false');
  await page.getByRole('button', { name: 'Layout guides and spacing handles', exact: true }).click();
  await page.getByRole('button', { name: 'Adjust top padding', exact: true }).focus();
  await page.keyboard.press('ArrowUp');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText(/Draft saved.*unpublished change/).waitFor();
  assert.match(fixture.draft.values['hero.title'].style, /padding-top:\s*4px/);
  await page.getByRole('button', { name: 'Checks', exact: true }).click();
  await page.getByRole('button', { name: 'Run page checks', exact: true }).click();
  await page.getByText('Heading skips from H1 to H3.', { exact: true }).waitFor();
  await page.getByText('Link target #missing does not exist on this page.', { exact: true }).waitFor();
  await page.getByText(/is wider than this/).waitFor();
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `editor chrome fits at ${width}px`);
    if (width <= 1080) assert.equal(await page.getByRole('complementary', { name: 'Element inspector', exact: true }).isVisible(), false, 'drawer keeps the inspector out of the way on small screens');
    await mkdir('checks/artifacts/editor-expansion', { recursive: true });
    await page.screenshot({ path: `checks/artifacts/editor-expansion/checks-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: /Before redesign/ }).click();
  const preview = page.getByRole('dialog', { name: 'Preview Before redesign', exact: true });
  await preview.waitFor();
  assert.ok(await preview.evaluate(element => element.contains(document.activeElement)));
  await page.keyboard.press('Escape');
  assert.equal(await preview.isVisible(), false);
  await page.getByRole('button', { name: 'Media', exact: true }).click();
  const libraryTab = page.getByRole('button', { name: /Site Library & Upload/ });
  if (await libraryTab.count()) await libraryTab.click();
  await page.getByRole('textbox', { name: 'Search site media', exact: true }).fill('does-not-exist');
  await page.getByText('No files match this search and folder.', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Search site media', exact: true }).fill('fixture');
  await page.getByRole('textbox', { name: 'Folder for fixture.svg', exact: true }).fill('Campaign');
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/metadata')), page.getByRole('textbox', { name: 'Folder for fixture.svg', exact: true }).press('Tab')]);
  assert.equal(assets[0].folder, 'Campaign');
  console.log('editorExpansion browser: Back protection, restart recovery, retained undo, layer names/locks, snapped keyboard spacing, quality findings, checkpoint focus/preview, media search/folders and three viewport layouts passed');
} finally { await context.close(); await browser.close(); }
