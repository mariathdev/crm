CREATE TABLE crm.auth_sessions (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at bigint NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 512)
);

CREATE INDEX auth_sessions_expiry ON crm.auth_sessions (expires_at);
ALTER TABLE crm.auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_sessions FORCE ROW LEVEL SECURITY;

CREATE POLICY auth_session_token ON crm.auth_sessions FOR ALL TO crm_runtime
  USING (token_hash = NULLIF(pg_catalog.current_setting('crm.session_hash', true), ''))
  WITH CHECK (token_hash = NULLIF(pg_catalog.current_setting('crm.session_hash', true), ''));

GRANT SELECT, INSERT, DELETE ON crm.auth_sessions TO crm_runtime;

-- Invalidates every browser session during the offline return to the legacy writer.
CREATE FUNCTION crm.reset_auth_sessions() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
AS $$
DECLARE
  writer_key bigint := pg_catalog.hashtextextended('follow-leadz-demo-writer', 0);
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_locks
    WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()
      AND classid::bigint = ((writer_key >> 32) & 4294967295)
      AND objid::bigint = (writer_key & 4294967295)
      AND objsubid = 1 AND mode = 'ExclusiveLock' AND granted
  ) THEN
    RAISE EXCEPTION 'A limpeza das sessões exige a conexão exclusiva do escritor.' USING ERRCODE = '42501';
  END IF;
  TRUNCATE TABLE crm.auth_sessions;
END
$$;
REVOKE ALL ON FUNCTION crm.reset_auth_sessions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.reset_auth_sessions() TO crm_runtime;
