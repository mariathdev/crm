ALTER TABLE crm.operation_task_revisions ADD CONSTRAINT operation_task_revision_assignee_key
  UNIQUE (workspace_id, task_id, revision, assignee_user_id);
CREATE INDEX operation_task_revisions_due ON crm.operation_task_revisions (workspace_id,due_at_ms,task_id,revision)
  WHERE status IN ('open','in_progress');

CREATE TABLE crm.operation_task_notifications (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  task_id uuid NOT NULL,
  task_revision bigint NOT NULL CHECK (task_revision > 0),
  recipient_user_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('due_soon','overdue')),
  created_at_ms bigint NOT NULL CHECK (created_at_ms BETWEEN 1 AND 8640000000000000),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,id,recipient_user_id),
  UNIQUE (workspace_id,task_id,task_revision,type),
  CONSTRAINT operation_task_notification_revision_fk FOREIGN KEY (workspace_id,task_id,task_revision,recipient_user_id)
    REFERENCES crm.operation_task_revisions (workspace_id,task_id,revision,assignee_user_id)
);
CREATE INDEX operation_task_notifications_recipient ON crm.operation_task_notifications (workspace_id,recipient_user_id,created_at_ms DESC,id);

CREATE TABLE crm.operation_task_notification_reads (
  workspace_id text NOT NULL,
  notification_id uuid NOT NULL,
  recipient_user_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  PRIMARY KEY (workspace_id,notification_id),
  CONSTRAINT operation_task_notification_read_fk FOREIGN KEY (workspace_id,notification_id,recipient_user_id)
    REFERENCES crm.operation_task_notifications (workspace_id,id,recipient_user_id)
);

ALTER TABLE crm.operation_task_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_task_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_task_notifications_select ON crm.operation_task_notifications FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_notifications_insert ON crm.operation_task_notifications FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
ALTER TABLE crm.operation_task_notification_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_task_notification_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_task_notification_reads_select ON crm.operation_task_notification_reads FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_notification_reads_insert ON crm.operation_task_notification_reads FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
GRANT SELECT ON crm.operation_task_notifications, crm.operation_task_notification_reads TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_task_notifications, crm.operation_task_notification_reads TO crm_runtime;
