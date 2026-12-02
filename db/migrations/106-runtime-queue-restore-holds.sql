CREATE TABLE crm.manual_send_restore_holds (
  workspace_id text NOT NULL,
  intent_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (workspace_id, intent_id),
  FOREIGN KEY (workspace_id, intent_id) REFERENCES crm.send_intents (workspace_id, id)
);
ALTER TABLE crm.manual_send_restore_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.manual_send_restore_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY manual_send_restore_hold_scope ON crm.manual_send_restore_holds FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY manual_send_restore_hold_write ON crm.manual_send_restore_holds FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT 1 FROM crm.send_intents job
      WHERE job.workspace_id=manual_send_restore_holds.workspace_id AND job.id=manual_send_restore_holds.intent_id
        AND job.kind='manual-message' AND job.state IN ('pending','reserved')));
GRANT SELECT ON crm.manual_send_restore_holds TO crm_runtime, crm_backup;
GRANT INSERT (workspace_id, intent_id) ON crm.manual_send_restore_holds TO crm_runtime;

CREATE TABLE crm.workflow_wait_restore_holds (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (workspace_id, command_id),
  FOREIGN KEY (workspace_id, command_id) REFERENCES crm.operation_workflow_local_waits (workspace_id, command_id)
);
ALTER TABLE crm.workflow_wait_restore_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_wait_restore_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_wait_restore_hold_scope ON crm.workflow_wait_restore_holds FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_wait_restore_hold_write ON crm.workflow_wait_restore_holds FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock()
    AND EXISTS (SELECT 1 FROM crm.operation_workflow_local_waits job
      WHERE job.workspace_id=workflow_wait_restore_holds.workspace_id AND job.command_id=workflow_wait_restore_holds.command_id
        AND job.state='pending'));
GRANT SELECT ON crm.workflow_wait_restore_holds TO crm_runtime, crm_backup;
GRANT INSERT (workspace_id, command_id) ON crm.workflow_wait_restore_holds TO crm_runtime;
