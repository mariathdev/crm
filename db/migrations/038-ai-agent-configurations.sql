ALTER TABLE crm.import_batches ADD CONSTRAINT ai_agent_configuration_single_record_check
  CHECK (domain <> 'configuracoes-agentes-ia' OR record_count = 1);

CREATE TABLE crm.ai_agent_configurations (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  ai_agent_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('agent', 'legacy')),
  source_ordinal integer NOT NULL CHECK (source_ordinal > 0 AND source_ordinal <= ordinal),
  state text NOT NULL CHECK (state IN ('enabled', 'disabled', 'unrecorded')),
  default_state text NOT NULL CHECK (default_state IN ('not_selected', 'selected', 'recorded_disabled', 'ambiguous', 'unverified', 'unrecorded')),
  provider_state text NOT NULL CHECK (provider_state IN ('protected_unverified', 'requires_review', 'disabled', 'environment_unverified', 'unconfigured', 'unverified')),
  legacy_state text NOT NULL CHECK (legacy_state IN ('not_applicable', 'legacy_only', 'migration_recorded', 'requires_review')),
  resources_pending boolean NOT NULL,
  generation_paused boolean NOT NULL DEFAULT true CHECK (generation_paused),
  actions_paused boolean NOT NULL DEFAULT true CHECK (actions_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('configuracoes-agentes-ia'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 262144),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  UNIQUE (workspace_id, source_manifest_sha256, kind, source_ordinal),
  CHECK ((kind = 'agent' AND source_ordinal = ordinal AND state <> 'unrecorded' AND default_state <> 'unrecorded' AND legacy_state = 'not_applicable')
    OR (kind = 'legacy' AND default_state = 'unrecorded' AND legacy_state <> 'not_applicable')),
  CHECK (default_state <> 'selected' OR state = 'enabled'),
  CHECK (default_state <> 'recorded_disabled' OR state = 'disabled'),
  CONSTRAINT ai_agent_configuration_plan_check CHECK (ai_agent_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.ai-agent-configurations",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT ai_agent_configuration_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT ai_agent_configuration_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, ai_agent_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

CREATE UNIQUE INDEX ai_agent_configuration_default ON crm.ai_agent_configurations (workspace_id, source_manifest_sha256)
  WHERE default_state = 'selected';

ALTER TABLE crm.ai_agent_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ai_agent_configurations FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_agent_configuration_select ON crm.ai_agent_configurations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ai_agent_configuration_insert ON crm.ai_agent_configurations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ai_agent_configurations TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ai_agent_configurations TO crm_runtime;
