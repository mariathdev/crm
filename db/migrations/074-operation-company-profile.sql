CREATE TABLE crm.operation_company_profiles (
  workspace_id text PRIMARY KEY,
  current_revision bigint NOT NULL CHECK (current_revision>0),
  archive_source_manifest_sha256 bytea CHECK (pg_catalog.octet_length(archive_source_manifest_sha256)=32),
  CONSTRAINT operation_company_profile_archive_fk FOREIGN KEY (workspace_id,archive_source_manifest_sha256)
    REFERENCES crm.company_profiles (workspace_id,source_manifest_sha256)
);

CREATE TABLE crm.operation_company_profile_revisions (
  workspace_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision>0),
  previous_revision bigint GENERATED ALWAYS AS (NULLIF(revision - 1, 0)) STORED,
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  logo_source_manifest_sha256 bytea CHECK (pg_catalog.octet_length(logo_source_manifest_sha256)=32),
  logo_material_ordinal integer,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 524288),
  PRIMARY KEY (workspace_id,revision),
  UNIQUE (workspace_id,command_id),
  CHECK ((logo_source_manifest_sha256 IS NULL)=(logo_material_ordinal IS NULL)),
  FOREIGN KEY (workspace_id) REFERENCES crm.operation_company_profiles (workspace_id),
  FOREIGN KEY (workspace_id,actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id,user_id),
  CONSTRAINT operation_company_profile_logo_fk FOREIGN KEY (workspace_id,logo_source_manifest_sha256,logo_material_ordinal)
    REFERENCES crm.company_material_directory (workspace_id,source_manifest_sha256,file_ordinal),
  CONSTRAINT operation_company_profile_previous_fk FOREIGN KEY (workspace_id,previous_revision)
    REFERENCES crm.operation_company_profile_revisions (workspace_id,revision) DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.operation_company_profiles ADD CONSTRAINT operation_company_profile_current_fk
  FOREIGN KEY (workspace_id,current_revision) REFERENCES crm.operation_company_profile_revisions (workspace_id,revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.require_operation_company_profile_revision_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NEW.current_revision::numeric <> OLD.current_revision::numeric + 1 THEN
    RAISE EXCEPTION 'A revisão do perfil deve avançar uma posição' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER operation_company_profile_revision_step BEFORE UPDATE OF current_revision ON crm.operation_company_profiles
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_company_profile_revision_step();

CREATE FUNCTION crm.require_operation_company_profile_revision_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.operation_company_profiles
    WHERE workspace_id=NEW.workspace_id AND current_revision>=NEW.revision) THEN
    RAISE EXCEPTION 'A revisão do perfil exige o registro atual correspondente'
      USING ERRCODE='23514', CONSTRAINT='operation_company_profile_revision_head';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER operation_company_profile_revision_head AFTER INSERT ON crm.operation_company_profile_revisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.require_operation_company_profile_revision_head();

ALTER TABLE crm.operation_company_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_profile_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_company_profile_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_company_profiles_select ON crm.operation_company_profiles FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_profiles_insert ON crm.operation_company_profiles FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_profiles_advance ON crm.operation_company_profiles FOR UPDATE TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_profile_revisions_select ON crm.operation_company_profile_revisions FOR SELECT TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY operation_company_profile_revisions_insert ON crm.operation_company_profile_revisions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.operation_company_profiles,crm.operation_company_profile_revisions TO crm_runtime,crm_backup;
GRANT INSERT ON crm.operation_company_profiles,crm.operation_company_profile_revisions TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.operation_company_profiles TO crm_runtime;
