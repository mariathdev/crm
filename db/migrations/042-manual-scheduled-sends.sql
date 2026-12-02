ALTER TABLE crm.send_intents
  DROP CONSTRAINT send_intent_lifecycle,
  ADD CONSTRAINT send_intent_lifecycle CHECK (
    ((state IN ('pending', 'cancelled') AND lease_id IS NULL AND lease_expires_at IS NULL)
      OR (state IN ('reserved', 'started', 'blocked', 'uncertain', 'confirmed')
        AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL))
    AND (state = 'blocked') = (blocked_reason IS NOT NULL)
    AND (state = 'uncertain') = (uncertain_reason IS NOT NULL)
    AND blocked_reason IN ('membership_inactive', 'reply_denied', 'lead_out_of_scope', 'destination_unavailable', 'suppressed', 'schedule_unverified') IS NOT FALSE
    AND uncertain_reason IN ('lease_expired', 'transport_unconfirmed') IS NOT FALSE
  );

CREATE TABLE crm.manual_scheduled_sends (
  workspace_id text NOT NULL,
  intent_id uuid NOT NULL,
  contact_id bigint NOT NULL,
  PRIMARY KEY (workspace_id, intent_id),
  FOREIGN KEY (workspace_id, intent_id) REFERENCES crm.send_intents (workspace_id, id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id)
);

CREATE INDEX manual_scheduled_sends_by_contact ON crm.manual_scheduled_sends (workspace_id, contact_id, intent_id);

ALTER TABLE crm.manual_scheduled_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.manual_scheduled_sends FORCE ROW LEVEL SECURITY;

CREATE POLICY manual_scheduled_sends_by_workspace ON crm.manual_scheduled_sends FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.manual_scheduled_sends TO crm_runtime, crm_backup;
GRANT INSERT ON crm.manual_scheduled_sends TO crm_runtime;
