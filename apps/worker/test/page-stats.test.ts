// test/page-stats.test.ts — the page-level beacon behind the home / category /
// search placements and the traffic fields it feeds on GET /api/v1/stats.
//
// Four things must hold:
//   * parity — schema.sql and migrations/page-stats.sql create the same table;
//   * whitelist — a client can only write rows for slots that exist (page ∈
//     home|category|search, key a real category slug), so a public endpoint
//     cannot grow the table;
//   * the write bound — the per-slot daily guard refuses the upsert past the
//     cap, and a per-IP limiter blunts one noisy client (both answer 204);
//   * additive stats — traffic and platform appear without changing the
//     meaning of the fields that were already public.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  clearPlatformStatsCache,
  createApp,
  PAGE_STATS_DAILY_BUDGET,
  PAGE_STATS_DAILY_CAP,
  PAGE_STATS_RATE_LIMIT,
  refreshPlatformStats,
} from '../src/index.ts';
import { readMonitorBoard, renderMonitorBoard } from '../src/admin-monitor.ts';
import { openSeededDb, SCHEMA_SQL } from './helpers.ts';

const migration = readFileSync(new URL('../migrations/page-stats.sql', import.meta.url), 'utf8');

/** The clock the monitor-board expectations are written against. */
const NOW = new Date('2026-11-25T12:00:00.000Z');

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** One app + its raw database. */
function freshApp() {
  const { db, raw } = openSeededDb();
  return { app: createApp({ db }), raw };
}

/** The page-beacon limiter is module-scoped and keyed by IP, so every request
 * gets its own address — a test must never spend another test's budget. */
let ipSeq = 0;
function beacon(app: ReturnType<typeof createApp>, query: string): Promise<Response> {
  ipSeq += 1;
  const ip = `10.${Math.floor(ipSeq / 250)}.${ipSeq % 250}.7`;
  return app.request(`/api/v1/pv/page?${query}`, {
    headers: { 'x-forwarded-for': ip },
  });
}

function readSlot(raw: DatabaseSync, page: string, key: string) {
  // node:sqlite hands back null-prototype rows; compare them as plain objects.
  const row = raw
    .prepare('SELECT views, visitors FROM page_stats WHERE page = ? AND key = ?')
    .get(page, key) as { views: number; visitors: number } | undefined;
  return row ? { ...row } : undefined;
}

function rowCount(raw: DatabaseSync): number {
  return (raw.prepare('SELECT COUNT(*) AS n FROM page_stats').get() as { n: number }).n;
}

describe('page_stats schema parity', () => {
  it('schema.sql carries the migration verbatim and the migration completes a legacy database', () => {
    assert.ok(SCHEMA_SQL.includes(migration), 'fresh schema must contain migrations/page-stats.sql');

    const fresh = new DatabaseSync(':memory:');
    try {
      fresh.exec(SCHEMA_SQL);
      fresh.exec(SCHEMA_SQL); // idempotent
      const table = fresh
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'page_stats'")
        .get<{ sql: string }>();
      assert.ok(table?.sql, 'fresh databases have the table');
    } finally {
      fresh.close();
    }

    // The legacy shape = schema.sql without this table: the migration must add
    // exactly the objects a fresh database has.
    const legacy = SCHEMA_SQL.replace(migration, '');
    assert.ok(!legacy.includes('page_stats'), 'the legacy shape really lacks the table');
    const fromLegacy = new DatabaseSync(':memory:');
    const fromSchema = new DatabaseSync(':memory:');
    try {
      fromLegacy.exec(legacy);
      assert.throws(() => fromLegacy.prepare('SELECT * FROM page_stats').all(), 'table is absent');
      fromLegacy.exec(migration);
      fromSchema.exec(SCHEMA_SQL);
      const shape = (db: DatabaseSync) =>
        db
          .prepare("SELECT name, sql FROM sqlite_master WHERE name = 'page_stats'")
          .all<{ name: string; sql: string }>();
      assert.deepEqual(shape(fromLegacy), shape(fromSchema));
    } finally {
      fromLegacy.close();
      fromSchema.close();
    }
  });
});

describe('POST /api/v1/pv/page', () => {
  it('counts a raw view and a fresh visitor, and keeps them apart on repeat views', async () => {
    const { app, raw } = freshApp();

    const first = await beacon(app, 'page=home&fresh=1');
    assert.equal(first.status, 204, 'the beacon never fails visibly');
    assert.equal(first.headers.get('content-type'), 'image/gif');
    assert.equal(first.body, null, '204 carries no body (Fetch standard)');

    let row = readSlot(raw, 'home', '');
    assert.deepEqual(row, { views: 1, visitors: 1 });

    // A second load the same day: views grow, the deduplicated visitor does not.
    await beacon(app, 'page=home&fresh=0');
    row = readSlot(raw, 'home', '');
    assert.deepEqual(row, { views: 2, visitors: 1 });

    // GET works too (the pixel form of the same beacon).
    await app.request('/api/v1/pv/page?page=home&fresh=1', {
      headers: { 'x-forwarded-for': '10.9.9.9' },
    });
    assert.deepEqual(readSlot(raw, 'home', ''), { views: 3, visitors: 2 });
  });

  it('writes a category slot only when the slug exists, and normalises the key', async () => {
    const { app, raw } = freshApp();

    await beacon(app, 'page=category&key=news&fresh=1');
    assert.deepEqual(readSlot(raw, 'category', 'news'), { views: 1, visitors: 1 });

    // Unknown slug → 204, nothing written (the whitelist bounds the table).
    const unknown = await beacon(app, 'page=category&key=not-a-category&fresh=1');
    assert.equal(unknown.status, 204);
    assert.equal(rowCount(raw), 1, 'only the real category produced a row');

    // A hostile key can never reach the primary key either.
    await beacon(app, 'page=category&key=DROP%20TABLE%20page_stats&fresh=1');
    await beacon(app, 'page=category&key=' + encodeURIComponent('x'.repeat(200)) + '&fresh=1');
    assert.equal(rowCount(raw), 1, 'pattern + whitelist both reject junk keys');

    // home/search never carry a key: whatever arrives is normalised to ''.
    await beacon(app, 'page=search&key=news&fresh=1');
    assert.deepEqual(readSlot(raw, 'search', ''), { views: 1, visitors: 1 });
    assert.equal(readSlot(raw, 'search', 'news'), undefined);
  });

  it('answers 204 without writing for an unknown or missing page', async () => {
    const { app, raw } = freshApp();

    for (const query of ['page=bogus&fresh=1', 'fresh=1', 'page=&fresh=1', '']) {
      const res = await beacon(app, query);
      assert.equal(res.status, 204, `204 for "${query}"`);
    }
    assert.equal(rowCount(raw), 0, 'no rows written for uncounted requests');
  });

  it('stops writing at the per-slot daily cap', async () => {
    const { app, raw } = freshApp();
    raw
      .prepare('INSERT INTO page_stats (day, page, key, views, visitors) VALUES (?, ?, ?, ?, ?)')
      .run(today(), 'home', '', PAGE_STATS_DAILY_CAP, PAGE_STATS_DAILY_CAP);

    const capped = await beacon(app, 'page=home&fresh=1');
    assert.equal(capped.status, 204, 'a capped view still answers 204');
    assert.deepEqual(readSlot(raw, 'home', ''), {
      views: PAGE_STATS_DAILY_CAP,
      visitors: PAGE_STATS_DAILY_CAP,
    }, 'no row written once capped — a capped view costs zero D1 writes');
  });

  it('starts again on a new UTC day even after a capped day', async () => {
    const { app, raw } = freshApp();
    raw
      .prepare('INSERT INTO page_stats (day, page, key, views, visitors) VALUES (?, ?, ?, ?, ?)')
      .run(new Date(Date.now() - 86400000).toISOString().slice(0, 10), 'home', '',
        PAGE_STATS_DAILY_CAP, PAGE_STATS_DAILY_CAP);

    const res = await beacon(app, 'page=home&fresh=1');
    assert.equal(res.status, 204);
    const todayRow = raw
      .prepare('SELECT views, visitors FROM page_stats WHERE day = ? AND page = ? AND key = ?')
      .get(today(), 'home', '') as { views: number; visitors: number };
    assert.deepEqual({ ...todayRow }, { views: 1, visitors: 1 },
      'yesterday at cap must not freeze today — the day is part of the primary key');
  });

  it('refuses every slot once the global daily budget is spent', async () => {
    const { app, raw } = freshApp();
    // Spread the budget over four slots, each well under its own per-slot cap:
    // only the GLOBAL guard can be what stops the write here.
    const perSlot = Math.ceil(PAGE_STATS_DAILY_BUDGET / 4);
    assert.ok(perSlot < PAGE_STATS_DAILY_CAP, 'the fixture stays under the per-slot cap');
    for (const [page, key] of [
      ['home', ''],
      ['search', ''],
      ['category', 'news'],
      ['category', 'dev-tools'],
    ]) {
      raw
        .prepare('INSERT INTO page_stats (day, page, key, views, visitors) VALUES (?, ?, ?, ?, ?)')
        .run(today(), page, key, perSlot, 0);
    }

    const refused = await beacon(app, 'page=home&fresh=1');
    assert.equal(refused.status, 204, 'a refused beacon still answers 204');
    assert.equal(
      readSlot(raw, 'home', '')!.views,
      perSlot,
      'the global budget stops the write — no row is touched',
    );
    // The INSERT path is guarded too: a slot that has no row yet cannot open
    // one once the budget is spent (this is the branch a read-then-write check
    // would have raced on).
    const freshSlot = await beacon(app, 'page=category&key=tech&fresh=1');
    assert.equal(freshSlot.status, 204);
    assert.equal(readSlot(raw, 'category', 'tech'), undefined, 'no new slot row while the budget is spent');
    assert.equal(rowCount(raw), 4, 'no new slot row appears either');
  });

  it('blunts one loud client with the per-IP limiter, still answering 204', async () => {
    const { app, raw } = freshApp();
    const ip = '172.16.0.99';
    const call = () =>
      app.request('/api/v1/pv/page?page=home&fresh=1', { headers: { 'x-forwarded-for': ip } });

    for (let i = 0; i < PAGE_STATS_RATE_LIMIT; i++) {
      const res = await call();
      assert.equal(res.status, 204);
    }
    const over = await call();
    assert.equal(over.status, 204, 'a limited beacon still answers 204');
    assert.equal(readSlot(raw, 'home', '')!.views, PAGE_STATS_RATE_LIMIT, 'the limited view is not written');
  });
});

describe('GET /api/v1/stats — traffic and platform fields', () => {
  it('adds traffic and platform without changing the published fields', async () => {
    clearPlatformStatsCache();
    const { db, raw } = openSeededDb();
    raw
      .prepare("INSERT INTO page_views (domain, views, today_views, counted_on) VALUES ('example.com', 12, 3, '2026-11-18')")
      .run();
    raw
      .prepare("INSERT INTO page_stats (day, page, key, views, visitors) VALUES ('2026-11-24', 'home', '', 40, 30)")
      .run();
    raw
      .prepare("INSERT INTO page_stats (day, page, key, views, visitors) VALUES ('2026-11-25', 'category', 'news', 7, 5)")
      .run();
    raw
      .prepare('INSERT INTO badge_referrers (day, host, hits) VALUES (?, ?, ?)')
      .run(new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10), 'a.example', 2);
    // The GET never counts: seed the snapshot the way worker.daily does.
    await refreshPlatformStats(db);

    const res = await createApp({ db }).request('/api/v1/stats');
    assert.equal(res.status, 200);
    const body = await res.json();

    // Old fields keep their exact meaning and value.
    assert.equal(body.total, 5);
    assert.equal(body.verified, 1);
    assert.equal(body.total_views, 12, 'total_views stays the detail-page counter');
    assert.deepEqual(body.grades, { A: 1, B: 1, C: 1, D: 0, F: 1 });

    assert.deepEqual(body.traffic, {
      detail_visits: 12,
      detail_domains: 1,
      browse_visits: 35,
      browse_views: 47,
      since: '2026-11-24',
    });
    assert.deepEqual(body.platform, {
      scans: 2,
      evidence: 2,
      badge_hosts_7d: 1,
      submissions: 0,
    });
  });

  it('reports zeros and a null since before any page beacon has run', async () => {
    clearPlatformStatsCache();
    const { db } = openSeededDb();
    await refreshPlatformStats(db); // the platform group needs a seeded snapshot, not a COUNT
    const res = await createApp({ db }).request('/api/v1/stats');
    const body = await res.json();
    assert.deepEqual(body.traffic, {
      detail_visits: 0,
      detail_domains: 0,
      browse_visits: 0,
      browse_views: 0,
      since: null,
    });
    assert.deepEqual(body.platform, { scans: 2, evidence: 2, badge_hosts_7d: 0, submissions: 0 });
  });

  it('never counts on the read path: memo, then snapshot-or-null, then refresh visibility', async () => {
    clearPlatformStatsCache();
    const realNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;
    try {
      // (1) A refreshed snapshot answers (evidence=2).
      const first = openSeededDb();
      await refreshPlatformStats(first.db);
      const a = await (await createApp({ db: first.db }).request('/api/v1/stats')).json();
      assert.equal(a.platform.evidence, 2);

      // (2) A different database with one more evidence row and NO snapshot:
      // within the 60s TTL the memo answers, so the new row is not visible —
      // the request never even touches this database.
      const second = openSeededDb();
      second.raw
        .prepare('INSERT INTO evidence (scan_id, check_id, status, points, max_points, evidence_type, evidence_ref) VALUES (1, ?, ?, 1, 1, ?, ?)')
        .run('l1.test', 'pass', 'http-head', '/');
      second.raw.prepare('DELETE FROM stats_snapshot').run(); // proof: the memo, not the table, answered
      const b = await (await createApp({ db: second.db }).request('/api/v1/stats')).json();
      assert.equal(b.platform.evidence, 2, 'within the TTL the cache answers');

      // (3) Past the TTL the memo expires — and the GET still never counts:
      // the snapshot is gone, so it reports null although evidence=3 exists.
      offsetMs = 61_000;
      const c = await (await createApp({ db: second.db }).request('/api/v1/stats')).json();
      assert.equal(c.platform, null, 'no snapshot → null, never a live COUNT');

      // (4) The cron writer seeds the table and clears the memo: the fresh
      // value is visible on the very next request, no waiting out the TTL.
      await refreshPlatformStats(second.db);
      const d = await (await createApp({ db: second.db }).request('/api/v1/stats')).json();
      assert.equal(d.platform.evidence, 3, 'refreshPlatformStats output is served immediately');
    } finally {
      Date.now = realNow;
      clearPlatformStatsCache();
    }
  });

  it('reports null (not zeros) when the page-level counter is missing', async () => {
    clearPlatformStatsCache();
    const { db, raw } = openSeededDb();
    raw.exec('DROP TABLE page_stats');
    await refreshPlatformStats(db); // seed the snapshot: the platform group does not depend on page_stats

    const res = await createApp({ db }).request('/api/v1/stats');
    assert.equal(res.status, 200, 'the endpoint still answers — the homepage build depends on it');
    const body = await res.json();
    assert.equal(body.traffic, null, 'an unavailable counter is null, never a fabricated zero');
    assert.deepEqual(
      body.platform,
      { scans: 2, evidence: 2, badge_hosts_7d: 0, submissions: 0 },
      'the platform group does not depend on page_stats',
    );
    assert.equal(body.total_views, 0, 'the legacy field is untouched');
  });
});

describe('/admin/monitor — page traffic block', () => {
  it('aggregates the window per page and per slot and zero-fills the days', async () => {
    const { db, raw } = openSeededDb();
    const seed = (day: string, page: string, key: string, views: number, visitors: number) => {
      raw
        .prepare('INSERT INTO page_stats (day, page, key, views, visitors) VALUES (?, ?, ?, ?, ?)')
        .run(day, page, key, views, visitors);
    };
    // Inside the 14-day window [2026-11-12, 2026-11-25]…
    seed('2026-11-24', 'home', '', 40, 30);
    seed('2026-11-25', 'home', '', 10, 8);
    seed('2026-11-25', 'category', 'news', 7, 5);
    // …and one day outside it, which must not be counted.
    seed('2026-10-01', 'home', '', 999, 999);

    const board = await readMonitorBoard(db, NOW);
    const page = board.pageTraffic;
    assert.equal(page.windowDays, 14);
    assert.equal(page.views, 57, 'only the windowed rows count');
    assert.equal(page.visitors, 43);
    assert.equal(page.todayViews, 17);
    assert.equal(page.todayVisitors, 13);
    assert.deepEqual(page.byPage, [
      { page: 'home', views: 50, visitors: 38 },
      { page: 'category', views: 7, visitors: 5 },
    ]);
    assert.deepEqual(page.slots, [
      { page: 'home', key: '', views: 50, visitors: 38 },
      { page: 'category', key: 'news', views: 7, visitors: 5 },
    ]);
    assert.equal(page.slotCount, 2, 'the distinct slot count is measured, not taken from the top-20 page');
    assert.equal(page.days.length, 14, 'the window is zero-filled, never gapped');
    assert.equal(page.days[0]!.day, '2026-11-25', 'newest first');
    assert.deepEqual(page.days[0], { day: '2026-11-25', views: 17, visitors: 13 });
    assert.deepEqual(page.days[1], { day: '2026-11-24', views: 40, visitors: 30 });
    assert.deepEqual(page.days[2], { day: '2026-11-23', views: 0, visitors: 0 });
    assert.equal(page.days[page.days.length - 1]!.day, '2026-11-12');

    const html = String(renderMonitorBoard(board));
    assert.ok(html.includes('页面与广告位流量'), 'the block is on the board');
    assert.ok(html.includes('全站每日预算'), 'the write-budget口径 is documented');
    assert.ok(html.includes('ad_event_days'), 'page loads are told apart from real ad impressions');
  });

  it('counts every active slot even when the detail table only shows the top 20', async () => {
    const { db, raw } = openSeededDb();
    const day = '2026-11-25';
    // 21 distinct slots, all inside the window — the headline count must not
    // be taken from the length of the top-20 detail list.
    for (let i = 1; i <= 21; i++) {
      raw
        .prepare('INSERT INTO page_stats (day, page, key, views, visitors) VALUES (?, ?, ?, ?, ?)')
        .run(day, i <= 20 ? 'category' : 'search', `slot-${String(i).padStart(2, '0')}`, i, i);
    }

    const board = await readMonitorBoard(db, NOW);
    assert.equal(board.pageTraffic.slotCount, 21, 'the distinct count covers every slot');
    assert.equal(board.pageTraffic.slots.length, 20, 'the detail table stays capped at 20');
  });
});
