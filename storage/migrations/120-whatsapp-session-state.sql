CREATE TABLE crm.whatsapp_session_state (
  workspace_id text NOT NULL REFERENCES crm.whatsapp_channel_configuration(workspace_id),
  channel_id uuid NOT NULL,
  generation uuid NOT NULL,
  owner_id uuid,
  restore_paused boolean NOT NULL DEFAULT false CHECK (NOT restore_paused OR owner_id IS NULL),
  key_count integer NOT NULL DEFAULT 0 CHECK (key_count BETWEEN 0 AND 100000),
  lookup_key_id text NOT NULL CHECK (lookup_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  lookup_tag text NOT NULL CHECK (lookup_tag ~ '^[a-f0-9]{64}$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 262144),
  PRIMARY KEY (workspace_id, channel_id),
  UNIQUE (workspace_id, channel_id, generation)
);

CREATE TABLE crm.whatsapp_session_keys (
  workspace_id text NOT NULL,
  channel_id uuid NOT NULL,
  generation uuid NOT NULL,
  lookup_digest text NOT NULL CHECK (lookup_digest ~ '^[a-f0-9]{64}$'),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 262144),
  PRIMARY KEY (workspace_id, channel_id, generation, lookup_digest),
  FOREIGN KEY (workspace_id, channel_id, generation)
    REFERENCES crm.whatsapp_session_state (workspace_id, channel_id, generation)
);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['whatsapp_session_state','whatsapp_session_keys'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY whatsapp_session_read ON crm.%I FOR SELECT TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), ''''))', relation);
    EXECUTE format('CREATE POLICY whatsapp_session_insert ON crm.%I FOR INSERT TO crm_runtime
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''')
        AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('CREATE POLICY whatsapp_session_update ON crm.%I FOR UPDATE TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''') AND crm.holds_demo_writer_lock())
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''') AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('GRANT SELECT ON crm.%I TO crm_runtime, crm_backup', relation);
    EXECUTE format('GRANT INSERT ON crm.%I TO crm_runtime', relation);
  END LOOP;
END
$$;

CREATE POLICY whatsapp_session_key_delete ON crm.whatsapp_session_keys FOR DELETE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT DELETE ON crm.whatsapp_session_keys TO crm_runtime;
GRANT UPDATE (generation, owner_id, restore_paused, key_count, lookup_key_id, lookup_tag, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.whatsapp_session_state TO crm_runtime;
GRANT UPDATE (envelope_version, key_id, nonce, tag, ciphertext) ON crm.whatsapp_session_keys TO crm_runtime;
