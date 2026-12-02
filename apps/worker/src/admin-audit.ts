// src/admin-audit.ts — the shared append-only admin audit trail (SSOT item 18,
// domain E). Every administrator action writes one row per touched object:
// who (subject), when (created_at), what (action/target) and the before/after
// snapshots. Rows are never updated and never deleted.
//
// The audit write is never issued on its own: callers put the business write
// and the audit write into one `db.batch(...)`, which D1 executes inside a
// single transaction. Either both land or neither does — a site is never
// changed without its audit row.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { adminNav, adminPanel, adminTable } from './admin-ui.ts';
import { ADMIN_EXPORT_CAP } from './admin-paging.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

export interface AdminAuditEntry {
  /** Client-supplied request id (a UUID). The replay key of the action. */
  requestId: string;
  /** Verb, e.g. `reclassify`, `claims.publish`, `settings.update`. */
  action: string;
  /** The authenticated operator. Never taken from request JSON. */
  subject: string;
  /** The object the action touched, e.g. `site:example.com`. */
  target: string;
  /** State before the action (JSON-serializable). */
  before?: unknown;
  /** State after the action (JSON-serializable). */
  after?: unknown;
  /** ISO timestamp; defaults to now. */
  createdAt?: string;
}

export interface AdminAuditRow {
  id: number;
  request_id: string;
  action: string;
  subject: string;
  target: string;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
}

export interface AdminAuditEntryView {
  id: number;
  request_id: string;
  action: string;
  subject: string;
  target: string;
  before: unknown;
  after: unknown;
  created_at: string;
}

export const AUDIT_INSERT_SQL = `
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** The INSERT statement of one audit row, for use inside a `db.batch`. */
export function auditStatement(entry: AdminAuditEntry): { sql: string; params: SqlParam[] } {
  return {
    sql: AUDIT_INSERT_SQL,
    params: [
      entry.requestId,
      entry.action,
      entry.subject,
      entry.target,
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
      entry.createdAt ?? new Date().toISOString(),
    ],
  };
}

/** True when this request already claimed the (action, target) pair. */
export async function auditHasRequest(db: Db, requestId: string, action: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS seen FROM admin_audit WHERE request_id = ? AND action = ? LIMIT 1')
    .get<{ seen: number }>(requestId, action);
  return row !== undefined;
}

export const REQUEST_RESERVE_SQL = `
  INSERT INTO admin_requests (request_id, action, subject, created_at) VALUES (?, ?, ?, ?)`;

/**
 * The statement that claims a request id. It belongs in the same batch as
 * the change it authorises: the claim is what makes a replay detectable, and
 * it is a receipt even when the action turned out to change nothing.
 */
export function reserveRequestStatement(entry: {
  requestId: string;
  action: string;
  subject: string;
  createdAt?: string;
}): { sql: string; params: SqlParam[] } {
  return {
    sql: REQUEST_RESERVE_SQL,
    params: [entry.requestId, entry.action, entry.subject, entry.createdAt ?? new Date().toISOString()],
  };
}

/** True when the request id was already claimed by an earlier action. */
export async function requestReserved(db: Db, requestId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS seen FROM admin_requests WHERE request_id = ? LIMIT 1')
    .get<{ seen: number }>(requestId);
  return row !== undefined;
}

/** The most recent audit rows, newest first. */
export async function readAdminAudit(db: Db, limit = 50): Promise<AdminAuditEntryView[]> {
  const rows = await db
    .prepare(`SELECT id, request_id, action, subject, target, before_json, after_json, created_at
              FROM admin_audit ORDER BY id DESC LIMIT ?`)
    .all<AdminAuditRow>(limit);
  return rows.map(({ before_json, after_json, ...row }) => ({
    ...row,
    before: before_json === null ? null : JSON.parse(before_json),
    after: after_json === null ? null : JSON.parse(after_json),
  }));
}

// ---------------------------------------------------------------------------
// The standalone audit page (coverage audit P1-5)
// ---------------------------------------------------------------------------

/** Rows per page of `/admin/audit`. */
export const AUDIT_PAGE_SIZE = 50;

export interface AdminAuditQuery {
  /** Substring of the action (`settings`, `ads.approve`, …). */
  action?: string;
  /** Substring of the raw subject (the console displays a masked label). */
  actor?: string;
  /** 1-based page number; anything unusable is clamped into range. */
  page?: number;
  pageSize?: number;
}

export interface AdminAuditPage {
  entries: AdminAuditEntryView[];
  page: number;
  pageSize: number;
  total: number;
  pages: number;
  /** The filters as received, echoed back into the form and the pager links. */
  action: string;
  actor: string;
}

/** A literal substring inside `LIKE`: `%`, `_` and the escape character are
 * escaped, so a filter never matches more than the operator typed. */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function whereClause(query: AdminAuditQuery): { sql: string; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  const action = query.action?.trim() ?? '';
  const actor = query.actor?.trim() ?? '';
  if (action) {
    clauses.push(`action LIKE ? ESCAPE '\\'`);
    params.push(likeContains(action));
  }
  if (actor) {
    clauses.push(`subject LIKE ? ESCAPE '\\'`);
    params.push(likeContains(actor));
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * One page of the shared audit trail, newest first.
 *
 * Query shape: `ORDER BY id DESC` rides the primary key, the filters are
 * plain `LIKE` scans (no index on `action`/`subject`) and the window is a
 * `LIMIT/OFFSET`. That is deliberate — `admin_audit` is append-only and only
 * ever grows by console writes, so it stays small; an extra index would cost
 * a production schema migration for no measurable gain. The table itself is
 * never touched here: its append-only triggers make it immutable by design.
 */
export async function readAdminAuditPage(db: Db, query: AdminAuditQuery = {}): Promise<AdminAuditPage> {
  const pageSize = Math.max(1, Math.min(200, Math.floor(query.pageSize ?? AUDIT_PAGE_SIZE)));
  const where = whereClause(query);
  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM admin_audit ${where.sql}`)
    .get<{ n: number }>(...where.params);
  const total = count?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const requested = Math.floor(query.page ?? 1);
  const page = Math.max(1, Math.min(pages, Number.isFinite(requested) ? requested : 1));
  const rows = await db
    .prepare(`SELECT id, request_id, action, subject, target, before_json, after_json, created_at
              FROM admin_audit ${where.sql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all<AdminAuditRow>(...where.params, pageSize, (page - 1) * pageSize);
  return {
    entries: rows.map(({ before_json, after_json, ...row }) => ({
      ...row,
      before: before_json === null ? null : JSON.parse(before_json),
      after: after_json === null ? null : JSON.parse(after_json),
    })),
    page,
    pageSize,
    total,
    pages,
    action: query.action?.trim() ?? '',
    actor: query.actor?.trim() ?? '',
  };
}

/** The CSV columns of the audit trail — the page's columns, in page order. */
export const AUDIT_CSV_HEADERS = ['编号', '时间', '操作人', '动作', '对象', '请求号', '变更前', '变更后'];

/**
 * The whole filtered trail for a CSV export (coverage audit P2-24): a pure
 * read, no audit row, no request-id claim, bounded by `cap`. The operator is
 * masked with the same helper the page uses, so an export never widens what
 * the HTML already shows.
 */
export async function readAdminAuditExport(
  db: Db,
  query: AdminAuditQuery = {},
  cap = ADMIN_EXPORT_CAP,
): Promise<AdminAuditEntryView[]> {
  const where = whereClause(query);
  const rows = await db
    .prepare(`SELECT id, request_id, action, subject, target, before_json, after_json, created_at
              FROM admin_audit ${where.sql} ORDER BY id DESC LIMIT ?`)
    .all<AdminAuditRow>(...where.params, cap);
  return rows.map(({ before_json, after_json, ...row }) => ({
    ...row,
    before: before_json === null ? null : JSON.parse(before_json),
    after: after_json === null ? null : JSON.parse(after_json),
  }));
}

/** One audit row as CSV cells, masked exactly like the table. */
export function auditCsvRow(entry: AdminAuditEntryView): unknown[] {
  return [
    entry.id,
    entry.created_at,
    operatorLabel(entry.subject),
    entry.action,
    entry.target,
    entry.request_id,
    JSON.stringify(entry.before ?? null),
    JSON.stringify(entry.after ?? null),
  ];
}

/**
 * The operator as the console shows it. The audit keeps the full subject; the
 * page shows an opaque id, so the console never prints a login address.
 */
export function operatorLabel(subject: string): string {
  const value = subject.trim();
  if (!value) return '—';
  if (value.startsWith('local:')) {
    const email = value.slice('local:'.length);
    const at = email.indexOf('@');
    const name = at === -1 ? email : email.slice(0, at);
    return `local:${name.slice(0, 1)}***`;
  }
  return value.length > 32 ? `${value.slice(0, 32)}…` : value;
}

/** How one audit row renders its before/after snapshots. */
export interface AuditRenderOptions {
  /** Add the request-id column (the standalone page does; the embedded
   * 50-row summaries do not). */
  showRequestId?: boolean;
  /** Collapse each snapshot behind a native `<details>` disclosure — the
   * console ships no script, so a disclosure is the only expansion there is. */
  expandJson?: boolean;
}

/** One cell holding a before/after snapshot. */
function auditJsonCell(value: unknown, expand: boolean): HtmlEscapedString {
  const json = JSON.stringify(value);
  return expand
    ? h`<details><summary>展开</summary><code style="white-space:pre-wrap;word-break:break-all">${json}</code></details>`
    : h`<code>${json}</code>`;
}

/**
 * The one renderer of audit rows: the embedded summaries of domains B and C
 * and the standalone `/admin/audit` page all show the same columns in the
 * same order, so a row reads identically wherever it is seen.
 */
export function renderAuditTable(
  entries: AdminAuditEntryView[],
  caption?: string,
  options: AuditRenderOptions = {},
): HtmlEscapedString {
  const headers = options.showRequestId
    ? ['编号', '时间', '操作人', '动作', '对象', '请求号', '变更前', '变更后']
    : ['编号', '时间', '操作人', '动作', '对象', '变更前', '变更后'];
  const rows = entries.map((entry) => h`<tr>
    <th scope="row">${entry.id}</th>
    <td>${entry.created_at}</td>
    <td>${operatorLabel(entry.subject)}</td>
    <td>${entry.action}</td>
    <td>${entry.target}</td>
    ${options.showRequestId ? h`<td><code>${entry.request_id}</code></td>` : ''}
    <td>${auditJsonCell(entry.before, options.expandJson === true)}</td>
    <td>${auditJsonCell(entry.after, options.expandJson === true)}</td>
  </tr>`);
  return adminTable(headers, rows, caption);
}

/** The `/admin/audit` body: filters, the paged trail and the pager. */
export function renderAuditPage(board: AdminAuditPage): HtmlEscapedString {
  const link = (target: number): string => {
    const params = new URLSearchParams();
    if (board.action) params.set('action', board.action);
    if (board.actor) params.set('actor', board.actor);
    if (target > 1) params.set('page', String(target));
    const query = params.toString();
    return query ? `/admin/audit?${query}` : '/admin/audit';
  };
  const csvParams = new URLSearchParams();
  if (board.action) csvParams.set('action', board.action);
  if (board.actor) csvParams.set('actor', board.actor);
  csvParams.set('format', 'csv');
  const csvLink = h`<p class="muted"><a href="/admin/audit?${csvParams.toString()}">导出筛选结果 CSV（最多 5000 行，操作人掩码与本页一致）</a></p>`;
  const filterForm = h`<form method="get" action="/admin/audit">
    <label>动作 <input name="action" value="${board.action}" maxlength="64" placeholder="settings.update"></label>
    <label>操作人 <input name="actor" value="${board.actor}" maxlength="128" placeholder="local:o***"></label>
    <button type="submit" class="btn-primary">筛选</button>
    <a href="/admin/audit">清除条件</a>
  </form>`;
  const hasPrev = board.page > 1;
  const hasNext = board.page < board.pages;
  const pager = h`<p class="muted">第 ${board.page} / ${board.pages} 页 · 共 ${board.total} 条${
    board.action || board.actor ? '（已筛选）' : ''}</p>
    ${hasPrev || hasNext ? h`<p>${hasPrev ? h`<a href="${link(board.page - 1)}">上一页</a>` : ''}
    ${hasPrev && hasNext ? ' · ' : ''}${hasNext ? h`<a href="${link(board.page + 1)}">下一页</a>` : ''}</p>` : ''}`;
  return h`${adminNav('/admin/audit')}
    ${adminPanel('筛选', filterForm)}
    ${adminPanel('审计流水（append-only）', h`${csvLink}${pager}
      ${renderAuditTable(board.entries,
        `共享审计轨迹 · 每页 ${board.pageSize} 条 · 只读，不可修改、不可删除。`,
        { showRequestId: true, expandJson: true })}
      ${pager}`)}
    <p class="muted">查询特征：按编号倒序分页（LIMIT/OFFSET，主键扫描）；动作与操作人为 LIKE 子串过滤（无索引——审计表只随后台写操作增长，量级很小）。此页为纯读，不写审计、不占请求号。</p>`;
}
