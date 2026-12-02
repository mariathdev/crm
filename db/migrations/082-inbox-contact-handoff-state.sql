CREATE TABLE crm.inbox_contact_handoff_state (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id, contact_id),
  CONSTRAINT inbox_contact_handoff_current_fk FOREIGN KEY (workspace_id, contact_id, current_revision)
    REFERENCES crm.inbox_contact_handoff_revisions (workspace_id, contact_id, revision)
    DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.inbox_contact_handoff_revisions NO FORCE ROW LEVEL SECURITY;
INSERT INTO crm.inbox_contact_handoff_state (workspace_id,contact_id,current_revision)
  SELECT workspace_id,contact_id,max(revision) FROM crm.inbox_contact_handoff_revisions GROUP BY workspace_id,contact_id;
SET CONSTRAINTS crm.inbox_contact_handoff_current_fk IMMEDIATE;
ALTER TABLE crm.inbox_contact_handoff_revisions FORCE ROW LEVEL SECURITY;

ALTER TABLE crm.inbox_contact_handoff_revisions
  ADD CONSTRAINT inbox_contact_handoff_state_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_contact_handoff_state (workspace_id, contact_id) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.require_inbox_contact_handoff_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NEW.current_revision <> OLD.current_revision + 1 THEN
    RAISE EXCEPTION 'A revisão de atendimento deve avançar uma posição' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER inbox_contact_handoff_step BEFORE UPDATE OF current_revision ON crm.inbox_contact_handoff_state
  FOR EACH ROW EXECUTE FUNCTION crm.require_inbox_contact_handoff_step();

CREATE FUNCTION crm.require_inbox_contact_handoff_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.inbox_contact_handoff_state
    WHERE workspace_id=NEW.workspace_id AND contact_id=NEW.contact_id AND current_revision>=NEW.revision) THEN
    RAISE EXCEPTION 'A revisão de atendimento exige o estado vigente correspondente'
      USING ERRCODE='23514', CONSTRAINT='inbox_contact_handoff_revision_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER inbox_contact_handoff_revision_head AFTER INSERT ON crm.inbox_contact_handoff_revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_inbox_contact_handoff_head();

ALTER TABLE crm.inbox_contact_handoff_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_handoff_state FORCE ROW LEVEL SECURITY;

CREATE POLICY inbox_contact_handoff_state_read ON crm.inbox_contact_handoff_state FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_contact_handoff_state_create ON crm.inbox_contact_handoff_state FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY inbox_contact_handoff_state_advance ON crm.inbox_contact_handoff_state FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());

GRANT SELECT ON crm.inbox_contact_handoff_state TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_handoff_state TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.inbox_contact_handoff_state TO crm_runtime;
