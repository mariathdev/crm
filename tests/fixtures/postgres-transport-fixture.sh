#!/bin/bash
set -Eeuo pipefail
umask 077

directory=/tmp/crm-postgres-transport-fixture
mkdir -m 0700 "$directory"
openssl req -x509 -newkey rsa:2048 -noenc -sha256 -days 1 -subj '/CN=CRM PostgreSQL synthetic CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$directory/ca.key" -out "$directory/ca.crt" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -noenc -sha256 -days 1 -subj '/CN=Other PostgreSQL synthetic CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$directory/wrong.key" -out "$directory/wrong.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -noenc -subj '/CN=postgres-fixture' \
  -keyout "$directory/server.key" -out "$directory/server.csr" >/dev/null 2>&1
cat > "$directory/server.ext" <<'EXT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:postgres-fixture
EXT
openssl x509 -req -in "$directory/server.csr" -CA "$directory/ca.crt" -CAkey "$directory/ca.key" \
  -CAcreateserial -sha256 -days 1 -extfile "$directory/server.ext" -out "$directory/server.crt" >/dev/null 2>&1
rm "$directory/ca.key" "$directory/wrong.key" "$directory/server.csr"

psql -X -q -U postgres -d crm_fixture --set=ON_ERROR_STOP=1 <<SQL
ALTER SYSTEM SET ssl = 'on';
ALTER SYSTEM SET ssl_min_protocol_version = 'TLSv1.2';
ALTER SYSTEM SET ssl_cert_file = '$directory/server.crt';
ALTER SYSTEM SET ssl_key_file = '$directory/server.key';
SQL
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all all peer
hostnossl all all all reject
hostssl all all all scram-sha-256
HBA
psql -X -qAt -U postgres -d crm_fixture -c 'SELECT pg_reload_conf()' | grep -Fx t >/dev/null
for (( attempt=0; attempt<50; attempt++ )); do
  if [[ $(psql -X -qAt -U postgres -d crm_fixture -c 'SHOW ssl') == on ]]; then exit 0; fi
  sleep 0.1
done
printf 'O PostgreSQL não confirmou o TLS.\n' >&2
exit 1
