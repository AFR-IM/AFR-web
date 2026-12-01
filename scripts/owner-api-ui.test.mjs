// scripts/owner-api-ui.test.mjs — the data-API plan panel's client-side state
// machine (apps/web/src/components/detail/OwnerApi.astro).
//
// The panel is where an owner buys the L3 plan ($29 / 30 days of paid API
// budget). Three things break silently there:
//   · the order is created without the management token (the server then
//     answers 401 and the owner sees a dead button),
//   · the poll keeps running after the payment arrived (or after the tab
//     went to the background),
//   · the panel claims "Pro" — the plan buys quota only, never a Pro perk.
//
// The script is TypeScript (Astro compiles it), so the types are stripped
// with node:module's stripTypeScriptTypes before the code runs in a VM with
// a small fake DOM. The harness mirrors scripts/owner-pro-ui.test.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
// The stripper is experimental; its one-time warning would otherwise show up
// in every test run.
const originalEmitWarning = process.emitWarning;
process.emitWarning = () => {};
const { stripTypeScriptTypes } = require('node:module');
process.emitWarning = originalEmitWarning;

const source = readFileSync(
  new URL('../apps/web/src/components/detail/OwnerApi.astro', import.meta.url),
  'utf8',
);
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'the data-API panel must carry a client script');

/** The data attributes the panel reads — the server-side copy of them. */
const ATTRS = {
  'data-desc-locked': 'Confirm your owner mailbox above first — only a confirmed owner can buy the plan.',
  'data-desc-loading': 'Reading your plan status…',
  'data-desc-inactive': 'No data-API plan is active for this site yet.',
  'data-desc-active': 'The data-API plan is active.',
  'data-tpl-days': '{n} days',
  'data-tpl-quota': '{used} / {limit} used',
  'data-label-quota': 'Budget',
  'data-label-day': 'today',
  'data-label-month': 'this month',
  'data-label-buy': 'Buy the plan',
  'data-label-renew': 'Renew the plan',
  'data-label-buying': 'Creating the order…',
  'data-label-cancel': 'Cancel this order',
  'data-label-cancelling': 'Cancelling…',
  'data-msg-error': 'Could not reach the server — try again.',
  'data-msg-paid': 'The plan is active — the payment landed.',
  'data-msg-cancelled': 'The order was cancelled.',
  'data-msg-cancel-failed': 'This order is already paid — it cannot be cancelled.',
  'data-msg-polling': 'Waiting for the payment…',
  'data-msg-timeout': 'The payment window closed before the order was paid.',
  'data-msg-locked': 'Confirm your owner mailbox above — then the plan can be bought here.',
  'data-msg-unauthorized': 'The management token is not valid — confirm your owner mailbox again.',
  'data-msg-quota-unknown': 'counters unreadable',
  'data-err-unauthorized': 'The management token is not valid — confirm your owner mailbox again.',
  'data-err-unknown-domain': 'This domain is not listed in AFR yet.',
  'data-err-order-pending': 'There is already an open plan order for this site — finish or cancel it first.',
  'data-err-billing-not-configured': 'Payments are not configured on this deployment yet.',
  'data-err-billing-unavailable': 'The payment provider did not answer — try again in a moment.',
  'data-err-quota-exceeded': 'The quota is exhausted — try again later.',
  'data-err-not-found': 'That order no longer exists.',
  'data-err-invalid-domain': 'This domain is not valid.',
  'data-err-invalid-json': 'The request was malformed.',
  'data-err-api-keys-unavailable': 'API keys are not available on this deployment.',
};

const DOMAIN = 'example.com';
const TOKEN = 'manage-test-token';

function makeElement(selector) {
  const el = {
    selector,
    dataset: {},
    attrs: {},
    value: '',
    checked: false,
    hidden: false,
    open: false,
    disabled: false,
    textContent: '',
    listeners: {},
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {}, ...event });
    },
    focus() {},
    replaceChildren() {},
    appendChild() {},
    closest() {
      return null;
    },
  };
  return el;
}

/**
 * A panel with the elements the script looks for. The registry is keyed by
 * the exact selector the script uses, so a renamed attribute fails the test
 * instead of silently doing nothing.
 */
function setup({ fetchImpl, storage = {}, hidden = false }) {
  const registry = new Map();
  const states = [];
  for (const state of ['loading', 'locked', 'inactive', 'active']) {
    const el = makeElement(`[data-oa-state="${state}"]`);
    el.dataset.oaState = state;
    el.hidden = true;
    states.push(el);
    registry.set(`[data-oa-state="${state}"]`, el);
  }
  const selectors = [
    '[data-oa-desc]',
    '[data-oa-expires]',
    '[data-oa-term]',
    '[data-oa-quota]',
    '[data-oa-status]',
    '[data-oa-refresh]',
    '[data-oa-buy]',
    '[data-oa-renew]',
    '[data-oa-cancel]',
    '[data-oa-order]',
    '[data-oa-checkout]',
    '[data-oa-keylink]',
  ];
  for (const sel of selectors) registry.set(sel, makeElement(sel));

  const copyLink = makeElement('[data-oa-copy-link]');
  copyLink.dataset.label = 'Copy';
  copyLink.dataset.done = 'Copied ✓';
  registry.set('[data-oa-copy-link]', copyLink);

  const root = makeElement('[data-owner-api]');
  root.dataset.domain = DOMAIN;
  for (const [name, value] of Object.entries(ATTRS)) root.attrs[name] = value;
  root.querySelector = (sel) => registry.get(sel) ?? null;
  root.querySelectorAll = (sel) => {
    if (sel === '[data-oa-state]') return states;
    if (sel === '[data-oa-copy-link]') return [copyLink];
    return [];
  };

  const calls = [];
  const store = new Map(Object.entries(storage));

  /* the poll timer is a window timer — the test drives it by hand */
  const timers = new Map();
  let timerId = 0;
  const window = {
    setTimeout(fn) {
      timerId += 1;
      timers.set(timerId, fn);
      return timerId;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  const doc = {
    hidden,
    handlers: {},
    addEventListener(type, fn) {
      (doc.handlers[type] ||= []).push(fn);
    },
    dispatch(type) {
      for (const fn of doc.handlers[type] ?? []) fn();
    },
    querySelectorAll: (sel) => (sel === '[data-owner-api]' ? [root] : []),
    querySelector: () => null,
    createElement: () => makeElement('created'),
  };

  const context = {
    URLSearchParams,
    console,
    Date,
    JSON,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Error,
    isFinite,
    isNaN,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    fetch: (url, init) => {
      calls.push({ url, init: init ?? {} });
      return fetchImpl(url, init ?? {}, calls.length - 1);
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    navigator: { clipboard: { writeText: async () => {} } },
    document: doc,
    window,
  };
  context.globalThis = context;
  runInNewContext(stripTypeScriptTypes(script, { mode: 'strip' }), context);

  /** Run the pending timers one by one (the poll uses one). */
  const runTimers = async () => {
    for (const [id, fn] of [...timers.entries()]) {
      timers.delete(id);
      fn();
      await flush();
    }
  };

  return { root, registry, calls, store, doc, timers, runTimers };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The status answer of a site without a plan and without Pro. */
const idleStatus = {
  domain: DOMAIN,
  api: { active: false, expiresAt: null, termDays: 30, source: null },
  quota: { tier: 'free', limit: 100, monthLimit: 3000, day: 3, month: 40 },
};

const paidStatus = {
  domain: DOMAIN,
  api: { active: true, expiresAt: '2026-12-26T09:00:00.000Z', termDays: 30, source: 'api-example.com-1' },
  quota: { tier: 'pro', limit: 10000, monthLimit: 300000, day: 12, month: 300 },
};

test('the plan order is created with the management token', async () => {
  const { registry, calls } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url, init) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, idleStatus);
      if (url === '/api/v1/billing/api/orders' && init.method === 'POST') {
        return jsonResponse(201, {
          orderId: 'api-example.com-1',
          reference: 'ref-1',
          checkoutUrl: 'https://checkout.aipay.im/order/ref-1',
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          expiresAt: '2026-11-25T10:15:00.000Z',
        });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  assert.equal(calls[0].url, `/api/v1/api/status?domain=${DOMAIN}`);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  /* the site has no plan yet */
  assert.equal(registry.get('[data-oa-state="inactive"]').hidden, false);

  registry.get('[data-oa-buy]').dispatch('click');
  await flush();

  const order = calls.find((c) => c.url === '/api/v1/billing/api/orders');
  assert.ok(order, 'the order must be created');
  assert.equal(order.init.method, 'POST');
  assert.equal(order.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(order.init.body), { domain: DOMAIN });

  /* the payment link is shown to the owner */
  assert.equal(registry.get('[data-oa-order]').hidden, false);
  assert.equal(
    registry.get('[data-oa-checkout]').getAttribute('href'),
    'https://checkout.aipay.im/order/ref-1',
  );
  /* the panel never claims Pro — the plan buys quota only */
  assert.equal(registry.get('[data-oa-status]').textContent, 'Waiting for the payment…');
});

test('the poll switches the panel to "plan active" when the order is paid', async () => {
  let orderPaid = false;
  const { registry, calls, runTimers } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url, init) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, orderPaid ? paidStatus : idleStatus);
      if (url === '/api/v1/billing/api/orders' && init.method === 'POST') {
        return jsonResponse(201, {
          orderId: 'api-example.com-1',
          reference: 'ref-1',
          checkoutUrl: 'https://checkout.aipay.im/order/ref-1',
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          expiresAt: '2026-11-25T10:15:00.000Z',
        });
      }
      if (url.startsWith('/api/v1/billing/api/orders/') && !url.endsWith('/cancel')) {
        return jsonResponse(200, {
          reference: 'ref-1',
          orderId: 'api-example.com-1',
          status: orderPaid ? 'confirmed' : 'pending',
          paid: orderPaid,
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          expiresAt: '2026-11-25T10:15:00.000Z',
          api: { active: orderPaid, expiresAt: orderPaid ? '2026-12-26T09:00:00.000Z' : null },
        });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  registry.get('[data-oa-buy]').dispatch('click');
  await flush();
  assert.equal(registry.get('[data-oa-state="active"]').hidden, true);

  /* the payment lands */
  orderPaid = true;
  await runTimers();

  const poll = calls.find((c) => c.url.startsWith('/api/v1/billing/api/orders/ref-1'));
  assert.ok(poll, 'the order must be polled');
  assert.equal(poll.init.headers.authorization, `Bearer ${TOKEN}`);

  assert.equal(registry.get('[data-oa-state="active"]').hidden, false);
  assert.equal(registry.get('[data-oa-expires]').textContent, '2026-12-26');
  assert.equal(registry.get('[data-oa-term]').textContent, '30 days');
  assert.equal(registry.get('[data-oa-status]').textContent, 'The plan is active — the payment landed.');
  /* the settled order is not polled forever */
  assert.equal(registry.get('[data-oa-order]').hidden, true);
});

test('the budget line reports the counters of the plan', async () => {
  const { registry } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, paidStatus);
      return jsonResponse(200, {});
    },
  });
  await flush();

  assert.equal(registry.get('[data-oa-state="active"]').hidden, false);
  assert.equal(
    registry.get('[data-oa-quota]').textContent,
    'Budget: today 12 / 10,000 used · this month 300 / 300,000 used',
  );
});

test('a hidden tab does not poll the order', async () => {
  const { registry, calls, doc, runTimers } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url, init) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, idleStatus);
      if (url === '/api/v1/billing/api/orders' && init.method === 'POST') {
        return jsonResponse(201, {
          orderId: 'api-example.com-1',
          reference: 'ref-1',
          checkoutUrl: 'https://checkout.aipay.im/order/ref-1',
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          expiresAt: '2026-11-25T10:15:00.000Z',
        });
      }
      if (url.startsWith('/api/v1/billing/api/orders/')) {
        return jsonResponse(200, {
          reference: 'ref-1',
          status: 'pending',
          paid: false,
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          api: { active: false, expiresAt: null },
        });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  registry.get('[data-oa-buy]').dispatch('click');
  await flush();

  /* the tab goes to the background: the poll is paused */
  doc.hidden = true;
  doc.dispatch('visibilitychange');
  await runTimers();
  assert.equal(
    calls.filter((c) => c.url.startsWith('/api/v1/billing/api/orders/ref-1')).length,
    0,
    'a hidden tab must not poll',
  );

  /* and it resumes when the owner comes back */
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await runTimers();
  assert.equal(
    calls.filter((c) => c.url.startsWith('/api/v1/billing/api/orders/ref-1')).length,
    1,
    'the poll resumes when the tab is visible again',
  );
});

test('the open order can be cancelled', async () => {
  const { registry, calls } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url, init) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, idleStatus);
      if (url === '/api/v1/billing/api/orders' && init.method === 'POST') {
        return jsonResponse(201, {
          orderId: 'api-example.com-1',
          reference: 'ref-1',
          checkoutUrl: 'https://checkout.aipay.im/order/ref-1',
          amount: '29',
          asset: 'USDC',
          chainKey: 'base',
          expiresAt: '2026-11-25T10:15:00.000Z',
        });
      }
      if (url.endsWith('/cancel')) return jsonResponse(200, { cancelled: true });
      return jsonResponse(200, {});
    },
  });
  await flush();

  registry.get('[data-oa-buy]').dispatch('click');
  await flush();

  registry.get('[data-oa-cancel]').dispatch('click');
  await flush();

  const cancel = calls.find((c) => c.url.endsWith('/cancel'));
  assert.ok(cancel, 'the order must be cancelled');
  assert.equal(cancel.init.method, 'POST');
  assert.equal(cancel.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(registry.get('[data-oa-order]').hidden, true);
  assert.equal(registry.get('[data-oa-status]').textContent, 'The order was cancelled.');
});

test('the error codes of the billing endpoints are turned into sentences', async () => {
  const { registry } = setup({
    storage: { [`afr-owner-mail-${DOMAIN}`]: TOKEN },
    fetchImpl: async (url, init) => {
      if (url.startsWith('/api/v1/api/status')) return jsonResponse(200, idleStatus);
      if (url === '/api/v1/billing/api/orders' && init.method === 'POST') {
        return jsonResponse(409, { error: 'order_pending' });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  registry.get('[data-oa-buy]').dispatch('click');
  await flush();

  assert.equal(
    registry.get('[data-oa-status]').textContent,
    'There is already an open plan order for this site — finish or cancel it first.',
  );
  assert.equal(registry.get('[data-oa-status]').dataset.tone, 'error');
  /* the button is usable again */
  assert.equal(registry.get('[data-oa-buy]').disabled, false);
});

test('without a management token the panel shows no buttons', async () => {
  const { registry, calls } = setup({
    fetchImpl: async () => jsonResponse(200, idleStatus),
  });
  await flush();

  assert.equal(registry.get('[data-oa-state="locked"]').hidden, false);
  assert.equal(registry.get('[data-oa-state="inactive"]').hidden, true);
  assert.equal(calls.length, 0, 'no request without a token');
});
