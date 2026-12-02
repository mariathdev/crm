CREATE TABLE crm.inbox_native_handling_heads (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  last_session bigint NOT NULL CHECK (last_session > 0),
  PRIMARY KEY (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_display (workspace_id, contact_id)
);

CREATE TABLE crm.inbox_native_handling_sessions (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  sequence bigint NOT NULL CHECK (sequence > 0),
  previous_sequence bigint GENERATED ALWAYS AS (NULLIF(sequence - 1, 0)) STORED,
  opened_day date NOT NULL,
  opened_key_id text NOT NULL CHECK (opened_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  opened_nonce bytea NOT NULL CHECK (pg_catalog.octet_length(opened_nonce) = 12),
  opened_tag bytea NOT NULL CHECK (pg_catalog.octet_length(opened_tag) = 16),
  opened_ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(opened_ciphertext) BETWEEN 2 AND 1024),
  closed_key_id text CHECK (closed_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  closed_day date CHECK (closed_day >= opened_day),
  closed_nonce bytea CHECK (pg_catalog.octet_length(closed_nonce) = 12),
  closed_tag bytea CHECK (pg_catalog.octet_length(closed_tag) = 16),
  closed_ciphertext bytea CHECK (pg_catalog.octet_length(closed_ciphertext) BETWEEN 2 AND 1024),
  CHECK (pg_catalog.num_nonnulls(closed_key_id, closed_day, closed_nonce, closed_tag, closed_ciphertext) IN (0, 5)),
  PRIMARY KEY (workspace_id, contact_id, sequence),
  CONSTRAINT inbox_native_handling_session_head_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_native_handling_heads (workspace_id, contact_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT inbox_native_handling_session_previous_fk FOREIGN KEY (workspace_id, contact_id, previous_sequence)
    REFERENCES crm.inbox_native_handling_sessions (workspace_id, contact_id, sequence) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.inbox_native_handling_heads ADD CONSTRAINT inbox_native_handling_head_session_fk
  FOREIGN KEY (workspace_id, contact_id, last_session) REFERENCES crm.inbox_native_handling_sessions (workspace_id, contact_id, sequence)
  DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX inbox_native_handling_one_open
  ON crm.inbox_native_handling_sessions (workspace_id, contact_id) WHERE closed_key_id IS NULL;
CREATE INDEX inbox_native_handling_period
  ON crm.inbox_native_handling_sessions (workspace_id, contact_id, opened_day, closed_day);

CREATE FUNCTION crm.require_native_handling_head_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NEW.last_session::numeric <> OLD.last_session::numeric + 1 THEN
    RAISE EXCEPTION 'O marcador de sessão deve avançar uma posição' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER inbox_native_handling_head_step BEFORE UPDATE OF last_session ON crm.inbox_native_handling_heads
  FOR EACH ROW EXECUTE FUNCTION crm.require_native_handling_head_step();

CREATE FUNCTION crm.require_native_handling_current_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.inbox_native_handling_heads head WHERE head.workspace_id=NEW.workspace_id
      AND head.contact_id=NEW.contact_id AND head.last_session=(
        SELECT pg_catalog.max(session.sequence) FROM crm.inbox_native_handling_sessions session
        WHERE session.workspace_id=NEW.workspace_id AND session.contact_id=NEW.contact_id)) THEN
    RAISE EXCEPTION 'O marcador de atendimento diverge da última sessão'
      USING ERRCODE = '23514', CONSTRAINT = 'inbox_native_handling_current_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER inbox_native_handling_current_head AFTER INSERT OR UPDATE OF last_session
  ON crm.inbox_native_handling_heads DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_native_handling_current_head();
CREATE CONSTRAINT TRIGGER inbox_native_handling_current_session AFTER INSERT
  ON crm.inbox_native_handling_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_native_handling_current_head();

ALTER TABLE crm.inbox_native_handling_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_native_handling_heads FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_native_handling_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_native_handling_sessions FORCE ROW LEVEL SECURITY;

CREATE POLICY inbox_native_handling_head_read ON crm.inbox_native_handling_heads FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_native_handling_head_start ON crm.inbox_native_handling_heads FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY inbox_native_handling_head_advance ON crm.inbox_native_handling_heads FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY inbox_native_handling_session_read ON crm.inbox_native_handling_sessions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_native_handling_session_start ON crm.inbox_native_handling_sessions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND closed_key_id IS NULL);
CREATE POLICY inbox_native_handling_session_close ON crm.inbox_native_handling_sessions FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock() AND closed_key_id IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock() AND closed_key_id IS NOT NULL);

GRANT SELECT, INSERT ON crm.inbox_native_handling_heads, crm.inbox_native_handling_sessions TO crm_runtime;
GRANT SELECT ON crm.inbox_native_handling_heads, crm.inbox_native_handling_sessions TO crm_backup;
GRANT UPDATE (last_session) ON crm.inbox_native_handling_heads TO crm_runtime;
GRANT UPDATE (closed_key_id, closed_day, closed_nonce, closed_tag, closed_ciphertext) ON crm.inbox_native_handling_sessions TO crm_runtime;
