#!/usr/bin/env node
// apps/web/scripts/build-facts.mjs — one JSON snapshot of the public data
// plane, so the administrator console can observe it without a database.
//
// Coverage audit P2-16 / P2-26. The build knows things the Worker cannot
// read: the OpenAPI contract, the search-index shards, the sitemap, the
// service-worker version token and the bilingual catalog coverage. This
// script measures them once per build and writes
//
//     apps/web/public/data/build-facts.json     (source tree, gitignored)
//     apps/web/dist/data/build-facts.json       (deployed copy, when dist exists)
//
// which the console reads back over HTTPS (admin-monitor.ts). It is a pure
// reader: it never touches D1, never touches scoring and adds no dependency.
//
// Usage (from the repository root, or anywhere — paths are script-relative):
//     node apps/web/scripts/build-facts.mjs
//
// Required inputs:
//   · apps/web/public/openapi.json                 (committed contract — the
//     one input that is allowed to fail the script: a facts file without the
//     contract would be a lie)
// Optional inputs degrade to `null` / an omitted field instead of failing:
//   · apps/web/public/data/search-index-manifest.json (fetch-data step) → searchIndex: null
//   · apps/web/public/sitemaps/*.xml   (make-sitemap step)  → sitemap: null
//   · apps/web/dist                    (astro build)        → astro: null

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalogs } from '../../../packages/i18n/src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const webRoot = resolve(here, '..');
const publicDir = join(webRoot, 'public');
const dataDir = join(publicDir, 'data');
const distDir = join(webRoot, 'dist');

/** The schema tag the console validates before it renders anything. */
export const BUILD_FACTS_SCHEMA = 'afr.build-facts';
export const BUILD_FACTS_VERSION = 1;

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Flatten a catalog to `path -> string`, so two locales compare key-for-key. */
function flattenCatalog(value, prefix, out) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value).sort()) {
      flattenCatalog(value[key], prefix ? `${prefix}.${key}` : key, out);
    }
  } else if (typeof value === 'string') {
    out[prefix] = value;
  }
  return out;
}

function countLoc(file) {
  const xml = readFileSync(file, 'utf8');
  const matches = xml.match(/<loc>/g);
  return matches ? matches.length : 0;
}

function countHtmlFiles(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += countHtmlFiles(full);
    else if (entry.name.endsWith('.html')) total += 1;
  }
  return total;
}

/** openapi paths + version. */
export function readOpenapiFacts(file = join(publicDir, 'openapi.json')) {
  const doc = readJson(file);
  return {
    version: doc?.info?.version ?? null,
    openapi: doc?.openapi ?? null,
    paths: doc && typeof doc.paths === 'object' ? Object.keys(doc.paths).length : 0,
  };
}

/** Shard count / entry count / on-disk bytes of the client search index. */
export function readSearchIndexFacts(
  manifestPath = join(dataDir, 'search-index-manifest.json'),
  dataRoot = dataDir,
) {
  if (!existsSync(manifestPath)) return null;
  const manifest = readJson(manifestPath);
  const shards = Array.isArray(manifest.shards) ? manifest.shards : [];
  const files = shards.map((shard) => join(dataRoot, shard.file));
  if (manifest.top?.file) files.push(join(dataRoot, manifest.top.file));
  let bytes = 0;
  for (const file of files) {
    if (existsSync(file)) bytes += statSync(file).size;
  }
  return {
    shards: shards.length,
    entries: Number(manifest.entries ?? 0),
    bytes,
  };
}

/** Sitemap shard count and the URLs they publish. */
export function readSitemapFacts(dir = join(publicDir, 'sitemaps')) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((name) => name.endsWith('.xml')).sort();
  let urls = 0;
  for (const file of files) urls += countLoc(join(dir, file));
  return { shards: files.length, urls };
}

/** The service-worker cache token — bumping it invalidates every old cache. */
export function readServiceWorkerVersion(file = join(publicDir, 'sw.js')) {
  if (!existsSync(file)) return null;
  const source = readFileSync(file, 'utf8');
  const match = /const VERSION = ['"]([^'"]+)['"]/.exec(source);
  return match ? match[1] : null;
}

/** Bilingual catalog coverage: leaf-key counts and the keys a locale lacks. */
export function readI18nFacts() {
  const en = flattenCatalog(catalogs.en, '', {});
  const zh = flattenCatalog(catalogs['zh-CN'], '', {});
  const enKeys = Object.keys(en);
  const zhKeys = Object.keys(zh);
  const missingInZh = enKeys.filter((key) => !(key in zh)).length;
  const missingInEn = zhKeys.filter((key) => !(key in en)).length;
  return {
    en: enKeys.length,
    zh: zhKeys.length,
    missingInZh,
    missingInEn,
    missing: Math.max(missingInZh, missingInEn),
  };
}

/** Everything measurable in one pass. */
export function buildFacts({ now = new Date(), includeDist = true } = {}) {
  const dist = includeDist && existsSync(distDir) ? distDir : null;
  return {
    schema: BUILD_FACTS_SCHEMA,
    v: BUILD_FACTS_VERSION,
    generatedAt: now.toISOString(),
    openapi: readOpenapiFacts(),
    searchIndex: readSearchIndexFacts(),
    sitemap: readSitemapFacts(),
    serviceWorker: { version: readServiceWorkerVersion() },
    i18n: readI18nFacts(),
    astro: dist ? { pages: countHtmlFiles(dist) } : null,
  };
}

/** Write one facts object to a path, creating the parent directory. */
export function writeFacts(file, facts) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(facts, null, 2)}\n`, 'utf8');
}

function main() {
  // Fail closed on the one input that lives in git: a facts file built
  // without the OpenAPI contract would be a lie. The search-index manifest
  // is a chain product (gitignored) — a fresh checkout measures everything
  // else and reports `searchIndex: null`, which the console renders as
  // unavailable rather than as numbers.
  const openapiFile = join(publicDir, 'openapi.json');
  if (!existsSync(openapiFile)) {
    console.error(`build-facts: missing ${openapiFile}`);
    console.error('build-facts: run the earlier chain steps first.');
    process.exitCode = 1;
    return;
  }
  const facts = buildFacts();
  const target = join(dataDir, 'build-facts.json');
  writeFacts(target, facts);
  let distTarget = null;
  if (facts.astro) {
    distTarget = join(distDir, 'data', 'build-facts.json');
    writeFacts(distTarget, facts);
  }
  console.log(
    `build-facts: openapi ${facts.openapi.version} (${facts.openapi.paths} paths) · `
    + `index ${facts.searchIndex ? `${facts.searchIndex.shards} shards / ${facts.searchIndex.entries} entries / ${facts.searchIndex.bytes} B` : 'unbuilt'} · `
    + `sitemap ${facts.sitemap ? `${facts.sitemap.shards} shards / ${facts.sitemap.urls} urls` : 'unbuilt'} · `
    + `sw ${facts.serviceWorker.version} · i18n en ${facts.i18n.en} / zh ${facts.i18n.zh} (missing ${facts.i18n.missing}) · `
    + `pages ${facts.astro ? facts.astro.pages : 'unknown'}`,
  );
  console.log(`build-facts: wrote ${target}${distTarget ? ` and ${distTarget}` : ''}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
