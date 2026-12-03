-- Console write: put a dead-letter notify_outbox row back into the queue
-- (coverage audit gap ⚠️9). Additive: one write-only view with one INSTEAD OF
-- INSERT trigger, idempotent on re-apply (CREATE ... IF NOT EXISTS). Depends
-- on admin_audit / admin_requests (migrations/admin-domains.sql) and on
-- `notify_outbox` (schema.sql). Same shape as `admin_ticket_close`
-- (migrations/admin-domains.sql).
--
-- The failure this closes: once a row's attempts reach NOTIFY_MAX_ATTEMPTS
-- the drain marks it `failed` and never touches it again — a dead letter with
-- no console action to requeue it. This view is the operator's requeue.
--
-- Fail-closed guard and statement order follow admin_ticket_close: the audit
-- row is written first (it can only exist if the target row was still
-- `failed`), `changes() = 0` then aborts the whole trigger — so a row that is
-- not failed, or an id that does not exist, changes nothing and writes no
-- audit. The caller puts the admin_requests claim into the same db.batch, so
-- the requeue, its receipt and its replay key land together or not at all;
-- because this trigger only ever writes a 0-or-1-row audit INSERT (views do
-- not report rowcounts to the caller), the caller confirms the landing by
-- counting its own `notify.retry` audit row.
--
-- `last_error` is deliberately NOT cleared: it is the trace of the last
-- failure and the board still shows why the row died. The next successful
-- delivery overwrites it (and sets sent_at) through the normal drain.
--
-- The requeue does not send anything itself: the next sync or daily outbox
-- drain picks pending rows up (admin.ts / cron), so the operator action can
-- never race the provider from inside the console request.

-- ---------------------------------------------------------------------------
-- 1. Requeue a failed notification row.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_notify_retry
  (request_id, subject, notify_id, note) AS
  SELECT request_id, subject, 0 AS notify_id, '' AS note FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_notify_retry_insert
INSTEAD OF INSERT ON admin_notify_retry BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'notify.retry', NEW.subject, 'notify:' || o.id,
         json_object('status', o.status, 'attempts', o.attempts, 'last_error', o.last_error),
         json_object('status', 'pending', 'attempts', 0),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM notify_outbox o
  WHERE o.id = NEW.notify_id AND o.status = 'failed';
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE notify_outbox
     SET status = 'pending',
         attempts = 0,
         next_attempt_at = NULL
   WHERE id = NEW.notify_id AND status = 'failed';
END;
