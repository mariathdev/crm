ALTER TABLE crm.import_batches ADD CONSTRAINT workflow_event_checkpoint_single_record_check
  CHECK (domain <> 'evidencias-automacao' OR record_count = 1);

ALTER TABLE crm.workflow_runs
  ADD COLUMN archive_sha256 text GENERATED ALWAYS AS (pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(
    definition_ordinal::text || '|' || definition_batch_id::text || '|' || definition_envelope_version::text || '|' ||
    definition_key_id || '|' || definition_archive_sha256 || '|' || state || '|' || disposition || '|' ||
    CASE WHEN workers_paused THEN '1|' ELSE '0|' END || CASE WHEN effects_paused THEN '1|' ELSE '0|' END, 'escape')
    || nonce || tag || ciphertext),'hex')) STORED,
  ADD CONSTRAINT workflow_run_archive_coordinate_key UNIQUE (workspace_id, source_manifest_sha256, workflow_plan_sha256,
    identity_batch_id, ordinal, batch_id, envelope_version, key_id, archive_sha256);

CREATE TABLE crm.workflow_event_evidence (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  workflow_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('reservation', 'log')),
  source_ordinal integer NOT NULL CHECK (source_ordinal > 0 AND source_ordinal <= ordinal),
  outcome text NOT NULL,
  run_binding text NOT NULL CHECK (run_binding IN ('archived', 'source_only', 'unlinked')),
  run_ordinal integer,
  run_batch_id uuid,
  run_envelope_version smallint,
  run_key_id text,
  run_archive_sha256 text,
  workers_paused boolean NOT NULL DEFAULT true CHECK (workers_paused),
  inputs_paused boolean NOT NULL DEFAULT true CHECK (inputs_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('evidencias-automacao'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 524288),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  UNIQUE (workspace_id, source_manifest_sha256, kind, source_ordinal),
  CHECK ((kind = 'reservation' AND source_ordinal = ordinal AND outcome IN ('corroborated', 'reserved', 'requires_review'))
    OR (kind = 'log' AND outcome IN ('run_started', 'observed', 'effect_reported', 'effect_uncertain', 'requires_review'))),
  CHECK (kind <> 'reservation' OR (outcome = 'corroborated') = (run_binding <> 'unlinked')),
  CHECK ((run_binding = 'archived' AND pg_catalog.num_nonnulls(run_ordinal, run_batch_id, run_envelope_version, run_key_id, run_archive_sha256) = 5)
    OR (run_binding <> 'archived' AND pg_catalog.num_nonnulls(run_ordinal, run_batch_id, run_envelope_version, run_key_id, run_archive_sha256) = 0)),
  CONSTRAINT workflow_event_plan_check CHECK (
    workflow_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.workflow-definitions",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT workflow_event_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT workflow_event_run_fk FOREIGN KEY (workspace_id, source_manifest_sha256, workflow_plan_sha256, identity_batch_id,
    run_ordinal, run_batch_id, run_envelope_version, run_key_id, run_archive_sha256)
    REFERENCES crm.workflow_runs (workspace_id, source_manifest_sha256, workflow_plan_sha256,
      identity_batch_id, ordinal, batch_id, envelope_version, key_id, archive_sha256),
  CONSTRAINT workflow_event_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, workflow_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.workflow_event_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_event_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY workflow_event_select ON crm.workflow_event_evidence FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_event_insert ON crm.workflow_event_evidence FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.workflow_event_evidence TO crm_runtime, crm_backup;
GRANT INSERT ON crm.workflow_event_evidence TO crm_runtime;
