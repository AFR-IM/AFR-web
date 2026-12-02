// src/scan-dispatch.ts — the GitHub Actions dispatch of the on-demand queue.
//
// Extracted from src/index.ts so the administrator console (admin.ts, the
// manual rescan form) can ask for the very same drain without importing the
// whole router: one module, one URL, one body shape. The contract is the
// existing one — POST scan.yml with inputs {mode:'queue'}, which fetches
// GET /api/v1/queue, scans those domains and reports each one back through
// POST /api/v1/queue/:domain/done.
//
// Soft-fail by contract: a missing token or a failed call never fails the
// caller — the daily cron drains the queue anyway.

export const SCAN_DISPATCH_URL =
  'https://api.github.com/repos/AFR-IM/AFR-web/actions/workflows/scan.yml/dispatches';

/** Ask GitHub Actions to drain the scan queue now. Never throws. */
export async function dispatchScanQueue(
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<'ok' | 'deferred'> {
  if (!token) {
    console.warn('search-scan: GITHUB_DISPATCH_TOKEN not set, dispatch deferred');
    return 'deferred';
  }
  try {
    const res = await fetchImpl(SCAN_DISPATCH_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main', inputs: { mode: 'queue' } }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn(`search-scan: dispatch failed (HTTP ${res.status}), deferred`);
      return 'deferred';
    }
    return 'ok';
  } catch (err) {
    console.warn(
      `search-scan: dispatch error (${err instanceof Error ? err.message : String(err)}), deferred`,
    );
    return 'deferred';
  }
}
