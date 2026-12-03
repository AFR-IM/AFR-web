// test/d1-sync.test.ts — snapshot → D1 upsert with a fake fetch (no network).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Grade } from '../../../packages/shared/src/index.ts';
import { DATA_REPO_RAW, type Snapshot, syncDate } from '../src/d1-sync.ts';
import { createApp, type WorkerEnv } from '../src/index.ts';
import { openSeededDb } from './helpers.ts';

const DATE = '2026/11/10';
const LISTING_URL = `https://api.github.com/repos/AFR-IM/AFR-data/git/trees/main:scans/${DATE}`;
const SNAPSHOT_PATH = `scans/${DATE}/acme.dev.json`;

/** Content-sensitive fake of a git blob sha (changes when the payload changes) */
function fakeSha(value: unknown): string {
  const s = JSON.stringify(value);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/** Fixture shaped like a real AFR-data snapshot ({ signals, afr }) */
function makeSnapshot(score: number, grade: Grade): Snapshot {
  return {
    signals: {
      domain: 'acme.dev',
      fetchedAt: '2026-11-10T11:42:36.513Z',
      scannerVersion: 'scanner-0.1.0',
    },
    afr: {
      domain: 'acme.dev',
      engineVersion: 'afr-1.0.0',
      scannerVersion: 'scanner-0.1.0',
      scannedAt: '2026-11-10T11:42:36.513Z',
      score,
      grade,
      strategyTag: 'Middle-Path',
      layers: [
        {
          layer: 'L1',
          name: 'Reachable',
          awarded: 30,
          max: 35,
          checks: [
            {
              id: 'A1.gptbot',
              layer: 'L1',
              name: 'robots allows GPTBot',
              awarded: 3,
              max: 3,
              status: 'pass',
              evidence: { source: 'robots.txt', detail: 'User-agent: GPTBot / Allow: /' },
            },
            { id: 'A2.nojs', layer: 'L1', name: 'no JS wall', awarded: 3, max: 3, status: 'pass' },
          ],
        },
        {
          layer: 'L2',
          name: 'Legible',
          awarded: 30,
          max: 40,
          checks: [
            {
              id: 'B1.llms-txt',
              layer: 'L2',
              name: 'llms.txt exists',
              awarded: 0,
              max: 8,
              status: 'fail',
              evidence: { source: 'GET /llms.txt', detail: 'HTTP 404' },
            },
          ],
        },
        { layer: 'L3', name: 'Actionable', awarded: 15, max: 25, checks: [] },
      ],
      breakdown: { 'A1.gptbot': 3, 'A2.nojs': 3 },
    },
  };
}

interface FakeFetchOptions {
  listingStatus?: number;
  /** Snapshot path → payload; a path mapped to null returns HTTP 404 */
  files?: Record<string, unknown>;
  /** Skip raw fetches entirely (asserts sha-skip behaviour) */
  noRaw?: boolean;
}

function fakeFetch(options: FakeFetchOptions = {}) {
  const calls: string[] = [];
  const files = options.files ?? { [SNAPSHOT_PATH]: makeSnapshot(87, 'B') };
  const impl = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://api.github.com/repos/AFR-IM/AFR-data/git/trees/main:scans/')) {
      if (options.listingStatus && options.listingStatus >= 400) {
        return new Response('boom', { status: options.listingStatus });
      }
      // Git Trees shape: entries are relative to the queried subtree (bare
      // filenames), each carrying its blob sha; truncated=false.
      const tree = Object.keys(files)
        .sort()
        .map((path) => ({ path: path.split('/').pop(), type: 'blob', sha: fakeSha(files[path]) }));
      return Response.json({ sha: 'roottree', tree, truncated: false });
    }
    if (!options.noRaw && url.startsWith(`${DATA_REPO_RAW}/`)) {
      const path = url.slice(DATA_REPO_RAW.length + 1);
      if (path in files && files[path] !== null) return Response.json(files[path]);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

describe('release sync endpoint', () => {
  it('rejects a mutable ref and reports failed paths against the pinned page', async () => {
    const { db } = openSeededDb();
    const sha = 'b'.repeat(40);
    const paths: string[] = [];
    const app = createApp({ db, async fetchImpl(input) {
      const url = String(input);
      paths.push(url);
      if (url.includes('/git/trees/')) {
        return Response.json({ tree: [{ type: 'blob', path: 'acme.dev.json', sha: 'blob' }] });
      }
      return new Response(null, { status: 503 });
    } });
    const env = { QUEUE_TOKEN: 'fixture' } as WorkerEnv;
    const post = (dataSha: string) => app.request('/api/v1/_internal/sync', {
      method: 'POST', headers: { 'x-queue-token': 'fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ date: DATE, offset: 0, dataSha }),
    }, env);
    assert.equal((await post('main')).status, 400);
    assert.deepEqual(paths, []);
    const response = await post(sha);
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.equal(page.ok, false);
    assert.equal(page.dataSha, sha);
    assert.equal(page.offset, 0);
    assert.deepEqual(page.failedPaths, [SNAPSHOT_PATH]);
    assert.equal(paths.length, 2);
    assert.ok(paths.every((url) => url.includes(sha)));
  });
});

describe('syncDate', () => {
  it('pins both the tree and snapshot reads to the same release commit', async () => {
    const { db } = openSeededDb();
    const dataSha = 'a'.repeat(40);
    const snapshot = makeSnapshot(87, 'B');
    const urls = [
      `https://api.github.com/repos/AFR-IM/AFR-data/git/trees/${dataSha}:scans/${DATE}`,
      `https://raw.githubusercontent.com/AFR-IM/AFR-data/${dataSha}/${SNAPSHOT_PATH}`,
    ];
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === urls[0]) {
        return Response.json({ tree: [{ type: 'blob', path: SNAPSHOT_PATH.split('/').at(-1), sha: fakeSha(snapshot) }] });
      }
      if (url === urls[1]) return Response.json(snapshot);
      throw new Error(`unexpected URL: ${url}`);
    };
    const result = await syncDate(DATE, { db, fetchImpl }, { dataSha });
    assert.deepEqual(result.errors, []);
    assert.equal(result.scansUpserted, 1);
    assert.deepEqual(calls, urls);
    calls.length = 0;
    const repeat = await syncDate(DATE, { db, fetchImpl }, { dataSha });
    assert.equal(repeat.skipped, 1);
    assert.deepEqual(calls, [urls[0]]);
  });
  it('upserts sites, scans and evidence from the day listing', async () => {
    const { db, raw } = openSeededDb();
    const { impl } = fakeFetch();

    const result = await syncDate(DATE, { db, fetchImpl: impl });
    assert.equal(result.listed, 1);
    assert.equal(result.sitesUpserted, 1);
    assert.equal(result.scansUpserted, 1);
    assert.equal(result.evidenceRows, 3);
    assert.deepEqual(result.errors, []);

    const site = raw
      .prepare('SELECT grade, score_total, score_l1, score_l2, score_l3, status FROM sites WHERE domain = ?')
      .get('acme.dev') as Record<string, unknown>;
    assert.equal(site.grade, 'B');
    assert.equal(site.score_total, 87);
    assert.equal(site.score_l1, 30);
    assert.equal(site.score_l2, 30);
    assert.equal(site.score_l3, 15);
    assert.equal(site.status, 'active');

    const scan = raw
      .prepare('SELECT id, engine_version, snapshot_path, started_at FROM scans WHERE domain = ?')
      .get('acme.dev') as { id: number; engine_version: string; snapshot_path: string; started_at: string };
    assert.equal(scan.engine_version, 'afr-1.0.0');
    assert.equal(scan.snapshot_path, SNAPSHOT_PATH);
    assert.equal(scan.started_at, '2026-11-10T11:42:36.513Z');

    const evidence = raw
      .prepare('SELECT check_id, status, points, max_points, evidence_type FROM evidence WHERE scan_id = ? ORDER BY rowid')
      .all(scan.id) as Record<string, unknown>[];
    assert.equal(evidence.length, 3);
    assert.equal(evidence[0]?.check_id, 'A1.gptbot');
    assert.equal(evidence[0]?.status, 'pass');
    assert.equal(evidence[0]?.points, 3);
    assert.equal(evidence[0]?.max_points, 3);
    assert.equal(evidence[0]?.evidence_type, 'robots.txt');
    assert.equal(evidence[2]?.check_id, 'B1.llms-txt');
    assert.equal(evidence[2]?.status, 'fail');
  });

  it('is idempotent: re-syncing the same date updates instead of duplicating', async () => {
    const { db, raw } = openSeededDb();
    const first = fakeFetch();
    await syncDate(DATE, { db, fetchImpl: first.impl });

    // second run with a changed score (engine re-run on the same snapshot path)
    const second = fakeFetch({
      files: { [SNAPSHOT_PATH]: makeSnapshot(91, 'A') },
    });
    const result = await syncDate(DATE, { db, fetchImpl: second.impl });
    assert.equal(result.sitesUpserted, 1);
    assert.deepEqual(result.errors, []);

    const siteCount = raw.prepare("SELECT COUNT(*) AS n FROM sites WHERE domain = 'acme.dev'").get() as { n: number };
    assert.equal(siteCount.n, 1);
    const scanCount = raw.prepare("SELECT COUNT(*) AS n FROM scans WHERE domain = 'acme.dev'").get() as { n: number };
    assert.equal(scanCount.n, 1, 'scan row must be updated, not inserted');
    const evidenceCount = raw
      .prepare('SELECT COUNT(*) AS n FROM evidence e JOIN scans s ON s.id = e.scan_id WHERE s.domain = ?')
      .get('acme.dev') as { n: number };
    assert.equal(evidenceCount.n, 3, 'evidence rows must be replaced, not appended');

    const site = raw.prepare('SELECT grade, score_total FROM sites WHERE domain = ?').get('acme.dev') as {
      grade: string;
      score_total: number;
    };
    assert.equal(site.grade, 'A');
    assert.equal(site.score_total, 91);
  });

  it('keeps human-curated site fields untouched on upsert', async () => {
    const { db, raw } = openSeededDb();
    raw.prepare("UPDATE sites SET title = 'Curated Title', category_id = 3 WHERE domain = 'example.com'").run();

    // craft a snapshot for an existing curated site
    const snapshot = makeSnapshot(50, 'C');
    snapshot.afr.domain = 'example.com';
    snapshot.signals.domain = 'example.com';
    const path = `scans/${DATE}/example.com.json`;
    const { impl } = fakeFetch({ files: { [path]: snapshot } });

    await syncDate(DATE, { db, fetchImpl: impl });
    const site = raw
      .prepare('SELECT title, category_id, score_total FROM sites WHERE domain = ?')
      .get('example.com') as { title: string; category_id: number; score_total: number };
    assert.equal(site.title, 'Curated Title', 'title must not be overwritten by the scanner');
    assert.equal(site.category_id, 3, 'category mapping must not be overwritten');
    assert.equal(site.score_total, 50, 'scores must be refreshed');
  });

  it('keeps a delisted site delisted on upsert (only the reconcile lifts it)', async () => {
    const { db, raw } = openSeededDb();
    raw.prepare("UPDATE sites SET status = 'delisted' WHERE domain = 'example.com'").run();

    const snapshot = makeSnapshot(55, 'B');
    snapshot.afr.domain = 'example.com';
    snapshot.signals.domain = 'example.com';
    const path = `scans/${DATE}/example.com.json`;
    const { impl } = fakeFetch({ files: { [path]: snapshot } });

    await syncDate(DATE, { db, fetchImpl: impl });
    const site = raw.prepare('SELECT status, score_total FROM sites WHERE domain = ?').get('example.com') as {
      status: string;
      score_total: number;
    };
    assert.equal(site.status, 'delisted', 'a snapshot can never resurrect a retired site');
    assert.equal(site.score_total, 55, 'the score itself still refreshes');
  });

  it('records per-file fetch errors without aborting the run', async () => {
    const { db } = openSeededDb();
    const brokenPath = `scans/${DATE}/broken.example.json`;
    const { impl } = fakeFetch({
      files: { [brokenPath]: null as unknown as Snapshot, [SNAPSHOT_PATH]: makeSnapshot(70, 'B') },
    });

    const result = await syncDate(DATE, { db, fetchImpl: impl });
    assert.equal(result.listed, 2);
    assert.equal(result.sitesUpserted, 1);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.path, brokenPath);
    assert.match(result.errors[0]?.message ?? '', /404/);
  });

  it('throws when the directory listing fails and rejects malformed dates', async () => {
    const { db } = openSeededDb();
    const failing = fakeFetch({ listingStatus: 500 });
    await assert.rejects(
      syncDate(DATE, { db, fetchImpl: failing.impl }),
      /listing failed: HTTP 500/,
    );
    await assert.rejects(syncDate('2026-11-10', { db, fetchImpl: failing.impl }), /invalid date/);
  });

  it('skips files whose stored snapshot_sha matches the listing (no raw fetch)', async () => {
    const { db, raw } = openSeededDb();
    const first = fakeFetch();
    await syncDate(DATE, { db, fetchImpl: first.impl });
    const sha = raw
      .prepare('SELECT snapshot_sha FROM scans WHERE snapshot_path = ?')
      .get(SNAPSHOT_PATH) as { snapshot_sha: string | null };
    assert.ok(sha.snapshot_sha, 'sha must be committed after a successful sync');

    // Second run: listing still shows the same blob sha → skip without fetching.
    const second = fakeFetch({ noRaw: true });
    const result = await syncDate(DATE, { db, fetchImpl: second.impl });
    assert.equal(result.listed, 1);
    assert.equal(result.skipped, 1);
    assert.equal(result.sitesUpserted, 0);
    assert.equal(result.nextOffset, null);
    assert.equal(
      second.calls.filter((u) => u.startsWith(DATA_REPO_RAW)).length,
      0,
      'a matching sha must not trigger a raw fetch',
    );
  });

  it('re-fetches when the blob sha changes (engine re-run / same-day rescan)', async () => {
    const { db, raw } = openSeededDb();
    await syncDate(DATE, { db, fetchImpl: fakeFetch().impl });

    // Same path, new content → new blob sha → must be pulled and applied.
    const rescanned = fakeFetch({ files: { [SNAPSHOT_PATH]: makeSnapshot(95, 'A') } });
    const result = await syncDate(DATE, { db, fetchImpl: rescanned.impl });
    assert.equal(result.skipped, 0);
    assert.equal(result.sitesUpserted, 1);
    const row = raw.prepare('SELECT score_total FROM sites WHERE domain = ?').get('acme.dev') as {
      score_total: number;
    };
    assert.equal(row.score_total, 95);
  });

  it('pages through the listing with offset/limit until nextOffset is null', async () => {
    const { db, raw } = openSeededDb();
    const pathA = `scans/${DATE}/aaa.json`;
    const pathB = `scans/${DATE}/bbb.json`;
    const snapA = makeSnapshot(60, 'D');
    const snapB = makeSnapshot(70, 'C');
    (snapA.afr as { domain: string }).domain = 'aaa.test';
    (snapA.signals as { domain: string }).domain = 'aaa.test';
    (snapB.afr as { domain: string }).domain = 'bbb.test';
    (snapB.signals as { domain: string }).domain = 'bbb.test';
    const { impl } = fakeFetch({ files: { [pathA]: snapA, [pathB]: snapB } });

    const page1 = await syncDate(DATE, { db, fetchImpl: impl }, { offset: 0, limit: 1 });
    assert.equal(page1.listed, 2);
    assert.equal(page1.scansUpserted, 1, 'limit=1 → only aaa.test on page 1');
    assert.equal(page1.nextOffset, 1);

    const page2 = await syncDate(DATE, { db, fetchImpl: impl }, { offset: page1.nextOffset!, limit: 1 });
    assert.equal(page2.scansUpserted, 1);
    assert.equal(page2.nextOffset, null, 'end of listing → done');

    const n = raw
      .prepare(
        'SELECT COUNT(*) AS n FROM scans WHERE snapshot_path = ? OR snapshot_path = ?',
      )
      .get(pathA, pathB) as { n: number };
    assert.equal(n.n, 2);
  });

  it('never lets an older snapshot downgrade a newer site score', async () => {
    const { db, raw } = openSeededDb();
    // example.com seed: scanned_at 2026-11-10T10:00, score 92.
    const stale = makeSnapshot(50, 'C');
    (stale.afr as { domain: string }).domain = 'example.com';
    (stale.signals as { domain: string }).domain = 'example.com';
    (stale.afr as { scannedAt: string }).scannedAt = '2026-11-01T00:00:00.000Z'; // older
    const path = `scans/${DATE}/example.com.json`;
    const { impl } = fakeFetch({ files: { [path]: stale } });

    const result = await syncDate(DATE, { db, fetchImpl: impl });
    assert.equal(result.sitesUpserted, 0, 'stale write must be guarded');
    assert.equal(result.scansUpserted, 1, 'the scan row still lands (history is kept)');
    const site = raw
      .prepare('SELECT score_total, scanned_at FROM sites WHERE domain = ?')
      .get('example.com') as { score_total: number; scanned_at: string };
    assert.equal(site.score_total, 92, 'live score must stay at the newer scan');
    assert.equal(site.scanned_at, '2026-11-10T10:00:00.000Z');
  });
});

describe('cross-round evidence diff (T8b)', () => {
  const DATE2 = '2026/11/11';
  const PATH2 = `scans/${DATE2}/acme.dev.json`;
  const DATE3 = '2026/11/12';
  const PATH3 = `scans/${DATE3}/acme.dev.json`;

  /** Same snapshot, but one check actually changed (score/grade move with it). */
  function changedSnapshot(): Snapshot {
    const snap = makeSnapshot(71, 'C');
    const l2 = snap.afr.layers.find((l) => l.layer === 'L2')!;
    const check = l2.checks.find((c) => c.id === 'B1.llms-txt')!;
    check.status = 'pass';
    check.awarded = 8;
    (check.evidence as { detail: string }).detail = 'HTTP 200';
    return snap;
  }

  function scanRow(raw: ReturnType<typeof openSeededDb>['raw'], path: string) {
    return raw
      .prepare('SELECT id, evidence_prev, snapshot_path FROM scans WHERE snapshot_path = ?')
      .get(path) as { id: number; evidence_prev: number | null };
  }

  it('writes zero evidence rows for an unchanged re-scan and points at the owner', async () => {
    const { db, raw } = openSeededDb();

    const r1 = await syncDate(DATE, { db, fetchImpl: fakeFetch().impl });
    assert.equal(r1.evidenceRows, 3, 'first round owns a full set');

    // Second round: same content, new snapshot path → new scan row.
    const r2 = await syncDate(DATE2, {
      db,
      fetchImpl: fakeFetch({ files: { [PATH2]: makeSnapshot(87, 'B') } }).impl,
    });
    assert.equal(r2.evidenceRows, 0, 'unchanged round must not rewrite evidence');

    const s1 = scanRow(raw, SNAPSHOT_PATH);
    const s2 = scanRow(raw, PATH2);
    assert.equal(s2.evidence_prev, s1.id, 'second scan points at the owner');
    assert.equal(s1.evidence_prev, null, 'owner keeps a NULL pointer');

    const total = raw
      .prepare('SELECT COUNT(*) AS n FROM evidence e JOIN scans s ON s.id = e.scan_id WHERE s.domain = ?')
      .get('acme.dev') as { n: number };
    assert.equal(total.n, 3, 'no duplicate evidence rows were written');

    // Idempotent re-sync of the pointed scan: still zero writes, pointer stable.
    const r2again = await syncDate(DATE2, {
      db,
      fetchImpl: fakeFetch({ files: { [PATH2]: makeSnapshot(87, 'B') } }).impl,
    });
    assert.equal(r2again.evidenceRows, 0, 're-sync of a pointed scan writes nothing');
    assert.equal(scanRow(raw, PATH2).evidence_prev, s1.id, 'pointer unchanged');
  });

  it('serves the full evidence chain through the detail endpoint for a pointed scan', async () => {
    const { db, raw } = openSeededDb();
    await syncDate(DATE, { db, fetchImpl: fakeFetch().impl });
    await syncDate(DATE2, {
      db,
      fetchImpl: fakeFetch({ files: { [PATH2]: makeSnapshot(87, 'B') } }).impl,
    });

    const { createApp } = await import('../src/index.ts');
    const app = createApp({ db });
    const res = await app.request('http://localhost/api/v1/sites/acme.dev');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { evidence: { check_id: string }[]; scan: { snapshot_path: string } };
    assert.equal(body.scan.snapshot_path, PATH2, 'latest scan is the pointed one');
    assert.equal(body.evidence.length, 3, 'evidence falls back through evidence_prev');
    assert.deepEqual(
      body.evidence.map((e) => e.check_id),
      ['A1.gptbot', 'A2.nojs', 'B1.llms-txt'],
      'fallback preserves the owner row order',
    );
  });

  it('writes a full set again when the re-scan content changed', async () => {
    const { db, raw } = openSeededDb();
    await syncDate(DATE, { db, fetchImpl: fakeFetch().impl });
    await syncDate(DATE2, {
      db,
      fetchImpl: fakeFetch({ files: { [PATH2]: makeSnapshot(87, 'B') } }).impl,
    });

    const r3 = await syncDate(DATE3, {
      db,
      fetchImpl: fakeFetch({ files: { [PATH3]: changedSnapshot() } }).impl,
    });
    assert.equal(r3.evidenceRows, 3, 'a changed round writes its own full set');

    const s3 = scanRow(raw, PATH3);
    assert.equal(s3.evidence_prev, null, 'changed round owns its rows');

    const rows = raw
      .prepare('SELECT check_id, status FROM evidence WHERE scan_id = ? ORDER BY rowid')
      .all(s3.id) as { check_id: string; status: string }[];
    assert.equal(rows.length, 3);
    assert.equal(rows[2]!.status, 'pass', 'the changed check carries the new value');

    const { createApp } = await import('../src/index.ts');
    const res = await createApp({ db }).request('http://localhost/api/v1/sites/acme.dev');
    const body = (await res.json()) as { evidence: { status: string }[] };
    assert.equal(body.evidence[2]!.status, 'pass', 'endpoint serves the new round, not the pointed one');
  });
});

// ---------------------------------------------------------------------------
// Monitoring trace for the release caller's paging endpoint (gap ❌5):
// POST /api/v1/_internal/sync used to leave no row at all, so the board
// could not tell "did not run" from "ran and broke". The truth table is
// board-poll's: failure always records, a clean run at most a 6 h heartbeat,
// recovery from failed → ok records immediately, detail is fixed codes only.
// ---------------------------------------------------------------------------

describe('sync endpoint monitoring trace (ops_cron_runs)', () => {
  const SHA = 'a'.repeat(40);
  const env = { QUEUE_TOKEN: 'fixture' } as WorkerEnv;

  /** POST one sync page; payload fields override the valid defaults. */
  const postSync = (app: ReturnType<typeof createApp>, payload: Record<string, unknown> = {}) =>
    app.request('/api/v1/_internal/sync', {
      method: 'POST',
      headers: { 'x-queue-token': 'fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ date: DATE, dataSha: SHA, ...payload }),
    }, env);

  type CronRow = { job: string; status: string; detail: string | null; started_at: string; finished_at: string };
  const syncRows = (raw: ReturnType<typeof openSeededDb>['raw']): CronRow[] =>
    raw
      .prepare(`SELECT job, status, detail, started_at, finished_at FROM ops_cron_runs
                WHERE job = 'd1-sync' ORDER BY id`)
      .all() as CronRow[];

  /** A listing that always succeeds, raw fetches that always 503 with a body. */
  const partialFailFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes('/git/trees/')) {
      return Response.json({ tree: [{ type: 'blob', path: 'acme.dev.json', sha: 'blob' }] });
    }
    return new Response('UPSTREAM_SECRET_BODY', { status: 503 });
  };

  // The endpoint validates dataSha, so every URL is pinned to the release
  // commit — the module-level fakeFetch only matches the `main:` ref and
  // would 404 here. Same fixture, dataSha-agnostic matching.
  const CLEAN_SNAPSHOT = makeSnapshot(87, 'B');
  const cleanFetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.includes('/git/trees/')) {
      return Response.json({
        tree: [{ type: 'blob', path: 'acme.dev.json', sha: fakeSha(CLEAN_SNAPSHOT) }],
      });
    }
    if (url.includes('raw.githubusercontent.com/AFR-IM/AFR-data/')) {
      return Response.json(CLEAN_SNAPSHOT);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  it('records an ok row (fixed offset detail) on a clean sync', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, fetchImpl: cleanFetch });

    const res = await postSync(app);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.errors, 0);

    const rs = syncRows(raw);
    assert.equal(rs.length, 1, 'first clean run must record a heartbeat row');
    assert.equal(rs[0]!.job, 'd1-sync');
    assert.equal(rs[0]!.status, 'ok');
    assert.equal(rs[0]!.detail, 'offset=0');
    assert.ok(rs[0]!.started_at, 'started_at must be set');
    assert.ok(rs[0]!.finished_at, 'finished_at must be set');
  });

  it('skips a second clean success inside the 6h heartbeat window', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, fetchImpl: cleanFetch });

    const first = await postSync(app);
    assert.equal(first.status, 200);
    const second = await postSync(app);
    assert.equal(second.status, 200);
    assert.equal((await second.json()).ok, true);

    assert.equal(syncRows(raw).length, 1, 'fresh prior ok → skip, no second row');
  });

  it('records ok immediately after a failed run (recovery)', async () => {
    const { db, raw } = openSeededDb();
    raw
      .prepare(`INSERT INTO ops_cron_runs (job, status, detail, started_at, finished_at)
                VALUES ('d1-sync', 'failed', 'error=Error', '2026-11-10T00:00:00.000Z', '2026-11-10T00:00:00.000Z')`)
      .run();
    const app = createApp({ db, fetchImpl: cleanFetch });

    const res = await postSync(app);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    const rs = syncRows(raw);
    assert.equal(rs.length, 2, 'prior failed + new recovery row');
    assert.equal(rs[0]!.status, 'failed');
    assert.equal(rs[1]!.status, 'ok', 'recovery clears the alert immediately');
    assert.equal(rs[1]!.detail, 'offset=0');
  });

  it('records a failed row with a fixed errors= detail on partial failure', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, fetchImpl: partialFailFetch });

    const res = await postSync(app);
    assert.equal(res.status, 200, 'partial failure is still a 200 with ok:false');
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.errors, 1);

    const rs = syncRows(raw);
    assert.equal(rs.length, 1, 'any failure records, no de-dup');
    assert.equal(rs[0]!.status, 'failed');
    assert.equal(rs[0]!.detail, 'offset=0 errors=1');
    assert.ok(!rs[0]!.detail!.includes('503'), 'detail must not carry the raw HTTP status');
    assert.ok(!rs[0]!.detail!.includes('UPSTREAM_SECRET_BODY'), 'detail must not carry the response body');
    assert.ok(!rs[0]!.detail!.includes('HTTP'), 'detail must not carry the raw error message');
  });

  it('records error=<name> on a thrown run and keeps the 500 response', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, async fetchImpl() {
      throw new Error('listing exploded: SUPER_SECRET_MARKER');
    } });

    const res = await postSync(app);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, 'sync_failed');

    const rs = syncRows(raw);
    assert.equal(rs.length, 1, 'a thrown run always leaves a trace');
    assert.equal(rs[0]!.status, 'failed');
    assert.match(rs[0]!.detail ?? '', /^error=\w+$/, 'only the fixed Error name goes to the board');
    assert.equal(rs[0]!.detail, 'error=Error');
    assert.ok(!rs[0]!.detail!.includes('SUPER_SECRET_MARKER'), 'detail must not carry the raw message');
    assert.ok(!rs[0]!.detail!.includes('exploded'), 'detail must not carry the raw message');
  });

  it('maps an arbitrary Error.name to Unknown so only whitelisted names reach the board', async () => {
    const { db, raw } = openSeededDb();
    // Error.name is a writable property in JS: any caller could stamp a
    // hostile value on it. The monitoring detail must be a controlled enum.
    const app = createApp({ db, async fetchImpl() {
      const e = new Error('secret upstream detail');
      e.name = 'InjectedWhatever';
      throw e;
    } });

    const res = await postSync(app);
    assert.equal(res.status, 500);

    const rs = syncRows(raw);
    assert.equal(rs.length, 1);
    assert.equal(rs[0]!.status, 'failed');
    assert.equal(rs[0]!.detail, 'error=Unknown');
    assert.ok(!(rs[0]!.detail ?? '').includes('secret'), 'detail must not carry the raw message');
    assert.ok(!(rs[0]!.detail ?? '').includes('InjectedWhatever'), 'detail must not carry an arbitrary name');
  });

  it('keeps a whitelisted standard error name in the detail code', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, async fetchImpl() {
      throw new TypeError('listing exploded: SUPER_SECRET_MARKER');
    } });

    const res = await postSync(app);
    assert.equal(res.status, 500);

    const rs = syncRows(raw);
    assert.equal(rs.length, 1);
    assert.equal(rs[0]!.status, 'failed');
    assert.equal(rs[0]!.detail, 'error=TypeError');
    assert.ok(!(rs[0]!.detail ?? '').includes('SUPER_SECRET_MARKER'), 'detail must not carry the raw message');
  });

  it('leaves no trace when validation rejects the request', async () => {
    const { db, raw } = openSeededDb();
    const app = createApp({ db, fetchImpl: fakeFetch().impl });

    const badSha = await postSync(app, { dataSha: 'not-a-sha' });
    assert.equal(badSha.status, 400);
    assert.equal((await badSha.json()).error, 'invalid_data_sha');

    const badDate = await postSync(app, { date: '2026-11-10' });
    assert.equal(badDate.status, 400);
    assert.equal((await badDate.json()).error, 'invalid_date');

    const badPage = await postSync(app, { offset: -1 });
    assert.equal(badPage.status, 400);
    assert.equal((await badPage.json()).error, 'invalid_pagination');

    const unauthorized = app.request('/api/v1/_internal/sync', {
      method: 'POST',
      headers: { 'x-queue-token': 'wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ date: DATE, dataSha: SHA }),
    }, env);
    assert.equal((await unauthorized).status, 401);

    assert.equal(syncRows(raw).length, 0, 'no sync ran → no monitoring row');
  });

  it('a broken monitoring table never changes the sync response', async () => {
    const { db, raw } = openSeededDb();
    raw.exec('DROP TABLE ops_cron_runs');

    // Success path: the last-row read and the record write both fail.
    const okApp = createApp({ db, fetchImpl: cleanFetch });
    const okRes = await postSync(okApp);
    assert.equal(okRes.status, 200, 'a lost monitor row must not change the 200');
    assert.equal((await okRes.json()).ok, true);

    // Failure path: the catch's record write fails too.
    const failApp = createApp({ db, async fetchImpl() {
      throw new Error('upstream down');
    } });
    const failRes = await postSync(failApp);
    assert.equal(failRes.status, 500, 'a lost monitor row must not change the 500');
    assert.equal((await failRes.json()).error, 'sync_failed');
  });

  it('every recorded detail is a fixed code, never raw error text', async () => {
    const { db, raw } = openSeededDb();

    // 1) clean ok → 2) partial failure → 3) thrown run
    await postSync(createApp({ db, fetchImpl: cleanFetch }));
    await postSync(createApp({ db, fetchImpl: partialFailFetch }));
    await postSync(createApp({ db, async fetchImpl() {
      throw new Error('listing exploded: SUPER_SECRET_MARKER');
    } }));

    const rs = syncRows(raw);
    assert.deepEqual(rs.map((r) => r.status), ['ok', 'failed', 'failed']);
    for (const row of rs) {
      assert.match(row.detail ?? '', /^(offset=\d+( errors=\d+)?|error=\w+)$/);
      for (const secret of ['UPSTREAM_SECRET_BODY', 'SUPER_SECRET_MARKER', 'HTTP', 'exploded', '503']) {
        assert.ok(!(row.detail ?? '').includes(secret), `detail leaked "${secret}": ${row.detail}`);
      }
    }
  });
});
