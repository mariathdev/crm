\set ON_ERROR_STOP on
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'crm_oauth_archive') THEN
    CREATE ROLE crm_oauth_archive NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'crm_oauth_archive'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = 'crm_oauth_archive'::regrole)
    OR pg_catalog.pg_has_role('crm_runtime', 'crm_oauth_archive', 'MEMBER')
    OR pg_catalog.pg_has_role('crm_migrator', 'crm_oauth_archive', 'MEMBER')
    OR pg_catalog.pg_has_role('crm_backup', 'crm_oauth_archive', 'MEMBER') THEN
    RAISE EXCEPTION 'O papel de custódia OAuth precisa ser isolado e sem login';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE :"DBNAME" TO crm_oauth_archive;
GRANT USAGE ON SCHEMA crm TO crm_oauth_archive;

COMMIT;
