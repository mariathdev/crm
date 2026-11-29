ALTER TABLE crm.calendar_events ADD CONSTRAINT calendar_event_meeting_reference_key
  UNIQUE (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal);
ALTER TABLE crm.calendar_events ADD CONSTRAINT calendar_event_meeting_contact_key
  UNIQUE (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal, contact_id);

CREATE TABLE crm.meeting_transcript_import_sources (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  events_plan_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(events_plan_sha256) = 32),
  transcript_plan_sha256 bytea NOT NULL,
  calendar_batch_size integer NOT NULL CHECK (calendar_batch_size BETWEEN 1 AND 100),
  calendar_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 16),
  identity_batch_id uuid NOT NULL,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  identity_key_id text NOT NULL CHECK (identity_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  UNIQUE (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id),
  CHECK (transcript_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.meeting-transcripts",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '","'
    || pg_catalog.encode(events_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))),
  CONSTRAINT meeting_transcript_calendar_plan_check CHECK (calendar_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.calendars",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '",' || calendar_batch_size::text || ']', 'UTF8'))),
  CONSTRAINT meeting_transcript_event_plan_check CHECK (events_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.calendar-events",1,"' || pg_catalog.encode(calendar_plan_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT meeting_transcript_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

CREATE TABLE crm.meeting_transcript_records (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  events_plan_sha256 bytea NOT NULL,
  transcript_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL,
  record_type text NOT NULL CHECK (record_type IN ('session', 'chunk')),
  record_ordinal bigint NOT NULL CHECK (record_ordinal > 0),
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  domain text GENERATED ALWAYS AS (
    CASE record_type WHEN 'session' THEN 'sessoes-transcricao' ELSE 'trechos-transcricao' END
  ) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  session_id_digest bytea CHECK (pg_catalog.octet_length(session_id_digest) = 32),
  session_key_digest bytea CHECK (pg_catalog.octet_length(session_key_digest) = 32),
  event_ordinal bigint,
  author_user_id text,
  contact_id bigint,
  original_status text CHECK (original_status IN ('recording', 'complete', 'failed', 'unknown')),
  session_record_type text GENERATED ALWAYS AS ('session'::text) STORED,
  session_ordinal bigint,
  sequence integer CHECK (sequence BETWEEN 0 AND 5000),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, record_type, record_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT meeting_transcript_session_id_key UNIQUE (workspace_id, source_manifest_sha256, session_id_digest),
  CONSTRAINT meeting_transcript_session_key UNIQUE (workspace_id, source_manifest_sha256, session_key_digest),
  CONSTRAINT meeting_transcript_sequence_key UNIQUE (workspace_id, source_manifest_sha256, session_ordinal, sequence),
  CHECK (record_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK (contact_id IS NULL OR event_ordinal IS NOT NULL),
  CHECK (
    (record_type = 'session' AND session_id_digest IS NOT NULL AND original_status IS NOT NULL AND session_ordinal IS NULL AND sequence IS NULL)
    OR (record_type = 'chunk' AND session_id_digest IS NULL AND session_key_digest IS NULL AND event_ordinal IS NULL
      AND author_user_id IS NULL AND contact_id IS NULL AND original_status IS NULL)
  ),
  CONSTRAINT meeting_transcript_source_fk FOREIGN KEY
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id)
    REFERENCES crm.meeting_transcript_import_sources
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id),
  CONSTRAINT meeting_transcript_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, transcript_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT meeting_transcript_event_fk FOREIGN KEY (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal)
    REFERENCES crm.calendar_events (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal),
  CONSTRAINT meeting_transcript_event_contact_fk FOREIGN KEY (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal, contact_id)
    REFERENCES crm.calendar_events (workspace_id, source_manifest_sha256, events_plan_sha256, event_ordinal, contact_id),
  CONSTRAINT meeting_transcript_author_fk FOREIGN KEY (workspace_id, identity_batch_id, author_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id),
  CONSTRAINT meeting_transcript_contact_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256),
  CONSTRAINT meeting_transcript_session_fk FOREIGN KEY (workspace_id, source_manifest_sha256, session_record_type, session_ordinal)
    REFERENCES crm.meeting_transcript_records (workspace_id, source_manifest_sha256, record_type, record_ordinal)
    DEFERRABLE INITIALLY IMMEDIATE
);

ALTER TABLE crm.meeting_transcript_import_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.meeting_transcript_import_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.meeting_transcript_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.meeting_transcript_records FORCE ROW LEVEL SECURITY;

CREATE POLICY meeting_transcript_sources_select ON crm.meeting_transcript_import_sources FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY meeting_transcript_sources_insert ON crm.meeting_transcript_import_sources FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY meeting_transcript_records_select ON crm.meeting_transcript_records FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY meeting_transcript_records_insert ON crm.meeting_transcript_records FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.meeting_transcript_import_sources, crm.meeting_transcript_records TO crm_runtime, crm_backup;
GRANT INSERT ON crm.meeting_transcript_import_sources, crm.meeting_transcript_records TO crm_runtime;
