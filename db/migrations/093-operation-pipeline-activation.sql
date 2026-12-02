CREATE TABLE crm.operation_pipeline_activation_heads (
  workspace_id text PRIMARY KEY REFERENCES crm.operation_pipeline_routing_drafts (workspace_id),
  current_sequence bigint NOT NULL CHECK (current_sequence > 0)
);

CREATE TABLE crm.operation_pipeline_activations (
  workspace_id text NOT NULL REFERENCES crm.operation_pipeline_activation_heads (workspace_id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  previous_sequence bigint GENERATED ALWAYS AS (NULLIF(sequence - 1, 0)) STORED,
  draft_revision bigint,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 2048),
  PRIMARY KEY (workspace_id, sequence),
  UNIQUE (workspace_id, command_id),
  UNIQUE (workspace_id, sequence, draft_revision),
  FOREIGN KEY (workspace_id, draft_revision)
    REFERENCES crm.operation_pipeline_routing_revisions (workspace_id, revision),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CONSTRAINT operation_pipeline_activation_previous_fk FOREIGN KEY (workspace_id, previous_sequence)
    REFERENCES crm.operation_pipeline_activations (workspace_id, sequence) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_pipeline_activation_heads ADD CONSTRAINT operation_pipeline_activation_current_fk
  FOREIGN KEY (workspace_id, current_sequence)
    REFERENCES crm.operation_pipeline_activations (workspace_id, sequence) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.check_pipeline_activation_head() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM crm.operation_pipeline_activation_heads h
    WHERE h.workspace_id=NEW.workspace_id AND h.current_sequence=(
      SELECT max(a.sequence) FROM crm.operation_pipeline_activations a WHERE a.workspace_id=h.workspace_id)
  ) THEN
    RAISE EXCEPTION 'A distribuição precisa apontar para a ativação mais recente.'
      USING ERRCODE = '23514', CONSTRAINT = 'operation_pipeline_activation_is_latest';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION crm.check_pipeline_activation_head() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.check_pipeline_activation_head() TO crm_runtime;
CREATE CONSTRAINT TRIGGER pipeline_activation_validate_head
  AFTER INSERT OR UPDATE ON crm.operation_pipeline_activation_heads
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.check_pipeline_activation_head();
CREATE CONSTRAINT TRIGGER pipeline_activation_validate_append
  AFTER INSERT ON crm.operation_pipeline_activations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.check_pipeline_activation_head();

ALTER TABLE crm.operation_pipeline_activation_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_pipeline_activation_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_pipeline_activation_head_read ON crm.operation_pipeline_activation_heads FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_pipeline_activation_head_insert ON crm.operation_pipeline_activation_heads FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY operation_pipeline_activation_head_update ON crm.operation_pipeline_activation_heads FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
ALTER TABLE crm.operation_pipeline_activations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_pipeline_activations FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_pipeline_activation_read ON crm.operation_pipeline_activations FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_pipeline_activation_execute ON crm.operation_pipeline_activations FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.operation_pipeline_activation_heads, crm.operation_pipeline_activations TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_pipeline_activation_heads, crm.operation_pipeline_activations TO crm_runtime;
GRANT UPDATE (current_sequence) ON crm.operation_pipeline_activation_heads TO crm_runtime;

ALTER TABLE crm.inbox_contact_addresses
  ADD COLUMN routing_activation_sequence bigint,
  ADD COLUMN routing_draft_revision bigint,
  ADD CONSTRAINT inbox_contact_routing_activation_coordinates CHECK (
    (routing_activation_sequence IS NULL AND routing_draft_revision IS NULL)
    OR (originated_in_postgres AND routing_activation_sequence IS NOT NULL AND routing_draft_revision IS NOT NULL)
  ),
  ADD CONSTRAINT inbox_contact_routing_activation_fk FOREIGN KEY (workspace_id, routing_activation_sequence, routing_draft_revision)
    REFERENCES crm.operation_pipeline_activations (workspace_id, sequence, draft_revision);
