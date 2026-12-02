// test/admin-ledger.test.ts — the AIPAY ledger visibility of the commercial
// board (coverage audit P1-7, domain C).
//
// Before this batch the order table only queried purpose IN ('pro','api') and
// neither billing_events nor billing_reconcile_state was ever read, so an ad /
// torch / promo order, a stuck `review` row or a frozen reconciliation cursor
// was invisible in the console. The board is read-only here: no audit row, no
// request-id claim, and the entitlement tables stay untouched.

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/index.ts';
import { readCommercialBoard } from '../src/admin-commercial.ts';
import { openSeededDb } from './helpers.ts';

const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
};

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL, password: env.ADMIN_LOGIN_SECRET }),
  }, env);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

async function fixture(t: TestContext) {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  const orders: [string, string, string, string][] = [
    // merchant_order_id, purpose, subject, status
    ['pro-example.com-1', 'pro', 'example.com', 'confirmed'],
    ['api-coolsite.io-1', 'api', 'coolsite.io', 'pending'],
    ['ad-example.com-1', 'ad', 'example.com', 'confirmed'],
    ['torch-pool-1', 'torch', 'torch', 'review'],
    ['promo-example.com-1', 'promo', 'example.com', 'confirmed'],
  ];
  for (const [id, purpose, subject, status] of orders) {
    raw
      .prepare(
        `INSERT INTO billing_orders
           (merchant_order_id, purpose, subject_id, amount, asset, chain_key, term_days, status,
            aipay_reference, created_at, updated_at)
         VALUES (?, ?, ?, '12', 'USDC', 'base', 30, ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run(id, purpose, subject, status, `ap_${id}`);
  }

  raw
    .prepare(
      `INSERT INTO billing_events
         (merchant_order_id, event_key, source, event_type, payload_sha256, before_status, after_status, created_at)
       VALUES ('pro-example.com-1', 'evt-1', 'webhook', 'order.confirmed', 'aa', 'pending', 'confirmed', '2026-12-01T01:00:00.000Z')`,
    )
    .run();
  raw
    .prepare(
      `INSERT INTO billing_events
         (merchant_order_id, event_key, source, event_type, payload_sha256, before_status, after_status, created_at)
       VALUES ('torch-pool-1', 'evt-2', 'reconcile', 'order.review', 'bb', 'pending', 'review', '2026-12-01T02:00:00.000Z')`,
    )
    .run();
  raw
    .prepare(
      `INSERT INTO billing_reconcile_state (id, cursor, filter_status, updated_at)
       VALUES (1, 'cursor-page-3', NULL, '2026-12-01T02:30:00.000Z')`,
    )
    .run();

  const app = createApp({ db });
  return { db, raw, app, cookie: await login(app) };
}

test('the ledger board reads every purpose, the review orders, the events and the cursor', async (t) => {
  const { db, raw } = await fixture(t);
  const board = await readCommercialBoard(db);

  // Orders: all five purposes, newest first — not just pro/api.
  assert.deepEqual(
    board.orders.map(order => order.purpose).sort(),
    ['ad', 'api', 'pro', 'promo', 'torch'],
  );
  assert.equal(board.orders.length, 5);

  // The order that blocks entitlement grants is called out separately.
  assert.deepEqual(board.reviewOrders.map(order => order.merchant_order_id), ['torch-pool-1']);
  assert.equal(board.reviewOrders[0]!.aipay_reference, 'ap_torch-pool-1');

  // The billing trail and the reconciliation checkpoint.
  assert.deepEqual(board.events.map(event => event.event_type), ['order.review', 'order.confirmed']);
  assert.equal(board.reconcile?.cursor, 'cursor-page-3');
  assert.equal(board.reconcile?.filter_status, null);
  assert.equal(board.reconcile?.updated_at, '2026-12-01T02:30:00.000Z');

  // Read-only: the board itself never writes.
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM admin_audit').get() as { n: number }).n, 0);
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM admin_requests').get() as { n: number }).n, 0);
});

test('the console page shows every product, the reference, the review warning and the events', async (t) => {
  const { app, cookie } = await fixture(t);
  const response = await app.request(base + '/admin/commercial', { headers: { Cookie: cookie } }, env);
  assert.equal(response.status, 200);
  const html = await response.text();

  assert.match(html, /最近订单（全部商品）/);
  assert.match(html, /账本对账（只读）/);
  // The product labels of the three orders that were invisible before.
  assert.match(html, /广告/);
  assert.match(html, /火把/);
  assert.match(html, /推广/);
  assert.match(html, /ad-example\.com-1/);
  assert.match(html, /promo-example\.com-1/);
  // The AIPAY reference column (the audit called it missing from the header).
  assert.match(html, /AIPAY 参考/);
  assert.match(html, /ap_ad-example\.com-1/);
  // The review warning and its row.
  assert.match(html, /1 笔订单停在 review/);
  assert.match(html, /torch-pool-1/);
  // The reconciliation checkpoint and the billing events table.
  assert.match(html, /cursor-page-3/);
  assert.match(html, /2026-12-01T02:30:00\.000Z/);
  assert.match(html, /billing_events 最近 20 条/);
  assert.match(html, /order\.confirmed/);
  assert.match(html, /reconcile/);
  // Real markup, not escaped text.
  assert.match(html, /<table/);
  assert.ok(!html.includes('&lt;table'), 'the page is not escaped twice');
});

test('an empty ledger renders without a cursor row and without errors', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const board = await readCommercialBoard(db);
  assert.deepEqual(board.orders, []);
  assert.deepEqual(board.reviewOrders, []);
  assert.deepEqual(board.events, []);
  assert.equal(board.reconcile, null);

  const app = createApp({ db });
  const cookie = await login(app);
  const response = await app.request(base + '/admin/commercial', { headers: { Cookie: cookie } }, env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /没有停在 review 的订单/);
  assert.match(html, /尚无 billing_reconcile_state 行/);
  assert.match(html, /暂无记录/);
});
