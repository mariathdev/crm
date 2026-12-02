ALTER TABLE crm.send_intents DROP CONSTRAINT send_intents_kind_check,
  ADD COLUMN campaign_link_id uuid,
  ADD CONSTRAINT send_intents_kind_check CHECK (
    (kind = 'manual-message' AND campaign_link_id IS NULL)
    OR (kind = 'campaign-message' AND campaign_link_id IS NOT NULL AND campaign_link_id = id)
  ),
  ADD CONSTRAINT send_intents_campaign_link_identity UNIQUE (workspace_id, campaign_link_id);
GRANT INSERT (campaign_link_id) ON crm.send_intents TO crm_runtime;

CREATE TABLE crm.operation_campaign_dispatches (
  workspace_id text NOT NULL,
  campaign_id uuid NOT NULL,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  activated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  paused_after_restore boolean NOT NULL DEFAULT false,
  interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 10 AND 86400),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 16384),
  PRIMARY KEY (workspace_id, campaign_id),
  UNIQUE (workspace_id, actor_user_id, command_id),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES crm.operation_campaign_drafts (workspace_id, id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CHECK (expires_at > activated_at AND expires_at <= activated_at + INTERVAL '7 days'),
  CHECK (next_at >= activated_at)
);

CREATE INDEX operation_campaign_dispatches_due ON crm.operation_campaign_dispatches (workspace_id, next_at, campaign_id)
  WHERE paused_after_restore IS FALSE;

CREATE TABLE crm.operation_campaign_intents (
  workspace_id text NOT NULL,
  campaign_id uuid NOT NULL,
  contact_id bigint NOT NULL,
  intent_id uuid NOT NULL,
  message_id bigint,
  receipt_intent_id uuid GENERATED ALWAYS AS (CASE WHEN message_id IS NOT NULL THEN intent_id END) STORED,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 100),
  PRIMARY KEY (workspace_id, campaign_id, contact_id),
  UNIQUE (workspace_id, intent_id),
  UNIQUE (workspace_id, intent_id, contact_id, message_id),
  UNIQUE (workspace_id, campaign_id, ordinal),
  FOREIGN KEY (workspace_id, campaign_id) REFERENCES crm.operation_campaign_dispatches (workspace_id, campaign_id),
  FOREIGN KEY (workspace_id, campaign_id, contact_id) REFERENCES crm.operation_campaign_recipients (workspace_id, campaign_id, contact_id),
  CONSTRAINT operation_campaign_message_attempt_fk FOREIGN KEY (workspace_id, receipt_intent_id)
    REFERENCES crm.send_attempts (workspace_id, intent_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT operation_campaign_intent_send_fk FOREIGN KEY (workspace_id, intent_id)
    REFERENCES crm.send_intents (workspace_id, campaign_link_id) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.send_intents ADD CONSTRAINT operation_campaign_send_link_fk
  FOREIGN KEY (workspace_id, campaign_link_id) REFERENCES crm.operation_campaign_intents (workspace_id, intent_id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.messages ADD COLUMN campaign_intent_id uuid,
  ADD CONSTRAINT operation_campaign_message_identity UNIQUE (workspace_id, campaign_intent_id, contact_id, id),
  ADD CONSTRAINT operation_campaign_message_intent_fk FOREIGN KEY (workspace_id, campaign_intent_id, contact_id, id)
    REFERENCES crm.operation_campaign_intents (workspace_id, intent_id, contact_id, message_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT operation_campaign_message_kind CHECK (campaign_intent_id IS NULL
    OR (direction = 'out' AND inbox_inbound_id IS NULL AND workflow_run_command_id IS NULL));
CREATE UNIQUE INDEX operation_campaign_message_once ON crm.messages (workspace_id, campaign_intent_id) WHERE campaign_intent_id IS NOT NULL;

ALTER TABLE crm.operation_campaign_intents ADD CONSTRAINT operation_campaign_intent_message_fk
  FOREIGN KEY (workspace_id, intent_id, contact_id, message_id)
  REFERENCES crm.messages (workspace_id, campaign_intent_id, contact_id, id) DEFERRABLE INITIALLY DEFERRED;

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['operation_campaign_dispatches','operation_campaign_intents'] LOOP
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE crm.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY campaign_dispatch_scope_read ON crm.%I FOR SELECT TO crm_runtime
      USING (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), ''''))', relation);
    EXECUTE format('CREATE POLICY campaign_dispatch_scope_insert ON crm.%I FOR INSERT TO crm_runtime
      WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''crm.workspace_id'', true), '''')
        AND crm.holds_demo_writer_lock())', relation);
    EXECUTE format('GRANT SELECT, INSERT ON crm.%I TO crm_runtime', relation);
    EXECUTE format('GRANT SELECT ON crm.%I TO crm_backup', relation);
  END LOOP;
END
$$;

CREATE POLICY campaign_dispatch_progress ON crm.operation_campaign_dispatches FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND paused_after_restore IS FALSE)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
GRANT UPDATE (next_at, paused_after_restore) ON crm.operation_campaign_dispatches TO crm_runtime;

CREATE POLICY campaign_intent_confirmation ON crm.operation_campaign_intents FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND message_id IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND message_id IS NOT NULL);
GRANT UPDATE (message_id) ON crm.operation_campaign_intents TO crm_runtime;
