CREATE TABLE crm.operation_task_import_keys (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  tasks_plan_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(tasks_plan_sha256) = 32),
  identity_key_id text NOT NULL CHECK (identity_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  UNIQUE (workspace_id, source_manifest_sha256, tasks_plan_sha256, identity_key_id),
  FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256)
);

CREATE TABLE crm.operation_tasks (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  tasks_plan_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  identity_key_id text NOT NULL,
  task_ordinal bigint NOT NULL CHECK (task_ordinal > 0),
  task_id_digest bytea NOT NULL CHECK (pg_catalog.octet_length(task_id_digest) = 32),
  suggestion_digest bytea CHECK (pg_catalog.octet_length(suggestion_digest) = 32),
  owner_user_id text NOT NULL,
  assignee_user_id text NOT NULL,
  contact_id bigint,
  status text NOT NULL CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
  task_version bigint NOT NULL CHECK (task_version > 0),
  due_at_ms bigint NOT NULL CHECK (due_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  alerts_paused boolean NOT NULL DEFAULT true CHECK (alerts_paused),
  batch_id uuid NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  domain text GENERATED ALWAYS AS ('tarefas-operacionais'::text) STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, source_manifest_sha256, task_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT operation_task_id_key UNIQUE (workspace_id, source_manifest_sha256, task_id_digest),
  CONSTRAINT operation_task_suggestion_key UNIQUE (workspace_id, source_manifest_sha256, suggestion_digest),
  CHECK (task_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CONSTRAINT operation_task_shared_manifest CHECK (
    tasks_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.operation-tasks",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT operation_task_scope_fk FOREIGN KEY (workspace_id, source_manifest_sha256, tasks_plan_sha256, identity_key_id)
    REFERENCES crm.operation_task_import_keys (workspace_id, source_manifest_sha256, tasks_plan_sha256, identity_key_id),
  CONSTRAINT operation_task_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, tasks_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT operation_task_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT operation_task_owner_fk FOREIGN KEY (workspace_id, identity_batch_id, owner_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id),
  CONSTRAINT operation_task_assignee_fk FOREIGN KEY (workspace_id, identity_batch_id, assignee_user_id)
    REFERENCES crm.imported_memberships (workspace_id, batch_id, user_id),
  CONSTRAINT operation_task_lead_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256)
);

ALTER TABLE crm.operation_task_import_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_task_import_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY operation_task_keys_select ON crm.operation_task_import_keys FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_keys_insert ON crm.operation_task_import_keys FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_tasks_select ON crm.operation_tasks FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_tasks_insert ON crm.operation_tasks FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.operation_task_import_keys, crm.operation_tasks TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_task_import_keys, crm.operation_tasks TO crm_runtime;
