ALTER TABLE crm.manual_scheduled_sends ADD COLUMN legacy_schedule_id bigint CHECK (legacy_schedule_id > 0);
CREATE UNIQUE INDEX manual_scheduled_sends_legacy_identity ON crm.manual_scheduled_sends (workspace_id, legacy_schedule_id)
  WHERE legacy_schedule_id IS NOT NULL;
