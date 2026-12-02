-- Domain B console writes (coverage audit P1-10 / P1-14).
-- Additive: two write-only views with one INSTEAD OF INSERT trigger each,
-- idempotent on re-apply (CREATE ... IF NOT EXISTS). Depends on admin_audit /
-- admin_requests (migrations/admin-domains.sql), on `submissions` and on
-- `sites`. Same shape as `admin_claim_unpublish` (migrations/claim-unpublish.sql).
--
-- Both statements write the business change and its admin_audit row in the
-- SAME statement; the caller puts the admin_requests claim into the same
-- db.batch, so a change, its receipt and its replay key land together or not
-- at all.

-- ---------------------------------------------------------------------------
-- 1. Reject a submission before the scanner ever sees it.
--
-- Before this file `submissions.status = 'rejected'` was declared in
-- schema.sql but had no writer at all: a spam submission could only be
-- watched while the queue drained it. The guard is fail-closed — only a row
-- that is still waiting (`queued` / `pending`) can be rejected, so an item
-- already handed to the scanner is never yanked out from under the runner
-- (its POST /api/v1/queue/:domain/done would then answer 404).
--
-- `rejected` is not one of the queue's active states
-- (`GET /api/v1/queue` reads `status IN ('queued','pending','scanning')`),
-- so a rejected row disappears from the public queue immediately and is not
-- picked up by any drain. A rejected row stays retryable from domain A.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_submission_reject
  (request_id, subject, submission_id) AS
  SELECT request_id, subject, 0 AS submission_id FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_submission_reject_insert
INSTEAD OF INSERT ON admin_submission_reject BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'submission.reject', NEW.subject, 'submission:' || q.id,
         json_object('domain', q.domain, 'status', q.status, 'source', q.source),
         json_object('domain', q.domain, 'status', 'rejected'),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM submissions q
  WHERE q.id = NEW.submission_id
    AND q.status IN ('queued', 'pending')
    AND q.domain IS NOT NULL AND trim(q.domain) <> '';
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE submissions
     SET status = 'rejected'
   WHERE id = NEW.submission_id AND status IN ('queued', 'pending');
END;

-- ---------------------------------------------------------------------------
-- 2. Revoke the owner-verified flag.
--
-- The only writer of `sites.verified = 1` is GET /api/v1/verify/check; there
-- was no way back. The console now flips it to 0 for exactly the sites that
-- are verified — a no-op writes no audit row and the caller reports a
-- conflict. `verified` is never touched by d1-sync (scanner-owned columns
-- only), so a revoked flag survives the next snapshot upsert, and every
-- runtime read path (`/api/v1/sites*`, the MCP stats aggregate) sees 0 on
-- the next query. The `owners` row and the mailbox binding are deliberately
-- left alone: revoking a flag must not destroy the owner's three locks.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_verified_revoke
  (request_id, subject, domain) AS
  SELECT request_id, subject, '' AS domain FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_verified_revoke_insert
INSTEAD OF INSERT ON admin_verified_revoke BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'site.unverify', NEW.subject, 'site:' || s.domain,
         json_object('verified', s.verified),
         json_object('verified', 0),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sites s
  WHERE s.domain = NEW.domain AND s.verified = 1;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE sites
     SET verified = 0,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE domain = NEW.domain AND verified = 1;
END;
