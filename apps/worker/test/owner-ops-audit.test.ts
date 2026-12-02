// test/owner-ops-audit.test.ts — the owner-side write trail (audit P2-25).
//
//   * parity — schema.sql and migrations/owner-ops-audit.sql build the very
//     same table, indexes and triggers, and the migration completes a legacy
//     database (the block sits outside every other migration block);
//   * append-only — UPDATE and DELETE are aborted by the triggers, while a
//     duplicate insert is skipped (ON CONFLICT DO NOTHING), never rejected;
//   * the dedup key — same input, same key; a new UTC minute is a new key;
//   * three endpoints leave exactly one row each, with no token, no mailbox
//     address and no claim copy in the table;
//   * `/admin/owner-ops` is a pure read: 200 with rows after login, 401
//     without, filters and paging honoured, CSV in the page's own columns.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp, RESCAN_GLOBAL_LIMIT, RESCAN_IP_LIMIT, type ScanRateLimits, type ClaimRateLimits, CLAIMS_DOMAIN_LIMIT } from '../src/index.ts';
import { ownerOpsEntry, ownerOpsStatement, recordOwnerOps, type OwnerOpsEntry } from '../src/owner-ops-audit.ts';
import { OWNER_OPS_CSV_HEADERS } from '../src/admin-owner-ops.ts';
import { RateLimiter, DAY_MS, memoryStore } from '../src/rate-limit.ts';
import { SCAN_DOMAIN_WINDOW_MS } from '../src/index.ts';
import { hashToken } from '../src/email.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/owner-ops-audit.sql', import.meta.url), 'utf8');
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

type TrailRow = {
  id: number;
  action: string;
  subject: string;
  target: string;
  payload_json: string | null;
  dedup_key: string;
  created_at: string;
};

function trail(raw: DatabaseSync): TrailRow[] {
  return raw
    .prepare('SELECT id, action, subject, target, payload_json, dedup_key, created_at FROM owner_ops_audit ORDER BY id')
    .all<TrailRow>();
}

/** The mailbox fixture every owner-side test needs: a confirmed mailbox with
 * a known management token (the same shape owner-panel/claims tests use). */
async function mailbox(raw: DatabaseSync, domain: string, token: string): Promise<void> {
  raw
    .prepare(
      `INSERT INTO owner_emails
         (domain, email_cipher, email_hash, manage_token_hash, verified_at, created_at, updated_at)
       VALUES (?, 'fixture-cipher', 'fixture-email-hash', ?, '2026-11-20T00:00:00.000Z', '2026-11-20', '2026-11-20')`,
    )
    .run(domain, await hashToken(token));
}

// ---------------------------------------------------------------------------
// 1. schema / migration parity
// ---------------------------------------------------------------------------

test('the schema and the owner-ops-audit migration build the same objects', () => {
  assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain migrations/owner-ops-audit.sql');

  const objectsOf = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT name, type, sql FROM sqlite_master
         WHERE (type = 'table' AND name = 'owner_ops_audit')
            OR (type IN ('index', 'trigger')
                AND (name LIKE '%owner_ops_audit%' OR sql LIKE '%owner_ops_audit%'))
         ORDER BY name`,
      )
      .all() as { name: string; type: string; sql: string | null }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    // The block is removed from the legacy database, then applied twice: the
    // migration must be additive and idempotent (CREATE ... IF NOT EXISTS).
    fromMigration.exec(SCHEMA_SQL.replace(migration, ''));
    fromMigration.exec(migration);
    fromMigration.exec(migration);
    assert.deepEqual(objectsOf(fromMigration), objectsOf(fromSchema));
    // table + implicit unique index + 2 named indexes + 2 triggers
    assert.equal(objectsOf(fromSchema).length, 6);
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});

// ---------------------------------------------------------------------------
// 2. append-only
// ---------------------------------------------------------------------------

test('the trail can be written and read, but never updated or deleted', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA_SQL);
    db.prepare(
      `INSERT INTO owner_ops_audit (action, subject, target, payload_json, dedup_key, created_at)
       VALUES ('owner.notify', 'example.com', 'site:example.com', '{"notify":false}', 'k1', '2026-12-02T00:00:00.000Z')`,
    ).run();

    assert.throws(() => db.prepare("UPDATE owner_ops_audit SET action = 'tampered'").run());
    assert.throws(() => db.prepare('DELETE FROM owner_ops_audit').run());
    const rows = trail(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.action, 'owner.notify', 'the aborted writes left the row intact');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 3. idempotency: one retry per UTC minute
// ---------------------------------------------------------------------------

test('the same entry inside one UTC minute writes one row, a later minute writes another', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const entry: OwnerOpsEntry = {
    action: 'owner.rescan',
    subject: 'example.com',
    target: 'site:example.com',
    payload: { domain: 'example.com', priority: 0 },
    createdAt: '2026-12-02T10:05:12.000Z',
  };

  await recordOwnerOps(db, entry);
  await recordOwnerOps(db, entry); // network retry inside the same minute
  assert.equal(trail(raw).length, 1, 'a retry in the same minute is skipped');

  await recordOwnerOps(db, { ...entry, createdAt: '2026-12-02T10:06:01.000Z' });
  assert.equal(trail(raw).length, 2, 'the next minute is a new real action');
  assert.equal(new Set(trail(raw).map((row) => row.dedup_key)).size, 2);
});

// ---------------------------------------------------------------------------
// 4. the pure helpers
// ---------------------------------------------------------------------------

test('the dedup key follows the entry, and a payload may be omitted', async () => {
  const entry: OwnerOpsEntry = {
    action: 'owner.email.start',
    subject: 'o***@example.com',
    target: 'site:example.com',
    payload: { domain: 'example.com' },
    createdAt: '2026-12-02T09:00:00.000Z',
  };
  const first = await ownerOpsEntry(entry);
  const second = await ownerOpsEntry(entry);
  assert.equal(first.dedupKey, second.dedupKey, 'the same input yields the same key');
  assert.match(first.dedupKey, /^[0-9a-f]{64}$/);
  assert.equal(first.createdAt, '2026-12-02T09:00:00.000Z');
  assert.equal(first.payloadJson, JSON.stringify({ domain: 'example.com' }));

  const otherAction = await ownerOpsEntry({ ...entry, action: 'owner.email.change' });
  const otherSubject = await ownerOpsEntry({ ...entry, subject: 'p***@other.net' });
  const otherMinute = await ownerOpsEntry({ ...entry, createdAt: '2026-12-02T09:01:00.000Z' });
  assert.notEqual(otherAction.dedupKey, first.dedupKey);
  assert.notEqual(otherSubject.dedupKey, first.dedupKey);
  assert.notEqual(otherMinute.dedupKey, first.dedupKey, 'the minute lives in the key, not the payload');

  // A payload-less entry still produces a usable statement (payload NULL).
  const bare = await ownerOpsStatement({ action: 'owner.email.verify', subject: 'example.com', target: 'site:example.com' });
  assert.equal(bare.params[3], null);
  assert.match(bare.sql, /ON CONFLICT\(dedup_key\) DO NOTHING/);
});

// ---------------------------------------------------------------------------
// 5. endpoint wiring
// ---------------------------------------------------------------------------

test('POST /api/v1/owners/notify records the toggle without any mailbox secret', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const token = 'fixture-manage-token';
  await mailbox(raw, 'example.com', token);
  const app = createApp({ db });

  const res = await app.request('/api/v1/owners/notify', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ domain: 'example.com', notify: false }),
  });
  assert.equal(res.status, 200);

  const rows = trail(raw);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.action, 'owner.notify');
  assert.equal(rows[0]!.subject, 'example.com');
  assert.equal(rows[0]!.target, 'site:example.com');
  assert.deepEqual(JSON.parse(rows[0]!.payload_json!), { domain: 'example.com', notify: false });

  const dump = JSON.stringify(rows);
  assert.ok(!dump.includes('fixture-manage-token'), 'the management token never reaches the trail');
  assert.ok(!dump.includes('fixture-cipher'), 'the stored ciphertext never reaches the trail');
  assert.ok(!dump.includes('@'), 'no mailbox address, masked or not, is stored for this action');

  // A refused toggle (foreign token) writes nothing: the trail rides the
  // business statement's own changes().
  const before = rows.length;
  const refused = await app.request('/api/v1/owners/notify', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ domain: 'example.com', notify: true }),
  });
  assert.equal(refused.status, 401);
  assert.equal(trail(raw).length, before);
});

test('POST /api/v1/claims records size and tier, never the statement text', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const token = 'fixture-claims-token';
  await mailbox(raw, 'example.com', token);
  const claimLimits: ClaimRateLimits = {
    domain: new RateLimiter(memoryStore(), CLAIMS_DOMAIN_LIMIT, DAY_MS, 'claim-domain'),
  };
  const app = createApp({ db, claimLimits });
  const statement = 'We publish our AI crawler policy.';

  const post = (bearer: string | null) =>
    app.request('/api/v1/claims', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ domain: 'example.com', statement }),
    });

  // A refused attempt (no token) leaves no trail row at all.
  assert.equal((await post(null)).status, 401);
  assert.equal(trail(raw).length, 0);

  assert.equal((await post(token)).status, 201);
  const rows = trail(raw);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.action, 'owner.claim.submit');
  assert.equal(rows[0]!.subject, 'example.com');
  assert.equal(rows[0]!.target, 'site:example.com');
  assert.deepEqual(JSON.parse(rows[0]!.payload_json!), {
    domain: 'example.com',
    length: statement.length,
    pro: false,
  });
  assert.ok(!JSON.stringify(rows).includes(statement), 'the claim copy itself is never stored');
  assert.ok(!JSON.stringify(rows).includes(token), 'the management token never reaches the trail');
  assert.ok(!rows[0]!.subject.includes('@'), 'no mailbox address is available at this point — the domain is the subject');
});

test('POST /api/v1/rescan records only an authenticated owner request', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const token = 'fixture-rescan-token';
  await mailbox(raw, 'example.com', token);
  const scanLimits: ScanRateLimits = {
    ip: new RateLimiter(memoryStore(), 10, DAY_MS, 'scan-ip'),
    rescanIp: new RateLimiter(memoryStore(), 1000, SCAN_DOMAIN_WINDOW_MS, 'rescan-ip'),
    rescanDailyIp: new RateLimiter(memoryStore(), RESCAN_IP_LIMIT, DAY_MS, 'rescan-ip-day'),
    rescanGlobal: new RateLimiter(memoryStore(), RESCAN_GLOBAL_LIMIT, DAY_MS, 'rescan-global'),
    domain: new RateLimiter(memoryStore(), 1000, SCAN_DOMAIN_WINDOW_MS, 'scan-domain'),
    global: new RateLimiter(memoryStore(), 50, DAY_MS, 'scan-global'),
  };
  const app = createApp({ db, scanLimits });
  const post = (bearer?: string) =>
    app.request('/api/v1/rescan', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.55',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ domain: 'example.com' }),
    });

  const owner = await post(token);
  assert.equal(owner.status, 200);
  const rows = trail(raw);
  assert.equal(rows.length, 1, 'an owner-triggered rescan is one trail row');
  assert.equal(rows[0]!.action, 'owner.rescan');
  assert.equal(rows[0]!.target, 'site:example.com');
  assert.deepEqual(JSON.parse(rows[0]!.payload_json!), { domain: 'example.com', priority: 0 });
  assert.ok(!JSON.stringify(rows).includes(token), 'the management token never reaches the trail');

  // The same request without a mailbox token still queues — it just has no
  // owner to attribute, so the trail stays untouched.
  const anonymous = await post();
  assert.equal(anonymous.status, 200);
  assert.equal(trail(raw).length, 1);
});

// ---------------------------------------------------------------------------
// 6. the read-only console page
// ---------------------------------------------------------------------------

test('/admin/owner-ops is a pure read: paged, filterable, exportable, 401 without a session', async (t: TestContext) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);

  const insert = (action: string, subject: string, created: string) =>
    raw
      .prepare(
        `INSERT INTO owner_ops_audit (action, subject, target, payload_json, dedup_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(action, subject, `site:${subject}`, JSON.stringify({ domain: subject }), crypto.randomUUID().replace(/-/g, ''), created);
  insert('owner.notify', 'example.com', '2026-12-02T10:00:00.000Z');
  insert('order.torch', 'coolsite.io', '2026-12-02T10:01:00.000Z');
  for (let i = 0; i < 60; i++) {
    insert('owner.rescan', `bulk${i}.test`, `2026-12-02T11:${String(i % 60).padStart(2, '0')}:00.000Z`);
  }

  const auditBefore = Number(raw.prepare('SELECT COUNT(*) AS n FROM admin_audit').get<{ n: number }>()?.n);
  const requestsBefore = Number(raw.prepare('SELECT COUNT(*) AS n FROM admin_requests').get<{ n: number }>()?.n);

  // Anonymous: the same central guard as every other console path.
  const anonymous = await app.request(base + '/admin/owner-ops', undefined, env);
  assert.equal(anonymous.status, 401);

  const page = await app.request(base + '/admin/owner-ops', { headers: { Cookie: cookie } }, env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /站主操作/);
  assert.match(html, /owner\.rescan/);
  assert.match(html, /第 1 \/ 2 页/, 'the pager renders');
  assert.match(html, /共 62 条/, 'all trail rows are counted');
  assert.doesNotMatch(html, /owner\.notify/, 'page 1 holds only the newest rows');

  // Paging: the oldest rows land on the last page.
  const second = await app.request(base + '/admin/owner-ops?ownerops_page=2', { headers: { Cookie: cookie } }, env);
  assert.equal(second.status, 200);
  const secondHtml = await second.text();
  assert.match(secondHtml, /第 2 \/ 2 页/);
  assert.match(secondHtml, /owner\.notify/, 'the oldest rows are reachable by page');
  assert.match(secondHtml, /ownerops_page=1(?![0-9])/, 'the pager offers the way back');

  // Filters: an unknown filter collapses the list instead of erroring.
  const filtered = await app.request(base + '/admin/owner-ops?action=order.torch', { headers: { Cookie: cookie } }, env);
  assert.equal(filtered.status, 200);
  const filteredHtml = await filtered.text();
  assert.match(filteredHtml, /order\.torch/);
  assert.doesNotMatch(filteredHtml, /owner\.notify/);
  assert.match(filteredHtml, /共 1 条/);

  // CSV: the page's own columns, the page's own key truncation.
  const csv = await app.request(base + '/admin/owner-ops?action=order.torch&format=csv', { headers: { Cookie: cookie } }, env);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(csv.headers.get('content-disposition') ?? '', /filename="afr-owner-ops\.csv"/);
  const bytes = new Uint8Array(await csv.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the file starts with a UTF-8 BOM');
  // TextDecoder drops the BOM by default, which is exactly what we want here.
  const body = new TextDecoder().decode(bytes);
  const lines = body.split('\r\n').filter(Boolean);
  assert.deepEqual(lines[0]!.split(','), OWNER_OPS_CSV_HEADERS);
  assert.match(lines[1] ?? '', /order\.torch/);
  const torchKey = (raw
    .prepare("SELECT dedup_key FROM owner_ops_audit WHERE action = 'order.torch'")
    .get() as { dedup_key: string }).dedup_key;
  assert.ok(body.includes(torchKey.slice(0, 12)), 'the export shows the 12-character key prefix');
  assert.ok(!body.includes(torchKey), 'the full key is no wider than the page');

  // A read changes nothing: no audit row, no request claim, no trail write.
  assert.equal(
    Number(raw.prepare('SELECT COUNT(*) AS n FROM admin_audit').get<{ n: number }>()?.n), auditBefore,
    'the page writes no admin audit row',
  );
  assert.equal(
    Number(raw.prepare('SELECT COUNT(*) AS n FROM admin_requests').get<{ n: number }>()?.n), requestsBefore,
    'the page claims no request id',
  );
  assert.equal(trail(raw).length, 62, 'the page never writes the trail either');
});
