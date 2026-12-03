// src/admin-owners.ts — the owner-mailbox handling of the administrator
// console (coverage audit P0-1, domain B subpage).
//
// The mailbox is the root of the three locks (domain control, mailbox proof,
// management token), so this page is deliberately *permission-shrinking*:
//   1. unbind   — delete the confirmed binding; the owner walks the three
//                 gates again before the mailbox answers anything;
//   2. notify   — flip the score-change mail preference only;
//   3. history  — read-only timeline of challenges and recoveries;
//   4. lifecycle — revoke the *unused* verification / challenge / recovery
//                 rows of one domain and cancel a pending mailbox change
//                 (coverage audit gap 12), each audited once.
//
// What this page never does: mint or reset a management token, render a
// mailbox in plaintext (the address is decrypted only to be masked with the
// shared helper, and an unreadable row degrades to `***`), or touch the
// append-only audit trail. Every write is a write-only view + INSTEAD OF
// trigger (migrations/admin-owner-email.sql, migrations/admin-owner-lifecycle.sql):
// the business write, its audit row and the request-id reservation travel in
// one `db.batch`.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { decryptEmail, maskEmail } from './email.ts';
import {
  requestReserved,
  reserveRequestStatement,
} from './admin-audit.ts';
import {
  adminAlert,
  adminField,
  adminForm,
  adminNav,
  adminPanel,
  adminStat,
  adminTable,
} from './admin-ui.ts';
import type { Db, SqlParam } from './db.ts';
import { normalizeDomain } from './domain.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Rows per page — the same window the standalone audit page uses. */
const PAGE_SIZE = 50;
/** Timeline rows shown (challenges + recoveries together). */
const HISTORY_LIMIT = 50;

// ---------------------------------------------------------------------------
// Board data
// ---------------------------------------------------------------------------

export interface OwnerMailboxRow {
  domain: string;
  /** Decrypted only to be masked (`a***@example.com`); `***` when unreadable. */
  email_masked: string;
  verified_at: string | null;
  notify: boolean;
  /** Whether a management token exists — the hash itself never leaves D1. */
  has_manage_token: boolean;
}

export interface OwnerHistoryRow {
  kind: 'challenge' | 'recovery';
  domain: string;
  created_at: string | null;
  expires_at: string | null;
  used_at: string | null;
}

export interface OwnerBoard {
  mailboxes: OwnerMailboxRow[];
  history: OwnerHistoryRow[];
  page: number;
  pageSize: number;
  total: number;
  pages: number;
  /** The domain filter as received, echoed into the form and the pager. */
  domain: string;
}

interface MailboxRow {
  domain: string;
  email_cipher: string;
  verified_at: string | null;
  notify: number | null;
  manage_token_hash: string | null;
}

interface HistoryRow {
  kind: string;
  domain: string;
  created_at: string | null;
  expires_at: string | null;
  used_at: string | null;
}

/** A literal substring inside `LIKE`: `%`, `_` and the escape character are
 * escaped, so a filter never matches more than the operator typed. */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Mask a stored mailbox. The ciphertext is decrypted only here, the plaintext
 * exists only as the argument of `maskEmail` and is never rendered, logged or
 * stored. A missing key or a damaged row answers `***` — the console must not
 * learn more about a mailbox than the owner's own status endpoint shows.
 */
async function maskStored(cipher: string, secret: string | undefined): Promise<string> {
  if (!secret) return '***';
  try {
    return maskEmail(await decryptEmail(cipher, secret));
  } catch {
    return '***';
  }
}

/** One page of the mailbox bindings plus the challenge/recovery timeline. */
export async function readOwnerBoard(
  db: Db,
  query: { domain?: string; page?: number } = {},
  emailSecret?: string,
): Promise<OwnerBoard> {
  const filter = (query.domain ?? '').trim().toLowerCase();
  const where = filter ? `WHERE domain LIKE ? ESCAPE '\\'` : '';
  const params: SqlParam[] = filter ? [likeContains(filter)] : [];

  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM owner_emails ${where}`)
    .get<{ n: number }>(...params);
  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const requested = Math.floor(query.page ?? 1);
  const page = Math.max(1, Math.min(pages, Number.isFinite(requested) ? requested : 1));

  const rows = await db
    .prepare(
      `SELECT domain, email_cipher, verified_at, notify, manage_token_hash
       FROM owner_emails ${where}
       ORDER BY domain ASC LIMIT ? OFFSET ?`,
    )
    .all<MailboxRow>(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE);

  const mailboxes: OwnerMailboxRow[] = [];
  for (const row of rows) {
    mailboxes.push({
      domain: row.domain,
      email_masked: await maskStored(row.email_cipher, emailSecret),
      verified_at: row.verified_at,
      notify: row.notify !== 0,
      has_manage_token: row.manage_token_hash !== null,
    });
  }

  // The timeline is read-only: a registration/change leaves a challenge row,
  // a token recovery leaves a recovery row. Only the facts are shown — never
  // the challenge or token hashes.
  const historyWhere = filter ? `WHERE domain LIKE ? ESCAPE '\\'` : '';
  const historyParams: SqlParam[] = filter ? [likeContains(filter), likeContains(filter)] : [];
  const history = await db
    .prepare(
      `SELECT kind, domain, created_at, expires_at, used_at FROM (
         SELECT 'challenge' AS kind, domain, created_at, expires_at, used_at
         FROM email_challenges ${historyWhere}
         UNION ALL
         SELECT 'recovery' AS kind, domain, created_at, expires_at, used_at
         FROM owner_mailbox_recoveries ${historyWhere}
       )
       ORDER BY (created_at IS NULL), created_at DESC, kind ASC
       LIMIT ?`,
    )
    .all<HistoryRow>(...historyParams, HISTORY_LIMIT);

  return {
    mailboxes,
    history: history.map(row => ({
      kind: row.kind === 'recovery' ? 'recovery' : 'challenge',
      domain: row.domain,
      created_at: row.created_at,
      expires_at: row.expires_at,
      used_at: row.used_at,
    })),
    page,
    pageSize: PAGE_SIZE,
    total,
    pages,
    domain: filter,
  };
}

// ---------------------------------------------------------------------------
// Owner lifecycle board (coverage audit gap 12)
// ---------------------------------------------------------------------------

/** One row of the three token tables as the lifecycle board shows it — the
 * token / hash columns are never selected, only facts and timestamps. */
export interface OwnerLifecycleTokenRow {
  domain: string;
  created_at: string | null;
  expires_at: string | null;
  used_at: string | null;
}

/** The recent rows of one token family plus how many are revocable *now*. */
export interface OwnerLifecycleSection {
  rows: OwnerLifecycleTokenRow[];
  /** Unused AND unexpired — what a revoke would actually remove right now. */
  active: number;
}

/** A mailbox change the owner started but has not confirmed yet. */
export interface OwnerLifecyclePendingRow {
  domain: string;
  verify_expires_at: string | null;
}

export interface OwnerLifecycleBoard {
  verify: OwnerLifecycleSection;
  challenge: OwnerLifecycleSection;
  recovery: OwnerLifecycleSection;
  pending: OwnerLifecyclePendingRow[];
}

/** Rows per token family on the lifecycle board (same window as history). */
const LIFECYCLE_LIMIT = 20;

/** The three token tables this board reads — a closed set, never request input. */
type LifecycleTable = 'verify_tokens' | 'email_challenges' | 'owner_mailbox_recoveries';

async function readLifecycleSection(
  db: Db,
  table: LifecycleTable,
  now: string,
): Promise<OwnerLifecycleSection> {
  const rows = await db
    .prepare(
      `SELECT domain, created_at, expires_at, used_at FROM ${table}
       ORDER BY (created_at IS NULL), created_at DESC LIMIT ?`,
    )
    .all<OwnerLifecycleTokenRow>(LIFECYCLE_LIMIT);
  const active = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE used_at IS NULL AND expires_at > ?`)
    .get<{ n: number }>(now);
  return { rows, active: Number(active?.n ?? 0) };
}

/**
 * The lifecycle board: the three token families (recent rows + how many are
 * still unused and unexpired) and every pending mailbox change.
 *
 * Red line: only domains, timestamps and counts are read — never a token, a
 * challenge hash, an email cipher or a token hash, so nothing returned here
 * can leak material the public API keeps secret.
 */
export async function readOwnerLifecycle(db: Db): Promise<OwnerLifecycleBoard> {
  const now = new Date().toISOString();
  const [verify, challenge, recovery, pending] = await Promise.all([
    readLifecycleSection(db, 'verify_tokens', now),
    readLifecycleSection(db, 'email_challenges', now),
    readLifecycleSection(db, 'owner_mailbox_recoveries', now),
    db
      .prepare(
        `SELECT domain, verify_expires_at FROM owner_emails
         WHERE pending_email_cipher IS NOT NULL ORDER BY domain`,
      )
      .all<OwnerLifecyclePendingRow>(),
  ]);
  return { verify, challenge, recovery, pending };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** The replay key of an action. Empty when the caller sent nothing usable. */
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

/**
 * How many objects an action really changed. A write into a write-only view
 * reports no rows of its own — the audit row the trigger wrote is the proof
 * that the change landed, and it exists exactly when it did.
 */
async function landedCount(db: Db, requestId: string, action: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE request_id = ? AND action = ?')
    .get<{ n: number }>(requestId, action);
  return Number(row?.n ?? 0);
}

/**
 * Unbind the confirmed mailbox of a domain: delete the row. The owner has to
 * walk the three gates again before the mailbox answers anything — this is a
 * permission-shrinking action, never a token mint.
 *
 * `confirm` must repeat the domain (the console has no script, so the typed
 * confirmation is the guard against a mis-click); a mismatch conflicts
 * without touching anything.
 */
export async function unbindOwnerEmail(
  db: Db,
  input: { requestId: string; subject: string; domain: string; confirm: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = normalizeDomain(String(input.domain ?? ''));
  const confirm = String(input.confirm ?? '').trim().toLowerCase();
  if (!requestId || !subject || !domain || confirm !== domain) return { result: 'conflict' };

  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const row = await db
    .prepare('SELECT domain FROM owner_emails WHERE domain = ?')
    .get<{ domain: string }>(domain);
  if (!row) return { result: 'conflict' };

  // The trigger reads the binding inside the transaction, writes its audit
  // row and deletes the row in one statement: no unbind without a receipt.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'owner.unbind', subject }),
    {
      sql: `INSERT INTO admin_owner_unbind (request_id, subject, domain) VALUES (?, ?, ?)`,
      params: [requestId, subject, domain],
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
  // A lost race (a concurrent unbind) leaves no audit row: report conflict.
  if ((await landedCount(db, requestId, 'owner.unbind')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

/**
 * Set the score-change mail preference of a domain. Only the `notify` flag
 * changes: the binding, the verification and the management token stay as
 * they are, and a toggle to the value already stored writes no audit row.
 */
export async function setOwnerNotify(
  db: Db,
  input: { requestId: string; subject: string; domain: string; notify: boolean },
): Promise<{ result: 'applied' | 'replayed' | 'conflict'; changed: boolean }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = normalizeDomain(String(input.domain ?? ''));
  if (!requestId || !subject || !domain || typeof input.notify !== 'boolean') {
    return { result: 'conflict', changed: false };
  }
  const notify = input.notify ? 1 : 0;

  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: false };

  const row = await db
    .prepare('SELECT notify FROM owner_emails WHERE domain = ?')
    .get<{ notify: number | null }>(domain);
  if (!row) return { result: 'conflict', changed: false };

  // Nothing to do: the flag is already there. The request id is still claimed
  // so the same form cannot act later on a value that changed meanwhile.
  if ((row.notify ?? 1) === notify) {
    try {
      await db
        .prepare(
          'INSERT INTO admin_requests (request_id, action, subject, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(requestId, 'owner.notify', subject, new Date().toISOString());
    } catch (error) {
      if (isReplayViolation(error)) return { result: 'replayed', changed: false };
      throw error;
    }
    return { result: 'applied', changed: false };
  }

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'owner.notify', subject }),
    {
      sql: `INSERT INTO admin_owner_notify (request_id, subject, domain, notify) VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, domain, notify],
    },
  ];
  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: false };
    }
    throw error;
  }
  if ((await landedCount(db, requestId, 'owner.notify')) !== 1) {
    return { result: 'conflict', changed: false };
  }
  return { result: 'applied', changed: true };
}

/** What a lifecycle disposal may target. `pending_change` cancels a rebind. */
const LIFECYCLE_KINDS = ['verify', 'challenge', 'recovery', 'pending_change'] as const;
export type OwnerLifecycleKind = (typeof LIFECYCLE_KINDS)[number];

/**
 * Revoke the unused owner tokens of one domain (`verify` / `challenge` /
 * `recovery`) or cancel its pending mailbox change (`pending_change`).
 *
 * Permission-shrinking only: the trigger deletes *unused* rows of the named
 * domain in exactly one table and writes the audit row in the same statement;
 * a domain with nothing to revoke conflicts without an audit row. The request
 * id is claimed by the same batch, so a retry answers `replayed` rather than
 * acting twice.
 */
export async function revokeOwnerLifecycle(
  db: Db,
  input: { domain: string; kind: string; requestId: string; subject: string },
): Promise<{ result: 'ok' | 'conflict' | 'replayed' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = normalizeDomain(String(input.domain ?? ''));
  const kind = String(input.kind ?? '');
  if (!requestId || !subject || !domain) return { result: 'conflict' };
  if (!(LIFECYCLE_KINDS as readonly string[]).includes(kind)) return { result: 'conflict' };

  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const action = kind === 'pending_change' ? 'owner.change.cancel' : 'owner.token.revoke';
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action, subject }),
    kind === 'pending_change'
      ? {
          sql: `INSERT INTO admin_owner_change_cancel (request_id, subject, domain)
                VALUES (?, ?, ?)`,
          params: [requestId, subject, domain],
        }
      : {
          sql: `INSERT INTO admin_owner_token_revoke (request_id, subject, domain, kind)
                VALUES (?, ?, ?, ?)`,
          params: [requestId, subject, domain, kind],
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
  // The trigger's audit row is the proof the revoke really matched rows.
  if ((await landedCount(db, requestId, action)) !== 1) return { result: 'conflict' };
  return { result: 'ok' };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The `/admin/content/owners` body: mailboxes, timeline and the filters. */
export function renderOwnerBoard(board: OwnerBoard): HtmlEscapedString {
  const link = (target: number): string => {
    const params = new URLSearchParams();
    if (board.domain) params.set('domain', board.domain);
    if (target > 1) params.set('page', String(target));
    const query = params.toString();
    return query ? `/admin/content/owners?${query}` : '/admin/content/owners';
  };

  const rows = board.mailboxes.map(entry =>
    h`<tr>
      <th scope="row">${entry.domain}</th>
      <td>${entry.email_masked}</td>
      <td>${entry.verified_at ?? '未验证'}</td>
      <td>${entry.notify ? '开' : '关'}</td>
      <td>${entry.has_manage_token ? '已设置' : '无'}</td>
      <td>${notifyForm(entry)}</td>
      <td>${unbindForm(entry)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['域名', '邮箱（掩码）', '验证时间', '通知', '管理令牌', '通知开关', '解绑'],
    rows,
    '已登记的站主邮箱；地址只以掩码显示，管理令牌只显示是否存在（仅存哈希，从不回显）。',
  );

  const historyRows = board.history.map(entry =>
    h`<tr>
      <td>${entry.kind === 'recovery' ? '令牌找回' : '注册/换绑挑战'}</td>
      <th scope="row">${entry.domain}</th>
      <td>${entry.created_at ?? ''}</td>
      <td>${entry.expires_at ?? ''}</td>
      <td>${entry.used_at ? '已使用' : '未使用'}</td>
    </tr>`,
  );
  const history = adminTable(
    ['类型', '域名', '创建', '过期', '状态'],
    historyRows,
    `最近 ${HISTORY_LIMIT} 条换绑/挑战时间线（只读；哈希不展示）。`,
  );

  const filterForm = h`<form method="get" action="/admin/content/owners">
    <label>域名 <input name="domain" value="${board.domain}" maxlength="253" placeholder="example.com"></label>
    <button type="submit" class="btn-primary">筛选</button>
    <a href="/admin/content/owners">清除条件</a>
  </form>`;

  const hasPrev = board.page > 1;
  const hasNext = board.page < board.pages;
  const pager = h`<p class="muted">第 ${board.page} / ${board.pages} 页 · 共 ${board.total} 条${
    board.domain ? '（已筛选）' : ''}</p>
    ${hasPrev || hasNext ? h`<p>${hasPrev ? h`<a href="${link(board.page - 1)}">上一页</a>` : ''}
    ${hasPrev && hasNext ? ' · ' : ''}${hasNext ? h`<a href="${link(board.page + 1)}">下一页</a>` : ''}</p>` : ''}`;

  return h`${adminNav('/admin/content')}
    ${adminAlert('warn', '本页只能收权限：解绑会让站主重新走三重门，通知开关只改邮件偏好。后台不能铸造/重置管理令牌，也不能显示邮箱明文。')}
    ${adminPanel('站主邮箱（每页 50 条）', h`${filterForm}${pager}${table}`)}
    ${adminPanel('换绑与挑战历史（只读）', history)}`;
}

/** The unbind form: the domain has to be typed back before the button works. */
function unbindForm(entry: OwnerMailboxRow): HtmlEscapedString {
  return adminForm(
    '/admin/content/owners/unbind',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${entry.domain}">
      ${adminField(
        `输入域名 ${entry.domain} 确认`,
        h`<input name="confirm" required maxlength="253" autocomplete="off" placeholder="${entry.domain}">`,
      )}`,
    '解绑邮箱',
    undefined,
    'danger',
  );
}

/** The notify toggle: a select of the two states plus one save button. */
function notifyForm(entry: OwnerMailboxRow): HtmlEscapedString {
  return adminForm(
    '/admin/content/owners/notify',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${entry.domain}">
      ${adminField(
        '通知',
        h`<select name="notify">
          <option value="1"${entry.notify ? h` selected` : ''}>开</option>
          <option value="0"${entry.notify ? '' : h` selected`}>关</option>
        </select>`,
      )}`,
    '保存通知',
    undefined,
    'neutral',
  );
}

/** The English half of the revoke legend: the console copy is zh-first, but
 * the scope of a destructive action must read in both languages. */
const LIFECYCLE_KIND_EN: Record<OwnerLifecycleKind, string> = {
  verify: 'verification token',
  challenge: 'email challenge',
  recovery: 'recovery token',
  pending_change: 'pending mailbox change',
};

/**
 * The revoke form of one token row: domain + kind as hidden fields.
 *
 * The server-side action is scoped to *domain + kind*, never to the row the
 * operator clicked: it deletes every unused row of that pair. So the label
 * says exactly that ("all unused records for this domain"), and `legend`
 * repeats the scope for the fieldset. Callers must only pass a row whose
 * `used_at` is empty — a used row has nothing of its own to revoke.
 */
function lifecycleRevokeForm(
  domain: string,
  kind: OwnerLifecycleKind,
  label: string,
  legend?: string,
): HtmlEscapedString {
  return adminForm(
    '/admin/content/owners/lifecycle',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${domain}">
      <input type="hidden" name="kind" value="${kind}">`,
    label,
    legend,
    'danger',
  );
}

/**
 * The `/admin/content/owners/lifecycle` body: the three token families and
 * the pending changes. `canWrite` draws the same privacy line as the rest of
 * the console — a reader gets the facts, only a writer gets the forms, and
 * nobody ever gets a token, a hash or a cipher.
 */
export function renderOwnerLifecycle(board: OwnerLifecycleBoard, canWrite: boolean): HtmlEscapedString {
  const tokenSection = (
    title: string,
    kind: 'verify' | 'challenge' | 'recovery',
    section: OwnerLifecycleSection,
  ): HtmlEscapedString => {
    const rows = section.rows.map(entry => {
      // A used row carries nothing revocable of its own: the form would
      // delete the domain's *other* (unused) rows while the operator reads
      // it as "revoke this record". The button therefore only appears on
      // rows the action can honestly stand for (audit P2).
      const action = !canWrite
        ? ''
        : entry.used_at
          ? h`<td>—</td>`
          : h`<td>${lifecycleRevokeForm(
              entry.domain,
              kind,
              '撤销该域全部未使用记录',
              `撤销会删除该域该类全部未使用的记录（本表其他行也一并删除）；已使用的记录保留。 / Revoke all unused ${LIFECYCLE_KIND_EN[kind]} records for this domain; used records stay.`,
            )}</td>`;
      return h`<tr>
      <th scope="row">${entry.domain}</th>
      <td>${entry.created_at ?? ''}</td>
      <td>${entry.expires_at ?? ''}</td>
      <td>${entry.used_at ? '已使用' : '未使用'}</td>
      ${action}
    </tr>`;
    });
    const headers = canWrite
      ? ['域名', '创建', '过期', '状态', '处置']
      : ['域名', '创建', '过期', '状态'];
    return adminPanel(
      title,
      h`${adminStat('未用且未过期', String(section.active))}
        ${adminTable(
          headers,
          rows,
          `最近 ${LIFECYCLE_LIMIT} 条（按创建时间倒序）；撤销按钮只出现在未使用的行上，一次撤销该域该类全部未使用记录；已使用的行只留档、不提供撤销。`,
        )}`,
    );
  };

  const pendingRows = board.pending.map(entry => h`<tr>
    <th scope="row">${entry.domain}</th>
    <td>${entry.verify_expires_at ?? ''}</td>
    ${canWrite ? h`<td>${lifecycleRevokeForm(entry.domain, 'pending_change', '撤销换绑')}</td>` : ''}
  </tr>`);
  const pending = adminPanel(
    '待确认的换绑',
    h`${adminStat('待撤销换绑', String(board.pending.length))}
      ${adminTable(
        canWrite ? ['域名', '换绑验证过期', '处置'] : ['域名', '换绑验证过期'],
        pendingRows,
        '站主发起了换绑但还没点邮件确认；撤销后新地址作废，已验证的邮箱不变。',
      )}`,
  );

  return h`${adminAlert('warn', '只撤销未使用的；已使用的记录保留。撤销按「域名 + 类别」执行：点一次会删除该域该类全部未使用记录（本表其他行也一并删除）。撤销是收权限的操作：站主要重新验证/找回，已走过的验证不会被抹掉。')}
    ${tokenSection('域名验证令牌（verify）', 'verify', board.verify)}
    ${tokenSection('邮箱挑战（challenge）', 'challenge', board.challenge)}
    ${tokenSection('令牌找回（recovery）', 'recovery', board.recovery)}
    ${pending}`;
}
