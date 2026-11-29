ALTER TABLE crm.auth_webauthn_credentials
  ADD COLUMN revoked_at bigint CHECK (revoked_at BETWEEN 1 AND 9007199254740991);

CREATE FUNCTION crm.auth_webauthn_keep_revocation() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'A revogação de uma chave WebAuthn é permanente.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER auth_webauthn_keep_revocation BEFORE UPDATE OF revoked_at ON crm.auth_webauthn_credentials
  FOR EACH ROW EXECUTE FUNCTION crm.auth_webauthn_keep_revocation();
GRANT UPDATE (revoked_at) ON crm.auth_webauthn_credentials TO crm_runtime;
