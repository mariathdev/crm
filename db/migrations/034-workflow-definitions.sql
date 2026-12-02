CREATE TABLE crm.workflow_definitions (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  workflow_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  historical_enabled boolean NOT NULL,
  graph_state text NOT NULL CHECK (graph_state IN ('draft', 'configured')),
  webhook_binding text NOT NULL CHECK (webhook_binding IN ('not_applicable', 'rotation_required')),
  triggers_paused boolean NOT NULL DEFAULT true CHECK (triggers_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('definicoes-automacao'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 27262976),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK (NOT historical_enabled OR graph_state = 'configured'),
  CONSTRAINT workflow_definition_plan_check CHECK (
    workflow_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.workflow-definitions",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT workflow_definition_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT workflow_definition_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, workflow_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.workflow_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_definitions FORCE ROW LEVEL SECURITY;

CREATE POLICY workflow_definition_select ON crm.workflow_definitions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_definition_insert ON crm.workflow_definitions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.workflow_definitions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.workflow_definitions TO crm_runtime;
