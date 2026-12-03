// src/admin-queue.ts — the scan-queue board of the administrator console
// (SSOT item 18, domain A): the recent submissions, the active backlog and
// the retry audit trail, plus their CSV exports (coverage audit P2-24).
//
// Recent and backlog are pages of ADMIN_PAGE_SIZE rows (they used to stop at
// "the first 50 rows"); the audit panel keeps its fixed 50-row window. The
// exports are pure reads — no audit row, no request-id claim — and mask
// exactly what the HTML board masks (the submitter note, the operator
// label), so a CSV never widens what the page shows.

import { operatorLabel } from './admin-audit.ts';
import { ADMIN_EXPORT_CAP, pageNumber, readPaged } from './admin-paging.ts';
import type { Db } from './db.ts';

export interface SubmissionSnapshot {
  id: number;
  domain: string | null;
  status: string | null;
  source: string | null;
  created_at: string | null;
  done_at: string | null;
}

/** Board row: the snapshot plus the join and the two columns the audit
 * P2-22 asks the console to surface (priority badge, submitter note). */
export type QueueRow = SubmissionSnapshot & {
  site_status: string | null;
  priority: number;
  submitter_note: string | null;
};

type AuditRow = {
  request_id: string;
  action: 'retry';
  subject: string;
  created_at: string;
  before_json: string;
  after_json: string;
};

/** One row of the retry audit panel, before/after snapshots parsed. */
export interface QueueAuditView {
  request_id: string;
  action: 'retry';
  subject: string;
  created_at: string;
  before: SubmissionSnapshot;
  after: SubmissionSnapshot;
}

/** The audit panel keeps its fixed window; the two lists page at this size. */
const BOARD_LIMIT = 50;
const QUEUE_COLUMNS = `q.id, q.domain, q.status, q.source, q.created_at, q.done_at,
         q.priority, q.submitter_note, s.status AS site_status`;
const QUEUE_FROM = `submissions q LEFT JOIN sites s ON s.domain = q.domain`;
const BACKLOG_WHERE = `q.status IN ('queued', 'pending', 'scanning')`;
const RECENT_ORDER = 'q.created_at DESC, q.id DESC';
const BACKLOG_ORDER = 'q.created_at ASC, q.id ASC';

/** Where one paged queue section stands, echoed into its pager. */
export interface QueuePager {
  page: number;
  pages: number;
  total: number;
}

/** The board result: `recent` / `backlog` are the CURRENT page's rows (the
 * JSON consumers depend on the arrays), `pagers` says where each stands. */
export interface AdminQueueBoard {
  recent: QueueRow[];
  backlog: QueueRow[];
  audit: QueueAuditView[];
  pagers: { recent: QueuePager; backlog: QueuePager };
}

function toAuditView(row: AuditRow): QueueAuditView {
  const { before_json, after_json, ...rest } = row;
  return {
    ...rest,
    before: JSON.parse(before_json) as SubmissionSnapshot,
    after: JSON.parse(after_json) as SubmissionSnapshot,
  };
}

/**
 * Private board data. Call only after verifying admin access.
 *
 * `params` carries the `<section>_page` values of the request (coverage
 * audit P2-24): recent and backlog page at ADMIN_PAGE_SIZE rows, the audit
 * panel keeps its fixed 50-row window, and `pagers` reports page/pages/total
 * per list. The default reads page 1 of both lists, exactly as before.
 */
export async function readAdminQueue(db: Db, params: Record<string, string> = {}): Promise<AdminQueueBoard> {
  const [recent, backlog, auditRows] = await Promise.all([
    readPaged<QueueRow>(db, {
      select: QUEUE_COLUMNS,
      from: QUEUE_FROM,
      orderBy: RECENT_ORDER,
      page: pageNumber(params, 'queue_recent'),
    }),
    readPaged<QueueRow>(db, {
      select: QUEUE_COLUMNS,
      from: QUEUE_FROM,
      where: BACKLOG_WHERE,
      orderBy: BACKLOG_ORDER,
      page: pageNumber(params, 'queue_backlog'),
    }),
    db.prepare(`SELECT request_id, action, subject, created_at, before_json, after_json
                FROM admin_queue_audit ORDER BY created_at DESC, request_id DESC LIMIT ?`)
      .all<AuditRow>(BOARD_LIMIT),
  ]);
  return {
    recent: recent.rows,
    backlog: backlog.rows,
    audit: auditRows.map(toAuditView),
    pagers: {
      recent: { page: recent.page, pages: recent.pages, total: recent.total },
      backlog: { page: backlog.page, pages: backlog.pages, total: backlog.total },
    },
  };
}

/**
 * The submitter note as the console shows it (audit P2-22): a reader never
 * sees it, an address inside it keeps only its first character, and the cell
 * stops at 60 characters. The HTML board (`noteCell` in admin.ts) and the
 * queue CSV export share this one mask, so neither can widen the other.
 */
export function maskSubmitterNote(note: string | null | undefined, canWrite: boolean): string {
  if (!canWrite || !note) return '—';
  const masked = note.replace(/([\w.+-]+)@([\w.-]+\w)/g, (_match: string, local: string, domain: string) =>
    `${local.slice(0, 1)}***@${domain}`);
  return masked.length > 60 ? `${masked.slice(0, 60)}…` : masked;
}

// ---------------------------------------------------------------------------
// CSV exports (coverage audit P2-24) — pure reads: no audit row, no request id
// ---------------------------------------------------------------------------

/** The sections one queue export covers. */
export type QueueExportSection = 'recent' | 'backlog' | 'audit';

/** The recent/backlog columns, in the page's order (the retry column is a
 * form, not data). */
export const QUEUE_CSV_HEADERS = ['域名', '队列状态', '站点状态', '来源', '优先级', '备注', '入队', '结束'];

/** The audit panel columns (时间 / 对象 / 变更), in the page's order. */
export const QUEUE_AUDIT_CSV_HEADERS = ['时间', '对象', '变更'];

/** The header row of one export section. */
export function queueCsvHeaders(section: QueueExportSection): string[] {
  return section === 'audit' ? QUEUE_AUDIT_CSV_HEADERS : QUEUE_CSV_HEADERS;
}

/**
 * The whole section for a CSV export: a pure read, no audit row, no
 * request-id claim, bounded by `cap`. Overloads keep the row type aligned
 * with the section: the audit rows carry parsed snapshots, the queue rows
 * carry the joined board columns.
 */
export async function readQueueExport(db: Db, section: 'recent' | 'backlog', cap?: number): Promise<QueueRow[]>;
export async function readQueueExport(db: Db, section: 'audit', cap?: number): Promise<QueueAuditView[]>;
export async function readQueueExport(
  db: Db,
  section: QueueExportSection,
  cap = ADMIN_EXPORT_CAP,
): Promise<QueueRow[] | QueueAuditView[]> {
  if (section === 'audit') {
    const rows = await db
      .prepare(`SELECT request_id, action, subject, created_at, before_json, after_json
                FROM admin_queue_audit ORDER BY created_at DESC, request_id DESC LIMIT ?`)
      .all<AuditRow>(cap);
    return rows.map(toAuditView);
  }
  const where = section === 'backlog' ? `WHERE ${BACKLOG_WHERE}` : '';
  const orderBy = section === 'backlog' ? BACKLOG_ORDER : RECENT_ORDER;
  return db
    .prepare(`SELECT ${QUEUE_COLUMNS} FROM ${QUEUE_FROM} ${where} ORDER BY ${orderBy} LIMIT ?`)
    .all<QueueRow>(cap);
}

/** One recent/backlog row as CSV cells — the page's columns, masked at read
 * time. `canWrite` draws the same privacy line as the HTML board. */
export function queueCsvRow(row: QueueRow, canWrite = true): unknown[] {
  return [
    row.domain,
    row.status,
    row.site_status,
    row.source,
    row.priority > 0 ? `优先 P${row.priority}` : '—',
    maskSubmitterNote(row.submitter_note, canWrite),
    row.created_at,
    row.done_at,
  ];
}

/** One audit row as CSV cells, operator masked exactly like the table. */
export function queueAuditCsvRow(entry: QueueAuditView): unknown[] {
  return [
    entry.created_at,
    operatorLabel(entry.subject),
    `${entry.before.domain} · #${entry.before.id} (${entry.before.status}) → #${entry.after.id} (${entry.after.status})`,
  ];
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The caller supplies an authenticated Access subject, never one from request JSON. */
export async function retryAdminSubmission(
  db: Db,
  { id, requestId, subject }: { id: number; requestId: string; subject: string },
): Promise<'queued' | 'replayed' | 'conflict'> {
  if (!Number.isSafeInteger(id) || id < 1 || !UUID.test(requestId) || !subject.trim()) return 'conflict';
  const key = requestId.toLowerCase();

  // The INSTEAD OF INSERT trigger returns no row when its guard rejects the
  // attempt. A successful statement commits both the submission and its audit.
  const inserted = await db.prepare(`
    INSERT INTO admin_queue_retry (request_id, submission_id, subject) VALUES (?, ?, ?)
    RETURNING request_id
  `).get(key, id, subject);
  if (inserted) return 'queued';

  // Only a committed action claims the UUID. A replay must match its operator
  // and original submission even if the queue has changed in the meantime.
  const prior = await db.prepare(`
    SELECT 1 FROM admin_queue_audit
    WHERE request_id = ? AND submission_id = ? AND subject = ? AND action = 'retry'
  `).get(key, id, subject);
  return prior ? 'replayed' : 'conflict';
}
