// test/admin-p2-panels.test.ts — the read-only P2 panels of the admin
// console (coverage audit 2026-12-01, items #15/17/18/19/20/22):
//
//   #22 queue priority + submitter note (A domain)
//   #17 PV block (D domain)
//   #18 api key monthly quota column (C domain)
//   #19 ad day-event aggregation (C domain)
//   #20 torch per-order list (C domain)
//   #15 MCP observation from the KV rate-limiter counters (D domain)
//
// Every panel is read-only: the tests assert values and rendered markup only,
// never a write. 401 for anonymous requests is covered centrally in
// admin-console.test.ts (one guard in handleAdmin before any dispatch).

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { readAdminQueue } from '../src/admin-queue.ts';
import { readCommercialBoard, renderCommercialBoard } from '../src/admin-commercial.ts';
import { readMcpObservation, readMonitorBoard, renderMonitorBoard } from '../src/admin-monitor.ts';
import { readAdsBoard, renderAdsBoard } from '../src/ads.ts';
import { apiKeyUsagePeriods, API_KEY_MONTHLY_QUOTA_LIMITS, apiKeyUsageBucket } from '../src/api-key.ts';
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

// ---------------------------------------------------------------------------
// #22 — queue shows priority and the submitter note
// ---------------------------------------------------------------------------

test('#22: the queue board carries priority and submitter_note, the HTML masks the note', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  raw.prepare(
    `INSERT INTO submissions (domain, submitter_note, source, status, created_at, priority)
     VALUES ('note.test', ?, 'public', 'queued', '2026-12-01T00:00:00.000Z', 1)`,
  ).run('reach us at alice@example.com for the resend');

  const board = await readAdminQueue(db);
  const row = board.backlog.find(entry => entry.domain === 'note.test');
  assert.ok(row, 'the row is on the backlog board');
  assert.equal(row.priority, 1);
  assert.equal(row.submitter_note, 'reach us at alice@example.com for the resend');

  // Rendered: priority badge + the note with the mailbox masked.
  const app = createApp({ db });
  const cookie = await login(app);
  const html = await (await app.request(base + '/admin/', { headers: { Cookie: cookie } }, env)).text();
  assert.match(html, /优先 P1/);
  assert.match(html, /a\*\*\*@example\.com/);
  assert.doesNotMatch(html, /alice@example\.com/, 'the address never reaches the page verbatim');

  // The JSON projection hides the note from a reader-less payload too? No —
  // the JSON endpoint keeps it for the authenticated operator; the audit
  // snapshots stay note-free (asserted in admin-queue.test.ts).
});

// ---------------------------------------------------------------------------
// #17 — PV block on the monitor board
// ---------------------------------------------------------------------------

test('#17: the monitor board totals page_views and lists the top domains', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const today = new Date().toISOString().slice(0, 10);
  const insert = raw.prepare(
    'INSERT INTO page_views (domain, views, today_views, counted_on) VALUES (?, ?, ?, ?)',
  );
  insert.run('example.com', 120, 7, today);
  insert.run('coolsite.io', 45, 3, today);
  insert.run('stale.test', 99, 9, '2026-01-01'); // counted_on ≠ today → today PV ignores it

  const board = await readMonitorBoard(db, new Date(`${today}T12:00:00.000Z`));
  assert.equal(board.views.total, 264);
  assert.equal(board.views.today, 10, 'today only counts rows whose counted_on is today');
  assert.deepEqual(board.views.top.map(entry => entry.domain), ['example.com', 'stale.test', 'coolsite.io']);
  assert.equal(board.views.top[0]?.today, 7);

  const page = renderMonitorBoard(board).toString();
  assert.match(page, /访问量（PV）/);
  assert.match(page, /累计 PV/);
  assert.match(page, /264/);
  assert.match(page, /PV_DAILY_WRITE_CAP/);
});

// ---------------------------------------------------------------------------
// #18 — api key month usage / month limit column
// ---------------------------------------------------------------------------

test('#18: the key table reports month usage against the enforced monthly limit', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const keyHash = 'a'.repeat(64);
  raw.prepare(
    `INSERT INTO api_keys (key_hash, domain, tier, created_at, revoked_at, last_used_at)
     VALUES (?, 'example.com', 'free', '2026-11-11', NULL, NULL)`,
  ).run(keyHash);
  // Same bucket derivation the enforcement path uses.
  const bucket = apiKeyUsageBucket('example.com', keyHash);
  assert.equal(bucket, 'domain:example.com');
  const period = apiKeyUsagePeriods().month;
  raw.prepare(
    'INSERT INTO api_key_usage (key_hash, period, used, updated_at) VALUES (?, ?, 42, ?)',
  ).run(bucket, period, new Date().toISOString());

  const board = await readCommercialBoard(db);
  const row = board.apiKeys.find(entry => entry.key_hash === keyHash);
  assert.ok(row, 'the key is on the board');
  assert.equal(row.month_used, 42);
  // example.com has no live Pro / Data API entitlement in the seed → free.
  assert.equal(row.month_limit, API_KEY_MONTHLY_QUOTA_LIMITS.free);
  assert.equal(row.month_limit, 3000);

  const html = renderCommercialBoard(board).toString();
  assert.match(html, /本月已用 \/ 月限/);
  assert.match(html, /42 \/ 3000/);
});

// ---------------------------------------------------------------------------
// #19 — ad day-event aggregation
// ---------------------------------------------------------------------------

test('#19: the ad panel aggregates 14 UTC days of events and reports', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const today = new Date();
  const day = (offset: number) => new Date(today.getTime() - offset * 86400000).toISOString().slice(0, 10);
  raw.prepare('INSERT INTO ad_event_days (day, events) VALUES (?, 150)').run(day(0));
  raw.prepare('INSERT INTO ad_event_days (day, events) VALUES (?, 25)').run(day(2));
  raw.prepare(
    `INSERT INTO ad_reports (ad_id, domain, reason, detail, status, created_at)
     VALUES (1, 'example.com', 'spam', '', 'open', ?)`,
  ).run(`${day(0)}T10:00:00.000Z`);
  raw.prepare(
    `INSERT INTO ad_reports (ad_id, domain, reason, detail, status, created_at)
     VALUES (1, 'example.com', 'misleading', '', 'open', ?)`,
  ).run(`${day(3)}T11:00:00.000Z`);
  raw.prepare('UPDATE ads SET impressions = 300, clicks = 40 WHERE id = 1').run();

  const now = new Date(`${day(0)}T15:00:00.000Z`);
  const board = await readAdsBoard(db, now);
  assert.equal(board.dayEvents.length, 14, 'a zero-filled 14-day window');
  assert.deepEqual(board.dayEvents.map(entry => entry.day),
    Array.from({ length: 14 }, (_, i) => day(13 - i)));
  assert.equal(board.dayEvents[13]?.events, 150, 'today');
  assert.equal(board.dayEvents[11]?.events, 25, 'two days ago');
  assert.equal(board.dayEvents[0]?.events, 0, 'a quiet day reads 0, not missing');
  assert.equal(board.dayEvents[13]?.reports, 1);
  assert.equal(board.dayEvents[10]?.reports, 1, 'reports aggregate by created_at UTC day');
  assert.deepEqual(board.totals, { impressions: 300, clicks: 40 });

  const html = renderAdsBoard(board, false).toString();
  assert.match(html, /近 14 天曝光 \/ 点击 \/ 举报/);
  assert.match(html, /累计曝光/);
  assert.match(html, /ad_event_days 是曝光与点击共用的每日计数器/);
});

// ---------------------------------------------------------------------------
// #20 — torch per-order list
// ---------------------------------------------------------------------------

test('#20: the commercial board lists the newest torch orders with totals', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const today = new Date().toISOString().slice(0, 10);
  const insert = raw.prepare(
    `INSERT INTO torch_purchases (domain, binding_code, merchant_order_id, amount, asset, chain_key,
       status, tx_hash, paid_at, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'USDC', 'base', ?, ?, ?, 'webhook', ?, ?)`,
  );
  insert.run('example.com', 'code0001', 'torch-1', '12', 'paid', `0xdeadbeef${'0'.repeat(56)}`,
    `${today}T01:00:00.000Z`, `${today}T01:00:00.000Z`, `${today}T01:00:00.000Z`);
  insert.run('coolsite.io', 'code0002', 'torch-2', '7', 'paid', null,
    `${today}T02:00:00.000Z`, `${today}T02:00:00.000Z`, `${today}T02:00:00.000Z`);
  insert.run('neutral.net', 'code0003', 'torch-3', '5', 'pending', null, null,
    `${today}T03:00:00.000Z`, `${today}T03:00:00.000Z`);
  // An older paid order outside today, for the totals.
  insert.run('closed.org', 'code0004', 'torch-4', '3', 'paid', null, '2026-01-05T00:00:00.000Z',
    '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z');

  const board = await readCommercialBoard(db);
  assert.equal(board.torchOrders.length, 4);
  assert.deepEqual(board.torchOrders.map(row => row.id), [4, 3, 2, 1], 'newest first');
  assert.equal(board.torchOrders[1]?.domain, 'neutral.net');
  assert.equal(board.torchStats.total, 4);
  assert.equal(board.torchStats.paid, 3);
  assert.equal(board.torchStats.paidTotal, 22);
  assert.equal(board.torchStats.todayPaid, 2, 'paid_at inside the current UTC day');
  assert.ok(!JSON.stringify(board.torchOrders).includes('code0001'), 'binding codes never leave the board');

  const html = renderCommercialBoard(board).toString();
  assert.match(html, /火把逐笔订单（最近 20 笔）/);
  assert.match(html, /0xdeadbe…/, 'tx hash truncated to 8 chars');
  assert.match(html, /已支付总额/);
});

// ---------------------------------------------------------------------------
// #15 — MCP observation from the KV limiter counters
// ---------------------------------------------------------------------------

function fakeKv(entries: Record<string, string>): { list: (o: { prefix?: string; limit?: number }) => Promise<{ keys: { name: string }[] }>; get: (key: string) => Promise<string | null> } {
  return {
    async list(options) {
      const prefix = options.prefix ?? '';
      return { keys: Object.keys(entries).filter(name => name.startsWith(prefix)).map(name => ({ name })) };
    },
    async get(key) {
      return entries[key] ?? null;
    },
  };
}

test('#15: the MCP trace reads the limiter counters and degrades without KV', async () => {
  const bucket = Math.floor(Date.now() / 60000);
  const kv = fakeKv({
    [`mcp:1.1.1.1:${bucket}`]: '3',
    [`mcp:2.2.2.2:${bucket}`]: '4',
    [`mcp:1.1.1.1:${bucket - 1}`]: '2', // still alive (previous window)
    [`mcp:9.9.9.9:${bucket - 5}`]: '9', // expired window → ignored
    'subs:5.5.5.5:1': '99',             // another limiter's key → not matched
  });
  const observed = await readMcpObservation(kv);
  assert.equal(observed.bound, true);
  assert.equal(observed.activeIps, 2, 'distinct IPs in the live windows');
  assert.equal(observed.requests, 9, '3 + 4 + 2; expired and foreign keys excluded');
  assert.equal(observed.toolCount, 3);
  assert.equal(observed.rateLimit, 60);
  assert.ok(observed.windowStart?.endsWith('Z'));

  const unbound = await readMcpObservation(undefined);
  assert.equal(unbound.bound, false);
  assert.equal(unbound.requests, 0);

  const broken = await readMcpObservation({
    async list() { throw new Error('kv down'); },
    async get() { return null; },
  });
  assert.equal(broken.bound, true, 'a KV error still reports the binding');
  assert.equal(broken.requests, 0, 'and never throws');

  // The board renders the block either way.
  const { db, raw } = openSeededDb();
  const today = new Date().toISOString().slice(0, 10);
  raw.prepare('INSERT INTO ops_mcp_days (day, tool, calls, errors) VALUES (?, ?, ?, ?)')
    .run(today, 'site_rating', 7, 1);
  raw.prepare('INSERT INTO ops_mcp_days (day, tool, calls, errors) VALUES (?, ?, ?, ?)')
    .run(today, 'tool_other', 2, 0);
  const board = await readMonitorBoard(db, new Date(), kv);
  const page = renderMonitorBoard(board).toString();
  assert.match(page, /MCP 调用/);
  assert.match(page, /近 1–2 分钟请求/);
  // The daily counters replaced the "no history yet" note (audit P2-15).
  assert.match(page, /今日调用/);
  assert.match(page, /近 14 日调用/);
  assert.match(page, /ops_mcp_days/);
  assert.doesNotMatch(page, /留待下批/);
  const todayRow = board.mcpDays[0];
  assert.equal(board.mcpDays.length, 14, 'the window is zero-filled, newest first');
  assert.equal(todayRow?.day, today);
  assert.equal(todayRow?.calls, 9, 'summed over tools');
  assert.equal(todayRow?.errors, 1);
  assert.equal(board.mcpToolsToday.length, 2);
  assert.equal(board.mcpToolsToday[0]?.tool, 'site_rating');
  assert.equal(board.mcpToolsToday[0]?.calls, 7);
});
