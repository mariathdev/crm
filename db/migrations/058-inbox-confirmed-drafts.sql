CREATE TABLE crm.inbox_confirmed_drafts (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  job_id uuid NOT NULL,
  message_id bigint NOT NULL,
  PRIMARY KEY (workspace_id, contact_id),
  UNIQUE (workspace_id, job_id),
  UNIQUE (workspace_id, message_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_display (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, job_id) REFERENCES crm.send_attempts (workspace_id, intent_id),
  FOREIGN KEY (workspace_id, message_id) REFERENCES crm.messages (workspace_id, id)
);
ALTER TABLE crm.inbox_confirmed_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_confirmed_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_confirmed_drafts_read ON crm.inbox_confirmed_drafts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_confirmed_drafts_insert ON crm.inbox_confirmed_drafts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_confirmed_drafts TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_confirmed_drafts TO crm_runtime;

CREATE FUNCTION crm.require_confirmed_draft_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM crm.messages message
    JOIN crm.send_intents job ON job.workspace_id=message.workspace_id AND job.id=NEW.job_id AND job.state='confirmed'
    JOIN crm.send_attempts attempt ON attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id
      AND attempt.lease_id=job.lease_id AND attempt.confirmed_at IS NOT NULL
    WHERE message.workspace_id=NEW.workspace_id AND message.id=NEW.message_id
      AND message.contact_id=NEW.contact_id AND message.direction='out'
  ) THEN
    RAISE EXCEPTION 'O consumo do rascunho exige mensagem e recibo de envio confirmados.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER inbox_draft_confirmation AFTER INSERT ON crm.inbox_confirmed_drafts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_confirmed_draft_evidence();
