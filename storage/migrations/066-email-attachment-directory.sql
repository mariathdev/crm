CREATE TABLE crm.email_attachment_directory (
  workspace_id text NOT NULL,
  attachment_batch_id uuid NOT NULL,
  lookup_key_id text NOT NULL CHECK (lookup_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  lookup_digest bytea NOT NULL CHECK (pg_catalog.octet_length(lookup_digest) = 32),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id, attachment_batch_id),
  FOREIGN KEY (workspace_id, attachment_batch_id) REFERENCES crm.email_attachments (workspace_id, batch_id)
);
CREATE INDEX email_attachment_directory_lookup ON crm.email_attachment_directory (workspace_id, lookup_key_id, lookup_digest);
ALTER TABLE crm.email_attachment_directory ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_attachment_directory FORCE ROW LEVEL SECURITY;
CREATE POLICY email_attachment_directory_select ON crm.email_attachment_directory FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_attachment_directory_insert ON crm.email_attachment_directory FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
GRANT SELECT ON crm.email_attachment_directory TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_attachment_directory TO crm_runtime;
