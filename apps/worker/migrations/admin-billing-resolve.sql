-- migrations/admin-billing-resolve.sql — the operator's disposition path for a
-- billing order parked in `status = 'review'` (SSOT Batch 3, notebook
-- afr-review-disposition §1).
--
-- A review order is a manual terminal state: the AIPAY automatic chain
-- (aipay.ts webhook / reconcile) never heals it, and the console used to show
-- it read-only. This migration adds the write path the operations board needs:
--   * `confirm` — AIPAY really collected the money; the order becomes
--     `confirmed` and the entitlements are granted by the caller;
--   * `cancel`  — AIPAY never collected; the order becomes `cancelled`.
--
-- Same shape as `admin_ticket_close` (migrations/admin-domains.sql): a
-- write-only view whose INSTEAD OF INSERT trigger performs the business write
-- *and* its `admin_audit` row in one statement, fail-closed. The trigger
-- reads `admin_audit` (the audit trail), `admin_requests` (the replay key,
-- reserved by the caller in the same batch — and, since audit F6, a hard
-- invariant: without that claim the trigger aborts with
-- `billing_disposition_claim_required`), and `billing_orders` (the order
-- itself); the disposition content fingerprint (`payload_sha256`) is computed
-- by the TypeScript layer and passed in — SQLite has no sha256() function.
--
-- The two extra columns (`paid_at`, `tx_hash`) carry the payment evidence the
-- console's confirm preflight verified against AIPAY (audit F3); the trigger
-- only ever fills an empty column, never overwrites an existing value.
--
-- It also rebuilds `ad_checkout_state` so a manually confirmed / cancelled
-- advertising order is visible to the placement and hold views: a view cannot
-- be ALTERed, only dropped and recreated.
--
-- Safe to re-apply (every object is IF NOT EXISTS / DROP + CREATE).

-- A view's column list cannot be ALTERed: drop the earlier five-column shape
-- before recreating it (the trigger goes with it and is recreated below).
DROP VIEW IF EXISTS admin_billing_review_resolve;

CREATE VIEW IF NOT EXISTS admin_billing_review_resolve
  (request_id, subject, order_id, decision, payload_sha256, paid_at, tx_hash) AS
  SELECT request_id, subject, '' AS order_id, '' AS decision, '' AS payload_sha256,
         '' AS paid_at, '' AS tx_hash
  FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_billing_review_resolve_insert
INSTEAD OF INSERT ON admin_billing_review_resolve BEGIN
  -- The claim is the authorisation: a disposition may only be written by a
  -- caller that reserved this exact request id in the same batch (audit F6).
  SELECT RAISE(ABORT, 'billing_disposition_claim_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'billing.review.resolve' AND subject = NEW.subject
  );
  -- Audit first: the order must exist AND still be in 'review' AND the decision
  -- must be one of the two legal values, otherwise this inserts 0 rows.
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'billing.review.resolve', NEW.subject, 'billing:' || NEW.order_id,
         json_object('status', o.status),
         json_object('status', CASE NEW.decision WHEN 'confirm' THEN 'confirmed' ELSE 'cancelled' END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM billing_orders o
  WHERE o.merchant_order_id = NEW.order_id AND o.status = 'review'
    AND NEW.decision IN ('confirm', 'cancel');
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE billing_orders
     SET status = CASE NEW.decision WHEN 'confirm' THEN 'confirmed' ELSE 'cancelled' END,
         aipay_confirmed_at = CASE WHEN NEW.paid_at = '' THEN aipay_confirmed_at ELSE NEW.paid_at END,
         tx_hash = CASE WHEN NEW.tx_hash = '' THEN tx_hash ELSE NEW.tx_hash END,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE merchant_order_id = NEW.order_id AND status = 'review';

  -- A manual disposition also enters the state-machine event stream: the
  -- advertising views derive `paid` / `checkout_closed` from billing_events,
  -- so without this row a confirmed ad order would stay stuck in review there.
  INSERT INTO billing_events (merchant_order_id, event_key, source, event_type,
                              payload_sha256, before_status, after_status, created_at)
  VALUES (NEW.order_id, 'admin:resolve:' || NEW.request_id, 'local',
          CASE NEW.decision WHEN 'confirm' THEN 'order.confirmed' ELSE 'order.cancelled' END,
          NEW.payload_sha256, 'review',
          CASE NEW.decision WHEN 'confirm' THEN 'confirmed' ELSE 'cancelled' END,
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

-- ---------------------------------------------------------------------------
-- ad_checkout_state — rebuilt with 'local' as a billing_events source.
--
-- A view cannot be ALTERed, so the whole definition is dropped and recreated
-- (idempotent). Everything except the two source lists is byte-for-byte the
-- definition schema.sql ships (the unit_amount price freeze of
-- migrations/ad-prices.sql), so a migrated database and a fresh one keep the
-- same view text.
--
-- 'local' order.confirmed / order.cancelled events are exactly the manual
-- dispositions above (billing.review.resolve); adding the source changes
-- nothing about the webhook / reconcile automatic paths, which still emit the
-- same events they always did.
-- ---------------------------------------------------------------------------

DROP VIEW IF EXISTS ad_checkout_state;

CREATE VIEW IF NOT EXISTS ad_checkout_state AS
  SELECT a.id, a.domain, a.slot, a.slot_key, a.headline, a.body, a.starts_at, a.ends_at,
         a.status, a.impressions, a.clicks, a.created_at,
         c.merchant_order_id, c.amount, c.asset, c.chain_key, c.term_days,
         c.approval_request_id, c.reviewed_at, c.review_note,
         b.status AS billing_status, b.aipay_reference, b.checkout_url, b.expires_at AS checkout_expires_at,
         CASE WHEN b.aipay_reference IS NOT NULL AND b.status = 'confirmed'
                   AND b.aipay_confirmed_at IS NOT NULL AND b.tx_hash IS NOT NULL
                   AND EXISTS (
                     SELECT 1 FROM billing_events e
                     WHERE e.merchant_order_id = b.merchant_order_id
                       AND e.source IN ('webhook', 'reconcile', 'local')
                       AND e.event_type = 'order.confirmed' AND e.after_status = 'confirmed'
                   ) THEN 1 ELSE 0 END AS paid,
         CASE WHEN b.status IN ('cancelled', 'expired') AND EXISTS (
                     SELECT 1 FROM billing_events e
                     WHERE e.merchant_order_id = b.merchant_order_id
                       AND e.source IN ('webhook', 'reconcile', 'local')
                       AND e.event_type = 'order.' || b.status AND e.after_status = b.status
                   ) THEN 1 ELSE 0 END AS checkout_closed,
         CASE WHEN EXISTS (
                     SELECT 1 FROM admin_audit au
                     WHERE au.request_id = c.approval_request_id
                       AND au.action = 'ads.approve' AND au.target = 'ad:' || a.id
                       AND json_extract(au.after_json, '$.starts_at') = a.starts_at
                       AND json_extract(au.after_json, '$.ends_at') = a.ends_at
                       AND json_extract(au.after_json, '$.domain') = a.domain
                       AND json_extract(au.after_json, '$.slot') = a.slot
                       AND json_extract(au.after_json, '$.slot_key') IS a.slot_key
                       AND json_extract(au.after_json, '$.headline') = a.headline
                       AND json_extract(au.after_json, '$.body') = a.body
                   ) THEN 1 ELSE 0 END AS approved,
         o.capacity,
         s.grade, s.score_total AS score,
         CASE WHEN s.status = 'active' AND s.grade IN ('A', 'B', 'C', 'D', 'E', 'F')
                   AND typeof(s.score_total) IN ('real', 'integer') AND s.score_total BETWEEN 0 AND 100
                   AND o.available = 1
                   AND ((a.slot = 'home-supporter' AND a.slot_key IS NULL)
                     OR (a.slot = 'search-top' AND length(a.slot_key) BETWEEN 1 AND 80)
                     OR (a.slot = 'category-top' AND EXISTS (SELECT 1 FROM categories WHERE slug = a.slot_key)))
              THEN 1 ELSE 0 END AS eligible_site
    FROM ads a JOIN ad_checkouts c ON c.ad_id = a.id
    JOIN ad_offers o ON o.slot = a.slot
    LEFT JOIN sites s ON s.domain = a.domain
    LEFT JOIN billing_orders b ON b.merchant_order_id = c.merchant_order_id
      AND b.purpose = 'ad' AND b.subject_id = a.domain AND b.amount = c.amount
      AND b.asset = c.asset AND b.chain_key = c.chain_key AND b.term_days = c.term_days
   WHERE c.amount = CAST(c.unit_amount * (c.term_days / o.term_days) AS TEXT)
     AND c.term_days % o.term_days = 0;
