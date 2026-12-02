#!/bin/bash
set -Eeuo pipefail
umask 077

sandbox=$(mktemp -d /tmp/crm-pitr.XXXXXXXX)
primary=$sandbox/primary
base=$sandbox/base
target=$sandbox/target
archive=$sandbox/wal
socket=$sandbox/socket
mkdir "$archive" "$socket"
export PGHOST=$socket PGPORT=5432 PGUSER=postgres PGCONNECT_TIMEOUT=3 LC_ALL=C

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    for log in "$sandbox/primary.log" "$sandbox/target.log" "$sandbox/missing-wal.log" "$sandbox/refused.log"; do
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
  psql -X --no-password --set=ON_ERROR_STOP=1 --dbname=crm_recovery -qAt "$@"
}

initdb --pgdata="$primary" --auth-local=peer --auth-host=scram-sha-256 --wal-segsize=1 --no-instructions >/dev/null
cat >> "$primary/postgresql.conf" <<CONF
listen_addresses = ''
unix_socket_directories = '$socket'
wal_level = replica
archive_mode = on
archive_command = 'if test -e "$archive/%f"; then cmp -s "%p" "$archive/%f"; else cp "%p" "$archive/%f.tmp" && mv "$archive/%f.tmp" "$archive/%f"; fi'
CONF
pg_ctl -D "$primary" -l "$sandbox/primary.log" -w -t 30 start >/dev/null
createdb --no-password crm_recovery
for script in bootstrap provision-oauth-archive provision-transit-key-custodian; do
  crm --file="/migrations/$script.sql" >/dev/null
done
PGOPTIONS='-c role=crm_migrator' crm --single-transaction --file=/migrations/apply.sql >/dev/null
schema=$(crm -c 'SELECT max(version) FROM crm.schema_migrations')
[[ $schema =~ ^[0-9]+$ ]]

crm <<'SQL'
INSERT INTO crm.workspace_records (workspace_id,record_id) VALUES
  ('recovery-alpha','before-backup'), ('recovery-beta','other-tenant');
SQL

base_started=$(date +%s%3N)
pg_basebackup --no-password --pgdata="$base" --wal-method=stream --manifest-checksums=SHA256 --checkpoint=fast
pg_verifybackup "$base"
base_ms=$(( $(date +%s%3N) - base_started ))

# Put the selected point in WAL that the base backup could not already contain.
crm -c 'SELECT pg_switch_wal()' >/dev/null
crm <<'SQL'
INSERT INTO crm.workspace_records (workspace_id,record_id,parent_record_id)
VALUES ('recovery-alpha','after-backup','before-backup');
SQL
restore_point=$(crm -c "SELECT pg_catalog.pg_create_restore_point('crm_before_bad_change')")
segment=$(crm -c "SELECT pg_catalog.pg_walfile_name('$restore_point'::pg_lsn)")
crm <<'SQL'
BEGIN;
DELETE FROM crm.workspace_records WHERE workspace_id='recovery-alpha';
COMMIT;
SQL
[[ $(crm -c "SELECT count(*) FROM crm.workspace_records WHERE workspace_id='recovery-alpha'") == 0 ]]
[[ $(crm -c 'SELECT pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_insert_lsn())') == "$segment" ]]
[[ ! -e "$base/pg_wal/$segment" ]]
archive_started=$(date +%s%3N)
crm -c 'SELECT pg_switch_wal()' >/dev/null
for (( attempt=0; attempt<150; attempt++ )); do
  [[ ! -s "$archive/$segment" ]] || break
  sleep 0.2
done
[[ -s "$archive/$segment" ]]
archive_ms=$(( $(date +%s%3N) - archive_started ))
pg_ctl -D "$primary" -m fast -w -t 30 stop >/dev/null

prepare_recovery() {
  cp -a "$base" "$target"
  touch "$target/recovery.signal"
  cat >> "$target/postgresql.auto.conf" <<CONF
archive_mode = off
hot_standby = off
restore_command = 'cp "$archive/%f" "%p"'
recovery_target_name = 'crm_before_bad_change'
recovery_target_action = 'promote'
CONF
}

prepare_recovery
recovery_started=$(date +%s%3N)
pg_ctl -D "$target" -l "$sandbox/target.log" -w -t 30 start >/dev/null
restored=$(crm <<'SQL'
SELECT pg_catalog.pg_is_in_recovery();
SELECT max(version) FROM crm.schema_migrations;
SET ROLE crm_runtime;
SELECT count(*) FROM crm.workspace_records;
BEGIN;
SET LOCAL crm.workspace_id TO 'recovery-alpha';
SELECT string_agg(record_id, ',' ORDER BY record_id) FROM crm.workspace_records;
COMMIT;
BEGIN;
SET LOCAL crm.workspace_id TO 'recovery-beta';
SELECT string_agg(record_id, ',' ORDER BY record_id) FROM crm.workspace_records;
COMMIT;
SELECT count(*) FROM crm.workspace_records;
SQL
)
expected=$(printf 'f\n%s\n0\nafter-backup,before-backup\nother-tenant\n0' "$schema")
if [[ $restored != "$expected" ]]; then
  printf 'A recuperação divergiu do esquema ou do isolamento esperado.\n' >&2
  exit 1
fi
recovery_ms=$(( $(date +%s%3N) - recovery_started ))
pg_ctl -D "$target" -m fast -w -t 30 stop >/dev/null
mv "$target" "$sandbox/restored"

mv "$archive/$segment" "$sandbox/withheld-segment"
prepare_recovery
missing_wal_log="$sandbox/missing-wal.log"
pg_ctl -D "$target" -l "$missing_wal_log" -W start >"$sandbox/refused.log" 2>&1
missing_target='FATAL:[[:space:]]+recovery ended before configured recovery target was reached$'
deadline=$((SECONDS+12))
while (( SECONDS < deadline )); do
  if grep -Eq "$missing_target" "$missing_wal_log" 2>/dev/null; then break; fi
  if PGCONNECT_TIMEOUT=1 PGOPTIONS='-c statement_timeout=1000' timeout --kill-after=1s 2s \
    psql -X --no-password --dbname=crm_recovery -qAt -c 'SELECT 1' >/dev/null 2>&1; then
    printf 'O destino aceitou uma consulta antes de encontrar o ponto de recuperação.\n' >&2
    exit 1
  fi
  sleep 0.2
done
if ! grep -Eq "$missing_target" "$missing_wal_log"; then
  printf 'O destino sem WAL excedeu o prazo da prova negativa.\n' >&2
  exit 1
fi

printf 'PITR PostgreSQL: esquema %s, base %sms, arquivo WAL %sms, restauro e validação %sms.\n' \
  "$schema" "$base_ms" "$archive_ms" "$recovery_ms"
printf 'A alteração posterior ficou de fora, as duas empresas seguiram isoladas e o alvo sem WAL foi recusado.\n'
