CREATE TABLE crm.operation_pipeline_routing_drafts (
  workspace_id text PRIMARY KEY REFERENCES crm.auth_workspace_catalog (id),
  catalog_batch_id uuid NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision > 0),
  FOREIGN KEY (workspace_id, catalog_batch_id) REFERENCES crm.import_batches (workspace_id, batch_id)
);

CREATE TABLE crm.operation_pipeline_routing_revisions (
  workspace_id text NOT NULL REFERENCES crm.operation_pipeline_routing_drafts (workspace_id),
  revision bigint NOT NULL CHECK (revision > 0),
  previous_revision bigint GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 262144),
  PRIMARY KEY (workspace_id, revision),
  UNIQUE (workspace_id, command_id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CONSTRAINT pipeline_routing_draft_previous_revision_fk FOREIGN KEY (workspace_id, previous_revision)
    REFERENCES crm.operation_pipeline_routing_revisions (workspace_id, revision) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_pipeline_routing_drafts ADD CONSTRAINT pipeline_routing_draft_revision_fk
  FOREIGN KEY (workspace_id, current_revision)
  REFERENCES crm.operation_pipeline_routing_revisions (workspace_id, revision) DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.check_pipeline_routing_draft_head() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM crm.operation_pipeline_routing_drafts d
    WHERE d.workspace_id=NEW.workspace_id AND d.current_revision=(
      SELECT max(r.revision) FROM crm.operation_pipeline_routing_revisions r WHERE r.workspace_id=d.workspace_id)
  ) THEN
    RAISE EXCEPTION 'O rascunho precisa apontar para a revisão mais recente.'
      USING ERRCODE = '23514', CONSTRAINT = 'pipeline_routing_draft_is_latest';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION crm.check_pipeline_routing_draft_head() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.check_pipeline_routing_draft_head() TO crm_runtime;

CREATE CONSTRAINT TRIGGER pipeline_routing_validate_draft_head
  AFTER INSERT OR UPDATE ON crm.operation_pipeline_routing_drafts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.check_pipeline_routing_draft_head();
CREATE CONSTRAINT TRIGGER pipeline_routing_validate_revision_append
  AFTER INSERT ON crm.operation_pipeline_routing_revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.check_pipeline_routing_draft_head();

ALTER TABLE crm.operation_pipeline_routing_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_pipeline_routing_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_pipeline_routing_draft_read ON crm.operation_pipeline_routing_drafts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_pipeline_routing_draft_insert ON crm.operation_pipeline_routing_drafts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
CREATE POLICY operation_pipeline_routing_draft_advance ON crm.operation_pipeline_routing_drafts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());

ALTER TABLE crm.operation_pipeline_routing_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_pipeline_routing_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_pipeline_routing_revision_read ON crm.operation_pipeline_routing_revisions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_pipeline_routing_revision_append ON crm.operation_pipeline_routing_revisions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());

GRANT SELECT ON crm.operation_pipeline_routing_drafts, crm.operation_pipeline_routing_revisions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_pipeline_routing_drafts, crm.operation_pipeline_routing_revisions TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.operation_pipeline_routing_drafts TO crm_runtime;
