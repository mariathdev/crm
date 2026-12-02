CREATE TABLE crm.campaign_archive_pins (
  workspace_id text NOT NULL,
  batch_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  PRIMARY KEY (workspace_id, batch_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES crm.import_batches (workspace_id, batch_id)
);

CREATE TABLE crm.campaign_archives (
  workspace_id text NOT NULL,
  campaign_id bigint NOT NULL CHECK (campaign_id BETWEEN 1 AND 9007199254740991),
  batch_id uuid NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 32768),
  PRIMARY KEY (workspace_id, campaign_id),
  UNIQUE (workspace_id, campaign_id, batch_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES crm.campaign_archive_pins (workspace_id, batch_id)
);

CREATE TABLE crm.campaign_archive_steps (
  workspace_id text NOT NULL,
  schedule_id bigint NOT NULL CHECK (schedule_id BETWEEN 1 AND 9007199254740991),
  campaign_id bigint NOT NULL,
  contact_id bigint NOT NULL CHECK (contact_id BETWEEN 1 AND 9007199254740991),
  batch_id uuid NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 32768),
  PRIMARY KEY (workspace_id, schedule_id),
  FOREIGN KEY (workspace_id, campaign_id, batch_id) REFERENCES crm.campaign_archives (workspace_id, campaign_id, batch_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id)
);
CREATE INDEX campaign_archive_steps_campaign ON crm.campaign_archive_steps (workspace_id, campaign_id, schedule_id);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['campaign_archive_pins','campaign_archives','campaign_archive_steps'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY campaign_archive_scope ON crm.%I FOR SELECT TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), ''''))', relation);
    EXECUTE format('CREATE POLICY campaign_archive_import ON crm.%I FOR INSERT TO crm_runtime
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''')
        AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('GRANT SELECT, INSERT ON crm.%I TO crm_runtime', relation);
    EXECUTE format('GRANT SELECT ON crm.%I TO crm_backup', relation);
  END LOOP;
END
$$;
