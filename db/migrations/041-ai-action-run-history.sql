ALTER TABLE crm.import_batches ADD CONSTRAINT ai_action_run_history_single_record_check
  CHECK (domain <> 'execucoes-acoes-ia' OR record_count = 1);

CREATE TABLE crm.ai_action_run_history (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  ai_action_run_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('succeeded', 'failed', 'processing', 'uncertain', 'confirmation_required', 'cancelled')),
  definition_state text NOT NULL CHECK (definition_state IN ('definition_ambiguous', 'definition_missing', 'definition_time_unverified',
    'definition_updated_after_run', 'definition_revision_unrecorded')),
  envelope_binding text NOT NULL CHECK (envelope_binding = 'workspace_only'),
  actions_paused boolean NOT NULL DEFAULT true CHECK (actions_paused),
  workers_paused boolean NOT NULL DEFAULT true CHECK (workers_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('execucoes-acoes-ia'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 24576),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CONSTRAINT ai_action_run_history_plan_check CHECK (ai_action_run_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.ai-action-runs",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT ai_action_run_history_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT ai_action_run_history_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, ai_action_run_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.ai_action_run_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ai_action_run_history FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_action_run_history_select ON crm.ai_action_run_history FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ai_action_run_history_insert ON crm.ai_action_run_history FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ai_action_run_history TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ai_action_run_history TO crm_runtime;
