#!/usr/bin/env node
// @afr/web — the Tranco rank the cards carry (the "Rank" sorter on a
// category page reads it; the leaderboard and the detail payload carry it
// too, so every SiteCard-shaped payload answers the same question).
//
// Why
//   The catalog was cut from the Tranco top-1M list, but the scan kept the
//   domain column and dropped the rank column, so `rankSource` was missing
//   from every card and the rank sorter fell back to the score order. The
//   list is public and stable, so the rank can be joined back at build
//   time — from the very list the segments were cut from. The D1 side of
//   the same join is scripts/backfill-tranco-ranks.mjs; this module shares
//   its parser and its download, so the two can never read the list
//   differently.
//
// Failure is never fatal
//   The rank is auxiliary data: a failed download, an offline machine or a
//   malformed list ends as an empty map with a warning, and the cards ship
//   without a `rankSource` key — the page then sorts by score, which is
//   exactly what it did before. A build must never die because
//   tranco-list.eu is down.

import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// Import side effect check: that module only computes its own paths at load
// time — the CLI (and every wrangler call) sits behind an isMain guard.
import { fetchList, parseList } from '../../../scripts/backfill-tranco-ranks.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// apps/web/scripts → repo root; the shared download lives in <root>/tmp.
const REPO_ROOT = resolve(HERE, '../../..');

/** The list itself: download + unzip into <root>/tmp (the backfill's copy). */
async function readDefaultList() {
  // A fresh checkout has no tmp/ yet and curl cannot create it, so the
  // directory is made first — otherwise every CI run would degrade.
  await mkdir(join(REPO_ROOT, 'tmp'), { recursive: true });
  return fetchList();
}

/**
 * The Tranco ranks: domain → rank.
 *
 * `readList` exists for the tests; the default reads the public list the
 * same way the D1 backfill does. Every failure (download, unzip, parse)
 * yields an empty map with a warning — never an exception.
 */
export async function loadTrancoRanks({ readList = readDefaultList } = {}) {
  try {
    const ranks = parseList(await readList());
    if (ranks.size === 0) throw new Error('the list held no usable "rank,domain" rows');
    console.log(`tranco rank: ${ranks.size} domains available to join onto the cards`);
    return ranks;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Tranco rank list unavailable; cards ship without rankSource: ${reason}`);
    return new Map();
  }
}

/**
 * The rank of one domain, or undefined when it is not in the list.
 *
 * A site that is not in the top 1M (an on-demand submission) keeps no rank
 * — that is the fact, not a gap. Junk never turns into a rank: a domain
 * that is not a string, or a list entry that is not a positive number,
 * reads as "no rank".
 */
export function rankOf(ranks, domain) {
  if (!(ranks instanceof Map) || typeof domain !== 'string') return undefined;
  const key = domain.trim().toLowerCase();
  if (!key) return undefined;
  const rank = ranks.get(key);
  return Number.isFinite(rank) && rank > 0 ? rank : undefined;
}

/**
 * Attach the Tranco rank to a card payload, in place.
 *
 * The key is omitted — never null, never 0 — when the domain is not in the
 * list, so a card without a rank serializes exactly as it did before the
 * join. Call it before `scannedAt` is set to keep the SiteCard key order.
 */
export function attachRank(card, ranks, domain) {
  const rank = rankOf(ranks, domain);
  if (rank !== undefined) card.rankSource = rank;
  return card;
}
