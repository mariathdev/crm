CREATE TABLE crm.import_batches (
  workspace_id text NOT NULL CHECK (workspace_id ~ '^(default|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  batch_id uuid NOT NULL,
  domain text NOT NULL CHECK (domain ~ '^[a-z][a-z0-9-]{0,47}$'),
  batch_number integer NOT NULL CHECK (batch_number > 0),
  transform_version integer NOT NULL CHECK (transform_version > 0),
  manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(manifest_sha256) = 32),
  record_count integer NOT NULL CHECK (record_count >= 0),
  recorded_at timestamptz(3) NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (workspace_id, batch_id),
  UNIQUE (workspace_id, domain, manifest_sha256, batch_number)
);

ALTER TABLE crm.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.import_batches FORCE ROW LEVEL SECURITY;

CREATE POLICY import_batches_select ON crm.import_batches FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

CREATE POLICY import_batches_insert ON crm.import_batches FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.import_batches TO crm_runtime, crm_backup;
GRANT INSERT (workspace_id, batch_id, domain, batch_number, transform_version, manifest_sha256, record_count)
  ON crm.import_batches TO crm_runtime;
