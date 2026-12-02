CREATE TABLE crm.auth_workspace_creations (
  workspace_id text PRIMARY KEY REFERENCES crm.auth_workspace_catalog(id),
  founder_id text NOT NULL REFERENCES crm.auth_identity(id),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  FOREIGN KEY (workspace_id, founder_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CHECK (workspace_id <> 'default')
);
ALTER TABLE crm.auth_workspace_creations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_workspace_creations FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_workspace_creation_read ON crm.auth_workspace_creations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY auth_workspace_creation_insert ON crm.auth_workspace_creations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND founder_id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.auth_workspace_creations TO crm_runtime, crm_backup;
GRANT INSERT ON crm.auth_workspace_creations TO crm_runtime;
