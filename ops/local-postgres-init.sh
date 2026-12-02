#!/usr/bin/env bash
set -eu

psql -X --no-password --username postgres --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 <<'SQL'
\getenv preview_password CRM_PREVIEW_APP_PASSWORD
ALTER ROLE crm_runtime LOGIN PASSWORD :'preview_password';
SQL
