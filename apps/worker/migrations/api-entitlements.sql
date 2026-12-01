-- L3 data-API plan: append-only entitlement event log.
-- Safe to run repeatedly (CREATE ... IF NOT EXISTS only).
--
-- The current plan of a subject is *derived* by replaying its events in id
-- order — the same rule set as pro_entitlement_events (the replay lives in
-- src/entitlements.ts, shared by both logs). Granting stays limited to
-- confirmed data-API orders in the local AIPAY ledger (billing_orders,
-- purpose = 'api'), and only an explicit revoke event ends a plan.
--
-- The plan is its own product: it buys the paid machine-API budget and
-- nothing else. It never grants a Pro perk, and revoking Pro never takes
-- away paid API time somebody bought (src/api-entitlements.ts).
--
-- Apply ONCE to an existing D1 database:
--   wrangler d1 execute aiapp --file apps/worker/migrations/api-entitlements.sql --remote
CREATE TABLE IF NOT EXISTS api_entitlement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_merchant_order_id TEXT NOT NULL,
  subject_id TEXT NOT NULL CHECK (trim(subject_id) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'renew', 'revoke')),
  term_days INTEGER,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- One grant/renew event per source order: a replayed order cannot extend a
-- plan twice. Partial, because the kind is decided at insert time and two
-- concurrent inserts could pick 'grant' and 'renew' for the same order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_entitlement_events_order_term
  ON api_entitlement_events(source_merchant_order_id) WHERE kind IN ('grant', 'renew');
-- One revoke per reference (an order id or an admin:<uuid>).
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_entitlement_events_order_revoke
  ON api_entitlement_events(source_merchant_order_id) WHERE kind = 'revoke';
CREATE INDEX IF NOT EXISTS idx_api_entitlement_events_subject
  ON api_entitlement_events(subject_id, id);
