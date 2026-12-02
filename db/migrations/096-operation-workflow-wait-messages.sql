ALTER TABLE crm.operation_workflow_local_runs
  DROP CONSTRAINT operation_workflow_local_run_effects_check,
  ADD CONSTRAINT operation_workflow_local_run_wait_messages_check CHECK (
    (label_revision IS NOT NULL OR stage_step OR message_id IS NOT NULL)
    AND (stage_revision IS NULL OR stage_step)
    AND (message_id IS NULL OR message_id>0)
  );
