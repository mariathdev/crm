ALTER TABLE crm.auth_webauthn_policy
  DROP CONSTRAINT auth_webauthn_policy_origin_check,
  ADD CONSTRAINT auth_webauthn_policy_origin_check CHECK (
    origin = 'https://crm.followleadz.com.br' OR origin ~ '^https://[a-z0-9.-]+\.test(:[0-9]+)?$'
  );
