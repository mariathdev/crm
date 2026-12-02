CREATE TABLE crm.auth_recovery_requests (
  id uuid PRIMARY KEY,
  subject_digest text NOT NULL CHECK (subject_digest ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'uncertain', 'skipped', 'consumed')),
  created_at bigint NOT NULL CHECK (created_at BETWEEN 1 AND 9007199254740991),
  token_hash text UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at bigint CHECK (expires_at > created_at AND expires_at <= 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 2048),
  CHECK ((token_hash IS NULL) = (expires_at IS NULL)),
  CHECK ((state IN ('queued', 'skipped')) = (token_hash IS NULL))
);

CREATE INDEX auth_recovery_requests_subject ON crm.auth_recovery_requests (subject_digest, created_at DESC);
CREATE INDEX auth_recovery_requests_queued ON crm.auth_recovery_requests (created_at, id)
  WHERE state = 'queued';
CREATE INDEX auth_recovery_requests_cleanup ON crm.auth_recovery_requests (created_at, id)
  WHERE state IN ('sent', 'uncertain', 'skipped', 'consumed');

ALTER TABLE crm.auth_recovery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_recovery_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_recovery_requests_read ON crm.auth_recovery_requests FOR SELECT TO crm_runtime
  USING (crm.holds_demo_writer_lock());
CREATE POLICY auth_recovery_requests_insert ON crm.auth_recovery_requests FOR INSERT TO crm_runtime
  WITH CHECK (crm.holds_demo_writer_lock() AND state = 'queued');
CREATE POLICY auth_recovery_requests_update ON crm.auth_recovery_requests FOR UPDATE TO crm_runtime
  USING (crm.holds_demo_writer_lock() AND state IN ('queued', 'sending', 'sent'))
  WITH CHECK (crm.holds_demo_writer_lock() AND state <> 'queued');
CREATE POLICY auth_recovery_requests_cleanup ON crm.auth_recovery_requests FOR DELETE TO crm_runtime
  USING (crm.holds_demo_writer_lock()
    AND state IN ('sent', 'uncertain', 'skipped', 'consumed')
    AND created_at < (EXTRACT(EPOCH FROM pg_catalog.statement_timestamp()) * 1000)::bigint - 86400000
    AND (expires_at IS NULL OR expires_at <= (EXTRACT(EPOCH FROM pg_catalog.statement_timestamp()) * 1000)::bigint));

GRANT SELECT, INSERT ON crm.auth_recovery_requests TO crm_runtime;
GRANT UPDATE (state, token_hash, expires_at, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.auth_recovery_requests TO crm_runtime;
GRANT SELECT ON crm.auth_recovery_requests TO crm_backup;
GRANT DELETE ON crm.auth_recovery_requests TO crm_runtime;

CREATE POLICY auth_identity_email_recovery ON crm.auth_identity FOR UPDATE TO crm_runtime
  USING (id = 'owner' AND pg_catalog.current_setting('crm.auth_actor', true) = id
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT FROM crm.auth_recovery_requests
      WHERE token_hash = pg_catalog.current_setting('crm.auth_recovery_hash', true)
        AND state = 'sent'
        AND expires_at > (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::bigint))
  WITH CHECK (id = 'owner');
