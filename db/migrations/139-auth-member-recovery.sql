ALTER TABLE crm.auth_recovery_requests
  ADD COLUMN user_id text REFERENCES crm.auth_identity(id);
GRANT UPDATE (user_id) ON crm.auth_recovery_requests TO crm_runtime;

ALTER POLICY auth_identity_email_recovery ON crm.auth_identity
  USING (id = 'owner' AND pg_catalog.current_setting('crm.auth_actor', true) = id
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT FROM crm.auth_recovery_requests
      WHERE (user_id = 'owner' OR user_id IS NULL)
        AND token_hash = pg_catalog.current_setting('crm.auth_recovery_hash', true)
        AND state = 'sent'
        AND expires_at > (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::bigint));

CREATE POLICY auth_identity_member_recovery ON crm.auth_identity FOR UPDATE TO crm_runtime
  USING (id <> 'owner' AND id = pg_catalog.current_setting('crm.auth_actor', true)
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT FROM crm.auth_recovery_requests AS recovery
      WHERE recovery.user_id = auth_identity.id
        AND recovery.token_hash = pg_catalog.current_setting('crm.auth_recovery_hash', true)
        AND recovery.state = 'sent'
        AND recovery.expires_at > (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::bigint))
  WITH CHECK (id <> 'owner' AND id = pg_catalog.current_setting('crm.auth_actor', true));
