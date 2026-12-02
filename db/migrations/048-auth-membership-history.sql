CREATE TABLE crm.auth_membership_history (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 2 AND 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 16384),
  PRIMARY KEY (workspace_id, user_id, revision),
  FOREIGN KEY (workspace_id, user_id) REFERENCES crm.auth_workspace_membership(workspace_id, user_id)
);

ALTER TABLE crm.auth_membership_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_membership_history FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_membership_history_read ON crm.auth_membership_history FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    OR user_id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), ''));
CREATE POLICY auth_membership_history_append ON crm.auth_membership_history FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT ON crm.auth_membership_history TO crm_runtime;
GRANT SELECT ON crm.auth_membership_history TO crm_backup;
