ALTER TABLE crm.email_imap_history ADD CONSTRAINT email_imap_history_reply_coordinates
  UNIQUE (workspace_id,account_id,id,linked_contact_id);
ALTER TABLE crm.email_outbound_attempts ADD COLUMN reply_context_id uuid,
  ADD CONSTRAINT email_outbound_reply_requires_mailbox CHECK (reply_context_id IS NULL OR mailbox_account_id IS NOT NULL),
  ADD CONSTRAINT email_outbound_reply_context_fk FOREIGN KEY (workspace_id,mailbox_account_id,reply_context_id,contact_id)
  REFERENCES crm.email_imap_history(workspace_id,account_id,id,linked_contact_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX email_outbound_reply_source ON crm.email_outbound_attempts(workspace_id,mailbox_account_id,reply_context_id)
  WHERE reply_context_id IS NOT NULL;
