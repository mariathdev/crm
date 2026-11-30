ALTER TABLE crm.operation_workflow_local_runs
  ADD COLUMN publication_id uuid,
  DROP CONSTRAINT operation_workflow_local_run_wait_messages_check,
  ADD CONSTRAINT operation_workflow_local_run_publication_check CHECK (
    (label_revision IS NOT NULL OR stage_step OR message_id IS NOT NULL OR publication_id IS NOT NULL)
    AND (stage_revision IS NULL OR stage_step)
    AND (message_id IS NULL OR message_id>0)
    AND (publication_id IS NULL OR (publication_id=command_id AND label_revision IS NULL AND NOT stage_step
      AND message_id IS NULL AND wait_command_id IS NULL))
  ),
  ADD CONSTRAINT workflow_run_publication_coordinates
    UNIQUE (workspace_id,workflow_id,workflow_revision,contact_id,actor_user_id,publication_id);

CREATE TABLE crm.workflow_http_outbox (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  workflow_revision bigint NOT NULL CHECK (workflow_revision>0),
  contact_id bigint NOT NULL CHECK (contact_id>0),
  actor_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','paused')),
  created_at timestamptz NOT NULL CHECK (pg_catalog.isfinite(created_at)),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT workflow_http_outbox_coordinates UNIQUE (workspace_id,workflow_id,workflow_revision,contact_id,actor_id,id),
  CONSTRAINT workflow_http_run_fk FOREIGN KEY (workspace_id,workflow_id,workflow_revision,contact_id,actor_id,id)
    REFERENCES crm.operation_workflow_local_runs (workspace_id,workflow_id,workflow_revision,contact_id,actor_user_id,publication_id)
    DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_workflow_local_runs ADD CONSTRAINT workflow_run_required_publication_fk
  FOREIGN KEY (workspace_id,workflow_id,workflow_revision,contact_id,actor_user_id,publication_id)
  REFERENCES crm.workflow_http_outbox (workspace_id,workflow_id,workflow_revision,contact_id,actor_id,id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX workflow_http_queued_on_workspace ON crm.workflow_http_outbox(workspace_id,created_at,id) WHERE state='queued';
ALTER TABLE crm.workflow_http_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workflow_http_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY workflow_http_read ON crm.workflow_http_outbox FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY workflow_http_enqueue ON crm.workflow_http_outbox FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued');
CREATE POLICY workflow_http_pause ON crm.workflow_http_outbox FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued')
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='paused');
GRANT SELECT ON crm.workflow_http_outbox TO crm_runtime,crm_backup;
GRANT INSERT ON crm.workflow_http_outbox TO crm_runtime;
GRANT UPDATE (state,envelope_version,key_id,nonce,tag,ciphertext) ON crm.workflow_http_outbox TO crm_runtime;
