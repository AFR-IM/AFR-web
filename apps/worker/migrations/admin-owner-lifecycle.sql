-- Owner lifecycle console writes (coverage audit gap 12: the owner panel
-- *listed* unused verification tokens, email challenges, recovery tokens and
-- a pending mailbox change, but the console had no audited way to revoke any
-- of them). Additive: two write-only views with one INSTEAD OF INSERT trigger
-- each, idempotent on re-apply (CREATE ... IF NOT EXISTS). Depends on
-- admin_audit / admin_requests (migrations/admin-domains.sql) and on
-- verify_tokens / email_challenges / owner_mailbox_recoveries / owner_emails
-- (schema.sql). Same shape as `admin_ticket_close` (admin-domains.sql): the
-- trigger writes the audit row first, RAISE(IGNORE)s when the guard matched
-- nothing, and only then performs the business write; the caller puts the
-- admin_requests claim into the same db.batch, so a revoke, its receipt and
-- its replay key land together or not at all.
--
-- Why every business write below is scoped to `NEW.domain` AND to the
-- *unused* rows of that one domain (`used_at IS NULL`, or the pending columns
-- for the change): a revoke must only ever remove unused rows of the single
-- domain named in the request. A used row is the evidence that its
-- verification / recovery really happened and stays for the audit trail; a
-- mis-typed or forged request must never reach another domain's rows. The
-- audit row counts the rows that are about to go (`before.active` =
-- `after.revoked`); that count is read by the audit statement, which runs
-- before the DELETEs inside the same trigger, so the receipt always equals
-- what was actually removed.

-- ---------------------------------------------------------------------------
-- 1. Revoke the unused owner tokens of one domain.
--    kind = 'verify'    → verify_tokens (domain-verification magic link)
--          'challenge'  → email_challenges (registration / rebind challenge)
--          'recovery'   → owner_mailbox_recoveries (management-token recovery)
-- An unknown domain, an unknown kind, or a domain whose rows are all used
-- writes no audit row; RAISE(IGNORE) then aborts the trigger before any
-- DELETE runs, and the caller reports the empty audit read as a conflict.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_owner_token_revoke
  (request_id, subject, domain, kind) AS
  SELECT request_id, subject, '' AS domain, '' AS kind FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_owner_token_revoke_insert
INSTEAD OF INSERT ON admin_owner_token_revoke BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'owner.token.revoke', NEW.subject,
         'owner-token:' || NEW.domain || ':' || NEW.kind,
         json_object('kind', NEW.kind, 'active',
           CASE NEW.kind
             WHEN 'verify' THEN (SELECT COUNT(*) FROM verify_tokens WHERE domain = NEW.domain AND used_at IS NULL)
             WHEN 'challenge' THEN (SELECT COUNT(*) FROM email_challenges WHERE domain = NEW.domain AND used_at IS NULL)
             WHEN 'recovery' THEN (SELECT COUNT(*) FROM owner_mailbox_recoveries WHERE domain = NEW.domain AND used_at IS NULL)
           END),
         json_object('kind', NEW.kind, 'revoked',
           CASE NEW.kind
             WHEN 'verify' THEN (SELECT COUNT(*) FROM verify_tokens WHERE domain = NEW.domain AND used_at IS NULL)
             WHEN 'challenge' THEN (SELECT COUNT(*) FROM email_challenges WHERE domain = NEW.domain AND used_at IS NULL)
             WHEN 'recovery' THEN (SELECT COUNT(*) FROM owner_mailbox_recoveries WHERE domain = NEW.domain AND used_at IS NULL)
           END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE NEW.domain <> ''
    AND NEW.kind IN ('verify', 'challenge', 'recovery')
    AND (
         (NEW.kind = 'verify'    AND EXISTS (SELECT 1 FROM verify_tokens WHERE domain = NEW.domain AND used_at IS NULL))
      OR (NEW.kind = 'challenge' AND EXISTS (SELECT 1 FROM email_challenges WHERE domain = NEW.domain AND used_at IS NULL))
      OR (NEW.kind = 'recovery'  AND EXISTS (SELECT 1 FROM owner_mailbox_recoveries WHERE domain = NEW.domain AND used_at IS NULL))
    );
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  DELETE FROM verify_tokens WHERE NEW.kind = 'verify' AND domain = NEW.domain AND used_at IS NULL;
  DELETE FROM email_challenges WHERE NEW.kind = 'challenge' AND domain = NEW.domain AND used_at IS NULL;
  DELETE FROM owner_mailbox_recoveries WHERE NEW.kind = 'recovery' AND domain = NEW.domain AND used_at IS NULL;
END;

-- ---------------------------------------------------------------------------
-- 2. Cancel a pending mailbox change before the owner confirms it.
--    Clears the four pending columns of owner_emails. The confirmed binding
--    (email_cipher / email_hash / verified_at / manage_token_hash) is never
--    touched — this only withdraws the *new* address that is waiting, so the
--    owner simply keeps the mailbox that is already verified. A domain with
--    no pending change writes no audit row (RAISE(IGNORE) as above).
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_owner_change_cancel
  (request_id, subject, domain) AS
  SELECT request_id, subject, '' AS domain FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_owner_change_cancel_insert
INSTEAD OF INSERT ON admin_owner_change_cancel BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'owner.change.cancel', NEW.subject, 'owner-email:' || NEW.domain,
         json_object('pending', 1, 'verify_expires_at', o.verify_expires_at),
         json_object('pending', 0),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM owner_emails o
  WHERE o.domain = NEW.domain AND o.pending_email_cipher IS NOT NULL;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE owner_emails
     SET pending_email_cipher = NULL,
         pending_email_hash = NULL,
         verify_token_hash = NULL,
         verify_expires_at = NULL
   WHERE domain = NEW.domain AND pending_email_cipher IS NOT NULL;
END;
