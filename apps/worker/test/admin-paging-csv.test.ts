// test/admin-paging-csv.test.ts — coverage audit P2-24:
//
//   * every list that used to stop at "the first 50 rows" is a page now, with
//     the clamp rule /admin/audit already used;
//   * one section's pager link carries the other sections' page back, so
//     paging a panel never resets the rest of the board;
//   * the CSV exports answer the same columns as the page, mask exactly what
//     the page masks, never write an audit row, and 401 for an anonymous
//     request (the same central guard as every other /admin/* path).

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readContentBoard, renderContentBoard } from '../src/admin-content.ts';
import { readCommercialBoard, renderCommercialBoard } from '../src/admin-commercial.ts';
import { clampPage, clampPageSize, readPageParams, readPaged, ADMIN_MAX_PAGE_SIZE } from '../src/admin-paging.ts';
import { AUDIT_CSV_HEADERS } from '../src/admin-audit.ts';
import { API_KEYS_CSV_HEADERS, ORDERS_CSV_HEADERS } from '../src/admin-commercial.ts';
import { createApp } from '../src/index.ts';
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

const csvText = (body: string): string[] => body.replace(/^\uFEFF/, '').split('\r\n').filter(Boolean);

// ---------------------------------------------------------------------------
// The clamp + the parameter map
// ---------------------------------------------------------------------------

test('the clamp collapses an unusable page into range', () => {
  assert.equal(clampPage(1, 3), 1);
  assert.equal(clampPage(99, 3), 3, 'past the end lands on the last page');
  assert.equal(clampPage(0, 3), 1, 'zero is not a page');
  assert.equal(clampPage(-4, 3), 1);
  assert.equal(clampPage(Number.NaN, 3), 1);
  assert.equal(clampPage(undefined, 3), 1);
  assert.equal(clampPage(Number.POSITIVE_INFINITY, 3), 3);
  assert.equal(clampPageSize(99999), ADMIN_MAX_PAGE_SIZE, 'a page size is bounded');
  assert.equal(clampPageSize(0), 1);
  assert.equal(clampPageSize(undefined), 50);
});

test('only well-formed <section>_page keys are read', () => {
  const params = readPageParams(new URLSearchParams('claims_page=2&bogus_page=3&keys_page=abc&other_page=07'));
  assert.deepEqual(params, { claims_page: '2', other_page: '07' });
});

// ---------------------------------------------------------------------------
// Pagination of the B and C boards
// ---------------------------------------------------------------------------

test('the content board pages claims, tickets, verified and the other list', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  for (let i = 0; i < 60; i++) {
    raw.prepare(`INSERT INTO claims (domain, statement, status, created_at) VALUES (?, ?, 'pending', ?)`)
      .run(`claim-${i}.test`, `statement ${i}`, `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
  }

  const first = await readContentBoard(db);
  assert.equal(first.pendingClaims.length, 50);
  assert.equal(first.paged.claims.total, 60);
  assert.equal(first.paged.claims.pages, 2);
  assert.equal(first.paged.claims.page, 1);

  // Page 1 offers the next page.
  const firstHtml = renderContentBoard(first).toString();
  assert.match(firstHtml, /claims_page=2/);

  const second = await readContentBoard(db, { claims_page: '2' });
  assert.equal(second.pendingClaims.length, 10);
  assert.equal(second.paged.claims.page, 2);

  // Out of range collapses instead of returning an empty page.
  const beyond = await readContentBoard(db, { claims_page: '99' });
  assert.equal(beyond.paged.claims.page, 2);
  assert.equal(beyond.pendingClaims.length, 10);

  // A pager link carries every other section's page back, clamped into range:
  // the tickets list is empty here, so `tickets_page=3` echoes as page 1 and
  // the link can never point at a page that does not exist.
  const mixed = await readContentBoard(db, { claims_page: '2', tickets_page: '3' });
  assert.equal(mixed.paged.tickets.page, 1);
  assert.equal(mixed.params.tickets_page, '1');
  const mixedHtml = renderContentBoard(mixed).toString();
  assert.match(mixedHtml, /claims_page=1(?![0-9])/, 'the pager offers the previous page');
  assert.match(mixedHtml, /tickets_page=1(?![0-9])/, 'the other section rode along, clamped');
  assert.doesNotMatch(mixedHtml, /tickets_page=3/);
});

test('the commercial board pages the ledger and the key table', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  for (let i = 0; i < 60; i++) {
    raw.prepare(
      `INSERT INTO billing_orders (merchant_order_id, purpose, subject_id, amount, asset, chain_key, status, created_at, updated_at)
       VALUES (?, 'pro', 'example.com', '12', 'USDC', 'base', 'confirmed', ?, ?)`,
    ).run(`order-${i}`, `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`, `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
    raw.prepare(
      `INSERT INTO api_keys (key_hash, domain, tier, created_at) VALUES (?, 'example.com', 'free', ?)`,
    ).run(i.toString(16).padStart(64, '0'), `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
  }

  const first = await readCommercialBoard(db);
  assert.equal(first.orders.length, 50);
  assert.equal(first.paged.orders.total, 60);
  assert.equal(first.paged.orders.pages, 2);
  assert.equal(first.apiKeys.length, 50);
  assert.equal(first.paged.keys.total, 60);

  const second = await readCommercialBoard(db, { orders_page: '2', keys_page: '2' });
  assert.equal(second.orders.length, 10);
  assert.equal(second.apiKeys.length, 10);

  // Page 1 of both sections offers page 2, and the link keeps both keys.
  const html = renderCommercialBoard(first).toString();
  assert.match(html, /orders_page=2/);
  assert.match(html, /keys_page=2/);
  const secondHtml = renderCommercialBoard(second).toString();
  assert.match(secondHtml, /orders_page=1(?![0-9])/);
  assert.match(secondHtml, /keys_page=1(?![0-9])/);
});

test('readPaged counts and pages the same rows', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  for (let i = 0; i < 3; i++) {
    raw.prepare(`INSERT INTO claims (domain, statement, status, created_at) VALUES (?, 'x', 'published', '2026-01-01')`)
      .run(`p${i}.test`);
  }
  const page = await readPaged<{ id: number }>(db, {
    select: 'id',
    from: 'claims',
    where: `status = 'published'`,
    orderBy: 'id ASC',
    pageSize: 2,
    page: 2,
  });
  assert.equal(page.total, 3);
  assert.equal(page.pages, 2);
  assert.equal(page.page, 2);
  assert.equal(page.rows.length, 1);
});

// ---------------------------------------------------------------------------
// CSV exports
// ---------------------------------------------------------------------------

test('the audit export is a masked, BOM-prefixed CSV that writes nothing', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  raw.prepare(
    `INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
     VALUES (?, 'site.status', 'local:alice@example.com', 'site:example.com', '{"status":"active"}', '{"status":"delisted"}', '2026-12-01T00:00:00.000Z')`,
  ).run(crypto.randomUUID());

  const before = Number(raw.prepare('SELECT count(*) AS n FROM admin_audit').get<{ n: number }>()?.n);
  const app = createApp({ db });
  const cookie = await login(app);

  const response = await app.request(base + '/admin/audit?format=csv', { headers: { Cookie: cookie } }, env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(response.headers.get('content-disposition') ?? '', /filename="afr-audit\.csv"/);

  // The bytes start with the UTF-8 BOM (Response.text() would strip it).
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the file starts with a UTF-8 BOM');
  const body = new TextDecoder().decode(bytes);
  const lines = csvText(body);
  assert.deepEqual(lines[0].split(','), AUDIT_CSV_HEADERS);
  const row = lines[1] ?? '';
  assert.match(row, /site\.status/);
  assert.match(row, /local:a\*\*\*/, 'the operator is masked exactly like the page');
  assert.doesNotMatch(row, /alice@example\.com/, 'the address never reaches the export verbatim');

  const after = Number(raw.prepare('SELECT count(*) AS n FROM admin_audit').get<{ n: number }>()?.n);
  assert.equal(after, before, 'an export is a pure read — no audit row, no request id');
  assert.equal(
    Number(raw.prepare('SELECT count(*) AS n FROM admin_requests').get<{ n: number }>()?.n), 0,
    'an export claims no request id',
  );

  // Anonymous: 401, same central guard as every other console path.
  const anonymous = await app.request(base + '/admin/audit?format=csv', undefined, env);
  assert.equal(anonymous.status, 401);
});

test('the key export truncates the hash and the orders export keeps the page columns', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const hash = 'f'.repeat(64);
  raw.prepare(`INSERT INTO api_keys (key_hash, domain, tier, created_at) VALUES (?, 'example.com', 'free', '2026-12-01T00:00:00.000Z')`)
    .run(hash);
  raw.prepare(
    `INSERT INTO billing_orders (merchant_order_id, purpose, subject_id, amount, asset, chain_key, status, aipay_reference, created_at, updated_at)
     VALUES ('order-1', 'api', 'example.com', '29', 'USDC', 'base', 'confirmed', 'ap_1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run();

  const app = createApp({ db });
  const cookie = await login(app);

  const keys = await app.request(base + '/admin/commercial?format=csv&section=keys', { headers: { Cookie: cookie } }, env);
  assert.equal(keys.status, 200);
  const keyLines = csvText(await keys.text());
  assert.deepEqual(keyLines[0].split(','), API_KEYS_CSV_HEADERS);
  assert.match(keyLines[1] ?? '', /^f{12}…,example\.com/);
  assert.ok(!keyLines.join('\n').includes(hash), 'the full hash never leaves the console');

  const orders = await app.request(base + '/admin/commercial?format=csv&section=orders', { headers: { Cookie: cookie } }, env);
  assert.equal(orders.status, 200);
  const orderLines = csvText(await orders.text());
  assert.deepEqual(orderLines[0].split(','), ORDERS_CSV_HEADERS);
  assert.match(orderLines[1] ?? '', /order-1/);

  const unknown = await app.request(base + '/admin/commercial?format=csv&section=bogus', { headers: { Cookie: cookie } }, env);
  assert.equal(unknown.status, 400);

  const anonymous = await app.request(base + '/admin/commercial?format=csv&section=orders', undefined, env);
  assert.equal(anonymous.status, 401);
});
