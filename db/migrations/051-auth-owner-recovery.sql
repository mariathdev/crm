ALTER TABLE crm.auth_identity ADD COLUMN password_revision bigint NOT NULL DEFAULT 1
  CHECK (password_revision BETWEEN 1 AND 9007199254740991);

CREATE TABLE crm.auth_owner_recovery (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at bigint NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991)
);
ALTER TABLE crm.auth_owner_recovery ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_owner_recovery FORCE ROW LEVEL SECURITY;

CREATE FUNCTION crm.holds_demo_writer_lock() RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog
RETURN EXISTS (
  SELECT FROM pg_catalog.pg_locks
  CROSS JOIN (SELECT pg_catalog.hashtextextended('follow-leadz-demo-writer', 0) AS key) writer
  WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()
    AND classid::bigint = ((writer.key >> 32) & 4294967295)
    AND objid::bigint = (writer.key & 4294967295)
    AND objsubid = 1 AND mode = 'ExclusiveLock' AND granted
);
REVOKE ALL ON FUNCTION crm.holds_demo_writer_lock() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.holds_demo_writer_lock() TO crm_runtime;

CREATE POLICY auth_owner_recovery_writer ON crm.auth_owner_recovery FOR ALL TO crm_runtime
  USING (crm.holds_demo_writer_lock()) WITH CHECK (crm.holds_demo_writer_lock());
GRANT SELECT, INSERT, UPDATE, DELETE ON crm.auth_owner_recovery TO crm_runtime;

CREATE POLICY auth_identity_recovery ON crm.auth_identity FOR UPDATE TO crm_runtime
  USING (id = 'owner' AND pg_catalog.current_setting('crm.auth_actor', true) = id
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT FROM crm.auth_owner_recovery WHERE token_hash = pg_catalog.current_setting('crm.auth_recovery_hash', true)
      AND expires_at > (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::bigint))
  WITH CHECK (id = 'owner');
GRANT UPDATE (password_revision, envelope_version, key_id, nonce, tag, ciphertext) ON crm.auth_identity TO crm_runtime;

CREATE FUNCTION crm.require_auth_password_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NEW.password_revision <> OLD.password_revision + 1 THEN
    RAISE EXCEPTION 'A revisão da senha precisa avançar uma unidade.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER auth_password_revision BEFORE UPDATE ON crm.auth_identity
  FOR EACH ROW EXECUTE FUNCTION crm.require_auth_password_revision();
