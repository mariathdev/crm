ALTER TABLE crm.operation_tasks
  ADD CONSTRAINT operation_task_alert_reference_key
    UNIQUE (workspace_id, source_manifest_sha256, task_ordinal, tasks_plan_sha256, task_version, status, assignee_user_id);

CREATE TABLE crm.operation_alerts (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  tasks_plan_sha256 bytea NOT NULL,
  alerts_plan_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  alert_ordinal bigint NOT NULL CHECK (alert_ordinal > 0),
  task_ordinal bigint NOT NULL,
  source_task_version bigint NOT NULL,
  source_task_status text NOT NULL,
  source_task_assignee_id text NOT NULL,
  recipient_user_id text NOT NULL,
  alert_version bigint NOT NULL CHECK (alert_version > 0),
  alert_type text NOT NULL CHECK (alert_type IN ('due_soon', 'overdue')),
  created_at_ms bigint NOT NULL CHECK (created_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  read_at_ms bigint CHECK (read_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  disposition text GENERATED ALWAYS AS (
    CASE
      WHEN alert_version > source_task_version THEN 'future'
      WHEN source_task_status IN ('done', 'cancelled') THEN 'terminal'
      WHEN alert_version < source_task_version THEN 'superseded'
      ELSE 'current'
    END
  ) STORED,
  dispatch_paused boolean NOT NULL DEFAULT true CHECK (dispatch_paused),
  domain text GENERATED ALWAYS AS ('alertas-operacionais'::text) STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, alert_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT operation_alert_version_key UNIQUE (workspace_id, source_manifest_sha256, task_ordinal, alert_version, alert_type),
  CHECK (alert_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK (alert_version <> source_task_version OR recipient_user_id = source_task_assignee_id),
  CONSTRAINT operation_alert_shared_manifest CHECK (
    tasks_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.operation-tasks",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
    AND alerts_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.operation-alerts",1,"' || pg_catalog.encode(tasks_plan_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT operation_alert_task_fk FOREIGN KEY (workspace_id, source_manifest_sha256, task_ordinal, tasks_plan_sha256,
    source_task_version, source_task_status, source_task_assignee_id)
    REFERENCES crm.operation_tasks (workspace_id, source_manifest_sha256, task_ordinal, tasks_plan_sha256, task_version, status, assignee_user_id),
  CONSTRAINT operation_alert_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, alerts_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT operation_alert_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT operation_alert_recipient_fk FOREIGN KEY (workspace_id, identity_batch_id, recipient_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id)
);

ALTER TABLE crm.operation_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_alerts FORCE ROW LEVEL SECURITY;

CREATE POLICY operation_alerts_select ON crm.operation_alerts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_alerts_insert ON crm.operation_alerts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.operation_alerts TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_alerts TO crm_runtime;
