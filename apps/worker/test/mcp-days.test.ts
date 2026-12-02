// test/mcp-days.test.ts — the durable per-day MCP counters (audit P2-15).
//
// Three things must hold:
//   * parity — schema.sql and migrations/mcp-days.sql create the same table;
//   * sanitising — a client-controlled tool name can never become a row
//     (the label is a primary-key column, so an unbounded key would be a
//     table-growth vector on a public endpoint);
//   * the write bound — records accumulate in memory and flush at most once
//     per minute, so request volume cannot translate into D1 row writes.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  MCP_DAY_FLUSH_MS,
  flushMcpDays,
  mcpDayIsError,
  mcpDayLabel,
  readMcpDays,
  recordMcpDay,
  resetMcpDayState,
  utcDay,
} from '../src/mcp-days.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/mcp-days.sql', import.meta.url), 'utf8');

/** node:sqlite hands back null-prototype rows; compare them as plain objects. */
function plain<T extends object>(rows: T[]): Record<string, unknown>[] {
  return rows.map((row) => ({ ...row }));
}

/** A clean counter + a fresh database, so cases cannot see each other. */
function fresh() {
  resetMcpDayState();
  return freshFromPending();
}

/** A fresh database that keeps whatever window is currently pending. */
function freshFromPending() {
  const handle = openSeededDb();
  return { ...handle, close: () => handle.raw.close() };
}

test('schema.sql carries the migration verbatim and the migration completes a legacy database', () => {
  assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain migrations/mcp-days.sql');

  const fresh_db = new DatabaseSync(':memory:');
  try {
    fresh_db.exec(SCHEMA_SQL);
    fresh_db.exec(SCHEMA_SQL); // idempotent
    const table = fresh_db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ops_mcp_days'")
      .get<{ sql: string }>();
    assert.ok(table?.sql, 'fresh databases have the table');
  } finally {
    fresh_db.close();
  }

  // The legacy shape = schema.sql without this table. The migration must add
  // exactly the objects the fresh schema has.
  const legacy = SCHEMA_SQL.replace(migration, '');
  assert.ok(!legacy.includes('ops_mcp_days'), 'the legacy shape really lacks the table');
  const fromLegacy = new DatabaseSync(':memory:');
  const fromSchema = new DatabaseSync(':memory:');
  try {
    fromLegacy.exec(legacy);
    assert.throws(() => fromLegacy.prepare('SELECT * FROM ops_mcp_days').all(), 'table is absent');
    fromLegacy.exec(migration);
    fromSchema.exec(SCHEMA_SQL);
    const shape = (db: DatabaseSync) =>
      db
        .prepare("SELECT name, sql FROM sqlite_master WHERE name = 'ops_mcp_days'")
        .all<{ name: string; sql: string }>();
    assert.deepEqual(shape(fromLegacy), shape(fromSchema));
  } finally {
    fromLegacy.close();
    fromSchema.close();
  }
});

test('the label is bounded: a client-controlled name never becomes a row', () => {
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'site_rating' } }), 'site_rating');
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'initialize' }), 'initialize');
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 'tools/list');
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'ping' }), 'ping');
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'notification');
  assert.equal(mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'resources/list' }), 'method_other');
  assert.equal(
    mcpDayLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x'.repeat(500) } }),
    'tool_other',
    'an invented tool name is folded, never stored',
  );
  assert.equal(mcpDayLabel({ jsonrpc: '1.0', id: 1, method: 'initialize' }), 'invalid');
  assert.equal(mcpDayLabel(null), 'invalid');
  assert.equal(mcpDayLabel('nope'), 'invalid');
});

test('an error is a transport/protocol failure, not a tool business answer', () => {
  assert.equal(mcpDayIsError({ status: 400, body: { error: {} } }), true);
  assert.equal(mcpDayIsError({ status: 200, body: { error: { code: -32601 } } }), true);
  assert.equal(mcpDayIsError({ status: 200, body: { result: { isError: true } } }), false,
    'a tool that answered isError is a successful protocol call');
  assert.equal(mcpDayIsError({ status: 202, body: null }), false);
  assert.equal(mcpDayIsError({ status: 200, body: { result: {} } }), false);
});

test('records accumulate in memory and flush as one batched upsert', async () => {
  const { db, raw, close } = fresh();
  // A wall-clock base: `lastFlushAt` starts at 0, so the first record of an
  // idle isolate always flushes (0 is always older than any real clock).
  const base = Date.parse('2026-12-02T10:00:00.000Z');
  try {
    await recordMcpDay(db, { label: 'site_rating', error: false, now: base });
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ops_mcp_days').get<{ n: number }>().n, 1);

    // Within the window nothing is written: volume must not cost writes.
    await recordMcpDay(db, { label: 'site_rating', error: true, now: base + MCP_DAY_FLUSH_MS - 1 });
    await recordMcpDay(db, { label: 'site_rating', error: false, now: base + MCP_DAY_FLUSH_MS - 2 });
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ops_mcp_days').get<{ n: number }>().n, 1);

    // The next record past the window flushes everything pending.
    await recordMcpDay(db, { label: 'grade_distribution', error: false, now: base + MCP_DAY_FLUSH_MS });
    const rows = plain(raw
      .prepare('SELECT day, tool, calls, errors FROM ops_mcp_days ORDER BY tool')
      .all<{ day: string; tool: string; calls: number; errors: number }>());
    assert.deepEqual(rows, [
      { day: utcDay(base), tool: 'grade_distribution', calls: 1, errors: 0 },
      { day: utcDay(base), tool: 'site_rating', calls: 3, errors: 1 },
    ]);
  } finally {
    close();
  }
});

test('an unknown label is folded and a day rollover starts its own row', async () => {
  const { db, raw, close } = fresh();
  try {
    await recordMcpDay(db, { label: 'not-a-label', now: Date.parse('2026-12-02T10:00:00.000Z') });
    await flushMcpDays(db, Date.parse('2026-12-02T10:00:00.000Z'));
    await flushMcpDays(db, 0);
    const first = plain(raw.prepare('SELECT tool, calls FROM ops_mcp_days').all<{ tool: string; calls: number }>());
    assert.deepEqual(first, [{ tool: 'method_other', calls: 1 }]);

    // The next UTC day: the pending window carries its own day with it.
    const nextDay = Date.parse('2026-12-03T00:00:00.000Z');
    await recordMcpDay(db, { label: 'ping', now: nextDay });
    await flushMcpDays(db, nextDay);
    const rows = plain(raw.prepare('SELECT day, tool FROM ops_mcp_days ORDER BY day').all<{ day: string; tool: string }>());
    assert.equal(rows.length, 2, 'one row per day, not one shared counter');
    assert.notEqual(rows[0]!.day, rows[1]!.day);
  } finally {
    close();
  }
});

test('a failed flush keeps its counts pending instead of dropping them', async () => {
  resetMcpDayState();
  const failing = {
    async prepare() { throw new Error('d1 down'); },
    async batch() { throw new Error('d1 down'); },
    async exec() { throw new Error('d1 down'); },
  } as never;
  // Never throws: an observability counter must not fail the endpoint.
  const base = Date.parse('2026-12-02T10:00:00.000Z');
  await recordMcpDay(failing, { label: 'ping', now: base });
  await recordMcpDay(failing, { label: 'ping', now: base + MCP_DAY_FLUSH_MS * 2 });

  // The pending window survived the outage and lands on the next flush.
  const { db, raw, close } = freshFromPending();
  try {
    await flushMcpDays(db, base + MCP_DAY_FLUSH_MS * 3);
    const rows = plain(raw.prepare('SELECT tool, calls FROM ops_mcp_days').all<{ tool: string; calls: number }>());
    assert.deepEqual(rows, [{ tool: 'ping', calls: 2 }]);
  } finally {
    close();
    resetMcpDayState();
  }
});

test('POST /mcp counts a call and an error into today\'s row', async () => {
  const { db, raw, close } = fresh();
  try {
    const app = createApp({ db });
    const ok = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(ok.status, 200);

    const bad = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    });
    assert.equal(bad.status, 400);

    await flushMcpDays(db);
    const today = new Date().toISOString().slice(0, 10);
    const rows = plain(raw
      .prepare('SELECT tool, calls, errors FROM ops_mcp_days WHERE day = ? ORDER BY tool')
      .all<{ tool: string; calls: number; errors: number }>(today));
    assert.deepEqual(rows, [
      { tool: 'initialize', calls: 1, errors: 0 },
      { tool: 'invalid', calls: 1, errors: 1 },
    ]);

    const counted = await readMcpDays(db, today);
    assert.equal(counted.length, 2);
  } finally {
    close();
    resetMcpDayState();
  }
});
