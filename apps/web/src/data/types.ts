// @afr/web data layer types — derived from AFR-data scan snapshots
// (the data repo's JSON is the SSOT; Pages bakes /data/*.json at build time).

import type { Grade, GradeState, StrategyTag } from '../../../../packages/shared/src/index.ts';

export type { Grade, GradeState, StrategyTag };

/** Aggregated site row used by cards / leaderboard / detail header. */
export interface SiteCard {
  domain: string;
  title?: string;
  score: number;
  /** 'Pending' = unratable (no readable homepage/robots) — excluded from natural ranking */
  grade: GradeState;
  strategyTag: StrategyTag;
  category?: string; // category slug
  tags?: string[]; // secondary tags
  lang?: string;
  rankSource?: number; // Tranco rank
  verified?: boolean;
  scannedAt: string; // ISO
}

export interface CategoryCount {
  slug: string;
  count: number;
}

export interface Distribution {
  A: number;
  B: number;
  C: number;
  D: number;
  F: number;
  unscanned?: number;
}

/** Payload for the homepage (P1). */
export interface HomeData {
  generatedAt: string;
  /** number of rated (scored) sites — pending sites are excluded everywhere */
  total: number;
  avgScore: number;
  distribution: Distribution;
  /** sites scanned but not ratable (no readable homepage/robots) — excluded from total */
  pendingCount?: number;
  /** Runtime directory totals captured from the public stats API at build time. */
  verifiedCount?: number;
  /** Detail-page visits (browser-day deduplicated) + page visits on home /
   * category / search — the same deduplicated unit on both sides, so the two
   * can be added into one honest headline number. */
  totalViews?: number;
  statsCapturedAt?: string;
  /** Platform counters from the same stats snapshot; each one is published on
   * the homepage with a plain-language口径 note (see index.astro). */
  platform?: {
    /** evidence rows in D1 — the raw proof behind every score */
    evidence: number;
    /** scans ingested since launch */
    scans: number;
    /** distinct hosts embedding the AFR badge in the last 7 days */
    badgeHosts7d: number;
    /** sites in the directory (rated + pending) */
    listed: number;
  };
  categories: CategoryCount[];
  /** top sites by score — natural ranking, pure AFR desc (red line) */
  leaderboard: SiteCard[];
  /** newest scans first */
  latest: SiteCard[];
}

/** Payload for a category page (P2). */
export interface CategoryData {
  slug: string;
  count: number;
  sites: SiteCard[]; // sorted by score desc by default
}

/** Check row inside the detail report card (P3). */
export interface SiteCheck {
  id: string;
  layer: 'L1' | 'L2' | 'L3';
  name: string; // English canonical name (packages/afr output)
  awarded: number;
  max: number;
  status: 'pass' | 'partial' | 'fail' | 'unknown';
  evidence?: { source: string; detail: string };
}

export interface SiteLayer {
  layer: 'L1' | 'L2' | 'L3';
  name: string;
  awarded: number;
  max: number;
  checks: SiteCheck[];
}

/** Full detail payload (P3). */
export interface SiteDetail extends SiteCard {
  engineVersion: string;
  scannerVersion: string;
  layers: SiteLayer[];
  breakdown: Record<string, number>;
  /** one entry per rescan so far; 'Pending' grade allowed for unratable scans */
  history: { date: string; score: number; grade: GradeState }[];
  claim?: string; // published owner statement
  /** set when the entry is retired from public listings (see src/data/delisted.json) */
  delistedNote?: { noteEn: string; noteZh: string };
}
