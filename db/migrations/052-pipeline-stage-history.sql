CREATE TABLE crm.pipeline_stage_history (
  workspace_id text NOT NULL,
  pipeline_id integer NOT NULL,
  batch_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 65536),
  PRIMARY KEY (workspace_id, pipeline_id, revision),
  FOREIGN KEY (workspace_id, pipeline_id, batch_id) REFERENCES crm.pipeline_catalog (workspace_id, id, batch_id)
);

ALTER TABLE crm.pipeline_stage_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.pipeline_stage_history FORCE ROW LEVEL SECURITY;
CREATE POLICY pipeline_stage_history_read ON crm.pipeline_stage_history FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY pipeline_stage_history_append ON crm.pipeline_stage_history FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.pipeline_stage_history TO crm_runtime, crm_backup;
GRANT INSERT ON crm.pipeline_stage_history TO crm_runtime;
