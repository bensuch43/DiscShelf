import { test, expect } from '@playwright/test';
import { mockApis, saveTmdbKey, fakeCamera } from './e2e-helpers.js';

test.beforeEach(async ({ page }, testInfo) => {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  testInfo.errors_ = errors;
});
test.afterEach(async ({}, testInfo) => {
  expect(testInfo.errors_, 'console errors').toEqual([]);
});

const WORKER = 'https://discshelf-ebay.test.workers.dev';
const MOS = '5051892145329';
const listing = (title, price, postage, conditionId, n) => ({
  title, pricePence: price, currency: 'GBP', postagePence: postage, conditionId, condition: '', url: `https://www.ebay.co.uk/itm/${n}`, image: null,
});

/** Stand-in for the Cloudflare Worker. Records each call. */
async function mockWorker(context, { byQuery = {}, token } = {}) {
  const calls = [];
  await context.route(`${WORKER}/**`, (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-App-Token' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    calls.push({ path: url.pathname, q: url.searchParams.get('q'), conditions: url.searchParams.get('conditions'), token: req.headers()['x-app-token'] });
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    if (token && req.headers()['x-app-token'] !== token) return json({ error: 'Wrong or missing app token. Check DiscShelf > Settings.' }, 401);
    if (url.pathname === '/health') return json({ ok: true, ebay: 'signed in', appToken: Boolean(token) });
    if (url.pathname === '/search') return json({ q: url.searchParams.get('q'), items: byQuery[url.searchParams.get('q')] || [] });
    return json({ error: 'Not found' }, 404);
  });
  return calls;
}

async function saveWorker(page, url = WORKER, token = '') {
  await page.goto('./#/settings');
  await page.getByLabel('Worker address').fill(url);
  await page.getByLabel(/App token/).fill(token);
  await page.getByRole('button', { name: 'Save eBay helper' }).click();
}

test('settings: worker address validated, saved, tested with the app token', async ({ page, context }) => {
  const calls = await mockWorker(context, { token: 'sekret' });
  await saveWorker(page, 'https://example.com/worker');
  await expect(page.locator('[data-error="worker"]')).toContainText('workers.dev');
  await saveWorker(page, `${WORKER}/`, 'sekret');
  await expect(page.locator('#toast')).toContainText('eBay helper saved');
  await page.reload();
  await expect(page.getByLabel('Worker address')).toHaveValue(WORKER);
  await page.getByRole('button', { name: 'Test connections' }).click();
  await expect(page.locator('[data-field="connectionResults"]')).toContainText('✓ eBay Worker: Signed in to eBay, app token on.');
  expect(calls.at(-1)).toMatchObject({ path: '/health', token: 'sekret' });
});

test('scan identifies the disc from eBay listings and TMDB, with no typing', async ({ page, context }) => {
  await mockApis(context, { tmdb: [
    { id: 49521, media_type: 'movie', title: 'Man of Steel', release_date: '2013-06-12', poster_path: '/mos.jpg' },
    { id: 2, media_type: 'tv', name: 'Superman & Lois', first_air_date: '2021-02-23', poster_path: null },
  ] });
  const calls = await mockWorker(context, { byQuery: { [MOS]: [
    listing('Man of Steel Blu-ray Steelbook NEW & SEALED', 999, 250, 1000, 1),
    listing('MAN OF STEEL - Limited Edition Steelbook Blu-ray UK', 1200, 0, 2750, 2),
    listing('Man of Steel (Blu-ray Steelbook) Henry Cavill', 1500, 0, 4000, 3),
  ] } });
  await fakeCamera(page, MOS);
  await saveTmdbKey(page);
  await saveWorker(page);

  await page.goto('./#/add');
  await page.getByRole('button', { name: 'Scan barcode' }).click();
  const panel = page.locator('[data-panel="lookup"]');
  await expect(panel).toContainText('eBay listings (3) say: Man of Steel · Blu-ray · Steelbook', { timeout: 15000 });
  await expect(panel).toContainText('Identified as Man of Steel (2013). Wrong film? Pick another:');
  await expect(page.getByLabel('Title')).toHaveValue('Man of Steel');
  await expect(page.getByLabel('Year')).toHaveValue('2013');
  await expect(page.getByLabel('Format')).toHaveValue('Blu-ray');
  await expect(page.getByLabel('Packaging')).toHaveValue('Steelbook');
  await expect(page.getByLabel('Region')).toHaveValue('Blu-ray B');
  await expect(page.locator('[data-slot="poster"] img')).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w185/mos.jpg');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.item-row', { hasText: 'Man of Steel (2013)' })).toContainText('Blu-ray · Steelbook');

  // The same barcode again: remembered on this device, eBay not asked twice.
  await page.goto('./#/wants/new');
  await page.getByRole('button', { name: 'Scan barcode' }).click();
  await expect(panel).toContainText('You already own', { timeout: 15000 });
  expect(calls.filter((c) => c.path === '/search')).toHaveLength(1);
});

test('scan without the helper, or with no eBay listings, explains what to do', async ({ page, context }) => {
  await mockWorker(context, {});
  await fakeCamera(page, MOS);
  await page.goto('./#/add');
  await page.getByRole('button', { name: 'Scan barcode' }).click();
  const panel = page.locator('[data-panel="lookup"]');
  await expect(panel).toContainText('set up the eBay helper in Settings', { timeout: 15000 });
  await saveWorker(page);
  await page.goto('./#/add');
  await page.getByRole('button', { name: 'Scan barcode' }).click();
  await expect(panel).toContainText('No eBay UK listings for this barcode right now', { timeout: 15000 });
  await expect(page.getByLabel('Title')).toBeFocused();
});

async function addWant(page, { title, ean, condition = 'Very good', target }) {
  await page.goto('./#/wants/new');
  await page.getByLabel('Title').fill(title);
  if (ean) await page.getByLabel('Barcode (EAN/UPC)').fill(ean);
  await page.getByLabel('Format').selectOption('Blu-ray');
  await page.getByLabel('Wanted condition (or better)').selectOption({ label: condition });
  if (target) await page.getByLabel('Target price (£)').fill(target);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: new RegExp(title) })).toBeVisible();
}

test('want: Check eBay lists live prices in the wanted condition and logs one', async ({ page, context }) => {
  const calls = await mockWorker(context, { byQuery: { [MOS]: [
    listing('Man of Steel Steelbook sealed', 999, 250, 1000, 1),
    listing('Man of Steel Steelbook vgc', 1100, 0, 4000, 2),
  ] } });
  await saveWorker(page);
  await addWant(page, { title: 'Man of Steel', ean: MOS, target: '12' });
  await page.getByRole('button', { name: 'Check eBay' }).click();
  const rows = page.locator('[data-field="ebayResults"] .history-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('£12.49 · New (sealed)');
  await expect(rows.first()).toContainText('incl. £2.50 postage');
  await expect(page.locator('[data-field="ebayResults"] .history-row.best')).toContainText('£11.00 · Very good');
  expect(calls.at(-1)).toMatchObject({ path: '/search', q: MOS, conditions: '1000|1500|1750|2750|4000' });

  await page.getByRole('button', { name: 'Log £11.00 from eBay' }).click();
  await expect(page.locator('#toast')).toContainText('Logged £11.00 from eBay');
  await expect(page.locator('[data-field="cheapest"]')).toContainText('£11.00 at eBay UK, Very good');
  await expect(page.locator('[data-field="cheapest"]')).toContainText('At or under your target price.');
  await expect(page.getByRole('link', { name: 'Open the listing' })).toHaveAttribute('href', 'https://www.ebay.co.uk/itm/2');
});

test('want without a barcode searches eBay by title and warns about editions', async ({ page, context }) => {
  const calls = await mockWorker(context, { byQuery: { 'Heat Blu-ray': [listing('Heat Blu-ray', 500, 0, 5000, 9)] } });
  await saveWorker(page);
  await addWant(page, { title: 'Heat', condition: 'Good' });
  await page.getByRole('button', { name: 'Check eBay' }).click();
  await expect(page.locator('[data-field="ebayResults"]')).toContainText('Searched by title');
  expect(calls.at(-1).q).toBe('Heat Blu-ray');
});

test('Check all on eBay logs the cheapest per want without duplicating repeat results', async ({ page, context }) => {
  await mockWorker(context, { byQuery: {
    [MOS]: [listing('Man of Steel', 999, 0, 1000, 1)],
    'Heat Blu-ray': [listing('Heat', 700, 100, 4000, 2), listing('Heat', 900, 0, 1000, 3)],
  } });
  await page.goto('./#/wants');
  await expect(page.getByRole('button', { name: 'Check all on eBay' })).toBeHidden();
  await saveWorker(page);
  await addWant(page, { title: 'Man of Steel', ean: MOS, target: '10' });
  await addWant(page, { title: 'Heat' });
  await addWant(page, { title: 'Nothing listed', ean: '5050629604047' });

  await page.goto('./#/wants');
  await page.getByRole('button', { name: 'Check all on eBay' }).click();
  await expect(page.locator('#toast')).toContainText('Checked 3 wants: 2 on eBay, 1 at or under target');
  await expect(page.locator('.item-row', { hasText: 'Heat' })).toContainText('Best £8.00 at eBay UK');
  await expect(page.locator('.item-row', { hasText: 'Man of Steel' })).toContainText('At or under target');

  await page.getByRole('button', { name: 'Check all on eBay' }).click();
  await expect(page.locator('#toast')).toContainText('Checked 3 wants');
  await page.locator('.item-row', { hasText: 'Heat' }).click();
  await expect(page.locator('[data-field="history"] .history-row')).toHaveCount(1); // refreshed, not duplicated
  await expect(page.locator('[data-field="history"]')).toContainText('eBay check');
});
