ALTER TABLE crm.oauth_installation_registrations
  ADD COLUMN archive_body_sha256 bytea GENERATED ALWAYS AS (pg_catalog.sha256(nonce || tag || ciphertext)) STORED,
  ADD CONSTRAINT oauth_installation_registration_coordinate_key UNIQUE (
    source_manifest_sha256, ordinal, provider, revision, key_id, envelope_version, archive_body_sha256, batch_id, source_updated_at);

ALTER TABLE crm.oauth_workspace_registrations
  ADD COLUMN archive_body_sha256 bytea GENERATED ALWAYS AS (pg_catalog.sha256(nonce || tag || ciphertext)) STORED,
  ADD CONSTRAINT oauth_workspace_registration_coordinate_key UNIQUE (
    workspace_id, source_manifest_sha256, ordinal, provider, revision, key_id, envelope_version, archive_body_sha256,
    batch_id, source_updated_at, identity_batch_id);

CREATE TABLE crm.oauth_grants (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  oauth_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft', 'meta')),
  source_status text NOT NULL CHECK (source_status IN ('connected', 'reconnect_required', 'disconnected')),
  owner_state text NOT NULL CHECK (owner_state IN ('active', 'inactive')),
  source_created_at text NOT NULL CHECK (pg_catalog.length(source_created_at) IN (24, 27)),
  source_updated_at text NOT NULL CHECK (pg_catalog.length(source_updated_at) IN (24, 27)),
  app_origin text NOT NULL CHECK (app_origin IN ('platform', 'legacy', 'unknown')),
  app_revision bigint CHECK (app_revision BETWEEN 1 AND 9007199254740991),
  app_state text NOT NULL CHECK (app_state IN ('not_required', 'unverified', 'missing', 'revision_mismatch', 'verified')),
  content_state text NOT NULL CHECK (content_state IN ('consistent', 'requires_review')),
  platform_app_ordinal integer,
  workspace_app_ordinal integer,
  app_key_id text,
  app_envelope_version smallint,
  app_envelope_sha256 bytea,
  app_batch_id uuid,
  app_updated_at text,
  renewal_paused boolean NOT NULL DEFAULT true CHECK (renewal_paused),
  resources_paused boolean NOT NULL DEFAULT true CHECK (resources_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('concessoes-oauth'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 6 AND 1056772),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK ((source_status = 'disconnected') = (app_state = 'not_required')),
  CHECK ((platform_app_ordinal IS NOT NULL) = (app_state = 'verified' AND app_origin = 'platform')),
  CHECK ((workspace_app_ordinal IS NOT NULL) = (app_state = 'verified' AND app_origin = 'legacy')),
  CHECK (app_state <> 'verified' OR (app_revision IS NOT NULL AND app_origin <> 'unknown')),
  CHECK (
    (app_state = 'verified' AND app_key_id IS NOT NULL AND app_envelope_version IS NOT NULL AND app_envelope_sha256 IS NOT NULL
      AND app_batch_id IS NOT NULL AND app_updated_at IS NOT NULL)
    OR (app_state <> 'verified' AND app_key_id IS NULL AND app_envelope_version IS NULL AND app_envelope_sha256 IS NULL
      AND app_batch_id IS NULL AND app_updated_at IS NULL)
  ),
  CONSTRAINT oauth_grant_plan_check CHECK (
    oauth_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.integration-oauth",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT oauth_grant_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT oauth_grant_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, oauth_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT oauth_grant_platform_app_fk FOREIGN KEY (source_manifest_sha256, platform_app_ordinal, provider, app_revision,
    app_key_id, app_envelope_version, app_envelope_sha256, app_batch_id, app_updated_at)
    REFERENCES crm.oauth_installation_registrations (source_manifest_sha256, ordinal, provider, revision, key_id, envelope_version,
      archive_body_sha256, batch_id, source_updated_at),
  CONSTRAINT oauth_grant_workspace_app_fk FOREIGN KEY (workspace_id, source_manifest_sha256, workspace_app_ordinal, provider, app_revision,
    app_key_id, app_envelope_version, app_envelope_sha256, app_batch_id, app_updated_at, identity_batch_id)
    REFERENCES crm.oauth_workspace_registrations (workspace_id, source_manifest_sha256, ordinal, provider, revision, key_id,
      envelope_version, archive_body_sha256, batch_id, source_updated_at, identity_batch_id)
);

ALTER TABLE crm.oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_grants FORCE ROW LEVEL SECURITY;

CREATE POLICY oauth_grants_select ON crm.oauth_grants FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY oauth_grants_insert ON crm.oauth_grants FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.oauth_grants TO crm_runtime, crm_backup;
GRANT INSERT ON crm.oauth_grants TO crm_runtime;
