CREATE TABLE crm.operation_saved_replies (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog (id),
  id bigint NOT NULL CHECK (id BETWEEN 1 AND 9007199254740991),
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  has_attachment boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 131072),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,command_id),
  UNIQUE (workspace_id,id,has_attachment),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id)
);

CREATE TABLE crm.operation_saved_reply_attachments (
  workspace_id text NOT NULL,
  reply_id bigint NOT NULL,
  has_attachment boolean GENERATED ALWAYS AS (true) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 25165824),
  PRIMARY KEY (workspace_id,reply_id),
  CONSTRAINT operation_saved_reply_attachment_parent_fk FOREIGN KEY (workspace_id,reply_id,has_attachment)
    REFERENCES crm.operation_saved_replies (workspace_id,id,has_attachment)
);

ALTER TABLE crm.operation_saved_replies ADD COLUMN attachment_reply_id bigint
  GENERATED ALWAYS AS (CASE WHEN has_attachment THEN id END) STORED;
ALTER TABLE crm.operation_saved_replies ADD CONSTRAINT operation_saved_reply_requires_attachment_fk
  FOREIGN KEY (workspace_id,attachment_reply_id) REFERENCES crm.operation_saved_reply_attachments (workspace_id,reply_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE crm.operation_saved_reply_retirements (
  workspace_id text NOT NULL,
  reply_id bigint NOT NULL CHECK (reply_id>0),
  archived boolean NOT NULL,
  archived_reply_id bigint GENERATED ALWAYS AS (CASE WHEN archived THEN reply_id END) STORED,
  native_reply_id bigint GENERATED ALWAYS AS (CASE WHEN NOT archived THEN reply_id END) STORED,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 2048),
  PRIMARY KEY (workspace_id,reply_id),
  UNIQUE (workspace_id,command_id),
  UNIQUE (workspace_id,reply_id,command_id),
  CONSTRAINT operation_saved_reply_retirement_archive_fk FOREIGN KEY (workspace_id,archived_reply_id)
    REFERENCES crm.saved_reply_archives (workspace_id,id),
  CONSTRAINT operation_saved_reply_retirement_native_fk FOREIGN KEY (workspace_id,native_reply_id)
    REFERENCES crm.operation_saved_replies (workspace_id,id),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id)
);

CREATE TABLE crm.operation_saved_reply_retirement_state (
  workspace_id text NOT NULL,
  reply_id bigint NOT NULL,
  command_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,reply_id),
  UNIQUE (workspace_id,reply_id,command_id),
  CONSTRAINT operation_saved_reply_retirement_receipt_fk FOREIGN KEY (workspace_id,reply_id,command_id)
    REFERENCES crm.operation_saved_reply_retirements (workspace_id,reply_id,command_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE crm.operation_saved_reply_retirements ADD CONSTRAINT operation_saved_reply_retirement_state_fk
  FOREIGN KEY (workspace_id,reply_id,command_id) REFERENCES crm.operation_saved_reply_retirement_state (workspace_id,reply_id,command_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.operation_saved_replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_replies FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_attachments FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_retirements FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_retirement_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_saved_reply_retirement_state FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_saved_replies_workspace ON crm.operation_saved_replies TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_saved_reply_attachments_workspace ON crm.operation_saved_reply_attachments TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_saved_reply_retirements_workspace ON crm.operation_saved_reply_retirements TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_saved_reply_retirement_state_workspace ON crm.operation_saved_reply_retirement_state TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.operation_saved_replies, crm.operation_saved_reply_attachments,
  crm.operation_saved_reply_retirements, crm.operation_saved_reply_retirement_state TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_saved_replies, crm.operation_saved_reply_attachments,
  crm.operation_saved_reply_retirements, crm.operation_saved_reply_retirement_state TO crm_runtime;
