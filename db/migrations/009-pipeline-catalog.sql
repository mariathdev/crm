CREATE TABLE crm.pipeline_catalog (
  workspace_id text NOT NULL,
  id integer NOT NULL CHECK (id > 0),
  batch_id uuid NOT NULL,
  active boolean NOT NULL,
  is_default boolean NOT NULL CHECK (NOT is_default OR active),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, batch_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES crm.import_batches (workspace_id, batch_id)
);

CREATE UNIQUE INDEX one_default_pipeline_per_workspace ON crm.pipeline_catalog (workspace_id) WHERE is_default;

CREATE TABLE crm.pipeline_catalog_stages (
  workspace_id text NOT NULL,
  id integer NOT NULL CHECK (id > 0),
  pipeline_id integer NOT NULL,
  batch_id uuid NOT NULL,
  position bigint NOT NULL CHECK (position BETWEEN 0 AND 9007199254740991),
  outcome text CHECK (outcome IN ('won', 'lost')),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, pipeline_id, position),
  FOREIGN KEY (workspace_id, pipeline_id, batch_id) REFERENCES crm.pipeline_catalog (workspace_id, id, batch_id)
);

ALTER TABLE crm.pipeline_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.pipeline_catalog FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.pipeline_catalog_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.pipeline_catalog_stages FORCE ROW LEVEL SECURITY;

CREATE POLICY pipeline_catalog_select ON crm.pipeline_catalog FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY pipeline_catalog_insert ON crm.pipeline_catalog FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY pipeline_catalog_stages_select ON crm.pipeline_catalog_stages FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY pipeline_catalog_stages_insert ON crm.pipeline_catalog_stages FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.pipeline_catalog, crm.pipeline_catalog_stages TO crm_runtime, crm_backup;
GRANT INSERT ON crm.pipeline_catalog, crm.pipeline_catalog_stages TO crm_runtime;
