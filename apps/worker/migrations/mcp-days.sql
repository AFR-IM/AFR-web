-- ops_mcp_days — the durable per-day call counters behind POST /mcp
-- (coverage audit P2-15 / P2-34).
--
-- Why a table: the endpoint is read-only JSON-RPC and wrote nothing to D1,
-- so the only trace it ever left was the KV bucket behind its rate limiter —
-- one key per caller IP per minute, expiring with the window. That is a
-- ~last-two-minutes gauge, not history: the console could say "somebody is
-- calling right now" and nothing about yesterday.
--
-- Shape: one row per (UTC day, tool label). `tool` is a *bounded* label, not
-- the raw client string — the label function only ever emits the three tool
-- names, four protocol methods, `notification`, `invalid`, `rate_limited`
-- and two `*_other` buckets, so a flood of invented tool names can never
-- grow this table (an unbounded key here would be a table-growth vector on a
-- public endpoint).
--
--   calls   every POST /mcp that reached the handler, including the ones the
--           rate limiter refused (label `rate_limited`)
--   errors  of those, the ones answered with an error: a transport-level
--           JSON-RPC error (400), a rate-limit refusal (429) or a JSON-RPC
--           `error` member. A tool that answered `isError: true` is a
--           successful protocol call and is NOT counted here — it is a
--           business answer, not a failure of the endpoint.
--
-- Write budget (the reason this is not one write per request): the counter
-- accumulates in the isolate's memory and flushes to D1 at most once per
-- minute per isolate (src/mcp-days.ts), so request volume cannot translate
-- into D1 row writes — a public, CORS-open endpoint must not be able to
-- spend the shared write quota. The cost of that bound is that an isolate
-- recycled inside its own minute window drops that window's counts, so the
-- numbers are a lower bound; the KV block on the same panel still shows the
-- live intensity.
--
-- Growth: one row per day per label ever (≤12/day), no prune — a year of
-- history is a few thousand tiny rows.
--
-- Apply once, before the deploy that starts writing:
--   wrangler d1 execute aiapp --file migrations/mcp-days.sql --remote

CREATE TABLE IF NOT EXISTS ops_mcp_days (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  errors INTEGER NOT NULL DEFAULT 0 CHECK (errors >= 0),
  PRIMARY KEY (day, tool)
);
