CREATE TABLE crm.workspace_transit_key_versions (
  workspace_id text NOT NULL CHECK (workspace_id ~ '^(default|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  purpose text NOT NULL CHECK (purpose ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  wrapped_key text NOT NULL CHECK (pg_catalog.octet_length(wrapped_key) <= 512
    AND wrapped_key ~ '^vault:v[1-9][0-9]{0,8}:[A-Za-z0-9+/]+={0,2}$'),
  PRIMARY KEY (workspace_id, purpose, key_id)
);

CREATE TABLE crm.workspace_transit_key_heads (
  workspace_id text NOT NULL,
  purpose text NOT NULL,
  key_id text NOT NULL,
  PRIMARY KEY (workspace_id, purpose),
  CONSTRAINT workspace_transit_key_head_version_fk FOREIGN KEY (workspace_id, purpose, key_id)
    REFERENCES crm.workspace_transit_key_versions (workspace_id, purpose, key_id)
);

ALTER TABLE crm.workspace_transit_key_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workspace_transit_key_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.workspace_transit_key_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.workspace_transit_key_heads FORCE ROW LEVEL SECURITY;

CREATE POLICY workspace_transit_key_versions_read ON crm.workspace_transit_key_versions FOR SELECT TO crm_runtime, crm_transit_key_custodian
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workspace_transit_key_versions_append ON crm.workspace_transit_key_versions FOR INSERT TO crm_transit_key_custodian
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workspace_transit_key_heads_read ON crm.workspace_transit_key_heads FOR SELECT TO crm_runtime, crm_transit_key_custodian
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workspace_transit_key_heads_create ON crm.workspace_transit_key_heads FOR INSERT TO crm_transit_key_custodian
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY workspace_transit_key_heads_rotate ON crm.workspace_transit_key_heads FOR UPDATE TO crm_transit_key_custodian
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.workspace_transit_key_versions, crm.workspace_transit_key_heads TO crm_runtime, crm_backup;
GRANT SELECT, INSERT ON crm.workspace_transit_key_versions, crm.workspace_transit_key_heads TO crm_transit_key_custodian;
GRANT UPDATE (key_id) ON crm.workspace_transit_key_heads TO crm_transit_key_custodian;
