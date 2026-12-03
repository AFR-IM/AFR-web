// src/admin-paging.ts — one clamping rule and one pager for every console
// list that used to hard-code "the first 50 rows" (coverage audit P2-24).
//
// The clamp is the one `/admin/audit` already used: a page number outside the
// range collapses into range, an unusable value reads as page 1, and the page
// size is bounded so a request can never ask the database for everything.
//
// A board hosts several independent lists, so each one owns its own query key
// (`<section>_page`) instead of sharing a single `page`. Links built here
// carry the whole current parameter map, so paging one panel never resets the
// others.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Rows per page, matching every existing board section. */
export const ADMIN_PAGE_SIZE = 50;
/** Hard ceiling on a page size, so `?page_size=100000` can never be honoured. */
export const ADMIN_MAX_PAGE_SIZE = 200;
/** Hard ceiling on an export row count, so one CSV cannot read the whole table. */
export const ADMIN_EXPORT_CAP = 5000;

/** The `<section>_page` query keys the console understands. */
export const PAGE_KEYS = [
  'claims',
  'published',
  'tickets',
  'verified',
  'submissions',
  'titles',
  'other',
  'orders',
  'keys',
  'ownerops',
  'queue_recent',
  'queue_backlog',
] as const;
export type PageKey = (typeof PAGE_KEYS)[number];

/** The page parameters of one request, only the well-formed ones. */
export function readPageParams(search: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of PAGE_KEYS) {
    const raw = search.get(`${key}_page`);
    if (raw !== null && /^\d{1,6}$/.test(raw)) out[`${key}_page`] = raw;
  }
  return out;
}

/** The requested page of one section, defaults to 1 (readPaged clamps it). */
export function pageNumber(params: Record<string, string>, key: PageKey): number {
  const raw = Number(params[`${key}_page`] ?? '1');
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

/** Clamp a requested page into `1..pages`. A NaN reads as page 1, an
 * infinite forward request lands on the last page (it is "everything after"). */
export function clampPage(requested: number | undefined, pages: number): number {
  const value = Math.floor(requested ?? 1);
  if (Number.isNaN(value)) return 1;
  if (value === Number.POSITIVE_INFINITY) return pages;
  return Math.max(1, Math.min(pages, value));
}

/** Clamp a requested page size into `1..ADMIN_MAX_PAGE_SIZE`. */
export function clampPageSize(requested: number | undefined): number {
  const value = Math.floor(requested ?? ADMIN_PAGE_SIZE);
  return Number.isFinite(value) ? Math.max(1, Math.min(ADMIN_MAX_PAGE_SIZE, value)) : ADMIN_PAGE_SIZE;
}

/** Where one paged section stands, echoed into its pager. */
export interface PagedSection {
  page: number;
  pages: number;
  total: number;
  pageSize: number;
}

/**
 * The parameter map a board echoes into its links, with every section it
 * actually read clamped into range: a link never points at a page that does
 * not exist, and a section the operator never paged keeps no key at all.
 */
export function normalizeParams(
  params: Record<string, string>,
  paged: Record<string, PagedSection>,
): Record<string, string> {
  const out: Record<string, string> = { ...params };
  for (const key of PAGE_KEYS) {
    const meta = paged[key];
    if (meta && out[`${key}_page`] !== undefined) out[`${key}_page`] = String(meta.page);
  }
  return out;
}

export interface Paged<T> {
  rows: T[];
  page: number;
  pages: number;
  total: number;
  pageSize: number;
}

export interface PagedQuery {
  /** Column list of the row query (aliases allowed). */
  select: string;
  /** FROM clause — joins allowed, written exactly as in the row query. */
  from: string;
  /** Optional WHERE body, without the `WHERE` keyword. */
  where?: string;
  /** Bound parameters of the WHERE body (shared by count and rows). */
  params?: SqlParam[];
  /** ORDER BY body, without the keyword. */
  orderBy: string;
  page?: number;
  pageSize?: number;
}

/**
 * One page of a list plus the numbers the pager prints.
 *
 * The count and the page run as two statements — the same shape
 * `/admin/audit` and `/admin/sites` already use. A row that disappears
 * between them only shortens the last page; it can never shift rows across
 * pages the way a computed offset would.
 */
export async function readPaged<T>(db: Db, query: PagedQuery): Promise<Paged<T>> {
  const pageSize = clampPageSize(query.pageSize);
  const where = query.where?.trim() ? `WHERE ${query.where.trim()}` : '';
  const params = query.params ?? [];
  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${query.from} ${where}`)
    .get<{ n: number }>(...params);
  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = clampPage(query.page, pages);
  const rows = await db
    .prepare(`SELECT ${query.select} FROM ${query.from} ${where} ORDER BY ${query.orderBy} LIMIT ? OFFSET ?`)
    .all<T>(...params, pageSize, (page - 1) * pageSize);
  return { rows, page, pages, total, pageSize };
}

/**
 * The pager line under (or above) a paged table.
 *
 * `params` is the board's current parameter map: the link keeps every other
 * section's page and every filter, and only replaces this section's key.
 */
export function adminPager(
  base: string,
  params: Record<string, string>,
  key: PageKey,
  meta: { page: number; pages: number; total: number; pageSize: number },
): HtmlEscapedString {
  const link = (target: number): string => {
    const query = new URLSearchParams({ ...params, [`${key}_page`]: String(target) });
    return `${base}?${query.toString()}`;
  };
  const hasPrev = meta.page > 1;
  const hasNext = meta.page < meta.pages;
  return h`<p class="muted">第 ${meta.page} / ${meta.pages} 页 · 共 ${meta.total} 条 · 每页 ${meta.pageSize} 条</p>
    ${hasPrev || hasNext ? h`<p>${hasPrev ? h`<a href="${link(meta.page - 1)}">上一页</a>` : ''}
    ${hasPrev && hasNext ? ' · ' : ''}${hasNext ? h`<a href="${link(meta.page + 1)}">下一页</a>` : ''}</p>` : ''}`;
}
