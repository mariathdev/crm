CREATE TABLE crm.auth_invitation_delivery_attempts (
  workspace_id text NOT NULL,
  invitation_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  attempt_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('started', 'accepted', 'declined', 'uncertain', 'obsolete')),
  started_at bigint NOT NULL CHECK (started_at BETWEEN 1 AND 9007199254740991),
  ended_at bigint CHECK (ended_at BETWEEN started_at AND 9007199254740991),
  PRIMARY KEY (workspace_id, invitation_id, token_hash),
  UNIQUE (workspace_id, invitation_id, token_hash, attempt_id),
  UNIQUE (workspace_id, attempt_id),
  FOREIGN KEY (workspace_id, invitation_id) REFERENCES crm.auth_invitations (workspace_id, id),
  CHECK ((state = 'started') = (ended_at IS NULL))
);

CREATE INDEX auth_invitation_delivery_started ON crm.auth_invitation_delivery_attempts (workspace_id, attempt_id)
  WHERE state = 'started';

ALTER TABLE crm.auth_invitation_delivery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.auth_invitation_delivery_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_invitation_delivery_read ON crm.auth_invitation_delivery_attempts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
CREATE POLICY auth_invitation_delivery_start ON crm.auth_invitation_delivery_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state = 'started');
CREATE POLICY auth_invitation_delivery_finish ON crm.auth_invitation_delivery_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state = 'started')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state <> 'started');

GRANT SELECT, INSERT ON crm.auth_invitation_delivery_attempts TO crm_runtime;
GRANT UPDATE (state, ended_at) ON crm.auth_invitation_delivery_attempts TO crm_runtime;
GRANT SELECT ON crm.auth_invitation_delivery_attempts TO crm_backup;

ALTER TABLE crm.auth_invitations ADD COLUMN delivery_attempt_id uuid,
  ADD CONSTRAINT auth_invitation_delivery_fk FOREIGN KEY (workspace_id, id, token_hash, delivery_attempt_id)
    REFERENCES crm.auth_invitation_delivery_attempts (workspace_id, invitation_id, token_hash, attempt_id)
    DEFERRABLE INITIALLY DEFERRED;
GRANT UPDATE (delivery_attempt_id) ON crm.auth_invitations TO crm_runtime;
