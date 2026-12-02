-- Console handling of the owner mailbox bindings (coverage audit P0-1).
-- Additive: two write-only views with INSTEAD OF triggers, idempotent on
-- re-apply. Depends on admin_audit/admin_requests (migrations/admin-domains.sql)
-- and on the owner_emails table.
--
-- The three locks of the mailbox stay with the owner: the console can only
-- *remove* a binding or silence its notifications. It never mints or resets a
-- management token, never reads the stored address (the audit row carries the
-- domain, the notification flag and whether a token exists — never the
-- cipher, the hash or the plaintext) and never touches the append-only audit
-- trail.

-- Unbind: delete the confirmed binding. The owner has to walk the three
-- gates again (domain challenge + mailbox proof + fresh management token).
CREATE VIEW IF NOT EXISTS admin_owner_unbind
  (request_id, subject, domain) AS
  SELECT request_id, subject, '' AS domain FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_owner_unbind_insert
INSTEAD OF INSERT ON admin_owner_unbind BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'owner.unbind', NEW.subject, 'owner:' || o.domain,
         json_object('notify', o.notify, 'verified_at', o.verified_at,
                     'has_manage_token', o.manage_token_hash IS NOT NULL),
         json_object('unbound', 1),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM owner_emails o
  WHERE o.domain = NEW.domain;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  DELETE FROM owner_emails WHERE domain = NEW.domain;
END;

-- Notify toggle: flip the score-change mail preference only. The binding, the
-- verification and the management token stay exactly as they are; a toggle to
-- the value already stored writes no audit row (nothing changed).
CREATE VIEW IF NOT EXISTS admin_owner_notify
  (request_id, subject, domain, notify) AS
  SELECT request_id, subject, '' AS domain, 0 AS notify FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_owner_notify_insert
INSTEAD OF INSERT ON admin_owner_notify BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'owner.notify', NEW.subject, 'owner:' || o.domain,
         json_object('notify', COALESCE(o.notify, 1)),
         json_object('notify', NEW.notify),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM owner_emails o
  WHERE o.domain = NEW.domain AND COALESCE(o.notify, 1) IS NOT NEW.notify;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE owner_emails
     SET notify = NEW.notify,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE domain = NEW.domain AND COALESCE(notify, 1) IS NOT NEW.notify;
END;
