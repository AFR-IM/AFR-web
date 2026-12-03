// test/stats-snapshot.test.ts — the materialised platform aggregate behind
// GET /api/v1/stats (`stats_snapshot`, single row).
//
// Five things must hold:
//   * parity — schema.sql and migrations/stats-snapshot.sql create the same
//     table, and the migration completes a legacy database;
//   * the read path — a public GET NEVER runs the four full-table COUNTs
//     (~233k row reads; 10 of them burned 47% of the free-tier daily quota
//     on 2026-12-03): a snapshot at most 24h old is served as-is, one up to
//     72h old is served *stale* (stale beats blank), and anything older /
//     missing / corrupt reports `platform: null`;
//   * the writer — refreshPlatformStats() upserts the correct payload, is
//     idempotent, and drops the in-process memo so the cron's fresh numbers
//     are visible immediately;
//   * degradation — without the table the endpoint still answers 200 with
//     `platform: null`, never a fabricated zero and never a live COUNT.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  clearPlatformStatsCache,
  createApp,
  refreshPlatformStats,
  type PlatformStats,
} from '../src/index.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(
  new URL('../migrations/stats-snapshot.sql', import.meta.url),
  'utf8',
);

/** What a live COUNT returns against the standard fixture: 2 scans, 2
 * evidence rows, no submissions, no badge referrers. The read path must
 * never produce this without a refresh — the fixture disagrees with the
 * snapshot values below on purpose. */
const LIVE: PlatformStats = { scans: 2, evidence: 2, submissions: 0, badge_hosts_7d: 0 };

/** A snapshot payload that cannot come from the fixture: if the endpoint
 * ever answers with these numbers, the COUNT ran (or the row was served). */
const SNAPSHOT: PlatformStats = { scans: 999, evidence: 999, submissions: 999, badge_hosts_7d: 999 };

/** Write (or replace) the single snapshot row. */
function writeSnapshot(raw: DatabaseSync, payload: string, computedAt: string): void {
  raw
    .prepare(
      'INSERT INTO stats_snapshot (id, payload, computed_at) VALUES (1, ?, ?) ' +
        'ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, computed_at = excluded.computed_at',
    )
    .run(payload, computedAt);
}

/** Age a snapshot by rewriting `computed_at` only. */
function ageSnapshot(raw: DatabaseSync, hours: number): void {
  writeSnapshot(
    raw,
    JSON.stringify({ scans: 7, evidence: 7, submissions: 7, badge_hosts_7d: 7 }),
    new Date(Date.now() - hours * 3600_000).toISOString(),
  );
}

/** Read the row back as a plain object (node:sqlite rows are null-prototype). */
function readSnapshot(raw: DatabaseSync): { payload: string; computed_at: string } | undefined {
  const row = raw
    .prepare('SELECT payload, computed_at FROM stats_snapshot WHERE id = 1')
    .get() as { payload: string; computed_at: string } | undefined;
  return row ? { payload: row.payload, computed_at: row.computed_at } : undefined;
}

/** One stats request against a fresh app, with the process memo dropped first. */
async function stats(db: ReturnType<typeof openSeededDb>['db']): Promise<{ platform: unknown; total: number }> {
  clearPlatformStatsCache();
  const res = await createApp({ db }).request('/api/v1/stats');
  assert.equal(res.status, 200);
  return (await res.json()) as { platform: unknown; total: number };
}

describe('stats_snapshot schema parity', () => {
  it('schema.sql carries the migration verbatim and the migration completes a legacy database', () => {
    assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain migrations/stats-snapshot.sql');

    const fresh = new DatabaseSync(':memory:');
    try {
      fresh.exec(SCHEMA_SQL);
      fresh.exec(SCHEMA_SQL); // idempotent
      const table = fresh
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stats_snapshot'")
        .get<{ sql: string }>();
      assert.ok(table?.sql, 'fresh databases have the table');
    } finally {
      fresh.close();
    }

    // The legacy shape = schema.sql without this table: the migration must add
    // exactly the objects a fresh database has.
    const legacy = SCHEMA_SQL.replace(migration, '');
    assert.ok(!legacy.includes('stats_snapshot'), 'the legacy shape really lacks the table');
    const fromLegacy = new DatabaseSync(':memory:');
    const fromSchema = new DatabaseSync(':memory:');
    try {
      fromLegacy.exec(legacy);
      assert.throws(() => fromLegacy.prepare('SELECT * FROM stats_snapshot').all(), 'table is absent');
      fromLegacy.exec(migration);
      fromSchema.exec(SCHEMA_SQL);
      const shape = (db: DatabaseSync) =>
        db
          .prepare("SELECT name, sql FROM sqlite_master WHERE name = 'stats_snapshot'")
          .all<{ name: string; sql: string }>();
      assert.deepEqual(shape(fromLegacy), shape(fromSchema));
    } finally {
      fromLegacy.close();
      fromSchema.close();
    }
  });
});

describe('GET /api/v1/stats — stats_snapshot read path (never a COUNT)', () => {
  it('serves a fresh snapshot (<=24h) as-is, without ever reaching the live COUNT', async () => {
    const { db, raw } = openSeededDb();
    writeSnapshot(raw, JSON.stringify(SNAPSHOT), new Date().toISOString());

    const body = await stats(db);
    assert.deepEqual(body.platform, SNAPSHOT, 'the snapshot answers even though the tables disagree');
    // The tables really do disagree — had the COUNT run, it would say 2.
    const evidence = raw.prepare('SELECT COUNT(*) AS n FROM evidence').get() as { n: number };
    assert.equal(evidence.n, LIVE.evidence, 'fixture unchanged: the 999 came from the snapshot');
  });

  it('serves a bounded-stale snapshot (25h) — stale numbers beat a blank block', async () => {
    const { db, raw } = openSeededDb();
    const stalePayload = JSON.stringify({ scans: 7, evidence: 7, submissions: 7, badge_hosts_7d: 7 });
    const staleAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    writeSnapshot(raw, stalePayload, staleAt);

    const body = await stats(db);
    assert.deepEqual(
      body.platform,
      { scans: 7, evidence: 7, submissions: 7, badge_hosts_7d: 7 },
      'past 24h the stale payload is still served — not null, and not the live COUNT (which would say 2)',
    );

    const row = readSnapshot(raw);
    assert.ok(row, 'the row is still there');
    assert.equal(row.computed_at, staleAt, 'the read path never writes computed_at');
    assert.equal(row.payload, stalePayload, 'the read path never rewrites the payload');
  });

  it('reports null past the 72h ceiling even though the tables can be counted', async () => {
    const { db, raw } = openSeededDb();
    ageSnapshot(raw, 73);

    const body = await stats(db);
    assert.equal(body.platform, null, 'older than the ceiling → null, never a live COUNT');
    const evidence = raw.prepare('SELECT COUNT(*) AS n FROM evidence').get() as { n: number };
    assert.equal(evidence.n, LIVE.evidence, 'proof: the COUNT was available and still did not run');
    assert.equal(body.total, 5, 'the other stats still report');
  });

  it('reports null when the snapshot table or row is missing — a GET never counts', async () => {
    // (a) snapshot table gone → null (the fixture's evidence=2 stays uncounted).
    const a = openSeededDb();
    a.raw.exec('DROP TABLE stats_snapshot');
    const bodyA = await stats(a.db);
    assert.equal(bodyA.platform, null, 'no table → null, not a fallback COUNT');
    assert.equal(bodyA.total, 5, 'the other stats still report');

    // (b) table present but the single row is gone → null as well.
    const b = openSeededDb();
    b.raw.prepare('DELETE FROM stats_snapshot').run();
    const bodyB = await stats(b.db);
    assert.equal(bodyB.platform, null, 'no row → null');
    const evidence = b.raw.prepare('SELECT COUNT(*) AS n FROM evidence').get() as { n: number };
    assert.equal(evidence.n, LIVE.evidence, 'proof: evidence=2 exists and the endpoint still says null');
  });

  it('treats a corrupt payload, an illegal field or a bad clock as unavailable', async () => {
    const { db, raw } = openSeededDb();
    const now = new Date().toISOString();
    const cases: Array<[string, string, string]> = [
      // label, payload, computed_at
      ['truncated JSON', '{"scans":2,"evidence":', now],
      ['a non-number field', JSON.stringify({ scans: 2, evidence: 'two', submissions: 0, badge_hosts_7d: 0 }), now],
      ['a fractional count', JSON.stringify({ scans: 2, evidence: 2.5, submissions: 0, badge_hosts_7d: 0 }), now],
      ['a negative count', JSON.stringify({ scans: -1, evidence: 2, submissions: 0, badge_hosts_7d: 0 }), now],
      ['a missing field', JSON.stringify({ scans: 2, evidence: 2, submissions: 0 }), now],
      ['an unparseable clock', JSON.stringify(LIVE), 'not-a-date'],
    ];
    for (const [label, payload, computedAt] of cases) {
      writeSnapshot(raw, payload, computedAt);
      const body = await stats(db);
      assert.equal(body.platform, null, `${label} → null, never a fabricated zero and never a COUNT`);
    }
    // Nothing was written back either: the corrupt row is exactly as it was.
    const row = readSnapshot(raw);
    assert.equal(row?.payload, JSON.stringify(LIVE), 'the read path never repairs or rewrites the row');
    assert.equal(row?.computed_at, 'not-a-date');
  });
});

describe('refreshPlatformStats — the cron writer', () => {
  it('upserts the correct payload and stays idempotent across runs', async () => {
    const { db, raw } = openSeededDb();

    const first = new Date('2026-12-03T00:15:00.000Z');
    await refreshPlatformStats(db, first);
    let row = readSnapshot(raw);
    assert.ok(row, 'the row exists after the first refresh');
    assert.deepEqual(JSON.parse(row.payload), LIVE, 'the four counters are persisted verbatim');
    assert.equal(row.computed_at, first.toISOString());

    // Second run replaces the same row (single-row materialised view, not a
    // log) and moves computed_at forward.
    const second = new Date('2026-12-04T00:15:00.000Z');
    await refreshPlatformStats(db, second);
    row = readSnapshot(raw);
    assert.ok(row, 'the row still exists');
    assert.deepEqual(JSON.parse(row.payload), LIVE, 'the payload is recomputed, not appended');
    assert.equal(row.computed_at, second.toISOString(), 'computed_at tracks the newest run');
    const rows = raw.prepare('SELECT COUNT(*) AS n FROM stats_snapshot').get() as { n: number };
    assert.equal(rows.n, 1, 'still exactly one row');
  });

  it('drops the read memo so the cron-fresh numbers show immediately', async () => {
    const { db, raw } = openSeededDb();
    const now = new Date().toISOString();
    writeSnapshot(raw, JSON.stringify(SNAPSHOT), now);

    // First request: memoises the 999 snapshot.
    const before = await stats(db);
    assert.deepEqual(before.platform, SNAPSHOT);

    // Replace the row behind the memo's back: the 60s memo still answers 999.
    const other: PlatformStats = { scans: 111, evidence: 111, submissions: 111, badge_hosts_7d: 111 };
    writeSnapshot(raw, JSON.stringify(other), now);
    const memoised = await (await createApp({ db }).request('/api/v1/stats')).json() as { platform: PlatformStats };
    assert.equal(memoised.platform.evidence, 999, 'within the TTL the memo answers, the table is not read');

    // The cron writer: recomputes from the tables AND clears the memo, so the
    // very next request serves the fresh row without waiting out the 60s.
    await refreshPlatformStats(db, new Date());
    const after = await (await createApp({ db }).request('/api/v1/stats')).json() as { platform: PlatformStats };
    assert.deepEqual(after.platform, LIVE, 'refreshed numbers are visible on the next request');
    const row = readSnapshot(raw);
    assert.ok(row);
    assert.deepEqual(JSON.parse(row.payload), LIVE, 'the writer overwrote the stale payload');
  });

  it('the cron-written snapshot then serves the endpoint even after the data moves', async () => {
    const { db, raw } = openSeededDb();
    await refreshPlatformStats(db, new Date());

    // Data changes after the refresh: the endpoint reports the refreshed
    // numbers (this is the whole point — no COUNT runs on the read path).
    raw
      .prepare(
        `INSERT INTO evidence (scan_id, check_id, status, points, max_points, evidence_type, evidence_ref)
         VALUES (1, 'l2.extra', 'pass', 1, 1, 'http-head', '/')`,
      )
      .run();
    const body = await stats(db);
    assert.deepEqual(body.platform, LIVE, 'served from the snapshot, not from the changed table');
  });

  it('persists nothing when the COUNT itself cannot run', async () => {
    const { db, raw } = openSeededDb();
    raw.exec('DROP TABLE badge_referrers');
    await refreshPlatformStats(db, new Date());
    assert.equal(readSnapshot(raw), undefined, 'a failed COUNT never writes a partial snapshot');
  });
});
