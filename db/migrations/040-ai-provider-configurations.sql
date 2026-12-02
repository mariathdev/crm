ALTER TABLE crm.import_batches ADD CONSTRAINT ai_provider_configuration_single_record_check
  CHECK (domain <> 'configuracoes-provedores-ia' OR record_count = 1);

CREATE TABLE crm.ai_provider_configurations (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  ai_provider_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 3),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('stored', 'disabled')),
  provenance text NOT NULL,
  review_required boolean NOT NULL,
  providers_paused boolean NOT NULL DEFAULT true CHECK (providers_paused),
  generation_paused boolean NOT NULL DEFAULT true CHECK (generation_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('configuracoes-provedores-ia'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 65536),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK ((state = 'stored' AND provenance = 'vault_unbound' AND review_required)
    OR (state = 'disabled' AND provenance = 'recorded_disable')),
  CONSTRAINT ai_provider_configuration_plan_check CHECK (ai_provider_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.ai-provider-configurations",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT ai_provider_configuration_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT ai_provider_configuration_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, ai_provider_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.ai_provider_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ai_provider_configurations FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_provider_configuration_select ON crm.ai_provider_configurations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ai_provider_configuration_insert ON crm.ai_provider_configurations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ai_provider_configurations TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ai_provider_configurations TO crm_runtime;
