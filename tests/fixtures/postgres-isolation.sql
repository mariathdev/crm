DO $$
BEGIN
  IF current_user <> 'crm_runtime'
    OR EXISTS (
      SELECT FROM pg_roles
      WHERE rolname = current_user
        AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
    )
    OR pg_has_role(current_user, 'crm_migrator', 'MEMBER')
    OR pg_has_role(current_user, 'crm_backup', 'MEMBER')
    OR has_schema_privilege(current_user, 'crm', 'CREATE')
    OR has_table_privilege(current_user, 'crm.workspace_records', 'TRUNCATE')
    OR NOT EXISTS (
      SELECT FROM pg_class
      WHERE oid = 'crm.workspace_records'::regclass
        AND pg_get_userbyid(relowner) = 'crm_migrator'
        AND relrowsecurity AND relforcerowsecurity
    ) THEN
    RAISE EXCEPTION 'Papéis ou atributos de isolamento inválidos';
  END IF;
  IF EXISTS (SELECT FROM crm.workspace_records) THEN
    RAISE EXCEPTION 'Leitura aberta sem contexto';
  END IF;
  BEGIN
    INSERT INTO crm.workspace_records VALUES ('default', 'sem-contexto', NULL);
    RAISE EXCEPTION 'Gravação aberta sem contexto';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;
\echo Papéis e acesso inicial sem contexto verificados

BEGIN;
SET LOCAL crm.workspace_id = 'default';
INSERT INTO crm.workspace_records VALUES ('default', 'compartilhado', NULL), ('default', 'pai-a', NULL);
COMMIT;

BEGIN;
SET LOCAL crm.workspace_id = 'empresa-b';
DO $$
BEGIN
  IF EXISTS (SELECT FROM crm.workspace_records) THEN
    RAISE EXCEPTION 'A segunda empresa leu dados da primeira na mesma conexão';
  END IF;
END
$$;
INSERT INTO crm.workspace_records VALUES ('empresa-b', 'compartilhado', NULL), ('empresa-b', 'pai-b', NULL);
COMMIT;

DO $$
BEGIN
  IF EXISTS (SELECT FROM crm.workspace_records) THEN
    RAISE EXCEPTION 'A conexão conservou visibilidade após COMMIT';
  END IF;
END
$$;

BEGIN;
SET LOCAL crm.workspace_id = 'default';
DO $$
BEGIN
  IF (SELECT count(*) FROM crm.workspace_records) <> 2
    OR EXISTS (SELECT FROM crm.workspace_records WHERE workspace_id <> 'default') THEN
    RAISE EXCEPTION 'A primeira empresa deve ler somente seus dados';
  END IF;

  UPDATE crm.workspace_records SET parent_record_id = NULL WHERE workspace_id = 'empresa-b';
  IF FOUND THEN
    RAISE EXCEPTION 'Atualização aberta para a segunda empresa';
  END IF;

  DELETE FROM crm.workspace_records WHERE workspace_id = 'empresa-b';
  IF FOUND THEN
    RAISE EXCEPTION 'Exclusão aberta para a segunda empresa';
  END IF;

  BEGIN
    INSERT INTO crm.workspace_records VALUES ('empresa-b', 'cruzado', NULL);
    RAISE EXCEPTION 'Inserção aberta para a segunda empresa';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE crm.workspace_records SET workspace_id = 'empresa-b' WHERE record_id = 'pai-a';
    RAISE EXCEPTION 'Mudança de empresa aberta para o registro existente';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    INSERT INTO crm.workspace_records VALUES ('default', 'filho-a', 'pai-b');
    RAISE EXCEPTION 'Referência aberta ao registro da segunda empresa';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;
END
$$;

INSERT INTO crm.workspace_records VALUES ('default', 'filho-a', 'pai-a');
COMMIT;
\echo Escritas, referências compostas e isolamento nas duas empresas verificados

BEGIN;
SET LOCAL crm.workspace_id = 'empresa-b';
INSERT INTO crm.workspace_records VALUES ('empresa-b', 'dirigido-a-rollback', NULL);
\echo Induzindo erro de divisão por zero para verificar o rollback
\set ON_ERROR_STOP off
SELECT 1 / 0;
\set rollback_error :SQLSTATE
\set ON_ERROR_STOP on
ROLLBACK;
SELECT :'rollback_error' = '22012' AS failure_seen \gset
\if :failure_seen
\else
  DO $$ BEGIN RAISE EXCEPTION 'A transação deveria falhar com SQLSTATE 22012'; END $$;
\endif

DO $$
BEGIN
  IF EXISTS (SELECT FROM crm.workspace_records) THEN
    RAISE EXCEPTION 'A conexão conservou visibilidade após ROLLBACK';
  END IF;
  BEGIN
    INSERT INTO crm.workspace_records VALUES ('empresa-b', 'sem-contexto', NULL);
    RAISE EXCEPTION 'Gravação aberta depois de ROLLBACK';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;

BEGIN;
SET LOCAL crm.workspace_id = 'empresa-b';
DO $$
BEGIN
  IF (SELECT count(*) FROM crm.workspace_records) <> 2
    OR EXISTS (SELECT FROM crm.workspace_records WHERE workspace_id <> 'empresa-b')
    OR EXISTS (SELECT FROM crm.workspace_records WHERE record_id = 'dirigido-a-rollback') THEN
    RAISE EXCEPTION 'Rollback não preservou as duas linhas anteriores da segunda empresa';
  END IF;
END
$$;
ROLLBACK;
\echo Falha parcial, rollback e reutilização da conexão verificados
