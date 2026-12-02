ALTER TABLE crm.email_messages ADD COLUMN operational_lead_link uuid;
ALTER TABLE crm.email_messages ADD CONSTRAINT email_archived_lead_message_head
  UNIQUE (workspace_id, batch_id, operational_lead_link);

CREATE TABLE crm.email_archived_lead_links (
  workspace_id text NOT NULL,
  message_batch_id uuid NOT NULL,
  link_id uuid NOT NULL,
  contact_id bigint NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  PRIMARY KEY (workspace_id, message_batch_id),
  UNIQUE (workspace_id, message_batch_id, link_id),
  CONSTRAINT email_archived_lead_message_fk FOREIGN KEY (workspace_id, message_batch_id, link_id)
    REFERENCES crm.email_messages (workspace_id, batch_id, operational_lead_link) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT email_archived_lead_contact_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.inbox_contact_display (workspace_id, contact_id)
);

ALTER TABLE crm.email_messages ADD CONSTRAINT email_archived_lead_current_fk
  FOREIGN KEY (workspace_id, batch_id, operational_lead_link)
  REFERENCES crm.email_archived_lead_links (workspace_id, message_batch_id, link_id) DEFERRABLE INITIALLY DEFERRED;

-- Readers shipped before this migration must not downgrade a linked message to an unlinked one.
ALTER POLICY email_message_select ON crm.email_messages
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND (operational_lead_link IS NULL OR pg_catalog.current_setting('crm.email_operational_links', true) = '1'));
CREATE POLICY email_message_operational_link ON crm.email_messages FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND lead_state = 'none' AND content = 'ready' AND operational_lead_link IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND lead_state = 'none' AND content = 'ready' AND operational_lead_link IS NOT NULL);
GRANT UPDATE (operational_lead_link) ON crm.email_messages TO crm_runtime;

CREATE INDEX email_archived_lead_contact_idx ON crm.email_archived_lead_links (workspace_id, contact_id, message_batch_id);
ALTER TABLE crm.email_archived_lead_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_archived_lead_links FORCE ROW LEVEL SECURITY;
CREATE POLICY email_archived_lead_links_read ON crm.email_archived_lead_links FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_archived_lead_links_write ON crm.email_archived_lead_links FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.email_archived_lead_links TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_archived_lead_links TO crm_runtime;
