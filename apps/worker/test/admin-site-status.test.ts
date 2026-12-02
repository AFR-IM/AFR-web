// test/admin-site-status.test.ts — the site-status machine of the console
// (coverage audit P0-2): four-state transitions through the write-only view
// with their audit rows and request claims, plus the regression that keeps a
// manual state safe from the two automatic writers (snapshot sync, daily
// directory reconcile).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DATA_REPO_RAW, syncDate, type Snapshot } from '../src/d1-sync.ts';
import { reconcileDirectoryPresence } from '../src/directory-alerts.ts';
import { readSiteStatusBoard, setSiteStatus } from '../src/admin-sites.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/admin-a-domain.sql', import.meta.url), 'utf8');
const DATE = '2026/11/10';
const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  QUEUE_TOKEN: 'queue-token-value',
  // The board reads the published delisted.json through this fetch; tests must
  // never touch the network.
  fetchImpl: (async () => Response.json({ 'example.com': { noteEn: 'x', noteZh: 'x' } })) as typeof fetch,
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

function fakeSha(value: unknown): string {
  const s = JSON.stringify(value);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/** Minimal release-sync fake: tree listing + raw blobs, no network. */
function syncFetch(snapshot: Snapshot, path: string): typeof fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/repos/AFR-IM/AFR-data/git/trees/')) {
      return Response.json({ sha: 'roottree', tree: [{ path: path.split('/').pop(), type: 'blob', sha: fakeSha(snapshot) }], truncated: false });
    }
    if (url.startsWith(`${DATA_REPO_RAW}/`)) return Response.json(snapshot);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

function snapshot(domain: string, score: number): Snapshot {
  return {
    signals: { domain, fetchedAt: '2026-11-10T11:42:36.513Z', scannerVersion: 'scanner-0.1.0' },
    afr: {
      domain, engineVersion: 'afr-1.0.0', scannerVersion: 'scanner-0.1.0',
      scannedAt: '2026-11-10T11:42:36.513Z', score, grade: 'B', strategyTag: 'Middle-Path',
      layers: [{ layer: 'L1', name: 'Reachable', awarded: 30, max: 35, checks: [] }],
      breakdown: {},
    },
  } as unknown as Snapshot;
}

function auditRows(raw: DatabaseSync, action = 'site.status') {
  return raw
    .prepare('SELECT request_id, action, subject, target, before_json, after_json FROM admin_audit WHERE action = ? ORDER BY id')
    .all<{ request_id: string; action: string; subject: string; target: string; before_json: string; after_json: string }>(action);
}

function siteStatus(raw: DatabaseSync, domain: string): string | null {
  return (raw.prepare('SELECT status FROM sites WHERE domain = ?').get(domain) as { status: string | null } | undefined)?.status ?? null;
}

// ---------------------------------------------------------------------------
// 1. schema / migration parity (rule: same objects on both sides)
// ---------------------------------------------------------------------------

test('the schema and the admin-a-domain migration build the same objects', () => {
  assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain the admin-a-domain migration');
  const names = [
    'admin_site_status', 'admin_site_status_insert',
    'admin_queue_enqueue', 'admin_queue_enqueue_insert',
  ];
  const sqlOf = (db: DatabaseSync) =>
    db
      .prepare(`SELECT name, type, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`)
      .all(...names) as { name: string; type: string; sql: string }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    // Applying the migration twice must stay idempotent (CREATE ... IF NOT EXISTS).
    fromMigration.exec(SCHEMA_SQL.replace(migration, ''));
    fromMigration.exec(migration);
    fromMigration.exec(migration);
    assert.deepEqual(sqlOf(fromSchema), sqlOf(fromMigration));
    assert.equal(sqlOf(fromSchema).length, 4);
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});

// ---------------------------------------------------------------------------
// 2. the state machine
// ---------------------------------------------------------------------------

test('all four states interconvert, each with one audit row and one claim', async () => {
  const { db, raw } = openSeededDb();
  const subject = 'operator-1';
  const change = (status: string, reason = 'ops reason', requestId = crypto.randomUUID()) =>
    setSiteStatus(db, { requestId, subject, domain: 'example.com', status, reason });

  assert.equal(siteStatus(raw, 'example.com'), 'active');
  for (const status of ['unreachable', 'pending', 'delisted', 'active']) {
    assert.equal(await change(status), 'applied', `active → ${status}`);
    assert.equal(siteStatus(raw, 'example.com'), status);
  }
  // The last transition was active → active? No: the loop ended on 'active'
  // coming from 'delisted', so four audit rows exist for four real changes.
  const rows = auditRows(raw);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(row => JSON.parse(row.after_json)), [
    { status: 'unreachable', reason: 'ops reason' },
    { status: 'pending', reason: 'ops reason' },
    { status: 'delisted', reason: 'ops reason' },
    { status: 'active', reason: 'ops reason' },
  ]);
  assert.deepEqual(rows.map(row => JSON.parse(row.before_json).status), ['active', 'unreachable', 'pending', 'delisted']);
  assert.ok(rows.every(row => row.subject === subject && row.target === 'site:example.com'));

  // One request claim per action, in the same transaction as the change.
  const claims = raw
    .prepare("SELECT request_id, action, subject FROM admin_requests WHERE action = 'site.status'")
    .all<{ request_id: string; subject: string }>();
  assert.equal(claims.length, 4);
  assert.ok(claims.every(claim => claim.subject === subject));
});

test('an unchanged state, a bad state, a missing reason and an unknown domain write nothing', async () => {
  const { db, raw } = openSeededDb();
  const subject = 'operator-1';
  const request = () => ({ requestId: crypto.randomUUID(), subject, domain: 'example.com' });

  // no-op: the site is already active
  assert.equal(await setSiteStatus(db, { ...request(), status: 'active', reason: 'why' }), 'conflict');
  // unknown state / empty or oversized reason / unknown domain / bad request id
  assert.equal(await setSiteStatus(db, { ...request(), status: 'archived', reason: 'why' }), 'conflict');
  assert.equal(await setSiteStatus(db, { ...request(), status: 'pending', reason: '   ' }), 'conflict');
  assert.equal(await setSiteStatus(db, { ...request(), status: 'pending', reason: 'x'.repeat(201) }), 'conflict');
  assert.equal(await setSiteStatus(db, { ...request(), domain: 'missing.example', status: 'pending', reason: 'why' }), 'conflict');
  assert.equal(await setSiteStatus(db, { ...request(), requestId: '   ', status: 'pending', reason: 'why' }), 'conflict');
  assert.equal(await setSiteStatus(db, { ...request(), subject: ' ', status: 'pending', reason: 'why' }), 'conflict');

  assert.equal(siteStatus(raw, 'example.com'), 'active');
  assert.equal(auditRows(raw).length, 0);
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM admin_requests WHERE action = 'site.status'").get<{ n: number }>()?.n, 0);
});

test('a repeated request id is a replay, not a second transition', async () => {
  const { db, raw } = openSeededDb();
  const requestId = crypto.randomUUID();
  const first = await setSiteStatus(db, { requestId, subject: 'op', domain: 'example.com', status: 'delisted', reason: 'legal' });
  const second = await setSiteStatus(db, { requestId, subject: 'op', domain: 'example.com', status: 'active', reason: 'appeal' });
  assert.equal(first, 'applied');
  assert.equal(second, 'replayed');
  assert.equal(siteStatus(raw, 'example.com'), 'delisted');
  assert.equal(auditRows(raw).length, 1);
});

// ---------------------------------------------------------------------------
// 3. the two automatic writers must not overwrite a manual state
// ---------------------------------------------------------------------------

test('a manual status survives a snapshot sync (d1-sync upsert)', async () => {
  const { db, raw } = openSeededDb();
  raw.prepare("UPDATE sites SET status = 'unreachable' WHERE domain = 'example.com'").run();

  const snap = snapshot('example.com', 71);
  const path = `scans/${DATE}/example.com.json`;
  await syncDate(DATE, { db, fetchImpl: syncFetch(snap, path) });

  const site = raw.prepare('SELECT status, score_total FROM sites WHERE domain = ?').get('example.com') as {
    status: string; score_total: number;
  };
  assert.equal(site.status, 'unreachable', 'a snapshot must never reset a manual state');
  assert.equal(site.score_total, 71, 'the score itself still refreshes');
});

test('the daily reconcile only flips active↔delisted; manual states are untouched', async () => {
  const { db, raw } = openSeededDb();
  raw.prepare("UPDATE sites SET status = 'pending' WHERE domain = 'coolsite.io'").run();
  raw.prepare("UPDATE sites SET status = 'unreachable' WHERE domain = 'neutral.net'").run();

  // Both manual states are on the retirement list — neither row is active, so
  // the reconcile has nothing to flip.
  const listed = await reconcileDirectoryPresence(db, {
    'coolsite.io': { noteEn: 'x', noteZh: 'x' },
    'neutral.net': { noteEn: 'x', noteZh: 'x' },
  });
  assert.equal(listed.delisted, 0);
  assert.equal(siteStatus(raw, 'coolsite.io'), 'pending');
  assert.equal(siteStatus(raw, 'neutral.net'), 'unreachable');

  // …and a manual `delisted` that is NOT in the file is lifted (documented
  // behaviour — the console warns about exactly this in reverse).
  raw.prepare("UPDATE sites SET status = 'delisted' WHERE domain = 'closed.org'").run();
  const relisted = await reconcileDirectoryPresence(db, {});
  assert.equal(relisted.relisted, 1);
  assert.equal(siteStatus(raw, 'closed.org'), 'active');

  // A manual `active` for a listed domain is flipped back on the next run —
  // the reason the board prints the red warning.
  const back = await reconcileDirectoryPresence(db, { 'example.com': { noteEn: 'x', noteZh: 'x' } });
  assert.equal(back.delisted, 1);
  assert.equal(siteStatus(raw, 'example.com'), 'delisted');
});

// ---------------------------------------------------------------------------
// 4. the board itself (read) and the HTTP surface
// ---------------------------------------------------------------------------

test('the board filters, paginates and marks domains that are on the retirement list', async () => {
  const { db, raw } = openSeededDb();
  raw.prepare("UPDATE sites SET status = 'delisted' WHERE domain = 'closed.org'").run();
  const retired = { 'closed.org': { noteEn: 'x', noteZh: 'x' } };

  const all = await readSiteStatusBoard(db, {}, retired);
  assert.equal(all.total, 5);
  assert.equal(all.rows.length, 5);
  assert.equal(all.retired, retired);

  const filtered = await readSiteStatusBoard(db, { status: 'delisted' }, retired);
  assert.deepEqual(filtered.rows.map(row => row.domain), ['closed.org']);
  assert.equal(filtered.total, 1);

  const byDomain = await readSiteStatusBoard(db, { domain: 'EXAMPLE' }, null);
  assert.deepEqual(byDomain.rows.map(row => row.domain), ['example.com']);
  assert.equal(byDomain.retired, null);

  const page = await readSiteStatusBoard(db, { page: 99 }, retired);
  assert.equal(page.page, page.pages, 'an out-of-range page clamps to the last page');
});

test('the status page needs a session, refuses cross-origin writes and audits a real change', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db, fetchImpl: env.fetchImpl });
  const cookie = await login(app);

  const anonymous = await app.request(base + '/admin/sites', undefined, env);
  assert.equal(anonymous.status, 401);
  const board = await app.request(base + '/admin/sites', { headers: { Cookie: cookie } }, env);
  assert.equal(board.status, 200);
  const boardHtml = await board.text();
  assert.match(boardHtml, /站点状态/);
  assert.match(boardHtml, /下一次每日对账/, 'the delisted.json flip warning is visible');
  assert.match(boardHtml, /在册 · 下轮对账会翻回 delisted/, 'the in-list marker comes from the fetched list');
  assert.match(boardHtml, /\/admin\/sites\/status/);

  const cross = await app.request(base + '/admin/sites/status', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: new URLSearchParams({
      request_id: crypto.randomUUID(), domain: 'example.com', status: 'pending', reason: 'x',
    }),
  }, env);
  assert.equal(cross.status, 403);

  const bad = await app.request(base + '/admin/sites/status', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({
      request_id: crypto.randomUUID(), domain: 'example.com', status: 'archived', reason: 'x',
    }),
  }, env);
  assert.equal(bad.status, 400);
  assert.equal(siteStatus(raw, 'example.com'), 'active');

  const ok = await app.request(base + '/admin/sites/status', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({
      request_id: crypto.randomUUID(), domain: 'example.com', status: 'delisted', reason: 'legal request',
    }),
  }, env);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/admin/sites?notice=site_status_updated');
  assert.equal(siteStatus(raw, 'example.com'), 'delisted');
  const rows = auditRows(raw);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0]!.after_json).reason, 'legal request');
});
