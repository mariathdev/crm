CREATE TABLE crm.workflow_definition_directory (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256)=32),
  ordinal integer NOT NULL CHECK (ordinal>0),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 65536),
  PRIMARY KEY (workspace_id,source_manifest_sha256,ordinal),
  CONSTRAINT workflow_definition_directory_parent_fk FOREIGN KEY (workspace_id,source_manifest_sha256,ordinal)
    REFERENCES crm.workflow_definitions (workspace_id,source_manifest_sha256,ordinal)
);
ALTER TABLE crm.workflow_definition_directory ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_definition_directory FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_definition_directory_select ON crm.workflow_definition_directory FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY workflow_definition_directory_insert ON crm.workflow_definition_directory FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.workflow_definition_directory TO crm_runtime,crm_backup;
GRANT INSERT ON crm.workflow_definition_directory TO crm_runtime;
