CREATE TABLE crm.whatsapp_channel_configuration (
  workspace_id text PRIMARY KEY REFERENCES crm.auth_workspace_catalog(id),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 65536)
);

ALTER TABLE crm.whatsapp_channel_configuration ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.whatsapp_channel_configuration FORCE ROW LEVEL SECURITY;
CREATE POLICY whatsapp_configuration_read ON crm.whatsapp_channel_configuration FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY whatsapp_configuration_insert ON crm.whatsapp_channel_configuration FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
CREATE POLICY whatsapp_configuration_update ON crm.whatsapp_channel_configuration FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());

GRANT SELECT ON crm.whatsapp_channel_configuration TO crm_runtime, crm_backup;
GRANT INSERT ON crm.whatsapp_channel_configuration TO crm_runtime;
GRANT UPDATE (envelope_version, key_id, nonce, tag, ciphertext) ON crm.whatsapp_channel_configuration TO crm_runtime;
