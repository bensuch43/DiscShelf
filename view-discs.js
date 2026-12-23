// Discs tab: totals, search/filter/sort, list or poster grid, TMDB matching
// status, and select-many for bulk edits. Built to stay quick with thousands
// of discs: rows are drawn in chunks as you scroll, search is debounced.
import { CONFIG } from './config.js';
import * as db from './db.js';
import { formatPence } from './money.js';
import { itemValue, totals } from './value.js';
import {
  clone, view, setActiveTab, fillSelect, poster, titleYear, plural, el, tile, wireViewToggle, toast, undoable, nowIso,
} from './ui.js';
import { renderIntro } from './view-intro.js';
import { matches, addEntries } from './collections.js';
import { matchCounts, matchProgress, runItemMatching } from './bulk.js';
import { getTmdbKey } from './lookup.js';

const listState = { search: '', format: '', sort: 'title', collection: '' };
const CHUNK = 120; // rows drawn at a time
const SHORT = { 'DVD': 'DVD', 'Blu-ray': 'BD', '4K UHD': '4K', 'Blu-ray 3D': '3D' };

function matchesSearch(item, q) {
  if (!q) return true;
  const hay = [item.title, item.tmdbTitle, item.ean, item.distributor, item.edition, item.year, item.packaging].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every((t) => hay.includes(t));
}

const needsCheck = (i) => !i.tmdbId && i.matchState !== 'skipped';

/** Text and buttons for the TMDB matching banner (also updated live from app.js). */
export function matchBannerState(items) {
  const p = matchProgress();
  const c = matchCounts(items);
  if (p.running) return { text: `Matching discs with TMDB… ${p.done} of ${p.total}`, match: false, show: false };
  const bits = [];
  if (c.pending) bits.push(`${plural(c.pending, 'disc')} not matched to TMDB yet`);
  if (c.ambiguous) bits.push(`${c.ambiguous} need you to pick the right film`);
  if (c.notfound) bits.push(`${c.notfound} not found on TMDB`);
  return bits.length ? { text: `${bits.join(' · ')}.`, match: c.pending > 0, show: c.ambiguous + c.notfound > 0 } : null;
}

export async function renderCollection(params, ctx) {
  const [all, logs, collections, key] = await Promise.all([db.getAll('items'), db.getAll('priceLog'), db.getAll('collections'), getTmdbKey()]);
  if (!ctx.isCurrent()) return;
  setActiveTab('collection');
  const root = view();
  root.replaceChildren(clone('tpl-collection'));
  const q = (s) => root.querySelector(s);

  // Values once per render (can be thousands of discs).
  const values = new Map(all.map((i) => [i.id, itemValue(i, logs)]));
  const t = totals(all, logs);
  q('[data-total="count"]').textContent = t.count.toLocaleString(CONFIG.locale);
  q('[data-total="paid"]').textContent = formatPence(t.paid);
  q('[data-total="value"]').textContent = formatPence(t.value);
  if (t.unpriced) {
    const unpriced = q('[data-total="unpriced"]');
    unpriced.hidden = false;
    unpriced.textContent = `${plural(t.unpriced, 'disc')} with no price or estimate (not counted in value).`;
  }

  // ----- TMDB matching banner -----
  const banner = q('#match-banner');
  const banState = matchBannerState(all);
  if (banState) {
    banner.hidden = false;
    q('[data-field="matchText"]').textContent = banState.text;
    const matchBtn = q('[data-action="match-items"]');
    matchBtn.hidden = !banState.match;
    q('[data-action="show-attention"]').hidden = !banState.show;
    matchBtn.addEventListener('click', async () => {
      if (!key?.trim()) { toast('Add a TMDB key in Settings first.'); location.hash = '#/settings'; return; }
      matchBtn.disabled = true;
      const r = await runItemMatching();
      if (r.stopped) toast(r.stopped.status === 'offline' ? 'You\'re offline. Matching will carry on when you tap Match now again.' : (r.stopped.message || 'Matching stopped.'));
      else toast(`Matched ${r.matched}${r.ambiguous ? `, ${r.ambiguous} to pick` : ''}${r.notfound ? `, ${r.notfound} not found` : ''}.`);
    });
    q('[data-action="show-attention"]').addEventListener('click', () => {
      listState.collection = '__attention';
      collFilter.value = '__attention';
      draw();
    });
  }

  // ----- filters -----
  const search = q('#search');
  const format = q('#filter-format');
  const sort = q('#sort');
  fillSelect(format, CONFIG.formats);
  search.value = listState.search;
  format.value = listState.format;
  sort.value = listState.sort;
  const collFilter = q('#filter-collection');
  for (const c of [...collections].sort((a, b) => a.name.localeCompare(b.name, CONFIG.locale))) collFilter.append(new Option(c.name, c.id));
  if (!collections.some((c) => c.id === listState.collection) && !['__none', '__attention'].includes(listState.collection)) listState.collection = '';
  collFilter.value = listState.collection;
  const inFilter = (item) => {
    const c = listState.collection;
    if (!c) return true;
    if (c === '__attention') return needsCheck(item);
    if (c === '__none') return !collections.some((x) => x.entries.some((e) => matches(e, item)));
    const coll = collections.find((x) => x.id === c);
    return coll ? coll.entries.some((e) => matches(e, item)) : true;
  };
  const byTitle = (a, b) => a.title.localeCompare(b.title, CONFIG.locale, { sensitivity: 'base' });
  const sorter = {
    recent: (a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''),
    value: (a, b) => (values.get(b.id) ?? -1) - (values.get(a.id) ?? -1) || byTitle(a, b),
    title: byTitle,
  };

  // ----- drawing in chunks -----
  const list = q('#item-list');
  const grid = q('#item-grid');
  const empty = q('#empty');
  const shownCount = q('[data-field="shownCount"]');
  await renderIntro(q('[data-slot="intro"]'), { isEmpty: all.length === 0 });
  if (!ctx.isCurrent()) return;
  let mode = 'list';
  let shown = [];
  let drawn = 0;
  let observer = null;
  const selected = new Set();
  let selecting = false;

  const listRow = (item) => {
    const meta = [item.format, item.packaging && item.packaging !== 'Standard' ? item.packaging : '', item.region && item.region !== 'Unknown' ? item.region : '', item.distributor].filter(Boolean).join(' · ');
    const flag = !item.tmdbId && item.matchState === 'ambiguous' ? el('span', { className: 'tag warn', textContent: 'Pick TMDB match' })
      : !item.tmdbId && item.matchState === 'notfound' ? el('span', { className: 'tag', textContent: 'Not found on TMDB' }) : null;
    const main = el('span', { className: 'main' }, el('span', { className: 'title', textContent: titleYear(item) }), el('span', { className: 'meta', textContent: meta }), flag ? el('span', { className: 'tags' }, flag) : null);
    const value = el('span', { className: 'value', textContent: formatPence(values.get(item.id)) });
    if (selecting) {
      const box = el('input', { type: 'checkbox', checked: selected.has(item.id), ariaLabel: `Select ${titleYear(item)}` });
      box.addEventListener('change', () => { if (box.checked) selected.add(item.id); else selected.delete(item.id); updateBar(); });
      return el('li', {}, el('label', { className: 'item-row selectable' }, box, poster(item.posterPath), main, value));
    }
    return el('li', {}, el('a', { className: 'item-row', href: `#/item/${encodeURIComponent(item.id)}` }, poster(item.posterPath), main, value));
  };
  const gridTile = (item) => el('li', {}, tile({
    title: item.title, year: item.year, posterPath: item.posterPath,
    href: `#/item/${encodeURIComponent(item.id)}`,
    flag: { text: SHORT[item.format] || item.format },
    sub: [item.packaging && item.packaging !== 'Standard' ? item.packaging : '', formatPence(values.get(item.id))].filter(Boolean).join(' · '),
  }));

  const target = () => (mode === 'grid' ? grid : list);
  const drawMore = () => {
    const host = target();
    host.querySelector('.more-sentinel')?.remove();
    const next = shown.slice(drawn, drawn + CHUNK);
    host.append(...next.map(mode === 'grid' ? gridTile : listRow));
    drawn += next.length;
    if (drawn < shown.length) {
      const sentinel = el('li', { className: 'more-sentinel', ariaHidden: 'true' });
      host.append(sentinel);
      observer?.disconnect();
      observer = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) drawMore(); }, { rootMargin: '800px' });
      observer.observe(sentinel);
    }
  };
  const draw = () => {
    observer?.disconnect();
    shown = all.filter((i) => matchesSearch(i, listState.search) && (!listState.format || i.format === listState.format) && inFilter(i))
      .sort(sorter[listState.sort] || byTitle);
    list.replaceChildren();
    grid.replaceChildren();
    drawn = 0;
    drawMore();
    empty.hidden = all.length > 0;
    shownCount.textContent = all.length && shown.length !== all.length ? `Showing ${shown.length.toLocaleString(CONFIG.locale)} of ${all.length.toLocaleString(CONFIG.locale)} discs.` : '';
    if (all.length && !shown.length) target().append(el('li', { className: 'empty', textContent: 'No items match your search.' }));
  };

  let searchTimer;
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { listState.search = search.value.trim(); draw(); }, all.length > 500 ? 200 : 0);
  });
  format.addEventListener('change', () => { listState.format = format.value; draw(); });
  sort.addEventListener('change', () => { listState.sort = sort.value; draw(); });
  collFilter.addEventListener('change', () => { listState.collection = collFilter.value; draw(); });
  const setMode = wireViewToggle(root, 'discs', 'list', (m) => { mode = m; list.hidden = m !== 'list'; grid.hidden = m !== 'grid'; draw(); });

  // ----- select many -----
  const bar = q('[data-field="selectBar"]');
  const updateBar = () => { q('[data-field="selCount"]').textContent = `${selected.size.toLocaleString(CONFIG.locale)} selected`; };
  const setSelecting = (on) => {
    selecting = on;
    selected.clear();
    bar.hidden = !on;
    q('[data-action="select"]').hidden = on;
    if (on && mode !== 'list') root.querySelector('.seg [data-view="list"]').click(); // selection works in the list
    else draw();
    updateBar();
  };
  q('[data-action="select"]').addEventListener('click', () => setSelecting(true));
  q('[data-action="select-done"]').addEventListener('click', () => setSelecting(false));
  q('[data-action="select-all"]').addEventListener('click', () => {
    for (const i of shown) selected.add(i.id);
    list.querySelectorAll('input[type=checkbox]').forEach((b) => { b.checked = true; });
    updateBar();
  });
  q('[data-action="bulk-delete"]').addEventListener('click', async () => {
    if (!selected.size) { toast('Select some discs first.'); return; }
    const gone = all.filter((i) => selected.has(i.id));
    await db.removeMany('items', gone.map((i) => i.id));
    setSelecting(false);
    ctx.rerender();
    undoable(`Deleted ${plural(gone.length, 'disc')}.`, async () => { await db.putMany('items', gone); ctx.rerender(); });
  });
  q('[data-action="bulk-edit"]').addEventListener('click', () => {
    if (!selected.size) { toast('Select some discs first.'); return; }
    openBulkEdit(all.filter((i) => selected.has(i.id)), collections, async () => { setSelecting(false); ctx.rerender(); });
  });
  void setMode;
  draw();
}

function openBulkEdit(chosen, collections, done) {
  const dlg = clone('tpl-bulk-edit').firstElementChild;
  document.body.append(dlg);
  const f = dlg.querySelector('form').elements;
  dlg.querySelector('[data-field="count"]').textContent = plural(chosen.length, 'disc');
  fillSelect(f.format, CONFIG.formats, { blank: 'Leave as is' });
  fillSelect(f.packaging, CONFIG.packaging, { blank: 'Leave as is' });
  fillSelect(f.region, CONFIG.regions, { blank: 'Leave as is' });
  fillSelect(f.condition, CONFIG.conditions, { blank: 'Leave as is' });
  for (const c of [...collections].sort((a, b) => a.name.localeCompare(b.name, CONFIG.locale))) f.collection.append(new Option(c.name, c.id));
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelector('[data-action="close-sheet"]').addEventListener('click', close);
  dlg.querySelector('[data-action="apply-bulk"]').addEventListener('click', async () => {
    const changes = {};
    for (const k of ['format', 'packaging', 'region', 'condition']) if (f[k].value) changes[k] = f[k].value;
    if (f.purchasedFrom.value.trim()) changes.purchasedFrom = f.purchasedFrom.value.trim();
    const coll = collections.find((c) => c.id === f.collection.value);
    if (!Object.keys(changes).length && !coll) { close(); return; }
    const now = nowIso();
    const before = chosen.map((i) => ({ ...i }));
    // A new format without a chosen region moves the region to that format's default.
    const updated = chosen.map((i) => ({
      ...i, ...changes,
      ...(changes.format && !changes.region && changes.format !== i.format ? { region: CONFIG.defaultRegionByFormat[changes.format] || i.region } : {}),
      updatedAt: now,
    }));
    await db.putMany('items', updated);
    let collBefore = null;
    let note = '';
    if (coll) {
      collBefore = structuredClone(coll);
      const r = addEntries(coll, updated, now);
      await db.put('collections', r.collection);
      note = ` Added ${plural(r.added, 'film')} to ${coll.name}.`;
    }
    close();
    await done();
    undoable(`Updated ${plural(updated.length, 'disc')}.${note}`, async () => {
      await db.putMany('items', before);
      if (collBefore) await db.put('collections', collBefore);
      await done();
    });
  });
  dlg.showModal();
}
