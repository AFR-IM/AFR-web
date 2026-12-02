// test/admin-rescan.test.ts — the operator's manual rescan (coverage audit
// P1-9): registered-domain parsing, the queue-row shape, the 30-minute
// cooldown, the per-domain audit rows and the scan.yml dispatch.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { enqueueAdminRescan, parseRescanDomains, RESCAN_BATCH_LIMIT } from '../src/admin-rescan.ts';
import { SCAN_DISPATCH_URL } from '../src/scan-dispatch.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/admin-a-domain.sql', import.meta.url), 'utf8');
const base = 'https://afr.im';
const baseEnv = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  QUEUE_TOKEN: 'queue-token-value',
};

async function login(app: ReturnType<typeof createApp>, env: Record<string, unknown> = baseEnv): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: baseEnv.ADMIN_LOGIN_EMAIL, password: baseEnv.ADMIN_LOGIN_SECRET }),
  }, env as never);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

function submissions(raw: DatabaseSync) {
  return raw
    .prepare('SELECT domain, source, status, priority, created_at FROM submissions ORDER BY id')
    .all<{ domain: string; source: string; status: string; priority: number; created_at: string }>();
}

function enqueueAudit(raw: DatabaseSync) {
  return raw
    .prepare("SELECT request_id, subject, target, before_json, after_json FROM admin_audit WHERE action = 'rescan.enqueue' ORDER BY id")
    .all<{ request_id: string; subject: string; target: string; before_json: string | null; after_json: string }>();
}

// ---------------------------------------------------------------------------
// 1. input parsing
// ---------------------------------------------------------------------------

test('parseRescanDomains accepts lists, dedupes and rejects anything else', () => {
  assert.deepEqual(parseRescanDomains('example.com'), { domains: ['example.com'] });
  assert.deepEqual(parseRescanDomains('example.com, other.dev\nthird.net; FOURTH.io'.toLowerCase()), {
    domains: ['example.com', 'other.dev', 'third.net', 'fourth.io'],
  });
  // duplicates collapse to one queue row
  assert.deepEqual(parseRescanDomains('example.com www.example.com EXAMPLE.COM'), { domains: ['example.com'] });
  // empty / too many / invalid / a subdomain instead of a registered domain
  assert.ok('error' in parseRescanDomains('  \n , '));
  const many = Array.from({ length: RESCAN_BATCH_LIMIT + 1 }, (_, i) => `d${i}.dev`).join(' ');
  assert.match(String((parseRescanDomains(many) as { error: string }).error), /最多 20 个/);
  assert.ok('error' in parseRescanDomains('not a domain'));
  assert.ok('error' in parseRescanDomains('blog.example.com'));
  assert.ok('error' in parseRescanDomains('http://example.com/path'));
});

// ---------------------------------------------------------------------------
// 2. the enqueue itself
// ---------------------------------------------------------------------------

test('an enqueue creates on_demand queue rows with one audit row and one claim per domain', async () => {
  const { db, raw } = openSeededDb();
  const requestId = crypto.randomUUID();
  const outcome = await enqueueAdminRescan(db, {
    requestId,
    subject: 'operator-1',
    domains: ['example.com', 'other.dev'],
  });
  assert.deepEqual(outcome, { result: 'applied', enqueued: ['example.com', 'other.dev'], blocked: [] });

  const rows = submissions(raw);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.source, 'on_demand');
    assert.equal(row.status, 'queued');
    assert.equal(row.priority, 0);
    assert.ok(Number.isFinite(Date.parse(row.created_at)));
  }

  const audit = enqueueAudit(raw);
  assert.deepEqual(audit.map(row => row.target), ['domain:example.com', 'domain:other.dev']);
  assert.ok(audit.every(row => row.request_id === requestId && row.subject === 'operator-1'));
  assert.deepEqual(JSON.parse(audit[0]!.after_json), { domain: 'example.com', source: 'on_demand', status: 'queued' });
  assert.equal(audit[0]!.before_json, null);

  const claims = raw
    .prepare("SELECT request_id, action, subject FROM admin_requests WHERE action = 'rescan.enqueue'")
    .all<{ request_id: string; subject: string }>();
  assert.equal(claims.length, 1);
  assert.equal(claims[0]!.request_id, requestId);

  // A replay changes nothing.
  const replay = await enqueueAdminRescan(db, { requestId, subject: 'operator-1', domains: ['example.com'] });
  assert.equal(replay.result, 'replayed');
  assert.equal(submissions(raw).length, 2);
  assert.equal(enqueueAudit(raw).length, 2);
});

test('the cooldown and the already-queued guard refuse a second enqueue', async () => {
  const { db, raw } = openSeededDb();
  const fresh = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  raw
    .prepare("INSERT INTO submissions (domain, source, status, created_at) VALUES ('example.com', 'public', 'done', ?)")
    .run(fresh);

  const cooled = await enqueueAdminRescan(db, {
    requestId: crypto.randomUUID(), subject: 'op', domains: ['example.com'],
  });
  assert.equal(cooled.result, 'conflict');
  assert.deepEqual(cooled.blocked, ['example.com']);
  assert.equal(submissions(raw).length, 1, 'nothing was queued');
  assert.equal(enqueueAudit(raw).length, 0);

  // An old, finished row no longer blocks (30 minutes passed).
  const old = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  raw.prepare("UPDATE submissions SET created_at = ? WHERE domain = 'example.com'").run(old);
  const allowed = await enqueueAdminRescan(db, {
    requestId: crypto.randomUUID(), subject: 'op', domains: ['example.com'],
  });
  assert.equal(allowed.result, 'applied');
  assert.deepEqual(allowed.enqueued, ['example.com']);

  // A row that is still queued blocks regardless of age.
  const stuck = await enqueueAdminRescan(db, {
    requestId: crypto.randomUUID(), subject: 'op', domains: ['other.dev'],
  });
  assert.equal(stuck.result, 'applied');
  raw.prepare("UPDATE submissions SET created_at = ? WHERE domain = 'other.dev'").run(old);
  const stillQueued = await enqueueAdminRescan(db, {
    requestId: crypto.randomUUID(), subject: 'op', domains: ['other.dev'],
  });
  assert.equal(stillQueued.result, 'conflict');
  assert.deepEqual(stillQueued.blocked, ['other.dev']);
});

test('bad batches are refused without touching the queue', async () => {
  const { db, raw } = openSeededDb();
  const subject = 'op';
  const many = Array.from({ length: RESCAN_BATCH_LIMIT + 1 }, (_, i) => `d${i}.dev`);
  assert.equal((await enqueueAdminRescan(db, { requestId: crypto.randomUUID(), subject, domains: many })).result, 'conflict');
  assert.equal((await enqueueAdminRescan(db, { requestId: crypto.randomUUID(), subject, domains: [] })).result, 'conflict');
  assert.equal((await enqueueAdminRescan(db, { requestId: crypto.randomUUID(), subject, domains: ['blog.example.com'] })).result, 'conflict');
  assert.equal((await enqueueAdminRescan(db, { requestId: crypto.randomUUID(), subject: ' ', domains: ['example.com'] })).result, 'conflict');
  assert.equal((await enqueueAdminRescan(db, { requestId: ' ', subject, domains: ['example.com'] })).result, 'conflict');
  assert.equal(submissions(raw).length, 0);
  assert.equal(enqueueAudit(raw).length, 0);
});

// ---------------------------------------------------------------------------
// 3. the HTTP surface and the dispatch
// ---------------------------------------------------------------------------

test('the rescan form needs a session, refuses bad input and queues a valid batch', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);

  const anonymous = await app.request(base + '/admin/rescan', undefined, baseEnv);
  assert.equal(anonymous.status, 401);

  const board = await app.request(base + '/admin/rescan', { headers: { Cookie: cookie } }, baseEnv);
  assert.equal(board.status, 200);
  const boardHtml = await board.text();
  assert.match(boardHtml, /触发重扫/);
  assert.match(boardHtml, /<form method="post" action="\/admin\/rescan">/);
  assert.match(boardHtml, /分数突变/, 'the domain-A sub-navigation is present');

  const cross = await app.request(base + '/admin/rescan', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domains: 'example.com' }),
  }, baseEnv);
  assert.equal(cross.status, 403);

  const bad = await app.request(base + '/admin/rescan', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domains: 'blog.example.com' }),
  }, baseEnv);
  assert.equal(bad.status, 400);
  assert.equal(submissions(raw).length, 0);

  const ok = await app.request(base + '/admin/rescan', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domains: 'example.com\nother.dev' }),
  }, baseEnv);
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, /重扫已入队/);
  assert.match(html, /example\.com/);
  // No GITHUB_DISPATCH_TOKEN in this env → the page says the next drain does it.
  assert.match(html, /将于下次队列排空时扫描/);
  assert.deepEqual(submissions(raw).map(row => row.domain), ['example.com', 'other.dev']);
});

test('a configured token dispatches scan.yml mode=queue right after the enqueue', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const env = { ...baseEnv, GITHUB_DISPATCH_TOKEN: 'gh-token-value' };
  const app = createApp({ db, fetchImpl });
  const cookie = await login(app, env);

  const ok = await app.request(base + '/admin/rescan', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), domains: 'example.com' }),
  }, env);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /已即时派发 scan\.yml/);

  assert.equal(calls.length, 1, 'exactly one dispatch attempt');
  assert.equal(calls[0]!.url, SCAN_DISPATCH_URL);
  assert.deepEqual(calls[0]!.body, { ref: 'main', inputs: { mode: 'queue' } });
  assert.equal(submissions(raw).length, 1);
});

test('the migration really is carried by the fresh schema', () => {
  assert.ok(SCHEMA_SQL.includes(migration));
});
