// scripts/d1-directory-backfill.mjs — fill the directory fields that the
// snapshot sync never writes: sites.category_id, sites.title, sites.lang.
//
// Why
//   The release sync (sync-release-d1.mjs → worker d1-sync.ts) upserts
//   scanner-owned columns only; category_id is human/rule curated and is
//   deliberately never written by the sync. Meanwhile fetch-data.mjs (an
//   earlier step of the same workflow) already derives category + title +
//   lang for every site into src/data/generated/details/*.json — the exact
//   values afr.im serves. Every time a categorize.mjs rule changes or a
//   snapshot refreshes, D1 lags behind that directory and someone has to
//   hand-write the UPDATEs (this round: changes 161, then 155). This script
//   automates that one step, safely:
//
//     category_id  only when IS NULL or the 'other' id (slug→id resolved by
//                  SELECTing the categories table — never hardcoded),
//                  and never on a row that carries a manual category_override
//                  (details/*.json holds the override-*resolved* label, so
//                  for an overridden row it is not the rule's answer),
//     title        only when IS NULL or '',
//     lang         only when IS NULL or '' and the details value matches
//                  ^[a-zA-Z-]{2,20}$ (stored lowercased ≤12 like d1-sync).
//
//   A non-empty value is never overwritten, category_override is never
//   written, and every statement re-checks its guard in SQL, so a second
//   run plans nothing and changes nothing (idempotent).
//
// Usage:
//   node scripts/d1-directory-backfill.mjs [--dry-run]
//   (sync-release-d1.mjs calls runDirectoryBackfill() after the sync.)
//
// The details directory is produced by fetch-data.mjs in the same checkout;
// when it is absent (data-only checkout) the backfill warns and skips —
// it must never fail a release over a missing build artifact.

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..');
export const DEFAULT_DETAILS_DIR = join(REPO_ROOT, 'apps', 'web', 'src', 'data', 'generated', 'details');
const WORKER_DIR = join(REPO_ROOT, 'apps', 'worker');

/** One statement may not exceed this (the D1 statement size budget). */
export const MAX_BYTES = 60_000;
/** …and may not carry more domains than this per aggregated UPDATE. */
export const MAX_DOMAINS = 700;
/** The only accepted shape of a details lang value before normalisation. */
export const LANG_RE = /^[a-zA-Z-]{2,20}$/;

const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

/**
 * Read src/data/generated/details/*.json into [{domain, category, title, lang}].
 * Returns {rows, invalid}: a malformed file is counted and skipped, never
 * thrown — the build artifacts are regenerated on every release.
 */
export function loadDetails(dir) {
  const rows = [];
  let invalid = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    let payload;
    try {
      payload = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch {
      invalid++;
      continue;
    }
    const domain = payload?.domain || file.slice(0, -'.json'.length);
    if (!domain) {
      invalid++;
      continue;
    }
    rows.push({
      domain,
      category: typeof payload.category === 'string' ? payload.category : null,
      title: typeof payload.title === 'string' ? payload.title : null,
      lang: typeof payload.lang === 'string' ? payload.lang : null,
    });
  }
  return { rows, invalid };
}

/** The D1 `sites.lang` shape: lowercase, at most 12 characters — the same
 * normalisation d1-sync.ts and d1-load.mjs apply, so a backfilled row reads
 * exactly like a synced one. */
export function normalizeLang(raw) {
  return raw.trim().toLowerCase().slice(0, 12);
}

/**
 * Which rows need which fill. Pure: reads the current D1 state (as returned
 * by SELECT) plus the details rows and returns only the deltas, so an
 * already-clean database plans nothing.
 *
 * categories: Map slug → id (from the categories table; 'other' is resolved
 * from it, never assumed to be 14).
 */
export function planBackfill({ details, sites, categories }) {
  const otherId = Number(categories.get('other'));
  if (!Number.isInteger(otherId)) throw new Error('categories table has no "other" slug');
  const siteByDomain = new Map(sites.map((s) => [s.domain, s]));
  const plan = {
    otherId,
    category: [],
    title: [],
    lang: [],
    missingSite: 0,
    overridden: 0,
    unknownCategory: 0,
    badLang: 0,
  };
  for (const d of details) {
    const s = siteByDomain.get(d.domain);
    if (!s) {
      plan.missingSite++;
      continue;
    }
    const categoryOverride = s.category_override ?? null;
    if (d.category) {
      const id = Number(categories.get(d.category));
      if (!Number.isInteger(id)) plan.unknownCategory++;
      else if (categoryOverride !== null) plan.overridden++;
      else if ((s.category_id ?? null) === null || Number(s.category_id) === otherId) {
        if (id !== Number(s.category_id)) plan.category.push({ domain: d.domain, id });
      }
    }
    if (d.title !== null && d.title.trim() !== '' && (s.title ?? '') === '') {
      plan.title.push({ domain: d.domain, title: d.title });
    }
    if (d.lang !== null) {
      if (!LANG_RE.test(d.lang)) plan.badLang++;
      else if ((s.lang ?? '') === '') plan.lang.push({ domain: d.domain, lang: normalizeLang(d.lang) });
    }
  }
  return plan;
}

/** Split tuples into statements under both budgets: byte size and domain count. */
function chunkTuples(tuples, { maxBytes = MAX_BYTES, maxCount = MAX_DOMAINS } = {}) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const tuple of tuples) {
    const length = tuple.length + 1;
    if (current.length && (current.length >= maxCount || size + length > maxBytes)) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(tuple);
    size += length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/**
 * The UPDATE statements for a plan. Every statement carries the "only fill"
 * guard from the spec in its WHERE clause — the plan decides *what*, the SQL
 * decides *whether the row still qualifies* — so even a stale plan cannot
 * overwrite a value that arrived in the meantime.
 *
 * Returns [{field, rows, sql}] so the caller can count applied rows per field.
 */
export function buildStatements(plan, budgets = {}) {
  const out = [];
  const otherId = plan.otherId;

  // category: grouped by target id, one aggregated UPDATE per chunk.
  const byId = new Map();
  for (const { domain, id } of plan.category) {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(domain);
  }
  for (const [id, domains] of byId) {
    for (const chunk of chunkTuples(domains.map(q), budgets)) {
      out.push({
        field: 'category',
        rows: chunk.length,
        sql:
          `UPDATE sites SET category_id = ${id} WHERE domain IN (${chunk.join(',')}) ` +
          `AND (category_id IS NULL OR category_id = ${otherId}) ` +
          `AND category_override IS NULL AND category_id IS NOT ${id};`,
      });
    }
  }

  // title / lang: one CTE VALUES join per chunk (same shape as
  // backfill-site-titles.mjs, which is proven against the production D1).
  for (const [field, rows] of [['title', plan.title], ['lang', plan.lang]]) {
    for (const chunk of chunkTuples(rows.map((r) => `(${q(r.domain)}, ${q(r[field])})`), budgets)) {
      out.push({
        field,
        rows: chunk.length,
        sql:
          `WITH v(domain, ${field}) AS (VALUES ${chunk.join(',')})\n` +
          `UPDATE sites SET ${field} = v.${field} FROM v\n` +
          `WHERE sites.domain = v.domain AND (sites.${field} IS NULL OR sites.${field} = '');`,
      });
    }
  }
  return out;
}

/** One GITHUB_STEP_SUMMARY line. */
export function summaryLine(stats) {
  if (stats.skipped) return `- D1 directory backfill: skipped — ${stats.reason}`;
  return (
    `- D1 directory backfill: category ${stats.category}, title ${stats.title}, ` +
    `lang ${stats.lang} (${stats.statements} statement(s))`
  );
}

/** The wrangler call the other D1 scripts use: `--remote --json --command`
 * against the aiapp database from apps/worker (wrangler.toml lives there). */
export function wranglerD1(sql) {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', 'aiapp', '--remote', '--json', '--command', sql],
    {
      cwd: WORKER_DIR,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // Skip wrangler's update-check (it bypasses the proxy and can hang).
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    },
  );
  const jsonStart = out.indexOf('[');
  if (jsonStart === -1) throw new Error(`wrangler returned no JSON: ${out.slice(0, 200)}`);
  return JSON.parse(out.slice(jsonStart))?.[0] ?? {};
}

/** Retry wrapper mirroring syncRelease()'s attempt/backoff discipline. */
async function callD1(d1, sql, label, { pause, log }) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await d1(sql);
    } catch (err) {
      const message = `${label}, attempt ${attempt}/3: ${err.message}`;
      if (attempt === 3) throw new Error(message, { cause: err });
      log(message);
      await pause(5_000 * attempt);
    }
  }
}

/**
 * The step: read details → plan → execute only-what-still-missing UPDATEs →
 * report. Returns the stats (or {skipped} when the details directory is
 * absent, which is a warning, never a failure).
 *
 * d1/sql execution is injected for tests; production uses wranglerD1.
 */
export async function runDirectoryBackfill({
  detailsDir = DEFAULT_DETAILS_DIR,
  d1 = (sql) => wranglerD1(sql),
  log = console.log,
  pause = delay,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
  dryRun = false,
  budgets = {},
} = {}) {
  const skip = (reason) => {
    log(`warning: ${reason} — directory backfill skipped`);
    const stats = { skipped: true, reason, category: 0, title: 0, lang: 0, statements: 0 };
    if (summaryPath && !dryRun) appendFileSync(summaryPath, `${summaryLine(stats)}\n`);
    return stats;
  };

  if (!existsSync(detailsDir)) return skip(`no details directory at ${detailsDir}`);
  const { rows: details, invalid } = loadDetails(detailsDir);
  if (invalid) log(`warning: ${invalid} unparseable detail file(s) skipped`);
  if (!details.length) return skip(`no detail files in ${detailsDir}`);

  const categories = new Map(
    (await callD1(d1, 'SELECT id, slug FROM categories', 'd1: categories', { pause, log }))
      .results?.map((r) => [r.slug, Number(r.id)]) ?? [],
  );
  const sites = (
    await callD1(
      d1,
      'SELECT domain, category_id, title, lang, category_override FROM sites',
      'd1: sites',
      { pause, log },
    )
  ).results ?? [];

  const plan = planBackfill({ details, sites, categories });
  const statements = buildStatements(plan, budgets);
  const stats = {
    skipped: false,
    category: 0,
    title: 0,
    lang: 0,
    statements: statements.length,
    plan,
  };

  if (dryRun) {
    for (const { field, rows } of statements) stats[field] += rows;
    log(`dry-run: ${summaryLine(stats)}`);
    return stats;
  }

  for (const { field, sql, rows } of statements) {
    const res = await callD1(d1, sql, `d1: ${field} backfill`, { pause, log });
    const changes = Number(res?.meta?.changes);
    stats[field] += Number.isFinite(changes) ? changes : rows;
  }

  log(summaryLine(stats));
  if (plan.missingSite) log(`note: ${plan.missingSite} detail(s) have no sites row (never INSERTed)`);
  if (summaryPath) appendFileSync(summaryPath, `${summaryLine(stats)}\n`);
  return stats;
}

// Run only when executed directly (`node scripts/d1-directory-backfill.mjs`),
// not on import (the test file imports the plan/statement builders above).
const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const dryRun = process.argv.includes('--dry-run');
  runDirectoryBackfill({ dryRun })
    .then((stats) => {
      if (stats.skipped) process.exitCode = 0;
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
