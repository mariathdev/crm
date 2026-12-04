CREATE TABLE crm.auth_password_changes (
  user_id text PRIMARY KEY REFERENCES crm.auth_identity(id),
  session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
  access_version text NOT NULL CHECK (access_version ~ '^[a-f0-9]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  created_at bigint NOT NULL CHECK (created_at > 0),
  expires_at bigint NOT NULL CHECK (expires_at > created_at),
  state text NOT NULL CHECK (state IN ('sending', 'accepted', 'uncertain'))
);

ALTER TABLE crm.auth_password_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_password_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_password_change_actor ON crm.auth_password_changes FOR ALL TO crm_runtime
  USING (crm.holds_demo_writer_lock() AND user_id = pg_catalog.current_setting('crm.password_change_actor', true))
  WITH CHECK (crm.holds_demo_writer_lock() AND user_id = pg_catalog.current_setting('crm.password_change_actor', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON crm.auth_password_changes TO crm_runtime;
GRANT SELECT ON crm.auth_password_changes TO crm_backup;

CREATE POLICY auth_identity_password_change ON crm.auth_identity FOR UPDATE TO crm_runtime
  USING (id = pg_catalog.current_setting('crm.password_change_actor', true)
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT FROM crm.auth_password_changes AS request
      WHERE request.user_id = auth_identity.id AND request.state = 'accepted'
        AND request.token_hash = pg_catalog.current_setting('crm.password_change_token', true)
        AND request.session_hash = pg_catalog.current_setting('crm.session_hash', true)
        AND request.expires_at > (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::bigint))
  WITH CHECK (id = pg_catalog.current_setting('crm.password_change_actor', true));

CREATE INDEX auth_password_changes_expiry ON crm.auth_password_changes(expires_at);

CREATE POLICY auth_password_change_maintenance ON crm.auth_password_changes FOR ALL TO crm_migrator
  USING (crm.holds_demo_writer_lock()
    OR expires_at <= (EXTRACT(EPOCH FROM pg_catalog.statement_timestamp()) * 1000)::bigint);

CREATE FUNCTION crm.purge_password_changes(restored boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF restored THEN
    IF NOT crm.holds_demo_writer_lock() THEN
      RAISE EXCEPTION 'A limpeza da cópia exige o bloqueio do escritor.' USING ERRCODE = '42501';
    END IF;
    DELETE FROM crm.auth_password_changes;
  ELSE
    DELETE FROM crm.auth_password_changes WHERE user_id IN (
      SELECT user_id FROM crm.auth_password_changes
      WHERE expires_at <= (EXTRACT(EPOCH FROM pg_catalog.statement_timestamp()) * 1000)::bigint
      ORDER BY expires_at, user_id LIMIT 1000 FOR UPDATE SKIP LOCKED);
  END IF;
END
$$;
REVOKE ALL ON FUNCTION crm.purge_password_changes(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.purge_password_changes(boolean) TO crm_runtime;
