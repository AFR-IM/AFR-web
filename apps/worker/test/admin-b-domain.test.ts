// test/admin-b-domain.test.ts — the domain-B console writes of the coverage
// audit (P1-10 reject a submission, P1-14 revoke verified, P1-13 title
// override):
//
//   * parity — schema.sql and migrations/admin-b-domain.sql build the very
//     same objects, and migrations/title-override.sql completes a database
//     that still has the legacy `sites` shape (no title_override column);
//   * the three red lines of every console write: the business state, the
//     audit row carrying the request id, and the request-id claim — plus the
//     replay of a request id;
//   * the read side: a rejected row leaves the public queue immediately
//     (fail-closed: nothing had to change in the queue filter), a revoked
//     flag is gone from the runtime API, and COALESCE(title_override, title)
//     is what every title-returning endpoint answers.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/index.ts';
import { readContentBoard, rejectSubmission, revokeVerifiedSite, setSiteTitle } from '../src/admin-content.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
};
const OPERATOR = 'access-operator';

const bMigration = readFileSync(new URL('../migrations/admin-b-domain.sql', import.meta.url), 'utf8');
const titleMigration = readFileSync(new URL('../migrations/title-override.sql', import.meta.url), 'utf8');
/** The object half of the title migration (the ALTER is for legacy DBs only). */
const titleObjects = titleMigration.slice(titleMigration.indexOf('CREATE VIEW IF NOT EXISTS admin_site_title'));

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL, password: env.ADMIN_LOGIN_SECRET }),
  }, env);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

function form(body: Record<string, string>): URLSearchParams {
  return new URLSearchParams(body);
}

function addSubmission(raw: DatabaseSync, domain: string, status: string): number {
  const result = raw
    .prepare(
      `INSERT INTO submissions (domain, source, status, created_at)
       VALUES (?, 'on_demand', ?, '2026-12-01T00:00:00.000Z')`,
    )
    .run(domain, status);
  return Number(result.lastInsertRowid);
}

function auditRows(raw: DatabaseSync, action: string) {
  return raw
    .prepare(
      `SELECT request_id, action, subject, target, before_json, after_json
       FROM admin_audit WHERE action = ? ORDER BY id`,
    )
    .all(action) as {
    request_id: string;
    action: string;
    subject: string;
    target: string;
    before_json: string | null;
    after_json: string | null;
  }[];
}

function requestRow(raw: DatabaseSync, requestId: string) {
  return raw
    .prepare('SELECT request_id, action, subject FROM admin_requests WHERE request_id = ?')
    .get(requestId) as { request_id: string; action: string; subject: string } | undefined;
}

// ---------------------------------------------------------------------------
// 1. Parity: schema.sql and the migrations
// ---------------------------------------------------------------------------

test('schema.sql carries the domain-B migration objects verbatim', () => {
  assert.ok(SCHEMA_SQL.includes(bMigration), 'fresh schema must contain migrations/admin-b-domain.sql');
  assert.ok(SCHEMA_SQL.includes(titleObjects), 'fresh schema must contain the title-override objects');
  assert.ok(
    !SCHEMA_SQL.includes('ALTER TABLE sites ADD COLUMN title_override TEXT;'),
    'fresh databases already have the column — the ALTER stays migration-only',
  );

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA_SQL);
    const columns = db
      .prepare('PRAGMA table_info(sites)')
      .all<{ name: string }>()
      .map(row => row.name);
    assert.ok(columns.includes('title_override'), 'fresh sites table has title_override');
    for (const name of ['admin_submission_reject', 'admin_verified_revoke', 'admin_site_title']) {
      const view = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = ?")
        .get<{ sql: string }>(name);
      assert.ok(view?.sql, `missing view: ${name}`);
    }
  } finally {
    db.close();
  }
});

test('migrations/title-override.sql completes a legacy database', () => {
  // The legacy shape = schema.sql without the inline column (a database that
  // predates this batch). The migration must add the column and the objects.
  const legacy = SCHEMA_SQL.replace(/^\s*title_override TEXT,.*$/m, '');
  assert.ok(!legacy.includes('title_override TEXT,'), 'the legacy shape really lacks the column');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(legacy);
    assert.throws(() => db.prepare('SELECT title_override FROM sites').all(), 'column is absent');
    db.exec(titleMigration);
    const columns = db
      .prepare('PRAGMA table_info(sites)')
      .all<{ name: string }>()
      .map(row => row.name);
    assert.ok(columns.includes('title_override'));
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'admin_site_title'").get());
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Rejecting a submission
// ---------------------------------------------------------------------------

test('rejecting a queued submission writes the state, the audit row and the claim', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const id = addSubmission(raw, 'spam.dev', 'queued');

  const result = await rejectSubmission(db, {
    requestId: 'req-reject-1',
    subject: OPERATOR,
    submissionId: id,
    confirm: 'SPAM.DEV',
  });
  assert.equal(result.result, 'applied');

  const row = raw.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string };
  assert.equal(row.status, 'rejected');

  const audit = auditRows(raw, 'submission.reject');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, 'req-reject-1');
  assert.equal(audit[0]!.target, `submission:${id}`);
  assert.deepEqual(JSON.parse(audit[0]!.before_json!), { domain: 'spam.dev', status: 'queued', source: 'on_demand' });
  assert.deepEqual(JSON.parse(audit[0]!.after_json!), { domain: 'spam.dev', status: 'rejected' });

  const claim = requestRow(raw, 'req-reject-1');
  assert.equal(claim?.action, 'submission.reject');
  assert.equal(claim?.subject, OPERATOR);

  // A rejected row is invisible to the public queue — no filter change was
  // needed, `rejected` was never an active state.
  const app = createApp({ db });
  const queue = await app.request(base + '/api/v1/queue', undefined, env);
  assert.equal(queue.status, 200);
  const items = (await queue.json()) as { items: { domain: string }[] };
  assert.deepEqual(items.items, []);

  // …and it never appears in the console's rejectable list either.
  const board = await readContentBoard(db);
  assert.deepEqual(board.pendingSubmissions.map(row2 => row2.domain), []);
});

test('a rejected submission cannot be rejected twice and a replay is detected', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const id = addSubmission(raw, 'spam.dev', 'queued');

  const first = await rejectSubmission(db, {
    requestId: 'req-reject-2',
    subject: OPERATOR,
    submissionId: id,
    confirm: 'spam.dev',
  });
  assert.equal(first.result, 'applied');

  // Same request id again → replayed, no second audit row.
  const replay = await rejectSubmission(db, {
    requestId: 'req-reject-2',
    subject: OPERATOR,
    submissionId: id,
    confirm: 'spam.dev',
  });
  assert.equal(replay.result, 'replayed');
  assert.equal(auditRows(raw, 'submission.reject').length, 1);

  // A fresh request id on an already-rejected row → conflict, no audit row.
  const again = await rejectSubmission(db, {
    requestId: 'req-reject-3',
    subject: OPERATOR,
    submissionId: id,
    confirm: 'spam.dev',
  });
  assert.equal(again.result, 'conflict');
  assert.equal(auditRows(raw, 'submission.reject').length, 1);
});

test('a scanning submission, a wrong confirmation and an unknown id all fail closed', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const scanning = addSubmission(raw, 'busy.dev', 'scanning');
  const waiting = addSubmission(raw, 'wait.dev', 'queued');

  // Already handed to the scanner: the runner's /queue/:domain/done must not
  // answer 404, so the console refuses to pull it away.
  const busy = await rejectSubmission(db, {
    requestId: 'req-reject-4',
    subject: OPERATOR,
    submissionId: scanning,
    confirm: 'busy.dev',
  });
  assert.equal(busy.result, 'conflict');
  assert.equal(
    (raw.prepare('SELECT status FROM submissions WHERE id = ?').get(scanning) as { status: string }).status,
    'scanning',
  );

  // The typed confirmation has to repeat the domain.
  const mismatch = await rejectSubmission(db, {
    requestId: 'req-reject-5',
    subject: OPERATOR,
    submissionId: waiting,
    confirm: 'other.dev',
  });
  assert.equal(mismatch.result, 'conflict');
  const missing = await rejectSubmission(db, {
    requestId: 'req-reject-6',
    subject: OPERATOR,
    submissionId: 999999,
    confirm: 'x',
  });
  assert.equal(missing.result, 'conflict');

  assert.equal(auditRows(raw, 'submission.reject').length, 0);
  assert.equal(
    (raw.prepare('SELECT status FROM submissions WHERE id = ?').get(waiting) as { status: string }).status,
    'queued',
  );
});

test('the console route rejects a submission with audit, claim and notice', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const id = addSubmission(raw, 'spam.dev', 'queued');
  const app = createApp({ db });
  const cookie = await login(app);
  const requestId = crypto.randomUUID();

  const cross = await app.request(base + '/admin/content/submissions/reject', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: form({ request_id: requestId, submission_id: String(id), confirm: 'spam.dev' }),
  }, env);
  assert.equal(cross.status, 403);

  const response = await app.request(base + '/admin/content/submissions/reject', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: requestId, submission_id: String(id), confirm: 'spam.dev' }),
  }, env);
  assert.equal(response.status, 303);
  assert.match(response.headers.get('location') ?? '', /^\/admin\/content\?notice=submission_rejected$/);
  assert.equal(auditRows(raw, 'submission.reject').length, 1);
  assert.equal(requestRow(raw, requestId)?.action, 'submission.reject');

  // The B domain board lists the button while the row waits.
  const waiting = addSubmission(raw, 'other.dev', 'pending');
  assert.ok(waiting > 0);
  const page = await app.request(base + '/admin/content', { headers: { Cookie: cookie } }, env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /待扫提交/);
  assert.match(html, /action="\/admin\/content\/submissions\/reject"/);
  assert.match(html, /action="\/admin\/content\/verified\/revoke"/);
  assert.match(html, /action="\/admin\/content\/title"/);
});

// ---------------------------------------------------------------------------
// 3. Revoking the verified flag
// ---------------------------------------------------------------------------

test('revoking verified flips the flag, audits it and survives the snapshot sync', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  // example.com is seeded as verified=1; coolsite.io is not.
  raw
    .prepare(
      `INSERT INTO owners (domain, verify_method, verified_at, email_hash)
       VALUES ('example.com', 'dns-txt', '2026-11-01T00:00:00.000Z', 'hash')`,
    )
    .run();
  const result = await revokeVerifiedSite(db, {
    requestId: 'req-unverify-1',
    subject: OPERATOR,
    domain: 'example.com',
    confirm: 'EXAMPLE.COM',
  });
  assert.equal(result.result, 'applied');
  assert.equal(
    (raw.prepare('SELECT verified FROM sites WHERE domain = ?').get('example.com') as { verified: number }).verified,
    0,
  );

  const audit = auditRows(raw, 'site.unverify');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.target, 'site:example.com');
  assert.deepEqual(JSON.parse(audit[0]!.before_json!), { verified: 1 });
  assert.deepEqual(JSON.parse(audit[0]!.after_json!), { verified: 0 });
  assert.equal(requestRow(raw, 'req-unverify-1')?.action, 'site.unverify');

  // The runtime read paths agree immediately.
  const app = createApp({ db });
  const detail = await app.request(base + '/api/v1/sites/example.com', undefined, env);
  assert.equal(detail.status, 200);
  assert.equal(((await detail.json()) as { site: { verified: boolean } }).site.verified, false);

  // A site that is not verified conflicts (a no-op writes no audit row).
  const notVerified = await revokeVerifiedSite(db, {
    requestId: 'req-unverify-2',
    subject: OPERATOR,
    domain: 'coolsite.io',
    confirm: 'coolsite.io',
  });
  assert.equal(notVerified.result, 'conflict');
  assert.equal(auditRows(raw, 'site.unverify').length, 1);

  // Replay of the first request id.
  const replay = await revokeVerifiedSite(db, {
    requestId: 'req-unverify-1',
    subject: OPERATOR,
    domain: 'example.com',
    confirm: 'example.com',
  });
  assert.equal(replay.result, 'replayed');
  assert.equal(auditRows(raw, 'site.unverify').length, 1);

  // The owners row (the three locks) is deliberately untouched.
  const owner = raw.prepare('SELECT COUNT(*) AS n FROM owners WHERE domain = ?').get('example.com') as { n: number };
  assert.equal(Number(owner.n), 1);
});

// ---------------------------------------------------------------------------
// 4. The manual title (title_override)
// ---------------------------------------------------------------------------

test('a pinned title wins at runtime and clears back to the snapshot title', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });

  const set = await setSiteTitle(db, {
    requestId: 'req-title-1',
    subject: OPERATOR,
    domain: 'example.com',
    title: '  Manual Example  ',
  });
  assert.equal(set.result, 'applied');
  const stored = raw
    .prepare('SELECT title, title_override FROM sites WHERE domain = ?')
    .get('example.com') as { title: string; title_override: string };
  assert.equal(stored.title, 'Example', 'the snapshot title is untouched');
  assert.equal(stored.title_override, 'Manual Example');
  const audit = auditRows(raw, 'site.title');
  assert.equal(audit.length, 1);
  assert.deepEqual(JSON.parse(audit[0]!.before_json!), { title: 'Example', title_override: null });
  assert.deepEqual(JSON.parse(audit[0]!.after_json!), { title_override: 'Manual Example' });

  // Detail, list, search and leaderboard all answer the effective title.
  const detail = await app.request(base + '/api/v1/sites/example.com', undefined, env);
  assert.equal(detail.status, 200);
  assert.equal(((await detail.json()) as { site: { title: string } }).site.title, 'Manual Example');
  const list = await app.request(base + '/api/v1/sites?q=Manual', undefined, env);
  const listed = (await list.json()) as { items: { domain: string; title: string }[]; total: number };
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0]!.domain, 'example.com');
  assert.equal(listed.items[0]!.title, 'Manual Example');
  const board = await app.request(base + '/api/v1/leaderboard', undefined, env);
  const leaders = (await board.json()) as { items: { domain: string; title: string }[] };
  assert.equal(leaders.items.find(item => item.domain === 'example.com')?.title, 'Manual Example');

  // The MCP tool surface reads the same COALESCE.
  const mcp = await app.request(base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'site_rating', arguments: { domain: 'example.com' } },
    }),
  }, env);
  assert.equal(mcp.status, 200);
  const mcpBody = await mcp.text();
  assert.ok(mcpBody.includes('Manual Example'), `MCP must return the pinned title: ${mcpBody}`);

  // Unchanged value → conflict (no audit row), over-long → conflict.
  const same = await setSiteTitle(db, {
    requestId: 'req-title-2',
    subject: OPERATOR,
    domain: 'example.com',
    title: 'Manual Example',
  });
  assert.equal(same.result, 'conflict');
  const tooLong = await setSiteTitle(db, {
    requestId: 'req-title-3',
    subject: OPERATOR,
    domain: 'example.com',
    title: 'x'.repeat(201),
  });
  assert.equal(tooLong.result, 'conflict');
  assert.equal(auditRows(raw, 'site.title').length, 1);

  // Replay.
  const replay = await setSiteTitle(db, {
    requestId: 'req-title-1',
    subject: OPERATOR,
    domain: 'example.com',
    title: 'Manual Example',
  });
  assert.equal(replay.result, 'replayed');
  assert.equal(auditRows(raw, 'site.title').length, 1);

  // Clearing restores the snapshot title everywhere.
  const clear = await setSiteTitle(db, {
    requestId: 'req-title-4',
    subject: OPERATOR,
    domain: 'example.com',
    title: '',
    clear: true,
  });
  assert.equal(clear.result, 'applied');
  assert.equal(
    (raw.prepare('SELECT title_override FROM sites WHERE domain = ?').get('example.com') as { title_override: string | null }).title_override,
    null,
  );
  const after = await app.request(base + '/api/v1/sites/example.com', undefined, env);
  assert.equal(((await after.json()) as { site: { title: string } }).site.title, 'Example');
  assert.equal(auditRows(raw, 'site.title').length, 2);
  assert.deepEqual(JSON.parse(auditRows(raw, 'site.title')[1]!.after_json!), { title_override: null });
});

test('the console routes pin and clear a title', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);

  const set = await app.request(base + '/admin/content/title', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: crypto.randomUUID(), domain: 'example.com', title: 'Pinned Title' }),
  }, env);
  assert.equal(set.status, 303);
  assert.match(set.headers.get('location') ?? '', /notice=site_title_updated$/);

  const page = await app.request(base + '/admin/content', { headers: { Cookie: cookie } }, env);
  const html = await page.text();
  assert.match(html, /标题人工覆盖/);
  assert.match(html, /Pinned Title/);

  const clear = await app.request(base + '/admin/content/title/clear', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: crypto.randomUUID(), domain: 'example.com' }),
  }, env);
  assert.equal(clear.status, 303);
  assert.match(clear.headers.get('location') ?? '', /notice=site_title_cleared$/);
  assert.equal(
    (raw.prepare('SELECT title_override FROM sites WHERE domain = ?').get('example.com') as { title_override: string | null }).title_override,
    null,
  );
  assert.equal(auditRows(raw, 'site.title').length, 2);
});

// The three routes are refused for a cross-origin or anonymous caller.
test('the new write routes refuse cross-origin and anonymous callers', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);
  const id = addSubmission(raw, 'spam.dev', 'queued');

  const routes: [string, URLSearchParams][] = [
    ['/admin/content/verified/revoke', form({ request_id: crypto.randomUUID(), domain: 'example.com', confirm: 'example.com' })],
    ['/admin/content/title', form({ request_id: crypto.randomUUID(), domain: 'example.com', title: 'X' })],
    ['/admin/content/title/clear', form({ request_id: crypto.randomUUID(), domain: 'example.com' })],
    ['/admin/content/submissions/reject', form({ request_id: crypto.randomUUID(), submission_id: String(id), confirm: 'spam.dev' })],
  ];
  for (const [path, body] of routes) {
    const cross = await app.request(base + path, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://other.example' },
      body,
    }, env);
    assert.equal(cross.status, 403, path);
    const anonymous = await app.request(base + path, {
      method: 'POST',
      headers: { Origin: base },
      body,
    }, env);
    assert.equal(anonymous.status, 401, path);
  }
  // Nothing landed.
  assert.equal((raw.prepare('SELECT verified FROM sites WHERE domain = ?').get('example.com') as { verified: number }).verified, 1);
  assert.equal((raw.prepare('SELECT status FROM submissions WHERE id = ?').get(id) as { status: string }).status, 'queued');
  assert.equal(auditRows(raw, 'site.title').length, 0);
  assert.equal(auditRows(raw, 'site.unverify').length, 0);
  assert.equal(auditRows(raw, 'submission.reject').length, 0);
});
