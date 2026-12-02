// scripts/build-facts.test.mjs — the public data-plane snapshot generator
// (coverage audit P2-16 / P2-26).
//
// The script is part of the release chain, so the test asserts the two things
// a broken build must not ship: a well-formed document with the schema tag the
// console validates, and a process that actually runs end to end.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUILD_FACTS_SCHEMA,
  buildFacts,
  readI18nFacts,
  readSearchIndexFacts,
  readSitemapFacts,
  writeFacts,
} from '../apps/web/scripts/build-facts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

test('buildFacts measures the published data plane', () => {
  const facts = buildFacts();
  assert.equal(facts.schema, BUILD_FACTS_SCHEMA);
  assert.equal(facts.v, 1);
  assert.ok(Number.isFinite(Date.parse(facts.generatedAt)), 'an ISO generation time');

  assert.ok(facts.openapi.paths > 0, 'the OpenAPI contract has paths');
  assert.match(String(facts.openapi.version), /^\d+\.\d+\.\d+/, 'the contract carries a version');

  // the search index is a chain product (gitignored): present → measured,
  // absent on a fresh checkout → null, same contract as sitemap and dist.
  if (facts.searchIndex) {
    assert.ok(facts.searchIndex.shards > 0, 'the search index is sharded');
    assert.ok(facts.searchIndex.entries > 0, 'the index holds entries');
    assert.ok(facts.searchIndex.bytes > 0, 'the shards have bytes');
  } else {
    assert.equal(facts.searchIndex, null, 'an unbuilt index reads as null');
  }

  assert.match(String(facts.serviceWorker.version), /^afr-sw-v\d+$/, 'the SW cache token is readable');

  const i18n = readI18nFacts();
  assert.ok(i18n.en > 0 && i18n.zh > 0, 'both catalogs have keys');
  assert.equal(i18n.missing, 0, 'no catalog key is missing from either locale');
  assert.deepEqual(facts.i18n, i18n);

  // sitemaps and dist are chain-produced: present → measured, absent → null.
  if (facts.sitemap) {
    assert.ok(facts.sitemap.shards > 0 && facts.sitemap.urls > 0);
  }
  if (facts.astro) assert.ok(facts.astro.pages > 0);
});

test('writeFacts produces a file the console can parse', () => {
  const dir = mkdtempSync(join(tmpdir(), 'afr-build-facts-'));
  try {
    const file = join(dir, 'nested', 'build-facts.json');
    const facts = buildFacts();
    writeFacts(file, facts);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.schema, BUILD_FACTS_SCHEMA);
    assert.deepEqual(parsed, facts, 'a round trip changes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing sitemap directory reads as null instead of throwing', () => {
  assert.equal(readSitemapFacts(join(tmpdir(), 'afr-no-such-sitemap-dir')), null);
});

test('a missing search-index manifest reads as null, a fixture manifest measures', () => {
  const missing = join(tmpdir(), `afr-no-manifest-${process.pid}`);
  assert.equal(readSearchIndexFacts(missing, tmpdir()), null);

  const dir = mkdtempSync(join(tmpdir(), 'afr-index-fixture-'));
  try {
    writeFileSync(join(dir, 'a.json'), 'x'.repeat(100));
    writeFileSync(join(dir, 'b.json'), 'y'.repeat(50));
    writeFileSync(join(dir, 'top.json'), 'z'.repeat(10));
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ shards: [{ file: 'a.json' }, { file: 'b.json' }], top: { file: 'top.json' }, entries: 42 }),
    );
    const facts = readSearchIndexFacts(join(dir, 'manifest.json'), dir);
    assert.deepEqual(facts, { shards: 2, entries: 42, bytes: 160 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the script runs standalone and writes valid JSON', () => {
  const result = spawnSync(process.execPath, [join(repoRoot, 'apps/web/scripts/build-facts.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const file = join(repoRoot, 'apps/web/public/data/build-facts.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(parsed.schema, BUILD_FACTS_SCHEMA);
  assert.equal(parsed.v, 1);
  assert.ok(parsed.openapi.paths > 0);
  assert.ok(
    parsed.searchIndex === null || parsed.searchIndex.shards > 0,
    'the index is measured when built and null when the checkout is fresh',
  );
  assert.ok(parsed.serviceWorker.version);
});
