ALTER TABLE crm.inbox_contact_addresses ADD COLUMN email_imap_origin_id uuid;
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_email_imap_origin_native
  CHECK (email_imap_origin_id IS NULL OR (originated_in_postgres AND email_origin_batch_id IS NULL));
CREATE UNIQUE INDEX inbox_email_imap_origin_coordinates
  ON crm.inbox_contact_addresses (workspace_id, email_imap_origin_id, contact_id);
ALTER TABLE crm.email_imap_lead_links ADD COLUMN created_origin_id uuid;
ALTER TABLE crm.email_imap_lead_links ADD CONSTRAINT email_imap_created_origin_message
  CHECK (created_origin_id IS NULL OR created_origin_id=message_id);
CREATE UNIQUE INDEX email_imap_created_origin_coordinates
  ON crm.email_imap_lead_links (workspace_id, created_origin_id, contact_id);
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_email_imap_contact_origin_link_fk
  FOREIGN KEY (workspace_id, email_imap_origin_id, contact_id)
  REFERENCES crm.email_imap_lead_links (workspace_id, created_origin_id, contact_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.email_imap_lead_links ADD CONSTRAINT email_imap_created_link_origin_proof
  FOREIGN KEY (workspace_id, created_origin_id, contact_id)
  REFERENCES crm.inbox_contact_addresses (workspace_id, email_imap_origin_id, contact_id) DEFERRABLE INITIALLY DEFERRED;
