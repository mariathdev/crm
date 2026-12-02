CREATE TABLE crm.send_intents (
  workspace_id text NOT NULL CHECK (workspace_id ~ '^(default|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind = 'manual-message'),
  command_id uuid NOT NULL,
  available_at timestamptz(3) NOT NULL CHECK (pg_catalog.isfinite(available_at)),
  state text NOT NULL DEFAULT 'pending',
  lease_id uuid,
  lease_expires_at timestamptz CHECK (pg_catalog.isfinite(lease_expires_at)),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 25000),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, kind, command_id),
  CHECK ((state = 'pending' AND lease_id IS NULL AND lease_expires_at IS NULL)
    OR (state IN ('reserved', 'started') AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL))
);

CREATE INDEX send_intents_reservable_by_workspace
  ON crm.send_intents (workspace_id, available_at, id) INCLUDE (lease_expires_at)
  WHERE state IN ('pending', 'reserved');

CREATE TABLE crm.send_attempts (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  intent_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, intent_id),
  FOREIGN KEY (workspace_id, intent_id) REFERENCES crm.send_intents (workspace_id, id)
);

ALTER TABLE crm.send_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.send_intents FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.send_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.send_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY send_intents_by_workspace ON crm.send_intents FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

CREATE POLICY send_attempts_by_workspace ON crm.send_attempts FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.send_intents, crm.send_attempts TO crm_runtime, crm_backup;
GRANT INSERT (workspace_id, id, kind, command_id, available_at, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.send_intents TO crm_runtime;
GRANT UPDATE (state, lease_id, lease_expires_at) ON crm.send_intents TO crm_runtime;
GRANT INSERT (workspace_id, id, intent_id, lease_id) ON crm.send_attempts TO crm_runtime;
