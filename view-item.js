import { CONFIG } from './config.js';
import * as db from './db.js';
import { parsePounds, formatPence, penceToInput } from './money.js';
import { validateBarcode, normaliseBarcode } from './ean.js';
import { valueDetail } from './value.js';
import { collectionsContaining, setMembership, enrichEntries } from './collections.js';
import {
  clone, view, setActiveTab, fillSelect, toast, undoable, nowIso, newId, poster, plural, el, takePrefill, setPrefill, formatDate,
} from './ui.js';
import { wireLookup } from './view-lookup.js';
import { getAddDefaults, setAddDefaults } from './bulk.js';

const TEXT_FIELDS = ['title', 'year', 'discCount', 'ean', 'format', 'packaging', 'region', 'condition',
  'distributor', 'edition', 'purchasedFrom', 'purchasedOn', 'notes'];

export async function renderItemForm({ id }, ctx) {
  const [all, logs, collections] = await Promise.all([db.getAll('items'), db.getAll('priceLog'), db.getAll('collections')]);
  const existing = id ? await db.get('items', id) : null;
  const prefill = id ? null : takePrefill();
  if (!ctx.isCurrent()) return;
  if (id && !existing) { toast('That item no longer exists.'); location.hash = '#/collection'; return; }
  setActiveTab(id ? 'collection' : 'add');
  const root = view();
  root.replaceChildren(clone('tpl-item-form'));
  const form = root.querySelector('#item-form');
  const f = form.elements;
  if (!existing) {
    root.querySelector('[data-slot="modes"]').replaceChildren(clone('tpl-add-modes'));
    root.querySelector('.add-modes [data-mode="one"]').setAttribute('aria-current', 'page');
  }
  fillSelect(f.format, CONFIG.formats);
  fillSelect(f.packaging, CONFIG.packaging);
  fillSelect(f.region, CONFIG.regions);
  fillSelect(f.condition, CONFIG.conditions, { blank: 'Not recorded' });

  const distributors = [...new Set(all.map((i) => i.distributor).filter(Boolean))].sort();
  root.querySelector('#distributors').replaceChildren(...distributors.map((d) => new Option(d)));

  // Fields not shown as inputs (filled by TMDB lookups).
  const seed = existing || prefill?.record || {};
  const extra = { tmdbId: seed.tmdbId ?? null, posterPath: seed.posterPath ?? null, mediaType: seed.mediaType ?? null };
  const posterSlot = form.querySelector('[data-slot="poster"]');
  const showPoster = (path) => { posterSlot.replaceChildren(path ? poster(path, CONFIG.tmdb.posterSize) : ''); posterSlot.hidden = !path; };
  showPoster(extra.posterPath);

  if (existing) {
    form.querySelector('[data-heading]').textContent = 'Edit disc';
    for (const key of TEXT_FIELDS) if (existing[key] != null) f[key].value = String(existing[key]);
    f.pricePaid.value = penceToInput(existing.pricePaid);
    f.estimatedValue.value = penceToInput(existing.estimatedValue);
    // Open "More details" when any of its fields has something in it.
    if (['edition', 'distributor', 'discCount', 'estimatedValue', 'purchasedFrom', 'purchasedOn', 'notes'].some((k) => existing[k] != null && existing[k] !== '')) {
      form.querySelector('[data-field="more"]').open = true;
    }
    const del = form.querySelector('[data-action="delete"]');
    del.hidden = false;
    del.addEventListener('click', async () => {
      await db.remove('items', existing.id);
      location.hash = '#/collection';
      undoable(`Deleted "${existing.title}".`, async () => {
        await db.put('items', existing);
        location.hash = `#/item/${encodeURIComponent(existing.id)}`;
      });
    });
    const detail = valueDetail(existing, logs);
    const note = form.querySelector('[data-note="value"]');
    note.hidden = false;
    note.textContent = {
      estimate: `Valued at ${formatPence(detail.value)} from your estimate.`,
      logged: detail.log ? `Valued at ${formatPence(detail.value)} from a price you logged at ${detail.log.retailer} on ${formatDate(detail.log.seenOn)}. Enter an estimate to override.` : '',
      paid: `Valued at ${formatPence(detail.value)}, what you paid. Log prices on a want with this barcode, or enter an estimate, to change it.`,
    }[detail.source] || 'No value yet: add a price paid or an estimate.';
  } else {
    if (prefill?.record) {
      f.title.value = prefill.record.title || '';
      if (prefill.record.year) f.year.value = String(prefill.record.year);
    }
    // Remembered from your last added disc: format and condition (or kept from "Save and add another").
    const keep = prefill?.keep || {};
    const sticky = getAddDefaults();
    f.format.value = keep.format || sticky.format;
    f.packaging.value = keep.packaging || 'Standard';
    f.condition.value = keep.condition ?? sticky.condition ?? '';
    if (keep.purchasedFrom || keep.purchasedOn) {
      f.purchasedFrom.value = keep.purchasedFrom || '';
      f.purchasedOn.value = keep.purchasedOn || '';
      form.querySelector('[data-field="more"]').open = true;
    }
    form.querySelector('[data-action="save-another"]').hidden = false;
    // New items: region follows format until the user picks one themselves.
    let regionTouched = false;
    const applyDefaultRegion = () => {
      if (!regionTouched) f.region.value = CONFIG.defaultRegionByFormat[f.format.value] || 'Unknown';
    };
    f.region.addEventListener('change', () => { regionTouched = true; });
    f.format.addEventListener('change', applyDefaultRegion);
    applyDefaultRegion();
    if (keep.region) { f.region.value = keep.region; regionTouched = true; }
  }

  const eanNote = form.querySelector('[data-note="ean"]');
  const checkEan = () => {
    const result = validateBarcode(f.ean.value);
    const dupes = result.code ? all.filter((i) => i.ean === result.code && i.id !== existing?.id) : [];
    const notes = [];
    if (!result.ok && result.reason === 'length') notes.push('Barcodes are usually 8, 12 or 13 digits. Check the number.');
    if (!result.ok && result.reason === 'checksum') notes.push('The check digit doesn\'t match. Check for a typo (you can still save).');
    if (dupes.length) notes.push(`You already have ${plural(dupes.length, 'item')} with this barcode.`);
    eanNote.textContent = notes.join(' ');
    eanNote.hidden = notes.length === 0;
  };
  f.ean.addEventListener('input', checkEan);
  if (existing) checkEan();

  // Collections: tick boxes. A box shows whether this title already counts
  // towards the collection, and follows the title/year as you type until you
  // touch it. Saving only changes collections whose box you touched, so an
  // untouched box can never remove a film from a checklist.
  const collField = form.querySelector('[data-field="collections"]');
  const sortedColls = [...collections].sort((a, b) => a.name.localeCompare(b.name, CONFIG.locale, { sensitivity: 'base' }));
  form.querySelector('[data-note="no-collections"]').hidden = collections.length > 0;
  const touched = new Set();
  const currentRecord = () => ({
    ...extra, title: f.title.value.trim(), year: /^\d{4}$/.test(f.year.value.trim()) ? +f.year.value.trim() : null,
  });
  const boxes = sortedColls.map((c) => {
    const box = el('input', { type: 'checkbox', name: 'collectionIds', value: c.id });
    box.addEventListener('change', () => touched.add(c.id));
    collField.append(el('label', { className: 'inline' }, box, ` ${c.name}`));
    return { c, box };
  });
  const syncBoxes = () => {
    const rec = currentRecord();
    const member = new Set(rec.title ? collectionsContaining(rec, collections).map((c) => c.id) : []);
    for (const { c, box } of boxes) if (!touched.has(c.id)) box.checked = member.has(c.id);
  };
  f.title.addEventListener('input', syncBoxes);
  f.year.addEventListener('input', syncBoxes);
  // Seed fields first so the initial state reflects existing/prefilled values.
  queueMicrotask(syncBoxes);
  if (prefill?.returnTo) form.querySelector('[data-action="cancel"]').href = prefill.returnTo;

  const lookup = wireLookup(form, extra, { onPosterChange: showPoster });
  if (existing && !existing.tmdbId && existing.matchState === 'ambiguous' && existing.candidates?.length) {
    lookup.showCandidates(existing.candidates, 'TMDB found more than one possible match. Pick the right one, then Save:');
  } else if (existing && !existing.tmdbId && existing.matchState === 'notfound') {
    lookup.note('TMDB didn\'t recognise this title. Edit the title and tap Search title to try again.');
  }

  // "Save and add another" submits the same form with this flag set.
  let addAnother = false;
  form.querySelector('[data-action="save-another"]').addEventListener('click', () => { addAnother = true; form.requestSubmit(); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const another = addAnother;
    addAnother = false;
    const errorEl = form.querySelector('[data-error]');
    const errors = [];
    const title = f.title.value.trim();
    if (!title) errors.push('Enter a title.');
    const year = f.year.value.trim();
    const maxYear = new Date().getFullYear() + 2;
    if (year && (!/^\d{4}$/.test(year) || +year < 1888 || +year > maxYear)) errors.push(`Year must be between 1888 and ${maxYear}.`);
    const discCount = f.discCount.value.trim();
    if (discCount && !/^\d{1,3}$/.test(discCount)) errors.push('Discs must be a whole number.');
    const pricePaid = parsePounds(f.pricePaid.value);
    const estimatedValue = parsePounds(f.estimatedValue.value);
    if (Number.isNaN(pricePaid)) errors.push('Price paid must be an amount like 12.99.');
    if (Number.isNaN(estimatedValue)) errors.push('Estimated value must be an amount like 12.99.');
    if (errors.length) {
      errorEl.textContent = errors.join(' ');
      errorEl.hidden = false;
      if (!title) f.title.focus(); else errorEl.scrollIntoView({ block: 'center' });
      return;
    }
    const text = (name) => f[name].value.trim() || null;
    const now = nowIso();
    const item = {
      ...(existing || {}),
      ...extra,
      id: existing?.id || newId(),
      title,
      year: year ? +year : null,
      discCount: discCount ? +discCount : null,
      ean: normaliseBarcode(f.ean.value) || null,
      format: f.format.value,
      packaging: f.packaging.value,
      region: f.region.value,
      condition: f.condition.value || null,
      distributor: text('distributor'),
      edition: text('edition'),
      pricePaid,
      estimatedValue,
      purchasedFrom: text('purchasedFrom'),
      purchasedOn: f.purchasedOn.value || null,
      notes: text('notes'),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (item.tmdbId) {
      item.matchState = 'matched';
      delete item.candidates;
    } else if (existing && existing.title !== item.title) {
      item.matchState = null; // title changed: let background matching try again
      delete item.candidates;
    }
    await db.put('items', item);
    if (!existing) setAddDefaults({ ...getAddDefaults(), format: item.format, condition: item.condition || '' });
    // Apply collection ticks, and give matching pasted titles this disc's TMDB details.
    for (const { c, box } of boxes) {
      let next = touched.has(c.id) ? setMembership(c, item, box.checked, now) : c;
      next = enrichEntries(next, [item], now);
      if (next !== c) await db.put('collections', next);
    }
    if (another) {
      setPrefill({ keep: { format: item.format, packaging: item.packaging, region: item.region, condition: item.condition, purchasedFrom: item.purchasedFrom, purchasedOn: item.purchasedOn } });
      toast(`Added "${title}". Next one:`);
      ctx.rerender();
      window.scrollTo(0, 0);
      return;
    }
    toast(existing ? 'Saved.' : `Added "${title}".`);
    location.hash = prefill?.returnTo || '#/collection';
  });

  if (!existing) f.title.focus();
}
