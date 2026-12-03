// test/admin-sales.test.ts — the console-writable sales switches and ad
// prices (coverage audit P1-11 price list, P1-12 sales switches).
//
// What this pins down:
//   * the switch resolution order — the D1 setting first, the Worker secret
//     as the default and as the fallback when the settings table cannot be
//     read (never an accidental open, never an accidental close);
//   * the three order gates plus the HTTP gates read that one helper;
//   * the price list: setting first, built-in default otherwise, invalid
//     stored values ignored, invalid form values refused before any write;
//   * the console red lines — the write-only view writes the value, its audit
//     row and the request-id claim in one batch, and a replay changes nothing;
//   * a price change prices new orders only: the order that already exists
//     keeps its total and stays visible in the state view;
//   * schema.sql and migrations/ads.sql + migrations/ad-prices.sql build the
//     very same advertising objects.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/index.ts';
import { createAdOrder, readAdOffers, readAdOrder } from '../src/ads.ts';
import { createTorchOrder } from '../src/torch.ts';
import { createPromoOrder } from '../src/promo.ts';
import { hashToken } from '../src/email.ts';
import { readSalesSwitch } from '../src/sales-switch.ts';
import {
  readSalesBoard,
  renderSalesPanel,
  writeAdPrices,
  writeSalesSwitches,
} from '../src/admin-sales.ts';
import type { Db } from '../src/db.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const base = 'https://afr.im';
const adminEnv = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
};
const SUBJECT = 'ops@afr.im';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const TOKEN = 'verified-test-owner';

const adsMigration = readFileSync(new URL('../migrations/ads.sql', import.meta.url), 'utf8');
const priceMigration = readFileSync(new URL('../migrations/ad-prices.sql', import.meta.url), 'utf8');
// The chain's last word on `ad_checkout_state`: manual dispositions count as
// a billing source, so the rebuilt view ships 'local' alongside webhook and
// reconcile (migrations/admin-billing-resolve.sql).
const resolveMigration = readFileSync(
  new URL('../migrations/admin-billing-resolve.sql', import.meta.url), 'utf8',
);

function setSetting(raw: DatabaseSync, key: string, value: string): void {
  raw
    .prepare(
      `INSERT INTO admin_settings (key, value_json, updated_at, updated_by)
       VALUES (?, ?, ?, 'test') ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(key, value, NOW.toISOString());
}

function auditRows(raw: DatabaseSync, target?: string) {
  const sql = target
    ? 'SELECT action, subject, target, before_json, after_json FROM admin_audit WHERE target = ? ORDER BY id ASC'
    : 'SELECT action, subject, target, before_json, after_json FROM admin_audit ORDER BY id ASC';
  const params = target ? [target] : [];
  return raw.prepare(sql).all(...params) as unknown as {
    action: string; subject: string; target: string; before_json: string | null; after_json: string | null;
  }[];
}

function requestRows(raw: DatabaseSync) {
  return raw.prepare('SELECT request_id, action FROM admin_requests ORDER BY rowid ASC').all() as unknown as {
    request_id: string; action: string;
  }[];
}

// ---------------------------------------------------------------------------
// The switch: setting first, secret as default and as fallback
// ---------------------------------------------------------------------------

test('a sales switch prefers the D1 setting and falls back to the secret', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  // No row: the secret decides, closed when it says nothing.
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', false), { open: true, source: 'secret' });
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', true), { open: false, source: 'secret' });

  setSetting(raw, 'ads_sales_open', '"true"');
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', true), { open: true, source: 'setting' });

  // The setting wins even when the secret says open.
  setSetting(raw, 'ads_sales_open', '"false"');
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', false), { open: false, source: 'setting' });

  // An unparseable value is treated as "no row": the secret decides again.
  setSetting(raw, 'ads_sales_open', '"maybe"');
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', false), { open: true, source: 'secret' });
});

test('an unreadable settings table falls back to the secret instead of failing', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  setSetting(raw, 'paid_sales_open', '"true"');

  // A read error must not close (or open) a board on its own: the secret is
  // the answer, exactly as if the row were absent.
  const broken: Db = {
    prepare(sql: string) {
      if (sql.includes('admin_settings')) {
        const fail = async (): Promise<never> => { throw new Error('d1 unavailable'); };
        return { all: fail, get: fail, run: fail };
      }
      return db.prepare(sql);
    },
    batch: (writes) => db.batch(writes),
    exec: (sql) => db.exec(sql),
  };
  assert.deepEqual(await readSalesSwitch(broken, 'paid_sales_open', true), { open: false, source: 'secret' });
  assert.deepEqual(await readSalesSwitch(broken, 'paid_sales_open', false), { open: true, source: 'secret' });
});

test('the three order gates follow the setting, not only the secret', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  type SwitchEnv = { ADS_SALES_OPEN?: string; PAID_SALES_OPEN?: string };
  const gates = async (env: SwitchEnv) => ({
    ads: await createAdOrder(db, { input: null, manageToken: null, env }),
    torch: await createTorchOrder(db, { input: null, env }),
    promo: await createPromoOrder(db, { input: null, manageToken: null, env }),
  });

  // Closed: no setting row and a secret that says nothing.
  assert.deepEqual(await gates({}), {
    ads: { ok: false, error: 'ads_sales_closed', status: 403 },
    torch: { ok: false, error: 'torch_sales_closed', status: 403 },
    promo: { ok: false, error: 'promo_sales_closed', status: 403 },
  });

  // Opened from the console while every secret is off: each gate is passed
  // and the request fails later, on its own input validation.
  setSetting(raw, 'ads_sales_open', '"true"');
  setSetting(raw, 'paid_sales_open', '"true"');
  const opened = await gates({});
  assert.deepEqual(opened.ads, { ok: false, error: 'invalid_application', status: 400 });
  assert.deepEqual(opened.torch, { ok: false, error: 'invalid_domain', status: 400 });
  assert.deepEqual(opened.promo, { ok: false, error: 'invalid_application', status: 400 });

  // Closed from the console while every secret says open.
  setSetting(raw, 'ads_sales_open', '"false"');
  setSetting(raw, 'paid_sales_open', '"false"');
  const closed = await gates({ ADS_SALES_OPEN: 'true', PAID_SALES_OPEN: 'true' });
  assert.equal(closed.ads.ok, false);
  assert.equal(!closed.ads.ok && closed.ads.error, 'ads_sales_closed');
  assert.equal(!closed.torch.ok && closed.torch.error, 'torch_sales_closed');
  assert.equal(!closed.promo.ok && closed.promo.error, 'promo_sales_closed');
});

test('the HTTP gates read the same switch', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const billingEnv = {
    AIPAY_API_KEY: 'key',
    AIPAY_WEBHOOK_SECRET: 'secret',
    AIPAY_PROMO_API_KEY: 'promo-key',
    AIPAY_CHARITY_API_KEY: 'charity-key',
  };
  const post = (path: string, body: unknown, env: Record<string, unknown>) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, env);

  // ads: closed by default, opened by the setting.
  const closed = await (await app.request('/api/v1/ads/offers', undefined, billingEnv)).json() as { salesOpen: boolean };
  assert.equal(closed.salesOpen, false);
  assert.equal((await post('/api/v1/ads/apply', { domain: 'example.com' }, billingEnv)).status, 403);

  setSetting(raw, 'ads_sales_open', '"true"');
  const open = await (await app.request('/api/v1/ads/offers', undefined, billingEnv)).json() as {
    salesOpen: boolean; items: { slot: string; amount: number }[];
  };
  assert.equal(open.salesOpen, true);
  assert.equal(open.items.length, 3);
  // The apply gate is passed: the request now fails on its own input.
  assert.equal((await post('/api/v1/ads/apply', { domain: 'example.com' }, billingEnv)).status, 400);
  // …and the price list is the default one until a price is saved.
  assert.deepEqual(open.items.map(item => [item.slot, item.amount]),
    [['category-top', 49], ['search-top', 99], ['home-supporter', 199]]);

  // promo: the middleware gate follows paid_sales_open.
  setSetting(raw, 'paid_sales_open', '"true"');
  assert.equal((await post('/api/v1/promo/apply', {}, billingEnv)).status, 400);
  setSetting(raw, 'paid_sales_open', '"false"');
  assert.equal((await post('/api/v1/promo/apply', {}, billingEnv)).status, 403);

  // torch: the published "sales open" flag follows the same switch.
  const torchBoard = async () => (await (await app.request(
    '/api/v1/torch/leaderboard?tab=day', undefined, billingEnv,
  )).json()) as { salesOpen: boolean };
  assert.equal((await torchBoard()).salesOpen, false);
  setSetting(raw, 'paid_sales_open', '"true"');
  assert.equal((await torchBoard()).salesOpen, true);
});

// ---------------------------------------------------------------------------
// The price list
// ---------------------------------------------------------------------------

test('ad prices read the setting first and fall back to the built-in default', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  const amounts = async () => (await readAdOffers(db)).map(offer => [offer.slot, offer.amount, offer.term_days, offer.capacity]);
  assert.deepEqual(await amounts(), [
    ['category-top', 49, 30, 3],
    ['search-top', 99, 30, 1],
    ['home-supporter', 199, 30, 8],
  ]);

  setSetting(raw, 'ad_offer_amounts', JSON.stringify({ 'category-top': 79, 'search-top': 120, 'home-supporter': 300 }));
  // Only the amount moves: term and capacity stay the view's own values.
  assert.deepEqual(await amounts(), [
    ['category-top', 79, 30, 3],
    ['search-top', 120, 30, 1],
    ['home-supporter', 300, 30, 8],
  ]);

  // Every malformed or out-of-range value falls back to the default instead
  // of breaking the price list.
  for (const bad of ['not json', '49', 'true', JSON.stringify({ 'category-top': 0 }),
    JSON.stringify({ 'category-top': 10_001 }), JSON.stringify({ 'category-top': '49' })]) {
    setSetting(raw, 'ad_offer_amounts', bad);
    assert.deepEqual((await readAdOffers(db)).map(offer => offer.amount), [49, 99, 199], bad);
  }
});

test('saving a price writes the value, its audit row and the claim — once', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const requestId = crypto.randomUUID();
  const amounts = { 'category-top': '79', 'search-top': '99', 'home-supporter': '250' };

  const first = await writeAdPrices(db, { requestId, subject: SUBJECT, amounts });
  assert.equal(first.result, 'applied');
  assert.deepEqual(first.changed, ['ad_offer_amounts']);

  const stored = raw.prepare("SELECT value_json, updated_by FROM admin_settings WHERE key = 'ad_offer_amounts'").get() as {
    value_json: string; updated_by: string;
  };
  assert.deepEqual(JSON.parse(stored.value_json), { 'category-top': 79, 'search-top': 99, 'home-supporter': 250 });
  assert.equal(stored.updated_by, SUBJECT);

  const audit = auditRows(raw, 'settings:ad_offer_amounts');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.action, 'settings.update');
  assert.equal(audit[0]!.subject, SUBJECT);
  assert.equal(audit[0]!.before_json, null);
  assert.deepEqual(JSON.parse(audit[0]!.after_json!), {
    value: { 'category-top': 79, 'search-top': 99, 'home-supporter': 250 },
  });

  const claims = requestRows(raw);
  assert.deepEqual(claims.map(row => [row.request_id, row.action]), [[requestId, 'settings.update']]);

  // Replaying the same request id changes nothing.
  const replay = await writeAdPrices(db, { requestId, subject: SUBJECT, amounts });
  assert.equal(replay.result, 'replayed');
  assert.equal(auditRows(raw, 'settings:ad_offer_amounts').length, 1);
  assert.equal(requestRows(raw).length, 1);

  // The effective price follows immediately.
  assert.equal((await readAdOffers(db)).find(offer => offer.slot === 'category-top')?.amount, 79);

  // A new request id with the same values claims its own id and writes no
  // second audit row (the value did not change).
  const again = crypto.randomUUID();
  const unchanged = await writeAdPrices(db, { requestId: again, subject: SUBJECT, amounts });
  assert.equal(unchanged.result, 'applied');
  assert.deepEqual(unchanged.changed, []);
  assert.equal(auditRows(raw, 'settings:ad_offer_amounts').length, 1);
  assert.equal(requestRows(raw).length, 2);
});

test('a price that is not an integer in 1..10000 refuses the whole save', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const requestId = crypto.randomUUID();

  for (const bad of [
    { 'category-top': '0', 'search-top': '99', 'home-supporter': '199' },
    { 'category-top': '10001', 'search-top': '99', 'home-supporter': '199' },
    { 'category-top': '49.5', 'search-top': '99', 'home-supporter': '199' },
    { 'category-top': 'abc', 'search-top': '99', 'home-supporter': '199' },
    { 'category-top': '49', 'search-top': '99' },
    { 'category-top': null, 'search-top': '99', 'home-supporter': '199' },
  ]) {
    const result = await writeAdPrices(db, { requestId, subject: SUBJECT, amounts: bad });
    assert.equal(result.result, 'conflict', JSON.stringify(bad));
    assert.ok(result.error);
  }
  // Nothing was written: no value, no audit row, no claimed request id.
  assert.equal((raw.prepare("SELECT count(*) AS n FROM admin_settings WHERE key = 'ad_offer_amounts'").get() as { n: number }).n, 0);
  assert.equal(auditRows(raw).length, 0);
  assert.equal(requestRows(raw).length, 0);
});

test('the switch form only accepts the two literal values', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const requestId = crypto.randomUUID();

  for (const bad of [{ ads: 'yes', paid: 'true' }, { ads: 'true', paid: '1' }, { ads: null, paid: 'false' }]) {
    const result = await writeSalesSwitches(db, { requestId, subject: SUBJECT, ...bad });
    assert.equal(result.result, 'conflict', JSON.stringify(bad));
    assert.ok(result.error);
  }
  assert.equal((raw.prepare('SELECT count(*) AS n FROM admin_settings').get() as { n: number }).n, 0);
  assert.equal(auditRows(raw).length, 0);
  assert.equal(requestRows(raw).length, 0);

  const good = await writeSalesSwitches(db, { requestId, subject: SUBJECT, ads: 'true', paid: 'false' });
  assert.equal(good.result, 'applied');
  assert.deepEqual(good.changed, ['ads_sales_open', 'paid_sales_open']);
  assert.deepEqual(
    (await readSalesSwitch(db, 'ads_sales_open', true)),
    { open: true, source: 'setting' },
  );
  assert.deepEqual(
    (await readSalesSwitch(db, 'paid_sales_open', false)),
    { open: false, source: 'setting' },
  );
  const targets = auditRows(raw).map(row => row.target).sort();
  assert.deepEqual(targets, ['settings:ads_sales_open', 'settings:paid_sales_open']);
  assert.equal(requestRows(raw).length, 1);

  // A replay of that claim writes nothing further.
  assert.equal(
    (await writeSalesSwitches(db, { requestId, subject: SUBJECT, ads: 'false', paid: 'true' })).result,
    'replayed',
  );
  assert.equal(auditRows(raw).length, 2);
});

// ---------------------------------------------------------------------------
// A price change touches new orders only
// ---------------------------------------------------------------------------

async function adFixture(t: TestContext) {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const hash = await hashToken(TOKEN);
  for (const domain of ['example.com', 'coolsite.io']) {
    raw
      .prepare(
        `INSERT INTO owner_emails (domain, email_cipher, email_hash, verified_at, manage_token_hash)
         VALUES (?, 'cipher', 'hash', ?, ?)`,
      )
      .run(domain, NOW.toISOString(), hash);
  }
  const fetchImpl: typeof fetch = async (_url, init) => {
    const order = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ order: { ...order, status: 'pending', reference: `ap_${String(order.merchantOrderId)}`,
      checkoutUrl: `https://aipay.im/checkout/${String(order.merchantOrderId)}`, expiresAt: NOW.getTime() + 900_000 } });
  };
  const buy = (domain: string, requestId: string) => createAdOrder(db, {
    input: { requestId, domain, slot: 'category-top', slot_key: 'dev-tools',
      headline: '面向开发者的工具', body: 'Tools to build and ship software.', months: 1 },
    manageToken: TOKEN,
    env: { ADS_SALES_OPEN: 'true', AIPAY_API_KEY: 'fixture-key' },
    fetchImpl,
    now: NOW,
  });
  return { db, raw, buy };
}

test('a price change prices new orders only and never orphans an old one', async (t) => {
  const { db, raw, buy } = await adFixture(t);

  const first = await buy('example.com', crypto.randomUUID());
  assert.ok(first.ok, JSON.stringify(first));
  assert.equal(first.order.amount, '49');
  const checkout = raw.prepare('SELECT amount, unit_amount FROM ad_checkouts').get() as { amount: string; unit_amount: number };
  assert.equal(checkout.amount, '49');
  assert.equal(checkout.unit_amount, 49);

  // The operator raises the price from the console.
  setSetting(raw, 'ad_offer_amounts', JSON.stringify({ 'category-top': 79, 'search-top': 99, 'home-supporter': 199 }));

  // The existing order is unchanged and still visible in the state view.
  const state = await db
    .prepare('SELECT amount FROM ad_checkout_state WHERE merchant_order_id = ?')
    .get<{ amount: string }>(first.order.orderId);
  assert.equal(state?.amount, '49');
  const reread = await readAdOrder(db, first.order.orderId, TOKEN);
  assert.ok(reread.ok, JSON.stringify(reread));
  assert.equal(reread.order.amount, '49');

  // A new order is priced at the new rate.
  const second = await buy('coolsite.io', crypto.randomUUID());
  assert.ok(second.ok, JSON.stringify(second));
  assert.equal(second.order.amount, '79');
  const rows = (raw.prepare('SELECT amount, unit_amount FROM ad_checkouts ORDER BY ad_id').all() as unknown as {
    amount: string; unit_amount: number;
  }[]).map(row => ({ ...row }));
  assert.deepEqual(rows, [{ amount: '49', unit_amount: 49 }, { amount: '79', unit_amount: 79 }]);
});

// ---------------------------------------------------------------------------
// The C domain panel
// ---------------------------------------------------------------------------

test('the C domain panel shows the effective value, its source and the prices', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  const secretOnly = await readSalesBoard(db, {});
  const html = renderSalesPanel(secretOnly, true).toString();
  assert.match(html, /已停售/);
  assert.match(html, /Worker secret 回退/);
  assert.match(html, /<form method="post" action="\/admin\/commercial\/sales">/);
  assert.match(html, /<form method="post" action="\/admin\/commercial\/ad-prices">/);
  assert.match(html, /49/);

  setSetting(raw, 'ads_sales_open', '"true"');
  const withSetting = await readSalesBoard(db, { ADS_SALES_OPEN: 'false' });
  const settingHtml = renderSalesPanel(withSetting, true).toString();
  // Opened by the setting even though the secret says closed.
  assert.match(settingHtml, /已开售/);
  assert.match(settingHtml, /设置表（admin_settings）/);
  // A read-only operator gets the state, never the forms.
  const readOnly = renderSalesPanel(withSetting, false).toString();
  assert.ok(!readOnly.includes('<form'), 'a read-only console has no write form');
});

test('the console forms write through the audited view over HTTP', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const login = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: adminEnv.ADMIN_LOGIN_EMAIL, password: adminEnv.ADMIN_LOGIN_SECRET }),
  }, adminEnv);
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const post = (path: string, fields: Record<string, string>) => app.request(base + path, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  }, adminEnv);

  const switchSave = await post('/admin/commercial/sales', {
    request_id: crypto.randomUUID(), ads_sales: 'true', paid_sales: 'false',
  });
  assert.equal(switchSave.status, 303);
  assert.equal(switchSave.headers.get('location'), '/admin/commercial?notice=sales_switches_saved');
  assert.deepEqual(await readSalesSwitch(db, 'ads_sales_open', true), { open: true, source: 'setting' });

  const priceSave = await post('/admin/commercial/ad-prices', {
    request_id: crypto.randomUUID(),
    'amount_category-top': '79',
    'amount_search-top': '99',
    'amount_home-supporter': '199',
  });
  assert.equal(priceSave.status, 303);
  assert.equal(priceSave.headers.get('location'), '/admin/commercial?notice=ad_prices_saved');
  assert.equal((await readAdOffers(db)).find(offer => offer.slot === 'category-top')?.amount, 79);

  // A bad price is refused with the console's error page and writes nothing.
  const badPrice = await post('/admin/commercial/ad-prices', {
    request_id: crypto.randomUUID(),
    'amount_category-top': '79',
    'amount_search-top': '99',
    'amount_home-supporter': '0',
  });
  assert.equal(badPrice.status, 400);
  assert.match(await badPrice.text(), /单价必须是/);
  assert.equal((await readAdOffers(db)).find(offer => offer.slot === 'home-supporter')?.amount, 199);

  // The page renders both panels with the state that is now in effect.
  const page = await app.request(base + '/admin/commercial', { headers: { Cookie: cookie } }, adminEnv);
  const html = await page.text();
  assert.match(html, /已开售/);
  assert.match(html, /设置表（admin_settings）/);
});

// ---------------------------------------------------------------------------
// Parity: schema.sql and the migrations build the same objects
// ---------------------------------------------------------------------------

/** The advertising objects of the ledger, in dependency order. */
const AD_OBJECTS = [
  'ad_offers', 'ad_checkout_state', 'ad_checkout_apply', 'ad_checkout_apply_insert',
  'approved_ad_placements', 'ad_slot_holds', 'admin_ad_moderate', 'admin_ad_moderate_insert',
];

function dropAdObjects(raw: DatabaseSync): void {
  for (const name of ['approved_ad_placements', 'ad_slot_holds', 'admin_ad_moderate',
    'ad_checkout_state', 'ad_checkout_apply', 'ad_offers']) {
    raw.exec(`DROP VIEW IF EXISTS ${name}`);
  }
  for (const name of ['admin_ad_moderate_insert', 'ad_track_event_insert', 'ad_checkout_apply_insert']) {
    raw.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

test('schema.sql and the ad migration chain build the same ad objects', () => {
  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    fromMigration.exec(SCHEMA_SQL);
    // The shape before the price ledger: the old ads.sql objects, no
    // unit_amount column — then the chain forward: price freeze, then the
    // billing-disposition source list.
    dropAdObjects(fromMigration);
    fromMigration.exec('DROP TABLE ad_checkouts');
    fromMigration.exec(adsMigration);
    fromMigration.exec(priceMigration);
    fromMigration.exec(resolveMigration);

    const sqlOf = (db: DatabaseSync) => db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${AD_OBJECTS.map(() => '?').join(',')}) ORDER BY name`)
      .all(...AD_OBJECTS) as { name: string; sql: string }[];
    assert.deepEqual(sqlOf(fromMigration), sqlOf(fromSchema));
    assert.equal(sqlOf(fromSchema).length, AD_OBJECTS.length);

    const columns = (db: DatabaseSync) => db
      .prepare('PRAGMA table_info(ad_checkouts)').all<{ name: string }>()
      .map(row => row.name);
    assert.deepEqual(columns(fromMigration), columns(fromSchema));
    assert.ok(columns(fromSchema).includes('unit_amount'));
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});
