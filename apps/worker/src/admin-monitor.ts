// src/admin-monitor.ts — the monitoring board of the administrator console
// (SSOT item 18, domain D). One read-only snapshot of the numbers an operator
// needs to see at a glance:
//
//   - listed      how many sites are listed and how many arrived recently
//   - backlog     how deep the submission queue is and how fast it drains
//   - conversion  how many sites are owner-verified
//   - referrers   which hosts embed our badge
//   - cron        whether the scheduled jobs still report, and what they said
//
// The board is derived, never authoritative: every number is a COUNT over the
// production tables. Nothing here mutates a site, a submission or a job.
//
// Time handling: every window is computed in UTC. "Recent" means calendar days
// that include today, so the 7-day window is [today-6, today] and the 30-day
// window is [today-29, today]. Rows with a NULL timestamp are never counted.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { adminAlert, adminNav, adminPanel, adminStat, adminTable } from './admin-ui.ts';
import { MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS, MCP_TOOLS } from './mcp.ts';
import type { Db } from './db.ts';

/** hono's `h` is typed as possibly async; the board never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** The scheduled jobs the board expects to hear from: the three GitHub
 * Actions workflows, the worker's own daily cron and the ten-minute board
 * poll (a 6 h heartbeat row, so it never reads as 从未上报). */
export const EXPECTED_CRON_JOBS = ['scan', 'sync-site', 'weekly-scan', 'worker.daily', 'board-poll'] as const;

/** A job whose last successful run is older than this raises a warning. */
export const STALE_CRON_HOURS = 30;
/**
 * How long a job may stay silent before the board warns. A daily job is
 * expected every day; the weekly job runs once a week, so the same 30 hours
 * would warn about a perfectly healthy schedule. The board poll heartbeats
 * every 6 hours, so two missed heartbeats (13 h) already mean trouble.
 */
export const STALE_CRON_HOURS_BY_JOB: Record<string, number> = {
  'weekly-scan': 8 * 24,
  'board-poll': 13,
};

/** The queue states that count as backlog. */
const BACKLOG_STATUSES = ['queued', 'pending', 'scanning'];

/** The queue states that count as finished work. */
const DONE_STATUSES = ['scanned', 'done'];

/** The badge referrer rows of the last N days, capped. */
const REFERRER_DAYS = 7;
const REFERRER_LIMIT = 20;

/** The daily completion series covers this many days. */
const DONE_SERIES_DAYS = 7;

/** Top domains shown in the PV block (audit P2-17). */
const PV_TOP_LIMIT = 10;

/** The page-traffic window (placement surfaces: home / category / search). */
const PAGE_TRAFFIC_DAYS = 14;
/** Top page×key slots shown in the page-traffic block. */
const PAGE_TRAFFIC_SLOT_LIMIT = 20;

/** The MCP daily counter series covers this many UTC days (audit P2-15). */
const MCP_DAY_SERIES_DAYS = 14;

const DAY_MS = 86400000;
const HOUR_MS = 3600000;

export interface MonitorBoard {
  listed: {
    total: number;
    active: number;
    pending: number;
    declined: number;
    delisted: number;
    new7: number;
    new30: number;
  };
  backlog: {
    count: number;
    ratio: number;
    oldestHours: number | null;
    donePerDay: { day: string; done: number }[];
  };
  conversion: {
    verifiedSites: number;
    owners: number;
    mailboxes: number;
    ratio: number;
  };
  referrers: { day: string; host: string; hits: number }[];
  /** Runtime view counter (`page_views`): lifetime total, today's UTC bucket
   * and the leading domains. Counting semantics: one pixel/beacon upsert per
   * view of a listed domain, per-domain daily write cap, page-side beacon
   * dedups once per browser per UTC day — so "today" is a lower bound. */
  views: {
    total: number;
    today: number;
    top: { domain: string; views: number; today: number }[];
  };
  /** Page-level traffic (`page_stats`): the three placement surfaces. `views`
   * counts every load of the slot's page — a page-level inventory signal (how
   * often the page carrying a placement was opened), NOT a visibility-verified
   * ad impression: the ads system counts those itself via /api/v1/ads/event.
   * `visitors` counts browsers after the page-side per-UTC-day dedup. Both are
   * best-effort beacon numbers with a per-slot cap and a global daily budget,
   * so they are lower bounds — and they never feed a score or a rank. */
  pageTraffic: {
    windowDays: number;
    views: number;
    visitors: number;
    todayViews: number;
    todayVisitors: number;
    /** Distinct (page, key) slots with traffic inside the window. */
    slotCount: number;
    byPage: { page: string; views: number; visitors: number }[];
    slots: { page: string; key: string; views: number; visitors: number }[];
    days: { day: string; views: number; visitors: number }[];
  };
  cron: {
    job: string;
    status: string;
    run_id: string | null;
    detail: string | null;
    started_at: string;
    finished_at: string;
  }[];
  alerts: { job: string; level: 'error' | 'warn'; reason: string }[];
  /** Live MCP activity (audit P2-15), read from the KV rate-limit counters. */
  mcp: McpObservation;
  /** The durable per-day MCP counters (`ops_mcp_days`), aggregated over
   * tools, newest first, zero-filled across the window (audit P2-15). */
  mcpDays: { day: string; calls: number; errors: number }[];
  /** Today's MCP counters per tool label, busiest first. */
  mcpToolsToday: { tool: string; calls: number; errors: number }[];
  /** The published data-plane snapshot (audit P2-16 / P2-26), or `null` when
   * the deployment has no URL configured or the fetch failed. */
  buildFacts: BuildFacts | null;
}

/** The minimal KV surface the MCP trace needs (a Cloudflare KVNamespace
 * satisfies it). The counters are the rate limiter's own keys
 * (`mcp:<ip>:<minute-bucket>`, TTL = one window) — the only MCP trace that
 * exists today: the endpoint is read-only and writes no D1 row. */
export interface McpKvLike {
  list(options: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[] }>;
  get(key: string): Promise<string | null>;
}

export interface McpObservation {
  /** Whether a KV namespace was bound at all (memory limiter → no trace). */
  bound: boolean;
  /** Distinct caller IPs whose counter is still alive (current/previous minute). */
  activeIps: number;
  /** Sum of those counters: requests seen in the last ~1–2 minutes. */
  requests: number;
  /** Start of the current minute bucket (UTC ISO), null when unreadable. */
  windowStart: string | null;
  rateLimit: number;
  windowMs: number;
  toolCount: number;
}

/** Cap on KV keys read per board render — the limiter keys expire after one
 * window, so a real board never approaches this; it only bounds a burst. */
const MCP_TRACE_KEY_LIMIT = 200;

// ---------------------------------------------------------------------------
// Public data-plane facts (audit P2-16 / P2-26)
// ---------------------------------------------------------------------------

/** Exactly the document `apps/web/scripts/build-facts.mjs` writes. */
export interface BuildFacts {
  schema: string;
  v: number;
  generatedAt: string;
  openapi: { version: string | null; openapi: string | null; paths: number };
  searchIndex: { shards: number; entries: number; bytes: number };
  sitemap: { shards: number; urls: number } | null;
  serviceWorker: { version: string | null };
  i18n: { en: number; zh: number; missingInZh: number; missingInEn: number; missing: number };
  astro: { pages: number } | null;
}

/** Where the snapshot is published and how to reach it. The deployment sets
 * `BUILD_FACTS_URL` (wrangler.toml [vars]); without it the board reports the
 * block as unavailable instead of guessing a host. */
export interface BuildFactsSource {
  url: string;
  fetchImpl: typeof fetch;
}

/** Five minutes: the file is rebuilt once a day, `_headers` already caches
 * `/data/*` for 300 s, and a board render must not add a request each time. */
const BUILD_FACTS_TTL_MS = 5 * 60_000;
/** A Worker fetch without a User-Agent is refused upstream (SSOT pitfall #28). */
const BUILD_FACTS_UA = 'AFR-Admin-Board/1.0 (+https://afr.im)';
const BUILD_FACTS_TIMEOUT_MS = 4000;

let buildFactsCache: { at: number; value: BuildFacts | null } | null = null;

/** Drop the five-minute cache (tests, and a manual refresh). */
export function clearBuildFactsCache(): void {
  buildFactsCache = null;
}

/**
 * The published data-plane snapshot, cached in-process for five minutes.
 *
 * The afr-api Worker has no ASSETS binding, so it cannot read the other
 * Worker's assets — it fetches the public URL instead (which `_headers`
 * already caches). Never throws: a missing source, a non-200 answer, a
 * malformed body or a network error all resolve to `null`, and the board
 * renders 不可用 rather than a 500.
 */
export async function readBuildFacts(source?: BuildFactsSource, now = new Date()): Promise<BuildFacts | null> {
  if (!source) return null;
  const at = now.getTime();
  if (buildFactsCache && at - buildFactsCache.at < BUILD_FACTS_TTL_MS) return buildFactsCache.value;
  let value: BuildFacts | null = null;
  try {
    const response = await source.fetchImpl(source.url, {
      headers: { 'User-Agent': BUILD_FACTS_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(BUILD_FACTS_TIMEOUT_MS),
    });
    if (response.ok) {
      const parsed: unknown = await response.json();
      const candidate = parsed as Partial<BuildFacts> | null;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        && candidate.schema === 'afr.build-facts' && candidate.v === 1) {
        value = candidate as BuildFacts;
      }
    }
  } catch {
    value = null;
  }
  buildFactsCache = { at, value };
  return value;
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

/** The UTC calendar day of an instant, as `YYYY-MM-DD`. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Shift a `YYYY-MM-DD` day by a number of days (negative moves back). */
function shiftDay(day: string, deltaDays: number): string {
  const base = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(base)) return day;
  return new Date(base + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** The last N calendar days (including today), oldest first. */
function dayWindow(today: string, days: number): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(shiftDay(today, -i));
  return out;
}

/** A ratio rounded to four decimals; an empty denominator yields 0. */
function ratio(numerator: number, denominator: number): number {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

/** The age of an ISO timestamp in hours, or null when it cannot be parsed. */
function ageHours(at: Date, timestamp: string | null | undefined): number | null {
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return null;
  return Math.round((at.getTime() - parsed) / HOUR_MS) * 100 / 100;
}

// ---------------------------------------------------------------------------
// Reading the board
// ---------------------------------------------------------------------------

type CountRow = { n: number };
type StatusRow = { status: string | null; n: number };
type DayRow = { day: string; done: number };
type CreatedRow = { created_at: string | null };
type ReferrerRow = { day: string; host: string; hits: number };
/** One row of `ops_mcp_days` (day, tool) — aggregated by the caller. */
type McpDayRow = { day: string; tool: string; calls: number; errors: number };
/** One aggregated `page_stats` row (window or day total, no slot). */
type PageTotalRow = { views: number; visitors: number };
/** `page_stats` aggregated per page or per slot. */
type PageSumRow = { page: string; views: number; visitors: number };
/** One `page_stats` row aggregated per slot or per day. */
type PageSlotRow = { page: string; key: string; views: number; visitors: number };
type PageDayRow = { day: string; views: number; visitors: number };
type CronRow = {
  job: string;
  status: string;
  run_id: string | null;
  detail: string | null;
  started_at: string;
  finished_at: string;
};

/**
 * Read the whole board. `now` is injectable for tests only; production
 * callers use the wall clock. `kv` is the binding the MCP trace reads from
 * (audit P2-15); without it the board reports the trace as unavailable.
 */
export async function readMonitorBoard(
  db: Db,
  now?: Date,
  kv?: McpKvLike,
  facts?: BuildFactsSource,
): Promise<MonitorBoard> {
  const at = now ?? new Date();
  const today = utcDay(at);

  const window7 = { start: shiftDay(today, -(7 - 1)), end: shiftDay(today, 1) };
  const window30 = { start: shiftDay(today, -(30 - 1)), end: shiftDay(today, 1) };
  const series = dayWindow(today, DONE_SERIES_DAYS);
  const referrerSince = shiftDay(today, -(REFERRER_DAYS - 1));
  const mcpSince = shiftDay(today, -(MCP_DAY_SERIES_DAYS - 1));
  const pageSince = shiftDay(today, -(PAGE_TRAFFIC_DAYS - 1));

  const [
    totalRow,
    statusRows,
    new7Row,
    new30Row,
    backlogRow,
    submissionsRow,
    backlogCreatedRows,
    doneRows,
    verifiedRow,
    ownersRow,
    mailboxesRow,
    referrerRows,
    pvTotalRow,
    pvTopRows,
    cronRows,
    cronSuccessRows,
    mcpDayRows,
    mcpToolRows,
    pageByPageRows,
    pageSlotRows,
    pageDayRows,
    pageTodayRow,
    pageSlotCountRow,
  ] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS n FROM sites').get<CountRow>(),
    db.prepare('SELECT status, COUNT(*) AS n FROM sites GROUP BY status').all<StatusRow>(),
    db.prepare('SELECT COUNT(*) AS n FROM sites WHERE created_at IS NOT NULL AND created_at >= ? AND created_at < ?')
      .get<CountRow>(window7.start, window7.end),
    db.prepare('SELECT COUNT(*) AS n FROM sites WHERE created_at IS NOT NULL AND created_at >= ? AND created_at < ?')
      .get<CountRow>(window30.start, window30.end),
    db.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE status IN ('${BACKLOG_STATUSES.join("', '")}')`)
      .get<CountRow>(),
    db.prepare('SELECT COUNT(*) AS n FROM submissions').get<CountRow>(),
    db.prepare(`SELECT created_at FROM submissions WHERE status IN ('${BACKLOG_STATUSES.join("', '")}')`)
      .all<CreatedRow>(),
    db.prepare(`SELECT substr(done_at, 1, 10) AS day, COUNT(*) AS done FROM submissions
                WHERE status IN ('${DONE_STATUSES.join("', '")}') AND done_at IS NOT NULL
                  AND substr(done_at, 1, 10) >= ? AND substr(done_at, 1, 10) <= ?
                GROUP BY day`)
      .all<DayRow>(series[0] ?? today, series[series.length - 1] ?? today),
    db.prepare('SELECT COUNT(*) AS n FROM sites WHERE verified = 1').get<CountRow>(),
    db.prepare('SELECT COUNT(*) AS n FROM owners').get<CountRow>(),
    db.prepare('SELECT COUNT(*) AS n FROM owner_emails WHERE verified_at IS NOT NULL').get<CountRow>(),
    db.prepare('SELECT day, host, hits FROM badge_referrers WHERE day >= ? ORDER BY hits DESC, day DESC, host ASC LIMIT ?')
      .all<ReferrerRow>(referrerSince, REFERRER_LIMIT),
    // PV (audit P2-17). `today_views` is only meaningful for rows whose
    // `counted_on` is today — an untouched row keeps yesterday's bucket.
    // The counter counts listed domains only, one upsert per view (the page
    // beacon dedups per browser per UTC day), capped per domain per day by
    // PV_DAILY_WRITE_CAP.
    db.prepare('SELECT COALESCE(SUM(views), 0) AS total, COALESCE(SUM(CASE WHEN counted_on = ? THEN today_views ELSE 0 END), 0) AS today FROM page_views')
      .get<{ total: number; today: number }>(today),
    db.prepare('SELECT domain, views, COALESCE(CASE WHEN counted_on = ? THEN today_views ELSE 0 END, 0) AS today FROM page_views ORDER BY views DESC, domain ASC LIMIT ?')
      .all<{ domain: string; views: number; today: number }>(today, PV_TOP_LIMIT),
    // The newest run per job by event time, not by insertion order: a report
    // that arrives late must not replace a newer result on the board.
    db.prepare(`SELECT r.job, r.status, r.run_id, r.detail, r.started_at, r.finished_at
                FROM ops_cron_runs r
                WHERE r.id = (SELECT r2.id FROM ops_cron_runs r2
                              WHERE r2.job = r.job
                              ORDER BY r2.finished_at DESC, r2.id DESC LIMIT 1)
                ORDER BY r.job ASC`)
      .all<CronRow>(),
    db.prepare(`SELECT job, MAX(finished_at) AS finished_at FROM ops_cron_runs
                WHERE status = 'ok' GROUP BY job`)
      .all<{ job: string; finished_at: string }>(),
    // MCP daily counters (audit P2-15): one aggregation over the window and
    // one per-tool slice of today. `ops_mcp_days` only grows by console-free
    // writes from the endpoint, so these are cheap sums over ≤14×12 rows.
    db.prepare(`SELECT day, SUM(calls) AS calls, SUM(errors) AS errors FROM ops_mcp_days
                WHERE day >= ? GROUP BY day`)
      .all<{ day: string; calls: number; errors: number }>(mcpSince),
    db.prepare(`SELECT tool, calls, errors FROM ops_mcp_days WHERE day = ?
                ORDER BY calls DESC, tool ASC`)
      .all<{ tool: string; calls: number; errors: number }>(today),
    // Page traffic (home / category / search): one windowed aggregation per
    // page, one per slot (top by views) and one per day, plus today's raw row.
    // `page_stats` only grows from the page beacon, so these are cheap sums
    // over ≤14 × (3 + slots) rows.
    db.prepare(`SELECT page, SUM(views) AS views, SUM(visitors) AS visitors FROM page_stats
                WHERE day >= ? GROUP BY page ORDER BY views DESC, page ASC`)
      .all<PageSumRow>(pageSince),
    db.prepare(`SELECT page, key, SUM(views) AS views, SUM(visitors) AS visitors FROM page_stats
                WHERE day >= ? GROUP BY page, key
                ORDER BY views DESC, page ASC, key ASC LIMIT ?`)
      .all<PageSlotRow>(pageSince, PAGE_TRAFFIC_SLOT_LIMIT),
    db.prepare(`SELECT day, SUM(views) AS views, SUM(visitors) AS visitors FROM page_stats
                WHERE day >= ? GROUP BY day`)
      .all<PageDayRow>(pageSince),
    db.prepare('SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors FROM page_stats WHERE day = ?')
      .get<PageTotalRow>(today),
    db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM page_stats WHERE day >= ? GROUP BY page, key)')
      .get<CountRow>(pageSince),
  ]);

  const total = Number(totalRow?.n ?? 0);
  const byStatus = new Map<string, number>();
  for (const row of statusRows) {
    const key = row.status === null ? '' : row.status.trim().toLowerCase();
    byStatus.set(key, (byStatus.get(key) ?? 0) + Number(row.n));
  }

  const backlogCount = Number(backlogRow?.n ?? 0);
  const submissionTotal = Number(submissionsRow?.n ?? 0);

  // The oldest backlog entry: the earliest parsable creation timestamp.
  let oldest: number | null = null;
  for (const row of backlogCreatedRows) {
    const parsed = row.created_at ? Date.parse(row.created_at) : Number.NaN;
    if (!Number.isFinite(parsed)) continue;
    if (oldest === null || parsed < oldest) oldest = parsed;
  }
  const oldestHours = oldest === null
    ? null
    : Math.round(Math.max(0, (at.getTime() - oldest) / HOUR_MS) * 100) / 100;

  // The daily completion series: every day of the window, missing days as 0.
  const doneByDay = new Map(doneRows.map(row => [row.day, Number(row.done)]));
  const donePerDay = series.map(day => ({ day, done: doneByDay.get(day) ?? 0 }));

  const verifiedSites = Number(verifiedRow?.n ?? 0);
  const owners = Number(ownersRow?.n ?? 0);
  const mailboxes = Number(mailboxesRow?.n ?? 0);

  const cron = cronRows.map(row => ({
    job: row.job,
    status: row.status,
    run_id: row.run_id ?? null,
    detail: row.detail ?? null,
    started_at: row.started_at,
    finished_at: row.finished_at,
  }));

  return {
    listed: {
      total,
      active: byStatus.get('active') ?? 0,
      pending: byStatus.get('pending') ?? 0,
      declined: byStatus.get('declined') ?? 0,
      delisted: byStatus.get('delisted') ?? 0,
      new7: Number(new7Row?.n ?? 0),
      new30: Number(new30Row?.n ?? 0),
    },
    backlog: {
      count: backlogCount,
      ratio: ratio(backlogCount, submissionTotal),
      oldestHours,
      donePerDay,
    },
    conversion: {
      verifiedSites,
      owners,
      mailboxes,
      ratio: ratio(verifiedSites, total),
    },
    referrers: referrerRows.map(row => ({
      day: row.day,
      host: row.host,
      hits: Number(row.hits),
    })),
    views: {
      total: Number(pvTotalRow?.total ?? 0),
      today: Number(pvTotalRow?.today ?? 0),
      top: pvTopRows.map(row => ({
        domain: row.domain,
        views: Number(row.views),
        today: Number(row.today),
      })),
    },
    pageTraffic: {
      windowDays: PAGE_TRAFFIC_DAYS,
      views: pageByPageRows.reduce((sum, row) => sum + Number(row.views), 0),
      visitors: pageByPageRows.reduce((sum, row) => sum + Number(row.visitors), 0),
      todayViews: Number(pageTodayRow?.views ?? 0),
      todayVisitors: Number(pageTodayRow?.visitors ?? 0),
      slotCount: Number(pageSlotCountRow?.n ?? 0),
      byPage: pageByPageRows.map(row => ({
        page: row.page,
        views: Number(row.views),
        visitors: Number(row.visitors),
      })),
      slots: pageSlotRows.map(row => ({
        page: row.page,
        key: row.key,
        views: Number(row.views),
        visitors: Number(row.visitors),
      })),
      // Zero-fill the window: a day with no traffic must read as 0, not as a
      // gap — "no visits" and "no data" have to look different.
      days: dayWindow(today, PAGE_TRAFFIC_DAYS).map((day) => {
        const row = pageDayRows.find((entry) => entry.day === day);
        return { day, views: Number(row?.views ?? 0), visitors: Number(row?.visitors ?? 0) };
      }).reverse(),
    },
    cron,
    alerts: buildAlerts(cron, at, new Map(cronSuccessRows.map(row => [row.job, row.finished_at]))),
    mcp: await readMcpObservation(kv, at),
    // Zero-fill the window so a day without traffic reads as 0, not as a
    // gap — the operator must be able to tell "no calls" from "no data".
    mcpDays: dayWindow(today, MCP_DAY_SERIES_DAYS)
      .map((day) => {
        const row = mcpDayRows.find((entry) => entry.day === day);
        return { day, calls: Number(row?.calls ?? 0), errors: Number(row?.errors ?? 0) };
      })
      .reverse(),
    mcpToolsToday: mcpToolRows.map((row) => ({
      tool: row.tool,
      calls: Number(row.calls),
      errors: Number(row.errors),
    })),
    buildFacts: await readBuildFacts(facts, at),
  };
}

/**
 * MCP activity (audit P2-15). The endpoint writes nothing to D1 — it is a
 * read-only JSON-RPC surface — so the only existing trace is the KV bucket
 * behind its rate limiter: one key per caller IP per minute window, holding
 * the request count, expiring with the window. Reading it is therefore a
 * ~last-two-minutes gauge, not history; a durable per-day counter would need
 * a new table (a migration, deferred).
 *
 * Never throws: a missing binding, a KV error or a malformed key all degrade
 * to `bound`/zeros so the board still renders.
 */
export async function readMcpObservation(kv?: McpKvLike, now = new Date()): Promise<McpObservation> {
  const base = {
    rateLimit: MCP_RATE_LIMIT,
    windowMs: MCP_RATE_WINDOW_MS,
    toolCount: MCP_TOOLS.length,
  };
  if (!kv) return { bound: false, activeIps: 0, requests: 0, windowStart: null, ...base };
  const bucket = Math.floor(now.getTime() / MCP_RATE_WINDOW_MS);
  const windowStart = new Date(bucket * MCP_RATE_WINDOW_MS).toISOString();
  try {
    const listed = await kv.list({ prefix: 'mcp:', limit: MCP_TRACE_KEY_LIMIT });
    // Keys look like `mcp:<ip>:<bucket>`; only the current and previous
    // bucket can still be alive (TTL = one window).
    const live = listed.keys
      .map(key => {
        const match = /^mcp:(.*):(\d+)$/.exec(key.name);
        if (!match) return null;
        const keyBucket = Number(match[2]);
        return Number.isFinite(keyBucket) && keyBucket >= bucket - 1
          ? { ip: match[1] ?? '', bucket: keyBucket }
          : null;
      })
      .filter((entry): entry is { ip: string; bucket: number } => entry !== null);
    const counts = await Promise.all(live.map(entry => kv.get(`mcp:${entry.ip}:${entry.bucket}`)));
    let requests = 0;
    for (const raw of counts) {
      const value = Number(raw);
      if (Number.isFinite(value) && value > 0) requests += value;
    }
    return {
      bound: true,
      activeIps: new Set(live.map(entry => entry.ip)).size,
      requests,
      windowStart,
      ...base,
    };
  } catch {
    return { bound: true, activeIps: 0, requests: 0, windowStart, ...base };
  }
}

/**
 * The alert rules, applied to the last run of every job:
 *   - the last run failed          → error
 *   - the last run succeeded long ago → warning (nothing successful for 30h)
 *   - the job never reported       → warning
 * A `skipped` run is neither a failure nor a success: it raises nothing.
 */
function buildAlerts(
  cron: { job: string; status: string; started_at: string; finished_at: string }[],
  at: Date,
  lastSuccess?: Map<string, string>,
): { job: string; level: 'error' | 'warn'; reason: string }[] {
  const lastByJob = new Map(cron.map(run => [run.job, run]));
  const jobs = new Set<string>([...EXPECTED_CRON_JOBS, ...lastByJob.keys()]);
  const alerts: { job: string; level: 'error' | 'warn'; reason: string }[] = [];

  for (const job of jobs) {
    const run = lastByJob.get(job);
    if (!run) {
      alerts.push({ job, level: 'warn', reason: '从未上报运行结果' });
      continue;
    }
    if (run.status === 'failed') {
      alerts.push({ job, level: 'error', reason: '最近一次运行失败' });
      continue;
    }
    // The silence is measured from the last SUCCESS, not from the last run:
    // a skipped run is not a success and must not reset the clock.
    const successAt = lastSuccess?.get(job);
    if (!successAt) {
      // Only skipped runs so far: nothing failed, nothing succeeded either.
      continue;
    }
    const hours = STALE_CRON_HOURS_BY_JOB[job] ?? STALE_CRON_HOURS;
    const age = ageHours(at, successAt);
    if (age !== null && age > hours) {
      alerts.push({ job, level: 'warn', reason: `超过 ${hours} 小时没有成功记录` });
    }
  }

  const rank = (level: 'error' | 'warn') => (level === 'error' ? 0 : 1);
  return alerts.sort((a, b) => rank(a.level) - rank(b.level) || a.job.localeCompare(b.job));
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Count one badge embed for the referring host. The host is normalized
 * (lowercase, no surrounding dots, at most 200 characters); an empty host is
 * ignored rather than stored as an empty bucket.
 */
export async function recordBadgeReferrer(db: Db, host: string, day?: string): Promise<void> {
  const normalized = host.trim().toLowerCase().replace(/^\.+|\.+$/g, '').slice(0, 200);
  if (!normalized) return;
  const candidate = (day ?? '').trim().slice(0, 10);
  const dayKey = /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? candidate : utcDay(new Date());
  await db.prepare(`INSERT INTO badge_referrers (day, host, hits) VALUES (?, ?, 1)
                    ON CONFLICT(day, host) DO UPDATE SET hits = hits + 1`)
    .run(dayKey, normalized);
}

/**
 * Append one run of a scheduled job. The table is append-only: a run is never
 * updated and never removed, so the history of a job stays auditable.
 */
export async function recordCronRun(db: Db, run: {
  job: string;
  status: 'ok' | 'failed' | 'skipped';
  runId?: string | null;
  detail?: string | null;
  startedAt?: string;
  finishedAt?: string;
}): Promise<void> {
  const job = run.job.trim();
  if (!job) throw new Error('cron job name is required');
  const stamp = new Date().toISOString();
  await db.prepare(`INSERT INTO ops_cron_runs (job, status, run_id, detail, started_at, finished_at)
                    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(job, run.status, run.runId ?? null, run.detail ?? null, run.startedAt ?? stamp, run.finishedAt ?? stamp);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The percentage of a 0..1 ratio, e.g. 0.5 → "50.00%". */
function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/** The monitoring board page. */
export function renderMonitorBoard(board: MonitorBoard): HtmlEscapedString {
  const alerts = board.alerts.length
    ? board.alerts.map(alert => adminAlert(alert.level, `${alert.reason}（${alert.job}）`))
    : [adminAlert('ok', '没有告警')];

  const cronRows = board.cron.map(run => h`<tr>
    <td>${run.job}</td><td>${run.status}</td><td>${run.started_at}</td><td>${run.finished_at}</td>
    <td>${run.run_id ?? ''}</td><td>${run.detail ?? ''}</td></tr>`);

  const doneRows = board.backlog.donePerDay.map(entry => h`<tr><td>${entry.day}</td><td>${entry.done}</td></tr>`);

  const referrerRows = board.referrers.map(entry => h`<tr>
    <td>${entry.day}</td><td>${entry.host}</td><td>${entry.hits}</td></tr>`);

  const pvRows = board.views.top.map(entry => h`<tr>
    <td>${entry.domain}</td><td>${entry.views}</td><td>${entry.today}</td></tr>`);

  const pageTraffic = board.pageTraffic;
  const pageSlotRows = pageTraffic.slots.map(entry => h`<tr>
    <td>${entry.page}</td><td>${entry.key || '—'}</td><td>${entry.views}</td><td>${entry.visitors}</td></tr>`);
  const pageDayRows = pageTraffic.days.map(entry => h`<tr>
    <td>${entry.day}</td><td>${entry.views}</td><td>${entry.visitors}</td></tr>`);
  const pageByPageRows = pageTraffic.byPage.map(entry => h`<tr>
    <td>${entry.page}</td><td>${entry.views}</td><td>${entry.visitors}</td></tr>`);

  const mcp = board.mcp;
  // `mcpDays` is newest first: index 0 is today's UTC row.
  const mcpToday = board.mcpDays[0];
  const mcpTodayCalls = mcpToday?.calls ?? 0;
  const mcpTodayErrors = mcpToday?.errors ?? 0;
  const mcpStats = h`<div class="stats">
    ${adminStat('今日调用', String(mcpTodayCalls), `今日错误 ${mcpTodayErrors} · UTC 日`)}
    ${adminStat('近 14 日调用', String(board.mcpDays.reduce((sum, row) => sum + row.calls, 0)),
      `错误 ${board.mcpDays.reduce((sum, row) => sum + row.errors, 0)}`)}
    ${adminStat('近 1–2 分钟请求', String(mcp.requests), mcp.bound ? `窗口起点 ${mcp.windowStart ?? '—'}` : '未绑定 KV')}
    ${adminStat('活跃 IP', String(mcp.activeIps))}
    ${adminStat('限流配置', `${mcp.rateLimit} 次/分/IP`, `窗口 ${mcp.windowMs / 1000}s`)}
    ${adminStat('工具数', String(mcp.toolCount))}
  </div>`;
  const mcpDayRowsHtml = board.mcpDays.map(row => h`<tr>
    <td>${row.day}</td><td>${row.calls}</td><td>${row.errors}</td></tr>`);
  const mcpToolRowsHtml = board.mcpToolsToday.map(row => h`<tr>
    <td>${row.tool}</td><td>${row.calls}</td><td>${row.errors}</td></tr>`);
  const mcpPanel = adminPanel('MCP 调用', h`${mcpStats}
    ${adminTable(['日期', '调用', '错误'], mcpDayRowsHtml,
      '口径：ops_mcp_days 按 UTC 日聚合（含被限流的请求，label = rate_limited）；错误 = 传输层 JSON-RPC 错误、限流拒绝或带 error 成员的应答，工具级 isError 结果不算错误。')}
    ${adminTable(['今日工具', '调用', '错误'], mcpToolRowsHtml,
      '口径：今日按工具/方法标签分解；未知工具归入 tool_other、未知方法归入 method_other（标签白名单，客户端无法撑大表）。')}
    <p class="muted">口径：日计数在端点进程内聚合、每分钟最多落库一次（写预算：公开端点的请求量不能转化为 D1 行写），因此是下限——进程在自己的分钟窗口内被回收时该窗口不计入；稀疏流量下首条请求立即落库，计数精确。上方「近 1–2 分钟」读的是限流器在 KV 里的计数键，反映实时强度，随窗口过期${mcp.bound ? '' : '；当前未绑定 KV（内存限流回退），无实时痕迹可读'}。</p>`);

  const facts = board.buildFacts;
  const factsPanel = adminPanel('公开数据面', facts ? h`<div class="stats">
      ${adminStat('快照生成', facts.generatedAt, '构建期一次性测量')}
      ${adminStat('OpenAPI', `${facts.openapi.version ?? '—'}`, `${facts.openapi.paths} 条 paths · ${facts.openapi.openapi ?? '—'}`)}
      ${adminStat('搜索索引', `${facts.searchIndex.shards} 分片`, `${facts.searchIndex.entries} 条 · ${(facts.searchIndex.bytes / 1024).toFixed(1)} KB`)}
      ${adminStat('Sitemap', facts.sitemap ? `${facts.sitemap.shards} 分片` : '未构建', facts.sitemap ? `${facts.sitemap.urls} 条 URL` : '构建链未生成 sitemaps/')}
      ${adminStat('Service Worker', facts.serviceWorker.version ?? '—', '缓存版本串，升级即全量失效')}
      ${adminStat('双语覆盖', `en ${facts.i18n.en} / zh ${facts.i18n.zh}`, `缺失 ${facts.i18n.missing} 键（en 缺 ${facts.i18n.missingInZh} · zh 缺 ${facts.i18n.missingInEn}）`)}
      ${adminStat('静态页数', facts.astro ? String(facts.astro.pages) : '—', facts.astro ? 'astro build 产出的 .html' : '本次未测量（dist 不存在）')}
    </div>
    <p class="muted">口径：构建期脚本 <code>apps/web/scripts/build-facts.mjs</code> 每次站点构建写 <code>/data/build-facts.json</code>（sync-site 链中在 astro build 之后）；本块由 Worker 带 User-Agent 拉取该公开 URL，进程内缓存 5 分钟，纯读不写。取不到就显示不可用，不会让看板 500。</p>`
    : adminAlert('warn', '不可用：未能读取公开数据面快照 /data/build-facts.json（部署未配置 BUILD_FACTS_URL、或该地址本次拉取失败；失败已缓存 5 分钟）。看板其余部分不受影响。'));

  const stats = h`<div class="stats">
    ${adminStat('收录总数', String(board.listed.total), `30 日新增 ${board.listed.new30}`)}
    ${adminStat('7 日新增', String(board.listed.new7))}
    ${adminStat('积压条数', String(board.backlog.count))}
    ${adminStat('积压率', percent(board.backlog.ratio))}
    ${adminStat('最老积压', board.backlog.oldestHours === null ? '无' : `${board.backlog.oldestHours} 小时`)}
    ${adminStat('verified 站数', String(board.conversion.verifiedSites))}
    ${adminStat('转化率', percent(board.conversion.ratio))}
    ${adminStat('owner 邮箱数', String(board.conversion.mailboxes), `owners ${board.conversion.owners}`)}
  </div>`;

  return h`${adminNav('/admin/monitor')}
    <p><a href="/admin/monitor/notify">邮件与通知投递（outbox / 配额 / 入站）</a></p>
    ${adminPanel('告警', h`<div>${alerts}</div>`)}
    ${adminPanel('关键指标', stats)}
    ${adminPanel('定时任务状态', adminTable(['任务', '状态', '开始时间', '结束时间', '运行 ID', '详情'], cronRows))}
    ${adminPanel('访问量（PV）', h`<div class="stats">
      ${adminStat('累计 PV', String(board.views.total))}
      ${adminStat('今日 PV', String(board.views.today), 'UTC 日；页面端每浏览器每域每日去重一次')}
      ${adminStat('Top 域名', String(board.views.top.length), '按累计 PV 降序，最多 10 个')}
    </div>
      ${adminTable(['域名', '累计 PV', '今日 PV'], pvRows,
        '口径：1×1 像素 / sendBeacon，只统计已收录（sites）域名；单域单日写入上限 20,000（PV_DAILY_WRITE_CAP），超出不计，故今日 PV 为下限。')}`)}
    ${adminPanel('页面与广告位流量', h`<div class="stats">
      ${adminStat('近 14 日浏览', String(pageTraffic.views), 'views＝版位所在页的每次加载（页面级信号）')}
      ${adminStat('近 14 日访客', String(pageTraffic.visitors), 'visitors＝每浏览器每 UTC 日去重一次')}
      ${adminStat('今日浏览', String(pageTraffic.todayViews), `今日访客 ${pageTraffic.todayVisitors}`)}
      ${adminStat('活跃版位', String(pageTraffic.slotCount), `窗口 ${pageTraffic.windowDays} 日内有浏览的版位`)}
    </div>
      ${adminTable(['页面', '浏览', '访客'], pageByPageRows,
        '口径：page ∈ home / category / search；浏览＝页面加载次数（版位所在页的到访量，供报价估量），访客＝浏览器按 UTC 日去重后的数量。两套口径分开：广告系统另行记录它收到的曝光事件（ad_event_days，经 /api/v1/ads/event），本表不代替它。')}
      ${adminTable(['页面', '版位 key', '浏览', '访客'], pageSlotRows,
        '口径：版位 = 页面 × 分类 key（home/search 的 key 为 —）；仅列近 14 日浏览量前 20 的版位。')}
      ${adminTable(['日期（UTC）', '浏览', '访客'], pageDayRows,
        '口径：按 UTC 日零填充分；计数来自页面 beacon，单槽位每日上限 5,000、全站每日预算 10,000（超出不计，故均为下限）；全量保留不清理（每日约 16 行），便于事后重建报价依据。')}`)}
    ${mcpPanel}
    ${factsPanel}
    ${adminPanel('积压每日完成量', adminTable(['日期', '完成数'], doneRows))}
    ${adminPanel('徽章来源', adminTable(['日期', '来源主机', '次数'], referrerRows))}`;
}
