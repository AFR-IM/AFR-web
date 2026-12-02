// test/admin-build-facts.test.ts — the monitor board's public data-plane
// block (coverage audit P2-16 / P2-26).
//
// The afr-api Worker has no ASSETS binding, so it reads the published
// `/data/build-facts.json` over HTTPS. Rules under test: the request carries a
// User-Agent (SSOT pitfall #28), the answer is cached in-process for five
// minutes, a body with the wrong schema tag is refused, and every failure
// degrades to 不可用 instead of a 500.

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  clearBuildFactsCache,
  readBuildFacts,
  readMonitorBoard,
  renderMonitorBoard,
  type BuildFacts,
} from '../src/admin-monitor.ts';
import { openSeededDb } from './helpers.ts';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const URL_UNDER_TEST = 'https://afr.im/data/build-facts.json';

const sample: BuildFacts = {
  schema: 'afr.build-facts',
  v: 1,
  generatedAt: '2026-12-01T06:00:00.000Z',
  openapi: { version: '1.6.0', openapi: '3.1.0', paths: 54 },
  searchIndex: { shards: 27, entries: 7841, bytes: 583529 },
  sitemap: { shards: 4, urls: 23342 },
  serviceWorker: { version: 'afr-sw-v5' },
  i18n: { en: 429, zh: 429, missingInZh: 0, missingInEn: 0, missing: 0 },
  astro: { pages: 54 },
};

function fakeFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, impl };
}

test('the snapshot is fetched with a User-Agent and cached for five minutes', async (t: TestContext) => {
  t.after(() => clearBuildFactsCache());
  clearBuildFactsCache();
  const { calls, impl } = fakeFetch(sample);

  const first = await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: impl }, NOW);
  assert.deepEqual(first, sample);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL_UNDER_TEST);
  const headers = new Headers(calls[0].init?.headers);
  assert.ok(headers.get('user-agent'), 'a Worker fetch must send a User-Agent (SSOT pitfall #28)');

  // Inside the TTL nothing is fetched again.
  const again = await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: impl }, new Date(NOW.getTime() + 60_000));
  assert.deepEqual(again, sample);
  assert.equal(calls.length, 1, 'served from the in-process cache');

  // Past the TTL the cache is refreshed.
  await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: impl }, new Date(NOW.getTime() + 6 * 60_000));
  assert.equal(calls.length, 2);

  // An explicit clear forces the next read to fetch.
  clearBuildFactsCache();
  await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: impl }, NOW);
  assert.equal(calls.length, 3);
});

test('a failed, refused or malformed fetch degrades to null', async (t: TestContext) => {
  t.after(() => clearBuildFactsCache());

  clearBuildFactsCache();
  const boom = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  assert.equal(await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: boom }, NOW), null);

  clearBuildFactsCache();
  const notFound = fakeFetch({ error: 'not found' }, 404).impl;
  assert.equal(await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: notFound }, NOW), null);

  clearBuildFactsCache();
  const wrongSchema = fakeFetch({ schema: 'something.else', v: 1 }).impl;
  assert.equal(await readBuildFacts({ url: URL_UNDER_TEST, fetchImpl: wrongSchema }, NOW), null);

  clearBuildFactsCache();
  assert.equal(await readBuildFacts(undefined, NOW), null, 'no configured URL → no fetch at all');
});

test('the monitor board renders the snapshot, or 不可用 when it is missing', async (t: TestContext) => {
  t.after(() => clearBuildFactsCache());
  const { db, raw } = openSeededDb();
  t.after(() => raw.close());

  clearBuildFactsCache();
  const withFacts = await readMonitorBoard(db, NOW, undefined, { url: URL_UNDER_TEST, fetchImpl: fakeFetch(sample).impl });
  assert.deepEqual(withFacts.buildFacts, sample);
  const html = renderMonitorBoard(withFacts).toString();
  assert.match(html, /公开数据面/);
  assert.match(html, /1\.6\.0/);
  assert.match(html, /27 分片/);
  assert.match(html, /afr-sw-v5/);
  assert.match(html, /缺失 0 键/);
  assert.match(html, /23342 条 URL/);

  clearBuildFactsCache();
  const failing = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  const withoutFacts = await readMonitorBoard(db, NOW, undefined, { url: URL_UNDER_TEST, fetchImpl: failing });
  assert.equal(withoutFacts.buildFacts, null);
  const degraded = renderMonitorBoard(withoutFacts).toString();
  assert.match(degraded, /不可用/);
  assert.doesNotMatch(degraded, /afr-sw-v5/);

  // No URL configured → the block says so and the board still renders.
  clearBuildFactsCache();
  const unconfigured = await readMonitorBoard(db, NOW, undefined, undefined);
  assert.equal(unconfigured.buildFacts, null);
  assert.match(renderMonitorBoard(unconfigured).toString(), /BUILD_FACTS_URL/);
});
