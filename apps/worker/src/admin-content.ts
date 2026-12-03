// src/admin-content.ts — the content & community board of the administrator
// console (SSOT item 18, domain B).
//
// Four operator workflows live here:
//   1. claim moderation       — owner statements wait in `claims` until an
//                               operator publishes or rejects them, and a
//                               published one can be withdrawn again
//                               (`claims.unpublish`, coverage audit P0-3);
//   2. batch reclassification — the directory is full of sites in the `other`
//                               category, so the operator moves them in
//                               batches;
//   3. correction tickets     — a tracked request to fix a category, title,
//                               score or state.
//   4. queue / verified / title — a queued submission can be rejected before
//                               the scanner sees it (`submission.reject`,
//                               P1-10), an owner-verified flag can be revoked
//                               (`site.unverify`, P1-14) and a manual title
//                               can be pinned over the snapshot
//                               (`site.title`, P1-13).
// (The owner-mailbox handling lives in src/admin-owners.ts, same domain.)
//
// Every write is paired with its row in the shared append-only audit trail
// (src/admin-audit.ts). The business write and the audit row are put into one
// `db.batch([...])`, which D1 runs inside a single transaction: a site is
// never reclassified without its audit row, and a claim is never published
// without one either. The audit insert is guarded by the state the business
// write produced, so an audit row can only exist for a write that landed.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
// The repository's own domain helpers: the scanner strips scheme, path, port
// and a leading `www.`, the worker validates the bare FQDN. An operator never
// gets a second definition of "the same domain".
import { normalizeDomain as stripHost } from '../../../packages/scanner/src/http.ts';
import {
  operatorLabel,
  renderAuditTable,
  requestReserved,
  reserveRequestStatement,
  readAdminAudit,
  type AdminAuditEntryView,
} from './admin-audit.ts';
// The audit subject label is a shared concern (the audit page and the scoring
// board use it too); it lives with the trail it decorates and is re-exported
// here for the existing importers.
export { operatorLabel };
import {
  adminAlert,
  adminField,
  adminForm,
  adminNav,
  adminPanel,
  adminStat,
  adminTable,
} from './admin-ui.ts';
import {
  adminPager,
  ADMIN_EXPORT_CAP,
  ADMIN_PAGE_SIZE,
  normalizeParams,
  pageNumber,
  readPaged,
  type PageKey,
  type PagedSection,
} from './admin-paging.ts';
import type { Db, SqlParam } from './db.ts';
import { normalizeDomain as validateDomain } from './domain.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Rows shown per board section. */
const BOARD_LIMIT = 50;
/** Claims one moderation batch may decide. */
const CLAIM_BATCH_LIMIT = 100;
/** Domains one reclassification batch may move. */
const RECLASSIFY_BATCH_LIMIT = 40;
/** D1 allows 100 bound parameters per query — an `IN (...)` list stays below. */
const IN_CHUNK = 50;
/** Maximum length of a correction ticket detail. */
const DETAIL_MAX = 500;
/** Maximum length of a manual site title (`sites.title_override`). */
const TITLE_MAX = 200;
/** The queue states a submission may still be rejected from (fail-closed:
 * an item already handed to the scanner is never yanked from under it). */
const REJECTABLE_STATUSES = ['queued', 'pending'] as const;
/** The kinds a correction ticket may carry. */
const TICKET_KINDS = ['category', 'title', 'score', 'status', 'other'] as const;

/** Column list / filter / order shared by the paged lists and their CSV
 * exports (coverage audit P2-24), so a column can never mean two things. */
const CLAIM_SELECT = 'id, domain, statement, created_at';
const CLAIM_WHERE_PENDING = `status = 'pending'`;
const CLAIM_ORDER = 'id ASC';
const TICKET_SELECT = `id, domain, kind, detail, status, subject, created_at, updated_at, closed_at`;
const TICKET_ORDER = `CASE WHEN status = 'open' THEN 0 ELSE 1 END, id ASC`;
const SUBMISSION_SELECT = 'id, domain, source, status, created_at';
const SUBMISSION_WHERE = `status IN ('${REJECTABLE_STATUSES.join("', '")}')
           AND domain IS NOT NULL AND trim(domain) <> ''`;
const SUBMISSION_ORDER = '(created_at IS NULL), created_at ASC, id ASC';

// ---------------------------------------------------------------------------
// Board data
// ---------------------------------------------------------------------------

export interface PendingClaim {
  id: number;
  domain: string;
  statement: string;
  created_at: string | null;
}

export interface CorrectionTicket {
  id: number;
  domain: string;
  kind: string;
  detail: string;
  status: string;
  subject: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface VerifiedSite {
  domain: string;
  title: string | null;
  grade: string | null;
  verified_at: string | null;
  verify_method: string | null;
  mailbox_registered: 0 | 1;
}

/** A submission that is still waiting for the scanner. */
export interface PendingSubmission {
  id: number;
  domain: string;
  source: string | null;
  status: string;
  created_at: string | null;
}

/** A site whose title a human pinned over the snapshot. */
export interface TitleOverrideRow {
  domain: string;
  title: string | null;
  title_override: string;
}

export interface ContentBoard {
  pendingClaims: PendingClaim[];
  publishedClaims: PendingClaim[];
  tickets: CorrectionTicket[];
  verifiedSites: VerifiedSite[];
  pendingSubmissions: PendingSubmission[];
  titleOverrides: TitleOverrideRow[];
  categories: { id: number; slug: string; name_zh: string | null; name_en: string | null }[];
  otherCount: number;
  otherSites: { domain: string; title: string | null; rank: number | null; grade: string | null }[];
  audit: AdminAuditEntryView[];
  /** Page state per `<section>_page` key, so a pager link can preserve the
   * other sections (coverage audit P2-24). */
  paged: Record<string, PagedSection>;
  /** The page parameters this board was read with, echoed into every link. */
  params: Record<string, string>;
}

interface ClaimRow {
  id: number;
  domain: string | null;
  statement: string | null;
  created_at: string | null;
}

interface TicketRow {
  id: number;
  domain: string;
  kind: string;
  detail: string;
  status: string;
  subject: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

interface VerifiedRow {
  domain: string;
  title: string | null;
  grade: string | null;
  verified_at: string | null;
  verify_method: string | null;
  mailbox_registered: number;
}

interface CategoryRow {
  id: number;
  slug: string;
  name_zh: string | null;
  name_en: string | null;
}

interface SiteCategoryRow {
  domain: string;
  category_id: number | null;
  category_slug: string | null;
}

interface OtherSiteRow {
  domain: string;
  title: string | null;
  rank: number | null;
  grade: string | null;
}

interface SubmissionRow {
  id: number;
  domain: string;
  source: string | null;
  status: string;
  created_at: string | null;
}

interface TitleRow {
  domain: string;
  title: string | null;
  title_override: string;
}

/** The board view of one claim row. */
function toPendingClaim(row: ClaimRow): PendingClaim {
  return { id: row.id, domain: row.domain ?? '', statement: row.statement ?? '', created_at: row.created_at };
}

/** The board view of one correction-ticket row. */
function toTicket(row: TicketRow): CorrectionTicket {
  return {
    id: row.id, domain: row.domain, kind: row.kind, detail: row.detail, status: row.status,
    subject: row.subject, created_at: row.created_at, updated_at: row.updated_at, closed_at: row.closed_at,
  };
}

/** The board view of one still-queued submission row. */
function toPendingSubmission(row: SubmissionRow): PendingSubmission {
  return { id: row.id, domain: row.domain, source: row.source, status: row.status, created_at: row.created_at };
}

/**
 * The private board data. Call only after the admin access check passed.
 *
 * Every list that used to stop at "the first 50 rows" is now a page
 * (coverage audit P2-24): `params` carries the `<section>_page` values of the
 * request, the default reads page 1 of everything, and the pager links carry
 * the same map back so paging one panel never resets another.
 */
export async function readContentBoard(db: Db, params: Record<string, string> = {}): Promise<ContentBoard> {
  const [claims, published, tickets, verified, submissions, titleOverrides, otherSites, categories, other, audit] = await Promise.all([
    readPaged<ClaimRow>(db, {
      select: CLAIM_SELECT,
      from: 'claims',
      where: CLAIM_WHERE_PENDING,
      orderBy: CLAIM_ORDER,
      page: pageNumber(params, 'claims'),
    }),
    readPaged<ClaimRow>(db, {
      select: CLAIM_SELECT,
      from: 'claims',
      where: `status = 'published'`,
      orderBy: 'id DESC',
      page: pageNumber(params, 'published'),
    }),
    readPaged<TicketRow>(db, {
      select: TICKET_SELECT,
      from: 'admin_correction_tickets',
      orderBy: TICKET_ORDER,
      page: pageNumber(params, 'tickets'),
    }),
    readPaged<VerifiedRow>(db, {
      select: `s.domain, COALESCE(s.title_override, s.title) AS title, s.grade,
                o.verified_at AS verified_at,
                o.verify_method AS verify_method,
                CASE WHEN m.domain IS NULL THEN 0 ELSE 1 END AS mailbox_registered`,
      from: `sites s
         LEFT JOIN owners o ON o.domain = s.domain
         LEFT JOIN owner_emails m ON m.domain = s.domain AND m.verified_at IS NOT NULL`,
      where: 's.verified = 1',
      orderBy: '(o.verified_at IS NULL), o.verified_at DESC, s.domain ASC',
      page: pageNumber(params, 'verified'),
    }),
    readPaged<SubmissionRow>(db, {
      select: SUBMISSION_SELECT,
      from: 'submissions',
      where: SUBMISSION_WHERE,
      orderBy: SUBMISSION_ORDER,
      page: pageNumber(params, 'submissions'),
    }),
    readPaged<TitleRow>(db, {
      select: 'domain, title, title_override',
      from: 'sites',
      where: 'title_override IS NOT NULL',
      orderBy: '(updated_at IS NULL), updated_at DESC, domain ASC',
      page: pageNumber(params, 'titles'),
    }),
    readPaged<OtherSiteRow>(db, {
      select: 's.domain, COALESCE(s.title_override, s.title) AS title, s.rank, s.grade',
      from: 'sites s JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id)',
      where: `c.slug = 'other' AND COALESCE(s.title_override, s.title) IS NOT NULL
           AND trim(COALESCE(s.title_override, s.title)) <> ''`,
      orderBy: '(s.rank IS NULL), s.rank ASC, s.domain ASC',
      page: pageNumber(params, 'other'),
    }),
    db.prepare(`SELECT id, slug, name_zh, name_en FROM categories ORDER BY id ASC`).all<CategoryRow>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM sites s
         JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id) WHERE c.slug = 'other'`,
      )
      .get<{ n: number }>(),
    readAdminAudit(db, BOARD_LIMIT),
  ]);

  const meta = (paged: { page: number; pages: number; total: number; pageSize: number }): PagedSection => ({
    page: paged.page,
    pages: paged.pages,
    total: paged.total,
    pageSize: paged.pageSize,
  });
  const PAGED: Record<string, PagedSection> = {
    claims: meta(claims),
    published: meta(published),
    tickets: meta(tickets),
    verified: meta(verified),
    submissions: meta(submissions),
    titles: meta(titleOverrides),
    other: meta(otherSites),
  };

  return {
    pendingClaims: claims.rows.map(toPendingClaim),
    publishedClaims: published.rows.map(toPendingClaim),
    tickets: tickets.rows.map(toTicket),
    verifiedSites: verified.rows.map(row => ({
      domain: row.domain,
      title: row.title,
      grade: row.grade,
      verified_at: row.verified_at,
      verify_method: row.verify_method,
      mailbox_registered: row.mailbox_registered === 1 ? 1 : 0,
    })),
    pendingSubmissions: submissions.rows.map(toPendingSubmission),
    titleOverrides: titleOverrides.rows.map(row => ({
      domain: row.domain,
      title: row.title,
      title_override: row.title_override,
    })),
    categories: categories.map(row => ({
      id: row.id,
      slug: row.slug,
      name_zh: row.name_zh,
      name_en: row.name_en,
    })),
    otherCount: Number(other?.n ?? 0),
    otherSites: otherSites.rows.map(row => ({
      domain: row.domain,
      title: row.title,
      rank: row.rank,
      grade: row.grade,
    })),
    audit,
    paged: PAGED,
    params: normalizeParams(params, PAGED),
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** The canonical key of a site. `null` when the input is not a domain.
 * Shared with the domain-A boards (admin-sites / admin-rescan). */
export function canonicalDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = stripHost(raw);
  if (!stripped) return null;
  return validateDomain(stripped);
}

/** The replay key of an action. Empty when the caller sent nothing usable. */
export function normalizeRequestId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const id = raw.trim().toLowerCase();
  return id.length > 0 && id.length <= 128 ? id : '';
}

/** The authenticated operator. Never taken from the request body. */
export function normalizeSubject(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const subject = raw.trim();
  return subject.length > 0 && subject.length <= 256 ? subject : '';
}

/** Positive, de-duplicated ids in the caller's order. `null` when invalid. */
function normalizeIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CLAIM_BATCH_LIMIT) return null;
  const ids: number[] = [];
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
    if (!ids.includes(value)) ids.push(value);
  }
  return ids.length > 0 ? ids : null;
}

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * Claim a request id on its own. Used when an action turns out to change
 * nothing: the receipt still exists, so the same request cannot act later.
 */
async function reserveRequest(
  db: Db,
  requestId: string,
  action: string,
  subject: string,
): Promise<'reserved' | 'replayed'> {
  try {
    await db
      .prepare('INSERT INTO admin_requests (request_id, action, subject, created_at) VALUES (?, ?, ?, ?)')
      .run(requestId, action, subject, new Date().toISOString());
    return 'reserved';
  } catch (error) {
    if (isReplayViolation(error)) return 'replayed';
    throw error;
  }
}

/** True when the failure was the replay key (unique index) rather than a bug. */
export function isReplayViolation(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  return /UNIQUE constraint failed|append-only/i.test(message);
}

// ---------------------------------------------------------------------------
// 1. Claim moderation
// ---------------------------------------------------------------------------

/**
 * Decide a batch of owner statements. Only `pending` claims can be decided;
 * a claim that was already handled is counted as skipped, not as an error.
 */
/**
 * How many objects an action really changed. A write into a write-only view
 * reports no rows of its own — the audit row the trigger wrote is the proof
 * that the change landed, and it exists exactly when it did.
 */
export async function landedCount(db: Db, requestId: string, action: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE request_id = ? AND action = ?')
    .get<{ n: number }>(requestId, action);
  return Number(row?.n ?? 0);
}

export async function moderateClaims(
  db: Db,
  input: {
    requestId: string;
    subject: string;
    claimIds: number[];
    decision: 'publish' | 'reject';
  },
): Promise<{ result: 'applied' | 'replayed' | 'conflict'; changed: number; skipped: number }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  if (!requestId || !subject) return { result: 'conflict', changed: 0, skipped: 0 };
  if (input.decision !== 'publish' && input.decision !== 'reject') {
    return { result: 'conflict', changed: 0, skipped: 0 };
  }
  const ids = normalizeIds(input.claimIds);
  if (!ids) return { result: 'conflict', changed: 0, skipped: 0 };

  const action = input.decision === 'publish' ? 'claims.publish' : 'claims.reject';

  // The replay key: a request id may act only once.
  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: 0, skipped: 0 };

  const pending = new Set<number>();
  for (const chunk of chunks(ids, IN_CHUNK)) {
    const rows = await db
      .prepare(
        `SELECT id FROM claims WHERE status = 'pending' AND id IN (${placeholders(chunk.length)})`,
      )
      .all<{ id: number }>(...chunk);
    for (const row of rows) pending.add(row.id);
  }
  const skipped = ids.length - pending.size;
  const targets = ids.filter(id => pending.has(id));
  if (targets.length === 0) {
    // Nothing to decide, but the request is still claimed: a later retry of
    // the same form must not decide a claim that became pending meanwhile.
    const reserved = await reserveRequest(db, requestId, action, subject);
    return { result: reserved === 'replayed' ? 'replayed' : 'applied', changed: 0, skipped };
  }

  // The reservation and the decisions travel in one transaction: a claim can
  // never change without its audit row, and a request id can never act twice.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action, subject }),
    ...targets.map(id => ({
      sql: `INSERT INTO admin_claim_decide (request_id, subject, claim_id, decision)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, id, input.decision],
    })),
  ];

  try {
    await db.batch(writes);
  } catch (error) {
    // A concurrent request with the same id won the race.
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: 0, skipped };
    }
    throw error;
  }
  const changed = await landedCount(db, requestId, action);
  return { result: 'applied', changed, skipped };
}

// ---------------------------------------------------------------------------
// 1b. Withdrawing a published statement
// ---------------------------------------------------------------------------

/**
 * Withdraw a published owner statement (coverage audit P0-3).
 *
 * Only a `published` claim can be withdrawn — pending and rejected ones are
 * counted as skipped. The withdrawal lands as `status = 'withdrawn'`, which
 * every public read path filters out (`status = 'published'`), so the
 * statement disappears from `GET /api/v1/claims/published` immediately and
 * from `/data/claims.json` at the next site build.
 *
 * `confirm` must repeat the claim's domain (the console has no script, so the
 * typed confirmation is the guard against a mis-click); a mismatch conflicts
 * without touching anything.
 */
export async function unpublishClaim(
  db: Db,
  input: { requestId: string; subject: string; claimId: number; confirm: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict'; changed: number }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const claimId = input.claimId;
  if (!requestId || !subject || !Number.isSafeInteger(claimId) || claimId < 1) {
    return { result: 'conflict', changed: 0 };
  }
  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: 0 };

  const claim = await db
    .prepare(`SELECT id, domain, status FROM claims WHERE id = ?`)
    .get<{ id: number; domain: string | null; status: string }>(claimId);
  if (!claim || claim.status !== 'published') return { result: 'conflict', changed: 0 };

  // The typed confirmation: the domain of the statement (a claim without a
  // domain confirms with its id) has to come back before anything is hidden.
  const expected = (claim.domain ?? '').trim().toLowerCase() || `claim:${claim.id}`;
  if (String(input.confirm ?? '').trim().toLowerCase() !== expected) {
    return { result: 'conflict', changed: 0 };
  }

  // The trigger reads the old status inside the transaction, writes the audit
  // row only when the claim really is published, and withdraws it — one
  // statement, so the trail and the state can never disagree.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'claims.unpublish', subject }),
    {
      sql: `INSERT INTO admin_claim_unpublish (request_id, subject, claim_id)
            VALUES (?, ?, ?)`,
      params: [requestId, subject, claimId],
    },
  ];

  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: 0 };
    }
    throw error;
  }
  const changed = await landedCount(db, requestId, 'claims.unpublish');
  if (changed !== 1) return { result: 'conflict', changed: 0 };
  return { result: 'applied', changed };
}

// ---------------------------------------------------------------------------
// 1c. Rejecting a submission before the scanner sees it (P1-10)
// ---------------------------------------------------------------------------

/**
 * Reject one queued submission (coverage audit P1-10).
 *
 * `rejected` is not one of the queue's active states, so the public
 * `GET /api/v1/queue` — and every drain that reads it — stops returning the
 * row on the next query: no queue filter had to change, and a rejected row
 * can still be retried from domain A.
 *
 * Only `queued` / `pending` rows are accepted (fail-closed): an item already
 * handed to the scanner is never pulled from under the runner, whose
 * `POST /api/v1/queue/:domain/done` would then answer 404. `confirm` must
 * repeat the submission's domain — the console has no script, so the typed
 * confirmation is the guard against a mis-click.
 */
export async function rejectSubmission(
  db: Db,
  input: { requestId: string; subject: string; submissionId: number; confirm: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const submissionId = input.submissionId;
  if (!requestId || !subject || !Number.isSafeInteger(submissionId) || submissionId < 1) {
    return { result: 'conflict' };
  }
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const row = await db
    .prepare('SELECT id, domain, status FROM submissions WHERE id = ?')
    .get<{ id: number; domain: string | null; status: string }>(submissionId);
  const domain = (row?.domain ?? '').trim().toLowerCase();
  if (!row || !domain || !(REJECTABLE_STATUSES as readonly string[]).includes(row.status)) {
    return { result: 'conflict' };
  }
  if (String(input.confirm ?? '').trim().toLowerCase() !== domain) return { result: 'conflict' };

  // The trigger reads the state inside the transaction, writes the audit row
  // only when the row is still rejectable, and rejects it — one statement.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'submission.reject', subject }),
    {
      sql: `INSERT INTO admin_submission_reject (request_id, subject, submission_id)
            VALUES (?, ?, ?)`,
      params: [requestId, subject, submissionId],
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
  if ((await landedCount(db, requestId, 'submission.reject')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

// ---------------------------------------------------------------------------
// 1d. Revoking the owner-verified flag (P1-14)
// ---------------------------------------------------------------------------

/**
 * Revoke `sites.verified` for one site (coverage audit P1-14).
 *
 * The flag is read at runtime by `/api/v1/sites*` and by the MCP stats
 * aggregate, so a revocation is visible on the next query; the `owners` row
 * and the mailbox binding stay untouched — revoking a flag must not destroy
 * the owner's three locks. A site that is not verified conflicts (a no-op
 * writes no audit row).
 */
export async function revokeVerifiedSite(
  db: Db,
  input: { requestId: string; subject: string; domain: string; confirm: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = canonicalDomain(input.domain);
  if (!requestId || !subject || !domain) return { result: 'conflict' };
  if (String(input.confirm ?? '').trim().toLowerCase() !== domain) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const current = await db
    .prepare('SELECT verified FROM sites WHERE domain = ?')
    .get<{ verified: number | null }>(domain);
  if (!current || current.verified !== 1) return { result: 'conflict' };

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'site.unverify', subject }),
    {
      sql: `INSERT INTO admin_verified_revoke (request_id, subject, domain) VALUES (?, ?, ?)`,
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
  if ((await landedCount(db, requestId, 'site.unverify')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

// ---------------------------------------------------------------------------
// 1e. Pinning a manual site title (P1-13)
// ---------------------------------------------------------------------------

/**
 * Set (or clear) `sites.title_override` for one site (coverage audit P1-13).
 *
 * The snapshot keeps overwriting `sites.title` on every sync, so a manual
 * title lives in its own column and every read path applies
 * COALESCE(title_override, title). `clear` removes the override and lets the
 * snapshot title win again. An unchanged value conflicts — the same no-op
 * rule the status machine follows.
 */
export async function setSiteTitle(
  db: Db,
  input: { requestId: string; subject: string; domain: string; title: string; clear?: boolean },
): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = canonicalDomain(input.domain);
  const value = input.clear ? '' : String(input.title ?? '').trim();
  if (!requestId || !subject || !domain) return { result: 'conflict' };
  if (value.length > TITLE_MAX) return { result: 'conflict' };
  if (!input.clear && value.length === 0) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const current = await db
    .prepare('SELECT title_override FROM sites WHERE domain = ?')
    .get<{ title_override: string | null }>(domain);
  if (!current) return { result: 'conflict' };
  const next = value === '' ? null : value;
  if ((current.title_override ?? null) === next) return { result: 'conflict' };

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'site.title', subject }),
    {
      sql: `INSERT INTO admin_site_title (request_id, subject, domain, title)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, domain, value],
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
  if ((await landedCount(db, requestId, 'site.title')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

// ---------------------------------------------------------------------------
// 2. Batch reclassification
// ---------------------------------------------------------------------------

/**
 * Move a batch of sites into another category. The decision is written to
 * `category_override` (the manual column) and `updated_at` is touched —
 * `category_id` stays the rule-derived value, title, verified, rank, status
 * and grade stay exactly as the scanner left them. The effective category is
 * COALESCE(category_override, category_id), so a manual label survives the
 * rule-driven backfill.
 */
export async function reclassifySites(
  db: Db,
  input: { requestId: string; subject: string; domains: string[]; categorySlug: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict'; changed: number; skipped: string[] }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  if (!requestId || !subject) return { result: 'conflict', changed: 0, skipped: [] };

  const rawDomains = input.domains;
  if (!Array.isArray(rawDomains) || rawDomains.length === 0 || rawDomains.length > RECLASSIFY_BATCH_LIMIT) {
    return { result: 'conflict', changed: 0, skipped: [] };
  }
  const slug = typeof input.categorySlug === 'string' ? input.categorySlug.trim() : '';
  if (!slug) return { result: 'conflict', changed: 0, skipped: [] };

  // One unusable domain rejects the whole batch: a half-applied
  // reclassification is worse than none.
  const domains: string[] = [];
  for (const raw of rawDomains) {
    const domain = canonicalDomain(raw);
    if (!domain) return { result: 'conflict', changed: 0, skipped: [] };
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (domains.length === 0) return { result: 'conflict', changed: 0, skipped: [] };

  const category = await db
    .prepare('SELECT id, slug FROM categories WHERE slug = ?')
    .get<{ id: number; slug: string }>(slug);
  if (!category) return { result: 'conflict', changed: 0, skipped: [] };

  if (await requestReserved(db, requestId)) return { result: 'replayed', changed: 0, skipped: [] };

  const existing = new Set<string>();
  for (const chunk of chunks(domains, IN_CHUNK)) {
    const rows = await db
      .prepare(`SELECT domain FROM sites WHERE domain IN (${placeholders(chunk.length)})`)
      .all<{ domain: string }>(...chunk);
    for (const row of rows) existing.add(row.domain);
  }
  const skipped = domains.filter(domain => !existing.has(domain));
  const targets = domains.filter(domain => existing.has(domain));
  if (targets.length === 0) {
    const reserved = await reserveRequest(db, requestId, 'reclassify', subject);
    return { result: reserved === 'replayed' ? 'replayed' : 'applied', changed: 0, skipped };
  }

  // The view trigger reads the old category inside the transaction and writes
  // the audit row only when the category really changes — a site that is
  // already in the target category is left alone and leaves no audit row.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'reclassify', subject }),
    ...targets.map(domain => ({
      sql: `INSERT INTO admin_site_reclassify (request_id, subject, domain, category_id, category_slug)
            VALUES (?, ?, ?, ?, ?)`,
      params: [requestId, subject, domain, category.id, category.slug],
    })),
  ];

  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', changed: 0, skipped };
    }
    throw error;
  }
  const changed = await landedCount(db, requestId, 'reclassify');
  return { result: 'applied', changed, skipped };
}

// ---------------------------------------------------------------------------
// 3. Correction tickets
// ---------------------------------------------------------------------------

/** Open a correction ticket for a site. */
export async function createCorrectionTicket(
  db: Db,
  input: { requestId: string; subject: string; domain: string; kind: string; detail: string },
): Promise<{ result: 'applied' | 'replayed' | 'conflict'; ticketId: number }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = canonicalDomain(input.domain);
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  const detail = typeof input.detail === 'string' ? input.detail.trim() : '';
  if (
    !requestId ||
    !subject ||
    !domain ||
    !(TICKET_KINDS as readonly string[]).includes(kind) ||
    detail.length < 1 ||
    detail.length > DETAIL_MAX
  ) {
    return { result: 'conflict', ticketId: 0 };
  }

  if (await requestReserved(db, requestId)) {
    return { result: 'replayed', ticketId: await priorTicketId(db, requestId) };
  }

  // The ticket id is chosen by the database inside the transaction, so two
  // concurrent tickets never fight over one id.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'ticket.create', subject }),
    {
      sql: `INSERT INTO admin_ticket_create (request_id, subject, domain, kind, detail)
            VALUES (?, ?, ?, ?, ?)`,
      params: [requestId, subject, domain, kind, detail],
    },
  ];
  try {
    await db.batch(writes);
  } catch (error) {
    if (isReplayViolation(error) && (await requestReserved(db, requestId))) {
      return { result: 'replayed', ticketId: await priorTicketId(db, requestId) };
    }
    throw error;
  }
  return { result: 'applied', ticketId: await priorTicketId(db, requestId) };
}

/** The ticket id a replayed `ticket.create` belongs to. */
async function priorTicketId(db: Db, requestId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT target FROM admin_audit WHERE request_id = ? AND action = 'ticket.create' LIMIT 1`,
    )
    .get<{ target: string }>(requestId);
  const match = /^ticket:(\d+)$/.exec(row?.target ?? '');
  return match ? Number(match[1]) : 0;
}

/** Close an open correction ticket. A ticket that is already closed conflicts. */
export async function closeCorrectionTicket(
  db: Db,
  input: {
    requestId: string;
    subject: string;
    ticketId: number;
    status: 'resolved' | 'dismissed';
  },
): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const ticketId = input.ticketId;
  const status = input.status;
  if (!requestId || !subject) return { result: 'conflict' };
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) return { result: 'conflict' };
  if (status !== 'resolved' && status !== 'dismissed') return { result: 'conflict' };

  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const ticket = await db
    .prepare('SELECT id, status FROM admin_correction_tickets WHERE id = ?')
    .get<{ id: number; status: string }>(ticketId);
  if (!ticket || ticket.status !== 'open') return { result: 'conflict' };

  // The trigger closes the ticket and writes the audit row in one statement,
  // and only when the ticket was really open.
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'ticket.close', subject }),
    {
      sql: `INSERT INTO admin_ticket_close (request_id, subject, ticket_id, status)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, ticketId, status],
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
  // A lost race leaves the ticket open and no audit row.
  if ((await landedCount(db, requestId, 'ticket.close')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

// ---------------------------------------------------------------------------
// CSV exports (coverage audit P2-24) — pure reads: no audit row, no request id
// ---------------------------------------------------------------------------

/** The pending-claim columns, in the page's order (the checkbox and the
 * decision buttons are forms, not data). */
export const CLAIMS_CSV_HEADERS = ['域名', '声明', '创建时间'];

/** Every pending claim, oldest first, bounded by `cap`. */
export async function readClaimsExport(db: Db, cap = ADMIN_EXPORT_CAP): Promise<PendingClaim[]> {
  const rows = await db
    .prepare(`SELECT ${CLAIM_SELECT} FROM claims WHERE ${CLAIM_WHERE_PENDING} ORDER BY ${CLAIM_ORDER} LIMIT ?`)
    .all<ClaimRow>(cap);
  return rows.map(toPendingClaim);
}

/** One pending claim as CSV cells — the page's columns, no derived field. */
export function claimCsvRow(claim: PendingClaim): unknown[] {
  return [claim.domain, claim.statement, claim.created_at ?? ''];
}

/** The correction-ticket columns, in the page's order (the close form is a
 * form, not data). */
export const TICKETS_CSV_HEADERS = ['编号', '域名', '类型', '说明', '状态', '操作人', '创建', '更新', '关闭'];

/** Every correction ticket, open ones first, bounded by `cap`. */
export async function readTicketsExport(db: Db, cap = ADMIN_EXPORT_CAP): Promise<CorrectionTicket[]> {
  const rows = await db
    .prepare(`SELECT ${TICKET_SELECT} FROM admin_correction_tickets ORDER BY ${TICKET_ORDER} LIMIT ?`)
    .all<TicketRow>(cap);
  return rows.map(toTicket);
}

/** One ticket as CSV cells. The operator travels verbatim, exactly like the
 * page's 操作人 column. */
export function ticketCsvRow(ticket: CorrectionTicket): unknown[] {
  return [
    ticket.id, ticket.domain, ticket.kind, ticket.detail, ticket.status,
    ticket.subject, ticket.created_at, ticket.updated_at, ticket.closed_at ?? '',
  ];
}

/** The queued-submission columns, in the page's order (the reject form is a
 * form, not data). */
export const SUBMISSIONS_CSV_HEADERS = ['编号', '域名', '来源', '队列状态', '入队时间'];

/** Every still-queued submission, oldest first, bounded by `cap`. */
export async function readSubmissionsExport(db: Db, cap = ADMIN_EXPORT_CAP): Promise<PendingSubmission[]> {
  const rows = await db
    .prepare(`SELECT ${SUBMISSION_SELECT} FROM submissions WHERE ${SUBMISSION_WHERE} ORDER BY ${SUBMISSION_ORDER} LIMIT ?`)
    .all<SubmissionRow>(cap);
  return rows.map(toPendingSubmission);
}

/** One queued submission as CSV cells. */
export function submissionCsvRow(submission: PendingSubmission): unknown[] {
  return [submission.id, submission.domain, submission.source ?? '', submission.status, submission.created_at ?? ''];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The pager of one section: the board carries the page state and the link
 * parameters (coverage audit P2-24). */
function sectionPager(board: ContentBoard, key: PageKey): HtmlEscapedString {
  const meta = board.paged?.[key] ?? { page: 1, pages: 1, total: 0, pageSize: ADMIN_PAGE_SIZE };
  return adminPager('/admin/content', board.params ?? {}, key, meta);
}

/** The B domain page. The caller wraps it into the console document. */
export function renderContentBoard(board: ContentBoard): HtmlEscapedString {
  return h`${adminNav('/admin/content')}
    <p><a href="/admin/content/owners">站主邮箱处置（解绑 / 通知开关 / 换绑历史）</a></p>
    ${adminPanel('待审声明', claimsSection(board))}
    ${adminPanel('待扫提交（可拒绝）', pendingSubmissionsSection(board))}
    ${adminPanel('已发布声明（可撤下）', publishedClaimsSection(board))}
    ${adminPanel('已验证站点抽查（可撤销）', verifiedSection(board))}
    ${adminPanel('标题人工覆盖（title_override）', titleOverrideSection(board))}
    ${adminPanel('纠错工单', ticketsSection(board))}
    ${adminPanel('批量重分类', reclassifySection(board))}
    ${adminPanel('最近审计记录', renderAuditTable(board.audit, '共享审计轨迹，最近 50 条。'))}`;
}

/**
 * The claim moderation form. The checkboxes and the decision select live in
 * one form, so a batch is one request. The per-row buttons precede the select
 * in the document, so a click on 批准/驳回 submits that decision while the
 * select decides when the form is submitted with its own button. Read the
 * decision with `form.get('decision')` — it is the clicked button first, the
 * select second — or with `form.getAll('decision')[0]`.
 */
function claimsSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.pendingClaims.map(claim =>
    h`<tr>
      <td><input type="checkbox" name="claim_ids" value="${claim.id}" aria-label="选择声明 ${claim.id}"></td>
      <th scope="row">${claim.domain}</th>
      <td>${claim.statement}</td>
      <td>${claim.created_at ?? ''}</td>
      <td>
        <button type="submit" name="publish_id" value="${claim.id}">批准</button>
        <button type="submit" name="reject_id" value="${claim.id}">驳回</button>
      </td>
    </tr>`,
  );
  const table = adminTable(
    ['选择', '域名', '声明', '创建时间', '快捷决定'],
    rows,
    '待审核的站点声明，按提交顺序排列（分页，每页 50 条）。',
  );
  const fields = h`${table}
    ${adminField(
      '批量决定（勾选上面的声明后使用；行内按钮只决定该行）',
      h`<select name="decision"><option value="publish">批准</option><option value="reject">驳回</option></select>`,
    )}`;
  return h`${adminStat('待审声明', String(board.paged.claims?.total ?? board.pendingClaims.length))}
    ${board.pendingClaims.length ? '' : adminAlert('warn', '暂无待审声明。')}
    ${adminForm('/admin/content/claims', crypto.randomUUID(), fields, '提交审核', '批量审核声明')}
    ${sectionPager(board, 'claims')}`;
}

/** The published statements and the withdraw form beside each of them. */
function publishedClaimsSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.publishedClaims.map(claim =>
    h`<tr>
      <th scope="row">${claim.id}</th>
      <td>${claim.domain}</td>
      <td>${claim.statement}</td>
      <td>${claim.created_at ?? ''}</td>
      <td>${withdrawClaimForm(claim)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['编号', '域名', '声明', '发布时间', '操作'],
    rows,
    '分页，每页 50 条；撤下后公开读接口立即不再返回，下次构建同步移出 /data/claims.json。',
  );
  return h`${adminStat('已发布声明', String(board.paged.published?.total ?? board.publishedClaims.length))}
    ${board.publishedClaims.length ? '' : adminAlert('warn', '暂无已发布声明。')}
    ${table}
    ${sectionPager(board, 'published')}`;
}

/** The withdraw form of one published statement: type the domain to confirm. */
function withdrawClaimForm(claim: PendingClaim): HtmlEscapedString {
  const expected = claim.domain.trim().toLowerCase() || `claim:${claim.id}`;
  return adminForm(
    '/admin/content/claims/unpublish',
    crypto.randomUUID(),
    h`<input type="hidden" name="claim_id" value="${claim.id}">
      ${adminField(
        `输入 ${expected} 确认`,
        h`<input name="confirm" required maxlength="253" autocomplete="off" placeholder="${expected}">`,
      )}`,
    '撤下声明',
    undefined,
    'danger',
  );
}

/** The correction ticket list plus the form that opens a new ticket. */
function ticketsSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.tickets.map(ticket =>
    h`<tr>
      <th scope="row">${ticket.id}</th>
      <td>${ticket.domain}</td>
      <td>${ticket.kind}</td>
      <td>${ticket.detail}</td>
      <td>${ticket.status}</td>
      <td>${ticket.subject}</td>
      <td>${ticket.created_at}</td>
      <td>${ticket.updated_at}</td>
      <td>${ticket.closed_at ?? ''}</td>
      <td>${ticket.status === 'open' ? closeTicketForm(ticket) : ''}</td>
    </tr>`,
  );
  const table = adminTable(
    ['编号', '域名', '类型', '说明', '状态', '操作人', '创建', '更新', '关闭', '操作'],
    rows,
    '未关闭的工单排在前面（分页，每页 50 条）。',
  );
  const open = board.tickets.filter(ticket => ticket.status === 'open').length;
  const newTicket = adminForm(
    '/admin/content/tickets',
    crypto.randomUUID(),
    h`${adminField('域名', h`<input name="domain" required maxlength="253" placeholder="example.com">`)}
      ${adminField(
        '类型',
        h`<select name="kind">
          <option value="category">分类</option>
          <option value="title">标题</option>
          <option value="score">评分</option>
          <option value="status">状态</option>
          <option value="other">其他</option>
        </select>`,
      )}
      ${adminField('说明', h`<textarea name="detail" required maxlength="500"></textarea>`)}`,
    '新建工单',
    '新建纠错工单',
  );
  return h`${adminStat('未关闭工单', String(open))}
    ${adminStat('工单总数', String(board.paged.tickets?.total ?? board.tickets.length))}
    ${table}
    ${sectionPager(board, 'tickets')}
    ${newTicket}`;
}

/** The close form of one open ticket. */
function closeTicketForm(ticket: CorrectionTicket): HtmlEscapedString {
  const fields = h`${adminField(
    '处理结果',
    h`<select name="status">
      <option value="resolved">已解决</option>
      <option value="dismissed">不处理</option>
    </select>`,
  )}`;
  return adminForm(
    `/admin/content/tickets/${ticket.id}/close`,
    crypto.randomUUID(),
    fields,
    '关闭工单',
  );
}

/** The verified spot check. No mailbox address ever reaches this page. */
function verifiedSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.verifiedSites.map(site =>
    h`<tr>
      <th scope="row">${site.domain}</th>
      <td>${site.title ?? ''}</td>
      <td>${site.grade ?? ''}</td>
      <td>${site.verified_at ?? ''}</td>
      <td>${site.verify_method ?? ''}</td>
      <td>${site.mailbox_registered === 1 ? '已登记' : '未登记'}</td>
      <td>${revokeVerifiedForm(site)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['域名', '标题', '等级', '验证时间', '验证方式', '邮箱登记', '操作'],
    rows,
    '已验证站点的抽查（分页，每页 50 条）。撤销后运行时接口（/api/v1/sites*、MCP 统计）立即读到 verified = false；站主邮箱绑定不动，重新走一次验证即可再置位。',
  );
  return h`${adminStat('已验证站点', String(board.paged.verified?.total ?? board.verifiedSites.length))} ${table}
    ${sectionPager(board, 'verified')}`;
}

/** The revoke form of one verified site: type the domain to confirm. */
function revokeVerifiedForm(site: VerifiedSite): HtmlEscapedString {
  const expected = site.domain.trim().toLowerCase();
  return adminForm(
    '/admin/content/verified/revoke',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${site.domain}">
      ${adminField(
        `输入 ${expected} 确认`,
        h`<input name="confirm" required maxlength="253" autocomplete="off" placeholder="${expected}">`,
      )}`,
    '撤销验证',
    undefined,
    'danger',
  );
}

/** The submissions still waiting for the scanner, with the reject form. */
function pendingSubmissionsSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.pendingSubmissions.map(submission =>
    h`<tr>
      <th scope="row">#${submission.id}</th>
      <td>${submission.domain}</td>
      <td>${submission.source ?? ''}</td>
      <td>${submission.status}</td>
      <td>${submission.created_at ?? ''}</td>
      <td>${rejectSubmissionForm(submission)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['编号', '域名', '来源', '队列状态', '入队时间', '操作'],
    rows,
    '只列仍在排队的提交（queued / pending，分页每页 50 条）；已交给扫描器的条目不在此列，也不能在这里拒绝。拒绝后公开队列接口立即不再返回该域名，仍可从 A 域重新入队。',
  );
  return h`${adminStat('待扫提交', String(board.paged.submissions?.total ?? board.pendingSubmissions.length))}
    ${board.pendingSubmissions.length ? '' : adminAlert('warn', '暂无待扫提交。')}
    ${table}
    ${sectionPager(board, 'submissions')}`;
}

/** The reject form of one submission: type the domain to confirm. */
function rejectSubmissionForm(submission: PendingSubmission): HtmlEscapedString {
  const expected = submission.domain.trim().toLowerCase();
  return adminForm(
    '/admin/content/submissions/reject',
    crypto.randomUUID(),
    h`<input type="hidden" name="submission_id" value="${submission.id}">
      ${adminField(
        `输入 ${expected} 确认`,
        h`<input name="confirm" required maxlength="253" autocomplete="off" placeholder="${expected}">`,
      )}`,
    '拒绝提交',
    undefined,
    'danger',
  );
}

/** The pinned titles, the clear button beside each of them, and the set form. */
function titleOverrideSection(board: ContentBoard): HtmlEscapedString {
  const rows = board.titleOverrides.map(entry =>
    h`<tr>
      <th scope="row">${entry.domain}</th>
      <td>${entry.title ?? ''}</td>
      <td>${entry.title_override}</td>
      <td>${clearTitleForm(entry)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['域名', '快照标题', '人工覆盖', '操作'],
    rows,
    '已人工改名的站点（分页，每页 50 条）。覆盖只影响 Worker 运行时接口（/api/v1/sites*、MCP、站主面板）；公开静态页从快照构建，要生效需另接构建期资产。',
  );
  const form = adminForm(
    '/admin/content/title',
    crypto.randomUUID(),
    h`${adminField('域名', h`<input name="domain" required maxlength="253" placeholder="example.com">`)}
      ${adminField('新标题（1–200 字）', h`<input name="title" required maxlength="200">`)}`,
    '设置标题覆盖',
    '改标题（写入 sites.title_override，同事务写审计）',
  );
  return h`${adminStat('人工标题数', String(board.paged.titles?.total ?? board.titleOverrides.length))}
    ${table}
    ${sectionPager(board, 'titles')}
    ${form}`;
}

/** The clear form of one override: the snapshot title wins again. */
function clearTitleForm(entry: TitleOverrideRow): HtmlEscapedString {
  return adminForm(
    '/admin/content/title/clear',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${entry.domain}">`,
    '清除覆盖',
    undefined,
    'danger',
  );
}

/** The batch reclassification tool: a target category and the sites to move. */
function reclassifySection(board: ContentBoard): HtmlEscapedString {
  const options = board.categories.map(category =>
    h`<option value="${category.slug}">${category.name_zh ?? category.name_en ?? category.slug}</option>`,
  );
  const rows = board.otherSites.map(site =>
    h`<tr>
      <td><input type="checkbox" name="domains" value="${site.domain}" aria-label="选择站点 ${site.domain}"></td>
      <th scope="row">${site.domain}</th>
      <td>${site.title ?? ''}</td>
      <td>${site.rank ?? ''}</td>
      <td>${site.grade ?? ''}</td>
    </tr>`,
  );
  const fields = h`${adminField('目标分类', h`<select name="category">${options}</select>`)}
    ${adminTable(
      ['选择', '域名', '标题', '排名', '等级'],
      rows,
      '当前归入 other 的站点，按排名排序（分页，每页 50 条）。',
    )}
    ${adminField(
      '或手动指定域名（每行一个，最多 40 个）',
      h`<textarea name="domains_text" placeholder="example.com&#10;example.org"></textarea>`,
    )}`;
  return h`${adminStat('other 分类站点', String(board.otherCount), '未分类的站点数量。')}
    ${adminForm('/admin/content/reclassify', crypto.randomUUID(), fields, '应用重分类', '批量重分类')}
    ${sectionPager(board, 'other')}`;
}

