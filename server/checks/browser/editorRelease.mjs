import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_URL ?? 'playwright');
import { mkdir } from 'node:fs/promises';

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage({ viewport: { width: 1440, height: 1000 } });
const capabilities = Object.fromEntries(['view', 'edit', 'review', 'publish', 'manage', 'members', 'source'].map(key => [key, true]));
const fixture = { site: { id: 'demo', name: 'Audit fixture', publicUrl: 'https://example.invalid', repo: 'demo/site' }, links: [], readFrom: 'imported file', page: { id: 'one', title: 'Home', path: '/', filePath: 'index.html', status: 'LIVE', url: 'https://example.invalid', lastPublishedAt: null }, sections: [{ id: 'hero', label: 'Hero', kind: 'section', fields: [{ id: 'hero.title', kind: 'text', tag: 'h1', value: 'Welcome home', preview: 'Welcome home', label: 'Main heading', order: 0 }] }], draft: { revision: 0, savedAt: null, savedBy: null, values: {} }, problems: [] };
const writes = [];
let failSave = true;
fixture.sections[0].fields.push({ id: 'hero.image', kind: 'image', tag: 'img', value: '/fixture.svg', alt: 'Fixture photo', preview: 'Fixture photo', label: 'Hero image', order: 1 });
await page.route('**/api/**', async route => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  if (path.endsWith('/presence')) return route.fulfill({ json: { editors: [] } });
  if (path.endsWith('/auth/me')) return route.fulfill({ json: { id: 'tester', name: 'Client', external: true, permissions: [], uiState: { tours: { editor: { status: 'dismissed', at: '2026-12-01T00:00:00.000Z' } } } } });
  if (path.endsWith('/access')) return route.fulfill({ json: { capabilities } });
  if (path.endsWith('/design')) return route.fulfill({ json: { options: { colours: [], fonts: [], presets: [], aiEnabled: false } } });
  if (path.endsWith('/tier-status')) return route.fulfill({ status: 404, json: { error: 'No tier fixture' } });
  if (path.endsWith('/assets')) return route.fulfill({ json: [{ id: 'photo', filename: 'fixture.svg', url: '/fixture.svg', preview: '/fixture.svg', alt: 'Fixture photo', contentType: 'image/svg+xml' }] });
  if (path.endsWith('/draft')) {
    writes.push({ path, values: request.postDataJSON().values });
    if (failSave) return route.fulfill({ status: 503, json: { error: 'Audit simulated save failure' } });
    fixture.draft = { ...fixture.draft, values: request.postDataJSON().values, revision: fixture.draft.revision + 1, savedAt: new Date().toISOString() };
    return route.fulfill({ json: { revision: fixture.draft.revision, problems: [], unknown: [] } });
  }
  if (path.includes('/preview')) return route.fulfill({ contentType: 'text/html', body: '<html><body><h1 data-dw-field="hero.title">Welcome home</h1><img data-dw-field="hero.image" src="/fixture.svg" alt="Fixture photo"></body></html>' });
  return route.fulfill({ json: fixture });
});
await page.route('**/fixture.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="blue"/></svg>' }));
await mkdir('checks/artifacts/release-20261211', { recursive: true });
try {
  await page.goto('http://127.0.0.1:5199/builder-harness.html?editor');
  const tools = page.getByRole('navigation', { name: 'Tools', exact: true });
  await tools.waitFor();
  await page.getByRole('button', { name: 'Layers', exact: true }).click();
  await page.getByRole('treeitem', { name: 'Welcome home' }).click();
  await page.getByRole('textbox', { name: 'Main heading', exact: true }).fill('Release heading');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Audit simulated save failure', { exact: false }).first().waitFor();
  await page.getByRole('link', { name: 'Back to Pages', exact: true }).click();
  await page.getByRole('alertdialog').waitFor();
  assert.equal(await tools.isVisible(), true, 'failed saves do not silently navigate away');
  await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
  assert.equal(await tools.isVisible(), true);
  failSave = false;
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText(/Draft saved.*unpublished change/).waitFor();
  assert.equal(fixture.draft.values['hero.title'].value, 'Release heading');
  await page.frameLocator('iframe[title="Page"]').locator('[data-dw-field="hero.image"]').evaluate(() => parent.postMessage({ source: 'dakyworld-preview', type: 'select', id: 'hero.image' }, location.origin));
  const opener = page.getByRole('button', { name: /^Media library \(/i });
  await opener.click();
  const library = page.getByRole('dialog', { name: 'Media Library', exact: true });
  await library.waitFor();
  assert.equal(await library.evaluate(element => element.contains(document.activeElement)), true, 'focus enters the media dialog');
  const buttons = library.getByRole('button');
  await buttons.last().focus(); await page.keyboard.press('Tab');
  assert.equal(await library.evaluate(element => element.contains(document.activeElement)), true, 'Tab remains inside the media dialog');
  await page.keyboard.press('Escape');
  assert.equal(await library.isVisible(), false);
  assert.equal(await opener.evaluate(element => element === document.activeElement), true, 'closing restores the opener');
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `no overflow at ${width}px`);
    if (width <= 900) {
      const small = await page.locator('.dx-top button, .dx-top a').evaluateAll(elements => elements.filter(element => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== 'hidden' && (box.width < 43.9 || box.height < 43.9); }).map(element => element.getAttribute('aria-label') || element.textContent));
      assert.deepEqual(small, [], `touch toolbar controls have 44px hit areas at ${width}px`);
    }
    await page.screenshot({ path: `checks/artifacts/release-20261211/editor-${width}.png` });
  }
  console.log('Editor release: save-failure navigation, retry, modal focus and restoration, keyboard containment, touch toolbar and three viewport layouts passed.');
} finally { await browser.close(); }
