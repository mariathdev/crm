ALTER TABLE crm.workflow_http_outbox
  DROP CONSTRAINT workflow_http_outbox_state_check,
  ADD COLUMN attempt_id uuid,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN ended_at timestamptz,
  ADD CONSTRAINT workflow_http_attempt_id UNIQUE (workspace_id,attempt_id),
  ADD CONSTRAINT workflow_http_attempt_state CHECK (
    (state IN ('queued','paused') AND attempt_id IS NULL AND started_at IS NULL AND ended_at IS NULL)
    OR (state='started' AND attempt_id IS NOT NULL AND started_at IS NOT NULL AND ended_at IS NULL)
    OR (state IN ('confirmed','cancelled','uncertain') AND attempt_id IS NOT NULL AND started_at IS NOT NULL AND ended_at IS NOT NULL)
  ),
  ADD CONSTRAINT workflow_http_attempt_time CHECK (
    (started_at IS NULL OR (pg_catalog.isfinite(started_at) AND started_at>=created_at))
    AND (ended_at IS NULL OR (pg_catalog.isfinite(ended_at) AND ended_at>=started_at))
  );

CREATE INDEX workflow_http_started_on_workspace ON crm.workflow_http_outbox(workspace_id,started_at,id) WHERE state='started';
DROP POLICY workflow_http_pause ON crm.workflow_http_outbox;
CREATE POLICY workflow_http_claim ON crm.workflow_http_outbox FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued')
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state IN ('paused','started','cancelled'));
CREATE POLICY workflow_http_finish ON crm.workflow_http_outbox FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='started')
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state IN ('confirmed','cancelled','uncertain'));
GRANT UPDATE (attempt_id,started_at,ended_at) ON crm.workflow_http_outbox TO crm_runtime;


CREATE FUNCTION crm.check_workflow_http_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (OLD.state='queued' AND NEW.state IN ('paused','started','cancelled'))
    OR (OLD.state='started' AND NEW.state IN ('confirmed','cancelled','uncertain')
       AND NEW.attempt_id=OLD.attempt_id AND NEW.started_at=OLD.started_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'invalid workflow HTTP transition' USING ERRCODE='23514';
END;
$$;
REVOKE ALL ON FUNCTION crm.check_workflow_http_transition() FROM PUBLIC;
CREATE TRIGGER check_workflow_http_transition BEFORE UPDATE ON crm.workflow_http_outbox
  FOR EACH ROW EXECUTE FUNCTION crm.check_workflow_http_transition();
