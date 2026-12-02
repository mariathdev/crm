ALTER TABLE crm.meeting_transcript_records ADD COLUMN author_absent boolean GENERATED ALWAYS AS (author_user_id IS NULL) STORED;
ALTER TABLE crm.meeting_transcript_records ADD CONSTRAINT meeting_transcript_receipt_session_key
  UNIQUE (workspace_id, source_manifest_sha256, record_type, record_ordinal, event_ordinal, original_status, author_absent);
ALTER TABLE crm.meeting_transcript_records ADD CONSTRAINT meeting_transcript_receipt_chunk_key
  UNIQUE (workspace_id, source_manifest_sha256, record_type, record_ordinal, session_ordinal, sequence);

CREATE TABLE crm.meeting_transcript_receipts (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  events_plan_sha256 bytea NOT NULL,
  transcript_plan_sha256 bytea NOT NULL,
  receipt_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  receipt_ordinal bigint NOT NULL CHECK (receipt_ordinal > 0),
  receipt_key_digest bytea NOT NULL CHECK (pg_catalog.octet_length(receipt_key_digest) = 32),
  state text NOT NULL CHECK (state IN ('matched', 'requires_reconciliation')),
  session_ordinal bigint,
  event_ordinal bigint,
  chunk_ordinal bigint,
  session_type text GENERATED ALWAYS AS ('session'::text) STORED,
  session_status text GENERATED ALWAYS AS ('complete'::text) STORED,
  session_author_absent boolean GENERATED ALWAYS AS (true) STORED,
  chunk_type text GENERATED ALWAYS AS ('chunk'::text) STORED,
  chunk_sequence integer GENERATED ALWAYS AS (0) STORED,
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  domain text GENERATED ALWAYS AS ('recibos-transcricao'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, receipt_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT meeting_receipt_key_unique UNIQUE (workspace_id, source_manifest_sha256, receipt_key_digest),
  CONSTRAINT meeting_receipt_session_unique UNIQUE (workspace_id, source_manifest_sha256, session_ordinal),
  CHECK (receipt_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK ((state = 'matched' AND session_ordinal IS NOT NULL AND event_ordinal IS NOT NULL AND chunk_ordinal IS NOT NULL)
    OR (state = 'requires_reconciliation' AND session_ordinal IS NULL AND event_ordinal IS NULL AND chunk_ordinal IS NULL)),
  CHECK (receipt_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.meeting-transcript-receipts",1,"' || pg_catalog.encode(transcript_plan_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT meeting_receipt_source_fk FOREIGN KEY
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id)
    REFERENCES crm.meeting_transcript_import_sources
    (workspace_id, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id),
  CONSTRAINT meeting_receipt_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, receipt_plan_sha256, batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT meeting_receipt_session_fk FOREIGN KEY (workspace_id, source_manifest_sha256, session_type, session_ordinal, event_ordinal,
    session_status, session_author_absent) REFERENCES crm.meeting_transcript_records
    (workspace_id, source_manifest_sha256, record_type, record_ordinal, event_ordinal, original_status, author_absent),
  CONSTRAINT meeting_receipt_chunk_fk FOREIGN KEY (workspace_id, source_manifest_sha256, chunk_type, chunk_ordinal, session_ordinal, chunk_sequence)
    REFERENCES crm.meeting_transcript_records (workspace_id, source_manifest_sha256, record_type, record_ordinal, session_ordinal, sequence)
);

ALTER TABLE crm.meeting_transcript_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.meeting_transcript_receipts FORCE ROW LEVEL SECURITY;

CREATE POLICY meeting_transcript_receipts_select ON crm.meeting_transcript_receipts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY meeting_transcript_receipts_insert ON crm.meeting_transcript_receipts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.meeting_transcript_receipts TO crm_runtime, crm_backup;
GRANT INSERT ON crm.meeting_transcript_receipts TO crm_runtime;
