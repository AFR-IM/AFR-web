-- Coverage audit P2-21: pause / resume a live promo card.
-- Additive: two write-only views, each with one INSTEAD OF INSERT trigger that
-- performs the business write and its admin_audit row in the SAME statement.
-- The caller puts the admin_requests claim ('promo.pause' / 'promo.resume',
-- subject) into the same db.batch, so the change, its audit row and its replay
-- claim land together or not at all — the exact shape of admin_promo_moderate
-- in migrations/paid-boards.sql.
--
-- Depends on (apply in this order): schema.sql (detail_promos, billing_orders),
-- migrations/admin-domains.sql (admin_requests, admin_audit),
-- migrations/paid-boards.sql (the approve/reject sibling view).
--
-- No status CHECK change was needed: 'paused' was already part of the
-- detail_promos.status CHECK and of the partial unique index idx_promo_live,
-- so a paused row still blocks a rebuy for the same domain.
--
-- State machine (self-decided, mirrors ads):
--   pause   active   → paused     (only while the term is still running)
--   resume  paused   → active     (only while the term is still running AND
--                                  the AIPAY order is still confirmed —
--                                  fail-closed, same test as approve)
-- reject / expired / cancelled rows can never be paused. The term never moves:
-- ends_at stays where it was, so the daily expirePromos sweep still closes a
-- paused card whose term ran out.

-- ---------------------------------------------------------------------------
-- 1. Pause a live promo.
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_promo_pause (request_id, subject, promo_id, note, now) AS
  SELECT '', '', 0, '', '' FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_promo_pause_insert
INSTEAD OF INSERT ON admin_promo_pause BEGIN
  SELECT RAISE(ABORT, 'promo_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'promo.pause' AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'promo_state_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM detail_promos p
    WHERE p.id = NEW.promo_id AND p.status = 'active' AND p.ends_at > NEW.now
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'promo.pause', NEW.subject, 'promo:' || p.id,
         json_object('status', p.status, 'starts_at', p.starts_at, 'ends_at', p.ends_at),
         json_object('status', 'paused', 'starts_at', p.starts_at, 'ends_at', p.ends_at,
                     'domain', p.domain, 'tier', p.tier, 'headline', p.headline,
                     'body', p.body, 'note', NEW.note), NEW.now
    FROM detail_promos p WHERE p.id = NEW.promo_id;

  UPDATE detail_promos SET
    status = 'paused',
    reviewed_at = NEW.now,
    review_note = NEW.note,
    updated_at = NEW.now
  WHERE id = NEW.promo_id;
END;

-- ---------------------------------------------------------------------------
-- 2. Resume a paused promo (back to active, same term).
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS admin_promo_resume (request_id, subject, promo_id, note, now) AS
  SELECT '', '', 0, '', '' FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_promo_resume_insert
INSTEAD OF INSERT ON admin_promo_resume BEGIN
  SELECT RAISE(ABORT, 'promo_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'promo.resume' AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'promo_state_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM detail_promos p
    WHERE p.id = NEW.promo_id AND p.status = 'paused' AND p.ends_at > NEW.now
      AND EXISTS (
        SELECT 1 FROM billing_orders b
        WHERE b.merchant_order_id = p.merchant_order_id
          AND b.purpose = 'promo' AND b.status = 'confirmed'
          AND b.aipay_confirmed_at IS NOT NULL AND b.tx_hash IS NOT NULL)
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'promo.resume', NEW.subject, 'promo:' || p.id,
         json_object('status', p.status, 'starts_at', p.starts_at, 'ends_at', p.ends_at),
         json_object('status', 'active', 'starts_at', p.starts_at, 'ends_at', p.ends_at,
                     'domain', p.domain, 'tier', p.tier, 'headline', p.headline,
                     'body', p.body, 'note', NEW.note), NEW.now
    FROM detail_promos p WHERE p.id = NEW.promo_id;

  UPDATE detail_promos SET
    status = 'active',
    reviewed_at = NEW.now,
    review_note = NEW.note,
    updated_at = NEW.now
  WHERE id = NEW.promo_id;
END;
