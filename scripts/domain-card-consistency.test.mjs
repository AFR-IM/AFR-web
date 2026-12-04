// scripts/domain-card-consistency.test.mjs — DomainCard is the card contract.
//
// Three renderers emit "the same card":
//   1. src/components/home/DomainCard.astro  (server: home / category first
//      50 / search inert template)
//   2. c/[slug].astro inline buildCard        (filter/sort/load-more cards)
//   3. search.astro inline buildCard          (every search card — the grid
//      ships empty, so the whole result list is runtime-built)
// This test pins the shared contract (root data-* set, chips incl. the
// "other" guard and the strategy tooltip, GradeRing aria, title handling,
// rank/lang normalization) and pins the differences that come from the
// FROZEN search-index contract (SEARCH_ENTRY_KEYS = d/s/c/t — no rank,
// scanned, tags, lang or strategy) as contract-inherent, not as drift.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  SEARCH_ENTRY_KEYS,
  SEARCH_TITLE_MAX,
  buildSearchEntry,
} from '../apps/web/scripts/search-index-contract.mjs';
import { normalizeLang } from '../apps/web/src/utils/lang.ts';

const cardSrc = readFileSync(new URL('../apps/web/src/components/home/DomainCard.astro', import.meta.url), 'utf8');
const ringSrc = readFileSync(new URL('../apps/web/src/components/grade/GradeRing.astro', import.meta.url), 'utf8');
const catSrc = readFileSync(new URL('../apps/web/src/pages/[...locale]/c/[slug].astro', import.meta.url), 'utf8');
const searchSrc = readFileSync(new URL('../apps/web/src/pages/[...locale]/search.astro', import.meta.url), 'utf8');

const catScript = catSrc.match(/<script is:inline>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(catScript, 'category page inline script');
const searchScript = [...searchSrc.matchAll(/<script is:inline>([\s\S]*?)<\/script>/g)]
  .map(([, code]) => code).find((code) => code.includes('function computeMatches(q)'));
assert.ok(searchScript, 'search page inline script');

/** The eight root data-* attributes every card renderer must emit. */
const ROOT_DATA_KEYS = ['site-grade', 'score', 'rank', 'scanned', 'cat', 'tags', 'lang', 'search'];

/** data-* setAttribute names inside one buildCard function body. */
function setDataKeys(body) {
  return [...body.matchAll(/setAttribute\('data-([a-z-]+)'/g)].map(([, k]) => k).sort();
}

/** Extract `function buildCard(...) { … }` by brace matching. */
function buildCardBody(script) {
  const at = script.indexOf('function buildCard(');
  assert.notEqual(at, -1, 'buildCard is defined');
  let depth = 0;
  let end = -1;
  for (let i = script.indexOf('{', at); i < script.length; i++) {
    if (script[i] === '{') depth++;
    else if (script[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  assert.notEqual(end, -1, 'buildCard body closes');
  return script.slice(at, end + 1);
}

const catBody = buildCardBody(catScript);
const searchBody = buildCardBody(searchScript);

test('all three renderers emit the same root data-* attribute set', () => {
  // 1. the server component (markup, not the doc comment)
  const markupAt = cardSrc.indexOf('<a\n');
  assert.notEqual(markupAt, -1, 'DomainCard anchor markup found');
  const markup = cardSrc.slice(markupAt);
  const cardKeys = [...new Set([...markup.matchAll(/\sdata-([a-z-]+)=/g)].map(([, k]) => k))].sort();
  assert.deepEqual(cardKeys, [...ROOT_DATA_KEYS, 'chip'].sort(),
    'DomainCard anchor carries the eight data-* keys plus the chip markers');

  // 2/3. the two JS renderers — same eight, plus data-chip (chip marker)
  // and data-grade (the GradeRing the template clone already carries).
  assert.deepEqual(setDataKeys(catBody), [...ROOT_DATA_KEYS, 'chip', 'grade'].sort());
  assert.deepEqual(setDataKeys(searchBody), [...ROOT_DATA_KEYS, 'chip', 'grade'].sort());

  for (const key of ROOT_DATA_KEYS) {
    assert.match(cardSrc, new RegExp(`data-${key}=`), `DomainCard sets data-${key}`);
  }
});

test('rank: rankSource everywhere the index carries it; search stays contract-empty', () => {
  // DomainCard + category index both read the real Tranco rank.
  assert.match(cardSrc, /data-rank=\{site\.rankSource \?\? ''\}/);
  assert.ok(catBody.includes("setAttribute('data-rank', s.rankSource == null ? '' : String(s.rankSource))"));
  assert.match(catSrc, /rankSource/, 'the serialized category index carries rankSource');

  // The search index has no rank field at all (contract frozen), so an empty
  // data-rank is correct — not a hardcoded bug.
  assert.deepEqual([...SEARCH_ENTRY_KEYS].sort(), ['c', 'd', 's', 't'],
    'search index keys: no rank/scanned/tags/lang/strategy field exists');
  assert.ok(searchBody.includes("setAttribute('data-rank', '')"));
  assert.ok(searchBody.includes("setAttribute('data-scanned', '')"));
  assert.ok(searchBody.includes("setAttribute('data-tags', '')"));
  assert.ok(searchBody.includes("setAttribute('data-lang', '')"));
});

test('data-lang is the normalized code on every surface', () => {
  // DomainCard normalizes (raw corpus carries en-US / eng / jp …), the
  // category index normalizes, the JS renderers copy what they were given.
  assert.match(cardSrc, /data-lang=\{normalizeLang\(site\.lang\)\}/);
  assert.match(cardSrc, /import \{ normalizeLang \} from '\.\.\/\.\.\/utils\/lang\.ts'/);
  assert.match(catSrc, /lang: normalizeLang\(lang\)/, 'category index normalizes lang');
  assert.ok(catBody.includes("setAttribute('data-lang', s.lang || '')"));
  assert.ok(searchBody.includes("setAttribute('data-lang', '')"), 'index carries no lang — contract-empty');
});

test('chips: "other" never renders, the strategy chip matches the server byte for byte', () => {
  // server guard
  assert.match(cardSrc, /site\.category !== 'other'/);
  // both JS renderers guard the same way and drop the chip otherwise
  assert.ok(catBody.includes("cat !== 'other'") && catBody.includes('catChip.remove()'));
  assert.ok(searchBody.includes("c !== 'other'") && searchBody.includes('catChip.remove()'));

  // strategy chip: text = strategyDisplayLabel (label · gloss) on the server;
  // the category page serializes the SAME function so runtime cards do not
  // read as a shorter chip (zh pages would otherwise lose the gloss).
  assert.match(cardSrc, /strategyDisplayLabel\(L, site\.strategyTag\)/);
  assert.match(catSrc, /\[k, strategyDisplayLabel\(L, k\)\]/,
    'category data-strategies serializes the display label, not the bare label');
  assert.ok(catBody.includes('stratChip.textContent = strat'));

  // tooltip: DomainCard passes the localized desc as `title`; the category
  // renderer must re-point the cloned template tooltip at this site's tag.
  assert.match(cardSrc, /data-chip="strat" title=/);
  assert.match(catSrc, /data-strategy-descs=\{strategyDescs\}/);
  assert.ok(catBody.includes("stratChip.setAttribute('title', stratDesc)"));
  assert.ok(catBody.includes("stratChip.removeAttribute('title')"));

  // the chip exists only when its label does (all three agree)
  assert.match(cardSrc, /\{strategy && <span class="chip" data-chip="strat"/);
  assert.ok(catBody.includes('else stratChip.remove()'));

  // search: the compact index carries no strategy tag — one chip is the
  // contract-inherent truth, not drift (no index growth allowed).
  assert.ok(searchBody.includes('stratChip.remove()'));
});

test('title: rendered verbatim by the card; only the search INDEX truncates', () => {
  // server + category runtime print the full title (the two-line CSS clamp
  // does the visual cut); neither truncates in JS.
  assert.match(cardSrc, /<span class="card-title">\{site\.title\}<\/span>/);
  assert.ok(!/truncate|\.slice\(/.test(cardSrc), 'DomainCard does not cut titles');
  assert.ok(catBody.includes('title.textContent = s.title'));
  assert.ok(!/truncate|\.slice\(/.test(catBody), 'category buildCard does not cut titles');

  // search prints the index entry through the escaped highlighter (verbatim
  // without a query, <mark>ed with one); the 40-char boundary cut lives in
  // buildSearchEntry (headroom for the same two-line clamp).
  assert.ok(searchBody.includes('title.innerHTML = highlightTitle(t, currentQ)'));
  assert.ok(searchScript.includes('function highlightTitle'), 'the escaped highlighter ships with the page');
  assert.ok(SEARCH_TITLE_MAX >= 40, `SEARCH_TITLE_MAX=${SEARCH_TITLE_MAX} must fill two card lines`);
  const long = buildSearchEntry({ domain: 'x.io', score: 1, category: 'news', title: `A ${'long '.repeat(30)}title` });
  assert.ok(long.t.endsWith('…') && long.t.length <= SEARCH_TITLE_MAX, 'index truncates with an ellipsis');
});

test('GradeRing: identical aria-label format and ring state on every surface', () => {
  assert.match(ringSrc, /aria-label=\{`Grade \$\{grade\}, score \$\{score\} of 100`\}/);
  assert.match(ringSrc, /role="img"/);
  assert.ok(catBody.includes("'Grade ' + s.grade + ', score ' + s.score + ' of 100'"));
  assert.ok(searchBody.includes("'Grade ' + g + ', score ' + s + ' of 100'"));
  // appended cards never run the count-up: drop the trigger, write the final
  // score (same text the server renders once the count-up finishes).
  assert.ok(catBody.includes("ring.removeAttribute('data-ring-count')"));
  assert.ok(searchBody.includes("ring.removeAttribute('data-ring-count')"));
});

test('href: same report base, locale prefix stays a page-level concern', () => {
  assert.match(cardSrc, /const href = pathFor\(locale, `\/site\/\$\{site\.domain\}`\)/);
  // both pages serialize the same base through pathFor — intentional wiring,
  // pinned so a future page cannot silently point cards at another prefix.
  assert.match(catSrc, /data-report-base=\{href\('\/site\/'\)\}/);
  assert.match(searchSrc, /data-report-base=\{href\('\/site\/'\)\}/);
});

/* ------------------------------------------------------------------ *
 * VM runs: execute both inline scripts against a fake DOM that models
 * the inert DomainCard template, then compare the emitted cards.      *
 * ------------------------------------------------------------------ */

function makeChip(text, title) {
  const chip = {
    className: '', textContent: text ?? '', removed: false, attrs: {},
    setAttribute(n, v) { this.attrs[n] = String(v); },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
    removeAttribute(n) { delete this.attrs[n]; },
    remove() { this.removed = true; },
  };
  if (title != null) chip.attrs.title = title;
  return chip;
}

/** A card shaped like the server-rendered DomainCard the template clones. */
function makeCard({ hasCat = true, staleTooltip = 'STALE template tooltip' } = {}) {
  const style = { props: {}, setProperty(k, v) { this.props[k] = String(v); } };
  const fill = { style: { props: {}, setProperty(k, v) { this.props[k] = String(v); } } };
  const letter = { textContent: 'A' };
  const scoreText = { textContent: '0' };
  const ring = {
    attrs: { 'data-grade': 'A', 'data-ring-count': '99', 'data-animate': '1' },
    style: { props: { '--pct': '88%' }, setProperty(k, v) { this.props[k] = String(v); } },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
    removeAttribute(n) { delete this.attrs[n]; },
    querySelector(sel) {
      if (sel === '.ring-fill') return fill;
      if (sel === '.ring-letter') return letter;
      if (sel === '.ring-score') return scoreText;
      return null;
    },
  };
  Object.assign(ring, { fill, letter, scoreText });
  const children = [];
  if (hasCat) {
    const c = makeChip('Template cat');
    c.attrs['data-chip'] = 'cat';
    children.push(c);
  }
  const strat = makeChip('Template strat', staleTooltip);
  strat.attrs['data-chip'] = 'strat';
  children.push(strat);
  const chipsHost = {
    get firstChild() { return children[0] ?? null; },
    insertBefore(node) { children.unshift(node); return node; },
  };
  const domain = { textContent: 'template.example' };
  const title = { textContent: 'Template title' };
  const findChip = (kind) =>
    children.find((c) => c.attrs['data-chip'] === kind && !c.removed) ?? null;
  return {
    attrs: {}, style, removed: false,
    classList: { add() {}, toggle() {}, remove() {} },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
    removeAttribute(n) { delete this.attrs[n]; },
    querySelector(sel) {
      if (sel === '[data-grade]') return ring;
      if (sel === '.card-domain') return domain;
      if (sel === '.card-title') return title;
      if (sel === '.card-chips') return chipsHost;
      if (sel === '[data-chip="cat"]') return findChip('cat');
      if (sel === '[data-chip="strat"]') return findChip('strat');
      return null;
    },
    chip: findChip,
    ring, fill, letter, scoreText, domain, title,
  };
}

const GRADE_VARS = JSON.stringify({
  A: 'var(--grade-a)', B: 'var(--grade-b)', C: 'var(--grade-c)',
  D: 'var(--grade-d)', F: 'var(--grade-f)', Pending: 'var(--text-3)',
});
const THRESHOLDS = JSON.stringify([
  { min: 75, grade: 'A' }, { min: 60, grade: 'B' }, { min: 42, grade: 'C' },
  { min: 25, grade: 'D' }, { min: 0, grade: 'F' },
]);

/** The shared fixture: score 66 → grade B under the engine's own table, so
 *  the stored grade (category) and the derived grade (search) agree. */
const SITE = {
  domain: 'shared.example',
  title: 'Shared title that fits two lines nicely',
  score: 66,
  grade: 'B',
  strategyTag: 'AI-Closed',
  category: 'news',
  lang: 'en-US', // raw corpus spelling — must come out normalized
  rankSource: 4321,
  scannedAt: '2026-11-30T00:00:00.000Z',
  tags: ['research'],
};

/** Run the category page script; returns the cards render() appended. */
function runCategory({ sites = [SITE], gridAttrs = {}, templateHasCat = true, query = '?grade=B' } = {}) {
  // The page frontmatter serializes `lang: normalizeLang(lang)` — mirror that
  // here so the fixture enters the script the way a real category index does
  // (raw corpus spelling en-US must not survive into data-lang).
  const serialized = sites.map((s) => ({ ...s, lang: normalizeLang(s.lang) }));
  const attrs = {
    'data-page-size': '50',
    'data-category': 'news',
    'data-report-base': '/site/',
    'data-cat-name': 'News',
    'data-grade-vars': GRADE_VARS,
    'data-strategies': '{"AI-Closed":"AI-Closed · 训练开放"}',
    'data-strategy-descs': '{"AI-Closed":"DESC-AI-CLOSED"}',
    ...gridAttrs,
  };
  const grid = {
    getAttribute(n) { return n in attrs ? attrs[n] : null; },
    replaceChildren(fragment) { this.cards = fragment.cards; },
    cards: [],
  };
  const count = {
    getAttribute(n) {
      if (n === 'data-count-filtered') return '{n} of {m} sites';
      if (n === 'data-count-template') return '{n} sites';
      return null;
    },
    textContent: '',
  };
  const nodes = {
    '[data-grid]': grid,
    '[data-count]': count,
    '[data-empty]': {},
    '[data-category-index]': { textContent: JSON.stringify(serialized) },
    '[data-card-tpl]': { content: { firstElementChild: { cloneNode: () => makeCard({ hasCat: templateHasCat }) } } },
  };
  runInNewContext(catScript, {
    URL, URLSearchParams, console,
    location: { search: query, href: `https://afr.im/c/news${query}` },
    history: { replaceState() {} },
    document: {
      querySelector: (sel) => nodes[sel] ?? null,
      querySelectorAll: () => [],
      createElement: () => makeChip(null),
      createDocumentFragment: () => ({ cards: [], appendChild(c) { this.cards.push(c); } }),
    },
  });
  return grid.cards;
}

/** Run the search page script against a one-entry fake index. */
async function runSearch({ entry = { d: SITE.domain, s: SITE.score, t: SITE.title, c: 'news' } } = {}) {
  const sorted = [entry];
  const manifest = {
    v: 1, entries: 1,
    top: { file: 'search-index-top.json', count: 1, raw: 0, wire: 0 },
    shards: [{ id: 'a', file: 'search-index/a.json', count: 1, raw: 0, wire: 0 }],
  };
  const fetch = (url) => {
    const u = String(url);
    let body = [];
    if (u.includes('search-index-manifest.json')) body = manifest;
    else if (u.includes('search-index-top')) body = sorted;
    else if (u.includes('search-index/')) body = sorted;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
  const gridAttrs = {
    'data-page-size': '50',
    'data-report-base': '/site/',
    'data-grade-vars': GRADE_VARS,
    'data-grade-thresholds': THRESHOLDS,
    'data-cat-names': '{"news":"News"}',
  };
  const grid = {
    attrs: gridAttrs, cards: [], hidden: false,
    getAttribute(n) { return n in gridAttrs ? gridAttrs[n] : null; },
    appendChild(card) { grid.cards.push(card); },
  };
  Object.defineProperty(grid, 'innerHTML', {
    set(v) { if (v === '') grid.cards = []; },
    get() { return ''; },
  });
  const button = (attrs) => {
    const handlers = {};
    return {
      attrs, handlers, hidden: false, disabled: false, textContent: '',
      classList: { toggle() {}, add() {}, remove() {} },
      getAttribute(n) { return n in attrs ? attrs[n] : null; },
      setAttribute(n, v) { attrs[n] = String(v); },
      addEventListener(t, fn) { handlers[t] = fn; },
      click() { handlers.click?.(); },
    };
  };
  const element = (attrs = {}) => {
    const el = button(attrs);
    el.querySelector = () => null;
    return el;
  };
  const count = element({ 'data-count-template': '{n} sites', 'data-count-filtered': '{n} of {m} sites' });
  const empty = element({ 'data-tpl-noresults': 'No results for “{q}”' });
  const emptyMsg = { textContent: '' };
  const emptyCta = { textContent: '' };
  empty.querySelector = (sel) => (sel === '[data-empty-msg]' ? emptyMsg : sel === '[data-empty-cta]' ? emptyCta : null);
  const moreBtn = button({});
  const moreStatus = { textContent: '', classList: { toggle() {} } };
  const moreWrap = element({
    'data-msg-loading': 'Loading…', 'data-msg-error': 'Retry.',
    'data-tpl-progress': 'Showing {n} of {t}', 'data-tpl-done': 'All {n} shown',
  });
  moreWrap.hidden = true;
  moreWrap.querySelector = (sel) => (sel === '[data-more]' ? moreBtn : sel === '[data-more-status]' ? moreStatus : null);
  const live = { textContent: '' };
  const input = element({});
  const form = element({});
  const gradeBtns = ['A', 'B', 'C', 'D', 'F'].map((g) => button({ 'data-filter': 'grade', 'data-value': g, 'aria-pressed': 'false' }));
  const sortBtns = ['relevance', 'score', 'az'].map((s) => button({ 'data-sort': s, 'aria-pressed': 'false' }));
  const nodes = {
    '[data-grid]': grid,
    '[data-card-tpl]': { content: { firstElementChild: { cloneNode: () => makeCard() } } },
    '[data-empty]': empty,
    '[data-count]': count,
    '[data-count-live]': live,
    '[data-more-wrap]': moreWrap,
    '[data-scan]': null,
  };
  const document = {
    querySelector: (sel) => nodes[sel] ?? null,
    querySelectorAll: (sel) => {
      if (sel === '[data-filter]') return gradeBtns;
      if (sel === '[data-sort]') return sortBtns;
      return [];
    },
    getElementById: (id) => (id === 'search-input' ? input : id === 'search-form' ? form : null),
  };
  runInNewContext(searchScript, {
    document, fetch, URL, URLSearchParams, setTimeout, clearTimeout, console,
    location: { search: '', href: 'https://afr.im/search' },
    history: { replaceState() {} },
    window: {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return grid.cards;
}

test('category buildCard emits the DomainCard contract (attrs, ring, chips, tooltip)', () => {
  const [card] = runCategory();
  assert.equal(card.attrs.href, '/site/shared.example');
  assert.equal(card.style.props['--i'], '0');
  assert.equal(card.style.props['--g'], 'var(--grade-b)');
  assert.deepEqual(
    Object.fromEntries(ROOT_DATA_KEYS.map((k) => [k, card.attrs[`data-${k}`]])),
    {
      'site-grade': 'B',
      score: '66',
      rank: '4321', // real Tranco rank, same source DomainCard reads
      scanned: SITE.scannedAt,
      cat: 'news',
      tags: 'research',
      lang: 'en-us', // normalized: raw en-US must not leak into data-lang
      'search': 'shared.example shared title that fits two lines nicely research',
    },
  );
  // GradeRing: same aria, same pct, count-up stripped, final score written
  assert.equal(card.ring.attrs['data-grade'], 'B');
  assert.equal(card.ring.attrs['aria-label'], 'Grade B, score 66 of 100');
  assert.equal(card.ring.style.props['--pct'], '66%');
  assert.equal(card.ring.attrs['data-ring-count'], undefined);
  assert.equal(card.ring.attrs['data-animate'], undefined);
  assert.equal(card.ring.fill.style.props['--sweep'], '66%');
  assert.equal(card.ring.letter.textContent, 'B');
  assert.equal(card.ring.scoreText.textContent, '66');
  assert.equal(card.domain.textContent, 'shared.example');
  assert.equal(card.title.textContent, SITE.title, 'title printed verbatim');
  // chips: localized category name + the FULL display label and its tooltip
  // (not the template site's stale tooltip)
  assert.equal(card.chip('cat').textContent, 'News');
  assert.equal(card.chip('strat').textContent, 'AI-Closed · 训练开放');
  assert.equal(card.chip('strat').attrs.title, 'DESC-AI-CLOSED');
});

test('category buildCard chip edge cases: create path, "other" drop, no-desc tooltip', () => {
  // template came from an "other" site (no cat chip) → the chip is created
  const [created] = runCategory({ templateHasCat: false });
  assert.equal(created.chip('cat').textContent, 'News');
  assert.equal(created.chip('cat').attrs['data-chip'], 'cat');

  // an uncategorized site never gets a chip (DomainCard's guard)
  const [other] = runCategory({ sites: [{ ...SITE, category: 'other' }] });
  assert.equal(other.chip('cat'), null);
  assert.equal(other.attrs['data-cat'], 'other', 'data-cat keeps filtering');

  // a strategy without tooltip copy drops the title attribute entirely
  const [noTooltip] = runCategory({ gridAttrs: { 'data-strategy-descs': '{}' } });
  assert.equal(noTooltip.chip('strat').textContent, 'AI-Closed · 训练开放');
  assert.equal(noTooltip.chip('strat').attrs.title, undefined);
});

test('search buildCard matches the shared contract; extras are index-contract-empty', async () => {
  const [card] = await runSearch();
  assert.equal(card.attrs.href, '/site/shared.example');
  assert.equal(card.style.props['--g'], 'var(--grade-b)');
  // shared fields — identical to the category card
  assert.equal(card.attrs['data-site-grade'], 'B'); // derived from score, engine table
  assert.equal(card.attrs['data-score'], '66');
  assert.equal(card.attrs['data-cat'], 'news');
  assert.equal(card.ring.attrs['aria-label'], 'Grade B, score 66 of 100');
  assert.equal(card.ring.style.props['--pct'], '66%');
  assert.equal(card.ring.letter.textContent, 'B');
  assert.equal(card.ring.scoreText.textContent, '66');
  assert.equal(card.domain.textContent, 'shared.example');
  assert.equal(card.title.innerHTML, SITE.title, 'index title printed verbatim (escaped, unmarked without a query)');
  assert.equal(card.chip('cat').textContent, 'News');
  // contract-empty: the compact index carries none of these fields
  assert.equal(card.attrs['data-rank'], '');
  assert.equal(card.attrs['data-scanned'], '');
  assert.equal(card.attrs['data-tags'], '');
  assert.equal(card.attrs['data-lang'], '');
  assert.equal(card.attrs['data-search'], 'shared.example shared title that fits two lines nicely',
    'no tags in the index — the blob is domain + title only');
  // no strategy source in the index → one chip is the truth
  assert.equal(card.chip('strat'), null);
});

test('cross-renderer parity: category card and search card agree on every shared field', async () => {
  const [cat] = runCategory();
  const [search] = await runSearch();
  for (const key of ['href', 'data-site-grade', 'data-score', 'data-cat']) {
    assert.equal(cat.attrs[key], search.attrs[key], key);
  }
  for (const key of ['--i', '--g']) {
    assert.equal(cat.style.props[key], search.style.props[key], key);
  }
  assert.equal(cat.ring.attrs['aria-label'], search.ring.attrs['aria-label']);
  assert.equal(cat.ring.style.props['--pct'], search.ring.style.props['--pct']);
  assert.equal(cat.ring.letter.textContent, search.ring.letter.textContent);
  assert.equal(cat.ring.scoreText.textContent, search.ring.scoreText.textContent);
  assert.equal(cat.chip('cat').textContent, search.chip('cat').textContent);
  assert.equal(cat.title.textContent, search.title.innerHTML,
    'same title on both surfaces — the search card only escapes it');
});
