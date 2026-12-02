CREATE TABLE crm.operation_workflow_drafts (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog (id),
  id uuid NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision > 0),
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE crm.operation_workflow_draft_revisions (
  workspace_id text NOT NULL,
  workflow_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  previous_revision bigint GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  retired boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 2097152),
  summary_key_id text NOT NULL CHECK (summary_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  summary_nonce bytea NOT NULL CHECK (pg_catalog.octet_length(summary_nonce) = 12),
  summary_tag bytea NOT NULL CHECK (pg_catalog.octet_length(summary_tag) = 16),
  summary_ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(summary_ciphertext) BETWEEN 2 AND 2048),
  PRIMARY KEY (workspace_id, workflow_id, revision),
  UNIQUE (workspace_id, command_id),
  FOREIGN KEY (workspace_id, workflow_id) REFERENCES crm.operation_workflow_drafts (workspace_id, id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  CONSTRAINT operation_workflow_draft_predecessor_fk FOREIGN KEY (workspace_id, workflow_id, previous_revision)
    REFERENCES crm.operation_workflow_draft_revisions (workspace_id, workflow_id, revision) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_workflow_drafts ADD CONSTRAINT operation_workflow_draft_current_fk
  FOREIGN KEY (workspace_id, id, current_revision) REFERENCES crm.operation_workflow_draft_revisions (workspace_id, workflow_id, revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.require_operation_workflow_draft_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NEW.current_revision::numeric <> OLD.current_revision::numeric + 1 THEN
    RAISE EXCEPTION 'Uma revisão de automação deve avançar uma posição' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER operation_workflow_draft_step BEFORE UPDATE OF current_revision ON crm.operation_workflow_drafts
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_workflow_draft_step();

CREATE FUNCTION crm.require_operation_workflow_draft_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.operation_workflow_drafts
      WHERE workspace_id = NEW.workspace_id AND id = NEW.workflow_id AND current_revision >= NEW.revision) THEN
    RAISE EXCEPTION 'A revisão da automação exige seu registro atual'
      USING ERRCODE = '23514', CONSTRAINT = 'operation_workflow_draft_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER operation_workflow_draft_head AFTER INSERT ON crm.operation_workflow_draft_revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_operation_workflow_draft_head();

ALTER TABLE crm.operation_workflow_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_workflow_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_workflow_draft_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_workflow_draft_revisions FORCE ROW LEVEL SECURITY;

CREATE POLICY operation_workflow_drafts_select ON crm.operation_workflow_drafts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_drafts_insert ON crm.operation_workflow_drafts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_drafts_advance ON crm.operation_workflow_drafts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_draft_revisions_select ON crm.operation_workflow_draft_revisions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_draft_revisions_insert ON crm.operation_workflow_draft_revisions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
GRANT SELECT ON crm.operation_workflow_drafts, crm.operation_workflow_draft_revisions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_workflow_drafts, crm.operation_workflow_draft_revisions TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.operation_workflow_drafts TO crm_runtime;
