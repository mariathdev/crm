ALTER TABLE crm.inbox_contact_attribution_entries
  ADD CONSTRAINT inbox_capture_attribution_identity UNIQUE (workspace_id, contact_id, revision, command_id);

ALTER TABLE crm.inbox_contact_addresses
  ADD COLUMN initial_attribution_command_id uuid,
  ADD COLUMN initial_attribution_revision bigint GENERATED ALWAYS AS (
    CASE WHEN initial_attribution_command_id IS NOT NULL THEN 1::bigint ELSE NULL END
  ) STORED,
  ADD CONSTRAINT inbox_capture_attribution_native CHECK (initial_attribution_command_id IS NULL OR originated_in_postgres),
  ADD CONSTRAINT inbox_capture_initial_attribution_fk
    FOREIGN KEY (workspace_id, contact_id, initial_attribution_revision, initial_attribution_command_id)
    REFERENCES crm.inbox_contact_attribution_entries (workspace_id, contact_id, revision, command_id)
    DEFERRABLE INITIALLY DEFERRED;
