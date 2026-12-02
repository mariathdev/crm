ALTER TABLE crm.operation_workflow_local_waits ADD COLUMN inbound_message_id bigint,
  ADD COLUMN inbound_anchor_id bigint GENERATED ALWAYS AS (COALESCE(inbound_message_id,0)) STORED NOT NULL,
  ADD CONSTRAINT operation_workflow_wait_inbound_positive CHECK (inbound_message_id IS NULL OR inbound_message_id > 0),
  ADD CONSTRAINT operation_workflow_wait_inbound_anchor UNIQUE (workspace_id,command_id,inbound_anchor_id),
  ADD CONSTRAINT operation_workflow_wait_inbound_fk FOREIGN KEY (workspace_id,inbound_message_id,contact_id)
    REFERENCES crm.messages (workspace_id,inbox_inbound_id,contact_id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX operation_workflow_wait_one_per_inbound
  ON crm.operation_workflow_local_waits(workspace_id,inbound_message_id) WHERE inbound_message_id IS NOT NULL;
ALTER TABLE crm.operation_workflow_local_runs DROP CONSTRAINT operation_workflow_local_run_inbound_check;
ALTER TABLE crm.operation_workflow_local_runs
  ADD COLUMN inbound_anchor_id bigint GENERATED ALWAYS AS (COALESCE(inbound_message_id,0)) STORED NOT NULL,
  ADD CONSTRAINT operation_workflow_local_run_inbound_check
  CHECK (inbound_message_id IS NULL OR (inbound_message_id > 0 AND publication_id IS NULL)),
  ADD CONSTRAINT operation_workflow_inbound_wait_result_fk FOREIGN KEY (workspace_id,wait_command_id,inbound_anchor_id)
    REFERENCES crm.operation_workflow_local_waits (workspace_id,command_id,inbound_anchor_id) DEFERRABLE INITIALLY DEFERRED;
