// v0.8.0: adding lots of discs quickly, and working with thousands of them.
import { test, expect } from '@playwright/test';
import { mockApis, saveTmdbKey } from './e2e-helpers.js';

test.beforeEach(async ({ page }, testInfo) => {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  testInfo.errors_ = errors;
});
test.afterEach(async ({}, testInfo) => {
  expect(testInfo.errors_, 'console errors').toEqual([]);
});

const film = (id, title, date, poster = null) => ({ id, media_type: 'movie', title, release_date: date, poster_path: poster });
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Accept' };

/** TMDB /search/multi answering per query (anything else: no results). */
async function tmdbByQuery(context, answers) {
  const calls = [];
  await context.route('https://api.themoviedb.org/3/search/multi**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const q = new URL(route.request().url()).searchParams.get('query');
    calls.push(q);
    const results = Object.entries(answers).find(([k]) => k.toLowerCase() === q.toLowerCase())?.[1] || [];
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ results }) });
  });
  return calls;
}

/** Put discs straight into IndexedDB (for the big-collection test). */
async function seedItems(page, count) {
  await page.goto('./#/collection');
  await page.evaluate(async (n) => {
    const { putMany } = await import('./db.js');
    const now = new Date().toISOString();
    const items = Array.from({ length: n }, (_, i) => ({
      id: `seed-${i}`, title: `Film ${String(i).padStart(4, '0')}`, year: 1950 + (i % 70), ean: null,
      format: i % 3 ? 'Blu-ray' : 'DVD', packaging: 'Standard', region: i % 3 ? 'Blu-ray B' : 'DVD 2', condition: null, distributor: null,
      edition: null, discCount: null, pricePaid: 500 + i, estimatedValue: null, purchasedFrom: null, purchasedOn: null,
      notes: null, tmdbId: 100000 + i, posterPath: null, mediaType: 'movie', matchState: 'matched', createdAt: now, updatedAt: now,
    }));
    await putMany('items', items);
  }, count);
  await page.reload();
}

test('quick add: tap a suggestion to add it; format is remembered; Undo removes it', async ({ page, context }) => {
  await mockApis(context, {});
  await tmdbByQuery(context, { Heat: [film(949, 'Heat', '1995-12-15', '/heat.jpg'), film(1, 'Heat', '1986-01-01')] });
  await saveTmdbKey(page);
  await page.goto('./#/add');
  await page.getByRole('link', { name: 'Quick add' }).click();
  await expect(page).toHaveURL(/#\/add\/quick$/);
  await page.locator('[data-field="format"]').selectOption('DVD');
  await page.getByLabel('Title to add').fill('Heat');
  await page.getByRole('button', { name: /Heat \(1995\)/ }).click();
  await expect(page.locator('#toast')).toContainText('Added "Heat (1995)" (DVD).');
  await expect(page.getByLabel('Title to add')).toHaveValue('');
  const recent = page.locator('[data-field="recent"] li');
  await expect(recent).toHaveCount(1);
  await expect(recent.first()).toContainText('Heat (1995)');

  // The format sticks for the next visit, and the disc form uses it too.
  await page.goto('./#/add/list');
  await page.goto('./#/add/quick');
  await expect(page.locator('[data-field="format"]')).toHaveValue('DVD');
  await page.goto('./#/add');
  await expect(page.getByLabel('Format')).toHaveValue('DVD');

  await page.goto('./#/collection');
  await expect(page.locator('.item-row')).toHaveCount(1);
  await expect(page.locator('.item-row')).toContainText('DVD');
  await page.goto('./#/add/quick');
  await page.getByRole('button', { name: 'Undo adding Heat (1995)' }).click();
  await expect(page.locator('#toast')).toContainText('Removed "Heat".');
  await page.goto('./#/collection');
  await expect(page.locator('.item-row')).toHaveCount(0);
});

test('quick add: Return adds the exact-title match, and format in the line wins', async ({ page, context }) => {
  await mockApis(context, {});
  await tmdbByQuery(context, { 'Alien': [film(2, 'Aliens', '1986-07-18'), film(348, 'Alien', '1979-05-25')] });
  await saveTmdbKey(page);
  await page.goto('./#/add/quick');
  await page.locator('[data-field="format"]').selectOption('Blu-ray');
  await page.getByLabel('Title to add').fill('Alien (DVD)');
  await page.getByLabel('Title to add').press('Enter');
  await expect(page.locator('#toast')).toContainText('Added "Alien (1979)" (DVD).');
});

test('quick add without a TMDB key adds the title as typed', async ({ page }) => {
  await page.goto('./#/add/quick');
  await expect(page.getByText('No TMDB key in Settings')).toBeVisible();
  await page.getByLabel('Title to add').fill('Withnail and I (1987) steelbook');
  await page.getByLabel('Title to add').press('Enter');
  await expect(page.locator('#toast')).toContainText('Added "Withnail and I (1987)"');
  await page.goto('./#/collection');
  await expect(page.locator('.item-row')).toContainText('Steelbook');
  await expect(page.locator('#match-banner')).toContainText('1 disc not matched to TMDB yet');
});

test('paste a list: preview, skip owned, add, then match in the background and pick ambiguous ones', async ({ page, context }) => {
  await mockApis(context, {});
  await tmdbByQuery(context, {
    'Pinocchio': [film(10895, 'Pinocchio', '1940-02-23', '/p40.jpg'), film(532321, 'Pinocchio', '2022-09-07')],
    'The Lion King': [film(8587, 'The Lion King', '1994-06-24'), film(420818, 'The Lion King', '2019-07-12')],
    'Dumbo': [film(11360, 'Dumbo', '1941-10-23', '/dumbo.jpg')],
  });
  // Already own Dumbo on DVD.
  await page.goto('./#/add/quick');
  await page.locator('[data-field="format"]').selectOption('DVD');
  await page.getByLabel('Title to add').fill('Dumbo');
  await page.getByLabel('Title to add').press('Enter');
  await expect(page.locator('#toast')).toContainText('Added "Dumbo"');
  await saveTmdbKey(page);
  // The earlier disc is matched in the meantime only if asked; leave it.

  await page.goto('./#/add/list');
  await page.locator('[data-field="format"]').selectOption('DVD');
  await page.getByLabel('Your list').fill('Pinocchio (1940)\nThe Lion King\nDumbo\nNot A Real Film [Blu-ray]\n\n');
  await page.getByRole('button', { name: 'Check list' }).click();
  await expect(page.locator('[data-field="previewTitle"]')).toHaveText('4 discs found · 1 with format or packaging from the line · 1 already owned');
  await expect(page.locator('[data-field="previewList"] li', { hasText: 'Not A Real Film' })).toContainText('Blu-ray (from line)');
  await expect(page.getByRole('button', { name: 'Add 3 discs' })).toBeVisible();
  await page.getByLabel('Skip discs I already own in the same format').uncheck();
  await page.getByRole('button', { name: 'Add 4 discs' }).click();

  await expect(page).toHaveURL(/#\/collection$/);
  await expect(page.locator('#toast')).toContainText('Added 4 discs. Matching with TMDB in the background.');
  await expect(page.locator('.item-row')).toHaveCount(5);
  // Background matching finishes; the banner reports what needs a look.
  await expect(page.locator('#match-banner')).toContainText('1 need you to pick the right film', { timeout: 10000 });
  await expect(page.locator('#match-banner')).toContainText('1 not found on TMDB');
  await expect(page.locator('.item-row', { hasText: 'Pinocchio (1940)' }).locator('img')).toHaveAttribute('src', /p40\.jpg$/);

  await expect(page.locator('#match-banner')).toContainText('1 disc not matched to TMDB yet'); // Dumbo, added before the key
  await page.getByRole('button', { name: 'Show discs to check' }).click();
  await expect(page.locator('.item-row')).toHaveCount(3);
  await page.locator('.item-row', { hasText: 'The Lion King' }).click();
  await expect(page.getByText('TMDB found more than one possible match')).toBeVisible();
  await page.getByRole('button', { name: /The Lion King \(1994\)/ }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.item-row', { hasText: 'The Lion King (1994)' })).toHaveCount(0); // filter still on "to check"
  await page.locator('#filter-collection').selectOption('');
  await expect(page.locator('.item-row', { hasText: 'The Lion King (1994)' })).toHaveCount(1);
});

test('paste a list into a collection, and Undo takes it all back', async ({ page }) => {
  await page.goto('./#/collections');
  await page.getByLabel('New collection name').fill('Bond');
  await page.getByRole('button', { name: 'Create collection' }).click();
  await expect(page.getByRole('heading', { name: 'Bond', exact: true })).toBeVisible();
  await page.goto('./#/add/list');
  await page.getByLabel('Your list').fill('Dr. No (1962)\nGoldfinger (1964)');
  await page.getByLabel('Also add to a collection').selectOption({ label: 'Bond' });
  await page.getByRole('button', { name: 'Check list' }).click();
  await page.getByRole('button', { name: 'Add 2 discs' }).click();
  await expect(page.locator('#toast')).toContainText('Added 2 discs and 2 films to Bond.');
  await expect(page.locator('.item-row')).toHaveCount(2);
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.item-row')).toHaveCount(0);
  await page.goto('./#/collections');
  await expect(page.getByRole('link', { name: /^Bond/ })).toContainText('Empty: tap to add films');
});

test('save and add another keeps the shared details', async ({ page }) => {
  await page.goto('./#/add');
  await page.getByLabel('Title').fill('Ran');
  await page.getByLabel('Format').selectOption('Blu-ray');
  await page.getByLabel('Condition').selectOption('like-new');
  await page.getByText('More details').click();
  await page.getByLabel('Bought from').fill('Fopp');
  await page.getByRole('button', { name: 'Save and add another' }).click();
  await expect(page.locator('#toast')).toContainText('Added "Ran". Next one:');
  await expect(page.getByLabel('Title')).toHaveValue('');
  await expect(page.getByLabel('Condition')).toHaveValue('like-new');
  await expect(page.getByLabel('Bought from')).toHaveValue('Fopp');
  await page.getByLabel('Title').fill('Kagemusha');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.item-row')).toHaveCount(2);
});

test('select many: bulk edit and bulk delete, each with Undo', async ({ page }) => {
  await seedItems(page, 6);
  await page.goto('./#/collection');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByLabel('Select Film 0000 (1950)').check();
  await page.getByLabel('Select Film 0001 (1951)').check();
  await expect(page.locator('[data-field="selCount"]')).toHaveText('2 selected');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Format').selectOption('4K UHD');
  await sheet.getByLabel('Packaging').selectOption('Steelbook');
  await sheet.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('#toast')).toContainText('Updated 2 discs.');
  await expect(page.locator('.item-row', { hasText: 'Film 0000' })).toContainText('4K UHD · Steelbook · 4K (unregioned)');
  await expect(page.locator('.item-row', { hasText: 'Film 0002' })).not.toContainText('Steelbook');
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.item-row', { hasText: 'Film 0000' })).toContainText('DVD');
  await expect(page.locator('.item-row', { hasText: 'Film 0000' })).not.toContainText('Steelbook');

  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: 'Select all' }).click();
  await expect(page.locator('[data-field="selCount"]')).toHaveText('6 selected');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('Deleted 6 discs.');
  await expect(page.locator('.item-row')).toHaveCount(0);
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.item-row')).toHaveCount(6);
});

test('3,000 discs: the list draws in chunks, scrolls on, and search stays quick', async ({ page }) => {
  await seedItems(page, 3000);
  const started = Date.now();
  await page.goto('./#/collection');
  await expect(page.locator('[data-total="count"]')).toHaveText('3,000');
  const firstPaint = Date.now() - started;
  expect(firstPaint, 'Discs tab with 3,000 discs').toBeLessThan(4000);
  expect(await page.locator('.item-row').count()).toBe(120);
  await page.locator('.more-sentinel').scrollIntoViewIfNeeded();
  await expect.poll(() => page.locator('.item-row').count()).toBeGreaterThan(120);

  await page.getByLabel('Search collection').fill('Film 2999');
  await expect(page.locator('.item-row')).toHaveCount(1);
  await expect(page.locator('[data-field="shownCount"]')).toHaveText('Showing 1 of 3,000 discs.');
  await page.getByLabel('Search collection').fill('');
  await page.locator('#filter-format').selectOption('DVD');
  await expect(page.locator('[data-field="shownCount"]')).toHaveText('Showing 1,000 of 3,000 discs.');
});
