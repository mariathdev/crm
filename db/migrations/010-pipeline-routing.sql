ALTER TABLE crm.import_batches ADD CONSTRAINT import_batch_manifest_key
  UNIQUE (workspace_id, batch_id, domain, manifest_sha256);

ALTER TABLE crm.pipeline_catalog_stages ADD CONSTRAINT pipeline_stage_catalog_key
  UNIQUE (workspace_id, pipeline_id, id, batch_id);

CREATE TABLE crm.pipeline_routing_rules (
  workspace_id text NOT NULL,
  id integer NOT NULL CHECK (id BETWEEN 1 AND 100),
  batch_id uuid NOT NULL,
  catalog_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('regras-funil'::text) STORED,
  catalog_domain text GENERATED ALWAYS AS ('catalogo-funis'::text) STORED,
  manifest_sha256 bytea NOT NULL,
  pipeline_id integer NOT NULL,
  stage_id integer NOT NULL,
  priority bigint NOT NULL CHECK (priority BETWEEN 0 AND 9007199254740991),
  enabled boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT pipeline_rules_manifest_fk FOREIGN KEY (workspace_id, batch_id, domain, manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT pipeline_rules_catalog_manifest_fk FOREIGN KEY (workspace_id, catalog_batch_id, catalog_domain, manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT pipeline_rules_stage_catalog_fk FOREIGN KEY (workspace_id, pipeline_id, stage_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog_stages (workspace_id, pipeline_id, id, batch_id)
);

ALTER TABLE crm.pipeline_routing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.pipeline_routing_rules FORCE ROW LEVEL SECURITY;

CREATE POLICY pipeline_routing_rules_select ON crm.pipeline_routing_rules FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY pipeline_routing_rules_insert ON crm.pipeline_routing_rules FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.pipeline_routing_rules TO crm_runtime, crm_backup;
GRANT INSERT ON crm.pipeline_routing_rules TO crm_runtime;
