// scripts/search-ui.test.mjs — the search page's filter/sort/empty-state
// behaviour. The page renders chrome only (prerendered) and does its real
// work in one inline script, so the script is executed in a VM with a fake
// DOM and a fake index — the same technique as category-ui.test.mjs, but
// with the shard loader mocked out.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { SEARCH_TITLE_MAX } from '../apps/web/scripts/search-index-contract.mjs';

const source = readFileSync(new URL('../apps/web/src/pages/[...locale]/search.astro', import.meta.url), 'utf8');
const script = [...source.matchAll(/<script is:inline>([\s\S]*?)<\/script>/g)]
  .map(([, code]) => code).find((code) => code.includes('function computeMatches(q)'));
assert.ok(script);

const THRESHOLDS = [
  { min: 75, grade: 'A' },
  { min: 60, grade: 'B' },
  { min: 42, grade: 'C' },
  { min: 25, grade: 'D' },
  { min: 0, grade: 'F' },
];

/* Fixture: five of the six sites match the query "ai" — two at a word
   boundary (ai.example, ai-zine.example) and three inside a word
   (mail, retailrocket, plain), which is exactly the noise the relevance
   tier has to push down. */
const AI_ENTRIES = [
  { d: 'ai.example', s: 90, t: 'AI tools hub', c: 'ai-tools' },
  { d: 'mail.example', s: 88, t: 'Mail service' },
  { d: 'retailrocket.example', s: 85, t: 'Retail rocket deals' },
  { d: 'plain.example', s: 70, t: 'Plain page' },
  { d: 'ai-zine.example', s: 40, t: 'Zine about AI' },
  { d: 'news.example', s: 30, t: 'News site', c: 'news' },
];

/* 120 matches for "x": 60 grade A (score 90), 60 grade F (score 10) —
   enough to page past the first page before a filter resets it. */
const MANY = Array.from({ length: 120 }, (_, i) => ({
  d: `x-${i}.example`,
  s: i < 60 ? 90 : 10,
  t: `X site ${i}`,
}));

function makeButton(attrs) {
  const handlers = {};
  return {
    attrs,
    handlers,
    hidden: false,
    disabled: false,
    textContent: '',
    classList: { toggle() {}, add() {}, remove() {} },
    getAttribute(n) { return n in attrs ? attrs[n] : null; },
    setAttribute(n, v) { attrs[n] = String(v); },
    addEventListener(t, fn) { handlers[t] = fn; },
    click() { handlers.click?.(); },
  };
}

function makeCard() {
  const q = {};
  const stub = (sel) => {
    q[sel] ??= {
      textContent: '',
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      removeAttribute() {},
      remove() {},
      querySelector: () => null,
    };
    return q[sel];
  };
  const attrs = {};
  return {
    attrs,
    style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(n, v) { attrs[n] = String(v); },
    getAttribute(n) { return n in attrs ? attrs[n] : null; },
    removeAttribute(n) { delete attrs[n]; },
    querySelector: stub,
  };
}

function makeElement(attrs = {}) {
  const el = makeButton(attrs);
  el.querySelector = () => null;
  return el;
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

/** Run the page script against a fake DOM + fake shard loader. */
async function run({ search = '', entries = AI_ENTRIES, missing = [] } = {}) {
  const sorted = [...entries].sort((a, b) => b.s - a.s || (a.d < b.d ? -1 : 1));
  const top = sorted.slice(0, 2);
  const manifest = {
    v: 1,
    entries: sorted.length,
    top: { file: 'search-index-top.json', count: top.length, raw: 0, wire: 0 },
    shards: [{ id: 'a', file: 'search-index/a.json', count: sorted.length, raw: 0, wire: 0 }],
  };
  const calls = [];
  const replaced = [];
  const fetch = (url) => {
    const u = String(url);
    calls.push(u);
    /* a URL listed in `missing` answers 404 — the payload was never
       published (or was dropped by the build), not a network hiccup */
    if (missing.some((m) => u.includes(m))) {
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')) });
    }
    let body = [];
    if (u.includes('search-index-manifest.json')) body = manifest;
    else if (u.includes('search-index-top')) body = top;
    else if (u.includes('search-index.json')) body = sorted; /* the legacy whole-catalog file */
    else if (u.includes('search-index/')) body = sorted;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };

  const gridAttrs = {
    'data-page-size': '50',
    'data-report-base': '/site/',
    'data-grade-vars': '{}',
    'data-grade-thresholds': JSON.stringify(THRESHOLDS),
    'data-cat-names': '{"ai-tools":"AI tools","news":"News"}',
  };
  const grid = {
    attrs: gridAttrs,
    cards: [],
    hidden: false,
    getAttribute(n) { return n in gridAttrs ? gridAttrs[n] : null; },
    appendChild(card) { grid.cards.push(card); },
  };
  Object.defineProperty(grid, 'innerHTML', {
    set(v) { if (v === '') grid.cards = []; },
    get() { return ''; },
  });

  const count = makeElement({
    'data-count-template': '{n} sites',
    'data-count-filtered': '{n} of {m} sites',
  });
  const emptyMsg = { textContent: '' };
  const emptyCta = { textContent: 'Submit domain' };
  const empty = makeElement({ 'data-tpl-noresults': 'No results for “{q}”' });
  empty.querySelector = (sel) => (sel === '[data-empty-msg]' ? emptyMsg : sel === '[data-empty-cta]' ? emptyCta : null);

  const moreBtn = makeButton({});
  const moreStatus = { textContent: '', classList: { toggle() {} } };
  const moreWrap = makeElement({
    'data-msg-loading': 'Loading…',
    'data-msg-error': 'Retry.',
    'data-tpl-progress': 'Showing {n} of {t}',
    'data-tpl-done': 'All {n} shown',
  });
  moreWrap.hidden = true;
  moreWrap.querySelector = (sel) => (sel === '[data-more]' ? moreBtn : sel === '[data-more-status]' ? moreStatus : null);

  const live = { textContent: '' };
  const input = makeElement({});
  const form = makeElement({});
  const clearBtn = makeButton({ 'data-clear-filters': '' });
  const gradeBtns = ['A', 'B', 'C', 'D', 'F'].map((g) =>
    makeButton({ 'data-filter': 'grade', 'data-value': g, 'aria-pressed': 'false' }));
  const sortBtns = ['relevance', 'score', 'az'].map((s) =>
    makeButton({ 'data-sort': s, 'aria-pressed': s === 'relevance' ? 'true' : 'false' }));
  const headerInputs = [makeElement({}), makeElement({})];
  const nodes = {
    '[data-grid]': grid,
    '[data-card-tpl]': { content: { firstElementChild: { cloneNode: () => makeCard() } } },
    '[data-empty]': empty,
    '[data-count]': count,
    '[data-count-live]': live,
    '[data-more-wrap]': moreWrap,
    '[data-clear-filters]': clearBtn,
    '[data-scan]': null,
  };
  const document = {
    querySelector: (sel) => nodes[sel] ?? null,
    querySelectorAll: (sel) => {
      if (sel === '[data-filter]') return gradeBtns;
      if (sel === '[data-sort]') return sortBtns;
      if (sel === '.nav-search input, .drawer-search input') return headerInputs;
      return [];
    },
    getElementById: (id) => (id === 'search-input' ? input : id === 'search-form' ? form : null),
  };

  const location = { search, href: `https://afr.im/search${search}` };
  runInNewContext(script, {
    document,
    fetch,
    history: { replaceState(_s, _t, url) { replaced.push(String(url)); } },
    location,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
    window: {},
  });
  await flush();
  await flush();

  return {
    calls,
    replaced,
    grid,
    count,
    empty,
    emptyMsg,
    moreBtn,
    moreWrap,
    input,
    headerInputs,
    gradeBtns,
    sortBtns,
    clearBtn,
    cards: () => grid.cards.map((c) => c.getAttribute('href')),
    grades: () => grid.cards.map((c) => c.getAttribute('data-site-grade')),
  };
}

test('static markup: grade filter, sorter, URL-synced count and a non-dead-end empty state', () => {
  assert.match(source, /data-filter="grade"/);
  assert.match(source, /<Sorter options=\{sortOptions\} active="relevance"/);
  assert.match(source, /data-clear-filters/);
  assert.match(source, /data-count-filtered=\{filteredCountTpl\}/);
  assert.match(source, /data-tpl-noresults=\{noResultsTpl\}/);
  assert.match(source, /data-empty-msg/);
  assert.match(source, /data-empty-cta/);
  assert.match(source, /popularCats/);
  assert.match(source, /href=\{href\(`\/c\/\$\{c\.slug\}`\)\}/, 'empty state links the popular categories');
  assert.match(source, /\.nav-search input, \.drawer-search input/, 'header search box is synced');
  assert.match(source, /function atWordBoundary/, 'word-boundary relevance tier ships');

  // the strategy chip explains itself on every browse surface
  const card = readFileSync(new URL('../apps/web/src/components/home/DomainCard.astro', import.meta.url), 'utf8');
  const leaderboard = readFileSync(new URL('../apps/web/src/components/home/Leaderboard.astro', import.meta.url), 'utf8');
  assert.match(card, /data-chip="strat" title=/);
  assert.match(leaderboard, /lb-strategy chip" title=/);

  // search card titles need headroom for DomainCard's two-line clamp
  assert.ok(SEARCH_TITLE_MAX >= 40, `SEARCH_TITLE_MAX=${SEARCH_TITLE_MAX} must fill two card lines`);
});

test('a query orders boundary hits first; ?sort=score and ?sort=az override it', async () => {
  const relevance = await run({ search: '?q=ai' });
  assert.deepEqual(relevance.cards(), [
    '/site/ai.example', // boundary
    '/site/ai-zine.example', // boundary
    '/site/mail.example', // inside a word
    '/site/retailrocket.example',
    '/site/plain.example',
  ]);
  assert.equal(relevance.count.textContent, '5 sites');

  const byScore = await run({ search: '?q=ai&sort=score' });
  assert.deepEqual(byScore.cards(), [
    '/site/ai.example',
    '/site/mail.example',
    '/site/retailrocket.example',
    '/site/plain.example',
    '/site/ai-zine.example',
  ]);

  const aToZ = await run({ search: '?q=ai&sort=az' });
  assert.deepEqual(aToZ.cards(), [
    '/site/ai-zine.example',
    '/site/ai.example',
    '/site/mail.example',
    '/site/plain.example',
    '/site/retailrocket.example',
  ]);
});

test('?grade= narrows the full hit set and reports "n of m"', async () => {
  const page = await run({ search: '?q=ai&grade=A' });
  assert.deepEqual(page.cards(), ['/site/ai.example', '/site/mail.example', '/site/retailrocket.example']);
  assert.deepEqual(page.grades(), ['A', 'A', 'A']);
  assert.equal(page.count.textContent, '3 of 5 sites');
  // grade A forces the whole catalog, not just the leaderboard slice
  assert.ok(page.calls.some((u) => u.includes('/data/search-index/a.json')));
  assert.equal(page.gradeBtns[0].getAttribute('aria-pressed'), 'true');
});

test('a filter change resets pagination to one page and syncs the URL', async () => {
  const page = await run({ search: '?q=x', entries: MANY });
  assert.equal(page.cards().length, 50);
  page.moreBtn.click();
  page.moreBtn.click();
  assert.equal(page.cards().length, 120);

  page.gradeBtns[4].click(); // grade F
  assert.equal(page.cards().length, 50, 'filtering restarts the list at one page');
  assert.equal(page.count.textContent, '60 of 120 sites');
  assert.equal(page.gradeBtns[4].getAttribute('aria-pressed'), 'true');
  assert.equal(page.clearBtn.hidden, false);
  assert.ok(page.replaced.some((u) => u.includes('grade=F')), page.replaced.join(' | '));

  page.sortBtns[1].click(); // score
  assert.ok(page.replaced.at(-1).includes('sort=score'));
  page.sortBtns[0].click(); // relevance is the default — no parameter
  assert.ok(!page.replaced.at(-1).includes('sort='), page.replaced.at(-1));

  page.clearBtn.click();
  assert.equal(page.cards().length, 50);
  assert.equal(page.clearBtn.hidden, true);
  assert.ok(!page.replaced.at(-1).includes('grade='), page.replaced.at(-1));
});

test('a grade filter on the browse list pulls the whole catalog, not the top slice', async () => {
  const page = await run({ search: '?grade=F', entries: MANY });
  assert.ok(page.calls.some((u) => u.includes('/data/search-index/a.json')), 'filter needs every rated site');
  assert.equal(page.cards().length, 50);
  assert.equal(page.count.textContent, '60 of 120 sites');
  assert.equal(page.gradeBtns[4].getAttribute('aria-pressed'), 'true');
});

test('the plain browse case still loads only the leaderboard slice', async () => {
  const page = await run({ search: '' });
  assert.ok(page.calls.some((u) => u.includes('search-index-top.json')));
  assert.ok(!page.calls.some((u) => u.includes('/data/search-index/a.json')), 'no shard download for browse');
  assert.equal(page.cards().length, 2);
  assert.equal(page.count.hidden, true, 'browse count stays silent');
});

test('the browse case survives a missing manifest: legacy file first', async () => {
  /* a deploy that published shards but whose manifest is unreachable —
     the page must still find the whole catalog in the legacy file */
  const page = await run({ missing: ['search-index-manifest.json'] });
  assert.ok(page.calls.some((u) => u.includes('search-index.json')), 'legacy fallback is attempted');
  assert.equal(page.cards().length, AI_ENTRIES.length, 'the legacy file is the whole catalog');
  assert.equal(page.moreWrap.hidden, true, 'no retry/dead-end surfaced');
});

test('the browse case survives a missing manifest AND a dropped legacy file', async () => {
  /* the legacy single file is deleted once the catalog outgrows its
     budget — the leaderboard slice still ships, so the browse case must
     render instead of dead-ending on a retry loop */
  const page = await run({ missing: ['search-index-manifest.json', 'search-index.json'] });
  assert.ok(page.calls.some((u) => u.includes('search-index-top.json')), 'the slice is the last stop');
  assert.equal(page.cards().length, 2, 'the browse case renders the leaderboard slice');
  assert.equal(page.moreWrap.hidden, true, 'no retry/dead-end surfaced');
});

test('an unusable ?grade= is ignored instead of filtering the list to zero', async () => {
  const page = await run({ search: '?q=ai&grade=Z' });
  assert.equal(page.cards().length, 5);
  assert.equal(page.count.textContent, '5 sites');
});

test('zero hits echo the query in the empty state and sync the header box', async () => {
  const page = await run({ search: '?q=ZZ%20nope' });
  assert.equal(page.empty.hidden, false);
  assert.equal(page.emptyMsg.textContent, 'No results for “ZZ nope”');
  assert.equal(page.count.textContent, '0 sites');
  assert.equal(page.grid.hidden, true);
  assert.equal(page.headerInputs[0].value, 'ZZ nope');
  assert.equal(page.headerInputs[1].value, 'ZZ nope');
  assert.equal(page.input.value, 'ZZ nope');
});

test('the query is highlighted inside every result title', async () => {
  const entries = [
    { d: 'ai.example', s: 90, t: 'AI tools hub', c: 'ai-tools' },
    { d: 'zine.example', s: 70, t: 'Zine about AI agents' },
    { d: 'mail.example', s: 60, t: 'Mail for AI' },
  ];
  const page = await run({ search: '?q=ai', entries });
  const titleOf = (href) => page.grid.cards
    .find((c) => c.getAttribute('href') === href)
    .querySelector('.card-title').innerHTML;

  /* case-insensitive match, marked in place */
  assert.equal(titleOf('/site/ai.example'), '<mark>AI</mark> tools hub');
  assert.equal(titleOf('/site/zine.example'), 'Zine about <mark>AI</mark> agents');
  /* every occurrence is marked, not just the first */
  const multi = await run({ search: '?q=ai', entries: [{ d: 'm.example', s: 90, t: 'AI for AI agents' }] });
  assert.equal(
    multi.grid.cards[0].querySelector('.card-title').innerHTML,
    '<mark>AI</mark> for <mark>AI</mark> agents',
  );
  /* the domain hit keeps working while the title is marked — including
     the in-word occurrence inside "mail", which the matcher also hit */
  assert.equal(titleOf('/site/mail.example'), 'M<mark>ai</mark>l for <mark>AI</mark>');
});

test('titles are escaped before markup: a hostile title can never inject HTML', async () => {
  const hostile = '<img src=x onerror=alert(1)> AI news';
  const page = await run({
    search: '?q=ai',
    entries: [{ d: 'evil.example', s: 90, t: hostile }],
  });
  const html = page.grid.cards[0].querySelector('.card-title').innerHTML;
  assert.ok(!html.includes('<img'), 'raw markup must never reach innerHTML');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the title stays visible as text');
  assert.equal(html, '&lt;img src=x onerror=alert(1)&gt; <mark>AI</mark> news');

  /* without a query nothing is marked, but the escaping still applies */
  const browse = await run({ search: '', entries: [{ d: 'evil.example', s: 90, t: '<b>bold</b> title' }] });
  const plain = browse.grid.cards[0].querySelector('.card-title').innerHTML;
  assert.equal(plain, '&lt;b&gt;bold&lt;/b&gt; title');
  assert.ok(!plain.includes('<mark>'));
});

test('search ships a query highlighter and search cards share DomainCard clamp', () => {
  assert.match(source, /function highlightTitle/, 'the highlighter must ship');
  assert.match(source, /title\.innerHTML = highlightTitle\(/, 'titles render through the escaped highlighter');
  /* Cross-page consistency (review P2): search clones the very same
     DomainCard template home uses, so the title clamp is the shared
     two-line rule — no separate one-line truncation can exist. */
  const card = readFileSync(new URL('../apps/web/src/components/home/DomainCard.astro', import.meta.url), 'utf8');
  assert.match(card, /-webkit-line-clamp:\s*2/, 'DomainCard clamps titles to two lines everywhere');
  assert.match(source, /DomainCard site=\{tplSite\}/, 'search renders the shared DomainCard template');
  /* the compact index carries no strategy tag — the chip is dropped rather
     than faked (index structure stays untouched) */
  assert.match(source, /the compact index carries no strategy tag/);
});
