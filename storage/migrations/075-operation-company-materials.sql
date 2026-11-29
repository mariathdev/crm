CREATE TABLE crm.operation_company_materials (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('document','logo')),
  removal_command_id uuid,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 8192),
  content_version smallint NOT NULL CHECK (content_version=1),
  content_key_id text NOT NULL CHECK (content_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  content_nonce bytea NOT NULL CHECK (pg_catalog.octet_length(content_nonce)=12),
  content_tag bytea NOT NULL CHECK (pg_catalog.octet_length(content_tag)=16),
  content_ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(content_ciphertext) BETWEEN 5 AND 9638612),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,command_id),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id)
);

CREATE TABLE crm.operation_company_material_removals (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  native_id uuid,
  archive_source_manifest_sha256 bytea CHECK (pg_catalog.octet_length(archive_source_manifest_sha256)=32),
  archive_file_ordinal integer,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id,command_id),
  UNIQUE (workspace_id,command_id,native_id),
  UNIQUE (workspace_id,command_id,archive_source_manifest_sha256,archive_file_ordinal),
  UNIQUE (workspace_id,native_id),
  UNIQUE (workspace_id,archive_source_manifest_sha256,archive_file_ordinal),
  CHECK ((archive_source_manifest_sha256 IS NULL)=(archive_file_ordinal IS NULL)),
  CHECK ((native_id IS NULL)<>(archive_file_ordinal IS NULL)),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id),
  FOREIGN KEY (workspace_id,native_id) REFERENCES crm.operation_company_materials (workspace_id,id),
  FOREIGN KEY (workspace_id,archive_source_manifest_sha256,archive_file_ordinal)
    REFERENCES crm.company_material_directory (workspace_id,source_manifest_sha256,file_ordinal)
);

ALTER TABLE crm.operation_company_materials ADD CONSTRAINT operation_company_material_removal_fk
  FOREIGN KEY (workspace_id,removal_command_id,id) REFERENCES crm.operation_company_material_removals (workspace_id,command_id,native_id)
  DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION crm.require_operation_company_material_removal_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF OLD.removal_command_id IS NOT NULL OR NEW.removal_command_id IS NULL THEN
    RAISE EXCEPTION 'A retirada do material exige um recibo novo e permanente' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER operation_company_material_removal_step BEFORE UPDATE OF removal_command_id ON crm.operation_company_materials
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_company_material_removal_step();

CREATE TABLE crm.operation_company_archive_material_removal_state (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256)=32),
  file_ordinal integer NOT NULL,
  command_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,source_manifest_sha256,file_ordinal),
  UNIQUE (workspace_id,command_id,source_manifest_sha256,file_ordinal),
  FOREIGN KEY (workspace_id,source_manifest_sha256,file_ordinal)
    REFERENCES crm.company_material_directory (workspace_id,source_manifest_sha256,file_ordinal),
  CONSTRAINT operation_company_archive_material_receipt_fk
    FOREIGN KEY (workspace_id,command_id,source_manifest_sha256,file_ordinal)
    REFERENCES crm.operation_company_material_removals (workspace_id,command_id,archive_source_manifest_sha256,archive_file_ordinal)
    DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE crm.operation_company_material_removals ADD CONSTRAINT operation_company_archive_material_state_fk
  FOREIGN KEY (workspace_id,command_id,archive_source_manifest_sha256,archive_file_ordinal)
  REFERENCES crm.operation_company_archive_material_removal_state (workspace_id,command_id,source_manifest_sha256,file_ordinal)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE crm.operation_company_material_uploads (
  workspace_id text NOT NULL,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  native_id uuid,
  archive_source_manifest_sha256 bytea CHECK (pg_catalog.octet_length(archive_source_manifest_sha256)=32),
  archive_file_ordinal integer,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4096),
  PRIMARY KEY (workspace_id,command_id),
  UNIQUE (workspace_id,command_id,native_id),
  CHECK ((archive_source_manifest_sha256 IS NULL)=(archive_file_ordinal IS NULL)),
  CHECK ((native_id IS NULL)<>(archive_file_ordinal IS NULL)),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id),
  FOREIGN KEY (workspace_id,native_id) REFERENCES crm.operation_company_materials (workspace_id,id),
  FOREIGN KEY (workspace_id,archive_source_manifest_sha256,archive_file_ordinal)
    REFERENCES crm.company_material_directory (workspace_id,source_manifest_sha256,file_ordinal)
);
ALTER TABLE crm.operation_company_materials ADD CONSTRAINT operation_company_material_initial_upload_fk
  FOREIGN KEY (workspace_id,command_id,id) REFERENCES crm.operation_company_material_uploads (workspace_id,command_id,native_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.operation_company_profile_revisions ADD COLUMN logo_native_id uuid;
ALTER TABLE crm.operation_company_profile_revisions ADD CONSTRAINT operation_company_profile_native_logo_fk
  FOREIGN KEY (workspace_id,logo_native_id) REFERENCES crm.operation_company_materials (workspace_id,id);
ALTER TABLE crm.operation_company_profile_revisions ADD CONSTRAINT operation_company_profile_single_logo
  CHECK (logo_native_id IS NULL OR logo_material_ordinal IS NULL);

ALTER TABLE crm.operation_company_materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_materials FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_material_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_material_removals FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_material_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_material_uploads FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_archive_material_removal_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_archive_material_removal_state FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_company_materials_select ON crm.operation_company_materials FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_materials_insert ON crm.operation_company_materials FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_materials_remove ON crm.operation_company_materials FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_material_removals_select ON crm.operation_company_material_removals FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_material_removals_insert ON crm.operation_company_material_removals FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_material_uploads_select ON crm.operation_company_material_uploads FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_material_uploads_insert ON crm.operation_company_material_uploads FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_archive_material_state_select ON crm.operation_company_archive_material_removal_state FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_archive_material_state_insert ON crm.operation_company_archive_material_removal_state FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.operation_company_materials,crm.operation_company_material_removals,crm.operation_company_material_uploads TO crm_runtime,crm_backup;
GRANT INSERT ON crm.operation_company_materials,crm.operation_company_material_removals,crm.operation_company_material_uploads TO crm_runtime;
GRANT SELECT ON crm.operation_company_archive_material_removal_state TO crm_runtime,crm_backup;
GRANT INSERT ON crm.operation_company_archive_material_removal_state TO crm_runtime;
GRANT UPDATE (removal_command_id) ON crm.operation_company_materials TO crm_runtime;
