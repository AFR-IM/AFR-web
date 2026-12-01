// test/api-plan.test.ts — the L3 data-API plan: purchase, grant, budget.
//
// Covered here:
//   * the order ($29 / 30 days, purpose='api', ledger first, provider call
//     carries the User-Agent and 'manual' redirect like every AIPAY call);
//   * idempotency: one open order per domain, a replayed POST reuses the
//     ledger row, a cancelled order frees the slot;
//   * only a webhook-confirmed payment grants the plan — an unpaid order
//     grants nothing, a replayed webhook cannot extend the plan twice, and
//     the plan never leaks into Pro (and Pro never leaks into the plan);
//   * the budget mapping: the plan buys the paid API budget (10k/300k) and
//     a site without either entitlement keeps the free budget (100/3k);
//   * the key: plaintext exactly once, hash in the database, a revoked key
//     stops resolving, the order/status endpoints answer 401 without the
//     management token;
//   * the admin fallback: manual issue (one audit row, replay-safe) and
//     plan revocation;
//   * schema.sql and migrations/api-entitlements.sql build the same objects.
//
// Payment never touches the score: nothing in this file writes a site row.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  API_KEY_MONTHLY_QUOTA_LIMITS,
  API_KEY_QUOTA_LIMITS,
  enforceApiKeyQuota,
  hashApiKey,
  resolveApiKey,
} from '../src/api-key.ts';
import { hashToken } from '../src/email.ts';
import { RateLimiter, memoryStore } from '../src/rate-limit.ts';
import { DEFAULT_API_TERM_DAYS, grantApiForConfirmedOrders, syncApiEntitlementFromBilling } from '../src/api-entitlements.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const WEBHOOK_SECRET = 'test-hook-secret';
const MERCHANT_KEY = 'test-merchant-key';
const ENV = { AIPAY_API_KEY: MERCHANT_KEY, AIPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
const CHECKOUT = 'https://aipay.im/en/pay?intent=api-plan-test';
const REFERENCE = 'ap_apiplantest12345';
const MANAGE_TOKEN = 'manage-token-example-com';
const DAY_MS = 86_400_000;
/** The price of one plan term — asserted against the contract everywhere. */
const PRICE = '29';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Fixture {
  app: ReturnType<typeof createApp>;
  raw: ReturnType<typeof openSeededDb>['raw'];
  db: ReturnType<typeof openSeededDb>['db'];
  token: string;
}

async function fixture(t: TestContext, extraDomains: string[] = []): Promise<Fixture> {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  raw.exec(readFileSync(new URL('../migrations/api-key-quota.sql', import.meta.url), 'utf8'));
  const insert = raw.prepare(
    `INSERT INTO owner_emails
       (domain, email_cipher, email_hash, manage_token_hash, verified_at, created_at, updated_at)
     VALUES (?, 'fixture-cipher', 'fixture-hash', ?, '2026-11-11', '2026-11-11', '2026-11-11')`,
  );
  insert.run('example.com', await hashToken(MANAGE_TOKEN));
  for (const domain of extraDomains) insert.run(domain, await hashToken(`token-${domain}`));
  return { app: createApp({ db }), db, raw, token: MANAGE_TOKEN };
}

interface SeenRequest {
  url: string;
  method: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  redirect?: string;
}

/** Mock the payment provider. `handler` answers every call. */
function mockAipay(t: TestContext, handler: (seen: SeenRequest) => Response): SeenRequest[] {
  const seen: SeenRequest[] = [];
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const record: SeenRequest = {
      url,
      method: init?.method ?? 'GET',
      body,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ),
      redirect: init?.redirect,
    };
    seen.push(record);
    return handler(record);
  });
  return seen;
}

/** The provider's answer to a new order (amount follows the product). */
function createdOrder(merchantOrderId: string): Response {
  return Response.json({
    order: {
      reference: REFERENCE,
      status: 'pending',
      merchantOrderId,
      amount: PRICE,
      asset: 'USDC',
      chainKey: 'base',
      checkoutUrl: CHECKOUT,
      expiresAt: Date.now() + 900_000,
    },
  });
}

/** The provider's answer to a confirmed order. */
function confirmedOrder(merchantOrderId: string): Response {
  return Response.json({
    order: {
      reference: REFERENCE,
      status: 'confirmed',
      merchantOrderId,
      amount: PRICE,
      asset: 'USDC',
      chainKey: 'base',
      checkoutUrl: CHECKOUT,
      expiresAt: Date.now() + 900_000,
      confirmedAt: Date.now(),
      txHash: '0x' + 'a'.repeat(64),
    },
  });
}

/** A new order is pending, the same order reads back confirmed — what the
 * webhook verifies the payment with. */
function mockProvider(t: TestContext): SeenRequest[] {
  let merchantOrderId = '';
  return mockAipay(t, request => {
    if (request.method === 'POST') {
      merchantOrderId = String(request.body.merchantOrderId ?? '');
      return createdOrder(merchantOrderId);
    }
    return confirmedOrder(merchantOrderId);
  });
}

function order(app: Fixture['app'], body: unknown, token: string | null = MANAGE_TOKEN): Promise<Response> {
  return app.request('/api/v1/billing/api/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }, ENV);
}

/** A signed webhook that confirms the order. */
function signedWebhook(merchantOrderId: string, now = Date.now()): { body: string; headers: Headers } {
  const event = 'order.confirmed';
  const payload = {
    event,
    delivery: { id: 7 },
    order: {
      reference: REFERENCE,
      status: 'confirmed',
      merchantOrderId,
      amount: PRICE,
      asset: 'USDC',
      chainKey: 'base',
      checkoutUrl: CHECKOUT,
      confirmedAt: now,
      txHash: '0x' + 'b'.repeat(64),
    },
  };
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.`).update(body).digest('hex');
  const headers = new Headers({
    'content-type': 'application/json',
    'x-aipay-event': event,
    'x-aipay-delivery': '7',
    'x-aipay-timestamp': timestamp,
    'x-aipay-signature': `sha256=${signature}`,
  });
  return { body, headers };
}

function postWebhook(app: Fixture['app'], merchantOrderId: string): Promise<Response> {
  const { body, headers } = signedWebhook(merchantOrderId);
  return app.request('/api/v1/_aipay/webhook', { method: 'POST', headers, body }, ENV);
}

function apiStatus(app: Fixture['app'], token: string | null = MANAGE_TOKEN, domain = 'example.com'): Promise<Response> {
  return app.request(`/api/v1/api/status?domain=${encodeURIComponent(domain)}`, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  }, ENV);
}

function issueKey(app: Fixture['app'], domain = 'example.com'): Promise<Response> {
  return app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MANAGE_TOKEN}` },
    body: JSON.stringify({ domain }),
  }, ENV);
}

// ---------------------------------------------------------------------------
// The order
// ---------------------------------------------------------------------------

test('the product sells 30 days of the data-API plan for 29 USDC', async (t) => {
  const { app, raw } = await fixture(t);
  const seen = mockAipay(t, request => createdOrder(String(request.body.merchantOrderId)));
  assert.equal(DEFAULT_API_TERM_DAYS, 30);

  const res = await order(app, { domain: 'example.com' });
  assert.equal(res.status, 201);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.amount, PRICE);
  assert.equal(body.asset, 'USDC');
  assert.equal(body.chainKey, 'base');
  assert.equal(body.reference, REFERENCE);
  assert.equal(body.checkoutUrl, CHECKOUT);
  assert.ok(Date.parse(String(body.expiresAt)) > 0);
  assert.match(String(body.orderId), /^api-example\.com-/);

  // The provider call: price, term-bearing description, return link — and the
  // two edge-only options that keep the order alive (UA, 'manual' redirect).
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.body.amount, PRICE);
  assert.equal(seen[0]!.body.asset, 'USDC');
  assert.equal(seen[0]!.body.chainKey, 'base');
  assert.equal(seen[0]!.body.ttlSeconds, 900);
  assert.equal(seen[0]!.body.description, 'AFR Data API · example.com');
  assert.equal(seen[0]!.body.returnUrl, 'https://afr.im/owner/example.com/');
  assert.ok(seen[0]!.headers['user-agent'], 'the provider call must carry a User-Agent');
  assert.equal(seen[0]!.redirect, 'manual');

  // The ledger row: written first, with the product's term.
  const row = raw.prepare('SELECT * FROM billing_orders').get() as Record<string, unknown>;
  assert.equal(row.purpose, 'api');
  assert.equal(row.subject_id, 'example.com');
  assert.equal(row.amount, PRICE);
  assert.equal(row.asset, 'USDC');
  assert.equal(row.chain_key, 'base');
  assert.equal(row.term_days, 30);
  assert.equal(row.status, 'pending');
  assert.equal(row.aipay_reference, REFERENCE);
  assert.equal(row.checkout_url, CHECKOUT);
});

test('one open order per domain: a second checkout is refused, a cancel frees the slot', async (t) => {
  const { app, raw } = await fixture(t);
  // A unique provider reference per order (aipay_reference is unique in the
  // ledger, exactly as AIPAY mints them).
  mockAipay(t, request => {
    if (request.method === 'POST' && request.url.endsWith('/v1/orders')) {
      return Response.json({ order: {
        reference: `ap_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
        status: 'pending',
        merchantOrderId: String(request.body.merchantOrderId ?? ''),
        amount: PRICE, asset: 'USDC', chainKey: 'base',
        checkoutUrl: CHECKOUT,
        expiresAt: Date.now() + 900_000,
      } });
    }
    return Response.json({ ok: true });
  });

  assert.equal((await order(app, { domain: 'example.com' })).status, 201);
  // The replayed POST is idempotent: the same open row answers 409, no second
  // provider call is made.
  const second = await order(app, { domain: 'example.com' });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: 'order_pending' });

  const reference = (raw.prepare('SELECT aipay_reference FROM billing_orders').get() as { aipay_reference: string }).aipay_reference;
  const cancel = await app.request(`/api/v1/billing/api/orders/${reference}/cancel`, {
    method: 'POST', headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { cancelled: true });

  // The slot is free again — a new order can be created.
  assert.equal((await order(app, { domain: 'example.com' })).status, 201);
  const rows = raw.prepare('SELECT status FROM billing_orders ORDER BY id').all() as { status: string }[];
  assert.deepEqual(rows.map(row => row.status), ['cancelled', 'pending']);
});

test('the order routes refuse without the management token', async (t) => {
  const { app } = await fixture(t);
  mockProvider(t);

  const anonymous = await order(app, { domain: 'example.com' }, null);
  assert.equal(anonymous.status, 401);
  const stranger = await order(app, { domain: 'example.com' }, 'not-the-token');
  assert.equal(stranger.status, 401);

  // A real order, read by somebody else's token: 401. The management token
  // of the buyer is the only key to the order's state.
  const created = await (await order(app, { domain: 'example.com' })).json() as { reference: string };
  const read = await app.request(`/api/v1/billing/api/orders/${created.reference}`, {
    headers: { authorization: 'Bearer not-the-token' },
  }, ENV);
  assert.equal(read.status, 401);
  const missing = await app.request('/api/v1/billing/api/orders/ap_nothinghere00000', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(missing.status, 404);
  const status = await apiStatus(app, null);
  assert.equal(status.status, 401);
});

// ---------------------------------------------------------------------------
// Only the webhook grants the plan
// ---------------------------------------------------------------------------

test('only a confirmed webhook grants the plan; a replay cannot extend it', async (t) => {
  const { app, raw } = await fixture(t);
  mockProvider(t);

  const created = await (await order(app, { domain: 'example.com' })).json() as { orderId: string };

  // An unpaid order grants nothing: the plan is off, the budget is free.
  const before = raw.prepare('SELECT count(*) AS n FROM api_entitlement_events').get() as { n: number };
  assert.equal(before.n, 0, 'an unpaid order grants nothing');
  const unpaid = await (await apiStatus(app)).json() as {
    api: { active: boolean; expiresAt: string | null }; quota: { tier: string; limit: number };
  };
  assert.equal(unpaid.api.active, false);
  assert.equal(unpaid.quota.tier, 'free');
  assert.equal(unpaid.quota.limit, API_KEY_QUOTA_LIMITS.free);

  const hook = await postWebhook(app, created.orderId);
  assert.equal(hook.status, 200);
  assert.deepEqual(await hook.json(), { ok: true, result: 'applied' });

  const ledger = raw.prepare('SELECT status FROM billing_orders').get() as { status: string };
  assert.equal(ledger.status, 'confirmed');

  const status = await (await apiStatus(app)).json() as {
    api: { active: boolean; expiresAt: string; termDays: number; source: string };
    quota: { tier: string; limit: number; monthLimit: number; day: number | null; month: number | null };
  };
  assert.equal(status.api.active, true);
  assert.equal(status.api.termDays, 30);
  assert.equal(status.api.source, created.orderId);
  const expiresAt = Date.parse(status.api.expiresAt);
  assert.ok(expiresAt > Date.now() + 29 * DAY_MS, 'the term is about 30 days long');
  assert.ok(expiresAt < Date.now() + 31 * DAY_MS);
  // The plan buys the paid budget.
  assert.equal(status.quota.tier, 'pro');
  assert.equal(status.quota.limit, API_KEY_QUOTA_LIMITS.pro);
  assert.equal(status.quota.monthLimit, API_KEY_MONTHLY_QUOTA_LIMITS.pro);
  assert.equal(status.quota.day, 0, 'no call has been counted yet');

  // The plan is NOT Pro: no owner-side perk leaks across.
  const pro = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json() as { pro: { active: boolean } };
  assert.equal(pro.pro.active, false, 'a data-API plan never grants Pro');

  // The replay must not extend the plan.
  const replay = await postWebhook(app, created.orderId);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ok: true, result: 'duplicate' });
  const again = await (await apiStatus(app)).json() as { api: { expiresAt: string } };
  assert.equal(again.api.expiresAt, status.api.expiresAt, 'the replay did not extend the term');
  const events = raw.prepare('SELECT count(*) AS n FROM api_entitlement_events').get() as { n: number };
  assert.equal(events.n, 1, 'one grant event per order');
});

test('the daily sweep grants a confirmed order the webhook never saw', async (t) => {
  const { app, raw, db } = await fixture(t);
  // A confirmed ledger row without any event — the shape a lost webhook
  // leaves behind.
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status, created_at, updated_at)
     VALUES ('api-example.com-sweep', 'api', 'example.com', '29', 'USDC', 'base', 30, 'confirmed',
             '2026-11-11', '2026-11-11')`,
  ).run();

  assert.equal(await grantApiForConfirmedOrders(db), 1);
  const status = await (await apiStatus(app)).json() as { api: { active: boolean; source: string } };
  assert.equal(status.api.active, true);
  assert.equal(status.api.source, 'api-example.com-sweep');
  // Idempotent: a second sweep grants nothing new.
  assert.equal(await grantApiForConfirmedOrders(db), 0);
});

// ---------------------------------------------------------------------------
// The budget: paid after the plan, free without it
// ---------------------------------------------------------------------------

test('the plan upgrades the key budget to paid; a site without it stays free', async (t) => {
  const { app, db, raw } = await fixture(t, ['coolsite.io']);
  mockProvider(t);

  // A key issued before the purchase is a free key…
  const first = await issueKey(app);
  assert.equal(first.status, 201);
  const { key } = await first.json() as { key: string };
  const freeDecision = await enforceApiKeyQuota(db, undefined, key);
  assert.equal(freeDecision.tier, 'free');
  assert.equal(freeDecision.limit, API_KEY_QUOTA_LIMITS.free);
  assert.equal(freeDecision.monthLimit, API_KEY_MONTHLY_QUOTA_LIMITS.free);
  assert.equal(freeDecision.allowed, true);

  // …and the very same key becomes paid once the plan is confirmed.
  const created = await (await order(app, { domain: 'example.com' })).json() as { orderId: string };
  await postWebhook(app, created.orderId);

  const paidDecision = await enforceApiKeyQuota(db, undefined, key);
  assert.equal(paidDecision.allowed, true);
  assert.equal(paidDecision.tier, 'pro', 'the live plan sets the budget, not the stored tier');
  assert.equal(paidDecision.limit, API_KEY_QUOTA_LIMITS.pro);
  assert.equal(paidDecision.monthLimit, API_KEY_MONTHLY_QUOTA_LIMITS.pro);
  assert.equal(paidDecision.counted, true);

  // Rotating after the purchase records the paid tier on the new row.
  const rotated = await issueKey(app);
  const second = await rotated.json() as { tier: string };
  assert.equal(second.tier, 'pro');
  const stored = raw.prepare('SELECT tier FROM api_keys ORDER BY created_at DESC LIMIT 1').get() as { tier: string };
  assert.equal(stored.tier, 'pro');

  // Another site bought nothing: its key keeps the free budget.
  const other = await app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer token-coolsite.io' },
    body: JSON.stringify({ domain: 'coolsite.io' }),
  }, ENV);
  assert.equal(other.status, 201);
  const otherKey = (await other.json() as { key: string }).key;
  const otherDecision = await enforceApiKeyQuota(db, undefined, otherKey);
  assert.equal(otherDecision.tier, 'free');
  assert.equal(otherDecision.limit, API_KEY_QUOTA_LIMITS.free);
  assert.equal(otherDecision.monthLimit, API_KEY_MONTHLY_QUOTA_LIMITS.free);
});

// ---------------------------------------------------------------------------
// The key: plaintext once, revocation, and the human gate
// ---------------------------------------------------------------------------

test('the key plaintext is returned exactly once and never stored', async (t) => {
  const { app, raw } = await fixture(t);
  mockAipay(t, () => assert.fail('no payment provider call expected'));

  const issued = await issueKey(app);
  assert.equal(issued.status, 201);
  const { key } = await issued.json() as { key: string };
  assert.match(key, /^afr_[0-9a-f]{32}$/);

  // Only the hash is in the database.
  const stored = raw.prepare('SELECT key_hash FROM api_keys WHERE revoked_at IS NULL').get() as { key_hash: string };
  assert.equal(stored.key_hash, await hashApiKey(key));
  assert.notEqual(stored.key_hash, key);

  // No later answer ever carries the plaintext again.
  const status = await (await apiStatus(app)).json();
  const proStatus = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json();
  assert.ok(!JSON.stringify(status).includes(key), 'api/status never echoes the key');
  assert.ok(!JSON.stringify(proStatus).includes(key), 'pro/status never echoes the key');
});

test('a revoked key stops resolving and the order routes answer 401 without a token', async (t) => {
  const { app, db, raw } = await fixture(t);
  mockProvider(t);

  const issued = await issueKey(app);
  const { key } = await issued.json() as { key: string };
  assert.ok(await resolveApiKey(db, key), 'a fresh key resolves');

  const revoked = await app.request('/api/v1/pro/api-key?domain=example.com', {
    method: 'DELETE', headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(revoked.status, 200);

  // Revoked and unknown are indistinguishable from the outside: no resolve,
  // no quota counting, no human-gate exemption.
  assert.equal(await resolveApiKey(db, key), null, 'a revoked key resolves to nothing');
  const decision = await enforceApiKeyQuota(db, undefined, key);
  assert.equal(decision.keyHash, null);
  assert.equal(decision.counted, false);

  // Without a live key the human gate applies again (secret configured, the
  // siteverify answer never arrives: no token in the body).
  const gated = createApp({ db, turnstileFetch: (async () => Response.json({ success: true })) as typeof fetch });
  const submit = await gated.request('/api/v1/submissions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-afr-agent-key': key },
    body: JSON.stringify({ domain: 'brandnew.test' }),
  }, { TURNSTILE_SECRET: 'test-secret' });
  assert.equal(submit.status, 400);
  assert.equal((await submit.json() as { error: string }).error, 'turnstile_failed');

  // The billing routes refuse a missing or foreign management token with 401.
  const noToken = await order(app, { domain: 'example.com' }, null);
  assert.equal(noToken.status, 401);
  const created = await (await order(app, { domain: 'example.com' })).json() as { reference: string };
  const foreign = await app.request(`/api/v1/billing/api/orders/${created.reference}`, {
    headers: { authorization: 'Bearer not-the-token' },
  }, ENV);
  assert.equal(foreign.status, 401);
  const statusNoToken = await apiStatus(app, null);
  assert.equal(statusNoToken.status, 401);
  // The stored row keeps no plaintext anywhere.
  const rows = raw.prepare('SELECT key_hash FROM api_keys').all() as { key_hash: string }[];
  assert.ok(rows.every(row => row.key_hash !== key));
});

// ---------------------------------------------------------------------------
// Rate limiting (per site per UTC day, authenticated attempts only)
// ---------------------------------------------------------------------------

test('data-API order attempts are rate-limited per site per day', async (t) => {
  const { db } = await fixture(t, ['coolsite.io']);
  mockAipay(t, request => Response.json({ order: {
    reference: `ap_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    status: 'pending',
    merchantOrderId: String(request.body.merchantOrderId),
    amount: PRICE, asset: 'USDC', chainKey: 'base',
    checkoutUrl: CHECKOUT,
    expiresAt: Date.now() + 900_000,
  } }));
  const limited = createApp({
    db,
    apiOrderLimit: new RateLimiter(memoryStore(), 1, DAY_MS, 'test-api-limit'),
  });

  // An outsider's attempts spend none of the site's budget.
  for (let i = 0; i < 3; i++) {
    const outsider = await order(limited, { domain: 'example.com' }, 'not-the-token');
    assert.equal(outsider.status, 401);
  }
  assert.equal((await order(limited, { domain: 'example.com' })).status, 201);
  const second = await order(limited, { domain: 'example.com' });
  assert.equal(second.status, 429);
  const body = await second.json() as { error: string; scope: string };
  assert.equal(body.error, 'rate_limited');
  assert.equal(body.scope, 'domain');
  assert.ok(second.headers.get('retry-after'));
  // Another site keeps its own budget.
  assert.equal((await order(limited, { domain: 'coolsite.io' }, 'token-coolsite.io')).status, 201);
});

// ---------------------------------------------------------------------------
// The administrator's fallback
// ---------------------------------------------------------------------------

async function adminFixture(t: TestContext): Promise<{
  app: ReturnType<typeof createApp>;
  raw: ReturnType<typeof openSeededDb>['raw'];
  db: ReturnType<typeof openSeededDb>['db'];
  cookie: string;
}> {
  const { app, raw, db } = await fixture(t);
  const env = {
    ADMIN_LOGIN_EMAIL: 'operator@example.com',
    ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  };
  const response = await app.request('https://afr.im/admin/login', {
    method: 'POST',
    headers: { Origin: 'https://afr.im' },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL, password: env.ADMIN_LOGIN_SECRET }),
  }, env);
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  return { app, raw, db, cookie };
}

const ADMIN_ENV = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
};

test('the admin can issue a key by hand: one audit row, plaintext once, replay-safe', async (t) => {
  const { app, raw, cookie } = await adminFixture(t);
  const requestId = crypto.randomUUID();
  const response = await app.request('https://afr.im/admin/commercial/api-key/issue', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://afr.im' },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com' }),
  }, ADMIN_ENV);
  assert.equal(response.status, 200);
  const html = await response.text();
  const key = html.match(/afr_[0-9a-f]{32}/)?.[0];
  assert.ok(key, 'the answer page shows the plaintext exactly once');

  // The database stores the hash, not the key.
  const stored = raw.prepare('SELECT key_hash, domain FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .get() as { key_hash: string; domain: string };
  assert.equal(stored.key_hash, await hashApiKey(key!));
  assert.equal(stored.domain, 'example.com');

  // One audit row for the action.
  const audit = raw.prepare(
    `SELECT request_id, target FROM admin_audit WHERE action = 'apikey.issue'`,
  ).all() as { request_id: string; target: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, requestId);
  assert.equal(audit[0]!.target, `apikey:${stored.key_hash}`);

  // The same request id cannot act twice.
  const replay = await app.request('https://afr.im/admin/commercial/api-key/issue', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://afr.im' },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com' }),
  }, ADMIN_ENV);
  assert.equal(replay.status, 303);
  assert.equal(replay.headers.get('location'), '/admin/commercial?notice=replayed');
  const keys = raw.prepare('SELECT count(*) AS n FROM api_keys').get() as { n: number };
  assert.equal(keys.n, 1, 'the replay did not issue a second key');
});

test('the admin can revoke a data-API plan: one revoke event and one audit row', async (t) => {
  const { app, raw, db, cookie } = await adminFixture(t);
  // The plan exists because an order was confirmed.
  const orderId = 'api-example.com-adminrevoke';
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status, created_at, updated_at)
     VALUES (?, 'api', 'example.com', '29', 'USDC', 'base', 30, 'confirmed', '2026-11-11', '2026-11-11')`,
  ).run(orderId);
  assert.equal(await syncApiEntitlementFromBilling(db, orderId), true);

  const requestId = crypto.randomUUID();
  const response = await app.request('https://afr.im/admin/commercial/api/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://afr.im' },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com' }),
  }, ADMIN_ENV);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/admin/commercial?notice=api_revoked');

  const event = raw.prepare(
    `SELECT source_merchant_order_id, subject_id, kind FROM api_entitlement_events WHERE kind = 'revoke'`,
  ).get() as { source_merchant_order_id: string; subject_id: string; kind: string };
  assert.equal(event.subject_id, 'example.com');
  assert.equal(event.source_merchant_order_id, `admin:${requestId}`);

  const audit = raw.prepare(`SELECT request_id FROM admin_audit WHERE action = 'api.revoke'`).all();
  assert.equal(audit.length, 1);

  // The plan is over: the status page says so and the budget drops back.
  const status = await (await apiStatus(app)).json() as {
    api: { active: boolean }; quota: { tier: string; limit: number };
  };
  assert.equal(status.api.active, false);
  assert.equal(status.quota.tier, 'free');
  assert.equal(status.quota.limit, API_KEY_QUOTA_LIMITS.free);
});

test('the commercial board renders the data-API plans and both order kinds', async (t) => {
  const { app, raw, db, cookie } = await adminFixture(t);
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status, created_at, updated_at)
     VALUES ('api-example.com-board', 'api', 'example.com', '29', 'USDC', 'base', 30, 'confirmed',
             '2026-11-11', '2026-11-11')`,
  ).run();
  await syncApiEntitlementFromBilling(db, 'api-example.com-board');

  const response = await app.request('https://afr.im/admin/commercial', {
    headers: { Cookie: cookie },
  }, ADMIN_ENV);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Data API 权益/);
  assert.match(html, /api-example\.com-board/);
  assert.match(html, /撤销 Data API/);
  assert.match(html, /发放密钥/);
});

// ---------------------------------------------------------------------------
// The migration
// ---------------------------------------------------------------------------

test('schema.sql and migrations/api-entitlements.sql create the same plan objects', () => {
  const names = [
    'api_entitlement_events',
    'idx_api_entitlement_events_order_term',
    'idx_api_entitlement_events_order_revoke',
    'idx_api_entitlement_events_subject',
  ];
  const sqlOf = (db: DatabaseSync) =>
    db.prepare(`SELECT name, type, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`)
      .all(...names) as { name: string; type: string; sql: string }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    fromMigration.exec(readFileSync(new URL('../migrations/api-entitlements.sql', import.meta.url), 'utf8'));
    assert.equal(sqlOf(fromSchema).length, names.length);
    assert.deepEqual(sqlOf(fromSchema), sqlOf(fromMigration));
  } finally {
    fromSchema.close();
    fromMigration.close();
  }

  // The migration is repeatable (the production apply may be re-run).
  const repeat = new DatabaseSync(':memory:');
  try {
    const migration = readFileSync(new URL('../migrations/api-entitlements.sql', import.meta.url), 'utf8');
    repeat.exec(migration);
    repeat.exec(migration);
    assert.equal(sqlOf(repeat).length, names.length);
  } finally {
    repeat.close();
  }
});
