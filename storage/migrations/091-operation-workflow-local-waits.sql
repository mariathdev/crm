CREATE TABLE crm.operation_workflow_local_waits (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  workflow_revision bigint NOT NULL,
  contact_id bigint NOT NULL,
  actor_user_id text NOT NULL,
  queued_at bigint NOT NULL CHECK (queued_at BETWEEN 0 AND 9007199254740991),
  due_at bigint NOT NULL CHECK (due_at BETWEEN queued_at + 1000 AND queued_at + 604800000 AND due_at <= 9007199254740991),
  state text NOT NULL CHECK (state IN ('pending','applied','blocked')),
  closed_at bigint CHECK (closed_at BETWEEN due_at AND 9007199254740991),
  attempt_count smallint NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 30),
  next_attempt_at bigint CHECK (next_attempt_at BETWEEN due_at AND 9007199254740991),
  applied_command_id uuid GENERATED ALWAYS AS (CASE WHEN state='applied' THEN command_id END) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  CHECK ((closed_at IS NULL) = (state='pending')),
  CHECK (state='pending' OR next_attempt_at IS NULL),
  PRIMARY KEY (workspace_id, command_id),
  UNIQUE (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, applied_command_id),
  CONSTRAINT operation_workflow_local_wait_revision_fk FOREIGN KEY (workspace_id, workflow_id, workflow_revision)
    REFERENCES crm.operation_workflow_draft_revisions (workspace_id, workflow_id, revision),
  CONSTRAINT operation_workflow_local_wait_contact_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_contact_display (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id)
);

ALTER TABLE crm.operation_workflow_local_runs ADD COLUMN wait_command_id uuid;
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_wait_command_check
  CHECK (wait_command_id IS NULL OR wait_command_id=command_id);
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_wait_anchor
  UNIQUE (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, wait_command_id);
ALTER TABLE crm.operation_workflow_local_waits ADD CONSTRAINT operation_workflow_local_wait_result_fk
  FOREIGN KEY (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, applied_command_id)
  REFERENCES crm.operation_workflow_local_runs (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, wait_command_id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT operation_workflow_local_run_wait_fk
  FOREIGN KEY (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, wait_command_id)
  REFERENCES crm.operation_workflow_local_waits (workspace_id, command_id, workflow_id, workflow_revision, contact_id, actor_user_id, applied_command_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX operation_workflow_local_wait_due
  ON crm.operation_workflow_local_waits (workspace_id, (COALESCE(next_attempt_at,due_at)), command_id) WHERE state='pending';
CREATE UNIQUE INDEX operation_workflow_local_wait_one_pending
  ON crm.operation_workflow_local_waits (workspace_id, workflow_id, workflow_revision, contact_id, actor_user_id) WHERE state='pending';
CREATE INDEX operation_workflow_local_wait_actor_history
  ON crm.operation_workflow_local_waits (workspace_id, workflow_id, workflow_revision, contact_id, actor_user_id, queued_at DESC, command_id DESC);
ALTER TABLE crm.operation_workflow_local_waits ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_workflow_local_waits FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_workflow_local_wait_read ON crm.operation_workflow_local_waits FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_workflow_local_wait_enqueue ON crm.operation_workflow_local_waits FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state='pending');
CREATE POLICY operation_workflow_local_wait_resolve ON crm.operation_workflow_local_waits FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state='pending')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND (state IN ('applied','blocked') OR next_attempt_at IS NOT NULL));
GRANT SELECT ON crm.operation_workflow_local_waits TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_workflow_local_waits TO crm_runtime;
GRANT UPDATE (state, closed_at, attempt_count, next_attempt_at, key_id, nonce, tag, ciphertext)
  ON crm.operation_workflow_local_waits TO crm_runtime;
