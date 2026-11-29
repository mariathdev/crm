ALTER TABLE crm.calendar_settings ADD CONSTRAINT calendar_settings_event_reference_key
  UNIQUE (workspace_id, source_manifest_sha256, calendar_ordinal, calendar_plan_sha256);

CREATE TABLE crm.calendar_event_import_keys (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  calendar_plan_sha256 bytea NOT NULL,
  events_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL CHECK (identity_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  UNIQUE (workspace_id, source_manifest_sha256, events_plan_sha256, identity_key_id),
  CHECK (events_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.calendar-events",1,"' || pg_catalog.encode(calendar_plan_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT calendar_event_keys_scope_fk FOREIGN KEY (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id)
    REFERENCES crm.calendar_import_sources (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id)
);

CREATE TABLE crm.calendar_events (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  calendar_plan_sha256 bytea NOT NULL,
  events_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  event_ordinal bigint NOT NULL CHECK (event_ordinal > 0),
  calendar_ordinal bigint NOT NULL,
  owner_user_id text NOT NULL,
  contact_id bigint,
  event_id_digest bytea NOT NULL CHECK (pg_catalog.octet_length(event_id_digest) = 32),
  request_digest bytea CHECK (pg_catalog.octet_length(request_digest) = 32),
  external_digest bytea CHECK (pg_catalog.octet_length(external_digest) = 32),
  start_at_ms bigint NOT NULL CHECK (start_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  end_at_ms bigint NOT NULL CHECK (end_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  original_status text NOT NULL CHECK (original_status IN ('scheduled', 'tentative', 'cancelled')),
  original_sync_status text CHECK (original_sync_status IN ('local', 'synced', 'pending', 'uncertain', 'failed')),
  origin_kind text NOT NULL CHECK (origin_kind IN ('local', 'ics', 'external')),
  recovery text GENERATED ALWAYS AS (
    CASE
      WHEN original_sync_status = 'synced' AND origin_kind = 'external' THEN 'confirmed'
      WHEN original_sync_status IN ('synced', 'pending', 'uncertain') THEN 'requires_reconciliation'
      WHEN original_sync_status = 'failed' THEN 'requires_review'
      WHEN original_sync_status = 'local' THEN 'local'
      ELSE 'unknown'
    END
  ) STORED,
  sync_paused boolean NOT NULL DEFAULT true CHECK (sync_paused),
  domain text GENERATED ALWAYS AS ('compromissos-agenda'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, event_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT calendar_event_id_key UNIQUE (workspace_id, source_manifest_sha256, event_id_digest),
  CONSTRAINT calendar_event_request_key UNIQUE (workspace_id, source_manifest_sha256, request_digest),
  CONSTRAINT calendar_event_external_key UNIQUE (workspace_id, source_manifest_sha256, calendar_ordinal, external_digest),
  CHECK (event_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK (end_at_ms > start_at_ms AND end_at_ms - start_at_ms <= 2678400000),
  CHECK (origin_kind = 'local' OR external_digest IS NOT NULL),
  CONSTRAINT calendar_event_origin_fk FOREIGN KEY (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id)
    REFERENCES crm.calendar_import_sources (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id),
  CONSTRAINT calendar_event_key_fk FOREIGN KEY (workspace_id, source_manifest_sha256, events_plan_sha256, identity_key_id)
    REFERENCES crm.calendar_event_import_keys (workspace_id, source_manifest_sha256, events_plan_sha256, identity_key_id),
  CONSTRAINT calendar_event_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, events_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT calendar_event_calendar_fk FOREIGN KEY (workspace_id, source_manifest_sha256, calendar_ordinal, calendar_plan_sha256)
    REFERENCES crm.calendar_settings (workspace_id, source_manifest_sha256, calendar_ordinal, calendar_plan_sha256),
  CONSTRAINT calendar_event_owner_fk FOREIGN KEY (workspace_id, identity_batch_id, owner_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id),
  CONSTRAINT calendar_event_lead_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256)
);

ALTER TABLE crm.calendar_event_import_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_event_import_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_events FORCE ROW LEVEL SECURITY;

CREATE POLICY calendar_event_keys_select ON crm.calendar_event_import_keys FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_event_keys_insert ON crm.calendar_event_import_keys FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_events_select ON crm.calendar_events FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_events_insert ON crm.calendar_events FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.calendar_event_import_keys, crm.calendar_events TO crm_runtime, crm_backup;
GRANT INSERT ON crm.calendar_event_import_keys, crm.calendar_events TO crm_runtime;
