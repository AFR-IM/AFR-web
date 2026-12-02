// src/mcp-days.ts — the durable per-day counters behind POST /mcp
// (coverage audit P2-15 / P2-34).
//
// The endpoint is read-only JSON-RPC: it wrote nothing to D1, so the only
// trace it ever left was the KV bucket behind its rate limiter — a
// ~last-two-minutes gauge with no history. This module adds the history
// without adding a write per request.
//
// Write budget is the whole design:
//   · counts accumulate in this isolate's memory;
//   · they flush to `ops_mcp_days` at most once per MCP_DAY_FLUSH_MS;
//   · a public, CORS-open endpoint must never be able to translate request
//     volume into D1 row writes — that would spend the shared write quota
//     on an attacker's traffic.
// The cost of the bound: a window that never reaches a flush (the isolate
// recycled first) is dropped, so the numbers are a lower bound. Sparse
// traffic is exact — the first record after an idle isolate flushes at once.

import type { Db, SqlParam } from './db.ts';

/** Minimum gap between two flushes from this isolate. */
export const MCP_DAY_FLUSH_MS = 60_000;

/** Labels this module ever writes. Kept explicit: `tool` is a primary-key
 * column, so an invented tool name from a client must never reach it. */
export const MCP_DAY_LABELS: readonly string[] = [
  'site_rating',
  'search_sites',
  'grade_distribution',
  'initialize',
  'tools/list',
  'ping',
  'notification',
  'method_other',
  'tool_other',
  'invalid',
  'rate_limited',
];

const MCP_DAY_LABEL_SET: ReadonlySet<string> = new Set(MCP_DAY_LABELS);

export interface McpDayCount {
  day: string;
  tool: string;
  calls: number;
  errors: number;
}

interface PendingCount {
  day: string;
  tool: string;
  calls: number;
  errors: number;
}

/** (day, tool) → not-yet-flushed counts of this isolate. */
let pending = new Map<string, PendingCount>();
/** Wall clock of the last flush attempt (success or failure). */
let lastFlushAt = 0;

/** Test hook: drop the in-memory window so cases cannot see each other. */
export function resetMcpDayState(): void {
  pending = new Map();
  lastFlushAt = 0;
}

/** The UTC day of a timestamp (YYYY-MM-DD), the same bucket the board reads. */
export function utcDay(at: number | Date): string {
  const date = typeof at === 'number' ? new Date(at) : at;
  return date.toISOString().slice(0, 10);
}

/**
 * The bounded label of one JSON-RPC request.
 *
 * Anything a client controls is folded into `*_other`: the tool name only
 * survives when it names a tool this server actually ships, and an unknown
 * method becomes `method_other`. The result is always one of MCP_DAY_LABELS.
 */
export function mcpDayLabel(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid';
  const record = body as Record<string, unknown>;
  if (record.jsonrpc !== '2.0' || typeof record.method !== 'string') return 'invalid';
  const method = record.method;
  if (method.startsWith('notifications/')) return 'notification';
  if (method === 'tools/call') {
    const params = record.params;
    const name =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>).name
        : undefined;
    return typeof name === 'string' && MCP_DAY_LABEL_SET.has(name) ? name : 'tool_other';
  }
  if (method === 'initialize' || method === 'tools/list' || method === 'ping') return method;
  return 'method_other';
}

/** A JSON-RPC answer that reports a failure: a transport-level error (400)
 * or an `error` member in the body. A 202 notification is not one. */
export function mcpDayIsError(outcome: { status: number; body: unknown }): boolean {
  if (outcome.status === 400) return true;
  if (outcome.status === 200 && outcome.body && typeof outcome.body === 'object') {
    return 'error' in (outcome.body as Record<string, unknown>);
  }
  return false;
}

/**
 * Record one POST /mcp against this isolate's window, flushing when the
 * window is old enough. Never throws: an observability counter must not be
 * able to fail the endpoint it observes, and a failed flush keeps its
 * counts pending (retried on the next flush) instead of dropping them.
 */
export async function recordMcpDay(
  db: Db,
  entry: { label: string; error?: boolean; now?: number },
): Promise<void> {
  try {
    const now = entry.now ?? Date.now();
    const tool = MCP_DAY_LABEL_SET.has(entry.label) ? entry.label : 'method_other';
    const day = utcDay(now);
    const key = `${day}|${tool}`;
    const row = pending.get(key);
    if (row) {
      row.calls += 1;
      if (entry.error) row.errors += 1;
    } else {
      pending.set(key, { day, tool, calls: 1, errors: entry.error ? 1 : 0 });
    }
    if (now - lastFlushAt < MCP_DAY_FLUSH_MS) return;
    await flushMcpDays(db, now);
  } catch {
    /* a counter that cannot be written is still not worth a 500 */
  }
}

/** Write every pending window to D1. Exported for the tests and for the
 * panel's "flush now" path; safe to call with nothing pending. */
export async function flushMcpDays(db: Db, now = Date.now()): Promise<void> {
  if (pending.size === 0) {
    lastFlushAt = now;
    return;
  }
  const rows = [...pending.values()];
  const writes = rows.map((row) => ({
    sql: `INSERT INTO ops_mcp_days (day, tool, calls, errors) VALUES (?, ?, ?, ?)
          ON CONFLICT(day, tool) DO UPDATE SET
            calls = calls + excluded.calls,
            errors = errors + excluded.errors`,
    params: [row.day, row.tool, row.calls, row.errors] as SqlParam[],
  }));
  // The window is only released when the write landed: a failed flush keeps
  // the counts pending and simply retries on the next minute boundary.
  await db.batch(writes);
  for (const row of rows) pending.delete(`${row.day}|${row.tool}`);
  lastFlushAt = now;
}

/** The counters of the last `days` UTC days, newest first — the panel reads
 * this; the raw (day, tool) rows are aggregated in the caller. */
export async function readMcpDays(db: Db, sinceDay: string): Promise<McpDayCount[]> {
  return db
    .prepare(
      `SELECT day, tool, calls, errors FROM ops_mcp_days
        WHERE day >= ? ORDER BY day DESC, calls DESC, tool ASC`,
    )
    .all<McpDayCount>(sinceDay);
}
