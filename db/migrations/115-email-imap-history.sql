CREATE TABLE crm.email_imap_mailboxes (
  workspace_id text NOT NULL,
  account_id uuid NOT NULL,
  owner_id text NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 1024),
  PRIMARY KEY (workspace_id, account_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id)
);
ALTER TABLE crm.email_imap_mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_imap_mailboxes FORCE ROW LEVEL SECURITY;
CREATE POLICY email_imap_mailboxes_read ON crm.email_imap_mailboxes FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_imap_mailboxes_bind ON crm.email_imap_mailboxes FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.email_imap_mailboxes TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_imap_mailboxes TO crm_runtime;

CREATE TABLE crm.email_imap_history (
  workspace_id text NOT NULL,
  account_id uuid NOT NULL,
  uid_validity bigint NOT NULL,
  uid bigint NOT NULL,
  id uuid NOT NULL,
  attachment_ids uuid[] NOT NULL CHECK (pg_catalog.cardinality(attachment_ids) <= 20),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 98304),
  PRIMARY KEY (workspace_id, account_id, uid_validity, uid),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, account_id, uid_validity, uid, id),
  FOREIGN KEY (workspace_id, account_id, uid_validity, uid)
    REFERENCES crm.email_imap_received (workspace_id, account_id, uid_validity, uid),
  FOREIGN KEY (workspace_id, account_id) REFERENCES crm.email_imap_mailboxes (workspace_id, account_id)
);
ALTER TABLE crm.email_imap_received ADD COLUMN projection_id uuid;
ALTER TABLE crm.email_imap_received ADD CONSTRAINT email_imap_received_projection_proof
  FOREIGN KEY (workspace_id, account_id, uid_validity, uid, projection_id)
  REFERENCES crm.email_imap_history (workspace_id, account_id, uid_validity, uid, id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX email_imap_history_attachment_lookup ON crm.email_imap_history USING gin (attachment_ids);
ALTER TABLE crm.email_imap_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_imap_history FORCE ROW LEVEL SECURITY;
CREATE POLICY email_imap_history_read ON crm.email_imap_history FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_imap_history_write ON crm.email_imap_history FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.email_imap_history TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_imap_history TO crm_runtime;
