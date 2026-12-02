// test/admin-score-delta.test.ts — the score-jump review board (SSOT item 18
// domain A, coverage audit P1-8): the two most recent scans of a domain are
// compared, |Δ| ≥ 20 is listed biggest-first, and the page is read-only.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readScoreDeltas, DELTA_MIN, DELTA_WINDOW } from '../src/admin-deltas.ts';
import { createApp } from '../src/index.ts';
import { openSeededDb } from './helpers.ts';

const base = 'https://afr.im';
const env = {
  ADMIN_LOGIN_EMAIL: 'operator@example.com',
  ADMIN_LOGIN_SECRET: 'ab'.repeat(32),
  QUEUE_TOKEN: 'queue-token-value',
};

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request(base + '/admin/login', {
    method: 'POST',
    headers: { Origin: base },
    body: new URLSearchParams({ email: env.ADMIN_LOGIN_EMAIL, password: env.ADMIN_LOGIN_SECRET }),
  }, env);
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

function addSite(raw: DatabaseSync, domain: string): void {
  raw
    .prepare(
      `INSERT INTO sites (domain, title, lang, category_id, grade, score_total, status, created_at, updated_at, scanned_at)
       VALUES (?, ?, 'en', NULL, 'B', NULL, 'active', '2026-11-01T00:00:00.000Z', '2026-11-10T00:00:00.000Z', '2026-11-10T10:00:00.000Z')`,
    )
    .run(domain, domain);
}

function addScan(
  raw: DatabaseSync,
  domain: string,
  score: number,
  finishedAt: string,
  engine = 'afr-1.6.0',
): void {
  raw
    .prepare(
      `INSERT INTO scans (domain, engine_version, score_total, score_l1, score_l2, score_l3, grade,
                          snapshot_path, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(domain, engine, score, Math.round(score / 3), Math.round(score / 3), Math.round(score / 3), 'B',
      `scans/2026/11/10/${domain}-${finishedAt}.json`, finishedAt, finishedAt);
}

/** Two recent scans per domain with the deltas the board must (not) report. */
function seedJumps(raw: DatabaseSync): void {
  // The seeded example.com pair (92 → 88, |Δ| = 4) stays below the threshold.
  for (const domain of ['jump.example', 'drop.example', 'flat.example']) addSite(raw, domain);
  // An older third scan must not take part: only the newest two rows (by id)
  // are compared, so it goes in first.
  addScan(raw, 'jump.example', 10, '2026-11-01T10:00:00.000Z', 'afr-1.0.0');
  addScan(raw, 'jump.example', 50, '2026-11-08T10:00:00.000Z', 'afr-1.5.0');
  addScan(raw, 'jump.example', 90, '2026-11-10T10:00:00.000Z', 'afr-1.6.0');
  addScan(raw, 'drop.example', 95, '2026-11-08T11:00:00.000Z');
  addScan(raw, 'drop.example', 60, '2026-11-10T11:00:00.000Z');
  addScan(raw, 'flat.example', 70, '2026-11-08T12:00:00.000Z');
  addScan(raw, 'flat.example', 70, '2026-11-10T12:00:00.000Z');
}

test('only the two newest scans are compared, |Δ| ≥ 20, biggest first', async () => {
  const { db, raw } = openSeededDb();
  seedJumps(raw);

  const board = await readScoreDeltas(db);
  assert.equal(board.total, 2);
  assert.deepEqual(board.rows.map(row => row.domain), ['jump.example', 'drop.example']);
  assert.deepEqual(board.rows.map(row => row.delta), [40, 35]);
  assert.deepEqual(board.rows.map(row => [row.prev_score, row.cur_score]), [[50, 90], [95, 60]]);
  assert.equal(board.rows[0]!.prev_at, '2026-11-08T10:00:00.000Z');
  assert.equal(board.rows[0]!.cur_at, '2026-11-10T10:00:00.000Z');
  assert.equal(board.rows[0]!.prev_engine, 'afr-1.5.0');
  assert.equal(board.rows[0]!.cur_engine, 'afr-1.6.0');
  // example.com (Δ4) and flat.example (Δ0) are below the SSOT threshold.
  assert.ok(!board.rows.some(row => row.domain === 'example.com'));
  assert.ok(!board.rows.some(row => row.domain === 'flat.example'));
  assert.equal(board.page, 1);
  assert.equal(board.pages, 1);
});

test('an out-of-range page clamps instead of failing', async () => {
  const { db, raw } = openSeededDb();
  seedJumps(raw);
  const board = await readScoreDeltas(db, { page: 99 });
  assert.equal(board.page, 1);
  assert.equal(board.rows.length, 2);
  const empty = await readScoreDeltas(db, { page: Number.NaN });
  assert.equal(empty.page, 1);
});

test('the page renders the jumps, the direction, the link and the query note', async t => {
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());
  seedJumps(raw);
  const app = createApp({ db });
  const cookie = await login(app);

  const anonymous = await app.request(base + '/admin/score-deltas', undefined, env);
  assert.equal(anonymous.status, 401);

  const response = await app.request(base + '/admin/score-deltas', { headers: { Cookie: cookie } }, env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /jump\.example/);
  assert.match(html, /drop\.example/);
  assert.match(html, /↑ 40/);
  assert.match(html, /↓ 35/);
  assert.match(html, /href="\/site\/jump\.example\/"/, 'the domain links to the public detail page');
  assert.match(html, /afr-1\.5\.0/, 'the previous engine version is shown when it differs');
  assert.ok(html.includes(String(DELTA_WINDOW)), 'the page states the query window');
  assert.ok(html.includes(`|Δ| ≥ ${DELTA_MIN}`), 'the page states the threshold');
  // Read-only board: no write form at all.
  assert.ok(!html.includes('/admin/score-deltas" method="post"'));
});
