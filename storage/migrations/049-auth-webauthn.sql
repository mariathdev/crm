CREATE TABLE crm.auth_webauthn_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  origin text NOT NULL CHECK (origin ~ '^https://[a-z0-9.-]+\.test(:[0-9]+)?$')
);

CREATE TABLE crm.auth_webauthn_credentials (
  credential_hash text PRIMARY KEY CHECK (credential_hash ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES crm.auth_identity(id),
  sign_count bigint NOT NULL CHECK (sign_count BETWEEN 0 AND 4294967295),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 8192)
);
CREATE INDEX auth_webauthn_credential_user ON crm.auth_webauthn_credentials (user_id);
CREATE FUNCTION crm.auth_webauthn_counter_forward() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog
AS $$
BEGIN
  IF NEW.sign_count < OLD.sign_count THEN
    RAISE EXCEPTION 'O contador WebAuthn não pode retroceder.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER auth_webauthn_counter_forward BEFORE UPDATE OF sign_count ON crm.auth_webauthn_credentials
  FOR EACH ROW EXECUTE FUNCTION crm.auth_webauthn_counter_forward();

CREATE TABLE crm.auth_webauthn_challenges (
  cookie_hash text PRIMARY KEY CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  id uuid NOT NULL UNIQUE,
  expires_at bigint NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 8192)
);
CREATE INDEX auth_webauthn_challenge_expiry ON crm.auth_webauthn_challenges (expires_at);

CREATE TABLE crm.auth_webauthn_audit (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog(id),
  id uuid NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 4096),
  PRIMARY KEY (workspace_id, id)
);

ALTER TABLE crm.auth_webauthn_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_webauthn_audit FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_webauthn_policy_read ON crm.auth_webauthn_policy FOR SELECT TO crm_runtime USING (true);
CREATE POLICY auth_webauthn_policy_insert ON crm.auth_webauthn_policy FOR INSERT TO crm_runtime WITH CHECK (true);
CREATE POLICY auth_webauthn_credential_actor ON crm.auth_webauthn_credentials FOR ALL TO crm_runtime
  USING (user_id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), ''))
  WITH CHECK (user_id = NULLIF(pg_catalog.current_setting('crm.auth_actor', true), ''));
CREATE POLICY auth_webauthn_challenge_browser ON crm.auth_webauthn_challenges FOR ALL TO crm_runtime
  USING (cookie_hash = NULLIF(pg_catalog.current_setting('crm.webauthn_cookie', true), ''))
  WITH CHECK (cookie_hash = NULLIF(pg_catalog.current_setting('crm.webauthn_cookie', true), ''));
CREATE POLICY auth_webauthn_audit_read ON crm.auth_webauthn_audit FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY auth_webauthn_audit_append ON crm.auth_webauthn_audit FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT ON crm.auth_webauthn_policy, crm.auth_webauthn_audit TO crm_runtime;
GRANT SELECT, INSERT ON crm.auth_webauthn_credentials TO crm_runtime;
GRANT UPDATE (envelope_version, key_id, nonce, tag, ciphertext, sign_count) ON crm.auth_webauthn_credentials TO crm_runtime;
GRANT SELECT, INSERT, DELETE ON crm.auth_webauthn_challenges TO crm_runtime;
GRANT SELECT ON crm.auth_webauthn_policy, crm.auth_webauthn_credentials, crm.auth_webauthn_audit TO crm_backup;

CREATE POLICY auth_webauthn_challenge_maintenance ON crm.auth_webauthn_challenges FOR ALL TO crm_migrator
  USING (expires_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint);
CREATE FUNCTION crm.purge_expired_webauthn_challenges() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog
AS $$
  DELETE FROM crm.auth_webauthn_challenges WHERE cookie_hash IN (
    SELECT cookie_hash FROM crm.auth_webauthn_challenges
    WHERE expires_at <= (extract(epoch FROM statement_timestamp()) * 1000)::bigint
    ORDER BY expires_at, cookie_hash LIMIT 1000 FOR UPDATE SKIP LOCKED
  )
$$;
REVOKE ALL ON FUNCTION crm.purge_expired_webauthn_challenges() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.purge_expired_webauthn_challenges() TO crm_runtime;
