ALTER TABLE crm.import_batches
  ADD CONSTRAINT import_batch_page_manifest_key
    UNIQUE (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version);

CREATE TABLE crm.calendar_import_sources (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  calendar_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  identity_batch_id uuid NOT NULL,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  UNIQUE (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id),
  CONSTRAINT calendar_import_plan_check CHECK (
    calendar_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.calendars",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT calendar_import_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

CREATE TABLE crm.calendar_settings (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  calendar_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  calendar_ordinal bigint NOT NULL CHECK (calendar_ordinal > 0),
  owner_user_id text NOT NULL,
  shared boolean NOT NULL,
  original_active boolean NOT NULL,
  provider text NOT NULL CHECK (provider IN ('local', 'connector', 'google', 'microsoft')),
  original_sync_enabled boolean NOT NULL,
  original_writable boolean,
  oauth_state text CHECK (oauth_state IN ('account_missing', 'candidate_requires_oauth_verification', 'reconnect_required', 'disconnected', 'requires_review')),
  sync_paused boolean NOT NULL DEFAULT true CHECK (sync_paused),
  domain text GENERATED ALWAYS AS ('config-agendas'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, calendar_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CHECK (calendar_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK ((provider IN ('google', 'microsoft')) = (oauth_state IS NOT NULL)),
  CONSTRAINT calendar_settings_scope_fk FOREIGN KEY (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id)
    REFERENCES crm.calendar_import_sources (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id),
  CONSTRAINT calendar_settings_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, calendar_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT calendar_settings_owner_fk FOREIGN KEY (workspace_id, identity_batch_id, owner_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id)
);

ALTER TABLE crm.calendar_import_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_import_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY calendar_import_sources_select ON crm.calendar_import_sources FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_import_sources_insert ON crm.calendar_import_sources FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_settings_select ON crm.calendar_settings FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_settings_insert ON crm.calendar_settings FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.calendar_import_sources, crm.calendar_settings TO crm_runtime, crm_backup;
GRANT INSERT ON crm.calendar_import_sources, crm.calendar_settings TO crm_runtime;
