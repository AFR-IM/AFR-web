// src/owner-ops-audit.ts — the owner-side write trail (coverage audit P2-25).
//
// The console's writes land in `admin_audit` beside an `admin_requests`
// claim; the public API's owner writes had no trail at all, so the board
// could not see what an owner actually did. This module is the writer of the
// owner counterpart (`owner_ops_audit`), and it keeps three rules:
//
//   1. an audit write must never fail the owner's action — `recordOwnerOps`
//      swallows and warns, and a batched statement only ever rides along in
//      the same transaction as the business write it describes;
//   2. an owner has no admin request id, so idempotency is a content hash:
//      the same subject/action/object/payload inside one UTC minute is one
//      network retry and writes one row (see the migration header);
//   3. payloads carry identifiers and numbers only — no manage/verify/
//      recovery token, no challenge, no mailbox address, no claim copy.
//      Subjects are already masked (`maskEmail`) or are a bare domain.

import type { Db, SqlParam } from './db.ts';

export interface OwnerOpsEntry {
  /** Stable action name, e.g. `owner.rescan`, `order.promo`. */
  action: string;
  /** Who: a masked mailbox (`o***@example.com`) or the bare domain. */
  subject: string;
  /** What object was touched: `site:<domain>`. */
  target: string;
  /** Non-sensitive identifiers/numbers only — never a secret (rule 3). */
  payload?: Record<string, unknown>;
  /** ISO timestamp; defaults to now. Tests pin it to move the dedup minute. */
  createdAt?: string;
}

/** One row of `owner_ops_audit` as stored. */
export interface OwnerOpsRow {
  id: number;
  action: string;
  subject: string;
  target: string;
  payload_json: string | null;
  dedup_key: string;
  created_at: string;
}

/** An entry resolved into its stored fields (key and timestamp included). */
export interface OwnerOpsBuiltEntry extends OwnerOpsEntry {
  createdAt: string;
  payloadJson: string;
  dedupKey: string;
}

export const OWNER_OPS_INSERT_SQL = `
  INSERT INTO owner_ops_audit (action, subject, target, payload_json, dedup_key, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(dedup_key) DO NOTHING`;

/**
 * The same insert, but only when the statement right before it changed a
 * row. SQLite's `changes()` is the count of the most recently completed
 * write, so this variant must sit immediately after the business statement
 * inside the same `db.batch`: an attempt the business statement rejected
 * (0 rows — a rotated token, a foreign mailbox) then leaves no trail row.
 *
 * `ON CONFLICT DO NOTHING` keeps it idempotent either way: a retried minute
 * changes 0 rows and is skipped, never rejected.
 */
export const OWNER_OPS_AFTER_CHANGE_SQL = `
  INSERT INTO owner_ops_audit (action, subject, target, payload_json, dedup_key, created_at)
  SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0
  ON CONFLICT(dedup_key) DO NOTHING`;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Assemble one trail row: the JSON payload, the `created_at` stamp and the
 * dedup key `SHA-256(action|subject|target|payloadJson|utcMinute)`.
 *
 * `utcMinute` is the UTC minute prefix of `created_at`
 * (`YYYY-MM-DDTHH:MM`), so a retry inside the same minute hashes equal and
 * is skipped, while the same request a minute later is a new real action.
 * Pure apart from the hash: the same input always yields the same key.
 */
export async function ownerOpsEntry(entry: OwnerOpsEntry): Promise<OwnerOpsBuiltEntry> {
  const createdAt = entry.createdAt ?? new Date().toISOString();
  const payloadJson = entry.payload === undefined ? '' : JSON.stringify(entry.payload);
  const utcMinute = createdAt.slice(0, 16);
  const dedupKey = await sha256Hex(
    [entry.action, entry.subject, entry.target, payloadJson, utcMinute].join('|'),
  );
  return { ...entry, createdAt, payloadJson, dedupKey };
}

/**
 * The INSERT of one trail row, for use inside a `db.batch`.
 *
 * `afterChange: true` guards the insert on the previous statement having
 * changed a row — see {@link OWNER_OPS_AFTER_CHANGE_SQL} for why.
 */
export async function ownerOpsStatement(
  entry: OwnerOpsEntry,
  options: { afterChange?: boolean } = {},
): Promise<{ sql: string; params: SqlParam[] }> {
  const built = await ownerOpsEntry(entry);
  return {
    sql: options.afterChange ? OWNER_OPS_AFTER_CHANGE_SQL : OWNER_OPS_INSERT_SQL,
    params: [
      built.action,
      built.subject,
      built.target,
      built.payloadJson === '' ? null : built.payloadJson,
      built.dedupKey,
      built.createdAt,
    ],
  };
}

/**
 * Write one trail row on its own, best effort.
 *
 * The owner action has already committed by the time this runs (orders live
 * in domain modules, the confirmation link rotates a token inside its own
 * batch), so a failure here may only warn: the audit of an action must never
 * be able to fail the action itself.
 */
export async function recordOwnerOps(db: Db, entry: OwnerOpsEntry): Promise<void> {
  try {
    await db.batch([await ownerOpsStatement(entry)]);
  } catch (error) {
    console.warn(
      `owner ops audit write failed (${entry.action}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
