// scripts/d1-directory-backfill.test.mjs — the directory-field backfill must
// fill only the missing category_id/title/lang, never overwrite a known value,
// never touch category_override, reject a malformed lang, and be idempotent.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildStatements,
  loadDetails,
  normalizeLang,
  planBackfill,
  runDirectoryBackfill,
} from './d1-directory-backfill.mjs';

const categories = new Map([
  ['dev-tools', 1],
  ['ai-tools', 2],
  ['news', 3],
  ['other', 14],
]);

const site = (over) => ({
  domain: 'x.com',
  category_id: null,
  title: null,
  lang: null,
  category_override: null,
  ...over,
});

test('the plan fills only NULL/other category, empty title/lang', () => {
  const plan = planBackfill({
    categories,
    details: [
      { domain: 'a.com', category: 'news', title: 'A', lang: 'en' },
      { domain: 'b.com', category: 'news', title: 'B', lang: 'EN-US' },
      { domain: 'c.com', category: 'news', title: 'C', lang: 'fr' },
    ],
    sites: [
      site({ domain: 'a.com' }), // everything missing → all three fill
      site({ domain: 'b.com', category_id: 14, title: '', lang: '' }), // other/empty → fill
      site({ domain: 'c.com', category_id: 2, title: 'Keep', lang: 'de' }), // known → untouched
    ],
  });
  assert.deepEqual(plan.category.map((r) => r.domain), ['a.com', 'b.com']);
  assert.deepEqual(plan.title.map((r) => r.domain), ['a.com', 'b.com']);
  assert.deepEqual(plan.lang.map((r) => r.domain), ['a.com', 'b.com']);
  assert.equal(plan.lang[1].lang, 'en-us'); // normalised like d1-sync
  assert.equal(plan.missingSite, 0);
});

test('the plan never fills category on a manually overridden row', () => {
  // details/*.json carries the override-*resolved* label, so for an
  // overridden row it is not the rule's answer — category_id stays put.
  const plan = planBackfill({
    categories,
    details: [{ domain: 'a.com', category: 'news', title: 'A', lang: null }],
    sites: [site({ domain: 'a.com', category_override: 3 })],
  });
  assert.deepEqual(plan.category, []);
  assert.equal(plan.overridden, 1);
  // title/lang have nothing to do with the override and still fill.
  assert.deepEqual(plan.title.map((r) => r.domain), ['a.com']);
});

test('the plan drops malformed langs and unknown categories', () => {
  const plan = planBackfill({
    categories,
    details: [
      { domain: 'a.com', category: 'nope', title: null, lang: 'e n' },
      { domain: 'b.com', category: null, title: null, lang: 'zh-Hant' },
    ],
    sites: [site({ domain: 'a.com' }), site({ domain: 'b.com' })],
  });
  assert.equal(plan.unknownCategory, 1);
  assert.equal(plan.badLang, 1);
  assert.deepEqual(plan.category, []);
  assert.deepEqual(plan.lang.map((r) => r.domain), ['b.com']);
});

test('the plan resolves the other id from the categories table', () => {
  assert.throws(() => planBackfill({ categories: new Map(), details: [], sites: [] }), /"other" slug/);
  const plan = planBackfill({
    categories: new Map([['other', 99]]),
    details: [{ domain: 'a.com', category: 'other', title: null, lang: null }],
    sites: [site({ domain: 'a.com', category_id: 99 })],
  });
  assert.equal(plan.otherId, 99);
  assert.deepEqual(plan.category, []); // already the other id → no-op
});

test('the statements carry the only-fill guards and never write override', () => {
  const plan = planBackfill({
    categories,
    details: [
      { domain: 'a.com', category: 'news', title: 'A', lang: 'en' },
      { domain: 'b.com', category: 'news', title: 'B', lang: null },
    ],
    sites: [site({ domain: 'a.com' }), site({ domain: 'b.com' })],
  });
  const stmts = buildStatements(plan);
  const [cat, title, lang] = stmts;
  assert.equal(cat.field, 'category');
  assert.match(cat.sql, /category_id IS NULL OR category_id = 14/);
  assert.match(cat.sql, /category_override IS NULL/);
  assert.match(cat.sql, /category_id IS NOT 3/);
  assert.doesNotMatch(cat.sql, /INSERT/i);
  assert.equal(title.field, 'title');
  assert.match(title.sql, /sites\.title IS NULL OR sites\.title = ''/);
  assert.equal(lang.field, 'lang');
  assert.match(lang.sql, /sites\.lang IS NULL OR sites\.lang = ''/);
  for (const s of stmts) assert.doesNotMatch(s.sql, /category_override\s*=/i);
});

test('the statements stay under the size and domain budgets', () => {
  const many = Array.from({ length: 2500 }, (_, i) => ({
    domain: `d${i}.example`,
    category: null,
    title: `Title ${i}`,
    lang: null,
  }));
  const sites = many.map((d) => site({ domain: d.domain }));
  const plan = planBackfill({ categories, details: many, sites });
  const stmts = buildStatements(plan, { maxBytes: 4000, maxCount: 100 });
  const titles = stmts.filter((s) => s.field === 'title');
  assert.ok(titles.length > 1);
  for (const s of titles) {
    assert.ok(s.sql.length <= 4200, `statement too large: ${s.sql.length}`);
    assert.ok(s.rows <= 100, `too many domains: ${s.rows}`);
  }
});

/** A sqlite stand-in for wrangler: SELECTs return rows, UPDATEs return changes. */
function fakeD1(db) {
  return (sql) => {
    if (/^\s*SELECT/i.test(sql)) return { results: db.prepare(sql).all() };
    const { changes } = db.prepare(sql).run();
    return { meta: { changes } };
  };
}

function seedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, slug TEXT UNIQUE);
    CREATE TABLE sites (
      domain TEXT PRIMARY KEY, category_id INTEGER, category_override INTEGER,
      title TEXT, lang TEXT
    );
    INSERT INTO categories VALUES (1,'dev-tools'),(2,'ai-tools'),(3,'news'),(14,'other');
    INSERT INTO sites VALUES
      ('fill.com',   NULL, NULL, NULL,  NULL),
      ('other.com',  14,   NULL, '',    ''),
      ('kept.com',   2,    NULL, 'Keep','de'),
      ('manual.com', NULL, 3,    NULL,  NULL),
      ('badlang.com',NULL, NULL, NULL,  NULL);
  `);
  return db;
}

function withDetails(files, run) {
  const dir = mkdtempSync(join(tmpdir(), 'afr-d1backfill-'));
  try {
    for (const [name, payload] of Object.entries(files)) {
      writeFileSync(join(dir, name), typeof payload === 'string' ? payload : JSON.stringify(payload));
    }
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the backfill applies the fills once and is a no-op on the second run', async () => {
  const db = seedDb();
  const details = {
    'fill.com.json': { domain: 'fill.com', category: 'news', title: 'Filled', lang: 'EN' },
    'other.com.json': { domain: 'other.com', category: 'ai-tools', title: 'Other', lang: 'fr' },
    'kept.com.json': { domain: 'kept.com', category: 'news', title: 'New Title', lang: 'en' },
    'manual.com.json': { domain: 'manual.com', category: 'news', title: 'Manual', lang: 'en' },
    'badlang.com.json': { domain: 'badlang.com', category: null, title: null, lang: 'e n' },
    'ghost.com.json': { domain: 'ghost.com', category: 'news', title: 'Ghost', lang: 'en' },
  };
  await withDetails(details, async (dir) => {
    const opts = { detailsDir: dir, d1: fakeD1(db), log: () => {} };
    const first = await runDirectoryBackfill(opts);
    assert.deepEqual(
      { category: first.category, title: first.title, lang: first.lang },
      { category: 2, title: 3, lang: 3 },
    );
    const rows = Object.fromEntries(db.prepare('SELECT * FROM sites').all().map((r) => [r.domain, r]));
    assert.equal(rows['fill.com'].category_id, 3);
    assert.equal(rows['fill.com'].title, 'Filled');
    assert.equal(rows['fill.com'].lang, 'en');
    assert.equal(rows['other.com'].category_id, 2);
    assert.equal(rows['other.com'].lang, 'fr');
    assert.equal(rows['kept.com'].category_id, 2); // known value untouched
    assert.equal(rows['kept.com'].title, 'Keep');
    assert.equal(rows['kept.com'].lang, 'de');
    assert.equal(rows['manual.com'].category_id, null); // override row untouched
    assert.equal(rows['manual.com'].category_override, 3);
    assert.equal(rows['manual.com'].title, 'Manual'); // title/lang still fill
    assert.equal(rows['manual.com'].lang, 'en');
    assert.equal(rows['badlang.com'].lang, null); // malformed lang rejected
    assert.equal(rows['ghost.com'], undefined); // no INSERT for unknown domains

    // idempotency: the second run plans nothing and changes nothing.
    const second = await runDirectoryBackfill(opts);
    assert.deepEqual(
      { category: second.category, title: second.title, lang: second.lang, statements: second.statements },
      { category: 0, title: 0, lang: 0, statements: 0 },
    );
  });
});

test('a missing details directory warns and skips instead of failing', async () => {
  let queried = false;
  const stats = await runDirectoryBackfill({
    detailsDir: join(tmpdir(), 'afr-no-such-details'),
    d1: () => {
      queried = true;
      throw new Error('must not query D1');
    },
    log: () => {},
    summaryPath: undefined,
  });
  assert.equal(stats.skipped, true);
  assert.match(stats.reason, /no details directory/);
  assert.equal(queried, false);
});

test('an unparseable detail file is skipped, the rest still backfill', async () => {
  const db = seedDb();
  await withDetails(
    {
      'broken.json': '{ not json',
      'fill.com.json': { domain: 'fill.com', category: 'news', title: 'Filled', lang: null },
    },
    async (dir) => {
      const stats = await runDirectoryBackfill({
        detailsDir: dir,
        d1: fakeD1(db),
        log: () => {},
        summaryPath: undefined,
      });
      assert.equal(stats.category, 1);
      assert.equal(stats.title, 1);
      const row = db.prepare("SELECT * FROM sites WHERE domain = 'fill.com'").get();
      assert.equal(row.title, 'Filled');
    },
  );
});

test('loadDetails and normalizeLang behave as documented', () => {
  withDetails(
    {
      'a.com.json': { domain: 'a.com', category: 'news', title: 'A', lang: 'EN' },
      'bad.json': 'oops',
      'no-domain.json': JSON.stringify({ category: 'news' }),
    },
    (dir) => {
      const { rows, invalid } = loadDetails(dir);
      // 'no-domain.json' has no domain field → falls back to its file name.
      assert.equal(invalid, 1);
      assert.deepEqual(rows.map((r) => r.domain), ['a.com', 'no-domain']);
      assert.equal(rows[0].lang, 'EN');
    },
  );
  assert.equal(normalizeLang(' zh-Hant '), 'zh-hant');
  assert.equal(normalizeLang('EN'), 'en');
});

test('the directory itself may be a fresh checkout with no generated data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afr-d1empty-'));
  try {
    mkdirSync(join(dir, 'sub'));
    const { rows, invalid } = loadDetails(dir);
    assert.deepEqual(rows, []);
    assert.equal(invalid, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
