CREATE TABLE crm.operation_campaign_drafts (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  created_at timestamptz NOT NULL,
  recipient_count integer NOT NULL CHECK (recipient_count BETWEEN 1 AND 100),
  cancellation_id uuid,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 65536),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, actor_user_id, command_id),
  UNIQUE (workspace_id, id, cancellation_id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id)
);

CREATE INDEX operation_campaign_drafts_order ON crm.operation_campaign_drafts (workspace_id, created_at DESC, id);

CREATE TABLE crm.operation_campaign_recipients (
  workspace_id text NOT NULL,
  campaign_id uuid NOT NULL,
  contact_id bigint NOT NULL,
  PRIMARY KEY (workspace_id, campaign_id, contact_id),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES crm.operation_campaign_drafts (workspace_id, id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id)
);

CREATE TABLE crm.operation_campaign_cancellations (
  workspace_id text NOT NULL,
  campaign_id uuid NOT NULL,
  cancellation_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  created_at timestamptz NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 2048),
  PRIMARY KEY (workspace_id, campaign_id),
  UNIQUE (workspace_id, campaign_id, cancellation_id),
  FOREIGN KEY (workspace_id, campaign_id, cancellation_id)
    REFERENCES crm.operation_campaign_drafts (workspace_id, id, cancellation_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id)
);

ALTER TABLE crm.operation_campaign_drafts ADD CONSTRAINT operation_campaign_draft_receipt_fk
  FOREIGN KEY (workspace_id, id, cancellation_id) REFERENCES crm.operation_campaign_cancellations (workspace_id, campaign_id, cancellation_id)
  DEFERRABLE INITIALLY DEFERRED;

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['operation_campaign_drafts','operation_campaign_recipients','operation_campaign_cancellations'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY campaign_scope_read ON crm.%I FOR SELECT TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), ''''))', relation);
    EXECUTE format('CREATE POLICY campaign_scope_insert ON crm.%I FOR INSERT TO crm_runtime
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''')
        AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('GRANT SELECT, INSERT ON crm.%I TO crm_runtime', relation);
    EXECUTE format('GRANT SELECT ON crm.%I TO crm_backup', relation);
  END LOOP;
END
$$;

CREATE POLICY campaign_cancel ON crm.operation_campaign_drafts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND cancellation_id IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND cancellation_id IS NOT NULL);
GRANT UPDATE (cancellation_id, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.operation_campaign_drafts TO crm_runtime;
