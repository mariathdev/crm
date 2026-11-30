CREATE TABLE crm.whatsapp_inbound_pins (
  workspace_id text PRIMARY KEY REFERENCES crm.whatsapp_channel_configuration(workspace_id),
  lookup_key_id text NOT NULL CHECK (lookup_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  lookup_tag text NOT NULL CHECK (lookup_tag ~ '^[a-f0-9]{64}$'),
  receipt_count bigint NOT NULL CHECK (receipt_count >= 0),
  count_tag text NOT NULL CHECK (count_tag ~ '^[a-f0-9]{64}$')
);

CREATE TABLE crm.whatsapp_inbound_receipts (
  workspace_id text NOT NULL REFERENCES crm.whatsapp_inbound_pins(workspace_id),
  channel_id uuid NOT NULL,
  generation uuid NOT NULL,
  lookup_digest text NOT NULL CHECK (lookup_digest ~ '^[a-f0-9]{64}$'),
  message_digest text NOT NULL CHECK (message_digest ~ '^[a-f0-9]{64}$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 32768),
  PRIMARY KEY (workspace_id, channel_id, lookup_digest),
  FOREIGN KEY (workspace_id, channel_id) REFERENCES crm.whatsapp_session_state(workspace_id, channel_id)
);

CREATE INDEX whatsapp_inbound_by_message ON crm.whatsapp_inbound_receipts (workspace_id, channel_id, message_digest);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['whatsapp_inbound_pins','whatsapp_inbound_receipts'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY whatsapp_inbound_read ON crm.%I FOR SELECT TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), ''''))', relation);
    EXECUTE format('CREATE POLICY whatsapp_inbound_insert ON crm.%I FOR INSERT TO crm_runtime
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''')
        AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('GRANT SELECT ON crm.%I TO crm_runtime, crm_backup', relation);
    EXECUTE format('GRANT INSERT ON crm.%I TO crm_runtime', relation);
  END LOOP;
END
$$;

CREATE POLICY whatsapp_inbound_pin_update ON crm.whatsapp_inbound_pins FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT UPDATE (receipt_count, count_tag) ON crm.whatsapp_inbound_pins TO crm_runtime;

CREATE POLICY whatsapp_inbound_alias_update ON crm.whatsapp_inbound_receipts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT UPDATE (envelope_version, key_id, nonce, tag, ciphertext) ON crm.whatsapp_inbound_receipts TO crm_runtime;
