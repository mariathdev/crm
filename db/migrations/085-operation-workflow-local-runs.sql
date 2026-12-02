CREATE TABLE crm.operation_workflow_local_runs (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  workflow_revision bigint NOT NULL,
  contact_id bigint NOT NULL,
  label_revision bigint NOT NULL,
  actor_user_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  PRIMARY KEY (workspace_id, command_id),
  UNIQUE (workspace_id, contact_id, command_id),
  CONSTRAINT operation_workflow_local_run_revision_fk FOREIGN KEY (workspace_id, workflow_id, workflow_revision)
    REFERENCES crm.operation_workflow_draft_revisions (workspace_id, workflow_id, revision),
  CONSTRAINT operation_workflow_local_run_contact_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_contact_display (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id)
);

ALTER TABLE crm.inbox_contact_label_history ADD COLUMN workflow_run_command_id uuid;
ALTER TABLE crm.inbox_contact_label_history ADD CONSTRAINT inbox_contact_label_workflow_anchor
  UNIQUE (workspace_id, contact_id, revision, workflow_run_command_id);
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_label_fk
  FOREIGN KEY (workspace_id, contact_id, label_revision, command_id)
    REFERENCES crm.inbox_contact_label_history (workspace_id, contact_id, revision, workflow_run_command_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.inbox_contact_label_history ADD CONSTRAINT inbox_contact_label_workflow_receipt_fk
  FOREIGN KEY (workspace_id, contact_id, workflow_run_command_id)
    REFERENCES crm.operation_workflow_local_runs (workspace_id, contact_id, command_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.operation_workflow_local_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_workflow_local_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_workflow_local_runs_read ON crm.operation_workflow_local_runs FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_local_runs_append ON crm.operation_workflow_local_runs FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.operation_workflow_local_runs TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_workflow_local_runs TO crm_runtime;
