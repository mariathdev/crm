ALTER TABLE crm.email_imap_received ADD COLUMN receipt_kind text NOT NULL DEFAULT 'mime';
ALTER TABLE crm.email_imap_received ADD CONSTRAINT email_imap_received_kind
  CHECK (receipt_kind IN ('mime','oversized'));
