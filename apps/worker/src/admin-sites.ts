// src/admin-sites.ts — the site-status board of the administrator console
// (SSOT item 18, domain A: 站点状态机 active / pending / unreachable / delisted).
//
// Before this module `sites.status` had exactly one writer: the daily
// directory-alerts reconcile against `public/data/delisted.json`, so an
// emergency takedown meant editing a file, pushing it and waiting up to a day.
// The console now sets any of the four states from any other through the
// write-only view `admin_site_status`: the INSTEAD OF trigger writes the
// business UPDATE and its `admin_audit` row in one statement, and this module
// reserves the request id in the same `db.batch` (the shape of
// `admin_site_reclassify`). A reason is mandatory and travels inside the audit
// row — the audit trail is the only place the history lives.
//
// Two automatic writers still exist and are deliberately NOT rewritten here:
//   · d1-sync / d1-load upserts — status is now preserved on conflict (never
//     overwritten by a snapshot), so a manual state survives a rescan;
//   · reconcileDirectoryPresence — only flips active↔delisted against the
//     published list. A manual `delisted` not in the file is therefore lifted
//     on the next run, and a manual `active` for a listed domain is flipped
//     back; the board says so in red above the table.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { renderAuditTable, requestReserved, reserveRequestStatement } from './admin-audit.ts';
import {
  adminAlert,
  adminField,
  adminNav,
  adminPanel,
  adminSubNav,
  adminTable,
} from './admin-ui.ts';
import {
  canonicalDomain,
  isReplayViolation,
  landedCount,
  normalizeRequestId,
  normalizeSubject,
} from './admin-content.ts';
import type { AdminAuditEntryView } from './admin-audit.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The four states of the SSOT state machine. */
export const SITE_STATUSES = ['active', 'pending', 'unreachable', 'delisted'] as const;
export type SiteStatus = (typeof SITE_STATUSES)[number];

/** The console's Chinese label per state. */
const STATUS_LABELS: Record<string, string> = {
  active: '在架',
  pending: '待处理',
  unreachable: '无法访问',
  delisted: '已下架',
};

/** One page of the board. */
const SITE_PAGE_SIZE = 50;
/** Status-change audit rows kept on the page. */
const STATUS_AUDIT_LIMIT = 20;
/** The reason of one status change, as the trigger accepts it. */
const REASON_MAX = 200;

export interface SiteStatusRow {
  domain: string;
  title: string | null;
  status: string | null;
  scanned_at: string | null;
  updated_at: string | null;
}

export interface SiteStatusBoard {
  rows: SiteStatusRow[];
  total: number;
  page: number;
  pages: number;
  /** Echoed back into the filter form. */
  domain: string;
  status: string;
  /** `null` = the published delisted.json could not be fetched this render. */
  retired: Record<string, unknown> | null;
  recent: AdminAuditEntryView[];
}

/** A literal substring inside `LIKE`, escaped like admin-audit does. */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * One page of `sites`, filtered by domain substring and/or status, newest
 * audit rows beside it. `retired` is the published retirement map (or null
 * when it could not be fetched) — the page uses it to warn that a manual
 * "back to active" for a listed domain is reverted by the next reconcile.
 */
export async function readSiteStatusBoard(
  db: Db,
  query: { domain?: string; status?: string; page?: number } = {},
  retired: Record<string, unknown> | null,
): Promise<SiteStatusBoard> {
  const domainFilter = (query.domain ?? '').trim().toLowerCase().slice(0, 253);
  const rawStatus = (query.status ?? '').trim();
  const statusFilter = (SITE_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus : '';
  const clauses: string[] = [];
  const params: SqlParam[] = [];
  if (domainFilter) {
    clauses.push(`domain LIKE ? ESCAPE '\\'`);
    params.push(likeContains(domainFilter));
  }
  if (statusFilter) {
    clauses.push('status = ?');
    params.push(statusFilter);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM sites ${where}`)
    .get<{ n: number }>(...params);
  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / SITE_PAGE_SIZE));
  const requested = Math.floor(query.page ?? 1);
  const page = Math.max(1, Math.min(pages, Number.isFinite(requested) ? requested : 1));

  const rows = await db
    .prepare(`SELECT domain, COALESCE(title_override, title) AS title, status, scanned_at, updated_at FROM sites ${where}
              ORDER BY domain ASC LIMIT ? OFFSET ?`)
    .all<SiteStatusRow>(...params, SITE_PAGE_SIZE, (page - 1) * SITE_PAGE_SIZE);

  const auditRows = await db
    .prepare(`SELECT id, request_id, action, subject, target, before_json, after_json, created_at
              FROM admin_audit WHERE action = 'site.status' ORDER BY id DESC LIMIT ?`)
    .all<{
      id: number; request_id: string; action: string; subject: string; target: string;
      before_json: string | null; after_json: string | null; created_at: string;
    }>(STATUS_AUDIT_LIMIT);
  const recent = auditRows.map(({ before_json, after_json, ...row }) => ({
    ...row,
    before: before_json === null ? null : JSON.parse(before_json),
    after: after_json === null ? null : JSON.parse(after_json),
  }));

  return { rows, total, page, pages, domain: domainFilter, status: statusFilter, retired, recent };
}

/**
 * Move one site to another state. Single domain per call: the board renders
 * one form per row, so one request decides one row (like the claim buttons).
 *
 * Returns `conflict` for an unusable input, an unknown domain, an unchanged
 * state or a trigger-side rejection; `replayed` for a repeated request id.
 */
export async function setSiteStatus(
  db: Db,
  input: { requestId: string; subject: string; domain: string; status: string; reason: string },
): Promise<'applied' | 'replayed' | 'conflict'> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = typeof input.domain === 'string' ? canonicalDomain(input.domain) : null;
  const status = (SITE_STATUSES as readonly string[]).includes(input.status) ? input.status : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!requestId || !subject || !domain || !status) return 'conflict';
  if (reason.length < 1 || reason.length > REASON_MAX) return 'conflict';

  if (await requestReserved(db, requestId)) return 'replayed';

  const current = await db
    .prepare('SELECT status FROM sites WHERE domain = ?')
    .get<{ status: string | null }>(domain);
  if (!current || current.status === status) return 'conflict';

  try {
    await db.batch([
      reserveRequestStatement({ requestId, action: 'site.status', subject }),
      {
        sql: `INSERT INTO admin_site_status (request_id, subject, domain, status, reason)
              VALUES (?, ?, ?, ?, ?)`,
        params: [requestId, subject, domain, status, reason],
      },
    ]);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) return 'replayed';
    throw error;
  }
  // The audit row is the proof the transition landed (a no-op writes none).
  return (await landedCount(db, requestId, 'site.status')) === 1 ? 'applied' : 'conflict';
}

/** The status chip of one row. */
function statusChip(status: string | null): HtmlEscapedString {
  const value = status ?? '—';
  const tone = value === 'active' ? 'ok' : value === 'delisted' ? 'error' : 'warn';
  return h`<span class="${tone}">${STATUS_LABELS[value] ?? value}（${value}）</span>`;
}

/** The delisted.json column: is the domain on the published retirement list? */
function retiredCell(board: SiteStatusBoard, domain: string): HtmlEscapedString {
  if (!board.retired) return h`<td class="muted">未知（列表未取到）</td>`;
  const listed = Object.prototype.hasOwnProperty.call(board.retired, domain);
  if (!listed) return h`<td class="muted">—</td>`;
  return h`<td style="color:var(--danger)">在册 · 下轮对账会翻回 delisted</td>`;
}

/** The per-row change form: hidden domain + state select + required reason. */
function statusForm(row: SiteStatusRow): HtmlEscapedString {
  const options = SITE_STATUSES.map(state =>
    h`<option value="${state}">${STATUS_LABELS[state]}（${state}）</option>`);
  return h`<form method="post" action="/admin/sites/status">
    <input type="hidden" name="domain" value="${row.domain}">
    <input type="hidden" name="request_id" value="${crypto.randomUUID()}">
    <select name="status" required aria-label="${row.domain} 的新状态">
      <option value="" disabled selected>选择新状态…</option>${options}</select>
    <input name="reason" required maxlength="${REASON_MAX}" placeholder="原因（必填）"
           aria-label="${row.domain} 的变更原因">
    <button type="submit">改状态</button>
  </form>`;
}

/** The whole body of `/admin/sites`. */
export function renderSiteStatusBoard(
  board: SiteStatusBoard,
  options: { canWrite: boolean; notice?: HtmlEscapedString },
): HtmlEscapedString {
  const filter = h`<form method="get" action="/admin/sites">
    ${adminField('域名包含', h`<input name="domain" value="${board.domain}" maxlength="253" placeholder="example.com">`)}
    ${adminField('状态', h`<select name="status">
      <option value=""${board.status === '' ? h` selected` : ''}>全部</option>
      ${SITE_STATUSES.map(state => h`<option value="${state}"${state === board.status ? h` selected` : ''}>${STATUS_LABELS[state]}（${state}）</option>`)}
    </select>`)}
    <button type="submit">筛选</button>
  </form>`;

  const rows = board.rows.map(row => h`<tr>
    <th scope="row"><a href="/site/${row.domain}/" rel="noopener">${row.domain}</a></th>
    <td>${row.title ?? ''}</td>
    <td>${statusChip(row.status)}</td>
    ${retiredCell(board, row.domain)}
    <td>${row.scanned_at ?? '—'}</td>
    <td>${row.updated_at ?? '—'}</td>
    <td>${options.canWrite ? statusForm(row) : ''}</td>
  </tr>`);

  const warning = board.retired
    ? adminAlert('error',
        'delisted.json 在册的域名，人工改回 active 会在下一次每日对账（reconcile）被翻回 delisted（每轮上限 100 个）；要永久上架请先把它从 apps/web/public/data/delisted.json 移除并发布。人工设置的 pending / unreachable 不受对账影响。')
    : adminAlert('warn', '本次未能取到已发布的 delisted.json，无法判断哪些域名在册——改状态前请自行确认，避免下轮对账翻转。');

  const table = adminTable(
    ['域名', '标题', '状态', 'delisted.json', '最近扫描', '更新时间', ...(options.canWrite ? ['操作'] : [])],
    rows,
    `共 ${board.total} 个站点，按域名排序，每页 ${SITE_PAGE_SIZE} 条。`,
  );
  const pager = board.pages > 1
    ? h`<p class="muted">第 ${board.page} / ${board.pages} 页
      ${board.page > 1 ? h`<a href="/admin/sites?page=${board.page - 1}&domain=${encodeURIComponent(board.domain)}&status=${encodeURIComponent(board.status)}">上一页</a>` : ''}
      ${board.page < board.pages ? h`<a href="/admin/sites?page=${board.page + 1}&domain=${encodeURIComponent(board.domain)}&status=${encodeURIComponent(board.status)}">下一页</a>` : ''}</p>`
    : '';

  return h`${adminNav('/admin/')}${adminSubNav('/admin/sites')}
    ${options.notice ?? ''}
    ${adminPanel('说明', h`<p class="muted">四态可任意互转；每次变更必填原因，并在同一条事务里写入审计（action <code>site.status</code>，对象 <code>site:域名</code>）。公开目录只返回 <code>status = 'active'</code> 的站点。</p>`)}
    ${adminPanel('筛选', filter)}
    ${adminPanel(`站点状态（第 ${board.page} / ${board.pages} 页）`, h`${warning}${table}${pager}`)}
    ${adminPanel('状态变更审计（最近 20 条）', renderAuditTable(board.recent, '共享审计轨迹中 action = site.status 的最近记录。'))}`;
}
