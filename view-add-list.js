// Paste a list: many discs at once, checked before adding, then matched to
// TMDB in the background.
import { CONFIG } from './config.js';
import * as db from './db.js';
import { getTmdbKey } from './lookup.js';
import {
  getAddDefaults, setAddDefaults, parseDiscLines, ownedCopies, itemFromParsed, runItemMatching,
} from './bulk.js';
import { addEntries } from './collections.js';
import {
  clone, view, setActiveTab, fillSelect, toast, undoable, nowIso, newId, plural, el,
} from './ui.js';

const PREVIEW_ROWS = 200;
let draft = ''; // keeps the pasted text if you switch screens and come back

export async function renderAddList(params, ctx) {
  const [items, collections] = await Promise.all([db.getAll('items'), db.getAll('collections')]);
  if (!ctx.isCurrent()) return;
  setActiveTab('add');
  const root = view();
  root.replaceChildren(clone('tpl-add-list'));
  root.querySelector('[data-slot="modes"]').replaceChildren(clone('tpl-add-modes'));
  root.querySelector('.add-modes [data-mode="list"]').setAttribute('aria-current', 'page');
  const q = (s) => root.querySelector(s);

  const d = getAddDefaults();
  const fFormat = q('[data-field="format"]');
  const fPack = q('[data-field="packaging"]');
  const fCond = q('[data-field="condition"]');
  const fFrom = q('[data-field="purchasedFrom"]');
  const fColl = q('[data-field="collection"]');
  const lines = q('[data-field="lines"]');
  fillSelect(fFormat, CONFIG.formats);
  fillSelect(fPack, CONFIG.packaging);
  fillSelect(fCond, CONFIG.conditions, { blank: 'Not recorded' });
  for (const c of [...collections].sort((a, b) => a.name.localeCompare(b.name, CONFIG.locale))) fColl.append(new Option(c.name, c.id));
  fFormat.value = d.format;
  fPack.value = d.packaging;
  fCond.value = d.condition;
  fFrom.value = d.purchasedFrom;
  lines.value = draft;
  lines.addEventListener('input', () => { draft = lines.value; previewCard.hidden = true; });
  const settings = () => ({ format: fFormat.value, packaging: fPack.value, condition: fCond.value, purchasedFrom: fFrom.value.trim() });
  for (const i of [fFormat, fPack, fCond, fFrom]) i.addEventListener('change', () => { setAddDefaults({ ...getAddDefaults(), ...settings() }); previewCard.hidden = true; });

  const previewCard = q('[data-field="previewCard"]');
  const previewList = q('[data-field="previewList"]');
  const skipOwned = q('[data-field="skipOwned"]');
  const addBtn = q('[data-action="add-all"]');
  let parsed = [];

  const toAdd = () => parsed.filter((p) => !(skipOwned.checked && p.owned));
  const refreshCount = () => {
    const n = toAdd().length;
    addBtn.textContent = n ? `Add ${plural(n, 'disc')}` : 'Nothing to add';
    addBtn.disabled = !n;
  };

  q('[data-action="check-list"]').addEventListener('click', () => {
    const err = q('[data-error]');
    err.hidden = true;
    parsed = parseDiscLines(lines.value, settings()).map((p) => ({ ...p, owned: ownedCopies(p, items).length }));
    if (!parsed.length) { err.textContent = 'Paste at least one title, one per line.'; err.hidden = false; previewCard.hidden = true; return; }
    const owned = parsed.filter((p) => p.owned).length;
    const changed = parsed.filter((p) => p.fromLine.format || p.fromLine.packaging).length;
    q('[data-field="previewTitle"]').textContent = `${plural(parsed.length, 'disc')} found`
      + (changed ? ` · ${changed} with format or packaging from the line` : '')
      + (owned ? ` · ${owned} already owned` : '');
    previewList.replaceChildren(...parsed.slice(0, PREVIEW_ROWS).map((p) => el('li', { className: `history-row${p.owned ? ' ineligible' : ''}` },
      el('span', { className: 'main' },
        el('strong', { textContent: p.year ? `${p.title} (${p.year})` : p.title }),
        el('span', { className: 'meta', textContent: [
          p.format + (p.fromLine.format ? ' (from line)' : ''),
          p.packaging !== 'Standard' ? p.packaging + (p.fromLine.packaging ? ' (from line)' : '') : '',
          p.owned ? 'already owned' : '',
        ].filter(Boolean).join(' · ') })))));
    const more = q('[data-field="previewMore"]');
    more.hidden = parsed.length <= PREVIEW_ROWS;
    more.textContent = `…and ${parsed.length - PREVIEW_ROWS} more.`;
    refreshCount();
    previewCard.hidden = false;
    previewCard.scrollIntoView({ block: 'start' });
  });
  skipOwned.addEventListener('change', refreshCount);

  addBtn.addEventListener('click', async () => {
    const list = toAdd();
    if (!list.length) return;
    addBtn.disabled = true;
    const now = nowIso();
    const newItems = list.map((p) => itemFromParsed(p, settings(), { id: newId(), now }));
    await db.putMany('items', newItems);
    let collectionNote = '';
    const coll = collections.find((c) => c.id === fColl.value);
    const collBefore = coll ? structuredClone(coll) : null;
    if (coll) {
      const r = addEntries(coll, newItems, now);
      await db.put('collections', r.collection);
      collectionNote = ` and ${plural(r.added, 'film')} to ${coll.name}`;
    }
    draft = '';
    const key = (await getTmdbKey())?.trim();
    location.hash = '#/collection';
    undoable(`Added ${plural(newItems.length, 'disc')}${collectionNote}.${key ? ' Matching with TMDB in the background.' : ''}`, async () => {
      await db.removeMany('items', newItems.map((i) => i.id));
      if (collBefore) await db.put('collections', collBefore);
      toast('Undone.');
      dispatchEvent(new CustomEvent('discshelf:items-matching', { detail: { running: false } }));
    });
    if (key) runItemMatching({ ids: newItems.map((i) => i.id) });
  });
}
