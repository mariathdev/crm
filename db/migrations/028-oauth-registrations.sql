CREATE TABLE crm.oauth_installation_registrations (
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  oauth_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  batch_id uuid NOT NULL UNIQUE,
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft', 'meta')),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  source_updated_at text NOT NULL CHECK (pg_catalog.length(source_updated_at) IN (24, 27)),
  configuration_paused boolean NOT NULL DEFAULT true CHECK (configuration_paused),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 262144),
  recorded_at timestamptz(3) NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (source_manifest_sha256, ordinal),
  UNIQUE (source_manifest_sha256, provider),
  CONSTRAINT oauth_installation_plan_check CHECK (
    oauth_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.integration-oauth",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  )
);

CREATE TABLE crm.oauth_workspace_registrations (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  oauth_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft', 'meta')),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  source_updated_at text NOT NULL CHECK (pg_catalog.length(source_updated_at) IN (24, 27)),
  configuration_paused boolean NOT NULL DEFAULT true CHECK (configuration_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('aplicativos-oauth'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 262144),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, source_manifest_sha256, provider),
  UNIQUE (workspace_id, batch_id),
  CONSTRAINT oauth_workspace_plan_check CHECK (
    oauth_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.integration-oauth",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT oauth_workspace_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT oauth_workspace_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, oauth_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.oauth_installation_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_installation_registrations FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_workspace_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_workspace_registrations FORCE ROW LEVEL SECURITY;

CREATE POLICY oauth_installation_select ON crm.oauth_installation_registrations FOR SELECT TO crm_oauth_archive USING (true);
CREATE POLICY oauth_installation_insert ON crm.oauth_installation_registrations FOR INSERT TO crm_oauth_archive WITH CHECK (true);
CREATE POLICY oauth_workspace_select ON crm.oauth_workspace_registrations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY oauth_workspace_insert ON crm.oauth_workspace_registrations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.oauth_installation_registrations TO crm_oauth_archive, crm_backup;
GRANT INSERT (source_manifest_sha256, oauth_plan_sha256, ordinal, batch_id, provider, revision, source_updated_at,
  configuration_paused, envelope_version, key_id, nonce, tag, ciphertext) ON crm.oauth_installation_registrations TO crm_oauth_archive;
GRANT SELECT ON crm.oauth_workspace_registrations TO crm_runtime, crm_backup;
GRANT INSERT ON crm.oauth_workspace_registrations TO crm_runtime;
