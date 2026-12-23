import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normaliseFormat, normalisePackaging, parseDiscLine, parseDiscLines, ownedCopies, itemFromParsed, matchCounts, parseUkDate,
} from './bulk.js';
import { itemsFromCsv } from './csv.js';

const D = { format: 'Blu-ray', packaging: 'Standard' };

test('normaliseFormat understands other apps\' wording', () => {
  assert.equal(normaliseFormat('Blu-ray Disc'), 'Blu-ray');
  assert.equal(normaliseFormat('BD'), 'Blu-ray');
  assert.equal(normaliseFormat('Bluray'), 'Blu-ray');
  assert.equal(normaliseFormat('4K Ultra HD'), '4K UHD');
  assert.equal(normaliseFormat('UHD + Blu-ray'), '4K UHD');
  assert.equal(normaliseFormat('Blu-ray 3D'), 'Blu-ray 3D');
  assert.equal(normaliseFormat('DVD Video'), 'DVD');
  assert.equal(normaliseFormat('VHS'), null);
  assert.equal(normalisePackaging('steelbook'), 'Steelbook');
  assert.equal(normalisePackaging('Complete Series Box Set'), 'Boxset');
});

test('parseDiscLine: format words, brackets, years, numbering', () => {
  assert.deepEqual(parseDiscLine('Pinocchio (1940) [DVD]', D), { title: 'Pinocchio', year: 1940, format: 'DVD', packaging: 'Standard', fromLine: { format: true, packaging: false } });
  assert.deepEqual(parseDiscLine('Alien - 4K Steelbook', D), { title: 'Alien', year: null, format: '4K UHD', packaging: 'Steelbook', fromLine: { format: true, packaging: true } });
  assert.equal(parseDiscLine('3. Heat, 1995 (Blu-ray)', D).title, 'Heat');
  assert.equal(parseDiscLine('3. Heat, 1995 (Blu-ray)', D).year, 1995);
  assert.equal(parseDiscLine('Fantasia 2000', D).title, 'Fantasia 2000');
  assert.equal(parseDiscLine('1917', D).title, '1917');
  assert.equal(parseDiscLine('Blade Runner 2049 4K', D).title, 'Blade Runner 2049');
  assert.equal(parseDiscLine('Blade Runner 2049 4K', D).format, '4K UHD');
  assert.equal(parseDiscLine('The Thing', D).format, 'Blu-ray'); // default
  assert.equal(parseDiscLine('Avatar (3D Blu-ray)', D).format, 'Blu-ray 3D');
  assert.equal(parseDiscLine('Friends: The Complete Series DVD Box Set', D).title, 'Friends: The Complete Series');
  assert.equal(parseDiscLine('Doctor Who (2005 series)', D).title, 'Doctor Who (2005 series)'); // not just a year: kept
  assert.equal(parseDiscLine('   ', D), null);
});

test('parseDiscLines drops repeats but keeps different formats', () => {
  const list = parseDiscLines('Heat (Blu-ray)\nheat [blu-ray]\nHeat 4K\n\nAlien', D);
  assert.deepEqual(list.map((p) => `${p.title}|${p.format}`), ['Heat|Blu-ray', 'Heat|4K UHD', 'Alien|Blu-ray']);
});

test('ownedCopies and itemFromParsed', () => {
  const items = [{ title: 'Heat', year: 1995, format: 'Blu-ray' }, { title: 'Heat', format: 'DVD' }];
  assert.equal(ownedCopies({ title: 'heat', year: null, format: 'Blu-ray' }, items).length, 1);
  assert.equal(ownedCopies({ title: 'Heat', year: 2010, format: 'Blu-ray' }, items).length, 0);
  const it = itemFromParsed({ title: 'Alien', year: 1979, format: '4K UHD', packaging: 'Steelbook' }, { condition: 'like-new', purchasedFrom: 'CeX' }, { id: 'x', now: 'T' });
  assert.equal(it.region, '4K (unregioned)');
  assert.equal(it.condition, 'like-new');
  assert.equal(it.purchasedFrom, 'CeX');
  assert.equal(it.matchState, null);
  assert.deepEqual(matchCounts([it, { tmdbId: 1 }, { matchState: 'ambiguous' }, { matchState: 'notfound' }, { matchState: 'skipped' }]), { pending: 1, ambiguous: 1, notfound: 1 });
});

test('parseUkDate reads ISO and UK day-first dates', () => {
  assert.equal(parseUkDate('2023-04-01'), '2023-04-01');
  assert.equal(parseUkDate('01/04/2023'), '2023-04-01');
  assert.equal(parseUkDate('1/4/23'), '2023-04-01');
  assert.equal(parseUkDate('13/13/2023'), null);
  assert.equal(parseUkDate(''), null);
});

test('CSV import accepts other apps\' column names and values', () => {
  const csv = 'Movie,Media Type,UPC,Purchase Price,Purchase Date,Studio,Release Year,Case\n'
    + 'Man of Steel,Blu-ray Disc,5051892145329,£9.99,25/12/2023,Warner,2013,steelbook\n'
    + 'Alien,4K Ultra HD,,,,,1979,\n'
    + 'Heat (DVD),,,,,,,\n';
  const { items, unknownHeaders } = itemsFromCsv(csv, { newId: () => 'id' });
  assert.deepEqual(unknownHeaders, []);
  assert.equal(items[0].format, 'Blu-ray');
  assert.equal(items[0].packaging, 'Steelbook');
  assert.equal(items[0].pricePaid, 999);
  assert.equal(items[0].purchasedOn, '2023-12-25');
  assert.equal(items[0].distributor, 'Warner');
  assert.equal(items[0].year, 2013);
  assert.equal(items[1].format, '4K UHD');
  assert.equal(items[2].format, 'DVD'); // from the title when there's no format column value
  assert.equal(items[2].title, 'Heat');
});
