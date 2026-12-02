-- Page-level view counters for the three surfaces that carry placements:
-- the home page, the category pages and the search page.
--
-- Why a separate table from `page_views`: page_views is keyed by domain and
-- counts DETAIL-page visits (one beacon per browser per domain per UTC day).
-- Advertisers ask about the home/category/search surfaces, so those need their
-- own raw load counter (how often the slot's page was opened) plus a
-- browser-day deduplicated visitor count (the honest "people" number).
--
--   day      UTC calendar day (YYYY-MM-DD)
--   page     'home' | 'category' | 'search'  — whitelisted in src/index.ts
--   key      category slug for page='category'; '' for home and search
--   views    every page load that reached the beacon (raw page-load signal —
--            NOT a visibility-verified ad impression; the ads system counts
--            its own impressions in ad_event_days)
--   visitors browsers seen that day (localStorage `afr-pv:` dedup, fresh=1)
--
-- Two write bounds, both enforced in src/index.ts:
--   * per slot per day   PAGE_STATS_DAILY_CAP      (WHERE views < ? in the upsert)
--   * per day, all slots PAGE_STATS_DAILY_BUDGET   (pre-write SUM check)
-- The budget is the one that protects the shared D1 row-write quota: the slot
-- cap alone would allow cap × 16 slots of writes in a single UTC day.
--
-- The (day, page, key) primary key keeps one row per slot per day, so a new
-- UTC day always starts a fresh row and neither guard can freeze a counter
-- forever.
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/page-stats.sql --remote
CREATE TABLE IF NOT EXISTS page_stats (
  day TEXT NOT NULL,                  -- UTC YYYY-MM-DD
  page TEXT NOT NULL,                 -- 'home' | 'category' | 'search'
  key TEXT NOT NULL,                  -- category slug; '' for home/search
  views INTEGER NOT NULL DEFAULT 0,   -- raw page loads (see header for semantics)
  visitors INTEGER NOT NULL DEFAULT 0, -- browser-day deduplicated visitors
  PRIMARY KEY (day, page, key)
);
