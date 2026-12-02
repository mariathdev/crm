CREATE TABLE crm.company_profiles (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  company_profile_plan_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  publication_paused boolean NOT NULL DEFAULT true CHECK (publication_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('perfis-empresa'::text) STORED,
  batch_number integer GENERATED ALWAYS AS (1) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  UNIQUE (workspace_id, batch_id),
  CONSTRAINT company_profile_plan_check CHECK (
    company_profile_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.company-profile",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT company_profile_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT company_profile_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, company_profile_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.company_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.company_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY company_profile_select ON crm.company_profiles FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY company_profile_insert ON crm.company_profiles FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.company_profiles TO crm_runtime, crm_backup;
GRANT INSERT ON crm.company_profiles TO crm_runtime;
