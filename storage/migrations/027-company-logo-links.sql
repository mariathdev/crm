CREATE TABLE crm.company_logo_links (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  material_ordinal integer NOT NULL,
  PRIMARY KEY (workspace_id, source_manifest_sha256),
  CONSTRAINT company_logo_profile_fk FOREIGN KEY (workspace_id, source_manifest_sha256)
    REFERENCES crm.company_profiles (workspace_id, source_manifest_sha256),
  CONSTRAINT company_logo_material_fk FOREIGN KEY (workspace_id, source_manifest_sha256, material_ordinal)
    REFERENCES crm.company_materials (workspace_id, source_manifest_sha256, file_ordinal)
);

ALTER TABLE crm.company_logo_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.company_logo_links FORCE ROW LEVEL SECURITY;

CREATE POLICY company_logo_link_select ON crm.company_logo_links FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY company_logo_link_insert ON crm.company_logo_links FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.company_logo_links TO crm_runtime, crm_backup;
GRANT INSERT ON crm.company_logo_links TO crm_runtime;
