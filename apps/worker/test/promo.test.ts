// test/promo.test.ts — owner promo cards: gates, verification, Pro pricing,
// the review write path and the public card read.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  createPromoOrder,
  expirePromos,
  moderatePromo,
  readActivePromo,
  readPromoOrder,
} from '../src/promo.ts';
import { syncBoardLedgers } from '../src/torch.ts';
import { readCommercialBoard, renderCommercialBoard } from '../src/admin-commercial.ts';
import { hashToken } from '../src/email.ts';
import { openSeededDb } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/paid-boards.sql', import.meta.url), 'utf8');
const pauseMigration = readFileSync(new URL('../migrations/admin-promo-pause.sql', import.meta.url), 'utf8');
const now = new Date('2026-11-26T12:00:00.000Z');
const WALLET = '0x3333333333333333333333333333333333333333';
const env = { PAID_SALES_OPEN: 'true', AIPAY_API_KEY: 'main-key', AIPAY_PROMO_API_KEY: 'promo-key' };
const token = 'verified-test-owner';
const application = (overrides: Record<string, unknown> = {}) => ({
  requestId: crypto.randomUUID(),
  domain: 'example.com',
  tier: 19,
  headline: 'Ship faster with AI agents',
  body: 'Tools to build and ship software for machines.',
  ...overrides,
});

async function fixture(options: { wallet?: string | null; recipient?: string } = {}) {
  const { raw, db } = openSeededDb();
  raw.exec(migration);
  raw.exec(migration); // additive and safe to re-apply
  raw.exec(pauseMigration);
  raw.exec(pauseMigration); // additive and safe to re-apply
  const wallet = options.wallet === null ? null : (options.wallet ?? WALLET);
  const recipient = options.recipient ?? wallet ?? WALLET;
  if (wallet !== null) {
    raw.prepare(`INSERT INTO admin_settings (key, value_json, updated_at, updated_by)
                 VALUES ('promo_wallet', ?, ?, 'test')`)
      .run(JSON.stringify(wallet), now.toISOString());
  }
  const hash = await hashToken(token);
  for (const domain of ['example.com', 'coolsite.io']) {
    raw.prepare(`INSERT INTO owner_emails (domain, email_cipher, email_hash, verified_at, manage_token_hash)
      VALUES (?, 'cipher', 'hash', ?, ?)`).run(domain, now.toISOString(), hash);
  }
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('/v1/merchants/me')) {
      return Response.json({ merchant: { shopName: 'AFR Promo', recipientAddress: recipient } });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: target, auth: new Headers(init?.headers).get('authorization'), body });
    return Response.json({
      order: {
        ...body, status: 'pending', reference: `ap_${String(body.merchantOrderId)}`,
        checkoutUrl: `https://aipay.im/checkout/${String(body.merchantOrderId)}`, expiresAt: +now + 900_000,
      },
    });
  };
  const create = (overrides: Record<string, unknown> = {}, orderEnv: Record<string, unknown> = env, manage = token) =>
    createPromoOrder(db, { input: application(overrides), manageToken: manage, env: orderEnv as typeof env, fetchImpl, now });
  const buy = async (overrides: Record<string, unknown> = {}) => {
    const result = await create(overrides);
    assert.ok(result.ok, JSON.stringify(result));
    return result.order;
  };
  const settle = (orderId: string, status: 'confirmed' | 'expired' = 'confirmed') => {
    raw.prepare(`UPDATE billing_orders SET status = ?, aipay_confirmed_at = ?, tx_hash = ? WHERE merchant_order_id = ?`)
      .run(status, status === 'confirmed' ? now.toISOString() : null,
        status === 'confirmed' ? '0x' + 'a'.repeat(64) : null, orderId);
  };
  return { raw, db, calls, create, buy, settle, fetchImpl };
}

it('keeps promos unreachable while the sales switch is off (default)', async () => {
  const { raw, create } = await fixture();
  const result = await create({}, {});
  assert.deepEqual(result, { ok: false, status: 403, error: 'promo_sales_closed' });
  assert.equal(raw.prepare('SELECT count(*) AS n FROM detail_promos').get<{ n: number }>()?.n, 0);
});

it('fails closed on missing keys, wallet settings and a mismatched recipient', async () => {
  const noKey = await fixture().then(({ create }) => create({}, { PAID_SALES_OPEN: 'true' }));
  assert.deepEqual(noKey, { ok: false, status: 503, error: 'billing_not_configured' });

  const noWallet = await fixture({ wallet: null }).then(({ create }) => create());
  assert.deepEqual(noWallet, { ok: false, status: 503, error: 'settings_missing' });

  const mismatch = await fixture({ wallet: WALLET, recipient: '0x5555555555555555555555555555555555555555' })
    .then(({ create }) => create());
  assert.deepEqual(mismatch, { ok: false, status: 503, error: 'wallet_mismatch' });
});

it('requires an owned, verified site and rejects bad copy', async () => {
  const { create } = await fixture();
  assert.deepEqual(await create({}, env, 'wrong-token'), { ok: false, status: 401, error: 'unauthorized' });
  assert.deepEqual(await create({ domain: 'missing.test' }), { ok: false, status: 401, error: 'unauthorized' });
  // Owned but never verified.
  assert.deepEqual(await create({ domain: 'coolsite.io' }), { ok: false, status: 403, error: 'not_verified' });
  for (const [overrides, error] of [
    [{ tier: 29 }, 'invalid_tier'],
    [{ tier: '19' }, 'invalid_tier'],
    [{ requestId: 'nope' }, 'invalid_request_id'],
    [{ domain: '' }, 'invalid_domain'],
    [{ headline: '官方认证推荐' }, 'disallowed_claim'],
    [{ headline: 'OFFICIALLY ENDORSED BY AFR' }, 'disallowed_claim'],
    [{ headline: 'x'.repeat(41) }, 'invalid_copy'],
    [{ body: 'y'.repeat(91) }, 'invalid_copy'],
  ] as const) {
    const result = await create(overrides);
    assert.ok(!result.ok, JSON.stringify(overrides));
    assert.equal(result.error, error);
  }
});

it('prices $19/$49/$149 for 30/90/365 days, halved while the site holds Pro', async () => {
  const plainFixture = await fixture();
  const plain = await plainFixture.buy({ tier: 49 });
  assert.equal(plain.amount, 49);
  assert.equal(plain.termDays, 90);
  assert.equal(plain.isProHalf, false);
  assert.equal(plain.status, 'pending');
  assert.match(plain.checkoutUrl ?? '', /^https:\/\/aipay\.im\//);
  assert.match(plainFixture.calls[0]?.auth ?? '', /promo-key/);
  assert.equal(plainFixture.calls[0]?.body.amount, '49');
  const plainLedger = plainFixture.raw
    .prepare('SELECT term_days, purpose FROM billing_orders WHERE merchant_order_id = ?')
    .get<{ term_days: number; purpose: string }>(plain.orderId);
  assert.equal(plainLedger?.term_days, 90);
  assert.equal(plainLedger?.purpose, 'promo');

  // The same site with a live Pro term pays half, frozen into the row.
  const proFixture = await fixture();
  proFixture.raw
    .prepare(`INSERT INTO pro_entitlement_events (source_merchant_order_id, subject_id, kind, term_days, occurred_at, created_at)
              VALUES (?, 'example.com', 'grant', 30, ?, ?)`)
    .run('pro-fixture', now.toISOString(), now.toISOString());
  const half = await proFixture.buy({ tier: 149 });
  assert.equal(half.amount, 74.5);
  assert.equal(half.isProHalf, true);
  assert.equal(half.termDays, 365);
  assert.equal(proFixture.calls[0]?.body.amount, '74.5');
});

it('refuses a second live promo for the same domain', async () => {
  const { raw, buy, create } = await fixture();
  const first = await buy();
  assert.equal(first.tier, 19);
  const second = await create({ tier: 49 });
  assert.deepEqual(second, { ok: false, status: 409, error: 'order_pending' });
  assert.equal(raw.prepare('SELECT count(*) AS n FROM detail_promos').get<{ n: number }>()?.n, 1);
});

it('answers the owner order view only to the owner', async () => {
  const { db, buy } = await fixture();
  const order = await buy();
  const denied = await readPromoOrder(db, order.orderId, 'wrong');
  assert.equal(denied.status, 404);
  const missing = await readPromoOrder(db, 'promo-00000000-0000-4000-8000-000000000000', token);
  assert.equal(missing.status, 404);
  const mine = await readPromoOrder(db, order.orderId, token);
  assert.ok(mine.ok);
  assert.equal(mine.order.domain, 'example.com');
  assert.equal(mine.order.paid, false);
  assert.equal(mine.order.reviewNote, null, 'a NULL note projects as null');
});

it('exposes the review note only on a rejected order (owner projection)', async () => {
  // Same rule as ads.ts: a note is the owner's rejection reason only when the
  // order was rejected — on any other status it is the operator's internal
  // remark and must never leave the admin console.

  // Non-rejected with a note: paid → the approve view writes review_note too.
  const approvedFixture = await fixture();
  const paid = await approvedFixture.buy();
  approvedFixture.settle(paid.orderId, 'confirmed');
  await syncBoardLedgers(approvedFixture.db, 'webhook', now);
  const paidId = orderId(approvedFixture.raw, paid.orderId);
  const approved = await moderatePromo(approvedFixture.db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id: paidId, decision: 'approve', note: 'internal: fine', now,
  });
  assert.equal(approved.result, 'applied');
  assert.equal(
    approvedFixture.raw
      .prepare('SELECT review_note FROM detail_promos WHERE id = ?').get<{ review_note: string }>(paidId)?.review_note,
    'internal: fine',
  );
  const activeView = await readPromoOrder(approvedFixture.db, paid.orderId, token);
  assert.ok(activeView.ok);
  assert.equal(activeView.order.status, 'active');
  assert.equal(activeView.order.reviewNote, null, 'a note on a non-rejected order stays internal');

  // Rejected with a note: the note is the owner's reason and must come back.
  const rejecting = await fixture();
  const order = await rejecting.buy();
  rejecting.settle(order.orderId, 'confirmed');
  await syncBoardLedgers(rejecting.db, 'webhook', now);
  const id = orderId(rejecting.raw, order.orderId);
  const rejectedRun = await moderatePromo(rejecting.db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'reject', note: 'Copy needs a source link', now,
  });
  assert.equal(rejectedRun.result, 'applied');
  const rejectedView = await readPromoOrder(rejecting.db, order.orderId, token);
  assert.ok(rejectedView.ok);
  assert.equal(rejectedView.order.status, 'rejected');
  assert.equal(rejectedView.order.reviewNote, 'Copy needs a source link');

  // Rejected with no note still projects null.
  rejecting.raw.prepare(`UPDATE detail_promos SET review_note = NULL WHERE merchant_order_id = ?`).run(order.orderId);
  const emptyView = await readPromoOrder(rejecting.db, order.orderId, token);
  assert.ok(emptyView.ok);
  assert.equal(emptyView.order.reviewNote, null);
});

it('publishes the card only after payment and approval, inside the term', async () => {
  const { raw, db, buy, settle } = await fixture();
  assert.equal(await readActivePromo(db, 'example.com', now), null);

  const order = await buy();
  settle(order.orderId, 'confirmed');
  await syncBoardLedgers(db, 'webhook', now); // the ledger side effect the webhook runs
  assert.equal(await readActivePromo(db, 'example.com', now), null); // paid, not approved yet

  const decided = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id: orderId(raw, order.orderId),
    decision: 'approve', note: 'ok', now,
  });
  assert.equal(decided.result, 'applied');
  const active = await readActivePromo(db, 'example.com', now);
  assert.ok(active);
  assert.equal(active.domain, 'example.com');
  assert.equal(active.headline, 'Ship faster with AI agents');
  assert.ok(active.startsAt <= now.toISOString() && now.toISOString() < active.endsAt);

  // The other site never bought one, and an unknown domain publishes nothing.
  assert.equal(await readActivePromo(db, 'coolsite.io', now), null);
  assert.equal(await readActivePromo(db, 'missing.test', now), null);
  assert.equal(await readActivePromo(db, '　', now), null);

  // Past the term the card is gone even if the row still says active.
  raw.prepare('UPDATE detail_promos SET ends_at = ? WHERE merchant_order_id = ?')
    .run('2026-11-20T00:00:00.000Z', order.orderId);
  assert.equal(await readActivePromo(db, 'example.com', now), null);
});

function orderId(raw: ReturnType<typeof openSeededDb>['raw'], merchantOrderId: string): number {
  const row = raw.prepare('SELECT id FROM detail_promos WHERE merchant_order_id = ?').get<{ id: number }>(merchantOrderId);
  assert.ok(row);
  return row.id;
}

it('runs the review through the write view: request id, audit and replay', async () => {
  const { raw, db, buy, settle } = await fixture();
  const order = await buy();
  const id = orderId(raw, order.orderId);
  const requestId = crypto.randomUUID();

  // Approving before payment is impossible: the trigger reads the ledger.
  const unpaid = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'approve', now,
  });
  assert.equal(unpaid.result, 'conflict');

  settle(order.orderId, 'confirmed');
  await syncBoardLedgers(db, 'webhook', now);

  const applied = await moderatePromo(db, { requestId, subject: 'local:ops', id, decision: 'approve', note: 'ok', now });
  assert.equal(applied.result, 'applied');
  const replayed = await moderatePromo(db, { requestId, subject: 'local:ops', id, decision: 'approve', now });
  assert.equal(replayed.result, 'replayed');

  const status = raw.prepare('SELECT status, approval_request_id FROM detail_promos WHERE id = ?').get<{ status: string; approval_request_id: string }>(id);
  assert.equal(status?.status, 'active');
  assert.equal(status?.approval_request_id, requestId);
  const audit = raw.prepare(`SELECT action, target FROM admin_audit WHERE request_id = ?`).all<{ action: string; target: string }>(requestId);
  assert.deepEqual(audit.map((row) => [row.action, row.target]), [['promo.approve', `promo:${id}`]]);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM admin_requests WHERE request_id = ?').get<{ n: number }>(requestId)?.n, 1);

  // A second approve on an active row conflicts; reject works on paid rows.
  const again = await moderatePromo(db, { requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'approve', now });
  assert.equal(again.result, 'conflict');
});

it('closes expired terms on the daily sweep', async () => {
  const { raw, db, buy, settle } = await fixture();
  const order = await buy();
  settle(order.orderId, 'confirmed');
  await syncBoardLedgers(db, 'webhook', now);
  await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id: orderId(raw, order.orderId), decision: 'approve', now,
  });
  raw.prepare('UPDATE detail_promos SET ends_at = ? WHERE merchant_order_id = ?')
    .run('2026-11-25T00:00:00.000Z', order.orderId);
  const expired = await expirePromos(db, now);
  assert.equal(expired, 1);
  assert.equal(raw.prepare('SELECT status FROM detail_promos').get<{ status: string }>()?.status, 'expired');
  assert.equal(await expirePromos(db, now), 0);
});

// ---------------------------------------------------------------------------
// Pause / resume (coverage audit P2-21)
// ---------------------------------------------------------------------------

it('ships the pause/resume migration inside schema.sql (parity)', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  assert.ok(schema.includes(pauseMigration), 'fresh schema must contain migrations/admin-promo-pause.sql');
});

/** Approve a paid promo and return its row id. */
async function approvedFixture() {
  const f = await fixture();
  const order = await f.buy();
  f.settle(order.orderId, 'confirmed');
  await syncBoardLedgers(f.db, 'webhook', now);
  const id = orderId(f.raw, order.orderId);
  const decided = await moderatePromo(f.db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'approve', note: 'ok', now,
  });
  assert.equal(decided.result, 'applied');
  return { ...f, id, order };
}

it('pauses and resumes a live promo: state machine, audit, claim and public read', async () => {
  const { raw, db, id, order, create } = await approvedFixture();
  assert.ok(await readActivePromo(db, 'example.com', now));

  // The typed confirmation is checked before the request id is claimed.
  const wrongConfirm = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'pause', confirm: 'other.test', now,
  });
  assert.equal(wrongConfirm.result, 'conflict');
  assert.equal(
    raw.prepare('SELECT count(*) AS n FROM admin_requests').get<{ n: number }>()?.n, 1,
    'a mistyped confirmation burns no request id',
  );

  const pauseId = crypto.randomUUID();
  const paused = await moderatePromo(db, {
    requestId: pauseId, subject: 'local:ops', id, decision: 'pause', confirm: 'example.com', note: 'hold', now,
  });
  assert.equal(paused.result, 'applied');
  assert.equal(
    raw.prepare('SELECT status FROM detail_promos WHERE id = ?').get<{ status: string }>(id)?.status, 'paused',
  );
  // Public read: the card is gone the moment the row leaves `active`.
  assert.equal(await readActivePromo(db, 'example.com', now), null);
  // Audit + claim in the same transaction.
  const audit = raw
    .prepare('SELECT action, target, after_json FROM admin_audit WHERE request_id = ?')
    .get<{ action: string; target: string; after_json: string }>(pauseId);
  assert.equal(audit?.action, 'promo.pause');
  assert.equal(audit?.target, `promo:${id}`);
  assert.match(audit?.after_json ?? '', /"status":"paused"/);
  const claim = raw
    .prepare('SELECT action FROM admin_requests WHERE request_id = ?')
    .get<{ action: string }>(pauseId);
  assert.equal(claim?.action, 'promo.pause');
  // Replay: same request id, nothing changes.
  const replayed = await moderatePromo(db, {
    requestId: pauseId, subject: 'local:ops', id, decision: 'pause', confirm: 'example.com', now,
  });
  assert.equal(replayed.result, 'replayed');

  // A paused promo refuses a new order for the same domain (fail-closed).
  const blocked = await create({ requestId: crypto.randomUUID() });
  assert.deepEqual(blocked, { ok: false, status: 409, error: 'order_pending' });
  // The owner still sees the order, now labelled paused.
  const ownerView = await readPromoOrder(db, order.orderId, token);
  assert.ok(ownerView.ok);
  assert.equal(ownerView.order.status, 'paused');

  // Resume needs the confirmation too, then everything is back.
  const noConfirm = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'resume', now,
  });
  assert.equal(noConfirm.result, 'conflict');
  const resumeId = crypto.randomUUID();
  const resumed = await moderatePromo(db, {
    requestId: resumeId, subject: 'local:ops', id, decision: 'resume', confirm: 'EXAMPLE.com', now,
  });
  assert.equal(resumed.result, 'applied');
  assert.equal(
    raw.prepare('SELECT status FROM detail_promos WHERE id = ?').get<{ status: string }>(id)?.status, 'active',
  );
  assert.equal(
    raw.prepare('SELECT action FROM admin_requests WHERE request_id = ?').get<{ action: string }>(resumeId)?.action,
    'promo.resume',
  );
  assert.ok(await readActivePromo(db, 'example.com', now));
  // The term never moved: pausing is not an extension.
  const ends = raw.prepare('SELECT ends_at FROM detail_promos WHERE id = ?').get<{ ends_at: string }>(id);
  assert.equal(ends?.ends_at, '2026-12-26T12:00:00.000Z');
});

it('refuses illegal promo transitions and an unclaimed write', async () => {
  const { raw, db, id } = await approvedFixture();

  // Resuming a row that is still active conflicts: only paused → active moves.
  const resume = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'resume', confirm: 'example.com', now,
  });
  assert.equal(resume.result, 'conflict');
  // Pausing works once, then conflicts: the second read no longer matches.
  const first = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'pause', confirm: 'example.com', now,
  });
  assert.equal(first.result, 'applied');
  const twice = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'pause', confirm: 'example.com', now,
  });
  assert.equal(twice.result, 'conflict');

  // Unknown decisions are rejected before anything is written.
  const bogus = await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'delete', now,
  });
  assert.equal(bogus.result, 'conflict');

  // The view itself refuses a write without the admin_requests claim.
  assert.throws(
    () => raw.prepare(
      `INSERT INTO admin_promo_pause (request_id, subject, promo_id, note, now)
       VALUES (?, ?, ?, '', ?)`,
    ).run(crypto.randomUUID(), 'local:ops', id, now.toISOString()),
    /promo_admin_request_required/,
  );

  // A promo that never got approved cannot be paused (paid → active only).
  const fresh = await fixture();
  const order = await fresh.buy();
  fresh.settle(order.orderId, 'confirmed');
  await syncBoardLedgers(fresh.db, 'webhook', now);
  const paidId = orderId(fresh.raw, order.orderId);
  const early = await moderatePromo(fresh.db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id: paidId, decision: 'pause',
    confirm: 'example.com', now,
  });
  assert.equal(early.result, 'conflict');
  assert.equal(
    fresh.raw.prepare('SELECT status FROM detail_promos WHERE id = ?').get<{ status: string }>(paidId)?.status,
    'paid',
  );
  // …and no audit row was written for a refused transition.
  assert.equal(
    fresh.raw.prepare('SELECT count(*) AS n FROM admin_audit WHERE action = ?').get<{ n: number }>('promo.pause')?.n,
    0,
  );
});

// ---------------------------------------------------------------------------
// The console controls (coverage audit P2-21, C domain)
// ---------------------------------------------------------------------------

it('offers pause on a live promo and resume on a paused one, both with a typed domain confirmation', async () => {
  const { db, raw, id } = await approvedFixture();
  const live = await readCommercialBoard(db);
  const liveHtml = renderCommercialBoard(live).toString();
  const liveRow = liveHtml.slice(liveHtml.indexOf(`#${id} example.com`));
  assert.match(liveRow, /name="decision" value="pause"/);
  assert.match(liveRow, /暂停推广/);
  assert.match(liveRow, /输入 example\.com 确认/, 'the operator types the promoting domain');
  assert.match(liveRow, /name="confirm"/);
  // No approve/reject form on a row that is already approved.
  assert.doesNotMatch(liveRow.slice(0, liveRow.indexOf('</tr>')), /value="approve"/);

  await moderatePromo(db, {
    requestId: crypto.randomUUID(), subject: 'local:ops', id, decision: 'pause', confirm: 'example.com', now,
  });
  const paused = await renderCommercialBoard(await readCommercialBoard(db)).toString();
  const pausedRow = paused.slice(paused.indexOf(`#${id} example.com`));
  assert.match(pausedRow, /name="decision" value="resume"/);
  assert.match(pausedRow, /恢复推广/);
  assert.match(pausedRow, /name="confirm"/);
  assert.doesNotMatch(pausedRow.slice(0, pausedRow.indexOf('</tr>')), /value="pause"/);
  // The Chinese state label is on the page too.
  assert.match(pausedRow, /已暂停/);
  assert.equal(
    raw.prepare('SELECT count(*) AS n FROM admin_audit WHERE action LIKE ?').get<{ n: number }>('promo.%')?.n, 2,
    'one approve row and one pause row, nothing else',
  );
});
