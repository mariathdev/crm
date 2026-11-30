\set ON_ERROR_STOP on
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'crm_transit_key_custodian') THEN
    CREATE ROLE crm_transit_key_custodian NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'crm_transit_key_custodian'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = 'crm_transit_key_custodian'::regrole)
    OR pg_catalog.pg_has_role('crm_runtime', 'crm_transit_key_custodian', 'MEMBER')
    OR pg_catalog.pg_has_role('crm_migrator', 'crm_transit_key_custodian', 'MEMBER')
    OR pg_catalog.pg_has_role('crm_backup', 'crm_transit_key_custodian', 'MEMBER')
    OR pg_catalog.pg_has_role('crm_oauth_archive', 'crm_transit_key_custodian', 'MEMBER') THEN
    RAISE EXCEPTION 'O papel de custódia Transit precisa ser isolado e sem login';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE :"DBNAME" TO crm_transit_key_custodian;
GRANT USAGE ON SCHEMA crm TO crm_transit_key_custodian;

COMMIT;
