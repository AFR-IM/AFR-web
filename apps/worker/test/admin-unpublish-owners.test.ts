// test/admin-unpublish-owners.test.ts — coverage-audit P0 pair:
//   1. withdrawing a published owner statement (claims.unpublish), and
//   2. owner-mailbox handling in the console (owner.unbind / owner.notify).
//
// Both are console writes, so every case checks the three red lines together:
// the business state, the audit row with its request id, and the fact that
// the public read paths agree with the console. The mailbox page is
// permission-shrinking only: no token mint, no plaintext address.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/index.ts';
import {
  moderateClaims,
  readContentBoard,
  renderContentBoard,
  unpublishClaim,
} from '../src/admin-content.ts';
import {
  readOwnerBoard,
  renderOwnerBoard,
  setOwnerNotify,
  unbindOwnerEmail,
} from '../src/admin-owners.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';
import { encryptEmail, hashToken } from '../src/email.ts';

const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  // 32-byte secret in base64 — the production shape of EMAIL_ENC_KEY.
  EMAIL_ENC_KEY: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64'),
};
const OPERATOR = 'access-operator';
const REQUEST = 'c4bc1139-b1c5-4c78-83b9-5d41b75975ed';

const claimMigration = readFileSync(new URL('../migrations/claim-unpublish.sql', import.meta.url), 'utf8');
const ownerMigration = readFileSync(new URL('../migrations/admin-owner-email.sql', import.meta.url), 'utf8');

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

function addClaim(raw: DatabaseSync, domain: string, statement: string, status: string): number {
  const result = raw
    .prepare(
      `INSERT INTO claims (domain, statement, status, created_at)
       VALUES (?, ?, ?, '2026-11-01T00:00:00.000Z')`,
    )
    .run(domain, statement, status);
  return Number(result.lastInsertRowid);
}

async function addMailbox(
  raw: DatabaseSync,
  domain: string,
  token: string,
  options: { notify?: number; verified?: boolean } = {},
): Promise<void> {
  const { cipher, hash } = await encryptEmail(`owner@${domain}`, env.EMAIL_ENC_KEY);
  raw
    .prepare(
      `INSERT INTO owner_emails
         (domain, email_cipher, email_hash, verified_at, manage_token_hash, notify, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
    )
    .run(
      domain,
      cipher,
      hash,
      options.verified === false ? null : '2026-11-01T00:00:00.000Z',
      await hashToken(token),
      options.notify ?? 1,
    );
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
// 1. Withdrawing a published statement
// ---------------------------------------------------------------------------

test('the schema and the unpublish migration build the same objects', () => {
  // Fresh schema must carry the migration (verbatim), and a database built
  // from the schema minus the migration plus the migration itself must hold
  // the very same view/trigger SQL — compare what a database actually holds.
  assert.ok(SCHEMA_SQL.includes(claimMigration), 'fresh schema must contain the claim migration');
  assert.ok(SCHEMA_SQL.includes(ownerMigration), 'fresh schema must contain the owner migration');

  const names = ['admin_claim_unpublish', 'admin_claim_unpublish_insert'];
  const sqlOf = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT name, type, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`,
      )
      .all(...names) as { name: string; type: string; sql: string }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    fromMigration.exec(SCHEMA_SQL.replace(claimMigration, ''));
    fromMigration.exec(claimMigration);
    assert.deepEqual(sqlOf(fromSchema), sqlOf(fromMigration));
    assert.equal(sqlOf(fromSchema).length, 2);
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});

test('the owner-email migration builds the same objects as the fresh schema', () => {
  const names = ['admin_owner_unbind', 'admin_owner_unbind_insert', 'admin_owner_notify', 'admin_owner_notify_insert'];
  const sqlOf = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT name, type, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`,
      )
      .all(...names) as { name: string; type: string; sql: string }[];

  const fromSchema = new DatabaseSync(':memory:');
  const fromMigration = new DatabaseSync(':memory:');
  try {
    fromSchema.exec(SCHEMA_SQL);
    // Applying the migration twice must stay idempotent (CREATE ... IF NOT EXISTS).
    fromMigration.exec(SCHEMA_SQL.replace(ownerMigration, ''));
    fromMigration.exec(ownerMigration);
    fromMigration.exec(ownerMigration);
    assert.deepEqual(sqlOf(fromSchema), sqlOf(fromMigration));
    assert.equal(sqlOf(fromSchema).length, 4);
  } finally {
    fromSchema.close();
    fromMigration.close();
  }
});

test('unpublishing works only for published claims, with one audited request', async () => {
  const { db, raw } = openSeededDb();
  const published = addClaim(raw, 'example.com', 'We publish llms.txt.', 'published');
  const pending = addClaim(raw, 'coolsite.io', 'Still waiting.', 'pending');
  const rejected = addClaim(raw, 'neutral.net', 'Rejected once.', 'rejected');

  // Only the published claim can be withdrawn; the other two conflict.
  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: pending, confirm: 'coolsite.io',
    }),
    { result: 'conflict', changed: 0 },
  );
  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: rejected, confirm: 'neutral.net',
    }),
    { result: 'conflict', changed: 0 },
  );
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(pending)?.status,
    'pending',
  );
  assert.equal(auditRows(raw, 'claims.unpublish').length, 0);

  // The typed confirmation has to repeat the domain.
  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: published, confirm: 'wrong.example',
    }),
    { result: 'conflict', changed: 0 },
  );
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(published)?.status,
    'published',
  );

  // The real withdrawal: state, audit row and request reservation together.
  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: published, confirm: 'Example.COM',
    }),
    { result: 'applied', changed: 1 },
  );
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(published)?.status,
    'withdrawn',
  );
  const rows = auditRows(raw, 'claims.unpublish');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.request_id, REQUEST);
  assert.equal(rows[0]!.subject, OPERATOR);
  assert.equal(rows[0]!.target, `claim:${published}`);
  assert.deepEqual(JSON.parse(rows[0]!.before_json!), { status: 'published' });
  assert.deepEqual(JSON.parse(rows[0]!.after_json!), { status: 'withdrawn' });
  assert.equal(requestRow(raw, REQUEST)?.action, 'claims.unpublish');

  // A replay of the same request id changes nothing.
  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: published, confirm: 'example.com',
    }),
    { result: 'replayed', changed: 0 },
  );
  assert.equal(auditRows(raw, 'claims.unpublish').length, 1);
});

test('a withdrawn claim disappears from both public read paths', async () => {
  const { db, raw } = openSeededDb();
  const app = createApp({ db });
  const id = addClaim(raw, 'example.com', 'Public statement.', 'published');

  const before = await app.request('/api/v1/claims/published');
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), { 'example.com': 'Public statement.' });
  const singleBefore = await app.request('/api/v1/claims?domain=example.com');
  assert.deepEqual(await singleBefore.json(), {
    statement: 'Public statement.',
    publishedAt: '2026-11-01T00:00:00.000Z',
  });

  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: REQUEST, subject: OPERATOR, claimId: id, confirm: 'example.com',
    }),
    { result: 'applied', changed: 1 },
  );

  // The build reads GET /api/v1/claims/published once per build — the same
  // query filters on status = 'published', so the next /data/claims.json is
  // already clean without touching the build scripts.
  const after = await app.request('/api/v1/claims/published');
  assert.deepEqual(await after.json(), {});
  const singleAfter = await app.request('/api/v1/claims?domain=example.com');
  assert.deepEqual(await singleAfter.json(), { statement: null });
});

test('the console withdraws a published claim over HTTP with confirmation', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);
  const id = addClaim(raw, 'a.test', 'A published statement.', 'published');
  const pending = addClaim(raw, 'b.test', 'Awaiting review.', 'pending');

  const get = (path: string) => app.request(base + path, { headers: { Cookie: cookie } }, env);
  const post = (path: string, body: Record<string, string>) =>
    app.request(base + path, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: base },
      body: form(body),
    }, env);

  // The board lists the published statement with its withdraw form.
  const board = await get('/admin/content');
  assert.equal(board.status, 200);
  const boardHtml = await board.text();
  assert.ok(boardHtml.includes('已发布声明'));
  assert.ok(boardHtml.includes('action="/admin/content/claims/unpublish"'));
  assert.ok(boardHtml.includes('/admin/content/owners'), 'the board links the mailbox page');

  // Unauthenticated and cross-origin writes are refused before any logic.
  const anonymous = await app.request(base + '/admin/content/claims/unpublish', {
    method: 'POST',
    headers: { Origin: base },
    body: form({ request_id: crypto.randomUUID(), claim_id: String(id), confirm: 'a.test' }),
  }, env);
  assert.equal(anonymous.status, 401);
  const cross = await app.request(base + '/admin/content/claims/unpublish', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: form({ request_id: crypto.randomUUID(), claim_id: String(id), confirm: 'a.test' }),
  }, env);
  assert.equal(cross.status, 403);

  // Missing/garbled claim id → 400, nothing written.
  const badId = await post('/admin/content/claims/unpublish', {
    request_id: crypto.randomUUID(), claim_id: 'not-a-number', confirm: 'a.test',
  });
  assert.equal(badId.status, 400);
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(id)?.status,
    'published',
  );

  // Wrong confirmation → 400, nothing written.
  const wrongConfirm = await post('/admin/content/claims/unpublish', {
    request_id: crypto.randomUUID(), claim_id: String(id), confirm: 'other.test',
  });
  assert.equal(wrongConfirm.status, 400);
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(id)?.status,
    'published',
  );
  assert.equal(auditRows(raw, 'claims.unpublish').length, 0);

  // A pending claim cannot be withdrawn (400) — moderation still owns it.
  const pendingAttempt = await post('/admin/content/claims/unpublish', {
    request_id: crypto.randomUUID(), claim_id: String(pending), confirm: 'b.test',
  });
  assert.equal(pendingAttempt.status, 400);
  assert.equal(
    raw.prepare('SELECT status FROM claims WHERE id = ?').get(pending)?.status,
    'pending',
  );

  // The real withdrawal.
  const requestId = crypto.randomUUID();
  const ok = await post('/admin/content/claims/unpublish', {
    request_id: requestId, claim_id: String(id), confirm: 'a.test',
  });
  assert.equal(ok.status, 303);
  assert.match(String(ok.headers.get('location')), /notice=claim_unpublished$/);
  assert.equal(raw.prepare('SELECT status FROM claims WHERE id = ?').get(id)?.status, 'withdrawn');
  const audit = auditRows(raw, 'claims.unpublish');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, requestId);
  assert.equal(requestRow(raw, requestId)?.action, 'claims.unpublish');

  // The public endpoint agrees immediately.
  const published = await app.request('/api/v1/claims/published', undefined, env);
  assert.deepEqual(await published.json(), {});
});

// ---------------------------------------------------------------------------
// 2. Owner mailbox handling
// ---------------------------------------------------------------------------

test('the mailbox page masks addresses and never shows token material', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  await addMailbox(raw, 'example.com', 'token-example');
  await addMailbox(raw, 'coolsite.io', 'token-coolsite', { notify: 0, verified: false });
  // A challenge and a recovery row feed the read-only timeline.
  raw
    .prepare(
      `INSERT INTO email_challenges (domain, challenge_hash, email_cipher, email_hash, expires_at, used_at, created_at)
       VALUES ('example.com', 'deadbeef', 'c', 'h', '2026-11-02T00:00:00.000Z', '2026-11-01T02:00:00.000Z', '2026-11-01T01:00:00.000Z')`,
    )
    .run();
  raw
    .prepare(
      `INSERT INTO owner_mailbox_recoveries (domain, email_hash, token_hash, expires_at, used_at, created_at)
       VALUES ('example.com', 'h', 'feedface', '2026-11-02T00:00:00.000Z', NULL, '2026-11-01T03:00:00.000Z')`,
    )
    .run();

  const board = await readOwnerBoard(db, {}, env.EMAIL_ENC_KEY);
  assert.equal(board.total, 2);
  const example = board.mailboxes.find(row => row.domain === 'example.com')!;
  assert.equal(example.email_masked, 'o***@example.com', 'the shared mask helper, not the plaintext');
  assert.equal(example.notify, true);
  assert.equal(example.has_manage_token, true);
  const coolsite = board.mailboxes.find(row => row.domain === 'coolsite.io')!;
  assert.equal(coolsite.notify, false);
  assert.equal(coolsite.verified_at, null);

  // Without the encryption key nothing is decrypted — still usable, just opaque.
  const keyless = await readOwnerBoard(db, {});
  assert.equal(keyless.mailboxes.find(row => row.domain === 'example.com')!.email_masked, '***');

  // The timeline is read-only and hash-free.
  assert.equal(board.history.length, 2);
  assert.deepEqual(board.history.map(row => row.kind).sort(), ['challenge', 'recovery']);

  const html = renderOwnerBoard(board).toString();
  assert.ok(html.includes('o***@example.com'));
  assert.ok(!html.includes('owner@example.com'), 'the plaintext address must not be rendered');
  assert.ok(!html.includes('deadbeef') && !html.includes('feedface'), 'hashes stay in D1');
  assert.ok(html.includes('action="/admin/content/owners/unbind"'));
  assert.ok(html.includes('action="/admin/content/owners/notify"'));
  assert.ok(!html.includes('&lt;form'), 'the console forms must not be escaped');
});

test('filtering and paging the mailbox board follow the audit-page pattern', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  for (let index = 0; index < 3; index++) await addMailbox(raw, `site${index}.test`, `token-${index}`);

  const all = await readOwnerBoard(db, {});
  assert.equal(all.total, 3);
  assert.equal(all.pages, 1);

  const filtered = await readOwnerBoard(db, { domain: 'site1' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.mailboxes[0]!.domain, 'site1.test');
  assert.equal(filtered.domain, 'site1');

  // An unusable page number clamps into range instead of erroring.
  const paged = await readOwnerBoard(db, { page: 99 });
  assert.equal(paged.page, 1);
  assert.equal(paged.mailboxes.length, 3);
});

test('unbinding requires the typed domain and kills the old token', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  await addMailbox(raw, 'example.com', 'owner-token');

  // The token works before the unbind.
  const before = await app.request('/api/v1/owners/email?domain=example.com', {
    headers: { authorization: 'Bearer owner-token' },
  }, env);
  assert.equal(before.status, 200);
  const beforeBody = (await before.json()) as { email_masked: string; verified: boolean };
  assert.equal(beforeBody.email_masked, 'o***@example.com');
  assert.equal(beforeBody.verified, true);

  // A wrong confirmation conflicts without touching anything.
  assert.deepEqual(
    await unbindOwnerEmail(db, {
      requestId: REQUEST, subject: OPERATOR, domain: 'example.com', confirm: 'other.com',
    }),
    { result: 'conflict' },
  );
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 1);
  assert.equal(auditRows(raw, 'owner.unbind').length, 0);

  // The real unbind: row gone, audit row with the request id.
  assert.deepEqual(
    await unbindOwnerEmail(db, {
      requestId: REQUEST, subject: OPERATOR, domain: 'example.com', confirm: 'Example.com',
    }),
    { result: 'applied' },
  );
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 0);
  const audit = auditRows(raw, 'owner.unbind');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, REQUEST);
  assert.equal(audit[0]!.target, 'owner:example.com');
  assert.equal(requestRow(raw, REQUEST)?.action, 'owner.unbind');
  // The audit row describes the binding, never its contents.
  const before_json = JSON.parse(audit[0]!.before_json!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(before_json).sort(), ['has_manage_token', 'notify', 'verified_at']);

  // The old token is dead: the owner has to walk the three gates again.
  const after = await app.request('/api/v1/owners/email?domain=example.com', {
    headers: { authorization: 'Bearer owner-token' },
  }, env);
  assert.equal(after.status, 401);
  const claimAttempt = await app.request('/api/v1/claims', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer owner-token' },
    body: JSON.stringify({ domain: 'example.com', statement: 'Still mine.' }),
  }, env);
  assert.equal(claimAttempt.status, 401);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM claims').get()?.n, 0);

  // A ghost domain conflicts and leaves no receipt behind it.
  assert.deepEqual(
    await unbindOwnerEmail(db, {
      requestId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      subject: OPERATOR, domain: 'ghost.test', confirm: 'ghost.test',
    }),
    { result: 'conflict' },
  );
  assert.equal(auditRows(raw, 'owner.unbind').length, 1);
});

test('the notify toggle changes only the notification flag', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  await addMailbox(raw, 'example.com', 'owner-token');
  const before = raw
    .prepare('SELECT notify, verified_at, manage_token_hash FROM owner_emails WHERE domain = ?')
    .get('example.com') as { notify: number; verified_at: string; manage_token_hash: string };

  // Invalid inputs conflict without a write.
  for (const bad of [
    { requestId: REQUEST, subject: OPERATOR, domain: 'ghost.test', notify: false },
    { requestId: REQUEST, subject: OPERATOR, domain: 'not a domain', notify: false },
    { requestId: REQUEST, subject: OPERATOR, domain: 'example.com', notify: '0' as unknown as boolean },
    { requestId: '', subject: OPERATOR, domain: 'example.com', notify: false },
  ]) {
    const result = await setOwnerNotify(db, bad);
    assert.equal(result.result, 'conflict');
  }
  assert.equal(auditRows(raw, 'owner.notify').length, 0);

  // The real toggle.
  assert.deepEqual(
    await setOwnerNotify(db, {
      requestId: REQUEST, subject: OPERATOR, domain: 'example.com', notify: false,
    }),
    { result: 'applied', changed: true },
  );
  const after = raw
    .prepare('SELECT notify, verified_at, manage_token_hash FROM owner_emails WHERE domain = ?')
    .get('example.com') as { notify: number; verified_at: string; manage_token_hash: string };
  assert.equal(after.notify, 0);
  // Only the flag moved: binding, verification and token are untouched.
  assert.equal(after.verified_at, before.verified_at);
  assert.equal(after.manage_token_hash, before.manage_token_hash);
  const audit = auditRows(raw, 'owner.notify');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.request_id, REQUEST);
  assert.deepEqual(JSON.parse(audit[0]!.before_json!), { notify: 1 });
  assert.deepEqual(JSON.parse(audit[0]!.after_json!), { notify: 0 });

  // Toggling to the same value is a no-op: request claimed, no audit row.
  assert.deepEqual(
    await setOwnerNotify(db, {
      requestId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      subject: OPERATOR, domain: 'example.com', notify: false,
    }),
    { result: 'applied', changed: false },
  );
  assert.equal(auditRows(raw, 'owner.notify').length, 1);
  assert.ok(requestRow(raw, 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'));

  // The owner's token still works across the toggle and sees the new state.
  const status = await app.request('/api/v1/owners/email?domain=example.com', {
    headers: { authorization: 'Bearer owner-token' },
  }, env);
  assert.equal(status.status, 200);
  const body = (await status.json()) as { notify: boolean; verified: boolean };
  assert.deepEqual(body, { domain: 'example.com', email_masked: 'o***@example.com', verified: true, notify: false });
});

test('the mailbox console refuses anonymous and cross-origin writes over HTTP', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  await addMailbox(raw, 'example.com', 'owner-token');

  const anonymousGet = await app.request(base + '/admin/content/owners', undefined, env);
  assert.equal(anonymousGet.status, 401);
  const anonymousPost = await app.request(base + '/admin/content/owners/unbind', {
    method: 'POST',
    headers: { Origin: base },
    body: form({
      request_id: crypto.randomUUID(), domain: 'example.com', confirm: 'example.com',
    }),
  }, env);
  assert.equal(anonymousPost.status, 401);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 1);

  const cookie = await login(app);
  const cross = await app.request(base + '/admin/content/owners/unbind', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example' },
    body: form({
      request_id: crypto.randomUUID(), domain: 'example.com', confirm: 'example.com',
    }),
  }, env);
  assert.equal(cross.status, 403);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 1);

  // Garbled notify value → 400, nothing written.
  const badNotify = await app.request(base + '/admin/content/owners/notify', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: crypto.randomUUID(), domain: 'example.com', notify: 'maybe' }),
  }, env);
  assert.equal(badNotify.status, 400);
  assert.equal(
    raw.prepare('SELECT notify FROM owner_emails WHERE domain = ?').get('example.com')?.notify,
    1,
  );

  // Wrong unbind confirmation → 400, binding intact.
  const badConfirm = await app.request(base + '/admin/content/owners/unbind', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({
      request_id: crypto.randomUUID(), domain: 'example.com', confirm: 'coolsite.io',
    }),
  }, env);
  assert.equal(badConfirm.status, 400);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 1);

  // The happy paths: notify first (binding survives), then the unbind.
  const requestId = crypto.randomUUID();
  const notifyOk = await app.request(base + '/admin/content/owners/notify', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: requestId, domain: 'example.com', notify: '0' }),
  }, env);
  assert.equal(notifyOk.status, 303);
  assert.match(String(notifyOk.headers.get('location')), /notice=owner_notify_updated$/);
  assert.equal(
    raw.prepare('SELECT notify FROM owner_emails WHERE domain = ?').get('example.com')?.notify,
    0,
  );
  assert.equal(auditRows(raw, 'owner.notify').length, 1);

  const unbindOk = await app.request(base + '/admin/content/owners/unbind', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({
      request_id: crypto.randomUUID(), domain: 'example.com', confirm: 'example.com',
    }),
  }, env);
  assert.equal(unbindOk.status, 303);
  assert.match(String(unbindOk.headers.get('location')), /notice=owner_unbound$/);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM owner_emails').get()?.n, 0);
  assert.equal(auditRows(raw, 'owner.unbind').length, 1);
  assert.equal(
    (await app.request('/api/v1/owners/email?domain=example.com', {
      headers: { authorization: 'Bearer owner-token' },
    }, env)).status,
    401,
  );

  // The rendered page confirms the red lines: masked only, no token material.
  const page = await app.request(base + '/admin/content/owners', { headers: { Cookie: cookie } }, env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('站主邮箱处置'));
  assert.ok(!html.includes('owner@example.com'));
  assert.ok(!html.includes('owner-token'));
});

test('moderation still publishes into the board the withdraw list reads', async () => {
  // The pending queue and the published list are one board: a claim moves
  // between them exactly once, through audited writes only.
  const { db, raw } = openSeededDb();
  const id = addClaim(raw, 'example.com', 'Approve me.', 'pending');
  assert.deepEqual(
    await moderateClaims(db, {
      requestId: REQUEST, subject: OPERATOR, claimIds: [id], decision: 'publish',
    }),
    { result: 'applied', changed: 1, skipped: 0 },
  );
  let board = await readContentBoard(db);
  assert.equal(board.pendingClaims.length, 0);
  assert.deepEqual(board.publishedClaims.map(claim => claim.id), [id]);

  const html = renderContentBoard(board).toString();
  assert.ok(html.includes('action="/admin/content/claims/unpublish"'));

  assert.deepEqual(
    await unpublishClaim(db, {
      requestId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      subject: OPERATOR, claimId: id, confirm: 'example.com',
    }),
    { result: 'applied', changed: 1 },
  );
  board = await readContentBoard(db);
  assert.deepEqual(board.publishedClaims, []);
});
