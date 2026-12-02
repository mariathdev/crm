ALTER TABLE crm.meeting_transcript_records ADD CONSTRAINT meeting_transcript_request_session_key
  UNIQUE (workspace_id, source_manifest_sha256, record_type, record_ordinal, event_ordinal);

CREATE TABLE crm.meeting_transcript_requests (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  events_plan_sha256 bytea NOT NULL,
  transcript_plan_sha256 bytea NOT NULL,
  request_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  request_ordinal bigint NOT NULL CHECK (request_ordinal > 0),
  request_digest bytea NOT NULL CHECK (pg_catalog.octet_length(request_digest) = 32),
  source_kind text NOT NULL CHECK (source_kind IN ('operations_marker', 'collection_attested')),
  original_status text NOT NULL CHECK (original_status IN ('processing', 'interrupted', 'complete', 'failed', 'unknown')),
  outcome text NOT NULL CHECK (outcome IN ('archived', 'confirmed_empty', 'confirmed_unarchived', 'interrupted', 'failed', 'requires_reconciliation')),
  sequence integer CHECK (sequence BETWEEN 0 AND 10000),
  session_ordinal bigint,
  event_ordinal bigint,
  chunk_ordinal bigint,
  session_type text GENERATED ALWAYS AS ('session'::text) STORED,
  chunk_type text GENERATED ALWAYS AS ('chunk'::text) STORED,
  retry_paused boolean NOT NULL DEFAULT true CHECK (retry_paused),
  domain text GENERATED ALWAYS AS ('solicitacoes-transcricao'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, request_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT meeting_request_identity_unique UNIQUE (workspace_id, source_manifest_sha256, request_digest),
  CONSTRAINT meeting_request_sequence_unique UNIQUE (workspace_id, source_manifest_sha256, session_ordinal, sequence),
  CHECK (request_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CONSTRAINT meeting_request_collection_check CHECK (source_kind = 'operations_marker' OR outcome = 'requires_reconciliation'),
  CONSTRAINT meeting_request_links_check CHECK (
    (outcome = 'requires_reconciliation' AND session_ordinal IS NULL AND event_ordinal IS NULL AND chunk_ordinal IS NULL)
    OR (outcome <> 'requires_reconciliation' AND session_ordinal IS NOT NULL AND event_ordinal IS NOT NULL
      AND sequence IS NOT NULL AND (outcome = 'archived') = (chunk_ordinal IS NOT NULL))),
  CONSTRAINT meeting_request_status_check CHECK (
    outcome = 'requires_reconciliation'
    OR (outcome IN ('archived', 'confirmed_empty', 'confirmed_unarchived') AND original_status = 'complete')
    OR (outcome = 'interrupted' AND original_status IN ('processing', 'interrupted'))
    OR (outcome = 'failed' AND original_status = 'failed')),
  CHECK (request_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.meeting-transcript-requests",1,"' || pg_catalog.encode(transcript_plan_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT meeting_request_source_fk FOREIGN KEY
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id)
    REFERENCES crm.meeting_transcript_import_sources
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id),
  CONSTRAINT meeting_request_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, request_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT meeting_request_session_fk FOREIGN KEY (workspace_id, source_manifest_sha256, session_type, session_ordinal, event_ordinal)
    REFERENCES crm.meeting_transcript_records (workspace_id, source_manifest_sha256, record_type, record_ordinal, event_ordinal),
  CONSTRAINT meeting_request_chunk_fk FOREIGN KEY (workspace_id, source_manifest_sha256, chunk_type, chunk_ordinal, session_ordinal, sequence)
    REFERENCES crm.meeting_transcript_records (workspace_id, source_manifest_sha256, record_type, record_ordinal, session_ordinal, sequence)
);

ALTER TABLE crm.meeting_transcript_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.meeting_transcript_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY meeting_transcript_requests_select ON crm.meeting_transcript_requests FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY meeting_transcript_requests_insert ON crm.meeting_transcript_requests FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.meeting_transcript_requests TO crm_runtime, crm_backup;
GRANT INSERT ON crm.meeting_transcript_requests TO crm_runtime;
