// src/api-entitlements.ts — the L3 data-API plan (the paid machine-API quota).
//
// The plan is its own product, deliberately *not* Pro: $29 buys 30 days of the
// paid API budget (L3), $12 buys the owner-side tools (L1). The two event logs
// therefore stay separate — a data-API purchase never unlocks a Pro perk, and
// revoking Pro never takes away paid API time somebody bought. What the two
// products share is the budget mapping only: `effectiveApiKeyTier`
// (api-key.ts) answers the paid tier while *either* entitlement is live, so
// both buy the same quota (10,000 req/day, 300,000 req/month) and a site with
// neither keeps the free budget (100/day, 3,000/month).
//
// The rules mirror entitlements.ts exactly, on purpose:
//
//   * the state is derived by replaying the append-only
//     `api_entitlement_events` log — there is no mutable "current" row;
//   * only a *confirmed* order of the local ledger (`billing_orders`,
//     purpose = 'api') can grant or renew: webhooks, the reconcile cron and
//     the daily sweep all re-read the ledger and never trust their payload;
//   * one grant/renew event per source order, so a replayed webhook can never
//     extend a plan twice;
//   * only an explicit revoke event ends a plan.
//
// The replay itself lives in entitlements.ts — one rule set, two logs.

import type { Db } from './db.ts';
import {
  replay,
  type EntitlementEventRow,
  type ProEntitlementEventKind,
} from './entitlements.ts';

/** Default length of one paid data-API plan, in days ($29 = 30 days).
 *
 * The length belongs to the order (`billing_orders.term_days`); this is only
 * the fallback for an order row that carries no term. */
export const DEFAULT_API_TERM_DAYS = 30;

/** Derived state of one subject's data-API plan. Same shape as the Pro term. */
export interface ApiEntitlementState {
  active: boolean;
  grantedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  sourceOrderId: string | null;
  kind: ProEntitlementEventKind | null;
  termDays: number | null;
}

const EMPTY: ApiEntitlementState = {
  active: false, grantedAt: null, expiresAt: null, revokedAt: null,
  sourceOrderId: null, kind: null, termDays: null,
};

function toMillis(value: number | string): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function toIso(millis: number | null): string | null {
  return millis === null ? null : new Date(millis).toISOString();
}

/** One subject's plan, derived by replaying its event log. */
export async function computeApiEntitlement(db: Db, subjectId: string,
  now: number | string = Date.now()): Promise<ApiEntitlementState> {
  const subject = String(subjectId ?? '').trim();
  if (!subject) return { ...EMPTY };
  let events: EntitlementEventRow[];
  try {
    events = await db.prepare(`SELECT id, source_merchant_order_id, subject_id, kind, term_days, occurred_at
        FROM api_entitlement_events WHERE subject_id = ? ORDER BY id ASC`).all<EntitlementEventRow>(subject);
  } catch {
    // The migration was not applied: a database without the plan table has no
    // plans. Failing closed here only means "not paid", never "paid".
    return { ...EMPTY };
  }
  const term = replay(events);
  const at = toMillis(now);
  return {
    active: term.revokedAt === null && term.expiresAt !== null && term.expiresAt > at,
    grantedAt: toIso(term.grantedAt),
    expiresAt: toIso(term.expiresAt),
    revokedAt: toIso(term.revokedAt),
    sourceOrderId: term.sourceOrderId,
    kind: term.kind,
    termDays: term.termDays,
  };
}

/** The confirmed data-API order behind a merchant order id. */
async function readConfirmedApiOrder(db: Db, merchantOrderId: string):
  Promise<{ subject_id: string; term_days: number | null } | undefined> {
  try {
    return await db.prepare(`SELECT subject_id, term_days FROM billing_orders
        WHERE merchant_order_id = ? AND status = 'confirmed' AND purpose = 'api'`)
      .get<{ subject_id: string; term_days: number | null }>(merchantOrderId);
  } catch {
    return undefined;
  }
}

/**
 * Turn a confirmed local data-API order into a grant/renew event.
 *
 * Returns true when the order is (or already was) granted to the subject it
 * was paid for. The subject comes from the order row, never from a caller,
 * and the insert is guarded so a replay can never extend the plan twice.
 */
export async function syncApiEntitlementFromBilling(db: Db, merchantOrderId: string): Promise<boolean> {
  const order = await readConfirmedApiOrder(db, merchantOrderId);
  if (!order) return false;
  const subjectId = String(order.subject_id ?? '').trim();
  if (!subjectId) return false;

  const ordered = Number(order.term_days);
  const termDays = Number.isFinite(ordered) && ordered > 0 ? Math.floor(ordered) : DEFAULT_API_TERM_DAYS;

  const stamp = new Date().toISOString();
  await db.prepare(`INSERT INTO api_entitlement_events
      (source_merchant_order_id, subject_id, kind, term_days, occurred_at, created_at)
      SELECT ?, ?,
        CASE WHEN EXISTS (SELECT 1 FROM api_entitlement_events e
                          WHERE e.subject_id = ? AND e.kind IN ('grant', 'renew'))
             THEN 'renew' ELSE 'grant' END,
        ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM api_entitlement_events e2
                        WHERE e2.source_merchant_order_id = ?)
      ON CONFLICT(source_merchant_order_id) WHERE kind IN ('grant', 'renew') DO NOTHING`)
    .run(merchantOrderId, subjectId, subjectId, termDays, stamp, stamp, merchantOrderId);

  const event = await db.prepare(`SELECT subject_id FROM api_entitlement_events
      WHERE source_merchant_order_id = ? ORDER BY id ASC LIMIT 1`).get<{ subject_id: string }>(merchantOrderId);
  return event !== undefined && event.subject_id === subjectId;
}

/**
 * Grant the plan for a webhook-confirmed order.
 *
 * The webhook body is only the *pointer* to the order; the grant itself is
 * derived from the local ledger row, which must say `confirmed` (and
 * purpose = 'api'). A replayed webhook finds the event already there.
 */
export async function grantApiForWebhook(db: Db, raw: Uint8Array): Promise<boolean> {
  try {
    const body = JSON.parse(new TextDecoder().decode(raw)) as { order?: { merchantOrderId?: unknown } };
    const merchantOrderId = body?.order?.merchantOrderId;
    if (typeof merchantOrderId !== 'string' || !merchantOrderId) return false;
    const row = await db
      .prepare('SELECT status FROM billing_orders WHERE merchant_order_id = ?')
      .get<{ status: string }>(merchantOrderId);
    if (row?.status !== 'confirmed') return false;
    return syncApiEntitlementFromBilling(db, merchantOrderId);
  } catch {
    // A grant that cannot be written is picked up by the daily sweep.
    return false;
  }
}

/**
 * Grant every confirmed data-API order that has no event yet — the safety
 * net for an order AIPAY confirmed while the local ledger (and therefore the
 * webhook) did not know it yet.
 */
export async function grantApiForConfirmedOrders(db: Db, limit = 20): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT o.merchant_order_id FROM billing_orders o
       WHERE o.purpose = 'api' AND o.status = 'confirmed'
         AND NOT EXISTS (SELECT 1 FROM api_entitlement_events e
                         WHERE e.source_merchant_order_id = o.merchant_order_id)
       ORDER BY o.updated_at DESC LIMIT ?`,
    )
    .all<{ merchant_order_id: string }>(limit);
  let granted = 0;
  for (const row of rows) {
    if (await syncApiEntitlementFromBilling(db, row.merchant_order_id)) granted += 1;
  }
  return granted;
}

/** One subject's plan as the admin board shows it. */
export interface ApiTermSummary {
  subjectId: string;
  active: boolean;
  grantedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  sourceOrderId: string | null;
  kind: ProEntitlementEventKind | null;
  termDays: number | null;
}

/** The derived plan of every subject that ever held one (bounded, newest first). */
export async function listApiEntitlements(db: Db, limit = 50,
  now: number | string = Date.now()): Promise<ApiTermSummary[]> {
  let rows: EntitlementEventRow[];
  try {
    rows = await db.prepare(`SELECT id, source_merchant_order_id, subject_id, kind, term_days, occurred_at
        FROM api_entitlement_events ORDER BY id ASC LIMIT 10000`).all<EntitlementEventRow>();
  } catch {
    // The migration was not applied: the board simply shows no plans.
    return [];
  }
  const grouped = new Map<string, EntitlementEventRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.subject_id);
    if (list) list.push(row);
    else grouped.set(row.subject_id, [row]);
  }
  const at = toMillis(now);
  const summaries: ApiTermSummary[] = [];
  for (const [subjectId, events] of grouped) {
    const term = replay(events);
    summaries.push({
      subjectId,
      active: term.revokedAt === null && term.expiresAt !== null && term.expiresAt > at,
      grantedAt: toIso(term.grantedAt),
      expiresAt: toIso(term.expiresAt),
      revokedAt: toIso(term.revokedAt),
      sourceOrderId: term.sourceOrderId,
      kind: term.kind,
      termDays: term.termDays,
    });
  }
  summaries.sort((a, b) => (b.grantedAt ?? '').localeCompare(a.grantedAt ?? ''));
  return summaries.slice(0, Math.max(1, limit));
}

/** Whether a subject holds a live plan right now. */
export async function hasApiEntitlement(db: Db, subjectId: string,
  now: number | string = Date.now()): Promise<boolean> {
  return (await computeApiEntitlement(db, subjectId, now)).active;
}
