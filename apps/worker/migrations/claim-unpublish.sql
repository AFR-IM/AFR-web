-- Withdraw a published owner statement (coverage audit P0-3).
-- Additive: one write-only view with an INSTEAD OF trigger, idempotent on
-- re-apply. Depends on admin_audit/admin_requests (migrations/admin-domains.sql)
-- and on the claims table.
--
-- Before this file a published claim could never leave the directory: the
-- moderation trigger only accepted `status = 'pending'`, so unpublishing meant
-- a raw D1 UPDATE with no audit row and no request id. Now the console
-- withdraws a statement the way every other console write works — one
-- statement writes the business change and its audit row, and the request id
-- is claimed in the same transaction. The runtime read paths
-- (GET /api/v1/claims, GET /api/v1/claims/published) both filter on
-- `status = 'published'`, so a withdrawn statement disappears from the API
-- immediately and from /data/claims.json at the next site build.

CREATE VIEW IF NOT EXISTS admin_claim_unpublish
  (request_id, subject, claim_id) AS
  SELECT request_id, subject, 0 AS claim_id FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_claim_unpublish_insert
INSTEAD OF INSERT ON admin_claim_unpublish BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'claims.unpublish', NEW.subject, 'claim:' || c.id,
         json_object('status', c.status),
         json_object('status', 'withdrawn'),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM claims c
  WHERE c.id = NEW.claim_id AND c.status = 'published';
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE claims
     SET status = 'withdrawn'
   WHERE id = NEW.claim_id AND status = 'published';
END;
