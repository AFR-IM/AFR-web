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
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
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
  raw: ReturnType<typeof openSeededDb>['raw'];
  cookie: string;
}

async function fixture(t: TestContext): Promise<Fixture> {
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
  const app = createApp({ db });
  return { app, raw, cookie: await login(app) };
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

interface ResolveFixture extends Fixture {}

/** The console fixture plus the disposition migration and one review order. */
async function resolveFixture(t: TestContext): Promise<ResolveFixture> {
  const fx = await fixture(t);
  fx.raw.exec(resolveMigration);
  // Idempotent: the migration must be safe to re-apply on a live database.
  fx.raw.exec(resolveMigration);
  return fx;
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

function postResolve(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, string>) {
  return app.request(base + '/admin/commercial/order/resolve', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams(body),
  }, env);
}

test('confirming a review order flips the ledger, grants the entitlement and audits once', async (t) => {
  const { app, raw, cookie } = await resolveFixture(t);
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

  const order = raw.prepare('SELECT status FROM billing_orders WHERE merchant_order_id = ?')
    .get('pro-review-1') as { status: string };
  assert.equal(order.status, 'confirmed');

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

  // The same request id cannot act twice.
  const replay = await postResolve(app, cookie, {
    request_id: requestId, order_id: 'pro-review-1', decision: 'confirm',
  });
  assert.equal(replay.status, 303);
  assert.equal(replay.headers.get('location'), '/admin/commercial?notice=replayed');
  const audits = raw.prepare(
    `SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).get<{ n: number }>()!;
  assert.equal(audits.n, 1, 'a replay must not dispose of the order again');
});

test('cancelling a review order voids it and grants nothing', async (t) => {
  const { app, raw, cookie } = await resolveFixture(t);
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
  const { app, raw, cookie } = await resolveFixture(t);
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
  const { app, raw, cookie } = await resolveFixture(t);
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

test('the write view fails closed on an unknown order or an illegal decision', async (t) => {
  const { raw } = await resolveFixture(t);
  addReviewOrder(raw, 'pro-review-guard');
  const insert = raw.prepare(
    `INSERT INTO admin_billing_review_resolve (request_id, subject, order_id, decision, payload_sha256)
     VALUES (?, ?, ?, ?, ?)`,
  );

  // Fail-closed is asserted on effects: `changes` is always 0 for an
  // INSTEAD OF trigger, so the audit trail and the order status are the proof.
  insert.run('guard-1', 'operator', 'no-such-order', 'confirm', 'sha');
  insert.run('guard-2', 'operator', 'pro-review-guard', 'refund', 'sha');
  const order = raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-review-guard'`)
    .get() as { status: string };
  assert.equal(order.status, 'review', 'the order is untouched');

  const audits = raw.prepare(
    `SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`,
  ).get<{ n: number }>()!;
  assert.equal(audits.n, 0, 'a refused disposition leaves no audit trail');

  // The legal path still works straight through the view.
  insert.run('guard-3', 'operator', 'pro-review-guard', 'cancel', 'sha');
  assert.equal(
    (raw.prepare(`SELECT status FROM billing_orders WHERE merchant_order_id = 'pro-review-guard'`).get() as { status: string }).status,
    'cancelled',
  );
  assert.equal(
    raw.prepare(`SELECT count(*) AS n FROM admin_audit WHERE action = 'billing.review.resolve'`).get<{ n: number }>()!.n, 1,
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
