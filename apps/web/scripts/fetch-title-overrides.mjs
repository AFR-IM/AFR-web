#!/usr/bin/env node
// @afr/web — the manual site titles, fetched from the public API.
//
// Why
//   The site build derives every title from the snapshot (the scanner's own
//   field first, the homepage body as the fallback). An operator can also
//   type a title in the admin console (sites.title_override); that label is
//   the better answer, so the build has to know about it: the API publishes
//   {domain: title} for the sites labelled by hand, and the build applies it.
//
//   Without this the public pages would keep the snapshot title while the
//   API, the badge and the MCP answer with the manual one — the site would
//   show two different titles at once (the same gap category_override had
//   before /api/v1/category-overrides existed).
//
// Failure is never fatal
//   The build falls back to the snapshot titles — the same titles it shipped
//   before the manual ones existed. A build must not die because an endpoint
//   is down, so every failure ends as an empty map and a warning.

import { pathToFileURL } from 'node:url';
import { sanitizeTitleOverrides } from '../src/data/detail.ts';

/** The public, read-only endpoint that publishes the manual titles. */
export const TITLE_OVERRIDES_ENDPOINT = '/api/v1/title-overrides';

/** The API base the build reads from. */
export const DEFAULT_API_BASE = 'https://afr.im';

/** An endpoint that does not answer in time must not hang the build. */
const REQUEST_TIMEOUT_MS = 8000;

/**
 * The manual site titles: domain → title.
 *
 * Any failure (network, HTTP status, malformed payload) yields an empty
 * map: the build then ships the snapshot titles instead of stopping.
 */
export async function fetchTitleOverrides({ fetchImpl = fetch, apiBase = DEFAULT_API_BASE } = {}) {
  const base = String(apiBase).replace(/\/+$/, '');
  const url = `${base}${TITLE_OVERRIDES_ENDPOINT}`;
  try {
    const res = await fetchImpl(url, {
      headers: {
        accept: 'application/json',
        // Some edges refuse a request without one.
        'user-agent': 'afr-build (+https://afr.im)',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const raw = await res.json();
    return sanitizeTitleOverrides(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Title overrides unavailable (${url}); the build keeps the snapshot titles: ${reason}`);
    return {};
  }
}

// Run directly: print the map (a quick manual check of the endpoint).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const map = await fetchTitleOverrides();
  console.log(JSON.stringify(map, null, 2));
}
