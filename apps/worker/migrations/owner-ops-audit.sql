-- Owner-side write audit (coverage audit P2-25).
--
-- The console's own writes already travel in `admin_audit` beside an
-- `admin_requests` claim, so every administrator action has a receipt. The
-- public API's owner writes had no trail at all — the board could not see
-- what an owner actually did. This table is the owner counterpart: one
-- append-only row per action, read-only from `/admin/owner-ops`.
--
-- Idempotency — an owner has no admin request id:
--
--   dedup_key = SHA-256(action | subject | target | payloadJson | utcMinute)
--   utcMinute = "YYYY-MM-DDTHH:MM" in UTC (the created_at minute prefix)
--
-- The same subject, action, object and payload inside one UTC minute is one
-- network retry and lands exactly one row — `ON CONFLICT(dedup_key) DO
-- NOTHING` skips it idempotently instead of failing the owner's request.
-- The same request in a later minute is a NEW real action and is recorded,
-- which is why payloads must never carry a timestamp: the only time
-- granularity lives in the key.
--
-- Deliberately there is NO "duplicate INSERT aborts" trigger here. admin_audit
-- aborts replays because it has a request id to compare against; this table
-- has none, so a duplicate is a retry to ignore, not a violation to reject.
--
-- Payloads carry identifiers and numbers only: never a manage/verify/recovery
-- token, never a challenge value, never a mailbox address, never claim copy.
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/owner-ops-audit.sql --remote
CREATE TABLE IF NOT EXISTS owner_ops_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,        -- stable action name, see src/owner-ops-audit.ts
  subject TEXT NOT NULL,       -- masked mailbox (`o***@example.com`) or bare domain
  target TEXT NOT NULL,        -- 'site:<domain>'
  payload_json TEXT,           -- non-sensitive ids/numbers only (see red line above)
  dedup_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_ops_audit_recent ON owner_ops_audit(created_at, id);
CREATE INDEX IF NOT EXISTS idx_owner_ops_audit_target ON owner_ops_audit(target, id);

-- Same append-only guards as admin_audit: the trail is written once and read
-- forever. There is no BEFORE INSERT guard on purpose — dedupe is an
-- idempotent skip (ON CONFLICT DO NOTHING), not an abort.
CREATE TRIGGER IF NOT EXISTS owner_ops_audit_no_update
BEFORE UPDATE ON owner_ops_audit BEGIN
  SELECT RAISE(ABORT, 'owner ops audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS owner_ops_audit_no_delete
BEFORE DELETE ON owner_ops_audit BEGIN
  SELECT RAISE(ABORT, 'owner ops audit is append-only');
END;
