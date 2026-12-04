// src/admin-config.ts — the configuration status page of the administrator
// console (/admin/config): one read-only observability surface over every
// runtime binding this Worker reads.
//
// Contract of `renderConfigPage(env, savedFields?)`:
//   * pure and synchronous — env only: no database, no network, no clock;
//     the caller resolves the D1 side and passes it as presence data (the
//     overview: the saved field NAMES; the sub-page: ONE fresh decrypt
//     snapshot — see AipayConfigPageInput);
//   * secrets are reported by PRESENCE only ("已配置" / "未配置"): a secret
//     value must never reach the HTML, so this module never interpolates one
//     (the test pins that down with fake values); a field the console saved
//     in D1 is marked "后台已保存（状态见子页）" — this env-only overview
//     cannot verify the row's real state (decrypt ok? key present?), so it
//     never claims an enabled status; the sub-page owns it (names only,
//     never a value);
//   * every other variable is shown as its value, "未设置" when absent;
//   * the three deployment risks are alerted at the top of the page — the
//     Turnstile fail-open (src/turnstile.ts), the queue callback's 501
//     (src/index.ts, QUEUE_TOKEN unset) and the disabled daily AIPAY
//     reconcile (src/index.ts scheduled(), AIPAY_RECONCILE_ENABLED !== 'true');
//   * the only write surface is the link to the credential sub-page
//     (`/admin/config/aipay`, rendered by renderAipayConfigPage).
//
// The caller wraps the fragment in adminDocument(); this module only builds
// the body, starting with the section nav.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { renderAipaySlots, type AipaySlot } from './admin-aipay.ts';
import { adminAlert, adminField, adminForm, adminNav, adminPanel, adminTable } from './admin-ui.ts';
import { AIPAY_FIELD_META, type AipayCredentialsStatus, type AipayFieldMeta } from './aipay-config.ts';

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
      secret('AIPAY_BASE_URL', 'AIPAY API 基址（默认 https://api.aipay.im）；只报告是否配置，不显示其值'),
    ],
    note: 'AIPAY 凭证来源与启用状态见 AIPAY 配置子页 →',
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

function rowCell(env: ConfigEnv, row: ConfigRow, savedEnvKeys: ReadonlySet<string>): HtmlEscapedString {
  const raw = (env as Record<string, unknown>)[row.key];
  if (row.kind === 'binding') {
    return h`<td>${raw !== undefined && raw !== null ? '已绑定' : '未绑定'}</td>`;
  }
  if (row.kind === 'secret') {
    const configured = isConfigured(raw);
    const saved = savedEnvKeys.has(row.key);
    // The status reports the DEPLOYMENT binding's presence only. This
    // env-only overview cannot verify the D1 row (no database, no
    // decryption), so a saved row never upgrades the status to 已配置 —
    // a damaged ciphertext with EMAIL_ENC_KEY set and no deployment
    // fallback used to surface here as a false "已配置" (P1-c). The marker
    // names the source and points at the sub-page that owns the state
    // (P1-2): it never claims an enabled status by itself.
    const status = configured ? '已配置' : '未配置';
    const marker = saved ? ' · 后台已保存（状态见子页）' : '';
    return h`<td>${status}${marker}</td>`;
  }
  return h`<td>${isConfigured(raw) ? raw.trim() : '未设置'}</td>`;
}

function configRow(env: ConfigEnv, row: ConfigRow, savedEnvKeys: ReadonlySet<string>): HtmlEscapedString {
  return h`<tr><th scope="row"><code>${row.key}</code></th>${rowCell(env, row, savedEnvKeys)}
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
 *
 * `savedFields` are the AIPAY credential field names stored in D1 (presence
 * only, resolved by the caller): they mark the AIPAY rows "后台已保存" so the
 * operator can tell a console-saved credential from a deployment secret.
 */
export function renderConfigPage(env: ConfigEnv, savedFields: readonly string[] = []): HtmlEscapedString {
  const saved = new Set(savedFields);
  const savedEnvKeys = new Set(
    AIPAY_FIELD_META.filter(meta => saved.has(meta.field)).map(meta => meta.envKey),
  );
  return h`${adminNav('/admin/config')}
    ${riskAlerts(env)}
    <p class="muted">状态页：机密与凭证只报告是否配置，不回显其值；其余变量显示当前值。AIPAY 凭证的来源与启用状态见子页（子页读取设置表）。</p>
    <p><a href="/admin/config/aipay">AIPAY 凭证配置（后台保存，D1 加密存储）→</a></p>
    ${CONFIG_GROUPS.map(group => adminPanel(group.title, h`${adminTable(['变量', '状态 / 值', '说明'],
      group.rows.map(row => configRow(env, row, savedEnvKeys)))}${group.note ? h`<p class="muted">${group.note}</p>` : ''}`))}`;
}

// ---------------------------------------------------------------------------
// The credential sub-page (/admin/config/aipay)
// ---------------------------------------------------------------------------

export interface AipayConfigPageInput {
  /** The (injected) env: presence of the deployment bindings + EMAIL_ENC_KEY. */
  env: ConfigEnv;
  /** ONE fresh snapshot of the stored row (readAipayCredentials with
   * `{fresh:true}`): the source table derives BOTH the field presence and
   * the decrypt status from it — a separately cached second read could
   * combine into a stale "D1 已保存并生效" (P1-c). Absent = not read. */
  credentials?: AipayCredentialsStatus;
  /** Operators get the two write forms; a reader gets the state only. */
  canWrite: boolean;
  /** The resolved NOTICES text after a 303 redirect. */
  notice?: string;
  /** The live verification result — only rendered after ?verify=1. */
  slots?: AipaySlot[];
  fetchedAt?: string;
}

/** The source cell of one credential: D1 first, deployment secret as the
 * fallback — never a value, only where the effective one comes from. Both
 * branches come from the ONE `credentials` snapshot (P1-c): "已保存并生效"
 * is only ever claimed for a field the SAME read decrypted. A row that
 * exists but cannot be used falls back to the env truth here — the
 * page-level alert states the reason (a row that exists but cannot be used
 * must never read as "in effect", P1-2). */
function credentialSource(
  env: ConfigEnv,
  meta: AipayFieldMeta,
  status: AipayCredentialsStatus | undefined,
): string {
  if (status?.state === 'saved' && status.fields[meta.field]) return 'D1 已保存并生效（优先）';
  return isConfigured((env as Record<string, unknown>)[meta.envKey]) ? '部署环境 secret（兜底）' : '未配置';
}

/**
 * The `/admin/config/aipay` body: source table (presence only), the
 * seven-field save form, the live verification block, the verify button and
 * the independent clear form. Values are never echoed — an input is always
 * empty ("留空 = 不修改"), and the audit trail carries field names only.
 */
export function renderAipayConfigPage(input: AipayConfigPageInput): HtmlEscapedString {
  const { env, canWrite, credentials } = input;
  const encReady = isConfigured(env.EMAIL_ENC_KEY);

  const sourceTable = adminTable(
    ['字段', '当前来源', '用途与获取方式'],
    AIPAY_FIELD_META.map(meta => h`<tr>
      <th scope="row"><b>${meta.label}</b><br><code>${meta.envKey}</code></th>
      <td>${credentialSource(env, meta, credentials)}</td>
      <td class="muted">${meta.hint}</td></tr>`),
    '只报告来源，绝不回显已保存的值；D1 后台值优先，部署机密兜底，清除后自动回退。',
  );

  const saveForm = canWrite
    ? adminForm('/admin/config/aipay', crypto.randomUUID(),
      h`${AIPAY_FIELD_META.map(meta => adminField(
        `${meta.label}（${meta.envKey}）`,
        meta.field === 'baseUrl'
          ? h`<input type="text" name="${meta.name}" maxlength="200" autocomplete="off" spellcheck="false"
               placeholder="留空 = 不修改（默认 https://api.aipay.im）">`
          : h`<input type="password" name="${meta.name}" maxlength="512" autocomplete="off" spellcheck="false"
               placeholder="留空 = 不修改">`,
      ))}`,
      '验证并保存', '留空 = 不修改；新填写的 API Key 会先向 AIPAY 核验，全部通过才写入（失败不写）')
    : h`<p class="muted">当前账号为只读操作员：可以查看来源与核验，不能保存或清除凭证。</p>`;

  const clearForm = canWrite
    ? adminForm('/admin/config/aipay/clear', crypto.randomUUID(),
      h`<p class="muted">清除后台保存的全部字段（独立请求号、独立审计）。清除后本隔离最长 60 秒内可能仍用旧凭证；需立即停用请到 AIPAY 侧轮换 Key。</p>`,
      '清除已保存凭证（回退部署环境配置）')
    : '';

  return h`${adminNav('/admin/config')}
    ${input.notice ? adminAlert('ok', input.notice) : ''}
    ${encReady ? '' : adminAlert('error', 'EMAIL_ENC_KEY 未配置：无法保存或清除后台凭证，D1 中已保存的值也不会被使用（fail-closed）——当前全部回退部署环境配置。')}
    ${credentials?.state === 'blocked' && credentials.reason === 'decrypt_failed'
      ? adminAlert('error', 'D1 中已保存的凭证当前不可用：解密失败（加密密钥可能已更换）——运行时全部回退部署环境配置（未配置的字段即为未配置）。可在下方「清除」该损坏行后重新保存。')
      : ''}
    ${credentials?.state === 'blocked' && credentials.reason === 'read_failed'
      ? adminAlert('error', '设置表暂时读取失败：字段来源可能过期或不完整，请刷新本页重试。')
      : ''}
    ${adminAlert('warn', 'Webhook 密钥必须与 AIPAY 侧配置完全一致，否则回调验签失败、付款不会自动确认；漏单由每日对账（AIPAY_RECONCILE_ENABLED）兜底补发。')}
    ${input.slots ? adminPanel('AIPAY 商户核验结果', h`${renderAipaySlots(input.slots, input.fetchedAt)}
      <p class="muted">实时拉取，只读操作：不写设置、不写审计、不占请求号。</p>`) : ''}
    ${adminPanel('当前字段来源（不回显值）', sourceTable)}
    ${adminPanel('保存 AIPAY 凭证', h`${saveForm}
      <p class="muted">获取位置：AIPAY 商户后台 → API Keys / Webhook 密钥。AIPAY 侧只需 API Key，无需商户 ID（商户档案由 Key 自动带出店名与收款地址）。</p>
      <p class="muted">保存后最多 1 分钟全网生效（隔离缓存 60 秒）；审计记录字段名与变更前后密文（密文需持加密密钥方可解读）；页面、日志与响应绝不回显值。</p>`)}
    ${adminPanel('核验收款地址', h`<form method="get" action="/admin/config/aipay">
        <input type="hidden" name="verify" value="1">
        <button type="submit" class="btn-primary">立即核验收款地址</button>
      </form>
      <p class="muted">实时拉取三个商户的店名与收款地址（只读）；核验用的是当前生效的凭证（D1 优先）。</p>
      <form method="get" action="/admin/config"><button type="submit">返回配置状态</button></form>`)}
    ${clearForm ? adminPanel('清除已保存凭证', clearForm) : ''}`;
}
