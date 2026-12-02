\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '4s';
SET LOCAL lock_timeout = '2s';
SET LOCAL row_security = off;
SET LOCAL ROLE crm_backup;

SELECT CASE
  WHEN pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))
  THEN NOT EXISTS (SELECT 1 FROM crm.inbox_contact_oppositions)
  ELSE FALSE
END AS safe_to_open_136;

ROLLBACK;
