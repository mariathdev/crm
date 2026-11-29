CREATE TABLE crm.inbox_contact_stage_moves (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  pipeline_ordinal integer NOT NULL CHECK (pipeline_ordinal > 0),
  catalog_revision bigint,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4194304),
  PRIMARY KEY (workspace_id, contact_id, revision),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.lead_pipeline_links (workspace_id, contact_id),
  CONSTRAINT inbox_stage_move_catalog_fk FOREIGN KEY (workspace_id, pipeline_ordinal, catalog_revision)
    REFERENCES crm.pipeline_stage_history (workspace_id, pipeline_id, revision)
);
ALTER TABLE crm.inbox_contact_stage_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_stage_moves FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_contact_stage_moves_read ON crm.inbox_contact_stage_moves FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_contact_stage_moves_append ON crm.inbox_contact_stage_moves FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_contact_stage_moves TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_stage_moves TO crm_runtime;
