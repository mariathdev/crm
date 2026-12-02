ALTER TABLE crm.messages
  ADD COLUMN workflow_run_command_id uuid,
  ADD CONSTRAINT workflow_local_message_outgoing CHECK (workflow_run_command_id IS NULL OR direction='out'),
  ADD CONSTRAINT workflow_local_message_identity UNIQUE (workspace_id, contact_id, id, workflow_run_command_id);

ALTER TABLE crm.operation_workflow_local_runs
  ADD COLUMN message_id bigint,
  DROP CONSTRAINT operation_workflow_local_run_effects_check,
  ADD CONSTRAINT operation_workflow_local_run_effects_check CHECK (
    (label_revision IS NOT NULL OR stage_step OR message_id IS NOT NULL)
    AND (stage_revision IS NULL OR stage_step)
    AND (message_id IS NULL OR (message_id>0 AND wait_command_id IS NULL))
  ),
  ADD CONSTRAINT workflow_local_message_receipt_anchor UNIQUE (workspace_id, contact_id, message_id, command_id),
  ADD CONSTRAINT workflow_local_receipt_message_fk
    FOREIGN KEY (workspace_id, contact_id, message_id, command_id)
    REFERENCES crm.messages (workspace_id, contact_id, id, workflow_run_command_id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.messages
  ADD CONSTRAINT workflow_local_message_receipt_fk
    FOREIGN KEY (workspace_id, contact_id, id, workflow_run_command_id)
    REFERENCES crm.operation_workflow_local_runs (workspace_id, contact_id, message_id, command_id)
    DEFERRABLE INITIALLY DEFERRED;
