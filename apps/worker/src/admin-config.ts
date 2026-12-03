// src/admin-config.ts — the configuration status page of the administrator
// console (/admin/config): one read-only observability surface over every
// runtime binding this Worker reads.
//
// Contract of `renderConfigPage(env)`:
//   * pure and synchronous — env only: no database, no network, no clock;
//   * secrets are reported by PRESENCE only ("已配置" / "未配置"): a secret
//     value must never reach the HTML, so this module never interpolates one
//     (the test pins that down with fake values);
//   * every other variable is shown as its value, "未设置" when absent;
//   * the three deployment risks are alerted at the top of the page — the
//     Turnstile fail-open (src/turnstile.ts), the queue callback's 501
//     (src/index.ts, QUEUE_TOKEN unset) and the disabled daily AIPAY
//     reconcile (src/index.ts scheduled(), AIPAY_RECONCILE_ENABLED !== 'true').
//
// The caller wraps the fragment in adminDocument(); this module only builds
// the body, starting with the section nav.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { adminAlert, adminNav, adminPanel, adminTable } from './admin-ui.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

// ---------------------------------------------------------------------------
// The env contract
// ---------------------------------------------------------------------------

/** Every binding the config page reports. All optional strings — the page is
 * a projection of whatever the deployment injects; `KV` is only an existence
 * check (its shape belongs to src/rate-limit.ts and is never read here). */
export interface ConfigEnv {
  // security & login
  TURNSTILE_SECRET?: string;
  ADMIN_LOGIN_SECRET?: string;
  ADMIN_LOGIN_EMAIL?: string;
  ADMIN_ACCESS_ISSUER?: string;
  ADMIN_ACCESS_AUD?: string;
  ADMIN_ACCESS_READERS?: string;
  ADMIN_ACCESS_OPERATORS?: string;
  // queue & dispatch
  QUEUE_TOKEN?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  /** Rate-limiter counter store. Existence check only. */
  KV?: unknown;
  // mail channels
  EMAIL_ENC_KEY?: string;
  RESEND_API_KEY?: string;
  SMTP_USERNAME?: string;
  SMTP_PASSWORD?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURITY?: string;
  SMTP_FROM?: string;
  SMTP_REPLY_TO?: string;
  EMAIL_FROM?: string;
  // AIPAY
  AIPAY_API_KEY?: string;
  AIPAY_WEBHOOK_SECRET?: string;
  AIPAY_CHARITY_API_KEY?: string;
  AIPAY_CHARITY_WEBHOOK_SECRET?: string;
  AIPAY_PROMO_API_KEY?: string;
  AIPAY_PROMO_WEBHOOK_SECRET?: string;
  AIPAY_RECONCILE_ENABLED?: string;
  AIPAY_BASE_URL?: string;
  // site & switches
  PUBLIC_SITE_URL?: string;
  BUILD_FACTS_URL?: string;
  ADS_SALES_OPEN?: string;
  PAID_SALES_OPEN?: string;
}

// ---------------------------------------------------------------------------
// The groups
// ---------------------------------------------------------------------------

type ConfigRowKind = 'secret' | 'value' | 'binding';

interface ConfigRow {
  key: string;
  kind: ConfigRowKind;
  /** A short Chinese description — never the value itself. */
  note: string;
}

interface ConfigGroup {
  title: string;
  rows: ConfigRow[];
  /** An optional muted line under the group's table. */
  note?: string;
}

const secret = (key: string, note: string): ConfigRow => ({ key, kind: 'secret', note });
const plain = (key: string, note: string): ConfigRow => ({ key, kind: 'value', note });

const CONFIG_GROUPS: ConfigGroup[] = [
  {
    title: '安全与登录',
    rows: [
      secret('TURNSTILE_SECRET', 'Cloudflare Turnstile siteverify 机密；机密缺失时人机校验放行（fail-open，见 turnstile.ts）'),
      secret('ADMIN_LOGIN_SECRET', '后台自助登录的密码（admin-login.ts）'),
      plain('ADMIN_LOGIN_EMAIL', '后台自助登录的邮箱账号'),
      plain('ADMIN_ACCESS_ISSUER', 'Cloudflare Access 团队域名，后台 JWT 的签发者'),
      plain('ADMIN_ACCESS_AUD', 'Access 应用的 audience 标签'),
      plain('ADMIN_ACCESS_READERS', '只读操作员名单（Access sub，逗号/空白分隔）'),
      plain('ADMIN_ACCESS_OPERATORS', '可写操作员名单（Access sub，逗号/空白分隔）'),
    ],
  },
  {
    title: '队列与派发',
    rows: [
      secret('QUEUE_TOKEN', '队列回调、internal sync 与 cron-report 的共享令牌（X-Queue-Token 头）'),
      secret('GITHUB_DISPATCH_TOKEN', '触发 GitHub Actions scan.yml 派发；缺失时派发推迟到每日 cron'),
      { key: 'KV', kind: 'binding', note: '限流计数器的 KV 绑定（只检查存在性，不读内容）' },
    ],
  },
  {
    title: '邮件通道',
    rows: [
      secret('EMAIL_ENC_KEY', '站主邮箱存取的 AES-GCM / HMAC 派生密钥；缺失时站主邮箱端点返回 503'),
      secret('RESEND_API_KEY', 'Resend 出站 API key（第一通道）'),
      secret('SMTP_USERNAME', 'SMTP 认证用户名（服务器可接受无认证）'),
      secret('SMTP_PASSWORD', 'SMTP 认证密码'),
      plain('SMTP_HOST', 'SMTP 服务器主机（第二通道）'),
      plain('SMTP_PORT', 'SMTP 端口（465 = 隐式 TLS；25 被平台封锁）'),
      plain('SMTP_SECURITY', '传输安全：starttls（默认）/ ssl / none'),
      plain('SMTP_FROM', 'SMTP 发件人地址（缺它不发信）'),
      plain('SMTP_REPLY_TO', 'SMTP 回信地址（可选）'),
      plain('EMAIL_FROM', '站主通知邮件的发件人（默认 notifications@afr.im）'),
    ],
    note: '入站邮件自动处置开关 TRUSTED_SENDER_DOMAINS 配置在 mail-worker（apps/mail-worker/wrangler.toml），本 Worker 不可读。',
  },
  {
    title: 'AIPAY',
    rows: [
      secret('AIPAY_API_KEY', '主商户 key（Pro / Data API / 广告下单与对账）'),
      secret('AIPAY_WEBHOOK_SECRET', '主商户 webhook 验签'),
      secret('AIPAY_CHARITY_API_KEY', '公益商户 key（火把助推 CHARITY_POOL）'),
      secret('AIPAY_CHARITY_WEBHOOK_SECRET', '公益商户 webhook 验签'),
      secret('AIPAY_PROMO_API_KEY', '推广商户 key（PROMO_WALLET）'),
      secret('AIPAY_PROMO_WEBHOOK_SECRET', '推广商户 webhook 验签'),
      plain('AIPAY_RECONCILE_ENABLED', '每日对账开关：取值 true（且主商户 key 存在）才在每日 cron 执行对账'),
      plain('AIPAY_BASE_URL', 'AIPAY API 基址（默认 https://api.aipay.im）'),
    ],
  },
  {
    title: '站点与开关',
    rows: [
      plain('PUBLIC_SITE_URL', '公开站点基址（magic link、报告链接）'),
      plain('BUILD_FACTS_URL', '数据面快照 URL（监控看板读取）'),
      plain('ADS_SALES_OPEN', '广告位自助售卖总开关（回退默认关）'),
      plain('PAID_SALES_OPEN', '火把与推广售卖总开关（回退默认关）'),
    ],
  },
];

/** The secret keys, in group order — presence is all the page reports. */
export const CONFIG_SECRET_KEYS: readonly string[] =
  CONFIG_GROUPS.flatMap(group => group.rows.filter(row => row.kind === 'secret').map(row => row.key));

/** The non-secret keys, in group order — their values are rendered as-is. */
export const CONFIG_VALUE_KEYS: readonly string[] =
  CONFIG_GROUPS.flatMap(group => group.rows.filter(row => row.kind === 'value').map(row => row.key));

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** A non-empty string counts as configured; whitespace does not. */
function isConfigured(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim() !== '';
}

function rowCell(env: ConfigEnv, row: ConfigRow): HtmlEscapedString {
  const raw = (env as Record<string, unknown>)[row.key];
  if (row.kind === 'binding') {
    return h`<td>${raw !== undefined && raw !== null ? '已绑定' : '未绑定'}</td>`;
  }
  if (row.kind === 'secret') {
    return h`<td>${isConfigured(raw) ? '已配置' : '未配置'}</td>`;
  }
  return h`<td>${isConfigured(raw) ? raw.trim() : '未设置'}</td>`;
}

function configRow(env: ConfigEnv, row: ConfigRow): HtmlEscapedString {
  return h`<tr><th scope="row"><code>${row.key}</code></th>${rowCell(env, row)}
    <td class="muted">${row.note}</td></tr>`;
}

/** The deployment risks, in reading order. Empty when everything is set. */
function riskAlerts(env: ConfigEnv): HtmlEscapedString[] {
  const alerts: HtmlEscapedString[] = [];
  if (!isConfigured(env.TURNSTILE_SECRET)) {
    alerts.push(adminAlert('warn',
      h`TURNSTILE_SECRET 未配置：人机校验 fail-open（turnstile.ts 在机密缺失时直接放行），公开提交端点（POST /api/v1/submissions、/api/v1/search-scan 等）不受人机校验保护。`));
  }
  if (!isConfigured(env.QUEUE_TOKEN)) {
    // The 501 is literal in src/index.ts (POST /api/v1/queue/:domain/done);
    // the other two endpoints reject on the same missing token (401).
    alerts.push(adminAlert('warn',
      h`QUEUE_TOKEN 未配置：队列回调 POST /api/v1/queue/:domain/done 返回 501（not_configured）；internal sync（POST /api/v1/_internal/sync）与 cron-report 也没有可比对的令牌。`));
  }
  if (env.AIPAY_RECONCILE_ENABLED !== 'true') {
    alerts.push(adminAlert('warn',
      h`AIPAY_RECONCILE_ENABLED 非 'true'：每日 AIPAY 对账未开启，AIPAY 已确认而本地账本未知的订单不会被自动补发。`));
  }
  return alerts;
}

/**
 * The whole `/admin/config` body: nav, the risk alerts, then one panel per
 * group. Pure and synchronous — the caller wraps it in adminDocument().
 */
export function renderConfigPage(env: ConfigEnv): HtmlEscapedString {
  return h`${adminNav('/admin/config')}
    ${riskAlerts(env)}
    <p class="muted">只读状态页：纯 env 投影，无数据库、无网络请求；机密只报告是否配置，不回显其值；其余变量显示当前值。</p>
    ${CONFIG_GROUPS.map(group => adminPanel(group.title, h`${adminTable(['变量', '状态 / 值', '说明'],
      group.rows.map(row => configRow(env, row)))}${group.note ? h`<p class="muted">${group.note}</p>` : ''}`))}`;
}
