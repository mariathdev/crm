CREATE TABLE crm.operation_calendar_ics_keys (
  workspace_id text NOT NULL,
  calendar_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  PRIMARY KEY (workspace_id, calendar_id),
  UNIQUE (workspace_id, calendar_id, key_id),
  FOREIGN KEY (workspace_id, calendar_id) REFERENCES crm.operation_calendars (workspace_id, id)
);

ALTER TABLE crm.operation_calendar_event_revisions
  ADD COLUMN ics_identity_key_id text,
  ADD CONSTRAINT calendar_event_ics_identity_fk FOREIGN KEY (workspace_id, calendar_id, ics_identity_key_id)
    REFERENCES crm.operation_calendar_ics_keys (workspace_id, calendar_id, key_id);

ALTER TABLE crm.operation_calendar_ics_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_calendar_ics_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY calendar_ics_keys_read ON crm.operation_calendar_ics_keys FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY calendar_ics_keys_insert ON crm.operation_calendar_ics_keys FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.operation_calendar_ics_keys TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_calendar_ics_keys TO crm_runtime;
