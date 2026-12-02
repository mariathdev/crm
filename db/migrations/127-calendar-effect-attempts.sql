ALTER TABLE crm.calendar_effect_outbox ADD COLUMN attempt_id uuid,
  ADD CONSTRAINT calendar_effect_outbox_attempt_coordinates UNIQUE (workspace_id,id,attempt_id);

CREATE TABLE crm.calendar_effect_attempts (
  workspace_id text NOT NULL,
  publication_id uuid NOT NULL,
  id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('started','confirmed','uncertain','cancelled')),
  started_at timestamptz NOT NULL CHECK (pg_catalog.isfinite(started_at)),
  ended_at timestamptz CHECK (pg_catalog.isfinite(ended_at) AND ended_at>=started_at),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  CHECK ((state='started')=(ended_at IS NULL)),
  PRIMARY KEY (workspace_id,publication_id),
  UNIQUE (workspace_id,id),
  UNIQUE (workspace_id,publication_id,id),
  CONSTRAINT calendar_attempt_publication_fk FOREIGN KEY (workspace_id,publication_id,id)
    REFERENCES crm.calendar_effect_outbox(workspace_id,id,attempt_id) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.calendar_effect_outbox ADD CONSTRAINT calendar_publication_required_attempt_fk
  FOREIGN KEY (workspace_id,id,attempt_id) REFERENCES crm.calendar_effect_attempts(workspace_id,publication_id,id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.keep_calendar_publication_attempt() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
    AND (OLD.attempt_id IS NOT NULL OR NEW.attempt_id IS NULL OR OLD.state<>'queued' OR NEW.state<>'queued') THEN
    RAISE EXCEPTION 'A tentativa de publicação de agenda deve ser atribuída uma vez'
      USING ERRCODE='23514', CONSTRAINT='calendar_publication_attempt_once';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER calendar_publication_attempt_once BEFORE UPDATE OF attempt_id ON crm.calendar_effect_outbox
  FOR EACH ROW EXECUTE FUNCTION crm.keep_calendar_publication_attempt();

CREATE POLICY calendar_effect_pin_attempt ON crm.calendar_effect_outbox FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued' AND attempt_id IS NULL)
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued' AND attempt_id IS NOT NULL);
GRANT UPDATE (attempt_id) ON crm.calendar_effect_outbox TO crm_runtime;

CREATE INDEX calendar_effect_attempts_expiring ON crm.calendar_effect_attempts(workspace_id,started_at,id)
  WHERE state='started';
ALTER TABLE crm.calendar_effect_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_effect_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY calendar_effect_attempts_read ON crm.calendar_effect_attempts FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY calendar_effect_attempts_start ON crm.calendar_effect_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state IN ('started','cancelled')
    AND EXISTS (SELECT 1 FROM crm.calendar_effect_outbox outbox WHERE outbox.workspace_id=calendar_effect_attempts.workspace_id
      AND outbox.id=calendar_effect_attempts.publication_id AND outbox.attempt_id=calendar_effect_attempts.id AND outbox.state='queued'));
CREATE POLICY calendar_effect_attempts_finish ON crm.calendar_effect_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='started')
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state IN ('confirmed','uncertain','cancelled'));
GRANT SELECT ON crm.calendar_effect_attempts TO crm_runtime,crm_backup;
GRANT INSERT ON crm.calendar_effect_attempts TO crm_runtime;
GRANT UPDATE (state,ended_at,envelope_version,key_id,nonce,tag,ciphertext) ON crm.calendar_effect_attempts TO crm_runtime;
