// =====================================================================
// DiscShelf eBay helper: a Cloudflare Worker (free plan) that lets the
// DiscShelf web app search eBay UK. NOT part of the web app: paste this
// whole file into a Cloudflare Worker. See CLOUDFLARE-SETUP.md.
//
// Why it exists: eBay's API needs a client secret, which must never be in a
// public web page, and eBay doesn't allow browser requests (CORS). This
// Worker holds the secret and answers only your DiscShelf site.
//
// Settings (Cloudflare > your Worker > Settings > Variables and Secrets):
//   EBAY_CLIENT_ID      Secret  eBay Production App ID (Client ID)
//   EBAY_CLIENT_SECRET  Secret  eBay Production Cert ID (Client Secret)
//   ALLOWED_ORIGIN      Text    Your site's origin, e.g. https://bensuch43.github.io
//   APP_TOKEN           Secret  Optional. Any long random string; paste the same
//                               into DiscShelf > Settings so only your app can use this.
//
// Endpoints (GET):
//   /health                          checks settings and eBay sign-in
//   /search?q=...&conditions=...&limit=...
//       q           barcode or words (max 100 characters)
//       conditions  optional eBay condition IDs, e.g. 1000|2750|4000
//       limit       1–50 (default 20)
// Results: Buy It Now listings that deliver to the UK, in eBay's own
// lowest-price-first order (eBay's rules don't allow re-sorting).
// =====================================================================

const EBAY_TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token';
const EBAY_SEARCH_URL = 'https://api.ebay.com/buy/browse/v1/item_summary/search';
const SCOPE = 'https://api.ebay.com/oauth/api_scope';
const CACHE_SECONDS = 1800; // repeat searches within 30 minutes don't call eBay again

let cachedToken = null; // { value, expiresAt } kept in this Worker instance's memory

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGIN || '').trim();
  return {
    'Access-Control-Allow-Origin': allowed && origin === allowed ? allowed : 'null',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-App-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(body, status, env, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(env, origin), ...extra },
  });
}

export async function getEbayToken(env, fetchImpl = fetch, now = Date.now()) {
  if (cachedToken && cachedToken.expiresAt > now + 60000) return cachedToken.value;
  const basic = btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`);
  const res = await fetchImpl(EBAY_TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(SCOPE)}`,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw Object.assign(new Error(`eBay sign-in failed (HTTP ${res.status}). Check the Client ID/Secret and that your Production keyset is active.`), { status: 502, detail: detail.slice(0, 300) });
  }
  const body = await res.json();
  cachedToken = { value: body.access_token, expiresAt: now + (body.expires_in || 7200) * 1000 };
  return cachedToken.value;
}

export function resetTokenCache() { cachedToken = null; }

const money = (m) => (m && m.value != null ? Math.round(Number(m.value) * 100) : null);

/** Trim eBay's item summaries to what DiscShelf needs (no seller or buyer data is passed on). */
export function slimItems(body) {
  return (body.itemSummaries || []).map((i) => {
    const ship = (i.shippingOptions || [])[0];
    return {
      title: i.title || '',
      pricePence: money(i.price),
      currency: i.price?.currency || null,
      postagePence: ship ? money(ship.shippingCost) : null,
      conditionId: i.conditionId ? Number(i.conditionId) : null,
      condition: i.condition || null,
      url: i.itemWebUrl || null,
      image: i.image?.imageUrl || null,
    };
  });
}

async function search(url, env, fetchImpl) {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q || q.length > 100) throw Object.assign(new Error('q must be 1–100 characters.'), { status: 400 });
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const conditions = (url.searchParams.get('conditions') || '').split(/[|,]/).filter((c) => /^\d{4}$/.test(c));
  const filters = ['buyingOptions:{FIXED_PRICE}', 'deliveryCountry:GB'];
  if (conditions.length) filters.push(`conditionIds:{${conditions.join('|')}}`);
  const api = new URL(EBAY_SEARCH_URL);
  api.searchParams.set('q', q);
  api.searchParams.set('limit', String(limit));
  api.searchParams.set('sort', 'price');
  api.searchParams.set('filter', filters.join(','));
  const token = await getEbayToken(env, fetchImpl);
  const res = await fetchImpl(api.toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_GB',
      'X-EBAY-C-ENDUSERCTX': 'contextualLocation=country%3DGB',
      Accept: 'application/json',
    },
  });
  if (res.status === 401) { resetTokenCache(); throw Object.assign(new Error('eBay rejected the sign-in token. Try again.'), { status: 502 }); }
  if (res.status === 429) throw Object.assign(new Error('eBay daily call limit reached. Try again tomorrow.'), { status: 429 });
  if (!res.ok) throw Object.assign(new Error(`eBay search failed (HTTP ${res.status}).`), { status: 502 });
  const body = await res.json();
  return { q, total: body.total ?? 0, items: slimItems(body) };
}

export async function handle(request, env, ctx = {}, fetchImpl = fetch) {
  const origin = request.headers.get('Origin') || '';
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
  if (request.method !== 'GET') return json({ error: 'Only GET is supported.' }, 405, env, origin);

  // Only your site (CORS) and, if set, only requests carrying your app token.
  if (env.ALLOWED_ORIGIN && origin && origin !== env.ALLOWED_ORIGIN) return json({ error: 'This site is not allowed to use this Worker.' }, 403, env, origin);
  if (env.APP_TOKEN && request.headers.get('X-App-Token') !== env.APP_TOKEN) return json({ error: 'Wrong or missing app token. Check DiscShelf > Settings.' }, 401, env, origin);

  const url = new URL(request.url);
  try {
    if (url.pathname === '/health') {
      const missing = ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET', 'ALLOWED_ORIGIN'].filter((k) => !env[k]);
      if (missing.length) return json({ ok: false, error: `Missing Worker settings: ${missing.join(', ')}.` }, 500, env, origin);
      await getEbayToken(env, fetchImpl);
      return json({ ok: true, ebay: 'signed in', appToken: Boolean(env.APP_TOKEN) }, 200, env, origin);
    }
    if (url.pathname === '/search') {
      const cache = typeof caches !== 'undefined' ? caches.default : null;
      const cacheKey = new Request(`https://cache.discshelf/${url.pathname}${url.search}`);
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return json(await hit.json(), 200, env, origin, { 'X-Cache': 'HIT' });
      }
      const result = await search(url, env, fetchImpl);
      if (cache) {
        const store = new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${CACHE_SECONDS}` } });
        const put = cache.put(cacheKey, store);
        if (ctx.waitUntil) ctx.waitUntil(put); else await put;
      }
      return json(result, 200, env, origin, { 'X-Cache': 'MISS' });
    }
    return json({ error: 'Not found. Use /health or /search.' }, 404, env, origin);
  } catch (err) {
    return json({ error: err.message }, err.status || 500, env, origin);
  }
}

export default { fetch: (request, env, ctx) => handle(request, env, ctx) };
