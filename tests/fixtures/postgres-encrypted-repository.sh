#!/bin/bash
set -Eeuo pipefail
umask 077

sandbox=$(mktemp -d /tmp/crm-encrypted-recovery.XXXXXXXX)
primary=$sandbox/primary
target=$sandbox/target
repository=$sandbox/repository
socket=$sandbox/socket
configuration=$sandbox/pgbackrest.conf
mkdir "$repository" "$socket" "$target"
export PGHOST=$socket PGPORT=5432 PGUSER=postgres PGCONNECT_TIMEOUT=3 LC_ALL=C

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    for log in "$sandbox/primary.log" "$sandbox/target.log"; do
      if [[ -f "$log" ]]; then tail -n 40 "$log" >&2; fi
    done
  fi
  for cluster in "$target" "$primary"; do
    if [[ -f "$cluster/postmaster.pid" ]]; then pg_ctl -D "$cluster" -m fast -w -t 10 stop >/dev/null 2>&1 || true; fi
  done
  exit "$status"
}
trap cleanup EXIT

crm() {
  psql -X --no-password --set=ON_ERROR_STOP=1 --dbname=crm_encrypted_recovery -qAt "$@"
}
backup() {
  pgbackrest --config="$configuration" --stanza=crm "$@"
}

initdb --pgdata="$primary" --auth-local=peer --auth-host=scram-sha-256 --wal-segsize=1 --no-instructions >/dev/null
repository_secret=$(openssl rand -hex 48)
wrong_secret=$(openssl rand -hex 48)
[[ $repository_secret =~ ^[a-f0-9]{96}$ && $wrong_secret =~ ^[a-f0-9]{96}$ && $repository_secret != "$wrong_secret" ]]
cat > "$configuration" <<CONF
[global]
repo1-path=$repository
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=$repository_secret
repo1-retention-full=2
log-level-console=warn
log-level-file=off
lock-path=$sandbox/lock
spool-path=$sandbox/spool
archive-timeout=30

[crm]
pg1-path=$primary
pg1-socket-path=$socket
CONF
unset repository_secret
cat >> "$primary/postgresql.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$socket'
wal_level = replica
archive_mode = on
archive_command = 'pgbackrest --config=$configuration --stanza=crm archive-push "%p"'
CONF
pg_ctl -D "$primary" -l "$sandbox/primary.log" -w -t 30 start >/dev/null
backup stanza-create
createdb --no-password crm_encrypted_recovery
for script in bootstrap provision-oauth-archive provision-transit-key-custodian; do
  crm --file="/migrations/$script.sql" >/dev/null
done
PGOPTIONS='-c role=crm_migrator' crm --single-transaction --file=/migrations/apply.sql >/dev/null
schema=$(crm -c 'SELECT max(version) FROM crm.schema_migrations')
[[ $schema =~ ^[0-9]+$ ]]
crm <<'SQL'
INSERT INTO crm.workspace_records (workspace_id,record_id) VALUES ('restore-alpha','initial'), ('restore-beta','independent');
SQL
backup check
backup_started=$(date +%s%3N)
backup --type=full --start-fast backup
backup_ms=$(( $(date +%s%3N) - backup_started ))

crm -c 'SELECT pg_switch_wal()' >/dev/null
crm <<'SQL'
INSERT INTO crm.workspace_records (workspace_id,record_id,parent_record_id)
VALUES ('restore-alpha','before-point','initial');
SQL
point=$(crm -c "SELECT pg_create_restore_point('crm_encrypted_checkpoint')")
segment=$(crm -c "SELECT pg_walfile_name('$point'::pg_lsn)")
crm -c "DELETE FROM crm.workspace_records WHERE workspace_id='restore-alpha'" >/dev/null
[[ $(crm -c "SELECT count(*) FROM crm.workspace_records WHERE workspace_id='restore-alpha'") == 0 ]]
[[ $(crm -c 'SELECT pg_walfile_name(pg_current_wal_insert_lsn())') == "$segment" ]]
backup check
[[ -n $(find "$repository/archive" -type f -name "$segment-*" -print -quit) ]]
backup verify
backup info | grep -F 'cipher: aes-256-cbc' >/dev/null
pg_ctl -D "$primary" -m fast -w -t 30 stop >/dev/null

wrong=$sandbox/wrong.conf
wrong_target=$sandbox/wrong-target
mkdir "$wrong_target"
while IFS= read -r setting; do
  case "$setting" in
    repo1-cipher-pass=*) printf 'repo1-cipher-pass=%s\n' "$wrong_secret" ;;
    *) printf '%s\n' "$setting" ;;
  esac
done < "$configuration" > "$wrong"
unset wrong_secret
pgbackrest --config="$wrong" --stanza=crm info > "$sandbox/wrong-info.log" 2>&1 || true
if ! grep -Eq '\[(CryptoError|FormatError)\] unable to load info file' "$sandbox/wrong-info.log"; then
  printf 'A credencial incorreta não produziu a recusa esperada na leitura do manifesto.\n' >&2
  exit 1
fi
if pgbackrest --config="$wrong" --stanza=crm --pg1-path="$wrong_target" --type=name --target=crm_encrypted_checkpoint \
    restore > "$sandbox/wrong.log" 2>&1; then
  printf 'O repositório aceitou a credencial incorreta.\n' >&2
  exit 1
fi
if ! grep -Fq 'no backup set found to restore' "$sandbox/wrong.log" || [[ -n $(find "$wrong_target" -mindepth 1 -print -quit) ]]; then
  printf 'A prova da credencial incorreta falhou antes de verificar a abertura do repositório.\n' >&2
  grep -Eo '\[[0-9]+\]|[[:alpha:]]+Error' "$sandbox/wrong.log" | sort -u >&2 || true
  exit 1
fi

recovery_started=$(date +%s%3N)
backup --pg1-path="$target" --type=name --target=crm_encrypted_checkpoint --target-action=promote restore
pg_ctl -D "$target" -l "$sandbox/target.log" -o '-c archive_mode=off -c hot_standby=off' -w -t 30 start >/dev/null
deadline=$((SECONDS + 30))
until [[ $(crm -c 'SELECT NOT pg_is_in_recovery()' 2>/dev/null) == t ]]; do
  if (( SECONDS >= deadline )); then
    printf 'O destino não concluiu a recuperação no prazo do ensaio.\n' >&2
    exit 1
  fi
  sleep 0.2
done
recovered=$(crm <<'SQL'
SELECT pg_is_in_recovery();
SELECT max(version) FROM crm.schema_migrations;
SET ROLE crm_runtime;
SELECT count(*) FROM crm.workspace_records;
BEGIN;
SET LOCAL crm.workspace_id TO 'restore-alpha';
SELECT string_agg(record_id, ',' ORDER BY record_id) FROM crm.workspace_records;
COMMIT;
BEGIN;
SET LOCAL crm.workspace_id TO 'restore-beta';
SELECT string_agg(record_id, ',' ORDER BY record_id) FROM crm.workspace_records;
COMMIT;
SQL
)
[[ $recovered == "$(printf 'f\n%s\n0\nbefore-point,initial\nindependent' "$schema")" ]]
recovery_ms=$(( $(date +%s%3N) - recovery_started ))
printf 'Repositório cifrado pgBackRest: esquema %s, cópia %sms, restauro e validação %sms.\n' "$schema" "$backup_ms" "$recovery_ms"
printf 'WAL arquivado, credencial incorreta recusada e isolamento preservado no ponto de recuperação.\n'
