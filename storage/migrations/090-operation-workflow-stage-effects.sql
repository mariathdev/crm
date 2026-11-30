ALTER TABLE crm.operation_workflow_local_runs ALTER COLUMN label_revision DROP NOT NULL;
ALTER TABLE crm.operation_workflow_local_runs ADD COLUMN stage_step boolean NOT NULL DEFAULT false;
ALTER TABLE crm.operation_workflow_local_runs ADD COLUMN stage_revision bigint;
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_effects_check
  CHECK ((label_revision IS NOT NULL OR stage_step) AND (stage_revision IS NULL OR stage_step));

ALTER TABLE crm.inbox_contact_stage_moves ADD COLUMN workflow_run_command_id uuid;
ALTER TABLE crm.inbox_contact_stage_moves ADD CONSTRAINT inbox_stage_move_workflow_anchor
  UNIQUE (workspace_id, contact_id, revision, workflow_run_command_id);
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_stage_fk
  FOREIGN KEY (workspace_id, contact_id, stage_revision, command_id)
  REFERENCES crm.inbox_contact_stage_moves (workspace_id, contact_id, revision, workflow_run_command_id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_stage_anchor
  UNIQUE (workspace_id, contact_id, stage_revision, command_id);
ALTER TABLE crm.inbox_contact_stage_moves ADD CONSTRAINT inbox_stage_move_workflow_receipt_fk
  FOREIGN KEY (workspace_id, contact_id, revision, workflow_run_command_id)
  REFERENCES crm.operation_workflow_local_runs (workspace_id, contact_id, stage_revision, command_id)
  DEFERRABLE INITIALLY DEFERRED;
