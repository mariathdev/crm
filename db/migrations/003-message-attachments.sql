CREATE TABLE crm.message_attachments (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  message_id bigint NOT NULL,
  object_version uuid NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  object_digest bytea NOT NULL CHECK (pg_catalog.octet_length(object_digest) = 32),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, object_version),
  FOREIGN KEY (workspace_id, message_id) REFERENCES crm.messages (workspace_id, id)
);

CREATE INDEX message_attachments_by_message ON crm.message_attachments (workspace_id, message_id);

ALTER TABLE crm.message_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.message_attachments FORCE ROW LEVEL SECURITY;

CREATE POLICY message_attachments_by_workspace ON crm.message_attachments FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT ON crm.message_attachments TO crm_runtime;
GRANT SELECT ON crm.message_attachments TO crm_backup;
