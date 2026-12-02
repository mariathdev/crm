ALTER TABLE crm.operation_calendar_event_revisions
  ADD COLUMN publication_id uuid,
  ADD CONSTRAINT calendar_revision_publication_identity CHECK (publication_id IS NULL OR publication_id=command_id),
  ADD CONSTRAINT calendar_revision_publication_coordinates
    UNIQUE (workspace_id,event_id,revision,actor_user_id,calendar_id,status,publication_id);

CREATE TABLE crm.calendar_effect_outbox (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_revision bigint NOT NULL CHECK (event_revision>0),
  actor_id text NOT NULL,
  calendar_id uuid NOT NULL,
  event_status text NOT NULL CHECK (event_status IN ('scheduled','tentative','cancelled')),
  state text NOT NULL CHECK (state IN ('queued','paused')),
  created_at timestamptz NOT NULL CHECK (pg_catalog.isfinite(created_at)),
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,event_id,event_revision),
  CONSTRAINT calendar_effect_outbox_coordinates UNIQUE (workspace_id,event_id,event_revision,actor_id,calendar_id,event_status,id),
  CONSTRAINT calendar_effect_revision_fk FOREIGN KEY (workspace_id,event_id,event_revision,actor_id,calendar_id,event_status,id)
    REFERENCES crm.operation_calendar_event_revisions (workspace_id,event_id,revision,actor_user_id,calendar_id,status,publication_id)
    DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_calendar_event_revisions ADD CONSTRAINT calendar_revision_required_publication_fk
  FOREIGN KEY (workspace_id,event_id,revision,actor_user_id,calendar_id,status,publication_id)
  REFERENCES crm.calendar_effect_outbox (workspace_id,event_id,event_revision,actor_id,calendar_id,event_status,id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX calendar_effect_ready_on_workspace
  ON crm.calendar_effect_outbox(workspace_id,created_at,id) WHERE state='queued';
ALTER TABLE crm.calendar_effect_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.calendar_effect_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY calendar_effect_read ON crm.calendar_effect_outbox FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY calendar_effect_insert ON crm.calendar_effect_outbox FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued');
CREATE POLICY calendar_effect_pause ON crm.calendar_effect_outbox FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='queued')
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),'')
    AND crm.holds_demo_writer_lock() AND state='paused');
GRANT SELECT ON crm.calendar_effect_outbox TO crm_runtime,crm_backup;
GRANT INSERT ON crm.calendar_effect_outbox TO crm_runtime;
GRANT UPDATE (state,envelope_version,key_id,nonce,tag,ciphertext) ON crm.calendar_effect_outbox TO crm_runtime;
