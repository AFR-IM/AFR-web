// test/admin-config.test.ts — the /admin/config status panel of the
// administrator console: an env-only, read-only projection of the Worker's
// runtime configuration.
//
// What this pins down:
//   * secrets are reported by presence only — every fake secret value must be
//     absent from the HTML while its row says 已配置;
//   * non-secret variables are shown with their values;
//   * the three risk alerts (Turnstile fail-open, the queue callback's 501,
//     the disabled daily AIPAY reconcile) fire exactly when their condition
//     holds, and the mail-worker TRUSTED_SENDER_DOMAINS note is unconditional;
//   * rendering never mutates the env: a frozen object renders fine and the
//     page carries no form (no write surface at all).

import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import {
  CONFIG_SECRET_KEYS,
  CONFIG_VALUE_KEYS,
  renderConfigPage,
} from '../src/admin-config.ts';
import { invalidateAipayConfigCache, saveAipayCredentials } from '../src/aipay-config.ts';
import type { D1Like, D1StatementLike, SqlParam } from '../src/db.ts';
import worker, { createApp, type WorkerEnv } from '../src/index.ts';
import { openSeededDb } from './helpers.ts';

/** Occurrences of `needle` in `haystack`. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test('a fully configured env shows every value and never a secret value', () => {
  // One distinctive fake value per secret: none of them may reach the HTML.
  const secrets = Object.fromEntries(
    CONFIG_SECRET_KEYS.map(key => [key, `sekret-${key.toLowerCase()}`]),
  );
  const values: Record<string, string> = {
    AIPAY_RECONCILE_ENABLED: 'true',
    PUBLIC_SITE_URL: 'https://afr.example',
    BUILD_FACTS_URL: 'https://facts.example/daily.json',
    SMTP_HOST: 'smtp.example.test',
    SMTP_PORT: '2525',
    SMTP_SECURITY: 'starttls',
    SMTP_FROM: 'bounce@example.test',
    EMAIL_FROM: 'notify@example.test',
    SMTP_REPLY_TO: 'support@example.test',
    ADS_SALES_OPEN: 'true',
    PAID_SALES_OPEN: 'false',
    ADMIN_LOGIN_EMAIL: 'ops@example.test',
    ADMIN_ACCESS_ISSUER: 'https://team.example.cloudflareaccess.com',
    ADMIN_ACCESS_AUD: 'aud-afr-admin-1',
    ADMIN_ACCESS_READERS: 'reader-one@example.test,reader-two@example.test',
    ADMIN_ACCESS_OPERATORS: 'operator@example.test',
  };

  assert.equal(CONFIG_SECRET_KEYS.length, 15);
  assert.equal(CONFIG_VALUE_KEYS.length, 16);

  const html = renderConfigPage({ ...secrets, ...values, KV: { mock: true } }).toString();

  // Structure: the section nav plus one panel per group.
  assert.ok(html.includes('<nav aria-label="管理后台分区">'));
  for (const title of ['安全与登录', '队列与派发', '邮件通道', 'AIPAY', '站点与开关']) {
    assert.ok(html.includes(title), title);
  }
  assert.ok(html.includes('已绑定'), 'the KV binding is reported by presence');

  // Every non-secret row and value is rendered…
  for (const key of CONFIG_VALUE_KEYS) {
    assert.ok(html.includes(`<code>${key}</code>`), `${key} row missing`);
  }
  for (const [key, value] of Object.entries(values)) {
    assert.ok(html.includes(value), `${key} value missing`);
  }

  // …and every secret only by presence: the key name and the status are
  // there, the fake value is not.
  for (const key of CONFIG_SECRET_KEYS) {
    const fake = secrets[key]!;
    assert.ok(html.includes(`<code>${key}</code>`), `${key} row missing`);
    assert.ok(!html.includes(fake), `${key} leaked its value`);
  }
  assert.equal(count(html, '已配置'), CONFIG_SECRET_KEYS.length);

  // Nothing is missing, so no risk alert fires.
  assert.ok(!html.includes('未配置'));
  assert.ok(!html.includes('未设置'));
  assert.ok(!html.includes('未绑定'));
  assert.ok(!html.includes('TURNSTILE_SECRET 未配置'));
  assert.ok(!html.includes('QUEUE_TOKEN 未配置'));
  assert.ok(!html.includes('每日 AIPAY 对账未开启'));

  // The cross-worker note is unconditional.
  assert.ok(html.includes('TRUSTED_SENDER_DOMAINS'));
  assert.ok(html.includes('apps/mail-worker/wrangler.toml'));
});

test('an unconfigured env reports 未配置 and raises every risk alert', () => {
  const html = renderConfigPage({}).toString();

  // One 未配置 row per secret (plus the two alerts that quote the name)…
  assert.ok(count(html, '未配置') >= CONFIG_SECRET_KEYS.length);
  // …one 未设置 row per non-secret value…
  assert.ok(count(html, '未设置') >= CONFIG_VALUE_KEYS.length);
  assert.ok(html.includes('未绑定'));

  // Turnstile: the human check is fail-open without the secret.
  assert.ok(html.includes('TURNSTILE_SECRET 未配置'));
  assert.ok(html.includes('fail-open'));

  // The queue callback answers 501 without QUEUE_TOKEN.
  assert.ok(html.includes('QUEUE_TOKEN 未配置'));
  assert.ok(html.includes('501'));

  // The daily AIPAY reconcile is off without the flag.
  assert.ok(html.includes("AIPAY_RECONCILE_ENABLED 非 'true'"));
  assert.ok(html.includes('每日 AIPAY 对账未开启'));

  // The cross-worker note stays.
  assert.ok(html.includes('TRUSTED_SENDER_DOMAINS'));
  assert.ok(html.includes('apps/mail-worker/wrangler.toml'));
});

test('the reconcile alert follows the flag alone', () => {
  const on = renderConfigPage({ AIPAY_RECONCILE_ENABLED: 'true' }).toString();
  assert.ok(!on.includes('每日 AIPAY 对账未开启'));

  for (const flag of ['1', 'false', 'TRUE', '']) {
    const off = renderConfigPage({ AIPAY_RECONCILE_ENABLED: flag }).toString();
    assert.ok(off.includes('每日 AIPAY 对账未开启'), flag);
  }
});

test('rendering is a read-only projection of a frozen env', () => {
  const env = Object.freeze({
    TURNSTILE_SECRET: 'sekret-turnstile',
    QUEUE_TOKEN: 'sekret-queue',
    AIPAY_RECONCILE_ENABLED: 'true',
    SMTP_HOST: 'smtp.example.test',
    KV: Object.freeze({}),
  });

  const html = renderConfigPage(env).toString();
  assert.ok(html.length > 0);
  assert.ok(!html.includes('sekret-turnstile'));
  assert.ok(!html.includes('sekret-queue'));
  assert.ok(!html.includes('<form'), 'the status page has no write surface');
});

test('the config page marks D1-saved credentials by presence, never by value', () => {
  // Saved + encryption ready: the row reports 已配置 with the 后台已保存
  // marker, and no value (env or D1) ever reaches the HTML.
  const html = renderConfigPage(
    { AIPAY_API_KEY: 'sekret-env-main', EMAIL_ENC_KEY: 'sekret-enc' },
    ['apiKey', 'baseUrl'],
  ).toString();
  assert.ok(html.includes('后台已保存'), 'the D1 marker is shown');
  assert.ok(!html.includes('sekret-env-main'));
  assert.ok(!html.includes('sekret-enc'));

  // Fail-closed without EMAIL_ENC_KEY: the saved value is not in effect.
  const off = renderConfigPage({}, ['apiKey']).toString();
  assert.ok(off.includes('后台已保存（状态见子页）'));
  assert.ok(off.includes('未配置 · 后台已保存（状态见子页）'), 'the overview never claims an enabled status');

  // P1-c: even WITH EMAIL_ENC_KEY the env-only overview never concludes
  // 已配置 for a saved row — it cannot verify the ciphertext (a damaged
  // row with a key present and no deployment fallback used to surface as a
  // false "已配置"). The marker points at the sub-page that owns the state.
  const unverified = renderConfigPage({ EMAIL_ENC_KEY: 'sekret-enc' }, ['apiKey']).toString();
  assert.ok(unverified.includes('未配置 · 后台已保存（状态见子页）'));
  assert.equal(count(unverified, '已配置 · 后台已保存'), 0, 'no saved row may carry a 已配置 conclusion');

  // The entry link to the credential sub-page.
  assert.ok(html.includes('href="/admin/config/aipay"'));
});

// ---------------------------------------------------------------------------
// The credential sub-page over HTTP (Batch 4, P0)
// ---------------------------------------------------------------------------

const origin = 'https://afr.im';
const loginEnv = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  EMAIL_ENC_KEY: 'http-test-enc-key-0123456789',
};
const MAIN_KEY_PLAINTEXT = 'd1-http-main-key';

// The credential cache and its warn-once set are module-global.
beforeEach(() => invalidateAipayConfigCache());

async function consoleLogin(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(origin + '/admin/login', {
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ email: loginEnv.ADMIN_LOGIN_EMAIL, password: loginEnv.ADMIN_LOGIN_SECRET }),
  }, loginEnv);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

test('the credential sub-page renders sources and forms but never a value', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const app = createApp({ db });
  const cookie = await consoleLogin(app);

  const response = await app.request(origin + '/admin/config/aipay', { headers: { Cookie: cookie } }, loginEnv);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('保存 AIPAY 凭证'));
  assert.ok(html.includes('action="/admin/config/aipay"'));
  assert.ok(html.includes('action="/admin/config/aipay/clear"'));
  assert.ok(html.includes('验证并保存'));
  assert.ok(html.includes('留空 = 不修改'));
  assert.ok(html.includes('清除已保存凭证（回退部署环境配置）'));
  assert.ok(html.includes('立即核验收款地址'));
  assert.ok(html.includes('最多 1 分钟全网生效'));
  // P2-b: the clear copy is honest about the isolate cache — no promise of
  // an immediate fallback / immediate effect.
  assert.ok(!html.includes('立即回退'), 'the clear copy must not promise an immediate fallback');
  assert.ok(!html.includes('立即生效'), 'no immediate-effect promise anywhere on the page');
  assert.ok(html.includes('最长 60 秒内可能仍用旧凭证'));
  assert.ok(html.includes('需立即停用请到 AIPAY 侧轮换 Key'));
  assert.ok(html.includes('验签失败'), 'the webhook-secret consequence is stated honestly');
  assert.ok(html.includes('AIPAY 侧只需 API Key，无需商户 ID'));
  // Never a secret: neither the login secret nor any configured source.
  assert.ok(!html.includes(loginEnv.ADMIN_LOGIN_SECRET));
  assert.ok(!html.includes('D1 已保存'), 'nothing is saved yet');
  assert.ok(!html.includes('部署环境 secret（兜底）'), 'no AIPAY binding is set in this env');
  assert.ok(html.includes('未配置'));
  // Password inputs never carry a stored value.
  assert.ok(!html.includes(`value="${MAIN_KEY_PLAINTEXT}"`));

  // The config status page links to the sub-page.
  const config = await app.request(origin + '/admin/config', { headers: { Cookie: cookie } }, loginEnv);
  assert.equal(config.status, 200);
  const configHtml = await config.text();
  assert.ok(configHtml.includes('href="/admin/config/aipay"'));

  // Anonymous: 401, no page at all.
  const anonymous = await app.request(origin + '/admin/config/aipay', undefined, loginEnv);
  assert.equal(anonymous.status, 401);
});

test('saving over HTTP: origin gate, request id, verification, replay, no plaintext', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  let profileOk = true;
  const fetchImpl: typeof fetch = async () => (profileOk
    ? Response.json({ merchant: { shopName: 'HTTP Shop', recipientAddress: `0x${'b'.repeat(40)}` } })
    : Response.json({ error: { code: 'unauthorized' } }, { status: 401 }));
  const app = createApp({ db, fetchImpl });
  const cookie = await consoleLogin(app);
  const post = (path: string, fields: Record<string, string>, env: Record<string, unknown> = loginEnv) =>
    app.request(origin + path, {
      method: 'POST',
      headers: {
        Cookie: cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields),
    }, env);

  // Cross-origin write: refused before anything else (403).
  const cross = await app.request(origin + '/admin/config/aipay', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), api_key: 'x-key' }),
  }, loginEnv);
  assert.equal(cross.status, 403);

  // Missing request id: the console's error page, nothing touched.
  const noId = await post('/admin/config/aipay', { api_key: 'x-key' });
  assert.equal(noId.status, 400);
  assert.match(await noId.text(), /缺少请求编号/);

  // Verification failure: AIPAY rejects the key → 400, no row, no claim,
  // and the reason never carries the submitted key.
  profileOk = false;
  const badId = crypto.randomUUID();
  const bad = await post('/admin/config/aipay', { request_id: badId, api_key: 'rejected-http-key' });
  assert.equal(bad.status, 400);
  const badText = await bad.text();
  assert.match(badText, /校验失败/);
  assert.ok(!badText.includes('rejected-http-key'));
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_settings').get() as { n: number }).n), 0,
  );
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_requests WHERE request_id = ?').get(badId) as { n: number }).n),
    0,
  );

  // Success: 303 + notice, the row holds ciphertext only, the audit row
  // names the fields, and the request id is claimed exactly once.
  profileOk = true;
  const okId = crypto.randomUUID();
  const ok = await post('/admin/config/aipay', { request_id: okId, api_key: MAIN_KEY_PLAINTEXT });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/admin/config/aipay?notice=aipay_config_saved');
  const stored = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get('aipay.credentials') as { value_json: string };
  assert.ok(!stored.value_json.includes(MAIN_KEY_PLAINTEXT), 'the row is ciphertext');
  const audit = raw
    .prepare('SELECT after_json FROM admin_audit WHERE target = ?')
    .all('settings:aipay.credentials') as unknown as { after_json: string | null }[];
  assert.equal(audit.length, 1);
  assert.ok(String(audit[0]!.after_json).includes('apiKey'), 'the audit names the field');
  assert.ok(!String(audit[0]!.after_json).includes(MAIN_KEY_PLAINTEXT), 'no plaintext in the audit');
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_requests WHERE request_id = ?').get(okId) as { n: number }).n),
    1,
  );

  // Replay of the same request id: 303 replayed, ledger untouched.
  const replay = await post('/admin/config/aipay', { request_id: okId, api_key: MAIN_KEY_PLAINTEXT });
  assert.equal(replay.status, 303);
  assert.equal(replay.headers.get('location'), '/admin/config/aipay?notice=replayed');
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_audit WHERE target = ?').get('settings:aipay.credentials') as { n: number }).n),
    1,
  );
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_requests').get() as { n: number }).n),
    1,
  );

  // The pages report the saved source without ever echoing the value.
  const page = await app.request(origin + '/admin/config/aipay', { headers: { Cookie: cookie } }, loginEnv);
  const pageText = await page.text();
  assert.ok(pageText.includes('D1 已保存并生效（优先）'));
  assert.ok(!pageText.includes(MAIN_KEY_PLAINTEXT));
  const config = await app.request(origin + '/admin/config', { headers: { Cookie: cookie } }, loginEnv);
  const configText = await config.text();
  assert.ok(configText.includes('后台已保存'));
  assert.ok(!configText.includes(MAIN_KEY_PLAINTEXT));

  // The live verification block (?verify=1) pulls through the same mock.
  const verify = await app.request(origin + '/admin/config/aipay?verify=1', { headers: { Cookie: cookie } }, loginEnv);
  assert.equal(verify.status, 200);
  const verifyText = await verify.text();
  assert.ok(verifyText.includes('三个 AIPAY 商户槽位'));
  assert.ok(verifyText.includes('核验时间'));
  assert.ok(!verifyText.includes(MAIN_KEY_PLAINTEXT));
});

test('clearing reverts to the deployment secrets; a missing EMAIL_ENC_KEY refuses writes', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const fetchImpl: typeof fetch = async () =>
    Response.json({ merchant: { shopName: 'HTTP Shop', recipientAddress: `0x${'b'.repeat(40)}` } });
  const app = createApp({ db, fetchImpl });
  const cookie = await consoleLogin(app);
  const post = (path: string, fields: Record<string, string>, env: Record<string, unknown> = loginEnv) =>
    app.request(origin + path, {
      method: 'POST',
      headers: {
        Cookie: cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields),
    }, env);

  // Save first, so the clear has something to clear.
  const saved = await post('/admin/config/aipay', {
    request_id: crypto.randomUUID(), api_key: 'd1-http-clear-key', webhook_secret: 'd1-http-clear-wh',
  });
  assert.equal(saved.status, 303);
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_settings').get() as { n: number }).n),
    1,
  );

  // The clear form is an independent request id, audit row and 303.
  const clearId = crypto.randomUUID();
  const cleared = await post('/admin/config/aipay/clear', { request_id: clearId });
  assert.equal(cleared.status, 303);
  assert.equal(cleared.headers.get('location'), '/admin/config/aipay?notice=aipay_config_cleared');
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get('aipay.credentials') as { value_json: string };
  assert.deepEqual(JSON.parse(row.value_json), { fields: [] });
  const audit = raw
    .prepare('SELECT after_json FROM admin_audit WHERE target = ?')
    .all('settings:aipay.credentials') as unknown as { after_json: string | null }[];
  assert.ok(!String(audit[audit.length - 1]!.after_json).includes('d1-http-clear'));

  // After the clear the page reports the fallback source again.
  const page = await app.request(origin + '/admin/config/aipay', { headers: { Cookie: cookie } }, loginEnv);
  const pageText = await page.text();
  assert.ok(!pageText.includes('D1 已保存并生效'));
  assert.ok(pageText.includes('未配置'));

  // Fail-closed write path: without EMAIL_ENC_KEY the save is refused with
  // the reason, and neither a claim nor a value is produced.
  const noEncEnv = { ADMIN_LOGIN_EMAIL: loginEnv.ADMIN_LOGIN_EMAIL, ADMIN_LOGIN_SECRET: loginEnv.ADMIN_LOGIN_SECRET };
  const refusedId = crypto.randomUUID();
  const refused = await post('/admin/config/aipay', { request_id: refusedId, api_key: 'whatever-key' }, noEncEnv);
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /EMAIL_ENC_KEY/);
  assert.equal(
    Number((raw.prepare('SELECT count(*) AS n FROM admin_requests WHERE request_id = ?').get(refusedId) as { n: number }).n),
    0,
  );
  const refusedClear = await post('/admin/config/aipay/clear', { request_id: crypto.randomUUID() }, noEncEnv);
  assert.equal(refusedClear.status, 400);
  assert.match(await refusedClear.text(), /EMAIL_ENC_KEY/);
  // The cleared row is untouched by the refusals.
  assert.deepEqual(
    JSON.parse((raw.prepare('SELECT value_json FROM admin_settings WHERE key = ?').get('aipay.credentials') as { value_json: string }).value_json),
    { fields: [] },
  );
});

// ---------------------------------------------------------------------------
// P1-c: ONE fresh snapshot for the sub-page — a damaged row must never
// combine into a stale "D1 已保存并生效", and the overview must never claim
// 已配置 for a row it cannot verify
// ---------------------------------------------------------------------------

test('P1-c: a damaged row renders 不可用/未配置 on the sub-page, never 已保存并生效', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const fetchImpl: typeof fetch = async () =>
    Response.json({ merchant: { shopName: 'HTTP Shop', recipientAddress: `0x${'b'.repeat(40)}` } });
  const app = createApp({ db, fetchImpl });
  const cookie = await consoleLogin(app);

  // Save a good row…
  const saved = await app.request(origin + '/admin/config/aipay', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request_id: crypto.randomUUID(), api_key: 'p1c-damaged-key' }),
  }, loginEnv);
  assert.equal(saved.status, 303);

  // …then damage the ciphertext behind the cache (valid JSON, bad GCM tag).
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get('aipay.credentials') as { value_json: string };
  const stored = JSON.parse(row.value_json) as { fields: string[]; enc: string };
  stored.enc = `${stored.enc[0] === 'A' ? 'B' : 'A'}${stored.enc.slice(1)}`;
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify(stored), 'aipay.credentials');
  invalidateAipayConfigCache();

  // loginEnv has no deployment fallback: the sub-page must show the unusable
  // state and 未配置 per field — never "D1 已保存并生效" (P1-c).
  const page = await app.request(origin + '/admin/config/aipay', { headers: { Cookie: cookie } }, loginEnv);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('不可用'), 'the unusable state is stated');
  assert.ok(html.includes('解密失败'), 'the reason is stated');
  assert.ok(html.includes('未配置'), 'the fallback truth is stated');
  assert.ok(!html.includes('D1 已保存并生效'), 'no stale enabled claim');
  assert.ok(!html.includes('p1c-damaged-key'), 'never a value');

  // The overview points at the sub-page and never claims 已配置 for it.
  const config = await app.request(origin + '/admin/config', { headers: { Cookie: cookie } }, loginEnv);
  assert.equal(config.status, 200);
  const configHtml = await config.text();
  assert.ok(configHtml.includes('后台已保存（状态见子页）'));
  assert.equal(count(configHtml, '已配置 · 后台已保存'), 0);
  assert.ok(!configHtml.includes('p1c-damaged-key'));
});

// ---------------------------------------------------------------------------
// P1-c: the console pages report the DEPLOYMENT truth — the enhanced env
// (D1 value injected at the entry point) is never mistaken for a deployment
// binding. Driven through the real default fetch, not createApp.
// ---------------------------------------------------------------------------

/** The D1-shaped binding wrapper the entry point expects (same as
 * aipay-config.test.ts): node:sqlite behind the D1 prepare/batch contract. */
function asD1(raw: DatabaseSync): D1Like {
  return {
    prepare(sql: string): D1StatementLike {
      const bound: SqlParam[] = [];
      const stmt: D1StatementLike & { sql: string; bound: SqlParam[] } = {
        sql,
        bound,
        bind: (...values: SqlParam[]) => { bound.push(...values); return stmt; },
        all: async <T>() => ({ results: raw.prepare(sql).all(...bound) as unknown as T[] }),
        first: async <T>() => (raw.prepare(sql).get(...bound) as T | undefined) ?? null,
        run: async () => {
          const res = raw.prepare(sql).run(...bound);
          return { meta: { changes: Number(res.changes), last_row_id: Number(res.lastInsertRowid) } };
        },
      };
      return stmt;
    },
    batch: async (writes) => {
      const results: { meta: { changes: number } }[] = [];
      for (const statement of writes as unknown as Array<{ sql: string; bound: SqlParam[] }>) {
        const res = raw.prepare(statement.sql).run(...statement.bound);
        results.push({ meta: { changes: Number(res.changes) } });
      }
      return results;
    },
    exec: async (sql: string) => { raw.exec(sql); },
  };
}

const PROFILE_OK: typeof fetch = async () =>
  Response.json({ merchant: { shopName: 'P1C Shop', recipientAddress: `0x${'a'.repeat(40)}` } });

const p1cOrigin = 'https://afr.im';
const p1cCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** loginEnv + the D1 binding, deliberately WITHOUT any AIPAY_* deployment
 * secret: only the console-saved row can ever supply a key. */
function p1cEnv(raw: DatabaseSync): WorkerEnv {
  return {
    DB: asD1(raw),
    EMAIL_ENC_KEY: loginEnv.EMAIL_ENC_KEY,
    ADMIN_LOGIN_EMAIL: loginEnv.ADMIN_LOGIN_EMAIL,
    ADMIN_LOGIN_SECRET: loginEnv.ADMIN_LOGIN_SECRET,
  } as unknown as WorkerEnv;
}

async function p1cLogin(env: WorkerEnv): Promise<string> {
  const response = await worker.fetch(new Request(p1cOrigin + '/admin/login', {
    method: 'POST',
    headers: { Origin: p1cOrigin },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL!, password: env.ADMIN_LOGIN_SECRET! }),
  }), env, p1cCtx);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

test('P1-c: a D1-only key reads 未配置 · 后台已保存 on the overview, never 已配置', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = p1cEnv(raw);

  // The console saved a key; the deployment has none.
  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: 'ops@afr.im', env,
    form: new URLSearchParams({ api_key: 'p1c-d1-only-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache();

  const cookie = await p1cLogin(env);
  const response = await worker.fetch(new Request(p1cOrigin + '/admin/config', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(response.status, 200);
  const html = await response.text();

  // The AIPAY_API_KEY row: the DEPLOYMENT binding is absent (未配置) while
  // the D1 marker still points at the sub-page — the injected D1 value must
  // never upgrade the row to 已配置 (P1-c).
  const at = html.indexOf('<code>AIPAY_API_KEY</code>');
  assert.ok(at >= 0, 'the AIPAY_API_KEY row is rendered');
  const row = html.slice(at, html.indexOf('</tr>', at));
  assert.ok(row.includes('未配置'), `the deployment truth is reported: ${row}`);
  assert.ok(row.includes('后台已保存'), 'the D1 marker is shown');
  assert.equal(count(html, '已配置 · 后台已保存'), 0, 'no injected D1 value may read as a configured deployment binding');
  assert.ok(!html.includes('p1c-d1-only-key'), 'never a value');
});

test('P1-c: a stale entry cache + fresh damaged read never labels the D1 value a deployment fallback', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = p1cEnv(raw);

  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: 'ops@afr.im', env,
    form: new URLSearchParams({ api_key: 'p1c-stale-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache();

  const cookie = await p1cLogin(env);
  // Pre-warm the entry-point cache: this request injects the saved status.
  const warm = await worker.fetch(new Request(p1cOrigin + '/admin/config', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(warm.status, 200);

  // Damage the ciphertext behind the cache — NO invalidation: the next
  // request's entry injection still serves the stale "saved" status.
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get('aipay.credentials') as { value_json: string };
  const stored = JSON.parse(row.value_json) as { fields: string[]; enc: string };
  stored.enc = `${stored.enc[0] === 'A' ? 'B' : 'A'}${stored.enc.slice(1)}`;
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify(stored), 'aipay.credentials');

  // The sub-page's ONE fresh read reports the unusable row; the source
  // table must fall back to the DEPLOYMENT truth (未配置), never label the
  // stale injected D1 value "部署环境 secret（兜底）" (P1-c).
  const response = await worker.fetch(new Request(p1cOrigin + '/admin/config/aipay', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('不可用'), 'the unusable state is stated');
  assert.ok(html.includes('解密失败'), 'the reason is stated');
  assert.ok(html.includes('未配置'), 'the deployment truth is stated');
  assert.ok(!html.includes('部署环境 secret（兜底）'), 'a stale D1 value is not a deployment binding');
  assert.ok(!html.includes('D1 已保存并生效'), 'no stale enabled claim');
  assert.ok(!html.includes('p1c-stale-key'), 'never a value');
});

// ---------------------------------------------------------------------------
// P1 verify=1: the live verification must use the SAME fresh snapshot as the
// source table. A stale entry-injected env must never reach the merchant
// profile pull — otherwise the table reports 解密失败/未配置 while the
//核验 silently succeeds with an old D1 key.
// ---------------------------------------------------------------------------

/** The request log of the mocked global fetch: every outbound call. */
interface OutboundCall { url: string; authorization: string | null }

/** Damage the ciphertext behind the cache — deliberately NO invalidation:
 * the next request's entry injection still serves the stale "saved" status. */
function damageStoredEnc(raw: DatabaseSync): void {
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get('aipay.credentials') as { value_json: string };
  const stored = JSON.parse(row.value_json) as { fields: string[]; enc: string };
  stored.enc = `${stored.enc[0] === 'A' ? 'B' : 'A'}${stored.enc.slice(1)}`;
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify(stored), 'aipay.credentials');
}

/** The full stale-cache flow shared by both scenarios: save a D1 key,
 * invalidate, log in, pre-warm the entry cache, then damage the row behind
 * it. Returns the login cookie. */
async function p1vPrepare(
  raw: DatabaseSync, db: ReturnType<typeof openSeededDb>['db'], env: WorkerEnv, d1Key: string,
): Promise<string> {
  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: 'ops@afr.im', env,
    form: new URLSearchParams({ api_key: d1Key }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache();

  const cookie = await p1cLogin(env);
  // Pre-warm the entry-point cache: this request injects the saved status.
  const warm = await worker.fetch(new Request(p1cOrigin + '/admin/config', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(warm.status, 200);

  damageStoredEnc(raw);
  return cookie;
}

test('P1 verify=1: a stale entry cache never feeds the verify pull — no deployment key means zero merchant requests', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  // No AIPAY_* deployment binding: only the (damaged) D1 row could supply a key.
  const env = p1cEnv(raw);
  const cookie = await p1vPrepare(raw, db, env, 'p1c-verify-d1-key');

  const calls: OutboundCall[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('Authorization'),
    });
    return Response.json({ merchant: { shopName: 'Stub', recipientAddress: `0x${'b'.repeat(40)}` } });
  });

  const response = await worker.fetch(new Request(p1cOrigin + '/admin/config/aipay?verify=1', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('不可用'), 'the unusable state is stated');

  // Row blocked + no deployment key → every slot is not_configured → the
  // verification must send NOTHING (the bug: it pulled with the stale D1 key).
  const merchantCalls = calls.filter(call => call.url.includes('/v1/merchants/me'));
  assert.equal(merchantCalls.length, 0,
    `no merchant profile pull may fire: ${JSON.stringify(calls)}`);
  assert.ok(!calls.some(call => call.authorization?.includes('p1c-verify-d1-key')),
    'the stale D1 key must never be sent');
});

test('P1 verify=1: with a deployment key the verify pull uses the DEPLOYMENT key, never the stale D1 one', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  // Deployment HAS a main key; D1 holds a recognizable sentinel value.
  const env = { ...p1cEnv(raw), AIPAY_API_KEY: 'p1c-deploy-main' } as WorkerEnv;
  const cookie = await p1vPrepare(raw, db, env, 'p1c-d1-sentinel-key');

  const calls: OutboundCall[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('Authorization'),
    });
    return Response.json({ merchant: { shopName: 'Stub', recipientAddress: `0x${'b'.repeat(40)}` } });
  });

  const response = await worker.fetch(new Request(p1cOrigin + '/admin/config/aipay?verify=1', {
    headers: { Cookie: cookie },
  }), env, p1cCtx);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('不可用'), 'the source table still reports the unusable row');

  // Only the main merchant is configured (no charity/promo deployment keys):
  // exactly one pull, authenticated with the DEPLOYMENT key.
  const merchantCalls = calls.filter(call => call.url.includes('/v1/merchants/me'));
  assert.equal(merchantCalls.length, 1,
    `exactly one main-merchant pull: ${JSON.stringify(calls)}`);
  assert.equal(merchantCalls[0]!.authorization, 'Bearer p1c-deploy-main');
  assert.ok(!calls.some(call => call.authorization?.includes('p1c-d1-sentinel-key')),
    'the stale D1 sentinel must never be sent');
});
