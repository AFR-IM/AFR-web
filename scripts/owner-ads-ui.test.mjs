// Run the Astro panel's real browser script against a local fake DOM and API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = (path) => readFileSync(new URL(`../apps/web/src/${path}`, import.meta.url), 'utf8');
const source = read('components/detail/OwnerAds.astro');
const markup = source.split('---')[2].split('<style>')[0];
const script = stripTypeScriptTypes(source.match(/<script>([\s\S]*?)<\/script>/)[1]);
const translations = source.match(/const copy = \{[\s\S]*?\n\};/)[0];
const API = '/api/v1/ads';
const DOMAIN = 'example.com';
const TOKEN = 'test-owner-token';
const TOKEN_KEY = `afr-owner-mail-${DOMAIN}`;
const DRAFT_KEY = `afr-owner-ads-application-${DOMAIN}`;
const ORDER_KEY = `afr-owner-ads-order-${DOMAIN}`;
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const ORDER_ID = `ad-${REQUEST_ID}`;
const CHECKOUT_URL = 'https://aipay.im/checkout/example';
const NOW = Date.parse('2026-11-26T11:00:00.000Z');
const ACTIVE_OFFERS = { salesOpen: true, items: [
  { slot: 'category-top', amount: 49, term_days: 30, capacity: 3, available: 1 },
  { slot: 'search-top', amount: 99, term_days: 30, capacity: 1, available: 1 },
  { slot: 'home-supporter', amount: 199, term_days: 30, capacity: 8, available: 1 },
  { slot: 'report-sponsor', amount: 999, term_days: 360, capacity: 1, available: 1 },
] };
const OWNER = { [TOKEN_KEY]: TOKEN };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const makeOrder = (patch = {}) => ({ order: {
  orderId: ORDER_ID, adId: 1, domain: DOMAIN, reference: 'test-reference', checkoutUrl: CHECKOUT_URL,
  amount: '49', asset: 'USDC', chainKey: 'base', termDays: 30,
  expiresAt: '2026-11-26T11:15:00.000Z', status: 'pending', paid: false,
  startsAt: null, endsAt: null, reviewNote: null, ...patch,
} });

function element(attrs = '') {
  const node = new EventTarget();
  return Object.assign(node, {
    hidden: /\shidden(?:\s|>)/.test(attrs),
    disabled: /\sdisabled(?:\s|>)/.test(attrs),
    value: '',
    textContent: '',
    className: '',
    type: '',
    children: [],
    focus() {},
    removeAttribute(name) { delete this[name]; },
    setAttribute(name, value) { this[name] = String(value); },
    getAttribute(name) { return this[name] ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...nodes) { this.children = nodes; },
  });
}

function setup({ serve, storage = OWNER, path = '', lang = 'en', uuid = REQUEST_ID, observeMailbox = false, save = true }) {
  const store = new Map(Object.entries(storage));
  const nodes = new Map();
  for (const [tag, name] of markup.matchAll(/<[a-z][\w-]*\b[^>]*\bdata-oa-([a-z-]+)\b[^>]*>/g)) {
    nodes.set(name, element(tag));
  }
  const at = (name) => {
    const found = nodes.get(name);
    assert.ok(found, `no markup for data-oa-${name}`);
    return found;
  };
  const slot = at('slot');
  slot.options = ['category-top', 'search-top', 'home-supporter'].map((value) => ({ value, disabled: false }));
  at('apply').reset = () => {
    slot.value = 'category-top';
    at('category').value = 'dev-tools';
    at('search').value = '';
    at('headline').value = '';
    at('body').value = '';
    at('months').value = '1';
  };
  at('apply').reset();
  const root = Object.assign(element(markup.match(/<section[^>]*>/)[0]), {
    dataset: { domain: DOMAIN, locale: lang, copy: JSON.stringify(runInNewContext(`${translations}\ncopy`, { t: (en, zh) => lang === 'en' ? en : zh })) },
    querySelector(selector) { return at(selector.slice('[data-oa-'.length, -1)); },
    scrolled: false,
    scrollIntoView() { this.scrolled = true; },
  });
  const calls = [];
  const fetch = (url, init) => {
    const endpoint = new URL(url, 'https://www.afr.im');
    assert.ok(url.startsWith(`${API}/`), `unexpected ad request: ${url}`);
    const call = { path: endpoint.pathname.slice(API.length) + endpoint.search, ...init };
    if (init.body) call.data = JSON.parse(init.body);
    calls.push(call);
    return Promise.resolve(serve(call, store));
  };
  class Clock extends Date {
    static now() { return NOW; }
  }
  let onMutation;
  let count = 0;
  const window = new EventTarget();
  runInNewContext(script, {
    URL, URLSearchParams, AbortSignal, Date: Clock, fetch, window,
    crypto: { randomUUID: () => count++ === 0 ? uuid : '00000000-0000-4000-8000-000000000002' },
    document: { querySelectorAll: () => [root], querySelector: () => observeMailbox ? {} : null,
      createElement: (tag) => element(`<${tag}>`) },
    MutationObserver: class {
      constructor(callback) { onMutation = callback; }
      observe() {}
    },
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem(key, value) {
        if (!save) throw new Error('Storage blocked');
        store.set(key, String(value));
      },
    },
    location: new URL(`https://www.afr.im/owner/${DOMAIN}/${path}`),
  });
  async function fire(name, event) {
    at(name).dispatchEvent(new Event(event, { cancelable: true }));
    await flush();
  }
  return {
    at, root, store, calls, window, mailboxChanged: () => onMutation?.(),
    submit: () => fire('apply', 'submit'), check: () => fire('lookup', 'submit'), click: (name) => fire(name, 'click'),
    fill(values = { headline: 'Example sponsor', body: 'Read more about this site.' }) {
      for (const [name, value] of Object.entries(values)) at(name).value = value;
      at('apply').dispatchEvent(new Event('change'));
    },
  };
}

test('owner workspace mounts an always-visible shell with an AIPAY return anchor', () => {
  assert.match(read('pages/[...locale]/owner/[domain].astro'), /<OwnerAds domain=\{site\.domain\} locale=\{locale\}/);
  // The shell (title + intro) never hides; the purchase form is disabled,
  // not removed, so an owner still sees why ordering is unavailable.
  assert.doesNotMatch(markup, /<section\s+id="owner-ads"[^>]*\shidden\b/);
  assert.match(markup, /<p class="oa-intro">/);
  assert.match(markup, /<p class="oa-note" data-oa-sales-note hidden>/);
  assert.doesNotMatch(markup, /<form[^>]*data-oa-apply[^>]*\shidden\b/);
  assert.match(markup, /data-oa-list hidden/);
  assert.match(markup, /data-oa-stats hidden/);
  assert.match(markup, /<a[^>]*data-oa-checkout[^>]*target="_blank" rel="noopener noreferrer"/);
  assert.match(source, /\.oa\[hidden\][^{}]*\{ display: none; \}/);
});

test('closed, unavailable, or malformed offers never expose purchase or price', async () => {
  for (const result of [
    response({ ...ACTIVE_OFFERS, salesOpen: false }), response({ ...ACTIVE_OFFERS, salesOpen: 'true' }),
    response({ ...ACTIVE_OFFERS, items: null }), response({}, 503),
  ]) {
    const panel = setup({ serve: () => result });
    await flush();
    assert.equal(panel.root.hidden, false);
    assert.equal(panel.at('apply').hidden, false);
    assert.equal(panel.at('fields').disabled, true);
    assert.equal(panel.at('submit').disabled, true);
    assert.equal(panel.at('sales-note').hidden, false);
    assert.match(panel.at('sales-note').textContent, /not open yet/);
    assert.equal(panel.at('price').textContent, '');
    assert.equal(panel.at('price-hint').hidden, true);
    assert.equal(panel.at('list').hidden, true);
    await panel.submit();
    assert.deepEqual(panel.calls.map(({ path, method }) => [path, method]),
      [['/offers', 'GET'], ['/orders?domain=example.com', 'GET']]);
    assert.equal(panel.calls[0].headers.authorization, undefined);
    assert.equal(panel.calls[1].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(panel.calls[0].cache, 'no-store');
    assert.equal(panel.calls[0].credentials, 'omit');
  }
});

test('only this domain’s token unlocks purchase, including when restored in OwnerMailbox', async () => {
  const panel = setup({ storage: { 'afr-owner-mail-other.example': TOKEN }, observeMailbox: true,
    serve: () => response(ACTIVE_OFFERS) });
  await flush();
  assert.equal(panel.root.hidden, false);
  assert.equal(panel.at('fields').disabled, true);
  assert.equal(panel.at('sales-note').hidden, false);
  assert.match(panel.at('sales-note').textContent, /mailbox/);
  assert.equal(panel.calls.length, 0);
  panel.store.set(TOKEN_KEY, TOKEN);
  panel.mailboxChanged();
  await flush();
  assert.equal(panel.at('fields').disabled, false);
  assert.equal(panel.at('sales-note').hidden, true);
  assert.deepEqual(panel.calls.map(({ path }) => path), ['/offers', '/orders?domain=example.com']);
  panel.store.delete(TOKEN_KEY);
  panel.mailboxChanged();
  assert.equal(panel.at('fields').disabled, true);
  await panel.submit();
  assert.equal(panel.calls.length, 2);
});

test('three offers price a 30-day term and send only the selected placement key', async () => {
  for (const [slot, slotKey, price] of [
    ['category-top', 'dev-tools', 49], ['search-top', 'AI 工具', 99], ['home-supporter', null, 199],
  ]) {
    const panel = setup({ serve: (call) => call.path === '/offers' ? response(ACTIVE_OFFERS) :
      response(makeOrder({ amount: String(price * 12), termDays: 360 }), 201) });
    await flush();
    panel.fill({ slot, months: '12', search: '  AI 工具  ', headline: ' Example ad ', body: ' Text ' });
    assert.equal(panel.at('category-wrap').hidden, slot !== 'category-top');
    assert.equal(panel.at('search-wrap').hidden, slot !== 'search-top');
    assert.equal(panel.at('home-note').hidden, slot !== 'home-supporter');
    assert.match(panel.at('price').textContent, new RegExp(`^${price} USDC / 30 days · Estimated total: `));
    await panel.submit();
    const call = panel.calls.find(({ path }) => path === '/apply');
    assert.ok(call, 'the order must be created');
    assert.equal(call.path, '/apply');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers['content-type'], 'application/json');
    assert.deepEqual(call.data, { requestId: REQUEST_ID, domain: DOMAIN, slot, slot_key: slotKey,
      headline: 'Example ad', body: 'Text', months: 12 });
    assert.equal(panel.at('order-id').value, ORDER_ID);
    assert.equal(panel.at('order-link').href, `?orderId=${ORDER_ID}#owner-ads`);
    assert.equal(panel.at('checkout').href, CHECKOUT_URL);
    assert.equal(panel.at('pay').hidden, false);
  }
});

test('limits are validated before sending, counting supplementary characters once', async () => {
  const panel = setup({ serve: ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) : response(makeOrder()) });
  await flush();
  panel.fill({ headline: '🙂'.repeat(41), body: '正文' });
  await panel.submit();
  panel.fill({ headline: '标题', body: '文'.repeat(91) });
  await panel.submit();
  panel.fill({ body: '正文', months: '13' });
  await panel.submit();
  assert.equal(panel.calls.length, 2);
  panel.fill({ headline: '🙂'.repeat(40), body: '文'.repeat(90), months: '1' });
  await panel.submit();
  const posted = panel.calls.find(({ method }) => method === 'POST');
  assert.ok(posted);
  assert.equal([...posted.data.headline].length, 40);
});

test('a lost response and provider failure replay the exact UUID and payload across reloads', async () => {
  let original;
  const first = setup({ serve(call, store) {
    if (call.path === '/offers') return response(ACTIVE_OFFERS);
    if (call.path.startsWith('/orders?')) return response({ error: 'not_found' }, 404);
    original = call.data;
    const saved = JSON.parse(store.get(DRAFT_KEY));
    assert.equal(saved.input.requestId, REQUEST_ID, 'the draft must be saved before fetch');
    assert.equal(saved.stage, 'retry');
    throw new Error('response lost');
  } });
  await flush();
  first.fill();
  await first.submit();
  assert.equal(first.at('fields').disabled, true);
  assert.equal(first.at('submit').textContent, 'Retry this application');
  assert.equal(first.at('order-id').value, ORDER_ID);

  let tries = 0;
  const next = setup({ storage: Object.fromEntries(first.store), uuid: '00000000-0000-4000-8000-000000000003', serve(call) {
    if (call.path === '/offers') return response(ACTIVE_OFFERS);
    if (call.path.startsWith('/orders?')) return response({ error: 'not_found' }, 404);
    if (call.path === `/orders/${ORDER_ID}`) return response(makeOrder({ checkoutUrl: undefined }));
    return ++tries === 1 ? response({ error: 'billing_unavailable' }, 502) : response(makeOrder());
  } });
  await flush();
  assert.equal(next.at('submit').textContent, 'Retry this application');
  next.fill({ headline: 'an edit to the frozen fields' });
  await next.submit();
  await next.submit();
  assert.deepEqual(next.calls.filter((call) => call.method === 'POST').map((call) => call.data), [original, original]);
  assert.equal(next.store.get(ORDER_KEY), ORDER_ID);
  assert.equal(JSON.parse(next.store.get(DRAFT_KEY)).input.requestId, REQUEST_ID);
  assert.equal(next.at('submit').textContent, 'View this order');
  await next.submit();
  assert.equal(next.calls.filter((call) => call.method === 'POST').length, 2);
  assert.equal(next.calls.at(-1).path, `/orders/${ORDER_ID}`);
  assert.equal(next.calls.at(-1).method, 'GET');
});

test('a definitive validation failure allows correction with the same UUID', async () => {
  let count = 0;
  const panel = setup({ serve: ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ error: 'not_found' }, 404) :
    ++count === 1 ? response({ error: 'disallowed_claim' }, 400) : response(makeOrder()) });
  await flush();
  panel.fill({ headline: '#1', body: 'Example' });
  await panel.submit();
  assert.match(panel.at('apply-message').textContent, /misleading claims/);
  assert.equal(panel.at('fields').disabled, false);
  panel.fill({ headline: 'Example ad' });
  await panel.submit();
  const posts = panel.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(posts.map((call) => call.data.requestId), [REQUEST_ID, REQUEST_ID]);
  assert.equal(posts[1].data.headline, 'Example ad');
  assert.equal(panel.at('new').hidden, false);
  await panel.click('new');
  assert.equal(panel.at('fields').disabled, false);
  assert.equal(panel.calls.filter((call) => call.method === 'POST').length, 2);
});

test('no payment order is sent when the browser cannot persist a safe retry', async () => {
  const panel = setup({ save: false, serve: () => response(ACTIVE_OFFERS) });
  await flush();
  panel.fill();
  await panel.submit();
  assert.match(panel.at('apply-message').textContent, /could not save/);
  assert.equal(panel.calls.length, 2);
});

test('saved and bookmarked orders show review and placement statuses while sales are closed', async () => {
  const states = {
    pending: 'Awaiting payment', paid: 'Paid · awaiting manual review', scheduled: 'Approved · scheduled',
    active: 'Live', paused: 'Paused', expired: 'Expired', rejected: 'Rejected',
    review: 'Under review', cancelled: 'Cancelled',
  };
  let status = 'pending';
  const serve = ({ path }) => path === '/offers' ? response({ salesOpen: false, items: [] }) : response(makeOrder({
    status, paid: status !== 'pending', startsAt: '2026-12-01T00:00:00.000Z', endsAt: '2026-12-31T00:00:00.000Z',
  }));
  for (const input of [{ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID } }, { path: `?orderId=${ORDER_ID}#owner-ads` }]) {
    const panel = setup({ ...input, serve });
    await flush();
    assert.equal(panel.root.hidden, false);
    if (input.path) assert.equal(panel.root.scrolled, true);
    assert.equal(panel.at('order-id').value, ORDER_ID);
    // Sales are closed: the shell and form stay visible, purchase is disabled
    // and explained instead of the whole panel disappearing.
    assert.equal(panel.at('apply').hidden, false);
    assert.equal(panel.at('fields').disabled, true);
    assert.equal(panel.at('sales-note').hidden, false);
    assert.match(panel.at('sales-note').textContent, /not open yet/);
    assert.equal(panel.at('price').textContent, '');
    assert.equal(panel.at('pay').hidden, true);
    assert.equal(panel.at('order-amount').textContent, '');
    assert.equal(panel.at('checkout').href, undefined);
    assert.equal(panel.calls[1].path, '/orders?domain=example.com');
    assert.equal(panel.calls[1].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(panel.calls[2].path, `/orders/${ORDER_ID}`);
    assert.equal(panel.calls[2].headers.authorization, `Bearer ${TOKEN}`);
    for (const [value, label] of Object.entries(states)) {
      status = value;
      await panel.check();
      assert.equal(panel.at('state').textContent, label);
      assert.match(panel.at('starts').textContent, /Dec 1, 2026.* UTC/);
      assert.match(panel.at('ends').textContent, /Dec 31, 2026.* UTC/);
    }
    await panel.submit();
    assert.ok(panel.calls.every(({ method }) => method === 'GET'));
  }
});

test('malformed or unauthenticated return IDs cannot trigger a status request', async () => {
  const serve = () => response({ salesOpen: false, items: [] });
  const malformed = setup({ path: '?orderId=..%2Foffers#owner-ads', serve });
  const noToken = setup({ storage: {}, path: `?orderId=${ORDER_ID}#owner-ads`, serve });
  await flush();
  assert.equal(malformed.root.hidden, false);
  assert.equal(noToken.at('locked').hidden, false);
  assert.equal(noToken.at('lookup').hidden, true);
  await malformed.check();
  await noToken.check();
  assert.deepEqual(malformed.calls.map(({ path }) => path), ['/offers', '/orders?domain=example.com']);
  assert.deepEqual(noToken.calls.map(({ path }) => path), []);
});

test('checkout only links to an unexpired HTTPS AIPAY order with USDC on Base', async () => {
  for (const patch of [
    { checkoutUrl: 'https://aipay.im.example/checkout' }, { checkoutUrl: 'https://checkout.aipay.im/order' },
    { checkoutUrl: 'https://aipay.im@example.net/' }, { checkoutUrl: 'https://owner@aipay.im/' },
    { checkoutUrl: 'https://aipay.im:444/checkout' }, { checkoutUrl: 'http://aipay.im/checkout' },
    { checkoutUrl: 'blob:https://aipay.im/id' }, { checkoutUrl: 'javascript:void(0)' },
    { checkoutUrl: '//aipay.im/checkout' }, { expiresAt: '2026-11-26T10:59:00.000Z' },
    { paid: true }, { status: 'review' }, { asset: 'ETH' }, { chainKey: 'ethereum' },
  ]) {
    const panel = setup({ path: `?orderId=${ORDER_ID}`, lang: 'zh-CN', serve: ({ path }) => path === '/offers' ?
      response(ACTIVE_OFFERS) : response(makeOrder(patch)) });
    await flush();
    assert.equal(panel.at('apply').hidden, false);
    assert.match(panel.at('price').textContent, /USDC \/ 30 天/);
    assert.equal(panel.at('order').hidden, false);
    assert.equal(panel.at('pay').hidden, true);
    assert.equal(panel.at('checkout').href, undefined);
  }
});

test('a stale open offer disappears immediately when apply reports sales closed', async () => {
  const panel = setup({ serve: ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    response({ error: 'ads_sales_closed' }, 403) });
  await flush();
  panel.fill();
  await panel.submit();
  assert.equal(panel.at('apply').hidden, false);
  assert.equal(panel.at('fields').disabled, true);
  assert.equal(panel.at('sales-note').hidden, false);
  assert.equal(panel.at('price').textContent, '');
  assert.match(panel.at('apply-message').textContent, /sales are currently closed/);
  await panel.submit();
  assert.equal(panel.calls.length, 3);
});

test('the order card reports exposure, clicks and CTR only when the worker sends them', async () => {
  for (const [patch, line] of [
    [{ impressions: 120, clicks: 3 }, 'Exposure 120 · Clicks 3 · CTR 2.50%'],
    [{ impressions: 0, clicks: 0 }, 'Exposure 0 · Clicks 0 · CTR —'],
    [{}, null],
  ]) {
    const panel = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: ({ path }) =>
      path === '/offers' ? response({ salesOpen: false, items: [] }) :
      path.startsWith('/orders?') ? response({ orders: [] }) : response(makeOrder(patch)) });
    await flush();
    assert.equal(panel.at('stats').hidden, line === null, 'legacy projections hide the whole row');
    if (line === null) {
      assert.equal(panel.at('stats-line').textContent, '');
      continue;
    }
    assert.equal(panel.at('stats-line').textContent, line);
    assert.match(panel.at('stats-note').textContent, /UTC day/);
    assert.match(panel.at('stats-note').textContent, /CTR = clicks/);
  }
  const zh = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, lang: 'zh-CN', serve: ({ path }) =>
    path === '/offers' ? response({ salesOpen: false, items: [] }) :
    path.startsWith('/orders?') ? response({ orders: [] }) : response(makeOrder({ impressions: 120, clicks: 3 })) });
  await flush();
  assert.equal(zh.at('stats-line').textContent, '曝光 120 次 · 点击 3 次 · 点击率 2.50%');
});

test('a loaded order list renders compact rows whose 查看详情 button runs the lookup flow', async () => {
  const OTHER_ID = 'ad-00000000-0000-4000-8000-000000000009';
  const serve = ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path === '/orders?domain=example.com' ? response({ orders: [
      { orderId: ORDER_ID, domain: DOMAIN, slot: 'category-top', status: 'active', paid: true,
        startsAt: '2026-12-01T00:00:00.000Z', endsAt: '2026-12-31T00:00:00.000Z', impressions: 12, clicks: 1 },
      { orderId: OTHER_ID, domain: DOMAIN, slot: 'search-top', status: 'pending', paid: false,
        startsAt: null, endsAt: null },
    ] }) : response(makeOrder({ status: 'active', paid: true }));
  const panel = setup({ serve });
  await flush();
  assert.equal(panel.at('list').hidden, false);
  assert.equal(panel.at('list-empty').hidden, true);
  const rows = panel.at('list-items').children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children.length, 6);
  assert.equal(rows[0].children[0].textContent, ORDER_ID);
  assert.equal(rows[0].children[1].textContent, 'Category page');
  assert.equal(rows[0].children[2].textContent, 'Live');
  assert.match(rows[0].children[3].textContent, /Dec 1, 2026.* UTC → .*Dec 31, 2026.* UTC/);
  assert.equal(rows[0].children[4].textContent, 'Exposure 12 · Clicks 1');
  // A legacy row without metrics simply omits the stats span (5 children).
  assert.equal(rows[1].children.length, 5);
  assert.equal(rows[1].children[4].textContent, 'View details');
  const view = rows[0].children.at(-1);
  assert.equal(view.textContent, 'View details');
  view.dispatchEvent(new Event('click', { cancelable: true }));
  await flush();
  assert.equal(panel.at('order-id').value, ORDER_ID);
  assert.ok(panel.calls.some(({ path }) => path === `/orders/${ORDER_ID}`));
  assert.equal(panel.at('order').hidden, false);
  assert.equal(panel.at('state').textContent, 'Live');
});

test('an empty list shows an empty note while a missing list route degrades to manual lookup', async () => {
  const empty = setup({ serve: ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ orders: [] }) : response(makeOrder()) });
  await flush();
  assert.equal(empty.at('list').hidden, false);
  assert.equal(empty.at('list-empty').hidden, false);
  assert.equal(empty.at('list-items').children.length, 0);

  // 401/404 (an older worker without the route): the list area stays out,
  // and the manual order-number lookup keeps working.
  const legacy = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: ({ path }) =>
    path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ error: 'not_found' }, 404) : response(makeOrder()) });
  await flush();
  assert.equal(legacy.at('list').hidden, true);
  assert.equal(legacy.at('list-empty').hidden, true);
  assert.equal(legacy.at('order').hidden, false);
  assert.ok(legacy.calls.some(({ path }) => path === `/orders/${ORDER_ID}`));
  await legacy.check();
  assert.equal(legacy.at('order').hidden, false);
});

test('a created order spells out payment, review and saving the number', async () => {
  const serve = ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ error: 'unauthorized' }, 401) : response(makeOrder(), 201);
  const panel = setup({ serve });
  await flush();
  panel.fill();
  await panel.submit();
  assert.match(panel.at('apply-message').textContent, /Order created \(ad-/);
  assert.match(panel.at('apply-message').textContent, /USDC/);
  assert.match(panel.at('apply-message').textContent, /Save this order number/i);
  const zh = setup({ serve, lang: 'zh-CN' });
  await flush();
  zh.fill();
  await zh.submit();
  assert.match(zh.at('apply-message').textContent, /订单已创建（ad-/);
  assert.match(zh.at('apply-message').textContent, /请保存此单号/);
});

test('the price line explains the fixed 30-day term and the ranking neutrality', async () => {
  const panel = setup({ serve: () => response(ACTIVE_OFFERS) });
  await flush();
  assert.equal(panel.at('price-hint').hidden, false);
  assert.match(panel.at('price-hint').textContent, /^ⓘ /);
  assert.match(panel.at('price-hint').textContent, /Fixed 30-day price/);
  assert.match(panel.at('price-hint').textContent, /never changes organic rankings/);
  const zh = setup({ serve: () => response(ACTIVE_OFFERS), lang: 'zh-CN' });
  await flush();
  assert.equal(zh.at('price-hint').hidden, false);
  assert.match(zh.at('price-hint').textContent, /此为该版位 30 天固定价/);
  const closed = setup({ serve: () => response({ salesOpen: false, items: [] }) });
  await flush();
  assert.equal(closed.at('price-hint').hidden, true);
});

test('worker error codes and the new guidance all ship bilingual copy', () => {
  const readCopy = (lang) => runInNewContext(`${translations}\ncopy`, { t: (en, zh) => lang === 'en' ? en : zh });
  const en = readCopy('en');
  const zh = readCopy('zh');
  for (const key of ['invalid_slot', 'invalid_term', 'unknown_domain', 'rate_limited']) {
    assert.ok(en.errors[key], `missing en copy for ${key}`);
    assert.ok(zh.errors[key], `missing zh copy for ${key}`);
  }
  assert.match(zh.errors.invalid_slot, /版位参数无效/);
  assert.match(zh.errors.invalid_term, /1–12 个月/);
  assert.match(zh.errors.unknown_domain, /尚未收录/);
  assert.match(zh.errors.rate_limited, /已达上限/);
  assert.match(en.errors.not_found, /ad-/);
  assert.match(zh.errors.not_found, /ad- 开头/);
  assert.match(zh.errors.not_found, /邮箱确认/);
  assert.match(zh.created, /订单已创建/);
  assert.match(zh.created, /USDC/);
  assert.match(zh.salesClosed, /广告销售暂未开放/);
  assert.match(zh.priceHint, /30 天固定价/);
  assert.match(zh.statsLine, /曝光 \{impressions\} 次/);
  assert.match(zh.statsNote, /UTC 日记录/);
  assert.match(zh.viewShort, /查看详情/);
  assert.equal(zh.slots['category-top'], '分类页');
  // Static shell strings live in the markup, not the copy object.
  assert.match(source, /为本站创建推广订单，并在下方跟踪每笔订单的付款与投放状态/);
  assert.match(source, /审核未通过如需申诉，请通过本页的举报入口联系我们/);
  assert.match(source, /我的广告订单/);
});

test('a rejected order shows the operator review note as plain text on the order card', async () => {
  const NOTE = 'Headline needs a source link';
  const serve = (patch) => ({ path }) =>
    path === '/offers' ? response({ salesOpen: false, items: [] }) :
    path.startsWith('/orders?') ? response({ orders: [] }) : response(makeOrder({ status: 'rejected', paid: true, ...patch }));
  const rejected = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: serve({ reviewNote: NOTE }) });
  await flush();
  assert.equal(rejected.at('appeal').hidden, false);
  assert.match(rejected.at('appeal').textContent, /report entry on this page/);
  // Rejected with a note: the label and the note both show, as text.
  assert.equal(rejected.at('review-label').hidden, false);
  assert.equal(rejected.at('review-label').textContent, 'Review note');
  assert.equal(rejected.at('review-note').hidden, false);
  assert.equal(rejected.at('review-note').textContent, NOTE);

  // Rejected without a note: the row stays out of the card.
  const silent = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: serve({ reviewNote: null }) });
  await flush();
  assert.equal(silent.at('review-label').hidden, true);
  assert.equal(silent.at('review-note').hidden, true);
  assert.equal(silent.at('review-note').textContent, '');

  // Approved orders never surface a note, even when one exists in storage.
  const active = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: serve({ status: 'active', reviewNote: NOTE }) });
  await flush();
  assert.equal(active.at('appeal').hidden, true);
  assert.equal(active.at('review-label').hidden, true);
  assert.equal(active.at('review-note').hidden, true);
  assert.equal(active.at('review-note').textContent, '');

  // The note is operator-authored: it must reach the advertiser as plain text
  // (textContent), never as markup.
  const XSS = '<img src=x onerror=alert(1)>';
  const hostile = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, serve: serve({ reviewNote: XSS }) });
  await flush();
  assert.equal(hostile.at('review-note').hidden, false);
  assert.equal(hostile.at('review-note').textContent, XSS);
  assert.ok(!('innerHTML' in hostile.at('review-note')), 'the note must never be assigned through innerHTML');
  assert.equal(hostile.at('review-note').children.length, 0);

  const zh = setup({ storage: { ...OWNER, [ORDER_KEY]: ORDER_ID }, lang: 'zh-CN', serve: serve({ reviewNote: NOTE }) });
  await flush();
  assert.equal(zh.at('review-label').textContent, '审核意见');
  assert.equal(zh.at('review-note').textContent, NOTE);
});

test('the order list pages ten rows at a time with a keyboard-safe show-more button', async () => {
  const makeOrders = (n) => Array.from({ length: n }, (_, i) => ({
    orderId: `ad-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    domain: DOMAIN, slot: 'category-top', status: 'active', paid: true,
    startsAt: '2026-12-01T00:00:00.000Z', endsAt: '2026-12-31T00:00:00.000Z',
  }));
  const serve = ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ orders: makeOrders(25) }) : response(makeOrder());
  const panel = setup({ serve });
  await flush();

  /* first page: ten rows, a plain-language counter, an enabled button */
  assert.equal(panel.at('list').hidden, false);
  assert.equal(panel.at('list-items').children.length, 10);
  assert.equal(panel.at('list-status').hidden, false);
  assert.match(panel.at('list-status').textContent, /^Showing 10 of 25 orders$/);
  const more = panel.at('list-more');
  assert.equal(more.hidden, false);
  assert.equal(more.disabled, false);
  assert.equal(more.textContent, 'Show more orders');

  /* paging reveals the next ten — and the button node survives, so a
     keyboard user's focus never falls back to <body> mid-list */
  await panel.click('list-more');
  assert.equal(panel.at('list-items').children.length, 20);
  assert.equal(panel.at('list-more'), more, 'the button must not be re-created');
  assert.match(panel.at('list-status').textContent, /^Showing 20 of 25 orders$/);

  await panel.click('list-more');
  assert.equal(panel.at('list-items').children.length, 25);
  assert.equal(more.disabled, true, 'the last page disables the button');
  assert.equal(more.textContent, 'All orders shown');
  assert.match(panel.at('list-status').textContent, /^Showing 25 of 25 orders$/);

  /* a click after the end cannot grow the list further */
  await panel.click('list-more');
  assert.equal(panel.at('list-items').children.length, 25);

  /* the copy is bilingual */
  const zh = setup({ serve, lang: 'zh-CN' });
  await flush();
  assert.match(zh.at('list-more').textContent, /显示更多订单/);
  assert.match(zh.at('list-status').textContent, /已显示 10\/25 条订单/);
});

test('lists of 0, 1 and exactly 10 orders stay on one page with no paging chrome', async () => {
  const makeOrders = (n) => Array.from({ length: n }, (_, i) => ({
    orderId: `ad-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    domain: DOMAIN, slot: 'search-top', status: 'pending', paid: false,
    startsAt: null, endsAt: null,
  }));
  const serveFor = (n) => ({ path }) => path === '/offers' ? response(ACTIVE_OFFERS) :
    path.startsWith('/orders?') ? response({ orders: makeOrders(n) }) : response(makeOrder());

  /* 0 orders: the empty note speaks, no counter, no button */
  const zero = setup({ serve: serveFor(0) });
  await flush();
  assert.equal(zero.at('list').hidden, false);
  assert.equal(zero.at('list-empty').hidden, false);
  assert.equal(zero.at('list-items').children.length, 0);
  assert.equal(zero.at('list-status').hidden, true, 'no counter without a second page');
  assert.equal(zero.at('list-more').hidden, true);

  /* 1 order: one row, no paging chrome */
  const one = setup({ serve: serveFor(1) });
  await flush();
  assert.equal(one.at('list-empty').hidden, true);
  assert.equal(one.at('list-items').children.length, 1);
  assert.equal(one.at('list-status').hidden, true);
  assert.equal(one.at('list-more').hidden, true);

  /* exactly 10 orders: one full page — still nothing to page */
  const ten = setup({ serve: serveFor(10) });
  await flush();
  assert.equal(ten.at('list-empty').hidden, true);
  assert.equal(ten.at('list-items').children.length, 10);
  assert.equal(ten.at('list-status').hidden, true, 'a single full page needs no counter');
  assert.equal(ten.at('list-more').hidden, true, 'a single full page needs no button');
});
