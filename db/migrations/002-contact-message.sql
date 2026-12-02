CREATE TABLE crm.contacts (
  workspace_id text NOT NULL CHECK (workspace_id ~ '^(default|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  id bigint NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE crm.messages (
  workspace_id text NOT NULL,
  id bigint NOT NULL,
  contact_id bigint NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  created_at timestamptz(3) NOT NULL CHECK (pg_catalog.isfinite(created_at)),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id)
);

CREATE INDEX messages_by_contact ON crm.messages (workspace_id, contact_id, created_at, id);

ALTER TABLE crm.contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.messages FORCE ROW LEVEL SECURITY;

CREATE POLICY contacts_by_workspace ON crm.contacts FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

CREATE POLICY messages_by_workspace ON crm.messages FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON crm.contacts, crm.messages TO crm_runtime;
GRANT SELECT ON crm.contacts, crm.messages TO crm_backup;
