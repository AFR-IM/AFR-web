-- Page-level view counters for the three surfaces that carry placements:
-- the home page, the category pages and the search page.
--
-- Why a separate table from `page_views`: page_views is keyed by domain and
-- counts DETAIL-page visits (one beacon per browser per domain per UTC day).
-- Advertisers buy slots on the home/category/search surfaces, so those need
-- their own raw view counter (the impression basis) plus a browser-day
-- deduplicated visitor count (the honest "people" number).
--
--   day      UTC calendar day (YYYY-MM-DD)
--   page     'home' | 'category' | 'search'  — whitelisted in src/index.ts
--   key      category slug for page='category'; '' for home and search
--   views    every page load that reached the beacon (raw, ad-impression basis)
--   visitors browsers seen that day (localStorage `afr-pv:` dedup, fresh=1)
--
-- The (day, page, key) primary key keeps one row per slot per day, so a new
-- UTC day always starts a fresh row and the per-slot daily write guard in
-- PAGE_STATS_SQL (`WHERE views < ?`) can never freeze a counter forever.
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/page-stats.sql --remote
CREATE TABLE IF NOT EXISTS page_stats (
  day TEXT NOT NULL,                  -- UTC YYYY-MM-DD
  page TEXT NOT NULL,                 -- 'home' | 'category' | 'search'
  key TEXT NOT NULL,                  -- category slug; '' for home/search
  views INTEGER NOT NULL DEFAULT 0,   -- raw page views (ad-impression basis)
  visitors INTEGER NOT NULL DEFAULT 0, -- browser-day deduplicated visitors
  PRIMARY KEY (day, page, key)
);
