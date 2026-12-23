import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  guessEdition, cleanListingTitle, readListings, conditionFromEbay, ebayConditionsAtLeast, cheapestListing, validWorkerUrl,
} from './ebay.js';

test('guessEdition reads format and packaging', () => {
  assert.deepEqual(guessEdition('Man Of Steel (blu-ray Disc)'), { format: 'Blu-ray' });
  assert.deepEqual(guessEdition('Edge of Tomorrow 4K Ultra HD Steelbook [2014]'), { format: '4K UHD', packaging: 'Steelbook' });
  assert.deepEqual(guessEdition('Avatar Blu-ray 3D'), { format: 'Blu-ray 3D' });
  assert.deepEqual(guessEdition('Friends: The Complete Series DVD Box Set'), { format: 'DVD', packaging: 'Boxset' });
  assert.equal(guessEdition('Criterion Collection Blu-ray').packaging, undefined);
});

test('cleanListingTitle strips typical seller noise', () => {
  assert.equal(cleanListingTitle('Man of Steel Blu-ray Steelbook NEW & SEALED UK Region B Free P&P'), 'Man of Steel');
  assert.equal(cleanListingTitle('THE LION KING (DVD, 2004) 2-Disc Special Edition VGC'), 'THE LION KING');
  assert.equal(cleanListingTitle('Edge of Tomorrow 4K Ultra HD + Blu-ray Steelbook [2014] Zavvi Exclusive'), 'Edge of Tomorrow');
  assert.equal(cleanListingTitle('Beauty & the Beast Blu-ray'), 'Beauty & the Beast');
  assert.equal(cleanListingTitle('Heat - Director\'s Definitive Edition - Blu-ray'), 'Heat');
  assert.equal(cleanListingTitle('Fantasia 2000 DVD'), 'Fantasia 2000');
});

test('readListings: consensus title, majority format/packaging', () => {
  const r = readListings([
    'Man of Steel Blu-ray Steelbook NEW & SEALED',
    'MAN OF STEEL - Limited Edition Steelbook Blu-ray UK',
    'Man of Steel (Blu-ray Steelbook) Henry Cavill',
    'Man of Steel Blu-ray',
  ]);
  assert.equal(r.title, 'Man of Steel');
  assert.equal(r.format, 'Blu-ray');
  assert.equal(r.packaging, 'Steelbook');
  assert.equal(r.listings, 4);
});

test('readListings: all different -> words in common; single listing used as is', () => {
  assert.equal(readListings(['Blade Runner 2049 Blu-ray Ryan Gosling', 'Blade Runner 2049 Harrison Ford 4K']).title, 'Blade Runner 2049');
  assert.equal(readListings(['Paddington DVD']).title, 'Paddington');
  assert.equal(readListings([]), null);
  // No majority on packaging: left unset.
  assert.equal(readListings(['Heat Blu-ray Steelbook', 'Heat Blu-ray', 'Heat Blu-ray']).packaging, null);
});

test('conditions: mapping and "or better" sets', () => {
  assert.equal(conditionFromEbay(1000), 'new');
  assert.equal(conditionFromEbay(2750), 'like-new');
  assert.equal(conditionFromEbay(4000), 'very-good');
  assert.equal(conditionFromEbay(3000), 'good');
  assert.equal(conditionFromEbay(9999), 'acceptable');
  assert.deepEqual(ebayConditionsAtLeast('new'), [1000]);
  assert.deepEqual(ebayConditionsAtLeast('very-good'), [1000, 1500, 1750, 2750, 4000]);
  assert.deepEqual(ebayConditionsAtLeast('good'), [1000, 1500, 1750, 2750, 3000, 4000, 5000]);
});

test('cheapestListing uses price + postage and GBP only', () => {
  const c = cheapestListing([
    { pricePence: 500, postagePence: 300, currency: 'GBP', title: 'a' },
    { pricePence: 650, postagePence: 0, currency: 'GBP', title: 'b' },
    { pricePence: 100, postagePence: 0, currency: 'USD', title: 'c' },
    { pricePence: null, currency: 'GBP', title: 'd' },
  ]);
  assert.equal(c.title, 'b');
  assert.equal(c.total, 650);
  assert.equal(cheapestListing([]), null);
});

test('worker address must be https on workers.dev', () => {
  assert.ok(validWorkerUrl('https://discshelf-ebay.ben.workers.dev'));
  assert.ok(!validWorkerUrl('http://discshelf-ebay.ben.workers.dev'));
  assert.ok(!validWorkerUrl('https://example.com'));
  assert.ok(!validWorkerUrl('nonsense'));
});
