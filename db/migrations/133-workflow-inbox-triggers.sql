ALTER TABLE crm.operation_workflow_local_runs ADD COLUMN inbound_message_id bigint,
  ADD CONSTRAINT operation_workflow_local_run_inbound_check CHECK (
    inbound_message_id IS NULL OR (inbound_message_id > 0 AND wait_command_id IS NULL AND publication_id IS NULL)
  ),
  ADD CONSTRAINT operation_workflow_local_run_inbound_fk FOREIGN KEY (workspace_id,inbound_message_id,contact_id)
    REFERENCES crm.messages (workspace_id,inbox_inbound_id,contact_id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX operation_workflow_local_run_one_per_inbound
  ON crm.operation_workflow_local_runs(workspace_id,inbound_message_id) WHERE inbound_message_id IS NOT NULL;
