// scripts/title-override-build.test.mjs — the manual site titles, from the
// API to the rendered detail page.
//
// Why it matters: the site build derives every title from the snapshot, but
// an operator can type a title in the admin console (sites.title_override).
// The manual label is the better answer, so it has to reach every public
// surface — the API, the badge, the static build and the on-demand detail
// page. When one of them keeps the snapshot title, the site shows two
// different titles at once (the exact gap category_override had).
//
// So this covers the whole path: the endpoint is read, a broken endpoint
// degrades to the old behaviour, the label reaches the detail payload, a
// malformed label is refused, the heuristic category still reads the
// *snapshot* title, and the runtime page reads the same map the build wrote.
//
// Run: node --test scripts/title-override-build.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'node:module';

import { fetchTitleOverrides } from '../apps/web/scripts/fetch-title-overrides.mjs';
import {
  TITLE_OVERRIDES_URL,
  buildDetail,
  resolveTitleOverride,
  sanitizeTitleOverrides,
} from '../apps/web/src/data/detail.ts';
import { categorize } from '../apps/web/src/data/categorize.mjs';

// The runtime module imports the delisted map as JSON; Node needs the
// import attribute for that, so the JSON is redirected to an empty module
// (the titles under test do not depend on the delisted notes).
register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('delisted.json')) {
    return { url: 'data:text/javascript,export default {}%3B', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`)}`,
  import.meta.url,
);
const { loadTitleOverrides } = await import('../apps/web/src/data/runtime-detail.ts');

/** A snapshot shaped like the real corpus output. */
function snapshot(domain = 'acme.test') {
  return {
    signals: {
      domain,
      homepage: { status: 200, url: `https://${domain}/`, title: 'Acme Widgets' },
    },
    afr: {
      domain,
      engineVersion: 'afr-1.5.0',
      scannerVersion: 'scanner-0.1.0',
      scannedAt: '2026-11-10T11:42:36.513Z',
      score: 87,
      grade: 'B',
      state: 'scored',
      strategyTag: 'Middle-Path',
      layers: [{ layer: 'L1', name: 'Reachability', awarded: 35, max: 35, checks: [] }],
      breakdown: { 'l1.robots.ai-policy': 25 },
    },
  };
}

/** Run a function with console.warn captured (the fetch warns on failure). */
async function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    return { result: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

// ── the endpoint read ──────────────────────────────────────────────────────

test('the manual titles are read from the public endpoint', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ 'acme.test': 'Acme — Home', 'blog.test': 'Blog' }),
    };
  };
  const map = await fetchTitleOverrides({ fetchImpl, apiBase: 'https://example.test/' });
  assert.deepEqual(map, { 'acme.test': 'Acme — Home', 'blog.test': 'Blog' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://example.test/api/v1/title-overrides');
  assert.match(String(seen[0].init?.headers?.accept), /application\/json/);
});

test('a broken endpoint degrades to an empty map instead of failing the build', async () => {
  const { result, warnings } = await captureWarnings(() =>
    fetchTitleOverrides({
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
  );
  assert.deepEqual(result, {});
  assert.equal(warnings.length, 1);

  const { result: onHttpError } = await captureWarnings(() =>
    fetchTitleOverrides({
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    }),
  );
  assert.deepEqual(onHttpError, {});
});

test('a malformed payload keeps only the usable titles', () => {
  const map = sanitizeTitleOverrides({
    'good.test': 'Good Title',
    'empty.test': '   ',
    'long.test': 'x'.repeat(201),
    'not-a-string.test': 42,
    'UPPER.test': 'Upper Title',
    'has space.test': 'Fine Title',
  });
  assert.deepEqual(map, { 'good.test': 'Good Title', 'upper.test': 'Upper Title' });

  assert.deepEqual(sanitizeTitleOverrides(['nope']), {});
  assert.deepEqual(sanitizeTitleOverrides(null), {});
});

// ── the detail payload ─────────────────────────────────────────────────────

test('a manual title replaces the snapshot title', () => {
  const detail = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, undefined, {
    'acme.test': 'Acme — Home',
  });
  assert.equal(detail.title, 'Acme — Home');
});

test('without a label the payload is exactly what it was before', () => {
  const before = buildDetail(snapshot(), 'acme.test');
  const after = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, undefined, {
    'other.test': 'Elsewhere',
  });
  assert.deepEqual(after, before);
  assert.equal(after.title, 'Acme Widgets');
});

test('an empty or over-long title is ignored, never blanked', () => {
  for (const bad of ['', '   ', 'x'.repeat(201)]) {
    const detail = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, undefined, {
      'acme.test': bad,
    });
    assert.equal(detail.title, 'Acme Widgets', `title must be ignored: ${JSON.stringify(bad)}`);
  }
});

test('the title is matched on the domain, case-insensitively', () => {
  const detail = buildDetail(snapshot('ACME.test'), 'ACME.test', undefined, undefined, undefined, undefined, {
    'acme.test': 'Acme — Home',
  });
  assert.equal(detail.title, 'Acme — Home');
});

test('the heuristic category still reads the snapshot title', () => {
  // A manual title is a display decision, not a re-classification: the
  // category must not move because an operator retyped the headline.
  const detail = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, undefined, {
    'acme.test': 'Breaking News 24/7',
  });
  assert.equal(detail.title, 'Breaking News 24/7');
  assert.equal(detail.category, categorize('acme.test', 'Acme Widgets', undefined));
});

test('the key order of the payload does not move', () => {
  const detail = buildDetail(snapshot(), 'acme.test', undefined, undefined, undefined, undefined, {
    'acme.test': 'Acme — Home',
  });
  assert.deepEqual(Object.keys(detail), [
    'domain',
    'title',
    'score',
    'grade',
    'strategyTag',
    'category',
    'scannedAt',
    'engineVersion',
    'scannerVersion',
    'layers',
    'breakdown',
    'history',
  ]);
});

test('resolveTitleOverride is the COALESCE the API answers with', () => {
  assert.equal(resolveTitleOverride('acme.test', 'Snapshot', { 'acme.test': 'Manual' }), 'Manual');
  assert.equal(resolveTitleOverride('acme.test', 'Snapshot', {}), 'Snapshot');
  assert.equal(resolveTitleOverride('acme.test', 'Snapshot'), 'Snapshot');
  assert.equal(
    resolveTitleOverride('acme.test', 'Snapshot', { 'acme.test': 'x'.repeat(201) }),
    'Snapshot',
  );
});

// ── the runtime page ───────────────────────────────────────────────────────

/** A runtime whose ASSETS binding answers with the given payload. */
function runtimeWithAssets(payload, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    runtime: {
      env: {
        ASSETS: {
          fetch: async (req) => {
            calls.push(req.url);
            if (fail) throw new Error('asset binding is broken');
            return { ok: true, status: 200, json: async () => payload };
          },
        },
      },
    },
  };
}

test('the runtime page reads the titles from the deployment asset', async () => {
  const { calls, runtime } = runtimeWithAssets({ 'acme.test': 'Acme — Home' });
  const map = await loadTitleOverrides(runtime, 'https://asset.test');
  assert.deepEqual(map, { 'acme.test': 'Acme — Home' });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith(TITLE_OVERRIDES_URL), calls[0]);
});

test('a broken asset falls back to the network, and a broken network to an empty map', async () => {
  const { runtime } = runtimeWithAssets({}, { fail: true });
  const original = globalThis.fetch;
  let requested = null;
  globalThis.fetch = async (url) => {
    requested = String(url);
    return { ok: true, status: 200, json: async () => ({ 'acme.test': 'From Network' }) };
  };
  try {
    const map = await loadTitleOverrides(runtime, 'https://fallback.test');
    assert.deepEqual(map, { 'acme.test': 'From Network' });
    assert.ok(requested.endsWith(TITLE_OVERRIDES_URL), requested);
  } finally {
    globalThis.fetch = original;
  }

  const { runtime: broken } = runtimeWithAssets({}, { fail: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const map = await loadTitleOverrides(broken, 'https://broken.test');
    assert.deepEqual(map, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the titles are read once per deployment, not once per request', async () => {
  const { calls, runtime } = runtimeWithAssets({ 'acme.test': 'Acme — Home' });
  const first = await loadTitleOverrides(runtime, 'https://cached.test');
  const second = await loadTitleOverrides(runtime, 'https://cached.test');
  assert.deepEqual(first, { 'acme.test': 'Acme — Home' });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1);
});

test('the titles are read again once the cache expires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { calls, runtime } = runtimeWithAssets({ 'acme.test': 'Acme — Home' });
  await loadTitleOverrides(runtime, 'https://expiring.test');
  assert.equal(calls.length, 1);
  t.mock.timers.tick(11 * 60 * 1000);
  await loadTitleOverrides(runtime, 'https://expiring.test');
  assert.equal(calls.length, 2);
});
