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
import { test } from 'node:test';
import {
  CONFIG_SECRET_KEYS,
  CONFIG_VALUE_KEYS,
  renderConfigPage,
} from '../src/admin-config.ts';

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
    AIPAY_BASE_URL: 'https://api.aipay.im',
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

  assert.equal(CONFIG_SECRET_KEYS.length, 14);
  assert.equal(CONFIG_VALUE_KEYS.length, 17);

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
