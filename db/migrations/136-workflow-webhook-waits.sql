ALTER TABLE crm.operation_workflow_local_waits
  ADD COLUMN webhook_wait boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT operation_workflow_wait_webhook_check CHECK (NOT webhook_wait OR inbound_message_id IS NULL),
  ADD CONSTRAINT operation_workflow_wait_webhook_key UNIQUE (workspace_id,command_id,webhook_wait);

ALTER TABLE crm.operation_workflow_local_runs
  ADD COLUMN webhook_wait boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT operation_workflow_run_webhook_check CHECK
    (NOT webhook_wait OR (wait_command_id IS NOT NULL AND inbound_message_id IS NULL AND publication_id IS NULL)),
  ADD CONSTRAINT operation_workflow_run_webhook_fk FOREIGN KEY (workspace_id,wait_command_id,webhook_wait)
    REFERENCES crm.operation_workflow_local_waits (workspace_id,command_id,webhook_wait) DEFERRABLE INITIALLY DEFERRED;
