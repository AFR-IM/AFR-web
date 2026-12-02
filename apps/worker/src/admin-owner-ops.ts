// src/admin-owner-ops.ts — the read-only owner-action board (coverage audit
// P2-25).
//
// `/admin/audit` shows what the operators changed; this page shows what the
// owners did through the public API. Everything rendered here was already
// written by the owner side under a red line: subjects are masked mailboxes
// or bare domains, payloads hold identifiers and numbers only — so the board
// renders them verbatim (no decryption, nothing wider than the API answers).
//
// Like the audit page this is a pure read: no audit row, no request-id claim.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { adminNav, adminPanel, adminTable } from './admin-ui.ts';
import {
  ADMIN_EXPORT_CAP,
  adminPager,
  pageNumber,
  readPaged,
} from './admin-paging.ts';
import type { Db, SqlParam } from './db.ts';
import type { OwnerOpsRow } from './owner-ops-audit.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The page key of this list inside `PAGE_KEYS` (`ownerops_page`). */
export const OWNER_OPS_PAGE_KEY = 'ownerops';

const SELECT_COLUMNS = 'id, action, subject, target, payload_json, dedup_key, created_at';

export interface OwnerOpsRowView {
  id: number;
  action: string;
  subject: string;
  target: string;
  /** Parsed payload, or null when the row carries none. */
  payload: unknown;
  dedup_key: string;
  created_at: string;
}

export interface OwnerOpsFilters {
  /** Substring of the action (`owner.email`, `order.torch`, …). */
  action: string;
  /** Substring of the subject (masked mailbox or domain). */
  subject: string;
  /** Substring of the target (`site:example.com`). */
  target: string;
}

/** The three filters as the request carries them, bounded like `/admin/audit`. */
export function ownerOpsFilters(search: URLSearchParams): OwnerOpsFilters {
  return {
    action: (search.get('action') ?? '').trim().slice(0, 64),
    subject: (search.get('subject') ?? '').trim().slice(0, 128),
    target: (search.get('target') ?? '').trim().slice(0, 259),
  };
}

/** A literal substring inside `LIKE`: `%`, `_` and the escape character are
 * escaped, so a filter never matches more than the operator typed (the same
 * rule `/admin/audit` uses). */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** The WHERE body of the filters (no `WHERE` keyword — `readPaged` adds it).
 * All three are leading-wildcard LIKE scans, so none of them can use an
 * index; the ordering rides the primary key instead. */
function whereClause(filters: OwnerOpsFilters): { sql: string; params: SqlParam[] } {
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  for (const [column, value] of [
    ['action', filters.action],
    ['subject', filters.subject],
    ['target', filters.target],
  ] as const) {
    if (!value) continue;
    clauses.push(`${column} LIKE ? ESCAPE '\\'`);
    params.push(likeContains(value));
  }
  return { sql: clauses.join(' AND '), params };
}

function toView(row: OwnerOpsRow): OwnerOpsRowView {
  return {
    id: row.id,
    action: row.action,
    subject: row.subject,
    target: row.target,
    payload: row.payload_json ? JSON.parse(row.payload_json) : null,
    dedup_key: row.dedup_key,
    created_at: row.created_at,
  };
}

export interface OwnerOpsBoard {
  rows: OwnerOpsRowView[];
  page: number;
  pages: number;
  total: number;
  pageSize: number;
  /** The parameter map the pager links carry (filters ride along). */
  params: Record<string, string>;
  filters: OwnerOpsFilters;
}

/**
 * One page of the owner trail, newest first.
 *
 * Shape: `ORDER BY id DESC` rides the primary key, the filters are LIKE
 * scans and the window is a LIMIT/OFFSET — the same shape `/admin/audit`
 * uses, so the numbers in the footer describe a query this table can keep
 * answering as it grows.
 */
export async function readOwnerOpsBoard(
  db: Db,
  pageParams: Record<string, string>,
  filters: OwnerOpsFilters,
): Promise<OwnerOpsBoard> {
  const where = whereClause(filters);
  const paged = await readPaged<OwnerOpsRow>(db, {
    select: SELECT_COLUMNS,
    from: 'owner_ops_audit',
    where: where.sql,
    params: where.params,
    orderBy: 'id DESC',
    page: pageNumber(pageParams, OWNER_OPS_PAGE_KEY),
  });
  const params: Record<string, string> = { ...pageParams };
  if (filters.action) params.action = filters.action;
  if (filters.subject) params.subject = filters.subject;
  if (filters.target) params.target = filters.target;
  return {
    rows: paged.rows.map(toView),
    page: paged.page,
    pages: paged.pages,
    total: paged.total,
    pageSize: paged.pageSize,
    params,
    filters,
  };
}

/** The CSV columns of the trail — the page's columns, in page order. */
export const OWNER_OPS_CSV_HEADERS = ['编号', '时间', '动作', '主体', '对象', '载荷', '去重键'];

/**
 * The whole filtered trail for a CSV export: a pure read, no audit row, no
 * request-id claim, bounded by `cap`. The dedup key is truncated to the 12
 * characters the page shows, so an export never widens what the HTML shows.
 */
export async function readOwnerOpsExport(
  db: Db,
  filters: OwnerOpsFilters,
  cap = ADMIN_EXPORT_CAP,
): Promise<OwnerOpsRowView[]> {
  const where = whereClause(filters);
  const rows = await db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM owner_ops_audit
              ${where.sql ? `WHERE ${where.sql}` : ''} ORDER BY id DESC LIMIT ?`)
    .all<OwnerOpsRow>(...where.params, cap);
  return rows.map(toView);
}

/** One trail row as CSV cells, masked exactly like the table. */
export function ownerOpsCsvRow(row: OwnerOpsRowView): unknown[] {
  return [
    row.id,
    row.created_at,
    row.action,
    row.subject,
    row.target,
    JSON.stringify(row.payload ?? null),
    row.dedup_key.slice(0, 12),
  ];
}

/** How one payload renders: behind a native disclosure — the console ships
 * no script, so a disclosure is the only expansion there is. */
function payloadCell(payload: unknown): HtmlEscapedString {
  const json = JSON.stringify(payload);
  return h`<details><summary>展开</summary><code style="white-space:pre-wrap;word-break:break-all">${json}</code></details>`;
}

/** The `/admin/owner-ops` body: filters, the paged trail and the pager. */
export function renderOwnerOpsPage(board: OwnerOpsBoard): HtmlEscapedString {
  const link = (target: number): string => {
    const params = new URLSearchParams(board.params);
    if (target > 1) params.set(`${OWNER_OPS_PAGE_KEY}_page`, String(target));
    const query = params.toString();
    return query ? `/admin/owner-ops?${query}` : '/admin/owner-ops';
  };
  const csvParams = new URLSearchParams(board.params);
  csvParams.set('format', 'csv');
  const csvLink = h`<p class="muted"><a href="/admin/owner-ops?${csvParams.toString()}">导出筛选结果 CSV（最多 5000 行，字段与本页一致）</a></p>`;
  const filterForm = h`<form method="get" action="/admin/owner-ops">
    <label>动作 <input name="action" value="${board.filters.action}" maxlength="64" placeholder="owner.email"></label>
    <label>主体 <input name="subject" value="${board.filters.subject}" maxlength="128" placeholder="o***@example.com"></label>
    <label>对象 <input name="target" value="${board.filters.target}" maxlength="259" placeholder="site:example.com"></label>
    <button type="submit" class="btn-primary">筛选</button>
    <a href="/admin/owner-ops">清除条件</a>
  </form>`;
  const rows = board.rows.map(row => h`<tr>
    <th scope="row">${row.id}</th>
    <td>${row.created_at}</td>
    <td>${row.action}</td>
    <td>${row.subject}</td>
    <td>${row.target}</td>
    <td>${payloadCell(row.payload)}</td>
    <td><code>${row.dedup_key.slice(0, 12)}</code></td>
  </tr>`);
  const pager = adminPager('/admin/owner-ops', board.params, OWNER_OPS_PAGE_KEY, board);
  return h`${adminNav('/admin/owner-ops')}
    ${adminPanel('筛选', filterForm)}
    ${adminPanel('站主操作（append-only）', h`${csvLink}${pager}
      ${adminTable(['编号', '时间', '动作', '主体', '对象', '载荷', '去重键'], rows,
        `站主侧写操作流水 · 每页 ${board.pageSize} 条 · 只读，不可修改、不可删除。`)}
      ${pager}`)}
    <p class="muted">查询特征：按编号倒序分页（LIMIT/OFFSET，主键扫描）；动作、主体与对象为 LIKE 子串过滤（三个筛选都带前导通配，无索引可用）。此页为纯读，不写审计、不占请求号。</p>`;
}
