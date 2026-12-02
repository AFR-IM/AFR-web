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

ALTER TABLE sites ADD COLUMN title_override TEXT;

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
