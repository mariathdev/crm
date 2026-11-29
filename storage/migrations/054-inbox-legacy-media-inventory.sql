CREATE TABLE crm.inbox_legacy_media_ids (
  workspace_id text NOT NULL,
  media_id bigint NOT NULL CHECK (media_id BETWEEN 4503599627370497 AND 9007199254740991),
  batch_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, media_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES crm.import_batches (workspace_id, batch_id)
);
ALTER TABLE crm.inbox_legacy_media_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_legacy_media_ids FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_legacy_media_read ON crm.inbox_legacy_media_ids FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_legacy_media_import ON crm.inbox_legacy_media_ids FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_legacy_media_ids TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_legacy_media_ids TO crm_runtime;
