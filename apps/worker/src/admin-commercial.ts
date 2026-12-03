// src/admin-commercial.ts — the commercial board of the administrator
// console (SSOT item 18, domain C).
//
// Operator workflows live here:
//   1. revoke a Pro term  — a refund, a chargeback, a site that asked to go;
//   2. revoke a machine key — a key that leaked, a client that was retired;
//   3. moderate a paid promo card (approve/reject);
//   4. register an executed charity donation against the pre-vetted list.
//
// Both writes of the two paid boards go through the same pattern as the other
// domains: a write-only view whose trigger performs the business write
// *and* its audit row in one statement, plus the request-id reservation
// that makes a replay detectable.

import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import {
  auditStatement,
  readAdminAudit,
  renderAuditTable,
  requestReserved,
  reserveRequestStatement,
  type AdminAuditEntryView,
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
import { apiKeyUsageBucket, hashApiKey, readApiKeyMonthUsage, API_KEY_MONTHLY_QUOTA_LIMITS, effectiveApiKeyTier, type ApiKeyTier } from './api-key.ts';
import { newApiKeyPlaintext, resolveSiteKey } from './commercial.ts';
import { cancelAipayOrder, getAipayOrder, sameAmount, type AipayOrderResponse, type AipayEnv } from './aipay.ts';
import type { AdminEnv } from './admin.ts';
import { listProEntitlements, computeProEntitlement, syncEntitlementFromBilling, type ProTermSummary } from './entitlements.ts';
import {
  computeApiEntitlement,
  listApiEntitlements,
  syncApiEntitlementFromBilling,
  type ApiTermSummary,
} from './api-entitlements.ts';
import { readSettings, type Beneficiary } from './admin-settings.ts';
import { readTorchPool, syncBoardLedgers, type TorchPool } from './torch.ts';
import {
  adminPager,
  ADMIN_EXPORT_CAP,
  normalizeParams,
  pageNumber,
  readPaged,
  type PageKey,
  type PagedSection,
} from './admin-paging.ts';
import type { Db, SqlParam } from './db.ts';

/** hono's `h` is typed as possibly async; this module never nests async
 * components, so the sync result is asserted once here. */
const h = (strings: TemplateStringsArray, ...values: unknown[]): HtmlEscapedString =>
  html(strings, ...values) as HtmlEscapedString;

/** Rows shown per board section. */
const BOARD_LIMIT = 50;
/** Billing events shown in the reconciliation section. */
const EVENT_LIMIT = 20;
/** The request id of an admin form is a UUID; the revocation reference of the
 * entitlement log (`admin:<uuid>`) is derived from it. */
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LedgerOrderRow {
  merchant_order_id: string;
  purpose: string;
  subject_id: string;
  status: string;
  amount: string;
  asset: string;
  chain_key: string;
  term_days: number | null;
  created_at: string;
  aipay_reference: string | null;
}

/** One row of `billing_events` — the webhook / reconcile trail of the ledger. */
export interface BillingEventRow {
  id: number;
  merchant_order_id: string;
  event_type: string;
  source: string;
  before_status: string;
  after_status: string;
  created_at: string;
}

/** The single checkpoint row of `billing_reconcile_state` (id = 1). */
export interface ReconcileState {
  cursor: string | null;
  filter_status: string | null;
  updated_at: string;
}

export interface ApiKeyRow {
  key_hash: string;
  domain: string | null;
  tier: string | null;
  created_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** This month's calls against the bucket (audit P2-18). */
  month_used: number;
  /** Monthly budget of the key's live tier — same derivation as
   * `enforceApiKeyQuota`, so the board can never disagree with enforcement. */
  month_limit: number;
}

export interface CommercialBoard {
  subscribers: ProTermSummary[];
  apiTerms: ApiTermSummary[];
  orders: LedgerOrderRow[];
  reviewOrders: LedgerOrderRow[];
  events: BillingEventRow[];
  reconcile: ReconcileState | null;
  apiKeys: ApiKeyRow[];
  audit: AdminAuditEntryView[];
  promos: PromoReviewRow[];
  donations: DonationRow[];
  torchOrders: TorchOrderRow[];
  torchStats: TorchOrderStats;
  pool: TorchPool;
  beneficiaries: Beneficiary[];
  /** Page state per `<section>_page` key, echoed into the pager links
   * (coverage audit P2-24). */
  paged: Record<string, PagedSection>;
  /** The page parameters this board was read with, echoed into every link. */
  params: Record<string, string>;
}

export interface PromoReviewRow {
  id: number;
  domain: string;
  tier: number;
  term_days: number;
  amount: string;
  pro_half: number;
  headline: string;
  body: string;
  status: string;
  created_at: string;
  starts_at: string | null;
  ends_at: string | null;
  billing_status: string | null;
  paid: number;
}

export interface DonationRow {
  id: number;
  amount: string;
  tx_hash: string;
  beneficiary: string;
  note: string;
  executed_at: string;
}

/** One row of `torch_purchases` as the board shows it (audit P2-20). The
 * binding code is never selected — it is the claim token of the order. */
export interface TorchOrderRow {
  id: number;
  domain: string;
  amount: string;
  status: string;
  tx_hash: string | null;
  created_at: string;
  paid_at: string | null;
}

/** Read-only aggregates over `torch_purchases`. */
export interface TorchOrderStats {
  total: number;
  paid: number;
  paidTotal: number;
  todayPaid: number;
}

/**
 * The private board data. Call only after the admin access check passed.
 *
 * `params` carries the `<section>_page` values of the request: the orders and
 * the key table are pages (coverage audit P2-24), the rest keeps its fixed
 * window. The default reads page 1 of everything.
 */
export async function readCommercialBoard(db: Db, params: Record<string, string> = {}): Promise<CommercialBoard> {
  const [subscribers, apiTerms, orders, reviewOrders, events, reconcile, apiKeysPaged, audit, promos, donations, torchOrders, torchStatsRaw, pool, settings] = await Promise.all([
    listProEntitlements(db, BOARD_LIMIT),
    listApiEntitlements(db, BOARD_LIMIT),
    // Every purpose shares one ledger (pro / api / ad / torch / promo): the
    // board shows the whole account, not just the two products that grant
    // entitlements.
    readPaged<LedgerOrderRow>(db, {
      select: `merchant_order_id, purpose, subject_id, status, amount, asset, chain_key, term_days,
                created_at, aipay_reference`,
      from: 'billing_orders',
      orderBy: 'id DESC',
      page: pageNumber(params, 'orders'),
    }),
    // `review` blocks the entitlement grants — a stuck order has to be visible.
    db
      .prepare(
        `SELECT merchant_order_id, purpose, subject_id, status, amount, asset, chain_key, term_days,
                created_at, aipay_reference
         FROM billing_orders WHERE status = 'review'
         ORDER BY id DESC LIMIT ?`,
      )
      .all<LedgerOrderRow>(BOARD_LIMIT),
    db
      .prepare(
        `SELECT id, merchant_order_id, event_type, source, before_status, after_status, created_at
         FROM billing_events ORDER BY id DESC LIMIT ?`,
      )
      .all<BillingEventRow>(EVENT_LIMIT),
    db
      .prepare(`SELECT cursor, filter_status, updated_at FROM billing_reconcile_state WHERE id = 1`)
      .get<ReconcileState>(),
    readPaged<ApiKeyRow>(db, {
      select: 'key_hash, domain, tier, created_at, last_used_at, revoked_at',
      from: 'api_keys',
      orderBy: 'created_at DESC',
      page: pageNumber(params, 'keys'),
    }),
    readAdminAudit(db, BOARD_LIMIT),
    // The review queue first (paid, awaiting a decision), then the rest.
    db
      .prepare(
        `SELECT p.id, p.domain, p.tier, p.term_days, p.amount, p.pro_half, p.headline, p.body,
                p.status, p.created_at, p.starts_at, p.ends_at,
                b.status AS billing_status,
                CASE WHEN b.status = 'confirmed' AND b.tx_hash IS NOT NULL THEN 1 ELSE 0 END AS paid
         FROM detail_promos p
         LEFT JOIN billing_orders b ON b.merchant_order_id = p.merchant_order_id
         ORDER BY CASE p.status WHEN 'paid' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, p.id DESC
         LIMIT ?`,
      )
      .all<PromoReviewRow>(BOARD_LIMIT),
    db
      .prepare(
        `SELECT id, amount, tx_hash, beneficiary, note, executed_at
         FROM charity_donations ORDER BY id DESC LIMIT ?`,
      )
      .all<DonationRow>(BOARD_LIMIT),
    // Torch orders (audit P2-20): newest first, no binding code (claim token).
    db
      .prepare(
        `SELECT id, domain, amount, status, tx_hash, created_at, paid_at
         FROM torch_purchases ORDER BY id DESC LIMIT 20`,
      )
      .all<TorchOrderRow>(),
    db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN CAST(amount AS REAL) ELSE 0 END), 0) AS paid_total,
                COALESCE(SUM(CASE WHEN status = 'paid' AND paid_at >= ? THEN 1 ELSE 0 END), 0) AS today_paid
         FROM torch_purchases`,
      )
      .get<{ total: number; paid: number; paid_total: number; today_paid: number }>(
        `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`,
      ),
    readTorchPool(db),
    readSettings(db),
  ]);
  const apiKeys = await enrichApiKeyRows(db, apiKeysPaged.rows);
  const meta = (paged: { page: number; pages: number; total: number; pageSize: number }): PagedSection => ({
    page: paged.page,
    pages: paged.pages,
    total: paged.total,
    pageSize: paged.pageSize,
  });
  const PAGED: Record<string, PagedSection> = { orders: meta(orders), keys: meta(apiKeysPaged) };
  return {
    subscribers, apiTerms,
    orders: orders.rows,
    reviewOrders, events, reconcile: reconcile ?? null, apiKeys,
    audit, promos, donations,
    torchOrders,
    torchStats: {
      total: Number(torchStatsRaw?.total ?? 0),
      paid: Number(torchStatsRaw?.paid ?? 0),
      paidTotal: Number(torchStatsRaw?.paid_total ?? 0),
      todayPaid: Number(torchStatsRaw?.today_paid ?? 0),
    },
    pool, beneficiaries: settings.beneficiaries,
    paged: PAGED,
    params: normalizeParams(params, PAGED),
  };
}

/**
 * The month usage of every key row (audit P2-18): one IN query for every
 * bucket, then the live tier per distinct bucket (domain keys share one
 * bucket across rotations). The board and the CSV export both call it, so a
 * column can never mean two different things.
 */
export async function enrichApiKeyRows(db: Db, rows: ApiKeyRow[]): Promise<ApiKeyRow[]> {
  const buckets = rows.map(row => apiKeyUsageBucket(row.domain, row.key_hash));
  const monthUsage = await readApiKeyMonthUsage(db, buckets);
  const monthLimits = new Map<string, number>();
  for (const row of rows) {
    const bucket = apiKeyUsageBucket(row.domain, row.key_hash);
    if (monthLimits.has(bucket)) continue;
    const tier: ApiKeyTier = await effectiveApiKeyTier(db, {
      keyHash: row.key_hash,
      domain: row.domain,
      tier: row.tier ?? 'free',
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
      lastUsedAt: row.last_used_at,
    });
    monthLimits.set(bucket, API_KEY_MONTHLY_QUOTA_LIMITS[tier]);
  }
  return rows.map(row => {
    const bucket = apiKeyUsageBucket(row.domain, row.key_hash);
    return { ...row, month_used: monthUsage.get(bucket) ?? 0, month_limit: monthLimits.get(bucket) ?? 0 };
  });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** The replay key of an action. Empty when the caller sent nothing usable. */
function normalizeRequestId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const id = raw.trim().toLowerCase();
  return REQUEST_ID_RE.test(id) ? id : '';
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

/** How many objects an action really changed. */
async function landedCount(db: Db, requestId: string, action: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE request_id = ? AND action = ?')
    .get<{ n: number }>(requestId, action);
  return Number(row?.n ?? 0);
}

/**
 * Revoke the Pro term of a site.
 *
 * The revocation is an event in the append-only entitlement log — the same
 * form the owner-side revocation uses. A site that buys Pro again gets a new
 * term; the revoked one stays on record.
 */
export async function revokeProForDomain(db: Db, input: {
  requestId: string;
  subject: string;
  domain: string;
}): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  if (!requestId || !subject) return { result: 'conflict' };
  const domain = await resolveSiteKey(db, String(input.domain ?? '').trim().toLowerCase());
  if (!domain) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const reference = `admin:${requestId}`;
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'pro.revoke', subject }),
    {
      sql: `INSERT INTO admin_pro_revoke (request_id, subject, domain, reference)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, domain, reference],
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
  if ((await landedCount(db, requestId, 'pro.revoke')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

/** The hexadecimal SHA-256 of the disposition's content (same shape as the
 * ledger event digests in commercial.ts, which keeps its own copy private). */
async function dispositionSha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The evidence shape of a confirmed AIPAY payment (same regex the state
 * machine in aipay.ts validates a provider tx hash with). */
const TX_HASH_RE = /^[A-Za-z0-9]{32,128}$/;

/**
 * The AIPAY merchant that owns an order of this purpose.
 *
 * Board orders (torch / promo) live under their own merchant keys, one per
 * receiving wallet — the same mapping the webhook's `verifyOrder` and the
 * ten-minute board poll use, so the preflight always asks the merchant that
 * actually took the money.
 */
function purposeKeyEnv(env: AdminEnv | undefined, purpose: string): AipayEnv {
  if (!env) return {};
  if (purpose === 'torch') return { ...env, AIPAY_API_KEY: env.AIPAY_CHARITY_API_KEY };
  if (purpose === 'promo') return { ...env, AIPAY_API_KEY: env.AIPAY_PROMO_API_KEY };
  return env;
}

/** Why a `cancel` is refused once the goods went out (audit F4). */
const FULFILLMENT_REFUSAL: Record<string, string> = {
  pro: '该订单已发放 Pro 权益，不能直接取消；需走补偿/退款流程。',
  api: '该订单已发放 Data API 权益，不能直接取消；需走补偿/退款流程。',
  ad: '该订单的广告已通过审核或正在投放，不能直接取消；需走补偿/退款流程。',
  torch: '该订单的火把已入账（paid），不能直接取消；需走补偿/退款流程。',
  promo: '该订单的推广已支付或正在投放，不能直接取消；需走补偿/退款流程。',
};

/** True when this order's goods have already been handed out — cancelling it
 * now would strand a buyer who really paid (audit F4). `confirm` never asks:
 * the grant path is idempotent by construction. */
async function hasFulfillment(db: Db, orderId: string, purpose: string): Promise<boolean> {
  const statement: Record<string, string> = {
    pro: `SELECT 1 AS hit FROM pro_entitlement_events WHERE source_merchant_order_id = ?`,
    api: `SELECT 1 AS hit FROM api_entitlement_events WHERE source_merchant_order_id = ?`,
    ad: `SELECT 1 AS hit FROM ad_checkouts c JOIN ads a ON a.id = c.ad_id
          WHERE c.merchant_order_id = ?
            AND (c.approval_request_id IS NOT NULL OR a.status IN ('active', 'paused'))`,
    torch: `SELECT 1 AS hit FROM torch_purchases WHERE merchant_order_id = ? AND status = 'paid'`,
    promo: `SELECT 1 AS hit FROM detail_promos
            WHERE merchant_order_id = ? AND status IN ('paid', 'active', 'paused')`,
  };
  const sql = statement[purpose];
  if (!sql) return false;
  return (await db.prepare(sql).get<{ hit: number }>(orderId)) !== undefined;
}

/**
 * Dispose of one billing order parked in `review` (money semantics).
 *
 * `confirm` means AIPAY really collected: the order becomes `confirmed` and
 * the entitlements are granted straight after. `cancel` means it did not: the
 * order becomes `cancelled` and grants nothing. The write itself lives in the
 * `admin_billing_review_resolve` view (migrations/admin-billing-resolve.sql):
 * the audit row and the status flip are one statement, fail-closed on a
 * missing / non-review order or an illegal decision — and, since audit F6, on
 * a missing request-id claim (`billing_disposition_claim_required`), which is
 * why the claim always precedes the view insert in the batch below.
 *
 * Four red lines, same as every other write of the console: request id
 * normalised, reserved in the same atomic batch, read back through
 * `landedCount` (a view write always reports 0 changes), replay detected
 * rather than re-applied.
 *
 * Money additionally gets a *preflight* against AIPAY itself (audit F1/F3),
 * run after the replay check (a redone form never calls the provider) and
 * before the batch (a refused disposition writes nothing):
 *   * `cancel`  — refuses to void an order AIPAY says was paid, or one whose
 *     goods already went out (F4), then closes the provider checkout;
 *   * `confirm` — refuses unless the provider's identity matches the local
 *     row and a payment evidence pair (confirmed timestamp + tx hash) can be
 *     produced, which the view stores on the order.
 *
 * After an `applied` disposition the follow-up steps run best-effort — each
 * in its own try/catch, so one failure never suppresses the next (audit F7)
 * and none of them can turn a committed disposition into a 500 (the daily
 * reconcile and the ten-minute board poll are the backstops).
 */
export async function resolveReviewOrder(db: Db, input: {
  requestId: string;
  subject: string;
  orderId: string;
  decision: 'confirm' | 'cancel';
}, deps: { env?: AdminEnv; fetchImpl?: typeof fetch } = {}):
  Promise<{ result: 'applied' | 'replayed' | 'conflict'; error?: string }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const decision = input.decision;
  const orderId = String(input.orderId ?? '').trim();
  if (!requestId || !subject) return { result: 'conflict' };
  if (decision !== 'confirm' && decision !== 'cancel') return { result: 'conflict' };
  if (!orderId || orderId.length > 256) return { result: 'conflict' };
  // Replay first: a repeated form is answered from the claim and never
  // reaches AIPAY (audit F3 — "replay must not hit the network").
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const conflict = (error: string) => ({ result: 'conflict' as const, error });
  const order = await db.prepare(`SELECT merchant_order_id, purpose, status, aipay_reference, amount, asset, chain_key,
      aipay_confirmed_at, tx_hash FROM billing_orders WHERE merchant_order_id = ?`)
    .get<Record<string, unknown>>(orderId);
  if (!order || order.status !== 'review') return { result: 'conflict' };

  const purpose = String(order.purpose);
  const reference = order.aipay_reference == null ? '' : String(order.aipay_reference);
  const keyEnv = purposeKeyEnv(deps.env, purpose);
  const fetchImpl = deps.fetchImpl ?? fetch;
  // Payment evidence carried into the view (columns 6 / 7): the provider's
  // own confirmation, falling back to what the ledger already holds.
  let paidAt = '';
  let txHash = '';

  if (decision === 'cancel') {
    if (!reference) return conflict('订单没有 AIPAY 参考号，无法核对。');
    if (!keyEnv.AIPAY_API_KEY) return conflict('未配置 AIPAY 商户密钥，无法核对。');
    let canonical: AipayOrderResponse;
    try {
      canonical = await getAipayOrder(keyEnv, reference, fetchImpl);
    } catch {
      return conflict('无法核对 AIPAY 状态，取消未执行。');
    }
    if (canonical.status === 'confirmed') {
      return conflict('AIPAY 显示已收款，不能取消；请确认入账，或先在 AIPAY 侧退款后再处置。');
    }
    // F4: voiding an order whose goods already shipped would strand a buyer.
    if (await hasFulfillment(db, orderId, purpose)) {
      return conflict(FULFILLMENT_REFUSAL[purpose] ?? FULFILLMENT_REFUSAL.pro!);
    }
  } else {
    if (!reference) return conflict('订单没有 AIPAY 参考号，无法核对。');
    if (!keyEnv.AIPAY_API_KEY) return conflict('未配置 AIPAY 商户密钥，无法核对。');
    let canonical: AipayOrderResponse;
    try {
      canonical = await getAipayOrder(keyEnv, reference, fetchImpl);
    } catch {
      return conflict('无法核对 AIPAY 状态，确认未执行。');
    }
    // The five identity fields the state machine itself compares
    // (aipay.ts `recordCanonicalOrder`): a provider answer about another
    // order, another amount or another chain can never justify taking money.
    if (canonical.reference !== reference ||
        canonical.merchantOrderId !== String(order.merchant_order_id) ||
        !sameAmount(canonical.amount, String(order.amount)) ||
        canonical.asset !== order.asset ||
        canonical.chainKey !== order.chain_key) {
      return conflict('AIPAY 数据与本地不一致，需人工核对。');
    }
    if (canonical.status !== 'confirmed') {
      return conflict(`AIPAY 显示 ${canonical.status}，不能确认入账。`);
    }
    const now = Date.now();
    if (typeof canonical.txHash === 'string' && TX_HASH_RE.test(canonical.txHash)) txHash = canonical.txHash;
    if (Number.isSafeInteger(canonical.confirmedAt) && canonical.confirmedAt! > 0 &&
        canonical.confirmedAt! <= now + 300_000) {
      paidAt = new Date(canonical.confirmedAt!).toISOString();
    }
    const localPaidAt = typeof order.aipay_confirmed_at === 'string' ? order.aipay_confirmed_at : '';
    const localTx = typeof order.tx_hash === 'string' ? order.tx_hash : '';
    if (!paidAt && localPaidAt && Number.isFinite(Date.parse(localPaidAt))) paidAt = localPaidAt;
    if (!txHash && TX_HASH_RE.test(localTx)) txHash = localTx;
    if (!paidAt && !txHash) return conflict('缺少付款证据，无法确认。');
  }

  const payloadSha256 = await dispositionSha256(`${requestId}:${orderId}:${decision}`);
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'billing.review.resolve', subject }),
    {
      sql: `INSERT INTO admin_billing_review_resolve
              (request_id, subject, order_id, decision, payload_sha256, paid_at, tx_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [requestId, subject, orderId, decision, payloadSha256, paidAt, txHash],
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
  if ((await landedCount(db, requestId, 'billing.review.resolve')) !== 1) return { result: 'conflict' };

  // The disposition is committed from here on: every step below is
  // best-effort (idempotent anyway), awaited in its own try/catch so one
  // failure cannot skip the next, and none can change the answer.
  const bestEffort = async (label: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      console.error(`billing.review.resolve ${label} failed (${orderId}):`,
        error instanceof Error ? error.message : String(error));
    }
  };

  if (decision === 'confirm') {
    // Per-order grant (F7): only this order's own term is derived, never a
    // sweep over the whole ledger.
    if (purpose === 'pro') await bestEffort('pro grant', () => syncEntitlementFromBilling(db, orderId));
    else if (purpose === 'api') await bestEffort('api grant', () => syncApiEntitlementFromBilling(db, orderId));
  } else if (reference && keyEnv.AIPAY_API_KEY) {
    // Close the provider checkout too: the buyer must not be able to pay an
    // order the console just voided (same semantics as commercial.ts
    // `cancelPaidOrder` — a failed close never blocks the local decision).
    await bestEffort('aipay cancel', () => cancelAipayOrder(keyEnv, reference, fetchImpl));
  }
  // Source has to be a value torch_purchases.source accepts: the follow-up
  // statements write no source column, so 'reconcile' is only the label of
  // this sweep, never a value stored on a purchase row.
  await bestEffort('board ledger sync', () => syncBoardLedgers(db, 'reconcile'));
  return { result: 'applied' };
}

/** Revoke one machine key of a site. */
export async function revokeApiKeyForDomain(db: Db, input: {
  requestId: string;
  subject: string;
  domain: string;
  keyHash: string;
}): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const keyHash = String(input.keyHash ?? '').trim().toLowerCase();
  if (!requestId || !subject || !/^[0-9a-f]{64}$/.test(keyHash)) return { result: 'conflict' };
  const domain = String(input.domain ?? '').trim().toLowerCase();
  if (!domain) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'apikey.revoke', subject }),
    {
      sql: `INSERT INTO admin_api_key_revoke (request_id, subject, domain, key_hash)
            VALUES (?, ?, ?, ?)`,
      params: [requestId, subject, domain, keyHash],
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
  if ((await landedCount(db, requestId, 'apikey.revoke')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

/**
 * Issue (or rotate) a machine key by hand — the operator's fallback when the
 * owner panel cannot be used (a lost mailbox token, a migration window).
 *
 * The plaintext is returned to the operator exactly once: this answer (the
 * console page rendered from it) is its only copy — the database stores the
 * SHA-256 like every other key. The batch is one transaction: the request-id
 * claim, the audit row, the rotation of the old key and the insert of the
 * new one land together or not at all.
 */
export async function issueApiKeyForDomain(db: Db, input: {
  requestId: string;
  subject: string;
  domain: string;
}): Promise<{ result: 'applied' | 'replayed' | 'conflict'; key?: string }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  const domain = String(input.domain ?? '').trim().toLowerCase();
  if (!requestId || !subject || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.length > 120) {
    return { result: 'conflict' };
  }
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  // The key is filed under the directory name of the site when AFR lists it.
  const target = (await resolveSiteKey(db, domain)) ?? domain;
  // The recorded tier follows the live entitlements (Pro term or data-API
  // plan); the budget itself is always derived live, never from this row.
  let tier = 'free';
  try {
    if ((await computeProEntitlement(db, target)).active) tier = 'pro';
    else if ((await computeApiEntitlement(db, target)).active) tier = 'pro';
  } catch {
    // A database without the entitlement tables issues a free key.
  }

  const plaintext = newApiKeyPlaintext();
  const keyHash = await hashApiKey(plaintext);
  const createdAt = new Date().toISOString();
  const writes = [
    reserveRequestStatement({ requestId, action: 'apikey.issue', subject }),
    auditStatement({
      requestId,
      action: 'apikey.issue',
      subject,
      target: `apikey:${keyHash}`,
      before: null,
      after: { domain: target, tier, key_hash: keyHash, created_at: createdAt },
    }),
    {
      sql: `UPDATE api_keys SET revoked_at = ? WHERE domain = ? AND revoked_at IS NULL`,
      params: [createdAt, target],
    },
    {
      sql: `INSERT INTO api_keys (key_hash, domain, tier, created_at, revoked_at, last_used_at)
            VALUES (?, ?, ?, ?, NULL, NULL)`,
      params: [keyHash, target, tier, createdAt],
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
  if ((await landedCount(db, requestId, 'apikey.issue')) !== 1) return { result: 'conflict' };
  return { result: 'applied', key: plaintext };
}

/**
 * Revoke the data-API plan of a site (a refund, a chargeback, an abuse
 * report). Same form as the Pro revocation: an event in the append-only log
 * with the request id as its reference, plus one audit row — both in one
 * transaction. A site that buys the plan again gets a new term.
 */
export async function revokeApiPlanForDomain(db: Db, input: {
  requestId: string;
  subject: string;
  domain: string;
}): Promise<{ result: 'applied' | 'replayed' | 'conflict' }> {
  const requestId = normalizeRequestId(input.requestId);
  const subject = normalizeSubject(input.subject);
  if (!requestId || !subject) return { result: 'conflict' };
  const domain = await resolveSiteKey(db, String(input.domain ?? '').trim().toLowerCase());
  if (!domain) return { result: 'conflict' };
  if (await requestReserved(db, requestId)) return { result: 'replayed' };

  const last = await db
    .prepare(
      `SELECT kind, occurred_at, term_days FROM api_entitlement_events
       WHERE subject_id = ? AND kind IN ('grant', 'renew') ORDER BY id DESC LIMIT 1`,
    )
    .get<{ kind: string; occurred_at: string; term_days: number | null }>(domain);
  if (!last) return { result: 'conflict' };

  const reference = `admin:${requestId}`;
  const stamp = new Date().toISOString();
  const writes: { sql: string; params: SqlParam[] }[] = [
    reserveRequestStatement({ requestId, action: 'api.revoke', subject }),
    auditStatement({
      requestId,
      action: 'api.revoke',
      subject,
      target: `api:${domain}`,
      before: last,
      after: { revoked_at: stamp, reference },
    }),
    {
      sql: `INSERT INTO api_entitlement_events
              (source_merchant_order_id, subject_id, kind, term_days, occurred_at, created_at)
            VALUES (?, ?, 'revoke', NULL, ?, ?)
            ON CONFLICT(source_merchant_order_id) WHERE kind = 'revoke' DO NOTHING`,
      params: [reference, domain, stamp, stamp],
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
  if ((await landedCount(db, requestId, 'api.revoke')) !== 1) return { result: 'conflict' };
  return { result: 'applied' };
}

// ---------------------------------------------------------------------------
// CSV exports (coverage audit P2-24) — pure reads: no audit row, no request id
// ---------------------------------------------------------------------------

/** The orders columns, in the page's order. */
export const ORDERS_CSV_HEADERS = [
  '订单号', '商品', '域名', '状态', '金额', '链', '期限（天）', 'AIPAY 参考', '创建时间',
];

/** Every ledger order, newest first, bounded by `cap`. */
export async function readOrdersExport(db: Db, cap = ADMIN_EXPORT_CAP): Promise<LedgerOrderRow[]> {
  return db
    .prepare(
      `SELECT merchant_order_id, purpose, subject_id, status, amount, asset, chain_key, term_days,
              created_at, aipay_reference
       FROM billing_orders ORDER BY id DESC LIMIT ?`,
    )
    .all<LedgerOrderRow>(cap);
}

/** One order as CSV cells — the page's columns, no derived field. */
export function orderCsvRow(order: LedgerOrderRow): unknown[] {
  return [
    order.merchant_order_id,
    order.purpose,
    order.subject_id,
    order.status,
    `${order.amount} ${order.asset}`,
    order.chain_key,
    order.term_days ?? '',
    order.aipay_reference ?? '',
    order.created_at,
  ];
}

/** The key columns, in the page's order (the action column is a form, not data). */
export const API_KEYS_CSV_HEADERS = ['密钥', '域名', '档位', '本月已用 / 月限', '创建', '最近使用', '状态'];

/** Every machine key, newest first, bounded by `cap`. */
export async function readApiKeysExport(db: Db, cap = ADMIN_EXPORT_CAP): Promise<ApiKeyRow[]> {
  const rows = await db
    .prepare(
      `SELECT key_hash, domain, tier, created_at, last_used_at, revoked_at
       FROM api_keys ORDER BY created_at DESC LIMIT ?`,
    )
    .all<ApiKeyRow>(cap);
  return enrichApiKeyRows(db, rows);
}

/** One key as CSV cells. The hash is truncated to the same 12 characters the
 * page shows — a CSV must never hand out more of a secret than the HTML. */
export function apiKeyCsvRow(key: ApiKeyRow): unknown[] {
  return [
    `${key.key_hash.slice(0, 12)}…`,
    key.domain ?? '',
    key.tier ?? '',
    `${key.month_used} / ${key.month_limit}`,
    key.created_at ?? '',
    key.last_used_at ?? '',
    key.revoked_at ? '已吊销' : '有效',
  ];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The state of one term, in the words the operator uses. */
function termState(term: ProTermSummary): string {
  if (term.kind === 'revoke') return '已撤销';
  if (term.active) return '有效';
  return '已过期';
}

/** The C domain page. The caller wraps it into the console document. */
export function renderCommercialBoard(board: CommercialBoard): HtmlEscapedString {
  return h`${adminNav('/admin/commercial')}
    ${adminPanel('Pro 订阅', subscribersSection(board))}
    ${adminPanel('Data API 权益', apiTermsSection(board))}
    ${adminPanel('最近订单（全部商品）', ordersSection(board))}
    ${adminPanel('账本对账（只读）', reconcileSection(board))}
    ${adminPanel('机器密钥', apiKeysSection(board))}
    ${adminPanel('推广审核', promoSection(board))}
    ${adminPanel('公益池与捐赠', charitySection(board))}
    ${adminPanel('火把逐笔订单（最近 20 笔）', torchOrdersSection(board))}
    ${adminPanel('最近审计记录', renderAuditTable(board.audit, '共享审计轨迹，最近 50 条。'))}`;
}

/** The pager of one section (coverage audit P2-24). */
function sectionPager(board: CommercialBoard, key: PageKey): HtmlEscapedString {
  const meta = board.paged?.[key] ?? { page: 1, pages: 1, total: 0, pageSize: 50 };
  return adminPager('/admin/commercial', board.params ?? {}, key, meta);
}

const PROMO_STATE_LABEL: Record<string, string> = {
  pending: '待付款', paid: '待审核', active: '投放中', paused: '已暂停',
  expired: '已到期', rejected: '已拒绝', cancelled: '已取消',
};

/** Paid promo orders (the review queue) and their terms. */
function promoSection(board: CommercialBoard): HtmlEscapedString {
  const rows = board.promos.map(row => h`<tr>
      <th scope="row">#${row.id} ${row.domain}</th>
      <td>${row.headline}<br>${row.body}</td>
      <td>$${row.tier} / ${row.term_days} 天${row.pro_half ? '（Pro 半价）' : ''}<br>实付 $${row.amount}</td>
      <td>${PROMO_STATE_LABEL[row.status] ?? row.status}<br>账单：${row.billing_status ?? '无'}</td>
      <td>${row.starts_at ?? '—'}<br>${row.ends_at ?? '—'}</td>
      <td>${promoActions(row)}</td>
    </tr>`);
  return h`<p class="muted">仅已确认付款的推广可审核；通过即刻生效，按购买期限自动到期。投放中的推广可暂停、已暂停的可恢复（都要输入域名确认）；暂停期间公开读接口不再返回该推广卡，站主也无法再下新单。推广卡只链到站点自身，永不参与评分。</p>
    ${adminTable(['推广', '文案', '价格', '状态', '档期（UTC）', '审核'], rows, '还没有推广订单。')}`;
}

/** Which moderation controls one row earns from its state. */
function promoActions(row: PromoReviewRow): HtmlEscapedString | '' {
  if (row.status === 'paid' && row.paid) return promoModerationForm(row);
  if (row.status === 'active' || row.status === 'paused') return promoPauseResumeForm(row);
  return '';
}

/** Pause / resume a live promo: hidden domain id + typed domain confirmation. */
function promoPauseResumeForm(row: PromoReviewRow): HtmlEscapedString {
  const action = row.status === 'active' ? 'pause' : 'resume';
  const expected = row.domain.trim().toLowerCase();
  return adminForm('/admin/commercial/promo/decide', crypto.randomUUID(),
    h`<input type="hidden" name="id" value="${row.id}">
      <input type="hidden" name="decision" value="${action}">
      ${adminField(
        `输入 ${expected} 确认`,
        h`<input name="confirm" required maxlength="253" autocomplete="off" placeholder="${expected}">`,
      )}
      ${adminField('备注', h`<input name="note" maxlength="500">`)}`,
    action === 'pause' ? '暂停推广' : '恢复推广',
    action === 'pause' ? '暂停推广（公开读接口立即隐藏）' : '恢复推广（按剩余档期继续投放）',
    action === 'pause' ? 'danger' : 'primary');
}

function promoModerationForm(row: PromoReviewRow): HtmlEscapedString {
  return adminForm('/admin/commercial/promo/decide', crypto.randomUUID(),
    h`<input type="hidden" name="id" value="${row.id}">
      ${adminField('操作', h`<select name="decision">
        <option value="approve">通过</option><option value="reject">拒绝</option></select>`)}
      ${adminField('审核备注', h`<input name="note" maxlength="500">`)}`, '保存');
}

/** The pool block, the donation registry and the form that adds one. */
function charitySection(board: CommercialBoard): HtmlEscapedString {
  const pool = board.pool;
  const stats = h`${adminStat('已累计助力', `$${pool.raised}`, `目标 $${pool.target}`)}
    ${adminStat('触发状态', pool.crossedAt ? '已触发' : '未触发',
      pool.crossedAt ? `${pool.crossedAt} 触达 $${pool.target}，公示至 ${pool.publishedUntil}` : '达到目标后公示受益人名单 7 天')}`;
  const rows = board.donations.map(row => h`<tr>
      <th scope="row">#${row.id}</th>
      <td>$${row.amount}</td>
      <td><code>${row.tx_hash}</code></td>
      <td>${row.beneficiary}</td>
      <td>${row.executed_at}</td>
      <td>${row.note}</td>
    </tr>`);
  const registry = adminTable(['编号', '金额', '交易哈希', '受益人', '执行时间（UTC）', '备注'], rows,
    '登记后不可修改（台账只追加）；入账交易互指见公开台账。');
  const form = board.beneficiaries.length
    ? adminForm('/admin/commercial/charity/record', crypto.randomUUID(),
      h`${adminField('金额（USDC）', h`<input name="amount" inputmode="decimal" maxlength="16" required>`)}
        ${adminField('交易哈希（0x 开头 64 位）', h`<input name="tx_hash" maxlength="66" pattern="0x[0-9a-fA-F]{64}" required>`)}
        ${adminField('受益人', h`<select name="beneficiary">${board.beneficiaries.map(item =>
          h`<option value="${item.name}">${item.name}</option>`)}</select>`)}
        ${adminField('备注', h`<input name="note" maxlength="500">`)}`, '登记捐赠')
    : adminAlert('warn', '受益人名单为空：先在设置域维护预审名单，才能登记捐赠。');
  return h`<p class="muted">资金流向公开可查：每笔捐赠登记交易哈希，并记录被它覆盖的入账交易（双向互指）。</p>
    ${stats}${registry}${form}`;
}

/** The torch orders table (audit P2-20): last 20 rows plus read-only totals. */
function torchOrdersSection(board: CommercialBoard): HtmlEscapedString {
  const stats = board.torchStats;
  const rows = board.torchOrders.map(row => h`<tr>
      <th scope="row">#${row.id}</th>
      <td>${row.domain}</td>
      <td>$${row.amount}</td>
      <td>${row.tx_hash ? `<code>${row.tx_hash.slice(0, 8)}…</code>` : '—'}</td>
      <td>${TORCH_STATE_LABEL[row.status] ?? row.status}</td>
      <td>${row.created_at}</td>
      <td>${row.paid_at ?? '—'}</td>
    </tr>`);
  const table = adminTable(
    ['编号', '域名', '金额', '交易哈希', '状态', '创建时间（UTC）', '支付时间（UTC）'],
    rows,
    '最近 20 笔火把订单（只读）；绑定码是领取令牌，永不展示。状态由 AIPAY 账单推导：paid 即已入账。',
  );
  return h`<div class="stats">
      ${adminStat('总笔数', String(stats.total))}
      ${adminStat('已支付笔数', String(stats.paid))}
      ${adminStat('已支付总额', `$${stats.paidTotal}`)}
      ${adminStat('今日已支付', String(stats.todayPaid), 'UTC 日 · 按 paid_at')}
    </div>${table}`;
}

const TORCH_STATE_LABEL: Record<string, string> = {
  pending: '待支付', paid: '已支付', review: '待复核', cancelled: '已取消',
};

/** The Pro terms and the form that revokes one. */
function subscribersSection(board: CommercialBoard): HtmlEscapedString {
  const rows = board.subscribers.map(term =>
    h`<tr>
      <th scope="row">${term.subjectId}</th>
      <td>${termState(term)}</td>
      <td>${term.termDays ?? ''}</td>
      <td>${term.grantedAt ?? ''}</td>
      <td>${term.expiresAt ?? ''}</td>
      <td>${term.sourceOrderId ?? ''}</td>
      <td>${term.kind === 'revoke' ? '' : revokeProForm(term.subjectId)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['域名', '状态', '期限（天）', '开始', '到期', '来源', '操作'],
    rows,
    'Pro 期限由订单与权益事件推导，撤销即写入一条撤销事件。',
  );
  return h`${adminStat('Pro 站点数', String(board.subscribers.length))} ${table}`;
}

/** The form that revokes the Pro term of one site. */
function revokeProForm(domain: string): HtmlEscapedString {
  return adminForm(
    '/admin/commercial/pro/revoke',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${domain}">`,
    '撤销 Pro',
  );
}

/** The data-API plans and the form that revokes one. */
function apiTermsSection(board: CommercialBoard): HtmlEscapedString {
  const rows = board.apiTerms.map(term =>
    h`<tr>
      <th scope="row">${term.subjectId}</th>
      <td>${termState(term)}</td>
      <td>${term.termDays ?? ''}</td>
      <td>${term.grantedAt ?? ''}</td>
      <td>${term.expiresAt ?? ''}</td>
      <td>${term.sourceOrderId ?? ''}</td>
      <td>${term.kind === 'revoke' ? '' : revokeApiPlanForm(term.subjectId)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['域名', '状态', '期限（天）', '开始', '到期', '来源', '操作'],
    rows,
    'Data API 权益（$29 / 30 天）由已确认的 purpose=api 订单推导；撤销即写入一条撤销事件，与 Pro 权益互不影响。',
  );
  return h`${adminStat('Data API 站点数', String(board.apiTerms.length))} ${table}`;
}

/** The form that revokes the data-API plan of one site. */
function revokeApiPlanForm(domain: string): HtmlEscapedString {
  return adminForm(
    '/admin/commercial/api/revoke',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${domain}">`,
    '撤销 Data API',
  );
}

/** The console label of one order purpose. */
const PURPOSE_LABEL: Record<string, string> = {
  pro: 'Pro 订阅',
  api: 'Data API',
  ad: '广告',
  torch: '火把',
  promo: '推广',
};

/** The recent orders of the ledger — every purpose, newest first. */
function ordersSection(board: CommercialBoard): HtmlEscapedString {
  const rows = board.orders.map(order =>
    h`<tr>
      <th scope="row">${order.merchant_order_id}</th>
      <td>${PURPOSE_LABEL[order.purpose] ?? order.purpose}<br><span class="muted">${order.purpose}</span></td>
      <td>${order.subject_id}</td>
      <td>${order.status}</td>
      <td>${order.amount} ${order.asset}</td>
      <td>${order.chain_key}</td>
      <td>${order.term_days ?? ''}</td>
      <td>${order.aipay_reference ?? ''}</td>
      <td>${order.created_at}</td>
    </tr>`,
  );
  const table = adminTable(
    ['订单号', '商品', '域名', '状态', '金额', '链', '期限（天）', 'AIPAY 参考', '创建时间'],
    rows,
    '本地账本付费订单（分页，每页 50 条），含全部商品（Pro / Data API / 广告 / 火把 / 推广）；确认后才会发放对应权益，review 状态的单子见下方对账小节。',
  );
  return h`${table}${sectionPager(board, 'orders')}
    <p class="muted"><a href="/admin/commercial?format=csv&amp;section=orders">导出全部订单 CSV（${board.paged.orders?.total ?? rows.length} 行，掩码与本页一致）</a></p>`;
}

/** The AIPAY reconciliation checkpoint, the stuck `review` orders and the
 * recent billing events. The tables are pure reads; the review rows carry the
 * disposition form, which walks the full red-line path (request id, audit,
 * replay detection). */
function reconcileSection(board: CommercialBoard): HtmlEscapedString {
  const reviewWarning = board.reviewOrders.length
    ? adminAlert('warn', `有 ${board.reviewOrders.length} 笔订单停在 review（AIPAY 标记需人工复核）：这些单子不会发放权益，也不会计入权益表。请到 AIPAY 商户后台核实后再决定退款或重试。可用下方处置表单确认入账或取消（操作前请先在 AIPAY 商户后台核对）。`)
    : adminAlert('ok', '没有停在 review 的订单。');
  const reviewRows = board.reviewOrders.map(order => h`<tr>
      <th scope="row">${order.merchant_order_id}</th>
      <td>${PURPOSE_LABEL[order.purpose] ?? order.purpose}</td>
      <td>${order.subject_id}</td>
      <td>${order.amount} ${order.asset}</td>
      <td>${order.aipay_reference ?? ''}</td>
      <td>${order.created_at}</td>
      <td>${reviewDispositionForm(order)}</td>
    </tr>`);
  const reviewTable = adminTable(
    ['订单号', '商品', '域名', '金额', 'AIPAY 参考', '创建时间', '处置'],
    reviewRows,
    'status = review 的订单（最多 50 条）。',
  );

  const reconcile = board.reconcile;
  const checkpoint = h`<div class="stats">
    ${adminStat('对账游标', reconcile?.cursor ? '有（分页未走完）' : '已走完 / 未运行',
      reconcile ? `最近更新 ${reconcile.updated_at}` : '尚无 billing_reconcile_state 行')}
    ${adminStat('游标过滤状态', reconcile?.filter_status ?? '—')}
    ${adminStat('最近事件数', String(board.events.length), 'billing_events 倒序取最近 20 条')}
  </div>`;
  const cursorCode = reconcile?.cursor
    ? h`<p class="muted">当前游标：<code style="word-break:break-all">${reconcile.cursor}</code></p>`
    : '';

  const eventRows = board.events.map(event => h`<tr>
      <th scope="row">${event.id}</th>
      <td>${event.merchant_order_id}</td>
      <td>${event.event_type}</td>
      <td>${event.source}</td>
      <td>${event.before_status} → ${event.after_status}</td>
      <td>${event.created_at}</td>
    </tr>`);
  const eventTable = adminTable(
    ['编号', '订单号', '事件', '来源', '状态变化', '时间'],
    eventRows,
    'billing_events 最近 20 条（local / webhook / reconcile）。',
  );

  return h`${reviewWarning}${reviewTable}
    ${checkpoint}${cursorCode}
    ${eventTable}
    <p class="muted">上方订单表与事件表是纯读；「处置」列的表单走完整红线（请求号、审计、防重放）。对账游标由每日 reconcile 推进；游标长时间不变说明没有新的 AIPAY 订单需要同步。</p>`;
}

/** The disposition form of one review order: confirm the money or void it.
 * A money state flip — always `danger`, always with the check-first warning. */
function reviewDispositionForm(order: LedgerOrderRow): HtmlEscapedString {
  return adminForm('/admin/commercial/order/resolve', crypto.randomUUID(),
    h`<input type="hidden" name="order_id" value="${order.merchant_order_id}">
      ${adminField('处置', h`<select name="decision">
        <option value="confirm">确认入账</option><option value="cancel">取消作废</option></select>`)}`,
    '执行处置',
    '确认入账 = AIPAY 已收款，补发对应权益；取消 = AIPAY 未收款，订单作废。操作前请先在 AIPAY 后台核对本单。',
    'danger');
}

/** The machine keys and the form that revokes one. */
function apiKeysSection(board: CommercialBoard): HtmlEscapedString {
  const rows = board.apiKeys.map(key =>
    h`<tr>
      <th scope="row"><code>${key.key_hash.slice(0, 12)}…</code></th>
      <td>${key.domain ?? ''}</td>
      <td>${key.tier ?? ''}</td>
      <td>${key.month_used} / ${key.month_limit}</td>
      <td>${key.created_at ?? ''}</td>
      <td>${key.last_used_at ?? ''}</td>
      <td>${key.revoked_at ? '已吊销' : '有效'}</td>
      <td>${key.revoked_at || !key.domain ? '' : revokeKeyForm(key.domain, key.key_hash)}</td>
    </tr>`,
  );
  const table = adminTable(
    ['密钥', '域名', '档位', '本月已用 / 月限', '创建', '最近使用', '状态', '操作'],
    rows,
    '只有哈希被保存；吊销后该密钥立即失效。本月用量按 UTC 月桶统计，同域密钥共享一个额度（与线上扣减同一口径）；月限随 Pro / Data API 权益实时推导。',
  );
  return h`${board.apiKeys.length ? '' : adminAlert('warn', '还没有发放过机器密钥。')}
    ${table}
    ${sectionPager(board, 'keys')}
    <p class="muted"><a href="/admin/commercial?format=csv&amp;section=keys">导出密钥表 CSV（${board.paged.keys?.total ?? board.apiKeys.length} 行，只给 12 位哈希前缀，与本页一致）</a></p>
    ${adminAlert('warn', '手动发放是站主面板不可用时的后备：明文只在结果页显示一次，面板会轮换掉旧密钥。')}
    ${issueKeyForm()}`;
}

/** The form that issues a machine key by hand (the operator's fallback). */
function issueKeyForm(): HtmlEscapedString {
  return adminForm(
    '/admin/commercial/api-key/issue',
    crypto.randomUUID(),
    h`${adminField('域名', h`<input name="domain" maxlength="120" placeholder="example.com" required>`)}`,
    '发放密钥（明文只显示一次）',
  );
}

/** The form that revokes one machine key. */
function revokeKeyForm(domain: string, keyHash: string): HtmlEscapedString {
  return adminForm(
    '/admin/commercial/api-key/revoke',
    crypto.randomUUID(),
    h`<input type="hidden" name="domain" value="${domain}">
      <input type="hidden" name="key_hash" value="${keyHash}">`,
    '吊销密钥',
  );
}

