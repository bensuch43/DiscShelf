import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handle, resetTokenCache, slimItems } from './cloudflare-worker.js';

const ORIGIN = 'https://bensuch43.github.io';
const env = { EBAY_CLIENT_ID: 'id', EBAY_CLIENT_SECRET: 'secret', ALLOWED_ORIGIN: ORIGIN };
const req = (path, { origin = ORIGIN, token, method = 'GET' } = {}) => new Request(`https://w.example.workers.dev${path}`, {
  method, headers: { ...(origin ? { Origin: origin } : {}), ...(token ? { 'X-App-Token': token } : {}) },
});

function fakeEbay({ tokenStatus = 200, searchStatus = 200, items = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }), { status: tokenStatus });
    }
    return new Response(JSON.stringify({ total: items.length, itemSummaries: items }), { status: searchStatus });
  };
  return { fetchImpl, calls };
}

beforeEach(() => resetTokenCache());

test('search: signs in once, sends UK marketplace, Buy It Now, UK delivery, eBay price order', async () => {
  const { fetchImpl, calls } = fakeEbay({ items: [{
    title: 'Man of Steel Blu-ray Steelbook', price: { value: '9.99', currency: 'GBP' },
    shippingOptions: [{ shippingCost: { value: '2.50', currency: 'GBP' } }], conditionId: '2750', condition: 'Like New',
    itemWebUrl: 'https://www.ebay.co.uk/itm/1', seller: { username: 'someone' },
  }] });
  const res = await handle(req('/search?q=5051892145329&conditions=1000|2750'), env, {}, fetchImpl);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const body = await res.json();
  assert.deepEqual(body.items, [{
    title: 'Man of Steel Blu-ray Steelbook', pricePence: 999, currency: 'GBP', postagePence: 250, conditionId: 2750,
    condition: 'Like New', url: 'https://www.ebay.co.uk/itm/1', image: null,
  }]);
  assert.ok(!JSON.stringify(body).includes('someone'), 'seller data is not passed on');
  const tokenCall = calls[0];
  assert.equal(tokenCall.init.headers.Authorization, `Basic ${btoa('id:secret')}`);
  assert.match(tokenCall.init.body, /grant_type=client_credentials/);
  const search = new URL(calls[1].url);
  assert.equal(search.searchParams.get('q'), '5051892145329');
  assert.equal(search.searchParams.get('sort'), 'price');
  assert.equal(search.searchParams.get('filter'), 'buyingOptions:{FIXED_PRICE},deliveryCountry:GB,conditionIds:{1000|2750}');
  assert.equal(calls[1].init.headers['X-EBAY-C-MARKETPLACE-ID'], 'EBAY_GB');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok');
  // Token reused on the next call.
  await handle(req('/search?q=heat'), env, {}, fetchImpl);
  assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1);
});

test('rejects other sites, wrong app token, bad input; answers preflight', async () => {
  const { fetchImpl } = fakeEbay();
  assert.equal((await handle(req('/search?q=x', { origin: 'https://evil.example' }), env, {}, fetchImpl)).status, 403);
  const withToken = { ...env, APP_TOKEN: 'abc' };
  assert.equal((await handle(req('/search?q=x'), withToken, {}, fetchImpl)).status, 401);
  assert.equal((await handle(req('/search?q=x', { token: 'abc' }), withToken, {}, fetchImpl)).status, 200);
  assert.equal((await handle(req('/search?q='), env, {}, fetchImpl)).status, 400);
  assert.equal((await handle(req(`/search?q=${'x'.repeat(101)}`), env, {}, fetchImpl)).status, 400);
  assert.equal((await handle(req('/nope'), env, {}, fetchImpl)).status, 404);
  const pre = await handle(req('/search', { method: 'OPTIONS' }), env, {}, fetchImpl);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Headers'), 'X-App-Token');
});

test('health reports missing settings and eBay sign-in failures clearly', async () => {
  const { fetchImpl } = fakeEbay();
  const missing = await handle(req('/health'), { ALLOWED_ORIGIN: ORIGIN }, {}, fetchImpl);
  assert.equal(missing.status, 500);
  assert.match((await missing.json()).error, /EBAY_CLIENT_ID, EBAY_CLIENT_SECRET/);
  const bad = fakeEbay({ tokenStatus: 401 });
  const r = await handle(req('/health'), env, {}, bad.fetchImpl);
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /Production keyset is active/);
  const ok = await handle(req('/health'), env, {}, fetchImpl);
  assert.deepEqual(await ok.json(), { ok: true, ebay: 'signed in', appToken: false });
});

test('eBay errors become readable messages', async () => {
  assert.equal((await handle(req('/search?q=x'), env, {}, fakeEbay({ searchStatus: 429 }).fetchImpl)).status, 429);
  const r = await handle(req('/search?q=x'), env, {}, fakeEbay({ searchStatus: 500 }).fetchImpl);
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /HTTP 500/);
});

test('slimItems tolerates missing fields', () => {
  assert.deepEqual(slimItems({}), []);
  assert.deepEqual(slimItems({ itemSummaries: [{ title: 'X' }] })[0], {
    title: 'X', pricePence: null, currency: null, postagePence: null, conditionId: null, condition: null, url: null, image: null,
  });
});
