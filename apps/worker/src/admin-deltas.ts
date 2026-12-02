// src/admin-deltas.ts — the score-jump review board of the administrator
// console (SSOT item 18 domain A: 「分数突变 ±20 复核」, coverage audit P1-8).
//
// Read-only by design: the page compares the two most recent scans of every
// domain in a bounded window of the `scans` table and lists the domains whose
// score_total moved by at least 20 points. There is no write path here — a
// jump is a review signal, not a change to apply.
//
// Query shape (stated on the page): `scans` has an index on `domain` but none
// that serves "latest two rows per domain" across the whole table, so the
// query first takes the newest DELTA_WINDOW rows by id (the primary key),
// ranks them per domain inside that window, and compares ranks 1 and 2. A
// domain whose second-newest scan falls outside the window simply does not
// appear — bounded work per render instead of a full-table scan on D1's free
// tier.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { adminNav, adminPanel, adminSubNav, adminTable } from './admin-ui.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The jump threshold of the SSOT spec (±20). */
export const DELTA_MIN = 20;
/** Newest scan rows one render may read (id-ordered window). */
export const DELTA_WINDOW = 20_000;
/** Rows per page. */
export const DELTA_PAGE_SIZE = 50;

export interface ScoreDeltaRow {
  domain: string;
  prev_score: number;
  cur_score: number;
  delta: number;
  prev_at: string | null;
  cur_at: string | null;
  prev_engine: string | null;
  cur_engine: string | null;
}

export interface ScoreDeltaBoard {
  rows: ScoreDeltaRow[];
  total: number;
  page: number;
  pages: number;
}

/** The shared CTE: the newest DELTA_WINDOW scans, ranked per domain. */
const DELTA_SOURCE = `
  WITH recent AS (
    SELECT id, domain, score_total, engine_version,
           COALESCE(finished_at, started_at) AS at
    FROM scans
    ORDER BY id DESC
    LIMIT ?
  ),
  ranked AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY domain ORDER BY id DESC) AS rn
    FROM recent
  )`;

const DELTA_PREDICATE = `
  FROM ranked a
  JOIN ranked b ON b.domain = a.domain AND b.rn = 2
  WHERE a.rn = 1
    AND a.score_total IS NOT NULL
    AND b.score_total IS NOT NULL
    AND ABS(a.score_total - b.score_total) >= ?`;

/**
 * One page of score jumps, biggest first. `pages` comes from the same window,
 * so the pager never promises rows the query cannot reach.
 */
export async function readScoreDeltas(db: Db, query: { page?: number } = {}): Promise<ScoreDeltaBoard> {
  const count = await db
    .prepare(`${DELTA_SOURCE} SELECT COUNT(*) AS n ${DELTA_PREDICATE}`)
    .get<{ n: number }>(DELTA_WINDOW, DELTA_MIN);
  const total = Number(count?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / DELTA_PAGE_SIZE));
  const requested = Math.floor(query.page ?? 1);
  const page = Math.max(1, Math.min(pages, Number.isFinite(requested) ? requested : 1));

  const params: SqlParam[] = [DELTA_WINDOW, DELTA_MIN, DELTA_PAGE_SIZE, (page - 1) * DELTA_PAGE_SIZE];
  const rows = await db
    .prepare(`${DELTA_SOURCE}
      SELECT a.domain,
             b.score_total AS prev_score, a.score_total AS cur_score,
             ABS(a.score_total - b.score_total) AS delta,
             b.at AS prev_at, a.at AS cur_at,
             b.engine_version AS prev_engine, a.engine_version AS cur_engine
      ${DELTA_PREDICATE}
      ORDER BY delta DESC, a.id DESC
      LIMIT ? OFFSET ?`)
    .all<ScoreDeltaRow>(...params);
  return { rows, total, page, pages };
}

/** `+12` / `-30` with the direction glyph the spec asks for. */
function deltaCell(row: ScoreDeltaRow): HtmlEscapedString {
  // `delta` is the magnitude (ABS); the direction comes from the two scores.
  const up = row.cur_score >= row.prev_score;
  return h`<td style="color:${up ? 'var(--ok)' : 'var(--danger)'}">${up ? '↑' : '↓'} ${row.delta}</td>`;
}

/** The engine column: both versions when they differ, the current one otherwise. */
function engineCell(row: ScoreDeltaRow): HtmlEscapedString {
  if (row.prev_engine && row.cur_engine && row.prev_engine !== row.cur_engine) {
    return h`<td>${row.cur_engine}<span class="muted">（上次 ${row.prev_engine}）</span></td>`;
  }
  return h`<td>${row.cur_engine ?? '—'}</td>`;
}

/** The body of `/admin/score-deltas`. */
export function renderScoreDeltas(board: ScoreDeltaBoard): HtmlEscapedString {
  const rows = board.rows.map(row => h`<tr>
    <th scope="row"><a href="/site/${row.domain}/" rel="noopener">${row.domain}</a></th>
    <td>${row.prev_score}</td>
    <td>${row.cur_score}</td>
    ${deltaCell(row)}
    <td>${row.prev_at ?? '—'}</td>
    <td>${row.cur_at ?? '—'}</td>
    ${engineCell(row)}
  </tr>`);
  const table = adminTable(
    ['域名', '上次分数', '最新分数', 'Δ', '上次扫描', '最新扫描', '引擎版本'],
    rows,
    `按 |Δ| 降序，|Δ| ≥ ${DELTA_MIN} 才列出，每页 ${DELTA_PAGE_SIZE} 条。`,
  );
  const pager = board.pages > 1
    ? h`<p class="muted">第 ${board.page} / ${board.pages} 页
      ${board.page > 1 ? h`<a href="/admin/score-deltas?page=${board.page - 1}">上一页</a>` : ''}
      ${board.page < board.pages ? h`<a href="/admin/score-deltas?page=${board.page + 1}">下一页</a>` : ''}</p>`
    : '';
  return h`${adminNav('/admin/')}${adminSubNav('/admin/score-deltas')}
    ${adminPanel('查询特征', h`<p class="muted">纯读：按 <code>scans.id</code> 倒序取最近 ${DELTA_WINDOW} 条扫描记录构成窗口，窗口内每域取最新两条比较 <code>score_total</code>；<code>scans</code> 没有服务「每域最新两条」的索引，窗口外的域不参与本页。共命中 ${board.total} 个域。</p>`)}
    ${adminPanel(`分数突变（第 ${board.page} / ${board.pages} 页）`, h`${table}${pager}`)}`;
}
