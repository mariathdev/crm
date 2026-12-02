ALTER TABLE crm.oauth_authorization_states
  ADD COLUMN journal_required boolean NOT NULL DEFAULT false,
  ADD COLUMN exchange_id uuid,
  ADD CONSTRAINT oauth_state_exchange_only_consumed CHECK (exchange_id IS NULL OR status='consumed'),
  ADD CONSTRAINT oauth_state_exchange_required CHECK (NOT journal_required OR status<>'consumed' OR exchange_id IS NOT NULL),
  ADD CONSTRAINT oauth_state_exchange_coordinates UNIQUE (workspace_id, exchange_id, state_digest, actor_id, provider);
ALTER TABLE crm.oauth_authorization_states ALTER COLUMN journal_required SET DEFAULT true;
ALTER POLICY oauth_authorization_prune ON crm.oauth_authorization_states
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND expires_at<=statement_timestamp() AND exchange_id IS NULL);
ALTER POLICY oauth_authorization_insert ON crm.oauth_authorization_states
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND journal_required AND status='issued');
ALTER POLICY oauth_authorization_update ON crm.oauth_authorization_states
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND (status<>'consumed' OR exchange_id IS NOT NULL));
GRANT UPDATE (exchange_id) ON crm.oauth_authorization_states TO crm_runtime;
DROP INDEX crm.oauth_authorization_state_expiry;
CREATE INDEX oauth_authorization_state_expiry ON crm.oauth_authorization_states (workspace_id, expires_at, state_digest)
  WHERE exchange_id IS NULL;

CREATE TABLE crm.oauth_exchange_attempts (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  state_digest text NOT NULL CHECK (state_digest ~ '^[a-f0-9]{64}$'),
  actor_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google','microsoft','meta')),
  status text NOT NULL CHECK (status IN ('started','confirmed','uncertain','cancelled')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 4096),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, state_digest),
  CONSTRAINT oauth_exchange_state_coordinates UNIQUE (workspace_id, id, state_digest, actor_id, provider),
  CONSTRAINT oauth_exchange_state_fk FOREIGN KEY (workspace_id, id, state_digest, actor_id, provider)
    REFERENCES crm.oauth_authorization_states (workspace_id, exchange_id, state_digest, actor_id, provider) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_id, actor_id) REFERENCES crm.auth_workspace_membership(workspace_id, user_id),
  CHECK ((status='started') = (ended_at IS NULL)),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
ALTER TABLE crm.oauth_authorization_states ADD CONSTRAINT oauth_state_required_exchange_fk
  FOREIGN KEY (workspace_id, exchange_id, state_digest, actor_id, provider)
  REFERENCES crm.oauth_exchange_attempts (workspace_id, id, state_digest, actor_id, provider) DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX oauth_exchange_started ON crm.oauth_exchange_attempts (workspace_id, started_at, id) WHERE status='started';

ALTER TABLE crm.oauth_exchange_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_exchange_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_exchange_read ON crm.oauth_exchange_attempts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY oauth_exchange_insert ON crm.oauth_exchange_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock() AND status='started');
CREATE POLICY oauth_exchange_update ON crm.oauth_exchange_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock() AND status='started')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock() AND status<>'started');
GRANT SELECT ON crm.oauth_exchange_attempts TO crm_runtime, crm_backup;
GRANT INSERT ON crm.oauth_exchange_attempts TO crm_runtime;
GRANT UPDATE (status, ended_at, envelope_version, key_id, nonce, tag, ciphertext) ON crm.oauth_exchange_attempts TO crm_runtime;
