// Quick add: type a title, tap the TMDB match, saved instantly with remembered
// settings. Built for adding a shelf at a time.
import { CONFIG } from './config.js';
import * as db from './db.js';
import { tmdbSearch, getTmdbKey } from './lookup.js';
import { getAddDefaults, setAddDefaults, itemFromParsed, parseDiscLine, runItemMatching } from './bulk.js';
import { matches, normTitle } from './collections.js';
import {
  clone, view, setActiveTab, fillSelect, toast, nowIso, newId, poster, titleYear, el,
} from './ui.js';

const session = []; // discs added on this screen since the app opened (newest first)

export async function renderQuickAdd(params, ctx) {
  const [items, key] = await Promise.all([db.getAll('items'), getTmdbKey()]);
  if (!ctx.isCurrent()) return;
  setActiveTab('add');
  const root = view();
  root.replaceChildren(clone('tpl-quick-add'));
  root.querySelector('[data-slot="modes"]').replaceChildren(clone('tpl-add-modes'));
  root.querySelector('.add-modes [data-mode="quick"]').setAttribute('aria-current', 'page');
  const q = (s) => root.querySelector(s);

  // ----- remembered settings -----
  const d = getAddDefaults();
  const fFormat = q('[data-field="format"]');
  const fPack = q('[data-field="packaging"]');
  const fCond = q('[data-field="condition"]');
  const fFrom = q('[data-field="purchasedFrom"]');
  fillSelect(fFormat, CONFIG.formats);
  fillSelect(fPack, CONFIG.packaging);
  fillSelect(fCond, CONFIG.conditions, { blank: 'Not recorded' });
  fFormat.value = d.format;
  fPack.value = d.packaging;
  fCond.value = d.condition;
  fFrom.value = d.purchasedFrom;
  const settings = () => ({ format: fFormat.value, packaging: fPack.value, condition: fCond.value, purchasedFrom: fFrom.value.trim() });
  for (const input of [fFormat, fPack, fCond, fFrom]) input.addEventListener('change', () => setAddDefaults({ ...getAddDefaults(), ...settings() }));

  const input = q('#quick-form').elements.q;
  const list = q('[data-field="suggestions"]');
  const status = q('[data-field="quickStatus"]');
  status.textContent = key?.trim() ? '' : 'No TMDB key in Settings, so titles are added as typed (they can be matched later).';

  // ----- recently added -----
  const recentCard = q('[data-field="recentCard"]');
  const recentList = q('[data-field="recent"]');
  const drawRecent = () => {
    recentCard.hidden = !session.length;
    q('[data-field="count"]').textContent = session.length ? `(${session.length})` : '';
    recentList.replaceChildren(...session.slice(0, 25).map((it) => {
      const undo = el('button', { type: 'button', className: 'small quiet', textContent: 'Undo', ariaLabel: `Undo adding ${titleYear(it)}` });
      undo.addEventListener('click', async () => {
        await db.remove('items', it.id);
        session.splice(session.indexOf(it), 1);
        const idx = items.findIndex((x) => x.id === it.id);
        if (idx >= 0) items.splice(idx, 1);
        toast(`Removed "${it.title}".`);
        drawRecent();
      });
      return el('li', { className: 'history-row' }, poster(it.posterPath),
        el('span', { className: 'main' },
          el('a', { href: `#/item/${encodeURIComponent(it.id)}`, textContent: titleYear(it) }),
          el('span', { className: 'meta', textContent: [it.format, it.packaging !== 'Standard' ? it.packaging : ''].filter(Boolean).join(' · ') })),
        undo);
    }));
  };
  drawRecent();

  // ----- adding -----
  const add = async (record) => {
    const item = itemFromParsed(record, settings(), { id: newId(), now: nowIso() });
    const already = items.filter((i) => i.format === item.format && (item.tmdbId ? matches(item, i) : normTitle(i.title) === normTitle(item.title))).length;
    await db.put('items', item);
    items.push(item);
    session.unshift(item);
    toast(`Added "${titleYear(item)}" (${item.format}).${already ? ` You now have ${already + 1} copies on ${item.format}.` : ''}`);
    drawRecent();
    input.value = '';
    list.replaceChildren();
    status.textContent = '';
    input.focus();
    if (!item.tmdbId && key?.trim()) runItemMatching({ ids: [item.id] });
  };

  // ----- suggestions as you type (stale answers ignored) -----
  let seq = 0;
  let timer = null;
  let current = [];
  let currentQuery = '';
  const render = (results, query) => {
    current = results;
    currentQuery = query;
    list.replaceChildren(...results.slice(0, 6).map((res) => {
      const owned = items.filter((i) => matches({ ...res, title: res.title }, i));
      const sameFormat = owned.filter((i) => i.format === fFormat.value);
      const btn = el('button', { type: 'button', className: 'pick' }, poster(res.posterPath),
        el('span', {},
          el('span', { textContent: `${titleYear(res)} · ${res.mediaType === 'tv' ? 'TV' : 'Film'}` }),
          owned.length ? el('span', { className: `tag${sameFormat.length ? ' warn' : ''}`, textContent: `You have: ${[...new Set(owned.map((i) => i.format))].join(', ')}` }) : null));
      btn.addEventListener('click', () => add({ ...res, format: fFormat.value, packaging: fPack.value }));
      return el('li', {}, btn);
    }));
    status.textContent = results.length ? '' : `No TMDB matches for "${query}". Press Add to save it as typed.`;
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const text = input.value.trim();
    if (text.length < 2 || !key?.trim()) { list.replaceChildren(); current = []; return; }
    timer = setTimeout(async () => {
      const mine = ++seq;
      const r = await tmdbSearch(text);
      if (mine !== seq || !ctx.isCurrent()) return;
      if (r.status !== 'ok') { status.textContent = r.message || (r.status === 'offline' ? 'You\'re offline: Add saves the title as typed.' : ''); current = []; list.replaceChildren(); return; }
      render(r.results, text);
    }, 300);
  });
  q('#quick-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    clearTimeout(timer);
    seq += 1; // ignore any search still in flight
    const p = parseDiscLine(text, settings());
    if (!p) return;
    // Use suggestions only if they're for exactly this text; otherwise search now.
    let results = currentQuery === text ? current : [];
    if (!results.length && key?.trim() && navigator.onLine) {
      status.textContent = 'Searching…';
      const r = await tmdbSearch(p.title);
      results = r.status === 'ok' ? r.results : [];
    }
    if (results.length) {
      // Prefer an exact title (and year, if typed) over TMDB's first result.
      const best = results.find((x) => normTitle(x.title) === normTitle(p.title) && (!p.year || x.year === p.year))
        || results.find((x) => normTitle(x.title) === normTitle(p.title)) || results[0];
      await add({ ...best, format: p.fromLine.format ? p.format : fFormat.value, packaging: p.fromLine.packaging ? p.packaging : fPack.value });
      return;
    }
    await add(p);
  });
  input.focus();
}
