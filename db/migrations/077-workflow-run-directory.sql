ALTER TABLE crm.workflow_runs ADD CONSTRAINT workflow_run_directory_source_key
  UNIQUE (workspace_id, source_manifest_sha256, ordinal, envelope_version, key_id, archive_sha256);

CREATE TABLE crm.workflow_run_directory (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  ordinal integer NOT NULL CHECK (ordinal > 0),
  run_envelope_version smallint NOT NULL,
  run_key_id text NOT NULL,
  run_archive_sha256 text NOT NULL CHECK (run_archive_sha256 ~ '^[0-9a-f]{64}$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 2048),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  CONSTRAINT workflow_run_directory_parent_fk
    FOREIGN KEY (workspace_id, source_manifest_sha256, ordinal, run_envelope_version, run_key_id, run_archive_sha256)
    REFERENCES crm.workflow_runs (workspace_id, source_manifest_sha256, ordinal, envelope_version, key_id, archive_sha256)
);

CREATE INDEX workflow_run_definition_pagination_idx
  ON crm.workflow_runs (workspace_id, source_manifest_sha256, definition_ordinal, ordinal);

ALTER TABLE crm.workflow_run_directory ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_run_directory FORCE ROW LEVEL SECURITY;

CREATE POLICY workflow_run_directory_select ON crm.workflow_run_directory FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_run_directory_insert ON crm.workflow_run_directory FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.workflow_run_directory TO crm_runtime, crm_backup;
GRANT INSERT ON crm.workflow_run_directory TO crm_runtime;
