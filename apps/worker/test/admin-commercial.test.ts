// test/admin-commercial.test.ts — the commercial board of the administrator
// console (M9, domain C).
//
// The two writes of the board (revoke a Pro term, revoke a machine key) must
// leave exactly one audit row each, and the audit row must exist exactly
// because the change landed. The board is server-rendered plain HTML: a
// fragment that was escaped twice would show the markup as text, so the page
// is checked for real markup too.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { hashToken } from '../src/email.ts';
import { syncEntitlementFromBilling } from '../src/entitlements.ts';
import { syncBoardLedgers } from '../src/torch.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const base = 'https://afr.im';
// The three AIPAY merchant keys the disposition preflight reads (audit
// F1/F3): board orders are answered by their own merchant, like production.
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  AIPAY_API_KEY: 'main-merchant-key',
  AIPAY_CHARITY_API_KEY: 'charity-merchant-key',
  AIPAY_PROMO_API_KEY: 'promo-merchant-key',
};
const MANAGE_TOKEN = 'manage-token-example-com';
const resolveMigration = readFileSync(
  new URL('../migrations/admin-billing-resolve.sql', import.meta.url), 'utf8',
);

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL, password: env.ADMIN_LOGIN_SECRET }),
  }, env);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

interface Fixture {
  app: ReturnType<typeof createApp>;
  db: ReturnType<typeof openSeededDb>['db'];
  raw: ReturnType<typeof openSeededDb>['raw'];
  cookie: string;
  /** Present only when the fixture scripted the AIPAY provider. */
  aipay?: AipayScript;
}

/** What the scripted provider answers for one order lookup. Returning
 * `undefined`/`null` falls back to the default answer; returning an `Error`
 * makes the fetch throw (a network failure). */
type AipayHandler = (url: URL, reference: string) => unknown | Error | undefined | null;

interface AipayScript {
  fetchImpl: typeof fetch;
  /** Every provider call the app made, in order. */
  calls: { url: string; method: string }[];
  /** Swap the reply handler (e.g. between a confirm and a cancel case). */
  reply: (fn: AipayHandler) => void;
}

/** The default provider answer: AIPAY confirms the very order the local
 * ledger holds, with a full evidence pair (timestamp + tx hash). */
function canonicalFromLedger(raw: Fixture['raw'], reference: string): unknown {
  const row = raw
    .prepare(
      `SELECT merchant_order_id, amount, asset, chain_key FROM billing_orders WHERE aipay_reference = ?`,
    )
    .get(reference) as
    | { merchant_order_id: string; amount: string; asset: string; chain_key: string }
    | undefined;
  if (!row) return { error: { code: 'not_found' } };
  return {
    order: {
      reference,
      merchantOrderId: row.merchant_order_id,
      status: 'confirmed',
      amount: row.amount,
      asset: row.asset,
      chainKey: row.chain_key,
      confirmedAt: Date.now(),
      txHash: 'd'.repeat(64),
    },
  };
}

/** A scripted AIPAY: only `api.aipay.im` is answered — any other fetch
 * throws, so an unexpected network call can never pass silently. */
function aipayScript(raw: Fixture['raw'], handler?: AipayHandler): AipayScript {
  let decide = handler;
  const calls: { url: string; method: string }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push({ url: url.href, method });
    if (url.hostname !== 'api.aipay.im') throw new Error(`unexpected fetch: ${url.href}`);
    if (url.pathname.endsWith('/cancel')) return Response.json({ ok: true });
    const reference = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    let answer = decide ? decide(url, reference) : undefined;
    if (answer === undefined || answer === null) answer = canonicalFromLedger(raw, reference);
    if (answer instanceof Error) throw answer;
    return Response.json(answer as object);
  };
  return { fetchImpl, calls, reply: (fn) => { decide = fn; } };
}

async function fixture(t: TestContext, opts: {
  /** Builds the scripted AIPAY provider once the database exists. */
  aipay?: (raw: Fixture['raw']) => AipayScript;
} = {}): Promise<Fixture> {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  raw.prepare(
    `INSERT INTO owner_emails
       (domain, email_cipher, email_hash, manage_token_hash, verified_at, created_at, updated_at)
     VALUES ('example.com', 'cipher', 'hash', ?, '2026-11-11', '2026-11-11', '2026-11-11')`,
  ).run(await hashToken(MANAGE_TOKEN));
  // A paid order and the term it bought.
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status, created_at, updated_at)
     VALUES ('pro-example.com-paid', 'pro', 'example.com', '12', 'USDC', 'base', 30, 'confirmed', '2026-11-11', '2026-11-11')`,
  ).run();
  assert.equal(await syncEntitlementFromBilling(db, 'pro-example.com-paid'), true);
  // A machine key of the same site.
  raw.prepare(
    `INSERT INTO api_keys (key_hash, domain, tier, created_at, revoked_at, last_used_at)
     VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'example.com', 'free', '2026-11-11', NULL, NULL)`,
  ).run();
  const aipay = opts.aipay?.(raw);
  const app = createApp({ db, ...(aipay ? { fetchImpl: aipay.fetchImpl } : {}) });
  return { app, db, raw, cookie: await login(app), aipay };
}

test('the commercial board renders for an authenticated operator', async (t) => {
  const { app, cookie } = await fixture(t);
  const response = await app.request(base + '/admin/commercial', { headers: { Cookie: cookie } }, env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /商业化/);
  assert.match(html, /Pro 订阅/);
  assert.match(html, /机器密钥/);
  // Real markup, not escaped text.
  assert.match(html, /<table/);
  assert.ok(!html.includes('&lt;table'), 'the page is not escaped twice');
  assert.match(html, /example\.com/);
});

test('revoking a Pro term writes the term end and one audit row', async (t) => {
  const { app, raw, cookie } = await fixture(t);
  const requestId = crypto.randomUUID();
  const response = await app.request(base + '/admin/commercial/pro/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com' }),
  }, env);
  assert.equal(response.status, 303);

  // The revocation is an event of the append-only entitlement log.
  const event = raw.prepare(
    `SELECT source_merchant_order_id, subject_id, kind FROM pro_entitlement_events
     WHERE kind = 'revoke'`,
  ).get() as { source_merchant_order_id: string; subject_id: string; kind: string };
  assert.equal(event.subject_id, 'example.com');
  assert.equal(event.source_merchant_order_id, `admin:${requestId}`);

  // ... and it leaves exactly one audit row.
  const audit = raw.prepare(
    `SELECT request_id, action, subject, target, before_json, after_json FROM admin_audit
     WHERE action = 'pro.revoke'`,
  ).all() as { request_id: string; action: string; target: string; before_json: string; after_json: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, requestId);
  assert.equal(audit[0]!.target, 'pro:example.com');
  assert.match(audit[0]!.before_json, /term_days/);
  assert.match(audit[0]!.after_json, /revoked_at/);

  // The request id is claimed: the same form cannot act twice.
  const replay = await app.request(base + '/admin/commercial/pro/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com' }),
  }, env);
  assert.equal(replay.status, 303);
  assert.equal(replay.headers.get('location'), '/admin/commercial?notice=replayed');
  const again = raw.prepare(
    `SELECT count(*) AS n FROM pro_entitlement_events WHERE kind = 'revoke'`,
  ).get() as { n: number };
  assert.equal(again.n, 1, 'the replay did not revoke twice');
});

test('revoking a machine key writes the revocation and one audit row', async (t) => {
  const { app, raw, cookie } = await fixture(t);
  const keyHash = 'a'.repeat(64);
  const requestId = crypto.randomUUID();
  const response = await app.request(base + '/admin/commercial/api-key/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: requestId, domain: 'example.com', key_hash: keyHash }),
  }, env);
  assert.equal(response.status, 303);

  const key = raw.prepare('SELECT revoked_at FROM api_keys WHERE key_hash = ?').get(keyHash) as {
    revoked_at: string | null;
  };
  assert.ok(key.revoked_at, 'the key is revoked');

  const audit = raw.prepare(
    `SELECT request_id, action, target, before_json, after_json FROM admin_audit WHERE action = 'apikey.revoke'`,
  ).all() as { request_id: string; target: string; before_json: string; after_json: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, requestId);
  assert.equal(audit[0]!.target, `apikey:${keyHash}`);
  assert.match(audit[0]!.before_json, /"revoked_at":null/);
  assert.match(audit[0]!.after_json, /revoked_at/);
});

test('a write without a session, from another origin or for an unknown key is refused', async (t) => {
  const { app, raw, cookie } = await fixture(t);
  const keyHash = 'a'.repeat(64);
  const anonymous = await app.request(base + '/admin/commercial/api-key/revoke', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domain: 'example.com', key_hash: keyHash }),
  }, env);
  assert.equal(anonymous.status, 401);

  const crossOrigin = await app.request(base + '/admin/commercial/api-key/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domain: 'example.com', key_hash: keyHash }),
  }, env);
  assert.equal(crossOrigin.status, 403);

  const unknown = await app.request(base + '/admin/commercial/api-key/revoke', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({
      request_id: crypto.randomUUID(),
      domain: 'example.com',
      key_hash: 'b'.repeat(64),
    }),
  }, env);
  assert.equal(unknown.status, 400, 'nothing to revoke is a conflict, not a crash');

  const key = raw.prepare('SELECT revoked_at FROM api_keys WHERE key_hash = ?').get(keyHash) as {
    revoked_at: string | null;
  };
  assert.equal(key.revoked_at, null, 'the key is untouched');
  const audit = raw.prepare('SELECT count(*) AS n FROM admin_audit').get() as { n: number };
  assert.equal(audit.n, 0, 'no audit row for a refused write');
});

// ---------------------------------------------------------------------------
// The manual disposition of a `review` order (money semantics).
// ---------------------------------------------------------------------------

interface ResolveFixture extends Fixture {
  aipay: AipayScript;
}

/** The console fixture plus the disposition migration and one review order.
 * The AIPAY provider is scripted: the confirm/cancel preflight (audit F1/F3)
 * must never reach a real network from a test. `setup` builds the reply
 * handler once the database exists (so a handler can read the ledger). */
async function resolveFixture(t: TestContext,
  setup?: (raw: Fixture['raw']) => AipayHandler | undefined): Promise<ResolveFixture> {
  const fx = await fixture(t, { aipay: (raw) => aipayScript(raw, setup?.(raw)) });
  fx.raw.exec(resolveMigration);
  // Idempotent: the migration must be safe to re-apply on a live database.
  fx.raw.exec(resolveMigration);
  return fx as ResolveFixture;
}

/** A review order that AIPAY already collected from (the confirm case). */
function addReviewOrder(raw: ReturnType<typeof openSeededDb>['raw'], id: string, extra: {
  purpose?: string; subject?: string; amount?: string; termDays?: number | null;
  reference?: string; confirmedAt?: string | null; txHash?: string | null;
} = {}): void {
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status,
        aipay_reference, aipay_confirmed_at, tx_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'USDC', 'base', ?, 'review', ?, ?, ?, '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run(id, extra.purpose ?? 'pro', extra.subject ?? 'example.com', extra.amount ?? '12',
    extra.termDays === undefined ? 30 : extra.termDays, extra.reference ?? `ap_${id}`,
    extra.confirmedAt ?? null, extra.txHash ?? null);
}

function postResolve(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, string>,
  requestEnv: object = env) {
  return app.request(base + '/admin/commercial/order/resolve', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams(body),
  }, requestEnv);
}

/** A disposition that must be refused: 400 with the operator's reason, no
 * audit row, no claim burned, and the order still parked in `review`. */
async function assertRefused(fx: ResolveFixture, orderId: string, decision: string, reason: RegExp): Promise<void> {
  const response = await postResolve(fx.app, fx.cookie, {
    request_id: crypto.randomUUID(), order_id: orderId, decision,
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), reason);
  const audits = fx.raw
    .prepare(`SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`)
    .get<{ n: number }>()!;
  assert.equal(audits.n, 0, 'a refused disposition writes no audit row');
  const order = fx.raw
    .prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = ?`)
    .get(orderId) as { status: string };
  assert.equal(order.status, 'review', 'the order is untouched');
}

/** The canonical answer of a provider that has *not* collected the money:
 * same identity as the ledger, different status. */
function pendingCanonical(raw: Fixture['raw']): AipayHandler {
  return (url, reference) => {
    const row = raw
      .prepare(
        `SELECT merchant_order_id, amount, asset, chain_key FROM billing_orders WHERE aipay_reference = ?`,
      )
      .get(reference) as
      | { merchant_order_id: string; amount: string; asset: string; chain_key: string }
      | undefined;
    if (!row) return { error: { code: 'not_found' } };
    return {
      order: {
        reference,
        merchantOrderId: row.merchant_order_id,
        status: 'pending',
        amount: row.amount,
        asset: row.asset,
        chainKey: row.chain_key,
      },
    };
  };
}

test('confirming a review order flips the ledger, grants the entitlement and audits once', async (t) => {
  const fx = await resolveFixture(t);
  const { app, raw, cookie } = fx;
  addReviewOrder(raw, 'pro-review-1');
  assert.equal(raw.prepare(
    `SELECT count(*) AS n FROM pro_entitlement_events WHERE source_merchant_order_id = 'pro-review-1'`,
  ).get<{ n: number }>()!.n, 0, 'the fixture order grants nothing while in review');

  // The board renders the disposition form for the stuck order.
  const before = await (await app.request(base + '/admin/commercial', { headers: { Cookie: cookie } }, env)).text();
  assert.match(before, /action="\/admin\/commercial\/order\/resolve"/);
  assert.match(before, /确认入账/);

  const requestId = crypto.randomUUID();
  const response = await postResolve(app, cookie, {
    request_id: requestId, order_id: 'pro-review-1', decision: 'confirm',
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/admin/commercial?notice=billing_review_confirmed');

  const order = raw.prepare(
    'SELECT status, aipay_confirmed_at, tx_hash FROM billing_orders WHERE merchant_order_id = ?',
  ).get('pro-review-1') as { status: string; aipay_confirmed_at: string | null; tx_hash: string | null };
  assert.equal(order.status, 'confirmed');
  // F3: the evidence the preflight verified against AIPAY landed on the row
  // through the view's paid_at / tx_hash columns (it was empty before).
  assert.equal(order.tx_hash, 'd'.repeat(64), 'the provider tx hash is stored');
  assert.ok(order.aipay_confirmed_at, 'the provider confirmation time is stored');
  // Exactly one provider round-trip: the preflight, never a second one.
  assert.equal(fx.aipay!.calls.length, 1);
  assert.match(fx.aipay!.calls[0]!.url, /\/v1\/orders\/ap_pro-review-1$/);

  // F7: the notice says only what really happened.
  const page = await (
    await app.request(base + '/admin/commercial?notice=billing_review_confirmed',
      { headers: { Cookie: cookie } }, env)
  ).text();
  assert.match(page, /权益补发与台账同步已分别执行/);
  assert.match(page, /每日对账自动重试/);

  // Exactly one audit row, with the before/after the operator is judged on.
  const audit = raw.prepare(
    `SELECT request_id, subject, target, before_json, after_json FROM admin_audit
      WHERE action = 'billing.review.resolve'`,
  ).all() as { request_id: string; subject: string; target: string; before_json: string; after_json: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, requestId);
  assert.equal(audit[0]!.target, 'billing:pro-review-1');
  assert.match(audit[0]!.before_json, /"status":"review"/);
  assert.match(audit[0]!.after_json, /"status":"confirmed"/);

  // The request id is claimed in the same batch.
  const requests = raw.prepare(
    `SELECT request_id, action FROM admin_requests WHERE request_id = ?`,
  ).get(requestId) as { request_id: string; action: string } | undefined;
  assert.equal(requests?.action, 'billing.review.resolve');

  // The manual disposition enters the state-machine event stream.
  const event = raw.prepare(
    `SELECT source, event_type, before_status, after_status FROM billing_events
      WHERE event_key = ?`,
  ).get(`admin:resolve:${requestId}`) as {
    source: string; event_type: string; before_status: string; after_status: string;
  };
  assert.equal(event.source, 'local');
  assert.equal(event.event_type, 'order.confirmed');
  assert.equal(event.before_status, 'review');
  assert.equal(event.after_status, 'confirmed');

  // ... and the entitlement really appears.
  const grant = raw.prepare(
    `SELECT subject_id, kind FROM pro_entitlement_events WHERE source_merchant_order_id = 'pro-review-1'`,
  ).get() as { subject_id: string; kind: string } | undefined;
  assert.ok(grant, 'confirm must grant the Pro term');
  assert.equal(grant.subject_id, 'example.com');
  // The fixture already granted the site once, so this order extends it.
  assert.ok(['grant', 'renew'].includes(grant.kind), `unexpected kind ${grant.kind}`);

  // The same request id cannot act twice — and the replay never reaches the
  // provider again (audit F3: replay is answered before the network).
  const callsBeforeReplay = fx.aipay!.calls.length;
  const replay = await postResolve(app, cookie, {
    request_id: requestId, order_id: 'pro-review-1', decision: 'confirm',
  });
  assert.equal(replay.status, 303);
  assert.equal(replay.headers.get('location'), '/admin/commercial?notice=replayed');
  assert.equal(fx.aipay!.calls.length, callsBeforeReplay, 'a replay must not call AIPAY');
  const audits = raw.prepare(
    `SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).get<{ n: number }>()!;
  assert.equal(audits.n, 1, 'a replay must not dispose of the order again');
});

test('cancelling a review order voids it, grants nothing and closes the checkout', async (t) => {
  // The provider says the money never arrived: the cancel may proceed.
  const fx = await resolveFixture(t, pendingCanonical);
  const { app, raw, cookie } = fx;
  addReviewOrder(raw, 'pro-review-2');
  const requestId = crypto.randomUUID();
  const response = await postResolve(app, cookie, {
    request_id: requestId, order_id: 'pro-review-2', decision: 'cancel',
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/admin/commercial?notice=billing_review_cancelled');

  const order = raw.prepare('SELECT status FROM billing_orders WHERE merchant_order_id = ?')
    .get('pro-review-2') as { status: string };
  assert.equal(order.status, 'cancelled');

  const audit = raw.prepare(
    `SELECT target, after_json FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).all() as { target: string; after_json: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.target, 'billing:pro-review-2');
  assert.match(audit[0]!.after_json, /"status":"cancelled"/);

  const grants = raw.prepare(
    `SELECT count(*) AS n FROM pro_entitlement_events WHERE source_merchant_order_id = 'pro-review-2'`,
  ).get<{ n: number }>()!;
  assert.equal(grants.n, 0, 'cancel must never grant an entitlement');

  // F1: the provider checkout was closed best-effort after the local write.
  const cancelCall = fx.aipay!.calls.find((call) => call.url.endsWith('/cancel'));
  assert.ok(cancelCall, 'the AIPAY checkout must be cancelled too');
  assert.equal(cancelCall!.method, 'POST');

  // F7: the cancel notice is equally literal.
  const page = await (
    await app.request(base + '/admin/commercial?notice=billing_review_cancelled',
      { headers: { Cookie: cookie } }, env)
  ).text();
  assert.match(page, /AIPAY 付款页已尝试关闭/);
});

test('a non-review order, an unknown order and a bad decision are all refused', async (t) => {
  const { app, raw, cookie } = await resolveFixture(t);
  // The fixture's paid order is already confirmed: nothing to dispose of.
  const confirmed = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'pro-example.com-paid', decision: 'confirm',
  });
  assert.equal(confirmed.status, 400);
  assert.match(await confirmed.text(), /处置未执行/);

  const missing = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'no-such-order', decision: 'confirm',
  });
  assert.equal(missing.status, 400);

  const badDecision = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'pro-example.com-paid', decision: 'refund',
  });
  assert.equal(badDecision.status, 400);
  assert.match(await badDecision.text(), /没有选择处置决定/);

  const audits = raw.prepare(
    `SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).get<{ n: number }>()!;
  assert.equal(audits.n, 0, 'a refused disposition writes no audit row');
  const order = raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-example.com-paid'`)
    .get() as { status: string };
  assert.equal(order.status, 'confirmed', 'the order is untouched');
});

test('the disposition refuses an anonymous or cross-origin POST', async (t) => {
  const { app, raw, cookie } = await resolveFixture(t);
  addReviewOrder(raw, 'pro-review-3');
  const body = new URLSearchParams({
    request_id: crypto.randomUUID(), order_id: 'pro-review-3', decision: 'confirm',
  });
  const anonymous = await app.request(base + '/admin/commercial/order/resolve', {
    method: 'POST', headers: { Origin: base }, body,
  }, env);
  assert.equal(anonymous.status, 401);

  const crossOrigin = await app.request(base + '/admin/commercial/order/resolve', {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.example' }, body,
  }, env);
  assert.equal(crossOrigin.status, 403);

  const order = raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-review-3'`)
    .get() as { status: string };
  assert.equal(order.status, 'review');
  const audits = raw.prepare(
    `SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).get<{ n: number }>()!;
  assert.equal(audits.n, 0);
});

test('a torch review order follows its billing disposition without a source rewrite', async (t) => {
  // torch-review-1 is confirmed by the provider, torch-review-2 was not paid.
  const fx = await resolveFixture(t, (raw) => {
    const pending = pendingCanonical(raw);
    return (url, reference) =>
      reference === 'ap_torch-review-2' ? pending(url, reference) : undefined;
  });
  const { app, raw, cookie } = fx;
  addReviewOrder(raw, 'torch-review-1', {
    purpose: 'torch', amount: '10', termDays: null,
    confirmedAt: '2026-11-11T01:00:00.000Z', txHash: 'b'.repeat(64),
  });
  raw.prepare(
    `INSERT INTO torch_purchases
       (domain, binding_code, merchant_order_id, amount, asset, chain_key, status, source, created_at, updated_at)
     VALUES ('example.com', 'BINDCODE1', 'torch-review-1', '10', 'USDC', 'base', 'review', NULL,
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  // A second one that will be cancelled instead.
  addReviewOrder(raw, 'torch-review-2', { purpose: 'torch', amount: '5', termDays: null });
  raw.prepare(
    `INSERT INTO torch_purchases
       (domain, binding_code, merchant_order_id, amount, asset, chain_key, status, source, created_at, updated_at)
     VALUES ('example.com', 'BINDCODE2', 'torch-review-2', '5', 'USDC', 'base', 'review', 'webhook',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();

  const confirm = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'torch-review-1', decision: 'confirm',
  });
  assert.equal(confirm.status, 303);
  const paid = raw.prepare(`SELECT status, source, tx_hash, paid_at FROM torch_purchases
    WHERE merchant_order_id = 'torch-review-1'`).get() as {
    status: string; source: string | null; tx_hash: string | null; paid_at: string | null;
  };
  assert.equal(paid.status, 'paid', 'the board row follows the confirmed billing order');
  assert.equal(paid.source, null, 'the follow-up statement never writes source');
  assert.ok(paid.tx_hash, 'the billing tx hash is carried over');
  assert.ok(paid.paid_at, 'the confirmed timestamp is carried over');

  const cancel = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'torch-review-2', decision: 'cancel',
  });
  assert.equal(cancel.status, 303);
  const cancelled = raw.prepare(`SELECT status, source FROM torch_purchases
    WHERE merchant_order_id = 'torch-review-2'`).get() as { status: string; source: string | null };
  assert.equal(cancelled.status, 'cancelled');
  // torch_purchases.source is CHECKed against ('webhook','scan','reconcile'):
  // an untouched original value is the only legal outcome.
  assert.equal(cancelled.source, 'webhook');
});

test('an advertising order exposes its manual disposition through ad_checkout_state', async (t) => {
  // ad-review-1 is confirmed by the provider, ad-review-2 was never paid.
  const fx = await resolveFixture(t, (raw) => {
    const pending = pendingCanonical(raw);
    return (url, reference) =>
      reference === 'ap_adreview2' ? pending(url, reference) : undefined;
  });
  const { app, raw, cookie } = fx;
  // Seed ad 1 (example.com, category-top) gains a checkout at the frozen price.
  raw.prepare(
    `INSERT INTO ad_checkouts (ad_id, merchant_order_id, amount, asset, chain_key, term_days, unit_amount)
     VALUES (1, 'ad-review-1', '49', 'USDC', 'base', 30, 49)`,
  ).run();
  addReviewOrder(raw, 'ad-review-1', {
    purpose: 'ad', subject: 'example.com', amount: '49', termDays: 30,
    confirmedAt: '2026-11-11T01:00:00.000Z', txHash: 'c'.repeat(64),
  });
  // Seed ad 2 (closed.org, category-top) for the cancel direction.
  raw.prepare(
    `INSERT INTO ad_checkouts (ad_id, merchant_order_id, amount, asset, chain_key, term_days, unit_amount)
     VALUES (2, 'ad-review-2', '49', 'USDC', 'base', 30, 49)`,
  ).run();
  addReviewOrder(raw, 'ad-review-2', {
    purpose: 'ad', subject: 'closed.org', amount: '49', termDays: 30,
    reference: 'ap_adreview2',
  });

  const confirm = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'ad-review-1', decision: 'confirm',
  });
  assert.equal(confirm.status, 303);
  const confirmed = raw.prepare(
    `SELECT paid, checkout_closed FROM ad_checkout_state WHERE merchant_order_id = 'ad-review-1'`,
  ).get() as { paid: number; checkout_closed: number };
  assert.equal(confirmed.paid, 1, 'the local order.confirmed event counts as paid');
  assert.equal(confirmed.checkout_closed, 0);

  const cancel = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'ad-review-2', decision: 'cancel',
  });
  assert.equal(cancel.status, 303);
  const cancelled = raw.prepare(
    `SELECT paid, checkout_closed FROM ad_checkout_state WHERE merchant_order_id = 'ad-review-2'`,
  ).get() as { paid: number; checkout_closed: number };
  assert.equal(cancelled.paid, 0);
  assert.equal(cancelled.checkout_closed, 1, 'the local order.cancelled event closes the checkout');
});

test('the write view demands its claim and still fails closed on content', async (t) => {
  const { raw } = await resolveFixture(t);
  addReviewOrder(raw, 'pro-review-guard');
  const insert = raw.prepare(
    `INSERT INTO admin_billing_review_resolve
       (request_id, subject, order_id, decision, payload_sha256, paid_at, tx_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const order = () => raw
    .prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-review-guard'`)
    .get() as { status: string };
  const audits = () => raw
    .prepare(`SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`)
    .get<{ n: number }>()!;

  // F6: without the request-id claim the trigger aborts outright — a hard
  // invariant, not a silent no-op, and with zero side effects.
  assert.throws(
    () => insert.run('guard-0', 'operator', 'pro-review-guard', 'confirm', 'sha', '', ''),
    /billing_disposition_claim_required/,
  );
  assert.equal(order().status, 'review', 'the order is untouched');
  assert.equal(audits().n, 0, 'the abort wrote no audit row');
  assert.equal(
    raw.prepare(`SELECT count(*) AS n FROM billing_events`).get<{ n: number }>()!.n, 0,
    'the abort wrote no event either',
  );
  assert.equal(
    raw.prepare(`SELECT count(*) AS n FROM admin_requests WHERE request_id = 'guard-0'`)
      .get<{ n: number }>()!.n, 0,
    'the abort left no claim behind',
  );

  // With a claim the content guards still fail closed: `changes` is always 0
  // for an INSTEAD OF trigger, so the audit trail and the status are the proof.
  const claim = (id: string) => raw
    .prepare(`INSERT INTO admin_requests (request_id, action, subject, created_at)
              VALUES (?, 'billing.review.resolve', 'operator', '2026-01-01T00:00:00.000Z')`)
    .run(id);
  claim('guard-1');
  insert.run('guard-1', 'operator', 'no-such-order', 'confirm', 'sha', '', '');
  claim('guard-2');
  insert.run('guard-2', 'operator', 'pro-review-guard', 'refund', 'sha', '', '');
  assert.equal(order().status, 'review', 'the order is untouched');
  assert.equal(audits().n, 0, 'a refused disposition leaves no audit trail');

  // The legal path still works straight through the view, and the payment
  // evidence columns only ever fill what was empty (audit F3).
  claim('guard-3');
  insert.run('guard-3', 'operator', 'pro-review-guard', 'confirm', 'sha',
    '2026-11-11T01:00:00.000Z', 'e'.repeat(64));
  assert.equal(order().status, 'confirmed');
  assert.equal(audits().n, 1);
  const evidence = raw
    .prepare(`SELECT aipay_confirmed_at, tx_hash FROM billing_orders WHERE merchant_order_id = 'pro-review-guard'`)
    .get() as { aipay_confirmed_at: string | null; tx_hash: string | null };
  assert.equal(evidence.aipay_confirmed_at, '2026-11-11T01:00:00.000Z');
  assert.equal(evidence.tx_hash, 'e'.repeat(64));
});

// ---------------------------------------------------------------------------
// The AIPAY preflight (audit F1 / F3), the fulfilment guard (F4), the
// late-payment follow-up (F5) and the independent follow-up steps (F7).
// ---------------------------------------------------------------------------

test('the confirm preflight refuses every unproven payment without a side effect', async (t) => {
  // 1. the provider cannot be reached at all.
  const unreachable = await resolveFixture(t, () => () => new Error('upstream unavailable'));
  addReviewOrder(unreachable.raw, 'confirm-fetch');
  await assertRefused(unreachable, 'confirm-fetch', 'confirm', /无法核对 AIPAY 状态，确认未执行/);

  // 2. the provider answers, but about a different amount.
  const mismatched = await resolveFixture(t, () => (url, reference) => ({
    order: {
      reference, merchantOrderId: 'confirm-mismatch', status: 'confirmed',
      amount: '1', asset: 'USDC', chainKey: 'base',
      confirmedAt: Date.now(), txHash: 'f'.repeat(64),
    },
  }));
  addReviewOrder(mismatched.raw, 'confirm-mismatch');
  await assertRefused(mismatched, 'confirm-mismatch', 'confirm', /AIPAY 数据与本地不一致，需人工核对/);

  // 3. the provider has not collected the money.
  const unpaid = await resolveFixture(t, pendingCanonical);
  addReviewOrder(unpaid.raw, 'confirm-pending');
  await assertRefused(unpaid, 'confirm-pending', 'confirm', /AIPAY 显示 pending，不能确认入账/);

  // 4. collected, but with no evidence pair anywhere (provider nor ledger).
  const evidenceless = await resolveFixture(t, (raw) => (url, reference) => {
    const row = raw
      .prepare(`SELECT merchant_order_id, amount, asset, chain_key FROM billing_orders WHERE aipay_reference = ?`)
      .get(reference) as
      | { merchant_order_id: string; amount: string; asset: string; chain_key: string }
      | undefined;
    if (!row) return { error: { code: 'not_found' } };
    return {
      order: {
        reference,
        merchantOrderId: row.merchant_order_id,
        status: 'confirmed',
        amount: row.amount,
        asset: row.asset,
        chainKey: row.chain_key,
        confirmedAt: null,
        txHash: null,
      },
    };
  });
  addReviewOrder(evidenceless.raw, 'confirm-noevidence');
  await assertRefused(evidenceless, 'confirm-noevidence', 'confirm', /缺少付款证据，无法确认/);

  // 5. no merchant key for this purpose.
  const keyless = await resolveFixture(t);
  addReviewOrder(keyless.raw, 'confirm-nokey');
  const noKey = await postResolve(keyless.app, keyless.cookie, {
    request_id: crypto.randomUUID(), order_id: 'confirm-nokey', decision: 'confirm',
  }, { ...env, AIPAY_API_KEY: undefined });
  assert.equal(noKey.status, 400);
  assert.match(await noKey.text(), /未配置 AIPAY 商户密钥/);
  assert.equal(
    keyless.raw.prepare(`SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`)
      .get<{ n: number }>()!.n, 0,
  );
  assert.equal(
    (keyless.raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'confirm-nokey'`)
      .get() as { status: string }).status, 'review',
  );

  // A refused confirm never even asked the provider for the money twice.
  assert.equal(unreachable.aipay.calls.length, 1);
});

test('the cancel preflight refuses a collected order and a network failure', async (t) => {
  // AIPAY says the money arrived: voiding it would lose the payment.
  const collected = await resolveFixture(t);
  addReviewOrder(collected.raw, 'cancel-collected');
  await assertRefused(collected, 'cancel-collected', 'cancel', /AIPAY 显示已收款，不能取消/);

  // The provider cannot be reached: refuse rather than guess.
  const unreachable = await resolveFixture(t, () => () => new Error('upstream unavailable'));
  addReviewOrder(unreachable.raw, 'cancel-fetch');
  await assertRefused(unreachable, 'cancel-fetch', 'cancel', /无法核对 AIPAY 状态，取消未执行/);

  // A cancel that could not even be checked never closes a checkout.
  assert.equal(unreachable.aipay.calls.length, 1, 'no second call after the failed check');
});

test('a fulfilled order refuses the cancel while an untouched one still voids', async (t) => {
  const fx = await resolveFixture(t, pendingCanonical);
  const { app, raw, cookie } = fx;

  // pro: the term already went out for this very order.
  addReviewOrder(raw, 'pro-fulfilled');
  raw.prepare(
    `INSERT INTO pro_entitlement_events
       (source_merchant_order_id, subject_id, kind, term_days, occurred_at, created_at)
     VALUES ('pro-fulfilled', 'example.com', 'grant', 30, '2026-11-11', '2026-11-11')`,
  ).run();
  await assertRefused(fx, 'pro-fulfilled', 'cancel', /已发放 Pro 权益/);

  // torch: the board row is already paid.
  addReviewOrder(raw, 'torch-fulfilled', { purpose: 'torch', amount: '10', termDays: null });
  raw.prepare(
    `INSERT INTO torch_purchases
       (domain, binding_code, merchant_order_id, amount, asset, chain_key, status, source, created_at, updated_at)
     VALUES ('example.com', 'BINDFULFILLED', 'torch-fulfilled', '10', 'USDC', 'base', 'paid', 'webhook',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  await assertRefused(fx, 'torch-fulfilled', 'cancel', /火把已入账/);

  // An order whose goods never went out still voids.
  addReviewOrder(raw, 'pro-free');
  const ok = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'pro-free', decision: 'cancel',
  });
  assert.equal(ok.status, 303);
  assert.equal(
    (raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-free'`).get() as { status: string }).status,
    'cancelled',
  );
  // The refused cancels never reached the provider's cancel endpoint.
  const closes = fx.aipay.calls.filter((call) => call.url.endsWith('/cancel'));
  assert.equal(closes.length, 1, 'only the unfulfilled cancel closes a checkout');
});

test('a late payment confirmed by hand brings the followed-up board rows back to paid', async (t) => {
  const fx = await resolveFixture(t); // the provider confirms the money
  const { app, db, raw, cookie } = fx;

  // torch: the ledger said expired, the purchase followed it into cancelled.
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status,
        aipay_reference, created_at, updated_at)
     VALUES ('torch-late', 'torch', 'example.com', '10', 'USDC', 'base', NULL, 'expired', 'ap_torch-late',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  raw.prepare(
    `INSERT INTO torch_purchases
       (domain, binding_code, merchant_order_id, amount, asset, chain_key, status, source, created_at, updated_at)
     VALUES ('example.com', 'BINDLATE', 'torch-late', '10', 'USDC', 'base', 'pending', NULL,
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  // promo: same story, half of it.
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status,
        aipay_reference, created_at, updated_at)
     VALUES ('promo-late', 'promo', 'example.com', '19', 'USDC', 'base', 30, 'expired', 'ap_promo-late',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  raw.prepare(
    `INSERT INTO detail_promos
       (domain, tier, term_days, amount, headline, body, status, merchant_order_id, created_at, updated_at)
     VALUES ('example.com', 19, 30, '19', 'Head', 'Body', 'pending', 'promo-late',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();

  await syncBoardLedgers(db, 'reconcile');
  assert.equal(
    (raw.prepare(`SELECT status FROM torch_purchases WHERE merchant_order_id = 'torch-late'`).get() as { status: string }).status,
    'cancelled', 'the purchase follows the expired ledger row',
  );
  assert.equal(
    (raw.prepare(`SELECT status FROM detail_promos WHERE merchant_order_id = 'promo-late'`).get() as { status: string }).status,
    'cancelled',
  );

  // The money did exist: the reconcile parks the ledger in `review`, the
  // operator confirms it through the real HTTP entry point.
  raw.prepare(`UPDATE billing_orders SET status = 'review' WHERE merchant_order_id IN ('torch-late', 'promo-late')`).run();
  const confirm = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'torch-late', decision: 'confirm',
  });
  assert.equal(confirm.status, 303);
  const confirmPromo = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'promo-late', decision: 'confirm',
  });
  assert.equal(confirmPromo.status, 303);

  const torch = raw.prepare(
    `SELECT status, tx_hash, paid_at FROM torch_purchases WHERE merchant_order_id = 'torch-late'`,
  ).get() as { status: string; tx_hash: string | null; paid_at: string | null };
  assert.equal(torch.status, 'paid', 'F5: cancelled → paid after the manual confirm');
  assert.equal(torch.tx_hash, 'd'.repeat(64), 'the provider evidence is carried over');
  assert.ok(torch.paid_at);
  assert.equal(
    (raw.prepare(`SELECT status FROM detail_promos WHERE merchant_order_id = 'promo-late'`).get() as { status: string }).status,
    'paid', 'F5: the promo half follows too',
  );
  // torch_totals is rebuilt from the paid rows in the same sweep.
  const totals = raw.prepare(
    `SELECT total_amount, total_count FROM torch_totals WHERE domain = 'example.com'`,
  ).get() as { total_amount: number; total_count: number } | undefined;
  assert.ok(totals, 'the totals row exists');
  assert.equal(totals!.total_count, 1);
  assert.equal(totals!.total_amount, 10);
});

test('a failing entitlement grant never stops the disposition or the ledger sweep', async (t) => {
  const fx = await resolveFixture(t);
  const { app, raw, cookie } = fx;
  addReviewOrder(raw, 'pro-review-nogrant');
  // Only the board sweep can move this row: it proves the sweep still ran
  // after the per-order grant above threw.
  raw.prepare(
    `INSERT INTO billing_orders
       (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status, created_at, updated_at)
     VALUES ('torch-sweep', 'torch', 'example.com', '10', 'USDC', 'base', NULL, 'confirmed',
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  raw.prepare(
    `INSERT INTO torch_purchases
       (domain, binding_code, merchant_order_id, amount, asset, chain_key, status, source, created_at, updated_at)
     VALUES ('example.com', 'BINDSWEEP', 'torch-sweep', '10', 'USDC', 'base', 'pending', NULL,
             '2026-11-11T00:00:00.000Z', '2026-11-11T00:00:00.000Z')`,
  ).run();
  // Break the grant underneath the disposition.
  raw.exec('DROP TABLE pro_entitlement_events');

  const response = await postResolve(app, cookie, {
    request_id: crypto.randomUUID(), order_id: 'pro-review-nogrant', decision: 'confirm',
  });
  assert.equal(response.status, 303, 'a failed grant must not fail the request');
  assert.equal(
    (raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-review-nogrant'`).get() as { status: string }).status,
    'confirmed',
  );
  assert.equal(
    (raw.prepare(`SELECT status FROM torch_purchases WHERE merchant_order_id = 'torch-sweep'`).get() as { status: string }).status,
    'paid', 'the ledger sweep still ran after the grant failed',
  );
});

// ---------------------------------------------------------------------------
// Parity: schema.sql and migrations/admin-billing-resolve.sql build the same
// disposition write path (the ad_checkout_state half is covered by the ad
// object parity in admin-sales.test.ts).
// ---------------------------------------------------------------------------

test('schema.sql ships the billing disposition write path (parity)', () => {
  const start = resolveMigration.indexOf('CREATE VIEW IF NOT EXISTS admin_billing_review_resolve');
  const end = resolveMigration.indexOf('END;', start) + 'END;'.length;
  const writeObjects = resolveMigration.slice(start, end);
  assert.ok(writeObjects.length > 0, 'the migration must contain the write view');
  assert.ok(
    SCHEMA_SQL.includes(writeObjects),
    'fresh schema must contain the disposition view and trigger verbatim',
  );
});
