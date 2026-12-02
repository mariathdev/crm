ALTER TABLE crm.import_batches ADD CONSTRAINT workflow_checkpoint_single_record_check
  CHECK (domain NOT IN ('definicoes-automacao', 'execucoes-automacao') OR record_count = 1);

ALTER TABLE crm.workflow_definitions
  ADD COLUMN archive_sha256 text GENERATED ALWAYS AS (pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(
    CASE WHEN historical_enabled THEN '1|' ELSE '0|' END || graph_state || '|' || webhook_binding || '|' ||
    CASE WHEN triggers_paused THEN '1|' ELSE '0|' END || CASE WHEN effects_paused THEN '1|' ELSE '0|' END, 'escape')
    || nonce || tag || ciphertext),'hex')) STORED,
  ADD CONSTRAINT workflow_definition_archive_coordinate_key UNIQUE (workspace_id, source_manifest_sha256, workflow_plan_sha256,
    identity_batch_id, ordinal, batch_id, envelope_version, key_id, archive_sha256);

CREATE TABLE crm.workflow_runs (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  workflow_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  definition_ordinal integer NOT NULL CHECK (definition_ordinal > 0),
  definition_batch_id uuid NOT NULL,
  definition_envelope_version smallint NOT NULL,
  definition_key_id text NOT NULL,
  definition_archive_sha256 text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','processing','waiting_input','waiting_delay','uncertain','completed','cancelled','handed_off','failed')),
  disposition text NOT NULL CHECK (disposition IN ('wait_corroborated','effect_uncertain','closed','requires_review')),
  workers_paused boolean NOT NULL DEFAULT true CHECK (workers_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  domain text GENERATED ALWAYS AS ('execucoes-automacao'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 31457280),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK (disposition <> 'wait_corroborated' OR state IN ('waiting_input','waiting_delay')),
  CHECK (disposition <> 'closed' OR state IN ('completed','cancelled','handed_off','failed')),
  CHECK (state NOT IN ('processing','uncertain') OR disposition='effect_uncertain'),
  CONSTRAINT workflow_run_definition_fk FOREIGN KEY (workspace_id, source_manifest_sha256, workflow_plan_sha256, identity_batch_id,
    definition_ordinal, definition_batch_id, definition_envelope_version, definition_key_id, definition_archive_sha256)
    REFERENCES crm.workflow_definitions (workspace_id, source_manifest_sha256, workflow_plan_sha256,
      identity_batch_id, ordinal, batch_id, envelope_version, key_id, archive_sha256),
  CONSTRAINT workflow_run_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, workflow_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.workflow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY workflow_run_select ON crm.workflow_runs FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_run_insert ON crm.workflow_runs FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.workflow_runs TO crm_runtime, crm_backup;
GRANT INSERT ON crm.workflow_runs TO crm_runtime;
