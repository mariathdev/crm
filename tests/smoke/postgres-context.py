#!/usr/bin/env python3
"""Check scoped encryption, legacy import and attachment restore in an internal Compose project."""

import argparse
import base64
import json
import os
import re
import secrets
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
RESTORE_READY = "PostgreSQL: cópia de anexos pronta para exportação."
MEDIA_RESTORE_READY = "PostgreSQL: cópia da mídia migrada pronta para exportação."
PIPELINE_RESTORE_READY = "PostgreSQL: catálogo de funis pronto para exportação."
RULES_RESTORE_READY = "PostgreSQL: regras de funil prontas para exportação."
LEAD_LINKS_RESTORE_READY = "PostgreSQL: vínculos de leads prontos para exportação."
COMMERCIAL_TOUCHES_RESTORE_READY = "PostgreSQL: toques de atribuição prontos para exportação."
COMMERCIAL_EVENTS_RESTORE_READY = "PostgreSQL: eventos comerciais prontos para exportação."
HANDLING_SESSIONS_RESTORE_READY = "PostgreSQL: sessões de atendimento prontas para exportação."
AD_CONFIGS_RESTORE_READY = "PostgreSQL: configurações de conversões prontas para exportação."
AD_SALES_RESTORE_READY = "PostgreSQL: vendas de conversões prontas para exportação."
AD_DELIVERIES_RESTORE_READY = "PostgreSQL: entregas de conversões prontas para exportação."
OPERATION_TASKS_RESTORE_READY = "PostgreSQL: tarefas operacionais prontas para exportação."
OPERATION_ALERTS_RESTORE_READY = "PostgreSQL: alertas operacionais prontos para exportação."
CALENDAR_SETTINGS_RESTORE_READY = "PostgreSQL: configurações de agenda prontas para exportação."
CALENDAR_EVENTS_RESTORE_READY = "PostgreSQL: compromissos de agenda prontos para exportação."
MEETING_TRANSCRIPTS_RESTORE_READY = "PostgreSQL: transcrições e trechos prontos para exportação."
MEETING_RECEIPTS_RESTORE_READY = "PostgreSQL: recibos de transcrição prontos para exportação."
MEETING_REQUESTS_RESTORE_READY = "PostgreSQL: solicitações de transcrição prontas para exportação."
COMPANY_PROFILES_RESTORE_READY = "PostgreSQL: perfis de empresa prontos para exportação."
COMPANY_MATERIALS_RESTORE_READY = "PostgreSQL: materiais de empresa prontos para exportação."
COMPANY_IMPORT_RESTORE_READY = "PostgreSQL: perfis, materiais e vínculos prontos para exportação."
OAUTH_REGISTRATION_RESTORE_READY = "PostgreSQL: aplicativos OAuth prontos para exportação."
OAUTH_GRANT_RESTORE_READY = "PostgreSQL: concessões OAuth prontas para exportação."
OAUTH_IMPORT_RESTORE_READY = "PostgreSQL: arquivo OAuth coordenado pronto para exportação."
EMAIL_MAILBOX_RESTORE_READY = "PostgreSQL: caixas de e-mail prontas para exportação."
EMAIL_CURSOR_RESTORE_READY = "PostgreSQL: cursores de e-mail prontos para exportação."
EMAIL_MESSAGE_RESTORE_READY = "PostgreSQL: mensagens de e-mail prontas para exportação."
EMAIL_ATTACHMENT_RESTORE_READY = "PostgreSQL: anexos de e-mail prontos para exportação."
EMAIL_IMPORT_RESTORE_READY = "PostgreSQL: arquivo de e-mail coordenado pronto para exportação."
NATIVE_EMAIL_GRANT_RESTORE_READY = "PostgreSQL: concessões das caixas nativas prontas para exportação."
EMAIL_LEAD_RESTORE_READY = "PostgreSQL: vínculos de lead do e-mail prontos para exportação."
EMAIL_REPLY_RESTORE_READY = "PostgreSQL: respostas de e-mail prontas para exportação."
EMAIL_REMOTE_RESTORE_READY = "PostgreSQL: coordenadas remotas de e-mail prontas para exportação."
EMAIL_DELIVERY_RESTORE_READY = "PostgreSQL: histórico de envio de e-mail pronto para exportação."
WORKFLOW_DEFINITIONS_RESTORE_READY = "PostgreSQL: definições de automação prontas para exportação."
WORKFLOW_RUNS_RESTORE_READY = "PostgreSQL: execuções de automação prontas para exportação."
WORKFLOW_EVENTS_RESTORE_READY = "PostgreSQL: evidências de automação prontas para exportação."
WHATSAPP_CATALOG_RESTORE_READY = "PostgreSQL: canais de WhatsApp prontos para exportação."
AI_AGENT_ARCHIVE_RESTORE_READY = "PostgreSQL: agentes de IA prontos para exportação."
AI_ACTION_ARCHIVE_RESTORE_READY = "PostgreSQL: definições de ações de IA prontas para exportação."
AI_PROVIDER_ARCHIVE_RESTORE_READY = "PostgreSQL: configurações de provedores de IA prontas para exportação."
AI_ACTION_RUN_ARCHIVE_RESTORE_READY = "PostgreSQL: execuções de ações de IA prontas para exportação."


def marker_is_readable(marker, lowered_dump):
    """Procura o marcador em texto legível ou em hexadecimal.

    Marcadores só com dígitos e curtos (como 520322) aparecem por acaso dentro de bytes cifrados em hexadecimal;
    nesses casos exige-se um vizinho que não seja dígito hexadecimal, o que só ocorre em texto legível.
    """
    if marker.isdigit() and len(marker) < 10:
        return re.search(rb"(?<![0-9a-f])" + marker + rb"(?![0-9a-f])", lowered_dump) is not None
    return marker.lower() in lowered_dump or marker.hex().encode("ascii") in lowered_dump


def verify(*, cutover_only=False, ai_action_run_only=False, email_mailbox_only=False, task_archive_only=False,
           calendar_archive_only=False, meeting_archive_only=False, company_archive_only=False, workflow_archive_only=False,
           whatsapp_catalog_only=False, selective_restore_only=False, webauthn_browser_only=False, transport_only=False,
           imap_inbound_only=False, oauth_authorization_only=False, queue_pulse_only=False, calendar_effects_only=False,
           workflow_http_effects_only=False, provisioned_email_only=False):
    project = f"follow-leadz-pg-context-{secrets.token_hex(4)}"
    compose = ["docker", "compose", "-p", project, "--profile", "test-postgres"]
    password = secrets.token_hex(32)
    backup_password = secrets.token_hex(32)
    oauth_archive_password = secrets.token_hex(32)
    environment = {**os.environ, "CRM_TEST_PG_PASSWORD": password}

    def run(*arguments, **options):
        return subprocess.run([*compose, *arguments], cwd=ROOT, check=True, **options)

    def restore_auth_mail():
        tables = ("auth_workspace_catalog", "auth_identity", "auth_workspace_membership",
                  "auth_invitations", "auth_invitation_delivery_attempts", "auth_recovery_requests")
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                   "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
                   *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE).stdout
        markers = (b"convite-aceito@example.test", b"convite-com-reinicio@example.test", b"[CRM] Seu convite", b"#token=",
                   b"mfa-owner@example.test", b"conta-desconhecida@example.test", b"workflow-actor@example.test",
                   b"portabilidade@example.test", b"#recovery=")
        if any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers):
            raise RuntimeError("A cópia lógica do convite expôs dados protegidos da operação.")
        inserts = {table: [row for row in dump.splitlines() if row.startswith(f"INSERT INTO crm.{table} ".encode())]
                   for table in tables}
        if len(inserts["auth_invitations"]) != 8 or len(inserts["auth_invitation_delivery_attempts"]) != 9:
            raise RuntimeError("A cópia lógica do convite não preservou todos os estados.")
        if len(inserts["auth_recovery_requests"]) != 3:
            raise RuntimeError("A cópia lógica deve preservar uma solicitação por endereço.")
        restore = b"SET CONSTRAINTS ALL DEFERRED;\n" + b"\n".join(row for table in tables for row in inserts[table])
        target = "crm_invitation_smtp_restored"
        run(*psql, "-d", target, "--single-transaction", "-f", "-", input=restore, stdout=subprocess.PIPE)
        states = run(*psql, "-d", target, "-At", "-c",
                     "SELECT state,count(*) FROM crm.auth_invitation_delivery_attempts GROUP BY state ORDER BY state",
                     stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if states != ["accepted|5", "declined|1", "obsolete|1", "uncertain|2"]:
            raise RuntimeError("O restauro alterou os estados de entrega dos convites.")
        recovery = run(*psql, "-d", target, "-At", "-c", "SELECT state FROM crm.auth_recovery_requests ORDER BY state",
                       stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if recovery != ["consumed", "consumed", "skipped"]:
            raise RuntimeError("O restauro alterou o consumo e o descarte de solicitação de recuperação.")
        visible = run(*psql, "-d", target, "-At", "-c", "SET ROLE crm_runtime; SELECT count(*) FROM crm.auth_recovery_requests;",
                      stdout=subprocess.PIPE, text=True).stdout.strip()
        if visible != "0":
            raise RuntimeError("A fila de recuperação precisa da conexão com exclusividade de escrita.")
        try:
            run(*psql, "-d", target, "--single-transaction", "-f", "-",
                input=("DELETE FROM crm.auth_invitation_delivery_attempts WHERE attempt_id=("
                       "SELECT delivery_attempt_id FROM crm.auth_invitations WHERE status='accepted' LIMIT 1);\n"),
                encoding="utf-8", capture_output=True)
        except subprocess.CalledProcessError as error:
            if "auth_invitation_delivery_fk" not in error.stderr:
                raise RuntimeError("A falta da tentativa restaurada deve violar a referência do convite.") from None
        else:
            raise RuntimeError("O convite restaurado perdeu sua tentativa SMTP.")
        print("SMTP PostgreSQL: nove tentativas e três solicitações restauradas com os dados protegidos.", flush=True)

    def restore_outbound_mail():
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                   "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
                   "--table=crm.email_outbound_attempts", stdout=subprocess.PIPE).stdout
        markers = (b"lead-saida@example.test", b"email_outbound_prova_cifrada", b"crm@crm.example.test",
                   b"provisioned-browser-recipient@example.test", b"PROVISIONED_BROWSER_SYNTHETIC",
                   b"imap-conversa-anterior@example.test", b"PROVISIONED_BROWSER_SYNTHETIC_REPLY", "Sa\u00edda pelo Chromium".encode("utf-8"))
        if any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers):
            raise RuntimeError("A c\u00f3pia l\u00f3gica do e-mail de sa\u00edda exp\u00f4s dados protegidos.")
        # Isolate the logical restore of the queue with its original identity, contact and IMAP dependencies.
        target = "crm_outbound_replies_restored"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {target} TEMPLATE crm_fixture")
        run(*psql, "-d", target, "-c", "TRUNCATE crm.email_outbound_attempts")
        original, wrong = run(*psql, "-d", "crm_fixture", "-qAt", "-F", "|", "-c", """
          SELECT outbound.reply_context_id, other.id
          FROM crm.email_outbound_attempts outbound
          JOIN LATERAL (SELECT id FROM crm.email_imap_history item
            WHERE item.workspace_id=outbound.workspace_id AND item.account_id=outbound.mailbox_account_id
              AND item.linked_contact_id IS DISTINCT FROM outbound.contact_id LIMIT 1) other ON true
          WHERE outbound.reply_context_id IS NOT NULL LIMIT 1
        """, stdout=subprocess.PIPE, text=True).stdout.strip().split("|")
        original, wrong = (f"'{identifier}'".encode() for identifier in (original, wrong))
        altered = b"".join(line.replace(original, wrong) if line.startswith(b"INSERT INTO crm.email_outbound_attempts ")
                           else line for line in dump.splitlines(keepends=True))
        if altered == dump:
            raise RuntimeError("A c\u00f3pia precisa conter a resposta vinculada.")
        try:
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=altered, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b"email_outbound_reply_context_fk" not in failure.stderr:
                diagnostic = re.search(rb'constraint "([a-z0-9_]+)"', failure.stderr)
                cause = diagnostic.group(1).decode() if diagnostic else "sem restri\u00e7\u00e3o identificada"
                raise RuntimeError(f"Falha inesperada no restauro SMTP: {cause}.") from None
        else:
            raise RuntimeError("A c\u00f3pia aceitou uma resposta vinculada a outro contato.")
        run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        counts = run(*psql, "-d", target, "-At", "-c",
                     "SELECT state,count(*) FROM crm.email_outbound_attempts GROUP BY state ORDER BY state",
                     stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if counts != ["accepted|5", "blocked|4", "uncertain|3"]:
            raise RuntimeError("A cópia restaurada divergiu dos estados de envio PostgreSQL.")
        visible = run(*psql, "-d", target, "-At", "-c",
                      "SET ROLE crm_runtime; SELECT count(*) FROM crm.email_outbound_attempts;",
                      stdout=subprocess.PIPE, text=True).stdout.strip()
        if visible != "0":
            raise RuntimeError("A caixa expôs histórico fora do contexto da empresa.")
        recovered = run(*psql, "-d", "crm_outbound_before_ack", "-At", "-c",
                        "SELECT state,count(*) FROM crm.email_outbound_attempts GROUP BY state ORDER BY state",
                        stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if recovered != ["accepted|2", "blocked|1", "paused|1", "uncertain|2"]:
            raise RuntimeError("O preparo da cópia não separou a intenção pausada da tentativa inconclusiva.")
        quarantined = run(*psql, "-d", "crm_outbound_corrupt_queue", "-At", "-c",
                           "SELECT state,count(*) FROM crm.email_outbound_attempts GROUP BY state ORDER BY state",
                           stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if quarantined != ["accepted|3", "blocked|1", "invalid|1", "uncertain|2"]:
            raise RuntimeError("O envelope inválido interrompeu a fila ou perdeu seu registro de quarentena.")
        print("SMTP de saída PostgreSQL: onze tentativas, caixa provisionada e respostas restauradas, pausa no destino e RLS verificados.", flush=True)

    def copy_outbound_before_ack():
        target = "crm_outbound_before_ack"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {target} TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {target} FROM PUBLIC; GRANT CONNECT ON DATABASE {target} TO crm_runtime")
        isolated = "crm_outbound_corrupt_queue"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {isolated} TEMPLATE crm_fixture")
        run(*psql, "-d", isolated, "--single-transaction", "-c",
            "ALTER TABLE crm.email_outbound_attempts DISABLE TRIGGER email_outbound_transition; "
            "UPDATE crm.email_outbound_attempts SET tag=decode(repeat('ff',16),'hex') WHERE state='queued'; "
            "ALTER TABLE crm.email_outbound_attempts ENABLE TRIGGER email_outbound_transition;")
        run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {isolated} FROM PUBLIC; GRANT CONNECT ON DATABASE {isolated} TO crm_runtime")

    def verify_conversion_intent_copy():
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                   "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
                   "--table=crm.ad_conversion_intents", "--table=crm.ad_conversion_relay_attempts",
                   stdout=subprocess.PIPE).stdout
        markers = (b"ctwa_prova_intencao_cifrada", b"gclid_prova_intencao_cifrada")
        if (dump.count(b"INSERT INTO crm.ad_conversion_intents ") != 8 or
                dump.count(b"INSERT INTO crm.ad_conversion_relay_attempts ") != 5) or any(
                marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers):
            raise RuntimeError("A cópia lógica perdeu intenções de conversão ou expôs identificadores de clique.")
        states = run(*psql, "-d", "crm_auth_before_recovery", "-At", "-c",
                     "SELECT coalesce(provider,''),state,count(*) FROM crm.ad_conversion_intents GROUP BY 1,2 ORDER BY 1,2",
                     stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if states != ["|blocked|2", "google|queued|4", "meta|queued|2"]:
            raise RuntimeError("A cópia PostgreSQL divergiu das intenções de conversão aceitas.")
        attempts = run(*psql, "-d", "crm_auth_before_recovery", "-At", "-c",
                       "SELECT state,count(*) FROM crm.ad_conversion_relay_attempts GROUP BY 1 ORDER BY 1",
                       stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if attempts != ["accepted|2", "blocked|1", "paused|1", "uncertain|2"]:
            raise RuntimeError("A cópia PostgreSQL divergiu dos recibos de conversão.")
        try:
            run(*psql, "-d", "crm_auth_before_recovery", "--single-transaction", "-c",
                "DELETE FROM crm.ad_conversion_relay_attempts; DELETE FROM crm.ad_conversion_intents",
                capture_output=True, encoding="utf-8")
        except subprocess.CalledProcessError as error:
            if "first_sale_conversion_proof" not in error.stderr:
                raise RuntimeError("O vínculo da primeira venda falhou por um motivo divergente.") from None
        else:
            raise RuntimeError("A cópia aceitou perder as intenções vinculadas ao primeiro ganho.")
        print("Conversões PostgreSQL: cópia preservou oito intenções, seis decisões e pausou a reserva pendente.", flush=True)

    def copy_inbound_without_command():
        damaged = "crm_auth_without_inbound_command"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {damaged} TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {damaged} FROM PUBLIC, crm_runtime")
        stripped = run(*psql, "-d", damaged, "-qAt", "-c", """
          WITH changed AS (
            UPDATE crm.inbox_postgres_inbound SET command_id=NULL,command_actor_id=NULL
            WHERE (workspace_id,message_id)=(
              SELECT inbound.workspace_id,inbound.message_id FROM crm.inbox_postgres_inbound inbound
              JOIN crm.operation_workflow_local_runs receipt ON receipt.workspace_id=inbound.workspace_id
                AND receipt.inbound_message_id=inbound.message_id
              WHERE inbound.command_id IS NOT NULL ORDER BY inbound.message_id LIMIT 1
            ) RETURNING 1
          ) SELECT count(*) FROM changed
        """, stdout=subprocess.PIPE, text=True).stdout.strip()
        if stripped != "1":
            raise RuntimeError("A fixture precisa de um comprovante nativo com chave de entrada.")
        run(*psql, "-d", "postgres", "-c", f"GRANT CONNECT ON DATABASE {damaged} TO crm_runtime")

    def copy_auth_before_recovery():
        copy_inbound_without_command()
        target = "crm_auth_before_recovery"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {target} TEMPLATE crm_fixture ALLOW_CONNECTIONS false")
        run(*psql, "-d", "postgres", "-c",
            f"REVOKE ALL ON DATABASE {target} FROM PUBLIC, crm_runtime; ALTER DATABASE {target} ALLOW_CONNECTIONS true")
        restore_native_imap_history(target)
        restore_whatsapp_configuration(target)
        attempts = run(*psql, "-d", target, "-qAt", "-c",
                       "SELECT status||':'||count(*) FROM crm.oauth_exchange_attempts GROUP BY status ORDER BY status",
                       stdout=subprocess.PIPE).stdout.splitlines()
        if attempts != [b"cancelled:1", b"confirmed:2", b"uncertain:1"]:
            raise RuntimeError("A cópia deve manter as três decisões de troca OAuth.")
        grants = run(*psql, "-d", target, "-qAt", "-c",
                     "SELECT state||':'||count(*) FROM crm.oauth_validation_grants GROUP BY state ORDER BY state",
                     stdout=subprocess.PIPE).stdout.strip()
        unlinked = run(*psql, "-d", target, "-qAt", "-c",
                       "SELECT count(*) FROM crm.oauth_exchange_attempts WHERE status='confirmed' AND grant_id IS NULL",
                       stdout=subprocess.PIPE).stdout.strip()
        if grants != b"authorized:1" or unlinked != b"1":
            raise RuntimeError("A cópia deve preservar a concessão assinada pelo titular.")
        run(*psql, "-d", target, "-c",
            "INSERT INTO crm.auth_recovery_requests (id,subject_digest,state,created_at,envelope_version,key_id,nonce,tag,ciphertext) "
            "VALUES (gen_random_uuid(),repeat('1',64),'queued',(extract(epoch from now())*1000)::bigint,"
            "1,'queued-restore-fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),decode('00','hex'))")
        try:
            run(*psql, "-d", target, "-c", "SET ROLE crm_runtime; SELECT crm.reset_restored_auth_state();",
                encoding="utf-8", capture_output=True)
        except subprocess.CalledProcessError as error:
            if "conexão exclusiva do escritor" not in error.stderr:
                raise RuntimeError("O preparo da cópia precisa recusar uma conexão sem exclusividade.") from None
        else:
            raise RuntimeError("A conexão sem exclusividade alterou a autenticação restaurada.")
        run(*psql, "-d", "postgres", "-c", f"GRANT CONNECT ON DATABASE {target} TO crm_runtime")

    def copy_inbox_wait_for_resume():
        target="crm_inbox_wait_resume_fixture"
        run(*psql,"-d","postgres","-c",f"CREATE DATABASE {target} TEMPLATE crm_fixture")
        run(*psql,"-d","postgres","-c",f"REVOKE ALL ON DATABASE {target} FROM PUBLIC; GRANT CONNECT ON DATABASE {target} TO crm_runtime")

    def copy_webhook_waits():
        for target in ('crm_webhook_waits_fixture','crm_webhook_waits_damaged'):
            run(*psql,'-d','postgres','-c',f'CREATE DATABASE {target} TEMPLATE crm_fixture')
            run(*psql,'-d','postgres','-c',f'REVOKE ALL ON DATABASE {target} FROM PUBLIC; GRANT CONNECT ON DATABASE {target} TO crm_runtime')
        run(*psql,'-d','crm_webhook_waits_damaged','-c',
            "UPDATE crm.operation_workflow_local_waits SET webhook_wait=false WHERE webhook_wait AND state='pending'")

    def verify_webhook_wait_copy():
        target='crm_webhook_waits_fixture'
        evidence=run(*psql,'-d',target,'-qAt','-c',"""
          SET ROLE crm_backup;
          SELECT wait.state,count(*),count(held.command_id),count(result.command_id)
          FROM crm.operation_workflow_local_waits wait
          LEFT JOIN crm.workflow_wait_restore_holds held ON held.workspace_id=wait.workspace_id AND held.command_id=wait.command_id
          LEFT JOIN crm.operation_workflow_local_runs result ON result.workspace_id=wait.workspace_id
            AND result.wait_command_id=wait.command_id AND result.webhook_wait
          WHERE wait.webhook_wait
          GROUP BY wait.state ORDER BY wait.state
        """,stdout=subprocess.PIPE,text=True).stdout.splitlines()
        if evidence != ['applied|2|1|2','blocked|1|0|0']:
            raise RuntimeError('O restauro da espera HTTPS diverge dos efeitos, da revogação e da pausa esperados.')
        try:
            run(*psql,'-d',target,'-c',
                'UPDATE crm.operation_workflow_local_runs SET webhook_wait=false WHERE webhook_wait',capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b'operation_workflow_run_webhook_fk' not in failure.stderr:
                raise
        else:
            raise RuntimeError('O resultado aceitou perder a origem HTTPS da espera.')
        print('PostgreSQL: cópia HTTPS conservou a origem do resultado e da espera pendente.',flush=True)

    def verify_queue_pulse():
        sql = (ROOT / "ops" / "postgres-queue-pulse.sql").read_bytes()
        result = run(*psql, "-d", "crm_fixture", "-qAt", stdout=subprocess.PIPE, input=sql).stdout
        pulse = json.loads(result)
        if set(pulse) != {"observedAt", "schemaVersion", "manual", "workflows", "attempts"}:
            raise RuntimeError("A consulta de filas devolveu campos divergentes.")
        observed_version = int(run(*psql, "-d", "crm_fixture", "-qAt", "-c",
                                   "SELECT max(version) FROM crm.schema_migrations", stdout=subprocess.PIPE).stdout)
        manual = pulse["manual"]
        if (pulse["schemaVersion"] != observed_version or manual["uncertain"] < 1
                or not isinstance(manual["due"], int) or not isinstance(manual["paused"], int)
                or set(pulse["attempts"]) != {"email", "conversion", "oauth", "calendar", "workflowHttp"}
                or len(result) > 2048):
            raise RuntimeError("A consulta agregada das filas divergiu da massa de conciliação.")
        for marker in (b"19995550110", b"CRM_SYNTHETIC_WHATSAPP_BOUND", b"JOB01B_CONTEUDO_SINTETICO_"):
            if marker in result:
                raise RuntimeError("A consulta de filas exibiu dados do fixture.")
        try:
            run(*psql, "-d", "crm_fixture", "-qAt", capture_output=True, input=b"SET SESSION AUTHORIZATION crm_runtime;\n" + sql)
        except subprocess.CalledProcessError as error:
            if b"permission denied to set role" not in error.stderr:
                raise RuntimeError("O runtime falhou por um motivo inesperado na consulta operacional.") from None
        else:
            raise RuntimeError("O runtime recebeu acesso à leitura agregada das empresas.")
        target = "crm_queue_pulse_probe"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {target} TEMPLATE crm_fixture")
        try:
            run(*psql, "-d", target, "-f", "-", input=b"""
              WITH fixture AS (
                INSERT INTO crm.send_intents
                  (workspace_id,id,kind,command_id,available_at,envelope_version,key_id,nonce,tag,ciphertext,created_at)
                SELECT '9c550003-e023-469a-9aee-2d211dc509c5',gen_random_uuid(),'manual-message',gen_random_uuid(),
                  '1970-01-01T00:00:00Z',1,'pulse-fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),
                  decode('ffff','hex'),statement_timestamp()-interval '10 seconds'
                FROM generate_series(1,2) RETURNING workspace_id,id
              )
              INSERT INTO crm.manual_send_restore_holds (workspace_id,intent_id)
                SELECT workspace_id,id FROM fixture ORDER BY id LIMIT 1;
              INSERT INTO crm.email_outbound_attempts (workspace_id,id,command_id,contact_id,account_id,state,
                started_at,reserved_at,ended_at,envelope_version,key_id,nonce,tag,ciphertext)
              SELECT '9c550003-e023-469a-9aee-2d211dc509c5',gen_random_uuid(),gen_random_uuid(),27,gen_random_uuid(),state,
                statement_timestamp()-interval '1 day',
                CASE WHEN state='started' THEN statement_timestamp()-interval '10 seconds' END,
                CASE WHEN state='paused' THEN statement_timestamp() END,
                1,'pulse-fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),decode('ffff','hex')
              FROM (VALUES ('queued'),('paused'),('started')) AS fixture(state);
            """)
            augmented = json.loads(run(*psql, "-d", target, "-qAt", stdout=subprocess.PIPE, input=sql).stdout)
            if augmented["manual"]["due"] != manual["due"] + 1 or augmented["manual"]["paused"] != manual["paused"] + 1:
                raise RuntimeError("A consulta confundiu espera vencida com pausa de restauração.")
            email = augmented["attempts"]["email"]
            previous_email = pulse["attempts"]["email"]
            if any(email[state] != previous_email[state] + 1 for state in ("queued", "paused", "inFlight")):
                raise RuntimeError("A consulta não distinguiu fila, pausa e tentativa SMTP.")
            if previous_email["inFlight"] == 0 and not 8 <= email["oldestInFlightSeconds"] < 60:
                raise RuntimeError("A idade da tentativa começou antes da reserva SMTP.")
        finally:
            run(*psql, "-d", "postgres", "-c", f"DROP DATABASE {target}")
        print("PostgreSQL: consulta agregada conferiu a conciliação e recusou elevação de papel.", flush=True)

    def restore_whatsapp_configuration(target):
        table = "crm.whatsapp_channel_configuration"
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                   "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
                   f"--table={table}", stdout=subprocess.PIPE).stdout
        marker = b"WA_DATABASE_SYNTHETIC"
        validation_marker = "WhatsApp de validação".encode()
        if (dump.count(f"INSERT INTO {table} ".encode()) != 3
                or any(value in dump or value.hex().encode() in dump.lower() for value in (marker, validation_marker))):
            raise RuntimeError("A cópia dos canais não preservou três configurações cifradas.")
        run(*psql, "-d", target, "--single-transaction", "-f", "-",
            input=f"DELETE FROM {table};\n".encode() + dump, stdout=subprocess.PIPE)
        affected = run(*psql, "-d", target, "-qAt", "-c", f"""SET ROLE crm_runtime;
            SELECT set_config('crm.workspace_id', 'default', false);
            WITH copies AS (SELECT workspace_id FROM {table}),
              changed AS (UPDATE {table} SET tag=tag RETURNING workspace_id)
            SELECT (SELECT count(*) FROM copies) || ':' || (SELECT count(*) FROM changed);""",
            stdout=subprocess.PIPE).stdout.splitlines()
        if affected[-1] != b"1:0":
            raise RuntimeError("O papel de runtime sem exclusividade obteve acesso indevido ao catálogo.")
        print("WhatsApp PostgreSQL: cópia preservou três configurações cifradas e o isolamento.", flush=True)

    def restore_native_imap_history(target):
        tables = ("email_imap_mailboxes", "email_imap_cursors", "email_imap_received", "email_imap_history", "email_imap_lead_links")
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                   "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture", "--data-only", "--inserts",
                   *(f"--table=crm.{table}" for table in tables),
                   stdout=subprocess.PIPE).stdout
        markers = (b"Recepcao de validacao", b"cliente@example.test", b"Arquivo de validacao", b"nota.html")
        inserts = [[row for row in dump.splitlines() if row.startswith(f"INSERT INTO crm.{table} ".encode())] for table in tables]
        if (list(map(len, inserts)) != [1, 1, 4, 4, 3]
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A projeção IMAP divergiu do total cifrado da caixa.")
        origin_columns = run(*psql, "-d", "crm_fixture", "-At", "-c",
            "SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_catalog.pg_attribute "
            "WHERE attrelid='crm.inbox_contact_addresses'::regclass AND attnum>0 AND NOT attisdropped AND attgenerated=''",
            stdout=subprocess.PIPE).stdout.decode("ascii").strip()
        origin_rows = run(*psql, "-d", "crm_fixture", "-c", "SET ROLE crm_backup", "-c",
                          f"COPY (SELECT {origin_columns} FROM crm.inbox_contact_addresses WHERE email_imap_origin_id IS NOT NULL) TO STDOUT",
                          stdout=subprocess.PIPE).stdout
        if len(origin_rows.splitlines()) != 1 or b"novo-imap@example.test" in origin_rows:
            raise RuntimeError("A cópia da origem IMAP não preservou exatamente a ficha criada.")
        clear = [b"DELETE FROM crm.inbox_contact_addresses WHERE email_imap_origin_id IS NOT NULL;",
                 *(f"DELETE FROM crm.{table};".encode() for table in reversed(tables))]
        restore = b"\n".join([b"SET CONSTRAINTS ALL DEFERRED;", *clear, *(row for table in inserts for row in table),
                              f"COPY crm.inbox_contact_addresses ({origin_columns}) FROM STDIN;".encode()]) + b"\n" + origin_rows + b"\\.\n"
        run(*psql, "-d", target, "--single-transaction", "-f", "-", input=restore, stdout=subprocess.PIPE)

    def verify_imap_history_copy():
        try:
            run(*psql, "-d", "crm_auth_before_recovery", "-c", "DELETE FROM crm.email_imap_history WHERE linked_contact_id IS NULL",
                capture_output=True, encoding="utf-8")
        except subprocess.CalledProcessError as error:
            if "email_imap_received_projection_proof" not in error.stderr:
                raise RuntimeError("A cópia recusou a remoção da projeção por motivo divergente.") from None
        else:
            raise RuntimeError("A cópia IMAP aceitou perder a projeção autenticada.")
        try:
            run(*psql, "-d", "crm_auth_before_recovery", "-c", "DELETE FROM crm.email_imap_lead_links WHERE message_id NOT IN (SELECT email_imap_origin_id FROM crm.inbox_contact_addresses WHERE email_imap_origin_id IS NOT NULL)",
                capture_output=True, encoding="utf-8")
        except subprocess.CalledProcessError as error:
            if "email_imap_history_lead_link_proof" not in error.stderr:
                raise RuntimeError("A cópia recusou a remoção do vínculo por motivo divergente.") from None
        else:
            raise RuntimeError("A cópia IMAP aceitou perder o vínculo com o contato.")
        try:
            run(*psql, "-d", "crm_auth_before_recovery", "-c",
                "DELETE FROM crm.inbox_contact_addresses WHERE email_imap_origin_id IS NOT NULL",
                capture_output=True, encoding="utf-8")
        except subprocess.CalledProcessError as error:
            if "email_imap_created_link_origin_proof" not in error.stderr:
                raise RuntimeError("A cópia recusou a retirada da origem por motivo divergente.") from None
        else:
            raise RuntimeError("A cópia IMAP aceitou perder a prova de origem da ficha.")
        print("IMAP PostgreSQL: cópia conservou quatro projeções cifradas e recusou perder o vínculo com o MIME.", flush=True)

    def verify_contact_opposition_copy():
        proofs = []
        for database in ("crm_fixture", "crm_auth_before_recovery"):
            proofs.append(run(*psql, "-d", database, "-qAt", "-c", """
                SET ROLE crm_backup;
                SELECT workspace_id,contact_id,key_id,encode(nonce,'hex'),encode(tag,'hex'),encode(ciphertext,'hex')
                FROM crm.inbox_contact_oppositions
            """,stdout=subprocess.PIPE,text=True).stdout.strip().splitlines())
        if len(proofs[0]) != 1 or proofs[0] != proofs[1]:
            raise RuntimeError("A oposicao repetida deve manter o mesmo comprovante na copia.")
        restricted = run(*psql, "-d", "crm_auth_before_recovery", "-qAt", "-c",
                         "SET ROLE crm_runtime; SET crm.workspace_id='default'; SELECT count(*) FROM crm.inbox_contact_oppositions",
                         stdout=subprocess.PIPE, text=True).stdout.strip()
        if restricted != "0":
            raise RuntimeError("O destino revelou uma oposição de outra empresa.")
        guard = (ROOT / "ops/postgres-check-rollback-136.sql").read_text(encoding="utf-8")
        cases = (("crm_auth_before_recovery", b"f"), ("crm_opposition_empty", b"t"))
        run(*psql, "-d", "postgres", "-c",
            "CREATE DATABASE crm_opposition_empty TEMPLATE crm_auth_before_recovery")
        run(*psql, "-d", "crm_opposition_empty", "-c", "TRUNCATE crm.inbox_contact_oppositions")
        for database, allowed in cases:
            result = run(*psql, "-d", database, "-qAt", "-f", "-", input=guard.encode(),
                         stdout=subprocess.PIPE).stdout.strip()
            if result != allowed:
                raise RuntimeError("A guarda de retorno ao 136 divergiu da prova de oposição.")
        run(*psql, "-d", "postgres", "-c", "ALTER ROLE crm_backup NOBYPASSRLS")
        try:
            run(*psql, "-d", "crm_opposition_empty", "-qAt", "-f", "-",
                input=guard.encode(), capture_output=True)
        except subprocess.CalledProcessError as denied:
            if b"t" in denied.stdout.splitlines():
                raise RuntimeError("A guarda reportou retorno seguro com papel de backup sem BYPASSRLS.") from None
        else:
            raise RuntimeError("A guarda aceitou um papel de backup sem BYPASSRLS.")
        finally:
            run(*psql, "-d", "postgres", "-c", "ALTER ROLE crm_backup BYPASSRLS")
        print("PostgreSQL: oposição preservou a prova e bloqueou retorno ao 136.", flush=True)

    def verify_workflow_inbox_copy(database="crm_auth_before_recovery"):
        totals = run(*psql, "-d", database, "-qAt", "-c", """
          SET ROLE crm_backup;
          SELECT count(*),count(DISTINCT run.workspace_id),count(DISTINCT run.workflow_id),
            count(source.command_id) FILTER (WHERE source.command_actor_id='owner')
          FROM crm.operation_workflow_local_runs run
          JOIN crm.inbox_postgres_inbound source ON source.workspace_id=run.workspace_id
            AND source.message_id=run.inbound_message_id AND source.contact_id=run.contact_id
          WHERE run.wait_command_id IS NULL
        """, stdout=subprocess.PIPE, text=True).stdout.strip()
        if totals != "3|1|2|2":
            raise RuntimeError("A cópia da automação perdeu entradas ou misturou empresas.")
        change = """
          WITH target AS (
            SELECT workspace_id,command_id,contact_id FROM crm.operation_workflow_local_runs
            WHERE inbound_message_id IS NOT NULL AND wait_command_id IS NULL ORDER BY command_id LIMIT 1
          ), alternative AS (
            SELECT source.message_id FROM target
            JOIN crm.inbox_postgres_inbound source ON source.workspace_id=target.workspace_id AND source.contact_id<>target.contact_id
            WHERE NOT EXISTS(SELECT 1 FROM crm.operation_workflow_local_runs used
              WHERE used.workspace_id=source.workspace_id AND used.inbound_message_id=source.message_id)
            LIMIT 1
          )
          UPDATE crm.operation_workflow_local_runs run
          SET inbound_message_id=(SELECT message_id FROM alternative)
          FROM target WHERE target.workspace_id=run.workspace_id AND target.command_id=run.command_id;
        """
        try:
            run(*psql, "-d", database, "--single-transaction", "-f", "-", input=change.encode(), capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b"operation_workflow_local_run_inbound_fk" not in failure.stderr:
                raise
        else:
            raise RuntimeError("A automação aceitou vincular uma mensagem de outro contato.")
        print("Automação PostgreSQL: três execuções vinculadas e troca de contato recusada.", flush=True)

    def verify_workflow_inbox_waits(database="crm_auth_before_recovery", *, restored=True):
        evidence = run(*psql, "-d", database, "-qAt", "-c", """
          SET ROLE crm_backup;
          SELECT wait.state,count(*),count(held.command_id),count(result.command_id)
          FROM crm.operation_workflow_local_waits wait
          JOIN crm.inbox_postgres_inbound source ON source.workspace_id=wait.workspace_id
            AND source.message_id=wait.inbound_message_id AND source.contact_id=wait.contact_id
          LEFT JOIN crm.workflow_wait_restore_holds held ON held.workspace_id=wait.workspace_id AND held.command_id=wait.command_id
          LEFT JOIN crm.operation_workflow_local_runs result ON result.workspace_id=wait.workspace_id
            AND result.wait_command_id=wait.command_id AND result.inbound_message_id=wait.inbound_message_id
          WHERE wait.due_at-wait.queued_at IN (5000,3600000)
          GROUP BY wait.state ORDER BY wait.state
        """, stdout=subprocess.PIPE, text=True).stdout.splitlines()
        if evidence != ["applied|1|0|1", "blocked|2|0|0", f"pending|1|{int(restored)}|0"]:
            raise RuntimeError("O estado da fila de inbox diverge da admissão e da pausa esperadas.")
        try:
            run(*psql, "-d", database, "--single-transaction", "-f", "-", input=b"""
              UPDATE crm.operation_workflow_local_runs SET inbound_message_id=NULL
              WHERE wait_command_id IS NOT NULL AND inbound_message_id IS NOT NULL;
            """, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b"operation_workflow_inbound_wait_result_fk" not in failure.stderr:
                raise
        else:
            raise RuntimeError("O resultado aceitou apagar a origem da espera.")
        print("PostgreSQL: uma espera aplicada e duas bloqueadas, com a pendência preservada.", flush=True)

    def restore_tables():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.messages",
            "--table=crm.message_attachments", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"DAT03_PII_", b"DAT05_ATTACHMENT_")
        if (dump.count(b"INSERT INTO crm.contacts ") != 5
                or dump.count(b"INSERT INTO crm.messages ") != 5
                or dump.count(b"INSERT INTO crm.message_attachments ") != 4
                or any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia lógica cifrada contém dados de teste legíveis ou registros insuficientes.")
        run(*psql, "-d", "crm_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia lógica pelo papel de backup incluiu cinco pares e quatro referências sem expor conteúdo.")
        run(*psql, "-d", "crm_restore_fixture", "-c", "NOTIFY crm_test_restore_complete")

    def run_restore_check(arguments, ready, restore, *, env=None, after=None, extra=()):
        command = [*compose, *arguments]
        pending = {ready: restore, **dict(extra)}
        if after is not None:
            marker, action = after
            pending[marker] = action
        with subprocess.Popen(command, cwd=ROOT, env=environment if env is None else env, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace") as check:
            try:
                for line in check.stdout:
                    print(line, end="", flush=True)
                    action = pending.pop(line.strip(), None)
                    if action is not None:
                        action()
                if check.wait() or pending:
                    raise RuntimeError("A verificação PostgreSQL descartável não confirmou a restauração.")
            finally:
                if check.poll() is None:
                    check.terminate()
                    try:
                        check.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        check.kill()
                        check.wait()

    cutover_markers = (b"CUTOVER_REHEARSAL_PRIVATE", b"MIG59_AUTOMACAO_PRIVADA", b"MIG71_CONTEUDO_PRIVADO", b"rehearsal.pdf")

    def verify_publication_pulse(database, *, paused):
        pulse = json.loads(run(*psql, "-d", database, "-qAt", "-f", "-",
                               input=(ROOT / "ops/postgres-queue-pulse.sql").read_bytes(),
                               stdout=subprocess.PIPE).stdout)
        expected = {"queued": 0 if paused else 2, "paused": 2 if paused else 0,
                    "uncertain": 1, "inFlight": 0, "oldestInFlightSeconds": None}
        for queue in ("calendar", "workflowHttp", "email"):
            if pulse["attempts"][queue] != expected:
                raise RuntimeError(f"O pulso diverge do estado da fila {queue}.")
        if any(marker in json.dumps(pulse) for marker in ("example.test", "CUTOVER_REHEARSAL_EFFECT_TEST")):
            raise RuntimeError("O pulso incluiu dados de uma empresa.")

    def restore_cutover():
        tables = ("contacts", "contact_identifiers", "messages", "message_attachments", "import_batches", "imported_memberships",
                  "pipeline_catalog", "pipeline_catalog_stages", "pipeline_routing_rules", "lead_pipeline_links", "commercial_touches",
                  "commercial_events", "handling_sessions",
                  "whatsapp_channels", "whatsapp_channel_selections", "workflow_definitions", "workflow_definition_directory",
                  "workflow_runs", "workflow_run_directory", "workflow_event_evidence",
                  "ai_action_definitions", "ai_action_run_history", "auth_workspace_catalog", "auth_identity",
                  "auth_workspace_membership", "operation_calendars", "operation_calendar_revisions",
                  "operation_calendar_events", "operation_calendar_event_revisions", "calendar_effect_outbox",
                  "calendar_effect_attempts", "operation_workflow_drafts", "operation_workflow_draft_revisions",
                  "operation_workflow_local_runs", "workflow_http_outbox", "inbox_contact_authority", "inbox_contact_display", "inbox_contact_addresses", "inbox_restore_suppressions", "inbox_contact_oppositions", "email_imap_mailboxes", "email_imap_cursors", "email_imap_received", "email_imap_history", "email_outbound_attempts")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_cutover_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.message_attachments ") != 2 or dump.count(b"INSERT INTO crm.ai_action_definitions ") != 3
                or dump.count(b"INSERT INTO crm.ai_action_run_history ") != 5 or dump.count(b"'execucoes-acoes-ia'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump
                    for marker in (*cutover_markers, b"CUTOVER_REHEARSAL_EFFECT_TEST", b"cutover-sender@example.test",
                                   b"cutover-recipient@example.test", b"cutover-confirmed-calendar", b"cutover-confirmed-workflow"))):
            raise RuntimeError("A cópia conjunta diverge dos registros esperados ou contém conteúdo legível.")
        expected = {"calendar_effect_outbox": 4, "calendar_effect_attempts": 2, "workflow_http_outbox": 4,
                    "operation_workflow_local_runs": 4, "email_imap_mailboxes": 2, "email_imap_cursors": 2, "email_imap_received": 2,
                    "email_imap_history": 2, "email_outbound_attempts": 4}
        if any(dump.count(f"INSERT INTO crm.{table} ".encode()) != count for table, count in expected.items()):
            raise RuntimeError("A copia conjunta precisa dos efeitos de agenda, automacao e SMTP das duas empresas.")
        restore = (*psql, "-d", "crm_cutover_restore_fixture", "--single-transaction", "-f", "-")
        for removed, constraint in ((("calendar_effect_attempts",), "calendar_publication_required_attempt_fk"),
                                    (("workflow_http_outbox",), "workflow_run_required_publication_fk"),
                                    (("email_imap_mailboxes", "email_imap_cursors", "email_imap_received", "email_imap_history"),
                                     "email_outbound_provisioned_mailbox_fk")):
            incomplete = b"".join(line for line in dump.splitlines(keepends=True)
                                  if not line.startswith(tuple(f"INSERT INTO crm.{name} ".encode() for name in removed)))
            try:
                run(*restore, input=incomplete, capture_output=True)
            except subprocess.CalledProcessError as failure:
                if constraint.encode() not in failure.stderr:
                    raise
            else:
                raise RuntimeError(f"A copia conjunta aceitou omitir {removed}.")
        verify_publication_pulse("crm_cutover_fixture", paused=False)
        run(*restore, input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: agenda, automacao e SMTP reabriram com o legado na mesma copia das duas empresas.", flush=True)
        run(*psql, "-d", "crm_cutover_restore_fixture", "-c", "NOTIFY crm_test_cutover_restore_complete")

    def restore_cutover_selective():
        verify_publication_pulse("crm_cutover_restore_fixture", paused=True)
        print("PostgreSQL: pulso distinguiu fila, pausa e incerteza apos o corte.", flush=True)
        selected_tables = ("contacts", "contact_identifiers", "messages", "message_attachments",
                           "inbox_contact_authority", "inbox_contact_addresses", "inbox_postgres_inbound", "inbox_restore_suppressions", "inbox_contact_oppositions")
        markers = (*cutover_markers, b"CUTOVER_REHEARSAL_NATIVE_PRIVATE", "CANCELAR INSCRIÇÃO".encode("utf-8"))
        selected = run(
            "exec", "-T", "-e", "PGOPTIONS=-c crm.workspace_id=default", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_runtime", "--dbname=crm_cutover_fixture",
            "--enable-row-security", "--data-only", "--inserts", *(f"--table=crm.{table}" for table in selected_tables),
            stdout=subprocess.PIPE,
        ).stdout
        lower_selected = selected.lower()
        native_entries = [line for line in selected.splitlines(keepends=True)
                          if line.startswith(b"INSERT INTO crm.inbox_postgres_inbound ")]
        if (selected.count(b"INSERT INTO crm.message_attachments ") != 1
                or len(native_entries) != 2
                or any(marker.lower() in lower_selected or marker.hex().encode("ascii") in lower_selected for marker in markers)):
            raise RuntimeError("A projeção seletiva contém dados fora do inventário ou conteúdo legível.")
        restore = (*psql, "-d", "crm_cutover_selective_fixture", "--single-transaction", "-f", "-")
        try:
            run(*restore, input=selected.replace(native_entries[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_native_message_inbound_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir a entrada nativa ausente.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma mensagem sem o comprovante nativo.")
        suppression = run("exec", "-T", "-e", "PGOPTIONS=-c crm.workspace_id=default", "--user", "postgres", "postgres-fixture",
                          "pg_dump", "--no-password", "--username=postgres", "--role=crm_runtime", "--dbname=crm_cutover_restore_fixture",
                          "--enable-row-security", "--data-only", "--inserts", "--table=crm.inbox_restore_suppressions", stdout=subprocess.PIPE).stdout
        if suppression.count(b"INSERT INTO crm.inbox_restore_suppressions ") != 1 or b"CANCELAR" in suppression:
            raise RuntimeError("O backup da supressao precisa preservar uma marca cifrada.")
        missing_index = b"".join(line for line in selected.splitlines(keepends=True)
                                 if not line.startswith(b"INSERT INTO crm.inbox_contact_addresses "))
        try:
            run(*restore, input=missing_index+suppression, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b"inbox_restore_suppression_index_fk" not in failure.stderr:
                raise
        else:
            raise RuntimeError("A marca restaurada aceitou perder o indice autenticado.")
        run(*restore, input=selected+suppression, stdout=subprocess.PIPE)
        run(*psql, "-d", "crm_cutover_restore_fixture", "-c",
            "UPDATE crm.inbox_restore_suppressions SET tag=decode(repeat('ff',16),'hex')")
        run(*psql, "-d", "crm_cutover_selective_fixture", "-c", "NOTIFY crm_test_selective_restore_complete")

    def restore_runtime_writer():
        excluded = ("schema_migrations", "auth_sessions", "auth_login_attempts", "auth_webauthn_challenges", "auth_owner_recovery")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_http_fixture",
            "--data-only", "--inserts", "--schema=crm", *(f"--exclude-table=crm.{table}" for table in excluded),
            stdout=subprocess.PIPE,
        ).stdout
        retained = ("auth_identity", "auth_webauthn_credentials", "auth_workspace_creations", "auth_invitations", "inbox_schedule_history", "pipeline_stage_history",
                    "pipeline_routing_rules", "operation_pipeline_routing_drafts", "operation_pipeline_routing_revisions",
                    "operation_pipeline_activation_heads", "operation_pipeline_activations",
                    "inbox_contact_label_history", "inbox_contact_handoff_revisions", "inbox_contact_handoff_state",
                    "inbox_contact_attribution_state", "inbox_contact_attribution_entries",
                    "inbox_contact_profile_history", "inbox_confirmed_drafts",
                    "inbox_contact_assignments", "inbox_contact_stage_moves", "inbox_contact_first_sales",
                    "inbox_contact_addresses", "inbox_canonical_contact_emails",
                    "inbox_postgres_inbound", "send_attempts", "email_mailboxes", "email_mailbox_directory", "email_messages", "email_archived_lead_links",
                    "whatsapp_channels", "whatsapp_channel_selections",
                    "email_attachments", "email_attachment_directory", "operation_tasks", "operation_task_import_keys", "operation_alerts",
                    "operation_task_records", "operation_task_revisions", "operation_task_notifications",
                    "operation_task_notification_reads", "calendar_settings", "calendar_directory", "calendar_events",
                    "meeting_transcript_import_sources", "meeting_transcript_records",
                    "operation_calendars", "operation_calendar_revisions", "operation_calendar_events", "operation_calendar_event_revisions",
                    "operation_calendar_ics_keys",
                    "company_profiles","company_materials","company_material_directory","company_logo_links",
                    "operation_campaign_drafts","operation_campaign_recipients","operation_campaign_cancellations",
                    "operation_campaign_dispatches","operation_campaign_intents",
                    "campaign_archive_pins","campaign_archives","campaign_archive_steps","campaign_archive_audiences",
                    "operation_company_profiles","operation_company_profile_revisions",
                    "operation_company_materials","operation_company_material_uploads","operation_company_material_removals",
                    "operation_company_archive_material_removal_state", "workflow_definitions", "workflow_definition_directory",
                    "workflow_runs", "workflow_run_directory", "operation_workflow_drafts", "operation_workflow_draft_revisions",
                    "operation_workflow_local_runs", "operation_workflow_local_waits",
                    "inbox_native_handling_heads", "inbox_native_handling_sessions",
                    "saved_reply_archive_roots", "saved_reply_archives", "saved_reply_archive_attachments",
                    "operation_saved_replies", "operation_saved_reply_attachments", "operation_saved_reply_retirements",
                    "operation_saved_reply_retirement_state")
        synthetic_values = ("convite-099-gestor@example.test", "Gestor sintético convidado", "Pessoa convidada pelo gestor",
                            "Rascunho sintético protegido 103", "Mensagem privada de campanha 103.",
                            "Rascunho sintético protegido do lead", "Rascunho sintético retirado pela intervenção",
                            "clique-sintetico-cifrado", "origem-sintetica-inicial", "origem-sintetica-final", "Etiqueta durável sintética 085",
                            "Conversa sintética para automação de etapa", "Etiqueta sintética de etapa", "etapa-workflow-fixture-090",
                            "Etiqueta após reiniciar 091",
                            "Contato renomeado no PostgreSQL", "Cliente A",
                            "atual@contato.example.test", "%PDF-confirmado-empresa-1", "Contato criado na caixa PostgreSQL",
                            "prospecto-sintetico-pg", "Primeira mensagem nativa cifrada", "Cadastro manual PostgreSQL",
                            "cadastro-postgres@example.test", "caixa-arquivada-http@example.test",
                            "Contato criado do arquivo sintético", "criacao-do-arquivo@example.test",
                            "alterado-depois-do-vinculo@example.test", "reaproveitar@xn--comrcio-dya.test",
                            "reaproveitar@ｃｏｍéｒｃｉｏ.test",
                            "E-mail sintético arquivado pelo PostgreSQL", "Anexo sintético restaurado pelo PostgreSQL.",
                            "WhatsApp histórico comercial sintético", "5511987600195", "77115533000095@lid",
                            "Retorno comercial arquivado", "Tarefa sintética migrada com o e-mail.",
                            "Tarefa nativa cifrada", "Descrição guardada na revisão PostgreSQL.", "Alerta cifrado de prazo nativo",
                            "Agenda sintética restaurada pelo PostgreSQL", "Compromisso sintético restaurado pelo PostgreSQL",
                            "Conteúdo do compromisso sintético de migração.", "pessoa-agenda@example.test",
                            "Transcrição sintética da agenda", "Trecho sintético da reunião restaurado no PostgreSQL.",
                            "Agenda nativa cifrada do CRM", "Hora nativa protegida do CRM",
                            "Pauta sintética protegida do compromisso.", "agenda-nativa@example.test",
                            "Empresa sintética de validação","Diretrizes da empresa.txt",
                            "Material sintético de inteligência migrado para o PostgreSQL.",
                            "Empresa com perfil PostgreSQL revisado","Serviço protegido no PostgreSQL",
                            "Material nativo de validação.txt","Documento novo cifrado do perfil empresarial.",
                            "Automação sintética arquivada","https://automacao.example.com/fixture","synthetic-workflow-archive-only",
                            "Dados privados da execução sintética arquivada.", "Rascunho PostgreSQL com revisão cifrada",
                            "Dados privados do rascunho nativo", "synthetic-native-draft-only",
                            "Resposta salva sintética da migração", "A resposta foi preservada após o corte.",
                            "Material da resposta.csv", "Bytes privados de uma mensagem salva sintética.",
                            "Mensagem salva nativa cifrada", "Texto nativo privado da biblioteca.",
                            "Anexo nativo da biblioteca.csv", "CSV privado da escrita PostgreSQL.",
                            "Regra de rascunho protegida", "Campanha sintética prioritária", "distribuicao-nativa-fixture",
                            "primeira-origem-venda-097", "ultimo-clique-venda-097", "clique-depois-da-venda-097",
                            "privado-uid-importado-098", "intervalo-em-conflito-098", "Visita iCalendar atualizada no PostgreSQL")
        if (any(f"INSERT INTO crm.{table} ".encode() not in dump for table in retained)
                or any(f"INSERT INTO crm.{table} ".encode() in dump for table in excluded)
                or any(value.encode() in dump or value.encode().hex().encode() in dump.lower() for value in synthetic_values)):
            raise RuntimeError("A cópia do escritor contém dados legíveis ou diverge do inventário de restauração.")
        restore = (*psql, "-d", "crm_http_recovered_fixture", "--single-transaction", "-f", "-")
        routing_revisions = {int(match.group(1)): line for line in dump.splitlines(keepends=True)
                             if line.startswith(b"INSERT INTO crm.operation_pipeline_routing_revisions ")
                             if (match := re.search(rb"\bVALUES \('default', (\d+),", line))}
        if set(routing_revisions) != {1, 2, 3}:
            raise RuntimeError("O ensaio precisa registrar as três revisões do rascunho de distribuição.")
        restore_routing = (*restore, "--set=VERBOSITY=verbose")
        stage = next((line for line in dump.splitlines(keepends=True)
                      if line.startswith(b"INSERT INTO crm.inbox_contact_stage_moves ")
                      and b"VALUES ('default', " in line and re.search(rb", NULL, '[0-9a-f-]{36}'\);\r?\n$", line)), None)
        if not stage:
            raise RuntimeError("O ensaio precisa registrar o ganho fora de uma automação.")
        sale_id = stage.rsplit(b", ", 1)[1].split(b")", 1)[0]
        sale = next((line for line in dump.splitlines(keepends=True)
                     if line.startswith(b"INSERT INTO crm.inbox_contact_first_sales ") and sale_id in line), None)
        if not sale:
            raise RuntimeError("O ensaio precisa registrar a primeira venda vinculada ao ganho.")
        for removed, constraint in ((sale, b"inbox_stage_first_sale_fk"), (stage, b"inbox_first_sale_stage_fk")):
            try:
                run(*restore_routing, input=dump.replace(removed, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if constraint not in failure.stderr:
                    raise RuntimeError("O restauro falhou antes de verificar os vínculos da venda.") from failure
            else:
                raise RuntimeError("O restauro aceitou a falta de um vínculo da venda nativa.")
        cases = ((1, (b"pipeline_routing_draft_previous_revision_fk",)),
                 (3, (b"pipeline_routing_draft_revision_fk", b"pipeline_routing_draft_is_latest")))
        for revision, constraints in cases:
            torn_routing = dump.replace(routing_revisions[revision], b"", 1)
            try:
                run(*restore_routing, input=torn_routing, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if not any(constraint in failure.stderr for constraint in constraints):
                    raise RuntimeError("O restauro falhou antes de verificar a cadeia da distribuição.") from failure
            else:
                raise RuntimeError("O restauro aceitou uma revisão ausente da distribuição.")
        routing_head = next(line for line in dump.splitlines(keepends=True)
                            if line.startswith(b"INSERT INTO crm.operation_pipeline_routing_drafts ")
                            and b"VALUES ('default', " in line)
        rewound_head, changes = re.subn(rb", 3\)(?=;\r?\n$)", b", 2)", routing_head)
        if changes != 1:
            raise RuntimeError("O ensaio não identificou o cabeçalho da distribuição.")
        try:
            run(*restore_routing, input=dump.replace(routing_head, rewound_head, 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"pipeline_routing_draft_is_latest" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir a revisão atual da distribuição.") from failure
        else:
            raise RuntimeError("O restauro aceitou a revisão atual da distribuição recuada.")
        activation = next(line for line in dump.splitlines(keepends=True)
                          if line.startswith(b"INSERT INTO crm.operation_pipeline_activations ")
                          and b"VALUES ('default', 1, " in line)
        try:
            run(*restore_routing, input=dump.replace(activation, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_contact_routing_activation_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir a origem da distribuição.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma entrada distribuída sem seu comando de ativação.")
        for omitted, constraints in (
            ((b"pipeline_stage_history",), (b"inbox_stage_move_catalog_fk", b"inbox_demo_contact_catalog_fk")),
            ((b"inbox_postgres_inbound",), (b"inbox_native_message_inbound_fk",)),
            ((b"inbox_contact_handoff_state",), (b"inbox_contact_handoff_state_fk", b"inbox_contact_handoff_revision_head")),
            ((b"inbox_contact_attribution_state",), (b"inbox_attribution_state_fk", b"inbox_attribution_head")),
            ((b"inbox_contact_attribution_entries",), (b"inbox_attribution_current_fk",)),
            ((b"operation_task_revisions", b"operation_task_notifications", b"operation_task_notification_reads"),
             (b"operation_task_current_revision_fk", b"operation_task_revision_chain",
              "O histórico inicial da tarefa deve conter todas as revisões".encode())),
            ((b"operation_task_notifications",), (b"operation_task_notification_read_fk",)),
            ((b"operation_calendar_revisions",), (b"operation_calendar_current_revision_fk",)),
            ((b"operation_calendar_event_revisions",), (b"operation_event_current_revision_fk",)),
            ((b"operation_calendar_ics_keys",), (b"calendar_event_ics_identity_fk",)),
            ((b"operation_campaign_cancellations",), (b"operation_campaign_draft_receipt_fk",)),
            ((b"operation_campaign_intents",), (b"operation_campaign_message_intent_fk", b"operation_campaign_send_link_fk")),
            ((b"operation_campaign_dispatches",), (b"operation_campaign_intents_workspace_id_campaign_id_fkey",)),
            ((b"campaign_archives",), (b"campaign_archive_steps_workspace_id_campaign_id_batch_id_fkey",
                                      b"campaign_archive_audiences_workspace_id_campaign_id_batch_id_fkey")),
            ((b"campaign_archive_pins",), (b"campaign_archives_workspace_id_batch_id_fkey",)),
            ((b"campaign_archive_audiences",), (b"campaign_archive_audience_proof_fk",)),
            ((b"company_materials", b"company_logo_links", b"operation_company_material_uploads", b"operation_company_material_removals",
              b"operation_company_materials", b"operation_company_profile_revisions"), (b"company_material_directory_parent_fk",)),
            ((b"operation_company_profile_revisions",), (b"operation_company_profile_current_fk",)),
            ((b"company_profiles", b"company_logo_links"), (b"operation_company_profile_archive_fk",)),
            ((b"company_material_directory",), (b"operation_company_profile_logo_fk",b"operation_company_material")),
            ((b"operation_company_material_removals",), (b"operation_company_material_removal_fk",b"operation_company_archive_material_receipt_fk")),
            ((b"operation_company_archive_material_removal_state",), (b"operation_company_archive_material_state_fk",)),
            ((b"workflow_definitions", b"workflow_runs", b"workflow_run_directory"), (b"workflow_definition_directory_parent_fk",)),
            ((b"workflow_runs",), (b"workflow_run_directory_parent_fk",)),
            ((b"operation_workflow_draft_revisions",), (b"operation_workflow_draft_current_fk", b"operation_workflow_local_run_revision_fk",
                                                        b"operation_workflow_local_wait_revision_fk")),
            ((b"inbox_contact_label_history",), (b"operation_workflow_local_run_label_fk",)),
            ((b"operation_workflow_local_runs",), (b"inbox_contact_label_workflow_receipt_fk",b"operation_workflow_local_wait_result_fk",
                                                  b"inbox_stage_move_workflow_receipt_fk",b"workflow_local_message_receipt_fk")),
            ((b"email_archived_lead_links",), (b"email_archived_lead_current_fk",)),
            ((b"inbox_native_handling_heads",), (b"inbox_native_handling_session_head_fk", b"inbox_native_handling_current_head")),
            ((b"inbox_native_handling_sessions",), (b"inbox_native_handling_head_session_fk", b"inbox_native_handling_current_head")),
            ((b"saved_reply_archive_attachments",), (b"saved_reply_archive_requires_attachment_fk",)),
            ((b"operation_saved_reply_attachments",), (b"operation_saved_reply_requires_attachment_fk",)),
            ((b"operation_saved_reply_retirements",), (b"operation_saved_reply_retirement_receipt_fk",)),
            ((b"operation_saved_reply_retirement_state",), (b"operation_saved_reply_retirement_state_fk",)),
        ):
            prefixes = tuple(b"INSERT INTO crm." + table + b" " for table in omitted)
            incomplete = b"".join(line for line in dump.splitlines(keepends=True) if not line.startswith(prefixes))
            try:
                run(*restore, input=incomplete, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if all(constraint not in failure.stderr for constraint in constraints):
                    tables = ", ".join(table.decode("ascii") for table in omitted)
                    raise RuntimeError(f"O restauro parcial sem {tables} falhou antes de validar a referência esperada.") from failure
            else:
                raise RuntimeError("O restauro aceitou dados sem as respectivas referências.")
        origin_batches = run(*psql, "-d", "crm_http_fixture", "-qAt", "-c", "SET ROLE crm_backup", "-c",
                             "SELECT quote_literal(email_origin_batch_id::text) FROM crm.inbox_contact_addresses "
                             "WHERE email_origin_batch_id IS NOT NULL ORDER BY workspace_id, contact_id",
                             stdout=subprocess.PIPE).stdout.splitlines()
        if len(origin_batches) != 2:
            raise RuntimeError("A cópia deve registrar as mensagens que originaram os contatos.")
        batch = origin_batches[0]
        links = [line for line in dump.splitlines(keepends=True)
                 if line.startswith(b"INSERT INTO crm.email_archived_lead_links ") and batch in line]
        if len(links) != 1:
            raise RuntimeError("A referência de origem não resolve para um vínculo.")
        link = links[0].split(b", ", 3)[2]
        heads = [line for line in dump.splitlines(keepends=True)
                 if line.startswith(b"INSERT INTO crm.email_messages ") and batch in line and link in line]
        if len(heads) != 1:
            raise RuntimeError("O vínculo de origem não tem o marcador correspondente no e-mail.")
        detached = dump.replace(links[0], b"", 1).replace(heads[0], heads[0].replace(link, b"NULL", 1), 1)
        try:
            run(*restore, input=detached, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_email_contact_origin_link_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de verificar a origem ausente do contato.") from failure
        else:
            raise RuntimeError("O restauro aceitou um contato com origem removida.")
        stage_effects = [line for line in dump.splitlines(keepends=True)
                         if line.startswith(b"INSERT INTO crm.inbox_contact_stage_moves ")
                         and re.search(rb", '[0-9a-f-]{36}', (?:NULL|'[0-9a-f-]{36}')\);\r?\n$", line)]
        if len(stage_effects) < 2:
            raise RuntimeError("A cópia precisa conter as movimentações comerciais produzidas por automação.")
        workflow_stage = next((line for line in stage_effects if line.rstrip().endswith(b", NULL);")), None)
        if not workflow_stage:
            raise RuntimeError("O ensaio precisa de uma etapa de automação sem uma nova venda.")
        try:
            run(*restore, input=dump.replace(workflow_stage, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"operation_workflow_local_run_stage_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir a movimentação ausente da automação.") from failure
        else:
            raise RuntimeError("O restauro aceitou um recibo de automação sem sua etapa aplicada.")
        stage_commands = [effect.rsplit(b", ", 2)[1] for effect in stage_effects]
        workflow_receipts = [(line, line.rstrip().removesuffix(b");").split(b", "))
                             for line in dump.splitlines(keepends=True)
                             if line.startswith(b"INSERT INTO crm.operation_workflow_local_runs ")]
        stage_only_receipt = [line for line, values in workflow_receipts
                              if values[1] in stage_commands and values[5] == b"NULL"
                              and values[14:16] == [b"NULL", b"NULL"]]
        if not stage_only_receipt:
            raise RuntimeError("A cópia precisa identificar a movimentação de automação sem etiquetas.")
        try:
            run(*restore, input=dump.replace(stage_only_receipt[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_stage_move_workflow_receipt_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir o recibo ausente da etapa.") from failure
        else:
            raise RuntimeError("O restauro aceitou a movimentação de uma automação sem seu recibo.")
        applied_waits = {line.split(b", ", 9)[1]: line for line in dump.splitlines(keepends=True)
                         if line.startswith(b"INSERT INTO crm.operation_workflow_local_waits ")
                         and line.split(b", ", 9)[8] == b"'applied'"}
        stage_wait_receipts = [line for line, values in workflow_receipts
                               if values[1] in applied_waits and values[5] == b"NULL"
                               and values[12:14] == [b"true", b"NULL"]]
        if len(applied_waits) < 2 or not stage_wait_receipts:
            raise RuntimeError("A cópia precisa conter esperas aplicadas, inclusive a etapa mantida.")
        stage_wait_receipt = stage_wait_receipts[0]
        stage_wait = applied_waits[stage_wait_receipt.split(b", ", 2)[1]]
        for removed, constraint in ((stage_wait_receipt,b"operation_workflow_local_wait_result_fk"),
                                    (stage_wait,b"operation_workflow_local_run_wait_fk")):
            try:
                run(*restore, input=dump.replace(removed,b"",1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if constraint not in failure.stderr:
                    raise RuntimeError("O restauro falhou antes de conferir a referência da espera.") from failure
            else:
                raise RuntimeError("O restauro aceitou uma espera aplicada sem sua referência.")
        campaign_links = [line.split(b", ", 5)[3] for line in dump.splitlines()
                          if line.startswith(b"INSERT INTO crm.operation_campaign_intents ") and line.split(b", ", 5)[4] != b"NULL"]
        campaign_attempt = next((line for line in dump.splitlines(keepends=True)
                                 if line.startswith(b"INSERT INTO crm.send_attempts ") and line.split(b", ", 3)[2] in campaign_links), None)
        if not campaign_attempt:
            raise RuntimeError("A cópia precisa conter a tentativa que confirmou uma mensagem de campanha.")
        try:
            run(*restore, input=dump.replace(campaign_attempt, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"operation_campaign_message_attempt_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir o comprovante de entrega da campanha.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma entrega de campanha sem seu comprovante.")
        actor = stage_wait.split(b", ", 6)[5]
        another_actor = next((line.split(b", ", 6)[5] for line in dump.splitlines()
                              if line.startswith(b"INSERT INTO crm.operation_workflow_local_waits ")
                              and line.split(b", ", 6)[5] != actor), None)
        if not another_actor:
            raise RuntimeError("A cópia precisa conter uma espera de outro operador.")
        mismatched_wait = stage_wait.replace(actor,another_actor,1)
        try:
            run(*restore, input=dump.replace(stage_wait,mismatched_wait,1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if all(name not in failure.stderr for name in (b"operation_workflow_local_wait_result_fk",b"operation_workflow_local_run_wait_fk")):
                raise RuntimeError("O restauro falhou antes de conferir o ator da espera.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma espera e um recibo com atores diferentes.")
        text_receipts = [line for line, values in workflow_receipts
                         if values[5] == b"NULL" and values[14] == b"NULL"
                         and re.fullmatch(rb"[1-9][0-9]*", values[15])]
        if len(text_receipts) != 1:
            raise RuntimeError("A cópia precisa conter um recibo de automação com texto avulso.")
        text_receipt = text_receipts[0]
        text_command = text_receipt.split(b", ", 2)[1]
        text_messages = [line for line in dump.splitlines(keepends=True)
                         if line.startswith(b"INSERT INTO crm.messages ") and line.rstrip().endswith(b", " + text_command + b", NULL);")]
        if len(text_messages) != 1:
            raise RuntimeError("A cópia precisa conter a mensagem ligada ao recibo de texto.")
        for removed, constraint in ((text_messages[0], b"workflow_local_receipt_message_fk"),
                                    (text_receipt, b"workflow_local_message_receipt_fk")):
            try:
                run(*restore, input=dump.replace(removed, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if constraint not in failure.stderr:
                    raise RuntimeError("O restauro falhou antes de conferir a referência da mensagem da automação.") from failure
            else:
                raise RuntimeError("O restauro aceitou uma mensagem ou um recibo de automação sem sua referência.")
        delayed_text_receipts = [line for line, values in workflow_receipts
                                 if values[1] in applied_waits and values[15] != b"NULL"]
        if len(delayed_text_receipts) != 2:
            raise RuntimeError("A cópia precisa conter os dois recibos de mensagem registrados depois da espera.")
        delayed_text_wait = applied_waits[delayed_text_receipts[0].split(b", ", 2)[1]]
        try:
            run(*restore, input=dump.replace(delayed_text_wait, b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"operation_workflow_local_run_wait_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de conferir a espera que registrou texto.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma mensagem adiada sem a espera correspondente.")
        handling_rows = [line for line in dump.splitlines(keepends=True)
                         if line.startswith(b"INSERT INTO crm.inbox_native_handling_sessions ")]
        third_session = [line for line in handling_rows if line.split(b", ", 3)[2] == b"3"]
        if len(third_session) != 1:
            raise RuntimeError("A cópia precisa conter as três sessões da conversa transferida.")
        session_contact = b", ".join(third_session[0].split(b", ", 3)[:2])
        middle_session = [line for line in handling_rows if line.startswith(session_contact + b", 2, ")]
        if len(middle_session) != 1:
            raise RuntimeError("A segunda sessão da conversa transferida está ausente.")
        try:
            run(*restore, input=dump.replace(middle_session[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_native_handling_session_previous_fk" not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de testar o predecessor da sessão.") from failure
        else:
            raise RuntimeError("O restauro aceitou uma lacuna entre sessões de atendimento.")
        head_prefix = session_contact.replace(b"inbox_native_handling_sessions", b"inbox_native_handling_heads", 1)
        original_head = head_prefix+b", 3);"
        if dump.count(original_head) != 1:
            raise RuntimeError("O marcador da sessão transferida diverge do histórico.")
        try:
            run(*restore, "--set=VERBOSITY=verbose", input=dump.replace(original_head, head_prefix+b", 2);", 1),
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_native_handling_current_head" not in failure.stderr and "marcador de atendimento diverge".encode() not in failure.stderr:
                raise RuntimeError("O restauro falhou antes de testar o marcador antigo da sessão.") from failure
        else:
            raise RuntimeError("O restauro aceitou um marcador anterior à última sessão.")
        calendar_revisions = [line for line in dump.splitlines(keepends=True)
                              if line.startswith(b"INSERT INTO crm.operation_calendar_revisions ")]
        last_calendar_revision = [line for line in calendar_revisions if line.split(b", ", 3)[2] == b"3"]
        if len(last_calendar_revision) != 1:
            raise RuntimeError("A cópia precisaria conter a terceira revisão da agenda sintética.")
        revised_calendar = last_calendar_revision[0].split(b", ", 3)[1]
        first_calendar_revision = [line for line in calendar_revisions if line.split(b", ", 3)[1:3] == [revised_calendar, b"1"]]
        if len(first_calendar_revision) != 1:
            raise RuntimeError("A cópia precisaria conter a primeira revisão da agenda sintética.")
        try:
            run(*restore, input=dump.replace(first_calendar_revision[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"operation_calendar_previous_revision_fk" not in failure.stderr:
                raise RuntimeError("O restauro parcial falhou antes de validar a cadeia de revisões da agenda.") from failure
        else:
            raise RuntimeError("O restauro aceitou a cadeia de revisões de agenda sem a primeira revisão.")
        handoffs = [line for line in dump.splitlines(keepends=True)
                    if line.startswith(b"INSERT INTO crm.inbox_contact_handoff_revisions ")]
        current_handoffs = [line for line in handoffs if line.split(b", ", 3)[2] == b"3"]
        if len(current_handoffs) != 1:
            raise RuntimeError("A cópia deve conter a terceira intervenção sintética.")
        contact = current_handoffs[0].split(b", ", 3)[:2]
        for revision, constraint in ((b"1", b"inbox_contact_handoff_previous_fk"),
                                     (b"3", b"inbox_contact_handoff_current_fk")):
            missing = [line for line in handoffs if line.split(b", ", 3)[:3] == contact + [revision]]
            if len(missing) != 1:
                raise RuntimeError("A cópia deve conter cada intervenção do contato sintético.")
            try:
                run(*restore, input=dump.replace(missing[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if constraint not in failure.stderr:
                    raise RuntimeError("O restauro parcial falhou antes de validar o vínculo da intervenção.") from failure
            else:
                raise RuntimeError("O restauro aceitou a falta de uma intervenção do contato.")
        attribution_entries = [line for line in dump.splitlines(keepends=True)
                               if line.startswith(b"INSERT INTO crm.inbox_contact_attribution_entries ")]
        attribution_histories = {}
        for entry in attribution_entries:
            company, contact, revision, _ = entry.split(b" VALUES (", 1)[1].split(b", ", 3)
            attribution_histories.setdefault((company, contact), {})[revision] = entry
        histories = sorted(sorted(history) for history in attribution_histories.values())
        if histories != [[b"1"], [b"1", b"2"], [b"1", b"2"], [b"1", b"2", b"3"]]:
            raise RuntimeError("A cópia deve conter os históricos de origem da entrada e da venda.")
        original_history = next(history for history in attribution_histories.values() if len(history) == 2)
        for revision, constraint in ((b"1", b"inbox_attribution_previous_fk"), (b"2", b"inbox_attribution_current_fk")):
            try:
                run(*restore, input=dump.replace(original_history[revision], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except subprocess.CalledProcessError as failure:
                if constraint not in failure.stderr:
                    raise RuntimeError("O restauro parcial falhou antes de validar o histórico de origem.") from failure
            else:
                raise RuntimeError("O restauro aceitou a falta de uma revisão de origem.")
        [(scope, initial_only)] = [(key, history[b"1"]) for key, history in attribution_histories.items() if len(history) == 1]
        initial_state = [line for line in dump.splitlines(keepends=True)
                         if line.startswith(b"INSERT INTO crm.inbox_contact_attribution_state ")
                         and tuple(line.split(b" VALUES (", 1)[1].split(b", ", 2)[:2]) == scope]
        if len(initial_state) != 1:
            raise RuntimeError("O restauro precisa do estado da origem vinculada ao contato.")
        try:
            run(*restore, input=dump.replace(initial_only, b"", 1).replace(initial_state[0], b"", 1),
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"inbox_capture_initial_attribution_fk" not in failure.stderr:
                raise RuntimeError("O restauro parcial falhou antes de validar a primeira origem.") from failure
        else:
            raise RuntimeError("O restauro aceitou um contato sem a primeira origem vinculada.")
        archived_removals = [ll for ll in dump.splitlines(keepends=True)
                             if ll.startswith(b"INSERT INTO crm.operation_company_material_removals ")
                             and ll.split(b", ", 4)[3] == b"NULL"]
        if len(archived_removals) != 1:
            raise RuntimeError("A cópia precisa conter a retirada sintética do material arquivado.")
        try:
            run(*restore, input=dump.replace(archived_removals[0], b"", 1), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as failure:
            if b"operation_company_archive_material_receipt_fk" not in failure.stderr:
                raise RuntimeError("O restauro parcial falhou antes de conferir a retirada do material arquivado.") from failure
        else:
            raise RuntimeError("O restauro aceitou um material arquivado sem a evidência de retirada.")
        # Keep one true revision with a stale lookup and rebuild a second company's multi-page projection.
        stale_lookup = b"""
            UPDATE crm.inbox_canonical_contact_emails entry
            SET key_id='fixture-stale-key',effective_digest=pg_catalog.decode(pg_catalog.repeat('ab',32),'hex')
            FROM crm.inbox_contact_addresses origin WHERE entry.workspace_id=origin.workspace_id
              AND entry.contact_id=origin.contact_id AND origin.email_origin_batch_id IS NOT NULL;
            WITH victim AS (SELECT workspace_id FROM crm.inbox_canonical_contact_emails
              WHERE workspace_id<>'default' GROUP BY workspace_id HAVING count(*)>100)
            DELETE FROM crm.inbox_canonical_contact_emails entry USING victim
              WHERE entry.workspace_id=victim.workspace_id;
        """
        run(*restore, input=dump + stale_lookup, stdout=subprocess.PIPE)
        run(*psql, "-d", "postgres", "-c", "ALTER DATABASE crm_http_fixture WITH ALLOW_CONNECTIONS false")
        run(*psql, "-d", "postgres", "-c",
            "SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname='crm_http_fixture'",
            stdout=subprocess.PIPE)
        run(*psql, "-d", "crm_http_recovered_fixture", "-c", "NOTIFY crm_test_writer_restore_complete")
        print("PostgreSQL: estado do escritor restaurado sem sessões transitórias ou conteúdo legível.")

    def restore_imported_media():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.messages",
            "--table=crm.message_attachments", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG09_ARQUIVO_PRIVADO.pdf", b"MIG09_CONTEUDO_PRIVADO")
        if (dump.count(b"INSERT INTO crm.message_attachments ") != 7 or dump.count(b"'anexos'") != 3
                or any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia lógica da mídia diverge ou contém dados legíveis.")
        run(*psql, "-d", "crm_media_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: três checkpoints de mídia e sete referências na cópia cifrada.")
        run(*psql, "-d", "crm_media_restore_fixture", "-c", "NOTIFY crm_test_media_restore_complete")

    def restore_pipeline_catalog():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_pipeline_import_fixture",
            "--data-only", "--inserts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        marker = b"mig12_privado"
        if (dump.count(b"INSERT INTO crm.pipeline_catalog ") != 3
                or dump.count(b"INSERT INTO crm.pipeline_catalog_stages ") != 9
                or dump.count(b"'catalogo-funis'") != 2
                or marker in dump.lower() or marker.hex().encode("ascii") in dump.lower()):
            raise RuntimeError("A cópia do catálogo de funis diverge do lote ou contém conteúdo legível.")
        run(*psql, "-d", "crm_pipeline_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou três funis, nove etapas e dois checkpoints.")
        run(*psql, "-d", "crm_pipeline_restore_fixture", "-c", "NOTIFY crm_test_pipeline_restore_complete")

    def restore_pipeline_rules():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_pipeline_rules_fixture",
            "--data-only", "--inserts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.pipeline_routing_rules", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        marker = b"mig13_privado"
        if (dump.count(b"INSERT INTO crm.pipeline_catalog ") != 6
                or dump.count(b"INSERT INTO crm.pipeline_catalog_stages ") != 15
                or dump.count(b"INSERT INTO crm.pipeline_routing_rules ") != 5
                or dump.count(b"'regras-funil'") != 3 or dump.count(b"'catalogo-funis'") != 3
                or marker in dump.lower() or marker.hex().encode("ascii") in dump.lower()):
            raise RuntimeError("A cópia de roteamento diverge dos lotes ou contém dados legíveis.")
        run(*psql, "-d", "crm_pipeline_rules_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco regras e seis checkpoints de catálogo e roteamento.")
        run(*psql, "-d", "crm_pipeline_rules_restore_fixture", "-c", "NOTIFY crm_test_pipeline_rules_restore_complete")

    def restore_lead_links():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_lead_links_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog",
            "--table=crm.pipeline_catalog_stages", "--table=crm.lead_pipeline_links", "--table=crm.import_batches",
            stdout=subprocess.PIPE,
        ).stdout
        markers = (b"mig14_privado", b"mig14-lost@example.test", b"912.25")
        if (dump.count(b"INSERT INTO crm.contacts ") != 4
                or dump.count(b"INSERT INTO crm.lead_pipeline_links ") != 4
                or dump.count(b"'leads-funil'") != 3 or dump.count(b"'contatos'") != 3 or dump.count(b"'catalogo-funis'") != 2
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia dos vínculos de leads diverge dos lotes ou contém dados legíveis.")
        run(*psql, "-d", "crm_lead_links_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou quatro vínculos, quatro contatos e oito checkpoints.")
        run(*psql, "-d", "crm_lead_links_restore_fixture", "-c", "NOTIFY crm_test_lead_links_restore_complete")

    def restore_commercial_touches():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_commercial_touches_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.commercial_touches", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"mig16_privado", b"mig16-contato@example.test", b"mig16-antigo@example.test")
        if (dump.count(b"INSERT INTO crm.commercial_touches ") != 5
                or dump.count(b"INSERT INTO crm.lead_pipeline_links ") != 2
                or dump.count(b"INSERT INTO crm.import_batches ") != 9 or dump.count(b"'toques-comerciais'") != 3
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia dos toques diverge do lote ou expõe dados legíveis.")
        run(*psql, "-d", "crm_commercial_touches_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco toques, dois leads e nove checkpoints.")
        run(*psql, "-d", "crm_commercial_touches_restore_fixture", "-c", "NOTIFY crm_test_commercial_touches_restore_complete")

    def restore_commercial_events():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_commercial_events_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.commercial_touches", "--table=crm.commercial_events",
            "--table=crm.imported_memberships", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"mig17_privado", b"mig17-lead@example.test", b"mig17-member@example.test")
        if (dump.count(b"INSERT INTO crm.commercial_events ") != 14
                or dump.count(b"INSERT INTO crm.commercial_touches ") != 2
                or dump.count(b"INSERT INTO crm.import_batches ") != 13 or dump.count(b"'eventos-comerciais'") != 4
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia dos eventos diverge dos lotes ou contém dados legíveis.")
        run(*psql, "-d", "crm_commercial_events_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou 14 eventos, dois toques e 13 checkpoints.")
        run(*psql, "-d", "crm_commercial_events_restore_fixture", "-c", "NOTIFY crm_test_commercial_events_restore_complete")

    def restore_handling_sessions():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_handling_sessions_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.handling_sessions", "--table=crm.imported_memberships",
            "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"mig18_privado", b"mig18-lead@example.test", b"mig18-member@example.test", b"2026-11-28t11:02:00+01:00")
        if (dump.count(b"INSERT INTO crm.handling_sessions ") != 5
                or dump.count(b"INSERT INTO crm.import_batches ") != 11 or dump.count(b"'sessoes-atendimento'") != 3
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia das sessões diverge dos lotes ou contém dados legíveis.")
        run(*psql, "-d", "crm_handling_sessions_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco sessões e 11 checkpoints.")
        run(*psql, "-d", "crm_handling_sessions_restore_fixture", "-c", "NOTIFY crm_test_handling_sessions_restore_complete")

    def restore_ad_configs():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ad_configs_fixture",
            "--data-only", "--inserts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.ad_conversion_configs", "--table=crm.ad_conversion_connections", "--table=crm.ad_conversion_rules",
            "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG21_PRIVADO", b"1234567890", b"777333111", b"utm_campaign")
        if (dump.count(b"INSERT INTO crm.ad_conversion_configs ") != 3
                or dump.count(b"INSERT INTO crm.ad_conversion_connections ") != 3
                or dump.count(b"INSERT INTO crm.ad_conversion_rules ") != 2
                or dump.count(b"INSERT INTO crm.import_batches ") != 6 or dump.count(b"'config-conversoes'") != 3
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia das configurações diverge dos lotes ou contém conteúdo legível.")
        run(*psql, "-d", "crm_ad_configs_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou três configurações, três conexões, duas regras e seis checkpoints.")
        run(*psql, "-d", "crm_ad_configs_restore_fixture", "-c", "NOTIFY crm_test_ad_configs_restore_complete")

    def restore_ad_sales():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ad_sales_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.commercial_touches", "--table=crm.commercial_events",
            "--table=crm.ad_conversion_configs", "--table=crm.ad_conversion_connections", "--table=crm.ad_conversion_rules",
            "--table=crm.ad_conversion_sales", "--table=crm.imported_memberships", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG22_PRIVADO", b"flcrm_", b"venda-0@example.test", b"5511890000022")
        if (dump.count(b"INSERT INTO crm.ad_conversion_sales ") != 4
                or dump.count(b"'vendas-conversoes'") != 4
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia das vendas diverge dos lotes ou contém conteúdo legível.")
        run(*psql, "-d", "crm_ad_sales_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou quatro vendas e quatro checkpoints de venda.")
        run(*psql, "-d", "crm_ad_sales_restore_fixture", "-c", "NOTIFY crm_test_ad_sales_restore_complete")

    def restore_ad_deliveries():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ad_deliveries_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.commercial_events", "--table=crm.ad_conversion_configs",
            "--table=crm.ad_conversion_connections", "--table=crm.ad_conversion_rules", "--table=crm.ad_conversion_sales",
            "--table=crm.ad_delivery_import_keys", "--table=crm.ad_conversion_deliveries", "--table=crm.imported_memberships",
            "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG23_PRIVADO", b"flcrm_", b"mig23-venda-0@example.test", b"meta:777333111", b"2026-11-28T16:25:00-03:00")
        if (dump.count(b"INSERT INTO crm.ad_conversion_deliveries ") != 6
                or dump.count(b"INSERT INTO crm.ad_delivery_import_keys ") != 2
                or dump.count(b"'entregas-conversoes'") != 6
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia das entregas diverge dos lotes ou contém conteúdo legível.")
        run(*psql, "-d", "crm_ad_deliveries_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou seis entregas, dois vínculos de chave e seis checkpoints de entrega.")
        run(*psql, "-d", "crm_ad_deliveries_restore_fixture", "-c", "NOTIFY crm_test_ad_deliveries_restore_complete")

    def restore_operation_tasks():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_operation_tasks_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.imported_memberships", "--table=crm.import_batches",
            "--table=crm.operation_task_import_keys", "--table=crm.operation_tasks", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG26_PRIVADO", b"mig26-registro-original", b"lead:1:mig26-origem", b"mig26-responsavel@example.test",
                   b"2026-11-28T17:02:00-03:00")
        if (dump.count(b"INSERT INTO crm.operation_tasks ") != 5
                or dump.count(b"INSERT INTO crm.operation_task_import_keys ") != 2
                or dump.count(b"'tarefas-operacionais'") != 5
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia das tarefas diverge dos lotes ou contém conteúdo legível.")
        run(*psql, "-d", "crm_operation_tasks_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco tarefas, dois vínculos de chave e cinco checkpoints de tarefas.")
        run(*psql, "-d", "crm_operation_tasks_restore_fixture", "-c", "NOTIFY crm_test_operation_tasks_restore_complete")

    def run_operation_task_archive(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                           "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-operation-tasks.test.js"],
                          OPERATION_TASKS_RESTORE_READY, restore_operation_tasks,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_operation_alerts():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_operation_alerts_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.imported_memberships", "--table=crm.import_batches",
            "--table=crm.operation_task_import_keys", "--table=crm.operation_tasks", "--table=crm.operation_alerts", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG27_PRIVADO", b"mig27-tarefa-original", b"mig27-alerta-original", b"mig27-versao-futura",
                   b"2026-11-28T18:12:00-03:00", b"2026-11-28T18:14:00-03:00")
        if (dump.count(b"INSERT INTO crm.operation_alerts ") != 6
                or dump.count(b"INSERT INTO crm.operation_tasks ") != 4
                or dump.count(b"'alertas-operacionais'") != 4
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia dos alertas diverge dos lotes ou contém conteúdo legível.")
        run(*psql, "-d", "crm_operation_alerts_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou seis alertas, quatro tarefas e quatro checkpoints de alertas.")
        run(*psql, "-d", "crm_operation_alerts_restore_fixture", "-c", "NOTIFY crm_test_operation_alerts_restore_complete")

    def run_operation_alert_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-operation-alerts.test.js"],
                          OPERATION_ALERTS_RESTORE_READY, restore_operation_alerts,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_company_profiles():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_company_profile_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.company_profiles", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG39_PERFIL_PRIVADO", b"MIG40_LOGO_PENDENTE_PRIVADO", b"mig39-private.example.test",
                   b"mig39-private-selected-id", b"shareWithAgents")
        if (dump.count(b"INSERT INTO crm.company_profiles ") != 3
                or dump.count(b"'perfis-empresa'") != 3
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia de perfis diverge dos checkpoints ou contém conteúdo legível.")
        run(*psql, "-d", "crm_company_profile_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou três perfis de empresa e seus checkpoints.")
        run(*psql, "-d", "crm_company_profile_restore_fixture", "-c", "NOTIFY crm_test_company_profile_restore_complete")

    def restore_company_materials():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_company_material_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.company_materials", "--table=crm.company_material_directory", stdout=subprocess.PIPE,
        ).stdout
        lower_dump = dump.lower()
        markers = (b"MIG39_DOCUMENTO_PRIVADO", b"MIG41_MATERIAL_PRIVADO", b"MIG41_TEXTO_PRIVADO",
                   b"MIG41_BYTES_PRIVADOS", b"mig39-private-selected-id", b"mig39-private-document-id")
        if (dump.count(b"INSERT INTO crm.company_materials ") != 5
                or dump.count(b"INSERT INTO crm.company_material_directory ") != 5
                or dump.count(b"'materiais-empresa'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de materiais diverge dos checkpoints ou contém conteúdo legível.")
        previous = b"".join(line for line in dump.splitlines(keepends=True)
                            if not line.startswith(b"INSERT INTO crm.company_material_directory "))
        run(*psql, "-d", "crm_company_material_restore_fixture", "--single-transaction", "-f", "-", input=previous, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco materiais e seus checkpoints.")
        run(*psql, "-d", "crm_company_material_restore_fixture", "-c", "NOTIFY crm_test_company_material_restore_complete")

    def restore_company_import():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_company_import_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.company_profiles", "--table=crm.company_materials", "--table=crm.company_logo_links",
            "--table=crm.company_material_directory", stdout=subprocess.PIPE,
        ).stdout
        lower_dump = dump.lower()
        markers = (b"MIG39_PERFIL_PRIVADO", b"MIG39_DOCUMENTO_PRIVADO", b"MIG42_PRIVADO_SEM_MARCADOR",
                   b"mig39-private-selected-id", b"mig39-private-document-id")
        if (dump.count(b"INSERT INTO crm.company_profiles ") != 2
                or dump.count(b"INSERT INTO crm.company_materials ") != 6
                or dump.count(b"INSERT INTO crm.company_material_directory ") != 6
                or dump.count(b"INSERT INTO crm.company_logo_links ") != 1
                or dump.count(b"'perfis-empresa'") != 2 or dump.count(b"'materiais-empresa'") != 6
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia coordenada diverge dos checkpoints ou contém conteúdo legível.")
        run(*psql, "-d", "crm_company_import_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou dois perfis, seis materiais e um vínculo de logotipo.")
        run(*psql, "-d", "crm_company_import_restore_fixture", "-c", "NOTIFY crm_test_company_import_restore_complete")

    def run_company_archive(*, build=False):
        for domain, ready, restore in (
            ("profiles", COMPANY_PROFILES_RESTORE_READY, restore_company_profiles),
            ("materials", COMPANY_MATERIALS_RESTORE_READY, restore_company_materials),
            ("import", COMPANY_IMPORT_RESTORE_READY, restore_company_import),
        ):
            run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                               "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                               "node", "--test", "--test-reporter=spec", f"tests/db/postgres-legacy-company-{domain}.test.js"],
                              ready, restore, env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
            build = False

    def restore_oauth_registrations():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_oauth_registration_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.oauth_installation_registrations", "--table=crm.oauth_workspace_registrations", stdout=subprocess.PIPE,
        ).stdout
        lower_dump = dump.lower()
        markers = (b"MIG43_PRIVADO", b"mig43-private.example.test", b"clientSecret", b"developerToken")
        if (dump.count(b"INSERT INTO crm.oauth_installation_registrations ") != 2
                or dump.count(b"INSERT INTO crm.oauth_workspace_registrations ") != 3
                or dump.count(b"'aplicativos-oauth'") != 3
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de aplicativos OAuth diverge dos checkpoints ou contém configuração legível.")
        run(*psql, "-d", "crm_oauth_registration_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou dois aplicativos centrais e três aplicativos de empresa.")
        run(*psql, "-d", "crm_oauth_registration_restore_fixture", "-c", "NOTIFY crm_test_oauth_registration_restore_complete")

    def restore_oauth_grants():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_oauth_grant_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.oauth_installation_registrations", "--table=crm.oauth_workspace_registrations", "--table=crm.oauth_grants",
            stdout=subprocess.PIPE,
        ).stdout
        lower_dump = dump.lower()
        markers = (b"MIG43_PRIVADO", b"mig43-private.example.test", b"accessToken", b"refreshToken",
                   b"MIG45_CONCESSAO", b"MIG45_ID_EXTERNO_INCOMPLETO")
        if (dump.count(b"INSERT INTO crm.oauth_installation_registrations ") != 1
                or dump.count(b"INSERT INTO crm.oauth_workspace_registrations ") != 1
                or dump.count(b"INSERT INTO crm.oauth_grants ") != 5
                or dump.count(b"'concessoes-oauth'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de concessões OAuth diverge dos checkpoints ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_oauth_grant_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco concessões e dois aplicativos vinculados.")
        run(*psql, "-d", "crm_oauth_grant_restore_fixture", "-c", "NOTIFY crm_test_oauth_grant_restore_complete")

    def restore_oauth_import():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_oauth_import_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.oauth_installation_registrations", "--table=crm.oauth_workspace_registrations", "--table=crm.oauth_grants",
            stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG43_PRIVADO", b"mig43-private.example.test", b"accessToken", b"refreshToken")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.oauth_installation_registrations ") != 2
                or dump.count(b"INSERT INTO crm.oauth_workspace_registrations ") != 2
                or dump.count(b"INSERT INTO crm.oauth_grants ") != 4
                or dump.count(b"'aplicativos-oauth'") != 2
                or dump.count(b"'concessoes-oauth'") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia coordenada de OAuth diverge dos checkpoints ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_oauth_import_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou quatro aplicativos, quatro concessões e oito checkpoints.")
        run(*psql, "-d", "crm_oauth_import_restore_fixture", "-c", "NOTIFY crm_test_oauth_import_restore_complete")

    def restore_email_mailboxes():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_mailbox_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.email_mailboxes", "--table=crm.email_mailbox_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG47_PRIVADO", b"mig47-mailbox@example.test", b"mig47-native@example.test",
                   b"mig48-archived@example.test", b"imap.mig47.example.com", b"accessToken", b"oauthAccountId", b"lastError")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_mailboxes ") != 4
                or dump.count(b"INSERT INTO crm.email_mailbox_directory ") != 4
                or dump.count(b"'caixas-email'") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de caixas de e-mail diverge dos checkpoints ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_email_mailbox_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou quatro caixas de e-mail e quatro checkpoints.")
        run(*psql, "-d", "crm_email_mailbox_restore_fixture", "-c", "NOTIFY crm_test_email_mailbox_restore_complete")

    def prepare_email_mailbox_archive():
        for database in ("crm_email_mailbox_fixture", "crm_email_mailbox_restore_fixture"):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")

    def run_email_mailbox_archive(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e", "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-mailboxes.test.js"],
                          EMAIL_MAILBOX_RESTORE_READY, restore_email_mailboxes,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})

    def restore_email_cursors():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_cursor_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.email_mailboxes", "--table=crm.email_mailbox_directory", "--table=crm.email_cursors", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG47_PRIVADO", b"mig47-mailbox@example.test", b"mail-invalid.example.test", b"graph.microsoft.com",
                   b"oauthAccountId", b"uidValidity", b"nextCursor", b"$native", b"3471703518")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_mailboxes ") != 4
                or dump.count(b"INSERT INTO crm.email_cursors ") != 5
                or dump.count(b"'caixas-email'") != 4 or dump.count(b"'cursores-email'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de cursores de e-mail diverge dos checkpoints ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_email_cursor_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco cursores, quatro caixas e seus checkpoints.")
        run(*psql, "-d", "crm_email_cursor_restore_fixture", "-c", "NOTIFY crm_test_email_cursor_restore_complete")

    def restore_email_messages():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_message_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.email_mailboxes", "--table=crm.email_mailbox_directory", "--table=crm.email_messages", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG47_PRIVADO", b"MIG50_METADADOS_PRIVADOS", b"MIG50_ID_REMOTO_PRIVADO", b"mig47-client@example.test",
                   b"mig47-message@example.test", b"oauthAccountId", b"fromJson", b"authorId", b"$native", b"3471703518")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_mailboxes ") != 3
                or dump.count(b"INSERT INTO crm.email_messages ") != 7
                or dump.count(b"'caixas-email'") != 3 or dump.count(b"'mensagens-email'") != 7
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das mensagens diverge dos checkpoints ou contém conteúdo particular legível.")
        run(*psql, "-d", "crm_email_message_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou sete mensagens, três caixas e seus checkpoints.")
        run(*psql, "-d", "crm_email_message_restore_fixture", "-c", "NOTIFY crm_test_email_message_restore_complete")

    def restore_email_attachments():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_attachment_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.email_mailboxes", "--table=crm.email_mailbox_directory", "--table=crm.email_messages",
            "--table=crm.email_attachments", "--table=crm.email_attachment_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG47_PRIVADO", b"MIG51_ARQUIVO_PRIVADO", b"MIG51_BYTES_PRIVADOS", b"application/octet-stream",
                   b"mig47-client@example.test", b"mig47-message@example.test")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_mailboxes ") != 2
                or dump.count(b"INSERT INTO crm.email_messages ") != 3
                or dump.count(b"INSERT INTO crm.email_attachments ") != 4
                or dump.count(b"INSERT INTO crm.email_attachment_directory ") != 4
                or dump.count(b"'anexos-email'") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia dos anexos diverge dos checkpoints ou contém metadados ou conteúdo legíveis.")
        run(*psql, "-d", "crm_email_attachment_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou quatro anexos, três mensagens, duas caixas e seus checkpoints.")
        run(*psql, "-d", "crm_email_attachment_restore_fixture", "-c", "NOTIFY crm_test_email_attachment_restore_complete")

    def run_email_attachment_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-attachments.test.js"],
                          EMAIL_ATTACHMENT_RESTORE_READY, restore_email_attachments,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})

    def restore_email_import():
        tables = ("import_batches", "imported_memberships", "email_mailboxes", "email_cursors", "email_messages", "email_attachments")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_import_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        counts = (("email_mailboxes", "caixas-email", 3), ("email_cursors", "cursores-email", 4),
                  ("email_messages", "mensagens-email", 5), ("email_attachments", "anexos-email", 3))
        markers = (b"MIG47_PRIVADO", b"MIG52_NOME_PRIVADO", b"mig47-message@example.test", b"mig47-client@example.test",
                   b"mig47-mailbox@example.test", b"3471703518", b"imap.mig47.example.com")
        lower_dump = dump.lower()
        if (any(dump.count(f"INSERT INTO crm.{table} ".encode()) != count or dump.count(f"'{domain}'".encode()) != count
                for table, domain, count in counts)
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia coordenada do e-mail diverge dos checkpoints ou expõe conteúdo privado.")
        run(*psql, "-d", "crm_email_import_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou três caixas, quatro cursores, cinco mensagens, três anexos e quinze checkpoints.")
        run(*psql, "-d", "crm_email_import_restore_fixture", "-c", "NOTIFY crm_test_email_import_restore_complete")

    def prepare_email_import_archive():
        for database in ("crm_email_import_fixture", "crm_email_import_restore_fixture"):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")

    def run_email_import_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-import.test.js"],
                          EMAIL_IMPORT_RESTORE_READY, restore_email_import,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def run_email_message_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-messages.test.js"],
                          EMAIL_MESSAGE_RESTORE_READY, restore_email_messages,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})

    def restore_native_email_grants():
        tables = ("import_batches", "imported_memberships", "oauth_installation_registrations", "oauth_workspace_registrations",
                  "oauth_grants", "email_mailboxes", "email_mailbox_directory", "email_cursors", "email_messages", "email_attachments",
                  "email_attachment_directory")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_native_email_grant_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG53_PRIVADO", b"MIG47_PRIVADO", b"MIG43_PRIVADO", b"available-mig53@example.test", b"mig47-native@example.test")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_mailboxes ") != 18 or dump.count(b"INSERT INTO crm.oauth_grants ") != 15
                or dump.count(b"'caixas-email'") != 18 or dump.count(b"'concessoes-oauth'") != 15
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de caixas e concessões diverge dos checkpoints ou contém referências privadas legíveis.")
        run(*psql, "-d", "crm_native_email_grant_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou dezoito caixas e quinze concessões com seus checkpoints.")
        run(*psql, "-d", "crm_native_email_grant_restore_fixture", "-c", "NOTIFY crm_test_native_email_grant_restore_complete")

    def restore_email_leads():
        tables = ("import_batches", "imported_memberships", "contacts", "contact_identifiers", "messages", "message_attachments",
                  "email_mailboxes", "email_mailbox_directory", "email_cursors", "email_messages", "email_attachments",
                  "email_attachment_directory", "email_contact_authority")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_lead_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG54_LEAD_PRIVADO", b"MIG47_PRIVADO", b"mig54-peer@example.test", b"mig47-client@example.test")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_messages ") != 15 or dump.count(b"INSERT INTO crm.contacts ") != 8
                or dump.count(b"INSERT INTO crm.email_contact_authority ") != 6
                or dump.count(b"'mensagens-email'") != 15 or dump.count(b"'contatos'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia de mensagens e contatos diverge dos lotes ou expõe dados privados.")
        run(*psql, "-d", "crm_email_lead_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou quinze mensagens de e-mail, oito contatos, seis vínculos cifrados e seus checkpoints.")
        run(*psql, "-d", "crm_email_lead_restore_fixture", "-c", "NOTIFY crm_test_email_lead_restore_complete")

    def run_email_lead_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-leads.test.js"],
                          EMAIL_LEAD_RESTORE_READY, restore_email_leads,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_email_replies():
        tables = ("import_batches", "imported_memberships", "contacts", "contact_identifiers", "messages", "message_attachments",
                  "email_mailboxes", "email_mailbox_directory", "email_cursors", "email_messages", "email_attachments",
                  "email_attachment_directory")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_reply_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG55_RESPOSTA_PRIVADA", b"MIG47_PRIVADO", b"mig55-second@example.test", b"mig47-message@example.test")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.email_messages ") != 22 or dump.count(b"INSERT INTO crm.contacts ") != 3
                or dump.count(b"'mensagens-email'") != 22 or dump.count(b"'contatos'") != 2
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das respostas diverge dos arquivos ou expõe referências privadas.")
        run(*psql, "-d", "crm_email_reply_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou 22 mensagens de e-mail, três contatos e seus checkpoints.")
        run(*psql, "-d", "crm_email_reply_restore_fixture", "-c", "NOTIFY crm_test_email_reply_restore_complete")

    def restore_email_remote():
        tables = ("import_batches", "imported_memberships", "contacts", "contact_identifiers", "oauth_installation_registrations", "oauth_workspace_registrations",
                  "oauth_grants", "email_mailboxes", "email_mailbox_directory", "email_cursors", "email_messages", "email_attachments",
                  "email_attachment_directory")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_remote_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG56_POSICAO_PRIVADA", b"MIG47_PRIVADO", b"3471703518", b"520321", b"nextCursor", b"MIG43_PRIVADO")
        lower_dump = dump.lower()
        counts = (("email_messages", 19), ("email_cursors", 11), ("email_mailboxes", 5), ("oauth_grants", 1), ("contacts", 2))
        if (any(dump.count(f"INSERT INTO crm.{table} ".encode()) != count for table, count in counts)
                or dump.count(b"'mensagens-email'") != 19 or dump.count(b"'cursores-email'") != 11 or dump.count(b"'concessoes-oauth'") != 1
                or any(marker_is_readable(marker, lower_dump) for marker in markers)):
            raise RuntimeError("A cópia das coordenadas remotas diverge dos arquivos ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_email_remote_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou 19 mensagens de e-mail, 11 cursores, cinco caixas, dois contatos e uma concessão.")
        run(*psql, "-d", "crm_email_remote_restore_fixture", "-c", "NOTIFY crm_test_email_remote_restore_complete")

    def restore_email_delivery():
        tables = ("import_batches", "imported_memberships", "email_mailboxes", "email_mailbox_directory", "email_cursors",
                  "email_messages", "email_attachments", "email_attachment_directory")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_email_delivery_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG57_COPIA_PRIVADA", b"MIG47_PRIVADO", b"1759507313", b"520322", b"mig57-secondary@example.test")
        lower_dump = dump.lower()
        counts = (("email_messages", 28), ("email_cursors", 6), ("email_mailboxes", 4), ("email_attachments", 3))
        found = {table: dump.count(f"INSERT INTO crm.{table} ".encode()) for table, _ in counts}
        readable = [marker.decode("ascii") for marker in markers if marker_is_readable(marker, lower_dump)]
        if any(found[table] != count for table, count in counts) or readable:
            divergent = {table: (found[table], count) for table, count in counts if found[table] != count}
            raise RuntimeError("A cópia do histórico de envio diverge dos arquivos ou contém dados privados legíveis. "
                               f"Contagens divergentes (obtido, esperado): {divergent}; marcadores legíveis: {len(readable)}.")
        run(*psql, "-d", "crm_email_delivery_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou 28 mensagens de e-mail, seis cursores, quatro caixas e três anexos.")
        run(*psql, "-d", "crm_email_delivery_restore_fixture", "-c", "NOTIFY crm_test_email_delivery_restore_complete")

    def restore_workflow_definitions():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_workflow_definitions_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.workflow_definitions", "--table=crm.workflow_definition_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG60_DEFINICAO_PRIVADA", b"MIG60_WEBHOOK_LEGADO", b"5511987600060", b"hooks.example.com/mig60")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.workflow_definitions ") != 4 or dump.count(b"'definicoes-automacao'") != 4
                or dump.count(b"INSERT INTO crm.workflow_definition_directory ") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das definições de automação diverge dos lotes ou contém dados privados legíveis.")
        previous=b"".join(line for line in dump.splitlines(keepends=True)
                          if not line.startswith(b"INSERT INTO crm.workflow_definition_directory "))
        run(*psql, "-d", "crm_workflow_definitions_restore_fixture", "--single-transaction", "-f", "-", input=previous, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou quatro definições de automação e seus checkpoints.")
        run(*psql, "-d", "crm_workflow_definitions_restore_fixture", "-c", "NOTIFY crm_test_workflow_definitions_restore_complete")

    def run_workflow_archive(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                           "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-workflow-definitions.test.js"],
                          WORKFLOW_DEFINITIONS_RESTORE_READY, restore_workflow_definitions,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_workflow_runs():
        run(*psql, "-d", "crm_workflow_runs_fixture", "-c", """DO $$
          BEGIN
            UPDATE crm.workflow_definitions d SET historical_enabled = NOT historical_enabled
              WHERE EXISTS (SELECT FROM crm.workflow_runs r WHERE r.workspace_id=d.workspace_id AND r.definition_batch_id=d.batch_id);
            RAISE EXCEPTION 'Alterar flags sem alterar a cifra deve romper a referência da execução';
          EXCEPTION WHEN foreign_key_violation THEN NULL;
          END $$;
          DO $$
          BEGIN
            UPDATE crm.workflow_runs SET key_id = 'chave-trocada-na-validacao';
            RAISE EXCEPTION 'A projeção deve rejeitar a troca da chave do arquivo';
          EXCEPTION WHEN foreign_key_violation THEN NULL;
          END $$;
          DO $$
          BEGIN
            UPDATE crm.workflow_runs SET tag = pg_catalog.set_byte(tag,0,pg_catalog.get_byte(tag,0) # 1);
            RAISE EXCEPTION 'A projeção deve rejeitar a alteração da cifra do arquivo';
          EXCEPTION WHEN foreign_key_violation THEN NULL;
          END $$""", stdout=subprocess.PIPE)
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_workflow_runs_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.workflow_definitions", "--table=crm.workflow_definition_directory", "--table=crm.workflow_runs",
            "--table=crm.workflow_run_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG59_AUTOMACAO_PRIVADA", b"5511987654301", b"2512345@lid", b"confirmationText")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.workflow_definitions ") != 27 or dump.count(b"INSERT INTO crm.workflow_runs ") != 26
                or dump.count(b"INSERT INTO crm.workflow_run_directory ") != 26
                or dump.count(b"'definicoes-automacao'") != 27 or dump.count(b"'execucoes-automacao'") != 26
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das execuções de automação diverge dos lotes ou contém dados privados legíveis.")
        older_dump = b"".join(line for line in dump.splitlines(keepends=True)
                              if not line.startswith(b"INSERT INTO crm.workflow_run_directory "))
        run(*psql, "-d", "crm_workflow_runs_restore_fixture", "--single-transaction", "-f", "-", input=older_dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou 26 execuções, 27 definições e seus checkpoints.")
        run(*psql, "-d", "crm_workflow_runs_restore_fixture", "-c", "NOTIFY crm_test_workflow_runs_restore_complete")

    def run_workflow_runs_archive():
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-workflow-runs.test.js"],
                          WORKFLOW_RUNS_RESTORE_READY, restore_workflow_runs,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_workflow_events():
        run(*psql, "-d", "crm_workflow_events_fixture", "-c", """DO $$
          BEGIN
            UPDATE crm.workflow_runs r SET tag = pg_catalog.set_byte(r.tag, 0, pg_catalog.get_byte(r.tag, 0) # 1)
              WHERE EXISTS (SELECT FROM crm.workflow_event_evidence e WHERE e.workspace_id=r.workspace_id AND e.run_batch_id=r.batch_id);
            RAISE EXCEPTION 'A referência da evidência deve impedir a troca do envelope da execução';
          EXCEPTION WHEN foreign_key_violation THEN NULL;
          END $$""", stdout=subprocess.PIPE)
        count = int(run(*psql, "-d", "crm_workflow_events_fixture", "-Atc",
                        "SELECT count(*) FROM crm.workflow_event_evidence", stdout=subprocess.PIPE).stdout)
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_workflow_events_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.workflow_definitions", "--table=crm.workflow_definition_directory",
            "--table=crm.workflow_runs", "--table=crm.workflow_run_directory", "--table=crm.workflow_event_evidence", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG63_EVIDENCIA_PRIVADA", b"MIG59_AUTOMACAO_PRIVADA", b"Fluxo iniciado.", b"5511987654301")
        lower_dump = dump.lower()
        if (count == 0 or dump.count(b"INSERT INTO crm.workflow_event_evidence ") != count
                or dump.count(b"'evidencias-automacao'") != count
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das evidências de automação diverge dos lotes ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_workflow_events_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print(f"PostgreSQL: cópia cifrada preservou {count} evidências de automação e seus checkpoints.")
        run(*psql, "-d", "crm_workflow_events_restore_fixture", "-c", "NOTIFY crm_test_workflow_events_restore_complete")

    def restore_whatsapp_catalog():
        run(*psql, "-d", "crm_whatsapp_catalog_fixture", "-c", """DO $$
          BEGIN
            UPDATE crm.whatsapp_channels c SET tag = pg_catalog.set_byte(c.tag, 0, pg_catalog.get_byte(c.tag, 0) # 1)
              WHERE EXISTS (SELECT FROM crm.whatsapp_channel_selections s WHERE s.workspace_id=c.workspace_id AND s.channel_batch_id=c.batch_id);
            RAISE EXCEPTION 'O envelope de canal referenciado deveria ser imutável';
          EXCEPTION WHEN foreign_key_violation THEN NULL;
          END $$""", stdout=subprocess.PIPE)
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_whatsapp_catalog_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.whatsapp_channels", "--table=crm.whatsapp_channel_selections", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG67_CONFIGURACAO_PRIVADA", b"5511987600067", b"5511987600167", b"11111111-1111-4111-8111-111111111111")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.whatsapp_channels ") != 6 or dump.count(b"'canais-whatsapp'") != 6
                or dump.count(b"INSERT INTO crm.whatsapp_channel_selections ") != 3 or dump.count(b"'selecao-canais-whatsapp'") != 3
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia do catálogo de canais diverge dos checkpoints ou contém conteúdo privado legível.")
        run(*psql, "-d", "crm_whatsapp_catalog_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou seis canais, três seleções e seus checkpoints.")
        run(*psql, "-d", "crm_whatsapp_catalog_restore_fixture", "-c", "NOTIFY crm_test_whatsapp_catalog_restore_complete")

    def restore_whatsapp_sessions():
        tables = ("auth_workspace_catalog", "whatsapp_channel_configuration", "whatsapp_session_state", "whatsapp_session_keys",
                  "whatsapp_inbound_pins", "whatsapp_inbound_receipts", "contacts", "contact_identifiers", "messages",
                  "inbox_contact_authority", "inbox_contact_addresses", "inbox_contact_assignments", "inbox_postgres_inbound")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_whatsapp_catalog_fixture",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE,
        ).stdout
        markers = (b"WA_SESSION_SYNTHETIC", b"WA_INBOUND_SYNTHETIC", b"5511000000020@s.whatsapp.net", b"5511000000021@s.whatsapp.net")
        counts = [dump.count(f"INSERT INTO crm.{table} ".encode()) for table in tables]
        if counts != [2, 2, 3, 4, 2, 6, 3, 2, 5, 3, 3, 1, 5] or any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers):
            raise RuntimeError("A cópia da sessão do WhatsApp diverge do inventário cifrado.")
        target = "crm_whatsapp_catalog_restore_fixture"
        missing = "crm_whatsapp_inbound_missing"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {missing} TEMPLATE crm_fixture ALLOW_CONNECTIONS false")
        run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {missing} FROM PUBLIC; ALTER DATABASE {missing} ALLOW_CONNECTIONS true")
        pending = run(*psql, "-d", "crm_whatsapp_catalog_fixture", "-At", "-c",
                      "SELECT lookup_digest FROM crm.whatsapp_inbound_receipts WHERE workspace_id='default' AND message_id IS NULL",
                      stdout=subprocess.PIPE).stdout.strip()
        if not re.fullmatch(rb"[0-9a-f]{64}", pending):
            raise RuntimeError("A cópia precisa manter o recibo pendente do WhatsApp.")
        removed = next(line for line in dump.splitlines(keepends=True)
                       if line.startswith(b"INSERT INTO crm.whatsapp_inbound_receipts ") and pending in line)
        empty_projection = b"".join(line for line in dump.splitlines(keepends=True)
                                    if not line.startswith(b"INSERT INTO crm.inbox_postgres_inbound "))
        try:
            run(*psql, "-d", missing, "--single-transaction", "-f", "-", input=empty_projection, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if not any(proof in failure.stderr for proof in (b"whatsapp_inbound_projection_fk", b"inbox_native_message_inbound_fk")):
                raise
        else:
            raise RuntimeError("A cópia aceitou mensagens sem projeção do WhatsApp.")
        run(*psql, "-d", missing, "--single-transaction", "-f", "-", input=dump.replace(removed, b"", 1), stdout=subprocess.PIPE)
        detached = "crm_whatsapp_inbound_detached"
        run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {detached} TEMPLATE crm_fixture ALLOW_CONNECTIONS false")
        run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {detached} FROM PUBLIC; ALTER DATABASE {detached} ALLOW_CONNECTIONS true")
        run(*psql, "-d", detached, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        run(*psql, "-d", detached, "--single-transaction", "-c", """WITH removed AS (
              UPDATE crm.whatsapp_inbound_receipts SET message_id=NULL,contact_id=NULL
              WHERE workspace_id='default' AND message_id=1 RETURNING lookup_digest
            ), erased AS (
              DELETE FROM crm.inbox_postgres_inbound USING removed
              WHERE workspace_id='default' AND message_id=1 AND whatsapp_receipt_digest=removed.lookup_digest
              RETURNING message_id
            ) DELETE FROM crm.messages USING erased WHERE workspace_id='default' AND id=erased.message_id""")
        run(*psql, "-d", "postgres", "-c", f"GRANT CONNECT ON DATABASE {missing}, {detached} TO crm_runtime")
        run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: reabertura de três sessões cifradas e cinco projeções ligadas aos recibos.", flush=True)
        run(*psql, "-d", target, "-c", "NOTIFY crm_test_whatsapp_session_restore_complete")

    def run_whatsapp_catalog(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-concurrency=1", "--test-reporter=spec", "tests/db/postgres-whatsapp-channels.test.js",
                           "tests/db/postgres-whatsapp-session.test.js"],
                          WHATSAPP_CATALOG_RESTORE_READY, restore_whatsapp_catalog,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password},
                          after=("PostgreSQL: sessoes de WhatsApp prontas para exportacao.", restore_whatsapp_sessions))

    def restore_oauth_authorization():
        tables = ("auth_workspace_catalog", "auth_identity", "auth_workspace_membership", "oauth_authorization_states",
                  "oauth_exchange_attempts", "oauth_validation_grants")
        dump = run("exec", "-T", "--user", "postgres", "postgres-fixture",
                   "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_oauth_state_fixture",
                   "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE).stdout
        counts = [dump.count(f"INSERT INTO crm.{table} ".encode()) for table in tables]
        markers = (b"OAUTH_STATE_SYNTHETIC_CODE", b"issuer.oauth.example.test", b"crm.oauth.example.test", b"OAUTH_STATE_SYNTHETIC_ACCOUNT")
        if counts != [2, 1, 2, 8, 5, 2] or any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers):
            raise RuntimeError("A cópia precisa preservar estados e tentativas OAuth sem valores privados legíveis.")
        target = "crm_oauth_state_restore"
        without_attempt = b"".join(line for line in dump.splitlines(keepends=True)
                                   if not line.startswith(b"INSERT INTO crm.oauth_exchange_attempts "))
        try:
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=without_attempt, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if not any(name in failure.stderr for name in (b"oauth_state_required_exchange_fk", b"oauth_grant_confirmed_exchange_fk")):
                raise
        else:
            raise RuntimeError("A cópia aceitou estado consumido sem a tentativa OAuth vinculada.")
        without_grant = b"".join(line for line in dump.splitlines(keepends=True)
                                 if not line.startswith(b"INSERT INTO crm.oauth_validation_grants "))
        try:
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=without_grant, capture_output=True)
        except subprocess.CalledProcessError as failure:
            if b"oauth_exchange_required_grant_fk" not in failure.stderr:
                raise
        else:
            raise RuntimeError("A cópia aceitou omitir a concessão ligada ao comprovante OAuth.")
        run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("OAuth PostgreSQL: cópia cifrada dos estados efêmeros de duas empresas.", flush=True)
        run(*psql, "-d", target, "-c", "NOTIFY crm_test_oauth_state_restore_complete")

    def run_oauth_authorization(*, build=False):
        for database in ("crm_oauth_state_fixture", "crm_oauth_state_restore"):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run(*psql, "-d", database, "-c", "TRUNCATE crm.auth_workspace_catalog, crm.auth_identity CASCADE",
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            run(*psql, "-d", "postgres", "-c",
                f"REVOKE ALL ON DATABASE {database} FROM PUBLIC; GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec",
                           "tests/db/postgres-oauth-authorization-state.test.js"],
                          "PostgreSQL: estado OAuth pronto para exportacao.", restore_oauth_authorization)

    def run_calendar_effects(*, build=False):
        source, target = "crm_calendar_effect_fixture", "crm_calendar_effect_restore"
        for database in (source, target):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run(*psql, "-d", database, "-c", "TRUNCATE crm.auth_workspace_catalog, crm.auth_identity CASCADE",
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            run(*psql, "-d", "postgres", "-c",
                f"REVOKE ALL ON DATABASE {database} FROM PUBLIC; GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")

        def restore_effects():
            tables = ("auth_workspace_catalog", "auth_identity", "auth_workspace_membership", "operation_calendars",
                      "operation_calendar_revisions", "operation_calendar_events", "operation_calendar_event_revisions",
                      "calendar_effect_outbox", "calendar_effect_attempts")
            dump = run("exec", "-T", "--user", "postgres", "postgres-fixture",
                       "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", f"--dbname={source}",
                       "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE).stdout
            counts = [dump.count(f"INSERT INTO crm.{table} ".encode()) for table in tables]
            marker = b"CALENDAR_EFFECT_SYNTHETIC_"
            if counts != [2, 1, 2, 2, 2, 6, 8, 7, 6] or marker in dump or marker.hex().encode() in dump.lower():
                raise RuntimeError("A cópia não preservou sete publicações de agenda cifradas e seis tentativas.")
            missing = b"".join(line for line in dump.splitlines(keepends=True)
                               if not line.startswith((b"INSERT INTO crm.calendar_effect_outbox ", b"INSERT INTO crm.calendar_effect_attempts ")))
            try:
                run(*psql, "-d", target, "--single-transaction", "-f", "-", input=missing, capture_output=True)
            except subprocess.CalledProcessError as failure:
                if b"calendar_revision_required_publication_fk" not in failure.stderr:
                    raise
            else:
                raise RuntimeError("A cópia omitiu o comprovante de publicação.")
            missing_attempt = b"".join(line for line in dump.splitlines(keepends=True)
                                      if not line.startswith(b"INSERT INTO crm.calendar_effect_attempts "))
            try:
                run(*psql, "-d", target, "--single-transaction", "-f", "-", input=missing_attempt, capture_output=True)
            except subprocess.CalledProcessError as failure:
                if b"calendar_publication_required_attempt_fk" not in failure.stderr:
                    raise
            else:
                raise RuntimeError("A cópia omitiu uma tentativa de agenda vinculada.")
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
            print("PostgreSQL: sete publicações e seis tentativas de agenda reabriram em duas empresas.", flush=True)
            run(*psql, "-d", target, "-c", "NOTIFY crm_calendar_effect_copy_complete")

        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-calendar-effects.test.js"],
                          "PostgreSQL: publicacao de agenda pronta para copia.", restore_effects)

    def run_workflow_http_effects(*, build=False):
        source, target = "crm_workflow_http_fixture", "crm_workflow_http_restore"
        for database in (source, target):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run(*psql, "-d", database, "-c", "TRUNCATE crm.auth_workspace_catalog, crm.auth_identity, crm.contacts CASCADE",
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            run(*psql, "-d", "postgres", "-c",
                f"REVOKE ALL ON DATABASE {database} FROM PUBLIC; GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")

        def restore_effects():
            tables = ("auth_workspace_catalog", "auth_identity", "auth_workspace_membership", "contacts",
                      "inbox_contact_authority", "inbox_contact_display", "operation_workflow_drafts", "operation_workflow_draft_revisions",
                      "operation_workflow_local_runs", "workflow_http_outbox")
            dump = run("exec", "-T", "--user", "postgres", "postgres-fixture",
                       "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", f"--dbname={source}",
                       "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE).stdout
            counts = [dump.count(f"INSERT INTO crm.{table} ".encode()) for table in tables]
            markers = (b"WORKFLOW_OUTBOX_SYNTHETIC_", b"qualification.validation", b"provider-confirmation",
                       b"https://workflow-validation.example.org/event")
            if counts != [2, 1, 2, 2, 2, 2, 2, 2, 7, 7] or any(
                    marker in dump or marker.hex().encode() in dump.lower() for marker in markers):
                raise RuntimeError(f"A copia precisa preservar sete intencoes cifradas e seus vinculos. Contagens: {counts}")
            missing = b"".join(line for line in dump.splitlines(keepends=True)
                               if not line.startswith(b"INSERT INTO crm.workflow_http_outbox "))
            try:
                run(*psql, "-d", target, "--single-transaction", "-f", "-", input=missing, capture_output=True)
            except subprocess.CalledProcessError as failure:
                if b"workflow_run_required_publication_fk" not in failure.stderr:
                    raise
            else:
                raise RuntimeError("A copia omitiu uma intencao vinculada.")
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
            print("PostgreSQL: sete intencoes cifradas de automacao reabriram em duas empresas.", flush=True)
            run(*psql, "-d", target, "-c", "NOTIFY crm_workflow_http_copy_complete")

        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-workflow-http-outbox.test.js"],
                          "PostgreSQL: efeito de automacao pronto para copia.", restore_effects)

    def run_provisioned_mail_effects(*, build=False):
        source, target = "crm_provisioned_mail_fixture", "crm_provisioned_mail_restore"
        for database in (source, target):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run(*psql, "-d", database, "-c", "TRUNCATE crm.auth_workspace_catalog, crm.auth_identity, crm.contacts CASCADE",
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            run(*psql, "-d", "postgres", "-c",
                f"REVOKE ALL ON DATABASE {database} FROM PUBLIC; GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")

        def restore_effects():
            tables = ("auth_workspace_catalog", "auth_identity", "auth_workspace_membership", "contacts",
                      "email_imap_mailboxes", "email_outbound_attempts")
            dump = run("exec", "-T", "--user", "postgres", "postgres-fixture",
                       "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", f"--dbname={source}",
                       "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables), stdout=subprocess.PIPE).stdout
            counts = [dump.count(f"INSERT INTO crm.{table} ".encode()) for table in tables]
            markers = (b"PROVISIONED_EMAIL_SYNTHETIC_", b"provisioned-email-fixture@example.test",
                       b"provisioned-recipient@example.test")
            if counts != [2, 1, 2, 2, 2, 6] or any(
                    marker in dump or marker.hex().encode() in dump.lower() for marker in markers):
                raise RuntimeError(f"A copia precisa preservar seis tentativas e suas caixas cifradas. Contagens: {counts}")
            missing = b"".join(line for line in dump.splitlines(keepends=True)
                               if not line.startswith(b"INSERT INTO crm.email_imap_mailboxes "))
            try:
                run(*psql, "-d", target, "--single-transaction", "-f", "-", input=missing, capture_output=True)
            except subprocess.CalledProcessError as failure:
                if b"email_outbound_provisioned_mailbox_fk" not in failure.stderr:
                    raise
            else:
                raise RuntimeError("A copia omitiu a caixa provisionada.")
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
            print("PostgreSQL: seis tentativas SMTP vinculadas reabriram em duas empresas.", flush=True)
            run(*psql, "-d", target, "-c", "NOTIFY crm_provisioned_mail_copy_complete")

        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []), "-e", "CRM_TEST_PG_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-provisioned-email-outbound.test.js"],
                          "PostgreSQL: caixa provisionada pronta para copia.", restore_effects)

    def restore_ai_agent_archive():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ai_agent_archive_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.ai_agent_configurations", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG68_AGENTE_PRIVADO", b"modelo_privado_mig68", b"old-route", b"11111111-1111-4111-8111-111111111111",
                   b"44444444-4444-4444-8444-444444444444")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.ai_agent_configurations ") != 5 or dump.count(b"'configuracoes-agentes-ia'") != 5
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia do arquivo de agentes diverge dos checkpoints ou contém conteúdo privado legível.")
        run(*psql, "-d", "crm_ai_agent_archive_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou cinco configurações de agentes e seus checkpoints.")
        run(*psql, "-d", "crm_ai_agent_archive_restore_fixture", "-c", "NOTIFY crm_test_ai_agent_archive_restore_complete")

    def restore_ai_action_archive():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ai_action_archive_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.ai_action_definitions", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG69_ACAO_PRIVADA", b"example.com/actions-mig69", b"primary_action", b"11111111-1111-4111-8111-111111111111")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.ai_action_definitions ") != 4 or dump.count(b"'definicoes-acoes-ia'") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia do arquivo de ações diverge dos checkpoints ou contém conteúdo privado legível.")
        run(*psql, "-d", "crm_ai_action_archive_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou quatro definições de ação e seus checkpoints.")
        run(*psql, "-d", "crm_ai_action_archive_restore_fixture", "-c", "NOTIFY crm_test_ai_action_archive_restore_complete")

    def restore_ai_provider_archive():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ai_provider_archive_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.ai_provider_configurations", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG70_CREDENCIAL_PRIVADA", b"openai", b"claude", b"gemini", "界界界界".encode("utf-8"))
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.ai_provider_configurations ") != 4 or dump.count(b"'configuracoes-provedores-ia'") != 4
                or dump.count(b"'recorded_disable'") != 2 or dump.count(b"'vault_unbound'") != 2
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia do arquivo de provedores diverge dos checkpoints ou contém conteúdo privado legível.")
        run(*psql, "-d", "crm_ai_provider_archive_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou duas credenciais, dois bloqueios e seus checkpoints.")
        run(*psql, "-d", "crm_ai_provider_archive_restore_fixture", "-c", "NOTIFY crm_test_ai_provider_archive_restore_complete")

    def restore_ai_action_run_archive():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_ai_action_run_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.ai_action_run_history", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG71_CONTEUDO_PRIVADO", b"11111111-1111-4111-8111-111111111111", b"00000000-0000-4000-8000-000000000001",
                   b"22222222-2222-4222-8222-222222222222", b"turnKey", b"invalidado")
        lower_dump = dump.lower()
        if (dump.count(b"INSERT INTO crm.ai_action_run_history ") != 4 or dump.count(b"'execucoes-acoes-ia'") != 4
                or any(marker.lower() in lower_dump or marker.hex().encode("ascii") in lower_dump for marker in markers)):
            raise RuntimeError("A cópia das execuções de ações diverge dos checkpoints ou expõe dados privados.")
        run(*psql, "-d", "crm_ai_action_run_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada preservou quatro execuções de ações e seus checkpoints.")
        run(*psql, "-d", "crm_ai_action_run_restore_fixture", "-c", "NOTIFY crm_test_ai_action_run_restore_complete")

    def prepare_ai_action_run_archive():
        for database in ("crm_ai_action_run_fixture", "crm_ai_action_run_restore_fixture"):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture",
                "-c", f"REVOKE CONNECT ON DATABASE {database} FROM PUBLIC",
                "-c", f"GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")

    def run_ai_action_run_archive(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                           "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-ai-action-run-archive.test.js"],
                          AI_ACTION_RUN_ARCHIVE_RESTORE_READY, restore_ai_action_run_archive,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_calendar_settings():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_calendar_settings_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.calendar_import_sources", "--table=crm.calendar_settings", "--table=crm.calendar_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG29_PRIVADO", b"calendar.example.com", b"mig29-local-calendar-reference",
                   b"mig29-provider-calendar-reference", b"mig29-oauth-local-reference", b"Pacific/Auckland",
                   b"X-Migration-Fixture", b"2026-11-28T22:00:00-03:00")
        if (dump.count(b"INSERT INTO crm.calendar_settings ") != 5
                or dump.count(b"INSERT INTO crm.calendar_directory ") != 5
                or dump.count(b"INSERT INTO crm.calendar_import_sources ") != 2
                or dump.count(b"'config-agendas'") != 5
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia de agendas diverge dos lotes ou contém configuração legível.")
        # Simulate a backup made before installing migration 069.
        previous = b"".join(line for line in dump.splitlines(keepends=True)
                            if not line.startswith(b"INSERT INTO crm.calendar_directory "))
        run(*psql, "-d", "crm_calendar_settings_restore_fixture", "--single-transaction", "-f", "-", input=previous, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou cinco configurações, duas origens e cinco checkpoints de agendas.")
        run(*psql, "-d", "crm_calendar_settings_restore_fixture", "-c", "NOTIFY crm_test_calendar_settings_restore_complete")

    def restore_calendar_events():
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_calendar_events_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.pipeline_catalog", "--table=crm.pipeline_catalog_stages",
            "--table=crm.lead_pipeline_links", "--table=crm.import_batches", "--table=crm.imported_memberships",
            "--table=crm.calendar_import_sources", "--table=crm.calendar_settings", "--table=crm.calendar_event_import_keys",
            "--table=crm.calendar_events", "--table=crm.calendar_directory", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG29_PRIVADO", b"participant@example.test", b"mig29-provider-event-reference", b"mig29-local-event-reference",
                   b"mig29-local-calendar-reference", b"https://meet.example.test/private", b"Pacific/Auckland",
                   b"2026-11-29T07:00:00-03:00", b"mig31-reaproveitado@example.test")
        if (dump.count(b"INSERT INTO crm.calendar_events ") != 11
                or dump.count(b"INSERT INTO crm.calendar_settings ") != 5
                or dump.count(b"INSERT INTO crm.calendar_directory ") != 5
                or dump.count(b"INSERT INTO crm.calendar_event_import_keys ") != 2
                or dump.count(b"'compromissos-agenda'") != 6
                or any(marker.lower() in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia dos compromissos diverge dos lotes ou contém dados privados legíveis.")
        run(*psql, "-d", "crm_calendar_events_restore_fixture", "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
        print("PostgreSQL: cópia cifrada confirmou onze compromissos, cinco agendas, duas chaves de índice e seis checkpoints de compromissos.")
        run(*psql, "-d", "crm_calendar_events_restore_fixture", "-c", "NOTIFY crm_test_calendar_events_restore_complete")

    def run_calendar_archive(*, build=False):
        test_env = {**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password}
        for domain, ready, restore in (
            ("settings", CALENDAR_SETTINGS_RESTORE_READY, restore_calendar_settings),
            ("events", CALENDAR_EVENTS_RESTORE_READY, restore_calendar_events),
        ):
            run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                               "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                               "node", "--test", "--test-reporter=spec", f"tests/db/postgres-legacy-calendar-{domain}.test.js"],
                              ready, restore, env=test_env)
            build = False
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-calendar-import.test.js", env=test_env)

    def restore_meeting_archive(database, destination, *, sessions, chunks, sources, receipts=0, requests=0):
        tables = ["contacts", "pipeline_catalog", "pipeline_catalog_stages", "lead_pipeline_links", "import_batches", "imported_memberships",
                  "calendar_import_sources", "calendar_settings", "calendar_directory", "calendar_event_import_keys", "calendar_events",
                  "meeting_transcript_import_sources", "meeting_transcript_records"]
        if receipts:
            tables.append("meeting_transcript_receipts")
        if requests:
            tables.append("meeting_transcript_requests")
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", f"--dbname={database}",
            "--data-only", "--inserts", *(f"--table=crm.{table}" for table in tables),
            stdout=subprocess.PIPE,
        ).stdout
        markers = (b"MIG33_CONTEUDO_PRIVADO", b"audio@example.test", b"mig33-shared-legacy-event-id", b"mig33-shared-legacy-session-id",
                   b"meeting-orphan-session", b"meeting-fixture-unreconciled-author", b"-unlinked-archive", "漢漢漢漢".encode(),
                   b"fixture-meeting-cache-collection", b"transcription_quota")
        record_prefix = b"INSERT INTO crm.meeting_transcript_records "
        lines = dump.splitlines(keepends=True)
        records = [line for line in lines if line.startswith(record_prefix)]
        lowered = dump.lower()
        if (len(records) != sessions + chunks
                or dump.count(b"INSERT INTO crm.meeting_transcript_import_sources ") != sources
                or dump.count(b"'sessoes-transcricao'") != sessions
                or dump.count(b"'trechos-transcricao'") != chunks
                or dump.count(b"INSERT INTO crm.meeting_transcript_receipts ") != receipts
                or dump.count(b"'recibos-transcricao'") != receipts
                or dump.count(b"INSERT INTO crm.meeting_transcript_requests ") != requests
                or dump.count(b"'solicitacoes-transcricao'") != requests
                or any(marker.lower() in lowered or marker.hex().encode("ascii") in lowered for marker in markers)):
            raise RuntimeError("A cópia das transcrições diverge dos lotes ou contém conteúdo legível.")
        # Restore in reverse row order to exercise the deferred session dependency.
        reversed_records = iter(reversed(records))
        restoration = b"SET CONSTRAINTS ALL DEFERRED;\n" + b"".join(
            next(reversed_records) if line.startswith(record_prefix) else line for line in lines
        )
        run(*psql, "-d", destination, "--single-transaction", "-f", "-", input=restoration, stdout=subprocess.PIPE)

    def restore_meeting_transcripts():
        restore_meeting_archive("crm_meeting_transcript_fixture", "crm_meeting_transcript_restore_fixture", sessions=4, chunks=7, sources=2)
        print("PostgreSQL: cópia cifrada confirmou quatro sessões, cinco trechos, duas chaves de índice e nove checkpoints.")
        run(*psql, "-d", "crm_meeting_transcript_restore_fixture", "-c", "NOTIFY crm_test_meeting_transcript_restore_complete")

    def run_meeting_archive(*, build=False):
        run_restore_check(["run", "-T", "--rm", *(["--build"] if build else []),
                           "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-meeting-transcripts.test.js"],
                          MEETING_TRANSCRIPTS_RESTORE_READY, restore_meeting_transcripts,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})

    def restore_meeting_receipts():
        restore_meeting_archive("crm_meeting_receipt_fixture", "crm_meeting_receipt_restore_fixture", sessions=6, chunks=7, sources=3, receipts=6)
        print("PostgreSQL: cópia cifrada confirmou seis recibos e seis checkpoints de três empresas.")
        run(*psql, "-d", "crm_meeting_receipt_restore_fixture", "-c", "NOTIFY crm_test_meeting_receipt_restore_complete")

    def restore_meeting_requests():
        restore_meeting_archive("crm_meeting_request_fixture", "crm_meeting_request_restore_fixture", sessions=3, chunks=4, sources=3, requests=11)
        print("PostgreSQL: cópia cifrada confirmou onze solicitações e onze checkpoints de três empresas.")
        run(*psql, "-d", "crm_meeting_request_restore_fixture", "-c", "NOTIFY crm_test_meeting_request_restore_complete")

    try:
        run("up", "-d", "--wait", "--wait-timeout", "40", "postgres-fixture")
        psql = ["exec", "-T", "--user", "postgres", "postgres-fixture", "psql", "-X", "-q", "-U", "postgres", "-v", "ON_ERROR_STOP=1"]
        run(*psql, "-d", "crm_fixture", "--single-transaction", "-c", "SET ROLE crm_migrator", "-f", "/migrations/apply.sql")
        try:
            run(*psql, "-d", "crm_fixture", "-f", "-", input=(f"ALTER ROLE crm_runtime LOGIN PASSWORD '{password}';\n"
                f"ALTER ROLE crm_backup LOGIN PASSWORD '{backup_password}';\n"
                f"ALTER ROLE crm_oauth_archive LOGIN PASSWORD '{oauth_archive_password}';\n"),
                encoding="utf-8", capture_output=True)
        except subprocess.CalledProcessError:
            raise RuntimeError("Falha ao provisionar a credencial descartável do teste.") from None
        if imap_inbound_only or webauthn_browser_only:
            source = "crm_imap_source"
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {source} TEMPLATE crm_fixture")
            run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {source} FROM PUBLIC; GRANT CONNECT ON DATABASE {source} TO crm_runtime")
            run(*psql, "-d", source, "-c",
                "INSERT INTO crm.auth_workspace_catalog (id,envelope_version,key_id,nonce,tag,ciphertext) VALUES "
                "('default',1,'imap-fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),decode('00','hex')), "
                "('af2c07d6-ecd0-4534-bf00-3edb31f97aca',1,'imap-fixture',"
                "decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),decode('00','hex'))")
            target = "crm_imap_restored"
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {target} TEMPLATE {source}")
            run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {target} FROM PUBLIC; GRANT CONNECT ON DATABASE {target} TO crm_runtime")
            command = ("-e", "CRM_TEST_PG_PASSWORD", "postgres-webauthn-browser", "node", "/app/tests/smoke/postgres-imap-inbound-check.mjs")
            run("run", "-T", "--rm", "--build", *command, source, env=environment)
            dump = run("exec", "-T", "--user", "postgres", "postgres-fixture", "pg_dump", "--no-password",
                       "--username=postgres", "--role=crm_backup", f"--dbname={source}", "--data-only", "--inserts",
                       "--table=crm.email_imap_cursors", "--table=crm.email_imap_received", stdout=subprocess.PIPE).stdout
            markers = (b"IMAP_ENVELOPE_CONFIDENTIAL", b"fixture@example.test", b"12-Nov-2026", b"Mensagem grande registrada")
            if (dump.count(b"INSERT INTO crm.email_imap_cursors ") != 3
                or dump.count(b"INSERT INTO crm.email_imap_received ") != 5
                or any(marker in dump or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
                raise RuntimeError("A cópia IMAP perdeu registros ou expôs o conteúdo da caixa.")
            run(*psql, "-d", target, "--single-transaction", "-f", "-", input=dump, stdout=subprocess.PIPE)
            run("run", "-T", "--rm", *command, target, "--restore", env=environment)
            windows = "crm_imap_windows"
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {windows} TEMPLATE {target}")
            run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {windows} FROM PUBLIC; GRANT CONNECT ON DATABASE {windows} TO crm_runtime")
            run("run", "-T", "--rm", *command, windows, "--windows", env=environment)
            damaged = "crm_imap_missing"
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {damaged} TEMPLATE {target}")
            run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {damaged} FROM PUBLIC; GRANT CONNECT ON DATABASE {damaged} TO crm_runtime")
            run(*psql, "-d", damaged, "-c",
                "DELETE FROM crm.email_imap_received WHERE workspace_id='default' AND uid_validity=41 AND uid=2 AND receipt_kind='oversized'")
            run("run", "-T", "--rm", *command, damaged, "--damaged", env=environment)
            missing_active = "crm_imap_missing_active"
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {missing_active} TEMPLATE {target}")
            run(*psql, "-d", "postgres", "-c", f"REVOKE ALL ON DATABASE {missing_active} FROM PUBLIC; GRANT CONNECT ON DATABASE {missing_active} TO crm_runtime")
            run(*psql, "-d", missing_active, "--single-transaction", "-c",
                "DELETE FROM crm.email_imap_received WHERE workspace_id='default' AND uid_validity=42; "
                "DELETE FROM crm.email_imap_cursors WHERE workspace_id='default' AND uid_validity=42")
            run("run", "-T", "--rm", *command, missing_active, "--damaged", env=environment)
            if imap_inbound_only:
                return
        if webauthn_browser_only:
            run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_invitation_smtp_restored TEMPLATE crm_fixture")
            run(*psql, "-d", "crm_fixture", "-c",
                "INSERT INTO crm.auth_recovery_requests (id,subject_digest,state,created_at,envelope_version,key_id,nonce,tag,ciphertext) "
                "VALUES (gen_random_uuid(),repeat('0',64),'skipped',(extract(epoch from now())*1000)::bigint-90000000,"
                "1,'expired-fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),decode('00','hex'))")
            run_restore_check(["run", "-T", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD", "postgres-webauthn-browser"],
                              "PostgreSQL: autenticação pronta para cópia antes do aceite.", copy_auth_before_recovery, env=environment,
                              after=("PostgreSQL: fila de saída pronta para cópia antes da confirmação.", copy_outbound_before_ack),
                              extra=(("PostgreSQL: espera da caixa pronta para confirmação na cópia.",copy_inbox_wait_for_resume),
                                     ("PostgreSQL: espera HTTPS pronta para preparar a cópia.",copy_webhook_waits)))
            verify_webhook_wait_copy()
            restore_auth_mail()
            restore_outbound_mail()
            verify_conversion_intent_copy()
            verify_imap_history_copy()
            verify_contact_opposition_copy()
            verify_workflow_inbox_copy()
            verify_workflow_inbox_waits()
            return
        if transport_only:
            fixture = ("exec", "-T", "--user", "postgres", "postgres-fixture")
            run(*fixture, "/bin/bash", "/fixtures/postgres-transport-fixture.sh")
            tls_environment = {}
            for filename, variable in (("ca.crt", "CRM_TEST_PG_TLS_CA"), ("wrong.crt", "CRM_TEST_PG_TLS_OTHER_CA")):
                certificate = run(*fixture, "cat", f"/tmp/crm-postgres-transport-fixture/{filename}", stdout=subprocess.PIPE).stdout
                tls_environment[variable] = base64.b64encode(certificate).decode("ascii")
            run("run", "-T", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD",
                *(argument for variable in tls_environment for argument in ("-e", variable)),
                "postgres-context-check", "node", "tests/smoke/postgres-transport-check.mjs",
                env={**environment, **tls_environment})
            return
        if ai_action_run_only:
            prepare_ai_action_run_archive()
            run_ai_action_run_archive(build=True)
            return
        if queue_pulse_only:
            run("run", "-T", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                "node", "--test", "tests/db/postgres-send-intents.test.js", "tests/db/postgres-send-reconciliation.test.js", env=environment)
            verify_queue_pulse()
            return
        if task_archive_only:
            for database in ("crm_operation_tasks_fixture", "crm_operation_tasks_restore_fixture", "crm_operation_alerts_fixture",
                             "crm_operation_alerts_restore_fixture"):
                run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run_operation_task_archive(build=True)
            run_operation_alert_archive()
            return
        if calendar_archive_only:
            for database in ("crm_calendar_settings_fixture", "crm_calendar_settings_restore_fixture", "crm_calendar_events_fixture",
                             "crm_calendar_events_restore_fixture", "crm_calendar_import_fixture", "crm_calendar_import_other_fixture"):
                run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run_calendar_archive(build=True)
            return
        if meeting_archive_only:
            for database in ("crm_meeting_transcript_fixture", "crm_meeting_transcript_restore_fixture"):
                run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run_meeting_archive(build=True)
            return
        if company_archive_only:
            for domain in ("profile", "material", "import"):
                for state in ("", "_restore"):
                    run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE crm_company_{domain}{state}_fixture TEMPLATE crm_fixture")
            run_company_archive(build=True)
            return
        if workflow_archive_only:
            for domain in ("definitions", "runs"):
                for state in ("", "_restore"):
                    run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE crm_workflow_{domain}{state}_fixture TEMPLATE crm_fixture")
            run_workflow_archive(build=True)
            run_workflow_runs_archive()
            return
        if oauth_authorization_only:
            run_oauth_authorization(build=True)
            return
        if provisioned_email_only:
            run_provisioned_mail_effects(build=True)
            return
        if workflow_http_effects_only:
            run_workflow_http_effects(build=True)
            return
        if calendar_effects_only:
            run_calendar_effects(build=True)
            return
        if whatsapp_catalog_only:
            for database in ("crm_whatsapp_catalog_fixture", "crm_whatsapp_catalog_restore_fixture"):
                run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture",
                    "-c", f"REVOKE CONNECT ON DATABASE {database} FROM PUBLIC",
                    "-c", f"GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")
            run_whatsapp_catalog(build=True)
            return
        if email_mailbox_only:
            prepare_email_mailbox_archive()
            prepare_email_import_archive()
            for database in ("crm_email_message_fixture", "crm_email_message_restore_fixture",
                             "crm_email_attachment_fixture", "crm_email_attachment_restore_fixture",
                             "crm_email_lead_fixture", "crm_email_lead_restore_fixture"):
                run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture")
            run_email_mailbox_archive(build=True)
            run_email_import_archive()
            run_email_message_archive()
            run_email_attachment_archive()
            run_email_lead_archive()
            return
        for database in ("crm_cutover_fixture", "crm_cutover_restore_fixture", "crm_cutover_selective_fixture"):
            run(*psql, "-d", "postgres", "-c", f"CREATE DATABASE {database} TEMPLATE crm_fixture",
                "-c", f"REVOKE CONNECT ON DATABASE {database} FROM PUBLIC",
                "-c", f"GRANT CONNECT ON DATABASE {database} TO crm_runtime, crm_backup")
        run_restore_check(["run", "-T", "--rm", "--build", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-cutover-rehearsal.test.js"],
                          "PostgreSQL: cópia conjunta do ensaio pronta para exportação.", restore_cutover,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password},
                          after=("PostgreSQL: caixa mista pronta para extração seletiva.", restore_cutover_selective))
        if selective_restore_only:
            return
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_http_fixture TEMPLATE crm_fixture",
            "-c", "CREATE DATABASE crm_webauthn_import_fixture TEMPLATE crm_fixture",
            "-c", "CREATE DATABASE crm_http_recovered_fixture TEMPLATE crm_fixture",
            "-c", "CREATE DATABASE crm_workflow_pre_096_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "crm_workflow_pre_096_fixture", "-c", """ALTER TABLE crm.operation_workflow_local_runs
            DROP CONSTRAINT operation_workflow_local_run_publication_check,
            ADD CONSTRAINT operation_workflow_local_run_effects_check CHECK (
              (label_revision IS NOT NULL OR stage_step OR message_id IS NOT NULL)
              AND (stage_revision IS NULL OR stage_step)
              AND (message_id IS NULL OR (message_id>0 AND wait_command_id IS NULL)))""")
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD",
                           "-e", "CRM_TEST_RUNTIME_RESTORE=1",
                           "postgres-context-check", "node", "--test", "--test-reporter=spec", "tests/db/postgres-http-history.test.js"],
                          "PostgreSQL: escritor pronto para cópia lógica integral.", restore_runtime_writer,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        if cutover_only:
            run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                "node", "--test", "tests/db/postgres-send-intents.test.js", "tests/db/postgres-send-reconciliation.test.js", env=environment)
            verify_queue_pulse()
            return
        prepare_ai_action_run_archive()
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_media_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_inbox_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_inbox_wrong_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_pipeline_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_pipeline_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_pipeline_rules_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_pipeline_rules_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_lead_links_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_lead_links_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_touches_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_touches_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_events_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_events_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_handling_sessions_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_handling_sessions_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_commercial_dirty_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_configs_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_configs_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_sales_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_sales_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_deliveries_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_deliveries_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ad_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_tasks_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_tasks_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_alerts_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_alerts_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_provenance_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_operation_provenance_clean_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_settings_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_settings_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_events_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_events_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_calendar_import_other_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_transcript_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_transcript_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_receipt_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_receipt_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_request_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_request_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_meeting_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_profile_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_profile_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_material_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_material_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_company_import_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_registration_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_registration_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_grant_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_grant_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_grant_alternate_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_import_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_oauth_import_restore_fixture TEMPLATE crm_fixture")
        prepare_email_mailbox_archive()
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_cursor_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_cursor_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_cursor_other_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_message_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_message_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_attachment_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_attachment_restore_fixture TEMPLATE crm_fixture")
        prepare_email_import_archive()
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_native_email_grant_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_native_email_grant_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_lead_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_lead_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_reply_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_reply_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_remote_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_remote_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_delivery_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_email_delivery_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_definitions_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_definitions_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_runs_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_runs_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_events_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_workflow_events_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_whatsapp_catalog_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_whatsapp_catalog_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_agent_archive_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_agent_archive_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_action_archive_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_action_archive_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_provider_archive_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "CREATE DATABASE crm_ai_provider_archive_restore_fixture TEMPLATE crm_fixture")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_media_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_media_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_inbox_import_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_inbox_import_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_inbox_wrong_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_inbox_wrong_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_pipeline_import_fixture, crm_pipeline_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_pipeline_import_fixture, crm_pipeline_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_pipeline_rules_fixture, crm_pipeline_rules_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_pipeline_rules_fixture, crm_pipeline_rules_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_lead_links_fixture, crm_lead_links_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_lead_links_fixture, crm_lead_links_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_commercial_touches_fixture, crm_commercial_touches_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_commercial_touches_fixture, crm_commercial_touches_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_commercial_events_fixture, crm_commercial_events_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_commercial_events_fixture, crm_commercial_events_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_handling_sessions_fixture, crm_handling_sessions_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_handling_sessions_fixture, crm_handling_sessions_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_commercial_import_fixture, crm_commercial_dirty_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_commercial_import_fixture, crm_commercial_dirty_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_ad_configs_fixture, crm_ad_configs_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ad_configs_fixture, crm_ad_configs_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_ad_sales_fixture, crm_ad_sales_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ad_sales_fixture, crm_ad_sales_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_ad_deliveries_fixture, crm_ad_deliveries_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ad_deliveries_fixture, crm_ad_deliveries_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_ad_deliveries_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_ad_import_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ad_import_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_operation_tasks_fixture, crm_operation_tasks_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_tasks_fixture, crm_operation_tasks_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_tasks_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_operation_alerts_fixture, crm_operation_alerts_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_alerts_fixture, crm_operation_alerts_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_alerts_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_operation_import_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_import_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_operation_provenance_fixture, crm_operation_provenance_clean_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_operation_provenance_fixture, crm_operation_provenance_clean_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_calendar_settings_fixture, crm_calendar_settings_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_settings_fixture, crm_calendar_settings_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_settings_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_calendar_events_fixture, crm_calendar_events_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_events_fixture, crm_calendar_events_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_events_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_calendar_import_fixture, crm_calendar_import_other_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_import_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_calendar_import_fixture, crm_calendar_import_other_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_meeting_transcript_fixture, crm_meeting_transcript_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_transcript_fixture, crm_meeting_transcript_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_transcript_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_meeting_receipt_fixture, crm_meeting_receipt_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_receipt_fixture, crm_meeting_receipt_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_receipt_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_meeting_request_fixture, crm_meeting_request_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_request_fixture, crm_meeting_request_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_request_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_meeting_import_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_meeting_import_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_company_profile_fixture, crm_company_profile_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_company_profile_fixture, crm_company_profile_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_company_profile_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_company_material_fixture, crm_company_material_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_company_material_fixture, crm_company_material_restore_fixture TO crm_runtime",
            "-c", "GRANT CONNECT ON DATABASE crm_company_material_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_company_import_fixture, crm_company_import_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_company_import_fixture, crm_company_import_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_oauth_registration_fixture, crm_oauth_registration_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_registration_fixture, crm_oauth_registration_restore_fixture TO crm_runtime, crm_oauth_archive",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_registration_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_oauth_grant_fixture, crm_oauth_grant_restore_fixture, crm_oauth_grant_alternate_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_grant_fixture, crm_oauth_grant_restore_fixture TO crm_runtime, crm_oauth_archive",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_grant_alternate_fixture TO crm_oauth_archive",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_grant_fixture TO crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_oauth_import_fixture, crm_oauth_import_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_oauth_import_fixture, crm_oauth_import_restore_fixture TO crm_runtime, crm_oauth_archive, crm_backup")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_email_mailbox_fixture, crm_email_mailbox_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_mailbox_fixture TO crm_runtime, crm_oauth_archive, crm_backup",
            "-c", "GRANT CONNECT ON DATABASE crm_email_mailbox_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_cursor_fixture, crm_email_cursor_restore_fixture, crm_email_cursor_other_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_cursor_fixture TO crm_runtime, crm_oauth_archive, crm_backup",
            "-c", "GRANT CONNECT ON DATABASE crm_email_cursor_restore_fixture, crm_email_cursor_other_fixture TO crm_runtime")
        run(*psql, "-d", "postgres", "-c", "REVOKE CONNECT ON DATABASE crm_email_message_fixture, crm_email_message_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_message_fixture TO crm_runtime, crm_oauth_archive, crm_backup",
            "-c", "GRANT CONNECT ON DATABASE crm_email_message_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_attachment_fixture, crm_email_attachment_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_attachment_fixture TO crm_runtime, crm_oauth_archive, crm_backup",
            "-c", "GRANT CONNECT ON DATABASE crm_email_attachment_restore_fixture TO crm_runtime")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_import_fixture, crm_email_import_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_import_fixture, crm_email_import_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_native_email_grant_fixture, crm_native_email_grant_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_native_email_grant_fixture, crm_native_email_grant_restore_fixture TO crm_runtime, crm_backup, crm_oauth_archive")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_lead_fixture, crm_email_lead_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_lead_fixture, crm_email_lead_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_reply_fixture, crm_email_reply_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_reply_fixture, crm_email_reply_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_remote_fixture, crm_email_remote_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_remote_fixture, crm_email_remote_restore_fixture TO crm_runtime, crm_backup, crm_oauth_archive")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_email_delivery_fixture, crm_email_delivery_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_email_delivery_fixture, crm_email_delivery_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_workflow_definitions_fixture, crm_workflow_definitions_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_workflow_definitions_fixture, crm_workflow_definitions_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_workflow_runs_fixture, crm_workflow_runs_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_workflow_runs_fixture, crm_workflow_runs_restore_fixture TO crm_runtime, crm_backup",
            "-c", "REVOKE CONNECT ON DATABASE crm_workflow_events_fixture, crm_workflow_events_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_workflow_events_fixture, crm_workflow_events_restore_fixture TO crm_runtime, crm_backup",
            "-c", "REVOKE CONNECT ON DATABASE crm_whatsapp_catalog_fixture, crm_whatsapp_catalog_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_whatsapp_catalog_fixture, crm_whatsapp_catalog_restore_fixture TO crm_runtime, crm_backup",
            "-c", "REVOKE CONNECT ON DATABASE crm_ai_agent_archive_fixture, crm_ai_agent_archive_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ai_agent_archive_fixture, crm_ai_agent_archive_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_ai_action_archive_fixture, crm_ai_action_archive_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ai_action_archive_fixture, crm_ai_action_archive_restore_fixture TO crm_runtime, crm_backup")
        run(*psql, "-d", "postgres",
            "-c", "REVOKE CONNECT ON DATABASE crm_ai_provider_archive_fixture, crm_ai_provider_archive_restore_fixture FROM PUBLIC",
            "-c", "GRANT CONNECT ON DATABASE crm_ai_provider_archive_fixture, crm_ai_provider_archive_restore_fixture TO crm_runtime, crm_backup")
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check"],
                          RESTORE_READY, restore_tables)
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-history.test.js", "tests/db/postgres-contact-identifiers.test.js", env=environment)
        dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.contact_identifiers", stdout=subprocess.PIPE,
        ).stdout
        markers = (b"dat08_pii_", b"5500000000043")
        if (dump.count(b"INSERT INTO crm.contact_identifiers ") != 250
                or any(marker in dump.lower() or marker.hex().encode("ascii") in dump.lower() for marker in markers)):
            raise RuntimeError("A cópia lógica do índice exato diverge da quantidade ou expõe identificadores de teste.")
        print("PostgreSQL: cópia lógica pelo papel de backup incluiu 250 índices exatos sem texto claro.")
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-send-intents.test.js", "tests/db/postgres-send-reconciliation.test.js", env=environment)
        job_dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.send_intents", "--table=crm.send_attempts", "--table=crm.messages",
            stdout=subprocess.PIPE,
        ).stdout
        markers = (b"JOB01A_CONTEUDO_SINTETICO_", b"JOB01B_CONTEUDO_SINTETICO_", b"JOB01B_RECIBO_SINTETICO_",
                   b"19995550110@s.whatsapp.net", b"CRM_SYNTHETIC_WHATSAPP_BOUND")
        if (job_dump.count(b"INSERT INTO crm.send_intents ") != 18
                or job_dump.count(b"INSERT INTO crm.send_attempts ") != 9
                or any(marker in job_dump or marker.hex().encode("ascii") in job_dump.lower() for marker in markers)):
            raise RuntimeError("A cópia da fila diverge da contagem ou expõe dados legíveis.")
        print("PostgreSQL: a cópia incluiu 18 intenções, nove tentativas e histórico com destinatário e recibo cifrados.")
        verify_queue_pulse()
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-import-batches.test.js", env=environment)
        import_dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        marker = b"MIG02_CONTEUDO_SINTETICO_"
        if (import_dump.count(b"INSERT INTO crm.import_batches ") != 4
                or marker in import_dump or marker.hex().encode("ascii") in import_dump.lower()):
            raise RuntimeError("A cópia dos checkpoints diverge da contagem ou contém dados do lote.")
        print("PostgreSQL: cópia lógica incluiu quatro checkpoints de duas empresas, apenas com metadados.")
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-import-memberships.test.js", env=environment)
        membership_dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.imported_memberships", "--table=crm.import_batches",
            stdout=subprocess.PIPE,
        ).stdout
        private_markers = (b"mig04-sintetico@example.test", b"mig04-duas@example.test", b"Nome sint", b"password_hash", b"token_hash", b"MIG04")
        if (membership_dump.count(b"INSERT INTO crm.imported_memberships ") != 5
                or membership_dump.count(b"INSERT INTO crm.import_batches ") != 6
                or any(marker in membership_dump or marker.hex().encode("ascii") in membership_dump.lower()
                       for marker in private_markers)):
            raise RuntimeError("A cópia dos vínculos diverge do lote ou expõe informações de autenticação.")
        print("PostgreSQL: cópia lógica incluiu cinco vínculos e seis checkpoints, com os vínculos dentro do manifesto.")
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-contact-import.test.js", env=environment)
        contact_batch_dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.contacts", "--table=crm.contact_identifiers", "--table=crm.import_batches",
            stdout=subprocess.PIPE,
        ).stdout
        private_markers = (b"MIG06_PRIVADO", b"mig06-contato@example.test", b"mig06-vazio@example.test", b"mig06-outra@example.test")
        if (contact_batch_dump.count(b"'contatos'") != 2
                or any(marker in contact_batch_dump or marker.hex().encode("ascii") in contact_batch_dump.lower()
                       for marker in private_markers)):
            raise RuntimeError("A cópia dos lotes de contatos diverge ou contém dados legíveis.")
        print("PostgreSQL: cópia lógica dos lotes cifrados confirmou dois checkpoints de contatos e nenhum marcador legível.")
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-message-import.test.js", env=environment)
        message_batch_dump = run(
            "exec", "-T", "--user", "postgres", "postgres-fixture",
            "pg_dump", "--no-password", "--username=postgres", "--role=crm_backup", "--dbname=crm_fixture",
            "--data-only", "--inserts", "--table=crm.messages", "--table=crm.import_batches", stdout=subprocess.PIPE,
        ).stdout
        private_markers = (b"MIG08_HISTORICO_PRIVADO", b"MIG08_DOCUMENTO_PRIVADO.pdf", b"MIG08_AUTORIA_PRIVADA", b"origem-9080811")
        if (message_batch_dump.count(b"'mensagens'") != 4
                or any(marker in message_batch_dump or marker.hex().encode("ascii") in message_batch_dump.lower()
                       for marker in private_markers)):
            raise RuntimeError("A cópia das páginas de mensagens diverge ou exibe conteúdo legível.")
        print("PostgreSQL: cópia lógica confirmou quatro checkpoints do histórico sem corpo, nome de mídia ou autoria legíveis.")
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-attachment-import.test.js"],
                          MEDIA_RESTORE_READY, restore_imported_media)
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-inbox-import.test.js", env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-pipeline-catalog.test.js"],
                          PIPELINE_RESTORE_READY, restore_pipeline_catalog)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-pipeline-rules.test.js"],
                          RULES_RESTORE_READY, restore_pipeline_rules)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-lead-pipeline-links.test.js"],
                          LEAD_LINKS_RESTORE_READY, restore_lead_links)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-commercial-touches.test.js"],
                          COMMERCIAL_TOUCHES_RESTORE_READY, restore_commercial_touches)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-commercial-events.test.js"],
                          COMMERCIAL_EVENTS_RESTORE_READY, restore_commercial_events)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-handling-sessions.test.js"],
                          HANDLING_SESSIONS_RESTORE_READY, restore_handling_sessions)
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-commercial-import.test.js", env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-ad-conversion-config.test.js"],
                          AD_CONFIGS_RESTORE_READY, restore_ad_configs)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-ad-conversion-sales.test.js"],
                          AD_SALES_RESTORE_READY, restore_ad_sales)
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-ad-conversion-deliveries.test.js"],
                          AD_DELIVERIES_RESTORE_READY, restore_ad_deliveries,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-ad-conversion-import.test.js", env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_operation_task_archive()
        run_operation_alert_archive()
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "tests/db/postgres-legacy-operation-import.test.js", env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-calendar-settings.test.js"],
                          CALENDAR_SETTINGS_RESTORE_READY, restore_calendar_settings,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-calendar-events.test.js"],
                          CALENDAR_EVENTS_RESTORE_READY, restore_calendar_events,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-calendar-import.test.js",
            env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_meeting_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-meeting-transcript-receipts.test.js"],
                          MEETING_RECEIPTS_RESTORE_READY, restore_meeting_receipts,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-meeting-transcript-requests.test.js"],
                          MEETING_REQUESTS_RESTORE_READY, restore_meeting_requests,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run("run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
            "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-meeting-import.test.js",
            env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_company_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-oauth-registrations.test.js"],
                          OAUTH_REGISTRATION_RESTORE_READY, restore_oauth_registrations,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-oauth-grants.test.js"],
                          OAUTH_GRANT_RESTORE_READY, restore_oauth_grants,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-oauth-import.test.js"],
                          OAUTH_IMPORT_RESTORE_READY, restore_oauth_import,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_email_mailbox_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-cursors.test.js"],
                          EMAIL_CURSOR_RESTORE_READY, restore_email_cursors,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_email_message_archive()
        run_email_attachment_archive()
        run_email_import_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-grants.test.js"],
                          NATIVE_EMAIL_GRANT_RESTORE_READY, restore_native_email_grants,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_email_lead_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-replies.test.js"],
                          EMAIL_REPLY_RESTORE_READY, restore_email_replies,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "-e",
                           "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-remote.test.js"],
                          EMAIL_REMOTE_RESTORE_READY, restore_email_remote,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password,
                               "CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD": oauth_archive_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-legacy-email-delivery.test.js"],
                          EMAIL_DELIVERY_RESTORE_READY, restore_email_delivery,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_workflow_archive()
        run_workflow_runs_archive()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-workflow-events.test.js"],
                          WORKFLOW_EVENTS_RESTORE_READY, restore_workflow_events,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_whatsapp_catalog()
        run_oauth_authorization()
        run_calendar_effects()
        run_workflow_http_effects()
        run_provisioned_mail_effects()
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-ai-agent-archive.test.js"],
                          AI_AGENT_ARCHIVE_RESTORE_READY, restore_ai_agent_archive,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-ai-action-archive.test.js"],
                          AI_ACTION_ARCHIVE_RESTORE_READY, restore_ai_action_archive,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_restore_check(["run", "-T", "--rm", "-e", "CRM_TEST_PG_PASSWORD", "-e", "CRM_TEST_PG_BACKUP_PASSWORD", "postgres-context-check",
                           "node", "--test", "--test-reporter=spec", "tests/db/postgres-ai-provider-archive.test.js"],
                          AI_PROVIDER_ARCHIVE_RESTORE_READY, restore_ai_provider_archive,
                          env={**environment, "CRM_TEST_PG_BACKUP_PASSWORD": backup_password})
        run_ai_action_run_archive()
    finally:
        run("down", "--remove-orphans")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    profile = parser.add_mutually_exclusive_group()
    profile.add_argument("--cutover-only", action="store_true", help="executa o ensaio de migração, restauro, escritor HTTP e fila de envios")
    profile.add_argument("--ai-action-run-only", action="store_true", help="executa o restauro do histórico de execuções de ações de IA")
    profile.add_argument("--email-archive-only", "--email-mailbox-only", dest="email_mailbox_only", action="store_true",
                         help="executa o restauro de caixas, cadastro cifrado e histórico de e-mail")
    profile.add_argument("--task-archive-only", action="store_true", help="executa a carga e o restauro de tarefas e alertas arquivados")
    profile.add_argument("--calendar-archive-only", action="store_true", help="executa a carga e o restauro de agendas e compromissos")
    profile.add_argument("--meeting-archive-only", action="store_true", help="executa a carga e o restauro de transcrições")
    profile.add_argument("--company-archive-only", action="store_true", help="executa a carga e o restauro de perfis e materiais")
    profile.add_argument("--workflow-archive-only", action="store_true", help="executa a carga e o restauro de definições e execuções de automação")
    profile.add_argument("--oauth-authorization-only", action="store_true", help="executa a prova do estado OAuth do PostgreSQL")
    profile.add_argument("--queue-pulse-only", action="store_true", help="executa a conciliação de envio e a consulta operacional")
    profile.add_argument("--provisioned-email-only", action="store_true",
                         help="verifica o envio SMTP vinculado a uma caixa PostgreSQL")
    profile.add_argument("--workflow-http-effects-only", action="store_true",
                         help="executa a prova da fila PostgreSQL de automacao HTTPS")
    profile.add_argument("--calendar-effects-only", action="store_true", help="executa a prova da fila PostgreSQL de compromissos")
    profile.add_argument("--whatsapp-catalog-only", action="store_true", help="executa a carga e o restauro do catálogo de WhatsApp")
    profile.add_argument("--selective-restore-only", action="store_true", help="executa a prova de restauro conjunto e seletivo")
    profile.add_argument("--webauthn-browser-only", action="store_true", help="executa a jornada HTTPS de WebAuthn no PostgreSQL")
    profile.add_argument("--transport-only", action="store_true", help="executa a verificação do TLS do PostgreSQL")
    profile.add_argument("--imap-inbound-only", action="store_true", help="executa a recepção IMAP e o restauro no PostgreSQL")
    args = parser.parse_args()
    verify(cutover_only=args.cutover_only, ai_action_run_only=args.ai_action_run_only,
           email_mailbox_only=args.email_mailbox_only, task_archive_only=args.task_archive_only,
           calendar_archive_only=args.calendar_archive_only, meeting_archive_only=args.meeting_archive_only,
           company_archive_only=args.company_archive_only, workflow_archive_only=args.workflow_archive_only,
           whatsapp_catalog_only=args.whatsapp_catalog_only, selective_restore_only=args.selective_restore_only,
           webauthn_browser_only=args.webauthn_browser_only, transport_only=args.transport_only,
           imap_inbound_only=args.imap_inbound_only, oauth_authorization_only=args.oauth_authorization_only,
           queue_pulse_only=args.queue_pulse_only, calendar_effects_only=args.calendar_effects_only,
           workflow_http_effects_only=args.workflow_http_effects_only,
           provisioned_email_only=args.provisioned_email_only)
