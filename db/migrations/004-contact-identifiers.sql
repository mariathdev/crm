CREATE TABLE crm.contact_identifiers (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email', 'phone')),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  digest bytea NOT NULL CHECK (pg_catalog.octet_length(digest) = 32),
  PRIMARY KEY (workspace_id, contact_id, kind, key_id, digest),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX contact_identifiers_by_digest
  ON crm.contact_identifiers (workspace_id, kind, key_id, digest, contact_id);

ALTER TABLE crm.contact_identifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.contact_identifiers FORCE ROW LEVEL SECURITY;

CREATE POLICY contact_identifiers_by_workspace ON crm.contact_identifiers FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT, DELETE ON crm.contact_identifiers TO crm_runtime;
GRANT SELECT ON crm.contact_identifiers TO crm_backup;
