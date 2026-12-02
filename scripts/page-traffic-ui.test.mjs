// scripts/page-traffic-ui.test.mjs — the page-level beacon that feeds the
// home/category/search placement numbers, and the homepage block that
// publishes them.
//
// Why these assertions live here: the beacon is a <script is:inline> inside an
// Astro component, so neither the type checker nor the astro build sees its
// behaviour — and one naming mistake (a prop called `slot`, which Astro reads
// as named-slot placement) silently dropped the whole component from the
// category pages while every build stayed green. Both the wiring and the
// runtime behaviour are pinned here instead.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const beacon = read('apps/web/src/components/PageBeacon.astro');
const home = read('apps/web/src/pages/[...locale]/index.astro');
const category = read('apps/web/src/pages/[...locale]/c/[slug].astro');
const search = read('apps/web/src/pages/[...locale]/search.astro');
const catalog = read('packages/i18n/src/index.ts');
const fetchdata = read('apps/web/scripts/fetch-data.mjs');

/** Run the component's inline script against a controllable browser stub. */
function runBeacon({ storageThrows = false, alreadySeen = false, beaconRefuses = false, fetchFails = false } = {}) {
  const script = beacon.match(/<script is:inline>\s*([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'the beacon keeps its inline script');
  const beacons = [];
  const fetches = [];
  const store = new Map();
  if (alreadySeen) store.set('afr-pv:category:news:2026-11-25', '1');
  const context = {
    document: {
      querySelector: (sel) =>
        sel === '[data-page-beacon]'
          ? { getAttribute: (name) => ({ 'data-page': 'category', 'data-key': 'news' }[name] ?? null) }
          : null,
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => {
        if (storageThrows) throw new Error('quota');
        store.set(k, v);
      },
    },
    navigator: {
      // A real sendBeacon answers a boolean; `false` means the queue refused.
      sendBeacon: (url) => {
        beacons.push(url);
        return !beaconRefuses;
      },
    },
    // Thenable that resolves synchronously, so `mark()` is observable without
    // waiting on a microtask queue the VM does not share with the test.
    fetch: (url) => {
      fetches.push(url);
      return { then(onOk) { if (onOk) onOk({ ok: !fetchFails }); return this; } };
    },
    Date: class extends Date {
      constructor() {
        super('2026-11-25T04:05:06.000Z');
      }
      static now() {
        return Date.parse('2026-11-25T04:05:06.000Z');
      }
    },
    encodeURIComponent,
    console,
  };
  runInNewContext(script, context);
  return { beacons, fetches, store };
}

test('the beacon counts every view and only a first-visit-per-day as a visitor', () => {
  const first = runBeacon();
  assert.deepEqual(first.beacons, [
    '/api/v1/pv/page?page=category&key=news&fresh=1',
  ], 'first visit of the day: view + visitor');
  assert.deepEqual(first.fetches, [], 'sendBeacon succeeded, no fallback');
  assert.equal(first.store.get('afr-pv:category:news:2026-11-25'), '1', 'the day is marked once queued');

  const again = runBeacon({ alreadySeen: true });
  assert.deepEqual(again.beacons, [
    '/api/v1/pv/page?page=category&key=news&fresh=0',
  ], 'same day: the view still counts, the visitor does not');
});

test('a refused or failed ping falls back to fetch and only then marks the day', () => {
  const refused = runBeacon({ beaconRefuses: true });
  assert.deepEqual(refused.beacons, ['/api/v1/pv/page?page=category&key=news&fresh=1']);
  assert.deepEqual(refused.fetches, refused.beacons, 'the keepalive POST carries the same URL');
  assert.equal(refused.store.get('afr-pv:category:news:2026-11-25'), '1',
    'the day is marked after the fallback was accepted');
});

test('a refused ping that then FAILS must not mark the day (the visitor retries)', () => {
  const failed = runBeacon({ beaconRefuses: true, fetchFails: true });
  assert.deepEqual(failed.fetches, ['/api/v1/pv/page?page=category&key=news&fresh=1'],
    'the fallback was attempted');
  assert.equal(failed.store.get('afr-pv:category:news:2026-11-25'), undefined,
    'an unanswered ping leaves the day unmarked, so the next load still counts as fresh');
});

test('a storage failure still pings, counting every view as a fresh visitor', () => {
  const blocked = runBeacon({ storageThrows: true });
  assert.deepEqual(blocked.beacons, ['/api/v1/pv/page?page=category&key=news&fresh=1']);
});

test('the component must never declare a `slot` prop (Astro would drop it)', () => {
  assert.match(beacon, /slug\?: string/, 'the key prop is named slug');
  assert.ok(!/^\s*slot\??\s*:/m.test(beacon), 'no `slot` prop — Astro reserves it for named-slot placement');
  // All three placement surfaces mount it, with the right identity.
  assert.match(home, /<PageBeacon page="home" \/>/);
  assert.match(category, /<PageBeacon page="category" slug=\{slug\} \/>/);
  assert.match(search, /<PageBeacon page="search" \/>/);
  for (const [name, source] of [['home', home], ['category', category], ['search', search]]) {
    assert.match(source, /import PageBeacon from '[^']*PageBeacon\.astro';/, `${name} imports the beacon`);
  }
  assert.match(beacon, /never feed a score or a rank/, 'the telemetry red line is stated in the component');
});

test('the homepage publishes the restored hero stats and the platform block', () => {
  // Hero: visits + stats-as-of are back, the two counters that motivated the
  // original removal (verified / pending) stay gone.
  assert.match(home, /uiText\(L\.ui, 'totalViews', locale\)/, 'hero shows the visits figure');
  assert.match(home, /uiText\(L\.ui, 'statsAsOf', locale\)/, 'hero shows when the stats were captured');
  assert.ok(!home.includes('verifiedCount'), 'verified=1 stays off the homepage');
  assert.ok(!home.includes('pendingCount'), 'the pending backlog stays off the homepage');

  // Platform block: two physically separate cards, each figure with a note.
  assert.match(home, /platformDirTitle/, 'directory card title');
  assert.match(home, /platformTrafficTitle/, 'traffic card title');
  assert.match(home, /pf-traffic/, 'traffic lives in its own card (neutrality red line)');
  assert.match(home, /pfTrafficNote/, 'traffic carries the "never enters a score" note');
  for (const key of ['pfEvidence', 'pfScans', 'pfListed', 'pfRated', 'pfBadges', 'pfVisits']) {
    assert.ok(home.includes(`L.ui.${key}`), `homepage figure ${key}`);
  }
  assert.ok(home.includes('{platform && ('), 'the block hides when the stats snapshot is missing');
});

test('every homepage figure key exists in both locales, byte-identical in the fallbacks', () => {
  const keys = [
    'platformTitle', 'platformDirTitle', 'platformTrafficTitle',
    'pfEvidence', 'pfEvidenceNote', 'pfScans', 'pfScansNote',
    'pfListed', 'pfListedNote', 'pfRated', 'pfRatedNote',
    'pfBadges', 'pfBadgesNote', 'pfVisits', 'pfVisitsNote', 'pfTrafficNote',
    'totalViews', 'statsAsOf',
  ];
  for (const locale of ['en:', "'zh-CN':"]) {
    for (const key of keys) {
      assert.ok(
        new RegExp(`\\n\\s*${key}:`).test(catalog),
        `${key} missing from the catalog (${locale} block is covered by the parity test)`,
      );
    }
  }
  // en/zh parity for this batch is asserted directly too — a one-sided key
  // would render as `undefined` on the other locale.
  const en = catalog.slice(catalog.indexOf('const en: Catalog'), catalog.indexOf('const zh'));
  const zh = catalog.slice(catalog.indexOf('const zh'));
  for (const key of keys) {
    assert.ok(new RegExp(`\\n\\s*${key}:`).test(en), `en ui.${key}`);
    assert.ok(new RegExp(`\\n\\s*${key}:`).test(zh), `zh ui.${key}`);
  }
  const fallbacks = read('apps/web/src/components/home/fallbacks.ts');
  assert.match(fallbacks, /totalViews: \{ en: 'visits', zh: '访问量' \}/, 'fallbacks stay byte-identical');
  assert.match(fallbacks, /statsAsOf: \{ en: 'stats as of', zh: '统计截至' \}/);
});

test('fetch-data prefers the merged visits unit and keeps the platform counters', () => {
  assert.match(
    fetchdata,
    /stats\.traffic\s*\?\s*stats\.traffic\.detailVisits \+ stats\.traffic\.browseVisits\s*: stats\.totalViews/,
    'the headline number is detail + browse visits (same deduplicated unit)',
  );
  assert.match(fetchdata, /evidence: raw\.evidence/, 'platform.evidence is carried through');
  assert.match(fetchdata, /listed: stats\.total/, 'listed comes from the stats total');
  // The home payload must not fall back to the raw detail-only counter while
  // traffic is available — the merged unit above is the headline.
  const homeBlock = fetchdata.slice(fetchdata.indexOf('const home = {'), fetchdata.indexOf('categories,'));
  assert.ok(
    !homeBlock.includes('totalViews: stats.total_views'),
    'the raw detail-only counter is no longer the headline',
  );
});
