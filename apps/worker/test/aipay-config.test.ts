// test/aipay-config.test.ts — console-managed AIPAY credentials (Batch 4).
//
// What this pins down:
//   * round-trip: save → AES-256-GCM read → injection (D1 wins, the
//     deployment secret is the fallback, clearing reverts automatically);
//   * fail-closed: a damaged ciphertext and a missing EMAIL_ENC_KEY both
//     read as "not saved" with a console warning — the env fallback stays
//     intact and no path throws;
//   * the isolate cache: 60 s TTL, invalidated by every write, skipped by
//     the write path's own fresh read;
//   * partial updates: a save only touches the fields it fills;
//   * validation and verification failures write nothing and claim nothing;
//   * the audit trail carries field names + ciphertext, never a plaintext
//     value;
//   * the injection chain: withAipayConfig feeds the saved key into
//     createBillingOrder's Authorization header.

import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { createBillingOrder } from '../src/aipay.ts';
import {
  AIPAY_CREDENTIALS_SETTING,
  clearAipayCredentials,
  invalidateAipayConfigCache,
  readAipayCredentialFields,
  readAipayCredentials,
  saveAipayCredentials,
  withAipayConfig,
} from '../src/aipay-config.ts';
import type { D1Like, D1StatementLike, SqlParam } from '../src/db.ts';
import worker, { type WorkerEnv } from '../src/index.ts';
import { openSeededDb } from './helpers.ts';

const ENC_KEY = 'unit-test-enc-key-0123456789';
const SUBJECT = 'ops@afr.im';

const PROFILE_OK: typeof fetch = async () =>
  Response.json({ merchant: { shopName: 'Unit Shop', recipientAddress: `0x${'a'.repeat(40)}` } });
const PROFILE_REJECT: typeof fetch = async () =>
  Response.json({ error: { code: 'unauthorized' } }, { status: 401 });

// The cache and its warn-once set are module-global: isolate every test.
beforeEach(() => invalidateAipayConfigCache());

function form(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams(fields);
}

function count(raw: { prepare(sql: string): { get(...params: unknown[]): unknown } }, sql: string, ...params: unknown[]): number {
  return Number((raw.prepare(sql).get(...params) as { n: number }).n);
}

// ---------------------------------------------------------------------------
// Round-trip, priority, clear
// ---------------------------------------------------------------------------

test('save → read round-trip; D1 wins, env is the fallback, clear reverts', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = {
    EMAIL_ENC_KEY: ENC_KEY,
    AIPAY_API_KEY: 'env-main-key',
    AIPAY_WEBHOOK_SECRET: 'env-main-wh',
    AIPAY_CHARITY_API_KEY: 'env-charity-key',
  };

  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(),
    subject: SUBJECT,
    env,
    form: form({ api_key: 'd1-main-key', webhook_secret: 'd1-main-wh' }),
    fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  assert.deepEqual(saved.changed, ['apiKey', 'webhookSecret']);

  const status = await readAipayCredentials(db, env);
  assert.equal(status.state, 'saved');
  assert.deepEqual(status.state === 'saved' ? status.fields : null, {
    apiKey: 'd1-main-key',
    webhookSecret: 'd1-main-wh',
  });
  assert.deepEqual(await readAipayCredentialFields(db), ['apiKey', 'webhookSecret']);

  // D1 wins where it has a value; env survives where D1 is silent.
  const effective = await withAipayConfig(db, env);
  assert.equal(effective.AIPAY_API_KEY, 'd1-main-key');
  assert.equal(effective.AIPAY_WEBHOOK_SECRET, 'd1-main-wh');
  assert.equal(effective.AIPAY_CHARITY_API_KEY, 'env-charity-key');

  // Clearing drops every D1 value: the deployment secrets take over again.
  const cleared = await clearAipayCredentials(db, { requestId: crypto.randomUUID(), subject: SUBJECT, env });
  assert.equal(cleared.result, 'applied');
  assert.deepEqual(cleared.changed.sort(), ['apiKey', 'webhookSecret']);
  const reverted = await withAipayConfig(db, env);
  assert.equal(reverted.AIPAY_API_KEY, 'env-main-key');
  assert.equal(reverted.AIPAY_WEBHOOK_SECRET, 'env-main-wh');
  assert.equal(reverted.AIPAY_CHARITY_API_KEY, 'env-charity-key');
  assert.deepEqual(await readAipayCredentialFields(db), []);
});

// ---------------------------------------------------------------------------
// Fail-closed reads
// ---------------------------------------------------------------------------

test('a damaged ciphertext reads as unset with a warning — env fallback, never a throw', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-key-x' };
  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-key-x' }), fetchImpl: PROFILE_OK,
  });

  const warns: string[] = [];
  const warnMock = t.mock.method(console, 'warn', (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  });

  // Flip one base64 character of the stored ciphertext behind the cache.
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  const stored = JSON.parse(row.value_json) as { fields: string[]; enc: string };
  const flipped = `${stored.enc[0] === 'A' ? 'B' : 'A'}${stored.enc.slice(1)}`;
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify({ fields: stored.fields, enc: flipped }), AIPAY_CREDENTIALS_SETTING);
  invalidateAipayConfigCache();

  const status = await readAipayCredentials(db, env);
  assert.deepEqual(status, { state: 'blocked', reason: 'decrypt_failed' });

  // The env fallback stays fully intact and the page keeps working.
  const effective = await withAipayConfig(db, env);
  assert.equal(effective.AIPAY_API_KEY, 'env-key-x');

  assert.ok(warns.length > 0, 'the damage must be visible in the console');
  assert.ok(warns.some(message => message.includes('EMAIL_ENC_KEY') || message.includes('decryption failed')));
  assert.ok(!warns.some(message => message.includes('d1-key-x')), 'warnings must never carry a value');
  warnMock.mock.restore();
});

test('without EMAIL_ENC_KEY nothing in D1 is used and both write paths refuse', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const withKey = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-key-fc' };
  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env: withKey,
    form: form({ api_key: 'd1-key-fc' }), fetchImpl: PROFILE_OK,
  });
  const claimsBefore = count(raw, 'SELECT count(*) AS n FROM admin_requests');

  const noKey = { AIPAY_API_KEY: 'env-key-fc' };
  invalidateAipayConfigCache();
  const warns: string[] = [];
  const warnMock = t.mock.method(console, 'warn', (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  });

  const status = await readAipayCredentials(db, noKey);
  assert.deepEqual(status, { state: 'blocked', reason: 'enc_key_missing' });
  const effective = await withAipayConfig(db, noKey);
  assert.equal(effective.AIPAY_API_KEY, 'env-key-fc', 'the D1 value must not leak into the env');
  // Presence reporting still works without the encryption key.
  assert.deepEqual(await readAipayCredentialFields(db), ['apiKey']);

  const save = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env: noKey,
    form: form({ api_key: 'another-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(save.result, 'conflict');
  assert.match(save.error ?? '', /EMAIL_ENC_KEY/);

  const clear = await clearAipayCredentials(db, { requestId: crypto.randomUUID(), subject: SUBJECT, env: noKey });
  assert.equal(clear.result, 'conflict');
  assert.match(clear.error ?? '', /EMAIL_ENC_KEY/);

  // No claim, no write: the refusals left the ledger untouched.
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), claimsBefore);
  assert.ok(warns.some(message => message.includes('EMAIL_ENC_KEY')));
  assert.ok(!warns.some(message => message.includes('d1-key-fc')));
  warnMock.mock.restore();
});

// ---------------------------------------------------------------------------
// Cache: TTL and write invalidation
// ---------------------------------------------------------------------------

test('the isolate cache serves reads for 60 s and every write invalidates it', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-c' };
  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-c-one' }), fetchImpl: PROFILE_OK,
  });

  // The first read fills the cache.
  const first = await readAipayCredentials(db, env);
  assert.equal(first.state === 'saved' && first.fields.apiKey, 'd1-c-one');

  // A change made behind the cache's back stays invisible until the TTL…
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify({ fields: ['apiKey'], enc: 'garbage-not-base64' }), AIPAY_CREDENTIALS_SETTING);
  const cached = await readAipayCredentials(db, env);
  assert.equal(cached.state, 'saved', 'inside the TTL the cache answers');

  // …and visible once it expires.
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 61_000);
  const expired = await readAipayCredentials(db, env);
  assert.deepEqual(expired, { state: 'blocked', reason: 'decrypt_failed' });

  // P1-1: a save over the damaged row is refused — saving over it would
  // silently discard whatever those fields held. The only recovery path is
  // an explicit clear, then a fresh save.
  const refused = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-c-two' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(refused.result, 'conflict');
  assert.match(refused.error ?? '', /无法解密/);

  const clearedRow = await clearAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
  });
  assert.equal(clearedRow.result, 'applied');

  const rewrite = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-c-two' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(rewrite.result, 'applied');
  const afterWrite = await readAipayCredentials(db, env);
  assert.equal(afterWrite.state === 'saved' && afterWrite.fields.apiKey, 'd1-c-two');
});

// ---------------------------------------------------------------------------
// Partial updates and validation
// ---------------------------------------------------------------------------

test('a save only touches the fields it fills; a repeated save claims but writes nothing', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-part-key', webhook_secret: 'd1-part-wh' }), fetchImpl: PROFILE_OK,
  });

  // A base-URL-only save needs no AIPAY verification and keeps the keys.
  const second = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ base_url: 'https://api.aipay.im' }),
  });
  assert.equal(second.result, 'applied');
  assert.deepEqual(second.changed, ['baseUrl']);
  const afterSecond = await readAipayCredentials(db, env);
  assert.deepEqual(afterSecond.state === 'saved' ? afterSecond.fields : null, {
    apiKey: 'd1-part-key',
    webhookSecret: 'd1-part-wh',
    baseUrl: 'https://api.aipay.im',
  });

  // The same values with a fresh request id: the id is claimed (so the form
  // cannot act later), but no value and no audit row are produced again.
  const auditsBefore = count(raw, 'SELECT count(*) AS n FROM admin_audit');
  const again = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-part-key', webhook_secret: 'd1-part-wh' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(again.result, 'applied');
  assert.deepEqual(again.changed, []);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_audit'), auditsBefore);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), 3);
});

test('invalid input and a rejected key are refused before any write or claim', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-v' };

  const refusals: { fields: Record<string, string>; pattern: RegExp }[] = [
    { fields: { api_key: 'has space' }, pattern: /空白/ },
    { fields: { webhook_secret: 'line\nbreak' }, pattern: /空白/ },
    { fields: { base_url: 'https://evil.example' }, pattern: /api\.aipay\.im/ },
    { fields: {}, pattern: /没有可保存的字段/ },
    { fields: { api_key: '   ' }, pattern: /没有可保存的字段/ },
  ];
  for (const refusal of refusals) {
    const result = await saveAipayCredentials(db, {
      requestId: crypto.randomUUID(), subject: SUBJECT, env,
      form: form(refusal.fields), fetchImpl: PROFILE_REJECT,
    });
    assert.equal(result.result, 'conflict', JSON.stringify(refusal.fields));
    assert.match(result.error ?? '', refusal.pattern);
  }

  // Verification is fail-closed: AIPAY rejects the key → nothing written,
  // nothing claimed, and the reason never carries the key.
  const verifyId = crypto.randomUUID();
  const rejected = await saveAipayCredentials(db, {
    requestId: verifyId, subject: SUBJECT, env,
    form: form({ api_key: 'rejected-key-abc' }), fetchImpl: PROFILE_REJECT,
  });
  assert.equal(rejected.result, 'conflict');
  assert.match(rejected.error ?? '', /校验失败/);
  assert.ok(!(rejected.error ?? '').includes('rejected-key-abc'));

  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_settings'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_audit'), 0);
  assert.deepEqual(await readAipayCredentialFields(db), []);
});

// ---------------------------------------------------------------------------
// The audit trail
// ---------------------------------------------------------------------------

test('the audit row records field names and ciphertext — never a plaintext value', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-audit-key-abc', webhook_secret: 'd1-audit-wh-xyz' }), fetchImpl: PROFILE_OK,
  });

  const rows = raw
    .prepare('SELECT action, subject, target, after_json FROM admin_audit WHERE target = ?')
    .all(`settings:${AIPAY_CREDENTIALS_SETTING}`) as unknown as {
      action: string; subject: string; target: string; after_json: string | null;
    }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.action, 'settings.update');
  assert.equal(rows[0]!.subject, SUBJECT);
  const after = String(rows[0]!.after_json);
  assert.ok(after.includes('apiKey'), 'the audit names the saved fields');
  assert.ok(!after.includes('d1-audit-key-abc'), 'no plaintext key in the audit');
  assert.ok(!after.includes('d1-audit-wh-xyz'), 'no plaintext secret in the audit');

  // The stored row is ciphertext as well.
  const stored = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  assert.ok(!stored.value_json.includes('d1-audit-key-abc'));
  assert.ok(!stored.value_json.includes('d1-audit-wh-xyz'));
  assert.ok(stored.value_json.includes('"enc"'));
});

// ---------------------------------------------------------------------------
// The injection chain
// ---------------------------------------------------------------------------

test('withAipayConfig feeds the saved key into the order chain Authorization', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-order-key' };
  await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-order-key' }), fetchImpl: PROFILE_OK,
  });

  const effective = await withAipayConfig(db, env);
  assert.equal(effective.AIPAY_API_KEY, 'd1-order-key');

  let authorization: string | null = null;
  const fetchImpl: typeof fetch = async (_url, init) => {
    authorization = new Headers(init?.headers).get('Authorization');
    return Response.json({
      order: {
        reference: 'ap_unitorder1', status: 'pending', merchantOrderId: 'pro-unit-1',
        amount: '9.99', asset: 'USDC', chainKey: 'base',
        checkoutUrl: 'https://aipay.im/checkout/pro-unit-1',
      },
    });
  };
  const { order } = await createBillingOrder(db, effective, {
    merchantOrderId: 'pro-unit-1', purpose: 'pro', subjectId: 'example.com',
    amount: '9.99', asset: 'USDC', chainKey: 'base',
  }, fetchImpl);
  assert.equal(order.status, 'pending');
  assert.equal(authorization, 'Bearer d1-order-key');
  assert.notEqual(authorization, 'Bearer env-order-key');
});

// ---------------------------------------------------------------------------
// P0: the version guard — a save parked at verification must never
// resurrect a concurrently cleared row, and two concurrent saves must not
// overwrite each other silently
// ---------------------------------------------------------------------------

test('P0: a clear during a save’s verification wins — the save conflicts and claims nothing', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-p0-main' };

  const seeded = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p0-old-key', webhook_secret: 'p0-old-webhook-secret' }),
    fetchImpl: PROFILE_OK,
  });
  assert.equal(seeded.result, 'applied');

  // Park save A inside its remote verification (the up-to-8 s window).
  let enterFetch!: () => void;
  let releaseFetch!: () => void;
  const entered = new Promise<void>((resolve) => { enterFetch = resolve; });
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const parkedFetch: typeof fetch = async () => {
    enterFetch();
    await gate;
    return PROFILE_OK('https://api.aipay.im');
  };
  const saveA = saveAipayCredentials(db, {
    requestId: 'p0-save-a', subject: SUBJECT, env,
    form: form({ api_key: 'p0-new-key' }),
    fetchImpl: parkedFetch,
  });
  await entered;

  // Complete a clear while A is parked at verification.
  const clearB = await clearAipayCredentials(db, { requestId: 'p0-clear-b', subject: SUBJECT, env });
  assert.equal(clearB.result, 'applied');

  releaseFetch();
  const resultA = await saveA;
  assert.equal(resultA.result, 'conflict');
  assert.match(resultA.error ?? '', /其他操作修改/);

  // The cleared row survived: the old webhook secret did NOT come back…
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  assert.deepEqual(JSON.parse(row.value_json), { fields: [] });
  const status = await readAipayCredentials(db, env);
  assert.equal(status.state, 'empty');
  assert.equal((await withAipayConfig(db, env)).AIPAY_WEBHOOK_SECRET, undefined, 'no revived secret');

  // …and A’s request id was never claimed (the whole batch rolled back).
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0-save-a'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0-clear-b'), 1);
  // Only the seed save and the clear produced audit rows — A wrote nothing.
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_audit'), 2);
});

test('P0: two concurrent saves — the later writer hits the guard, the first one wins', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  let enterFetch!: () => void;
  let releaseFetch!: () => void;
  const entered = new Promise<void>((resolve) => { enterFetch = resolve; });
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const parkedFetch: typeof fetch = async () => {
    enterFetch();
    await gate;
    return PROFILE_OK('https://api.aipay.im');
  };

  // A starts first (no row yet → its version is NULL) and parks at verification.
  const saveA = saveAipayCredentials(db, {
    requestId: 'p0-race-a', subject: SUBJECT, env,
    form: form({ api_key: 'p0-race-key-a' }),
    fetchImpl: parkedFetch,
  });
  await entered;

  // B completes while A is parked: the row now exists with B’s version.
  const saveB = await saveAipayCredentials(db, {
    requestId: 'p0-race-b', subject: SUBJECT, env,
    form: form({ api_key: 'p0-race-key-b' }),
    fetchImpl: PROFILE_OK,
  });
  assert.equal(saveB.result, 'applied');

  releaseFetch();
  const resultA = await saveA;
  assert.equal(resultA.result, 'conflict');
  assert.match(resultA.error ?? '', /其他操作修改/);

  // The row holds B’s value; A claimed nothing; B claimed exactly once.
  const effective = await withAipayConfig(db, env);
  assert.equal(effective.AIPAY_API_KEY, 'p0-race-key-b');
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0-race-a'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0-race-b'), 1);
});

// ---------------------------------------------------------------------------
// P0 (round 2): a NO-CHANGE save's version guard must live in the same batch
// as its request-id claim — a clear landing between its out-of-batch re-read
// and its batch must not read as "applied"
// ---------------------------------------------------------------------------

test('P0: a no-change save parked at its batch conflicts with a concurrent clear and claims nothing', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  // Seed a row so the save below has every field already at its value
  // (changed = [] → the claim-only branch the audit flagged).
  const seeded = await saveAipayCredentials(db, {
    requestId: 'p0nc-seed', subject: SUBJECT, env,
    form: form({ api_key: 'p0nc-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(seeded.result, 'applied');

  // Gate A's batch: pause BEFORE its statements run. By the time the gate
  // signals, A's merge read AND its (previously out-of-batch) version
  // re-read have already passed — only the in-batch guard can still stop it.
  let enterBatch!: () => void;
  let releaseBatch!: () => void;
  const entered = new Promise<void>((resolve) => { enterBatch = resolve; });
  const gate = new Promise<void>((resolve) => { releaseBatch = resolve; });
  const gated: typeof db = {
    prepare: (sql) => db.prepare(sql),
    batch: async (writes) => {
      enterBatch();
      await gate;
      return db.batch(writes);
    },
    exec: (sql) => db.exec(sql),
  };

  const saveA = saveAipayCredentials(gated, {
    requestId: 'p0nc-save-a', subject: SUBJECT, env,
    form: form({ api_key: 'p0nc-key' }), // same value → nothing changes
    fetchImpl: PROFILE_OK,
  });
  await entered;

  // B clears while A is parked at its batch.
  const clearB = await clearAipayCredentials(db, { requestId: 'p0nc-clear-b', subject: SUBJECT, env });
  assert.equal(clearB.result, 'applied');

  releaseBatch();
  const resultA = await saveA;
  assert.equal(resultA.result, 'conflict');
  assert.match(resultA.error ?? '', /其他操作修改/);

  // B's clear survived; A wrote nothing and claimed nothing.
  const row = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  assert.deepEqual(JSON.parse(row.value_json), { fields: [] });
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0nc-save-a'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p0nc-clear-b'), 1);
});

// ---------------------------------------------------------------------------
// P1-a: a field catalog lost while the ciphertext survived reads as
// unreadable — a partial save must never treat such a row as "empty"
// ---------------------------------------------------------------------------

test('P1-a: enc kept + catalog emptied/deleted → partial save conflicts; {fields:[]} without enc stays empty', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  const seeded = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p1a-key', webhook_secret: 'p1a-wh' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(seeded.result, 'applied');
  const claimsBefore = count(raw, 'SELECT count(*) AS n FROM admin_requests');
  const stored = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  const enc = (JSON.parse(stored.value_json) as { enc: string }).enc;

  // Both contradictions: catalog emptied, catalog deleted — ciphertext kept.
  for (const damaged of [JSON.stringify({ fields: [], enc }), JSON.stringify({ enc })]) {
    raw
      .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
      .run(damaged, AIPAY_CREDENTIALS_SETTING);
    invalidateAipayConfigCache();

    // A partial save must refuse instead of writing one field over a row
    // whose other ciphertext it can no longer see.
    const refused = await saveAipayCredentials(db, {
      requestId: crypto.randomUUID(), subject: SUBJECT, env,
      form: form({ base_url: 'https://api.aipay.im' }), fetchImpl: PROFILE_OK,
    });
    assert.equal(refused.result, 'conflict');
    assert.match(refused.error ?? '', /无法解密/);

    // The row is untouched and nothing was claimed.
    const after = raw
      .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
      .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
    assert.equal(after.value_json, damaged, 'the damaged row must not be overwritten');
    assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), claimsBefore, 'no claim was taken');

    // And the read reports it as unreadable, never as saved/empty.
    const status = await readAipayCredentials(db, env, { fresh: true });
    assert.deepEqual(status, { state: 'blocked', reason: 'decrypt_failed' });
  }

  // The clear marker {fields:[]} WITHOUT ciphertext is the legitimate empty
  // row: reads as empty, and a fresh save over it works (nothing to lose).
  raw
    .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run(JSON.stringify({ fields: [] }), AIPAY_CREDENTIALS_SETTING);
  invalidateAipayConfigCache();
  assert.deepEqual(await readAipayCredentials(db, env, { fresh: true }), { state: 'empty' });
  const rewrite = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p1a-fresh-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(rewrite.result, 'applied');
});

test('P1-a: rows that merely LOOK empty read as decrypt_failed — a partial save never overwrites them', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  // Write a value_json directly (the view's trigger is not involved).
  const putRow = (valueJson: string): void => {
    const updated = raw
      .prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
      .run(valueJson, AIPAY_CREDENTIALS_SETTING);
    if (Number(updated.changes) === 0) {
      raw
        .prepare('INSERT INTO admin_settings (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)')
        .run(AIPAY_CREDENTIALS_SETTING, valueJson, new Date().toISOString(), 'test');
    }
  };
  const readRow = (): string => (raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string }).value_json;

  // Both contradictions: an enc of the wrong type behind an empty catalog,
  // and a catalog the KNOWN_FIELDS filter empties — neither is the clear
  // marker {"fields":[]} (raw-shape only, P1-a).
  for (const malformed of [
    JSON.stringify({ fields: [], enc: 123 }),
    JSON.stringify({ fields: ['unknown'] }),
  ]) {
    putRow(malformed);
    invalidateAipayConfigCache();

    // Fresh read: unreadable, never empty.
    assert.deepEqual(
      await readAipayCredentials(db, env, { fresh: true }),
      { state: 'blocked', reason: 'decrypt_failed' },
    );

    // A partial save (one field) must conflict instead of writing over a row
    // it cannot read — and leave the row byte-identical, claiming nothing.
    const requestId = crypto.randomUUID();
    const refused = await saveAipayCredentials(db, {
      requestId, subject: SUBJECT, env,
      form: form({ webhook_secret: 'p1a-only-wh' }), fetchImpl: PROFILE_OK,
    });
    assert.equal(refused.result, 'conflict');
    assert.match(refused.error ?? '', /无法解密/);
    assert.equal(readRow(), malformed, 'the contradictory row must not be overwritten');
    assert.equal(
      count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', requestId),
      0,
      'a refused save claims nothing',
    );
  }

  // The real clear marker {"fields":[]} keeps its old behaviour: reads as
  // empty and a fresh save over it succeeds (nothing to lose).
  putRow(JSON.stringify({ fields: [] }));
  invalidateAipayConfigCache();
  assert.deepEqual(await readAipayCredentials(db, env, { fresh: true }), { state: 'empty' });
  const rewrite = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ webhook_secret: 'p1a-clear-wh' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(rewrite.result, 'applied');
  assert.deepEqual(rewrite.changed, ['webhookSecret']);
});

// ---------------------------------------------------------------------------
// P1-b: a non-JSON row cannot be cleared through the view (the audit trigger
// json_extract()s the OLD value) — the console says so instead of failing
// ---------------------------------------------------------------------------

test('P1-b: a non-JSON row refuses clear and save with honest ops guidance, writing nothing', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_API_KEY: 'env-p1b' };

  // Synthesize the incident row directly (not via the view): truncated JSON.
  const corrupted = '{"fields":["apiKey"],';
  raw
    .prepare('INSERT INTO admin_settings (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)')
    .run(AIPAY_CREDENTIALS_SETTING, corrupted, new Date().toISOString(), 'test');
  const claimsBefore = count(raw, 'SELECT count(*) AS n FROM admin_requests');

  // The clear refuses with the operations path — no silent batch rollback.
  const cleared = await clearAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
  });
  assert.equal(cleared.result, 'conflict');
  assert.match(cleared.error ?? '', /运维/);
  assert.match(cleared.error ?? '', /D1 控制台/);
  assert.ok(!(cleared.error ?? '').includes('apiKey'), 'the reason never echoes the row');

  // A save over it refuses with the same guidance — not a "clear first"
  // that cannot work.
  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p1b-new-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'conflict');
  assert.match(saved.error ?? '', /运维/);

  // The row and the ledger are untouched by both refusals.
  const after = raw
    .prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  assert.equal(after.value_json, corrupted);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), claimsBefore);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_audit'), 0);
});

// ---------------------------------------------------------------------------
// P2-a: concurrent saves of DIFFERENT fields — the later writer keeps its
// field, the parked one conflicts, claims nothing and writes nothing
// ---------------------------------------------------------------------------

test('P2-a: concurrent saves of different fields — B wins, A conflicts without claiming', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = { EMAIL_ENC_KEY: ENC_KEY };

  let enterFetch!: () => void;
  let releaseFetch!: () => void;
  const entered = new Promise<void>((resolve) => { enterFetch = resolve; });
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const parkedFetch: typeof fetch = async () => {
    enterFetch();
    await gate;
    return PROFILE_OK('https://api.aipay.im');
  };

  // A starts first (no row yet → its version is NULL) and parks at
  // verification with api_key filled.
  const saveA = saveAipayCredentials(db, {
    requestId: 'p2a-save-a', subject: SUBJECT, env,
    form: form({ api_key: 'p2a-key-a' }),
    fetchImpl: parkedFetch,
  });
  await entered;

  // B completes while A is parked, writing a DIFFERENT field.
  const saveB = await saveAipayCredentials(db, {
    requestId: 'p2a-save-b', subject: SUBJECT, env,
    form: form({ webhook_secret: 'p2a-wh-b' }),
    fetchImpl: PROFILE_OK,
  });
  assert.equal(saveB.result, 'applied');

  releaseFetch();
  const resultA = await saveA;
  assert.equal(resultA.result, 'conflict');
  assert.match(resultA.error ?? '', /其他操作修改/);

  // B's field survived; A's field never landed; A claimed nothing.
  const status = await readAipayCredentials(db, env, { fresh: true });
  assert.equal(status.state, 'saved');
  assert.deepEqual(status.state === 'saved' ? status.fields : null, { webhookSecret: 'p2a-wh-b' });
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p2a-save-a'), 0);
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests WHERE request_id = ?', 'p2a-save-b'), 1);
});

// ---------------------------------------------------------------------------
// P2-4: the real entry points — scheduled() must run with the injected env
// ---------------------------------------------------------------------------

/** A minimal D1Like over the test database, so the Worker’s real entry
 * points (createD1Db(env.DB)) run against the same rows. */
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
      // The D1 contract: createD1Db.batch hands us ready-made statements,
      // each already bound — not raw {sql, params} pairs.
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

test('P2-4: scheduled() daily branch injects the D1-saved API key into reconcile', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = {
    DB: asD1(raw),
    EMAIL_ENC_KEY: ENC_KEY,
    AIPAY_RECONCILE_ENABLED: 'true',
    // deliberately NO AIPAY_API_KEY: only the D1 row can supply it.
  } as unknown as WorkerEnv;

  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-reconcile-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache(); // force the entry point to read D1 itself

  const calls: { url: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    if (url.includes('api.aipay.im')) return Response.json({ orders: [], nextPageCursor: null });
    return Response.json({}); // e.g. the directory retirement list
  });

  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    passThroughOnException: () => {},
  };
  await worker.scheduled({ cron: '30 4 * * *' } as ScheduledController, env, ctx as unknown as ExecutionContext);
  await Promise.allSettled(pending);

  const reconcile = calls.find((c) => c.url.includes('/v1/orders'));
  assert.ok(reconcile, `reconcile never reached AIPAY: ${JSON.stringify(calls)}`);
  assert.equal(reconcile.auth, 'Bearer d1-reconcile-key');
});

test('P2-4: scheduled() board-poll branch injects the D1 charity key', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = {
    DB: asD1(raw),
    EMAIL_ENC_KEY: ENC_KEY,
    // deliberately NO AIPAY_CHARITY_API_KEY: only the D1 row can supply it.
  } as unknown as WorkerEnv;

  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ charity_api_key: 'd1-charity-key-poll' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache(); // force the entry point to read D1 itself

  // One locally pending torch order: the poll must ask AIPAY about it.
  const now = new Date().toISOString();
  raw.prepare(
    `INSERT INTO billing_orders (merchant_order_id, purpose, subject_id, amount, asset, chain_key,
       status, aipay_reference, created_at, updated_at)
     VALUES (?, 'torch', 'example.com', '9.99', 'USDC', 'base', 'pending', ?, ?, ?)`,
  ).run('torch-poll-1', 'ap_pendingorder1', now, now);

  const calls: { url: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    // The order lookup answers 401: the poll records a failure, but the
    // Authorization header already proves which key reached it.
    return Response.json({ error: { code: 'unauthorized' } }, { status: 401 });
  });

  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    passThroughOnException: () => {},
  };
  await worker.scheduled({ cron: '*/10 * * * *' } as ScheduledController, env, ctx as unknown as ExecutionContext);
  await Promise.allSettled(pending);

  const poll = calls.find((c) => c.url.includes('/v1/orders/ap_pendingorder1'));
  assert.ok(poll, `board poll never reached AIPAY: ${JSON.stringify(calls)}`);
  assert.equal(poll.auth, 'Bearer d1-charity-key-poll');
  // The env itself never carried the key — it can only have come from D1.
  assert.equal((env as { AIPAY_CHARITY_API_KEY?: string }).AIPAY_CHARITY_API_KEY, undefined);
});

test('P2-4: default.fetch injects the D1 key into the request env', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  const env = {
    DB: asD1(raw),
    EMAIL_ENC_KEY: ENC_KEY,
    ADMIN_LOGIN_EMAIL: 'operator@example.com',
    ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
    // deliberately NO AIPAY_API_KEY: only the D1 row can supply it.
  } as unknown as WorkerEnv;

  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'd1-fetch-key' }), fetchImpl: PROFILE_OK,
  });
  assert.equal(saved.result, 'applied');
  invalidateAipayConfigCache(); // force the entry point to read D1 itself

  const calls: { url: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    return Response.json({ merchant: { shopName: 'Fetch Shop', recipientAddress: `0x${'c'.repeat(40)}` } });
  });

  const origin = 'https://afr.im';
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
  const login = await worker.fetch(new Request(origin + '/admin/login', {
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL!, password: env.ADMIN_LOGIN_SECRET! }),
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // /admin/aipay-profiles reads `env` directly (no withAipayConfig of its
  // own): only default.fetch's injection can put the D1 key into this request.
  const page = await worker.fetch(new Request(origin + '/admin/aipay-profiles', {
    headers: { Cookie: cookie },
  }), env, ctx as unknown as ExecutionContext);
  assert.equal(page.status, 200);

  const profile = calls.find((c) => c.url.includes('/v1/merchants/me'));
  assert.ok(profile, `profile verification never reached AIPAY: ${JSON.stringify(calls)}`);
  assert.equal(profile.auth, 'Bearer d1-fetch-key');
});

// ---------------------------------------------------------------------------
// P2 (audit round 5): verification must build its env from the save's OWN
// pre-read snapshot — never from the isolate cache, which another isolate's
// clear can leave holding a base URL the row no longer has.
// ---------------------------------------------------------------------------

test('P2: verification uses the save pre-read, not a stale cached base URL', async (t) => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  // The DEPLOYMENT base is off-allowlist: once the stored row is gone, a
  // verification that falls back to it must fail (safeBase) with NO request.
  const env = { EMAIL_ENC_KEY: ENC_KEY, AIPAY_BASE_URL: 'http://not-aipay.example' };

  // Seed a row carrying the ALLOWLISTED base + an old key (succeeds: the
  // form fills base_url, so verification uses the filled value).
  const seeded = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p2-old-key', base_url: 'https://api.aipay.im' }),
    fetchImpl: PROFILE_OK,
  });
  assert.equal(seeded.result, 'applied');

  // Prewarm the isolate cache with that saved state…
  invalidateAipayConfigCache();
  const warmed = await readAipayCredentials(db, env);
  assert.equal(warmed.state, 'saved');

  // …then ANOTHER isolate clears the row behind the cache's back.
  raw.prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?')
    .run('{"fields":[]}', AIPAY_CREDENTIALS_SETTING);

  // A save that fills only the new key: its own pre-read sees the cleared
  // row, so verification must fall back to the (invalid) deployment base —
  // the cached allowlisted base must not be used.
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return Response.json({ merchant: { shopName: 'P2 Shop', recipientAddress: `0x${'d'.repeat(40)}` } });
  };
  const claimsBefore = count(raw, 'SELECT count(*) AS n FROM admin_requests');
  const saved = await saveAipayCredentials(db, {
    requestId: crypto.randomUUID(), subject: SUBJECT, env,
    form: form({ api_key: 'p2-new-key' }),
    fetchImpl,
  });

  assert.equal(saved.result, 'conflict'); // pre-fix: cached valid base → applied
  assert.match(saved.error ?? '', /校验失败/);
  assert.equal(calls.length, 0, 'the invalid deployment base must send no request');
  assert.equal(count(raw, 'SELECT count(*) AS n FROM admin_requests'), claimsBefore, 'no claim was taken');
  const row = raw.prepare('SELECT value_json FROM admin_settings WHERE key = ?')
    .get(AIPAY_CREDENTIALS_SETTING) as { value_json: string };
  assert.equal(row.value_json, '{"fields":[]}', 'the cleared row was not overwritten');
});
