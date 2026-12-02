CREATE TABLE crm.oauth_authorization_states (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog(id),
  actor_id text NOT NULL,
  permission_revision integer NOT NULL CHECK (permission_revision > 0),
  state_digest text NOT NULL CHECK (state_digest ~ '^[a-f0-9]{64}$'),
  ticket_digest text CHECK (ticket_digest ~ '^[a-f0-9]{64}$'),
  provider text NOT NULL CHECK (provider IN ('google','microsoft','meta')),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at = issued_at + INTERVAL '10 minutes'),
  status text NOT NULL CHECK (status IN ('issued','staged','consumed','cancelled')),
  envelope_version smallint CHECK (envelope_version = 1),
  key_id text CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 12288),
  PRIMARY KEY (workspace_id, state_digest),
  UNIQUE (workspace_id, ticket_digest),
  FOREIGN KEY (workspace_id, actor_id) REFERENCES crm.auth_workspace_membership(workspace_id, user_id),
  CHECK ((status='staged') = (ticket_digest IS NOT NULL)),
  CHECK ((status IN ('issued','staged') AND pg_catalog.num_nonnulls(envelope_version,key_id,nonce,tag,ciphertext)=5)
    OR (status IN ('consumed','cancelled') AND pg_catalog.num_nonnulls(envelope_version,key_id,nonce,tag,ciphertext)=0))
);
CREATE INDEX oauth_authorization_state_expiry ON crm.oauth_authorization_states (workspace_id, expires_at, state_digest);

ALTER TABLE crm.oauth_authorization_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_authorization_states FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_authorization_read ON crm.oauth_authorization_states FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY oauth_authorization_insert ON crm.oauth_authorization_states FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY oauth_authorization_update ON crm.oauth_authorization_states FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.oauth_authorization_states TO crm_runtime, crm_backup;
GRANT INSERT ON crm.oauth_authorization_states TO crm_runtime;
GRANT UPDATE (ticket_digest, status, envelope_version, key_id, nonce, tag, ciphertext) ON crm.oauth_authorization_states TO crm_runtime;

CREATE POLICY oauth_authorization_prune ON crm.oauth_authorization_states FOR DELETE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND expires_at<=statement_timestamp());
GRANT DELETE ON crm.oauth_authorization_states TO crm_runtime;
