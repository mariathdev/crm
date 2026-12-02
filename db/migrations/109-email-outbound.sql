CREATE TABLE crm.email_outbound_attempts (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  command_id uuid NOT NULL,
  contact_id bigint NOT NULL CHECK (contact_id > 0),
  account_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('started', 'accepted', 'uncertain')),
  started_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  ended_at timestamptz,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 524288),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, command_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id),
  CHECK ((state = 'started' AND ended_at IS NULL)
    OR (state <> 'started' AND ended_at IS NOT NULL AND ended_at >= started_at))
);

CREATE INDEX email_outbound_history_idx ON crm.email_outbound_attempts (workspace_id, account_id, started_at DESC, id DESC);
CREATE INDEX email_outbound_contact_idx ON crm.email_outbound_attempts (workspace_id, contact_id, started_at DESC, id DESC);
CREATE INDEX email_outbound_inflight_idx ON crm.email_outbound_attempts (workspace_id) WHERE state = 'started';

ALTER TABLE crm.email_outbound_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_outbound_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY email_outbound_attempts_read ON crm.email_outbound_attempts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_outbound_attempts_start ON crm.email_outbound_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state = 'started');
CREATE POLICY email_outbound_attempts_close ON crm.email_outbound_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state = 'started')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state IN ('accepted', 'uncertain'));
GRANT SELECT ON crm.email_outbound_attempts TO crm_runtime, crm_backup;
GRANT INSERT, UPDATE (state, ended_at) ON crm.email_outbound_attempts TO crm_runtime;
