ALTER TABLE crm.oauth_exchange_attempts ADD COLUMN grant_id uuid,
  ADD CONSTRAINT oauth_exchange_grant_coordinates UNIQUE (workspace_id, id, actor_id, provider, status, grant_id),
  ADD CONSTRAINT oauth_exchange_grant_confirmed CHECK (grant_id IS NULL OR status='confirmed');
GRANT UPDATE (grant_id) ON crm.oauth_exchange_attempts TO crm_runtime;

CREATE TABLE crm.oauth_validation_grants (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  actor_id text NOT NULL,
  provider text NOT NULL CHECK (provider='google'),
  exchange_id uuid NOT NULL,
  confirmation text GENERATED ALWAYS AS ('confirmed'::text) STORED,
  state text NOT NULL CHECK (state IN ('authorized','reauthorization_required')),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > granted_at AND expires_at <= granted_at + INTERVAL '15 minutes'),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 8192),
  material_version smallint CHECK (material_version=1),
  material_key_id text CHECK (material_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  material_nonce bytea CHECK (pg_catalog.octet_length(material_nonce)=12),
  material_tag bytea CHECK (pg_catalog.octet_length(material_tag)=16),
  material_ciphertext bytea CHECK (pg_catalog.octet_length(material_ciphertext) BETWEEN 1 AND 1024),
  material_digest text GENERATED ALWAYS AS (pg_catalog.encode(pg_catalog.sha256(material_nonce||material_tag||material_ciphertext),'hex')) STORED,
  CONSTRAINT oauth_validation_grant_material CHECK (
    (state='authorized' AND pg_catalog.num_nonnulls(material_version,material_key_id,material_nonce,material_tag,material_ciphertext)=5)
    OR (state='reauthorization_required' AND pg_catalog.num_nonnulls(material_version,material_key_id,material_nonce,material_tag,material_ciphertext)=0)
  ),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,exchange_id),
  CONSTRAINT oauth_grant_exchange_coordinates UNIQUE (workspace_id, exchange_id, actor_id, provider, confirmation, id),
  CONSTRAINT oauth_grant_confirmed_exchange_fk FOREIGN KEY (workspace_id, exchange_id, actor_id, provider, confirmation, id)
    REFERENCES crm.oauth_exchange_attempts (workspace_id, id, actor_id, provider, status, grant_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE crm.oauth_exchange_attempts ADD CONSTRAINT oauth_exchange_required_grant_fk
  FOREIGN KEY (workspace_id, id, actor_id, provider, status, grant_id)
  REFERENCES crm.oauth_validation_grants (workspace_id, exchange_id, actor_id, provider, confirmation, id) DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX oauth_grants_by_owner ON crm.oauth_validation_grants (workspace_id, actor_id, granted_at DESC, id DESC);
CREATE INDEX oauth_grants_by_expiry ON crm.oauth_validation_grants (workspace_id, expires_at, id) WHERE state='authorized';

ALTER TABLE crm.oauth_validation_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.oauth_validation_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_validation_grants_read ON crm.oauth_validation_grants FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY oauth_validation_grants_insert ON crm.oauth_validation_grants FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND state='authorized');
CREATE POLICY oauth_validation_grants_pause ON crm.oauth_validation_grants FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND state='authorized')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND state='reauthorization_required');
GRANT SELECT ON crm.oauth_validation_grants TO crm_runtime, crm_backup;
GRANT INSERT ON crm.oauth_validation_grants TO crm_runtime;
GRANT UPDATE (state, envelope_version, key_id, nonce, tag, ciphertext, material_version, material_key_id,
  material_nonce, material_tag, material_ciphertext) ON crm.oauth_validation_grants TO crm_runtime;
