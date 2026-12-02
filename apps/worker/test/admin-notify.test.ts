// test/admin-notify.test.ts — the mail & notification observability sub-page
// (coverage audit P1-6, domain D).
//
// The page is read-only, so the checks are about what it must and must not
// show: the quota numbers exactly as mail-quota.ts defines them, the outbox
// with a status filter and the audit-style pager, a masked recipient (the
// plaintext address must never reach the HTML), the delivery success rate and
// the inbound counters — including the case where `inbound_mail` does not
// exist in this database.

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/index.ts';
import { encryptEmail } from '../src/email.ts';
import { DEFAULT_MAIL_QUOTA_LIMITS } from '../src/mail-quota.ts';
import { describeMailChannels, readNotifyBoard, renderNotifyBoard } from '../src/admin-notify.ts';
import { openSeededDb } from './helpers.ts';

const base = 'https://afr.im';
const EMAIL_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  EMAIL_ENC_KEY: EMAIL_KEY,
};
const NOW = new Date('2026-12-01T10:00:00.000Z');
const TODAY = '2026-12-01';
const PLAINTEXT = 'owner@example.com';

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
  db: ReturnType<typeof openSeededDb>['db'];
  raw: ReturnType<typeof openSeededDb>['raw'];
}

async function fixture(t: TestContext, options: { inbound?: boolean } = {}): Promise<Fixture> {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  const { cipher, hash } = await encryptEmail(PLAINTEXT, EMAIL_KEY);
  raw
    .prepare(
      `INSERT INTO owner_emails
         (domain, email_cipher, email_hash, verified_at, created_at, updated_at)
       VALUES ('example.com', ?, ?, '2026-11-01T00:00:00.000Z', '2026-11-01', '2026-11-01')`,
    )
    .run(cipher, hash);

  const outbox = [
    // (domain, event_type, status, attempts, last_error, created_at, sent_at)
    ['example.com', 'score_change', 'sent', 1, null, `${TODAY}T09:00:00.000Z`, `${TODAY}T09:00:01.000Z`],
    ['example.com', 'added', 'failed', 5, 'provider rejected', `${TODAY}T08:00:00.000Z`, null],
    ['coolsite.io', 'score_change', 'pending', 2, 'temporarily unavailable', `${TODAY}T07:00:00.000Z`, null],
  ] as const;
  for (const row of outbox) {
    raw
      .prepare(
        `INSERT INTO notify_outbox
           (domain, event_key, event_type, status, attempts, last_error, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row[0], `${row[0]}|${row[1]}|${row[6]}`, row[1], row[2], row[3], row[4], row[5], row[6]);
  }

  // The natural-day counters behind the two daily budgets.
  raw.prepare('INSERT INTO mail_quota (day, scope, key, count, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(TODAY, 'global', 'all', 7, `${TODAY}T09:00:00.000Z`);
  raw.prepare('INSERT INTO mail_quota (day, scope, key, count, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(TODAY, 'domain', 'example.com', DEFAULT_MAIL_QUOTA_LIMITS.perDomainDaily, `${TODAY}T09:00:00.000Z`);
  raw.prepare('INSERT INTO mail_quota (day, scope, key, count, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(TODAY, 'domain', 'coolsite.io', 1, `${TODAY}T08:00:00.000Z`);
  // Yesterday's row must not leak into today's numbers.
  raw.prepare('INSERT INTO mail_quota (day, scope, key, count, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('2026-11-30', 'global', 'all', 50, '2026-11-30T23:00:00.000Z');

  if (options.inbound !== false) {
    // The mail worker's table (same D1 database, different schema file).
    raw.exec(`CREATE TABLE IF NOT EXISTS inbound_mail (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT, body TEXT, links TEXT, headers TEXT, message_id TEXT,
      received_at TEXT NOT NULL, processed_at TEXT, processed_note TEXT)`);
    raw.prepare('INSERT INTO inbound_mail (sender, recipient, received_at) VALUES (?, ?, ?)')
      .run('owner@coolsite.io', 'verify@afr.im', `${TODAY}T09:30:00.000Z`);
    raw.prepare('INSERT INTO inbound_mail (sender, recipient, received_at) VALUES (?, ?, ?)')
      .run('other@dev.io', 'verify@afr.im', '2026-11-01T00:00:00.000Z');
  }

  return { db, raw };
}

test('the board reports the quota, the delivery rate and the outbox page', async (t) => {
  const { db } = await fixture(t);
  const board = await readNotifyBoard(db, {}, EMAIL_KEY, NOW);

  // Quota: today only, with the real mail-quota.ts limits.
  assert.equal(board.quota.day, TODAY);
  assert.equal(board.quota.globalUsed, 7);
  assert.equal(board.quota.globalLimit, 50);
  assert.equal(board.quota.domainLimit, 3);
  assert.deepEqual(
    board.quota.domains.map(row => [row.key, row.count]),
    [['example.com', 3], ['coolsite.io', 1]],
  );
  assert.equal(board.quota.atLimit, 1, 'example.com sits exactly on the per-domain budget');

  // Delivery: sent 1 / failed 1 / pending 1 → 50% success over attempts.
  assert.equal(board.delivery.sent, 1);
  assert.equal(board.delivery.failed, 1);
  assert.equal(board.delivery.pending, 1);
  assert.equal(board.delivery.successRate, 0.5);
  assert.equal(board.delivery.createdToday, 3);

  // Outbox: newest first (id DESC), recipient masked, error kept.
  assert.equal(board.total, 3);
  assert.equal(board.page, 1);
  assert.equal(board.pages, 1);
  assert.deepEqual(
    board.outbox.map(row => row.domain),
    ['coolsite.io', 'example.com', 'example.com'],
  );
  // coolsite.io has no mailbox binding → no recipient at all.
  assert.equal(board.outbox[0]!.recipient_masked, '—');
  assert.equal(board.outbox[1]!.status, 'failed');
  assert.equal(board.outbox[1]!.recipient_masked, 'o***@example.com');
  assert.equal(board.outbox[1]!.last_error, 'provider rejected');
  assert.equal(board.outbox[2]!.sent_at, `${TODAY}T09:00:01.000Z`);
  assert.ok(!board.outbox.some(row => row.recipient_masked.includes(PLAINTEXT)));

  // Inbound: two rows, one inside the 24 h window.
  assert.deepEqual(board.inbound, { total: 2, last24h: 1, lastAt: `${TODAY}T09:30:00.000Z` });
});

test('the status filter and the pager behave like the audit page', async (t) => {
  const { db, raw } = await fixture(t);
  for (let i = 0; i < 60; i++) {
    raw
      .prepare(
        `INSERT INTO notify_outbox (domain, event_key, event_type, status, attempts, created_at)
         VALUES ('bulk.dev', ?, 'score_change', 'pending', 0, ?)`,
      )
      .run(`bulk.dev|${i}`, `${TODAY}T09:00:00.000Z`);
  }

  const all = await readNotifyBoard(db, {}, EMAIL_KEY, NOW);
  assert.equal(all.total, 63);
  assert.equal(all.pages, 2);
  assert.equal(all.outbox.length, 50);
  assert.equal(all.page, 1);
  // A page beyond the end is clamped, not empty.
  const beyond = await readNotifyBoard(db, { page: 99 }, EMAIL_KEY, NOW);
  assert.equal(beyond.page, 2);
  assert.equal(beyond.outbox.length, 13);

  const failed = await readNotifyBoard(db, { status: 'failed' }, EMAIL_KEY, NOW);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.total, 1);
  assert.equal(failed.outbox[0]!.last_error, 'provider rejected');

  // An unknown status is ignored rather than injected into the SQL.
  const bogus = await readNotifyBoard(db, { status: "failed' OR 1=1 --" }, EMAIL_KEY, NOW);
  assert.equal(bogus.status, '');
  assert.equal(bogus.total, 63);
});

test('a database without inbound_mail degrades instead of breaking', async (t) => {
  const { db } = await fixture(t, { inbound: false });
  const board = await readNotifyBoard(db, {}, EMAIL_KEY, NOW);
  assert.equal(board.inbound, null);
});

test('a missing encryption key shows *** and never a plaintext address', async (t) => {
  const { db } = await fixture(t);
  const board = await readNotifyBoard(db, {}, undefined, NOW);
  // The mailbox row exists but there is no key to decrypt it with.
  assert.equal(board.outbox[1]!.recipient_masked, '***');
});

test('the console page renders masked data and links from the monitoring board', async (t) => {
  const { db } = await fixture(t);
  const app = createApp({ db });
  const cookie = await login(app);

  const page = await app.request(base + '/admin/monitor/notify', { headers: { Cookie: cookie } }, env);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /邮件与通知投递/);
  assert.match(html, /通道配置/);
  assert.match(html, /今日邮件配额/);
  assert.match(html, /o\*\*\*@example\.com/);
  assert.ok(!html.includes(PLAINTEXT), 'the plaintext mailbox must never reach the page');
  assert.match(html, /provider rejected/);
  assert.match(html, /50\.00%/);
  assert.match(html, /action="\/admin\/monitor\/notify"/);
  assert.match(html, /第 1 \/ 1 页/);

  const filtered = await app.request(base + '/admin/monitor/notify?status=sent', {
    headers: { Cookie: cookie },
  }, env);
  assert.equal(filtered.status, 200);
  const filteredHtml = await filtered.text();
  assert.ok(!filteredHtml.includes('provider rejected'), 'the filter hides the other rows');

  // The monitoring board links here.
  const monitor = await app.request(base + '/admin/monitor', { headers: { Cookie: cookie } }, env);
  assert.match(await monitor.text(), /href="\/admin\/monitor\/notify"/);

  // Anonymous callers get nothing (the board itself only serves the login form).
  const anonymous = await app.request(base + '/admin/monitor/notify', undefined, env);
  assert.equal(anonymous.status, 401);
});

test('the sub-page never writes: no audit row, no request id', async (t) => {
  const { db, raw } = await fixture(t);
  const app = createApp({ db });
  const cookie = await login(app);
  await app.request(base + '/admin/monitor/notify', { headers: { Cookie: cookie } }, env);
  await app.request(base + '/admin/monitor/notify?status=failed&page=2', { headers: { Cookie: cookie } }, env);
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM admin_audit').get() as { n: number }).n, 0);
  assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM admin_requests').get() as { n: number }).n, 0);
});

test('the channel block reports presence and never a secret value', async (t) => {
  const { db } = await fixture(t);
  const board = await readNotifyBoard(db, {}, EMAIL_KEY, NOW);
  const secrets = {
    RESEND_API_KEY: 're_live_SUPERSECRET_0001',
    SMTP_USERNAME: 'smtp-user@example.com',
    SMTP_PASSWORD: 'p@ssw0rd-SECRET-value',
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '465',
    SMTP_SECURITY: 'ssl',
    SMTP_FROM: 'outbound@example.com',
    EMAIL_FROM: 'news@example.com',
  };

  const channels = describeMailChannels(secrets);
  const html = renderNotifyBoard(board, channels).toString();
  assert.match(html, /通道配置/);
  // The non-secret configuration is shown, so an operator can diagnose it.
  assert.match(html, /smtp\.example\.com/);
  assert.match(html, /outbound@example\.com/);
  assert.match(html, /news@example\.com/);
  assert.match(html, /端口：465/);
  // Credentials are reported as presence only.
  assert.match(html, /RESEND_API_KEY：已配置/);
  assert.match(html, /SMTP_USERNAME：已配置/);
  assert.match(html, /SMTP_PASSWORD：已配置/);
  for (const value of [secrets.RESEND_API_KEY, secrets.SMTP_USERNAME, secrets.SMTP_PASSWORD]) {
    assert.ok(!html.includes(value), `the page must not contain ${value}`);
  }
  assert.ok(!JSON.stringify(channels).includes('SUPERSECRET'), 'the projection carries no key either');

  // Nothing configured at all reads as 未配置, still without any value.
  const empty = describeMailChannels({});
  assert.equal(empty.resend.configured, false);
  assert.equal(empty.smtp.status, 'missing');
  const emptyHtml = renderNotifyBoard(board, empty).toString();
  assert.match(emptyHtml, /RESEND_API_KEY：未配置/);
  assert.match(emptyHtml, /SMTP_PASSWORD：未配置/);
});
