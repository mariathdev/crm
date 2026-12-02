CREATE TABLE crm.workspace_records (
  workspace_id text NOT NULL CHECK (workspace_id <> '' AND workspace_id = pg_catalog.btrim(workspace_id)),
  record_id text NOT NULL CHECK (record_id <> ''),
  parent_record_id text,
  PRIMARY KEY (workspace_id, record_id),
  FOREIGN KEY (workspace_id, parent_record_id)
    REFERENCES crm.workspace_records (workspace_id, record_id)
);

CREATE INDEX workspace_records_parent_idx ON crm.workspace_records (workspace_id, parent_record_id)
  WHERE parent_record_id IS NOT NULL;

ALTER TABLE crm.workspace_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workspace_records FORCE ROW LEVEL SECURITY;

-- O chamador autorizado define crm.workspace_id com set_config(..., true).
-- PostgreSQL pode devolver uma string vazia após encerrar o escopo local.
CREATE POLICY workspace_records_by_workspace
  ON crm.workspace_records FOR ALL TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON crm.workspace_records TO crm_runtime;
GRANT SELECT ON crm.workspace_records TO crm_backup;
