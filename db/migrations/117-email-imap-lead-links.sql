CREATE TABLE crm.email_imap_lead_links (
  workspace_id text NOT NULL,
  message_id uuid NOT NULL,
  contact_id bigint NOT NULL CHECK (contact_id > 0),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  PRIMARY KEY (workspace_id, message_id),
  UNIQUE (workspace_id, message_id, contact_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id)
);
ALTER TABLE crm.email_imap_lead_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_imap_lead_links FORCE ROW LEVEL SECURITY;
CREATE POLICY email_imap_link_read ON crm.email_imap_lead_links FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_imap_link_write ON crm.email_imap_lead_links FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.email_imap_lead_links TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_imap_lead_links TO crm_runtime;

ALTER TABLE crm.email_imap_history ADD COLUMN linked_contact_id bigint;
ALTER POLICY email_imap_history_write ON crm.email_imap_history
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND linked_contact_id IS NULL);
ALTER TABLE crm.email_imap_history ADD CONSTRAINT email_imap_history_lead_link_proof
  FOREIGN KEY (workspace_id, id, linked_contact_id)
  REFERENCES crm.email_imap_lead_links (workspace_id, message_id, contact_id)
  DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX email_imap_history_link_coordinates ON crm.email_imap_history (workspace_id, id, linked_contact_id);
ALTER TABLE crm.email_imap_lead_links ADD CONSTRAINT email_imap_link_history_proof
  FOREIGN KEY (workspace_id, message_id, contact_id)
  REFERENCES crm.email_imap_history (workspace_id, id, linked_contact_id)
  DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX email_imap_history_link_lookup ON crm.email_imap_history (workspace_id, account_id, linked_contact_id)
  WHERE linked_contact_id IS NOT NULL;
CREATE POLICY email_imap_history_bind_contact ON crm.email_imap_history FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND linked_contact_id IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND linked_contact_id IS NOT NULL);
GRANT UPDATE (linked_contact_id, envelope_version, key_id, nonce, tag, ciphertext) ON crm.email_imap_history TO crm_runtime;
