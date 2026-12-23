// Adding discs in bulk: parsing pasted lists, normalising formats from other
// apps' exports, and matching many discs to TMDB in the background.
import { CONFIG } from './config.js';
import * as db from './db.js';
import { normTitle } from './collections.js';
import { matchEntries } from './matching.js';
import { tmdbSearch } from './lookup.js';
import { guessEdition } from './ebay.js';

// ---------- formats and packaging from free text ----------
/** "Blu-ray Disc", "BD", "Bluray", "4K Ultra HD", "UHD", "DVD Video" -> a configured format, or null. */
export function normaliseFormat(text) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return null;
  if (/\b4k\b|\buhd\b|ultra\s*hd/.test(t)) return '4K UHD';
  if (/\b3d\b/.test(t) && /blu|bd\b/.test(t)) return 'Blu-ray 3D';
  if (/blu-?\s?ray|\bbd\b|\bbrd\b/.test(t)) return 'Blu-ray';
  if (/\bdvd\b/.test(t)) return 'DVD';
  return null;
}

export function normalisePackaging(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const exact = CONFIG.packaging.find((p) => p.toLowerCase() === t.toLowerCase());
  return exact || guessEdition(t).packaging || null;
}

// Words in a pasted line that describe the edition, not the title.
const EDITION_WORDS = /\b(4k(\s*ultra\s*hd)?|ultra\s*hd|uhd|blu-?\s?ray(\s*3d)?|bd|dvd|3d|steel ?book|box ?set|digibook|mediabook)\b/gi;

/**
 * One pasted line -> { title, year, format, packaging, fromLine }.
 * "Pinocchio (1940) [DVD]", "Alien - 4K Steelbook", "3. Heat, 1995 (Blu-ray)", "Fantasia 2000".
 * A year counts only in brackets or after a dash/comma, so "Fantasia 2000" and "1917" stay titles.
 */
export function parseDiscLine(line, defaults = {}) {
  let s = String(line || '').replace(/^\s*(?:[-*•]|\d+[.)]|#\d+)\s*/, '').trim();
  if (!s) return null;
  const guess = guessEdition(s);
  // Drop bracketed groups that only describe the edition: "[Blu-ray]", "(4K Steelbook)".
  s = s.replace(/[([]([^)\]]*)[)\]]/g, (m, inner) => (inner.replace(EDITION_WORDS, '').replace(/[\s+&,/-]/g, '') === '' ? ' ' : m));
  // Drop trailing edition words after a separator or at the end: "Alien - 4K Steelbook".
  s = s.replace(/(?:\s*[-–|/,:]\s*|\s+)((?:(?:4k(?:\s*ultra\s*hd)?|ultra\s*hd|uhd|blu-?\s?ray(?:\s*3d)?|bd|dvd|3d|steel ?book|box ?set|digibook|mediabook)[\s+&/,]*)+)$/i, ' ');
  s = s.replace(/\s{2,}/g, ' ').trim();
  let year = null;
  const m = s.match(/^(.*?)\s*(?:[([]\s*((?:18|19|20)\d{2})\s*[)\]]|[,–-]\s*((?:18|19|20)\d{2}))$/);
  if (m && m[1].trim()) { s = m[1].trim(); year = Number(m[2] || m[3]); }
  s = s.replace(/[\s,–-]+$/, '').trim();
  if (!s) return null;
  return {
    title: s,
    year,
    format: guess.format || defaults.format || CONFIG.formats[0],
    packaging: guess.packaging || defaults.packaging || 'Standard',
    fromLine: { format: Boolean(guess.format), packaging: Boolean(guess.packaging) },
  };
}

/** Parse a pasted list; drops blanks and exact repeats (same title, year and format). */
export function parseDiscLines(text, defaults = {}) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const p = parseDiscLine(line, defaults);
    if (!p) continue;
    if (out.some((o) => normTitle(o.title) === normTitle(p.title) && o.year === p.year && o.format === p.format)) continue;
    out.push(p);
  }
  return out;
}

/** Discs you already own with the same title and format (and year, when both have one). */
export function ownedCopies(p, items) {
  return items.filter((i) => i.format === p.format && normTitle(i.title) === normTitle(p.title) && (!p.year || !i.year || p.year === i.year));
}

export function itemFromParsed(p, defaults, { id, now }) {
  return {
    id,
    title: p.title,
    year: p.year ?? null,
    ean: p.ean ?? null,
    format: p.format,
    packaging: p.packaging || 'Standard',
    region: defaults.region || CONFIG.defaultRegionByFormat[p.format] || 'Unknown',
    condition: defaults.condition || null,
    distributor: null,
    edition: null,
    discCount: null,
    pricePaid: null,
    estimatedValue: null,
    purchasedFrom: defaults.purchasedFrom || null,
    purchasedOn: null,
    notes: null,
    tmdbId: p.tmdbId ?? null,
    posterPath: p.posterPath ?? null,
    mediaType: p.mediaType ?? null,
    matchState: p.tmdbId ? 'matched' : null,
    createdAt: now,
    updatedAt: now,
  };
}

// ---------- sticky defaults for quick add / paste (per device) ----------
const DEFAULTS_KEY = 'discshelf.addDefaults';
export function getAddDefaults() {
  let d = {};
  try { d = JSON.parse(localStorage.getItem(DEFAULTS_KEY) || '{}'); } catch { /* storage unavailable */ }
  const format = CONFIG.formats.includes(d.format) ? d.format : CONFIG.formats[0];
  return {
    format,
    packaging: CONFIG.packaging.includes(d.packaging) ? d.packaging : 'Standard',
    condition: CONFIG.conditions.some((c) => c.id === d.condition) ? d.condition : '',
    region: CONFIG.regions.includes(d.region) ? d.region : '',
    purchasedFrom: typeof d.purchasedFrom === 'string' ? d.purchasedFrom : '',
  };
}
export function setAddDefaults(d) {
  try { localStorage.setItem(DEFAULTS_KEY, JSON.stringify(d)); } catch { /* ignore */ }
}

// ---------- TMDB matching for discs, in the background ----------
export const itemNeedsMatch = (i) => !i.tmdbId && !i.matchState;
let running = null; // promise while a run is in progress
const progress = { running: false, done: 0, total: 0 };
export const matchProgress = () => ({ ...progress });

function announce() {
  dispatchEvent(new CustomEvent('discshelf:items-matching', { detail: matchProgress() }));
}

function applyToItem(item, outcome, now) {
  const { candidates, ...rest } = item;
  if (outcome.state === 'matched') {
    const m = outcome.match;
    return { ...rest, tmdbId: m.tmdbId, mediaType: m.mediaType || 'movie', posterPath: m.posterPath ?? rest.posterPath ?? null, year: rest.year ?? m.year ?? null, tmdbTitle: m.title, matchState: 'matched', updatedAt: now };
  }
  if (outcome.state === 'ambiguous') return { ...rest, matchState: 'ambiguous', candidates: outcome.candidates, updatedAt: now };
  return { ...rest, matchState: 'notfound', updatedAt: now };
}

/**
 * Match discs that have no TMDB match yet (optionally only `ids`), 20 at a time,
 * saving each batch so closing the app loses nothing. One run at a time.
 * Returns { matched, ambiguous, notfound, stopped }.
 */
let queued = null; // ids asked for while a run was busy (null = none; 'all' = everything)
export function runItemMatching({ ids = null, batchSize = 20, search = tmdbSearch } = {}) {
  if (running) {
    // Don't drop a request that arrives mid-run: match those discs straight after.
    queued = ids && queued !== 'all' ? [...(queued || []), ...ids] : 'all';
    return running;
  }
  running = (async () => {
    const all = await db.getAll('items');
    const todo = all.filter((i) => itemNeedsMatch(i) && (!ids || ids.includes(i.id)));
    const tally = { matched: 0, ambiguous: 0, notfound: 0, stopped: null };
    Object.assign(progress, { running: true, done: 0, total: todo.length });
    announce();
    try {
      for (let i = 0; i < todo.length; i += batchSize) {
        const batch = todo.slice(i, i + batchSize);
        const { results, stopped } = await matchEntries(batch, search);
        const now = new Date().toISOString();
        for (const [id, outcome] of results) {
          const current = await db.get('items', id); // re-read: the user may have edited it meanwhile
          if (!current || !itemNeedsMatch(current)) continue;
          await db.put('items', applyToItem(current, outcome, now));
          tally[outcome.state] += 1;
        }
        progress.done = Math.min(todo.length, i + results.size);
        announce();
        if (stopped) { tally.stopped = stopped; break; }
      }
    } finally {
      Object.assign(progress, { running: false });
      running = null;
      if (queued && !tally.stopped) {
        const next = queued === 'all' ? null : queued;
        queued = null;
        runItemMatching({ ids: next, batchSize, search });
      } else {
        queued = null;
        announce();
      }
    }
    return tally;
  })();
  return running;
}

export function matchCounts(items) {
  const c = { pending: 0, ambiguous: 0, notfound: 0 };
  for (const i of items) {
    if (i.tmdbId) continue;
    if (i.matchState === 'ambiguous') c.ambiguous += 1;
    else if (i.matchState === 'notfound') c.notfound += 1;
    else if (!i.matchState) c.pending += 1;
  }
  return c;
}

// ---------- CSV column names used by other apps and spreadsheets ----------
export const CSV_ALIASES = {
  title: ['title', 'movie', 'film', 'name', 'movie title', 'film title', 'item'],
  year: ['year', 'release year', 'released', 'release date'],
  ean: ['barcode', 'ean', 'upc', 'ean/upc', 'upc/ean', 'gtin', 'isbn/ean'],
  format: ['format', 'media', 'media type', 'disc type', 'type'],
  packaging: ['packaging', 'case', 'case type', 'packaging type'],
  region: ['region'],
  condition: ['condition', 'grade'],
  distributor: ['distributor', 'studio', 'label', 'publisher'],
  edition: ['edition', 'version'],
  discCount: ['discs', 'disc count', 'number of discs', 'no. of discs', 'nr of discs'],
  pricePaid: ['price paid (gbp)', 'price paid', 'purchase price', 'price', 'cost', 'paid'],
  estimatedValue: ['estimated value (gbp)', 'estimated value', 'current value', 'my value', 'value estimate'],
  purchasedFrom: ['bought from', 'purchase store', 'store', 'shop', 'where bought', 'retailer', 'purchased from'],
  purchasedOn: ['date bought', 'purchase date', 'date purchased', 'bought on', 'purchased on', 'date acquired'],
  notes: ['notes', 'comments', 'comment'],
  tmdbId: ['tmdb id', 'tmdb'],
};
export const HEADER_TO_FIELD = new Map(Object.entries(CSV_ALIASES).flatMap(([field, names]) => names.map((n) => [n, field])));

/** "2023-04-01", "01/04/2023" (UK order), "1/4/23" -> "YYYY-MM-DD" or null. */
export function parseUkDate(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (!m) return null;
  const [d, mo] = [Number(m[1]), Number(m[2])];
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
