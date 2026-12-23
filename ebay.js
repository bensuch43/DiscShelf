// eBay UK via your own Cloudflare Worker (see cloudflare-worker.js and
// CLOUDFLARE-SETUP.md). Used to identify a scanned barcode and to check
// prices on wants. Optional: with no Worker set, everything else still works.
import { CONFIG } from './config.js';
import * as db from './db.js';
import { normTitle } from './collections.js';

// ---------- settings (device only, never in backups) ----------
const KEY_URL = `${CONFIG.secretMetaPrefix}workerUrl`;
const KEY_TOKEN = `${CONFIG.secretMetaPrefix}workerToken`;
export async function getWorker() {
  const url = ((await db.getMeta(KEY_URL)) || '').trim().replace(/\/+$/, '');
  return { url, token: ((await db.getMeta(KEY_TOKEN)) || '').trim() };
}
export async function setWorker(url, token) {
  await db.setMeta(KEY_URL, (url || '').trim());
  await db.setMeta(KEY_TOKEN, (token || '').trim());
}

/** Worker addresses must be https and on workers.dev (the CSP only allows that host). */
export function validWorkerUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /\.workers\.dev$/.test(u.hostname);
  } catch { return false; }
}

// ---------- conditions ----------
// eBay condition IDs used in the DVD/Blu-ray categories, mapped to DiscShelf's scale.
// 3000 ("Used", no grade given) is treated as Good: safer than assuming better.
const EBAY_TO_OURS = { 1000: 'new', 1500: 'like-new', 1750: 'like-new', 2750: 'like-new', 4000: 'very-good', 3000: 'good', 5000: 'good', 6000: 'acceptable' };
export const conditionFromEbay = (id) => EBAY_TO_OURS[id] || 'acceptable'; // unknown: assume the worst
const RANK = Object.fromEntries(CONFIG.conditions.map((c) => [c.id, c.rank]));
/** eBay condition IDs that count as `wanted` or better. */
export function ebayConditionsAtLeast(wanted) {
  const min = RANK[wanted] ?? 0;
  return Object.entries(EBAY_TO_OURS).filter(([, ours]) => RANK[ours] >= min).map(([id]) => Number(id)).sort((a, b) => a - b);
}

// ---------- calls ----------
/** Returns { status: 'ok'|'noworker'|'offline'|'error', items, message } */
export async function ebaySearch(q, { conditions = [], limit = 20, fetchImpl = fetch } = {}) {
  const w = await getWorker();
  if (!w.url) return { status: 'noworker', items: [] };
  if (!navigator.onLine) return { status: 'offline', items: [] };
  const url = new URL(`${w.url}/search`);
  url.searchParams.set('q', String(q).slice(0, 100));
  url.searchParams.set('limit', String(limit));
  if (conditions.length) url.searchParams.set('conditions', conditions.join('|'));
  let res;
  try {
    res = await fetchImpl(url.toString(), { headers: w.token ? { 'X-App-Token': w.token } : {} });
  } catch (err) {
    return { status: 'error', items: [], message: `Couldn't reach your eBay Worker (${err.message}). Check Settings > eBay.` };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { status: 'error', items: [], message: body.error || `eBay Worker returned HTTP ${res.status}.` };
  return { status: 'ok', items: body.items || [] };
}

export async function testWorker({ fetchImpl = fetch } = {}) {
  const w = await getWorker();
  if (!w.url) return { name: 'eBay Worker', ok: false, detail: 'Not set up (optional). See CLOUDFLARE-SETUP.md.' };
  try {
    const res = await fetchImpl(`${w.url}/health`, { headers: w.token ? { 'X-App-Token': w.token } : {} });
    const body = await res.json().catch(() => ({}));
    return res.ok
      ? { name: 'eBay Worker', ok: true, detail: `Signed in to eBay${body.appToken ? ', app token on' : ''}.` }
      : { name: 'eBay Worker', ok: false, detail: body.error || `HTTP ${res.status}` };
  } catch (err) {
    return { name: 'eBay Worker', ok: false, detail: `Unreachable (${err.message}). Check the address and ALLOWED_ORIGIN.` };
  }
}

// ---------- reading listing titles ----------
/** Guess format/packaging from a listing title. Returns only what it can tell. */
export function guessEdition(raw) {
  const t = String(raw || '').toLowerCase();
  const guess = {};
  if (/\b4k\b|\buhd\b|ultra\s*hd/.test(t)) guess.format = '4K UHD';
  else if (/blu-?ray/.test(t) && /\b3d\b/.test(t)) guess.format = 'Blu-ray 3D';
  else if (/blu-?ray/.test(t)) guess.format = 'Blu-ray';
  else if (/\bdvd\b/.test(t)) guess.format = 'DVD';
  if (/steel ?book/.test(t)) guess.packaging = 'Steelbook';
  else if (/digibook/.test(t)) guess.packaging = 'Digibook';
  else if (/mediabook/.test(t)) guess.packaging = 'Mediabook';
  else if (/box ?set|complete (series|collection|seasons?)|trilogy|\d+[- ]film collection/.test(t)) guess.packaging = 'Boxset';
  return guess;
}

// Seller noise in eBay titles. Order matters: longer phrases first.
const NOISE = [
  /\[[^\]]*\]/g, /\([^)]*\)/g,
  /\b(brand new( and| &)? (factory )?sealed|brand new|factory sealed|new( and| &)? sealed|still sealed|sealed|new)\b/gi,
  /\b4k\s*ultra\s*hd\b|\bultra\s*hd\b|\buhd\b|\b4k\b/gi, /\bblu-?ray(\s*3d)?(\s*discs?)?\b/gi, /\bdvds?\b/gi,
  /\bsteel ?book\b|\bdigibook\b|\bmediabook\b|\bslip ?cover\b|\bslip ?case\b|\bo-?ring\b|\bwith slip\b|\bbox ?set\b/gi,
  /\bdirector'?s( cut)?\b/gi,
  /\b(limited|collector'?s|special|exclusive|deluxe|ultimate|anniversary|extended|theatrical|definitive|final)( edition| cut)?\b/gi,
  /\bedition\b|\bversion\b|\bremaster(ed)?\b|\brestored\b/gi,
  /\b(region|reg)\s*(free|[abc0-9])\b|\bregion ?free\b|\bpal\b|\bwidescreen\b|\bimport\b|\buk\b|\bgb\b/gi,
  /\b\d+\s*-?\s*discs?\b|\bdiscs?\b|\b\d+\s*-?\s*film\b/gi,
  /\b(free|fast|quick|tracked)\s+(p\s*&\s*p|postage|post|delivery|dispatch)\b|\bp\s*&\s*p\b/gi,
  /\b(rare|oop|out of print|vgc|mint|excellent|very good|good condition|used|pre-?owned|ex rental|ex-rental)\b/gi,
  /\b(cert(ificate)?\s*)?(u|pg|12a?|15|18)\s*cert\b|\bcert(ificate)?\s*(u|pg|12a?|15|18)\b/gi,
  /\+\s*digital(\s*(copy|download|code))?|\bdigital (copy|download|code)\b/gi,
  /\b(film|movie|movies|classic)\b/gi,
  /\b(zavvi|hmv|amazon|ebay|cex|sainsbury'?s|tesco|asda)( exclusive)?\b/gi,
];

export function cleanListingTitle(raw) {
  let s = ` ${String(raw || '')} `;
  for (const re of NOISE) s = s.replace(re, ' ');
  // A stray "+" left between removed words ("4K + Blu-ray"); "&" is kept (Beauty & the Beast).
  return s.replace(/[|/*~#]+/g, ' ').replace(/(^|\s)\+(?=\s|$)/g, ' ').replace(/(\s*[-–:,+&]+\s*)+$/g, '').replace(/^(\s*[-–:,+&]+\s*)+/g, '')
    .replace(/\s{2,}/g, ' ').trim();
}

/**
 * Work out the film title and edition from several eBay listing titles for one barcode.
 * Title: the cleaned title most listings agree on (ties: the shortest); if they all
 * differ, the words they start with in common; else the first. Format/packaging: majority vote.
 */
export function readListings(titles) {
  const cleaned = titles.map(cleanListingTitle).filter((t) => t.length >= 1);
  if (!cleaned.length) return null;
  const groups = new Map();
  for (const t of cleaned) {
    const k = normTitle(t);
    if (!k) continue;
    const g = groups.get(k) || { count: 0, best: t };
    g.count += 1;
    if (t.length < g.best.length) g.best = t;
    groups.set(k, g);
  }
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count || a.best.length - b.best.length);
  let title = ranked[0]?.best || cleaned[0];
  if (ranked.length > 1 && ranked[0].count === 1) {
    const words = cleaned.map((t) => t.split(' '));
    const common = [];
    for (let i = 0; i < Math.min(...words.map((w) => w.length)); i += 1) {
      const w = words[0][i];
      if (words.every((ws) => ws[i]?.toLowerCase() === w.toLowerCase())) common.push(w); else break;
    }
    if (common.length && common.join(' ').length >= 3) title = common.join(' ');
  }
  const vote = (field) => {
    const counts = {};
    for (const t of titles) { const v = guessEdition(t)[field]; if (v) counts[v] = (counts[v] || 0) + 1; }
    const [best] = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    return best && best[1] * 2 >= titles.length ? best[0] : null; // at least half the listings agree
  };
  return { title, format: vote('format'), packaging: vote('packaging'), listings: titles.length };
}

/** Identify a barcode: cached per barcode on this device for 30 days. */
export async function identifyBarcode(ean, opts = {}) {
  const key = `${CONFIG.cacheMetaPrefix}ebay.${ean}`;
  const cached = await db.getMeta(key);
  if (cached && Date.now() - new Date(cached.at).getTime() < 30 * 86400000) return { status: 'ok', ...cached.result, cached: true };
  const r = await ebaySearch(ean, { limit: 20, ...opts });
  if (r.status !== 'ok') return r;
  const result = r.items.length ? readListings(r.items.map((i) => i.title)) : null;
  const out = result ? { found: true, ...result } : { found: false };
  await db.setMeta(key, { at: new Date().toISOString(), result: out });
  return { status: 'ok', ...out };
}

/** Lowest total (price + postage) among eBay's results, all already in the wanted condition or better. */
export function cheapestListing(items) {
  return items.filter((i) => i.pricePence != null && i.currency === 'GBP')
    .reduce((best, i) => {
      const total = i.pricePence + (i.postagePence ?? 0);
      return !best || total < best.total ? { ...i, total } : best;
    }, null);
}
