CREATE TABLE crm.auth_owner_totp_steps (
  credential_hash text PRIMARY KEY CHECK (credential_hash ~ '^[a-f0-9]{64}$'),
  last_step bigint NOT NULL CHECK (last_step >= 0)
);

ALTER TABLE crm.auth_owner_totp_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_owner_totp_steps FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_owner_totp_writer ON crm.auth_owner_totp_steps FOR ALL TO crm_runtime
  USING (crm.holds_demo_writer_lock() AND pg_catalog.current_setting('crm.auth_actor', true) = 'owner')
  WITH CHECK (crm.holds_demo_writer_lock() AND pg_catalog.current_setting('crm.auth_actor', true) = 'owner');
GRANT SELECT, INSERT, UPDATE (last_step) ON crm.auth_owner_totp_steps TO crm_runtime;
GRANT SELECT ON crm.auth_owner_totp_steps TO crm_backup;

CREATE FUNCTION crm.advance_owner_totp_step() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NEW.last_step <= OLD.last_step THEN
    RAISE EXCEPTION 'O passo do autenticador deve avançar.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER owner_totp_step_advances
  BEFORE UPDATE OF last_step ON crm.auth_owner_totp_steps
  FOR EACH ROW EXECUTE FUNCTION crm.advance_owner_totp_step();
