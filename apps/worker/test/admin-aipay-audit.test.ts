// test/admin-aipay-audit.test.ts — the two read-only additions of the console
// coverage audit (2026-12-01):
//   1. the AIPAY merchant verification block on the F settings page and its
//      on-demand endpoint `/admin/aipay-profiles` (three slot states: secret
//      missing / addresses match / addresses mismatch),
//   2. the standalone audit trail page `/admin/audit` (paging, filtering).
// Both are reads: neither may write a row anywhere, and neither may call the
// AIPAY API on a plain page load.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/index.ts';
import { openSeededDb } from './helpers.ts';

const base = 'https://afr.im';
const adminEnv = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  QUEUE_TOKEN: 'queue-token-value',
};

const MAIN_KEY = 'main-merchant-key';
const CHARITY_KEY = 'charity-merchant-key';
const MAIN_ADDRESS = '0xaaaa111122223333444455556666777788889999';
const CHARITY_POOL = '0x1122334455566677889900112233445566778899';
const PROMO_WALLET = '0x9999888877776666555544443333222211110000';

interface SlotEnv {
  AIPAY_API_KEY?: string;
  AIPAY_CHARITY_API_KEY?: string;
  AIPAY_PROMO_API_KEY?: string;
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: adminEnv.ADMIN_LOGIN_EMAIL, password: adminEnv.ADMIN_LOGIN_SECRET }),
  }, adminEnv);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

function get(app: ReturnType<typeof createApp>, cookie: string, path: string, env: object = adminEnv) {
  return app.request(base + path, { headers: { Cookie: cookie } }, env);
}

function form(body: Record<string, string>): URLSearchParams {
  return new URLSearchParams(body);
}

/** Save the two stored addresses the verification compares against. */
async function saveAddresses(app: ReturnType<typeof createApp>, cookie: string): Promise<void> {
  const response = await app.request(base + '/admin/settings', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({
      request_id: crypto.randomUUID(),
      beneficiary_name_1: '公益组织',
      beneficiary_website_1: 'https://example.org',
      beneficiary_direction_1: '开源教育',
      promo_wallet: PROMO_WALLET,
      charity_pool: CHARITY_POOL,
    }),
  }, adminEnv);
  assert.equal(response.status, 303);
}

/** A fetch that answers `/v1/merchants/me` per bearer key and records every
 * call, so a test can prove which slots were (and were not) requested. */
function merchantFetch(answers: Record<string, { shopName: string; recipientAddress: string } | null>) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    calls.push(`${auth} ${url}`);
    if (url !== 'https://api.aipay.im/v1/merchants/me') {
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    }
    const merchant = answers[auth.replace(/^Bearer /, '')];
    if (!merchant) return Response.json({ error: { code: 'unauthorized' } }, { status: 503 });
    return Response.json({ merchant });
  };
  return { calls, fetchImpl };
}

function rowCount(html: string): number {
  return (html.match(/scope="row"/g) ?? []).length;
}

// ---------------------------------------------------------------------------
// The F settings page block
// ---------------------------------------------------------------------------

test('the settings page lists the three AIPAY slots without calling AIPAY', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { ...adminEnv, AIPAY_API_KEY: MAIN_KEY, AIPAY_CHARITY_API_KEY: CHARITY_KEY };
  const { calls, fetchImpl } = merchantFetch({});
  const app = createApp({ db, fetchImpl });
  const cookie = await login(app);

  const response = await get(app, cookie, '/admin/settings', env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /AIPAY 商户核验/);
  assert.match(html, /主商户（Pro \/ 广告）/);
  assert.match(html, /公益商户（火把）/);
  assert.match(html, /推广商户/);
  // Configured slots wait for the button; the missing one is already final.
  assert.match(html, /未核验/);
  assert.match(html, /未配置 AIPAY_PROMO_API_KEY/);
  assert.match(html, /action="\/admin\/aipay-profiles"/);
  // A page load must never spend an AIPAY request.
  assert.deepEqual(calls, [], 'a plain settings page load must not call AIPAY');
});

test('the settings page keeps the block after a save and the nav carries the audit page', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);
  await saveAddresses(app, cookie);

  const html = await (await get(app, cookie, '/admin/settings')).text();
  assert.match(html, /AIPAY 商户核验/);
  assert.ok(html.includes(`value="${CHARITY_POOL}"`), 'the stored pool stays in the form');
  // The audit page is a seventh nav item — no domain name is displaced.
  assert.match(html, /href="\/admin\/audit"/);
  assert.match(html, />审计日志</);
  assert.match(html, /A 扫描队列/);
  assert.match(html, /F 设置/);
});

// ---------------------------------------------------------------------------
// /admin/aipay-profiles — the three slot states
// ---------------------------------------------------------------------------

test('the verification endpoint reports: secret missing, addresses matching, addresses mismatching', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  // --- state 1 + 2: main fetched, charity fetched and matching, promo has no secret
  const matching = merchantFetch({
    [MAIN_KEY]: { shopName: 'AFR 主商户', recipientAddress: MAIN_ADDRESS },
    [CHARITY_KEY]: { shopName: 'AFR 公益商户', recipientAddress: CHARITY_POOL.toLowerCase() },
  });
  const app = createApp({ db, fetchImpl: matching.fetchImpl });
  const cookie = await login(app);
  await saveAddresses(app, cookie);

  const response = await get(app, cookie, '/admin/aipay-profiles', {
    ...adminEnv, AIPAY_API_KEY: MAIN_KEY, AIPAY_CHARITY_API_KEY: CHARITY_KEY,
  });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /AIPAY 商户核验/);
  assert.match(html, /AFR 主商户/);
  assert.match(html, new RegExp(MAIN_ADDRESS));
  assert.match(html, /与已存设置一致/);
  assert.match(html, /未配置 AIPAY_PROMO_API_KEY/);
  assert.match(html, /核验为纯读操作/);
  assert.ok(!html.includes('wallet_mismatch 风险'), 'a matching pair must not warn');
  // Exactly two requests: the slot without a secret is never contacted.
  assert.equal(matching.calls.length, 2, 'the unconfigured promo slot must not be requested');
  assert.ok(matching.calls.every((call) => call.endsWith('https://api.aipay.im/v1/merchants/me')));
  assert.ok(!html.includes(MAIN_KEY) && !html.includes(CHARITY_KEY), 'keys stay server-side, never rendered');

  // --- state 3: the same merchant answers with a different address
  const mismatching = merchantFetch({
    [MAIN_KEY]: { shopName: 'AFR 主商户', recipientAddress: MAIN_ADDRESS },
    [CHARITY_KEY]: { shopName: 'AFR 公益商户', recipientAddress: '0xdeaf00000000000000000000000000000000beef' },
  });
  const other = createApp({ db, fetchImpl: mismatching.fetchImpl });
  const mismatchHtml = await (await get(other, cookie, '/admin/aipay-profiles', {
    ...adminEnv, AIPAY_API_KEY: MAIN_KEY, AIPAY_CHARITY_API_KEY: CHARITY_KEY,
  })).text();
  assert.match(mismatchHtml, /不一致 · wallet_mismatch 风险/);
  assert.match(mismatchHtml, /收款地址不一致/);
  assert.ok(mismatchHtml.includes('var(--danger)'), 'the mismatch is rendered in red');
  assert.match(mismatchHtml, /0xdeaf00000000000000000000000000000000beef/);
});

test('the verification endpoint degrades to 获取失败 when AIPAY cannot answer', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const failing: typeof fetch = async () => Response.json({ error: { code: 'boom' } }, { status: 503 });
  const app = createApp({ db, fetchImpl: failing });
  const cookie = await login(app);
  await saveAddresses(app, cookie);

  const html = await (await get(app, cookie, '/admin/aipay-profiles', {
    ...adminEnv, AIPAY_API_KEY: MAIN_KEY,
  })).text();
  assert.match(html, /获取失败 · 无法核验/);
  assert.match(html, /无法核验：/);
  assert.ok(!html.includes('wallet_mismatch 风险'), 'an unreachable AIPAY is not a mismatch');
  // The page still renders: a failed pull must never 500 the console.
  assert.ok(html.includes('AIPAY 商户核验'));
});

test('the verification endpoint is authenticated and refuses writes', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await login(app);

  assert.equal((await app.request(base + '/admin/aipay-profiles', undefined, adminEnv)).status, 401);

  const before = auditCounts(raw);
  const post = await app.request(base + '/admin/aipay-profiles', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: crypto.randomUUID() }),
  }, adminEnv);
  assert.equal(post.status, 404, 'the verification endpoint has no write path');
  assert.deepEqual(auditCounts(raw), before, 'a refused write must not touch the ledger');
});

// ---------------------------------------------------------------------------
// /admin/audit — the standalone trail
// ---------------------------------------------------------------------------

function insertAuditRows(raw: DatabaseSync, count: number): void {
  for (let index = 1; index <= count; index += 1) {
    const action = index % 2 === 1 ? 'settings.update' : 'reclassify';
    raw
      .prepare(
        `INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `req-${index}`,
        action,
        'local:operator@example.com',
        `site:d${index}.example`,
        JSON.stringify({ before: index }),
        JSON.stringify({ after: index + 1 }),
        `2026-12-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      );
  }
}

function auditCounts(raw: DatabaseSync): { audit: number; requests: number } {
  return {
    audit: raw.prepare('SELECT COUNT(*) AS n FROM admin_audit').get<{ n: number }>()?.n ?? 0,
    requests: raw.prepare('SELECT COUNT(*) AS n FROM admin_requests').get<{ n: number }>()?.n ?? 0,
  };
}

test('the audit page pages through the whole trail, 50 rows per page', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  insertAuditRows(raw, 55);
  const app = createApp({ db });
  const cookie = await login(app);

  const first = await (await get(app, cookie, '/admin/audit')).text();
  assert.match(first, /审计流水（append-only）/);
  assert.match(first, /请求号/);
  assert.match(first, />审计日志</);
  assert.match(first, /第 1 \/ 2 页 · 共 55 条/);
  assert.equal(rowCount(first), 50, 'page one carries fifty rows');
  assert.ok(first.includes('<th scope="row">55</th>'), 'newest first');
  assert.match(first, /<details><summary>展开<\/summary>/, 'the snapshots expand natively');
  assert.match(first, />下一页</);

  const second = await (await get(app, cookie, '/admin/audit?page=2')).text();
  assert.equal(rowCount(second), 5, 'page two carries the remaining five rows');
  assert.ok(second.includes('<th scope="row">5</th>'));
  assert.ok(second.includes('<th scope="row">1</th>'));
  assert.match(second, />上一页</);
  assert.ok(!second.includes('href="/admin/audit?page=3"'), 'no page beyond the last one');

  // An unusable page parameter lands on page one instead of an empty answer.
  const clamped = await (await get(app, cookie, '/admin/audit?page=abc')).text();
  assert.equal(rowCount(clamped), 50);
  const negative = await (await get(app, cookie, '/admin/audit?page=-9')).text();
  assert.equal(rowCount(negative), 50);
});

test('the audit page filters by action and by actor', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  insertAuditRows(raw, 110);
  const app = createApp({ db });
  const cookie = await login(app);

  const byAction = await (await get(app, cookie, '/admin/audit?action=settings.update')).text();
  assert.equal(rowCount(byAction), 50, 'fifty of the fifty-five settings rows fit page one');
  assert.match(byAction, /已筛选/);
  assert.match(byAction, /value="settings\.update"/, 'the filter echoes back into the form');
  assert.ok(byAction.includes('/admin/audit?action=settings.update&amp;page=2'), 'the pager keeps the filter');

  const byActor = await (await get(app, cookie, '/admin/audit?actor=operator')).text();
  assert.equal(rowCount(byActor), 50, 'the actor matches every row, so page one is full');

  const combined = await (await get(app, cookie, '/admin/audit?action=reclassify&actor=operator&page=2')).text();
  assert.equal(rowCount(combined), 5, 'the second page of the fifty-five reclassify rows');
  assert.ok(combined.includes('/admin/audit?action=reclassify&amp;actor=operator'), 'the pager keeps both filters');
  assert.match(combined, /value="reclassify"/);
  assert.match(combined, /value="operator"/);

  const none = await (await get(app, cookie, '/admin/audit?action=nothing.matches')).text();
  assert.match(none, /暂无记录/);
  assert.match(none, /共 0 条/);
});

test('the audit page is read-only and refuses POSTs', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  insertAuditRows(raw, 3);
  const app = createApp({ db });
  const cookie = await login(app);

  const before = auditCounts(raw);
  await get(app, cookie, '/admin/audit');
  await get(app, cookie, '/admin/audit?action=settings.update&actor=operator&page=2');
  assert.deepEqual(auditCounts(raw), before, 'reading the trail writes nothing');

  const post = await app.request(base + '/admin/audit', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: base },
    body: form({ request_id: crypto.randomUUID(), action: 'settings.update' }),
  }, adminEnv);
  assert.equal(post.status, 404, 'the audit page has no write path');
  assert.deepEqual(auditCounts(raw), before, 'a refused write must not touch the ledger');

  assert.equal((await app.request(base + '/admin/audit', undefined, adminEnv)).status, 401);
});
