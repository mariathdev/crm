ALTER TABLE crm.email_outbound_attempts
  ADD COLUMN reserved_at timestamptz,
  DROP CONSTRAINT email_outbound_attempts_state_check,
  DROP CONSTRAINT email_outbound_attempts_check;

ALTER TABLE crm.email_outbound_attempts ADD CONSTRAINT email_outbound_queue_state_check
  CHECK (
    (reserved_at IS NULL OR reserved_at >= started_at)
    AND (
      (state = 'queued' AND reserved_at IS NULL AND ended_at IS NULL)
      OR (state = 'started' AND ended_at IS NULL)
      OR (state IN ('blocked', 'paused', 'invalid') AND reserved_at IS NULL AND ended_at IS NOT NULL AND ended_at >= started_at)
      OR (state IN ('accepted', 'uncertain') AND ended_at IS NOT NULL AND ended_at >= COALESCE(reserved_at, started_at))
    )
  );

CREATE INDEX email_outbound_queued_idx ON crm.email_outbound_attempts (workspace_id, started_at, id) WHERE state = 'queued';
DROP INDEX crm.email_outbound_inflight_idx;
CREATE INDEX email_outbound_inflight_idx ON crm.email_outbound_attempts (workspace_id, (COALESCE(reserved_at, started_at)))
  WHERE state = 'started';

DROP POLICY email_outbound_attempts_start ON crm.email_outbound_attempts;
DROP POLICY email_outbound_attempts_close ON crm.email_outbound_attempts;
CREATE POLICY email_outbound_attempts_enqueue ON crm.email_outbound_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state = 'queued');
CREATE POLICY email_outbound_attempts_advance ON crm.email_outbound_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state IN ('queued', 'started'))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state IN ('started', 'accepted', 'uncertain', 'blocked', 'paused', 'invalid'));
GRANT UPDATE (reserved_at) ON crm.email_outbound_attempts TO crm_runtime;

CREATE FUNCTION crm.check_email_outbound_transition() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (OLD.state = 'queued' AND (
        (NEW.state = 'started' AND NEW.reserved_at IS NOT NULL)
        OR NEW.state IN ('blocked', 'paused', 'invalid')
      ))
    OR (OLD.state = 'started' AND NEW.state IN ('accepted', 'uncertain')
      AND NEW.reserved_at IS NOT DISTINCT FROM OLD.reserved_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid outbound email state transition' USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION crm.check_email_outbound_transition() FROM PUBLIC;
CREATE TRIGGER email_outbound_transition BEFORE UPDATE ON crm.email_outbound_attempts
  FOR EACH ROW EXECUTE FUNCTION crm.check_email_outbound_transition();
