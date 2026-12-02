CREATE TABLE crm.imported_memberships (
  workspace_id text NOT NULL,
  batch_id uuid NOT NULL,
  user_id text NOT NULL CHECK (user_id ~ '^(owner|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'),
  role text NOT NULL CHECK (role IN ('admin', 'agent')),
  job_role text NOT NULL CHECK (job_role IN ('administrador', 'atendente', 'sdr', 'comercial', 'closer', 'gerente', 'regional')),
  active boolean NOT NULL,
  user_active boolean NOT NULL,
  protected_owner boolean NOT NULL CHECK (NOT protected_owner OR (active AND user_active)),
  permission_revision bigint NOT NULL CHECK (permission_revision BETWEEN 1 AND 9007199254740991),
  permissions text[] NOT NULL CHECK (pg_catalog.array_position(permissions, NULL) IS NULL),
  PRIMARY KEY (workspace_id, batch_id, user_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES crm.import_batches (workspace_id, batch_id)
);

ALTER TABLE crm.imported_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.imported_memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY imported_memberships_select ON crm.imported_memberships FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY imported_memberships_insert ON crm.imported_memberships FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.imported_memberships TO crm_runtime, crm_backup;
GRANT INSERT ON crm.imported_memberships TO crm_runtime;
