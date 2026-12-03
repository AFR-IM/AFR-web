// src/admin-notify.ts — the mail & notification observability sub-page of the
// monitoring board (coverage audit P1-6, domain D), plus the one console
// write the dead letter needed: requeueing a `failed` outbox row.
//
// The board answers the question an owner actually asks — "why did I not get
// my verification / score mail?" — from the three tables that know:
//
//   notify_outbox   one row per queued event: status, attempts, last_error,
//                   and the masked recipient (decrypted only to be masked;
//                   an unreadable or missing mailbox degrades to `***`/`—`)
//   mail_quota      the natural-day counters behind the two daily budgets —
//                   50/day globally and 3/day per domain (mail-quota.ts is
//                   the single source of those numbers, never re-typed here)
//   inbound_mail    the mail-worker's inbound rows (same D1 database); the
//                   table is created by apps/mail-worker/schema.sql, so a
//                   database without it reports "unavailable" instead of
//                   breaking the page.
//   mail_cooldown   one row per recently mailed recipient (hash only) — the
//                   board shows how many rows exist and the latest send time,
//                   never the recipient hash itself.
//
// The one write is `retryNotifyOutbox` (migrations/admin-notify-retry.sql):
// it only moves a `failed` row back to `pending` — the outbox drain of the
// next sync or daily job performs the actual delivery, never this call.
//
// Pagination mirrors `/admin/audit`: LIMIT/OFFSET over `id DESC`, a status
// filter, and links that carry the filter along.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { decryptEmail, maskEmail, DEFAULT_FROM, NOTIFY_MAX_ATTEMPTS } from './email.ts';
import { DEFAULT_MAIL_QUOTA_LIMITS, mailQuotaDay } from './mail-quota.ts';
import { describeSmtpProblem } from './mail-smtp.ts';
import { adminAlert, adminForm, adminNav, adminPanel, adminStat, adminTable } from './admin-ui.ts';
import { requestReserved, reserveRequestStatement } from './admin-audit.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Rows per page of the outbox table (same window as the audit page). */
const PAGE_SIZE = 50;
/** Per-domain quota rows shown on the board. */
const QUOTA_DOMAIN_LIMIT = 20;
/** Inbound rows counted for the "last 24 h" figure. */
const INBOUND_WINDOW_HOURS = 24;

/** The outbox states a row can be filtered by. */
export const NOTIFY_STATUSES = ['pending', 'sent', 'failed'] as const;

const HOUR_MS = 3600000;

export interface OutboxRow {
  id: number;
  domain: string;
  event_type: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string | null;
  sent_at: string | null;
  /** `a***@example.com`, `***` (unreadable) or `—` (no mailbox). Never plaintext. */
  recipient_masked: string;
}

export interface QuotaRow {
  key: string;
  count: number;
}

export interface NotifyBoard {
  outbox: OutboxRow[];
  page: number;
  pageSize: number;
  total: number;
  pages: number;
  /** The filter as received, echoed into the form and the pager links. */
  status: string;
  quota: {
    day: string;
    globalUsed: number;
    globalLimit: number;
    domainLimit: number;
    domains: QuotaRow[];
    /** Domains already at (or over) the per-domain budget today. */
    atLimit: number;
  };
  delivery: {
    sent: number;
    failed: number;
    pending: number;
    total: number;
    /** sent / (sent + failed); null when nothing was ever attempted. */
    successRate: number | null;
    createdToday: number;
  };
  /** null when the inbound_mail table is not present in this database. */
  inbound: { total: number; last24h: number; lastAt: string | null } | null;
  /** Rows in mail_cooldown. The recipient hash never leaves this query. */
  cooldown: { count: number; latest: string | null };
}

interface OutboxSqlRow {
  id: number;
  domain: string;
  event_type: string | null;
  status: string | null;
  attempts: number | null;
  last_error: string | null;
  created_at: string | null;
  sent_at: string | null;
  email_cipher: string | null;
}

interface CountRow {
  n: number;
}

interface StatusCountRow {
  status: string | null;
  n: number;
}

interface QuotaSqlRow {
  scope: string;
  key: string;
  count: number | null;
}

interface CooldownRow {
  n: number;
  latest: string | null;
}

/**
 * Mask a stored mailbox. The ciphertext is decrypted only here, the plaintext
 * exists only as the argument of `maskEmail` and is never rendered, logged or
 * stored — the same contract as the owners board.
 */
async function maskStored(cipher: string | null, secret: string | undefined): Promise<string> {
  if (!cipher) return '—';
  if (!secret) return '***';
  try {
    return maskEmail(await decryptEmail(cipher, secret));
  } catch {
    return '***';
  }
}

/** Read the whole board. `now` is injectable for tests only. */
export async function readNotifyBoard(
  db: Db,
  query: { status?: string; page?: number } = {},
  emailSecret?: string,
  now: Date = new Date(),
): Promise<NotifyBoard> {
  const rawStatus = (query.status ?? '').trim();
  const status = (NOTIFY_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus : '';
  const where = status ? 'WHERE o.status = ?' : '';
  const whereParams: SqlParam[] = status ? [status] : [];

  const [count, statusCounts, todayCreated, quotaRows, inbound, cooldown] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n FROM notify_outbox o ${where}`).get<CountRow>(...whereParams),
    db
      .prepare('SELECT status, COUNT(*) AS n FROM notify_outbox GROUP BY status')
      .all<StatusCountRow>(),
    db
      .prepare('SELECT COUNT(*) AS n FROM notify_outbox WHERE substr(created_at, 1, 10) = ?')
      .get<CountRow>(mailQuotaDay(now)),
    db
      .prepare('SELECT scope, key, count FROM mail_quota WHERE day = ?')
      .all<QuotaSqlRow>(mailQuotaDay(now)),
    readInbound(db, now),
    // Counts and timestamps only — the recipient_hash column is the primary
    // key of this table and is never selected into the board.
    db
      .prepare('SELECT COUNT(*) AS n, MAX(last_sent_at) AS latest FROM mail_cooldown')
      .get<CooldownRow>(),
  ]);

  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const requested = Math.floor(query.page ?? 1);
  const page = Math.max(1, Math.min(pages, Number.isFinite(requested) ? requested : 1));

  const rows = await db
    .prepare(
      `SELECT o.id, o.domain, o.event_type, o.status, o.attempts, o.last_error,
              o.created_at, o.sent_at, m.email_cipher
       FROM notify_outbox o
       LEFT JOIN owner_emails m ON m.domain = o.domain
       ${where}
       ORDER BY o.id DESC LIMIT ? OFFSET ?`,
    )
    .all<OutboxSqlRow>(...whereParams, PAGE_SIZE, (page - 1) * PAGE_SIZE);

  const outbox: OutboxRow[] = [];
  for (const row of rows) {
    outbox.push({
      id: Number(row.id),
      domain: row.domain,
      event_type: row.event_type ?? 'score_change',
      status: row.status ?? 'pending',
      attempts: Number(row.attempts ?? 0),
      last_error: row.last_error,
      created_at: row.created_at,
      sent_at: row.sent_at,
      recipient_masked: await maskStored(row.email_cipher, emailSecret),
    });
  }

  const byStatus = new Map<string, number>();
  for (const row of statusCounts) byStatus.set(row.status ?? '', Number(row.n));
  const sent = byStatus.get('sent') ?? 0;
  const failed = byStatus.get('failed') ?? 0;
  const pending = byStatus.get('pending') ?? 0;
  const attempted = sent + failed;

  let globalUsed = 0;
  const domains: QuotaRow[] = [];
  for (const row of quotaRows) {
    const count2 = Number(row.count ?? 0);
    if (row.scope === 'global' && row.key === 'all') globalUsed = count2;
    else if (row.scope === 'domain') domains.push({ key: row.key, count: count2 });
  }
  domains.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const domainLimit = DEFAULT_MAIL_QUOTA_LIMITS.perDomainDaily;
  const atLimit = domains.filter(row => row.count >= domainLimit).length;

  return {
    outbox,
    page,
    pageSize: PAGE_SIZE,
    total,
    pages,
    status,
    quota: {
      day: mailQuotaDay(now),
      globalUsed,
      globalLimit: DEFAULT_MAIL_QUOTA_LIMITS.globalDaily,
      domainLimit,
      domains: domains.slice(0, QUOTA_DOMAIN_LIMIT),
      atLimit,
    },
    delivery: {
      sent,
      failed,
      pending,
      total: sent + failed + pending,
      successRate: attempted === 0 ? null : Math.round((sent / attempted) * 10000) / 10000,
      createdToday: Number(todayCreated?.n ?? 0),
    },
    inbound,
    cooldown: {
      count: Number(cooldown?.n ?? 0),
      latest: cooldown?.latest ?? null,
    },
  };
}

/**
 * The inbound counters. `inbound_mail` belongs to the mail worker's schema
 * (same D1 database), so a database that never ran it must not break the
 * console — it reports `null` and the page says the table is absent.
 */
async function readInbound(db: Db, now: Date): Promise<NotifyBoard['inbound']> {
  const since = new Date(now.getTime() - INBOUND_WINDOW_HOURS * HOUR_MS).toISOString();
  try {
    const [total, recent, last] = await Promise.all([
      db.prepare('SELECT COUNT(*) AS n FROM inbound_mail').get<CountRow>(),
      db.prepare('SELECT COUNT(*) AS n FROM inbound_mail WHERE received_at >= ?').get<CountRow>(since),
      db.prepare('SELECT MAX(received_at) AS at FROM inbound_mail').get<{ at: string | null }>(),
    ]);
    return {
      total: Number(total?.n ?? 0),
      last24h: Number(recent?.n ?? 0),
      lastAt: last?.at ?? null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Channel configuration (coverage audit P1-6, second block)
// ---------------------------------------------------------------------------

/** The outbound bindings this block reads. Every field is optional: a
 * database-less or secret-less deployment simply reports "not configured". */
export type MailChannelEnv = {
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURITY?: string;
  SMTP_USERNAME?: string;
  SMTP_PASSWORD?: string;
  SMTP_FROM?: string;
};

export interface MailChannels {
  resend: {
    configured: boolean;
    /** The configured sender address, or the library default. Never a key. */
    from: string;
  };
  smtp: {
    status: 'configured' | 'missing' | 'invalid';
    host: string;
    port: string;
    security: string;
    from: string;
    /** Presence flags only — a user name and a password are credentials. */
    usernameConfigured: boolean;
    passwordConfigured: boolean;
  };
}

/**
 * Describe the two outbound channels from the bindings.
 *
 * Only presence and non-secret fields leave this function: host, port,
 * transport security and the sender addresses are plain configuration, the
 * API key and the SMTP password are reduced to a boolean. Nothing here ever
 * returns a key, a password or a user name, so the rendered page cannot leak
 * one by construction.
 */
export function describeMailChannels(env: MailChannelEnv | undefined): MailChannels {
  const source = env ?? {};
  const problem = describeSmtpProblem(source);
  const configuredFrom = (source.EMAIL_FROM ?? '').trim();
  const smtpFrom = (source.SMTP_FROM ?? '').trim();
  return {
    resend: {
      configured: Boolean(source.RESEND_API_KEY),
      from: configuredFrom || DEFAULT_FROM,
    },
    smtp: {
      status: problem === 'ok' ? 'configured' : problem === 'not_configured' ? 'missing' : 'invalid',
      host: (source.SMTP_HOST ?? '').trim() || '—',
      port: (source.SMTP_PORT ?? '').trim() || '587（默认）',
      security: (source.SMTP_SECURITY ?? '').trim().toLowerCase() || 'starttls（默认）',
      from: smtpFrom || '—',
      usernameConfigured: Boolean((source.SMTP_USERNAME ?? '').trim()),
      passwordConfigured: Boolean(source.SMTP_PASSWORD),
    },
  };
}

const SMTP_STATUS_LABEL: Record<MailChannels['smtp']['status'], string> = {
  configured: '已配置',
  missing: '未配置',
  invalid: '配置不完整',
};

/** The channel table: no secret value is ever part of this markup. */
function renderChannels(channels: MailChannels): HtmlEscapedString {
  const present = (value: boolean): string => (value ? '已配置' : '未配置');
  const rows = [
    h`<tr>
      <th scope="row">Resend</th>
      <td>${channels.resend.configured ? '已配置' : '未配置'}</td>
      <td>发件地址：${channels.resend.from}</td>
      <td>RESEND_API_KEY：${present(channels.resend.configured)}</td>
    </tr>`,
    h`<tr>
      <th scope="row">SMTP</th>
      <td>${SMTP_STATUS_LABEL[channels.smtp.status]}</td>
      <td>主机：${channels.smtp.host} · 端口：${channels.smtp.port} · 加密：${channels.smtp.security} · 发件地址：${channels.smtp.from}</td>
      <td>SMTP_USERNAME：${present(channels.smtp.usernameConfigured)} · SMTP_PASSWORD：${present(channels.smtp.passwordConfigured)}</td>
    </tr>`,
  ];
  return h`${adminTable(['通道', '状态', '非密钥配置', '凭据（只报是否配置）'], rows)}
    <p class="muted">本页纯读：密钥与密码（RESEND_API_KEY / SMTP_PASSWORD / SMTP_USERNAME）永远只显示是否配置，不显示值；
      最近一次出站结果见下方投递明细与投递失败记录。</p>`;
}

// ---------------------------------------------------------------------------
// The one write: requeue a dead-letter row (coverage audit gap ⚠️9)
// ---------------------------------------------------------------------------

/** The replay key of an action. Empty when the caller sent nothing usable.
 * Same contract as admin-content.ts's `normalizeRequestId` (a shared copy
 * would drag the whole content module into this one). */
function normalizeRequestId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const id = raw.trim().toLowerCase();
  return id.length > 0 && id.length <= 128 ? id : '';
}

/** The authenticated operator. Never taken from the request body. */
function normalizeSubject(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const subject = raw.trim();
  return subject.length > 0 && subject.length <= 256 ? subject : '';
}

/** True when the failure was the replay key (unique index) rather than a bug. */
function isReplayViolation(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /UNIQUE constraint failed|append-only/i.test(message);
}

/** How many audit rows an action really landed — the view itself reports no
 * rowcount to the caller (a 0-row INSTEAD OF INSERT just changes nothing), so
 * the receipt is counted back after the batch, same as admin-commercial. */
async function landedCount(db: Db, requestId: string, action: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE request_id = ? AND action = ?')
    .get<{ n: number }>(requestId, action);
  return Number(row?.n ?? 0);
}

/**
 * Put one `failed` notify_outbox row back into the queue (admin-notify-retry).
 *
 * Fail-closed: only a row that is still `failed` can be requeued — a
 * `pending` row is already in the drain and a `sent` row is done, so either
 * answers `conflict` without touching the state. `last_error` survives on
 * purpose (the trace of the last failure) and is cleared by the next
 * successful delivery.
 *
 * Nothing is sent here: the claim, the audit row and the state flip land in
 * one db.batch, and the next sync / daily outbox drain picks the pending row
 * up. Replaying the same request id answers `replayed` with no second audit
 * row; a request id whose row changed nothing still keeps its claim (a
 * receipt), which is why the landing is confirmed by counting the
 * `notify.retry` audit row rather than by trusting the insert.
 */
export async function retryNotifyOutbox(
  db: Db,
  input: { id: number; requestId: string; subject: string },
): Promise<{ result: 'ok' | 'conflict' | 'replayed' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const id = input.id;
  if (!requestId || !subject || !Number.isSafeInteger(id) || id < 1) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'notify.retry', subject }),
    {
      sql: `INSERT INTO admin_notify_retry (request_id, subject, notify_id, note)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, id, ''],
    },
  ];
  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed' };
    }
    throw error;
  }
  if ((await landedCount(db, requestId, 'notify.retry')) !== 1) return { result: 'conflict' };
  return { result: 'ok' };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The `/admin/monitor/notify` body: channels, quota, delivery, inbound, outbox page.
 *
 * `canWrite` (default false, so every existing caller keeps the read-only
 * page) adds the per-row requeue form for `failed` rows. The form carries a
 * fresh `crypto.randomUUID()` request id in its hidden `request_id` field —
 * the same convention every other console GET panel uses, so a double submit
 * replays instead of requeueing twice.
 */
export function renderNotifyBoard(
  board: NotifyBoard,
  channels?: MailChannels,
  canWrite = false,
): HtmlEscapedString {
  const link = (target: number): string => {
    const params = new URLSearchParams();
    if (board.status) params.set('status', board.status);
    if (target > 1) params.set('page', String(target));
    const query = params.toString();
    return query ? `/admin/monitor/notify?${query}` : '/admin/monitor/notify';
  };

  const filterForm = h`<form method="get" action="/admin/monitor/notify">
    <label>状态 <select name="status">
      <option value=""${board.status === '' ? h` selected` : ''}>全部</option>
      ${NOTIFY_STATUSES.map(value =>
        h`<option value="${value}"${value === board.status ? h` selected` : ''}>${value}</option>`)}
    </select></label>
    <button type="submit" class="btn-primary">筛选</button>
    <a href="/admin/monitor/notify">清除条件</a>
  </form>`;

  const rows = board.outbox.map(entry => h`<tr>
    <th scope="row">${entry.id}</th>
    <td>${entry.created_at ?? ''}</td>
    <td>${entry.domain}</td>
    <td>${entry.event_type}</td>
    <td>${entry.recipient_masked}</td>
    <td>${entry.status}</td>
    <td>${entry.attempts}</td>
    <td>${entry.last_error ?? ''}</td>
    <td>${entry.sent_at ?? ''}</td>
    ${canWrite
      ? h`<td>${entry.status === 'failed'
        ? adminForm(
            '/admin/monitor/notify/retry',
            crypto.randomUUID(),
            h`<input type="hidden" name="notify_id" value="${entry.id}">`,
            '重新投递',
            `重新投递 #${entry.id}`,
          )
        : ''}</td>`
      : ''}
  </tr>`);
  const headers = canWrite
    ? ['编号', '入队时间', '域名', '事件', '收件人（掩码）', '状态', '尝试', '最近错误', '发送时间', '操作']
    : ['编号', '入队时间', '域名', '事件', '收件人（掩码）', '状态', '尝试', '最近错误', '发送时间'];
  const table = adminTable(
    headers,
    rows,
    `notify_outbox 最近 ${board.pageSize} 条，按编号倒序；投递失败只落在 last_error（最多 ${NOTIFY_MAX_ATTEMPTS} 次尝试后转 failed）。${canWrite ? '只有 failed 行提供重投。' : ''}`,
  );

  const hasPrev = board.page > 1;
  const hasNext = board.page < board.pages;
  const pager = h`<p class="muted">第 ${board.page} / ${board.pages} 页 · 共 ${board.total} 条${
    board.status ? '（已筛选）' : ''}</p>
    ${hasPrev || hasNext ? h`<p>${hasPrev ? h`<a href="${link(board.page - 1)}">上一页</a>` : ''}
    ${hasPrev && hasNext ? ' · ' : ''}${hasNext ? h`<a href="${link(board.page + 1)}">下一页</a>` : ''}</p>` : ''}`;

  const quota = board.quota;
  const quotaStats = h`<div class="stats">
    ${adminStat('全局已用 / 配额', `${quota.globalUsed} / ${quota.globalLimit}`, `UTC 日 ${quota.day}`)}
    ${adminStat('接近上限的域', String(quota.atLimit), `每域 ${quota.domainLimit} / 日`)}
    ${adminStat('今日新增事件', String(board.delivery.createdToday))}
  </div>`;
  const quotaRows = quota.domains.map(row => h`<tr>
    <th scope="row">${row.key}</th>
    <td>${row.count} / ${quota.domainLimit}</td>
    <td>${row.count >= quota.domainLimit ? h`<span class="error">已打满（后续邮件会被拒）</span>` : ''}</td>
  </tr>`);
  const quotaTable = adminTable(
    ['域（配额键）', '今日已用 / 配额', '状态'],
    quotaRows,
    `按今日用量排序，最多 ${QUOTA_DOMAIN_LIMIT} 个域；未出现的域今日用量为 0。`,
  );

  const rate = board.delivery.successRate;
  const deliveryStats = h`<div class="stats">
    ${adminStat('已发送', String(board.delivery.sent))}
    ${adminStat('失败', String(board.delivery.failed))}
    ${adminStat('待发', String(board.delivery.pending))}
    ${adminStat('发送成功率', rate === null ? '—' : `${(rate * 100).toFixed(2)}%`,
      rate === null ? '尚无尝试记录' : 'sent / (sent + failed)')}
  </div>`;

  const cooldown = h`<p class="muted">冷却记录 ${board.cooldown.count} 条 · 最近 ${board.cooldown.latest ?? '—'}；每收件人 10 分钟冷却，仅存哈希，不展示地址。</p>`;

  const inbound = board.inbound
    ? h`<div class="stats">
        ${adminStat('入站累计', String(board.inbound.total))}
        ${adminStat('近 24 小时', String(board.inbound.last24h))}
        ${adminStat('最近一封', board.inbound.lastAt ?? '—')}
      </div>`
    : adminAlert('warn', '本数据库没有 inbound_mail 表（apps/mail-worker/schema.sql 未应用），入站计数不可读。');

  return h`${adminNav('/admin/monitor')}
    <p><a href="/admin/monitor">← 返回监控看板</a></p>
    ${channels ? adminPanel('通道配置（只读）', renderChannels(channels)) : ''}
    ${adminPanel('今日邮件配额（mail_quota，UTC 日）', h`${quotaStats}${quotaTable}
      <p class="muted">口径与 mail-quota.ts 一致：全局 ${quota.globalLimit} 封 / 日、每域 ${quota.domainLimit} 封 / 日，另有每收件人 10 分钟冷却（该表只存哈希，不在此页展示）。</p>`)}
    ${adminPanel('通知投递（notify_outbox 汇总）', h`${deliveryStats}${cooldown}`)}
    ${adminPanel('入站邮件（inbound_mail）', inbound)}
    ${adminPanel('投递明细（分页 + 状态筛选）', h`${filterForm}${pager}${table}${pager}
      ${canWrite ? h`<p class="muted">重新投递将于下一次同步或每日任务的 outbox drain 执行（本操作只把行放回 pending，本页不立即发送）。</p>` : ''}
      <p class="muted">${canWrite
        ? '重投不写新页面状态以外的内容：每次提交占一个请求号，重放同一请求号不会重复入队。'
        : '本页纯读：不写审计、不占请求号。'}收件人仅以掩码展示（解密只发生在掩码这一步，无密钥或行损坏显示 ***）。</p>`)}`;
}
