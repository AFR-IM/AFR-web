// scripts/tranco-rank.test.mjs — the Tranco rank join on the web-build side
// (apps/web/scripts/tranco-rank.mjs) and the shared list it reads.
//
// The rank is auxiliary data with one honest failure mode: a domain that is
// not in the top 1M keeps no `rankSource` key (that is the fact, not a
// gap), and a list that cannot be read ships cards without ranks instead of
// failing the build. Both rules are load-bearing — a page that sorts by
// rank must not turn a download hiccup into a red release, and a missing
// key must never be faked with 0.
//
// Run: node --test scripts/*.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { attachRank, loadTrancoRanks, rankOf } from '../apps/web/scripts/tranco-rank.mjs';
import { buildDetail } from '../apps/web/src/data/detail.ts';
import { parseList } from './backfill-tranco-ranks.mjs';

/** Capture console.warn for the duration of `fn` (the loader warns, never throws). */
async function withWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { warnings, value: await fn() };
  } finally {
    console.warn = original;
  }
}

/** A snapshot shaped like the real corpus output (see detail-builder.test.mjs). */
function snapshot() {
  return {
    signals: {
      domain: 'acme.test',
      homepage: { status: 200, url: 'https://acme.test/', title: 'Acme Widgets', lang: 'en' },
    },
    afr: {
      domain: 'acme.test',
      engineVersion: 'afr-1.6.0',
      scannerVersion: 'scanner-0.1.0',
      scannedAt: '2026-11-10T11:42:36.513Z',
      score: 87,
      grade: 'B',
      state: 'scored',
      strategyTag: 'Middle-Path',
      layers: [{ layer: 'L1', name: 'Reachability', awarded: 35, max: 35, checks: [] }],
      breakdown: { 'l1.robots.ai-policy': 25 },
    },
  };
}

test('the join reads the list the segments were cut from', () => {
  // Same parser as the D1 backfill — one implementation, two callers.
  const ranks = parseList(['1,google.com', '2,Cloudflare.com', '35,GITHUB.com', ''].join('\n'));
  assert.equal(rankOf(ranks, 'google.com'), 1);
  assert.equal(rankOf(ranks, 'cloudflare.com'), 2);
  assert.equal(rankOf(ranks, ' github.com '), 35); // case and padding are not facts
});

test('a domain outside the top 1M keeps no rank key at all', () => {
  const ranks = parseList('1,google.com\n');
  const card = { domain: 'on-demand.example', score: 70 };
  assert.equal(rankOf(ranks, 'on-demand.example'), undefined);
  attachRank(card, ranks, 'on-demand.example');
  assert.equal('rankSource' in card, false, 'a missing rank must not serialize as 0/null');
  attachRank(card, ranks, 'google.com');
  assert.deepEqual(card, { domain: 'on-demand.example', score: 70, rankSource: 1 });
});

test('the rank lands before scannedAt (the SiteCard key order)', () => {
  const ranks = parseList('7,acme.test\n');
  const card = { domain: 'acme.test', lang: 'en' };
  attachRank(card, ranks, 'acme.test');
  card.scannedAt = '2026-11-10T11:42:36.513Z';
  assert.deepEqual(Object.keys(card), ['domain', 'lang', 'rankSource', 'scannedAt']);
});

test('junk never becomes a rank', () => {
  const ranks = new Map([
    ['zero.test', 0],
    ['text.test', '12'],
    ['nan.test', Number.NaN],
  ]);
  assert.equal(rankOf(ranks, 'zero.test'), undefined);
  assert.equal(rankOf(ranks, 'text.test'), undefined);
  assert.equal(rankOf(ranks, 'nan.test'), undefined);
  assert.equal(rankOf(ranks, ''), undefined);
  assert.equal(rankOf(ranks, '   '), undefined);
  assert.equal(rankOf(ranks, 42), undefined);
  assert.equal(rankOf(null, 'google.com'), undefined);
  assert.equal(rankOf(undefined, 'google.com'), undefined);
});

test('the list is parsed once and exposed as domain → rank', async () => {
  let calls = 0;
  const { value: ranks } = await withWarnings(async () =>
    loadTrancoRanks({
      readList: async () => {
        calls++;
        return '1,google.com\n9,stackoverflow.com\n';
      },
    }),
  );
  assert.equal(calls, 1);
  assert.equal(ranks.size, 2);
  assert.equal(ranks.get('stackoverflow.com'), 9);
});

test('a failed download degrades to an empty map with a warning', async () => {
  const { value: ranks, warnings } = await withWarnings(() =>
    loadTrancoRanks({
      readList: async () => {
        throw new Error('offline');
      },
    }),
  );
  assert.ok(ranks instanceof Map);
  assert.equal(ranks.size, 0, 'the build continues with cards that carry no rank');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /without rankSource/);
  assert.match(warnings[0], /offline/);
});

test('an empty or unusable list is treated as unavailable, not as "no matches"', async () => {
  for (const csv of ['', 'not,a,list\n', ' , \n']) {
    const { value: ranks, warnings } = await withWarnings(() =>
      loadTrancoRanks({ readList: async () => csv }),
    );
    assert.equal(ranks.size, 0);
    assert.equal(warnings.length, 1, `expected a warning for ${JSON.stringify(csv)}`);
  }
});

test('the detail payload carries the rank the card carries', () => {
  const withRank = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, 42);
  assert.equal(withRank.rankSource, 42);
  const keys = Object.keys(withRank);
  assert.equal(keys.indexOf('rankSource'), keys.indexOf('lang') + 1, 'rank sits after lang');
  assert.equal(keys.indexOf('rankSource') + 1, keys.indexOf('scannedAt'));

  // No rank passed (the on-demand builder has no list), or a junk rank:
  // the key is absent, and the rest of the payload is untouched.
  const withoutRank = buildDetail(snapshot(), 'acme.test');
  assert.equal('rankSource' in withoutRank, false);
  assert.deepEqual(
    Object.keys(withoutRank),
    Object.keys(withRank).filter((k) => k !== 'rankSource'),
  );
  assert.equal('rankSource' in buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, 0), false);
  assert.equal(
    'rankSource' in buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, -5),
    false,
  );
});

test('the build joins the rank into cards, never into the search index', () => {
  const fetchData = readFileSync(new URL('../apps/web/scripts/fetch-data.mjs', import.meta.url), 'utf8');
  assert.ok(fetchData.includes('loadTrancoRanks()'), 'fetch-data.mjs must load the list');
  assert.ok(fetchData.includes('attachRank(card, ranks'), 'fetch-data.mjs must attach the rank to cards');
  assert.ok(fetchData.includes('rankOf(ranks, domainOf(s))'), 'fetch-data.mjs must pass the rank to the detail payload');
  // The search index has a byte budget and a determinism guard; rank has no
  // consumer on the search page, so it stays out of the contract (decision).
  const contract = readFileSync(new URL('../apps/web/scripts/search-index-contract.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(contract, /rankSource/, 'the search index must not grow a rank field');
});

test('the release workflow backfills D1 ranks after the sync, loudly', () => {
  const yml = readFileSync(new URL('../.github/workflows/sync-site.yml', import.meta.url), 'utf8');
  const sync = yml.indexOf('- name: Sync D1 from the same data checkout');
  const backfill = yml.indexOf('- name: Backfill Tranco ranks');
  assert.ok(sync >= 0 && backfill > sync, 'the backfill step must run after the D1 sync');
  const step = yml.slice(backfill, backfill + 900);
  assert.ok(step.includes('node scripts/backfill-tranco-ranks.mjs --write'));
  assert.ok(step.includes('CLOUDFLARE_API_TOKEN: ${{ secrets.CF_API_TOKEN }}'));
  assert.ok(step.includes('CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CF_ACCOUNT_ID }}'));
  assert.ok(step.includes('tee -a "$GITHUB_STEP_SUMMARY"'), 'the step output must reach the summary');
  assert.ok(step.includes('pipefail'), 'a failed backfill must fail the step');
});
