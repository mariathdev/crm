ALTER TABLE crm.workflow_wait_restore_holds ADD COLUMN generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0);

CREATE TABLE crm.workflow_wait_restore_resumes (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  confirmed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 2048),
  PRIMARY KEY (workspace_id, command_id, generation),
  FOREIGN KEY (workspace_id, command_id) REFERENCES crm.workflow_wait_restore_holds (workspace_id, command_id)
);
ALTER TABLE crm.workflow_wait_restore_resumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_wait_restore_resumes FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_wait_resume_scope ON crm.workflow_wait_restore_resumes FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workflow_wait_resume_accept ON crm.workflow_wait_restore_resumes FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND EXISTS (
      SELECT 1 FROM crm.workflow_wait_restore_holds AS pause
      JOIN crm.operation_workflow_local_waits AS wait USING (workspace_id, command_id)
      WHERE pause.workspace_id = workflow_wait_restore_resumes.workspace_id
        AND pause.command_id = workflow_wait_restore_resumes.command_id
        AND pause.generation = workflow_wait_restore_resumes.generation AND wait.state = 'pending'
    ));
GRANT SELECT ON crm.workflow_wait_restore_resumes TO crm_runtime, crm_backup;
GRANT INSERT (workspace_id, command_id, generation, envelope_version, key_id, nonce, tag, ciphertext)
  ON crm.workflow_wait_restore_resumes TO crm_runtime;

CREATE POLICY workflow_wait_hold_again ON crm.workflow_wait_restore_holds FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT UPDATE (generation, recorded_at) ON crm.workflow_wait_restore_holds TO crm_runtime;

CREATE FUNCTION crm.check_workflow_wait_hold_generation() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.generation = OLD.generation + 1 AND NEW.recorded_at >= OLD.recorded_at
    AND NOT EXISTS (SELECT 1 FROM crm.workflow_wait_restore_resumes AS future
      WHERE future.workspace_id = OLD.workspace_id AND future.command_id = OLD.command_id AND future.generation > OLD.generation)
    AND EXISTS (SELECT 1 FROM crm.workflow_wait_restore_resumes AS confirmed
      JOIN crm.operation_workflow_local_waits AS wait USING (workspace_id, command_id)
      WHERE confirmed.workspace_id = OLD.workspace_id AND confirmed.command_id = OLD.command_id
        AND confirmed.generation = OLD.generation AND wait.state = 'pending') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid restored workflow wait generation' USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION crm.check_workflow_wait_hold_generation() FROM PUBLIC;
CREATE TRIGGER workflow_wait_hold_generation BEFORE UPDATE ON crm.workflow_wait_restore_holds
  FOR EACH ROW EXECUTE FUNCTION crm.check_workflow_wait_hold_generation();
