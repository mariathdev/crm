ALTER TABLE crm.import_batches ADD CONSTRAINT ai_action_definition_single_record_check
  CHECK (domain <> 'definicoes-acoes-ia' OR record_count = 1);

CREATE TABLE crm.ai_action_definitions (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  ai_action_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('https', 'native')),
  effect text NOT NULL CHECK (effect IN ('read', 'write')),
  historical_enabled boolean NOT NULL,
  confirmation_required boolean NOT NULL,
  target_state text NOT NULL CHECK (target_state IN ('destination_pending', 'calendar_bound_pending', 'calendar_unrecorded',
    'calendar_unverified', 'owner_unverified', 'calendar_access_unverified', 'calendar_write_unverified')),
  actions_paused boolean NOT NULL DEFAULT true CHECK (actions_paused),
  connectors_paused boolean NOT NULL DEFAULT true CHECK (connectors_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('definicoes-acoes-ia'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 25165824),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK ((kind = 'https') = (target_state = 'destination_pending')),
  CHECK (effect <> 'read' OR NOT confirmation_required),
  CHECK (kind <> 'native' OR confirmation_required = (effect = 'write')),
  CHECK (target_state <> 'calendar_write_unverified' OR effect = 'write'),
  CONSTRAINT ai_action_definition_plan_check CHECK (ai_action_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.ai-action-definitions",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT ai_action_definition_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT ai_action_definition_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, ai_action_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.ai_action_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ai_action_definitions FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_action_definition_select ON crm.ai_action_definitions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ai_action_definition_insert ON crm.ai_action_definitions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ai_action_definitions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ai_action_definitions TO crm_runtime;
