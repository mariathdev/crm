ALTER TABLE crm.email_archived_lead_links ADD CONSTRAINT email_archived_lead_contact_key
  UNIQUE (workspace_id, message_batch_id, contact_id);

ALTER TABLE crm.inbox_contact_addresses ADD COLUMN email_origin_batch_id uuid;
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_email_contact_origin_native
  CHECK (email_origin_batch_id IS NULL OR originated_in_postgres);
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_email_contact_origin_link_fk
  FOREIGN KEY (workspace_id, email_origin_batch_id, contact_id)
  REFERENCES crm.email_archived_lead_links (workspace_id, message_batch_id, contact_id) DEFERRABLE INITIALLY DEFERRED;
