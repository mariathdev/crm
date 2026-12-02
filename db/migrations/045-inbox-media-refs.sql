CREATE TABLE crm.inbox_media_refs (
  workspace_id text NOT NULL,
  attachment_id uuid NOT NULL,
  media_id bigint NOT NULL CHECK (media_id BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id, attachment_id),
  FOREIGN KEY (workspace_id, attachment_id) REFERENCES crm.message_attachments (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX inbox_media_refs_by_media ON crm.inbox_media_refs (workspace_id, media_id, attachment_id);
ALTER TABLE crm.inbox_media_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_media_refs FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_media_ref_select ON crm.inbox_media_refs FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_media_ref_insert ON crm.inbox_media_refs FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
GRANT SELECT ON crm.inbox_media_refs TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_media_refs TO crm_runtime;
