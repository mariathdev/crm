CREATE TABLE crm.auth_workspace_catalog (
  id text PRIMARY KEY CHECK (id ~ '^(default|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 1024)
);

CREATE TABLE crm.auth_identity (
  id text PRIMARY KEY CHECK (id ~ '^(owner|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  login_digest text NOT NULL UNIQUE CHECK (login_digest ~ '^[a-f0-9]{64}$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 4096)
);

CREATE TABLE crm.auth_workspace_membership (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog(id),
  user_id text NOT NULL REFERENCES crm.auth_identity(id),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 8192),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX auth_membership_user ON crm.auth_workspace_membership (user_id, workspace_id);

CREATE TABLE crm.auth_login_attempts (
  rate_key text PRIMARY KEY CHECK (rate_key ~ '^[a-f0-9]{64}$'),
  attempt_count integer NOT NULL CHECK (attempt_count BETWEEN 1 AND 500),
  started_at bigint NOT NULL CHECK (started_at BETWEEN 1 AND 9007199254740991)
);
CREATE INDEX auth_login_attempts_expiry ON crm.auth_login_attempts (started_at);

ALTER TABLE crm.auth_workspace_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_workspace_catalog FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_identity FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_workspace_membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_workspace_membership FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_login_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_workspace_read ON crm.auth_workspace_catalog FOR SELECT TO crm_runtime USING (true);
CREATE POLICY auth_workspace_insert ON crm.auth_workspace_catalog FOR INSERT TO crm_runtime WITH CHECK (true);
CREATE POLICY auth_identity_read ON crm.auth_identity FOR SELECT TO crm_runtime
  USING (id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), '')
    OR login_digest = NULLIF(pg_catalog.current_setting('crm.auth_login', true), ''));
CREATE POLICY auth_identity_insert ON crm.auth_identity FOR INSERT TO crm_runtime
  WITH CHECK (id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), ''));
CREATE POLICY auth_membership_read ON crm.auth_workspace_membership FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    OR user_id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), ''));
CREATE POLICY auth_membership_insert ON crm.auth_workspace_membership FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY auth_membership_update ON crm.auth_workspace_membership FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY auth_login_rate_scope ON crm.auth_login_attempts FOR ALL TO crm_runtime
  USING (rate_key IN (NULLIF(pg_catalog.current_setting('crm.auth_rate_peer', true), ''),
    NULLIF(pg_catalog.current_setting('crm.auth_rate_subject', true), '')))
  WITH CHECK (rate_key IN (NULLIF(pg_catalog.current_setting('crm.auth_rate_peer', true), ''),
    NULLIF(pg_catalog.current_setting('crm.auth_rate_subject', true), '')));

GRANT SELECT, INSERT ON crm.auth_workspace_catalog, crm.auth_identity, crm.auth_workspace_membership TO crm_runtime;
GRANT UPDATE (envelope_version, key_id, nonce, tag, ciphertext) ON crm.auth_workspace_membership TO crm_runtime;
GRANT SELECT ON crm.auth_workspace_catalog, crm.auth_identity, crm.auth_workspace_membership TO crm_backup;
GRANT SELECT, INSERT, UPDATE, DELETE ON crm.auth_login_attempts TO crm_runtime;

CREATE POLICY auth_identity_inventory ON crm.auth_identity FOR SELECT TO crm_migrator USING (true);
CREATE FUNCTION crm.auth_identity_count() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog
AS $$ SELECT count(*) FROM crm.auth_identity $$;
REVOKE ALL ON FUNCTION crm.auth_identity_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.auth_identity_count() TO crm_runtime;

CREATE POLICY auth_session_maintenance ON crm.auth_sessions FOR ALL TO crm_migrator
  USING (expires_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint);
CREATE POLICY auth_login_attempt_maintenance ON crm.auth_login_attempts FOR ALL TO crm_migrator
  USING (started_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint - 900000);
CREATE FUNCTION crm.purge_expired_auth_state() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog
AS $$
  DELETE FROM crm.auth_sessions WHERE token_hash IN (
    SELECT token_hash FROM crm.auth_sessions
    WHERE expires_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint
    ORDER BY expires_at, token_hash LIMIT 1000 FOR UPDATE SKIP LOCKED
  );
  DELETE FROM crm.auth_login_attempts WHERE rate_key IN (
    SELECT rate_key FROM crm.auth_login_attempts
    WHERE started_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint - 900000
    ORDER BY started_at, rate_key LIMIT 1000 FOR UPDATE SKIP LOCKED
  )
$$;
REVOKE ALL ON FUNCTION crm.purge_expired_auth_state() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.purge_expired_auth_state() TO crm_runtime;
