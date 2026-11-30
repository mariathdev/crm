#!/usr/bin/env bash
set -euo pipefail

# O Compose executa o ensaio como postgres no contêiner descartável.
as_admin() {
  psql -X -q --no-password --set=ON_ERROR_STOP=1 \
    --host=/var/run/postgresql --username=postgres --dbname=crm_fixture "$@"
}

new_password() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

as_migrator() {
  PGREQUIREAUTH=scram-sha-256 PGPASSWORD="$fixture_migrator_password" \
    psql -X -q --no-password --set=ON_ERROR_STOP=1 \
    --host=127.0.0.1 --username=crm_migrator --dbname=crm_fixture "$@"
}

as_runtime() {
  PGREQUIREAUTH=scram-sha-256 PGPASSWORD="$fixture_runtime_password" \
    psql -X -q --no-password --set=ON_ERROR_STOP=1 \
    --host=127.0.0.1 --username=crm_runtime --dbname=crm_fixture "$@"
}

as_backup() {
  PGREQUIREAUTH=scram-sha-256 PGPASSWORD="$fixture_backup_password" \
    psql -X -q --no-password --set=ON_ERROR_STOP=1 \
    --host=127.0.0.1 --username=crm_backup --dbname=crm_fixture "$@"
}

server_version="$(as_admin -Atc 'SHOW server_version_num')"
[[ "$server_version" == 180007 ]]
printf 'PostgreSQL 18.7 confirmado\n'

as_admin --file=/migrations/provision-oauth-archive.sql
as_admin -c 'GRANT crm_runtime TO crm_oauth_archive'
if as_admin --file=/migrations/provision-oauth-archive.sql >/dev/null 2>&1; then
  printf 'O provisionamento aceitou privilégios de empresa no papel central.\n' >&2
  exit 1
fi
as_admin -c 'REVOKE crm_runtime FROM crm_oauth_archive'
as_admin --file=/migrations/provision-oauth-archive.sql
printf 'Papel OAuth isolado e provisionamento repetível\n'

fixture_migrator_password="$(new_password)"
fixture_runtime_password="$(new_password)"
fixture_backup_password="$(new_password)"
export fixture_migrator_password fixture_runtime_password fixture_backup_password
as_admin <<'SQL'
\getenv migrator_password fixture_migrator_password
\getenv runtime_password fixture_runtime_password
\getenv backup_password fixture_backup_password
BEGIN;
ALTER ROLE crm_migrator LOGIN PASSWORD :'migrator_password';
ALTER ROLE crm_runtime LOGIN PASSWORD :'runtime_password';
ALTER ROLE crm_backup LOGIN PASSWORD :'backup_password';
COMMIT;
SQL

migration_exists="$(as_migrator -Atc "SELECT to_regclass('crm.schema_migrations') IS NOT NULL")"
if [[ "$migration_exists" == f ]]; then
  migration_error="$(mktemp)"
  trap 'rm -f "$migration_error"' EXIT

  if as_migrator --single-transaction --set=VERBOSITY=verbose \
    --file=/migrations/apply.sql --command='SELECT 1 / 0' >"$migration_error" 2>&1; then
    printf 'A falha induzida deveria abortar a migração.\n' >&2
    exit 1
  fi
  if ! grep -q '22012: division by zero' "$migration_error"; then
    cat "$migration_error" >&2
    exit 1
  fi

  migration_rolled_back="$(as_migrator -Atc "
    SELECT to_regclass('crm.schema_migrations') IS NULL
       AND to_regclass('crm.workspace_records') IS NULL
       AND to_regclass('crm.contacts') IS NULL
       AND to_regclass('crm.messages') IS NULL
       AND to_regclass('crm.message_attachments') IS NULL
       AND to_regclass('crm.contact_identifiers') IS NULL
       AND to_regclass('crm.send_intents') IS NULL
       AND to_regclass('crm.send_attempts') IS NULL
       AND to_regclass('crm.import_batches') IS NULL
       AND to_regclass('crm.imported_memberships') IS NULL
       AND to_regclass('crm.pipeline_catalog') IS NULL
       AND to_regclass('crm.pipeline_catalog_stages') IS NULL
       AND to_regclass('crm.pipeline_routing_rules') IS NULL
       AND to_regclass('crm.lead_pipeline_links') IS NULL
       AND to_regclass('crm.commercial_touches') IS NULL
       AND to_regclass('crm.commercial_events') IS NULL
       AND to_regclass('crm.handling_sessions') IS NULL
       AND to_regclass('crm.ad_conversion_configs') IS NULL
       AND to_regclass('crm.ad_conversion_connections') IS NULL
       AND to_regclass('crm.ad_conversion_rules') IS NULL
       AND to_regclass('crm.ad_conversion_sales') IS NULL
       AND to_regclass('crm.ad_delivery_import_keys') IS NULL
       AND to_regclass('crm.ad_conversion_deliveries') IS NULL
       AND to_regclass('crm.operation_task_import_keys') IS NULL
       AND to_regclass('crm.operation_tasks') IS NULL
       AND to_regclass('crm.operation_alerts') IS NULL
       AND to_regclass('crm.calendar_import_sources') IS NULL
       AND to_regclass('crm.calendar_settings') IS NULL
       AND to_regclass('crm.calendar_event_import_keys') IS NULL
       AND to_regclass('crm.calendar_events') IS NULL
       AND to_regclass('crm.meeting_transcript_import_sources') IS NULL
       AND to_regclass('crm.meeting_transcript_records') IS NULL
       AND to_regclass('crm.meeting_transcript_receipts') IS NULL
       AND to_regclass('crm.meeting_transcript_requests') IS NULL
       AND to_regclass('crm.company_profiles') IS NULL
       AND to_regclass('crm.company_materials') IS NULL
       AND to_regclass('crm.company_logo_links') IS NULL
       AND to_regclass('crm.oauth_installation_registrations') IS NULL
       AND to_regclass('crm.oauth_workspace_registrations') IS NULL
       AND to_regclass('crm.oauth_grants') IS NULL
       AND to_regclass('crm.email_mailboxes') IS NULL
       AND to_regclass('crm.email_cursors') IS NULL
       AND to_regclass('crm.email_messages') IS NULL
       AND to_regclass('crm.email_attachments') IS NULL
       AND to_regclass('crm.workflow_definitions') IS NULL
       AND to_regclass('crm.workflow_runs') IS NULL
       AND to_regclass('crm.workflow_event_evidence') IS NULL
       AND to_regclass('crm.whatsapp_channels') IS NULL
       AND to_regclass('crm.whatsapp_channel_selections') IS NULL
       AND to_regclass('crm.ai_agent_configurations') IS NULL
       AND to_regclass('crm.ai_action_definitions') IS NULL
       AND to_regclass('crm.ai_action_run_history') IS NULL
       AND to_regclass('crm.manual_scheduled_sends') IS NULL
       AND to_regclass('crm.inbox_contact_authority') IS NULL
       AND to_regclass('crm.inbox_media_refs') IS NULL
       AND to_regclass('crm.auth_sessions') IS NULL
       AND to_regclass('crm.auth_identity') IS NULL
       AND to_regclass('crm.auth_membership_history') IS NULL
       AND to_regclass('crm.auth_webauthn_policy') IS NULL
       AND to_regclass('crm.ai_provider_configurations') IS NULL")"
  [[ "$migration_rolled_back" == t ]]
  printf 'DDL e histórico revertidos após falha\n'
fi

as_migrator --single-transaction --file=/migrations/apply.sql
first_application="$(as_migrator -Atc 'SELECT version, name, applied_at FROM crm.schema_migrations ORDER BY version')"
as_migrator --single-transaction --file=/migrations/apply.sql
second_application="$(as_migrator -Atc 'SELECT version, name, applied_at FROM crm.schema_migrations ORDER BY version')"
mapfile -t applied_versions <<< "$first_application"
[[ ${#applied_versions[@]} == 80 ]]
[[ "${applied_versions[0]}" == 1\|tenant-boundary\|* ]]
[[ "${applied_versions[1]}" == 2\|contact-message\|* ]]
[[ "${applied_versions[2]}" == 3\|message-attachments\|* ]]
[[ "${applied_versions[3]}" == 4\|contact-identifiers\|* ]]
[[ "${applied_versions[4]}" == 5\|send-intents\|* ]]
[[ "${applied_versions[5]}" == 6\|send-reconciliation\|* ]]
[[ "${applied_versions[6]}" == 7\|import-batches\|* ]]
[[ "${applied_versions[7]}" == 8\|import-memberships\|* ]]
[[ "${applied_versions[8]}" == 9\|pipeline-catalog\|* ]]
[[ "${applied_versions[9]}" == 10\|pipeline-routing\|* ]]
[[ "${applied_versions[10]}" == 11\|lead-pipeline-links\|* ]]
[[ "${applied_versions[11]}" == 12\|commercial-touches\|* ]]
[[ "${applied_versions[12]}" == 13\|commercial-events\|* ]]
[[ "${applied_versions[13]}" == 14\|handling-sessions\|* ]]
[[ "${applied_versions[14]}" == 15\|ad-conversion-config\|* ]]
[[ "${applied_versions[15]}" == 16\|ad-conversion-sales\|* ]]
[[ "${applied_versions[16]}" == 17\|ad-conversion-deliveries\|* ]]
[[ "${applied_versions[17]}" == 18\|operation-tasks\|* ]]
[[ "${applied_versions[18]}" == 19\|operation-alerts\|* ]]
[[ "${applied_versions[19]}" == 20\|calendar-settings\|* ]]
[[ "${applied_versions[20]}" == 21\|calendar-events\|* ]]
[[ "${applied_versions[21]}" == 22\|meeting-transcripts\|* ]]
[[ "${applied_versions[22]}" == 23\|meeting-transcript-receipts\|* ]]
[[ "${applied_versions[23]}" == 24\|meeting-transcript-requests\|* ]]
[[ "${applied_versions[24]}" == 25\|company-profiles\|* ]]
[[ "${applied_versions[25]}" == 26\|company-materials\|* ]]
[[ "${applied_versions[26]}" == 27\|company-logo-links\|* ]]
[[ "${applied_versions[27]}" == 28\|oauth-registrations\|* ]]
[[ "${applied_versions[28]}" == 29\|oauth-grants\|* ]]
[[ "${applied_versions[29]}" == 30\|email-mailboxes\|* ]]
[[ "${applied_versions[30]}" == 31\|email-cursors\|* ]]
[[ "${applied_versions[31]}" == 32\|email-messages\|* ]]
[[ "${applied_versions[32]}" == 33\|email-attachments\|* ]]
[[ "${applied_versions[33]}" == 34\|workflow-definitions\|* ]]
[[ "${applied_versions[34]}" == 35\|workflow-runs\|* ]]
[[ "${applied_versions[35]}" == 36\|workflow-event-evidence\|* ]]
[[ "${applied_versions[36]}" == 37\|whatsapp-channel-catalog\|* ]]
[[ "${applied_versions[37]}" == 38\|ai-agent-configurations\|* ]]
[[ "${applied_versions[38]}" == 39\|ai-action-definitions\|* ]]
[[ "${applied_versions[39]}" == 40\|ai-provider-configurations\|* ]]
[[ "${applied_versions[40]}" == 41\|ai-action-run-history\|* ]]
[[ "${applied_versions[41]}" == 42\|manual-scheduled-sends\|* ]]
[[ "${applied_versions[42]}" == 43\|legacy-manual-schedule-links\|* ]]
[[ "${applied_versions[43]}" == 44\|inbox-contact-authority\|* ]]
[[ "${applied_versions[44]}" == 45\|inbox-media-refs\|* ]]
[[ "${applied_versions[45]}" == 46\|auth-sessions\|* ]]
[[ "${applied_versions[46]}" == 47\|auth-identity\|* ]]
[[ "${applied_versions[47]}" == 48\|auth-membership-history\|* ]]
[[ "${applied_versions[48]}" == 49\|auth-webauthn\|* ]]
[[ "${applied_versions[49]}" == 50\|auth-webauthn-revocation\|* ]]
[[ "${applied_versions[50]}" == 51\|auth-owner-recovery\|* ]]
[[ "${applied_versions[51]}" == 52\|pipeline-stage-history\|* ]]
[[ "${applied_versions[52]}" == 53\|inbox-contact-display\|* ]]
[[ "${applied_versions[53]}" == 54\|inbox-legacy-media-inventory\|* ]]
[[ "${applied_versions[54]}" == 55\|inbox-schedule-history\|* ]]
[[ "${applied_versions[55]}" == 56\|inbox-contact-label-history\|* ]]
[[ "${applied_versions[56]}" == 57\|inbox-contact-profile-history\|* ]]
[[ "${applied_versions[57]}" == 58\|inbox-confirmed-drafts\|* ]]
[[ "${applied_versions[58]}" == 59\|auth-workspace-creations\|* ]]
[[ "${applied_versions[59]}" == 60\|inbox-contact-assignments\|* ]]
[[ "${applied_versions[60]}" == 61\|inbox-contact-stage-moves\|* ]]
[[ "${applied_versions[61]}" == 62\|inbox-demo-contact-addresses\|* ]]
[[ "${applied_versions[62]}" == 63\|inbox-contact-capture\|* ]]
[[ "${applied_versions[63]}" == 64\|email-mailbox-directory\|* ]]
[[ "${applied_versions[64]}" == 65\|email-contact-authority\|* ]]
[[ "${applied_versions[65]}" == 66\|email-attachment-directory\|* ]]
[[ "${applied_versions[66]}" == 67\|operation-task-records\|* ]]
[[ "${applied_versions[67]}" == 68\|operation-task-notifications\|* ]]
[[ "${applied_versions[68]}" == 69\|calendar-directory\|* ]]
[[ "${applied_versions[69]}" == 70\|meeting-transcript-archive-indexes\|* ]]
[[ "${applied_versions[70]}" == 71\|operation-calendar-records\|* ]]
[[ "${applied_versions[71]}" == 72\|operation-calendar-events\|* ]]
[[ "${applied_versions[72]}" == 73\|company-material-directory\|* ]]
[[ "${applied_versions[73]}" == 74\|operation-company-profile\|* ]]
[[ "${applied_versions[74]}" == 75\|operation-company-materials\|* ]]
[[ "${applied_versions[75]}" == 76\|workflow-definition-directory\|* ]]
[[ "${applied_versions[76]}" == 77\|workflow-run-directory\|* ]]
[[ "${applied_versions[77]}" == 78\|operation-workflow-drafts\|* ]]
[[ "${applied_versions[78]}" == 79\|saved-reply-archive\|* ]]
[[ "${applied_versions[79]}" == 80\|operation-saved-replies\|* ]]
[[ "$first_application" == "$second_application" ]]
printf 'Migrações 001 a 080 aplicadas uma vez e repetidas sem alteração\n'

as_admin -c 'TRUNCATE TABLE crm.workspace_records'
as_runtime --file=/fixtures/postgres-isolation.sql

as_migrator <<'SQL'
BEGIN;
SET LOCAL crm.workspace_id = 'default';
DO $$
BEGIN
  IF current_user <> 'crm_migrator' OR EXISTS (SELECT FROM crm.workspace_records)
    OR (SELECT count(*) FROM pg_catalog.pg_class
        WHERE oid IN ('crm.contacts'::regclass, 'crm.messages'::regclass, 'crm.message_attachments'::regclass,
                      'crm.contact_identifiers'::regclass, 'crm.send_intents'::regclass, 'crm.send_attempts'::regclass,
                      'crm.import_batches'::regclass, 'crm.imported_memberships'::regclass,
                      'crm.pipeline_catalog'::regclass, 'crm.pipeline_catalog_stages'::regclass,
                      'crm.pipeline_routing_rules'::regclass, 'crm.lead_pipeline_links'::regclass,
                      'crm.commercial_touches'::regclass, 'crm.commercial_events'::regclass,
                      'crm.handling_sessions'::regclass, 'crm.ad_conversion_configs'::regclass,
                      'crm.ad_conversion_connections'::regclass, 'crm.ad_conversion_rules'::regclass,
                      'crm.ad_conversion_sales'::regclass, 'crm.ad_delivery_import_keys'::regclass,
                      'crm.ad_conversion_deliveries'::regclass, 'crm.operation_task_import_keys'::regclass,
                      'crm.operation_tasks'::regclass, 'crm.operation_alerts'::regclass, 'crm.calendar_import_sources'::regclass,
                      'crm.calendar_settings'::regclass, 'crm.calendar_event_import_keys'::regclass, 'crm.calendar_events'::regclass,
                      'crm.meeting_transcript_import_sources'::regclass, 'crm.meeting_transcript_records'::regclass,
                      'crm.meeting_transcript_receipts'::regclass, 'crm.meeting_transcript_requests'::regclass,
                      'crm.company_profiles'::regclass, 'crm.company_materials'::regclass, 'crm.company_logo_links'::regclass,
                      'crm.oauth_installation_registrations'::regclass, 'crm.oauth_workspace_registrations'::regclass,
                      'crm.oauth_grants'::regclass, 'crm.email_mailboxes'::regclass, 'crm.email_cursors'::regclass,
                      'crm.email_messages'::regclass, 'crm.email_attachments'::regclass, 'crm.workflow_definitions'::regclass,
                      'crm.workflow_runs'::regclass, 'crm.workflow_event_evidence'::regclass,
                      'crm.whatsapp_channels'::regclass, 'crm.whatsapp_channel_selections'::regclass, 'crm.ai_agent_configurations'::regclass,
                      'crm.ai_action_definitions'::regclass, 'crm.ai_provider_configurations'::regclass, 'crm.ai_action_run_history'::regclass,
                      'crm.manual_scheduled_sends'::regclass, 'crm.inbox_contact_authority'::regclass, 'crm.inbox_media_refs'::regclass,
                      'crm.auth_sessions'::regclass, 'crm.auth_identity'::regclass, 'crm.auth_workspace_catalog'::regclass,
                      'crm.auth_workspace_membership'::regclass, 'crm.auth_login_attempts'::regclass,
                      'crm.auth_membership_history'::regclass, 'crm.auth_webauthn_policy'::regclass,
                      'crm.auth_webauthn_credentials'::regclass, 'crm.auth_webauthn_challenges'::regclass,
                      'crm.auth_webauthn_audit'::regclass, 'crm.auth_owner_recovery'::regclass, 'crm.pipeline_stage_history'::regclass,
                      'crm.inbox_contact_display'::regclass, 'crm.inbox_legacy_media_ids'::regclass, 'crm.inbox_schedule_history'::regclass,
                      'crm.inbox_contact_label_history'::regclass, 'crm.inbox_contact_profile_history'::regclass,
                      'crm.inbox_contact_email_index'::regclass, 'crm.inbox_confirmed_drafts'::regclass, 'crm.auth_workspace_creations'::regclass,
                      'crm.inbox_contact_assignments'::regclass, 'crm.inbox_contact_stage_moves'::regclass,
                      'crm.inbox_contact_addresses'::regclass, 'crm.inbox_postgres_inbound'::regclass,
                      'crm.email_mailbox_directory'::regclass, 'crm.email_contact_authority'::regclass,
                      'crm.email_attachment_directory'::regclass, 'crm.operation_task_records'::regclass,
                      'crm.operation_task_revisions'::regclass, 'crm.operation_task_notifications'::regclass,
                      'crm.operation_task_notification_reads'::regclass, 'crm.calendar_directory'::regclass,
                      'crm.operation_calendars'::regclass,'crm.operation_calendar_revisions'::regclass,
                      'crm.operation_calendar_events'::regclass,'crm.operation_calendar_event_revisions'::regclass,
                      'crm.company_material_directory'::regclass,'crm.operation_company_profiles'::regclass,
                      'crm.operation_company_profile_revisions'::regclass,'crm.operation_company_materials'::regclass,
                      'crm.operation_company_material_removals'::regclass,'crm.operation_company_material_uploads'::regclass,
                      'crm.operation_company_archive_material_removal_state'::regclass,
                      'crm.workflow_definition_directory'::regclass, 'crm.workflow_run_directory'::regclass,
                      'crm.operation_workflow_drafts'::regclass, 'crm.operation_workflow_draft_revisions'::regclass,
                      'crm.saved_reply_archive_roots'::regclass, 'crm.saved_reply_archives'::regclass,
                      'crm.saved_reply_archive_attachments'::regclass,'crm.operation_saved_replies'::regclass,
                      'crm.operation_saved_reply_attachments'::regclass,'crm.operation_saved_reply_retirements'::regclass,
                      'crm.operation_saved_reply_retirement_state'::regclass)
          AND pg_catalog.pg_get_userbyid(relowner) = current_user
          AND relrowsecurity AND relforcerowsecurity) <> 108 THEN
    RAISE EXCEPTION 'O proprietário não deve contornar FORCE RLS em consultas';
  END IF;
END
$$;
ROLLBACK;
SQL
printf 'FORCE RLS confirmado para o proprietário\n'

as_runtime <<'SQL'
BEGIN;
SET LOCAL crm.auth_rate_peer = '1111111111111111111111111111111111111111111111111111111111111111';
SET LOCAL crm.auth_rate_subject = '2222222222222222222222222222222222222222222222222222222222222222';
DO $$
DECLARE
  now_ms bigint := (extract(epoch FROM statement_timestamp()) * 1000)::bigint;
BEGIN
  INSERT INTO crm.auth_login_attempts (rate_key, attempt_count, started_at)
    VALUES (repeat('1',64), 1, now_ms-3600000), (repeat('2',64), 1, now_ms);
  PERFORM set_config('crm.session_hash', repeat('3',64), true);
  INSERT INTO crm.auth_sessions (token_hash,expires_at,envelope_version,key_id,nonce,tag,ciphertext)
    VALUES (repeat('3',64), 1, 1, 'fixture', decode(repeat('00',12),'hex'), decode(repeat('00',16),'hex'), decode('00','hex'));
  PERFORM set_config('crm.session_hash', repeat('4',64), true);
  INSERT INTO crm.auth_sessions (token_hash,expires_at,envelope_version,key_id,nonce,tag,ciphertext)
    VALUES (repeat('4',64), now_ms+3600000, 1, 'fixture', decode(repeat('00',12),'hex'), decode(repeat('00',16),'hex'), decode('00','hex'));
  PERFORM crm.purge_expired_auth_state();
  IF (SELECT count(*) FROM crm.auth_login_attempts) <> 1
    OR NOT EXISTS (SELECT FROM crm.auth_login_attempts WHERE rate_key=repeat('2',64))
    OR NOT EXISTS (SELECT FROM crm.auth_sessions WHERE token_hash=repeat('4',64)) THEN
    RAISE EXCEPTION 'A limpeza deve preservar sessões e limites vigentes';
  END IF;
  PERFORM set_config('crm.session_hash', repeat('3',64), true);
  IF EXISTS (SELECT FROM crm.auth_sessions) THEN
    RAISE EXCEPTION 'A limpeza deve eliminar a sessão vencida';
  END IF;
END
$$;
ROLLBACK;
SQL
printf 'Sessões e limites expirados removidos com acesso restrito\n'

as_backup <<'SQL'
DO $$
BEGIN
  IF current_user <> 'crm_backup'
    OR (SELECT count(*) FROM crm.workspace_records) <> 5
    OR (SELECT count(DISTINCT workspace_id) FROM crm.workspace_records) <> 2 THEN
    RAISE EXCEPTION 'O backup deve ler todos os registros das duas empresas';
  END IF;
  BEGIN
    DELETE FROM crm.workspace_records;
    RAISE EXCEPTION 'O papel de backup não pode alterar registros';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;
SQL

PGREQUIREAUTH=scram-sha-256 PGPASSWORD="$fixture_backup_password" \
  pg_dump --no-password --host=127.0.0.1 \
  --username=crm_backup --dbname=crm_fixture --schema=crm \
  --exclude-table=crm.auth_sessions --exclude-table=crm.auth_login_attempts \
  --exclude-table=crm.auth_webauthn_challenges --exclude-table=crm.auth_owner_recovery --inserts \
  | awk '/^INSERT INTO crm.workspace_records / { rows++ } END { exit rows != 5 }'
printf 'Cópia lógica sintética exportou as duas empresas com o papel de leitura\n'
