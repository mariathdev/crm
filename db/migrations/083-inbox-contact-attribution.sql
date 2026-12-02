CREATE TABLE crm.inbox_contact_attribution_state (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_display (workspace_id, contact_id)
);

CREATE TABLE crm.inbox_contact_attribution_entries (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  previous_revision bigint GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  command_id uuid NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 65536),
  PRIMARY KEY (workspace_id, contact_id, revision),
  UNIQUE (workspace_id, command_id),
  CONSTRAINT inbox_attribution_state_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_contact_attribution_state (workspace_id, contact_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT inbox_attribution_previous_fk FOREIGN KEY (workspace_id, contact_id, previous_revision)
    REFERENCES crm.inbox_contact_attribution_entries (workspace_id, contact_id, revision) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.inbox_contact_attribution_state ADD CONSTRAINT inbox_attribution_current_fk
  FOREIGN KEY (workspace_id, contact_id, current_revision)
  REFERENCES crm.inbox_contact_attribution_entries (workspace_id, contact_id, revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.require_inbox_attribution_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NEW.current_revision <> OLD.current_revision + 1 THEN
    RAISE EXCEPTION 'A origem deve avançar uma revisão' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER inbox_attribution_step BEFORE UPDATE OF current_revision ON crm.inbox_contact_attribution_state
  FOR EACH ROW EXECUTE FUNCTION crm.require_inbox_attribution_step();

CREATE FUNCTION crm.require_inbox_attribution_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.inbox_contact_attribution_state
    WHERE workspace_id=NEW.workspace_id AND contact_id=NEW.contact_id AND current_revision>=NEW.revision) THEN
    RAISE EXCEPTION 'A origem exige a revisão vigente correspondente'
      USING ERRCODE='23514', CONSTRAINT='inbox_attribution_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER inbox_attribution_head AFTER INSERT ON crm.inbox_contact_attribution_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_inbox_attribution_head();

ALTER TABLE crm.inbox_contact_attribution_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_attribution_state FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_attribution_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_attribution_entries FORCE ROW LEVEL SECURITY;

CREATE POLICY inbox_attribution_state_read ON crm.inbox_contact_attribution_state FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_attribution_state_create ON crm.inbox_contact_attribution_state FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY inbox_attribution_state_advance ON crm.inbox_contact_attribution_state FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY inbox_attribution_entries_read ON crm.inbox_contact_attribution_entries FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_attribution_entries_append ON crm.inbox_contact_attribution_entries FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());

GRANT SELECT ON crm.inbox_contact_attribution_state, crm.inbox_contact_attribution_entries TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_attribution_state, crm.inbox_contact_attribution_entries TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.inbox_contact_attribution_state TO crm_runtime;
