-- Materialised platform counters for GET /api/v1/stats (single row).
--
-- Why this table exists: the `platform` group is four full-table COUNTs
-- (scans + evidence + submissions + badge_referrers) — 233,692 D1 row reads
-- per call at today's volume. The D1 free tier allows 5M row reads/day, and
-- on 2026-12-03 the stats/categories endpoints started 500ing at midnight
-- UTC because the daily budget was exhausted: 10 runs of that one COUNT cost
-- 2.34M reads (47% of the quota) and the 60s in-process memo cannot span
-- isolates. Reading this row costs 1 read instead of ~233k.
--
--   id          always 1 — a single-row materialised view, not a log
--   payload     JSON: PlatformStats {scans,evidence,submissions,badge_hosts_7d}
--   computed_at ISO8601 UTC; the read path accepts a row younger than 24h
--
-- Refresh strategy: the worker.daily cron calls refreshPlatformStats() in
-- src/index.ts, which recomputes the four COUNTs and UPSERTs this row. The
-- read path in GET /api/v1/stats serves a fresh row directly and falls back
-- to the live COUNT when the row is missing / stale / corrupt (it never
-- writes — read traffic must not consume write quota).
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/stats-snapshot.sql --remote
CREATE TABLE IF NOT EXISTS stats_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL,      -- JSON: PlatformStats {scans,evidence,submissions,badge_hosts_7d}
  computed_at TEXT NOT NULL   -- ISO8601 UTC
);
