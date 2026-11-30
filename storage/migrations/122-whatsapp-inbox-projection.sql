ALTER TABLE crm.whatsapp_inbound_receipts
  ADD COLUMN received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN projection_due_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ADD COLUMN projection_failure text CHECK (projection_failure IN ('contact_pending', 'record_invalid', 'key_unavailable')),
  ADD COLUMN message_id bigint,
  ADD COLUMN contact_id bigint,
  ADD CONSTRAINT whatsapp_inbound_projection_complete CHECK ((message_id IS NULL) = (contact_id IS NULL)
    AND (message_id IS NULL OR projection_failure IS NULL)),
  ADD CONSTRAINT whatsapp_inbound_projection_identity UNIQUE (workspace_id, channel_id, lookup_digest, message_id, contact_id);

ALTER TABLE crm.inbox_postgres_inbound
  ADD COLUMN whatsapp_channel_id uuid,
  ADD COLUMN whatsapp_receipt_digest text CHECK (whatsapp_receipt_digest ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT inbox_whatsapp_receipt_complete CHECK ((whatsapp_channel_id IS NULL) = (whatsapp_receipt_digest IS NULL)),
  ADD CONSTRAINT inbox_whatsapp_receipt_coordinates UNIQUE (workspace_id, whatsapp_channel_id, whatsapp_receipt_digest, message_id, contact_id),
  ADD CONSTRAINT inbox_whatsapp_receipt_fk FOREIGN KEY (workspace_id, whatsapp_channel_id, whatsapp_receipt_digest, message_id, contact_id)
    REFERENCES crm.whatsapp_inbound_receipts (workspace_id, channel_id, lookup_digest, message_id, contact_id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.whatsapp_inbound_receipts
  ADD CONSTRAINT whatsapp_inbound_projection_fk FOREIGN KEY (workspace_id, channel_id, lookup_digest, message_id, contact_id)
    REFERENCES crm.inbox_postgres_inbound (workspace_id, whatsapp_channel_id, whatsapp_receipt_digest, message_id, contact_id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX whatsapp_inbound_projection_due ON crm.whatsapp_inbound_receipts (workspace_id, projection_due_at, channel_id, lookup_digest)
  WHERE message_id IS NULL;
GRANT INSERT (whatsapp_channel_id, whatsapp_receipt_digest) ON crm.inbox_postgres_inbound TO crm_runtime;
GRANT UPDATE (projection_due_at, projection_failure, message_id, contact_id) ON crm.whatsapp_inbound_receipts TO crm_runtime;
