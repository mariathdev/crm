CREATE TABLE crm.operation_calendar_events (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  owner_user_id text NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision>0),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,owner_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id)
);

CREATE TABLE crm.operation_calendar_event_revisions (
  workspace_id text NOT NULL,
  event_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision>0),
  previous_revision bigint GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  calendar_id uuid NOT NULL,
  contact_id bigint,
  start_at_ms bigint NOT NULL CHECK (start_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  end_at_ms bigint NOT NULL CHECK (end_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  status text NOT NULL CHECK (status IN ('scheduled','tentative','cancelled')),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 65536),
  PRIMARY KEY (workspace_id,event_id,revision),
  UNIQUE (workspace_id,command_id),
  CHECK (end_at_ms>start_at_ms AND end_at_ms-start_at_ms<=2678400000),
  FOREIGN KEY (workspace_id,event_id) REFERENCES crm.operation_calendar_events (workspace_id,id),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id),
  FOREIGN KEY (workspace_id,calendar_id) REFERENCES crm.operation_calendars (workspace_id,id),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES crm.inbox_contact_authority (workspace_id,contact_id),
  CONSTRAINT operation_event_previous_revision_fk FOREIGN KEY (workspace_id,event_id,previous_revision)
    REFERENCES crm.operation_calendar_event_revisions (workspace_id,event_id,revision) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_calendar_events ADD CONSTRAINT operation_event_current_revision_fk
  FOREIGN KEY (workspace_id,id,current_revision)
  REFERENCES crm.operation_calendar_event_revisions (workspace_id,event_id,revision) DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX operation_event_calendar_time_idx ON crm.operation_calendar_event_revisions
  (workspace_id,calendar_id,start_at_ms,event_id,revision);
CREATE INDEX operation_event_contact_idx ON crm.operation_calendar_event_revisions
  (workspace_id,contact_id,start_at_ms,event_id,revision) WHERE contact_id IS NOT NULL;

CREATE FUNCTION crm.require_operation_event_revision_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NEW.current_revision::numeric <> OLD.current_revision::numeric + 1 THEN
    RAISE EXCEPTION 'A revisão de compromisso deve avançar uma posição' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER operation_event_revision_step BEFORE UPDATE OF current_revision ON crm.operation_calendar_events
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_event_revision_step();

CREATE FUNCTION crm.require_operation_event_revision_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.operation_calendar_events
    WHERE workspace_id=NEW.workspace_id AND id=NEW.event_id AND current_revision>=NEW.revision) THEN
    RAISE EXCEPTION 'A revisão de compromisso exige o registro atual correspondente'
      USING ERRCODE='23514', CONSTRAINT='operation_event_revision_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER operation_event_revision_head AFTER INSERT ON crm.operation_calendar_event_revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_operation_event_revision_head();

ALTER TABLE crm.operation_calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_calendar_events FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_calendar_event_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_calendar_event_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_calendar_events_select ON crm.operation_calendar_events FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_calendar_events_insert ON crm.operation_calendar_events FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_calendar_events_advance ON crm.operation_calendar_events FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_calendar_event_revisions_select ON crm.operation_calendar_event_revisions FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_calendar_event_revisions_insert ON crm.operation_calendar_event_revisions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.operation_calendar_events,crm.operation_calendar_event_revisions TO crm_runtime,crm_backup;
GRANT INSERT ON crm.operation_calendar_events,crm.operation_calendar_event_revisions TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.operation_calendar_events TO crm_runtime;
