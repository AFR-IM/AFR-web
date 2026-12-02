-- M? domain A (scan & data): manual site status + operator-triggered rescan.
-- Additive: two write-only views, each with one INSTEAD OF INSERT trigger that
-- performs the business write and its admin_audit row in the SAME statement.
-- The caller puts the admin_requests claim into the same db.batch, so a change
-- and its audit trail and its replay claim land together or not at all
-- (same shape as admin_site_reclassify in migrations/admin-domains.sql).
--
-- sites.status had exactly one writer before this file: the daily
-- directory-alerts reconcile against public/data/delisted.json. Emergency
-- takedowns therefore needed a file edit + push + up to 24 h wait.

-- ---------------------------------------------------------------------------
-- 1. Site status machine: active / pending / unreachable / delisted.
-- Any of the four states may be set from any other; the reason travels inside
-- the audit row (before = old status, after = new status + reason). A no-op
-- (same status) writes nothing and no audit row, which the caller reports as
-- a conflict.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_site_status
  (request_id, subject, domain, status, reason) AS
  SELECT request_id, subject, '' AS domain, '' AS status, '' AS reason
  FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_site_status_insert
INSTEAD OF INSERT ON admin_site_status BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'site.status', NEW.subject, 'site:' || s.domain,
         json_object('status', s.status),
         json_object('status', NEW.status, 'reason', trim(NEW.reason)),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sites s
  WHERE s.domain = NEW.domain
    AND s.status IS NOT NEW.status
    AND NEW.status IN ('active', 'pending', 'unreachable', 'delisted')
    AND length(trim(NEW.reason)) BETWEEN 1 AND 200;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE sites
     SET status = NEW.status,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE domain = NEW.domain AND status IS NOT NEW.status;
END;

-- ---------------------------------------------------------------------------
-- 2. Manual rescan enqueue (coverage audit P1-9). One row per domain, shape
-- identical to the queue drain's own rows: source 'on_demand', status
-- 'queued', priority 0. The guard mirrors the public rescan/submit semantics:
-- one active row per domain, and no re-enqueue within a 30-minute window.
-- The domain itself is validated by the caller (registered-domain regex);
-- the trigger only enforces the queue-shape invariants.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_queue_enqueue
  (request_id, subject, domain) AS
  SELECT request_id, subject, '' AS domain FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_queue_enqueue_insert
INSTEAD OF INSERT ON admin_queue_enqueue BEGIN
  INSERT INTO submissions (domain, source, status, created_at, priority)
  SELECT NEW.domain, 'on_demand', 'queued', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 0
  WHERE NEW.domain <> ''
    AND NOT EXISTS (
      SELECT 1 FROM submissions existing
      WHERE existing.domain = NEW.domain
        AND (existing.status IN ('queued', 'pending', 'scanning')
             OR existing.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 minutes'))
    );
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  VALUES (NEW.request_id, 'rescan.enqueue', NEW.subject, 'domain:' || NEW.domain, NULL,
          json_object('domain', NEW.domain, 'source', 'on_demand', 'status', 'queued'),
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;
