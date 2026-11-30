CREATE POLICY auth_recovery_requests_restore_read ON crm.auth_recovery_requests FOR SELECT TO crm_migrator
  USING (crm.holds_demo_writer_lock() AND state IN ('queued', 'sending', 'sent'));
CREATE POLICY auth_recovery_requests_restore_delete ON crm.auth_recovery_requests FOR DELETE TO crm_migrator
  USING (crm.holds_demo_writer_lock() AND state IN ('queued', 'sending', 'sent'));

CREATE FUNCTION crm.reset_restored_auth_state() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog
AS $$
DECLARE
  removed bigint;
BEGIN
  IF NOT crm.holds_demo_writer_lock() THEN
    RAISE EXCEPTION 'A preparação do restauro exige a conexão exclusiva do escritor.' USING ERRCODE = '42501';
  END IF;
  PERFORM crm.reset_auth_sessions();
  TRUNCATE TABLE crm.auth_webauthn_challenges, crm.auth_owner_recovery, crm.auth_login_attempts;
  DELETE FROM crm.auth_recovery_requests WHERE state IN ('queued', 'sending', 'sent');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;
REVOKE ALL ON FUNCTION crm.reset_restored_auth_state() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.reset_restored_auth_state() TO crm_runtime;
