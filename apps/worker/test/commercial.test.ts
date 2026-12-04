// test/commercial.test.ts — the paid side of afr.im.
//
// Covered here:
//   * the Pro order (created in the ledger first, then at AIPAY);
//   * the failure paths of the order (no credentials, unknown domain, an
//     order that is already open, an unreachable payment provider);
//   * the webhook that confirms an order and grants the Pro term, and the
//     replay that must not extend the term twice;
//   * the Pro status and the machine key (issued once, rotated, revoked);
//   * the daily quota of a machine key.
//
// The score is never touched: a paid site is not a better-scored site.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { API_KEY_QUOTA_LIMITS, apiKeyUsagePeriods, hashApiKey, readDomainApiKeyUsage } from '../src/api-key.ts';
import { hashToken } from '../src/email.ts';
import { RateLimiter, memoryStore } from '../src/rate-limit.ts';
import { DEFAULT_PRO_TERM_DAYS } from '../src/entitlements.ts';
import { resolveSiteKey } from '../src/commercial.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const WEBHOOK_SECRET = 'test-hook-secret';
const MERCHANT_KEY = 'test-merchant-key';
const ENV = { AIPAY_API_KEY: MERCHANT_KEY, AIPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
const CHECKOUT = 'https://aipay.im/en/pay?intent=commercial-test';
const REFERENCE = 'ap_commercialorder1234';
const MANAGE_TOKEN = 'manage-token-example-com';
const DAY_MS = 86_400_000;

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
  // The counters of the machine keys live in the database (the migration has
  // to be applied before the quota can be counted at all).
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

/** The provider's answer to a new order. */
function createdOrder(merchantOrderId: string): Response {
  return Response.json({
    order: {
      reference: REFERENCE,
      status: 'pending',
      merchantOrderId,
      amount: '12',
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
      amount: '12',
      asset: 'USDC',
      chainKey: 'base',
      checkoutUrl: CHECKOUT,
      expiresAt: Date.now() + 900_000,
      confirmedAt: Date.now(),
      txHash: '0x' + 'a'.repeat(64),
    },
  });
}

/** The provider: a new order is pending, the same order is confirmed when
 * it is read back (this is what the webhook verifies the payment with). */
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
  return app.request('/api/v1/billing/pro/orders', {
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
      amount: '12',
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

// ---------------------------------------------------------------------------
// POST /api/v1/billing/pro/orders
// ---------------------------------------------------------------------------

test('the product sells 30 days of Pro for 12 USDC', async (t) => {
  const { app, raw } = await fixture(t);
  mockAipay(t, request => createdOrder(String(request.body.merchantOrderId)));
  assert.equal(DEFAULT_PRO_TERM_DAYS, 30);
  assert.equal((await order(app, { domain: 'example.com' })).status, 201);
  const row = raw.prepare('SELECT amount, asset, chain_key, term_days FROM billing_orders').get() as {
    amount: string; asset: string; chain_key: string; term_days: number;
  };
  assert.equal(row.amount, '12');
  assert.equal(row.asset, 'USDC');
  assert.equal(row.chain_key, 'base');
  assert.equal(row.term_days, 30);
});

test('a Pro order is written to the ledger first and answers with the checkout', async (t) => {
  const { app, raw, token } = await fixture(t);
  const seen = mockAipay(t, request => createdOrder(String(request.body.merchantOrderId)));

  const res = await order(app, { domain: 'example.com' }, token);
  assert.equal(res.status, 201);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.amount, '12');
  assert.equal(body.asset, 'USDC');
  assert.equal(body.chainKey, 'base');
  assert.equal(body.reference, REFERENCE);
  assert.equal(body.checkoutUrl, CHECKOUT);
  assert.ok(Date.parse(String(body.expiresAt)) > 0);
  assert.match(String(body.orderId), /^pro-example\.com-/);

  // What the merchant was asked for.
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.body.amount, '12');
  assert.equal(seen[0]!.body.asset, 'USDC');
  assert.equal(seen[0]!.body.chainKey, 'base');
  assert.equal(seen[0]!.body.ttlSeconds, 900);
  assert.equal(seen[0]!.body.description, 'AFR Pro · example.com');
  assert.equal(seen[0]!.body.returnUrl, 'https://afr.im/owner/example.com/');
  // A Worker sends no User-Agent by default and the provider's edge
  // rejects such a request (403 / Cloudflare 1010) — the order would die
  // before the ledger ever saw a reference.
  assert.ok(seen[0]!.headers['user-agent'], 'the provider call must carry a User-Agent');
  // `'error'` is a Node option and not implemented at the edge: a Worker
  // throws before the request is sent, so the order never reaches the
  // provider. `'manual'` is the Workers equivalent of "do not follow".
  assert.notEqual(seen[0]!.redirect, 'error');
  assert.equal(seen[0]!.redirect, 'manual');
  assert.equal(seen[0]!.body.merchantOrderId, body.orderId);

  // The ledger row: pending, with the term of the product (30 days).
  const row = raw.prepare('SELECT * FROM billing_orders').get() as Record<string, unknown>;
  assert.equal(row.merchant_order_id, body.orderId);
  assert.equal(row.purpose, 'pro');
  assert.equal(row.subject_id, 'example.com');
  assert.equal(row.amount, '12');
  assert.equal(row.asset, 'USDC');
  assert.equal(row.chain_key, 'base');
  assert.equal(row.term_days, 30);
  assert.equal(row.status, 'pending');
  assert.equal(row.aipay_reference, REFERENCE);
  assert.equal(row.checkout_url, CHECKOUT);
});

test('an order without credentials, without a body or without a domain is refused', async (t) => {
  const { app, token } = await fixture(t);
  mockAipay(t, () => assert.fail('no payment provider call expected'));

  const malformed = await app.request('/api/v1/billing/pro/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: '{not json',
  }, ENV);
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'invalid_json' });

  const noDomain = await order(app, { domain: 42 });
  assert.equal(noDomain.status, 400);
  assert.deepEqual(await noDomain.json(), { error: 'invalid_domain' });

  const badDomain = await order(app, { domain: 'not_a_domain' });
  assert.equal(badDomain.status, 400);
  assert.deepEqual(await badDomain.json(), { error: 'invalid_domain' });

  // No credentials: the billing service is not configured.
  const unconfigured = await app.request('/api/v1/billing/pro/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ domain: 'example.com' }),
  }, { AIPAY_WEBHOOK_SECRET: WEBHOOK_SECRET });
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { error: 'billing_not_configured' });
});

test('a request without the management token is refused', async (t) => {
  const { app } = await fixture(t);
  mockAipay(t, () => assert.fail('no payment provider call expected'));
  const anonymous = await order(app, { domain: 'example.com' }, null);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: 'unauthorized' });
  const stranger = await order(app, { domain: 'example.com' }, 'not-the-token');
  assert.equal(stranger.status, 401);
});

test('a domain AFR does not list cannot buy Pro', async (t) => {
  const { app } = await fixture(t, ['ghost.example']);
  mockAipay(t, () => assert.fail('no payment provider call expected'));
  const res = await app.request('/api/v1/billing/pro/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer token-ghost.example' },
    body: JSON.stringify({ domain: 'ghost.example' }),
  }, ENV);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'unknown_domain' });
});

test('a domain with an open order cannot open a second one', async (t) => {
  const { app } = await fixture(t);
  mockAipay(t, request => createdOrder(String(request.body.merchantOrderId)));
  assert.equal((await order(app, { domain: 'example.com' })).status, 201);
  const second = await order(app, { domain: 'example.com' });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: 'order_pending' });
});

test('an unreachable payment provider cancels the ledger row', async (t) => {
  const { app, raw } = await fixture(t);
  mockAipay(t, () => Response.json({ error: { code: 'upstream_down' } }, { status: 502 }));
  const res = await order(app, { domain: 'example.com' });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'billing_unavailable' });
  const row = raw.prepare('SELECT status FROM billing_orders').get() as { status: string };
  assert.equal(row.status, 'cancelled', 'an order nobody can pay for leaves the ledger');
});

// ---------------------------------------------------------------------------
// The webhook grants the term
// ---------------------------------------------------------------------------

test('a confirmed webhook grants a 30-day Pro term and a replay cannot extend it', async (t) => {
  const { app, raw } = await fixture(t);
  mockProvider(t);

  const created = await (await order(app, { domain: 'example.com' })).json() as { orderId: string };
  const before = raw.prepare('SELECT count(*) AS n FROM pro_entitlement_events').get() as { n: number };
  assert.equal(before.n, 0, 'an unpaid order grants nothing');

  const hook = await postWebhook(app, created.orderId);
  assert.equal(hook.status, 200);
  assert.deepEqual(await hook.json(), { ok: true, result: 'applied' });

  const ledger = raw.prepare('SELECT status FROM billing_orders').get() as { status: string };
  assert.equal(ledger.status, 'confirmed');

  const status = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json() as { pro: { active: boolean; expiresAt: string; termDays: number; source: string } };
  assert.equal(status.pro.active, true);
  assert.equal(status.pro.termDays, 30);
  assert.equal(status.pro.source, created.orderId);
  const expiresAt = Date.parse(status.pro.expiresAt);
  assert.ok(expiresAt > Date.now() + 29 * DAY_MS, 'the term is about 30 days long');
  assert.ok(expiresAt < Date.now() + 31 * DAY_MS);

  // The replay of the same delivery must not extend the term.
  const replay = await postWebhook(app, created.orderId);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ok: true, result: 'duplicate' });
  const again = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json() as { pro: { expiresAt: string } };
  assert.equal(again.pro.expiresAt, status.pro.expiresAt, 'the replay did not extend the term');
  const events = raw.prepare('SELECT count(*) AS n FROM pro_entitlement_events').get() as { n: number };
  assert.equal(events.n, 1, 'one grant event per order');
});

// ---------------------------------------------------------------------------
// The order and the Pro status
// ---------------------------------------------------------------------------

test('the order page answers with the state of the order and of the Pro term', async (t) => {
  const { app } = await fixture(t);
  mockProvider(t);
  const created = await (await order(app, { domain: 'example.com' })).json() as {
    orderId: string; reference: string; checkoutUrl: string;
  };

  const byReference = await app.request(`/api/v1/billing/pro/orders/${created.reference}`, {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(byReference.status, 200);
  const body = await byReference.json() as Record<string, unknown>;
  assert.equal(body.status, 'pending');
  assert.equal(body.paid, false);
  assert.equal(body.amount, '12');
  assert.equal(body.asset, 'USDC');
  assert.equal(body.chainKey, 'base');
  assert.equal(body.checkoutUrl, created.checkoutUrl);
  assert.deepEqual(body.pro, { active: false, expiresAt: null });

  // The merchant order id addresses the same order.
  const byOrderId = await app.request(`/api/v1/billing/pro/orders/${created.orderId}`, {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(byOrderId.status, 200);

  // A stranger gets nothing.
  const stranger = await app.request(`/api/v1/billing/pro/orders/${created.reference}`, {
    headers: { authorization: 'Bearer not-the-token' },
  }, ENV);
  assert.equal(stranger.status, 401);
  const anonymous = await app.request(`/api/v1/billing/pro/orders/${created.reference}`, undefined, ENV);
  assert.equal(anonymous.status, 401);

  const missing = await app.request('/api/v1/billing/pro/orders/ap_nothinghere00000', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'not_found' });
});

test('an open order can be cancelled, a paid one cannot', async (t) => {
  const { app, raw } = await fixture(t);
  const seen = mockAipay(t, request => createdOrder(String(request.body.merchantOrderId)));
  const created = await (await order(app, { domain: 'example.com' })).json() as { reference: string };

  const cancel = await app.request(`/api/v1/billing/pro/orders/${created.reference}/cancel`, {
    method: 'POST', headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { cancelled: true });
  const row = raw.prepare('SELECT status FROM billing_orders').get() as { status: string };
  assert.equal(row.status, 'cancelled');
  const event = raw.prepare('SELECT source, event_type FROM billing_events').get() as {
    source: string; event_type: string;
  };
  assert.equal(event.source, 'local');
  assert.equal(event.event_type, 'order.cancelled');

  // The checkout link must die at the provider too: a buyer who pays a
  // cancelled order would land as a 'review' order — paid, no Pro, no refund.
  const providerCancel = seen.find(call => call.url.endsWith(`/v1/orders/${created.reference}/cancel`));
  assert.ok(providerCancel, 'the provider must be told to cancel the order');
  assert.equal(providerCancel.method, 'POST');

  // Cancelling again is idempotent.
  const again = await app.request(`/api/v1/billing/pro/orders/${created.reference}/cancel`, {
    method: 'POST', headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(again.status, 200);

  const stranger = await app.request(`/api/v1/billing/pro/orders/${created.reference}/cancel`, {
    method: 'POST', headers: { authorization: 'Bearer not-the-token' },
  }, ENV);
  assert.equal(stranger.status, 401);
});

test('the Pro status reports the term and the metadata of the key — never the key itself', async (t) => {
  const { app } = await fixture(t);
  mockAipay(t, request =>
    request.method === 'POST'
      ? createdOrder(String(request.body.merchantOrderId))
      : confirmedOrder(String(request.body.merchantOrderId || '')));

  const empty = await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(empty.status, 200);
  const body = await empty.json() as Record<string, unknown>;
  assert.equal(body.domain, 'example.com');
  assert.deepEqual(body.pro, { active: false, expiresAt: null, termDays: 30, source: null });
  assert.equal(body.apiKey, null);

  const anonymous = await app.request('/api/v1/pro/status?domain=example.com', undefined, ENV);
  assert.equal(anonymous.status, 401);
  const bad = await app.request('/api/v1/pro/status?domain=not_a_domain', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(bad.status, 400);
});

// ---------------------------------------------------------------------------
// The machine key
// ---------------------------------------------------------------------------

test('a machine key is issued once, rotated on the next call and revocable', async (t) => {
  const { app, raw } = await fixture(t);
  mockAipay(t, () => assert.fail('no payment provider call expected'));

  const issued = await app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MANAGE_TOKEN}` },
    body: JSON.stringify({ domain: 'example.com' }),
  }, ENV);
  assert.equal(issued.status, 201);
  const first = await issued.json() as { key: string; tier: string; createdAt: string };
  assert.match(first.key, /^afr_[0-9a-f]{32}$/);
  assert.equal(first.tier, 'free');
  assert.ok(Date.parse(first.createdAt) > 0);

  // Only the hash is stored.
  const stored = raw.prepare('SELECT key_hash, domain, tier, revoked_at FROM api_keys').get() as {
    key_hash: string; domain: string; tier: string; revoked_at: string | null;
  };
  assert.equal(stored.key_hash, await hashApiKey(first.key));
  assert.notEqual(stored.key_hash, first.key);
  assert.equal(stored.domain, 'example.com');
  assert.equal(stored.tier, 'free');
  assert.equal(stored.revoked_at, null);

  // The status page shows the metadata, never the plaintext.
  const status = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json() as { apiKey: Record<string, unknown> };
  assert.deepEqual(status.apiKey, {
    issued: true,
    createdAt: first.createdAt,
    lastUsedAt: null,
    tier: 'free',
  });
  assert.ok(!JSON.stringify(status).includes(first.key), 'the plaintext never comes back');

  // A second call rotates the key: the old one dies.
  const rotated = await app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MANAGE_TOKEN}` },
    body: JSON.stringify({ domain: 'example.com' }),
  }, ENV);
  assert.equal(rotated.status, 201);
  const second = await rotated.json() as { key: string };
  assert.notEqual(second.key, first.key);
  const rows = raw.prepare('SELECT key_hash, revoked_at FROM api_keys ORDER BY created_at').all() as {
    key_hash: string; revoked_at: string | null;
  }[];
  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.revoked_at === null).length, 1, 'exactly one live key');

  // Revoking takes the key away; the status page says so.
  const revoked = await app.request('/api/v1/pro/api-key?domain=example.com', {
    method: 'DELETE', headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV);
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { revoked: true });
  const after = await (await app.request('/api/v1/pro/status?domain=example.com', {
    headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
  }, ENV)).json() as { apiKey: unknown };
  assert.equal(after.apiKey, null);

  const anonymous = await app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ domain: 'example.com' }),
  }, ENV);
  assert.equal(anonymous.status, 401);
});

test('a key of a paying site is a Pro key', async (t) => {
  const { app, raw } = await fixture(t);
  mockProvider(t);
  const created = await (await order(app, { domain: 'example.com' })).json() as { orderId: string };
  await postWebhook(app, created.orderId);

  const issued = await app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MANAGE_TOKEN}` },
    body: JSON.stringify({ domain: 'example.com' }),
  }, ENV);
  assert.equal(issued.status, 201);
  const key = await issued.json() as { tier: string };
  assert.equal(key.tier, 'pro');
  const stored = raw.prepare('SELECT tier FROM api_keys').get() as { tier: string };
  assert.equal(stored.tier, 'pro');
});

// ---------------------------------------------------------------------------
// The migration
// ---------------------------------------------------------------------------

/** Remove every advertising view and trigger: the shape before that ledger.
 *
 * SQLite validates every view when the schema changes, so a view that reads
 * another view has to go first: several passes converge on the full set. */
function dropAdObjects(raw: DatabaseSync): void {
  // Dependents first: SQLite validates every view whenever the schema changes,
  // so a view that reads another view has to disappear before its source does.
  const views = [
    'approved_ad_placements',
    'ad_slot_holds',
    'admin_ad_moderate',
    'ad_checkout_state',
    'ad_checkout_apply',
    'ad_offers',
  ];
  for (const name of views) raw.exec(`DROP VIEW IF EXISTS ${name}`);
  for (const name of ['admin_ad_moderate_insert', 'ad_track_event_insert', 'ad_checkout_apply_insert']) {
    raw.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

/** The shape of a database that predates the commercial launch and the ads ledger. */
function downgradeToPreLaunch(raw: DatabaseSync): void {
  dropAdObjects(raw);
  raw.exec('DROP VIEW IF EXISTS admin_pro_revoke');
  raw.exec('DROP TRIGGER IF EXISTS admin_pro_revoke_insert');
  raw.exec('DROP VIEW IF EXISTS admin_api_key_revoke');
  raw.exec('DROP TRIGGER IF EXISTS admin_api_key_revoke_insert');
  raw.exec('ALTER TABLE billing_orders DROP COLUMN term_days');
  raw.exec('DROP INDEX IF EXISTS idx_api_keys_domain');
  raw.exec('ALTER TABLE api_keys DROP COLUMN domain');
  raw.exec('ALTER TABLE api_keys DROP COLUMN last_used_at');
}

test('the commercial migration adds the columns and the write paths to an old database', async (t) => {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  raw.exec(SCHEMA_SQL);
  downgradeToPreLaunch(raw);
  raw.exec(readFileSync(new URL('../migrations/commercial.sql', import.meta.url), 'utf8'));

  const columns = (table: string) =>
    raw.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>().map(row => row.name);
  assert.ok(columns('billing_orders').includes('term_days'));
  assert.ok(columns('api_keys').includes('domain'));
  assert.ok(columns('api_keys').includes('last_used_at'));

  const objects = raw.prepare(
    `SELECT name, type FROM sqlite_master WHERE name IN
       ('admin_pro_revoke', 'admin_api_key_revoke', 'admin_pro_revoke_insert', 'admin_api_key_revoke_insert')`,
  ).all<{ name: string; type: string }>();
  assert.equal(objects.length, 4);

  // The advertising ledger applies on top of the same old database, twice.
  const ads = readFileSync(new URL('../migrations/ads.sql', import.meta.url), 'utf8');
  raw.exec(ads);
  raw.exec(ads);
  const adsViews = raw.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'view' AND name IN
       ('ad_offers', 'ad_checkout_state', 'approved_ad_placements', 'ad_slot_holds', 'ad_checkout_apply')`,
  ).all<{ name: string }>();
  assert.equal(adsViews.length, 5);
  assert.ok(columns('ads').includes('ends_at'));
});

test('schema.sql and the migration create the same commercial write paths', () => {
  // Compare what a database actually holds rather than the source text: the
  // two files may carry different comments and still build the same objects.
  const names = ['admin_pro_revoke', 'admin_api_key_revoke', 'admin_pro_revoke_insert', 'admin_api_key_revoke_insert'];
  const sqlOf = (db: DatabaseSync) =>
    db.prepare(`SELECT name, type, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`)
      .all(...names) as { name: string; type: string; sql: string }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    fromMigration.exec(SCHEMA_SQL);
    downgradeToPreLaunch(fromMigration);
    fromMigration.exec(readFileSync(new URL('../migrations/commercial.sql', import.meta.url), 'utf8'));
    assert.deepEqual(sqlOf(fromSchema), sqlOf(fromMigration));
    assert.equal(sqlOf(fromSchema).length, 4);
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});

// ---------------------------------------------------------------------------
// The daily quota of a machine key
// ---------------------------------------------------------------------------

test('a machine key authorises public submissions and rotation preserves its daily quota', async (t) => {
  const { app, db, raw } = await fixture(t);
  mockAipay(t, () => assert.fail('no payment provider call expected'));
  const issue = () => app.request('/api/v1/pro/api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MANAGE_TOKEN}` },
    body: JSON.stringify({ domain: 'example.com' }),
  }, ENV);

  const issued = await issue();
  assert.equal(issued.status, 201);
  const { key } = await issued.json() as { key: string };
  const submit = (apiKey: string, domain: string) => app.request('/api/v1/submissions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-afr-agent-key': apiKey },
    body: JSON.stringify({ domain }),
  }, ENV);

  assert.equal((await submit(key, 'new-site.example')).status, 201);
  assert.deepEqual(await readDomainApiKeyUsage(db, 'example.com'), { day: 1, month: 1 });

  const day = apiKeyUsagePeriods().day;
  raw.prepare('UPDATE api_key_usage SET used = ? WHERE key_hash = ? AND period = ?')
    .run(API_KEY_QUOTA_LIMITS.free, 'domain:example.com', day);
  const rotated = await issue();
  assert.equal(rotated.status, 201);
  const { key: nextKey } = await rotated.json() as { key: string };
  const over = await submit(nextKey, 'another-site.example');
  assert.equal(over.status, 429);
  const quota = await over.json() as { error: string; limit: number };
  assert.equal(quota.error, 'quota_exceeded');
  assert.equal(quota.limit, API_KEY_QUOTA_LIMITS.free);
  assert.deepEqual(await readDomainApiKeyUsage(db, 'example.com'), { day: 100, month: 1 });
});

// ---------------------------------------------------------------------------
// Per-site daily budgets on order creation (audit: bound provider traffic
// even with a valid owner token).
// ---------------------------------------------------------------------------

test('Pro order attempts are rate-limited per site per day', async (t) => {
  const { db } = await fixture(t, ['coolsite.io']);
  // Unique provider reference per order: two orders in one fixture must not
  // collide on billing_orders.aipay_reference.
  mockAipay(t, request => Response.json({ order: {
    reference: `ap_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    status: 'pending',
    merchantOrderId: String(request.body.merchantOrderId),
    amount: '12', asset: 'USDC', chainKey: 'base',
    checkoutUrl: CHECKOUT,
    expiresAt: Date.now() + 900_000,
  } }));
  const limited = createApp({
    db,
    proOrderLimit: new RateLimiter(memoryStore(), 1, DAY_MS, 'test-pro-limit'),
  });

  // An outsider's attempts spend none of the site's budget.
  for (let i = 0; i < 3; i++) {
    const outsider = await order(limited, { domain: 'example.com' }, 'not-the-token');
    assert.equal(outsider.status, 401);
  }
  // The owner's first attempt fits the budget (limit 1) and is created.
  assert.equal((await order(limited, { domain: 'example.com' })).status, 201);
  // The second is refused by the budget before anything is created.
  const second = await order(limited, { domain: 'example.com' });
  assert.equal(second.status, 429);
  const body = await second.json() as { error: string; scope: string; retryAfter: number };
  assert.equal(body.error, 'rate_limited');
  assert.equal(body.scope, 'domain');
  assert.ok(typeof body.retryAfter === 'number' && body.retryAfter > 0);
  assert.ok(second.headers.get('retry-after'));
  // Another site keeps its own budget.
  const other = await order(limited, { domain: 'coolsite.io' }, 'token-coolsite.io');
  assert.equal(other.status, 201);
});

test('ad applications are rate-limited per site per day', async (t) => {
  const { db } = await fixture(t);
  const limited = createApp({
    db,
    adApplyLimit: new RateLimiter(memoryStore(), 1, DAY_MS, 'test-ad-limit'),
  });
  const adsEnv = { ...ENV, ADS_SALES_OPEN: 'true' };
  const apply = (token: string | null) =>
    limited.request('/api/v1/ads/apply', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        domain: 'example.com',
        slot: 'category-top',
        slot_key: 'dev-tools',
        headline: 'Fresh tools',
        body: 'Sponsor this page',
        months: 1,
        requestId: crypto.randomUUID(),
      }),
    }, adsEnv);

  // An outsider's attempts spend none of the site's budget.
  for (let i = 0; i < 3; i++) {
    assert.notEqual((await apply('not-the-token')).status, 429, 'outsiders never hit the budget');
  }
  // The owner's first attempt passes the budget gate (whatever the board answers).
  const first = await apply(MANAGE_TOKEN);
  assert.notEqual(first.status, 429, 'the first owned attempt is not budget-refused');
  // The second owned attempt is refused by the budget.
  const second = await apply(MANAGE_TOKEN);
  assert.equal(second.status, 429);
  const body = await second.json() as { error: string; scope: string };
  assert.equal(body.error, 'rate_limited');
  assert.equal(body.scope, 'domain');
  assert.ok(second.headers.get('retry-after'));
});

// ---------------------------------------------------------------------------
// The site key of an aliased domain (the bare form and its www twin)
// ---------------------------------------------------------------------------

/** List one more site row (the seed already holds `example.com`). */
function insertSite(raw: DatabaseSync, domain: string): void {
  raw.prepare(
    `INSERT INTO sites (domain, title, lang, category_id, strategy_tag, grade, score_total,
                        score_l1, score_l2, score_l3, rank_source, rank, status, verified,
                        created_at, updated_at, scanned_at)
     VALUES (?, 'Alias', 'en', 2, 'Middle-Path', 'B', 70, 25, 25, 20, 'tranco', 900,
             'active', 0, '2026-11-01T00:00:00.000Z', '2026-11-10T00:00:00.000Z',
             '2026-11-10T10:00:00.000Z')`,
  ).run(domain);
}

test('resolveSiteKey answers deterministically for the bare/www alias pair', async (t) => {
  const { db, raw } = await fixture(t);
  const bare = 'alias.test';
  const www = 'www.alias.test';
  const clear = () => raw.exec(`DELETE FROM sites WHERE domain IN ('${bare}', '${www}')`);

  // Both forms listed: the exact requested form wins — every single call,
  // never SQLite's row order (the old `IN (?, ?) LIMIT 1` had no ORDER BY,
  // so the row that became an order's subject depended on the query plan).
  insertSite(raw, bare);
  insertSite(raw, www);
  for (let i = 0; i < 5; i++) {
    assert.equal(await resolveSiteKey(db, www), www);
    assert.equal(await resolveSiteKey(db, bare), bare);
  }

  // Only the registered form is listed: both requests reach it.
  clear();
  insertSite(raw, bare);
  assert.equal(await resolveSiteKey(db, www), bare);
  assert.equal(await resolveSiteKey(db, bare), bare);

  // Only the www form is listed: directoryDomain strips www and would miss,
  // so the www twin candidate carries the bare request to the same row.
  clear();
  insertSite(raw, www);
  assert.equal(await resolveSiteKey(db, bare), www);
  assert.equal(await resolveSiteKey(db, www), www);

  // Neither form: not listed at all.
  clear();
  assert.equal(await resolveSiteKey(db, bare), null);
  assert.equal(await resolveSiteKey(db, www), null);
});

/** The owner-facing Pro status of one domain form. */
function proStatus(app: Fixture['app'], domain: string, token: string = MANAGE_TOKEN): Promise<Response> {
  return app.request(`/api/v1/pro/status?domain=${encodeURIComponent(domain)}`, {
    headers: { authorization: `Bearer ${token}` },
  }, ENV);
}

test('a site stored under its www form is paid for and read back from the bare domain', async (t) => {
  // The directory knows `alias.test` only under its www form. The owner
  // mailbox is keyed by the registered domain (ownerOwnsDomain normalizes),
  // so the token issued for `alias.test` authorizes both forms.
  const { app, raw } = await fixture(t, ['alias.test']);
  const token = 'token-alias.test';
  insertSite(raw, 'www.alias.test');
  mockProvider(t);

  const created = await (await order(app, { domain: 'www.alias.test' }, token)).json() as { orderId: string };
  const ledger = raw.prepare('SELECT subject_id FROM billing_orders').get() as { subject_id: string };
  assert.equal(ledger.subject_id, 'www.alias.test', 'the order is filed under the form that exists');
  assert.equal((await postWebhook(app, created.orderId)).status, 200);

  // The panel is opened from the bare domain: the entitlement granted under
  // the www subject must be found through the www twin candidate. Before the
  // fix resolveSiteKey answered null here and the status fell back to the
  // bare key — the paid site read as unpaid (the reported 漏查).
  const bare = await proStatus(app, 'alias.test', token);
  assert.equal(bare.status, 200);
  const bareBody = await bare.json() as { domain: string; pro: { active: boolean; source: string } };
  assert.equal(bareBody.domain, 'www.alias.test');
  assert.equal(bareBody.pro.active, true);
  assert.equal(bareBody.pro.source, created.orderId);

  // The www form reads the same term.
  const www = await proStatus(app, 'www.alias.test', token);
  assert.equal(www.status, 200);
  const wwwBody = await www.json() as { domain: string; pro: { active: boolean; source: string } };
  assert.equal(wwwBody.domain, 'www.alias.test');
  assert.equal(wwwBody.pro.active, true);
  assert.equal(wwwBody.pro.source, created.orderId);
});

test('an order placed for the www form is read back from both forms when the directory stores the bare form', async (t) => {
  const { app, raw } = await fixture(t); // sites: example.com only
  mockProvider(t);

  const created = await (await order(app, { domain: 'www.example.com' })).json() as { orderId: string };
  const ledger = raw.prepare('SELECT subject_id FROM billing_orders').get() as { subject_id: string };
  assert.equal(ledger.subject_id, 'example.com', 'www resolves to the registered form that exists');
  assert.equal((await postWebhook(app, created.orderId)).status, 200);

  for (const domain of ['example.com', 'www.example.com']) {
    const res = await proStatus(app, domain);
    assert.equal(res.status, 200);
    const body = await res.json() as { domain: string; pro: { active: boolean; source: string } };
    assert.equal(body.domain, 'example.com');
    assert.equal(body.pro.active, true, `${domain} reads the same subject`);
    assert.equal(body.pro.source, created.orderId);
  }
});

test('with both forms listed, each form keeps its own subject but the order stays readable by id', async (t) => {
  const { app, raw } = await fixture(t);
  insertSite(raw, 'www.example.com');
  mockProvider(t);

  const created = await (await order(app, { domain: 'www.example.com' })).json() as { orderId: string; reference: string };
  const ledger = raw.prepare('SELECT subject_id FROM billing_orders').get() as { subject_id: string };
  assert.equal(ledger.subject_id, 'www.example.com');
  assert.equal((await postWebhook(app, created.orderId)).status, 200);

  // Same-form read: the panel opened from the www URL sees the term.
  assert.equal((await (await proStatus(app, 'www.example.com')).json() as { pro: { active: boolean } }).pro.active, true);

  // The order status page is addressed by the order id and checked against
  // the registered mailbox key, so it answers from either URL form.
  for (const path of [created.reference, created.orderId]) {
    const res = await app.request(`/api/v1/billing/pro/orders/${path}`, {
      headers: { authorization: `Bearer ${MANAGE_TOKEN}` },
    }, ENV);
    assert.equal(res.status, 200);
    const body = await res.json() as { status: string; paid: boolean };
    assert.equal(body.status, 'confirmed');
    assert.equal(body.paid, true);
  }

  // Documented contract of the both-forms case: the entitlement is keyed by
  // the exact requested form (the caller's form wins), so the bare URL does
  // not read the www subject's term. The combination is unreachable through
  // today's pipelines — every site writer strips www (the scanner normalizes
  // it away, submissions file the registered domain, the D1 sync replays
  // scanner snapshots) — production holds 0 www rows of 12,489 sites.
  const bare = await proStatus(app, 'example.com');
  assert.equal(bare.status, 200);
  assert.equal((await bare.json() as { pro: { active: boolean } }).pro.active, false);
});
