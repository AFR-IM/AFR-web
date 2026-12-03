-- afr.im D1 schema (SQLite dialect)
-- Source: core tables (sites/scans/evidence/owners/submissions/claims/
-- categories/api_keys) + ads table + idx_ads_slot.
-- Apply: wrangler d1 execute aiapp --file schema.sql --remote

-- Categories (14 top-level categories + free-form second-level tags)
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE,
  name_en TEXT,
  name_zh TEXT,
  parent INTEGER
);

-- Site master table
CREATE TABLE IF NOT EXISTS sites (
  domain        TEXT PRIMARY KEY,        -- lowercase bare domain, e.g. "example.com"
  title         TEXT,
  title_override TEXT,                   -- a manual title (admin console); read paths use COALESCE(title_override, title)
  lang          TEXT,                    -- primary language zh/en/...
  category_id   INTEGER REFERENCES categories(id),
  category_override INTEGER REFERENCES categories(id), -- a manual category (admin console); it wins over category_id
  strategy_tag  TEXT,                    -- AI-Open / Middle-Path / ...
  grade         TEXT,                    -- A/B/C/D/F/Pending/Declined
  score_total   INTEGER,
  score_l1      INTEGER,
  score_l2      INTEGER,
  score_l3      INTEGER,
  rank_source   TEXT,                    -- rank source list, e.g. "tranco"
  rank          INTEGER,                 -- Tranco rank
  status        TEXT DEFAULT 'active',   -- active/pending/declined/delisted
  verified      INTEGER DEFAULT 0,       -- owner-verified 0/1
  created_at    TEXT,
  updated_at    TEXT,
  scanned_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_sites_category ON sites(category_id);
CREATE INDEX IF NOT EXISTS idx_sites_grade ON sites(grade);
-- existing DBs (column added later):
--   wrangler d1 execute aiapp --command "ALTER TABLE sites ADD COLUMN title_override TEXT" --remote

-- Scan records (history bound to an engine version)
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT REFERENCES sites(domain),
  engine_version TEXT,
  score_total INTEGER,
  score_l1 INTEGER,
  score_l2 INTEGER,
  score_l3 INTEGER,
  grade TEXT,
  snapshot_path TEXT,                    -- data-repo JSON path
  snapshot_sha TEXT,                    -- git blob sha from the trees listing (sync skip key;
                                        -- existing DBs: ALTER TABLE scans ADD COLUMN snapshot_sha TEXT)
  evidence_prev INTEGER,                -- when set, this scan's evidence is byte-identical to
                                        -- that scan's evidence (cross-round diff: unchanged
                                        -- rounds write 0 evidence rows — see d1-sync.ts).
                                        -- NULL = this scan owns a full evidence set.
                                        -- existing DBs: ALTER TABLE scans ADD COLUMN evidence_prev INTEGER
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scans_domain ON scans(domain, started_at DESC);

-- Evidence rows (one row per check item)
CREATE TABLE IF NOT EXISTS evidence (
  scan_id INTEGER REFERENCES scans(id),
  check_id TEXT,                         -- e.g. "A1.gptbot" / "B1.llms-txt"
  status TEXT,                           -- pass/fail/partial/declined/unknown
  points INTEGER,
  max_points INTEGER,
  evidence_type TEXT,                    -- robots-snippet/http-head/jsonld/...
  evidence_ref TEXT                      -- path inside the snapshot or excerpt hash
);

-- Site owners (after ownership verification)
CREATE TABLE IF NOT EXISTS owners (
  domain TEXT PRIMARY KEY,
  verify_method TEXT,                    -- dns-txt / meta / file
  verified_at TEXT,
  email_hash TEXT,                       -- never store plaintext
  display_name TEXT,
  notify INTEGER DEFAULT 1
);

-- Submission queue
-- (one-time for DBs created before done_at existed:
--  wrangler d1 execute aiapp --command "ALTER TABLE submissions ADD COLUMN done_at TEXT" --remote)
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT,
  submitter_note TEXT,
  source TEXT,                           -- tranco/public/owner/on_demand
  status TEXT,                           -- queued/scanning/scanned/done/rejected
  created_at TEXT,
  done_at TEXT,                          -- set by POST /api/v1/queue/:domain/done
  priority INTEGER NOT NULL DEFAULT 0    -- 1 = an active-Pro owner's rescan: the
                                         -- queue endpoint drains higher first
);
-- existing DBs (column added later):
--   wrangler d1 execute aiapp --command "ALTER TABLE submissions ADD COLUMN priority INTEGER NOT NULL DEFAULT 0" --remote

-- Site statements (appeal / context note)
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT,
  statement TEXT,
  status TEXT,                           -- pending/published/rejected
  created_at TEXT
);

-- API keys (reserved for future tiers)
CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  domain_contact TEXT,
  domain TEXT,                         -- the site the key belongs to (one machine client per site)
  tier TEXT DEFAULT 'free',              -- free/pro
  created_at TEXT,
  last_used_at TEXT,                   -- the last call that presented the key
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_domain ON api_keys(domain, created_at DESC);

-- AIPAY integration remains separate from entitlements: receipt/order facts are
-- evidence only; the local billing ledger owns state transitions and access.
CREATE TABLE IF NOT EXISTS billing_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_order_id TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('pro', 'api', 'ad', 'torch', 'promo')),
  subject_id TEXT NOT NULL,
  amount TEXT NOT NULL,
  asset TEXT NOT NULL,
  chain_key TEXT NOT NULL,
  term_days INTEGER,                    -- the length of the paid term this order buys (30 days = $12)
  status TEXT NOT NULL CHECK (status IN ('creating', 'pending', 'confirmed', 'expired', 'cancelled', 'review')),
  aipay_reference TEXT UNIQUE,
  checkout_url TEXT,
  expires_at TEXT,
  aipay_confirmed_at TEXT,
  tx_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_orders_subject ON billing_orders(purpose, subject_id, created_at DESC);
CREATE TABLE IF NOT EXISTS billing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_order_id TEXT NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('local', 'webhook', 'reconcile')),
  event_type TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  before_status TEXT NOT NULL,
  after_status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_events_order ON billing_events(merchant_order_id, id);
CREATE TABLE IF NOT EXISTS billing_reconcile_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor TEXT,
  filter_status TEXT,
  updated_at TEXT NOT NULL
);

-- One grant per source order. No cascading link to mutable billing state.
-- LEGACY: kept for schema stability only. It is NOT written any more and NOT a
-- source of truth — see pro_entitlement_events below.
CREATE TABLE IF NOT EXISTS pro_entitlements (
  source_merchant_order_id TEXT NOT NULL PRIMARY KEY,
  subject_id TEXT NOT NULL CHECK (trim(subject_id) <> ''),
  granted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pro_entitlements_subject ON pro_entitlements(subject_id);

-- Append-only Pro subscription event log (term / renewal / explicit revoke).
-- The current state of a subject is derived by replaying its events in id
-- order; there is no mutable "current entitlement" row.
CREATE TABLE IF NOT EXISTS pro_entitlement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_merchant_order_id TEXT NOT NULL,
  subject_id TEXT NOT NULL CHECK (trim(subject_id) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'renew', 'revoke')),
  term_days INTEGER,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- One grant/renew event per source order: a replayed order cannot extend a
-- term twice. Partial, because the kind is decided at insert time and two
-- concurrent inserts could pick 'grant' and 'renew' for the same order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_entitlement_events_order_term
  ON pro_entitlement_events(source_merchant_order_id) WHERE kind IN ('grant', 'renew');
-- One revoke per reference (an order id or an admin:<uuid>).
CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_entitlement_events_order_revoke
  ON pro_entitlement_events(source_merchant_order_id) WHERE kind = 'revoke';
CREATE INDEX IF NOT EXISTS idx_pro_entitlement_events_subject
  ON pro_entitlement_events(subject_id, id);

-- Append-only data-API plan event log (L3: the paid machine-API quota).
-- Same shape and same replay rules as pro_entitlement_events above; the two
-- products stay separate on purpose (src/api-entitlements.ts).
CREATE TABLE IF NOT EXISTS api_entitlement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_merchant_order_id TEXT NOT NULL,
  subject_id TEXT NOT NULL CHECK (trim(subject_id) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'renew', 'revoke')),
  term_days INTEGER,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_entitlement_events_order_term
  ON api_entitlement_events(source_merchant_order_id) WHERE kind IN ('grant', 'renew');
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_entitlement_events_order_revoke
  ON api_entitlement_events(source_merchant_order_id) WHERE kind = 'revoke';
CREATE INDEX IF NOT EXISTS idx_api_entitlement_events_subject
  ON api_entitlement_events(subject_id, id);

-- Ad slots
CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT REFERENCES sites(domain),  -- must already be listed
  slot TEXT,                             -- category-top / home-supporter /
                                         -- search-top / report-sponsor
  slot_key TEXT,                         -- category slug or keyword, NULL = generic
  headline TEXT,                         -- <= 40 chars
  body TEXT,                             -- <= 90 chars
  starts_at TEXT,                        -- monthly period
  ends_at TEXT,
  status TEXT,                           -- pending/active/expired/rejected/paused
  stripe_session TEXT,                   -- payment reference
  impressions INTEGER DEFAULT 0,
  clicks INTEGER DEFAULT 0,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ads_slot ON ads(slot, slot_key, status, ends_at);

-- ---------------------------------------------------------------------------
-- NEW statements for the post-reset apply run (all idempotent: IF NOT EXISTS).
-- Apply together with the statements above via:
--   wrangler d1 execute aiapp --file schema.sql --remote
-- ---------------------------------------------------------------------------

-- Verification tokens issued by POST /api/v1/verify/start
-- (opaque, single-use, 7-day validity; consumed by a successful
--  GET /api/v1/verify/check)
CREATE TABLE IF NOT EXISTS verify_tokens (
  domain TEXT,
  token TEXT,                           -- 'av-' + 32 lowercase hex chars
  created_at TEXT,
  expires_at TEXT,                      -- created_at + 7 days
  used_at TEXT                          -- set by a successful check
);

-- Page-view counter per site (one upsert per counted view; the count statement
-- refuses to write beyond the daily cap of 70000 per UTC day)
CREATE TABLE IF NOT EXISTS page_views (
  domain TEXT PRIMARY KEY,
  views INTEGER DEFAULT 0,              -- lifetime views
  today_views INTEGER DEFAULT 0,        -- views counted on counted_on
  counted_on TEXT                       -- UTC date (YYYY-MM-DD) of today_views
);

-- Idempotent evidence inserts: at most one row per (scan, check)
CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_scan_check ON evidence(scan_id, check_id);

-- One scan row per snapshot path: this is the conflict key the loaders upsert on
-- (scripts/d1-load.mjs `ON CONFLICT(snapshot_path)`, worker d1-sync keyed on
-- `SELECT id FROM scans WHERE snapshot_path = ?`).
--
-- Dedupe first. The legacy d1-load wrote `INSERT OR IGNORE INTO scans` with NO
-- unique key on scans, so IGNORE never matched and every re-run inserted another
-- row for the same snapshot_path (verified locally with node:sqlite: 3 legacy
-- runs over one snapshot → 3 rows). Duplicates may therefore exist in this DB.
-- Keep the most recent row (MAX(id)) per snapshot_path; its evidence survives,
-- evidence attached to the dropped duplicates goes with them. Both DELETEs are
-- idempotent (no-ops once deduped), so re-applying schema.sql is safe.
DELETE FROM evidence
WHERE scan_id IN (
  SELECT id FROM scans
  WHERE snapshot_path IS NOT NULL
    AND id NOT IN (SELECT MAX(id) FROM scans
                   WHERE snapshot_path IS NOT NULL
                   GROUP BY snapshot_path)
);
DELETE FROM scans
WHERE snapshot_path IS NOT NULL
  AND id NOT IN (SELECT MAX(id) FROM scans
                 WHERE snapshot_path IS NOT NULL
                 GROUP BY snapshot_path);

CREATE UNIQUE INDEX IF NOT EXISTS idx_scans_snapshot ON scans(snapshot_path);

-- ---------------------------------------------------------------------------
-- Owner contact mailbox (added with the owner-email subsystem).
-- Apply together with the statements above via:
--   wrangler d1 execute aiapp --file schema.sql --remote
-- ---------------------------------------------------------------------------

-- Owner contact mailbox (encrypted at rest; plaintext never stored)
CREATE TABLE IF NOT EXISTS owner_emails (
  domain TEXT PRIMARY KEY,
  email_cipher TEXT NOT NULL,        -- base64 AES-256-GCM ciphertext
  email_hash TEXT NOT NULL,          -- hex HMAC-SHA256 of the normalized address (lookup/dedupe only)
  verified_at TEXT,                  -- set when the emailed magic link is clicked
  verify_token_hash TEXT,            -- hex SHA-256 of the pending magic token
  verify_expires_at TEXT,
  pending_email_cipher TEXT,
  pending_email_hash TEXT,
  manage_token_hash TEXT,            -- hex SHA-256 of the management token handed out by the
                                      -- confirmation; required by every later read/toggle
  notify INTEGER DEFAULT 1,          -- 0 = owner opted out of score-change mail
  created_at TEXT,
  updated_at TEXT
);
-- existing DBs (table already created):
--   wrangler d1 execute aiapp --command "ALTER TABLE owner_emails ADD COLUMN manage_token_hash TEXT" --remote

-- Pending owner-mailbox registration: the challenge proves domain control,
-- the magic link proves mailbox control. Only hashes are stored.
-- Expired rows can be pruned (a cron statement):
--   DELETE FROM email_challenges WHERE expires_at < '2026-01-01T00:00:00.000Z';
CREATE TABLE IF NOT EXISTS email_challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  challenge_hash TEXT NOT NULL,      -- hex SHA-256 of the published challenge value
  email_cipher TEXT NOT NULL,        -- base64 AES-256-GCM ciphertext of the mailbox
  email_hash TEXT NOT NULL,          -- keyed HMAC of the normalized address
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_challenges_domain ON email_challenges(domain);

-- Pending management-token recovery (the owner lost the token).
-- The recovery re-proves domain control (a fresh challenge) and mailbox
-- control (the reset mail goes to the confirmed address); the link rotates
-- the management token. Only hashes are stored — the token itself exists
-- once, in the mail that carries the link.
-- Expired rows can be pruned (a cron statement):
--   DELETE FROM owner_mailbox_recoveries WHERE expires_at < '2026-01-01T00:00:00.000Z';
CREATE TABLE IF NOT EXISTS owner_mailbox_recoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  email_hash TEXT NOT NULL,          -- keyed HMAC of the confirmed address
  token_hash TEXT NOT NULL UNIQUE,   -- hex SHA-256 of the recovery token
  expires_at TEXT NOT NULL,
  used_at TEXT,                      -- set when the link was spent
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_mailbox_recoveries_domain ON owner_mailbox_recoveries(domain);

-- Score-change notification outbox (one row per event; UNIQUE key makes retries idempotent)
CREATE TABLE IF NOT EXISTS notify_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  event_key TEXT NOT NULL UNIQUE,    -- idempotency key: domain|snapshot_path|grade|score
  event_type TEXT NOT NULL DEFAULT 'score_change', -- score_change | added | removed
  grade TEXT,
  score_total INTEGER,
  prev_grade TEXT,
  prev_score INTEGER,
  status TEXT DEFAULT 'pending',      -- pending | sent | failed
  attempts INTEGER DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,              -- cooldown until the next delivery attempt
  created_at TEXT,
  sent_at TEXT
);
-- existing DBs (table already created):
--   wrangler d1 execute aiapp --command "ALTER TABLE notify_outbox ADD COLUMN next_attempt_at TEXT" --remote
--   wrangler d1 execute aiapp --command "ALTER TABLE notify_outbox ADD COLUMN event_type TEXT NOT NULL DEFAULT 'score_change'" --remote
CREATE INDEX IF NOT EXISTS idx_notify_outbox_status ON notify_outbox(status, id);

-- ---------------------------------------------------------------------------
-- Outbound mail quota (added with the generic SMTP channel).
-- Apply together with the statements above via:
--   wrangler d1 execute aiapp --file schema.sql --remote
-- ---------------------------------------------------------------------------

-- Outbound mail quota: natural-day counters, no daily reset job needed.
CREATE TABLE IF NOT EXISTS mail_quota (
  day TEXT NOT NULL,            -- UTC date (YYYY-MM-DD)
  scope TEXT NOT NULL,          -- 'global' | 'domain'
  key TEXT NOT NULL,            -- 'all' | domain
  count INTEGER DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (day, scope, key)
);

-- Per-recipient cooldown for outbound mail.
CREATE TABLE IF NOT EXISTS mail_cooldown (
  recipient_hash TEXT PRIMARY KEY,   -- hex SHA-256 of the normalized address
  last_sent_at TEXT NOT NULL
);

-- M9 private queue store. Requires the existing submissions.done_at column.
CREATE INDEX IF NOT EXISTS idx_submissions_admin_recent ON submissions(created_at, id);
CREATE INDEX IF NOT EXISTS idx_submissions_admin_backlog ON submissions(created_at, id)
  WHERE status IN ('queued', 'pending', 'scanning');
CREATE INDEX IF NOT EXISTS idx_submissions_admin_domain_latest ON submissions(domain, id);
CREATE INDEX IF NOT EXISTS idx_submissions_admin_active_domain ON submissions(domain)
  WHERE status IN ('queued', 'pending', 'scanning');

CREATE TABLE IF NOT EXISTS admin_queue_audit (
  request_id TEXT PRIMARY KEY NOT NULL,
  action TEXT NOT NULL CHECK (action = 'retry'),
  submission_id INTEGER NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_queue_audit_recent ON admin_queue_audit(created_at, request_id);

CREATE TRIGGER IF NOT EXISTS admin_queue_audit_no_update
BEFORE UPDATE ON admin_queue_audit BEGIN
  SELECT RAISE(ABORT, 'admin queue audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS admin_queue_audit_no_delete
BEFORE DELETE ON admin_queue_audit BEGIN
  SELECT RAISE(ABORT, 'admin queue audit is append-only');
END;

-- REPLACE can bypass delete triggers when recursive triggers are disabled.
CREATE TRIGGER IF NOT EXISTS admin_queue_audit_no_replace
BEFORE INSERT ON admin_queue_audit
WHEN EXISTS (SELECT 1 FROM admin_queue_audit WHERE request_id = NEW.request_id) BEGIN
  SELECT RAISE(ABORT, 'admin queue audit is append-only');
END;

-- Write-only view: one INSERT either does both writes or neither.
CREATE VIEW IF NOT EXISTS admin_queue_retry (request_id, submission_id, subject) AS
  SELECT request_id, submission_id, subject FROM admin_queue_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_queue_retry_insert
INSTEAD OF INSERT ON admin_queue_retry BEGIN
  SELECT RAISE(IGNORE) WHERE EXISTS (
    SELECT 1 FROM admin_queue_audit WHERE request_id = NEW.request_id
  );

  INSERT INTO submissions (domain, source, status, created_at)
  SELECT original.domain, 'on_demand', 'queued', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM submissions original
  WHERE original.id = NEW.submission_id
    AND original.status IN ('scanned', 'done', 'rejected')
    AND trim(original.domain) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM submissions newer WHERE newer.domain = original.domain AND newer.id > original.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM submissions active WHERE active.domain = original.domain
        AND active.status IN ('queued', 'pending', 'scanning')
    );
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  INSERT INTO admin_queue_audit (request_id, action, submission_id, subject, created_at, before_json, after_json)
  SELECT NEW.request_id, 'retry', original.id, NEW.subject, queued.created_at,
         json_object('id', original.id, 'domain', original.domain, 'status', original.status,
                     'source', original.source, 'created_at', original.created_at, 'done_at', original.done_at),
         json_object('id', queued.id, 'domain', queued.domain, 'status', queued.status,
                     'source', queued.source, 'created_at', queued.created_at, 'done_at', queued.done_at)
  FROM submissions original JOIN submissions queued ON queued.id = last_insert_rowid()
  WHERE original.id = NEW.submission_id;
  SELECT RAISE(ABORT, 'admin queue audit insert required') WHERE changes() <> 1;
END;

-- M9 domains B (content & community), D (monitoring) and F (settings).
-- Additive: safe to apply to an existing database, idempotent on re-apply.
-- Everything here is additive — no column of an existing table is dropped or
-- rewritten, so a failed apply can simply be re-run.

-- ---------------------------------------------------------------------------
-- Shared append-only admin audit (SSOT item 18 domain E).
-- One row per (request, action, target): the audit trail is the record of who
-- changed what and when. It is never updated and never deleted.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  target TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL
);
-- The replay key: a request id may claim an (action, target) only once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_audit_request_target
  ON admin_audit(request_id, action, target);
CREATE INDEX IF NOT EXISTS idx_admin_audit_recent ON admin_audit(created_at, id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit(target, id);

CREATE TRIGGER IF NOT EXISTS admin_audit_no_update
BEFORE UPDATE ON admin_audit BEGIN
  SELECT RAISE(ABORT, 'admin audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS admin_audit_no_delete
BEFORE DELETE ON admin_audit BEGIN
  SELECT RAISE(ABORT, 'admin audit is append-only');
END;

-- REPLACE can bypass delete triggers when recursive triggers are disabled.
-- The guard covers the logical replay tuple *and* a primary-key replacement.
CREATE TRIGGER IF NOT EXISTS admin_audit_no_replace
BEFORE INSERT ON admin_audit
WHEN EXISTS (SELECT 1 FROM admin_audit WHERE request_id = NEW.request_id
            AND action = NEW.action AND target = NEW.target) BEGIN
  SELECT RAISE(ABORT, 'admin audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS admin_audit_no_replace_pk
BEFORE INSERT ON admin_audit
WHEN EXISTS (SELECT 1 FROM admin_audit WHERE id = NEW.id) BEGIN
  SELECT RAISE(ABORT, 'admin audit is append-only');
END;

-- ---------------------------------------------------------------------------
-- Request reservations.
--
-- Every administrator action claims its request id here, in the same
-- transaction as the change itself. The claim is what makes a replay
-- detectable: a second request with the same id cannot write anything, and
-- a request that changed nothing still leaves a receipt, so an old retry
-- cannot slip in after a later edit.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_requests (
  request_id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Domain B — content & community.
-- ---------------------------------------------------------------------------

-- Owner statements (site claims) waiting for moderation. The claims table
-- already exists; this index keeps the moderation queue bounded.
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status, id);

-- Correction tickets (纠错工单): a tracked request to fix a site's category,
-- title, score or state. Public submission is not part of this milestone;
-- the table is the operator-side workflow.
CREATE TABLE IF NOT EXISTS admin_correction_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('category', 'title', 'score', 'status', 'other')),
  detail TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_correction_tickets_status
  ON admin_correction_tickets(status, id);
CREATE INDEX IF NOT EXISTS idx_admin_correction_tickets_domain
  ON admin_correction_tickets(domain, id);

-- The three write paths of domain B. Each is a write-only view whose trigger
-- performs the business write and its audit row in ONE statement, so the
-- audit row exists exactly when — and exactly because — the change landed.
-- The state the audit row describes is read inside the transaction, so two
-- concurrent operators cannot both claim the same transition.
CREATE VIEW IF NOT EXISTS admin_site_reclassify
  (request_id, subject, domain, category_id, category_slug) AS
  SELECT request_id, subject, '' AS domain, 0 AS category_id, '' AS category_slug
  FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_site_reclassify_insert
INSTEAD OF INSERT ON admin_site_reclassify BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'reclassify', NEW.subject, 'site:' || s.domain,
         json_object('category_id', COALESCE(s.category_override, s.category_id), 'category_slug', c.slug),
         json_object('category_id', NEW.category_id, 'category_slug', NEW.category_slug),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sites s LEFT JOIN categories c ON c.id = COALESCE(s.category_override, s.category_id)
  WHERE s.domain = NEW.domain AND COALESCE(s.category_override, s.category_id) IS NOT NEW.category_id;
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  -- The manual decision goes into category_override, not into category_id:
  -- category_id is the rule-derived value (categorize-backfill.mjs rewrites
  -- it from the keyword rules), and a manual label must survive that.
  UPDATE sites SET category_override = NEW.category_id,
                   updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE domain = NEW.domain;
END;

CREATE VIEW IF NOT EXISTS admin_claim_decide
  (request_id, subject, claim_id, decision) AS
  SELECT request_id, subject, 0 AS claim_id, '' AS decision FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_claim_decide_insert
INSTEAD OF INSERT ON admin_claim_decide BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'claims.' || NEW.decision, NEW.subject, 'claim:' || c.id,
         json_object('status', c.status),
         json_object('status', CASE WHEN NEW.decision = 'publish' THEN 'published' ELSE 'rejected' END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM claims c
  WHERE c.id = NEW.claim_id AND c.status = 'pending';
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE claims
     SET status = CASE WHEN NEW.decision = 'publish' THEN 'published' ELSE 'rejected' END
   WHERE id = NEW.claim_id AND status = 'pending';
END;

CREATE VIEW IF NOT EXISTS admin_ticket_create
  (request_id, subject, domain, kind, detail) AS
  SELECT request_id, subject, '' AS domain, '' AS kind, '' AS detail FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_ticket_create_insert
INSTEAD OF INSERT ON admin_ticket_create BEGIN
  INSERT INTO admin_correction_tickets (domain, kind, detail, status, subject, created_at, updated_at)
  VALUES (NEW.domain, NEW.kind, NEW.detail, 'open', NEW.subject,
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  VALUES (NEW.request_id, 'ticket.create', NEW.subject, 'ticket:' || last_insert_rowid(),
          NULL, json_object('domain', NEW.domain, 'kind', NEW.kind, 'detail', NEW.detail),
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE VIEW IF NOT EXISTS admin_ticket_close
  (request_id, subject, ticket_id, status) AS
  SELECT request_id, subject, 0 AS ticket_id, '' AS status FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_ticket_close_insert
INSTEAD OF INSERT ON admin_ticket_close BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'ticket.close', NEW.subject, 'ticket:' || t.id,
         json_object('status', t.status), json_object('status', NEW.status),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM admin_correction_tickets t
  WHERE t.id = NEW.ticket_id AND t.status = 'open';
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE admin_correction_tickets
     SET status = NEW.status,
         closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE id = NEW.ticket_id AND status = 'open';
END;

-- ---------------------------------------------------------------------------
-- Domain D — monitoring.
-- ---------------------------------------------------------------------------

-- Outcome of every scheduled job (the worker's own cron and the GitHub
-- Actions pipelines that report in). The board flags a job whose last run
-- failed, or that has not reported a success for more than a day.
CREATE TABLE IF NOT EXISTS ops_cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  run_id TEXT,
  detail TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ops_cron_runs_job ON ops_cron_runs(job, id);

-- Badge embeds per referring host and UTC day — the referrer column of the
-- monitoring board (SSOT item 18 domain D).
CREATE TABLE IF NOT EXISTS badge_referrers (
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, host)
);

-- ---------------------------------------------------------------------------
-- Domain F — settings.
-- ---------------------------------------------------------------------------

-- Operator-editable settings (OD9 beneficiary list, the two receiving
-- addresses). The values are read by the public charity endpoint; the
-- history of every change lives in admin_audit.
CREATE TABLE IF NOT EXISTS admin_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

-- Append-only publication trail of the charity pool address. The current
-- address is the latest row; older rows stay so a published fingerprint can
-- always be traced back to the change that produced it.
CREATE TABLE IF NOT EXISTS charity_publications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  request_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  published_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charity_publications_recent
  ON charity_publications(published_at, id);

CREATE TRIGGER IF NOT EXISTS charity_publications_no_update
BEFORE UPDATE ON charity_publications BEGIN
  SELECT RAISE(ABORT, 'charity publications are append-only');
END;

CREATE TRIGGER IF NOT EXISTS charity_publications_no_delete
BEFORE DELETE ON charity_publications BEGIN
  SELECT RAISE(ABORT, 'charity publications are append-only');
END;

CREATE TRIGGER IF NOT EXISTS charity_publications_no_replace_pk
BEFORE INSERT ON charity_publications
WHEN EXISTS (SELECT 1 FROM charity_publications WHERE id = NEW.id) BEGIN
  SELECT RAISE(ABORT, 'charity publications are append-only');
END;

-- The write path of domain F: the audit row (with the state before the
-- change, read inside the transaction), the value itself and — for the
-- charity pool — the public address fingerprint, all in one statement.
CREATE VIEW IF NOT EXISTS admin_setting_save
  (request_id, subject, key, value_json, fingerprint) AS
  SELECT request_id, subject, '' AS key, '' AS value_json, '' AS fingerprint FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_setting_save_insert
INSTEAD OF INSERT ON admin_setting_save BEGIN
  -- The audit row: written when the value is new or really different. The
  -- state before the change is read here, inside the transaction, so two
  -- concurrent writes cannot both claim the same "before" value.
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'settings.update', NEW.subject, 'settings:' || NEW.key,
         CASE WHEN s.key IS NULL THEN NULL
              ELSE json_object('value', json_extract(s.value_json, '$')) END,
         json_object('value', json_extract(NEW.value_json, '$')),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT 1) AS one
  LEFT JOIN admin_settings s ON s.key = NEW.key
  WHERE s.key IS NULL OR s.value_json IS NOT NEW.value_json;

  -- The pool address is published only when it was really set or changed;
  -- the audit row above exists exactly in that case.
  INSERT INTO charity_publications (address, fingerprint, request_id, subject, published_at)
  SELECT json_extract(NEW.value_json, '$'), NEW.fingerprint, NEW.request_id, NEW.subject,
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE NEW.key = 'charity_pool'
    AND NEW.fingerprint IS NOT NULL
    AND EXISTS (SELECT 1 FROM admin_audit
                WHERE request_id = NEW.request_id AND action = 'settings.update'
                  AND target = 'settings:charity_pool');

  INSERT INTO admin_settings (key, value_json, updated_at, updated_by)
  VALUES (NEW.key, NEW.value_json, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.subject)
  ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json,
    updated_at = excluded.updated_at, updated_by = excluded.updated_by;
END;


-- ops_mcp_days — the durable per-day call counters behind POST /mcp
-- (coverage audit P2-15 / P2-34).
--
-- Why a table: the endpoint is read-only JSON-RPC and wrote nothing to D1,
-- so the only trace it ever left was the KV bucket behind its rate limiter —
-- one key per caller IP per minute, expiring with the window. That is a
-- ~last-two-minutes gauge, not history: the console could say "somebody is
-- calling right now" and nothing about yesterday.
--
-- Shape: one row per (UTC day, tool label). `tool` is a *bounded* label, not
-- the raw client string — the label function only ever emits the three tool
-- names, four protocol methods, `notification`, `invalid`, `rate_limited`
-- and two `*_other` buckets, so a flood of invented tool names can never
-- grow this table (an unbounded key here would be a table-growth vector on a
-- public endpoint).
--
--   calls   every POST /mcp that reached the handler, including the ones the
--           rate limiter refused (label `rate_limited`)
--   errors  of those, the ones answered with an error: a transport-level
--           JSON-RPC error (400), a rate-limit refusal (429) or a JSON-RPC
--           `error` member. A tool that answered `isError: true` is a
--           successful protocol call and is NOT counted here — it is a
--           business answer, not a failure of the endpoint.
--
-- Write budget (the reason this is not one write per request): the counter
-- accumulates in the isolate's memory and flushes to D1 at most once per
-- minute per isolate (src/mcp-days.ts), so request volume cannot translate
-- into D1 row writes — a public, CORS-open endpoint must not be able to
-- spend the shared write quota. The cost of that bound is that an isolate
-- recycled inside its own minute window drops that window's counts, so the
-- numbers are a lower bound; the KV block on the same panel still shows the
-- live intensity.
--
-- Growth: one row per day per label ever (≤12/day), no prune — a year of
-- history is a few thousand tiny rows.
--
-- Apply once, before the deploy that starts writing:
--   wrangler d1 execute aiapp --file migrations/mcp-days.sql --remote

CREATE TABLE IF NOT EXISTS ops_mcp_days (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  errors INTEGER NOT NULL DEFAULT 0 CHECK (errors >= 0),
  PRIMARY KEY (day, tool)
);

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

-- ---------------------------------------------------------------------------
-- Domain C — commerce (Pro subscriptions and machine keys).
--
-- The two write paths of the commercial board. Both are write-only views
-- whose trigger performs the business write and its audit row in ONE
-- statement, so a Pro term is never revoked without its receipt and a key is
-- never revoked without its receipt either. The state the audit row
-- describes is read inside the transaction, so two concurrent operators
-- cannot both claim the same transition.
-- ---------------------------------------------------------------------------

-- Revoke the Pro term of a site. The reference of the revocation is the
-- admin request id (`admin:<uuid>`) — the form the entitlement log accepts.
CREATE VIEW IF NOT EXISTS admin_pro_revoke
  (request_id, subject, domain, reference) AS
  SELECT request_id, subject, '' AS domain, '' AS reference FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_pro_revoke_insert
INSTEAD OF INSERT ON admin_pro_revoke BEGIN
  -- The audit row is written first and reads the state before the change:
  -- a revocation always leaves exactly one receipt of the term it ended.
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'pro.revoke', NEW.subject, 'pro:' || NEW.domain,
         json_object('kind', g.kind, 'occurred_at', g.occurred_at, 'term_days', g.term_days),
         json_object('revoked_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT 1) AS one
  LEFT JOIN pro_entitlement_events g ON g.id = (
    SELECT e.id FROM pro_entitlement_events e
    WHERE e.subject_id = NEW.domain AND e.kind IN ('grant', 'renew')
    ORDER BY e.id DESC LIMIT 1)
  WHERE NEW.reference = 'admin:' || NEW.request_id
    AND EXISTS (SELECT 1 FROM pro_entitlement_events e2
                WHERE e2.subject_id = NEW.domain AND e2.kind IN ('grant', 'renew'));
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  INSERT INTO pro_entitlement_events
    (source_merchant_order_id, subject_id, kind, term_days, occurred_at, created_at)
  SELECT NEW.reference, NEW.domain, 'revoke', NULL,
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
END;

-- Revoke one machine key of a site.
CREATE VIEW IF NOT EXISTS admin_api_key_revoke
  (request_id, subject, domain, key_hash) AS
  SELECT request_id, subject, '' AS domain, '' AS key_hash FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_api_key_revoke_insert
INSTEAD OF INSERT ON admin_api_key_revoke BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'apikey.revoke', NEW.subject, 'apikey:' || k.key_hash,
         json_object('tier', k.tier, 'domain', k.domain, 'revoked_at', k.revoked_at),
         json_object('revoked_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM api_keys k
  WHERE k.key_hash = NEW.key_hash AND k.revoked_at IS NULL
    AND (NEW.domain IS NULL OR NEW.domain = '' OR k.domain = NEW.domain);
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE key_hash = NEW.key_hash AND revoked_at IS NULL;
END;

-- ---------------------------------------------------------------------------
-- Statements carried by the additive migrations after the commercial launch.
-- schema.sql is what a NEW database is created from, so it must already hold
-- them; an existing database applies the matching migration file instead.
-- ---------------------------------------------------------------------------

-- UTC usage counters for machine API keys (migrations/api-key-quota.sql).
-- One row per owner domain and period, or per key hash for keys without an
-- owner: 'd:YYYY-MM-DD' for the day, 'm:YYYY-MM' for the month.
CREATE TABLE IF NOT EXISTS api_key_usage (
  key_hash   TEXT NOT NULL,
  period     TEXT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (key_hash, period)
);

-- Scoring-engine release notes (migrations/scoring-release.sql).
CREATE TABLE IF NOT EXISTS scoring_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engine_version TEXT NOT NULL,
  notes TEXT NOT NULL,
  published_at TEXT NOT NULL,
  published_by TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE REFERENCES admin_requests(request_id)
);
CREATE INDEX IF NOT EXISTS idx_scoring_releases_engine ON scoring_releases(engine_version, id);

-- The advertising ledger, its moderation view and its event budget
-- (migrations/ads.sql — identical statements, safe to re-apply).
-- The price column of `ad_offers` is operator-editable: the three sellable
-- slots read their amount from the `ad_offer_amounts` row of admin_settings
-- when it holds a valid integer in 1..10000, and fall back to the built-in
-- default otherwise (no row, malformed JSON, wrong type or out of range).
-- The same view is what the checkout trigger prices new orders with, so a
-- price change can never desynchronise the order from the ledger.
CREATE VIEW IF NOT EXISTS ad_offers (slot, amount, term_days, capacity, available) AS
  SELECT d.slot,
         COALESCE(
           (SELECT CASE WHEN json_valid(x.value_json) THEN
                      (CASE WHEN typeof(json_extract(x.value_json, '$.' || d.slot)) = 'integer'
                             AND json_extract(x.value_json, '$.' || d.slot) BETWEEN 1 AND 10000
                            THEN CAST(json_extract(x.value_json, '$.' || d.slot) AS INTEGER) END)
                    END
              FROM admin_settings x
             WHERE x.key = 'ad_offer_amounts'
             LIMIT 1),
           d.amount),
         d.term_days, d.capacity, d.available
  FROM (
    SELECT 'category-top' AS slot, 49 AS amount, 30 AS term_days, 3 AS capacity, 1 AS available
    UNION ALL SELECT 'search-top', 99, 30, 1, 1
    UNION ALL SELECT 'home-supporter', 199, 30, 8, 1
    UNION ALL SELECT 'report-sponsor', 999, 360, 1, 0
  ) d;

CREATE TABLE IF NOT EXISTS ad_checkouts (
  ad_id INTEGER PRIMARY KEY REFERENCES ads(id),
  merchant_order_id TEXT NOT NULL UNIQUE,
  amount TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset = 'USDC'),
  chain_key TEXT NOT NULL CHECK (chain_key = 'base'),
  term_days INTEGER NOT NULL CHECK (term_days BETWEEN 30 AND 360 AND term_days % 30 = 0),
  approval_request_id TEXT UNIQUE REFERENCES admin_requests(request_id),
  reviewed_at TEXT,
  review_note TEXT,
  -- The unit price the order was created with. It freezes the price of the
  -- moment, so a later price change never invalidates an existing checkout
  -- (the state view checks the total against this column, not against the
  -- current offer). Added last so a migrated database and a fresh one have
  -- the same column order.
  unit_amount INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ads_ends ON ads(ends_at, id) WHERE status IN ('active', 'paused');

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

CREATE VIEW IF NOT EXISTS approved_ad_placements AS
  SELECT id, domain, slot, slot_key, headline, body, starts_at, ends_at, status,
         impressions, clicks, grade, score
    FROM ad_checkout_state
   WHERE paid = 1 AND approved = 1 AND eligible_site = 1 AND status = 'active'
     AND starts_at = strftime('%Y-%m-%dT%H:%M:%fZ', starts_at)
     AND ends_at = strftime('%Y-%m-%dT%H:%M:%fZ', starts_at, '+' || term_days || ' days');

-- Paid applications and uncertain provider responses keep their seats, as do
-- future or paused placements until their terms end. Only verified provider
-- terminal states may release unpaid checkouts.
CREATE VIEW IF NOT EXISTS ad_slot_holds AS
  SELECT id, domain, slot, slot_key, NULL AS hold_until FROM ad_checkout_state
   WHERE status = 'pending' AND checkout_closed = 0
  UNION ALL
  SELECT id, domain, slot, slot_key, ends_at AS hold_until FROM ad_checkout_state
   WHERE status IN ('active', 'paused') AND approved = 1;

CREATE VIEW IF NOT EXISTS ad_checkout_apply
  (merchant_order_id, domain, slot, slot_key, headline, body, amount, asset, chain_key, term_days, created_at) AS
  SELECT '', '', '', NULL, '', '', '', '', '', 0, '' WHERE 0;

CREATE TRIGGER IF NOT EXISTS ad_checkout_apply_insert
INSTEAD OF INSERT ON ad_checkout_apply BEGIN
  -- Duplicate requests are resolved by the Worker against the original input.
  SELECT RAISE(IGNORE) WHERE EXISTS (
    SELECT 1 FROM ad_checkouts WHERE merchant_order_id = NEW.merchant_order_id
  );
  SELECT RAISE(ABORT, 'ad_request_conflict') WHERE EXISTS (
    SELECT 1 FROM billing_orders WHERE merchant_order_id = NEW.merchant_order_id
  );
  SELECT RAISE(ABORT, 'ad_checkout_ineligible') WHERE NOT EXISTS (
    SELECT 1 FROM sites s, ad_offers o
    WHERE s.domain = NEW.domain AND s.status = 'active' AND s.grade IN ('A', 'B', 'C', 'D', 'E', 'F')
      AND typeof(s.score_total) IN ('real', 'integer') AND s.score_total BETWEEN 0 AND 100
      AND o.slot = NEW.slot AND o.available = 1 AND NEW.term_days % o.term_days = 0
      AND NEW.amount = CAST(o.amount * (CAST(NEW.term_days AS INTEGER) / o.term_days) AS TEXT)
      AND ((NEW.slot = 'home-supporter' AND NEW.slot_key IS NULL)
        OR (NEW.slot = 'search-top' AND length(NEW.slot_key) BETWEEN 1 AND 80)
        OR (NEW.slot = 'category-top' AND EXISTS (SELECT 1 FROM categories WHERE slug = NEW.slot_key)))
  );
  SELECT RAISE(ABORT, 'ad_order_pending') WHERE EXISTS (
    SELECT 1 FROM ad_slot_holds
    WHERE domain = NEW.domain AND slot = NEW.slot AND slot_key IS NEW.slot_key
      AND (hold_until IS NULL OR hold_until > NEW.created_at)
  );
  SELECT RAISE(ABORT, 'ad_slot_full') WHERE (
    SELECT count(*) FROM ad_slot_holds
    WHERE slot = NEW.slot AND slot_key IS NEW.slot_key AND (hold_until IS NULL OR hold_until > NEW.created_at)
  ) >= (SELECT capacity FROM ad_offers WHERE slot = NEW.slot);

  INSERT INTO ads (domain, slot, slot_key, headline, body, status, created_at)
  VALUES (NEW.domain, NEW.slot, NEW.slot_key, NEW.headline, NEW.body, 'pending', NEW.created_at);
  INSERT INTO ad_checkouts (ad_id, merchant_order_id, amount, unit_amount, asset, chain_key, term_days)
  VALUES (last_insert_rowid(), NEW.merchant_order_id, NEW.amount,
          (SELECT amount FROM ad_offers WHERE slot = NEW.slot),
          NEW.asset, NEW.chain_key, NEW.term_days);
END;

CREATE VIEW IF NOT EXISTS admin_ad_moderate (request_id, subject, ad_id, decision, starts_at, note, now) AS
  SELECT '', '', 0, '', '', '', '' WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_ad_moderate_insert
INSTEAD OF INSERT ON admin_ad_moderate BEGIN
  SELECT RAISE(ABORT, 'ad_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'ads.' || NEW.decision AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'ad_state_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM ad_checkout_state c
    WHERE c.id = NEW.ad_id AND (
      (NEW.decision = 'approve' AND c.status = 'pending' AND c.paid = 1 AND c.eligible_site = 1
        AND NEW.starts_at >= NEW.now AND NEW.starts_at = strftime('%Y-%m-%dT%H:%M:%fZ', NEW.starts_at)
        AND strftime('%Y-%m-%dT%H:%M:%fZ', NEW.starts_at, '+' || c.term_days || ' days') IS NOT NULL)
      OR (NEW.decision = 'reject' AND c.status = 'pending' AND c.paid = 1)
      OR (NEW.decision = 'pause' AND c.status = 'active' AND c.approved = 1 AND c.ends_at > NEW.now)
      OR (NEW.decision = 'resume' AND c.status = 'paused' AND c.approved = 1
        AND c.paid = 1 AND c.eligible_site = 1 AND c.ends_at > NEW.now)
    )
  );
  SELECT RAISE(ABORT, 'ad_slot_full') WHERE NEW.decision IN ('approve', 'resume') AND EXISTS (
    SELECT 1 FROM ad_checkout_state c WHERE c.id = NEW.ad_id AND (
      SELECT count(*) FROM ad_slot_holds h
      WHERE h.id != c.id AND h.slot = c.slot AND h.slot_key IS c.slot_key
        AND (h.hold_until IS NULL OR h.hold_until > NEW.now)
    ) >= c.capacity
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'ads.' || NEW.decision, NEW.subject, 'ad:' || c.id,
         json_object('status', c.status, 'starts_at', c.starts_at, 'ends_at', c.ends_at),
         json_object('status', CASE NEW.decision WHEN 'approve' THEN 'active' WHEN 'pause' THEN 'paused'
                         WHEN 'resume' THEN 'active' WHEN 'reject' THEN 'rejected' END,
                     'starts_at', CASE WHEN NEW.decision = 'approve' THEN NEW.starts_at ELSE c.starts_at END,
                     'ends_at', CASE WHEN NEW.decision = 'approve'
                         THEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.starts_at, '+' || c.term_days || ' days') ELSE c.ends_at END,
                     'domain', c.domain, 'slot', c.slot, 'slot_key', c.slot_key,
                     'headline', c.headline, 'body', c.body, 'note', NEW.note), NEW.now
    FROM ad_checkout_state c WHERE c.id = NEW.ad_id;

  UPDATE ads SET status = CASE NEW.decision WHEN 'approve' THEN 'active' WHEN 'pause' THEN 'paused'
                     WHEN 'resume' THEN 'active' WHEN 'reject' THEN 'rejected' END,
    starts_at = CASE WHEN NEW.decision = 'approve' THEN NEW.starts_at ELSE starts_at END,
    ends_at = CASE WHEN NEW.decision = 'approve' THEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.starts_at,
      '+' || (SELECT term_days FROM ad_checkouts WHERE ad_id = NEW.ad_id) || ' days') ELSE ends_at END
  WHERE id = NEW.ad_id;
  UPDATE ad_checkouts SET approval_request_id = CASE WHEN NEW.decision = 'approve'
      THEN NEW.request_id ELSE approval_request_id END, reviewed_at = NEW.now, review_note = NEW.note
  WHERE ad_id = NEW.ad_id;
END;

-- Each accepted event spends a unit of this shared UTC-day budget atomically
-- with the ad update. A refused event writes neither row.
CREATE TABLE IF NOT EXISTS ad_event_days (
  day TEXT PRIMARY KEY,
  events INTEGER NOT NULL CHECK (events BETWEEN 1 AND 2000)
);
CREATE VIEW IF NOT EXISTS ad_track_event (ad_id, kind, now) AS SELECT 0, '', '' WHERE 0;
CREATE TRIGGER IF NOT EXISTS ad_track_event_insert
INSTEAD OF INSERT ON ad_track_event BEGIN
  SELECT RAISE(IGNORE) WHERE NEW.kind NOT IN ('impression', 'click') OR NOT EXISTS (
    SELECT 1 FROM approved_ad_placements a WHERE a.id = NEW.ad_id
      AND a.starts_at <= NEW.now AND a.ends_at > NEW.now
  );
  INSERT INTO ad_event_days (day, events) VALUES (substr(NEW.now, 1, 10), 1)
    ON CONFLICT(day) DO UPDATE SET events = events + 1 WHERE events < 2000;
  SELECT RAISE(IGNORE) WHERE changes() = 0;
  UPDATE ads SET impressions = COALESCE(impressions, 0) + (NEW.kind = 'impression'),
                 clicks = COALESCE(clicks, 0) + (NEW.kind = 'click') WHERE id = NEW.ad_id;
END;

CREATE TABLE IF NOT EXISTS ad_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ad_id INTEGER NOT NULL REFERENCES ads(id),
  domain TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('misleading', 'spam', 'inappropriate', 'other')),
  detail TEXT NOT NULL CHECK (length(detail) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ad_reports_day ON ad_reports(created_at);

-- Close an advertising report from the console (resolve / dismiss): a
-- write-only view plus its INSTEAD OF INSERT trigger, in the same shape as
-- admin_ad_moderate (ads.sql) and admin_ticket_close (admin-domains.sql).
--
-- The trigger only acts for a request id already claimed in admin_requests
-- with the matching action (`ads.report_<decision>`) and subject; the claim,
-- the status change and the audit row land in one transaction. A report that
-- does not exist or is no longer open aborts with ad_report_state_conflict,
-- so two operators cannot both close the same report.
--
-- Additive and safe to re-apply. apps/worker/migrations/ad-report-close.sql
-- carries the same objects for an existing database (both must stay identical).

CREATE VIEW IF NOT EXISTS admin_ad_report_close
  (request_id, subject, report_id, decision, note, now) AS
  SELECT '', '', 0, '', '', '' WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_ad_report_close_insert
INSTEAD OF INSERT ON admin_ad_report_close BEGIN
  SELECT RAISE(ABORT, 'ad_report_decision_invalid') WHERE NEW.decision NOT IN ('resolve', 'dismiss');
  SELECT RAISE(ABORT, 'ad_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'ads.report_' || NEW.decision AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'ad_report_state_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM ad_reports WHERE id = NEW.report_id AND status = 'open'
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'ads.report_' || NEW.decision, NEW.subject, 'ad_report:' || r.id,
         json_object('status', r.status),
         json_object('status', CASE NEW.decision WHEN 'resolve' THEN 'resolved' ELSE 'dismissed' END,
                     'domain', r.domain, 'reason', r.reason, 'note', NEW.note),
         NEW.now
  FROM ad_reports r WHERE r.id = NEW.report_id;

  UPDATE ad_reports SET status = CASE NEW.decision WHEN 'resolve' THEN 'resolved' ELSE 'dismissed' END
  WHERE id = NEW.report_id AND status = 'open';
END;

-- Scoring release ledger, its append-only guard and its write view
-- (migrations/scoring-release.sql — identical statements, safe to re-apply).
-- Additive and safe to re-apply. The Worker validates the version against the
-- bundled engine; this ledger only stores notes and does not affect scoring.

CREATE TABLE IF NOT EXISTS scoring_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  engine_version TEXT NOT NULL,
  notes TEXT NOT NULL,
  published_at TEXT NOT NULL,
  published_by TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE REFERENCES admin_requests(request_id)
);
CREATE INDEX IF NOT EXISTS idx_scoring_releases_engine ON scoring_releases(engine_version, id);

CREATE TRIGGER IF NOT EXISTS scoring_releases_no_update
BEFORE UPDATE ON scoring_releases BEGIN
  SELECT RAISE(ABORT, 'scoring releases are append-only');
END;

CREATE TRIGGER IF NOT EXISTS scoring_releases_no_delete
BEFORE DELETE ON scoring_releases BEGIN
  SELECT RAISE(ABORT, 'scoring releases are append-only');
END;

-- REPLACE can bypass delete triggers when recursive triggers are disabled.
CREATE TRIGGER IF NOT EXISTS scoring_releases_no_replace
BEFORE INSERT ON scoring_releases
WHEN EXISTS (SELECT 1 FROM scoring_releases WHERE id = NEW.id OR request_id = NEW.request_id)
BEGIN
  SELECT RAISE(ABORT, 'scoring releases are append-only');
END;

CREATE VIEW IF NOT EXISTS admin_scoring_publish (request_id, subject, engine_version, notes) AS
  SELECT request_id, subject, '' AS engine_version, '' AS notes FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_scoring_publish_insert
INSTEAD OF INSERT ON admin_scoring_publish BEGIN
  -- The Worker reserves the id in the same batch as the view insert.
  SELECT RAISE(ABORT, 'scoring publication requires its admin request')
  WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'scoring.publish' AND subject = NEW.subject
  );

  -- Read the prior release for this engine inside the same statement as the
  -- new release, so the audit history stays correct for concurrent writes.
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  VALUES (
    NEW.request_id, 'scoring.publish', NEW.subject, 'scoring:' || NEW.engine_version,
    (SELECT json_object('engine_version', r.engine_version, 'notes', r.notes, 'published_at', r.published_at)
     FROM scoring_releases r WHERE r.engine_version = NEW.engine_version ORDER BY r.id DESC LIMIT 1),
    json_object('engine_version', NEW.engine_version, 'notes', NEW.notes,
                'published_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );

  INSERT INTO scoring_releases (engine_version, notes, published_at, published_by, request_id)
  VALUES (NEW.engine_version, NEW.notes, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.subject, NEW.request_id);
END;

-- ---------------------------------------------------------------------------
-- M10 — paid boards: Torch Boost, owner promos, the charity donation registry.
--   (mirrors migrations/paid-boards.sql; idempotent, apply-safe)
-- ---------------------------------------------------------------------------
-- M10: the two paid boards. Torch Boost (public donations that boost a
-- listed site) and the owner promo cards share the AIPAY billing ledger
-- (`billing_orders.purpose IN ('torch','promo')`) — this file only adds the
-- board-local rows, the moderation write paths and the donation registry.

-- ── Torch Boost ──────────────────────────────────────────────────────────────

-- One row per boost attempt. The binding code (8 chars, charset 32, no
-- 0/O/1/I) is the claim token of the order: status reads require it, and a
-- pending row stops answering for it after 15 minutes. `tx_hash` is UNIQUE
-- across the table so one on-chain transaction can never credit two boosts.
CREATE TABLE IF NOT EXISTS torch_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  binding_code TEXT NOT NULL UNIQUE,
  merchant_order_id TEXT NOT NULL UNIQUE,
  amount TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset = 'USDC'),
  chain_key TEXT NOT NULL CHECK (chain_key = 'base'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'review', 'cancelled')),
  tx_hash TEXT UNIQUE,
  paid_at TEXT,
  source TEXT CHECK (source IN ('webhook', 'scan', 'reconcile')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_torch_time ON torch_purchases(created_at, id);
CREATE INDEX IF NOT EXISTS idx_torch_domain ON torch_purchases(domain, created_at);
CREATE INDEX IF NOT EXISTS idx_torch_paid ON torch_purchases(paid_at, id);

-- All-time per-site aggregates for the badge and the leaderboard detail.
-- Rewritten from torch_purchases by the side-effect sweep (idempotent), so
-- it can never disagree with the purchase rows.
CREATE TABLE IF NOT EXISTS torch_totals (
  domain TEXT PRIMARY KEY,
  total_amount REAL NOT NULL,
  total_count INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL
);

-- ── Owner promo cards ────────────────────────────────────────────────────────

-- One live promo per domain (partial unique index below); a rebuy after
-- expiry is a new lifecycle on the same row family. `amount` is what the
-- buyer paid — half of `tier` while their site holds Pro.
CREATE TABLE IF NOT EXISTS detail_promos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  tier INTEGER NOT NULL CHECK (tier IN (19, 49, 149)),
  term_days INTEGER NOT NULL CHECK (term_days IN (30, 90, 365)),
  amount TEXT NOT NULL,
  pro_half INTEGER NOT NULL DEFAULT 0 CHECK (pro_half IN (0, 1)),
  headline TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'paid', 'active', 'paused', 'expired', 'rejected', 'cancelled')),
  merchant_order_id TEXT NOT NULL UNIQUE,
  approval_request_id TEXT UNIQUE REFERENCES admin_requests(request_id),
  starts_at TEXT,
  ends_at TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- At most one orderable/live promo per domain; terminal rows do not block a rebuy.
CREATE UNIQUE INDEX IF NOT EXISTS idx_promo_live ON detail_promos(domain)
  WHERE status IN ('pending', 'paid', 'active', 'paused');
CREATE INDEX IF NOT EXISTS idx_promo_status ON detail_promos(status, id);

-- ── Charity donation registry (append-only) ──────────────────────────────────

-- The outbound leg of the public ledger: every executed donation, its
-- on-chain transaction and the boost transactions it was funded by
-- (`funded_in_tx`, a JSON array of tx hashes) — the two directions of the
-- ledger point at each other. Rows are never updated and never deleted.
CREATE TABLE IF NOT EXISTS charity_donations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset = 'USDC'),
  chain_key TEXT NOT NULL CHECK (chain_key = 'base'),
  tx_hash TEXT NOT NULL UNIQUE,
  beneficiary TEXT NOT NULL,
  funded_in_tx TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  approval_request_id TEXT UNIQUE REFERENCES admin_requests(request_id),
  executed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS charity_donations_no_update
BEFORE UPDATE ON charity_donations BEGIN
  SELECT RAISE(ABORT, 'charity donations are append-only');
END;

CREATE TRIGGER IF NOT EXISTS charity_donations_no_delete
BEFORE DELETE ON charity_donations BEGIN
  SELECT RAISE(ABORT, 'charity donations are append-only');
END;

CREATE TRIGGER IF NOT EXISTS charity_donations_no_replace_pk
BEFORE INSERT ON charity_donations
WHEN EXISTS (SELECT 1 FROM charity_donations WHERE id = NEW.id) BEGIN
  SELECT RAISE(ABORT, 'charity donations are append-only');
END;

-- ── Write paths (business write + audit row in one statement) ────────────────

-- Moderate a paid promo: approve starts the term now, reject closes it. The
-- request must already claim ('promo.' || decision, subject) in
-- admin_requests; the audit row is written from the state read inside this
-- transaction, so a replay can never describe a second transition.
CREATE VIEW IF NOT EXISTS admin_promo_moderate
  (request_id, subject, promo_id, decision, note, now) AS
  SELECT '', '', 0, '', '', '' WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_promo_moderate_insert
INSTEAD OF INSERT ON admin_promo_moderate BEGIN
  SELECT RAISE(ABORT, 'promo_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'promo.' || NEW.decision AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'promo_state_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM detail_promos p
    WHERE p.id = NEW.promo_id AND (
      (NEW.decision = 'approve' AND p.status = 'paid' AND EXISTS (
        SELECT 1 FROM billing_orders b
        WHERE b.merchant_order_id = p.merchant_order_id
          AND b.purpose = 'promo' AND b.status = 'confirmed'
          AND b.aipay_confirmed_at IS NOT NULL AND b.tx_hash IS NOT NULL))
      OR (NEW.decision = 'reject' AND p.status = 'paid')
    )
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'promo.' || NEW.decision, NEW.subject, 'promo:' || p.id,
         json_object('status', p.status, 'starts_at', p.starts_at, 'ends_at', p.ends_at),
         json_object('status', CASE NEW.decision WHEN 'approve' THEN 'active' ELSE 'rejected' END,
                     'starts_at', CASE WHEN NEW.decision = 'approve' THEN NEW.now ELSE p.starts_at END,
                     'ends_at', CASE WHEN NEW.decision = 'approve'
                       THEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.now, '+' || p.term_days || ' days')
                       ELSE p.ends_at END,
                     'domain', p.domain, 'tier', p.tier, 'headline', p.headline,
                     'body', p.body, 'note', NEW.note), NEW.now
    FROM detail_promos p WHERE p.id = NEW.promo_id;

  UPDATE detail_promos SET
    status = CASE WHEN NEW.decision = 'approve' THEN 'active' ELSE 'rejected' END,
    starts_at = CASE WHEN NEW.decision = 'approve' THEN NEW.now ELSE starts_at END,
    ends_at = CASE WHEN NEW.decision = 'approve'
      THEN strftime('%Y-%m-%dT%H:%M:%fZ', NEW.now, '+' || term_days || ' days') ELSE ends_at END,
    approval_request_id = CASE WHEN NEW.decision = 'approve' THEN NEW.request_id ELSE approval_request_id END,
    reviewed_at = NEW.now,
    review_note = NEW.note,
    updated_at = NEW.now
  WHERE id = NEW.promo_id;
END;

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

-- Register one executed donation. The beneficiary must be a member of the
-- pre-vetted OD9 list stored in admin_settings (fail-closed: no list, no
-- record), the transaction hash is unique and the row is append-only.
CREATE VIEW IF NOT EXISTS admin_charity_record
  (request_id, subject, amount, tx_hash, beneficiary, funded_in_tx, note, now) AS
  SELECT '', '', '', '', '', '', '', '' WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_charity_record_insert
INSTEAD OF INSERT ON admin_charity_record BEGIN
  SELECT RAISE(ABORT, 'charity_admin_request_required') WHERE NOT EXISTS (
    SELECT 1 FROM admin_requests
    WHERE request_id = NEW.request_id AND action = 'charity.record' AND subject = NEW.subject
  );
  SELECT RAISE(ABORT, 'charity_amount_invalid') WHERE NOT (
    length(NEW.amount) BETWEEN 1 AND 16
    AND NEW.amount GLOB '[0-9]*' AND NEW.amount NOT GLOB '*[^0-9.]*'
    AND NEW.amount NOT GLOB '*.*.*' AND CAST(NEW.amount AS REAL) > 0
  );
  SELECT RAISE(ABORT, 'charity_tx_invalid') WHERE NOT (
    length(NEW.tx_hash) BETWEEN 32 AND 128
    AND NEW.tx_hash = trim(NEW.tx_hash) AND NEW.tx_hash NOT GLOB '*[^A-Za-z0-9]*'
  );
  SELECT RAISE(ABORT, 'charity_tx_duplicate')
    WHERE EXISTS (SELECT 1 FROM charity_donations WHERE tx_hash = NEW.tx_hash);
  SELECT RAISE(ABORT, 'charity_funded_invalid') WHERE NOT json_valid(NEW.funded_in_tx);
  SELECT RAISE(ABORT, 'charity_beneficiary_unknown') WHERE NOT EXISTS (
    SELECT 1 FROM json_each(COALESCE(
      (SELECT value_json FROM admin_settings WHERE key = 'beneficiaries'), '[]'))
    WHERE json_extract(value, '$.name') = NEW.beneficiary
  );

  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  VALUES (NEW.request_id, 'charity.record', NEW.subject, 'charity:donation', NULL,
          json_object('amount', NEW.amount, 'tx_hash', NEW.tx_hash,
                      'beneficiary', NEW.beneficiary, 'funded_in_tx', json(NEW.funded_in_tx),
                      'note', NEW.note), NEW.now);

  INSERT INTO charity_donations
    (amount, asset, chain_key, tx_hash, beneficiary, funded_in_tx, note, approval_request_id, executed_at, created_at)
  VALUES (NEW.amount, 'USDC', 'base', NEW.tx_hash, NEW.beneficiary, NEW.funded_in_tx,
          NEW.note, NEW.request_id, NEW.now, NEW.now);
END;

-- ---------------------------------------------------------------------------
-- Domain A (scan & data): manual site status + operator-triggered rescan.
--   (mirrors migrations/admin-a-domain.sql; idempotent, apply-safe)
-- ---------------------------------------------------------------------------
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


-- title_override — a manual site title that survives the snapshot upsert
-- (coverage audit P1-13 / SSOT item 19).
--
-- Two columns, two owners:
--   sites.title          scanner-owned: d1-sync overwrites it from the scan
--                        snapshot on every sync (`title = COALESCE(excluded.title, sites.title)`).
--   sites.title_override a title a human typed in the admin console.
--                        NULL means "no manual decision".
--
-- The effective title is COALESCE(title_override, title) — every worker read
-- path that returns a title uses it, so a manual label wins immediately at
-- runtime while the snapshot keeps flowing underneath.
--
-- IMPORTANT — apply order (existing databases only): the ALTER below runs
-- first and fails if the column is already there, so this file is applied
-- ONCE, before the view/trigger. Fresh databases get the column from
-- schema.sql and never run this ALTER (the parity test builds the legacy
-- shape without the column and proves this file completes it).
--
--   wrangler d1 execute aiapp --file migrations/title-override.sql --remote
--
-- The public static pages are NOT covered: they are built from the AFR-data
-- snapshots, not from D1 (same situation as category_override before the
-- build-time /api/v1/category-overrides asset). Publishing a manual title on
-- the site pages needs a build-time asset of its own — a follow-up, not part
-- of this migration.


-- One statement writes the override and its audit row; the caller reserves
-- the request id in the same db.batch. `title` = '' clears the override
-- (back to the snapshot title); anything else must be 1..200 characters.
-- A value that is already stored writes nothing and no audit row.
CREATE VIEW IF NOT EXISTS admin_site_title
  (request_id, subject, domain, title) AS
  SELECT request_id, subject, '' AS domain, '' AS title FROM admin_audit WHERE 0;

CREATE TRIGGER IF NOT EXISTS admin_site_title_insert
INSTEAD OF INSERT ON admin_site_title BEGIN
  INSERT INTO admin_audit (request_id, action, subject, target, before_json, after_json, created_at)
  SELECT NEW.request_id, 'site.title', NEW.subject, 'site:' || s.domain,
         json_object('title', s.title, 'title_override', s.title_override),
         json_object('title_override',
                     CASE WHEN trim(NEW.title) = '' THEN NULL ELSE trim(NEW.title) END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sites s
  WHERE s.domain = NEW.domain
    AND length(trim(NEW.title)) <= 200
    AND NOT (s.title_override IS
             (CASE WHEN trim(NEW.title) = '' THEN NULL ELSE trim(NEW.title) END));
  SELECT RAISE(IGNORE) WHERE changes() = 0;

  UPDATE sites
     SET title_override = CASE WHEN trim(NEW.title) = '' THEN NULL ELSE trim(NEW.title) END,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE domain = NEW.domain
     AND NOT (title_override IS
              (CASE WHEN trim(NEW.title) = '' THEN NULL ELSE trim(NEW.title) END));
END;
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

-- Page-level view counters for the three surfaces that carry placements:
-- the home page, the category pages and the search page.
--
-- Why a separate table from `page_views`: page_views is keyed by domain and
-- counts DETAIL-page visits (one beacon per browser per domain per UTC day).
-- Advertisers ask about the home/category/search surfaces, so those need their
-- own raw load counter (how often the slot's page was opened) plus a
-- browser-day deduplicated visitor count (the honest "people" number).
--
--   day      UTC calendar day (YYYY-MM-DD)
--   page     'home' | 'category' | 'search'  — whitelisted in src/index.ts
--   key      category slug for page='category'; '' for home and search
--   views    every page load that reached the beacon (raw page-load signal —
--            NOT a visibility-verified ad impression; the ads system counts
--            its own impressions in ad_event_days)
--   visitors browsers seen that day (localStorage `afr-pv:` dedup, fresh=1)
--
-- Two write bounds, both enforced in src/index.ts:
--   * per slot per day   PAGE_STATS_DAILY_CAP      (WHERE views < ? in the upsert)
--   * per day, all slots PAGE_STATS_DAILY_BUDGET   (pre-write SUM check)
-- The budget is the one that protects the shared D1 row-write quota: the slot
-- cap alone would allow cap × 16 slots of writes in a single UTC day.
--
-- The (day, page, key) primary key keeps one row per slot per day, so a new
-- UTC day always starts a fresh row and neither guard can freeze a counter
-- forever.
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/page-stats.sql --remote
CREATE TABLE IF NOT EXISTS page_stats (
  day TEXT NOT NULL,                  -- UTC YYYY-MM-DD
  page TEXT NOT NULL,                 -- 'home' | 'category' | 'search'
  key TEXT NOT NULL,                  -- category slug; '' for home/search
  views INTEGER NOT NULL DEFAULT 0,   -- raw page loads (see header for semantics)
  visitors INTEGER NOT NULL DEFAULT 0, -- browser-day deduplicated visitors
  PRIMARY KEY (day, page, key)
);

-- Materialised platform counters for GET /api/v1/stats (single row).
--
-- Why this table exists: the `platform` group is four full-table COUNTs
-- (scans + evidence + submissions + badge_referrers) — 233,692 D1 row reads
-- per call at today's volume. The D1 free tier allows 5M row reads/day, and
-- on 2026-12-03 the stats/categories endpoints started 500ing at midnight
-- UTC because the daily budget was exhausted: 10 runs of that one COUNT cost
-- 2.34M reads (47% of the quota) and the 60s in-process memo cannot span
-- isolates. Reading this row costs 1 read instead of ~233k.
--
--   id          always 1 — a single-row materialised view, not a log
--   payload     JSON: PlatformStats {scans,evidence,submissions,badge_hosts_7d}
--   computed_at ISO8601 UTC; the read path accepts a row younger than 24h
--
-- Refresh strategy: the worker.daily cron calls refreshPlatformStats() in
-- src/index.ts, which recomputes the four COUNTs and UPSERTs this row. The
-- read path in GET /api/v1/stats serves a fresh row directly and falls back
-- to the live COUNT when the row is missing / stale / corrupt (it never
-- writes — read traffic must not consume write quota).
--
-- Apply to an existing database:
--   wrangler d1 execute aiapp --file migrations/stats-snapshot.sql --remote
CREATE TABLE IF NOT EXISTS stats_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL,      -- JSON: PlatformStats {scans,evidence,submissions,badge_hosts_7d}
  computed_at TEXT NOT NULL   -- ISO8601 UTC
);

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

-- ---------------------------------------------------------------------------
-- Billing review disposition (SSOT Batch 3, notebook afr-review-disposition
-- §1) — inlined from migrations/admin-billing-resolve.sql.
--
-- A review order is a manual terminal state: the AIPAY automatic chain never
-- heals it, and the console used to show it read-only. This write-only view
-- gives the operations board the audited disposition path: `confirm` (AIPAY
-- really collected; the caller grants the entitlements) or `cancel` (it did
-- not; the order dies). Same shape as `admin_ticket_close`: the INSTEAD OF
-- INSERT trigger first aborts with `billing_disposition_claim_required` when
-- the `admin_requests` claim of this exact request id is missing (audit F6 —
-- the claim in the same db.batch is a hard invariant, not a convention), then
-- writes the `admin_audit` row, RAISE(IGNORE)s when the guard matched nothing
-- (unknown order, not in review, illegal decision), and only then performs
-- the business write; a disposition, its receipt and its replay key land
-- together or not at all.
--
-- `paid_at` / `tx_hash` carry the payment evidence the confirm preflight
-- verified against AIPAY (audit F3): the trigger only fills an empty column
-- and never overwrites a value the ledger already holds.
--
-- The disposition also enters `billing_events` (source 'local'): the
-- advertising views derive `paid` / `checkout_closed` from that stream, so
-- without the event a manually confirmed ad order would stay stuck. The
-- matching source-list widening lives in `ad_checkout_state` above. The
-- content fingerprint (`payload_sha256`) is computed by the TypeScript layer
-- and passed in — SQLite has no sha256() function.
-- ---------------------------------------------------------------------------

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
