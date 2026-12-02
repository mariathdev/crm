CREATE TABLE crm.auth_invitations (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog (id),
  id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked')),
  created_at bigint NOT NULL CHECK (created_at BETWEEN 1 AND 9007199254740991),
  expires_at bigint NOT NULL CHECK (expires_at > created_at AND expires_at <= 9007199254740991),
  accepted_by text,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 8192),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, token_hash),
  FOREIGN KEY (workspace_id, accepted_by) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CHECK ((status = 'accepted') = (accepted_by IS NOT NULL))
);

CREATE INDEX auth_invitations_pending ON crm.auth_invitations (workspace_id, expires_at)
  WHERE status = 'pending';
CREATE INDEX auth_invitations_order ON crm.auth_invitations (workspace_id, created_at DESC, id);

ALTER TABLE crm.auth_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_invitations_read ON crm.auth_invitations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
CREATE POLICY auth_invitations_insert ON crm.auth_invitations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND status = 'pending');
CREATE POLICY auth_invitations_update ON crm.auth_invitations FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND status = 'pending')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());

GRANT SELECT, INSERT ON crm.auth_invitations TO crm_runtime;
GRANT UPDATE (token_hash, status, expires_at, accepted_by, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.auth_invitations TO crm_runtime;
GRANT SELECT ON crm.auth_invitations TO crm_backup;
