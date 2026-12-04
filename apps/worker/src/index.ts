// src/index.ts — AFR.IM Worker API (Hono on Cloudflare Workers).
// Endpoints: public JSON API (sites / leaderboard / stats / categories / ads /
// submissions); the AFR method schema per spec §14-D; the SVG badge rendered
// inline. D1 is wrapped by src/db.ts so tests can inject a node:sqlite
// database through createApp({ db }).

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { Context, MiddlewareHandler } from 'hono';
import type { D1Database, ExecutionContext, KVNamespace, ScheduledController } from '@cloudflare/workers-types';
import { AFR_METHOD } from '../../../packages/afr/src/method.ts';
import { LAYER_MAX } from '../../../packages/shared/src/index.ts';
import { AFR_LAYERS, AFR_VERSION } from './method-checks.ts';
import { badgeSvg } from './badge.ts';
import { handleAdmin } from './admin.ts';
import { dispatchScanQueue } from './scan-dispatch.ts';
import { readScoringRelease } from './admin-scoring.ts';
import { clickAd, createAdOrder, expireAds, listActiveAds, readAdOffers, readAdOrder, readAdOrders, trackAdImpression } from './ads.ts';
import { readSalesSwitch } from './sales-switch.ts';
import { handleAdReport } from './ad-report-page.ts';
import { recordBadgeReferrer, recordCronRun } from './admin-monitor.ts';
import { readPublicCharity } from './admin-settings.ts';
import { applyAipayWebhook, getAipayOrder, pollBillingOrders, runAipayReconcileCron, type AipayEnv } from './aipay.ts';
import { withAipayConfig } from './aipay-config.ts';
import type { AdminAccessEnv } from './admin-access.ts';
import type { AdminLoginEnv } from './admin-login.ts';
import { githubAuthedFetch, runDailySync } from './cron.ts';
import { DATA_COMMIT_RE } from './d1-sync.ts';
import { fetchRetirementMap, reconcileDirectoryPresence } from './directory-alerts.ts';
import { createD1Db, type Db, type Row, type SqlParam } from './db.ts';
import { normalizeDomain, registrableDomain } from './domain.ts';
import { computeProEntitlement } from './entitlements.ts';
import { handleMcpRequest, MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS } from './mcp.ts';
import { mcpDayIsError, mcpDayLabel, recordMcpDay } from './mcp-days.ts';
import { listOwnerDomains, readComparison } from './owner-panel.ts';
import { ownerOpsStatement, recordOwnerOps } from './owner-ops-audit.ts';
import { DAY_MS, HOUR_MS, RateLimiter, kvStore, memoryStore } from './rate-limit.ts';
import {
  createVerifyToken,
  ownerVerifyMethod,
  probeAll,
  VERIFY_TOKEN_TTL_MS,
} from './verification.ts';
import {
  API_KEY_HEADER,
  enforceApiKeyQuota,
  resolveApiKey,
  touchApiKeyUsage,
} from './api-key.ts';
import {
  cancelApiOrder,
  cancelProOrder,
  createApiOrder,
  createProOrder,
  grantProForConfirmedOrders,
  grantProForWebhook,
  issueApiKey,
  ownerOwnsDomain,
  readApiOrder,
  readApiStatus,
  readProOrder,
  readProStatus,
  revokeApiKeys,
} from './commercial.ts';
import { grantApiForConfirmedOrders, grantApiForWebhook } from './api-entitlements.ts';
import { pruneMailArtifacts } from './mail-gc.ts';
import {
  createTorchOrder,
  readTorchDetail,
  readTorchLeaderboard,
  readTorchStatus,
  syncBoardLedgers,
} from './torch.ts';
import {
  createPromoOrder,
  expirePromos,
  readActivePromo,
  readPromoOrder,
} from './promo.ts';
import { readCharityLedger } from './charity.ts';
import {
  buildMagicToken,
  buildMailChallenge,
  buildManageToken,
  decryptEmail,
  drainNotifyOutbox,
  emailHash,
  enqueueScoreChangeNotifications,
  encryptEmail,
  hashToken,
  magicLinkUrl,
  maskEmail,
  normalizeEmail,
  probeMailChallengeAll,
  recoveryLinkUrl,
  renderRecoveryEmail,
  renderVerificationEmail,
  sendEmailViaResend,
  DEFAULT_BASE_URL,
  DEFAULT_FROM,
  EMAIL_CHALLENGE_TTL_MS,
  EMAIL_RECOVERY_TTL_MS,
  EMAIL_VERIFY_TTL_MS,
} from './email.ts';
import {
  describeSmtpProblem,
  parseSmtpConfig,
  sendViaSmtp,
  type SmtpConfig,
} from './mail-smtp.ts';
import {
  consumeMailQuota,
  DEFAULT_MAIL_QUOTA_LIMITS,
  mailQuotaDay,
  readMailQuotaStatus,
  type MailQuotaLimits,
  type QuotaDecision,
} from './mail-quota.ts';
import {
  TURNSTILE_ACTIONS,
  verifyTurnstile,
  type TurnstileCheck,
} from './turnstile.ts';

/** Cloudflare bindings (wrangler.toml) */
export interface WorkerEnv extends AdminAccessEnv, AdminLoginEnv, AipayEnv {
  DB: D1Database;
  /** Optional: when missing the rate limiter falls back to an in-memory counter */
  KV?: KVNamespace;
  /** Worker secret: token used to dispatch scan.yml (search-then-collect).
   * Missing → scan requests still queue; the dispatch is deferred to the
   * daily cron, which drains the queue's data side anyway. */
  GITHUB_DISPATCH_TOKEN?: string;
  /** Worker secret: shared token required by POST /api/v1/queue/:domain/done */
  QUEUE_TOKEN?: string;
  /** Worker secret: base64 secret (32 bytes in production) used to derive the
   * AES-GCM / HMAC keys of the owner mailbox store. Missing → the owner
   * email endpoints answer 503 (email_not_configured). */
  EMAIL_ENC_KEY?: string;
  /** Worker secret: Resend API key for outbound owner mail. Missing → the
   * mailbox is still stored, only no mail is sent. */
  RESEND_API_KEY?: string;
  /** Sender address of owner mail (defaults to notifications@afr.im) */
  EMAIL_FROM?: string;
  /** Generic SMTP channel — host of the submission server (e.g. "smtp.mail.io").
   * Missing → the SMTP channel reports itself as not configured. */
  SMTP_HOST?: string;
  /** Port of the SMTP server (default 587; 465 = implicit TLS, 2525 = common
   * alternative). Port 25 is blocked by the platform and is refused. */
  SMTP_PORT?: string;
  /** Transport security: "starttls" (default), "ssl" (implicit TLS) or "none". */
  SMTP_SECURITY?: string;
  /** SMTP user name (optional — a server may accept mail without auth). */
  SMTP_USERNAME?: string;
  /** SMTP password (optional). Never echoed back by any endpoint. */
  SMTP_PASSWORD?: string;
  /** Sender address of the SMTP channel (required — a mail without an
   * identity is never sent). */
  SMTP_FROM?: string;
  /** Reply-To address of the SMTP channel (optional). */
  SMTP_REPLY_TO?: string;
  /** Public site base URL used in magic links and report links */
  PUBLIC_SITE_URL?: string;
  /** Off unless explicitly enabled once self-serve sponsorship is ready. */
  ADS_SALES_OPEN?: string;
  /** Off unless explicitly enabled: the master switch of both paid boards
   * (torch boosts and owner promos). While it is off nothing can be bought,
   * and switching it off again is the one-click stop-sale of a charity
   * failure. Missing secrets keep the boards closed as well. */
  PAID_SALES_OPEN?: string;
  /** Worker secret: AIPAY key of the charity merchant (the wallet published
   * as CHARITY_POOL receives every torch payment). Missing → torch orders
   * answer 503 until the merchant is provisioned. */
  AIPAY_CHARITY_API_KEY?: string;
  /** Worker secret: webhook secret of the charity merchant. */
  AIPAY_CHARITY_WEBHOOK_SECRET?: string;
  /** Worker secret: AIPAY key of the promo merchant (PROMO_WALLET). */
  AIPAY_PROMO_API_KEY?: string;
  /** Worker secret: webhook secret of the promo merchant. */
  AIPAY_PROMO_WEBHOOK_SECRET?: string;
  /** Worker secret: Cloudflare Turnstile siteverify secret (the sitekey is
   * public and lives in the front-end build). Missing → the human check is
   * skipped (fail-open) so local dev keeps working; PRODUCTION MUST set it
   * (`wrangler secret put TURNSTILE_SECRET`). */
  TURNSTILE_SECRET?: string;
}

type AppEnv = { Bindings: WorkerEnv };

export interface AppOverrides {
  /** Injected database (tests use node:sqlite; production uses c.env.DB) */
  db?: Db;
  /** Injected rate limiter (tests use an isolated in-memory store) */
  rateLimiter?: RateLimiter;
  /** Injected scan-rate limiters (tests use isolated in-memory stores) */
  scanLimits?: ScanRateLimits;
  /** Injected verification/claim rate limiters (tests use isolated in-memory stores) */
  verifyLimits?: VerifyRateLimits;
  claimLimits?: ClaimRateLimits;
  /** Injected MCP rate limiter (default: 60 requests/IP/minute) */
  mcpLimit?: RateLimiter;
  /** Injected owner-email rate limiters (tests use isolated in-memory stores) */
  emailLimits?: EmailRateLimits;
  /** Injected admin self-service login failure limiter (tests use an isolated
   * in-memory store). Missing → an in-memory limiter built per app instance. */
  adminLoginLimit?: RateLimiter;
  /** Injected paid-order rate limiters (tests use isolated in-memory stores) */
  adApplyLimit?: RateLimiter;
  proOrderLimit?: RateLimiter;
  apiOrderLimit?: RateLimiter;
  /** Injected fetch for the GitHub dispatch (tests pass a fake) */
  fetchImpl?: typeof fetch;
  /** Injected fetch for the Turnstile siteverify call (tests pass a fake);
   * keeps the siteverify traffic out of the real network. */
  turnstileFetch?: typeof fetch;
}

/** 5 submissions per IP per day */
export const SUBMISSION_LIMIT = 5;

// On-demand scan request limits (search-then-collect flow)
export const SCAN_IP_LIMIT = 10; // per IP per UTC day (search-triggered scans)
export const SCAN_DOMAIN_LIMIT = 1; // per domain per 30-minute window
/** Owner re-scan anti-abuse: one DEVICE may trigger one re-scan (any domain)
 * per 30-minute window — a per-domain-only rule would let a single device
 * hammer unlimited distinct sites. */
export const SCAN_GLOBAL_LIMIT = 50; // all callers per UTC day
// POST /rescan budgets, metered in their own buckets apart from the
// search-scan tiers above: a rescan storm must never crowd out
// search-triggered scans (and vice versa).
export const RESCAN_IP_LIMIT = 10; // re-scan requests per IP per UTC day
export const RESCAN_GLOBAL_LIMIT = 50; // all re-scan requests per UTC day
/** Manual re-scan / search-triggered scan: one per domain per 30-minute window.
 * The daily cron keeps its own once-per-day cadence (spec politeness applies to
 * unattended crawling; an owner-triggered rescan of their own site is bounded
 * by this window plus the IP/day and global/day tiers above). */
export const SCAN_DOMAIN_WINDOW_MS = 30 * 60 * 1000;
export const SCAN_ETA_SECONDS = 180; // advertised queue time before the cron/CI picks it up
/** Submission → searchable wall-clock estimate: ~3 min scan + ~5-8 min rebuild
 * and publish. Returned by POST /api/v1/submissions so the submit page can
 * state a real number instead of the old scan-only 180 s. */
export const SUBMIT_ETA_SECONDS = 600;
export const QUEUE_LIST_LIMIT = 50;

// Verification flow limits
export const VERIFY_START_DOMAIN_LIMIT = 3; // verify/start per domain per UTC day
/** verify/start + verify/check per IP per hour (shared bucket). Tightened to
 * 5: the endpoint that costs the network is verify/check, which runs only
 * after a token is minted, so the start side just needs to slow an online
 * abuser — no Turnstile needed here (x-afr-agent-key only exempts Turnstile,
 * never these limits). */
export const VERIFY_IP_LIMIT = 5;
export const CLAIMS_DOMAIN_LIMIT = 5; // claims per domain per UTC day
/** Owner statement ceilings: free tier 200 characters, active Pro 600 (the
 * longer statement with its evidence references is a Pro benefit). Both
 * tiers land in the same moderation queue — paying never skips review. */
export const CLAIM_STATEMENT_LIMIT_FREE = 200;
export const CLAIM_STATEMENT_LIMIT_PRO = 600;

// Admin self-service login: failed attempts per IP per minute (the password
// is a 256-bit secret — this only bounds online tryout and makes it visible)
export const ADMIN_LOGIN_FAIL_LIMIT = 5;
export const ADMIN_LOGIN_FAIL_WINDOW_MS = 60 * 1000;

// Owner email subsystem limits
export const EMAIL_DOMAIN_LIMIT = 3; // mailbox registrations per domain per UTC day
export const EMAIL_IP_LIMIT = 5; // mailbox registrations per IP per hour
export const EMAIL_VERIFY_IP_LIMIT = 20; // magic-link verifications per IP per hour
export const EMAIL_START_DOMAIN_LIMIT = 3; // domain-control challenges per domain per UTC day
export const EMAIL_START_IP_LIMIT = 5; // domain-control challenges per IP per hour

// Paid-order creation limits: per site (registrable domain) per UTC day.
// Only an attempt that proves domain ownership spends the budget, so an
// outsider cannot exhaust someone else's allowance. Numbers must match the
// public contract (openapi.json / docs): 10 ad applications, 5 Pro orders,
// 5 data-API plan orders.
export const ADS_APPLY_DOMAIN_LIMIT = 10;
export const PRO_ORDER_DOMAIN_LIMIT = 5;
export const API_ORDER_DOMAIN_LIMIT = 5;

// PV pixel: daily D1 write budget, enforced inside the count upsert
export const PV_DAILY_WRITE_CAP = 20_000; // leave headroom for scans + sync inside the 100k/day free tier

// Page beacon (home / category / search): one upsert per page view, guarded
// per (day, page, key) row. The cap is a WRITE-BUDGET guard first and a spam
// dampener second: observed traffic is a few hundred page views a day, so
// 5,000 per slot per UTC day is roughly an order of magnitude of headroom,
// while the number of slots is bounded by the categories whitelist — a
// capped view matches no row and therefore costs zero D1 writes.
export const PAGE_STATS_DAILY_CAP = 5_000;
/** Global write budget: every slot of one UTC day combined.
 * The per-slot cap alone would still allow `cap × slots` row writes in a day
 * (16 slots today → 80,000), which is most of the free tier's 100k/day D1
 * write quota and is reachable without breaking any per-IP limit. This ceiling
 * is what actually protects scans, sync and the detail-page counter; it is
 * checked with one cheap SUM over ≤16 rows before every write, so it costs a
 * read, never an extra write. Real traffic is a few hundred page views a day. */
export const PAGE_STATS_DAILY_BUDGET = 10_000;
/** The only values `page` may take; anything else is never written. */
export const PAGE_STATS_PAGES = ['home', 'category', 'search'] as const;
/** Category slugs are `[a-z0-9-]`, ≤63 chars — the first gate before the
 * categories lookup that actually bounds the table's key space. */
const PAGE_STATS_KEY_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Per-IP dampener for the page beacon. Deliberately MEMORY-only: a KV
 * counter would spend two of the free tier's 1,000 daily KV writes on every
 * page view, which the beacon must not do. The per-slot SQL cap above is the
 * hard write-budget bound; this only blunts a single noisy client. */
export const PAGE_STATS_RATE_LIMIT = 240; // page views per IP per minute
export const PAGE_STATS_RATE_WINDOW_MS = 60_000;

const PER_PAGE = 20;
const LEADERBOARD_SIZE = 10;

// Domain validation lives in src/domain.ts (shared with the MCP tools in
// src/mcp.ts) and is re-exported here so `import { normalizeDomain } from
// './index.ts'` keeps working.
export { normalizeDomain, registrableDomain };

function clientIp(c: Context<AppEnv>): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]?.trim() || 'unknown';
  return c.req.header('x-real-ip') ?? 'unknown';
}

/**
 * Human-verification gate for the public POST endpoints.
 *
 * The token is read from the request body field `turnstile_token` and checked
 * against Cloudflare's siteverify API. When the worker has no Turnstile
 * secret the check is skipped (fail-open, see TURNSTILE_FAIL_OPEN) so that
 * local development and preview deployments keep working; the deployment
 * itself never learns whether the gate was active.
 *
 * `action` binds a token to one endpoint: a token minted for the search form
 * cannot unlock the submit endpoint.
 *
 * Usage inside a route:
 *   const check = await requireTurnstile(c, { action: TURNSTILE_ACTIONS.submit });
 *   if (!check.ok) return c.json({ error: 'turnstile_failed', reason: check.reason }, 400);
 */
async function requireTurnstile(
  c: Context<AppEnv>,
  opts: { action: string; payload?: unknown; fetchImpl?: typeof fetch; db: Db; targetDomain?: string },
): Promise<TurnstileCheck> {
  // A machine client (AI agent, script) cannot run a browser widget, so it
  // presents an API key instead. The key is the authorisation, the captcha is
  // only there for humans.
  //
  // The exemption is scoped by the site the key was issued for: a key bound
  // to a site only skips the check for requests about that same site, so one
  // leaked owner key cannot bypass the human gate everywhere. A key issued
  // without a site (AFR's own agent keys) exempts every site. Fail closed:
  // a site-bound key presented where no target domain is known exempts nothing.
  const apiKey = c.req.header(API_KEY_HEADER) ?? null;
  if (apiKey) {
    const record = await resolveApiKey(opts.db, apiKey);
    if (record) {
      if (!record.domain) return { ok: true };
      if (
        opts.targetDomain &&
        directoryDomain(record.domain) === directoryDomain(opts.targetDomain)
      ) {
        return { ok: true };
      }
    }
  }
  let payload = opts.payload;
  if (payload === undefined) {
    try {
      payload = await c.req.json();
    } catch {
      // An unreadable body simply carries no token.
      payload = undefined;
    }
  }
  const raw =
    payload && typeof payload === 'object'
      ? (payload as { turnstile_token?: unknown }).turnstile_token
      : undefined;
  const token = typeof raw === 'string' ? raw : null;
  const ip = clientIp(c);
  return verifyTurnstile({
    token,
    secret: c.env?.TURNSTILE_SECRET,
    // 'unknown' is clientIp()'s placeholder when no proxy header is present;
    // sending it would make Cloudflare reject an honest token.
    remoteIp: ip && ip !== 'unknown' ? ip : null,
    expectedAction: opts.action,
    fetchImpl: opts.fetchImpl,
  });
}

// ---------------------------------------------------------------------------
// Row → JSON mapping (API is snake_case, mirroring the D1 columns)
// ---------------------------------------------------------------------------

interface SiteRow extends Row {
  domain: string;
  title: string | null;
  /** COALESCE(title_override, title) — the title a reader actually sees. */
  effective_title?: string | null;
  lang: string | null;
  strategy_tag: string | null;
  grade: string | null;
  score_total: number | null;
  score_l1: number | null;
  score_l2: number | null;
  score_l3: number | null;
  rank_source: string | null;
  rank: number | null;
  status: string | null;
  verified: number | null;
  created_at: string | null;
  updated_at: string | null;
  scanned_at: string | null;
  category_slug?: string | null;
}

interface ScanRow extends Row {
  id: number;
  domain: string;
  engine_version: string | null;
  score_total: number | null;
  score_l1: number | null;
  score_l2: number | null;
  score_l3: number | null;
  grade: string | null;
  snapshot_path: string | null;
  evidence_prev: number | null;
  started_at: string | null;
  finished_at: string | null;
}

interface EvidenceRow extends Row {
  check_id: string | null;
  status: string | null;
  points: number | null;
  max_points: number | null;
  evidence_type: string | null;
  evidence_ref: string | null;
}

interface CategoryRow extends Row {
  id: number;
  slug: string | null;
  name_en: string | null;
  name_zh: string | null;
  parent: number | null;
  count: number;
}

interface SubmissionRow extends Row {
  domain: string;
  submitter_note: string | null;
  source: string | null;
  status: string | null;
  created_at: string | null;
}

function mapSite(row: SiteRow) {
  return {
    domain: row.domain,
    title: row.effective_title ?? row.title ?? null,
    lang: row.lang ?? null,
    category: row.category_slug ?? null,
    strategy_tag: row.strategy_tag ?? null,
    grade: row.grade ?? null,
    score_total: row.score_total ?? null,
    score_l1: row.score_l1 ?? null,
    score_l2: row.score_l2 ?? null,
    score_l3: row.score_l3 ?? null,
    rank_source: row.rank_source ?? null,
    rank: row.rank ?? null,
    status: row.status ?? null,
    verified: row.verified === 1,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    scanned_at: row.scanned_at ?? null,
  };
}

function mapScan(row: ScanRow) {
  return {
    id: row.id,
    domain: row.domain,
    engine_version: row.engine_version ?? null,
    score_total: row.score_total ?? null,
    score_l1: row.score_l1 ?? null,
    score_l2: row.score_l2 ?? null,
    score_l3: row.score_l3 ?? null,
    grade: row.grade ?? null,
    snapshot_path: row.snapshot_path ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
  };
}

function mapEvidence(row: EvidenceRow) {
  return {
    check_id: row.check_id ?? null,
    status: row.status ?? null,
    points: row.points ?? null,
    max_points: row.max_points ?? null,
    evidence_type: row.evidence_type ?? null,
    evidence_ref: row.evidence_ref ?? null,
  };
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

/** Shared fallback limiter (used only when neither an override nor KV is present) */
const fallbackLimiter = new RateLimiter(memoryStore(), SUBMISSION_LIMIT, DAY_MS, 'subs');

/** Page-beacon limiter: memory only, by design (see PAGE_STATS_RATE_LIMIT). */
const pageStatsLimiter = new RateLimiter(
  memoryStore(),
  PAGE_STATS_RATE_LIMIT,
  PAGE_STATS_RATE_WINDOW_MS,
  'page-stats',
);

/** The platform counters reported by GET /api/v1/stats. */
export interface PlatformStats {
  scans: number;
  evidence: number;
  submissions: number;
  badge_hosts_7d: number;
}

/** How long the platform aggregate is served from memory. It only changes
 * when a scan or a sync lands, while counting it costs one D1 row read per
 * evidence row (~214k today) — see the call site for the budget arithmetic. */
const PLATFORM_STATS_TTL_MS = 60_000;
let platformStatsCache: { at: number; value: PlatformStats } | null = null;

/** Drop the platform counter cache (tests, and a manual refresh). */
export function clearPlatformStatsCache(): void {
  platformStatsCache = null;
}

/** How long a `stats_snapshot` row is served as *fresh*. The row is
 * refreshed by the worker.daily cron, so 24h bounds the staleness of the
 * homepage numbers while still surviving a day of failed cron runs. */
const PLATFORM_STATS_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

/** Absolute ceiling on the snapshot's age: past this the row is unusable and
 * the endpoint reports `platform: null` instead. It sits well beyond the
 * monitor board's 30h `worker.daily` staleness warning (STALE_CRON_HOURS):
 * an operator hears about a stopped refresh long before the homepage numbers
 * would go blank, and counters that lag more than 72h (three missed
 * refreshes) mislead more than an honestly absent block. */
const PLATFORM_STATS_MAX_STALE_MS = 72 * 3600_000;

/** The four aggregate COUNTs behind the `platform` group — the expensive
 * read (~233k D1 row reads: every evidence row, every scan, every submission
 * and the badge hosts of the last 7 days). This is the cost `stats_snapshot`
 * exists to avoid, so it is reached from exactly two places: the cron writer
 * refreshPlatformStats() and the tests. The public GET never calls it.
 * Returns undefined when a source table is gone, so the writer persists
 * nothing instead of a fabricated zero. */
async function countPlatformStats(db: Db, nowMs: number): Promise<PlatformStats | undefined> {
  try {
    return (
      (await db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM scans) AS scans,
                  (SELECT COUNT(*) FROM evidence) AS evidence,
                  (SELECT COUNT(*) FROM submissions) AS submissions,
                  (SELECT COUNT(DISTINCT host) FROM badge_referrers WHERE day >= ?) AS badge_hosts_7d`,
        )
        .get<PlatformStats>(new Date(nowMs - 6 * DAY_MS).toISOString().slice(0, 10))) ?? undefined
    );
  } catch (err) {
    console.warn(
      `stats: platform unavailable (${err instanceof Error ? err.message : String(err)})`,
    );
    return undefined;
  }
}

/** Read the materialised platform aggregate: one row read instead of four
 * full-table COUNTs. This is the GET's *only* source — the public endpoint
 * never counts (a single COUNT is ~233k row reads and burned 47% of the
 * free-tier daily quota on 2026-12-03), so the decision tree is:
 *
 *   * age <= PLATFORM_STATS_SNAPSHOT_TTL_MS (24h) → serve the payload;
 *   * 24h < age <= PLATFORM_STATS_MAX_STALE_MS (72h) → serve the STALE
 *     payload anyway: stale numbers beat a blank block, and cumulative
 *     counters lagging a day are acceptable;
 *   * older / no row / no table / corrupt or illegal payload → undefined,
 *     which the endpoint reports as `platform: null`. Never a live COUNT.
 *
 * 72h is chosen against the board's 30h `worker.daily` staleness warning —
 * an operator is told about a stopped refresh long before the snapshot
 * expires (see PLATFORM_STATS_MAX_STALE_MS). Deployments must therefore
 * seed the table once (run refreshPlatformStats or apply a fresh snapshot)
 * before the read path can report anything but null.
 *
 * The read path never writes: only refreshPlatformStats() touches the table,
 * so read traffic cannot consume write quota.
 * The whole read is wrapped because the node:sqlite adapter prepares
 * eagerly — a missing table throws at `db.prepare(...)`, not at `.get()`. */
async function readPlatformSnapshot(db: Db, nowMs: number): Promise<PlatformStats | undefined> {
  let row: { payload: string; computed_at: string } | undefined;
  try {
    row = await db
      .prepare('SELECT payload, computed_at FROM stats_snapshot WHERE id = 1')
      .get<{ payload: string; computed_at: string }>();
  } catch {
    return undefined;
  }
  if (!row) return undefined;
  const computedMs = Date.parse(row.computed_at);
  if (!Number.isFinite(computedMs)) return undefined;
  if (nowMs - computedMs > PLATFORM_STATS_MAX_STALE_MS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const source = parsed as Record<string, unknown>;
  const stats: PlatformStats = { scans: 0, evidence: 0, submissions: 0, badge_hosts_7d: 0 };
  for (const key of ['scans', 'evidence', 'submissions', 'badge_hosts_7d'] as const) {
    const value = source[key];
    // Non-negative safe integer or the whole payload is corrupt (a counter
    // can never go below zero; anything else is a bad write, not a number).
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
    stats[key] = value;
  }
  return stats;
}

/** Recompute the platform aggregate and UPSERT it into `stats_snapshot`
 * (single row, `id = 1`). This is the table's only writer: the daily cron
 * calls it, while GET /api/v1/stats only ever reads — the COUNT lives here
 * and in the tests, nowhere else. A COUNT that fails (missing source table)
 * persists nothing rather than a partial snapshot. The in-process read memo
 * is dropped on success so the cron's fresh numbers are visible immediately.
 * Throws when `stats_snapshot` does not exist — apply
 * migrations/stats-snapshot.sql before wiring the cron. */
export async function refreshPlatformStats(db: Db, now = new Date()): Promise<void> {
  const platform = await countPlatformStats(db, now.getTime());
  if (!platform) return;
  await db
    .prepare(
      `INSERT INTO stats_snapshot (id, payload, computed_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, computed_at = excluded.computed_at`,
    )
    .run(JSON.stringify(platform), now.toISOString());
  // Cron-fresh numbers must not wait out the 60s memo.
  clearPlatformStatsCache();
}

/** The three on-demand scan request tiers */
export interface ScanRateLimits {
  ip: RateLimiter;
  domain: RateLimiter;
  global: RateLimiter;
  /** device-level gate for POST /rescan: 1 per 30 minutes */
  rescanIp: RateLimiter;
  /** POST /rescan per-IP UTC-day budget (RESCAN_IP_LIMIT) */
  rescanDailyIp: RateLimiter;
  /** POST /rescan global UTC-day budget (RESCAN_GLOBAL_LIMIT) — its own
   * bucket, never shared with the search-scan `global` tier */
  rescanGlobal: RateLimiter;
}

/** Verification tiers: starts per domain per day + probes per IP per hour */
export interface VerifyRateLimits {
  dailyDomain: RateLimiter;
  hourlyIp: RateLimiter;
}

/** Claim submission tier: per domain per day */
export interface ClaimRateLimits {
  domain: RateLimiter;
}

/** Owner email tiers: registrations per domain/day + per IP/hour, plus the
 * magic-link verification budget per IP/hour.
 *
 * The challenge tier (start) is metered separately from the registration
 * tier: publishing a challenge and registering the mailbox are two different
 * steps, and one must not exhaust the budget of the other. The two start
 * limiters are optional — without them the registration tiers are reused. */
export interface EmailRateLimits {
  dailyDomain: RateLimiter;
  hourlyIp: RateLimiter;
  verifyIp: RateLimiter;
  /** domain-control challenges per domain per day */
  startDomain?: RateLimiter;
  /** domain-control challenges per IP per hour */
  startIp?: RateLimiter;
}

/** Fallback scan limiters (per-isolate memory — degraded but serviceable) */
const fallbackScanLimits: ScanRateLimits = {
  ip: new RateLimiter(memoryStore(), SCAN_IP_LIMIT, DAY_MS, 'scan-ip'),
  rescanIp: new RateLimiter(memoryStore(), 1, SCAN_DOMAIN_WINDOW_MS, 'rescan-ip'),
  rescanDailyIp: new RateLimiter(memoryStore(), RESCAN_IP_LIMIT, DAY_MS, 'rescan-ip-day'),
  rescanGlobal: new RateLimiter(memoryStore(), RESCAN_GLOBAL_LIMIT, DAY_MS, 'rescan-global'),
  domain: new RateLimiter(memoryStore(), SCAN_DOMAIN_LIMIT, SCAN_DOMAIN_WINDOW_MS, 'scan-domain'),
  global: new RateLimiter(memoryStore(), SCAN_GLOBAL_LIMIT, DAY_MS, 'scan-global'),
};

function dbOf(c: Context<AppEnv>, overrides: AppOverrides): Db {
  return overrides.db ?? createD1Db(c.env.DB);
}

function limiterOf(c: Context<AppEnv>, overrides: AppOverrides): RateLimiter {
  if (overrides.rateLimiter) return overrides.rateLimiter;
  if (c.env?.KV) return new RateLimiter(kvStore(c.env.KV), SUBMISSION_LIMIT, DAY_MS, 'subs');
  return fallbackLimiter;
}

function scanLimitsOf(c: Context<AppEnv>, overrides: AppOverrides): ScanRateLimits {
  if (overrides.scanLimits) return overrides.scanLimits;
  if (c.env?.KV) {
    const store = kvStore(c.env.KV);
    return {
      ip: new RateLimiter(store, SCAN_IP_LIMIT, DAY_MS, 'scan-ip'),
      rescanIp: new RateLimiter(store, 1, SCAN_DOMAIN_WINDOW_MS, 'rescan-ip'),
      rescanDailyIp: new RateLimiter(store, RESCAN_IP_LIMIT, DAY_MS, 'rescan-ip-day'),
      rescanGlobal: new RateLimiter(store, RESCAN_GLOBAL_LIMIT, DAY_MS, 'rescan-global'),
      domain: new RateLimiter(store, SCAN_DOMAIN_LIMIT, SCAN_DOMAIN_WINDOW_MS, 'scan-domain'),
      global: new RateLimiter(store, SCAN_GLOBAL_LIMIT, DAY_MS, 'scan-global'),
    };
  }
  return fallbackScanLimits;
}

/** Fallback verification/claim limiters (per-isolate memory — degraded but serviceable) */
const fallbackVerifyLimits: VerifyRateLimits = {
  dailyDomain: new RateLimiter(memoryStore(), VERIFY_START_DOMAIN_LIMIT, DAY_MS, 'verify-domain'),
  hourlyIp: new RateLimiter(memoryStore(), VERIFY_IP_LIMIT, HOUR_MS, 'verify-ip'),
};

const fallbackClaimLimits: ClaimRateLimits = {
  domain: new RateLimiter(memoryStore(), CLAIMS_DOMAIN_LIMIT, DAY_MS, 'claim-domain'),
};

/** Fallback owner-email limiters (per-isolate memory — degraded but serviceable) */
const fallbackEmailLimits: EmailRateLimits = {
  dailyDomain: new RateLimiter(memoryStore(), EMAIL_DOMAIN_LIMIT, DAY_MS, 'email-domain'),
  hourlyIp: new RateLimiter(memoryStore(), EMAIL_IP_LIMIT, HOUR_MS, 'email-ip'),
  verifyIp: new RateLimiter(memoryStore(), EMAIL_VERIFY_IP_LIMIT, HOUR_MS, 'email-verify-ip'),
  startDomain: new RateLimiter(memoryStore(), EMAIL_START_DOMAIN_LIMIT, DAY_MS, 'email-start-domain'),
  startIp: new RateLimiter(memoryStore(), EMAIL_START_IP_LIMIT, HOUR_MS, 'email-start-ip'),
};

function verifyLimitsOf(c: Context<AppEnv>, overrides: AppOverrides): VerifyRateLimits {
  if (overrides.verifyLimits) return overrides.verifyLimits;
  if (c.env?.KV) {
    const store = kvStore(c.env.KV);
    return {
      dailyDomain: new RateLimiter(store, VERIFY_START_DOMAIN_LIMIT, DAY_MS, 'verify-domain'),
      hourlyIp: new RateLimiter(store, VERIFY_IP_LIMIT, HOUR_MS, 'verify-ip'),
    };
  }
  return fallbackVerifyLimits;
}

function claimLimitsOf(c: Context<AppEnv>, overrides: AppOverrides): ClaimRateLimits {
  if (overrides.claimLimits) return overrides.claimLimits;
  if (c.env?.KV) {
    return { domain: new RateLimiter(kvStore(c.env.KV), CLAIMS_DOMAIN_LIMIT, DAY_MS, 'claim-domain') };
  }
  return fallbackClaimLimits;
}

function emailLimitsOf(c: Context<AppEnv>, overrides: AppOverrides): EmailRateLimits {
  if (overrides.emailLimits) return overrides.emailLimits;
  if (c.env?.KV) {
    const store = kvStore(c.env.KV);
    return {
      dailyDomain: new RateLimiter(store, EMAIL_DOMAIN_LIMIT, DAY_MS, 'email-domain'),
      hourlyIp: new RateLimiter(store, EMAIL_IP_LIMIT, HOUR_MS, 'email-ip'),
      verifyIp: new RateLimiter(store, EMAIL_VERIFY_IP_LIMIT, HOUR_MS, 'email-verify-ip'),
      startDomain: new RateLimiter(store, EMAIL_START_DOMAIN_LIMIT, DAY_MS, 'email-start-domain'),
      startIp: new RateLimiter(store, EMAIL_START_IP_LIMIT, HOUR_MS, 'email-start-ip'),
    };
  }
  return fallbackEmailLimits;
}

/** Public base URL used in magic links and report links */
function baseUrlOf(c: Context<AppEnv>): string {
  return (c.env?.PUBLIC_SITE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/** Namespace email-only confirmations so links issued before this fix expire at deploy. */
function mailboxConfirmationHash(token: string): Promise<string> {
  return hashToken(`owner-mail-confirmation:v2:${token}`);
}

/** Namespace the recovery tokens: a recovery link must never unlock the
 * mailbox confirmation flow (and the other way round), even if the random
 * values ever collide. */
function mailboxRecoveryHash(token: string): Promise<string> {
  return hashToken(`owner-mail-recovery:v1:${token}`);
}

/** Sender address of owner mail */
function fromOf(c: Context<AppEnv>): string {
  return c.env?.EMAIL_FROM ?? DEFAULT_FROM;
}

// ---------------------------------------------------------------------------
// Outbound mail channels (Resend → SMTP)
// ---------------------------------------------------------------------------

/** The environment values the mail channels read. */
export type MailEnv = Record<string, string | undefined>;

/** Arguments of one outbound mail. */
export interface DeliverOwnerMailArgs {
  /** Domain that triggers the mail (used for the per-domain quota). */
  domain: string;
  /** Recipient address. */
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Idempotency key — a retry must not produce a second mail. */
  idempotencyKey?: string;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable SMTP connect step (tests). */
  connect?: (opts: unknown) => Promise<unknown>;
  /** Override of the quota limits (tests). */
  limits?: Partial<MailQuotaLimits>;
}

/** Outcome of one delivery attempt. */
export interface DeliverOwnerMailResult {
  ok: boolean;
  /** The channel that accepted the mail. */
  channel?: 'resend' | 'smtp';
  /** Provider id (Resend) or Message-ID (SMTP). */
  id?: string;
  /** Generic error text — never states why a mail was refused. */
  error?: string;
  /** Failure class of the last attempt (safe to log). */
  category?: string;
}

/** Deliver one mail through the Resend HTTP API.
 *
 * The request carries an Idempotency-Key, so a retry after a crashed drain
 * replays the original answer instead of sending a second mail. The API key
 * never appears in the returned error and the recipient is not echoed back
 * either — the caller only learns the status class. */
async function deliverViaResend(
  args: {
    apiKey: string;
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
    idempotencyKey: string;
  },
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; id?: string; error?: string; status?: number }> {
  const { apiKey, from, to, subject, text, html, idempotencyKey } = args;
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ from, to, subject, text, html }),
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      let id: string | undefined;
      try {
        const payload = (await res.json()) as { id?: unknown };
        if (typeof payload?.id === 'string') id = payload.id;
      } catch {
        // A 2xx without a parsable body still means the mail was accepted.
      }
      return id ? { ok: true, id } : { ok: true };
    }
    // Only the status class is reported — the provider body may quote the
    // request (and therefore the address).
    return { ok: false, status: res.status, error: `http_${res.status}` };
  } catch {
    return { ok: false, status: 0, error: 'network_error' };
  }
}

/** Deliver one outbound mail, respecting the quota and the channel order.
 *
 * The quota is checked *before* the first byte leaves the worker: a request
 * that is refused must not burn the provider budget. The channels are tried
 * in a fixed order — Resend first (HTTP, cheapest), then SMTP — and the
 * first success wins.
 *
 * A refused mail is reported as a plain failure: the reason (quota, auth,
 * recipient) stays inside the worker, because the endpoints that trigger a
 * mail are public and must not tell a caller how to get past the limit. */
export async function deliverOwnerMail(
  db: Db,
  env: MailEnv,
  args: DeliverOwnerMailArgs,
): Promise<DeliverOwnerMailResult> {
  const now = args.now ?? (() => new Date());
  const fetchImpl = args.fetchImpl ?? fetch;

  const apiKey = env.RESEND_API_KEY;
  const smtpConfig: SmtpConfig | null = parseSmtpConfig(env);
  if (!apiKey && !smtpConfig) {
    // Nothing can be sent — do not consume a quota unit for a mail that
    // cannot leave the worker anyway.
    console.warn('mail: no channel configured');
    return { ok: false, error: 'mail_not_configured' };
  }

  let quota: QuotaDecision;
  try {
    quota = await consumeMailQuota(db, {
      domain: args.domain,
      recipient: args.to,
      now,
      limits: args.limits,
    });
  } catch (err) {
    // Without a working quota check no mail may go out (fail closed).
    console.warn(
      `mail: quota check failed (${err instanceof Error ? err.message : String(err)})`,
    );
    return { ok: false, error: 'mail_not_sent' };
  }
  if (!quota.allowed) {
    console.warn(`mail: refused by quota (${quota.reason ?? 'unknown'})`);
    return { ok: false, error: 'mail_not_sent' };
  }

  if (apiKey) {
    const sent = await deliverViaResend(
      {
        apiKey,
        from: env.EMAIL_FROM ?? DEFAULT_FROM,
        to: args.to,
        subject: args.subject,
        text: args.text,
        html: args.html ?? '',
        idempotencyKey:
          args.idempotencyKey ?? `mail:${args.domain}:${args.to}:${now().toISOString()}`,
      },
      fetchImpl,
    );
    if (sent.ok) return { ok: true, channel: 'resend', id: sent.id };
    console.warn(
      `mail: delivery failed (channel=resend status=${sent.status ?? 'unknown'})`,
    );
  }

  if (smtpConfig) {
    const sent = await sendViaSmtp({
      config: smtpConfig,
      to: args.to,
      subject: args.subject,
      text: args.text,
      html: args.html,
      now,
      connect: args.connect,
    });
    if (sent.ok) return { ok: true, channel: 'smtp', id: sent.id };
    console.warn(
      `mail: delivery failed (channel=smtp category=${sent.category ?? 'unknown'})`,
    );
  }

  return { ok: false, error: 'mail_not_sent' };
}

/** Detect a Cloudflare Email Routing send binding.
 *
 * The binding name is free, so the binding itself is detected: it carries a
 * `send` function. Only the availability is reported, never the target. */
function cfEmailAvailable(env: unknown): boolean {
  if (!env || typeof env !== 'object') return false;
  for (const value of Object.values(env as Record<string, unknown>)) {
    if (value && typeof (value as { send?: unknown }).send === 'function') return true;
  }
  return false;
}

/** Canonical key of a domain inside the directory: the registered domain when
 * the input is a subdomain of one, the domain itself otherwise.
 *
 * The challenge and the mailbox must always be keyed by the same value, so
 * both routes resolve the input through this helper — an owner who types
 * "www.example.com" in one request and "example.com" in the next still hits
 * the same row. */
function directoryDomain(domain: string): string {
  return registrableDomain(domain) ?? domain;
}

/** The jobs that may report their own outcome to the monitoring board. */
const REPORTABLE_JOBS = new Set(['scan', 'sync-site', 'weekly-scan']);

/** The host of a Referer header, for the badge referrer statistics.
 * Returns null when the header is absent, unparsable or points at AFR
 * itself — a self-reference says nothing about who embeds the badge. */
function referrerHost(referer: string): string | null {
  const value = referer.trim();
  if (!value || value.length > 500) return null;
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || host === 'afr.im' || host === 'www.afr.im') return null;
  return host;
}

/** Bearer token from the Authorization header. The scheme name is
 * case-insensitive (RFC 7235); a missing or malformed header yields null and
 * the caller answers 401 without telling why. */
function bearerToken(c: Context<AppEnv>): string | null {
  const header = c.req.header('authorization') ?? '';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

/** The mailbox row a management token is allowed to act on.
 *
 * The token is compared by hash (only the hash is stored) and the mailbox has
 * to be confirmed. A missing token, a wrong token and the token of another
 * domain are indistinguishable from the outside: all of them return null. */
async function managedMailbox(
  db: Db,
  domain: string,
  token: string | null,
): Promise<{ email_cipher: string; verified_at: string | null; notify: number | null } | null> {
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT email_cipher, verified_at, notify FROM owner_emails
       WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL`,
    )
    .get<{ email_cipher: string; verified_at: string | null; notify: number | null }>(
      domain,
      await hashToken(token),
    );
  return row ?? null;
}

/** The confirmed mailbox a management token is allowed to act on — plus the
 * lookup hash of its address.
 *
 * Same lock as managedMailbox(); the extra column is what the mailbox-change
 * route needs to tell "same address" from "new address" without decrypting
 * the stored ciphertext. */
async function managedMailboxWithHash(
  db: Db,
  domain: string,
  token: string | null,
): Promise<{
  email_cipher: string;
  email_hash: string;
  verified_at: string | null;
  notify: number | null;
} | null> {
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT email_cipher, email_hash, verified_at, notify FROM owner_emails
       WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL`,
    )
    .get<{
      email_cipher: string;
      email_hash: string;
      verified_at: string | null;
      notify: number | null;
    }>(domain, await hashToken(token));
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Management-token recovery (owner lost the token)
// ---------------------------------------------------------------------------

/** The recovery table — pending management-token recoveries.
 *
 * Only hashes are stored: the address (as a keyed HMAC), the recovery token
 * (as a SHA-256) and the domain. The plaintext token exists once, in the
 * mail that carries the link. */
const RECOVERY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS owner_mailbox_recoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_mailbox_recoveries_domain ON owner_mailbox_recoveries(domain);
`;

/** The opaque error code of a refused recovery.
 *
 * "This domain has no confirmed mailbox" and "this address is not the
 * confirmed mailbox" answer with the *same* code: a stranger must not learn
 * which of the two it was (the difference would leak the mailbox of a
 * domain). */
const RECOVERY_REFUSED = 'recovery_not_available';

/** Does the error say "the table is not there yet"? */
function isMissingTableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(message);
}

/** Run a statement against the recovery table.
 *
 * The table ships with schema.sql and migrations/owner-mailbox-recovery.sql.
 * A deployment that has not applied the migration yet would answer 500 on
 * every recovery — so the idempotent DDL (CREATE ... IF NOT EXISTS) is run
 * once, the moment the table turns out to be missing. */
async function withRecoveryTable<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    await db.exec(RECOVERY_TABLE_DDL);
    return await fn();
  }
}

/** Fallback MCP limiter (per-isolate memory — degraded but serviceable) */
const fallbackMcpLimiter = new RateLimiter(memoryStore(), MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS, 'mcp');

function mcpLimiterOf(c: Context<AppEnv>, overrides: AppOverrides): RateLimiter {
  if (overrides.mcpLimit) return overrides.mcpLimit;
  if (c.env?.KV) {
    return new RateLimiter(kvStore(c.env.KV), MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS, 'mcp');
  }
  return fallbackMcpLimiter;
}

/** Shared 429 payload: seconds until the window resets + the absolute time */
function retryPayload(limiter: RateLimiter): { retryAfter: number; nextAllowedAt: string } {
  const retryAfter = limiter.retryAfter();
  return { retryAfter, nextAllowedAt: new Date(Date.now() + retryAfter * 1000).toISOString() };
}

/** Single-statement PV counter with an in-place daily write cap.
 * The guard `counted_on <> excluded.counted_on OR today_views < cap` lets a new
 * UTC day always reset the daily counter (a yesterday-at-cap row must not
 * freeze the counter forever); within the same day the cap refuses the upsert.
 * A refused upsert changes no rows — D1 bills rows actually written, so a
 * capped view is assumed to cost zero writes (0-row statements are not billed
 * as changed rows). */
const PV_COUNT_SQL = `
  INSERT INTO page_views (domain, views, today_views, counted_on)
  VALUES (?, 1, 1, ?)
  ON CONFLICT(domain) DO UPDATE SET
    views = views + 1,
    today_views = CASE WHEN counted_on <> excluded.counted_on THEN 1 ELSE today_views + 1 END,
    counted_on = CASE WHEN counted_on <> excluded.counted_on THEN excluded.counted_on ELSE counted_on END
  WHERE counted_on <> excluded.counted_on OR today_views < ?
`;

/** Page-beacon counter: raw view + browser-day visitor on one slot per UTC
 * day, with BOTH write guards inside one statement so they cannot race: the
 * global budget is checked by the `INSERT … SELECT … WHERE` for a new slot row
 * and by the `DO UPDATE … WHERE` for an existing one (D1 runs a statement
 * atomically, so no two beacons can pass a read-then-write check together and
 * overshoot the shared quota), and the per-slot cap refuses the update once
 * `views` reaches it. A refused statement matches no row: zero D1 writes, and
 * the beacon still answers 204. `visitors` only grows when the browser
 * reported fresh=1 (its own localStorage dedup), which is what makes visitors
 * a deduplicated count and views a raw one.
 * Params in order: day, page, key, fresh, day, budget, cap, budget. */
const PAGE_STATS_SQL = `
  INSERT INTO page_stats (day, page, key, views, visitors)
  SELECT ?, ?, ?, 1, ?
  WHERE (SELECT COALESCE(SUM(views), 0) FROM page_stats WHERE day = ?) < ?
  ON CONFLICT(day, page, key) DO UPDATE SET
    views = views + 1,
    visitors = visitors + excluded.visitors
  WHERE views < ?
    AND (SELECT COALESCE(SUM(views), 0) FROM page_stats WHERE day = excluded.day) < ?
`;

/** Ask GitHub Actions (scan.yml, inputs {mode:'queue'}) to drain the scan
 * queue. Soft-fail contract: a missing token or a failed call never fails
 * the request — the daily cron picks the queue up anyway — so we log a
 * warning and report `deferred`. */

/** Schedule the queue dispatch off the request's critical path.
 *
 * The dispatch is a cross-origin call to api.github.com with a 5s timeout.
 * Awaiting it inline made every submit/search-scan response wait for GitHub:
 * on a slow mobile connection the browser gave up first and surfaced a
 * "network error" even though the row was already queued (2026-11-17
 * reported as `aiboss.im` never collected). Production therefore runs it in
 * `waitUntil` and answers immediately; tests / any context without an
 * ExecutionContext fall back to awaiting so the outcome stays observable.
 *
 * Returns 'scheduled' when handed to the runtime, otherwise the dispatch
 * outcome ('ok' | 'deferred'). */
async function scheduleScanDispatch(
  c: Context<AppEnv>,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<'scheduled' | 'ok' | 'deferred'> {
  if (!token) {
    console.warn('scan dispatch: GITHUB_DISPATCH_TOKEN not set, dispatch deferred');
    return 'deferred';
  }
  try {
    c.executionCtx.waitUntil(dispatchScanQueue(token, fetchImpl));
    return 'scheduled';
  } catch {
    // No ExecutionContext (unit tests, or a runtime that does not expose it):
    // await so the caller still learns whether GitHub accepted the dispatch.
    return dispatchScanQueue(token, fetchImpl);
  }
}

/** Owner-notification pipeline: enqueue the score-change events of verified
 * mailboxes, then drain the outbox through Resend.
 *
 * Never throws — a mail failure must not break the sync or the cron. The
 * helper also stays quiet when the mail subsystem is not configured: a
 * deployment without an encryption key simply skips the whole pipeline. */
async function runOwnerNotifications(
  db: Db,
  env: WorkerEnv,
  fetchImpl: typeof fetch,
): Promise<{ enqueued: number; sent: number; failed: number; skipped: number } | null> {
  const secret = env?.EMAIL_ENC_KEY;
  if (!secret) return null;
  try {
    const enqueued = await enqueueScoreChangeNotifications(db, {});
    const drained = await drainNotifyOutbox(
      db,
      {
        secretB64: secret,
        resendApiKey: env.RESEND_API_KEY,
        from: env.EMAIL_FROM,
        baseUrl: env.PUBLIC_SITE_URL,
      },
      fetchImpl,
    );
    return { enqueued, ...drained };
  } catch (err) {
    console.warn(
      `owner notifications failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Enqueue the score-change events without sending anything.
 *
 * The enqueue is a few small D1 statements, so it stays on the request path:
 * the event is recorded the moment the sync that changed the score finished.
 * The delivery itself (network calls to the mail provider) is deferred — see
 * `scheduleOwnerNotificationDrain`. */
async function enqueueOwnerNotifications(
  db: Db,
  env: WorkerEnv,
): Promise<number | null> {
  if (!env?.EMAIL_ENC_KEY) return null;
  try {
    return await enqueueScoreChangeNotifications(db, {});
  } catch (err) {
    console.warn(
      `owner notification enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Deliver the queued owner mails off the request path.
 *
 * The sync endpoint runs once per page of the data set, so a rebuild fires
 * dozens of requests in a row. Awaiting the delivery inline would keep each
 * of them open for the length of the provider round-trips (and the CI caller
 * gives up after 240 s). The delivery therefore runs in `waitUntil`: the
 * response returns immediately and the mail is still sent. */
function scheduleOwnerNotificationDrain(
  c: Context<AppEnv>,
  db: Db,
  env: WorkerEnv,
  fetchImpl: typeof fetch,
): void {
  const secret = env?.EMAIL_ENC_KEY;
  if (!secret) return;
  const task = (async () => {
    try {
      const drained = await drainNotifyOutbox(
        db,
        {
          secretB64: secret,
          resendApiKey: env.RESEND_API_KEY,
          from: env.EMAIL_FROM,
          baseUrl: env.PUBLIC_SITE_URL,
        },
        fetchImpl,
      );
      if (drained.sent || drained.failed) {
        console.log(
          `owner notifications: ${drained.sent} sent, ${drained.failed} failed, ${drained.skipped} skipped`,
        );
      }
    } catch (err) {
      console.warn(
        `owner notification drain failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No ExecutionContext (unit tests, or a runtime that does not expose
    // it): await so the outcome stays observable.
    void task;
  }
}

/** Edge-cacheable read endpoints and their TTL in seconds (T4).
 * Only responses that are safe to serve slightly stale for a few minutes:
 * aggregates and per-site lookups. Anything with a write side effect, a
 * rate-limit response, or a counter that must be fresh is deliberately absent. */
const EDGE_CACHE_RULES: readonly [RegExp, number][] = [
  [/^\/api\/v1\/stats$/, 60],
  [/^\/api\/v1\/categories$/, 300],
  [/^\/api\/v1\/leaderboard$/, 120],
  [/^\/api\/v1\/sites$/, 60],
  [/^\/api\/v1\/sites\/[^/]+$/, 120],
  [/^\/api\/v1\/sites\/[^/]+\/history$/, 300],
  [/^\/badge\/[^/]+$/, 3600],
];

function edgeCacheTtl(path: string): number {
  for (const [pattern, ttl] of EDGE_CACHE_RULES) if (pattern.test(path)) return ttl;
  return 0;
}

/** Cache API handle, or undefined where the platform does not provide one
 * (unit tests run in Node, which has no `caches` global). */
function edgeCacheStore(): Cache | undefined {
  const store = (globalThis as { caches?: { default?: Cache } }).caches;
  return store?.default;
}

/** T4: put the read-heavy GET endpoints in front of D1 via the edge Cache API.
 *
 * D1 reads are the scarce free-tier resource (5M rows/day) and every origin hit
 * costs a Worker invocation out of the shared 100k/day account budget. Caching
 * the final response for a few minutes removes both for repeat traffic.
 * A request carrying `Cache-Control: no-cache` always bypasses the cache, which
 * is how the E2E checklist verifies freshness after a deploy. */
const edgeCache: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ttl = edgeCacheTtl(c.req.path);
  const store = ttl && c.req.method === 'GET' ? edgeCacheStore() : undefined;
  if (!store) return next();
  if ((c.req.header('cache-control') ?? '').includes('no-cache')) return next();

  const key = new Request(c.req.url, { method: 'GET' });
  try {
    const hit = await store.match(key);
    if (hit) {
      // The cached copy already carries CORS + cache-control from its first run.
      c.res = hit;
      return;
    }
  } catch {
    // A cache read failure must never fail the request.
  }

  await next();
  const res = c.res;
  if (!res || res.status !== 200) return;

  const headers = new Headers(res.headers);
  // The Cache API copy is what saves D1 reads; the HTTP header is a separate
  // decision. Zone-level Browser Cache TTL rewrites our max-age to 4 h, and a
  // four-hour-old score in a returning visitor's browser is wrong for a
  // "current rating" product, so JSON API responses are no-store (the Worker
  // and its Cache API still answer fast). Badges are exempt: they are embedded
  // on third-party pages and must be cacheable by their CDNs.
  const isBadge = c.req.path.startsWith('/badge/');
  headers.set(
    'cache-control',
    isBadge ? `public, max-age=${ttl}` : 'no-store',
  );
  // Two independent copies: assigning `c.res` makes Hono rebuild the Response
  // from the same body stream, so the cache copy must own its own buffer.
  const buf = await res.clone().arrayBuffer();
  c.res = new Response(buf.slice(0), { status: 200, headers });
  try {
    const warm = store.put(key, new Response(buf, { status: 200, headers })).catch(() => undefined);
    c.executionCtx.waitUntil(warm);
  } catch {
    // No ExecutionContext (tests) or a storage failure: the response is already
    // produced, so the only cost is a cold cache.
  }
};

const smallBody = bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'payload_too_large' }, 413) });

async function ownerEmailExchangeToken(c: Context<AppEnv>): Promise<string | null> {
  // Legacy links carry the token in the query string; a landing page posts it
  // in a JSON body so the one-time value never sits in a URL or a log line.
  if (c.req.method === 'GET') {
    const token = (c.req.query('token') ?? '').trim();
    return token && token.length <= 64 ? token : null;
  }
  const type = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'application/json') return null;
  const body = await c.req.json<{ token?: unknown } | null>().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token.trim() : '';
  // Only the shape the server issues; a POST token never reaches the store otherwise.
  return /^[a-f0-9]{32}$/.test(token) ? token : null;
}

const adResponseHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('Cloudflare-CDN-Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  await next();
};

export function createApp(overrides: AppOverrides = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Admin self-service login guard: ADMIN_LOGIN_FAIL_LIMIT failed attempts per
  // IP per minute. Built per app instance (production builds one app per
  // isolate; tests get an isolated counter). KV when bound so the counter
  // survives isolate rotation, in-memory otherwise — either way handleAdmin
  // treats limiter errors as fail-open and never 500s on them.
  const adminLoginFallback =
    overrides.adminLoginLimit ??
    new RateLimiter(memoryStore(), ADMIN_LOGIN_FAIL_LIMIT, ADMIN_LOGIN_FAIL_WINDOW_MS, 'admin-login-fail');
  const adminLoginLimitOf = (c: Context<AppEnv>): RateLimiter =>
    c.env?.KV && !overrides.adminLoginLimit
      ? new RateLimiter(kvStore(c.env.KV), ADMIN_LOGIN_FAIL_LIMIT, ADMIN_LOGIN_FAIL_WINDOW_MS, 'admin-login-fail')
      : adminLoginFallback;
  // Paid-order guards (per app instance — same reasoning as adminLoginFallback):
  // only an attempt that proves domain ownership spends the budget, so an
  // outsider cannot exhaust someone else's allowance. Numbers must match the
  // public contract (openapi.json / docs): 10 ad applications, 5 Pro orders,
  // 5 data-API plan orders.
  const adApplyFallback =
    overrides.adApplyLimit ??
    new RateLimiter(memoryStore(), ADS_APPLY_DOMAIN_LIMIT, DAY_MS, 'ads-apply');
  const proOrderFallback =
    overrides.proOrderLimit ??
    new RateLimiter(memoryStore(), PRO_ORDER_DOMAIN_LIMIT, DAY_MS, 'pro-order');
  const apiOrderFallback =
    overrides.apiOrderLimit ??
    new RateLimiter(memoryStore(), API_ORDER_DOMAIN_LIMIT, DAY_MS, 'api-order');
  const adApplyLimitOf = (c: Context<AppEnv>): RateLimiter =>
    c.env?.KV && !overrides.adApplyLimit
      ? new RateLimiter(kvStore(c.env.KV), ADS_APPLY_DOMAIN_LIMIT, DAY_MS, 'ads-apply')
      : adApplyFallback;
  const proOrderLimitOf = (c: Context<AppEnv>): RateLimiter =>
    c.env?.KV && !overrides.proOrderLimit
      ? new RateLimiter(kvStore(c.env.KV), PRO_ORDER_DOMAIN_LIMIT, DAY_MS, 'pro-order')
      : proOrderFallback;
  const apiOrderLimitOf = (c: Context<AppEnv>): RateLimiter =>
    c.env?.KV && !overrides.apiOrderLimit
      ? new RateLimiter(kvStore(c.env.KV), API_ORDER_DOMAIN_LIMIT, DAY_MS, 'api-order')
      : apiOrderFallback;

  // The per-site daily budget of one paid-order attempt. The budget is only
  // spent by an attempt that proves domain ownership — an outsider's probes
  // are refused without touching the owner's allowance. Returns the 429
  // answer when the budget is spent, null when the attempt may proceed.
  const paidOrderBudget = async (c: Context<AppEnv>, limiter: RateLimiter,
    domain: unknown): Promise<Response | null> => {
    const requested = typeof domain === 'string' ? normalizeDomain(domain) : null;
    if (!requested || !(await ownerOwnsDomain(dbOf(c, overrides), requested, bearerToken(c)))) return null;
    const key = directoryDomain(requested);
    const decision = await limiter.check(key);
    if (!decision.allowed) {
      const { retryAfter, nextAllowedAt } = retryPayload(limiter);
      return c.json(
        { error: 'rate_limited', scope: 'domain', retryAfter, nextAllowedAt },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }
    await limiter.consume(key);
    return null;
  };
  const admin = (c: Context<AppEnv>) =>
    handleAdmin(c.req.raw, c.env ?? {}, () => dbOf(c, overrides), adminLoginLimitOf(c), overrides.fetchImpl ?? fetch);
  app.all('/admin', admin);
  app.all('/admin/*', admin);
  app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /admin\n'));

  // CORS open for the whole API surface (all JSON endpoints, open CORS).
  // The /badge/* route is an <img> asset and does not need CORS.
  app.use('/api/v1/*', cors({ origin: '*' }));
  app.post('/api/v1/_aipay/webhook', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    const env = c.env;
    // One endpoint, several merchants: each board wallet has its own AIPAY
    // merchant and therefore its own webhook secret. Candidates are tried in
    // order (a handful of HMAC computations, see applyAipayWebhook).
    const secrets = [env?.AIPAY_WEBHOOK_SECRET, env?.AIPAY_CHARITY_WEBHOOK_SECRET, env?.AIPAY_PROMO_WEBHOOK_SECRET]
      .map((value) => value?.trim() ?? '')
      .filter(Boolean);
    // Both halves are needed before the body is touched: a signature to
    // verify with and a merchant key to re-read the order with (any of the
    // three merchants — board orders never touch the main key).
    const hasKey = [env?.AIPAY_API_KEY, env?.AIPAY_CHARITY_API_KEY, env?.AIPAY_PROMO_API_KEY]
      .some((value) => !!value?.trim());
    if (secrets.length === 0 || !hasKey) {
      return c.json({ error: 'webhook_unavailable' }, 503);
    }

    const maxBytes = 16_384; // Keep aligned with the verifier's raw-byte limit.
    const request = c.req.raw;
    if (Number(request.headers.get('Content-Length')) > maxBytes) {
      return c.json({ error: 'payload_too_large' }, 413);
    }
    if (!request.body) return c.json({ error: 'invalid_webhook' }, 400);

    // Content-Length is only an early rejection hint; enforce the actual size
    // while reading and authenticate the original bytes, not re-encoded JSON.
    const raw = new Uint8Array(maxBytes);
    let size = 0;
    try {
      const reader = request.body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value.byteLength > maxBytes - size) {
            void reader.cancel().catch(() => undefined);
            return c.json({ error: 'payload_too_large' }, 413);
          }
          raw.set(chunk.value, size);
          size += chunk.value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
      return c.json({ error: 'invalid_webhook' }, 400);
    }

    try {
      const db = dbOf(c, overrides);
      // The order's own merchant verifies the transaction: board orders were
      // created under the charity/promo keys, never under the main one.
      const verifyOrder = async (reference: string) => {
        const local = await db
          .prepare('SELECT purpose FROM billing_orders WHERE aipay_reference = ?')
          .get<{ purpose: string }>(reference);
        const keyEnv: AipayEnv = local?.purpose === 'torch'
          ? { ...env, AIPAY_API_KEY: env?.AIPAY_CHARITY_API_KEY }
          : local?.purpose === 'promo'
            ? { ...env, AIPAY_API_KEY: env?.AIPAY_PROMO_API_KEY }
            : env;
        return getAipayOrder(keyEnv, reference);
      };
      const result = await applyAipayWebhook(
        db, raw.subarray(0, size), request.headers, secrets,
        verifyOrder,
      );
      if (result === 'invalid') return c.json({ error: 'invalid_webhook' }, 400);
      if (result === 'ignored') return c.json({ ok: true, ignored: true }, 202);
      // The ledger says "paid": grant (or renew) the Pro term of the order.
      // The grant is derived from the confirmed order, so a replayed webhook
      // can never extend the term twice.
      if (result === 'applied') {
        await grantProForWebhook(db, raw.subarray(0, size));
        // The data-API plan is granted the same way: the ledger says "paid",
        // the grant is derived from the confirmed order, never from the body.
        await grantApiForWebhook(db, raw.subarray(0, size));
        // …and the board rows follow their ledger row (idempotent).
        await syncBoardLedgers(db, 'webhook');
      }
      return c.json({ ok: true, result });
    } catch {
      return c.json({ error: 'webhook_unavailable' }, 503);
    }
  });

  // Charge both UTC budgets before serving cached reads. Requests without a
  // live key still rely on each endpoint's own authorization and limits.
  app.use('/api/v1/*', async (c, next) => {
    const key = c.req.header(API_KEY_HEADER);
    if (!key) return next();
    const db = dbOf(c, overrides);
    const now = new Date();
    const decision = await enforceApiKeyQuota(db, c.env, key, now.getTime());
    if (!decision.allowed) {
      const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const resetsAt = decision.monthUsed >= decision.monthLimit ? nextMonth : nextDay;
      const retryAfter = Math.max(1, Math.ceil((resetsAt - now.getTime()) / 1000));
      return c.json({
        error: 'quota_exceeded', limit: decision.limit, used: decision.used,
        monthLimit: decision.monthLimit, monthUsed: decision.monthUsed, period: decision.exhausted,
        tier: decision.tier, resetsAt: new Date(resetsAt).toISOString(),
      }, 429, { 'Cache-Control': 'no-store', 'Retry-After': String(retryAfter) });
    }
    if (decision.keyHash) await touchApiKeyUsage(db, decision.keyHash, now.getTime());
    return next();
  });
  app.use('*', edgeCache);
  app.use('/api/v1/owners/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  });

  // -------------------------------------------------------------------------
  // Directory
  // -------------------------------------------------------------------------

  // GET /api/v1/sites?category=&grade=&q=&sort=&page=&per_page=
  // sort: score (default, AFR score DESC — product invariant) | rank | new
  // per_page: optional page size for incremental list loads, clamped 1..100
  // (invalid or absent → the default, 20); echoed back in the response.
  app.get('/api/v1/sites', async (c) => {
    const db = dbOf(c, overrides);
    const category = c.req.query('category') ?? '';
    const grade = c.req.query('grade') ?? '';
    const q = (c.req.query('q') ?? '').trim();
    const sortRaw = c.req.query('sort');
    const sort = (sortRaw && sortRaw.toLowerCase()) || 'score';
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const perPageRaw = Number.parseInt(c.req.query('per_page') ?? '', 10);
    const perPage = Number.isFinite(perPageRaw) ? Math.min(100, Math.max(1, perPageRaw)) : PER_PAGE;

    if (!['score', 'rank', 'new'].includes(sort)) {
      return c.json({ error: 'invalid_sort', allowed: ['score', 'rank', 'new'] }, 400);
    }

    // Pending = unratable (neither homepage nor robots readable, calibration 2026-11-10):
    // listed nowhere in natural results; still reachable via GET /sites/:domain.
    const where: string[] = ["s.status = 'active'", "s.grade != 'Pending'"];
    const params: SqlParam[] = [];
    if (category) {
      where.push('c.slug = ?');
      params.push(category);
    }
    if (grade) {
      where.push('s.grade = ?');
      params.push(grade);
    }
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      where.push("(s.domain LIKE ? ESCAPE '\\' OR COALESCE(s.title_override, s.title) LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
    const joinSql = 'LEFT JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id)';
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const orderSql =
      sort === 'rank'
        ? 'ORDER BY (s.rank IS NULL), s.rank ASC, (s.score_total IS NULL), s.score_total DESC, s.domain ASC'
        : sort === 'new'
          ? 'ORDER BY (s.created_at IS NULL), s.created_at DESC, s.domain ASC'
          : 'ORDER BY (s.score_total IS NULL), s.score_total DESC, s.domain ASC';

    const totalRow = await db
      .prepare(`SELECT COUNT(*) AS n FROM sites s ${joinSql} ${whereSql}`)
      .get<{ n: number }>(...params);
    const rows = await db
      .prepare(
        `SELECT s.*, c.slug AS category_slug, COALESCE(s.title_override, s.title) AS effective_title
         FROM sites s ${joinSql} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      )
      .all<SiteRow>(...params, perPage, (page - 1) * perPage);

    return c.json({
      items: rows.map(mapSite),
      page,
      per_page: perPage,
      total: totalRow?.n ?? 0,
      sort,
    });
  });

  // GET /api/v1/sites/:domain — detail incl. latest scan + its evidence rows
  app.get('/api/v1/sites/:domain', async (c) => {
    const domain = normalizeDomain(c.req.param('domain'));
    if (!domain) return c.json({ error: 'invalid_domain' }, 400);
    const db = dbOf(c, overrides);

    const site = await db
      .prepare(
        `SELECT s.*, c.slug AS category_slug, COALESCE(s.title_override, s.title) AS effective_title
         FROM sites s
         LEFT JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id) WHERE s.domain = ?`,
      )
      .get<SiteRow>(domain);
    if (!site) return c.json({ error: 'not_found', domain }, 404);

    const scan = await db
      .prepare('SELECT * FROM scans WHERE domain = ? ORDER BY started_at DESC, id DESC LIMIT 1')
      .get<ScanRow>(domain);
    // Evidence for this scan. An unchanged cross-round re-scan stores no rows
    // of its own and points at the round that owns the identical set
    // (scans.evidence_prev, set by the d1-sync cross-round diff). Follow the
    // pointer until a non-empty set appears; `seen` guards against a dangling
    // pointer (e.g. the owner removed by the scans dedup in schema.sql).
    let evidence: EvidenceRow[] = [];
    if (scan) {
      evidence = await db
        .prepare('SELECT * FROM evidence WHERE scan_id = ? ORDER BY rowid')
        .all<EvidenceRow>(scan.id);
      let pointer = scan.evidence_prev ?? null;
      const seen = new Set<number>([scan.id]);
      while (evidence.length === 0 && pointer !== null && !seen.has(pointer)) {
        seen.add(pointer);
        const rows = await db
          .prepare('SELECT * FROM evidence WHERE scan_id = ? ORDER BY rowid')
          .all<EvidenceRow>(pointer);
        if (rows.length > 0) {
          evidence = rows;
          break;
        }
        const next = await db
          .prepare('SELECT evidence_prev FROM scans WHERE id = ?')
          .get<{ evidence_prev: number | null }>(pointer);
        pointer = next?.evidence_prev ?? null;
      }
    }

    // Runtime view counter (best-effort: a database without the counter table
    // still serves the detail page, with views reported as 0)
    let views = 0;
    try {
      const pv = await db
        .prepare('SELECT views FROM page_views WHERE domain = ?')
        .get<{ views: number }>(domain);
      views = pv?.views ?? 0;
    } catch {
      views = 0;
    }

    return c.json({
      site: mapSite(site),
      scan: scan ? mapScan(scan) : null,
      evidence: evidence.map(mapEvidence),
      views,
    });
  });

  // GET /api/v1/sites/:domain/history — scan rows, newest first
  app.get('/api/v1/sites/:domain/history', async (c) => {
    const domain = normalizeDomain(c.req.param('domain'));
    if (!domain) return c.json({ error: 'invalid_domain' }, 400);
    const db = dbOf(c, overrides);
    const site = await db.prepare('SELECT domain FROM sites WHERE domain = ?').get<{ domain: string }>(domain);
    if (!site) return c.json({ error: 'not_found', domain }, 404);
    const scans = await db
      .prepare('SELECT * FROM scans WHERE domain = ? ORDER BY started_at DESC, id DESC')
      .all<ScanRow>(domain);
    return c.json({ domain, scans: scans.map(mapScan) });
  });

  // GET /api/v1/stats — totals + grade distribution + avg score
  app.get('/api/v1/stats', async (c) => {
    const db = dbOf(c, overrides);
    const totals = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN verified = 1 THEN 1 ELSE 0 END) AS verified,
                SUM(CASE WHEN grade = 'Pending' THEN 1 ELSE 0 END) AS pending,
                AVG(CASE WHEN grade != 'Pending' THEN score_total END) AS avg_score
         FROM sites WHERE status = 'active'`,
      )
      .get<{ total: number; verified: number | null; pending: number | null; avg_score: number | null }>();
    const gradeRows = await db
      .prepare(
        `SELECT grade, COUNT(*) AS n FROM sites
         WHERE status = 'active' AND grade IS NOT NULL GROUP BY grade`,
      )
      .all<{ grade: string; n: number }>();
    const views = await db
      .prepare(
        'SELECT COALESCE(SUM(views), 0) AS total_views, COUNT(*) AS detail_domains FROM page_views',
      )
      .get<{ total_views: number; detail_domains: number }>();
    // Page-level traffic (home / category / search) + platform counters.
    // Additive reads, deliberately isolated: if `page_stats` is missing (a
    // database that has not received migrations/page-stats.sql yet), the
    // homepage build must still get its totals instead of a 500.
    // `since` is the first UTC day page_stats holds — page-level beacons start
    // when the table ships, so it dates the browse series, not the detail PV.
    let browse: { browse_views: number; browse_visits: number; since: string | null } | undefined;
    try {
      browse = await db
        .prepare(
          'SELECT COALESCE(SUM(views), 0) AS browse_views, COALESCE(SUM(visitors), 0) AS browse_visits, MIN(day) AS since FROM page_stats',
        )
        .get<{ browse_views: number; browse_visits: number; since: string | null }>();
    } catch (err) {
      // One group failing must not zero the other: `traffic` degrades to an
      // empty series while the platform counters still report real numbers.
      console.warn(
        `stats: traffic unavailable (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    // The platform aggregate is served in two layers (cheapest first):
    //   1. the in-process memo (PLATFORM_STATS_TTL_MS) — spans requests in
    //      one isolate;
    //   2. `stats_snapshot` (1 row read) — the materialised aggregate,
    //      fresh for PLATFORM_STATS_SNAPSHOT_TTL_MS (24h) and still served
    //      stale up to PLATFORM_STATS_MAX_STALE_MS (72h), because stale
    //      numbers beat a blank block.
    // There is NO layer 3: the public GET never runs the four full-table
    // COUNTs (~233k row reads each). 10 such COUNTs burned 47% of the
    // free-tier 5M-reads/day budget on 2026-12-03 and the endpoint 500ed.
    // COUNT lives only in refreshPlatformStats() (worker.daily) and tests;
    // when the snapshot is unusable this answers `platform: null`.
    let platform: PlatformStats | undefined;
    const nowMs = Date.now();
    if (platformStatsCache && nowMs - platformStatsCache.at < PLATFORM_STATS_TTL_MS) {
      platform = platformStatsCache.value;
    } else {
      platform = await readPlatformSnapshot(db, nowMs);
      if (platform) platformStatsCache = { at: nowMs, value: platform };
    }

    // Grade distribution covers the five real grades only; Pending is reported
    // as its own counter (it is a scan state, not a grade — spec §3.5).
    const grades: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    for (const row of gradeRows) if (row.grade in grades) grades[row.grade] = row.n;

    const avg = totals?.avg_score;
    return c.json({
      total: totals?.total ?? 0,
      verified: totals?.verified ?? 0,
      pending: totals?.pending ?? 0,
      total_views: views?.total_views ?? 0,
      avg_score: avg === null || avg === undefined ? null : Math.round(avg * 10) / 10,
      grades,
      // Additive fields — `total_views` keeps its original meaning (detail-page
      // visits, browser-day deduplicated) so no existing consumer changes.
      // Traffic is reported separately from the platform counters on purpose:
      // page views never feed a score or a rank (SSOT neutrality).
      traffic: browse
        ? {
            detail_visits: views?.total_views ?? 0,
            detail_domains: views?.detail_domains ?? 0,
            browse_visits: browse.browse_visits,
            browse_views: browse.browse_views,
            since: browse.since,
          }
        : null,
      // `null` means the counter is unavailable — never a fabricated zero, so
      // the homepage build hides the block instead of publishing "0 scans".
      platform: platform ?? null,
    });
  });

  // GET /api/v1/categories — category tree with per-category site counts
  app.get('/api/v1/categories', async (c) => {
    const db = dbOf(c, overrides);
    /** Category rows as the main query returns them: `count` is not selected
     * here — it is joined in from the GROUP BY below (see CategoryRow). */
    interface CategoryMetaRow extends Row {
      id: number;
      slug: string | null;
      name_en: string | null;
      name_zh: string | null;
      parent: number | null;
    }
    // Two cheap scans instead of one correlated subquery per category: each
    // of those passes re-walked the whole `sites` table (N × sites row reads
    // per request — the second-largest D1 read source after the platform
    // COUNT). The GROUP BY keeps the original three-valued logic intact:
    // `grade != 'Pending'` excludes NULL grades in both shapes, and a NULL
    // cid (site with neither category) matches no category id, so it is
    // dropped here exactly as the correlated `= c.id` dropped it. Sites whose
    // cid points at no surviving category row join to nothing and are dropped
    // the same way; a category without sites gets count 0 below.
    const rows = await db
      .prepare(
        `SELECT c.id, c.slug, c.name_en, c.name_zh, c.parent
         FROM categories c ORDER BY c.id`,
      )
      .all<CategoryMetaRow>();
    const counts = new Map<number, number>();
    for (const hit of await db
      .prepare(
        `SELECT COALESCE(category_override, category_id) AS cid, COUNT(*) AS n
         FROM sites WHERE status = 'active' AND grade != 'Pending' GROUP BY cid`,
      )
      .all<{ cid: number | null; n: number }>()) {
      if (hit.cid !== null) counts.set(hit.cid, hit.n);
    }

    interface CategoryNode {
      slug: string | null;
      name_en: string | null;
      name_zh: string | null;
      count: number;
      children: CategoryNode[];
    }
    const byId = new Map<number, CategoryNode>();
    const roots: CategoryNode[] = [];
    for (const row of rows) {
      byId.set(row.id, {
        slug: row.slug,
        name_en: row.name_en,
        name_zh: row.name_zh,
        count: counts.get(row.id) ?? 0,
        children: [],
      });
    }
    for (const row of rows) {
      const node = byId.get(row.id);
      if (!node) continue;
      const parent = row.parent !== null ? byId.get(row.parent) : undefined;
      (parent ?? { children: roots }).children.push(node);
    }
    return c.json({ categories: roots });
  });

  // GET /api/v1/category-overrides — public editorial labels, without operator data.
  app.get('/api/v1/category-overrides', async (c) => {
    c.header('Cache-Control', 'no-store');
    const rows = await dbOf(c, overrides).prepare(`SELECT s.domain AS domain, cat.slug AS slug FROM sites s
      JOIN categories cat ON cat.id = s.category_override
      WHERE s.category_override IS NOT NULL ORDER BY s.domain`)
      .all<{ domain: string; slug: string }>();
    return c.json(Object.fromEntries(rows.map((row) => [row.domain, row.slug] as const)));
  });

  // GET /api/v1/title-overrides — the manual site titles, without operator
  // data. Same contract as /api/v1/category-overrides: a flat map of the
  // sites an operator labelled by hand, so the site build can publish the
  // same title the API, the badge and the MCP answer with (the static pages
  // are built from the data repo's snapshots and cannot read D1).
  app.get('/api/v1/title-overrides', async (c) => {
    c.header('Cache-Control', 'no-store');
    const rows = await dbOf(c, overrides)
      .prepare(`SELECT s.domain AS domain, s.title_override AS title FROM sites s
        WHERE s.title_override IS NOT NULL AND trim(s.title_override) <> '' ORDER BY s.domain`)
      .all<{ domain: string; title: string }>();
    return c.json(Object.fromEntries(rows.map((row) => [row.domain, row.title] as const)));
  });

  // GET /api/v1/charity — the public charity settings (SSOT item 18, domain F).
  // The operator-editable beneficiary list and the two receiving addresses are
  // public by nature: the M10 charity page renders exactly this payload, and
  // the address fingerprint published here is what a reader can verify against
  // the audit trail.
  app.get('/api/v1/charity', async (c) => {
    const db = dbOf(c, overrides);
    const charity = await readPublicCharity(db);
    return c.json(charity);
  });

  // GET /api/v1/leaderboard?category= — top N by pure AFR score DESC.
  // Natural ranking must never mix in ads (any commercial factor may
  // not change the ordering); paid placements live only in /api/v1/ads.
  app.get('/api/v1/leaderboard', async (c) => {
    const db = dbOf(c, overrides);
    const category = c.req.query('category') ?? '';
    const requested = Number.parseInt(c.req.query('limit') ?? '', 10);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 50) : LEADERBOARD_SIZE;

    // Natural ranking: pure AFR score DESC over RATABLE sites only (Pending
    // carries no comparable score) — ads never mix in.
    const where: string[] = ["s.status = 'active'", "s.grade != 'Pending'", 's.score_total IS NOT NULL'];
    const params: SqlParam[] = [];
    if (category) {
      where.push('c.slug = ?');
      params.push(category);
    }
    const rows = await db
      .prepare(
        `SELECT s.*, c.slug AS category_slug, COALESCE(s.title_override, s.title) AS effective_title
         FROM sites s
         LEFT JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id)
         WHERE ${where.join(' AND ')}
         ORDER BY s.score_total DESC, s.domain ASC LIMIT ?`,
      )
      .all<SiteRow>(...params, limit);

    return c.json({
      category: category || null,
      items: rows.map((row, index) => ({
        rank: index + 1,
        domain: row.domain,
        title: row.effective_title ?? row.title ?? null,
        grade: row.grade ?? null,
        score: row.score_total ?? null,
        category: row.category_slug ?? null,
        strategy_tag: row.strategy_tag ?? null,
      })),
    });
  });

  // GET /api/v1/method — machine-readable AFR schema (spec §14-D shape).
  // Weights come from LAYER_MAX and thresholds from GRADE_THRESHOLDS
  // (packages/shared) so the API can never drift from the scoring engine.
  app.get('/api/v1/method', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    const layers = AFR_LAYERS.map((layer) => ({
      id: layer.id,
      name: layer.name,
      weight: LAYER_MAX[layer.id],
      checks: layer.checks,
    }));
    const { grades, ...scoring } = AFR_METHOD;
    // The published release note, when an operator has written one. A request
    // without a database (a pure contract check) simply carries none.
    let release = null;
    try {
      release = await readScoringRelease(dbOf(c, overrides), scoring.engineVersion);
    } catch {
      release = null;
    }
    // Keep the legacy shape for existing clients. Only scoring describes executed rules.
    return c.json({ standard: 'AFR', version: AFR_VERSION, layers, grades, legacyLayersDeprecated: true, scoring, release });
  });

  // -------------------------------------------------------------------------
  // MCP — Model Context Protocol endpoint (stateless JSON-RPC 2.0 over HTTP)
  // -------------------------------------------------------------------------

  // Open CORS for the MCP endpoint too (browser-based assistants and MCP
  // playgrounds preflight POST /mcp), same policy as /api/v1/*.
  app.use('/mcp', cors({ origin: '*' }));

  // POST /mcp — one JSON-RPC 2.0 message per request. No SSE streams and no
  // session state; the transport is documented in the initialize instructions.
  app.post('/mcp', async (c) => {
    const db = dbOf(c, overrides);
    // 60 requests per IP per minute (KV-backed when bound, in-memory otherwise)
    const limiter = mcpLimiterOf(c, overrides);
    const decision = await limiter.consume(clientIp(c));
    if (!decision.allowed) {
      const retryAfter = limiter.retryAfter();
      // A refusal is traffic too: it is counted under its own label so the
      // daily counters show abuse attempts, never silently dropped.
      await recordMcpDay(db, { label: 'rate_limited', error: true });
      return c.json(
        { error: 'rate_limited', retryAfter },
        429,
        { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' },
      );
    }
    const rawBody = await c.req.text();
    const outcome = await handleMcpRequest({ db, rawBody });
    // Label from the raw body (the parser inside handleMcpRequest does not
    // expose it); the sanitizer folds anything unrecognised into `*_other`.
    let label = 'invalid';
    try {
      label = mcpDayLabel(JSON.parse(rawBody));
    } catch {
      label = 'invalid';
    }
    await recordMcpDay(db, { label, error: mcpDayIsError(outcome) });
    if (outcome.status === 202) {
      return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } });
    }
    return c.json(outcome.body, outcome.status, { 'cache-control': 'no-store' });
  });

  // Every other method on /mcp → 405. MCP clients probe GET /mcp; this server
  // offers no SSE stream, so GET cannot carry a session either.
  app.on(['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH'], '/mcp', (c) =>
    c.json(
      {
        error: 'method_not_allowed',
        allow: 'POST',
        message: 'MCP transport is stateless JSON-RPC 2.0 over HTTP: POST a JSON-RPC message to /mcp.',
      },
      405,
      { Allow: 'POST', 'Cache-Control': 'no-store' },
    ),
  );

  // -------------------------------------------------------------------------
  // Badge
  // -------------------------------------------------------------------------

  // Legacy landing paths: the static badge guide now lives at /badges/ (the
  // badge/* route pattern only allows wildcards at the path end, so /badge/
  // cannot be routed to the site worker). Forward permanently (308) instead
  // of the previous 404.
  app.get('/badge', (c) => c.redirect('/badges/', 308));
  app.get('/badge/', (c) => c.redirect('/badges/', 308));

  // GET /badge/:domain.svg — ring + grade letter + score + label; 1h HTTP cache.
  // Unknown domains get a neutral gray "—" badge (not a 404): the badge itself
  // is the anti-forgery surface, click-through to the detail page verifies it.
  app.get('/badge/:domain', async (c) => {
    let param = c.req.param('domain');
    try {
      param = decodeURIComponent(param);
    } catch {
      // keep raw param when it is not valid percent-encoding
    }
    if (!param.toLowerCase().endsWith('.svg')) return c.notFound();
    const bare = param.slice(0, -4);
    const domain = normalizeDomain(bare);

    let svg: string;
    if (!domain) {
      svg = badgeSvg({ domain: bare, grade: null, score: null });
    } else {
      const db = dbOf(c, overrides);
      const site = await db
        .prepare('SELECT grade, score_total FROM sites WHERE domain = ?')
        .get<{ grade: string | null; score_total: number | null }>(domain);
      svg = badgeSvg({ domain, grade: site?.grade ?? null, score: site?.score_total ?? null });
      // Referrer statistics for the monitoring board (domain D). The counter
      // write never delays the badge: it runs behind the response. Only a
      // listed site counts — an unknown domain gets the neutral badge and
      // must not be able to grow the counter table — and only an edge-cache
      // miss is counted, so the number indicates the embedding sites rather
      // than being an exact hit count.
      const host = site
        ? referrerHost(c.req.header('referer') ?? c.req.header('referrer') ?? '')
        : null;
      if (host) {
        const counted = recordBadgeReferrer(db, host).catch(() => {});
        try {
          c.executionCtx.waitUntil(counted);
        } catch {
          // No ExecutionContext in this runtime: await so the write is not lost.
          void counted;
        }
      }
    }
    return new Response(svg, {
      headers: {
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  });

  // -------------------------------------------------------------------------
  // Submissions (POST /api/v1/submissions {domain, note?}, 5/IP/day)
  // Fully automatic inclusion: registered domains only (subdomains are
  // rejected — the directory lists one site per registered domain), already
  // listed → 'exists', already queued → idempotent 'queued', and every new
  // entry soft-dispatches the scan queue so listing does not wait for the
  // daily 02:00 UTC cron. etaSeconds covers scan + rebuild/publish.
  // -------------------------------------------------------------------------

  app.post('/api/v1/submissions', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; note?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const normalized = normalizeDomain(payload.domain);
    if (!normalized) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const domain = registrableDomain(normalized);
    if (!domain) {
      return c.json(
        {
          error: 'subdomain_not_allowed',
          message: 'only registered domains are accepted (example.com), not subdomains',
        },
        400,
      );
    }
    if (payload.note !== undefined && payload.note !== null && typeof payload.note !== 'string') {
      return c.json({ error: 'invalid_note', message: 'note must be a string' }, 400);
    }

    // Human check (Turnstile). It runs after the payload validation (a
    // malformed request must not spend a siteverify call) and before any
    // write, quota consumption or dispatch — a request without a valid
    // human-verification token changes nothing.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.submit,
      payload,
      targetDomain: domain,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);

    // Already listed → the submit page sends the visitor to the detail page
    // (the copy has always promised this; the endpoint now actually does it).
    const listed = await db
      .prepare('SELECT domain FROM sites WHERE domain = ?')
      .get<{ domain: string }>(domain);
    if (listed) return c.json({ ok: true, status: 'exists', domain });

    // Already waiting in the queue → idempotent no-op: no quota burned, no
    // duplicate row, no second dispatch.
    const queued = await db
      .prepare(
        `SELECT status FROM submissions WHERE domain = ? AND status IN ('queued', 'pending', 'scanning')
         ORDER BY id DESC LIMIT 1`,
      )
      .get<{ status: string }>(domain);
    if (queued) {
      return c.json({ ok: true, status: 'queued', domain, etaSeconds: SUBMIT_ETA_SECONDS });
    }

    // Rate limit: 5/IP/day via KV counter (in-memory fallback when KV is absent)
    const limiter = limiterOf(c, overrides);
    const decision = await limiter.consume(clientIp(c));
    if (!decision.allowed) {
      return c.json({ error: 'rate_limited', limit: SUBMISSION_LIMIT, remaining: 0 }, 429);
    }

    const note = typeof payload.note === 'string' ? payload.note.slice(0, 500) : null;
    const inserted = await db
      .prepare(
        `INSERT INTO submissions (domain, submitter_note, source, status, created_at)
         VALUES (?, ?, 'public', 'queued', ?)`,
      )
      .run(domain, note, new Date().toISOString());

    // Soft dispatch (same helper as search-scan/rescan): a missing or failed
    // token never fails the request — the daily cron drains the queue anyway.
    const dispatch = await scheduleScanDispatch(
      c,
      c.env?.GITHUB_DISPATCH_TOKEN,
      overrides.fetchImpl ?? fetch,
    );

    return c.json(
      {
        ok: true,
        id: inserted.lastInsertRowid,
        domain,
        status: 'queued',
        etaSeconds: SUBMIT_ETA_SECONDS,
        dispatch,
      },
      201,
    );
  });

  // -------------------------------------------------------------------------
  // On-demand scan requests — search-then-collect flow
  // -------------------------------------------------------------------------

  // POST /api/v1/search-scan {domain} — request an on-demand scan.
  // Order: registered-domain check → already-listed → already-queued → rate limits → insert → dispatch.
  app.post('/api/v1/search-scan', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const normalized = normalizeDomain(payload.domain);
    if (!normalized) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    // Same rule as the submit endpoint: one listing per registered domain.
    const domain = registrableDomain(normalized);
    if (!domain) {
      return c.json(
        {
          error: 'subdomain_not_allowed',
          message: 'only registered domains are accepted (example.com), not subdomains',
        },
        400,
      );
    }

    // Human check (Turnstile) — an on-demand scan is the most expensive
    // public action, so it is gated before any quota is consumed.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.searchScan,
      payload,
      targetDomain: domain,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);

    // Already listed → nothing to scan (and no quota burned).
    const site = await db.prepare('SELECT domain FROM sites WHERE domain = ?').get<{ domain: string }>(domain);
    if (site) return c.json({ status: 'exists', domain });

    // Already waiting in the queue from any source → idempotent no-op.
    const queued = await db
      .prepare(
        `SELECT status FROM submissions WHERE domain = ? AND status IN ('queued', 'pending', 'scanning')
         ORDER BY id DESC LIMIT 1`,
      )
      .get<{ status: string }>(domain);
    if (queued) return c.json({ status: 'queued', domain, etaSeconds: SCAN_ETA_SECONDS });

    // Rate limits: per-IP 10/day, per-domain 1/day, global 50/day. All three
    // tiers are pre-checked before any is consumed, so a rejected request
    // never burns quota on another tier.
    const limits = scanLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [clientIp(c), limits.ip],
      [domain, limits.domain],
      ['global', limits.global],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const retryAfter = limiter.retryAfter();
        return c.json(
          { error: 'rate_limited', retryAfter },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }
    for (const [key, limiter] of tiers) await limiter.consume(key);

    await db
      .prepare(
        `INSERT INTO submissions (domain, submitter_note, source, status, created_at)
         VALUES (?, NULL, 'on_demand', 'queued', ?)`,
      )
      .run(domain, new Date().toISOString());

    // Soft dispatch: missing/failed token → 200 with dispatch:'deferred'.
    const dispatch = await scheduleScanDispatch(
      c,
      c.env?.GITHUB_DISPATCH_TOKEN,
      overrides.fetchImpl ?? fetch,
    );
    return c.json({ status: 'queued', domain, etaSeconds: SCAN_ETA_SECONDS, dispatch });
  });

  // GET /api/v1/queue — highest priority first, then oldest first (up to 50),
  // public read. An active-Pro owner's rescan inserts with priority 1, so it
  // is drained by the next run even behind a full backlog.
  app.get('/api/v1/queue', async (c) => {
    const db = dbOf(c, overrides);
    const rows = await db
      .prepare(
        `SELECT domain, submitter_note, source, created_at FROM submissions
         WHERE status IN ('queued', 'pending', 'scanning')
         ORDER BY priority DESC, created_at ASC, id ASC LIMIT ?`,
      )
      .all<SubmissionRow>(QUEUE_LIST_LIMIT);
    return c.json({
      items: rows.map((row) => ({
        domain: row.domain,
        source: row.source,
        note: row.submitter_note ?? null,
        createdAt: row.created_at,
      })),
    });
  });

  // POST /api/v1/queue/:domain/done — GitHub Actions reports a finished scan.
  // Auth: X-Queue-Token must equal the QUEUE_TOKEN secret (501 when unset).
  app.post('/api/v1/queue/:domain/done', async (c) => {
    const queueToken = c.env?.QUEUE_TOKEN;
    if (!queueToken) {
      return c.json({ error: 'not_configured', message: 'QUEUE_TOKEN secret is not set' }, 501);
    }
    if (c.req.header('x-queue-token') !== queueToken) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    const domain = normalizeDomain(c.req.param('domain'));
    if (!domain) return c.json({ error: 'invalid_domain' }, 400);

    const db = dbOf(c, overrides);
    const now = new Date().toISOString();
    let changes = 0;
    try {
      ({ changes } = await db
        .prepare(
          `UPDATE submissions SET status = 'scanned', done_at = ?
           WHERE domain = ? AND status IN ('queued', 'pending', 'scanning')`,
        )
        .run(now, domain));
    } catch {
      // Deployed D1 may predate the done_at column (schema.sql only creates
      // missing tables) — fall back to marking the status alone.
      ({ changes } = await db
        .prepare(
          `UPDATE submissions SET status = 'scanned'
           WHERE domain = ? AND status IN ('queued', 'pending', 'scanning')`,
        )
        .run(domain));
    }
    if (changes === 0) {
      // Double-check by read-back: the update may have applied even when the
      // driver reports 0 changes (D1 meta shape differences).
      const row = await db
        .prepare('SELECT status FROM submissions WHERE domain = ?')
        .get<{ status: string }>(domain);
      if (!row || row.status !== 'scanned') {
        return c.json({ error: 'not_queued', domain }, 404);
      }
    }
    return c.json({ ok: true, domain, status: 'scanned' });
  });

  // -------------------------------------------------------------------------
  // Ads
  // -------------------------------------------------------------------------

  // POST /api/v1/_internal/sync — run one page of the D1 sync immediately.
  // Release caller supplies an immutable data commit and pages by offset.
  // Monitoring trace (coverage gap ❌5), same truth table as board-poll:
  // a failure always records, a clean run records at most a 6 h heartbeat
  // (fresh prior ok → skip), recovery from failed → ok records immediately.
  // detail carries fixed codes only (offset=/errors=/error=<Error name>) —
  // never raw error text — and a failed monitoring write never changes the
  // response. Validation rejects (401/400) run no sync → no trace.
  app.post('/api/v1/_internal/sync', async (c) => {
    const token = c.env?.QUEUE_TOKEN;
    if (!token || c.req.header('x-queue-token') !== token) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    let body: { date?: string; offset?: number; limit?: number; dataSha?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    if (typeof body?.dataSha !== 'string' || !DATA_COMMIT_RE.test(body.dataSha)) {
      return c.json({ error: 'invalid_data_sha' }, 400);
    }
    if (typeof body.date !== 'string' || !/^\d{4}\/\d{2}\/\d{2}$/.test(body.date)) {
      return c.json({ error: 'invalid_date', message: 'date must be YYYY/MM/DD' }, 400);
    }
    if ((body.offset !== undefined && (!Number.isSafeInteger(body.offset) || body.offset < 0)) ||
        (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || body.limit < 1))) {
      return c.json({ error: 'invalid_pagination' }, 400);
    }
    // The run starts here: validation passed, so whatever happens next is a
    // real sync run and must leave a trace (either the record/heartbeat
    // below or the failure record in the catch).
    const startedAt = new Date().toISOString();
    // Last row of ANY status decides the action (board-poll truth table,
    // read through idx_ops_cron_runs_job). A broken monitoring table must
    // not block the sync: a read failure → treat as "no prior row" (the
    // write itself is swallowed separately).
    let last: { status: string; finished_at: string } | undefined;
    try {
      last = await dbOf(c, overrides)
        .prepare(`SELECT status, finished_at FROM ops_cron_runs WHERE job = 'd1-sync'
                  ORDER BY finished_at DESC LIMIT 1`)
        .get<{ status: string; finished_at: string }>();
    } catch {
      last = undefined;
    }
    try {
      const result = await runDailySync(
        {
          db: dbOf(c, overrides),
          fetchImpl: githubAuthedFetch(c.env.GITHUB_DISPATCH_TOKEN, overrides.fetchImpl ?? fetch),
        },
        { date: body.date, offset: body.offset, limit: body.limit, dataSha: body.dataSha },
      );
      if (!result) throw new Error('requested sync date did not run');
      // Owner notifications run after a successful sync: the sync may have
      // moved the grade of a site and the owner wants to know. The event is
      // recorded here (cheap, local); the mail itself is delivered off the
      // request path so a rebuild's paging calls stay fast.
      const db = dbOf(c, overrides);
      // A completed, clean pass also reconciles the directory with the
      // published retirement list: additions/removals are recorded here
      // (cheap, local) and delivered by the drain below — the same
      // invocation. A page with errors is not a completed pass: it may
      // have seen half a day, and the daily cron reconciles anyway.
      if (result.nextOffset === null && result.errors.length === 0) {
        const retirementMap = await fetchRetirementMap(
          c.env.PUBLIC_SITE_URL ?? '',
          overrides.fetchImpl ?? fetch,
        );
        const reconcile = await reconcileDirectoryPresence(db, retirementMap);
        if (reconcile.ok && (reconcile.delisted || reconcile.relisted)) {
          console.log(
            `directory reconcile: ${reconcile.delisted} retired, ${reconcile.relisted} re-listed, ${reconcile.enqueued} events`,
          );
        }
      }
      await enqueueOwnerNotifications(db, c.env);
      scheduleOwnerNotificationDrain(c, db, c.env, overrides.fetchImpl ?? fetch);
      // Record before responding: any page with errors (errors > 0) is a
      // failure and always records; a clean page records only when the
      // truth table says so (first heartbeat, recovery, or 6 h heartbeat).
      // detail is a fixed code — the raw per-file messages never reach
      // the monitoring board.
      const action = boardPollRecordAction(last, { failed: result.errors.length }, Date.now());
      if (action !== 'skip') {
        const detail = result.errors.length === 0
          ? `offset=${body.offset ?? 0}`
          : `offset=${body.offset ?? 0} errors=${result.errors.length}`;
        await recordCronRun(db, {
          job: 'd1-sync',
          status: action === 'record-failed' ? 'failed' : 'ok',
          detail,
          startedAt,
        }).catch(() => {});
      }
      return c.json({
        ok: result.errors.length === 0,
        date: result.date,
        dataSha: body.dataSha,
        offset: body.offset ?? 0,
        listed: result.listed,
        skipped: result.skipped,
        sites: result.sitesUpserted,
        scans: result.scansUpserted,
        evidenceWrites: result.evidenceRows,
        nextOffset: result.nextOffset,
        errors: result.errors.length,
        firstError: result.errors[0] ?? null,
        failedPaths: result.errors.map((error) => error.path),
      });
    } catch (err) {
      // The run threw: always leave a trace — no 6 h de-dup, a dead sync
      // must never read as "did not run". Only the fixed Error name goes
      // to the board; the raw message stays in the console (and in the
      // response body, which the caller already sees).
      console.error('internal sync failed:', err);
      try {
        // name can be assigned to anything by JS, so only a fixed whitelist of
        // standard error names reaches the board; everything else reads Unknown.
        const ALLOWED_ERROR_NAMES = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
          'DataError', 'AbortError', 'QuotaExceededError'];
        const code = err instanceof Error && ALLOWED_ERROR_NAMES.includes(err.name) ? err.name : 'Unknown';
        await recordCronRun(dbOf(c, overrides), {
          job: 'd1-sync',
          status: 'failed',
          detail: `error=${code}`,
          startedAt,
        });
      } catch {
        // The monitoring write itself failed (e.g. quota): never rethrow —
        // a lost monitor row must not change the endpoint's response.
      }
      return c.json(
        { error: 'sync_failed', message: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // POST /api/v1/ops/cron-report — a scheduled job reports its outcome here.
  // The GitHub Actions pipelines (scan / sync-site / weekly-scan) and the
  // Worker's own daily cron call it, so the monitoring board can tell a job
  // that failed from a job that simply did not run (SSOT item 18, domain D).
  // Auth: the shared queue token, the same secret the scan runner uses.
  app.post('/api/v1/ops/cron-report', async (c) => {
    const token = c.env?.QUEUE_TOKEN;
    if (!token || c.req.header('x-queue-token') !== token) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    // A bounded body: the report is a handful of short fields.
    const declared = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > 4096) {
      return c.json({ error: 'payload_too_large' }, 413);
    }
    const raw = await c.req.text();
    if (raw.length > 4096) return c.json({ error: 'payload_too_large' }, 413);
    let body: {
      job?: unknown; status?: unknown; runId?: unknown;
      detail?: unknown; startedAt?: unknown; finishedAt?: unknown;
    };
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const job = typeof body?.job === 'string' ? body.job.trim() : '';
    const status = body?.status === 'ok' || body?.status === 'failed' || body?.status === 'skipped'
      ? body.status
      : null;
    // Only the pipelines may report their own job. The worker's own daily
    // run is recorded by the scheduler itself and cannot be faked from here.
    if (!REPORTABLE_JOBS.has(job) || !status) {
      return c.json({ error: 'invalid_report' }, 400);
    }
    const detail = typeof body?.detail === 'string' ? body.detail.slice(0, 500) : null;
    const runId = typeof body?.runId === 'string' ? body.runId.slice(0, 100) : null;
    const startedAt = typeof body?.startedAt === 'string' && Number.isFinite(Date.parse(body.startedAt))
      ? body.startedAt
      : undefined;
    const finishedAt = typeof body?.finishedAt === 'string' && Number.isFinite(Date.parse(body.finishedAt))
      ? body.finishedAt
      : undefined;
    try {
      await recordCronRun(dbOf(c, overrides), { job, status, detail, runId, startedAt, finishedAt });
    } catch (err) {
      console.error('cron report failed:', err);
      return c.json({ error: 'report_failed' }, 500);
    }
    // The pipelines report after their deploy, which is the first moment the
    // published retirement list carries this run's changes: the sync-endpoint
    // hook runs before the assets are live and the daily cron is a day
    // later. Reconcile here (idempotent, guarded updates) so a pushed
    // delisted.json flips on the same run that publishes it. A failure here
    // must never fail the report the monitoring board is waiting for.
    if (status === 'ok') {
      try {
        const retirementMap = await fetchRetirementMap(
          c.env?.PUBLIC_SITE_URL ?? '',
          overrides.fetchImpl ?? fetch,
        );
        const reconcile = await reconcileDirectoryPresence(dbOf(c, overrides), retirementMap);
        if (reconcile.ok && (reconcile.delisted || reconcile.relisted)) {
          console.log(
            `cron-report reconcile: ${reconcile.delisted} retired, ${reconcile.relisted} re-listed, ${reconcile.enqueued} events`,
          );
        }
      } catch (err) {
        console.error('cron-report reconcile failed:', err);
      }
    }
    return c.json({ ok: true });
  });

  // Ads are live data. A cached response must not keep a paused or expired placement visible.
  app.use('/api/v1/ads', adResponseHeaders);
  app.use('/api/v1/ads/*', adResponseHeaders);
  app.get('/api/v1/ads', async (c) => {
    const items = await listActiveAds(dbOf(c, overrides), { slot: c.req.query('slot'), key: c.req.query('key') });
    return c.json({ items });
  });
  app.get('/api/v1/ads/offers', async (c) => {
    const sales = await readSalesSwitch(dbOf(c, overrides), 'ads_sales_open', c.env?.ADS_SALES_OPEN !== 'true');
    const salesOpen = sales.open
      && !!c.env?.AIPAY_API_KEY?.trim() && !!c.env.AIPAY_WEBHOOK_SECRET?.trim();
    return c.json({ salesOpen, items: salesOpen ? await readAdOffers(dbOf(c, overrides)) : [] });
  });
  app.post('/api/v1/ads/apply', async (c, next) => {
    const sales = await readSalesSwitch(dbOf(c, overrides), 'ads_sales_open', c.env?.ADS_SALES_OPEN !== 'true');
    if (!sales.open) return c.json({ error: 'ads_sales_closed' }, 403);
    if (!c.env.AIPAY_API_KEY?.trim() || !c.env.AIPAY_WEBHOOK_SECRET?.trim()) {
      return c.json({ error: 'billing_not_configured' }, 503);
    }
    return next();
  }, smallBody, async (c) => {
    const input = await c.req.json<unknown>().catch(() => null);
    // Per-site daily budget: only an attempt that proves domain ownership
    // spends it, so an outsider cannot exhaust someone else's allowance.
    const raw = input && typeof input === 'object' && !Array.isArray(input)
      ? (input as { domain?: unknown }).domain : undefined;
    const requested = typeof raw === 'string' ? normalizeDomain(raw) : null;
    if (requested && await ownerOwnsDomain(dbOf(c, overrides), requested, bearerToken(c))) {
      const limiter = adApplyLimitOf(c);
      const key = directoryDomain(requested);
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', scope: 'domain', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
      await limiter.consume(key);
    }
    const result = await createAdOrder(dbOf(c, overrides), {
      input, manageToken: bearerToken(c),
      env: c.env, fetchImpl: overrides.fetchImpl ?? fetch,
    });
    if (result.ok) {
      // Owner trail (P2-25), best effort: the order is committed inside the
      // domain module. The slot is echoed from the validated request (the
      // AdOrder projection does not carry it).
      const requestedSlot = input && typeof input === 'object' && !Array.isArray(input)
        ? (input as { slot?: unknown }).slot : undefined;
      await recordOwnerOps(dbOf(c, overrides), {
        action: 'order.ads',
        subject: result.order.domain,
        target: `site:${result.order.domain}`,
        payload: {
          domain: result.order.domain,
          ...(typeof requestedSlot === 'string' ? { slot: requestedSlot } : {}),
          amount: result.order.amount,
          orderId: result.order.orderId,
        },
      });
    }
    return result.ok ? c.json({ order: result.order }, result.status) : c.json({ error: result.error }, result.status);
  });
  app.get('/api/v1/ads/orders/:orderId', async (c) => {
    const result = await readAdOrder(dbOf(c, overrides), c.req.param('orderId'), bearerToken(c));
    return result.ok ? c.json({ order: result.order }) : c.json({ error: result.error }, result.status);
  });
  // The advertiser's own list: one domain, newest first, same token rule as
  // the single-order read (hashed manage token vs. the verified mailbox).
  app.get('/api/v1/ads/orders', async (c) => {
    const result = await readAdOrders(dbOf(c, overrides), c.req.query('domain') ?? '', bearerToken(c));
    return result.ok ? c.json({ orders: result.orders }) : c.json({ error: result.error }, result.status);
  });
  app.post('/api/v1/ads/event', smallBody, async (c) => {
    const input = await c.req.json<{ id?: unknown } | null>().catch(() => null);
    const id = input?.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return c.json({ error: 'invalid_ad' }, 400);
    await trackAdImpression(dbOf(c, overrides), id);
    return c.body(null, 204);
  });
  app.get('/api/v1/ads/go', async (c) => {
    // Only the approved placement supplies the destination. No caller URL is accepted.
    const id = c.req.query('id') ?? '';
    const target = /^[1-9]\d{0,15}$/.test(id) ? await clickAd(dbOf(c, overrides), Number(id)) : null;
    return target ? c.redirect(target, 302) : c.json({ error: 'not_found' }, 404);
  });
  app.get('/api/v1/ads/report', (c) => handleAdReport(c.req.raw, () => dbOf(c, overrides)));
  app.post('/api/v1/ads/report', smallBody, (c) => handleAdReport(c.req.raw, () => dbOf(c, overrides)));

  // -------------------------------------------------------------------------
  // Torch Boost (public boosts) and the owner promo cards — the two paid
  // boards. Both read like ads: live JSON, no-store, never any score write.
  // -------------------------------------------------------------------------
  const liveJsonHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  };
  const torchSalesOpen = async (env: WorkerEnv | undefined, database: Db): Promise<boolean> =>
    (await readSalesSwitch(database, 'paid_sales_open', env?.PAID_SALES_OPEN !== 'true')).open
      && !!env?.AIPAY_CHARITY_API_KEY?.trim();

  app.use('/api/v1/torch/*', liveJsonHeaders);
  app.use('/api/v1/promos', liveJsonHeaders);
  app.use('/api/v1/promo/*', liveJsonHeaders);
  app.use('/api/v1/charity/ledger', liveJsonHeaders);

  app.post('/api/v1/torch/order', smallBody, async (c) => {
    const input = await c.req.json<unknown>().catch(() => null);
    const result = await createTorchOrder(dbOf(c, overrides), {
      input,
      env: c.env,
      fetchImpl: overrides.fetchImpl ?? fetch,
    });
    if (result.ok) {
      // Owner trail (P2-25), best effort: the order row is already committed
      // inside the domain module, so a trail failure must never fail a paid
      // order. The torch order carries no domain field — it comes from the
      // validated input, which is the same value the order was written with.
      const rawDomain = input && typeof input === 'object' && !Array.isArray(input)
        ? (input as { domain?: unknown }).domain : undefined;
      const domain = typeof rawDomain === 'string' ? normalizeDomain(rawDomain) : null;
      if (domain) {
        await recordOwnerOps(dbOf(c, overrides), {
          action: 'order.torch',
          subject: domain,
          target: `site:${domain}`,
          payload: { domain, amount: result.order.amount, orderId: result.order.orderId },
        });
      }
    }
    return result.ok ? c.json({ ...result.order }, result.status) : c.json({ error: result.error }, result.status);
  });
  app.get('/api/v1/torch/status', async (c) => {
    const result = await readTorchStatus(dbOf(c, overrides), {
      order: c.req.query('order'), code: c.req.query('code'),
    });
    return result.ok ? c.json(result.value, 200) : c.json({ error: result.error }, result.status);
  });
  app.get('/api/v1/torch/leaderboard', async (c) => {
    const page = Number(c.req.query('page') ?? '1');
    const board = await readTorchLeaderboard(dbOf(c, overrides), {
      tab: c.req.query('tab'),
      page: Number.isSafeInteger(page) ? page : 1,
      salesOpen: await torchSalesOpen(c.env, dbOf(c, overrides)),
    });
    return board ? c.json(board) : c.json({ error: 'invalid_tab' }, 400);
  });
  app.get('/api/v1/torch/detail', async (c) => {
    const detail = await readTorchDetail(dbOf(c, overrides), {
      domain: c.req.query('domain'),
      salesOpen: await torchSalesOpen(c.env, dbOf(c, overrides)),
    });
    return detail ? c.json(detail) : c.json({ error: 'invalid_domain' }, 400);
  });

  app.get('/api/v1/promos', async (c) => {
    const promo = await readActivePromo(dbOf(c, overrides), c.req.query('domain'));
    return c.json({ promo });
  });
  app.post('/api/v1/promo/apply', async (c, next) => {
    const sales = await readSalesSwitch(dbOf(c, overrides), 'paid_sales_open', c.env?.PAID_SALES_OPEN !== 'true');
    if (!sales.open) return c.json({ error: 'promo_sales_closed' }, 403);
    if (!c.env.AIPAY_PROMO_API_KEY?.trim()) return c.json({ error: 'billing_not_configured' }, 503);
    return next();
  }, smallBody, async (c) => {
    const result = await createPromoOrder(dbOf(c, overrides), {
      input: await c.req.json<unknown>().catch(() => null),
      manageToken: bearerToken(c),
      env: c.env,
      fetchImpl: overrides.fetchImpl ?? fetch,
    });
    if (result.ok) {
      // Owner trail (P2-25), best effort — same reasoning as torch/ads: the
      // order is committed inside the domain module before this runs.
      await recordOwnerOps(dbOf(c, overrides), {
        action: 'order.promo',
        subject: result.order.domain,
        target: `site:${result.order.domain}`,
        payload: {
          domain: result.order.domain,
          tier: result.order.tier,
          amount: result.order.amount,
          orderId: result.order.orderId,
        },
      });
    }
    return result.ok ? c.json(result.order, result.status) : c.json({ error: result.error }, result.status);
  });
  app.get('/api/v1/promo/orders/:orderId', async (c) => {
    const result = await readPromoOrder(dbOf(c, overrides), c.req.param('orderId'), bearerToken(c));
    return result.ok ? c.json(result.order) : c.json({ error: result.error }, result.status);
  });

  app.get('/api/v1/charity/ledger', async (c) => {
    return c.json(await readCharityLedger(dbOf(c, overrides)));
  });

  // -------------------------------------------------------------------------
  // Rescan requests, domain verification, owner claims, view counter
  // -------------------------------------------------------------------------

  // POST /api/v1/rescan {domain} — ask for a fresh scan of a listed site.
  // The per-domain tier is the same limiter search-scan consumes, so a search
  // trigger and a rescan together can never exceed one request per domain per
  // UTC day. Order: validate → known site → rate limit → queue → dispatch.
  app.post('/api/v1/rescan', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }

    const db = dbOf(c, overrides);
    const site = await db
      .prepare('SELECT domain FROM sites WHERE domain = ?')
      .get<{ domain: string }>(domain);
    if (!site) return c.json({ error: 'unknown_domain' }, 404);

    // Pro priority path: the management token of THIS domain plus an active
    // term. The token only ever unlocks the caller's own site, so the
    // exemption cannot be pointed at somebody else's domain; the IP-day
    // budget below still bounds the caller. priority 1 makes the entry drain
    // first (GET /api/v1/queue orders by it).
    let priority = 0;
    let ownerVerified = false;
    const manageToken = bearerToken(c);
    if (manageToken?.trim()) {
      const tokenHash = await hashToken(manageToken.trim());
      const mailbox = await db
        .prepare(
          'SELECT domain FROM owner_emails WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL',
        )
        .get<{ domain: string }>(domain, tokenHash);
      if (mailbox) {
        ownerVerified = true;
        if ((await computeProEntitlement(db, domain)).active) priority = 1;
      }
    }

    const limits = scanLimitsOf(c, overrides);
    // Anti-abuse tiers — every tier is pre-checked before any is consumed, so a
    // rejected request never burns quota elsewhere, and all checks run before
    // the queue insert and the GitHub dispatch below:
    //   device — one re-scan per caller per 30 minutes (a per-domain rule alone
    //            would let a single caller hammer unlimited distinct sites),
    //   ip     — RESCAN_IP_LIMIT per IP per UTC day,
    //   global — RESCAN_GLOBAL_LIMIT per UTC day in its own bucket, so rescans
    //            never crowd out search-triggered scans,
    //   domain — one per domain per 30-minute window (shared with search-scan).
    // The Pro path (priority 1) drops the device, global and domain tiers —
    // they exist to stop hammering, and the token plus the IP-day budget
    // already bound a verified owner to their own site. As everywhere else,
    // x-afr-agent-key exempts none of these tiers.
    const tiers: [string, RateLimiter, string][] =
      priority === 1
        ? [[clientIp(c), limits.rescanDailyIp, 'ip']]
        : [
            ['global', limits.rescanIp, 'device'],
            [clientIp(c), limits.rescanDailyIp, 'ip'],
            ['global', limits.rescanGlobal, 'global'],
            [domain, limits.domain, 'domain'],
          ];
    for (const [key, limiter, scope] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', scope, retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }
    for (const [key, limiter] of tiers) await limiter.consume(key);

    // Owner trail (P2-25): only a verified mailbox is an owner action — an
    // anonymous request already has its queue row and no owner to attribute.
    // Queue insert and trail row ride one batch: both land or neither.
    const queueWrite = {
      sql: `INSERT INTO submissions (domain, submitter_note, source, status, created_at, priority)
            VALUES (?, NULL, 'rescan', 'queued', ?, ?)`,
      params: [domain, new Date().toISOString(), priority] as SqlParam[],
    };
    const writes: { sql: string; params: SqlParam[] }[] = [queueWrite];
    if (ownerVerified) {
      writes.push(await ownerOpsStatement(
        { action: 'owner.rescan', subject: domain, target: `site:${domain}`, payload: { domain, priority } },
        { afterChange: true },
      ));
    }
    await db.batch(writes);

    // Soft dispatch (same helper as search-scan): a missing or failed token
    // never fails the request — the daily cron drains the queue anyway.
    await scheduleScanDispatch(c, c.env?.GITHUB_DISPATCH_TOKEN, overrides.fetchImpl ?? fetch);

    // Advertised cooldown for the requester; the limiter itself enforces the
    // shared per-UTC-day bucket.
    return c.json({
      status: 'queued',
      priority,
      etaSeconds: SCAN_ETA_SECONDS,
      nextAllowedAt: new Date(Date.now() + SCAN_DOMAIN_WINDOW_MS).toISOString(),
    });
  });

  // Diagnostic error shield: an uncaught handler error must surface its message
  // while we root-cause the rescan 500s (tightened to a generic body afterwards).
  app.onError((err, c) => {
    console.error('unhandled route error:', err);
    const msg = err instanceof Error ? err.message : String(err);
    if (/daily row write limit/i.test(msg)) {
      // Free-tier D1 write quota exhausted: a real, dated condition — surface
      // it as service-unavailable with a localized-friendly English notice
      // (the UI shows its own bilingual copy for this status).
      return c.json(
        { error: 'write_limit', message: 'Daily database write quota exhausted; it resets at 00:00 UTC.' },
        503,
      );
    }
    return c.json({ error: 'internal' }, 500);
  });

  // POST /api/v1/verify/start {domain} — mint an opaque verification token.
  // The token is returned directly in the response; sending it by email is
  // not wired up here. The requester publishes the token via one of the three
  // methods, then GET /api/v1/verify/check probes them.
  app.post('/api/v1/verify/start', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }

    // Limits: 3 starts per domain per day + VERIFY_IP_LIMIT (5) per IP per hour
    // (the hourly IP budget is shared with verify/check). Both tiers are
    // pre-checked before
    // either is consumed, so a rejected request never burns the other tier.
    const limits = verifyLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [domain, limits.dailyDomain],
      [clientIp(c), limits.hourlyIp],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }
    for (const [key, limiter] of tiers) await limiter.consume(key);

    const token = createVerifyToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + VERIFY_TOKEN_TTL_MS).toISOString();
    const db = dbOf(c, overrides);
    await db
      .prepare(
        'INSERT INTO verify_tokens (domain, token, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)',
      )
      .run(domain, token, now.toISOString(), expiresAt);

    return c.json({
      token,
      expiresAt,
      checkUrl: `/api/v1/verify/check?domain=${encodeURIComponent(domain)}`,
      methods: {
        file: { url: `https://${domain}/.well-known/afr-verify.txt`, content: token },
        dns: { type: 'TXT', name: domain, value: `afr-verify=${token}` },
        meta: { name: 'afr-verification', content: token },
      },
    });
  });

  // GET /api/v1/verify/check?domain= — probe file / DNS TXT / homepage meta in
  // parallel and verify on the first pass. Unreachable sites surface as failed
  // checks (verified:false), never as a 500.
  app.get('/api/v1/verify/check', async (c) => {
    const domain = normalizeDomain(c.req.query('domain') ?? '');
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }

    // VERIFY_IP_LIMIT (5) probes per IP per hour, shared with verify/start. Quota is spent even
    // when no token is pending, so the endpoint cannot be used for free spam.
    const limits = verifyLimitsOf(c, overrides);
    const ipDecision = await limits.hourlyIp.check(clientIp(c));
    if (!ipDecision.allowed) {
      const { retryAfter, nextAllowedAt } = retryPayload(limits.hourlyIp);
      return c.json(
        { error: 'rate_limited', retryAfter, nextAllowedAt },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }
    await limits.hourlyIp.consume(clientIp(c));

    const db = dbOf(c, overrides);
    const now = new Date().toISOString();
    const pending = await db
      .prepare(
        `SELECT token FROM verify_tokens
         WHERE domain = ? AND used_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get<{ token: string }>(domain, now);
    if (!pending) return c.json({ error: 'no_pending_verification' }, 400);

    const results = await probeAll(domain, pending.token, overrides.fetchImpl ?? fetch);
    const passed = results.find((result) => result.ok);
    if (passed) {
      const verifiedAt = new Date().toISOString();
      // Consume the token and grant in one transaction (D1 batch = atomic).
      // Both authorization writes re-check that *this* request consumed the
      // token — used_at equals this request's verifiedAt, the exact stamp
      // the consume statement just wrote — so a revoke that lands during
      // the probe (the unused row is deleted) makes the consume change 0
      // rows and gates both writes shut: the request can never authorize a
      // token the console revoked mid-flight. A token consumed earlier has
      // a different used_at millisecond and gates shut the same way.
      const changes = await db.batch([
        {
          sql: `UPDATE verify_tokens SET used_at = ? WHERE token = ? AND used_at IS NULL AND expires_at > ?`,
          params: [verifiedAt, pending.token, verifiedAt],
        },
        {
          sql: `INSERT INTO owners (domain, verify_method, verified_at)
             SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM verify_tokens WHERE token = ? AND used_at = ?)
             ON CONFLICT(domain) DO UPDATE SET
               verify_method = excluded.verify_method, verified_at = excluded.verified_at
             WHERE EXISTS (SELECT 1 FROM verify_tokens WHERE token = ? AND used_at = ?)`,
          params: [
            domain,
            ownerVerifyMethod(passed.method),
            verifiedAt,
            pending.token,
            verifiedAt,
            pending.token,
            verifiedAt,
          ],
        },
        {
          sql: `UPDATE sites SET verified = 1 WHERE domain = ?
             AND EXISTS (SELECT 1 FROM verify_tokens WHERE token = ? AND used_at = ?)`,
          params: [domain, pending.token, verifiedAt],
        },
      ]);
      // The consume changed nothing: the token was revoked (or already
      // spent) between the probe and here. Same answer as "no pending
      // token" above — and no owner/site write went through either.
      if (changes[0] === 0) return c.json({ error: 'no_pending_verification' }, 400);
      return c.json({ verified: true, method: passed.method });
    }
    return c.json({ verified: false, checks: results });
  });

  // POST /api/v1/claims {domain, statement} — requires the confirmed
  // mailbox management token of that exact domain. Rows land as pending.
  app.post('/api/v1/claims', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; statement?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    if (typeof payload.statement !== 'string') {
      return c.json({ error: 'invalid_statement', message: 'statement must be a string' }, 400);
    }
    const statement = payload.statement.trim();
    if (statement.length < 1) {
      return c.json({ error: 'invalid_statement', message: 'statement must not be empty' }, 400);
    }
    // Absolute ceiling so an absurd body never reaches the auth path. The
    // real limit (free vs Pro) is checked after the mailbox and the term
    // are known — an unauthenticated caller learns nothing about tiers.
    if (statement.length > CLAIM_STATEMENT_LIMIT_PRO) {
      return c.json(
        { error: 'invalid_statement', message: `statement must be 1-${CLAIM_STATEMENT_LIMIT_PRO} characters` },
        400,
      );
    }

    const token = bearerToken(c);
    if (!token) return c.json({ error: 'unauthorized' }, 401);
    const db = dbOf(c, overrides);
    const tokenHash = await hashToken(token);
    const mailbox = await db
      .prepare('SELECT domain FROM owner_emails WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL')
      .get<{ domain: string }>(domain, tokenHash);
    if (!mailbox) return c.json({ error: 'unauthorized' }, 401);

    const [site, owner] = await Promise.all([
      db.prepare('SELECT verified FROM sites WHERE domain = ?').get<{ verified: number | null }>(domain),
      db.prepare('SELECT domain FROM owners WHERE domain = ?').get<{ domain: string }>(domain),
    ]);
    if (!site && !owner) return c.json({ error: 'unknown_domain' }, 404);
    if (!(site?.verified === 1 || owner)) return c.json({ error: 'not_verified' }, 403);

    // The statement ceiling follows the paid term: 200 characters for
    // everyone, 600 with an active Pro — the longer statement (with its
    // evidence references) is one of the Pro benefits. Payment still
    // never touches the review queue: both tiers land as `pending`.
    const pro = await computeProEntitlement(db, domain);
    const maxStatement = pro.active ? CLAIM_STATEMENT_LIMIT_PRO : CLAIM_STATEMENT_LIMIT_FREE;
    if (statement.length > maxStatement) {
      return c.json(
        { error: 'invalid_statement', message: `statement must be 1-${maxStatement} characters` },
        400,
      );
    }

    const limits = claimLimitsOf(c, overrides);
    const decision = await limits.domain.check(domain);
    if (!decision.allowed) {
      const { retryAfter, nextAllowedAt } = retryPayload(limits.domain);
      return c.json(
        { error: 'rate_limited', retryAfter, nextAllowedAt },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }
    // Recheck the mailbox at insertion so a rotated token cannot write a claim
    // after the authorization read. A rejected request never spends quota.
    //
    // Owner trail (P2-25) rides the same batch, guarded by the insert's own
    // changes(): the authorisation lives inside the statement, so an attempt
    // it refuses (0 rows) must leave no trail row either.
    const claimWrite = {
      sql: `INSERT INTO claims (domain, statement, status, created_at)
        SELECT domain, ?, 'pending', ? FROM owner_emails
        WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL`,
      params: [statement, new Date().toISOString(), domain, tokenHash] as SqlParam[],
    };
    const changes = await db.batch([
      claimWrite,
      await ownerOpsStatement(
        {
          action: 'owner.claim.submit',
          subject: domain,
          target: `site:${domain}`,
          // The statement text itself is never stored — only its size and tier.
          payload: { domain, length: statement.length, pro: pro.active },
        },
        { afterChange: true },
      ),
    ]);
    if (changes[0] !== 1) return c.json({ error: 'unauthorized' }, 401);
    await limits.domain.consume(domain);
    return c.json({ status: 'pending' }, 201);
  });

  // GET /api/v1/claims?domain= — public read of the published claim, if any.
  app.get('/api/v1/claims', async (c) => {
    const domain = normalizeDomain(c.req.query('domain') ?? '');
    if (!domain) return c.json({ statement: null });
    const db = dbOf(c, overrides);
    const row = await db
      .prepare(
        `SELECT statement, created_at FROM claims
         WHERE domain = ? AND status = 'published' ORDER BY id DESC LIMIT 1`,
      )
      .get<{ statement: string | null; created_at: string | null }>(domain);
    if (!row) return c.json({ statement: null });
    return c.json({ statement: row.statement, publishedAt: row.created_at });
  });

  // GET /api/v1/claims/published — every published statement as a map
  // (domain → statement), later rows win. The site build reads this once
  // per build and publishes it as /data/claims.json, so the report page
  // shows exactly the statement the moderation queue published — the same
  // bytes the API answers with. Public content, one query.
  app.get('/api/v1/claims/published', async (c) => {
    const db = dbOf(c, overrides);
    const rows = await db
      .prepare(
        `SELECT domain, statement FROM claims
         WHERE status = 'published' AND statement IS NOT NULL
         ORDER BY id ASC`,
      )
      .all<{ domain: string; statement: string }>();
    const map: Record<string, string> = {};
    for (const row of rows) {
      const domain = String(row.domain ?? '').trim().toLowerCase();
      if (domain && typeof row.statement === 'string' && row.statement.trim()) map[domain] = row.statement;
    }
    return c.json(map, 200, { 'Cache-Control': 'public, max-age=300' });
  });

  // -------------------------------------------------------------------------
  // Owner mailbox + score-change notifications
  //
  // Three locks guard the owner mailbox:
  //   1. domain control — the requester publishes a challenge on the domain
  //      itself (DNS TXT / well-known file / homepage meta) and the platform
  //      has to observe it there,
  //   2. mailbox control — the owner confirms the magic link sent to the
  //      mailbox,
  //   3. the management token handed out by that confirmation, which every
  //      later read/toggle of the mailbox must present.
  // Without them anybody could take over a stranger's mailbox (and use AFR
  // as a spam relay), read other owners' addresses or mute their mails.
  // -------------------------------------------------------------------------

  // POST /api/v1/owners/email/start {domain, email} — issue a domain-control
  // challenge. The requester publishes the challenge on the domain; the
  // registration endpoint only accepts the mailbox once the platform sees
  // the challenge there. The challenge is bound to the mailbox, so it cannot
  // be used later to register a different address.
  app.post('/api/v1/owners/email/start', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; email?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const normalized = normalizeDomain(payload.domain);
    if (!normalized) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const email = normalizeEmail(payload.email);
    if (!email) {
      return c.json({ error: 'invalid_email', message: 'expected an email address like owner@example.com' }, 400);
    }

    // Human check (Turnstile). It runs before every read of the directory
    // and before the challenge is minted, so a request without a valid
    // human-verification token neither stores a challenge nor burns the
    // domain/IP budget. A machine client (AI agent, script) presents an
    // API key instead — requireTurnstile() honours that exemption.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.ownerEmail,
      payload,
      targetDomain: normalized,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);
    // Owners often type the www form; the directory stores the registered
    // domain, so fall back to it before answering "unknown domain".
    const registrable = directoryDomain(normalized);
    const site = await db
      .prepare('SELECT domain FROM sites WHERE domain = ?')
      .get<{ domain: string }>(registrable);
    // Only a domain AFR lists can be claimed — otherwise anybody could mint
    // challenges for domains AFR has never seen.
    if (!site) return c.json({ error: 'unknown_domain' }, 404);
    const domain = site.domain;

    // The challenge row stores the mailbox encrypted (it is bound to the
    // challenge), so the encryption secret is required already here.
    const secret = c.env?.EMAIL_ENC_KEY;
    if (!secret) return c.json({ error: 'email_not_configured' }, 503);

    // Limits: 3 challenges per domain per day + 5 per IP per hour. The
    // challenge tier is its own bucket, independent of the registration
    // tier — publishing a challenge and registering the mailbox are two
    // steps and must not share one budget.
    const limits = emailLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [domain, limits.startDomain ?? limits.dailyDomain],
      [clientIp(c), limits.startIp ?? limits.hourlyIp],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }

    const challenge = buildMailChallenge();
    const { cipher, hash } = await encryptEmail(email, secret);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + EMAIL_CHALLENGE_TTL_MS).toISOString();
    // Owner trail (P2-25) in the same batch as the challenge row: the trail
    // records that a challenge was issued, never its value (the red line —
    // no challenge, no token, no mailbox address in the payload).
    await db.batch([
      {
        sql: `INSERT INTO email_challenges
           (domain, challenge_hash, email_cipher, email_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        params: [domain, await hashToken(challenge), cipher, hash, expiresAt, now.toISOString()],
      },
      await ownerOpsStatement(
        { action: 'owner.email.start', subject: maskEmail(email), target: `site:${domain}`, payload: { domain } },
        { afterChange: true },
      ),
    ]);

    // The quota is spent only by a stored challenge: a rejected request (or a
    // failed insert) must not burn the budget of the domain or the IP.
    for (const [key, limiter] of tiers) await limiter.consume(key);

    return c.json({
      challenge,
      methods: {
        dns: { type: 'TXT', name: domain, value: `afr-mail=${challenge}` },
        file: { url: `https://${domain}/.well-known/afr-mail.txt`, content: challenge },
        meta: { name: 'afr-mail-verification', content: challenge },
      },
      expiresAt,
    });
  });

  // POST /api/v1/owners/email {domain, email, challenge} — register the
  // contact mailbox of a site owner. The address is stored encrypted
  // (AES-256-GCM); the challenge proves that the requester controls the
  // domain, the magic link proves that the requester controls the mailbox.
  //
  // Validate the requester and challenge before consuming the send budget.
  // Delivery attempts are counted even when the provider rejects them.
  app.post('/api/v1/owners/email', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; email?: unknown; challenge?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const email = normalizeEmail(payload.email);
    if (!email) {
      return c.json({ error: 'invalid_email', message: 'expected an email address like owner@example.com' }, 400);
    }
    if (typeof payload.challenge !== 'string' || !payload.challenge.trim()) {
      return c.json({ error: 'invalid_challenge', message: 'challenge is required' }, 400);
    }
    const challenge = payload.challenge.trim();
    // The challenge was issued for the directory key of the domain — the
    // lookup below uses the very same value.
    const canonical = directoryDomain(domain);

    // Human check (Turnstile) — same gate as the challenge endpoint, same
    // API-key exemption for machine clients. It runs before the challenge
    // is looked up and before the domain is probed, so a request without a
    // valid token neither reads the challenge store nor sends a probe and
    // never reaches the rate limiter.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.ownerEmail,
      payload,
      targetDomain: canonical,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);
    // Without the encryption secret the mailbox cannot be stored at all.
    const secret = c.env?.EMAIL_ENC_KEY;
    if (!secret) return c.json({ error: 'email_not_configured' }, 503);

    const now = new Date();
    // The challenge must exist for this domain, be unused and still valid.
    const pending = await db
      .prepare(
        `SELECT id, email_hash FROM email_challenges
         WHERE domain = ? AND challenge_hash = ? AND used_at IS NULL AND expires_at > ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get<{ id: number; email_hash: string }>(
        canonical,
        await hashToken(challenge),
        now.toISOString(),
      );
    if (!pending) return c.json({ error: 'challenge_not_found' }, 403);

    // The challenge is bound to one mailbox: a challenge issued for another
    // address cannot be spent on this one.
    if ((await emailHash(email, secret)) !== pending.email_hash) {
      return c.json({ error: 'challenge_email_mismatch' }, 403);
    }

    // The proof of domain control: the platform has to observe the challenge
    // on the domain itself. A network error counts as "not observed" — the
    // requester simply publishes the challenge and tries again.
    const checks = await probeMailChallengeAll(canonical, challenge, overrides.fetchImpl ?? fetch);
    const passed = checks.find((check) => check.ok);
    if (!passed) {
      return c.json(
        {
          error: 'domain_control_failed',
          checks: checks.map((check) => ({ method: check.method, detail: check.detail })),
        },
        403,
      );
    }

    // A confirmed mailbox is never overwritten by a stranger: the confirmed
    // address owns the management token, and replacing it would hand the
    // notification channel to whoever published a challenge last.
    //
    // The holder may re-confirm by staging a new address. The existing
    // address and token stay active until confirmation succeeds.
    const existing = await db
      .prepare('SELECT verified_at, manage_token_hash FROM owner_emails WHERE domain = ?')
      .get<{ verified_at: string | null; manage_token_hash: string | null }>(canonical);
    if (existing?.verified_at) {
      const token = bearerToken(c);
      const ownsMailbox = Boolean(
        token &&
          existing.manage_token_hash &&
          existing.manage_token_hash === (await hashToken(token)),
      );
      if (!ownsMailbox) {
        return c.json({ error: 'mailbox_already_verified' }, 409);
      }
    }

    // 3 registrations per domain per day + 5 per IP per hour (a bucket of its
    // own, independent of the challenge tier). Both tiers are pre-checked
    // before either is consumed, so a rejected request never burns the other
    // tier's budget.
    const limits = emailLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [canonical, limits.dailyDomain],
      [clientIp(c), limits.hourlyIp],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }

    // Fresh token per registration: a new address must be confirmed again.
    const token = buildMagicToken();
    const expiresAt = new Date(now.getTime() + EMAIL_VERIFY_TTL_MS).toISOString();
    const { cipher, hash } = await encryptEmail(email, secret);

    const resendKey = c.env?.RESEND_API_KEY;
    if (!resendKey) return c.json({ error: 'email_not_configured', retryable: true }, 503);
    for (const [key, limiter] of tiers) await limiter.consume(key);

    const verifyUrl = magicLinkUrl(baseUrlOf(c), token);
    const mail = renderVerificationEmail({ domain: canonical, verifyUrl });
    const sent = await sendEmailViaResend({
      apiKey: resendKey,
      from: fromOf(c),
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      idempotencyKey: `email-verify:${canonical}:${await hashToken(token)}`,
    }, overrides.fetchImpl ?? fetch);
    if (!sent.ok) return c.json({ error: 'email_delivery_failed', retryable: true }, 502);

    const stamp = new Date().toISOString();
    const verifyHash = await mailboxConfirmationHash(token);
    const bearer = bearerToken(c);
    // D1 executes all writes in one transaction. The upsert checks the live
    // challenge and authorization again after the provider round trip.
    //
    // Owner trail (P2-25) sits directly after the statement it describes: its
    // guard reads that statement's changes(), so a registration the upsert
    // refuses (0 rows) records nothing. The challenge value never rides along.
    const changes = await db.batch([
      {
        sql: `INSERT INTO owner_emails
           (domain, email_cipher, email_hash, verify_token_hash, verify_expires_at, notify, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 1, ?, ? FROM email_challenges
         WHERE id = ? AND used_at IS NULL AND expires_at > ?
         ON CONFLICT(domain) DO UPDATE SET
           email_cipher = CASE WHEN owner_emails.verified_at IS NULL THEN excluded.email_cipher ELSE owner_emails.email_cipher END,
           email_hash = CASE WHEN owner_emails.verified_at IS NULL THEN excluded.email_hash ELSE owner_emails.email_hash END,
           pending_email_cipher = CASE WHEN owner_emails.verified_at IS NOT NULL THEN excluded.email_cipher END,
           pending_email_hash = CASE WHEN owner_emails.verified_at IS NOT NULL THEN excluded.email_hash END,
           verify_token_hash = excluded.verify_token_hash,
           verify_expires_at = excluded.verify_expires_at,
           updated_at = excluded.updated_at
         WHERE owner_emails.verified_at IS NULL OR owner_emails.manage_token_hash = ?`,
        params: [canonical, cipher, hash, verifyHash, expiresAt, stamp, stamp, pending.id, stamp, bearer ? await hashToken(bearer) : null],
      },
      await ownerOpsStatement(
        { action: 'owner.email.register', subject: maskEmail(email), target: `site:${canonical}`, payload: { domain: canonical } },
        { afterChange: true },
      ),
      {
        sql: `UPDATE email_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL
              AND EXISTS (SELECT 1 FROM owner_emails WHERE domain = ? AND verify_token_hash = ?)`,
        params: [stamp, pending.id, canonical, verifyHash],
      },
    ]);
    if (!changes[0]) return c.json({ error: 'registration_state_changed' }, 409);
    return c.json({ status: 'sent', emailed: true });
  });

  // POST /api/v1/owners/email/change {domain, email} — replace the mailbox
  // of an already confirmed domain.
  //
  // The lock here is the management token of the confirmed mailbox: it proves
  // that the requester is the owner who confirmed the current address. The
  // domain-control challenge is not needed again — the domain was proven
  // when the mailbox was registered — but the new address has to prove
  // mailbox control once more, through the confirmation mail.
  //
  // Stage the new address after the mail provider accepts delivery. Keep
  // the old address, management token and notification preference until
  // the one-time confirmation promotes the new address.
  app.post('/api/v1/owners/email/change', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; email?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const email = normalizeEmail(payload.email);
    if (!email) {
      return c.json({ error: 'invalid_email', message: 'expected an email address like owner@example.com' }, 400);
    }
    // The mailbox row is keyed by the registered domain — the same key the
    // registration used.
    const canonical = directoryDomain(domain);

    // Human check (Turnstile) — the same action and the same API-key
    // exemption as the other owner-mail writes. It runs before the mailbox
    // is read, so an unverified request never touches the token store and
    // never reaches the rate limiter.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.ownerEmail,
      payload,
      targetDomain: canonical,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);
    // Without the encryption secret the mailbox cannot be stored at all.
    const secret = c.env?.EMAIL_ENC_KEY;
    if (!secret) return c.json({ error: 'email_not_configured' }, 503);

    // The lock: the management token of the confirmed mailbox. A missing
    // token, a wrong token and the token of another domain are
    // indistinguishable from the outside — all of them are 401.
    const current = await managedMailboxWithHash(db, canonical, bearerToken(c));
    if (!current) return c.json({ error: 'unauthorized' }, 401);

    // Replacing the address with itself would burn the old token and the
    // confirmation mail for nothing.
    if (current.email_hash === (await emailHash(email, secret))) {
      return c.json({ error: 'same_email' }, 409);
    }

    // 3 mailbox writes per domain per day + 5 per IP per hour — the same
    // bucket as a registration (a change is a mailbox write). Both tiers
    // are pre-checked before either is consumed, so a refused request never
    // burns the other tier's budget.
    const limits = emailLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [canonical, limits.dailyDomain],
      [clientIp(c), limits.hourlyIp],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }

    const now = new Date();
    const token = buildMagicToken();
    const expiresAt = new Date(now.getTime() + EMAIL_VERIFY_TTL_MS).toISOString();
    const { cipher, hash } = await encryptEmail(email, secret);
    const resendKey = c.env?.RESEND_API_KEY;
    if (!resendKey) return c.json({ error: 'email_not_configured', retryable: true }, 503);
    for (const [key, limiter] of tiers) await limiter.consume(key);

    const verifyUrl = magicLinkUrl(baseUrlOf(c), token);
    const mail = renderVerificationEmail({ domain: canonical, verifyUrl });
    const sent = await sendEmailViaResend({
      apiKey: resendKey,
      from: fromOf(c),
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      idempotencyKey: `email-verify:${canonical}:${await hashToken(token)}`,
    }, overrides.fetchImpl ?? fetch);
    if (!sent.ok) return c.json({ error: 'email_delivery_failed', retryable: true }, 502);

    // Owner trail (P2-25) rides the same batch, guarded by the UPDATE's own
    // changes(): the token check lives inside the statement, so an attempt it
    // refuses (0 rows) records nothing.
    const changes = await db.batch([
      {
        sql: `UPDATE owner_emails SET pending_email_cipher = ?, pending_email_hash = ?,
          verify_token_hash = ?, verify_expires_at = ?
        WHERE domain = ? AND verified_at IS NOT NULL AND manage_token_hash = ?`,
        params: [cipher, hash, await mailboxConfirmationHash(token), expiresAt, canonical, await hashToken(bearerToken(c)!)],
      },
      await ownerOpsStatement(
        { action: 'owner.email.change', subject: maskEmail(email), target: `site:${canonical}`, payload: { domain: canonical } },
        { afterChange: true },
      ),
    ]);
    if (!changes[0]) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ status: 'sent', emailed: true });
  });

  // GET /api/v1/owners/email/verify?token= — consume the magic link.
  // The token is single-use: a successful verification clears the stored
  // hash, so replaying the link fails. The confirmation also hands out the
  // management token, which every later read/toggle of this mailbox needs.
  app.on(['GET', 'POST'], '/api/v1/owners/email/verify', smallBody, async (c) => {
    // 20 verifications per IP per hour. The quota is spent on every attempt
    // (like verify/check): a free token-guessing oracle is worth more than
    // the missed quota.
    const limits = emailLimitsOf(c, overrides);
    const decision = await limits.verifyIp.check(clientIp(c));
    if (!decision.allowed) {
      const { retryAfter, nextAllowedAt } = retryPayload(limits.verifyIp);
      return c.json(
        { error: 'rate_limited', retryAfter, nextAllowedAt },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }
    await limits.verifyIp.consume(clientIp(c));

    const token = await ownerEmailExchangeToken(c);
    if (!token) return c.json({ error: 'invalid_or_expired_token' }, 400);

    const db = dbOf(c, overrides);
    const now = new Date();
    const stamp = now.toISOString();
    const manageToken = buildManageToken();
    const row = await db.prepare(
      `UPDATE owner_emails
        SET email_cipher = COALESCE(pending_email_cipher, email_cipher),
            email_hash = COALESCE(pending_email_hash, email_hash),
            pending_email_cipher = NULL, pending_email_hash = NULL,
            verified_at = ?, verify_token_hash = NULL, verify_expires_at = NULL,
            manage_token_hash = ?, updated_at = ?
        WHERE verify_token_hash = ? AND verify_expires_at > ?
        RETURNING domain`,
    ).get<{ domain: string }>(stamp, await hashToken(manageToken), stamp, await mailboxConfirmationHash(token), stamp);
    if (!row) return c.json({ error: 'invalid_or_expired_token' }, 400);
    // Owner trail (P2-25), best effort: this UPDATE decides success through
    // RETURNING, and the Db batch contract reports only changes — the row
    // cannot be read out of a batched statement, so the trail is written
    // after the committed write instead of beside it. No mailbox address is
    // in scope here, so the domain is the subject.
    await recordOwnerOps(db, {
      action: 'owner.email.verify',
      subject: row.domain,
      target: `site:${row.domain}`,
      payload: { domain: row.domain },
    });
    return c.json({ verified: true, domain: row.domain, manageToken });
  });

  // GET /api/v1/owners/email?domain= — mailbox status of a domain. The
  // address is only ever reported masked: the plaintext never leaves D1.
  // The management token is required — without it nobody learns even the
  // masked address of another owner's mailbox.
  app.get('/api/v1/owners/email', async (c) => {
    const domain = normalizeDomain(c.req.query('domain') ?? '');
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const db = dbOf(c, overrides);
    const row = await managedMailbox(db, domain, bearerToken(c));
    if (!row) return c.json({ error: 'unauthorized' }, 401);

    const secret = c.env?.EMAIL_ENC_KEY;
    if (!secret) return c.json({ error: 'email_not_configured' }, 503);

    let masked = '***';
    try {
      masked = maskEmail(await decryptEmail(row.email_cipher, secret));
    } catch (err) {
      // A wrong key or a damaged row must not expose anything — report an
      // opaque mask instead.
      console.warn(
        `owner email: cannot decrypt mailbox for ${domain} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    return c.json({
      domain,
      email_masked: masked,
      verified: Boolean(row.verified_at),
      notify: row.notify !== 0,
    });
  });

  // POST /api/v1/owners/email/recover {domain, email, challenge} — recover a
  // lost management token.
  //
  // The three locks of the mailbox do not weaken: the recovery re-proves
  //   1. domain control — a fresh challenge has to be published on the
  //      domain and observed by the platform again,
  //   2. mailbox control — the reset mail goes to the *confirmed* address; a
  //      request for another address is refused with the same opaque code as
  //      "this domain has no confirmed mailbox at all",
  //   3. the management token — the recovery link hands out a new one and
  //      rotates the stored hash, so the old token dies with the click.
  //
  // The answer never carries the link or the token: they exist only in the
  // mail that was sent.
  app.post('/api/v1/owners/email/recover', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; email?: unknown; challenge?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const email = normalizeEmail(payload.email);
    if (!email) {
      return c.json({ error: 'invalid_email', message: 'expected an email address like owner@example.com' }, 400);
    }
    if (typeof payload.challenge !== 'string' || !payload.challenge.trim()) {
      return c.json({ error: 'invalid_challenge', message: 'challenge is required' }, 400);
    }
    const challenge = payload.challenge.trim();
    // The challenge is issued for the directory key of the domain — the
    // lookup below uses the very same value.
    const canonical = directoryDomain(domain);

    // Human check (Turnstile) — the same gate as the other owner-mail
    // writes, the same API-key exemption for machine clients. It runs before
    // the mailbox is read, so an unverified request never touches the token
    // store and never reaches the rate limiter.
    const turnstile = await requireTurnstile(c, {
      action: TURNSTILE_ACTIONS.ownerEmail,
      payload,
      targetDomain: canonical,
      fetchImpl: overrides.turnstileFetch,
      db: dbOf(c, overrides),
    });
    if (!turnstile.ok) {
      return c.json({ error: 'turnstile_failed', reason: turnstile.reason }, 400);
    }

    const db = dbOf(c, overrides);
    // Without the encryption secret the confirmed address cannot be read.
    const secret = c.env?.EMAIL_ENC_KEY;
    if (!secret) return c.json({ error: 'email_not_configured' }, 503);

    const now = new Date();
    const stamp = now.toISOString();

    // The confirmed mailbox of that domain — and the only address the reset
    // mail may go to. "no mailbox" and "the address does not match" answer
    // with the same code, so a stranger learns nothing about the mailbox.
    const mailbox = await db
      .prepare(
        `SELECT email_cipher, email_hash FROM owner_emails
         WHERE domain = ? AND verified_at IS NOT NULL`,
      )
      .get<{ email_cipher: string; email_hash: string }>(canonical);
    const requestHash = await emailHash(email, secret);
    if (!mailbox || mailbox.email_hash !== requestHash) {
      return c.json({ error: RECOVERY_REFUSED }, 403);
    }

    // The challenge must exist for this domain, be unused and still valid —
    // and it must have been issued for the address of the mailbox.
    const pending = await db
      .prepare(
        `SELECT id, email_hash FROM email_challenges
         WHERE domain = ? AND challenge_hash = ? AND used_at IS NULL AND expires_at > ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get<{ id: number; email_hash: string }>(canonical, await hashToken(challenge), stamp);
    if (!pending || pending.email_hash !== requestHash) {
      return c.json({ error: 'challenge_not_found' }, 403);
    }

    // The proof of domain control, again: the platform has to observe the
    // challenge on the domain itself. A network error counts as "not
    // observed" — the owner publishes the challenge and tries again.
    const checks = await probeMailChallengeAll(canonical, challenge, overrides.fetchImpl ?? fetch);
    if (!checks.find((check) => check.ok)) {
      return c.json(
        {
          error: 'domain_control_failed',
          checks: checks.map((check) => ({ method: check.method, detail: check.detail })),
        },
        403,
      );
    }

    // 3 recoveries per domain per day + 5 per IP per hour — the write bucket
    // of the owner-mail subsystem. Both tiers are pre-checked before either
    // is consumed, so a refused request never burns the other tier's budget.
    const limits = emailLimitsOf(c, overrides);
    const tiers: [string, RateLimiter][] = [
      [canonical, limits.dailyDomain],
      [clientIp(c), limits.hourlyIp],
    ];
    for (const [key, limiter] of tiers) {
      const decision = await limiter.check(key);
      if (!decision.allowed) {
        const { retryAfter, nextAllowedAt } = retryPayload(limiter);
        return c.json(
          { error: 'rate_limited', retryAfter, nextAllowedAt },
          429,
          { 'Retry-After': String(retryAfter) },
        );
      }
    }

    // The reset mail goes to the confirmed address — decrypted from the
    // stored ciphertext. A wrong key or a damaged row must not expose
    // anything, so the answer stays opaque.
    let to: string;
    try {
      to = await decryptEmail(mailbox.email_cipher, secret);
    } catch (err) {
      console.warn(
        `owner recovery: cannot decrypt mailbox for ${canonical} (${err instanceof Error ? err.message : String(err)})`,
      );
      return c.json({ error: 'email_not_configured', retryable: true }, 503);
    }
    const resendKey = c.env?.RESEND_API_KEY;
    if (!resendKey) return c.json({ error: 'email_not_configured', retryable: true }, 503);

    // The quota is spent by the attempt: a rejected request (or a failed
    // delivery) never leaves behind a recovery row the owner could not use.
    for (const [key, limiter] of tiers) await limiter.consume(key);

    const token = buildMagicToken();
    const recoveryHash = await mailboxRecoveryHash(token);
    const expiresAt = new Date(now.getTime() + EMAIL_RECOVERY_TTL_MS).toISOString();
    const mail = renderRecoveryEmail({
      domain: canonical,
      url: recoveryLinkUrl(baseUrlOf(c), token),
    });

    // Issue in one transaction, mirroring the registration path's guarded
    // batch: the insert only takes the challenge while it is still unused
    // and unexpired, and the consume only lands when this request's recovery
    // row did. A revoke that lands during the probe therefore changes
    // nothing — no row, no mail, no authorization. Only the hashes are
    // stored — never the token, never the address.
    const issuedAt = new Date().toISOString();
    let changes: number[] = [];
    try {
      changes = await withRecoveryTable(db, () =>
        db.batch([
          {
            sql: `INSERT INTO owner_mailbox_recoveries
                   (domain, email_hash, token_hash, expires_at, used_at, created_at)
                 SELECT ?, ?, ?, ?, NULL, ?
                 FROM email_challenges
                 WHERE id = ? AND used_at IS NULL AND expires_at > ?`,
            params: [canonical, requestHash, recoveryHash, expiresAt, issuedAt, pending.id, issuedAt],
          },
          {
            sql: `UPDATE email_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL
                  AND EXISTS (SELECT 1 FROM owner_mailbox_recoveries
                              WHERE domain = ? AND token_hash = ?)`,
            params: [issuedAt, pending.id, canonical, recoveryHash],
          },
        ]),
      );
    } catch (err) {
      console.warn(
        `owner recovery: cannot store the recovery row (${err instanceof Error ? err.message : String(err)})`,
      );
      return c.json({ error: 'recovery_unavailable', retryable: true }, 503);
    }
    // The challenge was revoked (or spent) while the probe was in flight:
    // the registration path's own refusal code — nothing was issued.
    if (!changes[0]) return c.json({ error: 'registration_state_changed' }, 409);

    const sent = await sendEmailViaResend({
      apiKey: resendKey,
      from: fromOf(c),
      to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      idempotencyKey: `owner-recovery:${canonical}:${await hashToken(token)}`,
    }, overrides.fetchImpl ?? fetch);
    if (!sent.ok) {
      // Undo the issuance so a failed delivery persists nothing — the exact
      // contract of the registration path, which mails *before* its batch
      // and therefore leaves the challenge unused and the same request
      // retryable on a delivery failure. This route must batch first (a
      // revoke landing during the probe has to stop the mail), so the
      // rollback restores both writes: the undelivered row (nobody ever
      // learned its token) and the challenge's used_at, but only while it
      // still carries this request's stamp.
      try {
        await db.batch([
          {
            sql: `DELETE FROM owner_mailbox_recoveries WHERE token_hash = ? AND used_at IS NULL`,
            params: [recoveryHash],
          },
          {
            sql: `UPDATE email_challenges SET used_at = NULL WHERE id = ? AND used_at = ?`,
            params: [pending.id, issuedAt],
          },
        ]);
      } catch (err) {
        console.warn(
          `owner recovery: cannot undo a failed delivery (${err instanceof Error ? err.message : String(err)})`,
        );
        return c.json({ error: 'email_delivery_failed', retryable: false }, 502);
      }
      return c.json({ error: 'email_delivery_failed', retryable: true }, 502);
    }

    // Owner trail (P2-25), best effort: the issuance batch above already
    // committed and the reset mail has been handed to the provider — a
    // trail failure must not turn a sent mail into an error the owner
    // would retry (and pay quota for).
    await recordOwnerOps(db, {
      action: 'owner.email.recover',
      subject: maskEmail(email),
      target: `site:${canonical}`,
      payload: { domain: canonical },
    });

    return c.json({ status: 'sent', emailed: true });
  });

  // GET /api/v1/owners/email/recover/verify?token= — the recovery link.
  //
  // The link is single-use: one atomic write marks the recovery as spent and
  // rotates the management token of the mailbox, so the old token stops
  // working the moment the new one is handed out.
  app.on(['GET', 'POST'], '/api/v1/owners/email/recover/verify', smallBody, async (c) => {
    // 20 verifications per IP per hour — the same bucket as the mailbox
    // confirmation. The quota is spent on every attempt: a free
    // token-guessing oracle is worth more than the missed quota.
    const limits = emailLimitsOf(c, overrides);
    const decision = await limits.verifyIp.check(clientIp(c));
    if (!decision.allowed) {
      const { retryAfter, nextAllowedAt } = retryPayload(limits.verifyIp);
      return c.json(
        { error: 'rate_limited', retryAfter, nextAllowedAt },
        429,
        { 'Retry-After': String(retryAfter) },
      );
    }
    await limits.verifyIp.consume(clientIp(c));

    const token = await ownerEmailExchangeToken(c);
    if (!token) return c.json({ error: 'invalid_or_expired_token' }, 400);

    const db = dbOf(c, overrides);
    const now = new Date();
    const stamp = now.toISOString();
    const manageToken = buildManageToken();
    const manageHash = await hashToken(manageToken);
    const recoveryHash = await mailboxRecoveryHash(token);

    // Which domain the link belongs to — only used to report it back. The
    // rotation below re-checks the row inside the atomic write.
    let domain: string | null = null;
    let rotated = 0;
    try {
      const claim = await withRecoveryTable(db, () =>
        db
          .prepare(
            `SELECT domain FROM owner_mailbox_recoveries
             WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
          )
          .get<{ domain: string }>(recoveryHash, stamp),
      );
      domain = claim?.domain ?? null;
      // Both writes in one transaction: the new management token is only
      // written if the recovery row is still unused, and the recovery row is
      // only spent if the rotation really happened.
      const changes = await withRecoveryTable(db, () =>
        db.batch([
          {
            sql: `UPDATE owner_emails
                  SET manage_token_hash = ?, updated_at = ?
                  WHERE domain = (SELECT domain FROM owner_mailbox_recoveries
                                  WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?)
                    AND verified_at IS NOT NULL`,
            params: [manageHash, stamp, recoveryHash, stamp],
          },
          {
            sql: `UPDATE owner_mailbox_recoveries SET used_at = ?
                  WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
                    AND EXISTS (SELECT 1 FROM owner_emails
                                WHERE domain = owner_mailbox_recoveries.domain
                                  AND manage_token_hash = ?)`,
            params: [stamp, recoveryHash, stamp, manageHash],
          },
        ]),
      );
      rotated = changes[0] ?? 0;
    } catch (err) {
      console.warn(
        `owner recovery: cannot rotate the management token (${err instanceof Error ? err.message : String(err)})`,
      );
      return c.json({ error: 'recovery_unavailable', retryable: true }, 503);
    }
    if (!rotated || !domain) return c.json({ error: 'invalid_or_expired_token' }, 400);
    // Owner trail (P2-25), best effort: the rotation batch already decides
    // success by its own changes[0] — appending the trail there would record
    // a refused (0-row) rotation as an action.
    await recordOwnerOps(db, {
      action: 'owner.email.recover_verify',
      subject: domain,
      target: `site:${domain}`,
      payload: { domain },
    });
    return c.json({ verified: true, domain, manageToken });
  });

  // DELETE /api/v1/owners/email?domain= — the owner unregisters the mailbox.
  //
  // The lock is the management token of the confirmed mailbox: without it
  // (or with a wrong token, or the token of another domain) nothing is
  // deleted. The confirmation row is the only thing removed — the score
  // history and the notification outbox are AFR's own records.
  app.delete('/api/v1/owners/email', async (c) => {
    const domain = normalizeDomain(c.req.query('domain') ?? '');
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    const db = dbOf(c, overrides);
    const token = bearerToken(c);
    if (!token) return c.json({ error: 'unauthorized' }, 401);
    // The mailbox is keyed by the registered domain.
    const canonical = directoryDomain(domain);
    // Owner trail (P2-25) rides the same batch, guarded by the DELETE's own
    // changes(): a foreign or rotated token deletes nothing and records
    // nothing.
    const changes = await db.batch([
      {
        sql: `DELETE FROM owner_emails
         WHERE domain = ? AND manage_token_hash = ? AND verified_at IS NOT NULL`,
        params: [canonical, await hashToken(token)],
      },
      await ownerOpsStatement(
        { action: 'owner.email.delete', subject: canonical, target: `site:${canonical}`, payload: { domain: canonical } },
        { afterChange: true },
      ),
    ]);
    if (changes[0] !== 1) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ deleted: true });
  });

  // POST /api/v1/owners/notify {domain, notify} — owner toggles the
  // score-change mails. The management token of the confirmed mailbox is
  // required; the token stays valid across the toggle.
  app.post('/api/v1/owners/notify', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown; notify?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain', message: 'domain must be a string' }, 400);
    }
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return c.json({ error: 'invalid_domain', message: 'expected a bare domain like example.com' }, 400);
    }
    if (typeof payload.notify !== 'boolean') {
      return c.json({ error: 'invalid_notify', message: 'notify must be a boolean' }, 400);
    }

    const db = dbOf(c, overrides);
    // Only the holder of the management token of a confirmed mailbox may
    // change the notification flag.
    const row = await managedMailbox(db, domain, bearerToken(c));
    if (!row) return c.json({ error: 'unauthorized' }, 401);

    // Owner trail (P2-25) in the same batch as the toggle; the guard keeps a
    // toggle that hit no row from recording one. The mailbox address stays
    // out of the payload — only the domain and the new flag.
    await db.batch([
      {
        sql: 'UPDATE owner_emails SET notify = ?, updated_at = ? WHERE domain = ?',
        params: [payload.notify ? 1 : 0, new Date().toISOString(), domain],
      },
      await ownerOpsStatement(
        { action: 'owner.notify', subject: domain, target: `site:${domain}`, payload: { domain, notify: payload.notify } },
        { afterChange: true },
      ),
    ]);
    return c.json({ domain, notify: payload.notify });
  });

  // -------------------------------------------------------------------------
  // Pro commerce (the paid side)
  //
  // The owner is the holder of the management token of the confirmed
  // mailbox — the same key as `/api/v1/owners/*`. Nothing in this section
  // touches the score of a site: paying buys service, never rank.
  // -------------------------------------------------------------------------

  // The private answers of the commerce routes are never cached.
  app.use('/api/v1/billing/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    await next();
  });
  app.use('/api/v1/pro/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    await next();
  });
  app.use('/api/v1/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Cloudflare-CDN-Cache-Control', 'no-store');
    await next();
  });

  // POST /api/v1/billing/pro/orders {domain} — start a Pro subscription.
  //
  // One order buys one term: 12 USDC on the Base chain for 30 days. The
  // ledger row is written first, then AIPAY is asked for a checkout.
  app.post('/api/v1/billing/pro/orders', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain' }, 400);
    }
    // Per-site daily budget: only an attempt that proves domain ownership
    // spends it, so an outsider cannot exhaust someone else's allowance.
    const budget = await paidOrderBudget(c, proOrderLimitOf(c), payload.domain);
    if (budget) return budget;
    const result = await createProOrder(dbOf(c, overrides), {
      domain: payload.domain,
      manageToken: bearerToken(c),
      env: c.env,
      fetchImpl: overrides.fetchImpl ?? fetch,
    });
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.order, 201);
  });

  // GET /api/v1/billing/pro/orders/:reference — the state of one order.
  // `:reference` is the AIPAY reference of the order; the merchant order id
  // is accepted as well.
  app.get('/api/v1/billing/pro/orders/:reference', async (c) => {
    const result = await readProOrder(dbOf(c, overrides), c.req.param('reference'), bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.order);
  });

  // POST /api/v1/billing/pro/orders/:reference/cancel — drop an open order.
  app.post('/api/v1/billing/pro/orders/:reference/cancel', async (c) => {
    const result = await cancelProOrder(dbOf(c, overrides), c.req.param('reference'), bearerToken(c),
      c.env as AipayEnv | undefined, overrides.fetchImpl ?? fetch);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ cancelled: result.cancelled });
  });

  // -------------------------------------------------------------------------
  // Data-API commerce (L3: the paid machine-API quota)
  //
  // $29 buys 30 days of the paid API budget for a site. Same shape as the
  // Pro flow above — ledger first, only a webhook confirms, and nothing here
  // touches a score. The plan grants quota and *nothing else*: no Pro perk
  // ever comes with it (see api-entitlements.ts).
  // -------------------------------------------------------------------------

  // POST /api/v1/billing/api/orders {domain} — start a data-API plan order.
  app.post('/api/v1/billing/api/orders', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const payload = (body ?? {}) as { domain?: unknown };
    if (typeof payload.domain !== 'string') {
      return c.json({ error: 'invalid_domain' }, 400);
    }
    const budget = await paidOrderBudget(c, apiOrderLimitOf(c), payload.domain);
    if (budget) return budget;
    const result = await createApiOrder(dbOf(c, overrides), {
      domain: payload.domain,
      manageToken: bearerToken(c),
      env: c.env,
      fetchImpl: overrides.fetchImpl ?? fetch,
    });
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.order, 201);
  });

  // GET /api/v1/billing/api/orders/:reference — the state of one order.
  app.get('/api/v1/billing/api/orders/:reference', async (c) => {
    const result = await readApiOrder(dbOf(c, overrides), c.req.param('reference'), bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.order);
  });

  // POST /api/v1/billing/api/orders/:reference/cancel — drop an open order.
  app.post('/api/v1/billing/api/orders/:reference/cancel', async (c) => {
    const result = await cancelApiOrder(dbOf(c, overrides), c.req.param('reference'), bearerToken(c),
      c.env as AipayEnv | undefined, overrides.fetchImpl ?? fetch);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ cancelled: result.cancelled });
  });

  // GET /api/v1/api/status?domain= — the data-API plan of a site and the
  // budget a key of that site is entitled to right now. Never the key.
  app.get('/api/v1/api/status', async (c) => {
    const result = await readApiStatus(dbOf(c, overrides), c.req.query('domain') ?? '', bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.status);
  });

  // GET /api/v1/owners/domains — the multi-domain panel. The presented
  // management token expands to every domain confirmed under the same
  // mailbox address (owner_emails.email_hash). Read-only: acting on a
  // domain still needs that domain's own token.
  app.get('/api/v1/owners/domains', async (c) => {
    const result = await listOwnerDomains(dbOf(c, overrides), bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ primary: result.primary, domains: result.domains });
  });

  // GET /api/v1/compare?domain= — the competitor comparison (Pro benefit):
  // the owner's site inside its category, with the neighbourhood that shows
  // the gap. Requires this domain's management token and an active term.
  app.get('/api/v1/compare', async (c) => {
    const result = await readComparison(dbOf(c, overrides), c.req.query('domain') ?? '', bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.view);
  });

  // GET /api/v1/pro/status?domain= — the Pro state of a site and the
  // metadata of its machine key (never the key itself).
  app.get('/api/v1/pro/status', async (c) => {
    const result = await readProStatus(dbOf(c, overrides), c.req.query('domain') ?? '', bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.status);
  });

  // POST /api/v1/pro/api-key {domain} — issue (or rotate) the machine key.
  // The plaintext exists exactly once: in this answer.
  app.post('/api/v1/pro/api-key', async (c) => {
    let domain = c.req.query('domain') ?? '';
    if (!domain) {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      const payload = (body ?? {}) as { domain?: unknown };
      if (typeof payload.domain !== 'string') return c.json({ error: 'invalid_domain' }, 400);
      domain = payload.domain;
    }
    const result = await issueApiKey(dbOf(c, overrides), domain, bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ key: result.key, tier: result.tier, createdAt: result.createdAt }, 201);
  });

  // DELETE /api/v1/pro/api-key — revoke the machine key of a site. The
  // domain may travel in the query string or in the body.
  app.delete('/api/v1/pro/api-key', async (c) => {
    let domain = c.req.query('domain') ?? '';
    if (!domain) {
      try {
        const body = (await c.req.json()) as { domain?: unknown };
        if (typeof body?.domain === 'string') domain = body.domain;
      } catch {
        // An unreadable body simply carries no domain.
      }
    }
    const result = await revokeApiKeys(dbOf(c, overrides), domain, bearerToken(c));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ revoked: true });
  });

  // GET /api/v1/mail/status — which outbound mail channels are configured.
  //
  // Only *whether* a variable is set is reported: no key, no host, no
  // address is echoed back. The endpoint is public (it has to work as a
  // health check), so the answer lists variable names at most.
  app.get('/api/v1/mail/status', async (c) => {
    const env = (c.env ?? {}) as unknown as MailEnv;
    const resendConfigured = Boolean(env.RESEND_API_KEY);
    const smtpProblem = describeSmtpProblem(env);
    const smtpStatus =
      smtpProblem === 'ok'
        ? 'configured'
        : smtpProblem === 'not_configured'
          ? 'missing'
          : 'invalid';

    const missing: string[] = [];
    if (!resendConfigured) missing.push('RESEND_API_KEY');
    if (smtpProblem === 'not_configured') missing.push('SMTP_HOST');
    else if (smtpProblem === 'missing_from') missing.push('SMTP_FROM');
    else if (smtpProblem === 'port_25_blocked') missing.push('SMTP_PORT');

    let quota = {
      day: mailQuotaDay(),
      globalUsed: 0,
      globalLimit: DEFAULT_MAIL_QUOTA_LIMITS.globalDaily,
    };
    try {
      quota = await readMailQuotaStatus(dbOf(c, overrides));
    } catch {
      // An older D1 without the quota tables must not break the endpoint.
    }

    return c.json({
      ok: true,
      channels: {
        resend: resendConfigured ? 'configured' : 'missing',
        smtp: smtpStatus,
        cf_email: cfEmailAvailable(c.env) ? 'available' : 'unavailable',
      },
      quota,
      missing,
    });
  });

  // GET/POST /api/v1/pv?site=<domain> — counts a detail-page view. Always
  // answers 204 (the pixel must never fail visibly); only domains listed in
  // sites are counted, and the daily write budget is enforced inside the upsert — once
  // today's count reaches PV_DAILY_WRITE_CAP the guarded statement matches no
  // row, so a capped view costs zero rows written (a 0-row statement changes
  // nothing — assumed not to be billed as a row write).
  // POST exists for navigator.sendBeacon: the page-side beacon dedups per
  // domain per UTC day in localStorage (T3), so one browser writes at most
  // one row per site per day instead of one per view.
  const pvHandler = async (c: Context) => {
    const domain = normalizeDomain(c.req.query('site') ?? '');
    if (domain) {
      try {
        const db = dbOf(c, overrides);
        const site = await db
          .prepare('SELECT domain FROM sites WHERE domain = ?')
          .get<{ domain: string }>(domain);
        if (site) {
          const today = new Date().toISOString().slice(0, 10);
          await db.prepare(PV_COUNT_SQL).run(domain, today, PV_DAILY_WRITE_CAP);
        }
      } catch (err) {
        // Counting is best-effort — the pixel itself must never fail visibly.
        console.warn(`pv: count failed (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    // The Fetch standard forbids a body on 204 (the Response constructor throws
    // in both Node and workerd), so the beacon ships with the image/gif content
    // type and an empty body — the request itself is what gets counted.
    return new Response(null, { status: 204, headers: { 'content-type': 'image/gif' } });
  };
  app.on(['GET', 'POST'], '/api/v1/pv', pvHandler);

  // GET/POST /api/v1/pv/page?page=&key=&fresh= — the page-level beacon for
  // the three surfaces that carry placements (home / category / search).
  // Always answers 204 (a beacon must never fail visibly) and is best-effort:
  // an unknown page, an unknown category, a rate-limited IP or a D1 error all
  // end in 204 with nothing written.
  //
  // Integrity, in order:
  //   1. `page` must be one of PAGE_STATS_PAGES and `key` a real category slug
  //      (pattern first, then a categories lookup) — a client can only ever
  //      write rows for slots that exist, which is what bounds the table;
  //   2. `fresh=1` is decided by the browser's own localStorage dedup and only
  //      moves `visitors`; `views` counts every load of the slot's page — a
  //      page-level inventory signal, NOT a visibility-verified ad impression
  //      (the ads system counts its own impressions via /api/v1/ads/event);
  //   3. PAGE_STATS_SQL refuses to write past the per-slot daily cap, so a
  //      flood costs zero rows once capped;
  //   4. a per-IP memory limiter blunts a single noisy client without spending
  //      the free tier's KV write quota.
  const pageStatsHandler = async (c: Context) => {
    try {
      const decision = await pageStatsLimiter.consume(clientIp(c));
      if (decision.allowed) {
        const page = (c.req.query('page') ?? '').trim().toLowerCase();
        if ((PAGE_STATS_PAGES as readonly string[]).includes(page)) {
          const requested = page === 'category' ? (c.req.query('key') ?? '').trim().toLowerCase() : '';
          const fresh = c.req.query('fresh') === '1' ? 1 : 0;
          const db = dbOf(c, overrides);
          // Pattern first (no round trip for junk), then the categories table:
          // the whitelist is what keeps `key` — a primary-key column on a
          // public endpoint — from becoming a table-growth vector. home and
          // search carry no key at all (always ''), so only a category slot
          // needs a slug that actually exists.
          const known = page !== 'category'
            || (PAGE_STATS_KEY_RE.test(requested)
              && !!(await db.prepare('SELECT slug FROM categories WHERE slug = ?').get<{ slug: string }>(requested)));
          if (known) {
            const day = new Date().toISOString().slice(0, 10);
            // Both the global daily budget and the per-slot cap live inside
            // the statement above — no read-then-write window, so concurrent
            // beacons cannot overshoot the shared D1 write quota, and a
            // refused beacon still answers 204.
            await db
              .prepare(PAGE_STATS_SQL)
              .run(
                day,
                page,
                requested,
                fresh,
                day,
                PAGE_STATS_DAILY_BUDGET,
                PAGE_STATS_DAILY_CAP,
                PAGE_STATS_DAILY_BUDGET,
              );
          }
        }
      }
    } catch (err) {
      console.warn(`pv/page: count failed (${err instanceof Error ? err.message : String(err)})`);
    }
    return new Response(null, { status: 204, headers: { 'content-type': 'image/gif' } });
  };
  app.on(['GET', 'POST'], '/api/v1/pv/page', pageStatsHandler);

  // GET /api/v1/sites/:domain/views — read-only counter {domain, views, today}.
  // Unknown-but-valid domains report zeros (the pixel simply never counted them).
  app.get('/api/v1/sites/:domain/views', async (c) => {
    const domain = normalizeDomain(c.req.param('domain'));
    if (!domain) return c.json({ error: 'invalid_domain' }, 400);
    const db = dbOf(c, overrides);
    let views = 0;
    let today = 0;
    try {
      const row = await db
        .prepare('SELECT views, today_views FROM page_views WHERE domain = ?')
        .get<{ views: number; today_views: number }>(domain);
      views = row?.views ?? 0;
      today = row?.today_views ?? 0;
    } catch {
      // Counter table not present yet — report zeros rather than failing
    }
    return c.json({ domain, views, today });
  });

  return app;
}

// Cloudflare Workers entry: one shared app instance, bindings per request.
const app = createApp();

// Which scheduled trigger runs the lightweight ten-minute board poll.
// Only a minute-stepped crontab (star-slash prefix) is a poll; everything
// else — including the daily `30 4 * * *` — must run the full maintenance
// body. The previous test (cron.includes('*')) matched *every* crontab
// because the daily expression contains asterisks too, so the moment the
// second trigger was added the daily run silently took the poll path and
// returned: reconcile, owner notifications, mail housekeeping and the
// monitoring record all stopped firing (observed 2026-11-27 and 2026-11-28).
// Kept as a pure exported function so the rule is testable without a
// scheduler.
export function isBoardPollCron(cron: unknown): boolean {
  return typeof cron === 'string' && cron.startsWith('*/');
}

/** What the board-poll branch should write to `ops_cron_runs` after a run. */
export type BoardPollAction = 'record-failed' | 'record-ok' | 'skip';

/** Decide the monitoring row for one board-poll run (pure, exported for
 * tests). Truth table:
 *
 *   * any per-order failure (`failed > 0`) → always `record-failed`: a poll
 *     that half-works must not read as healthy, and there is no de-dup —
 *     every failed run leaves a trace (the flood risk lives in the 10-minute
 *     cadence, and a silent dead poll used to be indistinguishable from a
 *     healthy one);
 *   * clean run, no prior row → `record-ok` (first heartbeat);
 *   * clean run, prior row `failed` → `record-ok` (recovery clears the alert
 *     immediately instead of waiting out the heartbeat window);
 *   * clean run, prior `ok` older than 6h → `record-ok` (heartbeat; 144
 *     success rows a day would drown the board otherwise);
 *   * clean run, fresh prior `ok` → `skip`.
 *
 * `last` is the most recent board-poll row of ANY status (the caller reads
 * it through `idx_ops_cron_runs_job`). */
export function boardPollRecordAction(
  last: { status: string; finished_at: string } | undefined,
  result: { failed: number },
  nowMs = Date.now(),
): BoardPollAction {
  if (result.failed > 0) return 'record-failed';
  if (!last) return 'record-ok';
  if (last.status === 'failed') return 'record-ok';
  const finishedMs = Date.parse(last.finished_at);
  if (Number.isFinite(finishedMs) && nowMs - finishedMs > 6 * 3600_000) return 'record-ok';
  return 'skip';
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    // AIPAY credentials saved in the console (admin_settings, AES-GCM) win
    // over the deployment secrets; every failure inside falls back to env
    // (fail-closed in withAipayConfig — never a 500). One injection covers
    // the API, the webhook and the whole /admin console.
    const enhanced = await withAipayConfig(createD1Db(env.DB), env);
    return app.fetch(request, enhanced, ctx);
  },

  /** Daily maintenance at 04:30 UTC; the ten-minute trigger only runs the
   * board confirmation poll. Releases separately own scan ingestion. */
  async scheduled(controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    // The ten-minute trigger: confirm torch/promo orders that live under the
    // board merchants. 144 success rows a day would drown the monitoring
    // board, so an `ok` is only recorded as a heartbeat (none for 6 h) — but
    // a failure is always recorded, because a silently dead poll used to be
    // indistinguishable from a healthy one (coverage enumeration gap ❌3).
    if (isBoardPollCron(controller?.cron)) {
      ctx.waitUntil((async () => {
        const db = createD1Db(env.DB);
        const startedAt = new Date().toISOString();
        try {
          // Console-saved credentials (D1) win over the deployment secrets.
          const aipayEnv = await withAipayConfig(db, env);
          const result = await pollBillingOrders(db, {
            torch: aipayEnv.AIPAY_CHARITY_API_KEY?.trim() ? { ...aipayEnv, AIPAY_API_KEY: aipayEnv.AIPAY_CHARITY_API_KEY } : undefined,
            promo: aipayEnv.AIPAY_PROMO_API_KEY?.trim() ? { ...aipayEnv, AIPAY_API_KEY: aipayEnv.AIPAY_PROMO_API_KEY } : undefined,
          });
          await syncBoardLedgers(db, 'scan');
          console.log(
            `board poll: ${result.checked} checked, ${result.applied} applied, ` +
              `${result.failed} failed, ${result.skipped} skipped`,
          );
          // Any per-order failure is recorded (see boardPollRecordAction);
          // otherwise only a heartbeat: no prior row, a recovered failure, or
          // a last `ok` older than 6 h. The last row of ANY status decides,
          // read through idx_ops_cron_runs_job.
          const last = await db
            .prepare(`SELECT status, finished_at FROM ops_cron_runs WHERE job = 'board-poll'
                      ORDER BY finished_at DESC LIMIT 1`)
            .get<{ status: string; finished_at: string }>();
          const action = boardPollRecordAction(last, result, Date.now());
          if (action !== 'skip') {
            const detail =
              `checked=${result.checked} applied=${result.applied} ` +
              `failed=${result.failed} skipped=${result.skipped}`;
            await recordCronRun(db, {
              job: 'board-poll',
              status: action === 'record-failed' ? 'failed' : 'ok',
              detail,
              startedAt,
            }).catch(() => {});
          }
        } catch (error) {
          // The whole poll threw: always leave a trace — no hourly
          // de-duplication, a dead poll must never look like a healthy one.
          // The detail carries only a fixed code (the raw message would leak
          // upstream payloads into the monitoring board); the message itself
          // goes to the console.
          console.error('board poll failed:', error);
          try {
            // name can be assigned to anything by JS, so only a fixed whitelist of
            // standard error names reaches the board; everything else reads Unknown
            // (same rule as the _internal/sync catch — the raw message stays in
            // the console above).
            const ALLOWED_ERROR_NAMES = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
              'DataError', 'AbortError', 'QuotaExceededError'];
            const code = error instanceof Error && ALLOWED_ERROR_NAMES.includes(error.name) ? error.name : 'Unknown';
            await recordCronRun(db, {
              job: 'board-poll',
              status: 'failed',
              detail: `error=${code}`,
              startedAt,
            });
          } catch {
            // The monitoring write itself failed (e.g. quota): the console
            // error above is the only trace left; never rethrow here.
          }
        }
      })());
      return;
    }
    if (env.AIPAY_RECONCILE_ENABLED === 'true') {
      ctx.waitUntil((async () => {
        const db = createD1Db(env.DB);
        // Console-saved credentials (D1) win over the deployment secrets;
        // without a usable key this run is a no-op, exactly as before.
        const aipayEnv = await withAipayConfig(db, env);
        if (!aipayEnv.AIPAY_API_KEY?.trim()) return;
        await runAipayReconcileCron(db, aipayEnv);
        // An order that AIPAY confirmed while the local ledger did not know
        // it yet (the webhook arrived too early and was ignored) still has to
        // grant the term it paid for — Pro and the data-API plan alike.
        await grantProForConfirmedOrders(db);
        await grantApiForConfirmedOrders(db);
      })().catch((error) => {
        // A failed optional reconciliation must not reject the invocation:
        // an unhandled rejection here takes the whole scheduled run down
        // with it — observed 2026-11-27, where the daily directory reconcile
        // never ran because this branch threw first. Log and move on; the
        // checkpoint advances on the next page anyway.
        console.error(
          'AIPAY reconciliation failed:',
          error instanceof Error ? error.message : String(error),
        );
      }));
    }
    const startedAt = new Date().toISOString();
    ctx.waitUntil(
      (async () => {
        const db = createD1Db(env.DB);
        // Sub-step counts, assembled into the ok-row detail below: the board
        // used to see only ok/failed while every number lived in console.log.
        let dailyDetail = '';
        // Outcome of the platform-snapshot refresh, recorded as a fixed code
        // (`ok` / `failed`) — the raw error only ever reaches the console.
        let statsRefresh: 'ok' | 'failed' = 'failed';
        try {
          // The platform counters snapshot FIRST: one COUNT a day instead of
          // one per cold isolate (the 233k-row query that blew the free-tier
          // daily read quota on 2026-12-03). Isolated from the rest of the
          // daily body — a failed refresh only means the endpoint keeps
          // serving the (bounded-stale) snapshot, so it must not take the
          // run down, and it must not wait behind directory reconcile / mail
          // housekeeping either.
          try {
            await refreshPlatformStats(db);
            statsRefresh = 'ok';
          } catch (err) {
            console.warn(
              `stats snapshot refresh failed (${err instanceof Error ? err.message : String(err)})`,
            );
          }
          // Directory additions/removals (the Pro live alerts): reconcile
          // with the published retirement list FIRST so this run's drain
          // below can deliver what it just recorded.
          const retirementMap = await fetchRetirementMap(env.PUBLIC_SITE_URL ?? '', fetch);
          const reconcile = await reconcileDirectoryPresence(db, retirementMap);
          if (reconcile.ok && (reconcile.delisted || reconcile.relisted || reconcile.enqueued)) {
            console.log(
              `directory reconcile: ${reconcile.delisted} retired, ${reconcile.relisted} re-listed, ${reconcile.enqueued} events`,
            );
          } else if (!reconcile.ok) {
            console.log(`directory reconcile: no signal (${reconcile.reason})`);
          }
          // Releases own scan ingestion. A mutable branch sync could race a pinned release.
          // Score-change mails for the owners who asked for them (no-op when
          // the mail subsystem is not configured).
          const notifications = await runOwnerNotifications(db, env, fetch);
          // Housekeeping: expired challenges, read inbox mail, delivered
          // notifications and stale cooldown rows would otherwise pile up and
          // eat the daily row-write budget.
          const pruned = await pruneMailArtifacts(db);
          const expiredAds = await expireAds(db);
          // The boards: promo terms that ran out close, and the ledger rows
          // follow their billing rows whichever channel confirmed them.
          const expiredPromos = await expirePromos(db);
          await syncBoardLedgers(db, 'reconcile');
          const removed =
            pruned.challenges + pruned.inboundMail + pruned.inboundActions + pruned.outbox + pruned.cooldown;
          if (removed > 0) {
            console.log(
              `mail gc: ${pruned.challenges} challenges, ${pruned.inboundMail} inbound, ` +
                `${pruned.inboundActions} actions, ${pruned.outbox} notifications, ${pruned.cooldown} cooldowns`,
            );
          }
          // Two more growing tables: the expired mailbox recoveries (their
          // tokens are spent or dead) and the badge referrer counters older
          // than a month (the board only reads the last seven days).
          const recoveries = await db
            .prepare('DELETE FROM owner_mailbox_recoveries WHERE expires_at < ?')
            .run(new Date().toISOString());
          const referrers = await db
            .prepare('DELETE FROM badge_referrers WHERE day < ?')
            .run(new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10));
          // page_stats is deliberately NOT pruned: it is bounded by the page
          // whitelist (~16 slots × 1 row/day ≈ 6k rows/year) and the full
          // history is what an ad quote is reconstructed from. Pruning it would
          // also make the homepage's lifetime visits figure shrink one day.
          if (recoveries.changes > 0 || referrers.changes > 0) {
            console.log(
              `housekeeping: ${recoveries.changes} expired recoveries, ` +
                `${referrers.changes} old badge referrer rows`,
            );
          }
          // (The platform-snapshot refresh runs at the top of this try, its
          // result landing in dailyDetail.stats.)
          dailyDetail = JSON.stringify({
            stats: statsRefresh,
            reconcile: reconcile.ok
              ? { retired: reconcile.delisted, listed: reconcile.relisted, events: reconcile.enqueued }
              : reconcile.reason,
            notify: notifications,
            gc: { ...pruned, recoveries: recoveries.changes, referrers: referrers.changes },
            expired: { ads: expiredAds, promos: expiredPromos },
          });
        } catch (error) {
          // The monitoring board must see a failed daily run, not silence.
          await recordCronRun(db, {
            job: 'worker.daily',
            status: 'failed',
            detail: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
            startedAt,
          }).catch(() => {});
          throw error;
        }
        await recordCronRun(db, {
          job: 'worker.daily',
          status: 'ok',
          detail: dailyDetail.slice(0, 500),
          startedAt,
        }).catch(() => {});
      })(),
    );
  },
};
