CREATE TABLE crm.operation_task_records (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  owner_user_id text NOT NULL,
  current_revision bigint NOT NULL CHECK (current_revision > 0),
  archive_source_manifest_sha256 bytea CHECK (pg_catalog.octet_length(archive_source_manifest_sha256)=32),
  archive_task_ordinal bigint CHECK (archive_task_ordinal > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, archive_source_manifest_sha256, archive_task_ordinal),
  CHECK ((archive_source_manifest_sha256 IS NULL) = (archive_task_ordinal IS NULL)),
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  FOREIGN KEY (workspace_id, archive_source_manifest_sha256, archive_task_ordinal)
    REFERENCES crm.operation_tasks (workspace_id, source_manifest_sha256, task_ordinal)
);

CREATE TABLE crm.operation_task_revisions (
  workspace_id text NOT NULL,
  task_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  command_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  assignee_user_id text NOT NULL,
  contact_id bigint,
  status text NOT NULL CHECK (status IN ('open','in_progress','done','cancelled')),
  due_at_ms bigint NOT NULL CHECK (due_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 65536),
  PRIMARY KEY (workspace_id, task_id, revision),
  UNIQUE (workspace_id, command_id),
  FOREIGN KEY (workspace_id, task_id) REFERENCES crm.operation_task_records (workspace_id, id),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  FOREIGN KEY (workspace_id, assignee_user_id) REFERENCES crm.auth_workspace_membership (workspace_id, user_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id)
);
ALTER TABLE crm.operation_task_records ADD CONSTRAINT operation_task_current_revision_fk
  FOREIGN KEY (workspace_id, id, current_revision) REFERENCES crm.operation_task_revisions (workspace_id, task_id, revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION crm.require_operation_task_revision_step() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NEW.current_revision::numeric <> OLD.current_revision::numeric + 1 THEN
    RAISE EXCEPTION 'A revisão de tarefa deve avançar uma posição' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER operation_task_revision_step
  BEFORE UPDATE OF current_revision ON crm.operation_task_records
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_task_revision_step();

CREATE FUNCTION crm.require_operation_task_revision_chain() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
DECLARE head bigint; first_revision numeric; earliest bigint; latest bigint; revisions bigint;
BEGIN
  SELECT record.current_revision, COALESCE(frozen.task_version::numeric, 0) + 1 INTO head, first_revision
    FROM crm.operation_task_records record LEFT JOIN crm.operation_tasks frozen
      ON frozen.workspace_id=record.workspace_id AND frozen.source_manifest_sha256=record.archive_source_manifest_sha256
        AND frozen.task_ordinal=record.archive_task_ordinal
    WHERE record.workspace_id=NEW.workspace_id AND record.id=NEW.id;
  SELECT min(revision), max(revision), count(*) INTO earliest, latest, revisions
    FROM crm.operation_task_revisions WHERE workspace_id=NEW.workspace_id AND task_id=NEW.id;
  IF earliest IS DISTINCT FROM first_revision OR latest IS DISTINCT FROM head OR revisions <> head::numeric - first_revision + 1 THEN
    RAISE EXCEPTION 'O histórico inicial da tarefa deve conter todas as revisões'
      USING ERRCODE = '23514', CONSTRAINT = 'operation_task_revision_chain';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER operation_task_revision_chain
  AFTER INSERT ON crm.operation_task_records DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_task_revision_chain();

CREATE FUNCTION crm.require_operation_task_revision_head() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, crm AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm.operation_task_records record LEFT JOIN crm.operation_tasks frozen
    ON frozen.workspace_id=record.workspace_id AND frozen.source_manifest_sha256=record.archive_source_manifest_sha256
      AND frozen.task_ordinal=record.archive_task_ordinal
    WHERE record.workspace_id=NEW.workspace_id AND record.id=NEW.task_id AND record.current_revision>=NEW.revision
      AND NEW.revision>COALESCE(frozen.task_version,0)) THEN
    RAISE EXCEPTION 'A revisão de tarefa exige o registro atual correspondente' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER operation_task_revision_head
  AFTER INSERT ON crm.operation_task_revisions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION crm.require_operation_task_revision_head();

ALTER TABLE crm.operation_task_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_task_records FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_task_records_select ON crm.operation_task_records FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_records_insert ON crm.operation_task_records FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_records_update ON crm.operation_task_records FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''))
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

ALTER TABLE crm.operation_task_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.operation_task_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY operation_task_revisions_select ON crm.operation_task_revisions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY operation_task_revisions_insert ON crm.operation_task_revisions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
GRANT SELECT ON crm.operation_task_records, crm.operation_task_revisions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.operation_task_records, crm.operation_task_revisions TO crm_runtime;
GRANT UPDATE (current_revision) ON crm.operation_task_records TO crm_runtime;
